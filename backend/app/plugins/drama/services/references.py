"""分镜参考图的唯一解析入口：预览和受理快照使用同样的顺序与提示词。"""

import re

from sqlalchemy import select

from app.ai.providers.base import AIProviderError
from app.ai.providers.video import build_video_provider
from app.core.errors import BadRequestError, NotFoundError
from app.models import AIConfig, Project
from app.models.media import MediaObject
from app.plugins.drama.models import (
    DramaAssetImage,
    DramaCharacter,
    DramaEpisode,
    DramaEpisodeModelPreference,
    DramaLook,
    DramaProp,
    DramaScene,
    DramaSeries,
    DramaShot,
    DramaShotLook,
    DramaShotProp,
)
from app.plugins.drama.services.episodes import get_episode
from app.services import project_access, project_ai_config


def replace_mentions(prompt: str, aliases: dict[str, tuple[int, str] | None]) -> str:
    """最长名称优先。生成后的 @图片N 标记不会被下一次替换再次命中。"""
    if not aliases:
        return prompt
    normalized = {re.sub("[・•]", "·", name): value for name, value in aliases.items()}
    names = sorted(normalized, key=lambda name: (-len(name), name))
    pattern = "|".join(re.escape(name).replace("·", "[·・•]") for name in names)

    def replace(match):
        name = re.sub("[・•]", "·", match.group(1))
        value = normalized[name]
        if value is None:
            return match.group(0)
        number, label = value
        return f"@图片{number}{label}"

    return re.sub(r"@(?!图片\d+)(" + pattern + r")(?![·・•])", replace, prompt)


async def resolve(db, shot, *, max_images: int) -> dict:
    """调用者已校验作品权限；这里只接收本集同剧素材和可读的原件。"""
    if type(max_images) is not int or max_images < 0:
        raise ValueError("参考图上限不能为负数")
    scope = (
        await db.execute(
            select(DramaSeries.id, DramaSeries.project_id, Project.user_id)
            .select_from(DramaEpisode)
            .join(DramaSeries, DramaSeries.id == DramaEpisode.series_id)
            .join(Project, Project.id == DramaSeries.project_id)
            .where(DramaEpisode.id == shot.episode_id)
        )
    ).one_or_none()
    if scope is None:
        raise NotFoundError("分镜所属剧集不存在")
    targets = []
    if shot.scene_id is not None:
        scene = await db.scalar(
            select(DramaScene).where(DramaScene.id == shot.scene_id, DramaScene.series_id == scope.id)
        )
        if scene is None:
            raise BadRequestError("分镜场景不属于本剧")
        targets.append(("scene", scene.id, scene.location, (scene.location,)))
    looks = list(
        await db.execute(
            select(DramaLook, DramaCharacter.name)
            .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
            .join(DramaShotLook, DramaShotLook.look_id == DramaLook.id)
            .where(DramaShotLook.shot_id == shot.id, DramaCharacter.series_id == scope.id)
            .order_by(DramaCharacter.sort, DramaCharacter.id, DramaLook.is_default.desc(), DramaLook.sort, DramaLook.id)
        )
    )
    # 现有分镜以造型关联角色；只在提示词点名角色、又没有显式造型时补其默认造型。
    mentioned = {look.character_id for look, _ in looks}
    defaults = list(await db.execute(
        select(DramaLook, DramaCharacter.name)
        .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
        .where(DramaCharacter.series_id == scope.id, DramaLook.is_default)
        .order_by(DramaCharacter.sort, DramaCharacter.id)
    ))
    names = sorted({re.sub("[・•]", "·", name) for _, name in defaults}, key=lambda name: (-len(name), name))
    named = set()
    if names:
        # 匹配最长完整角色名后不再回退到短前缀；显式造型名也不能悄悄换成默认造型。
        alternatives = "|".join(re.escape(name) for name in names)
        named = set(re.findall(r"@(?!图片\d+)((?>" + alternatives + r"))(?!·)",
                               re.sub("[・•]", "·", shot.video_prompt)))
    for look, name in defaults:
        if look.character_id not in mentioned and re.sub("[・•]", "·", name) in named:
            looks.append((look, name))
    for look, name in looks:
        label = f"{name}·{look.name}"
        targets.append(("look", look.id, label, (label, name)))
    props = await db.scalars(
        select(DramaProp)
        .join(DramaShotProp, DramaShotProp.prop_id == DramaProp.id)
        .where(DramaShotProp.shot_id == shot.id, DramaProp.series_id == scope.id)
        .order_by(DramaProp.id)
    )
    targets.extend(("prop", prop.id, prop.name, (prop.name,)) for prop in props)
    images = await db.execute(
        select(DramaAssetImage, MediaObject)
        .join(MediaObject, MediaObject.id == DramaAssetImage.media_object_id)
        .where(
            DramaAssetImage.series_id == scope.id,
            DramaAssetImage.status == "ready",
            DramaAssetImage.is_selected,
            MediaObject.project_id == scope.project_id,
            MediaObject.owner_user_id == scope.user_id,
            MediaObject.plugin_id == "drama",
            MediaObject.scope == "project",
            MediaObject.kind == "image",
            MediaObject.status == "ready",
            MediaObject.deleted_at.is_(None),
            MediaObject.parent_id.is_(None),
        )
    )
    selected = {(image.owner_type, image.owner_id): image for image, _ in images}
    references, missing, dropped = [], [], []
    aliases, seen = {}, {}
    for kind, identifier, name, names in targets:
        image = selected.get((kind, identifier))
        if image is None:
            missing.append({"owner_type": kind, "owner_id": identifier, "name": name})
            aliases.setdefault(name, None)
            continue
        if image.media_object_id in seen:
            reference = seen[image.media_object_id]
        else:
            reference = {
                "image_id": image.id,
                "media_object_id": image.media_object_id,
                "owner_type": kind,
                "owner_id": identifier,
                "name": name,
                "number": len(references) + len(dropped) + 1,
            }
            if len(references) >= max_images:
                dropped.append(reference)
                aliases.setdefault(name, None)
                continue
            references.append(reference)
            seen[image.media_object_id] = reference
        for alias in names:
            aliases.setdefault(alias, (reference["number"], reference["name"]))
    # 缺图和被截断的长名仍占住别名，不能退回另一个角色的短前缀；有图的其他造型可先登记裸名。
    for _, _, _, names in targets:
        for alias in names:
            aliases.setdefault(alias, None)
    return {
        "references": references,
        "missing": missing,
        "dropped": dropped,
        "prompt": replace_mentions(shot.video_prompt, aliases),
        "max_reference_images": max_images,
    }


async def preview(db, actor_id, shot_id, *, ai_config_id=None, ctx):
    eid = await db.scalar(select(DramaShot.episode_id).where(DramaShot.id == shot_id))
    if eid is None:
        raise NotFoundError("分镜不存在")
    series, _ = await get_episode(db, actor_id, eid)
    shot = await db.get(DramaShot, shot_id, populate_existing=True)
    if shot is None or shot.episode_id != eid:
        raise NotFoundError("分镜不存在")
    _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id)
    if not access.can_use_ai:
        # 查看者与管理员代管只读素材；不读取本人或他人的模型及偏好。
        # 此清单不承诺生成时的模型裁剪范围，真实受理仍按所选模型重算。
        result = await resolve(db, shot, max_images=2**31 - 1)
        result["max_reference_images"] = None
        return result
    if ai_config_id is None:
        preference = await db.get(DramaEpisodeModelPreference, (eid, actor_id))
        ai_config_id = preference.video_config_id if preference else None
    binding = await project_ai_config.resolve_project_model(
        db,
        actor_id,
        series.project_id,
        "video",
        config_id=ai_config_id,
        cipher=ctx.cipher,
        allow_private=ctx.settings.allow_private_ai_endpoints,
    )
    cfg = await db.get(AIConfig, binding.config_id)
    try:
        provider = build_video_provider(
            cfg.provider, "", cfg.base_url, allow_private=ctx.settings.allow_private_ai_endpoints
        )
        limit = provider.capabilities(cfg.model).max_images
    except AIProviderError as exc:
        raise BadRequestError(str(exc)) from exc
    return await resolve(db, shot, max_images=limit)

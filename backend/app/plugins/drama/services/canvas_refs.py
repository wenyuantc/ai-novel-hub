"""画布引用节点的同剧校验、批量解析与素材侧栏数据源查询。"""

from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError
from app.models import Chapter, Project
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvasNode
from app.plugins.drama.canvas_schemas import (
    CANVAS_TEXT_MAX,
    CanvasRefOut,
    CanvasSourceChapterOut,
    CanvasSourceCharacterOut,
    CanvasSourceEpisodeOut,
    CanvasSourceLookOut,
    CanvasSourcePropOut,
    CanvasSourceSceneOut,
    CanvasSourceShotOut,
    CanvasSourcesOut,
)
from app.plugins.drama.models import (
    DramaAssetImage,
    DramaCharacter,
    DramaEpisode,
    DramaLook,
    DramaProp,
    DramaScene,
    DramaSeries,
    DramaShot,
)
from app.plugins.drama.video_models import DramaShotVideo

_SUBTITLES = {
    "look": "角色造型",
    "scene": "场景",
    "prop": "道具",
    "shot": "分镜",
}


async def require_same_series_ref(db: AsyncSession, series_id: int, ref_type: str, ref_id: int) -> None:
    """新增引用节点时校验目标必须存在且属于同一部剧。"""
    if ref_type == "look":
        found = await db.scalar(
            select(DramaLook.id)
            .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
            .where(DramaLook.id == ref_id, DramaCharacter.series_id == series_id)
        )
    elif ref_type == "scene":
        found = await db.scalar(
            select(DramaScene.id).where(DramaScene.id == ref_id, DramaScene.series_id == series_id)
        )
    elif ref_type == "prop":
        found = await db.scalar(
            select(DramaProp.id).where(DramaProp.id == ref_id, DramaProp.series_id == series_id)
        )
    elif ref_type == "shot":
        found = await db.scalar(
            select(DramaShot.id)
            .join(DramaEpisode, DramaEpisode.id == DramaShot.episode_id)
            .where(DramaShot.id == ref_id, DramaEpisode.series_id == series_id)
        )
    else:
        found = None
    if found is None:
        raise BadRequestError("所引用的素材或分镜不存在，或不属于当前短剧", extra={"code": "canvas_ref_invalid"})


async def _selected_asset_images(
    db: AsyncSession, series_id: int, project_id: int, owner_user_id: int, targets: dict[str, set[int]]
) -> dict[tuple[str, int], str]:
    conditions = [
        (DramaAssetImage.owner_type == kind) & DramaAssetImage.owner_id.in_(ids)
        for kind, ids in targets.items()
        if ids
    ]
    if not conditions:
        return {}
    clause = conditions[0]
    for extra in conditions[1:]:
        clause = clause | extra
    rows = await db.execute(
        select(DramaAssetImage.owner_type, DramaAssetImage.owner_id, DramaAssetImage.media_object_id)
        .join(MediaObject, MediaObject.id == DramaAssetImage.media_object_id)
        .where(
            DramaAssetImage.series_id == series_id,
            DramaAssetImage.status == "ready",
            DramaAssetImage.is_selected,
            clause,
            MediaObject.project_id == project_id,
            MediaObject.owner_user_id == owner_user_id,
            MediaObject.scope == "project",
            MediaObject.plugin_id == "drama",
            MediaObject.kind == "image",
            MediaObject.parent_id.is_(None),
            MediaObject.status == "ready",
            MediaObject.deleted_at.is_(None),
        )
    )
    return {(owner_type, owner_id): media_id for owner_type, owner_id, media_id in rows}


async def _selected_shot_videos(
    db: AsyncSession, project_id: int, owner_user_id: int, shot_ids: set[int]
) -> dict[int, tuple[str, str | None, int | None]]:
    if not shot_ids:
        return {}
    rows = await db.execute(
        select(
            DramaShotVideo.shot_id,
            DramaShotVideo.media_object_id,
            DramaShotVideo.poster_object_id,
            DramaShotVideo.duration_ms,
        )
        .join(MediaObject, MediaObject.id == DramaShotVideo.media_object_id)
        .where(
            DramaShotVideo.shot_id.in_(shot_ids),
            DramaShotVideo.status == "ready",
            DramaShotVideo.is_selected,
            MediaObject.project_id == project_id,
            MediaObject.owner_user_id == owner_user_id,
            MediaObject.scope == "project",
            MediaObject.plugin_id == "drama",
            MediaObject.kind == "video",
            MediaObject.parent_id.is_(None),
            MediaObject.status == "ready",
            MediaObject.deleted_at.is_(None),
        )
    )
    valid_posters: set[str] = set()
    entries = list(rows)
    poster_ids = {poster for _, _, poster, _ in entries if poster}
    if poster_ids:
        valid_posters = set(
            await db.scalars(
                select(MediaObject.id).where(
                    MediaObject.id.in_(poster_ids),
                    MediaObject.project_id == project_id,
                    MediaObject.owner_user_id == owner_user_id,
                    MediaObject.scope == "project",
                    MediaObject.plugin_id == "drama",
                    MediaObject.kind == "image",
                    MediaObject.parent_id.is_(None),
                    MediaObject.status == "ready",
                    MediaObject.deleted_at.is_(None),
                )
            )
        )
    return {
        shot_id: (media_id, poster_id if poster_id in valid_posters else None, duration_ms)
        for shot_id, media_id, poster_id, duration_ms in entries
    }


async def resolve_nodes(
    db: AsyncSession, series: DramaSeries, nodes: list[DramaCanvasNode]
) -> dict[str, CanvasRefOut]:
    """批量解析画布中所有引用节点的当前内容；来源不存在或跨剧均视为已删除。"""
    by_type: dict[str, set[int]] = defaultdict(set)
    for node in nodes:
        if node.ref_type is not None and node.ref_id is not None and node.ref_id > 0:
            by_type[node.ref_type].add(node.ref_id)
    if not any(node.ref_type is not None for node in nodes):
        return {}

    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    looks: dict[int, tuple[DramaLook, str]] = {}
    scenes: dict[int, DramaScene] = {}
    props: dict[int, DramaProp] = {}
    shots: dict[int, tuple[DramaShot, DramaEpisode]] = {}

    if by_type["look"]:
        for look, char_name in await db.execute(
            select(DramaLook, DramaCharacter.name)
            .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
            .where(DramaCharacter.series_id == series.id, DramaLook.id.in_(by_type["look"]))
        ):
            looks[look.id] = (look, char_name)
    if by_type["scene"]:
        for scene in await db.scalars(
            select(DramaScene).where(DramaScene.series_id == series.id, DramaScene.id.in_(by_type["scene"]))
        ):
            scenes[scene.id] = scene
    if by_type["prop"]:
        for prop in await db.scalars(
            select(DramaProp).where(DramaProp.series_id == series.id, DramaProp.id.in_(by_type["prop"]))
        ):
            props[prop.id] = prop
    if by_type["shot"]:
        for shot, ep in await db.execute(
            select(DramaShot, DramaEpisode)
            .join(DramaEpisode, DramaEpisode.id == DramaShot.episode_id)
            .where(DramaEpisode.series_id == series.id, DramaShot.id.in_(by_type["shot"]))
        ):
            shots[shot.id] = (shot, ep)

    asset_images = await _selected_asset_images(
        db,
        series.id,
        series.project_id,
        owner_user_id,
        {"look": set(looks), "scene": set(scenes), "prop": set(props)},
    )
    shot_videos = await _selected_shot_videos(db, series.project_id, owner_user_id, set(shots))

    resolved: dict[str, CanvasRefOut] = {}
    for node in nodes:
        if node.ref_type is None or node.ref_id is None:
            continue
        rt, rid = node.ref_type, node.ref_id
        if rt == "look" and rid in looks:
            look, char_name = looks[rid]
            resolved[node.id] = CanvasRefOut(
                ref_type="look",
                ref_id=rid,
                deleted=False,
                title=f"{char_name}·{look.name}",
                subtitle=_SUBTITLES["look"],
                prompt=look.image_prompt,
                media_object_id=asset_images.get(("look", rid)),
            )
        elif rt == "scene" and rid in scenes:
            scene = scenes[rid]
            title = f"{scene.location}（{scene.time_of_day}）" if scene.time_of_day else scene.location
            resolved[node.id] = CanvasRefOut(
                ref_type="scene",
                ref_id=rid,
                deleted=False,
                title=title,
                subtitle=_SUBTITLES["scene"],
                prompt=scene.image_prompt,
                media_object_id=asset_images.get(("scene", rid)),
            )
        elif rt == "prop" and rid in props:
            prop = props[rid]
            resolved[node.id] = CanvasRefOut(
                ref_type="prop",
                ref_id=rid,
                deleted=False,
                title=prop.name,
                subtitle=_SUBTITLES["prop"],
                prompt=prop.image_prompt,
                media_object_id=asset_images.get(("prop", rid)),
            )
        elif rt == "shot" and rid in shots:
            shot, ep = shots[rid]
            video = shot_videos.get(rid)
            resolved[node.id] = CanvasRefOut(
                ref_type="shot",
                ref_id=rid,
                deleted=False,
                title=f"第 {ep.number} 集 · {shot.title or f'镜头 #{shot.id}'}",
                subtitle=_SUBTITLES["shot"],
                prompt=shot.video_prompt,
                media_object_id=video[0] if video else None,
                poster_object_id=video[1] if video else None,
                duration_ms=video[2] if video else None,
                episode_id=ep.id,
            )
        else:
            resolved[node.id] = CanvasRefOut(
                ref_type=rt,
                ref_id=rid,
                deleted=True,
                title="来源已删除",
                subtitle=_SUBTITLES.get(rt, rt),
                prompt="",
            )
    return resolved


async def list_series_sources(db: AsyncSession, series: DramaSeries) -> CanvasSourcesOut:
    """一次性返回本剧可拖入画布的全部造型、场景、道具和分镜。"""
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))

    character_rows = list(
        await db.scalars(
            select(DramaCharacter)
            .where(DramaCharacter.series_id == series.id)
            .order_by(DramaCharacter.sort, DramaCharacter.id)
        )
    )
    look_rows = list(
        await db.execute(
            select(DramaLook, DramaCharacter.name)
            .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
            .where(DramaCharacter.series_id == series.id)
            .order_by(DramaCharacter.sort, DramaCharacter.id, DramaLook.is_default.desc(), DramaLook.sort, DramaLook.id)
        )
    )
    scene_rows = list(
        await db.scalars(select(DramaScene).where(DramaScene.series_id == series.id).order_by(DramaScene.id))
    )
    prop_rows = list(
        await db.scalars(select(DramaProp).where(DramaProp.series_id == series.id).order_by(DramaProp.id))
    )
    shot_rows = list(
        await db.execute(
            select(DramaShot, DramaEpisode)
            .join(DramaEpisode, DramaEpisode.id == DramaShot.episode_id)
            .where(DramaEpisode.series_id == series.id)
            .order_by(DramaEpisode.number, DramaShot.position, DramaShot.id)
        )
    )

    asset_images = await _selected_asset_images(
        db,
        series.id,
        series.project_id,
        owner_user_id,
        {
            "look": {look.id for look, _ in look_rows},
            "scene": {scene.id for scene in scene_rows},
            "prop": {prop.id for prop in prop_rows},
        },
    )
    shot_videos = await _selected_shot_videos(
        db, series.project_id, owner_user_id, {shot.id for shot, _ in shot_rows}
    )
    episode_rows = list(
        await db.scalars(
            select(DramaEpisode)
            .where(DramaEpisode.series_id == series.id)
            .order_by(DramaEpisode.number, DramaEpisode.id)
        )
    )
    shot_counts_by_ep: dict[int, int] = defaultdict(int)
    for _, ep in shot_rows:
        shot_counts_by_ep[ep.id] += 1
    chapter_rows = list(
        await db.scalars(
            select(Chapter)
            .where(Chapter.project_id == series.project_id)
            .order_by(Chapter.chapter_no, Chapter.id)
            .limit(100)
        )
    )

    default_look_by_char: dict[int, DramaLook] = {}
    for look, _ in look_rows:
        if look.character_id not in default_look_by_char or look.is_default:
            default_look_by_char[look.character_id] = look

    return CanvasSourcesOut(
        characters=[
            CanvasSourceCharacterOut(
                id=ch.id,
                name=ch.name,
                default_look_id=default_look_by_char[ch.id].id if ch.id in default_look_by_char else None,
                media_object_id=(
                    asset_images.get(("look", default_look_by_char[ch.id].id))
                    if ch.id in default_look_by_char
                    else None
                ),
            )
            for ch in character_rows
        ],
        looks=[
            CanvasSourceLookOut(
                id=look.id,
                character_id=look.character_id,
                character_name=char_name,
                name=look.name,
                is_default=look.is_default,
                image_prompt=look.image_prompt,
                media_object_id=asset_images.get(("look", look.id)),
            )
            for look, char_name in look_rows
        ],
        scenes=[
            CanvasSourceSceneOut(
                id=scene.id,
                location=scene.location,
                time_of_day=scene.time_of_day,
                image_prompt=scene.image_prompt,
                media_object_id=asset_images.get(("scene", scene.id)),
            )
            for scene in scene_rows
        ],
        props=[
            CanvasSourcePropOut(
                id=prop.id,
                name=prop.name,
                category=prop.category,
                image_prompt=prop.image_prompt,
                media_object_id=asset_images.get(("prop", prop.id)),
            )
            for prop in prop_rows
        ],
        shots=[
            CanvasSourceShotOut(
                id=shot.id,
                episode_id=ep.id,
                episode_number=ep.number,
                episode_title=ep.title,
                position=shot.position,
                title=shot.title,
                video_prompt=shot.video_prompt,
                media_object_id=shot_videos[shot.id][0] if shot.id in shot_videos else None,
                poster_object_id=shot_videos[shot.id][1] if shot.id in shot_videos else None,
                duration_ms=shot_videos[shot.id][2] if shot.id in shot_videos else None,
            )
            for shot, ep in shot_rows
        ],
        episodes=[
            CanvasSourceEpisodeOut(
                id=ep.id,
                number=ep.number,
                title=ep.title,
                shot_count=shot_counts_by_ep.get(ep.id, 0),
                text=(ep.script or ep.source_text or "")[:CANVAS_TEXT_MAX],
            )
            for ep in episode_rows
        ],
        chapters=[
            CanvasSourceChapterOut(
                id=ch.id,
                chapter_no=ch.chapter_no,
                title=ch.title,
                text=(ch.content or "")[:CANVAS_TEXT_MAX],
            )
            for ch in chapter_rows
        ],
    )

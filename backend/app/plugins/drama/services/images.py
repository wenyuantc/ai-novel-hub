"""造型、场景和道具的图片历史。写入与业务状态在同一作品锁下提交。"""

from collections import defaultdict
from uuid import uuid4

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.ai.images import MAX_COVER_BYTES, validate_image
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, service
from app.models import Project
from app.models.media import MediaObject
from app.plugins import state as plugin_state
from app.plugins.drama.asset_schemas import ImageOut
from app.plugins.drama.models import DramaAssetImage, DramaCharacter, DramaLook, DramaProp, DramaScene, DramaSeries
from app.plugins.drama.services.assets import authorized
from app.plugins.drama.settings import get_drama_settings
from app.services import project_lifecycle, setting_image_service

OWNER_MODELS = {"look": DramaLook, "scene": DramaScene, "prop": DramaProp}


def owner_kind(owner):
    return {model: kind for kind, model in OWNER_MODELS.items()}[type(owner)]


def _look_images(look_id, owner_type="look"):
    return select(DramaAssetImage).where(DramaAssetImage.owner_type == owner_type, DramaAssetImage.owner_id == look_id)


def _look_project(look_id, owner_type="look"):
    if owner_type != "look":
        model = OWNER_MODELS[owner_type]
        return (
            select(model.series_id, DramaSeries.project_id, Project.user_id)
            .select_from(model)
            .join(DramaSeries, DramaSeries.id == model.series_id)
            .join(Project, Project.id == DramaSeries.project_id)
            .where(model.id == look_id)
        )
    return (
        select(DramaCharacter.series_id, DramaSeries.project_id, Project.user_id)
        .select_from(DramaLook)
        .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
        .join(DramaSeries, DramaSeries.id == DramaCharacter.series_id)
        .join(Project, Project.id == DramaSeries.project_id)
        .where(DramaLook.id == look_id)
    )


async def _scope(db, look_id, *, lock, owner_type="look"):
    point = (await db.execute(_look_project(look_id, owner_type))).one_or_none()
    if point is None:
        raise NotFoundError("素材不存在")
    if lock:
        await project_lifecycle.lock_active(db, point.project_id)
        if point != (await db.execute(_look_project(look_id, owner_type))).one_or_none():
            raise NotFoundError("素材不存在")
    return point


async def _check_object(db, scope, media_id):
    valid = await db.scalar(
        select(MediaObject.id).where(
            MediaObject.id == media_id,
            MediaObject.owner_user_id == scope.user_id,
            MediaObject.project_id == scope.project_id,
            MediaObject.scope == "project",
            MediaObject.plugin_id == "drama",
            MediaObject.kind == "image",
            MediaObject.parent_id.is_(None),
            MediaObject.status == "ready",
            MediaObject.deleted_at.is_(None),
        )
    )
    if valid is None:
        raise NotFoundError("本作品没有这张短剧图片")


async def ensure_capacity(db: AsyncSession, look_id: int, owner_type: str = "look") -> None:
    cfg = await get_drama_settings(db)
    count = await db.scalar(
        select(func.count())
        .select_from(DramaAssetImage)
        .where(
            DramaAssetImage.owner_type == owner_type,
            DramaAssetImage.owner_id == look_id,
        )
    )
    if count >= cfg.max_images_per_asset:
        raise ConflictError(
            f"每个素材最多保留 {cfg.max_images_per_asset} 张图片，请先删除旧图",
            extra={"code": "image_history_full"},
        )


async def reserve_generation(db, look, task_id=None, prompt="", reference_image_ids=()):
    kind = owner_kind(look)
    scope = await _scope(db, look.id, lock=True, owner_type=kind)
    await ensure_capacity(db, look.id, kind)
    pending = await db.scalar(_look_images(look.id, kind).where(DramaAssetImage.status == "pending").limit(1))
    if pending is not None:
        raise ConflictError("此素材正在生成图片，请等待或取消原任务")
    row = DramaAssetImage(
        series_id=scope.series_id,
        owner_type=kind,
        owner_id=look.id,
        source="generated",
        status="pending",
        task_id=task_id,
        prompt=prompt,
        reference_image_ids=list(reference_image_ids),
        error_message="",
        is_selected=False,
    )
    db.add(row)
    await db.flush()
    return row


async def add_generated(db, look, media_id, prompt, reference_image_ids, *, task_id=None):
    """任务已完成媒体发布；同一媒体重复收尾返回原行。调用方负责提交。"""
    kind = owner_kind(look)
    scope = await _scope(db, look.id, lock=True, owner_type=kind)
    await _check_object(db, scope, media_id)
    existing = await db.scalar(select(DramaAssetImage).where(DramaAssetImage.media_object_id == media_id))
    if existing is not None:
        if (existing.series_id, existing.owner_type, existing.owner_id, existing.status, existing.task_id) != (
            scope.series_id,
            kind,
            look.id,
            "ready",
            task_id,
        ):
            raise ConflictError("图片已被其他历史记录使用")
        return existing
    base = _look_images(look.id, kind).where(DramaAssetImage.series_id == scope.series_id)
    if task_id is None:
        row = await reserve_generation(db, look, prompt=prompt, reference_image_ids=reference_image_ids)
    else:
        # 受理时已占用一个历史名额；管理员降额后，完成原预留不再增加记录数。
        row = await db.scalar(
            base.where(DramaAssetImage.task_id == task_id, DramaAssetImage.status == "pending").execution_options(
                populate_existing=True
            )
        )
        if row is None:
            raise ConflictError("图片生成记录已变化", extra={"code": "image_history_changed"})
    selected = await db.scalar(base.where(DramaAssetImage.is_selected))
    row.status = "ready"
    row.media_object_id = media_id
    row.prompt = prompt
    row.reference_image_ids = list(reference_image_ids)
    row.error_message = ""
    row.is_selected = selected is None
    await db.flush()
    return row


async def default_reference(db, look):
    if look.is_default:
        # 手工从小说带入的初始图可作为默认造型的参考；生成结果本身不递归作为参考。
        image = await db.scalar(
            _look_images(look.id).where(
                DramaAssetImage.is_selected,
                DramaAssetImage.status == "ready",
                DramaAssetImage.source == "novel",
            )
        )
        if image is not None:
            await _check_object(db, await _scope(db, look.id, lock=False), image.media_object_id)
        return image
    scope = await _scope(db, look.id, lock=False)
    image = await db.scalar(
        select(DramaAssetImage)
        .join(DramaLook, DramaLook.id == DramaAssetImage.owner_id)
        .where(
            DramaLook.character_id == look.character_id,
            DramaLook.is_default,
            DramaAssetImage.series_id == scope.series_id,
            DramaAssetImage.owner_type == "look",
            DramaAssetImage.is_selected,
            DramaAssetImage.status == "ready",
        )
    )
    if image is not None:
        await _check_object(db, scope, image.media_object_id)
    return image


async def history(db, actor, look_id, owner_type="look"):
    series, look = await authorized(db, actor, OWNER_MODELS[owner_type], look_id, write=False)
    rows = await db.scalars(
        _look_images(look.id, owner_type)
        .where(DramaAssetImage.series_id == series.id)
        .order_by(DramaAssetImage.id.desc())
    )
    return [ImageOut.model_validate(row) for row in rows]


async def _edit_row(db, actor, image_id):
    point = (
        await db.execute(
            select(DramaAssetImage.owner_type, DramaAssetImage.owner_id).where(
                DramaAssetImage.id == image_id,
            )
        )
    ).one_or_none()
    if point is None or point.owner_type not in OWNER_MODELS:
        raise NotFoundError("素材图片不存在")
    series, owner = await authorized(db, actor, OWNER_MODELS[point.owner_type], point.owner_id, write=True)
    row = await db.get(DramaAssetImage, image_id, populate_existing=True)
    if row is None or (row.series_id, row.owner_type, row.owner_id) != (series.id, point.owner_type, owner.id):
        raise NotFoundError("素材图片不存在")
    return series, owner, row


async def select_image(db, actor, image_id):
    series, look, row = await _edit_row(db, actor, image_id)
    kind = owner_kind(look)
    if row.status != "ready":
        raise ConflictError("只能选定已保存的图片")
    await _check_object(db, await _scope(db, look.id, lock=False, owner_type=kind), row.media_object_id)
    if not row.is_selected:
        await db.execute(
            update(DramaAssetImage)
            .where(
                DramaAssetImage.series_id == series.id,
                DramaAssetImage.owner_type == kind,
                DramaAssetImage.owner_id == look.id,
                DramaAssetImage.is_selected,
            )
            .values(is_selected=False)
        )
        row.is_selected = True
        await db.flush()
        await db.refresh(row)
    result = ImageOut.model_validate(row)
    await db.commit()
    return result


async def delete_image(db, actor, image_id):
    from app.plugins.drama.services.image_lifecycle import discard_image_media

    series, look, row = await _edit_row(db, actor, image_id)
    kind = owner_kind(look)
    if row.status == "pending":
        raise ConflictError("图片正在生成，请先取消任务")
    selected = row.is_selected
    await discard_image_media(db, series.project_id, [row.id])
    if selected:
        latest = await db.scalar(
            _look_images(look.id, kind)
            .where(
                DramaAssetImage.series_id == series.id,
                DramaAssetImage.status == "ready",
            )
            .order_by(DramaAssetImage.id.desc())
            .limit(1)
        )
        if latest is not None:
            latest.is_selected = True
    await db.commit()


async def library_overviews(db, series_id, look_query, owner_type="look"):
    """同一查询聚合所有造型的状态，仅返回每套的选定图和最近一次生成记录。"""
    owner = DramaAssetImage.owner_id
    ranked = (
        select(
            DramaAssetImage,
            func.count().over(partition_by=owner).label("total"),
            func.count().filter(DramaAssetImage.status == "pending").over(partition_by=owner).label("pending"),
            func.row_number().over(partition_by=owner, order_by=DramaAssetImage.id.desc()).label("rank"),
        )
        .where(DramaAssetImage.series_id == series_id, DramaAssetImage.owner_type == owner_type, owner.in_(look_query))
        .subquery()
    )
    image = aliased(DramaAssetImage, ranked)
    rows = await db.execute(
        select(image, ranked.c.total, ranked.c.pending, ranked.c.rank).where(image.is_selected | (ranked.c.rank == 1))
    )
    result = defaultdict(
        lambda: {"selected_image": None, "image_count": 0, "pending_image_count": 0, "latest_image_error": None}
    )
    for row, total, pending, rank in rows:
        summary = result[row.owner_id]
        summary.update(image_count=total, pending_image_count=pending)
        if row.is_selected:
            summary["selected_image"] = ImageOut.model_validate(row)
        if rank == 1 and row.status == "failed":
            summary["latest_image_error"] = row.error_message
    return result


async def _save_image(db, actor, owner_type, owner_id, data, *, mime, source):
    series, owner = await authorized(db, actor, OWNER_MODELS[owner_type], owner_id, write=True)
    scope = await _scope(db, owner_id, lock=False, owner_type=owner_type)
    expected = (series.id, scope.project_id, scope.user_id)
    await ensure_capacity(db, owner_id, owner_type)
    object_id = str(uuid4())

    async def guard(session):
        await plugin_state.require_enabled(session, "drama")
        current_series, _ = await authorized(session, actor, OWNER_MODELS[owner_type], owner_id, write=True)
        current = await _scope(session, owner_id, lock=False, owner_type=owner_type)
        if (current_series.id, current.project_id, current.user_id) != expected:
            raise ConflictError("素材的作品归属已变化")
        await ensure_capacity(session, owner_id, owner_type)

    async def chunks():
        yield data

    try:
        await service.store(
            db,
            owner_id=scope.user_id,
            scope="project",
            project_id=scope.project_id,
            plugin_id="drama",
            kind="image",
            mime=mime,
            source=chunks(),
            max_bytes=MAX_COVER_BYTES,
            origin="upload" if source == "uploaded" else "copy",
            object_id=object_id,
            write_guard=guard,
        )
        await guard(db)
        owner = await db.get(OWNER_MODELS[owner_type], owner_id, populate_existing=True)
        row = await add_generated(db, owner, object_id, "", [])
        row.source = source
        await db.flush()
        await db.refresh(row)
        result = ImageOut.model_validate(row)
        await db.commit()
        return result
    except BaseException:
        await db.rollback()
        # 媒体发布确认丢失也可能已经保存，使用受理时固定的 ID 收回无业务引用的原件和派生图。
        obj = await db.get(MediaObject, object_id)
        if obj is not None and (obj.project_id, obj.owner_user_id, obj.plugin_id) == expected[1:] + ("drama",):
            linked = await db.scalar(select(DramaAssetImage.id).where(DramaAssetImage.media_object_id == object_id))
            if linked is None:
                await cleanup.mark_deleted(db, [object_id])
                await db.commit()
        raise


async def upload_image(db, actor, owner_type, owner_id, file):
    await authorized(db, actor, OWNER_MODELS[owner_type], owner_id, write=True)
    data = await file.read(MAX_COVER_BYTES + 1)
    try:
        mime = validate_image(data, file.content_type)
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc
    return await _save_image(db, actor, owner_type, owner_id, data, mime=mime, source="uploaded")


async def from_novel(db, actor, owner_type, owner_id):
    series, owner = await authorized(db, actor, OWNER_MODELS[owner_type], owner_id, write=True)
    if owner_type == "look":
        character = await db.get(DramaCharacter, owner.character_id)
        kind, identifier = "character", character.novel_character_id
    elif owner_type == "scene":
        kind, identifier = "world", owner.novel_world_setting_id
    else:
        raise BadRequestError("道具尚未关联小说设定图片，请上传图片")
    if identifier is None:
        raise BadRequestError("请先关联带有缩略图的小说设定")
    image = await setting_image_service.get_book_image(db, actor, series.project_id, kind, identifier)
    return await _save_image(db, actor, owner_type, owner_id, image.data, mime=image.mime_type, source="novel")

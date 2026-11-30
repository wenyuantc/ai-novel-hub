"""画布节点的媒体上传、复制节点（含独立媒体副本）与存回流水线（资产图 / 分镜视频）。"""

import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.images import MAX_COVER_BYTES, validate_image
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, mp4, service
from app.models import Project
from app.models.media import MediaObject
from app.plugins import state as plugin_state
from app.plugins.drama.canvas_models import DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasDetailOut,
    CanvasDuplicateRequest,
    CanvasPromoteOut,
    CanvasPromoteRequest,
    CanvasResultOut,
)
from app.plugins.drama.models import (
    DramaAssetImage,
    DramaCharacter,
    DramaEpisode,
    DramaLook,
    DramaProp,
    DramaScene,
    DramaShot,
)
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import images, videos
from app.plugins.drama.video_models import DramaShotVideo

MAX_VIDEO_UPLOAD_BYTES = 200 * 1024 * 1024


async def _ensure_result_capacity(db: AsyncSession, node_id: str) -> None:
    count = await db.scalar(
        select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == node_id)
    )
    if count >= canvas_svc.MAX_RESULTS_PER_NODE:
        raise ConflictError(
            f"每个节点最多保留 {canvas_svc.MAX_RESULTS_PER_NODE} 条结果，请先删除旧结果",
            extra={"code": "canvas_result_limit"},
        )


async def upload_node_media(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, file, *, settings
) -> CanvasResultOut:
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    if node.ref_type is not None:
        raise BadRequestError("引用节点只读，不能上传文件")
    if node.type not in ("image", "video"):
        raise BadRequestError("仅图片和视频节点支持上传文件")
    await canvas_svc.require_nodes_idle(db, series.project_id, [node.id])
    await _ensure_result_capacity(db, node.id)

    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    expected = (series.id, series.project_id, owner_user_id, node.type)

    async def guard(session: AsyncSession) -> None:
        await plugin_state.require_enabled(session, "drama")
        cur_series, _, cur_node = await canvas_svc.get_canvas_node(session, actor, canvas_id, node_id, write=True)
        cur_owner = await session.scalar(select(Project.user_id).where(Project.id == cur_series.project_id))
        if (cur_series.id, cur_series.project_id, cur_owner, cur_node.type) != expected:
            raise ConflictError("画布节点归属或类型已变化")
        await _ensure_result_capacity(session, node_id)

    if node.type == "image":
        data = await file.read(MAX_COVER_BYTES + 1)
        try:
            mime = validate_image(data, file.content_type)
        except ValueError as exc:
            raise BadRequestError(str(exc)) from exc
        object_id = str(uuid4())

        async def img_chunks():
            yield data

        try:
            await service.store(
                db,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
                kind="image",
                mime=mime,
                source=img_chunks(),
                max_bytes=MAX_COVER_BYTES,
                origin="upload",
                object_id=object_id,
                write_guard=guard,
            )
            await guard(db)
            cur_node = await db.get(DramaCanvasNode, node_id, populate_existing=True)
            row = DramaCanvasResult(
                node_id=cur_node.id,
                kind="image",
                media_object_id=object_id,
                status="ready",
                source="uploaded",
                params={"filename": (file.filename or "")[:200]},
            )
            db.add(row)
            await db.flush()
            cur_node.current_result_id = row.id
            await db.flush()
            await db.refresh(row)
            out = CanvasResultOut.model_validate(row)
            await db.commit()
            return out
        except BaseException:
            await db.rollback()
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, [object_id])
            raise

    # 视频节点上传（上限 200MB）
    video_object_id = str(uuid4())
    poster_object_id: str | None = None
    with TemporaryDirectory(prefix="ainovel-canvas-upload-") as directory:
        video_path = Path(directory) / "upload.bin"
        poster_path = Path(directory) / "poster.jpg"
        total = 0
        head = bytearray()
        with video_path.open("wb") as handle:
            while chunk := await file.read(256 * 1024):
                total += len(chunk)
                if total > MAX_VIDEO_UPLOAD_BYTES:
                    raise BadRequestError("视频文件过大，上限为 200MB", extra={"code": "media_too_large"})
                if len(head) < 256:
                    head.extend(chunk[: 256 - len(head)])
                await asyncio.to_thread(handle.write, chunk)
        if total == 0:
            raise BadRequestError("上传的视频文件为空")
        detected = service._sniff(bytes(head))  # noqa: SLF001
        if detected not in ("video/mp4", "video/webm"):
            raise BadRequestError("视频格式无效，仅支持 MP4 或 WebM", extra={"code": "media_type_invalid"})

        # 优先使用 FFmpeg 探测真实时长并抽海报帧；若 MP4 头有效但 FFmpeg 不可用，则按错误明确拒绝。
        try:
            duration_ms = await ffmpeg.probe_duration(video_path, settings=settings)
        except AppError:
            if detected == "video/mp4":
                with video_path.open("rb") as handle:
                    duration_ms = await asyncio.to_thread(mp4.duration_ms, handle, total)
                if not duration_ms or duration_ms <= 0:
                    raise BadRequestError("无法识别视频时长，请上传有效的 MP4 或 WebM 视频") from None
            else:
                raise
        has_poster = False
        try:
            await ffmpeg.extract_poster(video_path, poster_path, at=min(0.5, duration_ms / 2000), settings=settings)
            has_poster = poster_path.exists() and poster_path.stat().st_size > 0
        except AppError:
            has_poster = False

        async def vid_chunks():
            with video_path.open("rb") as handle:
                while part := await asyncio.to_thread(handle.read, 256 * 1024):
                    yield part

        stored_ids = [video_object_id]
        try:
            await service.store(
                db,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
                kind="video",
                mime=detected,
                source=vid_chunks(),
                max_bytes=MAX_VIDEO_UPLOAD_BYTES,
                origin="upload",
                object_id=video_object_id,
                write_guard=guard,
            )
            if has_poster:
                poster_object_id = str(uuid4())
                stored_ids.append(poster_object_id)

                async def poster_chunks():
                    with poster_path.open("rb") as handle:
                        while part := await asyncio.to_thread(handle.read, 256 * 1024):
                            yield part

                await service.store(
                    db,
                    owner_id=owner_user_id,
                    scope="project",
                    project_id=series.project_id,
                    plugin_id="drama",
                    kind="image",
                    mime="image/jpeg",
                    source=poster_chunks(),
                    max_bytes=MAX_COVER_BYTES,
                    origin="upload",
                    object_id=poster_object_id,
                    write_guard=guard,
                )
            await guard(db)
            cur_node = await db.get(DramaCanvasNode, node_id, populate_existing=True)
            row = DramaCanvasResult(
                node_id=cur_node.id,
                kind="video",
                media_object_id=video_object_id,
                poster_object_id=poster_object_id,
                duration_ms=duration_ms,
                status="ready",
                source="uploaded",
                params={"filename": (file.filename or "")[:200]},
            )
            db.add(row)
            await db.flush()
            cur_node.current_result_id = row.id
            await db.flush()
            await db.refresh(row)
            out = CanvasResultOut.model_validate(row)
            await db.commit()
            return out
        except BaseException:
            await db.rollback()
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, stored_ids)
            raise


async def _cleanup_unlinked_objects(
    db: AsyncSession, project_id: int, owner_user_id: int, object_ids: list[str]
) -> None:
    to_mark: list[str] = []
    for oid in object_ids:
        obj = await db.get(MediaObject, oid)
        if obj is None or (obj.project_id, obj.owner_user_id, obj.plugin_id) != (project_id, owner_user_id, "drama"):
            continue
        linked = await db.scalar(
            select(DramaCanvasResult.id).where(
                (DramaCanvasResult.media_object_id == oid) | (DramaCanvasResult.poster_object_id == oid)
            )
        )
        if linked is None:
            linked = await db.scalar(select(DramaAssetImage.id).where(DramaAssetImage.media_object_id == oid))
        if linked is None:
            linked = await db.scalar(
                select(DramaShotVideo.id).where(
                    (DramaShotVideo.media_object_id == oid) | (DramaShotVideo.poster_object_id == oid)
                )
            )
        if linked is None:
            to_mark.append(oid)
    if to_mark:
        await cleanup.mark_deleted(db, to_mark)
        await db.commit()


async def promote_result(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, body: CanvasPromoteRequest
) -> CanvasPromoteOut:
    series, _, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    if node.ref_type is not None:
        raise BadRequestError("引用节点不支持存回流水线")
    if node.type == "text":
        raise BadRequestError("文本节点不支持存回素材库或分镜")
    if node.type == "image" and body.target_type not in ("look", "scene", "prop"):
        raise BadRequestError("图片节点只能存回造型、场景或道具")
    if node.type == "video" and body.target_type != "shot":
        raise BadRequestError("视频节点只能存回分镜")

    result_id = body.result_id if body.result_id is not None else node.current_result_id
    if result_id is None:
        raise BadRequestError("节点尚无可供存回的已完成结果")
    row = await db.get(DramaCanvasResult, result_id, populate_existing=True)
    if row is None or row.node_id != node.id:
        raise NotFoundError("画布结果不存在")
    if row.status != "ready" or not row.media_object_id:
        raise BadRequestError("只能存回已完成的结果")

    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))

    if node.type == "image":
        await _require_same_series_target(db, series.id, body.target_type, body.target_id)
        await images.ensure_capacity(db, body.target_id, body.target_type)
        src_obj = await videos.require_object(db, series.project_id, row.media_object_id, "image")
        copied_id: str | None = None
        try:
            copied = await service.copy(
                db,
                src_obj,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
            )
            copied_id = copied.id
            # copy() 内部已提交，在作品写锁下重验归属、目标与容量后再插入新资产图行（不自动选定！）
            cur_series, _, _ = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
            await _require_same_series_target(db, cur_series.id, body.target_type, body.target_id)
            await images.ensure_capacity(db, body.target_id, body.target_type)
            prompt = ""
            if isinstance(row.params, dict) and isinstance(row.params.get("prompt"), str):
                prompt = row.params["prompt"]
            asset_image = DramaAssetImage(
                series_id=cur_series.id,
                owner_type=body.target_type,
                owner_id=body.target_id,
                media_object_id=copied.id,
                source=row.source,
                status="ready",
                prompt=prompt,
                reference_image_ids=[],
                error_message="",
                is_selected=False,
            )
            db.add(asset_image)
            await db.flush()
            out = CanvasPromoteOut(
                target_type=body.target_type,
                target_id=body.target_id,
                asset_image_id=asset_image.id,
                media_object_id=copied.id,
            )
            await db.commit()
            return out
        except BaseException:
            await db.rollback()
            if copied_id:
                await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, [copied_id])
            raise

    # 视频结果存回分镜的新版本（不自动选定！）
    await _require_same_series_target(db, series.id, "shot", body.target_id)
    await videos.require_capacity(db, body.target_id)
    if not row.duration_ms or row.duration_ms <= 0:
        raise BadRequestError("视频结果缺少有效时长，无法存回分镜")
    src_video = await videos.require_object(db, series.project_id, row.media_object_id, "video")
    src_poster = (
        await videos.require_object(db, series.project_id, row.poster_object_id, "image")
        if row.poster_object_id
        else None
    )
    copied_ids: list[str] = []
    try:
        copied_video = await service.copy(
            db,
            src_video,
            owner_id=owner_user_id,
            scope="project",
            project_id=series.project_id,
            plugin_id="drama",
        )
        copied_ids.append(copied_video.id)
        copied_poster_id: str | None = None
        if src_poster is not None:
            copied_poster = await service.copy(
                db,
                src_poster,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
            )
            copied_poster_id = copied_poster.id
            copied_ids.append(copied_poster_id)

        cur_series, _, _ = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
        await _require_same_series_target(db, cur_series.id, "shot", body.target_id)
        await videos.require_capacity(db, body.target_id)
        version = DramaShotVideo(
            shot_id=body.target_id,
            status="ready",
            media_object_id=copied_video.id,
            poster_object_id=copied_poster_id,
            duration_ms=row.duration_ms,
            params={
                "source": "drama_canvas",
                "canvas_id": canvas_id,
                "node_id": node_id,
                "result_id": row.id,
                "prompt": row.params.get("prompt", "") if isinstance(row.params, dict) else "",
            },
            error_message="",
            is_selected=False,
        )
        db.add(version)
        await db.flush()
        out = CanvasPromoteOut(
            target_type="shot",
            target_id=body.target_id,
            shot_video_id=version.id,
            media_object_id=copied_video.id,
            poster_object_id=copied_poster_id,
        )
        await db.commit()
        return out
    except BaseException:
        await db.rollback()
        if copied_ids:
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, copied_ids)
        raise


async def _require_same_series_target(db: AsyncSession, series_id: int, target_type: str, target_id: int) -> None:
    if target_type == "look":
        found = await db.scalar(
            select(DramaLook.id)
            .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
            .where(DramaLook.id == target_id, DramaCharacter.series_id == series_id)
        )
    elif target_type == "scene":
        found = await db.scalar(
            select(DramaScene.id).where(DramaScene.id == target_id, DramaScene.series_id == series_id)
        )
    elif target_type == "prop":
        found = await db.scalar(
            select(DramaProp.id).where(DramaProp.id == target_id, DramaProp.series_id == series_id)
        )
    else:
        found = await db.scalar(
            select(DramaShot.id)
            .join(DramaEpisode, DramaEpisode.id == DramaShot.episode_id)
            .where(DramaShot.id == target_id, DramaEpisode.series_id == series_id)
        )
    if found is None:
        raise NotFoundError("目标素材或分镜不存在，或不属于当前短剧")


async def duplicate_node(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, body: CanvasDuplicateRequest
) -> CanvasDetailOut:
    """复制节点及其当前展示结果（媒体文件以独立副本复制）。"""
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if node_count >= canvas_svc.MAX_NODES_PER_CANVAS:
        raise BadRequestError(
            f"单块画布最多包含 {canvas_svc.MAX_NODES_PER_CANVAS} 个节点", extra={"code": "canvas_node_limit"}
        )
    new_id = body.id or str(uuid4())
    if await db.get(DramaCanvasNode, new_id) is not None:
        raise ConflictError("节点标识已存在")

    cur_result: DramaCanvasResult | None = None
    if src.ref_type is None and src.current_result_id is not None:
        candidate = await db.get(DramaCanvasResult, src.current_result_id)
        if candidate is not None and candidate.node_id == src.id and candidate.status == "ready":
            cur_result = candidate

    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    copied_ids: list[str] = []
    copied_media_id: str | None = None
    copied_poster_id: str | None = None

    try:
        if cur_result is not None and cur_result.kind in ("image", "video") and cur_result.media_object_id:
            src_media = await videos.require_object(
                db, series.project_id, cur_result.media_object_id, cur_result.kind
            )
            copied_media = await service.copy(
                db,
                src_media,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
            )
            copied_media_id = copied_media.id
            copied_ids.append(copied_media_id)
            if cur_result.poster_object_id:
                src_poster = await videos.require_object(db, series.project_id, cur_result.poster_object_id, "image")
                copied_poster = await service.copy(
                    db,
                    src_poster,
                    owner_id=owner_user_id,
                    scope="project",
                    project_id=series.project_id,
                    plugin_id="drama",
                )
                copied_poster_id = copied_poster.id
                copied_ids.append(copied_poster_id)

        series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
        node_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
        )
        if node_count >= canvas_svc.MAX_NODES_PER_CANVAS:
            raise BadRequestError(
                f"单块画布最多包含 {canvas_svc.MAX_NODES_PER_CANVAS} 个节点", extra={"code": "canvas_node_limit"}
            )
        clone = DramaCanvasNode(
            id=new_id,
            canvas_id=canvas.id,
            type=src.type,
            x=body.x if body.x is not None else src.x + 40.0,
            y=body.y if body.y is not None else src.y + 40.0,
            width=src.width,
            height=src.height,
            ref_type=src.ref_type,
            ref_id=src.ref_id,
            text=src.text,
            settings=dict(src.settings or {}),
        )
        db.add(clone)
        await db.flush()
        if cur_result is not None:
            cloned_res = DramaCanvasResult(
                node_id=clone.id,
                kind=cur_result.kind,
                text=cur_result.text if cur_result.kind == "text" else "",
                media_object_id=copied_media_id,
                poster_object_id=copied_poster_id,
                duration_ms=cur_result.duration_ms,
                status="ready",
                source=cur_result.source,
                params=dict(cur_result.params or {}),
            )
            db.add(cloned_res)
            await db.flush()
            clone.current_result_id = cloned_res.id
        canvas.revision += 1
        await db.flush()
        await db.refresh(canvas)
        detail = await canvas_svc.build_canvas_detail(db, series, canvas)
        await db.commit()
        return detail
    except BaseException:
        await db.rollback()
        if copied_ids:
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, copied_ids)
        raise

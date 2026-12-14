"""画布节点的媒体上传、复制节点（含独立媒体副本）与存回流水线（资产图 / 分镜视频）。"""

import asyncio
import json
import struct
from contextlib import aclosing
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from fastapi.exceptions import RequestValidationError
from PIL import Image, ImageFile
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.images import MAX_COVER_BYTES, validate_image
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, mp4, service
from app.models import Project
from app.models.media import MediaObject
from app.plugins import state as plugin_state
from app.plugins.drama.canvas_models import DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasDetailOut,
    CanvasDuplicateRequest,
    CanvasExtractFrameOut,
    CanvasExtractFrameRequest,
    CanvasPromoteOut,
    CanvasPromoteRequest,
    CanvasResultOut,
    CanvasStage3DRenderOut,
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
from app.plugins.drama.services import canvas_refs, canvas_stage3d, canvas_stage3d_anim, images, videos
from app.plugins.drama.services.canvas_collab import queue_canvas_changed
from app.plugins.drama.settings import get_drama_settings
from app.plugins.drama.video_models import DramaShotVideo

MAX_VIDEO_UPLOAD_BYTES = 200 * 1024 * 1024
MAX_AUDIO_UPLOAD_BYTES = 50 * 1024 * 1024
ALLOWED_AUDIO_UPLOAD_MIMES = frozenset({"audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm"})


async def _ensure_result_capacity(db: AsyncSession, node_id: str) -> None:
    limits = await get_drama_settings(db)
    count = await db.scalar(
        select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == node_id)
    )
    if count >= limits.max_results_per_node:
        raise ConflictError(
            f"每个节点最多保留 {limits.max_results_per_node} 条结果，请先删除旧结果",
            extra={"code": "canvas_result_limit"},
        )


async def upload_node_media(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, file, *, settings
) -> CanvasResultOut:
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    if node.ref_type is not None:
        raise BadRequestError("引用节点只读，不能上传文件")
    if node.type not in ("image", "video", "audio"):
        raise BadRequestError("仅图片、视频和音频节点支持上传文件")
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
            queue_canvas_changed(
                db,
                canvas_id=canvas.id,
                project_id=series.project_id,
                revision=canvas.revision,
                reason="result",
                actor_id=actor,
                node_ids=[cur_node.id],
            )
            await db.commit()
            return out
        except BaseException:
            await db.rollback()
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, [object_id])
            raise

    if node.type == "audio":
        audio_object_id = str(uuid4())
        with TemporaryDirectory(prefix="ainovel-canvas-audio-") as directory:
            audio_path = Path(directory) / "upload.bin"
            total = 0
            head = bytearray()
            with audio_path.open("wb") as handle:
                while chunk := await file.read(256 * 1024):
                    total += len(chunk)
                    if total > MAX_AUDIO_UPLOAD_BYTES:
                        raise BadRequestError("音频文件过大，上限为 50MB", extra={"code": "media_too_large"})
                    if len(head) < 256:
                        head.extend(chunk[: 256 - len(head)])
                    await asyncio.to_thread(handle.write, chunk)
            if total == 0:
                raise BadRequestError("上传的音频文件为空")
            detected = service._sniff(bytes(head))  # noqa: SLF001
            if detected == "video/webm":
                detected = "audio/webm"
            if detected not in ALLOWED_AUDIO_UPLOAD_MIMES:
                raise BadRequestError(
                    "音频格式无效，仅支持 MP3、WAV、M4A、OGG 或 WebM",
                    extra={"code": "media_type_invalid"},
                )
            try:
                duration_ms = await ffmpeg.probe_audio_duration(audio_path, settings=settings)
            except AppError:
                if detected == "audio/wav":
                    with audio_path.open("rb") as handle:
                        duration_ms = await asyncio.to_thread(service._wav_duration, handle)  # noqa: SLF001
                    if not duration_ms or duration_ms <= 0:
                        raise BadRequestError("无法识别音频时长，请上传有效的音频文件") from None
                else:
                    raise
            try:
                waveform = await ffmpeg.extract_audio_waveform(audio_path, bars=32, settings=settings)
            except AppError:
                waveform = [0.25] * 32

            async def audio_chunks():
                with audio_path.open("rb") as handle:
                    while part := await asyncio.to_thread(handle.read, 256 * 1024):
                        yield part

            try:
                await service.store(
                    db,
                    owner_id=owner_user_id,
                    scope="project",
                    project_id=series.project_id,
                    plugin_id="drama",
                    kind="audio",
                    mime=detected,
                    source=audio_chunks(),
                    max_bytes=MAX_AUDIO_UPLOAD_BYTES,
                    origin="upload",
                    object_id=audio_object_id,
                    duration_ms=duration_ms,
                    write_guard=guard,
                )
                await guard(db)
                cur_node = await db.get(DramaCanvasNode, node_id, populate_existing=True)
                upload_settings = cur_node.settings or {}
                upload_mode = upload_settings.get("audio_mode")
                if upload_mode not in ("tts", "bgm", "sfx"):
                    upload_mode = "tts"
                upload_params = {
                    "filename": (file.filename or "")[:200],
                    "waveform": waveform,
                    "audio_mode": upload_mode,
                }
                if upload_mode == "sfx":
                    upload_params["audio_options"] = {"loop": bool(upload_settings.get("loop"))}
                row = DramaCanvasResult(
                    node_id=cur_node.id,
                    kind="audio",
                    media_object_id=audio_object_id,
                    duration_ms=duration_ms,
                    status="ready",
                    source="uploaded",
                    params=upload_params,
                )
                db.add(row)
                await db.flush()
                cur_node.current_result_id = row.id
                await db.flush()
                await db.refresh(row)
                out = CanvasResultOut.model_validate(row)
                queue_canvas_changed(
                    db,
                    canvas_id=canvas.id,
                    project_id=series.project_id,
                    revision=canvas.revision,
                    reason="result",
                    actor_id=actor,
                    node_ids=[cur_node.id],
                )
                await db.commit()
                return out
            except BaseException:
                await db.rollback()
                await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, [audio_object_id])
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
            queue_canvas_changed(
                db,
                canvas_id=canvas.id,
                project_id=series.project_id,
                revision=canvas.revision,
                reason="result",
                actor_id=actor,
                node_ids=[cur_node.id],
            )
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


async def attach_promoted_asset_image(
    db: AsyncSession,
    *,
    series_id: int,
    target_type: str,
    target_id: int,
    media_object_id: str,
    source: str,
    prompt: str,
    select: bool,
) -> DramaAssetImage:
    """在已提交/已提升为 ready 的媒体对象上创建资产图行（纯 DB、不提交事务）。"""
    if select:
        await db.execute(
            update(DramaAssetImage)
            .where(
                DramaAssetImage.owner_type == target_type,
                DramaAssetImage.owner_id == target_id,
                DramaAssetImage.is_selected,
            )
            .values(is_selected=False)
        )
        await db.flush()
    asset_source = source if source in ("generated", "uploaded") else "generated"
    asset_image = DramaAssetImage(
        series_id=series_id,
        owner_type=target_type,
        owner_id=target_id,
        media_object_id=media_object_id,
        source=asset_source,
        status="ready",
        prompt=prompt,
        reference_image_ids=[],
        error_message="",
        is_selected=bool(select),
    )
    db.add(asset_image)
    await db.flush()
    return asset_image


async def attach_promoted_shot_video(
    db: AsyncSession,
    *,
    shot_id: int,
    canvas_id: int,
    node_id: str,
    result_id: int,
    media_object_id: str,
    poster_object_id: str | None,
    duration_ms: int,
    prompt: str,
    select: bool,
) -> DramaShotVideo:
    """在已提交/已提升为 ready 的媒体对象上创建分镜视频版本行（纯 DB、不提交事务）。"""
    if select:
        await db.execute(
            update(DramaShotVideo)
            .where(DramaShotVideo.shot_id == shot_id, DramaShotVideo.is_selected)
            .values(is_selected=False)
        )
        await db.flush()
    version = DramaShotVideo(
        shot_id=shot_id,
        status="ready",
        media_object_id=media_object_id,
        poster_object_id=poster_object_id,
        duration_ms=duration_ms,
        params={
            "source": "drama_canvas",
            "canvas_id": canvas_id,
            "node_id": node_id,
            "result_id": result_id,
            "prompt": prompt,
        },
        error_message="",
        is_selected=bool(select),
    )
    db.add(version)
    await db.flush()
    return version


async def promote_result(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, body: CanvasPromoteRequest
) -> CanvasPromoteOut:
    series, _, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    if node.ref_type is not None:
        raise BadRequestError("引用节点不支持存回流水线")
    if node.type not in ("image", "video"):
        raise BadRequestError("仅图片或视频节点支持存回素材库或分镜")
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
        await require_same_series_target(db, series.id, body.target_type, body.target_id)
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
            # copy() 内部已提交，在作品写锁下重验归属、目标与容量后再插入新资产图行
            cur_series, _, _ = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
            await require_same_series_target(db, cur_series.id, body.target_type, body.target_id)
            await images.ensure_capacity(db, body.target_id, body.target_type)
            prompt = ""
            if isinstance(row.params, dict) and isinstance(row.params.get("prompt"), str):
                prompt = row.params["prompt"]
            asset_image = await attach_promoted_asset_image(
                db,
                series_id=cur_series.id,
                target_type=body.target_type,
                target_id=body.target_id,
                media_object_id=copied.id,
                source=row.source,
                prompt=prompt,
                select=bool(body.select),
            )
            out = CanvasPromoteOut(
                target_type=body.target_type,
                target_id=body.target_id,
                asset_image_id=asset_image.id,
                media_object_id=copied.id,
                is_selected=bool(body.select),
            )
            await db.commit()
            return out
        except BaseException:
            await db.rollback()
            if copied_id:
                await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, [copied_id])
            raise

    # 视频结果存回分镜的新版本（不自动选定！）
    await require_same_series_target(db, series.id, "shot", body.target_id)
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
        await require_same_series_target(db, cur_series.id, "shot", body.target_id)
        await videos.require_capacity(db, body.target_id)
        version = await attach_promoted_shot_video(
            db,
            shot_id=body.target_id,
            canvas_id=canvas_id,
            node_id=node_id,
            result_id=row.id,
            media_object_id=copied_video.id,
            poster_object_id=copied_poster_id,
            duration_ms=row.duration_ms,
            prompt=row.params.get("prompt", "") if isinstance(row.params, dict) else "",
            select=bool(body.select),
        )
        out = CanvasPromoteOut(
            target_type="shot",
            target_id=body.target_id,
            shot_video_id=version.id,
            media_object_id=copied_video.id,
            poster_object_id=copied_poster_id,
            is_selected=bool(body.select),
        )
        await db.commit()
        return out
    except BaseException:
        await db.rollback()
        if copied_ids:
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, copied_ids)
        raise


async def require_same_series_target(db: AsyncSession, series_id: int, target_type: str, target_id: int) -> None:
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
    limits = await get_drama_settings(db)
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if node_count >= limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
        )
    if src.ref_type is None:
        canvas_svc.validate_duration_settings(src.type, src.settings or {}, limits)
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
        if cur_result is not None and cur_result.kind in ("image", "video", "audio") and cur_result.media_object_id:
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
        limits = await get_drama_settings(db)
        if node_count >= limits.max_nodes_per_canvas:
            raise BadRequestError(
                f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
            )
        if src.ref_type is None:
            canvas_svc.validate_duration_settings(src.type, src.settings or {}, limits)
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
            settings=deepcopy(src.settings or {}),
        )
        db.add(clone)
        await db.flush()
        if cur_result is not None:
            cloned_source = cur_result.source
            cloned_params = deepcopy(cur_result.params or {})
            # 复制 3D 派生参考图或 3D 预演视频时不带入父 stage3d 入边，显式转为独立副本避免误触发只读/stale 错配
            if src.type in ("image", "video") and cur_result.source == "rendered":
                cloned_source = "uploaded"
                for stale_key in (
                    "from_node_id",
                    "scene_fingerprint",
                    "animation_fingerprint",
                    "render_kind",
                    "time_ms",
                    "frame_label",
                    "client_request_id",
                ):
                    cloned_params.pop(stale_key, None)
                cloned_params["detached_from_stage3d"] = True
            cloned_res = DramaCanvasResult(
                node_id=clone.id,
                kind=cur_result.kind,
                text=cur_result.text if cur_result.kind in ("text", "script") else "",
                media_object_id=copied_media_id,
                poster_object_id=copied_poster_id,
                duration_ms=cur_result.duration_ms,
                status="ready",
                source=cloned_source,
                params=cloned_params,
            )
            db.add(cloned_res)
            await db.flush()
            clone.current_result_id = cloned_res.id
        canvas.revision += 1
        await db.flush()
        await db.refresh(canvas)
        detail = await canvas_svc.build_canvas_detail(db, series, canvas)
        queue_canvas_changed(
            db,
            canvas_id=canvas.id,
            project_id=series.project_id,
            revision=canvas.revision,
            reason="structure",
            actor_id=actor,
            node_ids=[clone.id],
        )
        await db.commit()
        return detail
    except BaseException:
        await db.rollback()
        if copied_ids:
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, copied_ids)
        raise


def _build_continuation_prompt(prev_prompt: str) -> str:
    cleaned = prev_prompt.strip()
    if not cleaned:
        return "承接上一镜头尾帧画面，自然推进后续 3 秒的人物动作、神态变化与连贯运镜"
    snippet = cleaned[:1800]
    return (
        "【承接上镜尾帧续拍（+3秒剧情推演）】保持首帧画面中的人物外貌、服装与场景光影完全一致，"
        f"自然延续动作与镜头推进。\n上镜参考：{snippet}"
    )


async def extract_video_frame(
    db: AsyncSession,
    actor: int,
    canvas_id: int,
    node_id: str,
    body: CanvasExtractFrameRequest,
    *,
    settings,
) -> CanvasExtractFrameOut:
    """从就绪视频节点抽取尾帧/首帧/指定时刻帧，生成图片节点并可选自动连接至下一镜头视频节点。"""
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    limits = await get_drama_settings(db)
    if src.type != "video":
        raise BadRequestError("仅视频节点支持抽帧续拍")
    if body.spawn_next_video:
        canvas_svc.validate_duration_settings("video", src.settings or {}, limits)
    needed = 2 if body.spawn_next_video else 1
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if (node_count or 0) + needed > limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
        )

    video_object_id: str | None = None
    prev_prompt = src.text or ""
    if src.ref_type == "shot":
        refs = await canvas_refs.resolve_nodes(db, series, [src])
        ref = refs.get(src.id)
        if ref is None or ref.deleted or not ref.media_object_id:
            raise BadRequestError("该分镜引用尚无可用视频，无法抽帧")
        video_object_id = ref.media_object_id
        prev_prompt = ref.prompt or prev_prompt
    else:
        if src.current_result_id is None:
            raise BadRequestError("该视频节点尚无已完成的视频结果")
        res = await db.get(DramaCanvasResult, src.current_result_id, populate_existing=True)
        if res is None or res.node_id != src.id or res.status != "ready" or not res.media_object_id:
            raise BadRequestError("该视频节点尚无已完成的视频结果")
        video_object_id = res.media_object_id
        if isinstance(res.params, dict) and isinstance(res.params.get("prompt"), str) and res.params["prompt"].strip():
            prev_prompt = res.params["prompt"]

    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    src_video_obj = await videos.require_object(db, series.project_id, video_object_id, "video")
    frame_object_id = str(uuid4())

    with TemporaryDirectory(prefix="ainovel-canvas-frame-") as directory:
        video_path = Path(directory) / "source.mp4"
        frame_path = Path(directory) / "frame.jpg"
        with video_path.open("wb") as handle:
            async with aclosing(await service.open_range(db, src_video_obj)) as chunks:
                async for chunk in chunks:
                    await asyncio.to_thread(handle.write, chunk)
        at_seconds = await ffmpeg.extract_frame(
            video_path, frame_path, position=body.position, settings=settings
        )
        if not frame_path.exists() or frame_path.stat().st_size == 0:
            raise BadRequestError("抽帧失败，请检查视频文件是否完整")

        async def frame_chunks():
            with frame_path.open("rb") as handle:
                while part := await asyncio.to_thread(handle.read, 256 * 1024):
                    yield part

        async def guard(session: AsyncSession) -> None:
            await plugin_state.require_enabled(session, "drama")
            await canvas_svc.get_canvas_node(session, actor, canvas_id, node_id, write=True)

        try:
            await service.store(
                db,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
                kind="image",
                mime="image/jpeg",
                source=frame_chunks(),
                max_bytes=MAX_COVER_BYTES,
                origin="generated",
                object_id=frame_object_id,
                write_guard=guard,
            )
            series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
            node_count = await db.scalar(
                select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
            )
            limits = await get_drama_settings(db)
            if (node_count or 0) + needed > limits.max_nodes_per_canvas:
                raise BadRequestError(
                    f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点",
                    extra={"code": "canvas_node_limit"},
                )

            label_pos = (
                "尾帧" if body.position == "last" else ("首帧" if body.position == "first" else f"{at_seconds:.1f}s帧")
            )
            img_node_id = str(uuid4())
            img_node = DramaCanvasNode(
                id=img_node_id,
                canvas_id=canvas.id,
                group_id=src.group_id,
                type="image",
                x=src.x + (src.width or 280.0) + 70.0,
                y=src.y,
                text=f"抽取自上镜{label_pos}",
                settings={},
            )
            db.add(img_node)
            await db.flush()
            img_result = DramaCanvasResult(
                node_id=img_node_id,
                kind="image",
                media_object_id=frame_object_id,
                status="ready",
                source="extracted",
                params={
                    "from_video_node_id": src.id,
                    "from_video_object_id": video_object_id,
                    "position": body.position,
                    "at_seconds": round(at_seconds, 3),
                },
            )
            db.add(img_result)
            await db.flush()
            img_node.current_result_id = img_result.id

            video_node_id: str | None = None
            predicted_prompt = _build_continuation_prompt(prev_prompt) if body.predict_next_prompt else ""
            if body.spawn_next_video:
                video_node_id = str(uuid4())
                inherited = {
                    k: v
                    for k, v in (src.settings or {}).items()
                    if k in ("aspect_ratio", "duration_seconds", "resolution", "ai_config_id", "generate_audio")
                }
                canvas_svc.validate_duration_settings("video", inherited, limits)
                vid_node = DramaCanvasNode(
                    id=video_node_id,
                    canvas_id=canvas.id,
                    group_id=src.group_id,
                    type="video",
                    x=img_node.x + 340.0,
                    y=src.y,
                    text=predicted_prompt,
                    settings=inherited,
                )
                db.add(vid_node)
                await db.flush()
                db.add(
                    DramaCanvasEdge(
                        canvas_id=canvas.id,
                        source_id=img_node_id,
                        target_id=video_node_id,
                        role="first_frame",
                    )
                )

            canvas.revision += 1
            await db.flush()
            await db.refresh(canvas)
            detail = await canvas_svc.build_canvas_detail(db, series, canvas)
            queue_canvas_changed(
                db,
                canvas_id=canvas.id,
                project_id=series.project_id,
                revision=canvas.revision,
                reason="structure",
                actor_id=actor,
                node_ids=[nid for nid in (img_node_id, video_node_id) if nid],
            )
            await db.commit()
            return CanvasExtractFrameOut(
                image_node_id=img_node_id,
                video_node_id=video_node_id,
                media_object_id=frame_object_id,
                predicted_prompt=predicted_prompt,
                canvas=detail,
            )
        except BaseException:
            await db.rollback()
            await _cleanup_unlinked_objects(db, series.project_id, owner_user_id, [frame_object_id])
            raise


def _parse_stage3d_render_meta(raw_meta: str) -> canvas_stage3d.Stage3DRenderMetaIn:
    if len(raw_meta) > 32768:
        raise RequestValidationError(
            [{"type": "string_too_long", "loc": ("body", "meta"), "msg": "3D 渲染元数据超过 32KB 上限"}]
        )
    try:
        parsed_json = json.loads(raw_meta)
    except json.JSONDecodeError as exc:
        raise RequestValidationError(
            [{"type": "json_invalid", "loc": ("body", "meta"), "msg": "3D 渲染元数据必须为合法 JSON"}]
        ) from exc
    if not isinstance(parsed_json, dict):
        raise RequestValidationError(
            [{"type": "dict_type", "loc": ("body", "meta"), "msg": "3D 渲染元数据必须为 JSON 对象"}]
        )
    try:
        return canvas_stage3d.Stage3DRenderMetaIn.model_validate(parsed_json)
    except ValidationError as exc:
        errors = [{**err, "loc": ("body", "meta", *err.get("loc", ()))} for err in exc.errors()]
        raise RequestValidationError(errors) from exc


def _resolve_stage3d_camera(
    node: DramaCanvasNode,
    camera_id: str,
    channel: str,
    expected_fp: str,
    *,
    time_ms: int | None = None,
) -> tuple[dict, dict, str]:
    """基于数据库权威 stage3d 配置核验机位存在性与场景/时刻指纹，防止将旧图错误标为新场景有效。"""
    raw_stage3d = (node.settings or {}).get("stage3d")
    if not isinstance(raw_stage3d, dict):
        raise BadRequestError("3D 导演台节点缺少有效的场景配置")
    try:
        stage3d = canvas_stage3d.dump_stage3d_settings(canvas_stage3d.Stage3DSettings.model_validate(raw_stage3d))
    except ValidationError as exc:
        raise BadRequestError("3D 导演台场景配置格式无效") from exc
    if time_ms is not None:
        anim = stage3d.get("animation")
        if not isinstance(anim, dict):
            raise ConflictError(
                "3D 导演台尚未配置动画时间轴，请保存后重新采样关键帧",
                extra={"code": "stage3d_scene_changed"},
            )
        if time_ms > int(anim.get("duration_ms", 0)):
            raise BadRequestError("关键帧采样时刻超过动画总时长")
    camera = next((c for c in stage3d["cameras"] if c["id"] == camera_id), None)
    if camera is None:
        raise ConflictError("所选 3D 机位不存在或已被删除，请刷新舞台后重试", extra={"code": "stage3d_camera_missing"})
    auth_fp = canvas_stage3d_anim.compute_stage3d_frame_fingerprint(stage3d, camera_id, channel, time_ms)
    if auth_fp is None or auth_fp != expected_fp:
        raise ConflictError(
            "3D 导演台布景、机位或关键帧已发生变更，请保存并重新渲染当前机位",
            extra={"code": "stage3d_scene_changed"},
        )
    if time_ms is not None:
        eval_stage = canvas_stage3d_anim.evaluate_stage3d_at_time(stage3d, time_ms)
        camera = next((c for c in eval_stage["cameras"] if c["id"] == camera_id), camera)
    return stage3d, camera, auth_fp


def _resolve_stage3d_animation_camera(
    node: DramaCanvasNode,
    camera_id: str,
    channel: str,
    fps: int,
    duration_ms: int,
    expected_fp: str,
) -> tuple[dict, dict, str]:
    """基于数据库权威 stage3d.animation 核验动画导出指纹、时长与帧率。"""
    raw_stage3d = (node.settings or {}).get("stage3d")
    if not isinstance(raw_stage3d, dict):
        raise BadRequestError("3D 导演台节点缺少有效的场景配置")
    try:
        stage3d = canvas_stage3d.dump_stage3d_settings(canvas_stage3d.Stage3DSettings.model_validate(raw_stage3d))
    except ValidationError as exc:
        raise BadRequestError("3D 导演台场景配置格式无效") from exc
    anim = stage3d.get("animation")
    if not isinstance(anim, dict):
        raise BadRequestError("3D 导演台尚未配置关键帧动画，无法导出预演视频")
    if int(anim["duration_ms"]) != duration_ms or int(anim["fps"]) != fps:
        raise ConflictError(
            "3D 动画时长或帧率已发生变更，请保存舞台后重新导出",
            extra={"code": "stage3d_scene_changed"},
        )
    camera = next((c for c in stage3d["cameras"] if c["id"] == camera_id), None)
    if camera is None:
        raise ConflictError("所选 3D 机位不存在或已被删除，请刷新舞台后重试", extra={"code": "stage3d_camera_missing"})
    auth_fp = canvas_stage3d_anim.compute_stage3d_animation_fingerprint(stage3d, camera_id, channel, fps)
    if auth_fp is None or auth_fp != expected_fp:
        raise ConflictError(
            "3D 导演台动画关键帧或机位已发生变更，请保存舞台后重新导出",
            extra={"code": "stage3d_scene_changed"},
        )
    return stage3d, camera, auth_fp


async def _pick_derived_node_pos(
    db: AsyncSession, canvas_id: int, src: DramaCanvasNode, target_x: float | None, target_y: float | None
) -> tuple[float, float]:
    if target_x is not None and target_y is not None:
        return target_x, target_y
    siblings = list(
        await db.scalars(
            select(DramaCanvasEdge.target_id).where(
                DramaCanvasEdge.canvas_id == canvas_id, DramaCanvasEdge.source_id == src.id
            )
        )
    )
    offset = len(siblings)
    return src.x + (src.width or 320.0) + 120.0, src.y + offset * 280.0


async def save_stage3d_render(
    db: AsyncSession,
    sessionmaker,
    actor: int,
    canvas_id: int,
    node_id: str,
    file,
    raw_meta: str,
) -> CanvasStage3DRenderOut:
    """两阶段无锁暂存上传 3D 离屏渲染图（Clay/Depth）：
    阶段 A 短读预检并校验图片字节；阶段 B 锁外 store_staged 写入 pending；
    阶段 C 在业务写锁内全量重验（权限/插件/节点/权威机位指纹/动态配额）并原子 promote_staged + 落盘。
    """
    meta = _parse_stage3d_render_meta(raw_meta)

    # 阶段 A：无锁前置读与校验（完成后立刻 rollback 释放只读快照）
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=False)
    await plugin_state.require_enabled(db, "drama")
    if node.ref_type is not None or node.type != "stage3d":
        raise BadRequestError("仅 3D 导演台节点支持保存离屏渲染图")
    if meta.expected_revision is not None and canvas.revision != meta.expected_revision:
        raise ConflictError("画布修订号已变更，请刷新后重新渲染", extra={"code": "stale_revision"})
    _resolve_stage3d_camera(
        node, meta.camera_id, meta.channel, meta.rendered_scene_fingerprint, time_ms=meta.time_ms
    )
    limits = await get_drama_settings(db)
    if meta.output_mode == "current_node":
        await _ensure_result_capacity(db, node.id)
    elif meta.target_node_id is not None:
        target_existing = await db.get(DramaCanvasNode, meta.target_node_id)
        if (
            target_existing is None
            or target_existing.canvas_id != canvas.id
            or target_existing.type != "image"
            or target_existing.ref_type is not None
        ):
            raise NotFoundError("目标派生图片节点不存在")
        await _ensure_result_capacity(db, target_existing.id)
    else:
        node_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
        )
        if (node_count or 0) >= limits.max_nodes_per_canvas:
            raise BadRequestError(
                f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
            )
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    project_id = series.project_id
    series_id = series.id
    await db.rollback()

    data = await file.read(MAX_COVER_BYTES + 1)
    try:
        mime = validate_image(data, file.content_type)
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc

    async def img_chunks():
        yield data

    async def pre_store_guard(session: AsyncSession) -> None:
        await plugin_state.require_enabled(session, "drama")
        cur_series, _, cur_node = await canvas_svc.get_canvas_node(session, actor, canvas_id, node_id, write=True)
        cur_owner = await session.scalar(select(Project.user_id).where(Project.id == cur_series.project_id))
        if (cur_series.id, cur_series.project_id, cur_owner, cur_node.type) != (
            series_id, project_id, owner_user_id, "stage3d"
        ):
            raise ConflictError("画布节点归属或类型已变化")

    # 阶段 B：锁外暂存上传（status='pending'，不提前提交 ready）
    object_id = str(uuid4())
    staged_id: str | None = None
    expected_rows = 0
    promoted_committed = False
    try:
        staged_obj, expected_rows = await service.store_staged(
            db,
            owner_id=owner_user_id,
            scope="project",
            project_id=project_id,
            plugin_id="drama",
            kind="image",
            mime=mime,
            source=img_chunks(),
            max_bytes=MAX_COVER_BYTES,
            origin="upload",
            object_id=object_id,
            write_guard=pre_store_guard,
        )
        staged_id = staged_obj.id

        # 阶段 C：单一业务写锁事务内全量重验 + 原子 promote_staged + 写业务表
        await plugin_state.require_enabled(db, "drama")
        cur_series, cur_canvas, cur_node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
        cur_owner = await db.scalar(select(Project.user_id).where(Project.id == cur_series.project_id))
        if (cur_series.id, cur_series.project_id, cur_owner) != (series_id, project_id, owner_user_id):
            raise ConflictError("画布归属已变化，请重试")
        if cur_node.ref_type is not None or cur_node.type != "stage3d":
            raise ConflictError("节点类型已变化，请刷新后重试")
        if meta.expected_revision is not None and cur_canvas.revision != meta.expected_revision:
            raise ConflictError("画布修订号已变更，请刷新后重新渲染", extra={"code": "stale_revision"})

        stage3d, camera, auth_fp = _resolve_stage3d_camera(
            cur_node, meta.camera_id, meta.channel, meta.rendered_scene_fingerprint, time_ms=meta.time_ms
        )
        cur_limits = await get_drama_settings(db)
        await canvas_svc.require_nodes_idle(db, cur_series.project_id, [cur_node.id])

        render_params = {
            "camera_id": camera["id"],
            "camera_name": camera["name"],
            "channel": meta.channel,
            "focal_mm": camera["focal_mm"],
            "aspect_ratio": camera["aspect_ratio"],
            "scene_fingerprint": auth_fp,
            "spatial_summary": meta.spatial_summary.model_dump(),
            "inject_spatial_prompt": bool(stage3d.get("inject_spatial_prompt", True)),
        }
        if meta.time_ms is not None:
            render_params["time_ms"] = meta.time_ms
        if meta.frame_label is not None:
            render_params["frame_label"] = meta.frame_label

        target_node: DramaCanvasNode
        if meta.output_mode == "current_node":
            await _ensure_result_capacity(db, cur_node.id)
            await service.promote_staged(
                db, [staged_id], owner_id=owner_user_id, project_id=project_id, expected_rows=expected_rows
            )
            row = DramaCanvasResult(
                node_id=cur_node.id,
                kind="image",
                media_object_id=staged_id,
                status="ready",
                source="rendered",
                params=render_params,
            )
            db.add(row)
            await db.flush()
            cur_node.current_result_id = row.id
            target_node = cur_node
        elif meta.target_node_id is not None:
            existing_target = await db.get(DramaCanvasNode, meta.target_node_id, populate_existing=True)
            if (
                existing_target is None
                or existing_target.canvas_id != cur_canvas.id
                or existing_target.type != "image"
                or existing_target.ref_type is not None
            ):
                raise NotFoundError("目标派生图片节点不存在或已被删除")
            await canvas_svc.require_nodes_idle(db, cur_series.project_id, [existing_target.id])
            await _ensure_result_capacity(db, existing_target.id)
            await service.promote_staged(
                db, [staged_id], owner_id=owner_user_id, project_id=project_id, expected_rows=expected_rows
            )
            derived_params = {**render_params, "from_node_id": cur_node.id}
            row = DramaCanvasResult(
                node_id=existing_target.id,
                kind="image",
                media_object_id=staged_id,
                status="ready",
                source="rendered",
                params=derived_params,
            )
            db.add(row)
            await db.flush()
            existing_target.current_result_id = row.id
            has_edge = await db.scalar(
                select(DramaCanvasEdge.source_id).where(
                    DramaCanvasEdge.canvas_id == cur_canvas.id,
                    DramaCanvasEdge.source_id == cur_node.id,
                    DramaCanvasEdge.target_id == existing_target.id,
                )
            )
            if has_edge is None:
                db.add(
                    DramaCanvasEdge(
                        canvas_id=cur_canvas.id,
                        source_id=cur_node.id,
                        target_id=existing_target.id,
                        role="reference",
                    )
                )
                cur_canvas.revision += 1
            target_node = existing_target
        else:
            node_count = await db.scalar(
                select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == cur_canvas.id)
            )
            if (node_count or 0) >= cur_limits.max_nodes_per_canvas:
                raise BadRequestError(
                    f"单块画布最多包含 {cur_limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
                )
            pos_x, pos_y = await _pick_derived_node_pos(db, cur_canvas.id, cur_node, meta.target_x, meta.target_y)
            await service.promote_staged(
                db, [staged_id], owner_id=owner_user_id, project_id=project_id, expected_rows=expected_rows
            )
            new_node = DramaCanvasNode(
                id=str(uuid4()),
                canvas_id=cur_canvas.id,
                group_id=cur_node.group_id,
                type="image",
                x=pos_x,
                y=pos_y,
                width=280.0,
                height=None,
                text="",
                settings={"aspect_ratio": camera["aspect_ratio"]},
            )
            db.add(new_node)
            await db.flush()
            db.add(
                DramaCanvasEdge(
                    canvas_id=cur_canvas.id,
                    source_id=cur_node.id,
                    target_id=new_node.id,
                    role="reference",
                )
            )
            derived_params = {**render_params, "from_node_id": cur_node.id}
            row = DramaCanvasResult(
                node_id=new_node.id,
                kind="image",
                media_object_id=staged_id,
                status="ready",
                source="rendered",
                params=derived_params,
            )
            db.add(row)
            await db.flush()
            new_node.current_result_id = row.id
            cur_canvas.revision += 1
            target_node = new_node

        await db.flush()
        await db.refresh(cur_canvas)
        await db.refresh(row)
        detail = await canvas_svc.build_canvas_detail(db, cur_series, cur_canvas)
        node_out = next((n for n in detail.nodes if n.id == target_node.id), None)
        if node_out is None:
            raise ConflictError("保存渲染结果后无法读取目标节点")
        result_out = CanvasResultOut.model_validate(row)
        queue_canvas_changed(
            db,
            canvas_id=cur_canvas.id,
            project_id=cur_series.project_id,
            revision=cur_canvas.revision,
            reason="structure",
            actor_id=actor,
            node_ids=[target_node.id],
        )
        await db.commit()
        promoted_committed = True
        return CanvasStage3DRenderOut(canvas=detail, node=node_out, result=result_out)
    except BaseException:
        await db.rollback()
        raise
    finally:
        if staged_id is not None and not promoted_committed:
            try:
                await service.discard_staged(
                    sessionmaker, [staged_id], owner_id=owner_user_id, project_id=project_id
                )
            except Exception:  # noqa: BLE001
                pass


_S3DF_MAGIC = b"S3DF"
_S3DF_HEADER_SIZE = 20
_S3DF_MAX_FRAME_BYTES = 2 * 1024 * 1024
_S3DF_MAX_PIXELS = 1920 * 1080


def _parse_stage3d_video_meta(raw_meta: str) -> canvas_stage3d.Stage3DVideoRenderMetaIn:
    if len(raw_meta) > 32768:
        raise RequestValidationError(
            [{"type": "string_too_long", "loc": ("body", "meta"), "msg": "3D 动画渲染元数据超过 32KB 上限"}]
        )
    try:
        parsed_json = json.loads(raw_meta)
    except json.JSONDecodeError as exc:
        raise RequestValidationError(
            [{"type": "json_invalid", "loc": ("body", "meta"), "msg": "3D 动画渲染元数据必须为合法 JSON"}]
        ) from exc
    if not isinstance(parsed_json, dict):
        raise RequestValidationError(
            [{"type": "dict_type", "loc": ("body", "meta"), "msg": "3D 动画渲染元数据必须为 JSON 对象"}]
        )
    try:
        return canvas_stage3d.Stage3DVideoRenderMetaIn.model_validate(parsed_json)
    except ValidationError as exc:
        errors = [{**err, "loc": ("body", "meta", *err.get("loc", ()))} for err in exc.errors()]
        raise RequestValidationError(errors) from exc


def parse_s3df_frame_bundle(data: bytes, *, expected_count: int) -> tuple[int, int, str, list[bytes]]:
    """严格解析并逐帧校验 S3DF 二进制帧包（拦截超像素炸弹、异尺寸、截断、混合编码与尾随垃圾）。"""
    if len(data) < _S3DF_HEADER_SIZE:
        raise BadRequestError("3D 动画帧包损坏：头部不完整", extra={"code": "stage3d_bundle_invalid"})
    magic, version, frame_count, width, height = struct.unpack(">4sIIII", data[:_S3DF_HEADER_SIZE])
    if magic != _S3DF_MAGIC or version != 1:
        raise BadRequestError("3D 动画帧包协议版本不支持", extra={"code": "stage3d_bundle_invalid"})
    if frame_count < 2 or frame_count > canvas_stage3d.STAGE3D_MAX_EXPORT_FRAMES or frame_count != expected_count:
        raise BadRequestError(
            f"3D 动画帧包帧数不匹配（收到 {frame_count} 帧，预期 {expected_count} 帧）",
            extra={"code": "stage3d_bundle_invalid"},
        )
    if (
        width < 256
        or width > 1920
        or height < 256
        or height > 1920
        or width % 2 != 0
        or height % 2 != 0
        or width * height > _S3DF_MAX_PIXELS
    ):
        raise BadRequestError(
            "3D 动画帧包分辨率无效（须为 256~1920 偶数且不超 1080p）",
            extra={"code": "stage3d_bundle_invalid"},
        )

    frames: list[bytes] = []
    offset = _S3DF_HEADER_SIZE
    bundle_mime: str | None = None
    prev_trunc = ImageFile.LOAD_TRUNCATED_IMAGES
    try:
        ImageFile.LOAD_TRUNCATED_IMAGES = False
        for idx in range(frame_count):
            if offset + 4 > len(data):
                raise BadRequestError(
                    f"3D 动画帧包在第 {idx + 1} 帧处意外截断", extra={"code": "stage3d_bundle_invalid"}
                )
            (frame_len,) = struct.unpack(">I", data[offset : offset + 4])
            offset += 4
            if frame_len < 1 or frame_len > _S3DF_MAX_FRAME_BYTES:
                raise BadRequestError(
                    f"第 {idx + 1} 帧体积超出单帧 2MB 上限", extra={"code": "stage3d_bundle_invalid"}
                )
            if offset + frame_len > len(data):
                raise BadRequestError(
                    f"第 {idx + 1} 帧字节数据截断", extra={"code": "stage3d_bundle_invalid"}
                )
            frame_bytes = data[offset : offset + frame_len]
            offset += frame_len
            try:
                mime = validate_image(frame_bytes, None)
            except ValueError as exc:
                raise BadRequestError(
                    f"第 {idx + 1} 帧图像无效：{exc}", extra={"code": "stage3d_bundle_invalid"}
                ) from exc
            if mime not in ("image/jpeg", "image/png"):
                raise BadRequestError(
                    f"第 {idx + 1} 帧仅支持 JPEG 或 PNG 图像", extra={"code": "stage3d_bundle_invalid"}
                )
            if bundle_mime is None:
                bundle_mime = mime
            elif mime != bundle_mime:
                raise BadRequestError(
                    f"第 {idx + 1} 帧编码格式与首帧不一致，禁止混编", extra={"code": "stage3d_bundle_invalid"}
                )
            try:
                with Image.open(BytesIO(frame_bytes)) as img:
                    if img.width * img.height > _S3DF_MAX_PIXELS or img.size != (width, height):
                        raise BadRequestError(
                            f"第 {idx + 1} 帧尺寸 {img.size} 与包头 {(width, height)} 不符",
                            extra={"code": "stage3d_bundle_invalid"},
                        )
                    img.load()
            except BadRequestError:
                raise
            except Exception as exc:  # noqa: BLE001
                raise BadRequestError(
                    f"第 {idx + 1} 帧图像解码损坏", extra={"code": "stage3d_bundle_invalid"}
                ) from exc
            frames.append(frame_bytes)
    finally:
        ImageFile.LOAD_TRUNCATED_IMAGES = prev_trunc

    if offset != len(data):
        raise BadRequestError("3D 动画帧包末尾存在多余字节", extra={"code": "stage3d_bundle_invalid"})
    ext = "jpg" if bundle_mime == "image/jpeg" else "png"
    return width, height, ext, frames


async def _find_idempotent_stage3d_video(
    db: AsyncSession, canvas_id: int, src_node_id: str, client_request_id: str | None
) -> tuple[DramaCanvasNode, DramaCanvasResult] | None:
    if not client_request_id:
        return None
    rows = (
        await db.execute(
            select(DramaCanvasNode, DramaCanvasResult)
            .join(DramaCanvasResult, DramaCanvasNode.current_result_id == DramaCanvasResult.id)
            .where(
                DramaCanvasNode.canvas_id == canvas_id,
                DramaCanvasNode.type == "video",
                DramaCanvasResult.kind == "video",
                DramaCanvasResult.status == "ready",
                DramaCanvasResult.source == "rendered",
            )
        )
    ).all()
    for node_row, res_row in rows:
        params = res_row.params if isinstance(res_row.params, dict) else {}
        if params.get("from_node_id") == src_node_id and params.get("client_request_id") == client_request_id:
            return node_row, res_row
    return None


async def _run_with_disconnect_guard(coro, request):
    """监控客户端断连：若前端取消上传/导出等待，及时取消 FFmpeg 编码任务释放进程。"""
    if request is None:
        return await coro
    work_task = asyncio.create_task(coro)

    async def _watch_disconnect() -> None:
        while not work_task.done():
            if await request.is_disconnected():
                work_task.cancel()
                return
            await asyncio.sleep(0.25)

    watcher = asyncio.create_task(_watch_disconnect())
    try:
        return await work_task
    except asyncio.CancelledError as exc:
        if await request.is_disconnected():
            raise ConflictError("客户端已取消本次 3D 动画导出", extra={"code": "stage3d_render_cancelled"}) from exc
        raise
    finally:
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)


async def save_stage3d_video_render(
    db: AsyncSession,
    sessionmaker,
    actor: int,
    canvas_id: int,
    node_id: str,
    file,
    raw_meta: str,
    *,
    settings=None,
    request=None,
) -> CanvasStage3DRenderOut:
    """三阶段无锁暂存：解包 S3DF → 逐帧校验 → 断连可取消 FFmpeg H.264 MP4 编码 → 双暂存 3 行原子晋升派生 video 节点。"""
    meta = _parse_stage3d_video_meta(raw_meta)

    # 阶段 A：无锁前置短读、FFmpeg 可用性预检与幂等查重
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=False)
    await plugin_state.require_enabled(db, "drama")
    if node.ref_type is not None or node.type != "stage3d":
        raise BadRequestError("仅 3D 导演台节点支持导出预演动画视频")
    existing_idem = await _find_idempotent_stage3d_video(db, canvas.id, node.id, meta.client_request_id)
    if existing_idem is not None:
        idem_node, idem_res = existing_idem
        detail = await canvas_svc.build_canvas_detail(db, series, canvas)
        node_out = next((n for n in detail.nodes if n.id == idem_node.id), None)
        if node_out is not None:
            result_out = CanvasResultOut.model_validate(idem_res)
            await db.rollback()
            return CanvasStage3DRenderOut(canvas=detail, node=node_out, result=result_out)
    if meta.expected_revision is not None and canvas.revision != meta.expected_revision:
        raise ConflictError("画布修订号已变更，请刷新后重新导出", extra={"code": "stale_revision"})
    _resolve_stage3d_animation_camera(
        node, meta.camera_id, meta.channel, meta.fps, meta.duration_ms, meta.rendered_animation_fingerprint
    )
    ffmpeg.require_available(settings=settings)
    limits = await get_drama_settings(db)
    if meta.target_node_id is not None:
        target_existing = await db.get(DramaCanvasNode, meta.target_node_id)
        if (
            target_existing is None
            or target_existing.canvas_id != canvas.id
            or target_existing.type != "video"
            or target_existing.ref_type is not None
        ):
            raise NotFoundError("目标派生视频节点不存在")
        await _ensure_result_capacity(db, target_existing.id)
    else:
        node_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
        )
        if (node_count or 0) >= limits.max_nodes_per_canvas:
            raise BadRequestError(
                f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
            )
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    project_id = series.project_id
    series_id = series.id
    await db.rollback()

    # 阶段 B：流式读取帧包（50MiB 硬上限）→ 逐帧校验 → 锁外 FFmpeg 编码 + 海报抽帧 → 双 store_staged
    buf = bytearray()
    max_bundle = canvas_stage3d.MAX_STAGE3D_VIDEO_BUNDLE_BYTES
    while chunk := await file.read(256 * 1024):
        if len(buf) + len(chunk) > max_bundle:
            raise BadRequestError("3D 动画渲染帧包过大，上限为 50MB", extra={"code": "media_too_large"})
        buf.extend(chunk)
    expected_count = canvas_stage3d_anim.expected_frame_count(meta.duration_ms, meta.fps)
    width, height, ext, frames = await asyncio.to_thread(
        parse_s3df_frame_bundle, bytes(buf), expected_count=expected_count
    )

    async def pre_store_guard(session: AsyncSession) -> None:
        await plugin_state.require_enabled(session, "drama")
        cur_series, _, cur_node = await canvas_svc.get_canvas_node(session, actor, canvas_id, node_id, write=True)
        cur_owner = await session.scalar(select(Project.user_id).where(Project.id == cur_series.project_id))
        if (cur_series.id, cur_series.project_id, cur_owner, cur_node.type) != (
            series_id, project_id, owner_user_id, "stage3d"
        ):
            raise ConflictError("画布节点归属或类型已变化")

    staged_root_ids: list[str] = []
    promoted_committed = False
    try:
        with TemporaryDirectory(prefix="ainovel-stage3d-anim-") as workdir:
            work_path = Path(workdir)
            for idx, frame_bytes in enumerate(frames, start=1):
                frame_file = work_path / f"frame_{idx:05d}.{ext}"
                await asyncio.to_thread(frame_file.write_bytes, frame_bytes)
            mp4_path = work_path / "preview.mp4"
            poster_path = work_path / "poster.jpg"
            await _run_with_disconnect_guard(
                ffmpeg.encode_image_sequence_to_mp4(
                    work_path / f"frame_%05d.{ext}",
                    mp4_path,
                    fps=meta.fps,
                    width=width,
                    height=height,
                    settings=settings,
                    deadline=120.0,
                ),
                request,
            )
            probed_duration_ms = await ffmpeg.probe_duration(mp4_path, settings=settings)
            try:
                await ffmpeg.extract_poster(mp4_path, poster_path, at=0.0, settings=settings)
            except AppError:
                pass
            if not poster_path.exists() or poster_path.stat().st_size == 0:
                def _save_first_frame_poster() -> None:
                    with Image.open(BytesIO(frames[0])) as img:
                        img.convert("RGB").save(poster_path, format="JPEG", quality=88)

                await asyncio.to_thread(_save_first_frame_poster)

            async def _mp4_chunks():
                with mp4_path.open("rb") as handle:
                    while part := await asyncio.to_thread(handle.read, 256 * 1024):
                        yield part

            async def _poster_chunks():
                yield await asyncio.to_thread(poster_path.read_bytes)

            video_obj, video_rows = await service.store_staged(
                db,
                owner_id=owner_user_id,
                scope="project",
                project_id=project_id,
                plugin_id="drama",
                kind="video",
                mime="video/mp4",
                source=_mp4_chunks(),
                max_bytes=MAX_VIDEO_UPLOAD_BYTES,
                origin="upload",
                object_id=str(uuid4()),
                duration_ms=probed_duration_ms,
                write_guard=pre_store_guard,
            )
            staged_root_ids.append(video_obj.id)

            poster_obj, poster_rows = await service.store_staged(
                db,
                owner_id=owner_user_id,
                scope="project",
                project_id=project_id,
                plugin_id="drama",
                kind="image",
                mime="image/jpeg",
                source=_poster_chunks(),
                max_bytes=MAX_COVER_BYTES,
                origin="upload",
                object_id=str(uuid4()),
                write_guard=pre_store_guard,
            )
            staged_root_ids.append(poster_obj.id)
            total_expected_rows = video_rows + poster_rows

        # 阶段 C 前复检客户端断连，避免已取消时仍入库
        if request is not None and await request.is_disconnected():
            raise ConflictError("客户端已取消本次 3D 动画导出", extra={"code": "stage3d_render_cancelled"})

        # 阶段 C：单一业务写锁事务内全量重验 + 3 行原子 promote_staged + 落盘派生 video 节点
        await plugin_state.require_enabled(db, "drama")
        cur_series, cur_canvas, cur_node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
        cur_owner = await db.scalar(select(Project.user_id).where(Project.id == cur_series.project_id))
        if (cur_series.id, cur_series.project_id, cur_owner) != (series_id, project_id, owner_user_id):
            raise ConflictError("画布归属已变化，请重试")
        if cur_node.ref_type is not None or cur_node.type != "stage3d":
            raise ConflictError("节点类型已变化，请刷新后重试")
        idem_again = await _find_idempotent_stage3d_video(db, cur_canvas.id, cur_node.id, meta.client_request_id)
        if idem_again is not None:
            idem_node, idem_res = idem_again
            detail = await canvas_svc.build_canvas_detail(db, cur_series, cur_canvas)
            node_out = next((n for n in detail.nodes if n.id == idem_node.id), None)
            if node_out is not None:
                result_out = CanvasResultOut.model_validate(idem_res)
                await db.rollback()
                return CanvasStage3DRenderOut(canvas=detail, node=node_out, result=result_out)
        if meta.expected_revision is not None and cur_canvas.revision != meta.expected_revision:
            raise ConflictError("画布修订号已变更，请刷新后重新导出", extra={"code": "stale_revision"})

        _, camera, auth_fp = _resolve_stage3d_animation_camera(
            cur_node, meta.camera_id, meta.channel, meta.fps, meta.duration_ms, meta.rendered_animation_fingerprint
        )
        cur_limits = await get_drama_settings(db)
        await canvas_svc.require_nodes_idle(db, cur_series.project_id, [cur_node.id])

        render_params = {
            "render_kind": "animation",
            "camera_id": camera["id"],
            "camera_name": camera["name"],
            "channel": meta.channel,
            "focal_mm": camera["focal_mm"],
            "aspect_ratio": camera["aspect_ratio"],
            "duration_ms": meta.duration_ms,
            "fps": meta.fps,
            "animation_fingerprint": auth_fp,
            "from_node_id": cur_node.id,
        }
        if meta.client_request_id:
            render_params["client_request_id"] = meta.client_request_id

        target_node: DramaCanvasNode
        if meta.target_node_id is not None:
            existing_target = await db.get(DramaCanvasNode, meta.target_node_id, populate_existing=True)
            if (
                existing_target is None
                or existing_target.canvas_id != cur_canvas.id
                or existing_target.type != "video"
                or existing_target.ref_type is not None
            ):
                raise NotFoundError("目标派生视频节点不存在或已被删除")
            await canvas_svc.require_nodes_idle(db, cur_series.project_id, [existing_target.id])
            await _ensure_result_capacity(db, existing_target.id)
            await service.promote_staged(
                db, staged_root_ids, owner_id=owner_user_id, project_id=project_id, expected_rows=total_expected_rows
            )
            row = DramaCanvasResult(
                node_id=existing_target.id,
                kind="video",
                media_object_id=video_obj.id,
                poster_object_id=poster_obj.id,
                duration_ms=probed_duration_ms,
                status="ready",
                source="rendered",
                params=render_params,
            )
            db.add(row)
            await db.flush()
            existing_target.current_result_id = row.id
            has_edge = await db.scalar(
                select(DramaCanvasEdge.source_id).where(
                    DramaCanvasEdge.canvas_id == cur_canvas.id,
                    DramaCanvasEdge.source_id == cur_node.id,
                    DramaCanvasEdge.target_id == existing_target.id,
                )
            )
            if has_edge is None:
                db.add(
                    DramaCanvasEdge(
                        canvas_id=cur_canvas.id,
                        source_id=cur_node.id,
                        target_id=existing_target.id,
                        role="reference",
                    )
                )
                cur_canvas.revision += 1
            target_node = existing_target
        else:
            node_count = await db.scalar(
                select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == cur_canvas.id)
            )
            if (node_count or 0) >= cur_limits.max_nodes_per_canvas:
                raise BadRequestError(
                    f"单块画布最多包含 {cur_limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
                )
            pos_x, pos_y = await _pick_derived_node_pos(db, cur_canvas.id, cur_node, meta.target_x, meta.target_y)
            await service.promote_staged(
                db, staged_root_ids, owner_id=owner_user_id, project_id=project_id, expected_rows=total_expected_rows
            )
            new_node = DramaCanvasNode(
                id=str(uuid4()),
                canvas_id=cur_canvas.id,
                group_id=cur_node.group_id,
                type="video",
                x=pos_x,
                y=pos_y,
                width=280.0,
                height=None,
                text="",
                settings={"aspect_ratio": camera["aspect_ratio"]},
            )
            db.add(new_node)
            await db.flush()
            db.add(
                DramaCanvasEdge(
                    canvas_id=cur_canvas.id,
                    source_id=cur_node.id,
                    target_id=new_node.id,
                    role="reference",
                )
            )
            row = DramaCanvasResult(
                node_id=new_node.id,
                kind="video",
                media_object_id=video_obj.id,
                poster_object_id=poster_obj.id,
                duration_ms=probed_duration_ms,
                status="ready",
                source="rendered",
                params=render_params,
            )
            db.add(row)
            await db.flush()
            new_node.current_result_id = row.id
            cur_canvas.revision += 1
            target_node = new_node

        await db.flush()
        await db.refresh(cur_canvas)
        await db.refresh(row)
        detail = await canvas_svc.build_canvas_detail(db, cur_series, cur_canvas)
        node_out = next((n for n in detail.nodes if n.id == target_node.id), None)
        if node_out is None:
            raise ConflictError("保存 3D 预演视频后无法读取目标节点")
        result_out = CanvasResultOut.model_validate(row)
        queue_canvas_changed(
            db,
            canvas_id=cur_canvas.id,
            project_id=cur_series.project_id,
            revision=cur_canvas.revision,
            reason="structure",
            actor_id=actor,
            node_ids=[target_node.id],
        )
        await db.commit()
        promoted_committed = True
        return CanvasStage3DRenderOut(canvas=detail, node=node_out, result=result_out)
    except BaseException:
        await db.rollback()
        raise
    finally:
        if staged_root_ids and not promoted_committed:
            try:
                await service.discard_staged(
                    sessionmaker, staged_root_ids, owner_id=owner_user_id, project_id=project_id
                )
            except Exception:  # noqa: BLE001
                pass

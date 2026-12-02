"""画布时间线成片导出：冻结视频/音频对象快照、本地多轨混流渲染与历史管理。"""

import asyncio
from contextlib import aclosing
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvasExport, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasExportCreate,
    CanvasExportTaskRequest,
    TimelineAudioTrackIn,
    TimelineClipIn,
    TimelineSubtitleIn,
)
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_refs, exports
from app.services import authorization_service as authz
from app.services import task_service

KIND = "drama.canvas_export"
MAX_INPUT_BYTES = exports.MAX_INPUT_BYTES
MAX_OUTPUT_BYTES = exports.MAX_OUTPUT_BYTES


def valid_media(obj: MediaObject | None, *, project_id: int, owner_id: int, kind: str = "video") -> bool:
    return bool(
        obj is not None
        and obj.project_id == project_id
        and obj.owner_user_id == owner_id
        and obj.scope == "project"
        and obj.plugin_id == "drama"
        and obj.kind == kind
        and obj.status == "ready"
        and obj.deleted_at is None
        and obj.parent_id is None
    )


async def snapshot(
    db: AsyncSession,
    series: DramaSeries,
    request: CanvasExportTaskRequest,
    *,
    owner_id: int,
    width: int,
    height: int,
) -> DramaCanvasExport:
    node_ids = list({*(c.node_id for c in request.clips), *(a.node_id for a in request.audio_tracks)})
    nodes = {
        n.id: n
        for n in await db.scalars(
            select(DramaCanvasNode).where(
                DramaCanvasNode.canvas_id == request.canvas_id,
                DramaCanvasNode.id.in_(node_ids),
            )
        )
    }
    missing_nodes = [nid for nid in node_ids if nid not in nodes]
    if missing_nodes:
        raise NotFoundError("时间线引用的画布节点不存在或已删除")

    refs = await canvas_refs.resolve_nodes(db, series, list(nodes.values()))
    result_ids = [
        n.current_result_id for n in nodes.values() if n.ref_type is None and n.current_result_id is not None
    ]
    results_by_id: dict[int, DramaCanvasResult] = {}
    if result_ids:
        for row in await db.scalars(
            select(DramaCanvasResult).where(
                DramaCanvasResult.id.in_(result_ids), DramaCanvasResult.status == "ready"
            )
        ):
            results_by_id[row.id] = row

    frozen_clips: list[dict] = []
    video_object_ids: list[str] = []
    for clip in request.clips:
        node = nodes[clip.node_id]
        if node.type != "video":
            raise BadRequestError("时间线视频轨仅支持视频节点")
        oid: str | None = None
        if node.ref_type == "shot":
            ref = refs.get(node.id)
            if ref is not None and not ref.deleted:
                oid = ref.media_object_id
        else:
            cur = results_by_id.get(node.current_result_id) if node.current_result_id is not None else None
            if cur is not None and cur.kind == "video":
                oid = cur.media_object_id
        if not oid:
            raise BadRequestError(f"视频节点（{node.id[:8]}）尚无已完成的视频结果")
        video_object_ids.append(oid)
        frozen_clips.append({**clip.model_dump(), "media_object_id": oid})

    frozen_audios: list[dict] = []
    audio_object_ids: list[str] = []
    for track in request.audio_tracks:
        node = nodes[track.node_id]
        if node.type != "audio" or node.ref_type is not None:
            raise BadRequestError("时间线音频轨仅支持音频节点")
        cur = results_by_id.get(node.current_result_id) if node.current_result_id is not None else None
        oid = cur.media_object_id if cur is not None and cur.kind == "audio" else None
        if not oid:
            raise BadRequestError(f"音频节点（{node.id[:8]}）尚无已完成的音频结果")
        audio_object_ids.append(oid)
        frozen_audios.append({**track.model_dump(), "media_object_id": oid})

    all_ids = list(dict.fromkeys([*video_object_ids, *audio_object_ids]))
    objects = {
        obj.id: obj for obj in await db.scalars(select(MediaObject).where(MediaObject.id.in_(all_ids)))
    }
    total_bytes = 0
    for oid in video_object_ids:
        obj = objects.get(oid)
        if not valid_media(obj, project_id=request.project_id, owner_id=owner_id, kind="video"):
            raise ConflictError("选定的视频素材已删除或不可用，请重新生成")
        total_bytes += obj.size_bytes
    for oid in audio_object_ids:
        obj = objects.get(oid)
        if not valid_media(obj, project_id=request.project_id, owner_id=owner_id, kind="audio"):
            raise ConflictError("选定的音频素材已删除或不可用，请重新生成")
        total_bytes += obj.size_bytes
    if total_bytes > MAX_INPUT_BYTES:
        raise BadRequestError("本次导出素材总大小超过 2GB，请精简片段后重试")

    row = DramaCanvasExport(
        canvas_id=request.canvas_id,
        status="pending",
        params={
            "clips": frozen_clips,
            "audio_tracks": frozen_audios,
            "subtitles": [subtitle.model_dump(mode="json") for subtitle in request.subtitles],
            "width": width,
            "height": height,
            "resolution": request.resolution,
            "aspect_ratio": request.aspect_ratio,
        },
        error_message="",
    )
    db.add(row)
    await db.flush()
    return row


async def _download_objects(
    db: AsyncSession, objects: list[MediaObject], directory: Path, *, prefix: str
) -> list[Path]:
    paths: list[Path] = []
    total = 0
    for index, obj in enumerate(objects):
        path = directory / f"{prefix}-{index}.media"
        target = await asyncio.to_thread(path.open, "wb")
        copied = 0
        try:
            async with aclosing(await service.open_range(db, obj)) as chunks:
                async for chunk in chunks:
                    copied += len(chunk)
                    total += len(chunk)
                    if copied > obj.size_bytes or total > MAX_INPUT_BYTES:
                        raise BadRequestError("素材文件大小异常，请重新生成后导出")
                    await asyncio.to_thread(target.write, chunk)
        finally:
            await asyncio.to_thread(target.close)
        if copied != obj.size_bytes:
            raise BadRequestError("素材文件不完整，请重新生成后导出")
        paths.append(path)
    return paths


async def render(
    db: AsyncSession,
    row: DramaCanvasExport,
    *,
    owner_id: int,
    project_id: int,
    output: Path,
    settings=None,
    write_guard=None,
) -> int:
    params = dict(row.params or {})
    original_row_id, original_task_id = row.id, row.task_id
    raw_clips = list(params.get("clips") or [])
    raw_audios = list(params.get("audio_tracks") or [])
    if not raw_clips:
        raise BadRequestError("导出参数缺少视频片段")

    video_ids = [c["media_object_id"] for c in raw_clips]
    audio_ids = [a["media_object_id"] for a in raw_audios]
    all_ids = list(dict.fromkeys([*video_ids, *audio_ids]))
    obj_map = {
        obj.id: obj for obj in await db.scalars(select(MediaObject).where(MediaObject.id.in_(all_ids)))
    }
    video_objs: list[MediaObject] = []
    for oid in video_ids:
        obj = obj_map.get(oid)
        if not valid_media(obj, project_id=project_id, owner_id=owner_id, kind="video"):
            raise ConflictError("选定的视频素材已删除或不可用")
        video_objs.append(obj)
    audio_objs: list[MediaObject] = []
    for oid in audio_ids:
        obj = obj_map.get(oid)
        if not valid_media(obj, project_id=project_id, owner_id=owner_id, kind="audio"):
            raise ConflictError("选定的音频素材已删除或不可用")
        audio_objs.append(obj)

    async with ffmpeg.temporary_directory(prefix="canvas-export-src-", directory=output.parent) as src_dir:
        video_paths = await _download_objects(db, video_objs, src_dir, prefix="clip")
        audio_paths = await _download_objects(db, audio_objs, src_dir, prefix="audio")
        clip_specs = [
            ffmpeg.TimelineClipSpec(
                path=path,
                trim_start_ms=int(raw["trim_start_ms"]) if raw.get("trim_start_ms") is not None else 0,
                trim_end_ms=raw.get("trim_end_ms"),
                mute=bool(raw.get("mute")),
                transition=str(raw.get("transition") or "cut"),
                transition_ms=int(raw["transition_ms"]) if raw.get("transition_ms") is not None else 400,
            )
            for path, raw in zip(video_paths, raw_clips, strict=True)
        ]
        audio_specs = [
            ffmpeg.TimelineAudioSpec(
                path=path,
                offset_ms=int(raw["offset_ms"]) if raw.get("offset_ms") is not None else 0,
                volume=float(raw["volume"]) if raw.get("volume") is not None else 1.0,
                fade_in_ms=int(raw["fade_in_ms"]) if raw.get("fade_in_ms") is not None else 0,
                fade_out_ms=int(raw["fade_out_ms"]) if raw.get("fade_out_ms") is not None else 0,
                loop=bool(raw.get("loop")),
            )
            for path, raw in zip(audio_paths, raw_audios, strict=True)
        ]
        subtitle_specs = [
            ffmpeg.TimelineSubtitleSpec(**subtitle.model_dump(mode="json"))
            for subtitle in (TimelineSubtitleIn.model_validate(item) for item in (params.get("subtitles") or []))
        ]
        warnings: list[str] = []
        duration = await ffmpeg.render_timeline(
            clip_specs,
            audio_specs,
            output,
            width=int(params["width"]),
            height=int(params["height"]),
            settings=settings,
            subtitles=subtitle_specs,
            subtitle_burn_warnings=warnings,
        )
        if warnings:
            # 编码期间不持锁；重新开启短事务，复验执行授权及原冻结参数。
            await db.rollback()
            if write_guard is not None:
                await write_guard(db)
            latest = await db.scalar(
                select(DramaCanvasExport)
                .where(DramaCanvasExport.id == original_row_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if (
                latest is None
                or latest.task_id != original_task_id
                or latest.status not in {"pending", "processing"}
                or latest.params != params
            ):
                raise ConflictError("画布成片导出的来源或执行身份已变化")
            latest.params = {**params, "subtitle_burn_warning": "；".join(warnings)}
            await db.commit()
        return duration


async def list_exports(db: AsyncSession, actor_id: int, canvas_id: int) -> list[DramaCanvasExport]:
    await canvas_svc.get_canvas(db, actor_id, canvas_id, write=False)
    return list(
        await db.scalars(
            select(DramaCanvasExport)
            .where(DramaCanvasExport.canvas_id == canvas_id)
            .order_by(DramaCanvasExport.id.desc())
        )
    )


async def delete_export(db: AsyncSession, actor_id: int, canvas_id: int, export_id: int) -> None:
    await canvas_svc.get_canvas(db, actor_id, canvas_id, write=True)
    row = await db.get(DramaCanvasExport, export_id, populate_existing=True)
    if row is None or row.canvas_id != canvas_id:
        raise NotFoundError("画布成片导出记录不存在")
    if row.status in {"pending", "processing"}:
        raise ConflictError("成片正在导出中，无法删除")
    media_id = row.media_object_id
    await db.delete(row)
    await db.flush()
    if media_id:
        await cleanup.mark_deleted(db, [media_id])
    await db.commit()


async def start_export(db: AsyncSession, engine, actor_id: int, canvas_id: int, body: CanvasExportCreate):
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})
    series, canvas = await canvas_svc.get_canvas(db, actor_id, canvas_id, write=True)
    saved_timeline = canvas.timeline if isinstance(canvas.timeline, dict) else {}
    clips_in = (
        body.clips
        if body.clips is not None
        else [TimelineClipIn.model_validate(item) for item in (saved_timeline.get("clips") or [])]
    )
    if not clips_in:
        raise BadRequestError("请先在画布时间线中添加至少一个视频片段")
    audios_in = (
        body.audio_tracks
        if body.audio_tracks is not None
        else [TimelineAudioTrackIn.model_validate(item) for item in (saved_timeline.get("audio_tracks") or [])]
    )
    subtitles_in = (
        body.subtitles
        if body.subtitles is not None
        else [TimelineSubtitleIn.model_validate(item) for item in (saved_timeline.get("subtitles") or [])]
    )
    aspect_ratio = body.aspect_ratio or (
        series.aspect_ratio if series.aspect_ratio in {"16:9", "9:16", "1:1"} else "16:9"
    )
    resolution = body.resolution or "720p"
    params = CanvasExportTaskRequest(
        project_id=series.project_id,
        series_id=series.id,
        canvas_id=canvas.id,
        clips=clips_in,
        audio_tracks=audios_in,
        subtitles=subtitles_in,
        resolution=resolution,
        aspect_ratio=aspect_ratio,
    ).model_dump(mode="json")
    await db.rollback()
    return await task_service.create_task(db, engine, actor_id, KIND, params)

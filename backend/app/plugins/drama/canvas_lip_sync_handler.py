"""短剧画布视频对口型任务处理器：原子受理、实边落盘、防套娃校验、外部续等与协作者实时流守卫。"""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from uuid import uuid4

from sqlalchemy import delete, func, select

from app.ai import external_jobs
from app.ai.images import MAX_COVER_BYTES
from app.ai.lip_sync_job_inputs import LipSyncInputs
from app.ai.providers.base import AIProviderError
from app.ai.providers.lip_sync import (
    LipSyncFaceBox,
    LipSyncOptions,
    LipSyncRequest,
    build_lip_sync_provider,
    estimate_lip_sync_duration_seconds,
)
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models import AIConfig
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import resolve_audio_result_mode, validate_node_settings
from app.plugins.drama.models import DramaSeries, DramaShot
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_lip_sync, videos
from app.plugins.drama.services.canvas_collab import queue_canvas_task_event
from app.plugins.drama.services.canvas_fingerprint import (
    compute_lip_sync_fingerprint,
    normalize_lip_sync_options_for_fingerprint,
)
from app.plugins.drama.services.canvas_lip_sync import CanvasLipSyncTaskParams
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.drama.settings import get_drama_settings
from app.plugins.drama.video_models import DramaShotVideo
from app.plugins.state import require_enabled
from app.services import collaboration_ai_guard, project_access, project_ai_config
from app.services.ai_dispatch import VisibilityPolicyError, read_visibility_stamp
from app.services.collaboration_ai_guard import SendGuard
from app.services.task_engine.execution_identity import TaskExecutionIdentity, matches_running, require_write_execution
from app.services.task_engine.registry import TaskSpec

KIND = canvas_lip_sync.KIND
_TERMINAL_EXTERNAL = frozenset({"failed", "cancelled", "expired"})


@dataclass
class CanvasLipSyncJob:
    execution: TaskExecutionIdentity
    request: CanvasLipSyncTaskParams
    target_node_id: str
    result_id: int
    external_job_id: str
    owner_id: int
    guard: SendGuard
    final_payload: dict[str, Any] | None = None


async def _require_result_row(db, job: CanvasLipSyncJob) -> DramaCanvasResult:
    await job.guard.require_task_write(db)
    row = await db.get(DramaCanvasResult, job.result_id, populate_existing=True)
    if row is None or row.node_id != job.target_node_id or row.task_id != job.execution.task_id:
        raise ConflictError("画布对口型结果记录已变化")
    return row


async def _prepare_lip_sync_assets(ctx, job: CanvasLipSyncJob, object_id: str) -> tuple[str, int]:
    """探测结果视频时长并抽取海报帧存入媒体服务。"""
    async with ctx.sessionmaker() as db:
        row = await _require_result_row(db, job)
        if row.status != "ready":
            row.status = "generating"
            row.media_object_id = object_id
        await db.commit()

    with TemporaryDirectory(prefix="ainovel-drama-canvas-lipsync-") as directory:
        source, poster = Path(directory) / "video.mp4", Path(directory) / "poster.jpg"
        async with ctx.sessionmaker() as db:
            row = await _require_result_row(db, job)
            obj = await videos.require_object(db, job.execution.project_id, object_id, "video")
            poster_id = row.params["poster_storage_id"]
            async with aclosing(await service.open_range(db, obj)) as chunks:
                with source.open("wb") as target:
                    async for chunk in chunks:
                        await asyncio.to_thread(target.write, chunk)
        duration = await ffmpeg.probe_duration(source, settings=ctx.settings)
        await ffmpeg.extract_poster(source, poster, at=min(0.5, duration / 2000), settings=ctx.settings)
        async with ctx.sessionmaker() as db:
            row = await _require_result_row(db, job)
            existing = await db.get(MediaObject, poster_id)
            if existing is not None and (existing.status != "ready" or existing.deleted_at is not None):
                poster_id = str(uuid4())
                row.params = {**row.params, "poster_storage_id": poster_id}
                await db.commit()
            elif existing is not None:
                await videos.require_object(db, job.execution.project_id, poster_id, "image")
        if existing is None or existing.status != "ready" or existing.deleted_at is not None:

            async def chunks():
                with poster.open("rb") as handle:
                    while chunk := await asyncio.to_thread(handle.read, 256 * 1024):
                        yield chunk

            async def guard(db):
                current = await _require_result_row(db, job)
                if current.status != "generating" or current.params.get("poster_storage_id") != poster_id:
                    raise ConflictError("对口型视频海报预留已变化")

            async with ctx.sessionmaker() as db:
                await service.store(
                    db,
                    owner_id=job.owner_id,
                    scope="project",
                    project_id=job.execution.project_id,
                    plugin_id="drama",
                    kind="image",
                    mime="image/jpeg",
                    source=chunks(),
                    max_bytes=MAX_COVER_BYTES,
                    origin="generated",
                    object_id=poster_id,
                    write_guard=guard,
                )
        async with ctx.sessionmaker() as db:
            row = await _require_result_row(db, job)
            await videos.require_object(db, job.execution.project_id, object_id, "video")
            await videos.require_object(db, job.execution.project_id, poster_id, "image")
            row.media_object_id = object_id
            row.poster_object_id = poster_id
            row.duration_ms = duration
            await db.commit()
    return poster_id, duration


def _build_lip_sync_settings_dict(req) -> dict[str, Any]:
    data: dict[str, Any] = {"sync_mode": req.sync_mode}
    if req.face_box is not None:
        data["face_box"] = req.face_box.model_dump()
    if req.start_ms is not None:
        data["start_ms"] = req.start_ms
    if req.end_ms is not None:
        data["end_ms"] = req.end_ms
    return data


async def _resolve_ready_video_result(
    db, project_id: int, node: DramaCanvasNode, *, explicit_result_id: int | None = None, in_place: bool = False
) -> tuple[DramaCanvasResult, MediaObject]:
    """解析节点的可用源视频结果；就地重跑遇原无声源版本被删时失败关闭防套娃。"""
    if explicit_result_id is not None:
        row = await db.get(DramaCanvasResult, explicit_result_id, populate_existing=True)
        if (
            row is None
            or row.node_id != node.id
            or row.kind != "video"
            or row.status != "ready"
            or not row.media_object_id
        ):
            raise BadRequestError("指定的源视频版本不存在或尚未就绪")
        obj = await videos.require_object(db, project_id, row.media_object_id, "video")
        return row, obj

    if node.current_result_id is None:
        raise BadRequestError("源视频节点尚无可用视频结果，请先生成或上传视频")
    cur = await db.get(DramaCanvasResult, node.current_result_id, populate_existing=True)
    if cur is None or cur.node_id != node.id or cur.kind != "video" or cur.status != "ready" or not cur.media_object_id:
        raise BadRequestError("源视频节点当前版本不可用")

    # 就地对口型防二次劣化：若当前结果本身是就地对口型版本，必须回溯原始源视频版本；缺失即失败关闭。
    if (
        in_place
        and cur.source == "edited"
        and isinstance(cur.params, dict)
        and cur.params.get("fingerprint_kind") == "lip_sync"
        and cur.params.get("source_video_node_id") == node.id
    ):
        orig_rid = cur.params.get("source_video_result_id")
        orig_oid = cur.params.get("source_video_object_id")
        orig_row = (
            await db.get(DramaCanvasResult, orig_rid, populate_existing=True) if isinstance(orig_rid, int) else None
        )
        if (
            orig_row is None
            or orig_row.node_id != node.id
            or orig_row.kind != "video"
            or orig_row.status != "ready"
            or not orig_row.media_object_id
            or (isinstance(orig_oid, str) and orig_row.media_object_id != orig_oid)
        ):
            raise ConflictError(
                "原无声视频版本已被删除，请打开对口型弹窗重新选择源视频版本",
                extra={"code": "lip_sync_source_missing"},
            )
        obj = await videos.require_object(db, project_id, orig_row.media_object_id, "video")
        return orig_row, obj

    obj = await videos.require_object(db, project_id, cur.media_object_id, "video")
    return cur, obj


async def _resolve_ready_audio_result(
    db, project_id: int, audio_node: DramaCanvasNode, *, explicit_result_id: int | None = None
) -> tuple[DramaCanvasResult, MediaObject]:
    rid = explicit_result_id if explicit_result_id is not None else audio_node.current_result_id
    if rid is None:
        raise BadRequestError("目标音频节点尚无可用配音结果，请先生成或上传音频")
    row = await db.get(DramaCanvasResult, rid, populate_existing=True)
    if (
        row is None
        or row.node_id != audio_node.id
        or row.kind != "audio"
        or row.status != "ready"
        or not row.media_object_id
    ):
        raise BadRequestError("目标音频版本不存在或尚未就绪")
    if resolve_audio_result_mode(row) != "tts":
        raise BadRequestError(
            "背景配乐与环境音效不能用于对口型，请选用配音（TTS）音频",
            extra={"code": "lip_sync_audio_mode_invalid"},
        )
    obj = await videos.require_object(db, project_id, row.media_object_id, "audio")
    return row, obj


class CanvasLipSyncHandler:
    kind = KIND
    kinds = (KIND,)
    admission_preflight_aware = True
    admission_model_type = "lip_sync"
    resume_after_interrupt = True
    atomic_finalization = True
    abort_status_aware = True
    collaboration_execution_ready = True
    execution_identity_aware = True

    def scope_out(self, task) -> dict[str, int] | None:
        return scope_out(task)

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params, admission, accepted_model):
        request = CanvasLipSyncTaskParams.model_validate(params)
        ls_req = request.lip_sync
        if accepted_model is None or accepted_model.model_type != "lip_sync":
            raise ConflictError("对口型模型绑定无效或已失效")
        project = await project_access.require_project(
            db,
            user_id,
            request.project_id,
            "content.edit",
            for_update=True,
            visibility_write=True,
            grant_identity=accepted_model.grant_identity,
        )
        await project_access.require_project(
            db,
            user_id,
            project.id,
            "ai.use",
            grant_identity=accepted_model.grant_identity,
        )
        await require_enabled(db, "drama")

        series = await db.get(DramaSeries, request.series_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, request.canvas_id, populate_existing=True)
        req_node = await db.get(DramaCanvasNode, request.node_id, populate_existing=True)
        if (
            series is None
            or series.project_id != project.id
            or canvas is None
            or canvas.series_id != series.id
            or req_node is None
            or req_node.canvas_id != canvas.id
            or req_node.type != "video"
        ):
            raise NotFoundError("画布视频节点不存在")

        cfg = await db.get(AIConfig, accepted_model.config_id, populate_existing=True)
        if cfg is None or cfg.model_type != "lip_sync":
            raise ConflictError("对口型模型配置已变化，请重新选择")

        # 读取全画布节点与边快照，供连线消歧、自动建立音频边和成环检查使用。
        all_nodes = list(
            await db.scalars(select(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id))
        )
        all_edges = list(
            await db.scalars(select(DramaCanvasEdge).where(DramaCanvasEdge.canvas_id == canvas.id))
        )
        nodes_by_id = {n.id: n for n in all_nodes}
        edge_set = {(e.source_id, e.target_id) for e in all_edges}
        edge_roles = {(e.source_id, e.target_id): (e.role or "default") for e in all_edges}

        incoming_to_req = [e for e in all_edges if e.target_id == req_node.id]
        upstream_video_edges = [
            e
            for e in incoming_to_req
            if e.source_id in nodes_by_id
            and nodes_by_id[e.source_id].type == "video"
            and nodes_by_id[e.source_id].ref_type is None
            and (e.role or "default") == "default"
        ]
        upstream_v2v_edges = [
            e
            for e in incoming_to_req
            if e.source_id in nodes_by_id
            and nodes_by_id[e.source_id].type == "video"
            and nodes_by_id[e.source_id].ref_type is None
            and (e.role or "default") in ("motion_ref", "style_ref")
        ]
        upstream_shot_edges = [
            e
            for e in incoming_to_req
            if e.source_id in nodes_by_id and nodes_by_id[e.source_id].ref_type == "shot"
        ]
        upstream_audio_edges = [
            e
            for e in incoming_to_req
            if e.source_id in nodes_by_id and nodes_by_id[e.source_id].type == "audio"
        ]

        limits = await get_drama_settings(db)
        structure_changed = False

        # 1. 解析源视频、目标节点与运行模式（in_place vs downstream）
        source_video_node: DramaCanvasNode
        source_video_result_id: int | None = None
        source_shot_id: int | None = None
        source_shot_video_id: int | None = None
        source_video_obj: MediaObject
        from_ref_type: str | None = None
        from_ref_id: int | None = None
        lip_sync_mode: str

        if req_node.ref_type == "shot":
            # 分镜引用节点只读，必须派生独立对口型下游视频节点
            if req_node.ref_id is None or req_node.ref_id <= 0:
                raise BadRequestError("分镜引用来源已删除，无法进行对口型")
            shot = await db.get(DramaShot, req_node.ref_id, populate_existing=True)
            if shot is None:
                raise BadRequestError("关联分镜已删除，无法进行对口型")
            shot_video = await db.scalar(
                select(DramaShotVideo)
                .where(
                    DramaShotVideo.shot_id == shot.id,
                    DramaShotVideo.is_selected.is_(True),
                    DramaShotVideo.status == "ready",
                )
                .limit(1)
            )
            if shot_video is None or not shot_video.media_object_id:
                raise BadRequestError("该分镜尚未选定就绪视频版本，无法进行对口型")
            source_video_obj = await videos.require_object(db, project.id, shot_video.media_object_id, "video")
            source_video_node = req_node
            source_shot_id = shot.id
            source_shot_video_id = shot_video.id
            from_ref_type = "shot"
            from_ref_id = shot.id
            lip_sync_mode = "downstream"
            if len(all_nodes) >= limits.max_nodes_per_canvas:
                raise BadRequestError(f"画布节点数量已达上限（{limits.max_nodes_per_canvas}）")
            target_node = DramaCanvasNode(
                id=str(uuid4()),
                canvas_id=canvas.id,
                group_id=req_node.group_id,
                type="video",
                x=req_node.x + 360.0,
                y=req_node.y,
                width=req_node.width,
                height=req_node.height,
                text="对口型视频",
                settings={},
            )
            db.add(target_node)
            await db.flush()
            nodes_by_id[target_node.id] = target_node
            db.add(
                DramaCanvasEdge(
                    canvas_id=canvas.id,
                    source_id=req_node.id,
                    target_id=target_node.id,
                    role="default",
                )
            )
            edge_set.add((req_node.id, target_node.id))
            edge_roles[(req_node.id, target_node.id)] = "default"
            structure_changed = True
        elif ls_req.output_mode == "new_node":
            # 从普通视频节点显式派生独立对口型下游节点
            if upstream_video_edges:
                raise BadRequestError("下游对口型节点请直接生成新版本，无需再次派生新节点")
            src_res, source_video_obj = await _resolve_ready_video_result(
                db, project.id, req_node, explicit_result_id=ls_req.source_result_id, in_place=True
            )
            source_video_node = req_node
            source_video_result_id = src_res.id
            lip_sync_mode = "downstream"
            if len(all_nodes) >= limits.max_nodes_per_canvas:
                raise BadRequestError(f"画布节点数量已达上限（{limits.max_nodes_per_canvas}）")
            target_node = DramaCanvasNode(
                id=str(uuid4()),
                canvas_id=canvas.id,
                group_id=req_node.group_id,
                type="video",
                x=req_node.x + 360.0,
                y=req_node.y,
                width=req_node.width,
                height=req_node.height,
                text="对口型视频",
                settings={},
            )
            db.add(target_node)
            await db.flush()
            nodes_by_id[target_node.id] = target_node
            db.add(
                DramaCanvasEdge(
                    canvas_id=canvas.id,
                    source_id=req_node.id,
                    target_id=target_node.id,
                    role="default",
                )
            )
            edge_set.add((req_node.id, target_node.id))
            edge_roles[(req_node.id, target_node.id)] = "default"
            structure_changed = True
        elif upstream_video_edges or (
            (req_node.settings or {}).get("video_mode") == "lip_sync" and upstream_shot_edges
        ):
            # 下游 DAG 对口型节点：消费唯一上游源视频（或上游分镜引用）
            lip_sync_mode = "downstream"
            target_node = req_node
            if upstream_video_edges:
                src_vid_id = upstream_video_edges[0].source_id
                if ls_req.source_video_node_id is not None and ls_req.source_video_node_id != src_vid_id:
                    raise BadRequestError("指定的源视频节点与当前连入的上游视频节点不一致")
                source_video_node = nodes_by_id[src_vid_id]
                src_res, source_video_obj = await _resolve_ready_video_result(
                    db, project.id, source_video_node, explicit_result_id=ls_req.source_result_id, in_place=False
                )
                source_video_result_id = src_res.id
            else:
                src_shot_node = nodes_by_id[upstream_shot_edges[0].source_id]
                if src_shot_node.ref_id is None or src_shot_node.ref_id <= 0:
                    raise BadRequestError("上游分镜引用来源已删除，无法进行对口型")
                shot = await db.get(DramaShot, src_shot_node.ref_id, populate_existing=True)
                if shot is None:
                    raise BadRequestError("上游关联分镜已删除，无法进行对口型")
                shot_video = await db.scalar(
                    select(DramaShotVideo)
                    .where(
                        DramaShotVideo.shot_id == shot.id,
                        DramaShotVideo.is_selected.is_(True),
                        DramaShotVideo.status == "ready",
                    )
                    .limit(1)
                )
                if shot_video is None or not shot_video.media_object_id:
                    raise BadRequestError("上游分镜尚未选定就绪视频版本，无法进行对口型")
                source_video_obj = await videos.require_object(db, project.id, shot_video.media_object_id, "video")
                source_video_node = src_shot_node
                source_shot_id = shot.id
                source_shot_video_id = shot_video.id
                from_ref_type = "shot"
                from_ref_id = shot.id
        else:
            # 节点内就地对口型（若节点显式为 lip_sync 模式且既无上游源视频也无自身视频，给出明确指引）
            if (req_node.settings or {}).get("video_mode") == "lip_sync" and req_node.current_result_id is None:
                if upstream_v2v_edges:
                    raise BadRequestError(
                        "上游视频连线当前为 V2V 参考角色，若要作为对口型源视频请将连线切换为「对口型源（default）」"
                    )
                raise BadRequestError("对口型节点尚未连接上游源视频，请连入一个就绪的视频节点")
            lip_sync_mode = "in_place"
            target_node = req_node
            source_video_node = req_node
            src_res, source_video_obj = await _resolve_ready_video_result(
                db, project.id, req_node, explicit_result_id=ls_req.source_result_id, in_place=True
            )
            source_video_result_id = src_res.id

        # 2. 解析目标音频节点，并确保存在真实的 audio -> target_node (role="audio") 边（消除隐藏依赖）
        chosen_audio_id = ls_req.audio_node_id
        if chosen_audio_id is None:
            if upstream_audio_edges:
                chosen_audio_id = upstream_audio_edges[0].source_id
            else:
                raise BadRequestError("请先连入或选择一个就绪的目标配音（audio）节点")
        audio_node = nodes_by_id.get(chosen_audio_id)
        if audio_node is None or audio_node.type != "audio" or audio_node.ref_type is not None:
            raise BadRequestError("目标配音节点不存在或不是有效的音频节点")
        audio_res, audio_obj = await _resolve_ready_audio_result(
            db, project.id, audio_node, explicit_result_id=ls_req.audio_result_id
        )

        existing_target_audio_edges = [
            e
            for e in all_edges
            if e.target_id == target_node.id
            and e.source_id in nodes_by_id
            and nodes_by_id[e.source_id].type == "audio"
        ]
        # 切换音频源时先移除目标节点原有的其他音频连线，再按 DAG 校验新建实边。
        for old_edge in existing_target_audio_edges:
            if old_edge.source_id != audio_node.id:
                await db.execute(
                    delete(DramaCanvasEdge).where(
                        DramaCanvasEdge.canvas_id == canvas.id,
                        DramaCanvasEdge.source_id == old_edge.source_id,
                        DramaCanvasEdge.target_id == target_node.id,
                    )
                )
                edge_set.discard((old_edge.source_id, target_node.id))
                edge_roles.pop((old_edge.source_id, target_node.id), None)
                structure_changed = True

        if (audio_node.id, target_node.id) not in edge_set:
            conn_err = canvas_svc.validate_connection(
                nodes_by_id,
                edge_set,
                audio_node.id,
                target_node.id,
                role="audio",
                edge_roles=edge_roles,
            )
            if conn_err is not None:
                raise BadRequestError(f"无法建立音频到视频的依赖连线：{conn_err}")
            db.add(
                DramaCanvasEdge(
                    canvas_id=canvas.id,
                    source_id=audio_node.id,
                    target_id=target_node.id,
                    role="audio",
                )
            )
            edge_set.add((audio_node.id, target_node.id))
            edge_roles[(audio_node.id, target_node.id)] = "audio"
            structure_changed = True
        elif edge_roles.get((audio_node.id, target_node.id)) != "audio":
            existing_row = await db.get(DramaCanvasEdge, (canvas.id, audio_node.id, target_node.id))
            if existing_row is not None:
                existing_row.role = "audio"
                edge_roles[(audio_node.id, target_node.id)] = "audio"
                structure_changed = True

        # 3. 统一回写节点 settings.lip_sync（以及下游模式 video_mode="lip_sync"）并递增 revision
        lip_sync_dict = _build_lip_sync_settings_dict(ls_req)
        old_settings = dict(target_node.settings or {})
        new_settings = dict(old_settings)
        new_settings["lip_sync"] = lip_sync_dict
        if lip_sync_mode == "downstream":
            new_settings["video_mode"] = "lip_sync"
        try:
            validated_settings = validate_node_settings("video", new_settings)
        except ValueError as exc:
            raise BadRequestError(str(exc)) from exc
        if validated_settings != old_settings:
            target_node.settings = validated_settings
            structure_changed = True

        # 4. 容量与忙碌校验
        result_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == target_node.id)
        )
        if result_count >= limits.max_results_per_node:
            raise ConflictError(
                f"单个节点最多保留 {limits.max_results_per_node} 条历史结果，请先清理旧记录",
                extra={"code": "canvas_result_limit"},
            )
        active_task = await canvas_svc._active_node_task(db, project.id, [target_node.id])  # noqa: SLF001
        if active_task is not None:
            raise ConflictError(
                "该视频节点已有进行中的生成或处理任务，请等待完成或先取消",
                extra={"code": "canvas_node_busy"},
            )

        # 5. 服务端权威预计输出秒数与适配器能力预检（受理前拦截不支持参数，绝不静默丢弃）
        duration_seconds = estimate_lip_sync_duration_seconds(
            source_video_obj.duration_ms,
            audio_obj.duration_ms,
            start_ms=ls_req.start_ms,
            end_ms=ls_req.end_ms,
            sync_mode=ls_req.sync_mode,
        )
        ls_inputs = LipSyncInputs(
            video_object_id=source_video_obj.id,
            audio_object_id=audio_obj.id,
            duration_seconds=duration_seconds,
            face_box=ls_req.face_box.model_dump() if ls_req.face_box is not None else None,
            start_ms=ls_req.start_ms,
            end_ms=ls_req.end_ms,
            sync_mode=ls_req.sync_mode,
        )
        try:
            provider_preview = build_lip_sync_provider(
                cfg.provider,
                ctx.cipher.decrypt(cfg.api_key_enc),
                cfg.base_url,
                ctx.settings.ai_request_timeout,
                allow_private=ctx.settings.allow_private_ai_endpoints,
            )
            cap = provider_preview.capabilities(cfg.model)
            # 校验参数能力边界（URL/Path 占位仅用于验证模型、时长、人脸框、时间窗与同步模式）
            provider_preview.validate(
                LipSyncRequest(
                    model=cfg.model,
                    duration_seconds=duration_seconds,
                    video_url="https://example.invalid/v.mp4" if cap.input_transport != "multipart_upload" else None,
                    audio_url="https://example.invalid/a.mp3" if cap.input_transport != "multipart_upload" else None,
                    video_path=Path("/dev/null") if cap.input_transport == "multipart_upload" else None,
                    audio_path=Path("/dev/null") if cap.input_transport == "multipart_upload" else None,
                    video_duration_ms=source_video_obj.duration_ms,
                    audio_duration_ms=audio_obj.duration_ms,
                    options=LipSyncOptions(
                        face_box=(
                            LipSyncFaceBox(
                                ls_req.face_box.x, ls_req.face_box.y, ls_req.face_box.w, ls_req.face_box.h
                            )
                            if ls_req.face_box is not None
                            else None
                        ),
                        start_ms=ls_req.start_ms,
                        end_ms=ls_req.end_ms,
                        sync_mode=ls_req.sync_mode,
                    ),
                )
            )
        except AIProviderError as exc:
            raise BadRequestError(str(exc)) from exc

        if structure_changed:
            canvas.revision += 1

        normalized_ls = normalize_lip_sync_options_for_fingerprint(lip_sync_dict)
        fp = compute_lip_sync_fingerprint(source_video_obj.id, audio_obj.id, normalized_ls)
        snapshot: dict[str, Any] = {
            "fingerprint_kind": "lip_sync",
            "lip_sync_mode": lip_sync_mode,
            "source_video_node_id": source_video_node.id,
            "source_video_result_id": source_video_result_id,
            "source_video_object_id": source_video_obj.id,
            "source_audio_node_id": audio_node.id,
            "source_audio_result_id": audio_res.id,
            "source_audio_object_id": audio_obj.id,
            "from_node_id": source_video_node.id,
            "from_ref_type": from_ref_type,
            "from_ref_id": from_ref_id,
            "lip_sync": normalized_ls,
            "lip_sync_fingerprint": fp,
            "duration_seconds": duration_seconds,
            "poster_storage_id": str(uuid4()),
            "model": cfg.model,
            "provider": cfg.provider,
        }
        row = DramaCanvasResult(
            node_id=target_node.id,
            kind="video",
            status="pending",
            source="edited",
            params=snapshot,
            error_message="",
        )
        db.add(row)
        await db.flush()

        job_id = await external_jobs.create_job(
            db,
            ctx,
            actor_id=user_id,
            config=cfg,
            request=ls_inputs.model_dump(),
            kind="lip_sync",
            project_id=project.id,
            project_binding=accepted_model,
            plugin_id="drama",
            source_kind=KIND,
            owner_ref=f"drama.canvas_result:{row.id}",
        )
        row.job_id = job_id
        await db.flush()

        payload: dict[str, Any] = {
            "request": request.model_dump(mode="json"),
            "target_node_id": target_node.id,
            "result_id": row.id,
            "external_job_id": job_id,
            "external_job_ids": [job_id],
            "ai_config_id": accepted_model.config_id,
            "source_video_node_id": source_video_node.id,
            "source_video_result_id": source_video_result_id,
            "source_video_object_id": source_video_obj.id,
            "source_audio_node_id": audio_node.id,
            "source_audio_result_id": audio_res.id,
            "source_audio_object_id": audio_obj.id,
            "source_shot_id": source_shot_id,
            "source_shot_video_id": source_shot_video_id,
        }
        return TaskSpec(
            project.id,
            None,
            f"drama.canvas_node:{target_node.id}",
            f"画布视频对口型 · {canvas.name}",
            payload,
        )

    async def bind_queued(self, db, task):
        payload = task.input
        row = await db.get(DramaCanvasResult, payload["result_id"], populate_existing=True)
        external = await db.get(AiExternalJob, payload["external_job_id"], populate_existing=True)
        if (
            row is None
            or external is None
            or row.node_id != payload["target_node_id"]
            or row.job_id != external.id
            or row.task_id not in (None, task.retry_of_id)
            or external.task_id not in (None, task.retry_of_id)
        ):
            raise ConflictError("画布对口型任务预留已变化")
        row.task_id = external.task_id = task.id
        if row.status != "ready" and external.state in {"created", "submitted", "succeeded"}:
            row.status, row.error_message = "pending", ""
        await db.flush()
        await queue_canvas_task_event(db, task, status="queued", node_ids=[payload["target_node_id"]])

    async def validate_retry(self, db, ctx, *, user_id, task, admission, accepted_model):
        binding = project_ai_config.deserialize_project_model(
            task.input.get("_project_model"),
            actor_id=user_id,
            project_id=task.project_id,
            project_owner_id=accepted_model.project_owner_id,
        )
        if (
            task.user_id != user_id
            or task.kind != KIND
            or binding != accepted_model
            or accepted_model.model_type != "lip_sync"
        ):
            raise ConflictError("画布对口型任务的原模型或授权已变化")
        await project_access.require_project(
            db,
            user_id,
            task.project_id,
            "content.edit",
            for_update=True,
            visibility_write=True,
            grant_identity=accepted_model.grant_identity,
        )
        await project_access.require_project(
            db,
            user_id,
            task.project_id,
            "ai.use",
            grant_identity=accepted_model.grant_identity,
        )
        await require_enabled(db, "drama")
        row = await db.get(DramaCanvasResult, task.input["result_id"], populate_existing=True)
        external = await db.get(AiExternalJob, task.input.get("external_job_id"), populate_existing=True)
        if (
            row is None
            or external is None
            or row.task_id != task.id
            or row.job_id != external.id
        ):
            raise ConflictError("原对口型结果记录已删除或已由其他任务接管")
        # 显式状态矩阵：仅 created / submitted / succeeded 允许续跑，submitting 与不可恢复终态拒绝。
        state = external_jobs.check_retryable_state(external)
        if state == "created":
            # 尚未提交厂商时，完整复验源视频与源音频仍在且属于本作品。
            await videos.require_object(db, task.project_id, task.input["source_video_object_id"], "video")
            await videos.require_object(db, task.project_id, task.input["source_audio_object_id"], "audio")
        elif state == "succeeded" and external.result_object_id:
            await videos.require_object(db, task.project_id, external.result_object_id, "video")
        return TaskSpec(task.project_id, None, task.resource_key, task.title, dict(task.input))

    async def build_job(self, ctx, task, *, execution: TaskExecutionIdentity) -> CanvasLipSyncJob:
        if execution.kind != KIND or not matches_running(execution, task):
            raise ConflictError("画布对口型任务执行身份已变化")
        original = execution.input
        request = CanvasLipSyncTaskParams.model_validate(original["request"])
        async with ctx.sessionmaker() as db:
            await require_write_execution(db, execution)
            project = await project_access.require_project(
                db, execution.actor_id, execution.project_id, "ai.use", grant_identity=execution.grant_identity
            )
            await project_access.require_project(
                db, execution.actor_id, execution.project_id, "content.edit", grant_identity=execution.grant_identity
            )
            binding = project_ai_config.deserialize_project_model(
                original.get("_project_model"),
                actor_id=execution.actor_id,
                project_id=project.id,
                project_owner_id=project.user_id,
            )
            if (
                not binding
                or binding.model_type != "lip_sync"
                or binding.config_id != original.get("ai_config_id")
                or binding.grant_identity != execution.grant_identity
                or request.project_id != project.id
            ):
                raise ConflictError("画布对口型任务的模型绑定已变化")
            row = await db.get(DramaCanvasResult, original["result_id"], populate_existing=True)
            if row is None or row.node_id != original["target_node_id"] or row.task_id != task.id:
                raise ConflictError("画布对口型结果记录已变化")
            stamp = await read_visibility_stamp(db, project.id)
        guard = collaboration_ai_guard.for_task(
            execution,
            binding,
            stamp,
            cipher=ctx.cipher,
            allow_private=ctx.settings.allow_private_ai_endpoints,
        )
        return CanvasLipSyncJob(
            execution=execution,
            request=request,
            target_node_id=original["target_node_id"],
            result_id=original["result_id"],
            external_job_id=original["external_job_id"],
            owner_id=project.user_id,
            guard=guard,
        )

    async def run(self, job: CanvasLipSyncJob, ctx):
        async with ctx.sessionmaker() as db:
            row = await _require_result_row(db, job)
            external = await db.get(AiExternalJob, job.external_job_id, populate_existing=True)
            if external is None:
                raise ConflictError("原厂商对口型任务记录已删除")
            if row.status == "ready" and row.media_object_id and row.duration_ms:
                job.final_payload = {
                    "result_id": row.id,
                    "node_id": job.target_node_id,
                    "kind": "video",
                    "media_object_id": row.media_object_id,
                    "poster_object_id": row.poster_object_id,
                    "duration_ms": row.duration_ms,
                }
                yield "done", job.final_payload
                return
            if external.state in _TERMINAL_EXTERNAL:
                yield "error", {"detail": external.error_message or "厂商对口型任务已结束，请重新发起"}
                return

        queue: asyncio.Queue = asyncio.Queue()

        async def emit(stage: str, percent: int):
            queue.put_nowait(("stage", {"stage": stage, "progress": min(92, max(3, percent))}))

        async def drive_worker():
            try:
                (object_id,) = await external_jobs.drive(
                    ctx, [job.external_job_id], execution=job.execution, emit=emit
                )
                queue.put_nowait(("ok", object_id))
            except BaseException as exc:  # noqa: BLE001
                queue.put_nowait(("exc", exc))

        worker = asyncio.create_task(drive_worker())
        object_id: str | None = None
        try:
            while True:
                tag, data = await queue.get()
                if tag == "stage":
                    yield "stage", data
                elif tag == "ok":
                    object_id = data
                    break
                else:
                    if isinstance(data, VisibilityPolicyError):
                        raise data
                    if isinstance(data, AppError):
                        yield "error", {"detail": data.detail}
                        return
                    raise data
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

        assert object_id is not None
        yield "stage", {"stage": "正在提取对口型视频封面与时长", "progress": 95}
        try:
            poster_id, duration = await _prepare_lip_sync_assets(ctx, job, object_id)
        except VisibilityPolicyError:
            raise
        except AppError as exc:
            yield "error", {"detail": exc.detail}
            return

        job.final_payload = {
            "result_id": job.result_id,
            "node_id": job.target_node_id,
            "kind": "video",
            "media_object_id": object_id,
            "poster_object_id": poster_id,
            "duration_ms": duration,
        }
        yield "done", job.final_payload

    def stream_guard(self, job: CanvasLipSyncJob, *, execution, current_execution, event, data):
        if execution != current_execution:
            raise ConflictError("画布对口型任务执行身份已变化")
        return job.guard

    async def verify_event(self, db, task, *, job: CanvasLipSyncJob, execution, current_execution, event, data):
        if execution != current_execution or not matches_running(execution, task):
            raise ConflictError("画布对口型事件不属于当前执行")
        await job.guard.require_task_write(db)

    async def verify_finalization(
        self, db, task, *, job: CanvasLipSyncJob, execution, current_execution, status, result, text
    ):
        if status != "succeeded":
            return
        if job is None or execution != current_execution or not matches_running(execution, task):
            raise ConflictError("画布对口型结果不属于当前执行")
        if result != job.final_payload or not isinstance(result, dict):
            raise ConflictError("画布对口型结果不匹配")
        await job.guard.require_task_write(db)
        node = await db.get(DramaCanvasNode, job.target_node_id, populate_existing=True)
        row = await db.get(DramaCanvasResult, job.result_id, populate_existing=True)
        if node is None or row is None or row.node_id != node.id or row.task_id != task.id:
            raise ConflictError("画布对口型节点或结果记录已变化")
        await videos.require_object(db, task.project_id, result["media_object_id"], "video")
        await videos.require_object(db, task.project_id, result["poster_object_id"], "image")
        row.media_object_id = result["media_object_id"]
        row.poster_object_id = result["poster_object_id"]
        row.duration_ms = result["duration_ms"]
        row.status = "ready"
        row.error_message = ""
        node.current_result_id = row.id
        await db.flush()
        await queue_canvas_task_event(db, task, status="succeeded", node_ids=[node.id])

    async def finalize_failure(self, db, task):
        payload = task.input if isinstance(task.input, dict) else {}
        result_id = payload.get("result_id")
        if not isinstance(result_id, int):
            return
        row = await db.get(DramaCanvasResult, result_id, populate_existing=True)
        if row is None or row.task_id != task.id or row.status == "ready":
            return
        external = (
            await db.get(AiExternalJob, payload.get("external_job_id"), populate_existing=True)
            if payload.get("external_job_id")
            else None
        )
        # 仅当任务明确取消或外部台账已终态时标记结果失败/取消，避免临时故障破坏可续等台账的媒体产物。
        row.status = "cancelled" if task.status == "cancelled" else "failed"
        row.error_message = (task.error or (external.error_message if external else "") or "")[:500]
        await queue_canvas_task_event(db, task, status=row.status)
        if task.status == "cancelled" or (external is not None and external.state in _TERMINAL_EXTERNAL):
            poster_oid = row.params.get("poster_storage_id") if isinstance(row.params, dict) else None
            if isinstance(poster_oid, str):
                obj = await db.scalar(
                    select(MediaObject.id).where(
                        MediaObject.id == poster_oid,
                        MediaObject.project_id == task.project_id,
                        MediaObject.scope == "project",
                        MediaObject.plugin_id == "drama",
                        MediaObject.kind == "image",
                        MediaObject.parent_id.is_(None),
                        MediaObject.source == "generated",
                    )
                )
                if obj is not None:
                    linked = await db.scalar(
                        select(DramaCanvasResult.id).where(
                            DramaCanvasResult.poster_object_id == obj, DramaCanvasResult.status == "ready"
                        )
                    )
                    if linked is None:
                        await cleanup.mark_deleted(db, [obj])

    async def on_abort(self, ctx, task, *, execution=None, terminal_status=None):
        payload = task.input if isinstance(task.input, dict) else {}
        ext_id = payload.get("external_job_id")
        if not ext_id:
            return
        # 仅在显式取消、管理员取消、排队取消或排空删除时取消远端任务；进程中断自动续等保留 submitted 台账。
        if terminal_status != "cancelled" and not (
            terminal_status is None
            and (
                task.status == "queued"
                or task.cancel_requested_at is not None
                or task.admin_cancel_operation_id is not None
            )
        ):
            return
        await external_jobs.cancel_jobs(
            ctx,
            [ext_id],
            actor_id=task.user_id,
            project_id=task.project_id,
            task=task,
            execution=execution,
        )

    def progress(self, task, text):
        return task.progress

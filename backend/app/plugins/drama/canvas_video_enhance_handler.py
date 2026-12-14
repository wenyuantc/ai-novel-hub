"""画布视频后期增强任务处理器：双引擎（本地 FFmpeg minterpolate / 专有云端 video_tool 异步台账）。"""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from sqlalchemy import func, select

from app.ai import external_jobs
from app.ai.providers.base import AIProviderError
from app.ai.providers.video_tool import (
    resolution_meets_target,
    verify_enhanced_video_metrics,
    video_tool_capabilities,
)
from app.ai.video_tool_job_inputs import VideoToolInputs
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models import AIConfig
from app.models.ai_external_jobs import AiExternalJob
from app.models.ai_usage import MAX_VIDEO_SECONDS
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import CANVAS_TEXT_MAX
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_export, canvas_refs, canvas_video_enhance, exports, videos
from app.plugins.drama.services.canvas_collab import queue_canvas_task_event
from app.plugins.drama.services.canvas_media import MAX_VIDEO_UPLOAD_BYTES
from app.plugins.drama.services.canvas_video_enhance import CanvasVideoEnhanceTaskParams
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.drama.settings import get_drama_settings
from app.plugins.drama.video_models import DramaShotVideo
from app.plugins.state import require_enabled
from app.services import project_access, project_ai_config
from app.services.ai_dispatch import VisibilityPolicyError
from app.services.collaboration_task_access import bind_task_grant, task_grant_identity
from app.services.task_engine.execution_identity import (
    TaskExecutionIdentity,
    matches_running,
    require_write_execution,
    same_execution,
)
from app.services.task_engine.registry import TaskSpec

KIND = canvas_video_enhance.KIND
ORIGIN_LOCAL = "drama_canvas_video_enhance"
MAX_ENHANCED_VIDEO_BYTES = 500 * 1024 * 1024
_TERMINAL_EXTERNAL = {"failed", "cancelled", "expired"}


@dataclass
class CanvasVideoEnhanceJob:
    execution: TaskExecutionIdentity
    request: CanvasVideoEnhanceTaskParams
    result_id: int
    source_node_id: str
    target_node_id: str
    owner_id: int
    object_id: str | None
    poster_object_id: str
    external_job_id: str | None
    params: dict[str, Any]
    binding: project_ai_config.ResolvedProjectModel | None
    cipher: Any
    settings: Any
    final_payload: dict[str, Any] | None = None

    async def require_write(self, db):
        await require_write_execution(
            db,
            self.execution,
            project_owner_id=self.owner_id if self.execution.grant_identity is not None else None,
        )
        project = await project_access.require_project(
            db,
            self.execution.actor_id,
            self.request.project_id,
            "content.edit",
            grant_identity=self.execution.grant_identity,
        )
        await require_enabled(db, "drama")
        if self.request.enhance.engine == "video_tool":
            await project_access.require_project(
                db,
                self.execution.actor_id,
                project.id,
                "ai.use",
                grant_identity=self.execution.grant_identity,
            )
            if self.binding is None:
                raise ConflictError("视频后期增强的模型绑定缺失")
            await project_ai_config.revalidate_project_model(
                db,
                self.binding,
                cipher=self.cipher,
                allow_private=self.settings.allow_private_ai_endpoints,
            )
        row = await db.get(DramaCanvasResult, self.result_id, populate_existing=True)
        node = await db.get(DramaCanvasNode, self.target_node_id, populate_existing=True)
        source = await db.get(DramaCanvasNode, self.source_node_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, self.request.canvas_id, populate_existing=True)
        series = await db.get(DramaSeries, self.request.series_id, populate_existing=True)
        if (
            project.user_id != self.owner_id
            or series is None
            or series.project_id != project.id
            or canvas is None
            or canvas.series_id != series.id
            or node is None
            or node.canvas_id != canvas.id
            or node.type != "video"
            or node.ref_type is not None
            or source is None
            or source.canvas_id != canvas.id
            or source.type != "video"
            or source.ref_type != self.params["from_ref_type"]
            or source.ref_id != self.params["from_ref_id"]
            or row is None
            or row.node_id != node.id
            or row.task_id != self.execution.task_id
            or row.source != "edited"
            or row.kind != "video"
            or row.status not in {"pending", "generating"}
        ):
            raise ConflictError("视频画质增强的来源或执行身份已变化")
        if self.params["from_result_id"] is not None:
            original = await db.get(DramaCanvasResult, self.params["from_result_id"], populate_existing=True)
            if (
                original is None
                or original.node_id != source.id
                or original.status != "ready"
                or original.kind != "video"
                or original.media_object_id != self.params["from_object_id"]
            ):
                raise ConflictError("视频画质增强的原视频版本已变化")
        await videos.require_object(db, project.id, self.params["from_object_id"], "video")
        return row


def _title_for(canvas_name: str, operation: str, engine: str, target_resolution: str | None) -> str:
    if operation == "upscale":
        res_label = (target_resolution or "1080p").upper()
        return f"视频 AI 超分（{res_label}） · {canvas_name}"
    mode_label = "本地 FFmpeg" if engine == "local_ffmpeg" else "云端模型"
    return f"视频插帧 60fps（{mode_label}） · {canvas_name}"


def _node_prefix_for(operation: str, target_resolution: str | None) -> str:
    if operation == "upscale":
        return f"【{(target_resolution or '1080p').upper()} 超分】"
    return "【60fps 插帧】"


class CanvasVideoEnhanceHandler:
    kinds = (KIND,)
    scope_out = staticmethod(scope_out)
    execution_identity_aware = True
    collaboration_execution_ready = True
    non_ai_admission = True
    atomic_finalization = True
    abort_status_aware = True
    retryable = False

    def should_resume_after_interrupt(self, task_or_execution) -> bool:
        """云端 video_tool 走 ai_external_jobs 可跨进程中断续等；本地 FFmpeg 无需外部续等。"""
        payload = getattr(task_or_execution, "input", None)
        return isinstance(payload, dict) and bool(payload.get("external_job_id"))

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params):
        request = CanvasVideoEnhanceTaskParams.model_validate(params)
        if kind != KIND:
            raise BadRequestError("视频画质增强任务类型无效")
        project = await project_access.require_project(
            db, user_id, request.project_id, "content.edit", for_update=True, visibility_write=True
        )
        await require_enabled(db, "drama")
        series = await db.get(DramaSeries, request.series_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, request.canvas_id, populate_existing=True)
        source = await db.get(DramaCanvasNode, request.node_id, populate_existing=True)
        if (
            series is None
            or series.project_id != project.id
            or canvas is None
            or canvas.series_id != series.id
            or source is None
            or source.canvas_id != canvas.id
            or source.type != "video"
        ):
            raise NotFoundError("视频画布节点不存在")

        _, access, member = await project_access.resolve_access(db, user_id, project.id, for_update=True)
        grant = (member.invitation_id, member.revision) if access.is_collaborator and member is not None else None
        body = request.enhance

        ffmpeg.require_available(settings=ctx.settings)
        await canvas_svc.require_nodes_idle(db, project.id, [source.id])

        from_result_id: int | None = None
        source_shot_id: int | None = None
        source_shot_video_id: int | None = None
        if source.ref_type == "shot":
            if body.result_id is not None:
                raise BadRequestError("分镜引用节点不能选择画布历史结果")
            ref = (await canvas_refs.resolve_nodes(db, series, [source])).get(source.id)
            if ref is None or ref.deleted or not ref.media_object_id:
                raise BadRequestError("该分镜引用尚无可用视频")
            source_object_id = ref.media_object_id
            source_shot_id = source.ref_id
            source_shot_video_id = await db.scalar(
                select(DramaShotVideo.id).where(DramaShotVideo.media_object_id == source_object_id).limit(1)
            )
        else:
            if source.ref_type is not None:
                raise BadRequestError("该引用节点不支持视频画质增强")
            from_result_id = body.result_id if body.result_id is not None else source.current_result_id
            original = await db.get(DramaCanvasResult, from_result_id) if from_result_id is not None else None
            if (
                original is None
                or original.node_id != source.id
                or original.kind != "video"
                or original.status != "ready"
                or not original.media_object_id
            ):
                raise BadRequestError("所选视频结果未完成，无法进行画质增强")
            source_object_id = original.media_object_id

        obj = await videos.require_object(db, project.id, source_object_id, "video")
        if obj.size_bytes > MAX_VIDEO_UPLOAD_BYTES:
            raise BadRequestError(f"源视频超过 {MAX_VIDEO_UPLOAD_BYTES // (1024 * 1024)}MB，无法执行视频画质增强")

        # 复核源视频元数据限制（以服务端预检为准，执行时再以实时 FFprobe 二次核验）
        if body.operation == "upscale" and request.source_width and request.source_height:
            assert body.target_resolution is not None
            if resolution_meets_target(request.source_width, request.source_height, body.target_resolution):
                raise BadRequestError("源视频已达到所选超分档位，无需重复超分")
        if body.operation == "interpolate" and request.source_fps is not None:
            if request.source_fps >= ffmpeg.MAX_INTERPOLATE_SOURCE_FPS:
                raise BadRequestError("源视频已达到高帧率，无需再执行 60fps 插帧")

        binding: project_ai_config.ResolvedProjectModel | None = None
        cfg: AIConfig | None = None
        if body.engine == "video_tool":
            await project_access.require_project(db, user_id, project.id, "ai.use", grant_identity=grant)
            binding = await project_ai_config.resolve_project_model(
                db,
                user_id,
                project.id,
                "video_tool",
                cipher=ctx.cipher,
                config_id=request.ai_config_id,
                allow_private=ctx.settings.allow_private_ai_endpoints,
                for_update=True,
            )
            if (
                request.expected_config_instance_key is not None
                and binding.config_instance_key != request.expected_config_instance_key
            ):
                raise ConflictError(
                    "所选视频后处理模型已删除或替换，请刷新后重新选择",
                    extra={"code": "drama_model_changed"},
                )
            cfg = await db.get(AIConfig, binding.config_id, populate_existing=True)
            if cfg is None or cfg.model_type != "video_tool":
                raise BadRequestError("需要有效的视频后处理模型配置")
            cap = video_tool_capabilities(cfg.provider, cfg.model)
            if body.operation not in cap.operations:
                raise BadRequestError("所选视频后处理模型不支持当前增强操作")
            if body.operation == "upscale" and body.target_resolution not in cap.upscale_resolutions:
                raise BadRequestError("所选视频后处理模型不支持当前超分分辨率")
            if body.operation == "upscale" and body.fidelity is not None and not cap.supports_fidelity:
                raise BadRequestError("所选视频后处理模型不支持调节保真度")
            if body.operation == "interpolate" and body.target_fps not in cap.interpolate_fps:
                raise BadRequestError("所选视频后处理模型不支持 60fps 插帧")

        limits = await get_drama_settings(db)
        target = source
        if source.ref_type is not None or body.output_mode == "new_node":
            node_count = await db.scalar(
                select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
            )
            if (node_count or 0) >= limits.max_nodes_per_canvas:
                raise ConflictError(
                    f"画布节点数量已达上限 {limits.max_nodes_per_canvas}",
                    extra={"code": "canvas_node_limit"},
                )
            prefix = _node_prefix_for(body.operation, body.target_resolution)
            target = DramaCanvasNode(
                id=str(uuid4()),
                canvas_id=canvas.id,
                group_id=source.group_id,
                type="video",
                x=source.x + (source.width or 280.0) + 84.0,
                y=source.y,
                text=(prefix + source.text)[:CANVAS_TEXT_MAX],
                settings={},
            )
            db.add(target)
            canvas.revision += 1
            await db.flush()

        result_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == target.id)
        )
        if (result_count or 0) >= limits.max_results_per_node:
            raise ConflictError(
                f"节点历史结果数量已达上限 {limits.max_results_per_node}，请先删除旧版本",
                extra={"code": "canvas_result_limit"},
            )

        poster_id = str(uuid4())
        source_res = (
            f"{request.source_width}x{request.source_height}"
            if request.source_width and request.source_height
            else None
        )
        frozen: dict[str, Any] = {
            "fingerprint_kind": "video_enhance",
            "enhance_operation": body.operation,
            "enhance_engine": body.engine,
            "source_resolution": source_res,
            "target_resolution": body.target_resolution,
            "source_fps": round(request.source_fps, 2) if request.source_fps is not None else None,
            "target_fps": body.target_fps,
            "fidelity": body.fidelity,
            "from_node_id": source.id,
            "from_result_id": from_result_id,
            "from_object_id": source_object_id,
            "from_ref_type": source.ref_type,
            "from_ref_id": source.ref_id,
            "poster_storage_id": poster_id,
        }
        row = DramaCanvasResult(
            node_id=target.id,
            kind="video",
            status="pending",
            source="edited",
            params=frozen,
        )
        db.add(row)
        await db.flush()

        task_input: dict[str, Any] = {
            "request": request.model_dump(mode="json"),
            "source_node_id": source.id,
            "node_id": target.id,
            "target_node_id": target.id,
            "result_id": row.id,
            "poster_object_id": poster_id,
            "source_video_object_id": source_object_id,
            "source_shot_id": source_shot_id,
            "source_shot_video_id": source_shot_video_id,
            "params": frozen,
            "_local_media": {"project_owner_id": project.user_id},
        }

        if body.engine == "video_tool":
            assert binding is not None and cfg is not None
            dur_ms = obj.duration_ms or request.source_duration_ms or 5000
            duration_seconds = max(1, min(MAX_VIDEO_SECONDS, (int(dur_ms) + 999) // 1000))
            vt_inputs = VideoToolInputs(
                video_object_id=source_object_id,
                operation=body.operation,
                duration_seconds=duration_seconds,
                target_resolution=body.target_resolution,
                target_fps=body.target_fps,
                fidelity=body.fidelity,
                source_width=request.source_width,
                source_height=request.source_height,
                source_fps=request.source_fps,
            )
            external_job_id = await external_jobs.create_job(
                db,
                ctx,
                actor_id=user_id,
                config=cfg,
                request=vt_inputs.model_dump(),
                kind="video_tool",
                project_id=project.id,
                project_binding=binding,
                plugin_id="drama",
                source_kind=KIND,
                owner_ref=f"drama.canvas_result:{row.id}",
            )
            row.job_id = external_job_id
            await db.flush()
            task_input["external_job_id"] = external_job_id
            task_input["external_job_ids"] = [external_job_id]
            task_input["ai_config_id"] = binding.config_id
            task_input["_project_model"] = project_ai_config.serialize_project_model(binding)
        else:
            task_input["object_id"] = str(uuid4())

        title = _title_for(canvas.name, body.operation, body.engine, body.target_resolution)
        return TaskSpec(
            project.id,
            None,
            f"drama.canvas_node:{target.id}",
            title,
            bind_task_grant(task_input, grant),
        )

    async def bind_queued(self, db, task):
        payload = task.input
        row = await db.get(DramaCanvasResult, payload["result_id"], populate_existing=True)
        if (
            row is None
            or row.node_id != payload["target_node_id"]
            or row.task_id not in (None, task.retry_of_id)
        ):
            raise ConflictError("视频画质增强结果预留已变化")
        ext_id = payload.get("external_job_id")
        if ext_id is not None:
            external = await db.get(AiExternalJob, ext_id, populate_existing=True)
            if (
                external is None
                or row.job_id != external.id
                or external.task_id not in (None, task.retry_of_id)
            ):
                raise ConflictError("视频画质增强外部台账预留已变化")
            row.task_id = external.task_id = task.id
            if row.status != "ready" and external.state in {"created", "submitted", "succeeded"}:
                row.status, row.error_message = "pending", ""
        else:
            if row.status != "pending":
                raise ConflictError("视频画质增强结果预留已变化")
            row.task_id = task.id
        await queue_canvas_task_event(db, task, status="queued", node_ids=[payload["target_node_id"]])
        await db.flush()

    async def validate_retry(self, db, ctx, *, user_id, task):
        payload = task.input
        request = CanvasVideoEnhanceTaskParams.model_validate(payload["request"])
        if request.enhance.engine == "local_ffmpeg":
            spec = await self.validate_and_claim(db, ctx, user_id=user_id, kind=task.kind, params=payload["request"])
            if task_grant_identity(spec.input) != task_grant_identity(payload):
                raise ConflictError("视频画质增强的原协作授权已变化")
            return spec

        # 云端 video_tool 仅允许在原外部台账可安全续跑时复接，避免重复计费。
        owner_id = payload["_local_media"]["project_owner_id"]
        binding = project_ai_config.deserialize_project_model(
            payload.get("_project_model"),
            actor_id=user_id,
            project_id=task.project_id,
            project_owner_id=owner_id,
        )
        if (
            binding is None
            or binding.model_type != "video_tool"
            or binding.grant_identity != task_grant_identity(payload)
        ):
            raise ConflictError("视频画质增强的原模型或授权已变化")
        await project_access.require_project(
            db,
            user_id,
            task.project_id,
            "content.edit",
            for_update=True,
            visibility_write=True,
            grant_identity=binding.grant_identity,
        )
        await project_access.require_project(
            db, user_id, task.project_id, "ai.use", grant_identity=binding.grant_identity
        )
        await require_enabled(db, "drama")
        await project_ai_config.revalidate_project_model(
            db, binding, cipher=ctx.cipher, allow_private=ctx.settings.allow_private_ai_endpoints
        )
        row = await db.get(DramaCanvasResult, payload["result_id"], populate_existing=True)
        external = await db.get(AiExternalJob, payload.get("external_job_id"), populate_existing=True)
        if row is None or external is None or row.task_id != task.id or row.job_id != external.id:
            raise ConflictError("原视频画质增强结果记录已删除或已由其他任务接管")
        state = external_jobs.check_retryable_state(external)
        if state == "created":
            await videos.require_object(db, task.project_id, payload["source_video_object_id"], "video")
        elif state == "succeeded" and external.result_object_id:
            await videos.require_object(db, task.project_id, external.result_object_id, "video")
        return TaskSpec(task.project_id, None, task.resource_key, task.title, dict(payload))

    async def build_job(self, ctx, task, *, execution: TaskExecutionIdentity) -> CanvasVideoEnhanceJob:
        if not matches_running(execution, task) or execution.kind != KIND:
            raise ConflictError("视频画质增强的执行身份已变化")
        data = execution.input
        request = CanvasVideoEnhanceTaskParams.model_validate(data["request"])
        owner_id = data["_local_media"]["project_owner_id"]
        binding: project_ai_config.ResolvedProjectModel | None = None
        if request.enhance.engine == "video_tool":
            binding = project_ai_config.deserialize_project_model(
                data.get("_project_model"),
                actor_id=execution.actor_id,
                project_id=request.project_id,
                project_owner_id=owner_id,
            )
            if (
                binding is None
                or binding.model_type != "video_tool"
                or binding.config_id != data.get("ai_config_id")
                or binding.grant_identity != execution.grant_identity
            ):
                raise ConflictError("视频画质增强的原模型绑定已变化")
        job = CanvasVideoEnhanceJob(
            execution=execution,
            request=request,
            result_id=data["result_id"],
            source_node_id=data["source_node_id"],
            target_node_id=data["target_node_id"],
            owner_id=owner_id,
            object_id=data.get("object_id"),
            poster_object_id=data["poster_object_id"],
            external_job_id=data.get("external_job_id"),
            params=dict(data["params"]),
            binding=binding,
            cipher=ctx.cipher,
            settings=ctx.settings,
        )
        async with ctx.sessionmaker() as db:
            row = await job.require_write(db)
            row.status = "generating"
            await db.commit()
        return job

    async def run(self, job: CanvasVideoEnhanceJob, ctx):
        body = job.request.enhance
        if body.engine == "local_ffmpeg":
            async for event, data in self._run_local_ffmpeg(job, ctx):
                yield event, data
            return
        async for event, data in self._run_video_tool(job, ctx):
            yield event, data

    async def _run_local_ffmpeg(self, job: CanvasVideoEnhanceJob, ctx):
        assert job.object_id is not None
        yield "stage", {"stage": "正在读取源视频", "progress": 10}
        try:
            async with ffmpeg.temporary_directory(prefix="drama-canvas-enhance-local-") as directory:
                async with ctx.sessionmaker() as db:
                    await job.require_write(db)
                    obj = await videos.require_object(
                        db, job.request.project_id, job.params["from_object_id"], "video"
                    )
                    await db.commit()
                    source = (await exports.download(db, [obj], directory))[0]
                src_meta = await ffmpeg.probe_video_metadata(source, settings=ctx.settings)
                output = directory / "enhanced.mp4"
                poster = directory / "poster.jpg"
                yield "stage", {"stage": "正在使用本地 FFmpeg 执行 60fps 运动补偿插帧", "progress": 35}
                duration = await ffmpeg.interpolate_video_frames(
                    source, output, target_fps=60, settings=ctx.settings
                )
                out_meta = await ffmpeg.probe_video_metadata(output, settings=ctx.settings)
                try:
                    verify_enhanced_video_metrics(
                        "interpolate",
                        source_width=src_meta.width,
                        source_height=src_meta.height,
                        source_fps=src_meta.fps,
                        out_width=out_meta.width,
                        out_height=out_meta.height,
                        out_fps=out_meta.fps,
                        target_fps=60,
                    )
                except AIProviderError as exc:
                    raise BadRequestError(str(exc)) from None
                await ffmpeg.extract_poster(output, poster, settings=ctx.settings)
                with output.open("rb") as handle:
                    mime = service._sniff(handle.read(4096))  # noqa: SLF001
                if mime not in {"video/mp4", "video/webm"}:
                    raise BadRequestError("本地插帧未产出有效视频文件")
                yield "stage", {"stage": "正在保存 60fps 插帧视频与海报", "progress": 90}
                for path, oid, kind, content_type in (
                    (output, job.object_id, "video", mime),
                    (poster, job.poster_object_id, "image", "image/jpeg"),
                ):
                    async with ctx.sessionmaker() as db, aclosing(exports.file_chunks(path)) as chunks:
                        await service.store(
                            db,
                            owner_id=job.owner_id,
                            project_id=job.request.project_id,
                            plugin_id="drama",
                            scope="project",
                            kind=kind,
                            mime=content_type,
                            source=chunks,
                            max_bytes=MAX_ENHANCED_VIDEO_BYTES if kind == "video" else 10 * 1024 * 1024,
                            origin=ORIGIN_LOCAL,
                            object_id=oid,
                            duration_ms=duration if kind == "video" else None,
                            write_guard=job.require_write,
                        )
        except AppError as exc:
            yield "error", {"detail": exc.detail}
            return
        job.final_payload = {
            "result_id": job.result_id,
            "node_id": job.target_node_id,
            "kind": "video",
            "media_object_id": job.object_id,
            "poster_object_id": job.poster_object_id,
            "duration_ms": duration,
            "output_resolution": f"{out_meta.width}x{out_meta.height}",
            "output_fps": round(out_meta.fps, 2),
        }
        yield "done", job.final_payload

    async def _run_video_tool(self, job: CanvasVideoEnhanceJob, ctx):
        assert job.external_job_id is not None
        body = job.request.enhance
        queue: asyncio.Queue[tuple[str, Any] | None] = asyncio.Queue()

        async def emit(stage: str, progress: int):
            await queue.put(("stage", {"stage": stage, "progress": progress}))

        async def drive_remote():
            try:
                oids = await external_jobs.drive(
                    ctx,
                    [job.external_job_id],
                    execution=job.execution,
                    emit=emit,
                    parallel=1,
                )
                await queue.put(("result", oids[0]))
            except BaseException as exc:  # noqa: BLE001
                await queue.put(("exc", exc))
            finally:
                await queue.put(None)

        worker = asyncio.create_task(drive_remote())
        object_id: str | None = None
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                tag, payload = item
                if tag == "stage":
                    yield "stage", payload
                elif tag == "result":
                    object_id = payload
                elif tag == "exc":
                    if isinstance(payload, VisibilityPolicyError):
                        raise payload
                    if isinstance(payload, AppError):
                        yield "error", {"detail": payload.detail}
                        return
                    raise payload
        finally:
            if not worker.done():
                worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

        assert object_id is not None
        yield "stage", {"stage": "正在通过 FFprobe 复核增强结果并提取封面", "progress": 96}
        try:
            async with ffmpeg.temporary_directory(prefix="drama-canvas-enhance-verify-") as directory:
                async with ctx.sessionmaker() as db:
                    await job.require_write(db)
                    src_obj = await videos.require_object(
                        db, job.request.project_id, job.params["from_object_id"], "video"
                    )
                    out_obj = await videos.require_object(db, job.request.project_id, object_id, "video")
                    await db.commit()
                    downloaded = await exports.download(db, [src_obj, out_obj], directory)
                src_path, out_path = downloaded[0], downloaded[1]
                with out_path.open("rb") as handle:
                    mime = service._sniff(handle.read(4096))  # noqa: SLF001
                if mime not in {"video/mp4", "video/webm"}:
                    raise BadRequestError("视频后处理服务未返回有效的 MP4/WebM 视频文件")
                src_meta = await ffmpeg.probe_video_metadata(src_path, settings=ctx.settings)
                out_meta = await ffmpeg.probe_video_metadata(out_path, settings=ctx.settings)
                try:
                    verify_enhanced_video_metrics(
                        body.operation,
                        source_width=src_meta.width,
                        source_height=src_meta.height,
                        source_fps=src_meta.fps,
                        out_width=out_meta.width,
                        out_height=out_meta.height,
                        out_fps=out_meta.fps,
                        target_resolution=body.target_resolution,
                        target_fps=body.target_fps,
                    )
                except AIProviderError as exc:
                    raise BadRequestError(str(exc), extra={"code": "video_enhance_verification_failed"}) from None
                poster = directory / "poster.jpg"
                await ffmpeg.extract_poster(out_path, poster, settings=ctx.settings)
                async with ctx.sessionmaker() as db, aclosing(exports.file_chunks(poster)) as chunks:
                    await service.store(
                        db,
                        owner_id=job.owner_id,
                        project_id=job.request.project_id,
                        plugin_id="drama",
                        scope="project",
                        kind="image",
                        mime="image/jpeg",
                        source=chunks,
                        max_bytes=10 * 1024 * 1024,
                        origin="generated",
                        object_id=job.poster_object_id,
                        write_guard=job.require_write,
                    )
        except VisibilityPolicyError:
            raise
        except AppError as exc:
            # 复核不通过（如假超分/假插帧）时立即回收无效产物，绝不发布到节点。
            async with ctx.sessionmaker() as db:
                await cleanup.mark_deleted(db, [object_id])
                await db.commit()
            yield "error", {"detail": exc.detail}
            return

        job.final_payload = {
            "result_id": job.result_id,
            "node_id": job.target_node_id,
            "kind": "video",
            "media_object_id": object_id,
            "poster_object_id": job.poster_object_id,
            "duration_ms": out_meta.duration_ms,
            "output_resolution": f"{out_meta.width}x{out_meta.height}",
            "output_fps": round(out_meta.fps, 2),
        }
        yield "done", job.final_payload

    async def verify_event(self, db, task, *, job: CanvasVideoEnhanceJob, execution, current_execution, event, data):
        if not same_execution(job.execution, current_execution) or not matches_running(execution, task):
            raise ConflictError("视频画质增强事件不属于当前执行")
        await job.require_write(db)

    async def verify_finalization(
        self, db, task, *, job: CanvasVideoEnhanceJob, execution, current_execution, status, result, text
    ):
        if status != "succeeded":
            return
        if (
            job is None
            or not same_execution(job.execution, current_execution)
            or not matches_running(execution, task)
            or not isinstance(result, dict)
            or result != job.final_payload
            or result.get("result_id") != job.result_id
            or result.get("node_id") != job.target_node_id
            or type(result.get("duration_ms")) is not int
            or result["duration_ms"] <= 0
        ):
            raise ConflictError("视频画质增强结果与原执行不匹配")
        row = await job.require_write(db)
        media_oid = result["media_object_id"]
        poster_oid = result["poster_object_id"]
        if job.request.enhance.engine == "local_ffmpeg":
            for oid, kind in ((media_oid, "video"), (poster_oid, "image")):
                obj = await db.get(MediaObject, oid, populate_existing=True)
                if (
                    not canvas_export.valid_media(
                        obj, project_id=job.request.project_id, owner_id=job.owner_id, kind=kind
                    )
                    or obj.source != ORIGIN_LOCAL
                ):
                    raise ConflictError("本地插帧视频文件尚未保存")
        else:
            await videos.require_object(db, task.project_id, media_oid, "video")
            await videos.require_object(db, task.project_id, poster_oid, "image")
        updated_params = dict(row.params or {})
        updated_params["output_resolution"] = result.get("output_resolution")
        updated_params["output_fps"] = result.get("output_fps")
        row.params = updated_params
        row.media_object_id = media_oid
        row.poster_object_id = poster_oid
        row.duration_ms = result["duration_ms"]
        row.status = "ready"
        row.error_message = ""
        node = await db.get(DramaCanvasNode, job.target_node_id, populate_existing=True)
        assert node is not None
        node.current_result_id = row.id
        await db.flush()
        await queue_canvas_task_event(db, task, status="succeeded", node_ids=[node.id])

    async def finalize_failure(self, db, task):
        data = task.input if isinstance(task.input, dict) else {}
        result_id = data.get("result_id")
        if not isinstance(result_id, int):
            return
        row = await db.get(DramaCanvasResult, result_id, populate_existing=True)
        if row is None or row.task_id != task.id or row.status == "ready":
            return
        ext_id = data.get("external_job_id")
        external = await db.get(AiExternalJob, ext_id, populate_existing=True) if ext_id else None
        row.status = "cancelled" if task.status == "cancelled" else "failed"
        row.error_message = (task.error or (external.error_message if external else "") or "视频画质增强已停止")[:500]
        await queue_canvas_task_event(db, task, status=row.status)
        owner_id = (data.get("_local_media") or {}).get("project_owner_id")
        candidate_ids = [
            cid
            for cid in (data.get("object_id"), data.get("poster_object_id"))
            if isinstance(cid, str) and cid
        ]
        if candidate_ids and isinstance(owner_id, int):
            if (
                ext_id is None
                or task.status == "cancelled"
                or (external is not None and external.state in _TERMINAL_EXTERNAL)
            ):
                ids = list(
                    await db.scalars(
                        select(MediaObject.id).where(
                            MediaObject.id.in_(candidate_ids),
                            MediaObject.project_id == task.project_id,
                            MediaObject.owner_user_id == owner_id,
                            MediaObject.scope == "project",
                            MediaObject.plugin_id == "drama",
                            MediaObject.parent_id.is_(None),
                            MediaObject.source.in_((ORIGIN_LOCAL, "generated")),
                            MediaObject.kind.in_(("video", "image")),
                        )
                    )
                )
                if ids:
                    await cleanup.mark_deleted(db, ids)

    async def on_abort(self, ctx, task, *, execution=None, terminal_status=None):
        payload = task.input if isinstance(task.input, dict) else {}
        ext_id = payload.get("external_job_id")
        if not ext_id:
            return
        # 仅在显式取消、管理员取消、排队取消或排空删除时取消远端任务；进程中断续等保留 submitted 台账。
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

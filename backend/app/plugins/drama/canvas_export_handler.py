"""画布时间线多轨成片导出任务处理器（drama.canvas_export）：本地 FFmpeg 渲染，不消耗 AI 额度。"""

from contextlib import aclosing
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import select

from app.core.errors import AppError, BadRequestError, ConflictError
from app.media import cleanup, ffmpeg, service
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasExport
from app.plugins.drama.canvas_schemas import CanvasExportTaskRequest
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas_export, exports
from app.plugins.drama.services.canvas_collab import queue_canvas_task_event
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.state import require_enabled
from app.services import project_access
from app.services.collaboration_task_access import bind_task_grant, task_grant_identity
from app.services.task_engine.execution_identity import matches_running, require_write_execution, same_execution
from app.services.task_engine.registry import TaskSpec

KIND = canvas_export.KIND


@dataclass(frozen=True)
class CanvasExportJob:
    execution: object
    request: CanvasExportTaskRequest
    export_id: int
    owner_id: int
    object_id: str
    params: dict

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
        row = await db.get(DramaCanvasExport, self.export_id, populate_existing=True)
        if (
            project.user_id != self.owner_id
            or row is None
            or row.canvas_id != self.request.canvas_id
            or row.task_id != self.execution.task_id
            or row.status not in {"pending", "processing"}
            or not isinstance(row.params, dict)
            or {k: v for k, v in row.params.items() if k != "subtitle_burn_warning"} != self.params
        ):
            raise ConflictError("画布成片导出的来源或执行身份已变化")
        return row


class CanvasExportHandler:
    scope_out = staticmethod(scope_out)
    kinds = (KIND,)
    execution_identity_aware = True
    collaboration_execution_ready = True
    non_ai_admission = True
    atomic_finalization = True

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params):
        request = CanvasExportTaskRequest.model_validate(params)
        if kind != KIND:
            raise BadRequestError("画布成片任务类型无效")
        project = await project_access.require_project(
            db, user_id, request.project_id, "content.edit", for_update=True, visibility_write=True
        )
        series = await db.get(DramaSeries, request.series_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, request.canvas_id, populate_existing=True)
        if series is None or series.project_id != project.id or canvas is None or canvas.series_id != series.id:
            raise BadRequestError("画布不属于当前作品")
        _, access, member = await project_access.resolve_access(db, user_id, project.id, for_update=True)
        grant = (member.invitation_id, member.revision) if access.is_collaborator and member is not None else None
        ffmpeg.require_available(settings=ctx.settings)
        width, height = exports.dimensions(request.resolution, request.aspect_ratio)
        row = await canvas_export.snapshot(db, series, request, owner_id=project.user_id, width=width, height=height)
        task_input = bind_task_grant(
            {
                "request": request.model_dump(mode="json"),
                "export_id": row.id,
                "object_id": str(uuid4()),
                "_local_media": {"project_owner_id": project.user_id},
                "params": dict(row.params),
            },
            grant,
        )
        return TaskSpec(
            project.id,
            None,
            f"drama.canvas:{canvas.id}:export",
            f"画布时间线成片 · {canvas.name}",
            task_input,
            serial_key=KIND,
        )

    async def bind_queued(self, db, task):
        row = await db.get(DramaCanvasExport, task.input["export_id"])
        if row is None or row.task_id is not None or row.status != "pending":
            raise ConflictError("画布成片预留已变化")
        row.task_id = task.id
        await queue_canvas_task_event(db, task, status="queued")
        await db.flush()

    async def validate_retry(self, db, ctx, *, user_id, task):
        spec = await self.validate_and_claim(db, ctx, user_id=user_id, kind=task.kind, params=task.input["request"])
        if task_grant_identity(spec.input) != task_grant_identity(task.input):
            raise ConflictError("画布成片导出的原协作授权已变化")
        return spec

    async def build_job(self, ctx, task, *, execution):
        if not matches_running(execution, task) or execution.kind != KIND:
            raise ConflictError("画布成片导出的执行身份已变化")
        data = execution.input
        job = CanvasExportJob(
            execution,
            CanvasExportTaskRequest.model_validate(data["request"]),
            data["export_id"],
            data["_local_media"]["project_owner_id"],
            data["object_id"],
            data["params"],
        )
        async with ctx.sessionmaker() as db:
            row = await job.require_write(db)
            row.status = "processing"
            await db.commit()
        return job

    async def run(self, job: CanvasExportJob, ctx):
        yield "stage", {"stage": "正在收集视频与音频轨素材", "progress": 10}
        try:
            async with ffmpeg.temporary_directory(prefix="drama-canvas-export-") as directory:
                output = directory / "canvas-export.mp4"
                yield "stage", {"stage": "正在渲染转场与混音合成成片", "progress": 40}
                async with ctx.sessionmaker() as db:
                    row = await job.require_write(db)
                    await db.commit()
                    duration = await canvas_export.render(
                        db,
                        row,
                        owner_id=job.owner_id,
                        project_id=job.request.project_id,
                        output=output,
                        settings=ctx.settings,
                        write_guard=job.require_write,
                    )
                yield "stage", {"stage": "正在保存成片 MP4", "progress": 90}
                async with ctx.sessionmaker() as db, aclosing(exports.file_chunks(output)) as chunks:
                    await service.store(
                        db,
                        owner_id=job.owner_id,
                        project_id=job.request.project_id,
                        plugin_id="drama",
                        scope="project",
                        kind="video",
                        mime="video/mp4",
                        source=chunks,
                        max_bytes=canvas_export.MAX_OUTPUT_BYTES,
                        origin="drama_canvas_export",
                        object_id=job.object_id,
                        duration_ms=duration,
                        write_guard=job.require_write,
                    )
        except AppError as exc:
            yield "error", {"detail": exc.detail}
            return
        yield "done", {"export_id": job.export_id, "media_object_id": job.object_id, "duration_ms": duration}

    async def verify_event(self, db, task, *, job, execution, current_execution, event, data):
        if not same_execution(job.execution, current_execution):
            raise ConflictError("画布成片导出的执行身份已变化")
        await job.require_write(db)

    async def verify_finalization(self, db, task, *, job, execution, current_execution, status, result, text):
        if (
            job is None
            or not same_execution(job.execution, current_execution)
            or not isinstance(result, dict)
            or result.get("export_id") != job.export_id
            or result.get("media_object_id") != job.object_id
            or type(result.get("duration_ms")) is not int
            or result["duration_ms"] <= 0
        ):
            raise ConflictError("画布成片结果不匹配")
        row = await job.require_write(db)
        obj = await db.get(MediaObject, job.object_id)
        if not canvas_export.valid_media(obj, project_id=job.request.project_id, owner_id=job.owner_id, kind="video"):
            raise ConflictError("画布成片文件尚未保存")
        row.status = "ready"
        row.media_object_id = job.object_id
        row.duration_ms = result["duration_ms"]
        row.error_message = ""
        await db.flush()
        await queue_canvas_task_event(db, task, status="succeeded")

    async def finalize_failure(self, db, task):
        row = await db.get(DramaCanvasExport, task.input["export_id"])
        if row is not None and row.task_id == task.id and row.status == "ready":
            return
        if row is not None and row.task_id == task.id:
            row.status = "failed"
            row.error_message = task.error or "画布成片导出已停止"
        object_id = await db.scalar(
            select(MediaObject.id).where(
                MediaObject.id == task.input["object_id"],
                MediaObject.project_id == task.project_id,
                MediaObject.scope == "project",
                MediaObject.plugin_id == "drama",
                MediaObject.kind == "video",
                MediaObject.parent_id.is_(None),
                MediaObject.source == "drama_canvas_export",
                MediaObject.owner_user_id == task.input["_local_media"]["project_owner_id"],
            )
        )
        if object_id is not None:
            await cleanup.mark_deleted(db, [object_id])
        await queue_canvas_task_event(db, task, status=task.status or "failed")

"""视频任务独立推进每条版本；外部任务收据和业务进度均可跨进程续跑。"""

import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from sqlalchemy import select

from app.ai import external_jobs
from app.core.errors import AppError, ConflictError
from app.media import ffmpeg, service
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.services import video_tasks, videos
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.drama.video_models import DramaShotVideo
from app.services import collaboration_ai_guard, project_access, project_ai_config
from app.services.ai_dispatch import VisibilityPolicyError, read_visibility_stamp
from app.services.task_engine.execution_identity import matches_running, require_write_execution

KIND = video_tasks.KIND
_TERMINAL = {"failed", "cancelled", "expired"}


@dataclass
class VideoJob:
    execution: object
    guard: collaboration_ai_guard.SendGuard
    owner_id: int
    pairs: list[dict]
    result: dict | None = None


def _original(job, execution, current_execution):
    if job is None or job.execution is not execution or current_execution != execution:
        raise ConflictError("视频任务执行身份已变化")
    return job.guard


async def _version(db, job, pair):
    await job.guard.require_task_write(db)
    row = await db.get(DramaShotVideo, pair["video_id"], populate_existing=True)
    if (row is None or row.task_id != job.execution.task_id
            or (row.shot_id, row.job_id) != (pair["shot_id"], pair["job_id"])):
        raise ConflictError("分镜视频版本已变化")
    return row


async def _save_state(ctx, job, pair, status, *, error="", media_id=None):
    async with ctx.sessionmaker() as db:
        row = await _version(db, job, pair)
        if row.status == "ready":
            return
        row.status, row.error_message = status, error
        if media_id is not None:
            row.media_object_id = media_id
        await db.commit()


async def _finish_video(ctx, job, pair, object_id):
    # 先关联已由核心持久化的视频，后处理失败或进程退出也不会留下无主文件。
    await _save_state(ctx, job, pair, "generating", media_id=object_id)
    with TemporaryDirectory(prefix="ainovel-drama-video-") as directory:
        source, poster = Path(directory) / "video.mp4", Path(directory) / "poster.jpg"
        async with ctx.sessionmaker() as db:
            row = await _version(db, job, pair)
            obj = await videos.require_object(db, job.execution.project_id, object_id, "video")
            poster_id = row.params["poster_storage_id"]
            async with aclosing(await service.open_range(db, obj)) as chunks:
                with source.open("wb") as target:
                    async for chunk in chunks:
                        await asyncio.to_thread(target.write, chunk)
        duration = await ffmpeg.probe_duration(source, settings=ctx.settings)
        await ffmpeg.extract_poster(source, poster, at=min(0.5, duration / 2000), settings=ctx.settings)
        async with ctx.sessionmaker() as db:
            row = await _version(db, job, pair)
            existing = await db.get(MediaObject, poster_id)
            if existing is not None and (existing.status != "ready" or existing.deleted_at is not None):
                # 上轮存储预留未能发布时换物理键，原键留给媒体清理进程。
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
                current = await _version(db, job, pair)
                if current.status != "generating" or current.params["poster_storage_id"] != poster_id:
                    raise ConflictError("视频海报预留已变化")

            async with ctx.sessionmaker() as db:
                await service.store(db, owner_id=job.owner_id, scope="project", project_id=job.execution.project_id,
                                    plugin_id="drama", kind="image", mime="image/jpeg", source=chunks(),
                                    max_bytes=10 * 1024**2, origin="generation", object_id=poster_id, write_guard=guard)
        async with ctx.sessionmaker() as db:
            row = await _version(db, job, pair)
            await videos.require_object(db, job.execution.project_id, object_id, "video")
            await videos.require_object(db, job.execution.project_id, poster_id, "image")
            selected = await db.scalar(select(DramaShotVideo.id).where(DramaShotVideo.shot_id == row.shot_id,
                                                                      DramaShotVideo.is_selected))
            row.media_object_id, row.poster_object_id, row.duration_ms = object_id, poster_id, duration
            row.status, row.error_message, row.is_selected = "ready", "", selected is None
            await db.commit()


async def _run_one(ctx, job, pair, emit):
    async with ctx.sessionmaker() as db:
        row = await _version(db, job, pair)
        external = await db.get(AiExternalJob, pair["job_id"])
        if external is None:
            raise ConflictError("原厂商任务记录已删除")
        if row.status == "ready":
            await emit(pair, "分镜视频已保存", 100)
            return
        if external.state in _TERMINAL:
            row.status = "cancelled" if external.state == "cancelled" else "failed"
            row.error_message = external.error_message or "厂商视频任务已结束，请为该分镜重新生成"
            await db.commit()
            await emit(pair, "分镜视频已结束", 100)
            return
    await _save_state(ctx, job, pair, "generating")

    async def progress(stage, percent):
        await emit(pair, stage, percent)

    try:
        result, = await external_jobs.drive(ctx, [pair["job_id"]], execution=job.execution, emit=progress)
        await _finish_video(ctx, job, pair, result)
    except VisibilityPolicyError:
        raise
    except AppError as exc:
        await _save_state(ctx, job, pair, "failed", error=exc.detail)
    await emit(pair, "分镜视频已更新", 100)


class VideoHandler:
    scope_out = staticmethod(scope_out)
    kinds = (KIND,)
    execution_identity_aware = True
    admission_preflight_aware = True
    collaboration_execution_ready = True
    admission_model_type = "video"
    resume_after_interrupt = True
    abort_status_aware = True

    async def validate_and_claim(self, db, ctx, **options):
        return await video_tasks.claim(db, ctx, **options)

    async def validate_retry(self, db, ctx, **options):
        return await video_tasks.retry(db, ctx, **options)

    async def bind_queued(self, db, task):
        for pair in task.input["videos"]:
            row = await db.get(DramaShotVideo, pair["video_id"])
            external = await db.get(AiExternalJob, pair["job_id"])
            if (row is None or external is None or row.job_id != pair["job_id"] or row.shot_id != pair["shot_id"]
                    or row.task_id not in (None, task.retry_of_id) or external.task_id not in (None, task.retry_of_id)):
                raise ConflictError("原视频任务预留已变化")
            row.task_id = external.task_id = task.id
            if row.status != "ready" and external.state in {"created", "submitted", "succeeded"}:
                row.status, row.error_message = "pending", ""
        await db.flush()

    async def build_job(self, ctx, task, *, execution):
        if execution.kind != KIND or not matches_running(execution, task):
            raise ConflictError("视频任务执行身份已变化")
        async with ctx.sessionmaker() as db:
            await require_write_execution(db, execution)
            project = await project_access.require_project(db, execution.actor_id, execution.project_id, "ai.use",
                                                           grant_identity=execution.grant_identity)
            binding = project_ai_config.deserialize_project_model(
                execution.input.get("_project_model"), actor_id=execution.actor_id,
                project_id=project.id, project_owner_id=project.user_id,
            )
            if binding is None or binding.model_type != "video" or binding.grant_identity != execution.grant_identity:
                raise ConflictError("视频模型绑定已变化")
            stamp = await read_visibility_stamp(db, project.id)
        guard = collaboration_ai_guard.for_task(execution, binding, stamp, cipher=ctx.cipher,
                                                allow_private=ctx.settings.allow_private_ai_endpoints)
        return VideoJob(execution, guard, binding.project_owner_id, execution.input["videos"])

    async def run(self, job, ctx):
        queue = asyncio.Queue()
        slots = asyncio.Semaphore(3)
        progress = {pair["video_id"]: 0 for pair in job.pairs}

        async def emit(pair, stage, percent):
            progress[pair["video_id"]] = percent
            queue.put_nowait(("stage", {"stage": f"分镜 {pair['shot_id']} · {stage}",
                                          "progress": min(95, sum(progress.values()) // len(progress))}))

        async def one(pair):
            async with slots:
                await _run_one(ctx, job, pair, emit)

        async def generate():
            workers = [asyncio.create_task(one(pair)) for pair in job.pairs]
            try:
                await asyncio.gather(*workers)
            finally:
                for worker in workers:
                    worker.cancel()
                await asyncio.gather(*workers, return_exceptions=True)
                queue.put_nowait(None)

        worker = asyncio.create_task(generate())
        try:
            while (message := await queue.get()) is not None:
                yield message
            await worker
            async with ctx.sessionmaker() as db:
                states = [(await _version(db, job, pair)) for pair in job.pairs]
                job.result = {"videos": [{"id": row.id, "shot_id": row.shot_id, "status": row.status}
                                          for row in states],
                              "ready": sum(row.status == "ready" for row in states),
                              "failed": sum(row.status == "failed" for row in states)}
                errors = [row.error_message for row in states if row.status != "ready"]
            if job.result["ready"]:
                yield "done", job.result
            else:
                yield "error", {"detail": next(iter(errors), "没有可用的视频结果")}
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

    def stream_guard(self, job, *, execution, current_execution, **options):
        return _original(job, execution, current_execution)

    async def verify_event(self, db, task, *, job, execution, current_execution, event, data):
        guard = _original(job, execution, current_execution)
        if not matches_running(execution, task) or (event == "done" and data != job.result):
            raise ConflictError("视频事件不属于当前执行")
        await guard.require_task_write(db)

    async def verify_finalization(self, db, task, *, job, execution, current_execution, status, result, text):
        guard = _original(job, execution, current_execution)
        if status != "succeeded" or result != job.result or not matches_running(execution, task):
            raise ConflictError("视频结果不属于当前执行")
        await guard.require_task_write(db)
        for pair in job.pairs:
            row = await db.get(DramaShotVideo, pair["video_id"])
            if row is None or row.task_id != task.id or row.status in videos.ACTIVE:
                raise ConflictError("视频结果尚未保存")
            if row.status == "ready":
                await videos.require_object(db, task.project_id, row.media_object_id, "video")

    async def finalize_failure(self, db, task):
        for pair in task.input["videos"]:
            row = await db.get(DramaShotVideo, pair["video_id"])
            if row is not None and row.task_id == task.id and row.status in videos.ACTIVE:
                row.status = "cancelled" if task.status == "cancelled" else "failed"
                row.error_message = task.error or "视频生成已停止；已提交的厂商任务可在重试时继续等待"
                external = await db.get(AiExternalJob, pair["job_id"])
                if external is not None and external.state == "succeeded" and external.result_object_id:
                    # 核心已成功但后处理尚未来得及关联，保留引用以支持重试及父级清理。
                    row.media_object_id = external.result_object_id

    async def on_abort(self, ctx, task, *, execution=None, terminal_status=None):
        if terminal_status != "cancelled" and not (
            terminal_status is None and (task.status == "queued" or task.cancel_requested_at is not None
                                         or task.admin_cancel_operation_id is not None)
        ):
            return
        await external_jobs.cancel_jobs(ctx, task.input["external_job_ids"], actor_id=task.user_id,
                                         project_id=task.project_id, task=task, execution=execution)

    def progress(self, task, text):
        return task.progress

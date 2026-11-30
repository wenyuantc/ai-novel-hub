"""短剧无限创作画布后台任务处理器（drama.canvas）：统一驱动文本、图片与视频三种节点生成。"""

import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select

from app.ai import external_jobs
from app.ai.images import MAX_COVER_BYTES
from app.ai.providers.base import AIProviderError, ImageCapabilityError, ImageInput, ImageOptions
from app.ai.providers.video import build_video_provider
from app.ai.video_job_inputs import VideoInputs
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import UUIDStr
from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.prompts import render_prompt
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_run, videos
from app.plugins.drama.services.task_scope import scope_out
from app.services import ai_config_service, ai_media_billing, collaboration_ai_guard, project_access, project_ai_config
from app.services.ai_dispatch import VisibilityPolicyError, read_visibility_stamp
from app.services.ai_usage_storage import UsageCallIdentity
from app.services.generated_media import _verify_ratio
from app.services.task_engine.execution_identity import matches_running, require_write_execution
from app.services.task_engine.registry import TaskSpec

KIND = canvas_run.KIND
_MAX_TEXT_RESPONSE = 200_000
_TERMINAL_EXTERNAL = {"failed", "cancelled", "expired"}


class CanvasTaskParams(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    project_id: PositiveId
    series_id: PositiveId
    canvas_id: PositiveId
    node_id: UUIDStr
    node_type: Literal["text", "image", "video"]
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )


@dataclass
class CanvasJob:
    execution: object
    guard: collaboration_ai_guard.SendGuard
    owner_id: int
    request: CanvasTaskParams
    result_id: int
    node_type: str
    provider: collaboration_ai_guard.BoundProvider | None = None
    messages: list[dict] | None = None
    prompt: str = ""
    aspect_ratio: str | None = None
    object_id: str | None = None
    references: tuple[ImageInput, ...] = ()
    external_job_id: str | None = None
    final_payload: dict | None = None


async def _load_reference_images(db, object_ids: list[str], binding) -> tuple[ImageInput, ...]:
    items: list[ImageInput] = []
    for object_id in object_ids:
        obj = await db.get(MediaObject, object_id)
        if (
            obj is None
            or obj.project_id != binding.project_id
            or obj.owner_user_id != binding.project_owner_id
            or obj.scope != "project"
            or obj.plugin_id != "drama"
            or obj.kind != "image"
            or obj.parent_id is not None
            or obj.status != "ready"
            or obj.size_bytes > MAX_COVER_BYTES
            or obj.deleted_at is not None
        ):
            raise ConflictError("上游参考图已失效，请重新生成")
        data = bytearray()
        async with aclosing(await service.open_range(db, obj)) as chunks:
            async for chunk in chunks:
                data.extend(chunk)
                if len(data) > MAX_COVER_BYTES:
                    raise BadRequestError("参考图超过大小限制")
        items.append(ImageInput(bytes(data), obj.mime))
    return tuple(items)


async def _require_result_row(db, job: CanvasJob) -> DramaCanvasResult:
    await job.guard.require_task_write(db)
    row = await db.get(DramaCanvasResult, job.result_id, populate_existing=True)
    if row is None or row.node_id != job.request.node_id or row.task_id != job.execution.task_id:
        raise ConflictError("画布节点结果记录已变化")
    return row


async def _save_generating_state(ctx, job: CanvasJob, *, media_id: str | None = None) -> None:
    async with ctx.sessionmaker() as db:
        row = await _require_result_row(db, job)
        if row.status == "ready":
            return
        row.status = "generating"
        if media_id is not None:
            row.media_object_id = media_id
        await db.commit()


async def _prepare_video_assets(ctx, job: CanvasJob, object_id: str) -> tuple[str, int]:
    """下载视频到临时目录，探测时长并抽海报帧存入媒体服务；调用方随后在终态事务标 ready。"""
    await _save_generating_state(ctx, job, media_id=object_id)
    with TemporaryDirectory(prefix="ainovel-drama-canvas-video-") as directory:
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
                    raise ConflictError("视频海报预留已变化")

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


class CanvasHandler:
    scope_out = staticmethod(scope_out)
    kinds = (KIND,)
    execution_identity_aware = True
    admission_preflight_aware = True
    collaboration_execution_ready = True
    atomic_finalization = True
    abort_status_aware = True

    def admission_model_type_for(self, payload: dict) -> str:
        node_type = payload.get("node_type")
        if node_type in ("text", "image", "video"):
            return node_type
        return "text"

    def should_resume_after_interrupt(self, task_or_execution) -> bool:
        payload = getattr(task_or_execution, "input", None)
        return (
            isinstance(payload, dict)
            and payload.get("node_type") == "video"
            and bool(payload.get("external_job_id"))
        )

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params, admission, accepted_model):
        request = CanvasTaskParams.model_validate(params)
        if (
            kind != KIND
            or type(admission) is not project_ai_config.ProjectModelPreflight
            or admission.binding != accepted_model
            or accepted_model.model_type != request.node_type
            or (accepted_model.actor_id, accepted_model.project_id) != (user_id, request.project_id)
        ):
            raise BadRequestError("画布生成模型受理身份已变化")

        project = await project_access.require_project(
            db,
            user_id,
            request.project_id,
            "ai.use",
            for_update=True,
            visibility_write=True,
            grant_identity=accepted_model.grant_identity,
        )
        canvas = await db.get(DramaCanvas, request.canvas_id, populate_existing=True)
        series = await db.get(DramaSeries, request.series_id, populate_existing=True)
        node = await db.get(DramaCanvasNode, request.node_id, populate_existing=True)
        if (
            series is None
            or series.project_id != project.id
            or canvas is None
            or canvas.series_id != series.id
            or node is None
            or node.canvas_id != canvas.id
            or node.type != request.node_type
        ):
            raise NotFoundError("画布节点不存在或类型已变化")
        if node.ref_type is not None:
            raise BadRequestError("引用节点只读，不能直接生成")

        # 单节点上限与并发校验
        existing_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == node.id)
        )
        if existing_count >= canvas_svc.MAX_RESULTS_PER_NODE:
            raise ConflictError(
                f"每个节点最多保留 {canvas_svc.MAX_RESULTS_PER_NODE} 条结果，请先删除旧结果",
                extra={"code": "canvas_result_limit"},
            )
        busy = await db.scalar(
            select(DramaCanvasResult.id)
            .where(
                DramaCanvasResult.node_id == node.id,
                DramaCanvasResult.status.in_(canvas_svc.ACTIVE_RESULT_STATUSES),
            )
            .limit(1)
        )
        if busy is not None:
            raise ConflictError("该节点正在生成中，请等待完成或先取消", extra={"code": "canvas_node_busy"})

        cfg = admission.config
        max_images = canvas_run.max_images_for_config(
            node.type, cfg, allow_private=ctx.settings.allow_private_ai_endpoints
        )
        assembled = await canvas_run.prepare_node_inputs(
            db, series, canvas, node, max_reference_images=max_images, strict=True
        )
        settings = node.settings or {}
        now = datetime.now(UTC)

        snapshot: dict = {
            "prompt": assembled.prompt,
            "upstream_texts": assembled.upstream_texts,
            "instruction": assembled.instruction,
            "text_node_ids": assembled.text_node_ids,
            "image_nodes": assembled.image_nodes,
            "dropped_image_nodes": assembled.dropped_image_nodes,
            "model": cfg.model,
            "provider": cfg.provider,
        }
        payload: dict = {
            "request": request.model_dump(),
            "node_type": node.type,
            "ai_config_id": accepted_model.config_id,
            "style": series.style,
        }

        if node.type == "image":
            aspect_ratio = settings.get("aspect_ratio") or series.aspect_ratio
            snapshot["aspect_ratio"] = aspect_ratio
            identity = UsageCallIdentity(
                actor_id=user_id,
                payer_id=cfg.user_id,
                project_id=project.id,
                config_instance_key=cfg.instance_key,
                provider=cfg.provider,
                model=cfg.model,
                model_type="image",
                kind=KIND,
                author_paid=project.user_id == cfg.user_id,
            )
            await ai_media_billing.check_image_budget(db, identity, now=now, count=1)
            payload["object_id"] = str(uuid4())
            payload["aspect_ratio"] = aspect_ratio
            payload["reference_object_ids"] = [item["media_object_id"] for item in assembled.image_nodes]

        elif node.type == "video":
            aspect_ratio = settings.get("aspect_ratio") or series.aspect_ratio
            if aspect_ratio not in {"16:9", "9:16", "1:1"}:
                aspect_ratio = "16:9"
            try:
                provider = build_video_provider(
                    cfg.provider, "", cfg.base_url, allow_private=ctx.settings.allow_private_ai_endpoints
                )
                caps = provider.capabilities(cfg.model)
            except AIProviderError as exc:
                raise BadRequestError(str(exc)) from exc
            if settings.get("duration_seconds") is not None:
                duration_seconds = int(settings["duration_seconds"])
            else:
                lo, hi = caps.durations
                default_sec = 4 if cfg.provider == "openai_compat" else 5
                duration_seconds = default_sec if lo <= default_sec <= hi else lo
            resolution = settings.get("resolution") or (
                "720p" if "720p" in caps.resolutions else caps.resolutions[0]
            )
            inputs = VideoInputs.parse(
                {
                    "prompt": assembled.prompt,
                    "duration_seconds": duration_seconds,
                    "aspect_ratio": aspect_ratio,
                    "resolution": resolution,
                    "image_ids": [item["media_object_id"] for item in assembled.image_nodes],
                }
            )
            try:
                provider.validate(
                    await inputs.to_request(
                        db, model=cfg.model, actor=user_id, project=project.id, provider=cfg.provider
                    )
                )
            except AIProviderError as exc:
                raise BadRequestError(str(exc)) from exc
            snapshot.update(
                **inputs.model_dump(),
                poster_storage_id=str(uuid4()),
            )
            payload["video_inputs"] = inputs.model_dump()

        row = DramaCanvasResult(
            node_id=node.id,
            kind=node.type,
            status="pending",
            source="generated",
            params=snapshot,
            error_message="",
        )
        db.add(row)
        await db.flush()
        payload["result_id"] = row.id

        if node.type == "video":
            job_id = await external_jobs.create_job(
                db,
                ctx,
                actor_id=user_id,
                config=cfg,
                request=payload["video_inputs"],
                project_id=project.id,
                project_binding=accepted_model,
                plugin_id="drama",
                source_kind=KIND,
                owner_ref=f"drama.canvas_result:{row.id}",
            )
            row.job_id = job_id
            payload["external_job_id"] = job_id
            payload["external_job_ids"] = [job_id]
            await db.flush()

        type_label = {"text": "文本", "image": "图片", "video": "视频"}[node.type]
        return TaskSpec(
            project.id,
            None,
            f"drama.canvas_node:{node.id}",
            f"画布{type_label}生成 · {canvas.name}",
            payload,
        )

    async def bind_queued(self, db, task):
        row = await db.get(DramaCanvasResult, task.input["result_id"])
        if row is None or row.node_id != task.input["request"]["node_id"]:
            raise ConflictError("画布生成预留已变化")
        if task.input.get("node_type") == "video":
            ext_id = task.input.get("external_job_id")
            external = await db.get(AiExternalJob, ext_id) if ext_id else None
            if (
                external is None
                or row.job_id != ext_id
                or row.task_id not in (None, task.retry_of_id)
                or external.task_id not in (None, task.retry_of_id)
            ):
                raise ConflictError("画布视频任务预留已变化")
            row.task_id = external.task_id = task.id
            if row.status != "ready" and external.state in {"created", "submitted", "succeeded"}:
                row.status, row.error_message = "pending", ""
        else:
            if row.task_id is not None or row.status != "pending":
                raise ConflictError("画布生成预留已变化")
            row.task_id = task.id
        await db.flush()

    async def validate_retry(self, db, ctx, *, user_id, task, admission, accepted_model):
        binding = project_ai_config.deserialize_project_model(
            task.input.get("_project_model"),
            actor_id=user_id,
            project_id=task.project_id,
            project_owner_id=accepted_model.project_owner_id,
        )
        if task.user_id != user_id or task.kind != KIND or binding != accepted_model:
            raise ConflictError("画布任务的原模型或授权已变化")
        if task.input.get("node_type") == "video":
            await project_access.require_project(
                db,
                user_id,
                task.project_id,
                "ai.use",
                for_update=True,
                visibility_write=True,
                grant_identity=accepted_model.grant_identity,
            )
            row = await db.get(DramaCanvasResult, task.input["result_id"])
            if (
                row is None
                or row.task_id != task.id
                or row.job_id != task.input.get("external_job_id")
            ):
                raise ConflictError("原视频结果记录已删除或已由其他任务接管")
            return TaskSpec(task.project_id, None, task.resource_key, task.title, dict(task.input))
        return await self.validate_and_claim(
            db,
            ctx,
            user_id=user_id,
            kind=KIND,
            params=task.input["request"],
            admission=admission,
            accepted_model=accepted_model,
        )

    async def build_job(self, ctx, task, *, execution):
        if execution.kind != KIND or not matches_running(execution, task):
            raise ConflictError("画布任务执行身份已变化")
        original = execution.input
        request = CanvasTaskParams.model_validate(original["request"])
        async with ctx.sessionmaker() as db:
            await require_write_execution(db, execution)
            project = await project_access.require_project(
                db, execution.actor_id, execution.project_id, "ai.use", grant_identity=execution.grant_identity
            )
            binding = project_ai_config.deserialize_project_model(
                original.get("_project_model"),
                actor_id=execution.actor_id,
                project_id=project.id,
                project_owner_id=project.user_id,
            )
            if (
                not binding
                or binding.model_type != request.node_type
                or binding.config_id != original.get("ai_config_id")
                or binding.grant_identity != execution.grant_identity
                or request.project_id != project.id
            ):
                raise ConflictError("画布任务的模型绑定已变化")
            row = await db.get(DramaCanvasResult, original["result_id"], populate_existing=True)
            if row is None or row.node_id != request.node_id or row.task_id != task.id:
                raise ConflictError("画布结果记录已变化")
            if request.node_type != "video" and row.status != "pending":
                raise ConflictError("画布结果状态已变化，请重新生成")
            stamp = await read_visibility_stamp(db, project.id)
            params_snapshot = row.params or {}
            references: tuple[ImageInput, ...] = ()
            if request.node_type == "image":
                references = await _load_reference_images(
                    db, list(original.get("reference_object_ids", [])), binding
                )

        guard = collaboration_ai_guard.for_task(
            execution, binding, stamp, cipher=ctx.cipher, allow_private=ctx.settings.allow_private_ai_endpoints
        )

        if request.node_type == "text":
            bound = await guard.prepare_provider(
                ctx.sessionmaker, ctx.factory, request_timeout=ctx.settings.ai_request_timeout
            )
            context_payload = {
                "style": original.get("style", "3d"),
                "upstream_texts": params_snapshot.get("upstream_texts", []),
                "instruction": params_snapshot.get("instruction", ""),
            }
            messages = render_prompt(KIND, context_payload)
            budget = ai_config_service.context_char_budget(bound, ctx.settings.context_char_budget)
            if sum(len(m["content"]) for m in messages) > budget:
                raise BadRequestError("输入文本超过模型上下文上限，请缩短内容或换用更大上下文的模型")
            return CanvasJob(
                execution=execution,
                guard=guard,
                owner_id=binding.project_owner_id,
                request=request,
                result_id=original["result_id"],
                node_type="text",
                provider=bound,
                messages=messages,
                prompt=params_snapshot.get("prompt", ""),
            )

        if request.node_type == "image":
            bound = await guard.prepare_provider(
                ctx.sessionmaker, ctx.factory, request_timeout=ctx.settings.ai_request_timeout
            )
            return CanvasJob(
                execution=execution,
                guard=guard,
                owner_id=binding.project_owner_id,
                request=request,
                result_id=original["result_id"],
                node_type="image",
                provider=bound,
                prompt=params_snapshot.get("prompt", ""),
                aspect_ratio=original.get("aspect_ratio"),
                object_id=original["object_id"],
                references=references,
            )

        return CanvasJob(
            execution=execution,
            guard=guard,
            owner_id=binding.project_owner_id,
            request=request,
            result_id=original["result_id"],
            node_type="video",
            prompt=params_snapshot.get("prompt", ""),
            external_job_id=original["external_job_id"],
        )

    async def run(self, job: CanvasJob, ctx):
        await _save_generating_state(ctx, job)
        if job.node_type == "text":
            yield "stage", {"stage": "正在生成画布文本", "progress": 10}
            raw = ""
            bound = job.provider
            max_tokens = bound.max_output_k * ai_config_service.TOKENS_PER_K if bound.max_output_k else None
            stream = bound.provider.generate_stream(
                job.messages,
                bound.model,
                thinking=bound.thinking_level,
                max_tokens=max_tokens,
            )
            async with aclosing(stream) as pieces:
                async for piece in pieces:
                    if len(raw) + len(piece) > _MAX_TEXT_RESPONSE:
                        yield "error", {"detail": "画布文本生成结果超过长度上限"}
                        return
                    raw += piece
                    yield "delta", {"text": piece}
            if not raw.strip():
                yield "error", {"detail": "模型未返回有效文本，请调整指令后重试"}
                return
            job.final_payload = {
                "result_id": job.result_id,
                "node_id": job.request.node_id,
                "kind": "text",
                "text": raw,
            }
            yield "done", job.final_payload
            return

        if job.node_type == "image":
            yield "stage", {"stage": "正在生成画布图片", "progress": 20}
            options = ImageOptions(aspect_ratio=job.aspect_ratio, references=job.references)
            try:
                async with asyncio.timeout(ctx.settings.ai_request_timeout):
                    image = await job.provider.provider.generate_image(
                        job.prompt, job.provider.model, options=options
                    )
                if options.aspect_ratio:
                    await asyncio.to_thread(_verify_ratio, image, options.aspect_ratio, job.provider.provider_name)
            except VisibilityPolicyError:
                raise
            except (ImageCapabilityError, AppError) as exc:
                detail = exc.detail if isinstance(exc, AppError) else str(exc)
                yield "error", {"detail": detail}
                return
            except (AIProviderError, TimeoutError):
                yield "error", {"detail": "图片模型生成失败或超时，请核对图片模型配置后重试"}
                return

            yield "stage", {"stage": "正在保存图片", "progress": 85}

            async def chunks():
                yield image.data

            async with ctx.sessionmaker() as db:
                await service.store(
                    db,
                    owner_id=job.owner_id,
                    project_id=job.request.project_id,
                    plugin_id="drama",
                    scope="project",
                    kind="image",
                    mime=image.mime_type,
                    source=chunks(),
                    max_bytes=MAX_COVER_BYTES,
                    origin="generated",
                    object_id=job.object_id,
                    write_guard=job.guard.require_task_write,
                )
            job.final_payload = {
                "result_id": job.result_id,
                "node_id": job.request.node_id,
                "kind": "image",
                "media_object_id": job.object_id,
            }
            yield "done", job.final_payload
            return

        # 视频节点：通过 external_jobs.drive 驱动并提取时长与海报帧
        async with ctx.sessionmaker() as db:
            row = await _require_result_row(db, job)
            external = await db.get(AiExternalJob, job.external_job_id)
            if external is None:
                raise ConflictError("原厂商视频任务记录已删除")
            if row.status == "ready" and row.media_object_id and row.duration_ms:
                job.final_payload = {
                    "result_id": row.id,
                    "node_id": job.request.node_id,
                    "kind": "video",
                    "media_object_id": row.media_object_id,
                    "poster_object_id": row.poster_object_id,
                    "duration_ms": row.duration_ms,
                }
                yield "done", job.final_payload
                return
            if external.state in _TERMINAL_EXTERNAL:
                detail = external.error_message or "厂商视频任务已结束，请重新生成"
                yield "error", {"detail": detail}
                return

        queue: asyncio.Queue = asyncio.Queue()

        async def emit(stage: str, percent: int):
            queue.put_nowait(("stage", {"stage": stage, "progress": min(92, max(5, percent))}))

        async def drive_worker():
            try:
                (object_id,) = await external_jobs.drive(
                    ctx, [job.external_job_id], execution=job.execution, emit=emit
                )
                queue.put_nowait(("ok", object_id))
            except BaseException as exc:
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

        yield "stage", {"stage": "正在处理视频封面与时长", "progress": 95}
        try:
            poster_id, duration = await _prepare_video_assets(ctx, job, object_id)
        except VisibilityPolicyError:
            raise
        except AppError as exc:
            yield "error", {"detail": exc.detail}
            return

        job.final_payload = {
            "result_id": job.result_id,
            "node_id": job.request.node_id,
            "kind": "video",
            "media_object_id": object_id,
            "poster_object_id": poster_id,
            "duration_ms": duration,
        }
        yield "done", job.final_payload

    def stream_guard(self, job: CanvasJob, *, execution, current_execution, event, data):
        if execution != current_execution:
            raise ConflictError("画布任务执行身份已变化")
        return job.guard

    async def verify_event(self, db, task, *, job: CanvasJob, execution, current_execution, event, data):
        if execution != current_execution or not matches_running(execution, task):
            raise ConflictError("画布事件不属于当前执行")
        await job.guard.require_task_write(db)

    async def verify_finalization(
        self, db, task, *, job: CanvasJob, execution, current_execution, status, result, text
    ):
        if status != "succeeded":
            return
        if job is None or execution != current_execution or not matches_running(execution, task):
            raise ConflictError("画布结果不属于当前执行")
        if result != job.final_payload or not isinstance(result, dict):
            raise ConflictError("画布结果不匹配")
        await job.guard.require_task_write(db)
        row = await db.get(DramaCanvasResult, job.result_id, populate_existing=True)
        node = await db.get(DramaCanvasNode, job.request.node_id, populate_existing=True)
        if row is None or node is None or row.node_id != node.id or row.task_id != task.id:
            raise ConflictError("画布节点或结果记录已变化")

        if job.node_type == "text":
            row.text = result["text"]
            row.status = "ready"
            row.error_message = ""
        elif job.node_type == "image":
            await videos.require_object(db, task.project_id, job.object_id, "image")
            row.media_object_id = job.object_id
            row.status = "ready"
            row.error_message = ""
        else:
            await videos.require_object(db, task.project_id, result["media_object_id"], "video")
            if result.get("poster_object_id"):
                await videos.require_object(db, task.project_id, result["poster_object_id"], "image")
            row.media_object_id = result["media_object_id"]
            row.poster_object_id = result.get("poster_object_id")
            row.duration_ms = result["duration_ms"]
            row.status = "ready"
            row.error_message = ""

        # 结果写入独立于画布结构，只切换节点的当前展示结果，不递增 canvas.revision！
        node.current_result_id = row.id
        await db.flush()

    async def finalize_failure(self, db, task):
        payload = task.input if isinstance(task.input, dict) else {}
        result_id = payload.get("result_id")
        if type(result_id) is int:
            row = await db.get(DramaCanvasResult, result_id)
            if row is not None and row.task_id == task.id and row.status != "ready":
                row.status = "cancelled" if task.status == "cancelled" else "failed"
                row.error_message = task.error or ("生成已取消" if task.status == "cancelled" else "生成失败")
                if payload.get("node_type") == "video" and payload.get("external_job_id"):
                    external = await db.get(AiExternalJob, payload["external_job_id"])
                    if external is not None and external.state == "succeeded" and external.result_object_id:
                        row.media_object_id = external.result_object_id
        if payload.get("node_type") == "image" and payload.get("object_id"):
            obj = await db.scalar(
                select(MediaObject.id).where(
                    MediaObject.id == payload["object_id"],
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
                        DramaCanvasResult.media_object_id == obj, DramaCanvasResult.status == "ready"
                    )
                )
                if linked is None:
                    await cleanup.mark_deleted(db, [obj])

    async def on_abort(self, ctx, task, *, execution=None, terminal_status=None):
        payload = task.input if isinstance(task.input, dict) else {}
        if payload.get("node_type") != "video" or not payload.get("external_job_id"):
            return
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
            [payload["external_job_id"]],
            actor_id=task.user_id,
            project_id=task.project_id,
            task=task,
            execution=execution,
        )

    def progress(self, task, text):
        if task.input and task.input.get("node_type") == "text":
            return min(90, 10 + len(text) // 50)
        return task.progress

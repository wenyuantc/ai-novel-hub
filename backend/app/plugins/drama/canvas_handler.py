"""短剧无限创作画布后台任务处理器（drama.canvas）：统一驱动文本、图片与视频三种节点生成。"""

import asyncio
from contextlib import aclosing
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select

from app.ai import external_jobs
from app.ai.images import MAX_COVER_BYTES
from app.ai.providers.audio import build_audio_call_context
from app.ai.providers.base import (
    AIProviderError,
    AudioOptions,
    ImageCapabilityError,
    ImageInput,
    ImageOptions,
    MusicOptions,
    RemoveBgOptions,
    SfxOptions,
    UpscaleOptions,
)
from app.ai.providers.video import build_video_provider
from app.ai.video_job_inputs import VideoInputs
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import UUIDStr, validate_node_settings
from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.prompts import render_prompt
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import (
    canvas_character_sheet,
    canvas_fingerprint,
    canvas_image_edit,
    canvas_refs,
    canvas_run,
    canvas_stage3d,
    canvas_storyboard,
    videos,
)
from app.plugins.drama.services.canvas_collab import queue_canvas_task_event
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.drama.settings import get_drama_settings
from app.plugins.state import require_enabled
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
    node_type: Literal["text", "image", "video", "audio", "script"]
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )
    count: Literal[1, 2, 4] = 1
    edit_spec: dict[str, Any] | None = None


@dataclass
class CanvasJob:
    execution: object
    guard: collaboration_ai_guard.SendGuard
    owner_id: int
    request: CanvasTaskParams
    result_id: int
    node_type: str
    result_ids: tuple[int, ...] = ()
    provider: collaboration_ai_guard.BoundProvider | None = None
    messages: list[dict] | None = None
    prompt: str = ""
    aspect_ratio: str | None = None
    object_id: str | None = None
    object_ids: tuple[str, ...] = ()
    references: tuple[ImageInput, ...] = ()
    mask: ImageInput | None = None
    edit_mode: str = "generate"
    edit_source_bytes: bytes | None = None
    # 抠图/超分处理引擎（model=图片生成模型重绘，tool=专有图像后处理模型）与单次请求参数
    engine: Literal["model", "tool"] = "model"
    upscale_scale: int = 2
    upscale_fidelity: float | None = None
    tool_prompt: str = ""
    tool_target_size: tuple[int, int] | None = None
    feather_px: int = 0
    # 运行期才能确定的结果 params（原生尺寸、输入缩小、羽化是否生效），在终态事务并入结果行
    result_params: dict[int, dict[str, Any]] = field(default_factory=dict)
    audio_mode: Literal["tts", "bgm", "sfx"] = "tts"
    audio_options: AudioOptions | None = None
    music_options: MusicOptions | None = None
    sfx_options: SfxOptions | None = None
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
    target_ids = job.result_ids or (job.result_id,)
    async with ctx.sessionmaker() as db:
        await job.guard.require_task_write(db)
        rows = list(
            await db.scalars(
                select(DramaCanvasResult)
                .where(DramaCanvasResult.id.in_(target_ids))
                .execution_options(populate_existing=True)
            )
        )
        if len(rows) != len(target_ids) or any(
            r.node_id != job.request.node_id or r.task_id != job.execution.task_id for r in rows
        ):
            raise ConflictError("画布节点结果记录已变化")
        for row in rows:
            if row.status == "ready":
                continue
            row.status = "generating"
            if media_id is not None and row.id == job.result_id:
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


async def _verify_edit_source_in_lock(
    db,
    project,
    series: DramaSeries,
    canvas: DramaCanvas,
    source: DramaCanvasNode | None,
    edit_spec: dict[str, Any],
) -> str:
    """在项目写锁内复验图像精修/设定表的源媒体仍存在、属于本画布且与冻结对象一致。"""
    source_oid = str(edit_spec.get("source_object_id") or "")
    if not source_oid:
        raise BadRequestError("图像精修参数缺少源图片标识")
    from_result_id = edit_spec.get("from_result_id")
    media_node_id = edit_spec.get("source_media_node_id") or edit_spec.get("from_node_id")
    used_fallback = bool(edit_spec.get("used_default_look_fallback"))

    if from_result_id is not None:
        media_node = (
            await db.get(DramaCanvasNode, media_node_id, populate_existing=True)
            if isinstance(media_node_id, str)
            else None
        )
        src_res = await db.get(DramaCanvasResult, from_result_id, populate_existing=True)
        if (
            media_node is None
            or media_node.canvas_id != canvas.id
            or src_res is None
            or src_res.node_id != media_node.id
            or src_res.kind != "image"
            or src_res.status != "ready"
            or src_res.media_object_id != source_oid
        ):
            raise ConflictError("源图片版本已变化或已删除，请刷新后重新发起")
    elif isinstance(media_node_id, str):
        media_node = (
            source
            if source is not None and source.id == media_node_id
            else await db.get(DramaCanvasNode, media_node_id, populate_existing=True)
        )
        if media_node is None or media_node.canvas_id != canvas.id:
            raise ConflictError("源图片节点不存在或已删除，请刷新后重新发起")
        if media_node.ref_type == "look" and media_node.ref_id is not None and used_fallback:
            _, _, resolved_oid, _ = await canvas_character_sheet.resolve_look_image_with_fallback(
                db, series, media_node.ref_id
            )
            if resolved_oid != source_oid:
                raise ConflictError("角色参考造型图片已变更，请刷新后重新发起")
        elif media_node.ref_type is not None:
            ref = (await canvas_refs.resolve_nodes(db, series, [media_node])).get(media_node.id)
            if ref is None or ref.deleted or ref.media_object_id != source_oid:
                raise ConflictError("源引用图片已变更或已删除，请刷新后重新发起")

    await videos.require_object(db, project.id, source_oid, "image")
    return source_oid


def _expected_model_type(node_type: str, edit_spec: Any) -> str:
    """受理、重试与执行共用的模型类型：专有引擎精修为 image_tool，其余按节点类型。"""
    if node_type == "image" and isinstance(edit_spec, dict) and edit_spec.get("engine") == "tool":
        return "image_tool"
    return canvas_run.model_type_for_node(node_type)


def _edit_job_options(edit_spec: dict[str, Any], edit_mode: str) -> dict[str, Any]:
    """从冻结 edit_spec 解析执行期单次请求参数；结构异常视为预留已变化。"""
    try:
        engine_kind = canvas_image_edit.edit_engine(edit_spec)
        options: dict[str, Any] = {"engine": engine_kind}
        if edit_mode == "upscale":
            options["upscale_scale"], options["upscale_fidelity"] = canvas_image_edit.upscale_options(edit_spec)
        if edit_mode == "inpaint":
            options["feather_px"] = canvas_image_edit.feather_radius(edit_spec)
    except BadRequestError:
        raise ConflictError("图像精修参数已变化，请重新发起") from None
    if engine_kind == "tool":
        target = edit_spec.get("tool_target_size")
        if (
            not isinstance(target, list)
            or len(target) != 2
            or any(type(value) is not int or value < 1 for value in target)
        ):
            raise ConflictError("图像后处理参数已变化，请重新发起")
        options["tool_target_size"] = (target[0], target[1])
        prompt = edit_spec.get("tool_prompt", "")
        options["tool_prompt"] = prompt.strip()[:4000] if isinstance(prompt, str) else ""
    return options


def _finish_image(job: "CanvasJob", edit_mode: str, image) -> tuple[bytes, str, dict[str, Any]]:
    """按引擎与精修模式完成结果图片：专有引擎只复核，生成模型引擎做倍率规整、泛洪抠图或羽化合成。"""
    if job.engine == "tool":
        if job.tool_target_size is None:
            raise AIProviderError("图像后处理任务缺少目标尺寸")
        return canvas_image_edit.verify_tool_output(image, edit_mode, job.tool_target_size)
    if edit_mode == "upscale" and job.edit_source_bytes is not None:
        data, mime = canvas_image_edit.postprocess_upscale(job.edit_source_bytes, image.data, job.upscale_scale)
        return data, mime, {}
    if edit_mode == "remove_bg":
        return canvas_image_edit.postprocess_remove_bg_alpha(image.data), "image/png", {}
    if edit_mode == "inpaint" and job.feather_px > 0 and job.edit_source_bytes is not None and job.mask is not None:
        merged = canvas_image_edit.composite_feathered_inpaint(
            job.edit_source_bytes, job.mask.data, image.data, job.feather_px
        )
        if merged is None:
            return image.data, image.mime_type, {"feather_applied": False}
        data, mime, radius = merged
        extra: dict[str, Any] = {"feather_applied": True}
        if radius != job.feather_px:
            extra["feather_effective_px"] = radius
        return data, mime, extra
    return image.data, image.mime_type, {}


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
        if isinstance(node_type, str):
            return _expected_model_type(node_type, payload.get("edit_spec"))
        return "text"

    def should_resume_after_interrupt(self, task_or_execution) -> bool:
        payload = getattr(task_or_execution, "input", None)
        return (
            isinstance(payload, dict)
            and payload.get("node_type") == "video"
            and bool(payload.get("external_job_id"))
        )

    async def validate_and_claim(
        self,
        db,
        ctx,
        *,
        user_id,
        kind,
        params,
        admission,
        accepted_model,
        _retry_target_node_id: str | None = None,
    ):
        request = CanvasTaskParams.model_validate(params)
        expected_model_type = _expected_model_type(request.node_type, request.edit_spec)
        if (
            kind != KIND
            or type(admission) is not project_ai_config.ProjectModelPreflight
            or admission.binding != accepted_model
            or accepted_model.model_type != expected_model_type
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
        await require_enabled(db, "drama")
        canvas = await db.get(DramaCanvas, request.canvas_id, populate_existing=True)
        series = await db.get(DramaSeries, request.series_id, populate_existing=True)
        if series is None or series.project_id != project.id or canvas is None or canvas.series_id != series.id:
            raise NotFoundError("画布不存在")

        limits = await get_drama_settings(db)
        cfg = admission.config
        now = datetime.now(UTC)
        edit_spec = request.edit_spec

        if edit_spec is not None:
            if request.node_type != "image" or request.count != 1:
                raise BadRequestError("仅单张图片节点支持图像精修、重打光或角色设定表任务")
            await project_access.require_project(
                db, user_id, request.project_id, "content.edit", grant_identity=accepted_model.grant_identity
            )
            edit_mode = str(edit_spec.get("mode") or "")
            edit_prompt = str(edit_spec.get("prompt") or "").strip()
            if not edit_mode or not edit_prompt:
                raise BadRequestError("图像精修参数不完整")

            resolved_aspect_ratio = edit_spec.get("aspect_ratio")
            engine_kind = canvas_image_edit.edit_engine(edit_spec)
            tool_plan = None
            if engine_kind == "tool":
                tool_plan = canvas_image_edit.tool_plan(cfg.provider, cfg.model, edit_spec)
            else:
                canvas_run.validate_image_model_capability(
                    cfg.provider,
                    cfg.model,
                    has_references=True,
                    has_mask=edit_mode in ("inpaint", "outpaint"),
                    aspect_ratio=resolved_aspect_ratio,
                )
            result_params = canvas_image_edit.edit_result_params(edit_spec, tool_plan)
            identity = UsageCallIdentity(
                actor_id=user_id,
                payer_id=cfg.user_id,
                project_id=project.id,
                config_instance_key=cfg.instance_key,
                provider=cfg.provider,
                model=cfg.model,
                model_type="image_tool" if engine_kind == "tool" else "image",
                kind=KIND,
                author_paid=project.user_id == cfg.user_id,
            )
            await ai_media_billing.check_image_budget(db, identity, now=now, count=1)

            if _retry_target_node_id is not None:
                target = await db.get(DramaCanvasNode, _retry_target_node_id, populate_existing=True)
                if (
                    target is None
                    or target.canvas_id != canvas.id
                    or target.type != "image"
                    or target.ref_type is not None
                ):
                    raise ConflictError("原目标图片节点已删除或不可重试")
                from_nid = edit_spec.get("from_node_id")
                source = (
                    await db.get(DramaCanvasNode, from_nid, populate_existing=True)
                    if isinstance(from_nid, str)
                    else None
                )
                source_oid = await _verify_edit_source_in_lock(db, project, series, canvas, source, edit_spec)
                existing_count = await db.scalar(
                    select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == target.id)
                )
                if (existing_count or 0) + 1 > limits.max_results_per_node:
                    raise ConflictError(
                        f"每个节点最多保留 {limits.max_results_per_node} 条结果，请先删除旧结果",
                        extra={"code": "canvas_result_limit"},
                    )
                busy = await db.scalar(
                    select(DramaCanvasResult.id)
                    .where(
                        DramaCanvasResult.node_id == target.id,
                        DramaCanvasResult.status.in_(canvas_svc.ACTIVE_RESULT_STATUSES),
                    )
                    .limit(1)
                )
                if busy is not None or await canvas_svc._active_node_task(  # noqa: SLF001
                    db, project.id, [target.id], include_edit_sources=False
                ) is not None:
                    raise ConflictError("该节点正在生成中，请等待完成或先取消", extra={"code": "canvas_node_busy"})
            else:
                source = await db.get(DramaCanvasNode, request.node_id, populate_existing=True)
                if source is None or source.canvas_id != canvas.id or source.type != "image":
                    raise NotFoundError("画布节点不存在或类型已变化")
                if (
                    source.ref_type != edit_spec.get("from_ref_type")
                    or source.ref_id != edit_spec.get("from_ref_id")
                ):
                    raise ConflictError("源节点引用状态已变化，请刷新后重新发起")
                source_oid = await _verify_edit_source_in_lock(db, project, series, canvas, source, edit_spec)

                output_mode = (
                    "new_node" if source.ref_type is not None else str(edit_spec.get("output_mode") or "new_version")
                )
                if output_mode == "new_node":
                    node_count = await db.scalar(
                        select(func.count())
                        .select_from(DramaCanvasNode)
                        .where(DramaCanvasNode.canvas_id == canvas.id)
                    )
                    if (node_count or 0) + 1 > limits.max_nodes_per_canvas:
                        raise BadRequestError(
                            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点",
                            extra={"code": "canvas_node_limit"},
                        )
                    raw_new_settings = edit_spec.get("new_node_settings")
                    try:
                        cleaned_new_settings = validate_node_settings(
                            "image", raw_new_settings if isinstance(raw_new_settings, dict) else {}
                        )
                    except ValueError as exc:
                        raise BadRequestError(str(exc)) from exc
                    target = DramaCanvasNode(
                        id=str(uuid4()),
                        canvas_id=canvas.id,
                        group_id=source.group_id,
                        type="image",
                        x=source.x + (source.width or 280.0) + 84.0,
                        y=source.y,
                        text=str(edit_spec.get("new_node_text") or "")[:4000],
                        settings=cleaned_new_settings,
                    )
                    db.add(target)
                    await db.flush()
                    db.add(
                        DramaCanvasEdge(
                            canvas_id=canvas.id,
                            source_id=source.id,
                            target_id=target.id,
                            role="reference",
                        )
                    )
                    canvas.revision += 1
                    await db.flush()
                else:
                    target = source
                    existing_count = await db.scalar(
                        select(func.count())
                        .select_from(DramaCanvasResult)
                        .where(DramaCanvasResult.node_id == target.id)
                    )
                    if (existing_count or 0) + 1 > limits.max_results_per_node:
                        raise ConflictError(
                            f"每个节点最多保留 {limits.max_results_per_node} 条结果，请先删除旧结果",
                            extra={"code": "canvas_result_limit"},
                        )
                    busy = await db.scalar(
                        select(DramaCanvasResult.id)
                        .where(
                            DramaCanvasResult.node_id == target.id,
                            DramaCanvasResult.status.in_(canvas_svc.ACTIVE_RESULT_STATUSES),
                        )
                        .limit(1)
                    )
                    if busy is not None or await canvas_svc._active_node_task(  # noqa: SLF001
                        db, project.id, [target.id], include_edit_sources=False
                    ) is not None:
                        raise ConflictError("该节点正在生成中，请等待完成或先取消", extra={"code": "canvas_node_busy"})
                    apply_settings = edit_spec.get("apply_node_settings")
                    if isinstance(apply_settings, dict) and apply_settings:
                        try:
                            next_settings = validate_node_settings(
                                "image", {**(target.settings or {}), **apply_settings}
                            )
                        except ValueError as exc:
                            raise BadRequestError(str(exc)) from exc
                        if next_settings != (target.settings or {}):
                            target.settings = next_settings
                            canvas.revision += 1
                            await db.flush()

            from_node_id = edit_spec.get("from_node_id")
            snapshot: dict[str, Any] = {
                "prompt": edit_prompt,
                "edit_mode": edit_mode,
                "from_object_id": source_oid,
                "from_node_id": from_node_id,
                "source_media_node_id": edit_spec.get("source_media_node_id") or from_node_id,
                "from_result_id": edit_spec.get("from_result_id"),
                "from_ref_type": edit_spec.get("from_ref_type"),
                "from_ref_id": edit_spec.get("from_ref_id"),
                "model": cfg.model,
                "provider": cfg.provider,
            }
            if resolved_aspect_ratio:
                snapshot["aspect_ratio"] = resolved_aspect_ratio
            snapshot.update(result_params)
            if isinstance(edit_spec.get("lighting"), dict):
                lighting_dict = edit_spec["lighting"]
                snapshot["lighting"] = lighting_dict
                snapshot["fingerprint_kind"] = "edit_lighting"
                snapshot["input_fingerprint"] = canvas_fingerprint.compute_edit_lighting_fingerprint(
                    source_oid,
                    lighting_dict,
                    include_source=(target.id != from_node_id),
                )
            elif edit_mode == "character_sheet":
                snapshot["sheet_type"] = edit_spec.get("sheet_type")
                snapshot["cols"] = edit_spec.get("cols")
                snapshot["rows"] = edit_spec.get("rows")
                snapshot["panel_labels"] = edit_spec.get("panel_labels") or []
                snapshot["used_default_look_fallback"] = bool(edit_spec.get("used_default_look_fallback"))
                snapshot["fingerprint_kind"] = "edit_character_sheet"
                snapshot["input_fingerprint"] = canvas_fingerprint.compute_character_sheet_fingerprint(source_oid)

            frozen_edit_spec = {**edit_spec, "target_node_id": target.id}
            if tool_plan is not None:
                frozen_edit_spec["tool_target_size"] = [tool_plan.target_width, tool_plan.target_height]
            req_dump = request.model_dump()
            req_dump["node_id"] = target.id
            req_dump["edit_spec"] = frozen_edit_spec

            oid = str(uuid4())
            row = DramaCanvasResult(
                node_id=target.id,
                kind="image",
                status="pending",
                source="edited",
                params=snapshot,
                error_message="",
            )
            db.add(row)
            await db.flush()

            payload = {
                "request": req_dump,
                "node_type": "image",
                "target_node_id": target.id,
                "ai_config_id": accepted_model.config_id,
                "style": series.style,
                "edit_spec": frozen_edit_spec,
                "object_id": oid,
                "object_ids": [oid],
                "aspect_ratio": resolved_aspect_ratio,
                "reference_object_ids": [source_oid],
                "result_id": row.id,
                "result_ids": [row.id],
            }
            title_prefix = (
                "画布角色设定表"
                if edit_mode == "character_sheet"
                else "画布电影重打光"
                if edit_mode == "lighting"
                else "画布图像精修"
            )
            return TaskSpec(
                project.id,
                None,
                f"drama.canvas_node:{target.id}",
                f"{title_prefix} · {canvas.name}",
                payload,
            )

        node = await db.get(DramaCanvasNode, request.node_id, populate_existing=True)
        if node is None or node.canvas_id != canvas.id or node.type != request.node_type:
            raise NotFoundError("画布节点不存在或类型已变化")
        if node.ref_type is not None:
            raise BadRequestError("引用节点只读，不能直接生成")
        # 写锁受理阶段复验 3D 派生快照/预演视频身份，彻底堵死并发渲染覆盖普通节点的 TOCTOU 窗口
        if node.type in ("image", "video") and node.current_result_id is not None:
            cur_res = await db.get(DramaCanvasResult, node.current_result_id, populate_existing=True)
            if canvas_stage3d.is_stage3d_rendered_snapshot(node, cur_res):
                raise BadRequestError(
                    "该节点为 3D 机位构图参考快照，不支持直接 AI 生成",
                    extra={"code": "stage3d_snapshot_readonly_run"},
                )
            if canvas_stage3d.is_stage3d_rendered_video(node, cur_res):
                raise BadRequestError(
                    "该节点为 3D 导演台导出的预演动画视频，不支持直接 AI 生成",
                    extra={"code": "stage3d_video_readonly_run"},
                )
        if request.count > 1 and node.type != "image":
            raise BadRequestError("仅图片节点支持多候选并发生成")

        # 单节点上限与并发校验
        existing_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == node.id)
        )
        if (existing_count or 0) + request.count > limits.max_results_per_node:
            raise ConflictError(
                f"每个节点最多保留 {limits.max_results_per_node} 条结果，请先删除旧结果",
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

        settings = node.settings or {}

        if node.type == "video":
            await canvas_run.require_video_not_lip_sync_mode(db, canvas.id, node)
        max_images = canvas_run.max_images_for_config(
            node.type, cfg, allow_private=ctx.settings.allow_private_ai_endpoints
        )
        assembled = await canvas_run.prepare_node_inputs(
            db, series, canvas, node, max_reference_images=max_images, strict=True
        )

        snapshot: dict = {
            "prompt": assembled.prompt,
            "upstream_texts": assembled.upstream_texts,
            "instruction": assembled.instruction,
            "text_node_ids": assembled.text_node_ids,
            "first_frame_node": assembled.first_frame_node,
            "last_frame_node": assembled.last_frame_node,
            "image_nodes": assembled.image_nodes,
            "dropped_image_nodes": assembled.dropped_image_nodes,
            "audio_nodes": assembled.audio_nodes,
            "input_fingerprint": assembled.input_fingerprint,
            "model": cfg.model,
            "provider": cfg.provider,
        }
        payload: dict = {
            "request": request.model_dump(),
            "node_type": node.type,
            "ai_config_id": accepted_model.config_id,
            "style": series.style,
        }

        if node.type == "script":
            shot_count = int(settings.get("shot_count") or 6)
            snapshot["shot_count"] = shot_count
            payload["shot_count"] = shot_count

        if node.type == "audio":
            audio_mode_raw = settings.get("audio_mode")
            audio_mode: Literal["tts", "bgm", "sfx"] = (
                audio_mode_raw if audio_mode_raw in ("tts", "bgm", "sfx") else "tts"
            )
            if audio_mode == "bgm":
                raw_tags = settings.get("style_tags") or []
                style_tags = tuple(tag for tag in raw_tags if isinstance(tag, str) and tag.strip())
                instrumental = bool(settings.get("instrumental", True))
                dur_val = settings.get("duration_seconds")
                audio_opts = {
                    "duration_seconds": dur_val,
                    "instrumental": instrumental,
                    "style_tags": list(style_tags),
                }
                provider_opts: AudioOptions | MusicOptions | SfxOptions = MusicOptions(
                    duration_seconds=float(dur_val) if dur_val is not None else None,
                    instrumental=instrumental,
                    style_tags=style_tags,
                )
            elif audio_mode == "sfx":
                raw_tags = settings.get("style_tags") or []
                style_tags = tuple(tag for tag in raw_tags if isinstance(tag, str) and tag.strip())
                dur_val = settings.get("duration_seconds")
                pi_val = settings.get("prompt_influence")
                loop_val = bool(settings.get("loop", False))
                audio_opts = {
                    "duration_seconds": dur_val,
                    "style_tags": list(style_tags),
                    "prompt_influence": pi_val,
                    "loop": loop_val,
                }
                provider_opts = SfxOptions(
                    duration_seconds=float(dur_val) if dur_val is not None else None,
                    prompt_influence=float(pi_val) if pi_val is not None else None,
                    loop=loop_val,
                    style_tags=style_tags,
                )
            else:
                audio_opts = {
                    "voice": settings.get("voice"),
                    "speed": settings.get("speed"),
                    "emotion": settings.get("emotion"),
                }
                provider_opts = AudioOptions(
                    voice=audio_opts.get("voice"),
                    speed=audio_opts.get("speed"),
                    emotion=audio_opts.get("emotion"),
                )
            try:
                audio_ctx = build_audio_call_context(audio_mode, assembled.prompt, options=provider_opts)
            except AIProviderError as exc:
                raise BadRequestError(str(exc)) from exc
            identity = UsageCallIdentity(
                actor_id=user_id,
                payer_id=cfg.user_id,
                project_id=project.id,
                config_instance_key=cfg.instance_key,
                provider=cfg.provider,
                model=cfg.model,
                model_type="audio",
                kind=KIND,
                author_paid=project.user_id == cfg.user_id,
            )
            await ai_media_billing.check_audio_budget(
                db,
                identity,
                chars=audio_ctx.chars,
                duration_seconds=audio_ctx.duration_seconds,
                now=now,
            )
            snapshot["audio_mode"] = audio_mode
            snapshot["audio_options"] = {k: v for k, v in audio_opts.items() if v is not None}
            payload["audio_mode"] = audio_mode
            payload["audio_options"] = audio_opts
            oid = str(uuid4())
            payload["object_id"] = oid
            payload["object_ids"] = [oid]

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
            await ai_media_billing.check_image_budget(db, identity, now=now, count=request.count)
            object_ids = [str(uuid4()) for _ in range(request.count)]
            payload["object_id"] = object_ids[0]
            payload["object_ids"] = object_ids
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
                allowed = caps.effective_durations()
                default_sec = 4 if cfg.provider == "openai_compat" else 5
                duration_seconds = default_sec if default_sec in allowed else allowed[0]
            if not limits.shot_duration_min_seconds <= duration_seconds <= limits.shot_duration_max_seconds:
                raise BadRequestError(
                    f"分镜时长必须在 {limits.shot_duration_min_seconds} 到 {limits.shot_duration_max_seconds} 秒之间"
                )
            resolution = settings.get("resolution") or (
                "720p" if "720p" in caps.resolutions else caps.resolutions[0]
            )
            generate_audio = settings.get("generate_audio")
            if generate_audio is None:
                generate_audio = True
            v2v_videos = [
                item for item in assembled.video_nodes if item.get("role") in ("motion_ref", "style_ref")
            ]
            video_input_dict: dict = {
                "prompt": assembled.prompt,
                "duration_seconds": duration_seconds,
                "aspect_ratio": aspect_ratio,
                "resolution": resolution,
                "image_ids": [item["media_object_id"] for item in assembled.image_nodes],
                "video_ids": [item["media_object_id"] for item in v2v_videos],
                "audio_ids": [item["media_object_id"] for item in assembled.audio_nodes],
                "generate_audio": bool(generate_audio),
            }
            if v2v_videos:
                video_input_dict["video_role"] = v2v_videos[0]["role"]
            if assembled.first_frame_node is not None:
                video_input_dict["first_frame_id"] = assembled.first_frame_node["media_object_id"]
            if assembled.last_frame_node is not None:
                video_input_dict["last_frame_id"] = assembled.last_frame_node["media_object_id"]
            if isinstance(settings.get("camera_control"), dict) and settings["camera_control"].get("preset") != "none":
                video_input_dict["camera_control"] = settings["camera_control"]
            if settings.get("motion_strength") is not None:
                video_input_dict["motion_strength"] = float(settings["motion_strength"])
            if settings.get("video_quality_mode") in ("std", "pro"):
                video_input_dict["quality_mode"] = settings["video_quality_mode"]
            if isinstance(settings.get("negative_prompt"), str) and settings["negative_prompt"].strip():
                video_input_dict["negative_prompt"] = settings["negative_prompt"].strip()
            if settings.get("character_orientation") in ("video", "image"):
                video_input_dict["character_orientation"] = settings["character_orientation"]
            if settings.get("subject_binding") is True:
                video_input_dict["subject_binding"] = True
            if isinstance(settings.get("motion_brush"), dict) and settings["motion_brush"].get("regions"):
                video_input_dict["motion_brush"] = settings["motion_brush"]
            inputs = VideoInputs.parse(video_input_dict)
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

        rows: list[DramaCanvasResult] = []
        batch_id = str(uuid4()) if request.count > 1 else None
        for idx in range(request.count):
            row_params = dict(snapshot)
            if batch_id is not None:
                row_params.update({"batch_id": batch_id, "batch_index": idx, "batch_size": request.count})
            row = DramaCanvasResult(
                node_id=node.id,
                kind=node.type,
                status="pending",
                source="generated",
                params=row_params,
                error_message="",
            )
            db.add(row)
            rows.append(row)
        await db.flush()
        payload["result_id"] = rows[0].id
        payload["result_ids"] = [r.id for r in rows]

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
                owner_ref=f"drama.canvas_result:{rows[0].id}",
            )
            rows[0].job_id = job_id
            payload["external_job_id"] = job_id
            payload["external_job_ids"] = [job_id]
            await db.flush()

        if node.type == "audio":
            audio_label = {"tts": "配音", "bgm": "背景配乐", "sfx": "环境音效"}[payload.get("audio_mode", "tts")]
            type_label = audio_label
        else:
            type_label = {"text": "文本", "image": "图片", "video": "视频", "script": "脚本"}[node.type]
        return TaskSpec(
            project.id,
            None,
            f"drama.canvas_node:{node.id}",
            f"画布{type_label}生成 · {canvas.name}",
            payload,
        )

    async def bind_queued(self, db, task):
        result_ids = task.input.get("result_ids") or [task.input["result_id"]]
        rows = list(await db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.id.in_(result_ids))))
        if len(rows) != len(result_ids) or any(r.node_id != task.input["request"]["node_id"] for r in rows):
            raise ConflictError("画布生成预留已变化")
        if task.input.get("node_type") == "video":
            row = rows[0]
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
            for row in rows:
                if row.task_id is not None or row.status != "pending":
                    raise ConflictError("画布生成预留已变化")
                row.task_id = task.id
        await db.flush()
        await queue_canvas_task_event(db, task, status="queued")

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
            node = await db.get(DramaCanvasNode, row.node_id, populate_existing=True)
            if node is not None:
                await canvas_run.require_video_not_lip_sync_mode(db, node.canvas_id, node)
            return TaskSpec(task.project_id, None, task.resource_key, task.title, dict(task.input))
        retry_target_id: str | None = None
        if isinstance(task.input.get("edit_spec"), dict):
            raw_target = task.input.get("target_node_id") or task.input.get("request", {}).get("node_id")
            if isinstance(raw_target, str) and raw_target:
                retry_target_id = raw_target
        return await self.validate_and_claim(
            db,
            ctx,
            user_id=user_id,
            kind=KIND,
            params=task.input["request"],
            admission=admission,
            accepted_model=accepted_model,
            _retry_target_node_id=retry_target_id,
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
            expected_model_type = _expected_model_type(request.node_type, original.get("edit_spec"))
            if (
                not binding
                or binding.model_type != expected_model_type
                or binding.config_id != original.get("ai_config_id")
                or binding.grant_identity != execution.grant_identity
                or request.project_id != project.id
            ):
                raise ConflictError("画布任务的模型绑定已变化")
            result_ids = tuple(original.get("result_ids") or [original["result_id"]])
            rows = list(
                await db.scalars(
                    select(DramaCanvasResult)
                    .where(DramaCanvasResult.id.in_(result_ids))
                    .execution_options(populate_existing=True)
                )
            )
            if len(rows) != len(result_ids) or any(
                r.node_id != request.node_id or r.task_id != task.id for r in rows
            ):
                raise ConflictError("画布结果记录已变化")
            row = next(r for r in rows if r.id == original["result_id"])
            if request.node_type != "video" and any(r.status != "pending" for r in rows):
                raise ConflictError("画布结果状态已变化，请重新生成")
            stamp = await read_visibility_stamp(db, project.id)
            params_snapshot = row.params or {}
            references: tuple[ImageInput, ...] = ()
            mask_input: ImageInput | None = None
            edit_source_bytes: bytes | None = None
            edit_mode = "generate"
            edit_options: dict[str, Any] = {}
            if request.node_type == "image":
                references = await _load_reference_images(
                    db, list(original.get("reference_object_ids", [])), binding
                )
                if isinstance(original.get("edit_spec"), dict) and references:
                    edit_spec = original["edit_spec"]
                    edit_mode = str(edit_spec.get("mode") or "generate")
                    edit_options = _edit_job_options(edit_spec, edit_mode)
                    edit_source_bytes = references[0].data
                    source_mime = references[0].mime_type or "image/png"
                    references, mask_input = await asyncio.to_thread(
                        canvas_image_edit.prepare_provider_inputs,
                        edit_source_bytes,
                        edit_spec,
                        source_mime=source_mime,
                    )

        guard = collaboration_ai_guard.for_task(
            execution, binding, stamp, cipher=ctx.cipher, allow_private=ctx.settings.allow_private_ai_endpoints
        )

        if request.node_type in ("text", "script"):
            bound = await guard.prepare_provider(
                ctx.sessionmaker, ctx.factory, request_timeout=ctx.settings.ai_request_timeout
            )
            context_payload: dict = {
                "style": original.get("style", "3d"),
                "upstream_texts": params_snapshot.get("upstream_texts", []),
                "instruction": params_snapshot.get("instruction", ""),
            }
            if request.node_type == "script":
                context_payload["shot_count"] = original.get("shot_count", 6)
                messages = render_prompt("drama.canvas_script", context_payload)
            else:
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
                result_ids=result_ids,
                node_type=request.node_type,
                provider=bound,
                messages=messages,
                prompt=params_snapshot.get("prompt", ""),
            )

        if request.node_type == "audio":
            bound = await guard.prepare_provider(
                ctx.sessionmaker, ctx.factory, request_timeout=ctx.settings.ai_request_timeout
            )
            raw_mode = original.get("audio_mode")
            audio_mode = raw_mode if raw_mode in ("tts", "bgm", "sfx") else "tts"
            raw_opts = original.get("audio_options") or {}
            audio_options: AudioOptions | None = None
            music_options: MusicOptions | None = None
            sfx_options: SfxOptions | None = None
            if audio_mode == "bgm":
                raw_tags = raw_opts.get("style_tags") or []
                style_tags = tuple(tag for tag in raw_tags if isinstance(tag, str) and tag.strip())
                dur_val = raw_opts.get("duration_seconds")
                music_options = MusicOptions(
                    duration_seconds=float(dur_val) if dur_val is not None else None,
                    instrumental=bool(raw_opts.get("instrumental", True)),
                    style_tags=style_tags,
                )
            elif audio_mode == "sfx":
                raw_tags = raw_opts.get("style_tags") or []
                style_tags = tuple(tag for tag in raw_tags if isinstance(tag, str) and tag.strip())
                dur_val = raw_opts.get("duration_seconds")
                pi_val = raw_opts.get("prompt_influence")
                sfx_options = SfxOptions(
                    duration_seconds=float(dur_val) if dur_val is not None else None,
                    prompt_influence=float(pi_val) if pi_val is not None else None,
                    loop=bool(raw_opts.get("loop", False)),
                    style_tags=style_tags,
                )
            else:
                audio_options = AudioOptions(
                    voice=raw_opts.get("voice"),
                    speed=raw_opts.get("speed"),
                    emotion=raw_opts.get("emotion"),
                )
            oid = original["object_id"]
            return CanvasJob(
                execution=execution,
                guard=guard,
                owner_id=binding.project_owner_id,
                request=request,
                result_id=original["result_id"],
                result_ids=result_ids,
                node_type="audio",
                provider=bound,
                prompt=params_snapshot.get("prompt", ""),
                object_id=oid,
                object_ids=(oid,),
                audio_mode=audio_mode,
                audio_options=audio_options,
                music_options=music_options,
                sfx_options=sfx_options,
            )

        if request.node_type == "image":
            bound = await guard.prepare_provider(
                ctx.sessionmaker, ctx.factory, request_timeout=ctx.settings.ai_request_timeout
            )
            object_ids = tuple(original.get("object_ids") or [original["object_id"]])
            return CanvasJob(
                execution=execution,
                guard=guard,
                owner_id=binding.project_owner_id,
                request=request,
                result_id=original["result_id"],
                result_ids=result_ids,
                node_type="image",
                provider=bound,
                prompt=params_snapshot.get("prompt", ""),
                aspect_ratio=original.get("aspect_ratio"),
                object_id=object_ids[0],
                object_ids=object_ids,
                references=references,
                mask=mask_input,
                edit_mode=edit_mode,
                edit_source_bytes=edit_source_bytes,
                **edit_options,
            )

        return CanvasJob(
            execution=execution,
            guard=guard,
            owner_id=binding.project_owner_id,
            request=request,
            result_id=original["result_id"],
            result_ids=result_ids,
            node_type="video",
            prompt=params_snapshot.get("prompt", ""),
            external_job_id=original["external_job_id"],
        )

    async def run(self, job: CanvasJob, ctx):
        await _save_generating_state(ctx, job)
        if job.node_type in ("text", "script"):
            stage_label = "正在拆解结构化分镜脚本" if job.node_type == "script" else "正在生成画布文本"
            yield "stage", {"stage": stage_label, "progress": 10}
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
            if job.node_type == "script":
                try:
                    async with ctx.sessionmaker() as db:
                        limits = await get_drama_settings(db)
                    shots = canvas_storyboard.parse_canvas_script_shots(raw, cfg=limits)
                except (AppError, ValueError) as exc:
                    detail = exc.detail if isinstance(exc, AppError) else f"脚本分镜 JSON 解析失败：{exc}"
                    yield "error", {"detail": detail}
                    return
                summary_text = canvas_storyboard.format_shots_summary(shots)
                job.final_payload = {
                    "result_id": job.result_id,
                    "node_id": job.request.node_id,
                    "kind": "script",
                    "text": summary_text,
                    "shots": shots,
                }
            else:
                job.final_payload = {
                    "result_id": job.result_id,
                    "node_id": job.request.node_id,
                    "kind": "text",
                    "text": raw,
                }
            yield "done", job.final_payload
            return

        if job.node_type == "audio":
            stage_text = {
                "tts": "正在合成配音音频",
                "bgm": "正在生成背景配乐",
                "sfx": "正在生成环境音效",
            }[job.audio_mode]
            yield "stage", {"stage": stage_text, "progress": 20}
            try:
                async with asyncio.timeout(ctx.settings.ai_request_timeout):
                    if job.audio_mode == "bgm":
                        audio = await job.provider.provider.generate_music(
                            job.prompt, job.provider.model, options=job.music_options
                        )
                    elif job.audio_mode == "sfx":
                        audio = await job.provider.provider.generate_sfx(
                            job.prompt, job.provider.model, options=job.sfx_options
                        )
                    else:
                        audio = await job.provider.provider.synthesize_speech(
                            job.prompt, job.provider.model, options=job.audio_options
                        )
            except VisibilityPolicyError:
                raise
            except AppError as exc:
                yield "error", {"detail": exc.detail}
                return
            except (AIProviderError, TimeoutError) as exc:
                detail = str(exc) if isinstance(exc, AIProviderError) else "音频模型生成超时，请检查模型配置后重试"
                yield "error", {"detail": detail}
                return

            yield "stage", {"stage": "正在分析波形并保存音频", "progress": 75}
            with TemporaryDirectory(prefix="ainovel-drama-canvas-audio-") as directory:
                ext = ".wav" if audio.mime_type == "audio/wav" else ".mp3"
                audio_path = Path(directory) / f"audio{ext}"
                await asyncio.to_thread(audio_path.write_bytes, audio.data)
                try:
                    duration_ms = await ffmpeg.probe_audio_duration(audio_path, settings=ctx.settings)
                except AppError:
                    if audio.mime_type == "audio/wav":
                        with audio_path.open("rb") as handle:
                            duration_ms = await asyncio.to_thread(service._wav_duration, handle)  # noqa: SLF001
                    elif audio.duration_ms and audio.duration_ms > 0:
                        duration_ms = int(audio.duration_ms)
                    else:
                        if job.audio_mode == "bgm" and job.music_options:
                            target_sec = job.music_options.duration_seconds
                        elif job.audio_mode == "sfx" and job.sfx_options:
                            target_sec = job.sfx_options.duration_seconds
                        else:
                            target_sec = None
                        duration_ms = (
                            max(500, round(target_sec * 1000))
                            if target_sec is not None
                            else max(1000, len(job.prompt) * 180)
                        )
                try:
                    waveform = await ffmpeg.extract_audio_waveform(audio_path, bars=32, settings=ctx.settings)
                except AppError:
                    waveform = [0.28] * 32

            async def audio_chunks():
                yield audio.data

            async with ctx.sessionmaker() as db:
                await service.store(
                    db,
                    owner_id=job.owner_id,
                    project_id=job.request.project_id,
                    plugin_id="drama",
                    scope="project",
                    kind="audio",
                    mime=audio.mime_type,
                    source=audio_chunks(),
                    max_bytes=50 * 1024 * 1024,
                    origin="generated",
                    object_id=job.object_id,
                    duration_ms=duration_ms,
                    write_guard=job.guard.require_task_write,
                )
            job.final_payload = {
                "result_id": job.result_id,
                "node_id": job.request.node_id,
                "kind": "audio",
                "media_object_id": job.object_id,
                "duration_ms": duration_ms,
                "waveform": waveform,
            }
            yield "done", job.final_payload
            return

        if job.node_type == "image":
            target_rids = job.result_ids or (job.result_id,)
            target_oids = job.object_ids or ((job.object_id,) if job.object_id else ())
            total = len(target_rids)
            edit_mode = (
                job.edit_mode
                if job.edit_mode
                in (
                    "generate",
                    "inpaint",
                    "outpaint",
                    "upscale",
                    "remove_bg",
                    "camera_angle",
                    "lighting",
                    "character_sheet",
                )
                else "generate"
            )
            options = ImageOptions(
                aspect_ratio=job.aspect_ratio,
                references=job.references,
                mask=job.mask,
                edit_mode=edit_mode,
            )

            async def _call_tool():
                # 专有图像后处理模型：经协作围栏与计量包装的同步提供方方法，源图为冻结的原始字节。
                source = job.references[0]
                if edit_mode == "remove_bg":
                    return await job.provider.provider.remove_background(
                        source, job.provider.model, options=RemoveBgOptions()
                    )
                return await job.provider.provider.upscale_image(
                    source,
                    job.provider.model,
                    options=UpscaleOptions(
                        scale=job.upscale_scale, fidelity=job.upscale_fidelity, prompt=job.tool_prompt
                    ),
                )

            async def _gen_one(rid: int, oid: str) -> tuple[int, str, str | None]:
                try:
                    async with asyncio.timeout(ctx.settings.ai_request_timeout):
                        if job.engine == "tool":
                            image = await _call_tool()
                        else:
                            image = await job.provider.provider.generate_image(
                                job.prompt, job.provider.model, options=options
                            )
                    if options.aspect_ratio and edit_mode in (
                        "generate",
                        "camera_angle",
                        "lighting",
                        "character_sheet",
                    ):
                        await asyncio.to_thread(
                            _verify_ratio, image, options.aspect_ratio, job.provider.provider_name
                        )
                except VisibilityPolicyError:
                    raise
                except (ImageCapabilityError, AppError) as exc:
                    return rid, oid, (exc.detail if isinstance(exc, AppError) else str(exc))
                except (AIProviderError, TimeoutError) as exc:
                    if job.engine == "tool":
                        # 适配器错误文案已脱敏（不含密钥、完整地址或厂商原始响应），可直接展示原因。
                        detail = str(exc) if isinstance(exc, AIProviderError) else "图像后处理服务处理超时，请稍后重试"
                        return rid, oid, detail
                    return rid, oid, "图片模型生成失败或超时，请核对图片模型配置后重试"

                try:
                    final_data, final_mime, extra_params = await asyncio.to_thread(
                        _finish_image, job, edit_mode, image
                    )
                except AIProviderError as exc:
                    return rid, oid, str(exc)

                async def chunks():
                    yield final_data

                async with ctx.sessionmaker() as db:
                    await service.store(
                        db,
                        owner_id=job.owner_id,
                        project_id=job.request.project_id,
                        plugin_id="drama",
                        scope="project",
                        kind="image",
                        mime=final_mime,
                        source=chunks(),
                        max_bytes=MAX_COVER_BYTES,
                        origin="generated",
                        object_id=oid,
                        write_guard=job.guard.require_task_write,
                    )
                if extra_params:
                    job.result_params[rid] = extra_params
                return rid, oid, None

            if total == 1:
                stage_text = (
                    "正在调用图像后处理服务"
                    if job.engine == "tool"
                    else "正在执行电影级重打光"
                    if edit_mode == "lighting"
                    else "正在生成角色设定表"
                    if edit_mode == "character_sheet"
                    else "正在生成画布图片"
                )
                yield "stage", {"stage": stage_text, "progress": 20}
                rid, oid, err = await _gen_one(target_rids[0], target_oids[0])
                if err is not None:
                    yield "error", {"detail": err}
                    return
                job.final_payload = {
                    "result_id": rid,
                    "node_id": job.request.node_id,
                    "kind": "image",
                    "media_object_id": oid,
                }
                yield "done", job.final_payload
                return

            yield "stage", {"stage": f"正在并发生成 {total} 张候选图片", "progress": 15}
            sem = asyncio.Semaphore(4)

            async def _bounded(rid: int, oid: str):
                async with sem:
                    return await _gen_one(rid, oid)

            outcomes = await asyncio.gather(*(_bounded(r, o) for r, o in zip(target_rids, target_oids, strict=True)))
            succeeded: list[dict] = []
            failed: list[dict] = []
            for rid, oid, err in outcomes:
                if err is None:
                    succeeded.append({"result_id": rid, "media_object_id": oid})
                else:
                    failed.append({"result_id": rid, "error": err})
            if not succeeded:
                yield "error", {"detail": failed[0]["error"] if failed else "图片生成失败"}
                return
            yield "stage", {"stage": f"已保存 {len(succeeded)}/{total} 张候选图", "progress": 92}
            job.final_payload = {
                "result_id": succeeded[0]["result_id"],
                "node_id": job.request.node_id,
                "kind": "image",
                "media_object_id": succeeded[0]["media_object_id"],
                "candidates": succeeded,
                "failed_candidates": failed,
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
        node = await db.get(DramaCanvasNode, job.request.node_id, populate_existing=True)
        if node is None:
            raise ConflictError("画布节点或结果记录已变化")

        if job.node_type == "image" and isinstance(result.get("candidates"), list):
            target_ids = job.result_ids or (job.result_id,)
            rows_by_id = {
                r.id: r
                for r in await db.scalars(
                    select(DramaCanvasResult)
                    .where(DramaCanvasResult.id.in_(target_ids))
                    .execution_options(populate_existing=True)
                )
            }
            if len(rows_by_id) != len(target_ids) or any(
                r.node_id != node.id or r.task_id != task.id for r in rows_by_id.values()
            ):
                raise ConflictError("画布节点或结果记录已变化")
            for item in result["candidates"]:
                r = rows_by_id[item["result_id"]]
                await videos.require_object(db, task.project_id, item["media_object_id"], "image")
                r.media_object_id = item["media_object_id"]
                r.status = "ready"
                r.error_message = ""
            for item in result.get("failed_candidates", ()):
                r = rows_by_id.get(item["result_id"])
                if r is not None:
                    r.status = "failed"
                    r.error_message = item.get("error") or "候选图片生成失败"
            node.current_result_id = result["result_id"]
            await db.flush()
            return

        row = await db.get(DramaCanvasResult, job.result_id, populate_existing=True)
        if row is None or row.node_id != node.id or row.task_id != task.id:
            raise ConflictError("画布节点或结果记录已变化")

        if job.node_type == "text":
            row.text = result["text"]
            row.status = "ready"
            row.error_message = ""
        elif job.node_type == "script":
            row.text = result["text"]
            row.params = {**(row.params or {}), "shots": result["shots"]}
            row.status = "ready"
            row.error_message = ""
        elif job.node_type == "audio":
            await videos.require_object(db, task.project_id, result["media_object_id"], "audio")
            row.media_object_id = result["media_object_id"]
            row.duration_ms = result["duration_ms"]
            row.params = {**(row.params or {}), "waveform": result.get("waveform") or []}
            row.status = "ready"
            row.error_message = ""
        elif job.node_type == "image":
            await videos.require_object(db, task.project_id, job.object_id, "image")
            row.media_object_id = job.object_id
            extra_params = job.result_params.get(row.id)
            if extra_params:
                row.params = {**(row.params or {}), **extra_params}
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
        await queue_canvas_task_event(db, task, status="succeeded", node_ids=[node.id])

    async def finalize_failure(self, db, task):
        payload = task.input if isinstance(task.input, dict) else {}
        raw_rids = payload.get("result_ids") or (
            [payload["result_id"]] if type(payload.get("result_id")) is int else []
        )
        for result_id in raw_rids:
            if type(result_id) is int:
                row = await db.get(DramaCanvasResult, result_id)
                if row is not None and row.task_id == task.id and row.status != "ready":
                    row.status = "cancelled" if task.status == "cancelled" else "failed"
                    row.error_message = task.error or ("生成已取消" if task.status == "cancelled" else "生成失败")
                    if payload.get("node_type") == "video" and payload.get("external_job_id"):
                        external = await db.get(AiExternalJob, payload["external_job_id"])
                        if external is not None and external.state == "succeeded" and external.result_object_id:
                            row.media_object_id = external.result_object_id
        if payload.get("node_type") in ("image", "audio"):
            expected_kind = payload.get("node_type")
            raw_oids = payload.get("object_ids") or ([payload["object_id"]] if payload.get("object_id") else [])
            for oid in raw_oids:
                if not isinstance(oid, str):
                    continue
                obj = await db.scalar(
                    select(MediaObject.id).where(
                        MediaObject.id == oid,
                        MediaObject.project_id == task.project_id,
                        MediaObject.scope == "project",
                        MediaObject.plugin_id == "drama",
                        MediaObject.kind == expected_kind,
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
        await queue_canvas_task_event(db, task, status=task.status or "failed")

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
        if task.input and task.input.get("node_type") in ("text", "script"):
            return min(90, 10 + len(text) // 50)
        return task.progress

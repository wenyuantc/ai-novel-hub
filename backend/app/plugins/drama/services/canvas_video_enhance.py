"""画布视频后期增强（AI 超分 / 60fps 插帧）受理入口与能力查询服务。"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.endpoint_guard import AIEndpointError, ensure_endpoint_allowed
from app.ai.providers.base import AIProviderError
from app.ai.providers.video_tool import (
    resolution_meets_target,
    video_tool_capabilities,
)
from app.core.errors import BadRequestError, ConflictError
from app.media import ffmpeg
from app.models import AIConfig, Project, Task
from app.models.media import MediaStorageLocation
from app.plugins.drama.canvas_models import DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasNodeOut,
    CanvasResultOut,
    CanvasVideoEnhanceCapabilitiesOut,
    CanvasVideoEnhanceOut,
    CanvasVideoEnhanceRequest,
    CanvasVideoEnhanceToolSlotOut,
    StrictModel,
    UUIDStr,
)
from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_models, canvas_refs, exports, videos
from app.plugins.drama.services.canvas_media import MAX_VIDEO_UPLOAD_BYTES
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service

KIND = "drama.canvas_video_enhance"


class CanvasVideoEnhanceTaskParams(StrictModel):
    project_id: PositiveId
    series_id: PositiveId
    canvas_id: PositiveId
    node_id: UUIDStr
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = None
    enhance: CanvasVideoEnhanceRequest
    source_width: int | None = None
    source_height: int | None = None
    source_fps: float | None = None
    source_duration_ms: int | None = None


async def _has_public_media_url(db: AsyncSession, settings) -> bool:
    if (settings.public_base_url or "").strip():
        return True
    s3_id = await db.scalar(
        select(MediaStorageLocation.id)
        .where(MediaStorageLocation.kind == "s3", MediaStorageLocation.state == "active")
        .limit(1)
    )
    return s3_id is not None


async def _resolve_video_tool_slot_capability(
    db: AsyncSession,
    actor_id: int,
    project_id: int,
    canvas_id: int,
    *,
    operation: str,
    explicit_config_id: int | None,
) -> CanvasVideoEnhanceToolSlotOut:
    chosen_id = explicit_config_id
    if chosen_id is None:
        chosen_id = await canvas_models.resolve_canvas_model_id(
            db, canvas_id, actor_id, "video_tool", enhance_operation=operation
        )

    cfg: AIConfig | None = None
    if chosen_id is not None:
        cfg = await db.scalar(
            select(AIConfig).where(
                AIConfig.id == chosen_id,
                AIConfig.user_id == actor_id,
                AIConfig.model_type == "video_tool",
            )
        )
    if cfg is None and explicit_config_id is None:
        cfg = await db.scalar(
            select(AIConfig)
            .where(AIConfig.user_id == actor_id, AIConfig.model_type == "video_tool")
            .order_by(AIConfig.is_default.desc(), AIConfig.id.asc())
            .limit(1)
        )
    if cfg is None and explicit_config_id is None:
        # 协作者授权回退作者默认 video_tool 配置（仅返回脱敏能力，不泄露配置名/密钥/模型名）
        _, access, _ = await project_access.resolve_access(db, actor_id, project_id)
        if access.allow_owner_ai:
            project = await db.get(Project, project_id)
            if project is not None and project.user_id != actor_id:
                cfg = await db.scalar(
                    select(AIConfig)
                    .where(AIConfig.user_id == project.user_id, AIConfig.model_type == "video_tool")
                    .order_by(AIConfig.is_default.desc(), AIConfig.id.asc())
                    .limit(1)
                )
    if cfg is None:
        return CanvasVideoEnhanceToolSlotOut(available=False)
    try:
        cap = video_tool_capabilities(cfg.provider, cfg.model)
    except AIProviderError:
        return CanvasVideoEnhanceToolSlotOut(available=False)
    return CanvasVideoEnhanceToolSlotOut(
        available=True,
        provider=cfg.provider,
        input_transport=cap.input_transport,
        upscale_resolutions=list(cap.upscale_resolutions),
        interpolate_fps=list(cap.interpolate_fps),
        supports_fidelity=bool(cap.supports_fidelity),
        max_video_seconds=int(cap.max_video_seconds),
    )


async def get_video_enhance_capabilities(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
    *,
    ai_config_id: int | None = None,
    settings,
) -> CanvasVideoEnhanceCapabilitiesOut:
    """查询当前画布视频后期增强能力（本地 FFmpeg 可用性 + 超分/插帧 video_tool 脱敏能力）。"""
    series, canvas = await canvas_svc.get_canvas(db, actor_id, canvas_id, write=False)
    has_public = await _has_public_media_url(db, settings)
    try:
        ffmpeg.require_available(settings=settings)
        local_ok = True
    except ffmpeg.FfmpegError:
        local_ok = False

    can_use_ai = True
    try:
        await project_access.require_project(db, actor_id, series.project_id, "ai.use")
    except Exception:  # noqa: BLE001
        can_use_ai = False

    if not can_use_ai:
        return CanvasVideoEnhanceCapabilitiesOut(
            local_ffmpeg_available=local_ok,
            local_ffmpeg_max_duration_seconds=ffmpeg.MAX_INTERPOLATE_DURATION_MS // 1000,
            max_source_video_mb=MAX_VIDEO_UPLOAD_BYTES // (1024 * 1024),
            has_public_media_url=has_public,
            upscale_tool=CanvasVideoEnhanceToolSlotOut(available=False),
            interpolate_tool=CanvasVideoEnhanceToolSlotOut(available=False),
        )

    upscale_slot = await _resolve_video_tool_slot_capability(
        db, actor_id, series.project_id, canvas.id, operation="upscale", explicit_config_id=ai_config_id
    )
    interpolate_slot = await _resolve_video_tool_slot_capability(
        db, actor_id, series.project_id, canvas.id, operation="interpolate", explicit_config_id=ai_config_id
    )
    return CanvasVideoEnhanceCapabilitiesOut(
        local_ffmpeg_available=local_ok,
        local_ffmpeg_max_duration_seconds=ffmpeg.MAX_INTERPOLATE_DURATION_MS // 1000,
        max_source_video_mb=MAX_VIDEO_UPLOAD_BYTES // (1024 * 1024),
        has_public_media_url=has_public,
        upscale_tool=upscale_slot,
        interpolate_tool=interpolate_slot,
    )


async def start_video_enhance(
    db: AsyncSession,
    engine,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    body: CanvasVideoEnhanceRequest,
) -> CanvasVideoEnhanceOut:
    """锁外探测源视频元数据与模型端点，再通过任务引擎原子受理创建视频后期增强任务。"""
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})

    series, canvas, node = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=False)
    if node.type != "video":
        raise BadRequestError("仅视频节点支持画质增强处理")
    project_id = series.project_id
    series_id = series.id
    await project_access.require_project(db, actor_id, project_id, "content.edit")
    if body.engine == "video_tool":
        await project_access.require_project(db, actor_id, project_id, "ai.use")

    # 锁外检查 FFmpeg/FFprobe 可用性（本地插帧与云端输出真实性复核均依赖 FFprobe）。
    ffmpeg.require_available(settings=engine.ctx.settings)

    # 锁外读取源视频媒体对象并执行 FFprobe 预检（不持任何写锁）。
    if node.ref_type == "shot":
        if body.result_id is not None:
            raise BadRequestError("分镜引用节点不能选择画布历史结果")
        ref = (await canvas_refs.resolve_nodes(db, series, [node])).get(node.id)
        if ref is None or ref.deleted or not ref.media_object_id:
            raise BadRequestError("该分镜引用尚无可用视频")
        source_object_id = ref.media_object_id
    else:
        if node.ref_type is not None:
            raise BadRequestError("该引用节点不支持视频画质增强")
        from_result_id = body.result_id if body.result_id is not None else node.current_result_id
        original = await db.get(DramaCanvasResult, from_result_id) if from_result_id is not None else None
        if (
            original is None
            or original.node_id != node.id
            or original.kind != "video"
            or original.status != "ready"
            or not original.media_object_id
        ):
            raise BadRequestError("所选视频结果未完成，无法进行画质增强")
        source_object_id = original.media_object_id

    obj = await videos.require_object(db, project_id, source_object_id, "video")
    if obj.size_bytes > MAX_VIDEO_UPLOAD_BYTES:
        raise BadRequestError(f"源视频超过 {MAX_VIDEO_UPLOAD_BYTES // (1024 * 1024)}MB，无法执行视频画质增强")

    ai_config_id: int | None = None
    if body.engine == "video_tool":
        # 严格按增强操作解析 video_tool 子槽位，绝不读取视频节点 settings.ai_config_id 或视频生成主槽位。
        if "ai_config_id" in body.model_fields_set and body.ai_config_id is not None:
            ai_config_id = body.ai_config_id
        else:
            ai_config_id = await canvas_models.resolve_canvas_model_id(
                db, canvas.id, actor_id, "video_tool", enhance_operation=body.operation
            )

    async with ffmpeg.temporary_directory(prefix="drama-enhance-probe-") as tmpdir:
        src_path = (await exports.download(db, [obj], tmpdir))[0]
        await db.rollback()
        meta = await ffmpeg.probe_video_metadata(src_path, settings=engine.ctx.settings)

    # 受理前硬性语义防呆：已达标源视频直接 400 拒绝，避免无效计费与假增强。
    if body.operation == "upscale":
        assert body.target_resolution is not None
        if resolution_meets_target(meta.width, meta.height, body.target_resolution):
            hint = "，请改选 4K 档位" if body.target_resolution == "1080p" else ""
            raise BadRequestError(
                f"源视频分辨率已达 {meta.width}×{meta.height}，无需再执行 {body.target_resolution.upper()} 超分{hint}",
                extra={"code": "video_already_at_target"},
            )
    else:
        if meta.fps >= ffmpeg.MAX_INTERPOLATE_SOURCE_FPS:
            raise BadRequestError(
                f"源视频帧率已达 {meta.fps:.1f}fps，无需再执行 60fps 插帧",
                extra={"code": "video_already_high_fps"},
            )
        if body.engine == "local_ffmpeg" and meta.duration_ms > ffmpeg.MAX_INTERPOLATE_DURATION_MS:
            raise BadRequestError(
                "本地 FFmpeg 插帧仅支持 60 秒以内的视频，更长视频请改用专有云端视频后处理模型",
                extra={"code": "video_duration_exceeded"},
            )

    # 云端 video_tool 锁外预检（权限/模型存在性/实例键/DNS，避免在锁内执行 DNS 查询）。
    if body.engine == "video_tool":
        ctx = engine.ctx
        preflight = await project_ai_config.preflight_project_model(
            ctx.sessionmaker,
            actor,
            project_id,
            "video_tool",
            config_id=ai_config_id,
            cipher=ctx.cipher,
            allow_private=ctx.settings.allow_private_ai_endpoints,
            for_task_admission=True,
        )
        if (
            body.expected_config_instance_key is not None
            and preflight.binding.config_instance_key != body.expected_config_instance_key
        ):
            raise ConflictError(
                "所选视频后处理模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"}
            )
        if not ctx.settings.allow_private_ai_endpoints:
            try:
                await ensure_endpoint_allowed(preflight.config.base_url)
            except AIEndpointError as exc:
                detail = (
                    "作者共享视频后处理模型接口不可用，请联系作者"
                    if preflight.binding.source == "owner"
                    else str(exc)
                )
                raise BadRequestError(detail) from None

    params = CanvasVideoEnhanceTaskParams(
        project_id=project_id,
        series_id=series_id,
        canvas_id=canvas_id,
        node_id=node_id,
        ai_config_id=ai_config_id,
        expected_config_instance_key=body.expected_config_instance_key,
        enhance=body,
        source_width=meta.width,
        source_height=meta.height,
        source_fps=meta.fps,
        source_duration_ms=meta.duration_ms,
    ).model_dump(mode="json")

    task_out = await task_service.create_task(db, engine, actor_id, KIND, params)

    task_row = await db.get(Task, task_out.id, populate_existing=True)
    payload = task_row.input if (task_row is not None and isinstance(task_row.input, dict)) else {}
    target_node_id = str(payload.get("target_node_id") or node_id)
    result_id = payload.get("result_id")

    updated_canvas = await canvas_svc.read_canvas(db, actor_id, canvas_id)
    target_node_out: CanvasNodeOut | None = next((n for n in updated_canvas.nodes if n.id == target_node_id), None)
    result_row = (
        await db.get(DramaCanvasResult, result_id, populate_existing=True)
        if isinstance(result_id, int)
        else None
    )
    if target_node_out is None or result_row is None:
        raise ConflictError("视频增强任务受理后未能读取目标节点，请刷新画布")

    return CanvasVideoEnhanceOut(
        canvas=updated_canvas,
        task=task_out,
        node=target_node_out,
        result=CanvasResultOut.model_validate(result_row),
    )

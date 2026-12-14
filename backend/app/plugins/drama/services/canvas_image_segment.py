"""画布图像工坊 SAM 智能选区（点击 / 框选）：零迁移能力探测与受控同步分割服务。

- 能力探测：不新增偏好表列，按「画布抠图子槽位 > 本人默认 > 其余通用协议配置」并发探测
  ``GET /v1/images/capabilities``，未显式声明 ``segment`` 一律隐藏入口；本人无任何 ``image_tool`` 配置且作品授权
  回退作者模型时探测作者默认配置并脱敏返回（零泄露作者配置名 / 模型名 / 地址 / ID）。
- 同步分割：沿用 ``collaboration_ai_guard.for_http`` 三层包装与外呼前 ``db.rollback()``，返回前复验权限、
  模型绑定与可见性戳；以独立 ``usage_kind="drama.canvas_segment"`` 记入 ``image_tool`` 按次用量账本。
"""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.endpoint_guard import AIEndpointError, ensure_endpoint_allowed
from app.ai.providers import ProviderFactory
from app.ai.providers.base import (
    AIProviderError,
    ImageCapabilityError,
    ImageInput,
    SegmentBoxPrompt,
    SegmentOptions,
    SegmentPointPrompt,
)
from app.ai.providers.image_tool import (
    GenericImageToolClient,
    SegmentDeclaredCapability,
    image_size,
    parse_segment_capability,
    validate_image_tool_capability,
    verify_segment_mask_output,
)
from app.ai.providers.image_tool.capabilities import GENERIC_PROVIDERS
from app.core.errors import AppError, BadRequestError, ConflictError
from app.core.security import SecretCipher
from app.models import AIConfig, Project
from app.plugins.drama.canvas_schemas import (
    CanvasImageSegmentCapabilitiesOut,
    CanvasImageSegmentModelOut,
    CanvasImageSegmentOut,
    CanvasImageSegmentRequest,
    CanvasSegmentPointPrompt,
)
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_models
from app.plugins.drama.services.canvas_image_edit import load_canvas_image_source
from app.services import ai_dispatch, collaboration_ai_guard, project_access, project_ai_config
from app.services import authorization_service as authz

USAGE_KIND = "drama.canvas_segment"
PROBE_TIMEOUT_SECONDS = 4.0
MAX_PROBED_CONFIGS = 8


@dataclass(frozen=True)
class _CandidateSnapshot:
    id: int
    name: str
    provider: str
    model: str
    instance_key: str
    is_default: bool
    base_url: str | None
    api_key_enc: str


async def _probe_candidate(
    candidate: _CandidateSnapshot,
    *,
    cipher: SecretCipher,
    allow_private: bool,
    request_timeout: float,
) -> SegmentDeclaredCapability:
    try:
        api_key = cipher.decrypt(candidate.api_key_enc)
        if not allow_private:
            await ensure_endpoint_allowed(candidate.base_url)
        client = GenericImageToolClient(
            api_key,
            candidate.base_url,
            request_timeout,
            allow_private=allow_private,
            provider=candidate.provider,
        )
        declared = await client.probe_capabilities()
        return parse_segment_capability(declared)
    except (AIProviderError, AIEndpointError, ValueError):
        return SegmentDeclaredCapability()


async def get_segment_capabilities(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
    *,
    cipher: SecretCipher,
    settings,
) -> CanvasImageSegmentCapabilitiesOut:
    """零成本探测当前画布可用的 SAM 智能选区能力；未显式声明 segment 时返回 available=False。"""
    series, canvas = await canvas_svc.get_canvas(db, actor_id, canvas_id, write=False)
    try:
        await project_access.require_project(db, actor_id, series.project_id, "ai.use")
    except AppError:
        await db.rollback()
        return CanvasImageSegmentCapabilitiesOut(available=False)

    own_rows = list(
        await db.scalars(
            select(AIConfig).where(AIConfig.user_id == actor_id, AIConfig.model_type == "image_tool")
        )
    )
    candidates: list[_CandidateSnapshot] = []
    using_owner = False

    if own_rows:
        generic_rows = [row for row in own_rows if row.provider in GENERIC_PROVIDERS]
        if not generic_rows:
            await db.rollback()
            return CanvasImageSegmentCapabilitiesOut(available=False)
        pref_remove_bg_id = await canvas_models.resolve_canvas_model_id(
            db, canvas.id, actor_id, "image_tool", edit_mode="remove_bg"
        )
        generic_rows.sort(
            key=lambda row: (
                0 if row.id == pref_remove_bg_id else 1,
                0 if row.is_default else 1,
                -row.id,
            )
        )
        for row in generic_rows[:MAX_PROBED_CONFIGS]:
            candidates.append(
                _CandidateSnapshot(
                    id=row.id,
                    name=row.name,
                    provider=row.provider,
                    model=row.model,
                    instance_key=row.instance_key,
                    is_default=row.is_default,
                    base_url=row.base_url,
                    api_key_enc=row.api_key_enc,
                )
            )
    else:
        _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id)
        if access.allow_owner_ai:
            project = await db.get(Project, series.project_id)
            if project is not None and project.user_id != actor_id:
                owner_row = await db.scalar(
                    select(AIConfig)
                    .where(AIConfig.user_id == project.user_id, AIConfig.model_type == "image_tool")
                    .order_by(AIConfig.is_default.desc(), AIConfig.id.desc())
                    .limit(1)
                )
                if owner_row is not None and owner_row.provider in GENERIC_PROVIDERS:
                    using_owner = True
                    candidates.append(
                        _CandidateSnapshot(
                            id=owner_row.id,
                            name=owner_row.name,
                            provider=owner_row.provider,
                            model=owner_row.model,
                            instance_key=owner_row.instance_key,
                            is_default=owner_row.is_default,
                            base_url=owner_row.base_url,
                            api_key_enc=owner_row.api_key_enc,
                        )
                    )

    # 释放请求事务后再发起并发 HTTP 探测，避免外呼期间持有数据库会话锁。
    await db.rollback()
    if not candidates:
        return CanvasImageSegmentCapabilitiesOut(available=False)

    probe_timeout = min(PROBE_TIMEOUT_SECONDS, float(settings.ai_request_timeout))
    results = await asyncio.gather(
        *(
            _probe_candidate(
                candidate,
                cipher=cipher,
                allow_private=settings.allow_private_ai_endpoints,
                request_timeout=probe_timeout,
            )
            for candidate in candidates
        )
    )

    if using_owner:
        cap = results[0]
        if not cap.available:
            return CanvasImageSegmentCapabilitiesOut(available=False)
        # 作者授权回退仅返回脱敏能力，绝不泄露作者配置 ID、名称、厂商、模型名或地址。
        return CanvasImageSegmentCapabilitiesOut(
            available=True,
            default_config_id=None,
            using_owner_default=True,
            prompts=list(cap.prompts),
            models=[],
        )

    models = [
        CanvasImageSegmentModelOut(
            id=candidate.id,
            name=candidate.name,
            provider=candidate.provider,
            model=candidate.model,
            instance_key=candidate.instance_key,
            prompts=list(cap.prompts),
            is_default=candidate.is_default,
        )
        for candidate, cap in zip(candidates, results, strict=True)
        if cap.available
    ]
    if not models:
        return CanvasImageSegmentCapabilitiesOut(available=False)
    return CanvasImageSegmentCapabilitiesOut(
        available=True,
        default_config_id=models[0].id,
        using_owner_default=False,
        prompts=list(models[0].prompts),
        models=models,
    )


def _to_segment_options(body: CanvasImageSegmentRequest) -> SegmentOptions:
    prompts = []
    for item in body.prompts:
        if isinstance(item, CanvasSegmentPointPrompt):
            prompts.append(SegmentPointPrompt(x=item.x, y=item.y, label=item.label))  # type: ignore[arg-type]
        else:
            prompts.append(SegmentBoxPrompt(x=item.x, y=item.y, w=item.w, h=item.h))
    try:
        return SegmentOptions(prompts=tuple(prompts), output="mask")
    except ImageCapabilityError as exc:
        raise BadRequestError(str(exc), extra={"code": "image_tool_capability"}) from None


async def _pick_default_segment_config_id(
    db: AsyncSession,
    canvas_id: int,
    actor_id: int,
) -> int | None:
    """未显式指定时优先本人支持通用协议的抠图子槽位或通用默认配置；全无本人配置则返回 None 走作者回退。"""
    own_rows = list(
        await db.scalars(
            select(AIConfig).where(AIConfig.user_id == actor_id, AIConfig.model_type == "image_tool")
        )
    )
    if not own_rows:
        return None
    generic_by_id = {row.id: row for row in own_rows if row.provider in GENERIC_PROVIDERS}
    if not generic_by_id:
        return None
    pref_id = await canvas_models.resolve_canvas_model_id(
        db, canvas_id, actor_id, "image_tool", edit_mode="remove_bg"
    )
    if pref_id in generic_by_id:
        return pref_id
    generic_rows = sorted(generic_by_id.values(), key=lambda row: (0 if row.is_default else 1, -row.id))
    return generic_rows[0].id


async def segment_node_image(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    body: CanvasImageSegmentRequest,
    *,
    cipher: SecretCipher,
    factory: ProviderFactory,
    settings,
) -> CanvasImageSegmentOut:
    """执行一次受控同步 SAM 智能选区分割，返回与源图同尺寸的单通道硬边蒙版 PNG Data URL。"""
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})

    series, canvas, src = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=True)
    if src.type != "image":
        raise BadRequestError("仅图片节点支持智能选区分割")
    await project_access.require_project(db, actor_id, series.project_id, "ai.use")

    _, _, src_bytes, src_mime = await load_canvas_image_source(db, series, src, body.result_id)
    try:
        src_w, src_h = await asyncio.to_thread(image_size, src_bytes)
    except ImageCapabilityError as exc:
        raise BadRequestError(str(exc)) from None
    segment_options = _to_segment_options(body)

    project_id = series.project_id
    chosen_config_id = body.ai_config_id
    if chosen_config_id is None:
        chosen_config_id = await _pick_default_segment_config_id(db, canvas.id, actor_id)

    binding = await project_ai_config.resolve_project_model(
        db,
        actor_id,
        project_id,
        "image_tool",
        cipher=cipher,
        config_id=chosen_config_id,
        allow_private=settings.allow_private_ai_endpoints,
        for_update=True,
    )
    if (
        body.expected_config_instance_key is not None
        and binding.config_instance_key != body.expected_config_instance_key
    ):
        raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})

    cfg_row = await db.get(AIConfig, binding.config_id)
    if cfg_row is None or cfg_row.model_type != "image_tool":
        raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
    validate_image_tool_capability(cfg_row.provider, cfg_row.model, "segment", width=src_w, height=src_h)

    stamp = await ai_dispatch.read_visibility_stamp(db, project_id)
    guard = collaboration_ai_guard.for_http(
        db, actor_id, binding, stamp, cipher=cipher, allow_private=settings.allow_private_ai_endpoints
    )
    maker = ai_dispatch.visibility_sessionmaker(db)
    # 释放事务与行锁，避免外呼期间阻塞同作品其他写操作。
    await db.rollback()

    try:
        bound = await guard.prepare_provider(
            maker, factory, request_timeout=settings.ai_request_timeout, usage_kind=USAGE_KIND
        )
        async with asyncio.timeout(settings.ai_request_timeout):
            raw_result = await bound.provider.segment_image(
                ImageInput(src_bytes, src_mime), bound.model, options=segment_options
            )
        mask_png, downscaled = await asyncio.to_thread(verify_segment_mask_output, raw_result, (src_w, src_h))
    except ai_dispatch.VisibilityPolicyError:
        raise
    except AppError:
        raise
    except ImageCapabilityError as exc:
        raise BadRequestError(str(exc), extra={"code": "image_tool_capability"}) from None
    except TimeoutError:
        raise BadRequestError("智能选区分割超时，请稍后重试") from None
    except AIProviderError as exc:
        raise BadRequestError(str(exc)) from None

    # 返回前重新核验原令牌、协作授权、模型身份与可见性戳，防止中途撤权后结果泄露。
    await project_access.require_project(
        db, actor_id, project_id, "ai.use", for_update=True, grant_identity=binding.grant_identity
    )
    await project_ai_config.revalidate_project_model(
        db, binding, cipher=cipher, allow_private=settings.allow_private_ai_endpoints, lock_config=True
    )
    await ai_dispatch.require_visibility_stamp(db, stamp)

    return CanvasImageSegmentOut(
        mask_data_url="data:image/png;base64," + base64.b64encode(mask_png).decode("ascii"),
        width=src_w,
        height=src_h,
        input_downscaled=downscaled,
        model_source=binding.source,
    )

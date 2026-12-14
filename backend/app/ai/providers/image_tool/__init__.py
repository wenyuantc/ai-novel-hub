"""图像后处理（model_type="image_tool"）：专有抠图与 AI 超分适配器、能力矩阵与受理期能力校验。"""

from app.ai.providers.base import AIProviderError, ImageCapabilityError, ImageToolCapabilities
from app.core.errors import BadRequestError

from .base import (
    MAX_DOWNLOAD_BYTES,
    MAX_OUTPUT_LONG_EDGE,
    MAX_RESULT_BYTES,
    ImageToolHttp,
    ImageToolPlan,
    encode_output_image,
    extract_binary_segment_mask,
    finalize_segment_mask,
    has_alpha,
    image_size,
    open_image,
    plan_image_tool,
    resize_lanczos,
    upscale_target_size,
    verify_segment_mask_output,
)
from .capabilities import (
    GENERIC_CAPABILITIES,
    STABILITY_UPSCALE_MODELS,
    SegmentDeclaredCapability,
    SegmentPromptKind,
    image_tool_capabilities,
    image_tool_plan,
    parse_segment_capability,
)
from .generic import GenericImageToolClient
from .self_hosted import SelfHostedImageToolProvider, generic_client
from .stability import StabilityImageToolProvider


def validate_image_tool_capability(
    provider: str,
    model: str,
    operation: str,
    *,
    width: int,
    height: int,
    scale: int | None = None,
    fidelity: float | None = None,
) -> ImageToolPlan:
    """受理阶段（源图尺寸已知）显式校验 厂商 × 模型 × 操作 × 倍率 × 保真度；不满足即 400 拒收，禁止静默丢参。

    返回的规划含目标尺寸、实际倍率（``effective_scale``）与是否需先缩小输入（``input_downscaled``）。
    """
    try:
        return image_tool_plan(
            provider, model, operation, width=width, height=height, scale=scale, fidelity=fidelity,
        )
    except AIProviderError as exc:
        raise BadRequestError(str(exc), extra={"code": "image_tool_capability"}) from None


__all__ = [
    "GENERIC_CAPABILITIES",
    "MAX_DOWNLOAD_BYTES",
    "MAX_OUTPUT_LONG_EDGE",
    "MAX_RESULT_BYTES",
    "STABILITY_UPSCALE_MODELS",
    "GenericImageToolClient",
    "ImageCapabilityError",
    "ImageToolCapabilities",
    "ImageToolHttp",
    "ImageToolPlan",
    "SegmentDeclaredCapability",
    "SegmentPromptKind",
    "SelfHostedImageToolProvider",
    "StabilityImageToolProvider",
    "encode_output_image",
    "extract_binary_segment_mask",
    "finalize_segment_mask",
    "generic_client",
    "has_alpha",
    "image_size",
    "image_tool_capabilities",
    "image_tool_plan",
    "open_image",
    "parse_segment_capability",
    "plan_image_tool",
    "resize_lanczos",
    "upscale_target_size",
    "validate_image_tool_capability",
    "verify_segment_mask_output",
]

"""图像后处理静态能力矩阵：受理阶段不探测网络，按厂商与模型名声明可用操作、倍率、保真度与尺寸规则。"""

from __future__ import annotations

from app.ai.providers.base import AIProviderError, ImageCapabilityError, ImageToolCapabilities
from app.ai.providers.image_tool.base import ImageToolPlan, plan_image_tool

GENERIC_PROVIDERS = frozenset({"openai_compat", "self_hosted_image"})
STABILITY_UPSCALE_MODELS = ("fast", "conservative", "creative")

# 通用协议 v1 默认能力（K3）：抠图可用、超分 2/4 倍、保真度可用；服务不支持时须返回 422，由平台报错。
GENERIC_CAPABILITIES = ImageToolCapabilities()

_STABILITY_REMOVE_BG = {
    "remove_bg_max_input_pixels": 4_194_304,
    "remove_bg_min_input_side": 64,
    "remove_bg_min_input_pixels": 4_096,
}
_STABILITY_MODELS: dict[str, ImageToolCapabilities] = {
    # 固定 4 倍、无强度旋钮；单边 ≤1536 且 ≤1MP，超出先等比缩小。
    "fast": ImageToolCapabilities(
        supports_fidelity=False, max_input_pixels=1_048_576, max_input_side=1536, min_input_side=32,
        min_input_pixels=1_024, native_scale=4, exact_output=False, **_STABILITY_REMOVE_BG,
    ),
    # 约 4MP 输出；输入 ≤9.4MP、宽高比 ≤2.5:1，超出拒收。
    "conservative": ImageToolCapabilities(
        max_input_pixels=9_437_184, oversize_input="reject", min_input_side=64, min_input_pixels=4_096,
        max_aspect_ratio=2.5, max_native_output_pixels=4_194_304, exact_output=False, **_STABILITY_REMOVE_BG,
    ),
    # 异步；输入 ≤1MP（超出先等比缩小）；输出尺寸文档未给出，按约 4MP 估算。
    "creative": ImageToolCapabilities(
        max_input_pixels=1_048_576, min_input_side=64, min_input_pixels=4_096,
        max_native_output_pixels=4_194_304, exact_output=False, **_STABILITY_REMOVE_BG,
    ),
}
# 未配置超分模型名的 Stability 配置仍可抠图（抠图忽略模型名）。
_STABILITY_REMOVE_BG_ONLY = ImageToolCapabilities(
    operations=("remove_bg",), supports_fidelity=False, exact_output=False, **_STABILITY_REMOVE_BG,
)


def stability_model(model: str) -> str | None:
    name = (model or "").strip().lower()
    return name if name in STABILITY_UPSCALE_MODELS else None


def image_tool_capabilities(provider: str, model: str) -> ImageToolCapabilities:
    if provider in GENERIC_PROVIDERS:
        return GENERIC_CAPABILITIES
    if provider == "stability":
        name = stability_model(model)
        return _STABILITY_MODELS[name] if name else _STABILITY_REMOVE_BG_ONLY
    raise AIProviderError("该厂商不支持图像后处理")


def image_tool_plan(
    provider: str,
    model: str,
    operation: str,
    *,
    width: int,
    height: int,
    scale: int | None = None,
    fidelity: float | None = None,
) -> ImageToolPlan:
    capabilities = image_tool_capabilities(provider, model)
    if provider == "stability" and operation == "upscale" and stability_model(model) is None:
        raise ImageCapabilityError("Stability AI 超分需将模型名设为 fast、conservative 或 creative")
    return plan_image_tool(capabilities, operation, width=width, height=height, scale=scale, fidelity=fidelity)

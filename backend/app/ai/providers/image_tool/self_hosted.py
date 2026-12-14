"""自托管图像后处理服务（rembg + BiRefNet、Real-ESRGAN 等的薄代理），走通用协议 v1；允许空密钥或 none。"""

from __future__ import annotations

from collections.abc import AsyncIterator

from app.ai.providers.base import (
    AIProviderError,
    ChatMessage,
    ImageInput,
    LLMProvider,
    ProcessedImage,
    RemoveBgOptions,
    SegmentOptions,
    ThinkingLevel,
    UpscaleOptions,
)
from app.ai.providers.image_tool.generic import GenericImageToolClient


def generic_client(provider: LLMProvider, provider_name: str) -> GenericImageToolClient:
    """由已绑定的 Provider 实例构造单次协议客户端；私网开关沿用 build_provider 写入的 follow_redirects。"""
    return GenericImageToolClient(
        provider.api_key, provider.base_url, provider.timeout,
        allow_private=provider.follow_redirects is True, provider=provider_name,
    )


class SelfHostedImageToolProvider(LLMProvider):
    """仅支持图像后处理；文本、图片生成等方法沿用基类的不支持错误。"""

    uses_dispatch_hooks = True
    reports_model_usage = True
    # 由 build_provider 按部署的私网开关覆盖；请求本身永不跟随重定向。
    follow_redirects = False

    def generate_stream(
        self, messages: list[ChatMessage], model: str, *, temperature: float | None = None,
        max_tokens: int | None = None, thinking: ThinkingLevel = "off",
    ) -> AsyncIterator[str]:
        async def _unsupported() -> AsyncIterator[str]:
            raise AIProviderError("自托管图像后处理配置仅支持抠图、超分与智能选区，不支持文本生成")
            yield  # pragma: no cover

        return _unsupported()

    async def remove_background(
        self, image: ImageInput, model: str, *, options: RemoveBgOptions | None = None,
    ) -> ProcessedImage:
        return await generic_client(self, "self_hosted_image").remove_background(image, model, options=options)

    async def upscale_image(self, image: ImageInput, model: str, *, options: UpscaleOptions) -> ProcessedImage:
        return await generic_client(self, "self_hosted_image").upscale_image(image, model, options=options)

    async def segment_image(self, image: ImageInput, model: str, *, options: SegmentOptions) -> ProcessedImage:
        return await generic_client(self, "self_hosted_image").segment_image(image, model, options=options)

from collections.abc import Callable

from app.ai.providers.anthropic import AnthropicProvider
from app.ai.providers.audio import ElevenLabsAudioProvider, MiniMaxAudioProvider
from app.ai.providers.base import (
    MAX_SEGMENT_PROMPTS,
    AIProviderError,
    AudioOptions,
    ChatMessage,
    GeneratedAudio,
    ImageToolCapabilities,
    LLMProvider,
    ModelInfo,
    ModelListUnsupportedError,
    MusicOptions,
    RemoveBgOptions,
    SegmentBoxPrompt,
    SegmentOptions,
    SegmentPointPrompt,
    SegmentPrompt,
    SfxOptions,
    ThinkingLevel,
    UpscaleOptions,
)
from app.ai.providers.gemini import GeminiProvider
from app.ai.providers.image_tool import SelfHostedImageToolProvider, StabilityImageToolProvider
from app.ai.providers.openai_compat import OpenAICompatProvider

_PROVIDERS: dict[str, type[LLMProvider]] = {
    "openai_compat": OpenAICompatProvider,
    "anthropic": AnthropicProvider,
    "gemini": GeminiProvider,
    "minimax": MiniMaxAudioProvider,
    "elevenlabs": ElevenLabsAudioProvider,
    "self_hosted_image": SelfHostedImageToolProvider,
    "stability": StabilityImageToolProvider,
}

# 工厂签名：(provider, api_key, base_url, timeout) -> LLMProvider；测试中可替换为 mock 工厂
ProviderFactory = Callable[[str, str, str | None, float], LLMProvider]


def create_provider(provider: str, api_key: str, base_url: str | None, timeout: float = 300.0) -> LLMProvider:
    cls = _PROVIDERS.get(provider)
    if cls is None:
        raise AIProviderError(f"不支持的模型提供方：{provider}")
    return cls(api_key=api_key, base_url=base_url, timeout=timeout)


__all__ = [
    "MAX_SEGMENT_PROMPTS",
    "AIProviderError",
    "AnthropicProvider",
    "AudioOptions",
    "ChatMessage",
    "ElevenLabsAudioProvider",
    "GeminiProvider",
    "GeneratedAudio",
    "ImageToolCapabilities",
    "LLMProvider",
    "MiniMaxAudioProvider",
    "ModelInfo",
    "ModelListUnsupportedError",
    "MusicOptions",
    "OpenAICompatProvider",
    "ProviderFactory",
    "RemoveBgOptions",
    "SegmentBoxPrompt",
    "SegmentOptions",
    "SegmentPointPrompt",
    "SegmentPrompt",
    "SelfHostedImageToolProvider",
    "SfxOptions",
    "StabilityImageToolProvider",
    "ThinkingLevel",
    "UpscaleOptions",
    "create_provider",
]

from app.ai.providers.base import AIProviderError

from .base import (
    LIP_SYNC_SYNC_MODES,
    MAX_LIP_SYNC_AUDIO_BYTES,
    MAX_LIP_SYNC_VIDEO_BYTES,
    LipSyncCapabilities,
    LipSyncFaceBox,
    LipSyncOptions,
    LipSyncPoll,
    LipSyncProvider,
    LipSyncRequest,
    LipSyncSyncMode,
    LipSyncTransientError,
    estimate_lip_sync_duration_seconds,
)
from .kling import KlingLipSyncProvider
from .openai_compat import OpenAICompatLipSyncProvider
from .self_hosted import SelfHostedLipSyncProvider
from .sync import SyncLipSyncProvider

_PROVIDERS: dict[str, type[LipSyncProvider]] = {
    "kling": KlingLipSyncProvider,
    "sync": SyncLipSyncProvider,
    "openai_compat": OpenAICompatLipSyncProvider,
    "self_hosted_lipsync": SelfHostedLipSyncProvider,
}


def lip_sync_provider_type(provider: str) -> type[LipSyncProvider]:
    try:
        return _PROVIDERS[provider]
    except KeyError as exc:
        raise AIProviderError("该厂商不支持对口型服务") from exc


def build_lip_sync_provider(
    provider: str,
    api_key: str,
    base_url: str | None = None,
    timeout: float = 120.0,
    *,
    allow_private: bool = False,
) -> LipSyncProvider:
    return lip_sync_provider_type(provider)(api_key, base_url, timeout, allow_private=allow_private)


__all__ = [
    "LIP_SYNC_SYNC_MODES",
    "MAX_LIP_SYNC_AUDIO_BYTES",
    "MAX_LIP_SYNC_VIDEO_BYTES",
    "KlingLipSyncProvider",
    "LipSyncCapabilities",
    "LipSyncFaceBox",
    "LipSyncOptions",
    "LipSyncPoll",
    "LipSyncProvider",
    "LipSyncRequest",
    "LipSyncSyncMode",
    "LipSyncTransientError",
    "OpenAICompatLipSyncProvider",
    "SelfHostedLipSyncProvider",
    "SyncLipSyncProvider",
    "build_lip_sync_provider",
    "estimate_lip_sync_duration_seconds",
    "lip_sync_provider_type",
]

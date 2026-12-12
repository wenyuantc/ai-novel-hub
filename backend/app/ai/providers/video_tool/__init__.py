"""视频后处理（model_type="video_tool"）适配器工厂与统一导出。"""

from __future__ import annotations

from app.ai.providers.base import AIProviderError
from app.ai.providers.video_tool.base import (
    VideoToolPoll,
    VideoToolProvider,
    VideoToolRequest,
    VideoToolTransientError,
    poll_video_tool_result,
    safe_video_tool_failure,
)
from app.ai.providers.video_tool.capabilities import (
    MAX_VIDEO_TOOL_DOWNLOAD_BYTES,
    MAX_VIDEO_TOOL_INPUT_BYTES,
    VIDEO_TOOL_INTERPOLATE_FPS,
    VIDEO_TOOL_OPERATIONS,
    VIDEO_TOOL_RESOLUTIONS,
    VideoToolCapabilities,
    VideoToolOperation,
    VideoToolResolution,
    VideoToolTransport,
    merge_declared_video_tool_capabilities,
    resolution_meets_target,
    resolution_thresholds,
    verify_enhanced_video_metrics,
    video_tool_capabilities,
)
from app.ai.providers.video_tool.generic import OpenAICompatVideoToolProvider
from app.ai.providers.video_tool.self_hosted import SelfHostedVideoToolProvider

_PROVIDERS: dict[str, type[VideoToolProvider]] = {
    "openai_compat": OpenAICompatVideoToolProvider,
    "self_hosted_video": SelfHostedVideoToolProvider,
}


def video_tool_provider_type(provider: str) -> type[VideoToolProvider]:
    cls = _PROVIDERS.get(provider)
    if cls is None:
        raise AIProviderError("不支持的视频后处理服务提供方")
    return cls


def build_video_tool_provider(
    provider: str,
    api_key: str,
    base_url: str | None,
    timeout: float,
    *,
    allow_private: bool,
) -> VideoToolProvider:
    return video_tool_provider_type(provider)(api_key, base_url, timeout, allow_private=allow_private)


__all__ = [
    "MAX_VIDEO_TOOL_DOWNLOAD_BYTES",
    "MAX_VIDEO_TOOL_INPUT_BYTES",
    "VIDEO_TOOL_INTERPOLATE_FPS",
    "VIDEO_TOOL_OPERATIONS",
    "VIDEO_TOOL_RESOLUTIONS",
    "OpenAICompatVideoToolProvider",
    "SelfHostedVideoToolProvider",
    "VideoToolCapabilities",
    "VideoToolOperation",
    "VideoToolPoll",
    "VideoToolProvider",
    "VideoToolRequest",
    "VideoToolResolution",
    "VideoToolTransientError",
    "VideoToolTransport",
    "build_video_tool_provider",
    "merge_declared_video_tool_capabilities",
    "poll_video_tool_result",
    "resolution_meets_target",
    "resolution_thresholds",
    "safe_video_tool_failure",
    "verify_enhanced_video_metrics",
    "video_tool_capabilities",
    "video_tool_provider_type",
]

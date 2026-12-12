"""自托管视频后处理服务适配器（Real-ESRGAN Video / RIFE / Topaz 薄代理，流式上传，允许空密钥）。"""

from __future__ import annotations

from app.ai.providers.video_tool.base import VideoToolProvider
from app.ai.providers.video_tool.capabilities import VideoToolCapabilities, video_tool_capabilities


class SelfHostedVideoToolProvider(VideoToolProvider):
    @staticmethod
    def _missing_base_url_message() -> str:
        return "请填写自托管视频后处理服务的 Base URL"

    @staticmethod
    def capabilities(model: str) -> VideoToolCapabilities:
        return video_tool_capabilities("self_hosted_video", model)

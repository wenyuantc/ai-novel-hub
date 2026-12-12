"""OpenAI 兼容视频后处理网关适配器（支持外链优先、无公网时自动回退流式上传）。"""

from __future__ import annotations

from app.ai.providers.video_tool.base import VideoToolProvider
from app.ai.providers.video_tool.capabilities import VideoToolCapabilities, video_tool_capabilities


class OpenAICompatVideoToolProvider(VideoToolProvider):
    @staticmethod
    def _missing_base_url_message() -> str:
        return "请填写兼容视频后处理接口的 Base URL"

    @staticmethod
    def capabilities(model: str) -> VideoToolCapabilities:
        return video_tool_capabilities("openai_compat", model)

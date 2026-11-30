"""MiniMax T2A v2 语音合成适配器，走标准 HTTPX dispatch hooks 与模型尝试计量。"""

from collections.abc import AsyncIterator
from contextlib import AsyncExitStack

from httpx import AsyncClient

from app.ai.providers.base import (
    AIProviderError,
    AudioOptions,
    ChatMessage,
    GeneratedAudio,
    LLMProvider,
    ThinkingLevel,
    describe_error,
)
from app.ai.providers.dispatch_hooks import current_dispatch_hooks, model_client_event_hooks
from app.ai.providers.usage import model_attempt

_DEFAULT_BASE = "https://api.minimax.io"
_DEFAULT_VOICE = "male-qn-qingse"
_MAX_AUDIO_BYTES = 50 * 1024 * 1024


class MiniMaxAudioProvider(LLMProvider):
    uses_dispatch_hooks = True
    reports_model_usage = True

    def generate_stream(
        self,
        messages: list[ChatMessage],
        model: str,
        *,
        temperature: float | None = None,
        max_tokens: int | None = None,
        thinking: ThinkingLevel = "off",
    ) -> AsyncIterator[str]:
        async def _unsupported() -> AsyncIterator[str]:
            raise AIProviderError("MiniMax 音频配置仅支持语音合成，不支持文本生成")
            yield  # pragma: no cover

        return _unsupported()

    async def synthesize_speech(
        self, text: str, model: str, *, options: AudioOptions | None = None
    ) -> GeneratedAudio:
        cleaned = text.strip()
        if not cleaned:
            raise AIProviderError("配音文本不能为空")
        opts = options or AudioOptions()
        fmt = "wav" if opts.response_format == "wav" else "mp3"
        mime = "audio/wav" if fmt == "wav" else "audio/mpeg"
        base = (self.base_url or _DEFAULT_BASE).rstrip("/")
        url = base if base.endswith("/t2a_v2") else f"{base}/v1/t2a_v2"
        voice_setting: dict = {"voice_id": (opts.voice or "").strip() or _DEFAULT_VOICE}
        if opts.speed is not None:
            voice_setting["speed"] = max(0.5, min(2.0, float(opts.speed)))
        if opts.emotion and opts.emotion.strip():
            voice_setting["emotion"] = opts.emotion.strip()
        payload = {
            "model": model,
            "text": cleaned,
            "stream": False,
            "voice_setting": voice_setting,
            "audio_setting": {
                "sample_rate": 32000,
                "bitrate": 128000,
                "format": fmt,
                "channel": 1,
            },
        }
        headers = {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"}
        try:
            async with AsyncExitStack() as stack:
                client = await stack.enter_async_context(
                    AsyncClient(
                        timeout=self.timeout,
                        follow_redirects=self.follow_redirects,
                        event_hooks=model_client_event_hooks(current_dispatch_hooks()),
                    )
                )
                async with model_attempt() as attempt:
                    resp = await attempt.invoke(client.post(url, json=payload, headers=headers))
                    attempt.mark_response()
                    if resp.status_code >= 400:
                        raise AIProviderError(f"MiniMax 语音合成失败（HTTP {resp.status_code}）")
                    body = resp.json()
                    base_resp = body.get("base_resp") if isinstance(body, dict) else None
                    if isinstance(base_resp, dict) and base_resp.get("status_code") not in (None, 0):
                        msg = str(base_resp.get("status_msg") or "接口返回错误")
                        raise AIProviderError(f"MiniMax 语音合成失败：{msg}")
                    data_node = body.get("data") if isinstance(body, dict) else None
                    hex_audio = data_node.get("audio") if isinstance(data_node, dict) else None
                    if not isinstance(hex_audio, str) or not hex_audio.strip():
                        raise AIProviderError("MiniMax 语音合成未返回音频数据")
                    try:
                        raw = bytes.fromhex(hex_audio.strip())
                    except ValueError as exc:
                        raise AIProviderError("MiniMax 返回的音频编码无效") from exc
                    if not raw or len(raw) > _MAX_AUDIO_BYTES:
                        raise AIProviderError("生成的音频大小异常")
                    return GeneratedAudio(data=raw, mime_type=mime)
        except AIProviderError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc

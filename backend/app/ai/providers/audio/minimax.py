"""MiniMax 音频适配器：T2A v2 语音合成 + Music Generation 背景配乐，统一走流式限额与计量。"""

import json
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack

from httpx import AsyncClient

from app.ai.providers.audio.duration import normalize_duration_ms, probe_audio_bytes_duration_ms
from app.ai.providers.audio.payload import build_audio_payload_text
from app.ai.providers.audio.stream_io import (
    MAX_HEX_JSON_BYTES,
    decode_hex_audio,
    read_stream_limited,
    validate_audio_bytes,
)
from app.ai.providers.base import (
    AIProviderError,
    AudioOptions,
    ChatMessage,
    GeneratedAudio,
    LLMProvider,
    MusicOptions,
    SfxOptions,
    ThinkingLevel,
    describe_error,
)
from app.ai.providers.dispatch_hooks import model_client_event_hooks
from app.ai.providers.usage import model_attempt

_DEFAULT_BASE = "https://api.minimax.io"
_DEFAULT_VOICE = "male-qn-qingse"


def _endpoint(base_url: str | None, suffix: str) -> str:
    base = (base_url or _DEFAULT_BASE).rstrip("/")
    if base.endswith(suffix):
        return base
    if base.endswith("/v1"):
        return f"{base}{suffix}"
    return f"{base}/v1{suffix}"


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
            raise AIProviderError("MiniMax 音频配置仅支持语音合成与背景配乐，不支持文本生成")
            yield  # pragma: no cover

        return _unsupported()

    async def _post_hex_audio(
        self,
        *,
        url: str,
        payload: dict,
        billing_chars: int,
        expected_format: str,
        duration_key: str,
        error_prefix: str,
    ) -> GeneratedAudio:
        headers = {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"}
        try:
            async with AsyncExitStack() as stack:
                client = await stack.enter_async_context(
                    AsyncClient(
                        timeout=self.timeout,
                        follow_redirects=self.follow_redirects,
                        event_hooks=model_client_event_hooks(),
                    )
                )
                async with model_attempt() as attempt:
                    attempt.set_usage(audio_chars=billing_chars)
                    async with AsyncExitStack() as stream_stack:
                        resp = await attempt.invoke(
                            stream_stack.enter_async_context(
                                client.stream("POST", url, json=payload, headers=headers)
                            )
                        )
                        attempt.mark_response()
                        if resp.is_redirect:
                            raise AIProviderError(f"{error_prefix}接口发生重定向，请检查接口地址后重试")
                        if resp.status_code >= 400:
                            raise AIProviderError(f"{error_prefix}失败（HTTP {resp.status_code}）")
                        raw_body = await read_stream_limited(
                            resp, max_bytes=MAX_HEX_JSON_BYTES, label=f"{error_prefix}响应"
                        )
                    try:
                        body = json.loads(raw_body)
                    except ValueError as exc:
                        raise AIProviderError(f"{error_prefix}返回非 JSON 响应") from exc
                    if not isinstance(body, dict):
                        raise AIProviderError(f"{error_prefix}响应格式无效")
                    base_resp = body.get("base_resp")
                    if isinstance(base_resp, dict) and base_resp.get("status_code") not in (None, 0):
                        msg = str(base_resp.get("status_msg") or "接口返回错误")
                        raise AIProviderError(f"{error_prefix}失败：{msg}")
                    data_node = body.get("data")
                    hex_audio = data_node.get("audio") if isinstance(data_node, dict) else None
                    if not isinstance(hex_audio, str) or not hex_audio.strip():
                        raise AIProviderError(f"{error_prefix}未返回音频数据")
                    raw = decode_hex_audio(hex_audio)
                    mime = validate_audio_bytes(
                        raw, expected_format="wav" if expected_format == "wav" else "mp3"
                    )
                    extra_info = body.get("extra_info")
                    reported_ms = (
                        normalize_duration_ms(extra_info.get(duration_key))
                        if isinstance(extra_info, dict)
                        else None
                    )
                    duration_ms = reported_ms or await probe_audio_bytes_duration_ms(raw, mime)
                    attempt.set_usage(audio_duration_ms=duration_ms, audio_calls=1)
                    return GeneratedAudio(data=raw, mime_type=mime, duration_ms=duration_ms)
        except AIProviderError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc

    async def synthesize_speech(
        self, text: str, model: str, *, options: AudioOptions | None = None
    ) -> GeneratedAudio:
        cleaned, _, chars = build_audio_payload_text("tts", text)
        opts = options or AudioOptions()
        fmt = "wav" if opts.response_format == "wav" else "mp3"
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
        return await self._post_hex_audio(
            url=_endpoint(self.base_url, "/t2a_v2"),
            payload=payload,
            billing_chars=chars,
            expected_format=fmt,
            duration_key="audio_length",
            error_prefix="MiniMax 语音合成",
        )

    async def generate_music(
        self, prompt: str, model: str, *, options: MusicOptions | None = None
    ) -> GeneratedAudio:
        opts = options or MusicOptions()
        effective_prompt, effective_lyrics, chars = build_audio_payload_text(
            "bgm",
            prompt,
            style_tags=opts.style_tags,
            lyrics=opts.lyrics,
            duration_seconds=opts.duration_seconds,
            instrumental=opts.instrumental,
        )
        fmt = "wav" if opts.response_format == "wav" else "mp3"
        payload: dict = {
            "model": model,
            "prompt": effective_prompt,
            "is_instrumental": bool(opts.instrumental),
            "output_format": "hex",
            "audio_setting": {
                "sample_rate": 44100,
                "bitrate": 256000,
                "format": fmt,
            },
        }
        if not opts.instrumental:
            if effective_lyrics:
                payload["lyrics"] = effective_lyrics
            else:
                payload["lyrics_optimizer"] = True
        return await self._post_hex_audio(
            url=_endpoint(self.base_url, "/music_generation"),
            payload=payload,
            billing_chars=chars,
            expected_format=fmt,
            duration_key="music_duration",
            error_prefix="MiniMax 背景配乐生成",
        )

    async def generate_sfx(
        self, prompt: str, model: str, *, options: SfxOptions | None = None
    ) -> GeneratedAudio:
        raise AIProviderError("MiniMax 音频接口暂不支持环境音效生成，请换用 ElevenLabs 或 OpenAI 兼容音频模型")

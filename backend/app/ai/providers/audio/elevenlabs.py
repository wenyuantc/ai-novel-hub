"""ElevenLabs 音频适配器：TTS / Music / Sound Effects / Models，统一流式限额、格式映射与计量。"""

import json
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from urllib.parse import quote

from httpx import AsyncClient

from app.ai.providers.audio.duration import probe_audio_bytes_duration_ms
from app.ai.providers.audio.payload import build_audio_payload_text
from app.ai.providers.audio.stream_io import (
    MAX_AUDIO_BYTES,
    read_stream_limited,
    validate_audio_bytes,
    wrap_pcm_as_wav,
)
from app.ai.providers.base import (
    AIProviderError,
    AudioOptions,
    ChatMessage,
    GeneratedAudio,
    LLMProvider,
    ModelInfo,
    MusicOptions,
    SfxOptions,
    ThinkingLevel,
    describe_error,
)
from app.ai.providers.dispatch_hooks import model_client_event_hooks
from app.ai.providers.usage import model_attempt

_DEFAULT_BASE = "https://api.elevenlabs.io"
_DEFAULT_VOICE = "21m00Tcm4TlvDq8ikWAM"
_MAX_MODELS_JSON_BYTES = 4 * 1024 * 1024


def _endpoint(base_url: str | None, suffix: str) -> str:
    base = (base_url or _DEFAULT_BASE).rstrip("/")
    if base.endswith("/v1"):
        return f"{base}{suffix}"
    return f"{base}/v1{suffix}"


def _extract_error_detail(raw_body: bytes) -> str | None:
    if not raw_body:
        return None
    try:
        parsed = json.loads(raw_body[:4096])
    except ValueError:
        return None
    if isinstance(parsed, dict):
        detail = parsed.get("detail")
        if isinstance(detail, dict):
            msg = detail.get("message") or detail.get("status")
            if isinstance(msg, str) and msg.strip():
                return msg.strip()
        elif isinstance(detail, str) and detail.strip():
            return detail.strip()
        msg = parsed.get("message") or parsed.get("error")
        if isinstance(msg, str) and msg.strip():
            return msg.strip()
    return None


class ElevenLabsAudioProvider(LLMProvider):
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
            raise AIProviderError("ElevenLabs 音频配置仅支持语音、配乐与音效生成，不支持文本生成")
            yield  # pragma: no cover

        return _unsupported()

    async def _post_audio(
        self,
        *,
        url: str,
        payload: dict,
        billing_chars: int,
        response_format: str,
        error_prefix: str,
    ) -> GeneratedAudio:
        want_wav = response_format == "wav"
        output_format = "pcm_44100" if want_wav else "mp3_44100_128"
        headers = {"xi-api-key": self.api_key, "Content-Type": "application/json"}
        # PCM 封装 WAV 需额外 44 字节 RIFF 头，预留空间防止成品越界
        read_limit = MAX_AUDIO_BYTES - 44 if want_wav else MAX_AUDIO_BYTES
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
                                client.stream(
                                    "POST",
                                    url,
                                    params={"output_format": output_format},
                                    json=payload,
                                    headers=headers,
                                )
                            )
                        )
                        attempt.mark_response()
                        if resp.is_redirect:
                            raise AIProviderError(f"{error_prefix}接口发生重定向，请检查接口地址后重试")
                        if resp.status_code >= 400:
                            err_body = await read_stream_limited(
                                resp, max_bytes=64 * 1024, label=f"{error_prefix}错误响应"
                            )
                            detail = _extract_error_detail(err_body)
                            suffix = f"：{detail}" if detail else f"（HTTP {resp.status_code}）"
                            raise AIProviderError(f"{error_prefix}失败{suffix}")
                        content_type = resp.headers.get("content-type", "")
                        raw = await read_stream_limited(
                            resp, max_bytes=read_limit, label=f"{error_prefix}响应"
                        )
                    if not raw:
                        raise AIProviderError(f"{error_prefix}未返回音频数据")
                    if want_wav:
                        # 拒绝文本/HTML/JSON 错误页被伪装成 PCM 封装
                        head = raw[:32].lstrip()
                        if head.startswith((b"{", b"[", b"<")):
                            raise AIProviderError(f"{error_prefix}未返回有效的 PCM/WAV 音频数据")
                        if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
                            wav_bytes = raw
                        else:
                            if len(raw) % 2 != 0:
                                raise AIProviderError(f"{error_prefix}返回的 16-bit PCM 数据长度无效")
                            wav_bytes = wrap_pcm_as_wav(raw, sample_rate=44100, channels=1, sample_width=2)
                        mime = validate_audio_bytes(wav_bytes, expected_format="wav", content_type=content_type)
                        data = wav_bytes
                    else:
                        mime = validate_audio_bytes(raw, expected_format="mp3", content_type=content_type)
                        data = raw
                    duration_ms = await probe_audio_bytes_duration_ms(data, mime)
                    attempt.set_usage(audio_duration_ms=duration_ms, audio_calls=1)
                    return GeneratedAudio(data=data, mime_type=mime, duration_ms=duration_ms)
        except AIProviderError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc

    async def synthesize_speech(
        self, text: str, model: str, *, options: AudioOptions | None = None
    ) -> GeneratedAudio:
        cleaned, _, chars = build_audio_payload_text("tts", text)
        opts = options or AudioOptions()
        voice_id = quote((opts.voice or "").strip() or _DEFAULT_VOICE, safe="")
        payload: dict = {"text": cleaned, "model_id": model}
        if opts.speed is not None:
            payload["voice_settings"] = {"speed": max(0.7, min(1.2, float(opts.speed)))}
        return await self._post_audio(
            url=_endpoint(self.base_url, f"/text-to-speech/{voice_id}"),
            payload=payload,
            billing_chars=chars,
            response_format=opts.response_format,
            error_prefix="ElevenLabs 语音合成",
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
        final_prompt = effective_prompt
        if effective_lyrics:
            final_prompt = f"{effective_prompt}\n歌词：{effective_lyrics}" if effective_prompt else effective_lyrics
        payload: dict = {
            "prompt": final_prompt,
            "model_id": model,
            "force_instrumental": bool(opts.instrumental),
        }
        if opts.duration_seconds is not None:
            payload["music_length_ms"] = max(3000, min(600_000, round(opts.duration_seconds * 1000)))
        return await self._post_audio(
            url=_endpoint(self.base_url, "/music"),
            payload=payload,
            billing_chars=chars,
            response_format=opts.response_format,
            error_prefix="ElevenLabs 背景配乐生成",
        )

    async def generate_sfx(
        self, prompt: str, model: str, *, options: SfxOptions | None = None
    ) -> GeneratedAudio:
        opts = options or SfxOptions()
        effective_prompt, _, chars = build_audio_payload_text(
            "sfx",
            prompt,
            style_tags=opts.style_tags,
            duration_seconds=opts.duration_seconds,
        )
        payload: dict = {
            "text": effective_prompt,
            "model_id": model,
            "loop": bool(opts.loop),
        }
        if opts.duration_seconds is not None:
            payload["duration_seconds"] = max(0.5, min(30.0, float(opts.duration_seconds)))
        if opts.prompt_influence is not None:
            payload["prompt_influence"] = max(0.0, min(1.0, float(opts.prompt_influence)))
        return await self._post_audio(
            url=_endpoint(self.base_url, "/sound-generation"),
            payload=payload,
            billing_chars=chars,
            response_format=opts.response_format,
            error_prefix="ElevenLabs 环境音效生成",
        )

    async def list_models(self) -> list[ModelInfo]:
        """GET {base}/v1/models 拉取 ElevenLabs 模型目录（零扣费，不写入模型用量）。"""
        url = _endpoint(self.base_url, "/models")
        headers = {"xi-api-key": self.api_key}
        try:
            async with AsyncClient(
                timeout=self.timeout,
                follow_redirects=self.follow_redirects,
                event_hooks=model_client_event_hooks(),
            ) as client:
                async with client.stream("GET", url, headers=headers) as resp:
                    if resp.is_redirect:
                        raise AIProviderError("ElevenLabs 模型列表接口发生重定向，请检查接口地址后重试")
                    if resp.status_code >= 400:
                        err_body = await read_stream_limited(
                            resp, max_bytes=64 * 1024, label="ElevenLabs 模型列表错误响应"
                        )
                        detail = _extract_error_detail(err_body)
                        suffix = f"：{detail}" if detail else f"（HTTP {resp.status_code}）"
                        raise AIProviderError(f"ElevenLabs 获取模型列表失败{suffix}")
                    raw_body = await read_stream_limited(
                        resp, max_bytes=_MAX_MODELS_JSON_BYTES, label="ElevenLabs 模型列表响应"
                    )
            try:
                parsed = json.loads(raw_body)
            except ValueError as exc:
                raise AIProviderError("ElevenLabs 模型列表返回非 JSON 响应") from exc
            items = parsed if isinstance(parsed, list) else (
                parsed.get("models") if isinstance(parsed, dict) and isinstance(parsed.get("models"), list) else None
            )
            if items is None:
                raise AIProviderError("ElevenLabs 模型列表响应格式无效")
            models: list[ModelInfo] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                model_id = item.get("model_id") or item.get("id")
                if isinstance(model_id, str) and model_id.strip():
                    name = item.get("name")
                    clean_name = name.strip() if isinstance(name, str) and name.strip() else None
                    models.append(ModelInfo(id=model_id.strip(), name=clean_name))
            return models
        except AIProviderError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc

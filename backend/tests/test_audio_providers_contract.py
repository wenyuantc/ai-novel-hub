"""音频供应商真实 HTTP 契约测试：MiniMax / ElevenLabs / OpenAI-Compat、流式防 OOM、白名单与零高成本测试策略。"""

import base64
import io
import json
import math
import struct
import time
import wave
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import httpx2
import openai
import pytest

from app.ai.providers import create_provider
from app.ai.providers.audio.duration import (
    normalize_duration_ms,
    parse_mp3_duration_ms,
    parse_wav_duration_ms,
)
from app.ai.providers.audio.elevenlabs import ElevenLabsAudioProvider
from app.ai.providers.audio.minimax import MiniMaxAudioProvider
from app.ai.providers.audio.stream_io import (
    decode_base64_audio,
    decode_hex_audio,
    read_stream_limited,
    wrap_pcm_as_wav,
)
from app.ai.providers.base import (
    AIProviderError,
    AudioOptions,
    ModelListUnsupportedError,
    MusicOptions,
    SfxOptions,
)
from app.ai.providers.dispatch_hooks import DispatchHooks, use_dispatch_hooks
from app.ai.providers.openai_compat import OpenAICompatProvider
from app.ai.providers.usage import ModelUsage, observe_model_usage
from app.services import ai_config_service, ai_dispatch, collaboration_ai_guard


class _RecorderObserver:
    def __init__(self) -> None:
        self.snapshots: list[ModelUsage] = []

    async def begin(self, attempt_id: str, started_at) -> None:
        return None

    async def finish(self, snapshot: ModelUsage) -> None:
        self.snapshots.append(snapshot)


def _make_wav_bytes(duration_sec: float = 0.5, sample_rate: int = 8000) -> bytes:
    nframes = int(duration_sec * sample_rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        frames = bytearray()
        for i in range(nframes):
            amp = int(10000 * math.sin(2.0 * math.pi * 440.0 * i / sample_rate))
            frames.extend(struct.pack("<h", amp))
        wav.writeframes(bytes(frames))
    return buf.getvalue()


def _make_mp3_frames(num_frames: int = 20) -> bytes:
    """构造标准 MPEG1 Layer III 128kbps 44.1kHz 恒定比特率 MP3 字节流。"""
    # Sync=0xFFE, MPEG1(11), LayerIII(01), no-CRC(1) => 0xFF 0xFB
    # Bitrate 128kbps (idx=9 -> 0b1001), SR 44100 (idx=0 -> 0b00), padding=0, private=0 => 0x90
    # Mono (0b11), rest 0 => 0xC0
    frame_header = bytes([0xFF, 0xFB, 0x90, 0xC0])
    # frame_len = 144 * 128000 // 44100 = 417 bytes
    frame = frame_header + b"\x00" * (417 - 4)
    return frame * num_frames


def _patch_async_client(monkeypatch, module, handler):
    real_async_client = httpx.AsyncClient

    def _factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(module, "AsyncClient", _factory)


def _patch_openai_sdk_client(monkeypatch, module, handler):
    real_sdk_client = openai.DefaultAsyncHttpxClient

    def _sdk_handler(req: httpx2.Request) -> httpx2.Response:
        bridged = httpx.Request(req.method, str(req.url), headers=dict(req.headers), content=req.content)
        res = handler(bridged)
        return httpx2.Response(res.status_code, headers=dict(res.headers), content=res.content)

    def _factory(*args, **kwargs):
        kwargs["transport"] = httpx2.MockTransport(_sdk_handler)
        return real_sdk_client(*args, **kwargs)

    monkeypatch.setattr(module, "DefaultAsyncHttpxClient", _factory)


async def test_minimax_tts_music_sfx_hooks_and_no_truncation(monkeypatch):
    from app.ai.providers.audio import minimax as minimax_mod

    wav = _make_wav_bytes(1.2)
    requests_seen: list[tuple[str, dict]] = []
    hook_events: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        requests_seen.append((str(req.url), body))
        if req.url.path.endswith("/t2a_v2"):
            assert req.headers["authorization"] == "Bearer mm-key"
            return httpx.Response(
                200,
                json={
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                    "data": {"audio": wav.hex()},
                    "extra_info": {"audio_length": 1250},
                },
            )
        if req.url.path.endswith("/music_generation"):
            return httpx.Response(
                200,
                json={
                    "base_resp": {"status_code": 0, "status_msg": "success"},
                    "data": {"audio": wav.hex()},
                    "extra_info": {"music_duration": 15000},
                },
            )
        return httpx.Response(404, json={"error": "not found"})

    _patch_async_client(monkeypatch, minimax_mod, handler)
    provider = MiniMaxAudioProvider(api_key="mm-key", base_url="https://minimax.test")

    @asynccontextmanager
    async def acquire_lease():
        hook_events.append("enter")
        try:
            yield
        finally:
            hook_events.append("exit")

    hooks = DispatchHooks(acquire=acquire_lease)
    observer = _RecorderObserver()

    long_text = "夜雨微凉，" * 600  # 3000 chars (> legacy 2000 truncation bug)
    try:
        with use_dispatch_hooks(hooks), observe_model_usage(observer):
            tts_res = await provider.synthesize_speech(
                long_text,
                "speech-02-hd",
                options=AudioOptions(voice="female-shaonv", speed=1.1, emotion="happy", response_format="wav"),
            )
            bgm_res = await provider.generate_music(
                "古风悬疑弦乐",
                "music-2.5",
                options=MusicOptions(
                    duration_seconds=15,
                    instrumental=True,
                    style_tags=("古风", "弦乐"),
                    response_format="wav",
                ),
            )
    finally:
        await hooks.aclose()

    observed = observer.snapshots
    assert hook_events == ["enter", "exit", "enter", "exit"]
    assert requests_seen[0][0] == "https://minimax.test/v1/t2a_v2"
    assert requests_seen[0][1]["text"] == long_text
    assert len(requests_seen[0][1]["text"]) == len(long_text)
    assert tts_res.mime_type == "audio/wav"
    assert tts_res.duration_ms == 1250
    assert observed[0].audio_chars == len(long_text)
    assert observed[0].audio_duration_ms == 1250
    assert observed[0].audio_calls == 1

    assert requests_seen[1][0] == "https://minimax.test/v1/music_generation"
    assert requests_seen[1][1]["is_instrumental"] is True
    assert requests_seen[1][1]["output_format"] == "hex"
    assert bgm_res.duration_ms == 15000
    assert observed[1].audio_duration_ms == 15000
    assert observed[1].audio_calls == 1

    with pytest.raises(AIProviderError, match="不支持环境音效"):
        await provider.generate_sfx("雨夜脚步声", "music-2.5", options=SfxOptions(duration_seconds=3))


async def test_minimax_blocks_redirects(monkeypatch):
    from app.ai.providers.audio import minimax as minimax_mod

    _patch_async_client(
        monkeypatch,
        minimax_mod,
        lambda req: httpx.Response(302, headers={"location": "https://evil.internal/steal"}),
    )
    provider = MiniMaxAudioProvider(api_key="mm-key", base_url="https://minimax.test")
    provider.follow_redirects = False
    with pytest.raises(AIProviderError, match="重定向"):
        await provider.synthesize_speech("测试", "speech-02-hd")


async def test_elevenlabs_tts_music_sfx_pcm_wrap_models_and_html_reject(monkeypatch):
    from app.ai.providers.audio import elevenlabs as el_mod

    mp3 = _make_mp3_frames(20)
    # 1 秒 44.1kHz 16-bit mono PCM (88200 bytes)
    raw_pcm = b"\x00\x01" * 44100
    seen: list[tuple[str, str, dict | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.headers["xi-api-key"] == "el-secret"
        payload = json.loads(req.content.decode("utf-8")) if req.content else None
        seen.append((req.method, str(req.url), payload))
        if req.url.path == "/v1/models":
            return httpx.Response(
                200,
                json=[{"model_id": "eleven_multilingual_v2", "name": "Multilingual v2"}],
            )
        if req.url.path.startswith("/v1/text-to-speech/"):
            if req.url.params.get("output_format") == "pcm_44100":
                return httpx.Response(200, content=raw_pcm, headers={"content-type": "audio/pcm"})
            return httpx.Response(200, content=mp3, headers={"content-type": "audio/mpeg"})
        if req.url.path == "/v1/music":
            return httpx.Response(200, content=mp3, headers={"content-type": "audio/mpeg"})
        if req.url.path == "/v1/sound-generation":
            if payload and payload.get("text") == "html-error-page":
                return httpx.Response(
                    200,
                    content=b"<html><body>bad gateway</body></html>",
                    headers={"content-type": "text/html"},
                )
            return httpx.Response(200, content=mp3, headers={"content-type": "audio/mpeg"})
        return httpx.Response(404)

    _patch_async_client(monkeypatch, el_mod, handler)
    provider = ElevenLabsAudioProvider(api_key="el-secret", base_url="https://api.elevenlabs.test")

    models = await provider.list_models()
    assert len(models) == 1 and models[0]["id"] == "eleven_multilingual_v2"

    observer = _RecorderObserver()
    with observe_model_usage(observer):
        wav_tts = await provider.synthesize_speech(
            "你好世界",
            "eleven_multilingual_v2",
            options=AudioOptions(voice="voice-abc", speed=1.0, response_format="wav"),
        )
        bgm = await provider.generate_music(
            "古风弦乐",
            "music_v1",
            options=MusicOptions(duration_seconds=15, instrumental=True, style_tags=("古风",)),
        )
        sfx = await provider.generate_sfx(
            "雷鸣雨声",
            "sound_v1",
            options=SfxOptions(duration_seconds=4.5, prompt_influence=0.7, loop=True),
        )
    observed = observer.snapshots

    assert wav_tts.mime_type == "audio/wav"
    assert wav_tts.data[:4] == b"RIFF" and wav_tts.data[8:12] == b"WAVE"
    assert wav_tts.duration_ms == 1000
    assert observed[0].audio_chars == 4 and observed[0].audio_duration_ms == 1000 and observed[0].audio_calls == 1

    music_req = [item for item in seen if "/v1/music" in item[1]][0]
    assert "output_format=mp3_44100_128" in music_req[1]
    assert music_req[2]["music_length_ms"] == 15000
    assert music_req[2]["force_instrumental"] is True
    assert bgm.mime_type == "audio/mpeg"
    assert bgm.duration_ms and bgm.duration_ms > 400

    sfx_req = [item for item in seen if "/v1/sound-generation" in item[1]][0]
    assert sfx_req[2]["duration_seconds"] == 4.5
    assert sfx_req[2]["prompt_influence"] == 0.7
    assert sfx_req[2]["loop"] is True
    assert sfx.mime_type == "audio/mpeg"

    # HTML 响应不得被伪装封装为 PCM/WAV
    with pytest.raises(AIProviderError, match="无效|有效"):
        await provider.generate_sfx(
            "html-error-page",
            "sound_v1",
            options=SfxOptions(response_format="wav"),
        )


async def test_elevenlabs_trusted_whitelists_and_revocation_blocks_before_send(monkeypatch):
    from app.ai.providers.audio import elevenlabs as el_mod

    el_provider = create_provider("elevenlabs", api_key="el-key", base_url="https://api.elevenlabs.test")
    assert isinstance(el_provider, ElevenLabsAudioProvider)
    assert collaboration_ai_guard._PROVIDER_TYPES["elevenlabs"] is ElevenLabsAudioProvider
    assert ai_dispatch._chapter_provider_allowed(create_provider, "elevenlabs", el_provider) is True

    http_calls = 0

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal http_calls
        http_calls += 1
        return httpx.Response(200, content=_make_mp3_frames(10))

    _patch_async_client(monkeypatch, el_mod, handler)

    @asynccontextmanager
    async def revoked_acquire():
        raise AIProviderError("协作者 AI 授权已撤销，已阻止本次请求发送")
        yield  # pragma: no cover

    hooks = DispatchHooks(acquire=revoked_acquire)
    observer = _RecorderObserver()
    try:
        with use_dispatch_hooks(hooks), observe_model_usage(observer):
            with pytest.raises(AIProviderError, match="授权已撤销"):
                await el_provider.generate_music("测试", "music_v1", options=MusicOptions(duration_seconds=10))
    finally:
        await hooks.aclose()

    assert http_calls == 0
    assert observer.snapshots and observer.snapshots[0].sent is False


async def test_openai_compat_audio_endpoints_binary_and_json_formats(monkeypatch):
    from app.ai.providers import openai_compat as oa_mod

    mp3 = _make_mp3_frames(15)
    wav = _make_wav_bytes(0.8)
    paths: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        paths.append(req.url.path)
        body = json.loads(req.content.decode("utf-8"))
        if req.url.path.endswith("/audio/speech"):
            return httpx.Response(200, content=mp3, headers={"content-type": "audio/mpeg"})
        if req.url.path.endswith("/audio/music"):
            if body.get("prompt", "").startswith("hex"):
                return httpx.Response(200, json={"data": {"audio": wav.hex()}, "duration_ms": 800})
            if body.get("prompt", "").startswith("b64"):
                return httpx.Response(
                    200,
                    json={"audio_base64": base64.b64encode(wav).decode("ascii")},
                )
            return httpx.Response(200, content=mp3, headers={"content-type": "audio/mpeg"})
        if req.url.path.endswith("/audio/sound-effects"):
            return httpx.Response(200, content=wav, headers={"content-type": "audio/wav"})
        return httpx.Response(404)

    _patch_async_client(monkeypatch, oa_mod, handler)
    provider = OpenAICompatProvider(api_key="oa-key", base_url="https://oa.test/v1")

    tts = await provider.synthesize_speech("配音文本", "tts-1")
    bgm_bin = await provider.generate_music("binary 音乐", "music-v1")
    bgm_hex = await provider.generate_music("hex 音乐", "music-v1", options=MusicOptions(response_format="wav"))
    bgm_b64 = await provider.generate_music("b64 音乐", "music-v1", options=MusicOptions(response_format="wav"))
    sfx = await provider.generate_sfx("风声", "sfx-v1", options=SfxOptions(response_format="wav", duration_seconds=2.0))

    assert tts.mime_type == "audio/mpeg"
    assert bgm_bin.mime_type == "audio/mpeg"
    assert bgm_hex.mime_type == "audio/wav" and bgm_hex.duration_ms == 800
    assert bgm_b64.mime_type == "audio/wav" and bgm_b64.duration_ms == 800
    assert sfx.mime_type == "audio/wav" and sfx.duration_ms == 800
    assert paths == [
        "/v1/audio/speech",
        "/v1/audio/music",
        "/v1/audio/music",
        "/v1/audio/music",
        "/v1/audio/sound-effects",
    ]


@pytest.mark.parametrize(
    "status_code,expect_unsupported",
    [(404, True), (405, True), (501, True), (401, False), (403, False), (429, False), (500, False)],
)
async def test_openai_compat_list_models_error_classification(monkeypatch, status_code, expect_unsupported):
    from app.ai.providers import openai_compat as oa_mod

    _patch_openai_sdk_client(monkeypatch, oa_mod, lambda req: httpx.Response(status_code, json={"error": "err"}))
    provider = OpenAICompatProvider(api_key="oa-key", base_url="https://oa.test/v1")
    if expect_unsupported:
        with pytest.raises(ModelListUnsupportedError):
            await provider.list_models()
    else:
        with pytest.raises(AIProviderError) as exc_info:
            await provider.list_models()
        assert not isinstance(exc_info.value, ModelListUnsupportedError)


async def test_audio_test_config_zero_high_cost_policy(monkeypatch):
    """验证各音频供应商与模型的 _test_audio_config 回退策略和精确请求次数。"""
    from app.ai.providers import openai_compat as oa_mod
    from app.ai.providers.audio import elevenlabs as el_mod
    from app.ai.providers.audio import minimax as minimax_mod

    mp3 = _make_mp3_frames(8)

    def _cfg(provider: str, model: str, base_url: str | None = "https://mock.test/v1"):
        return SimpleNamespace(
            provider=provider,
            model=model,
            model_type="audio",
            base_url=base_url,
        )

    # 1) openai_compat + tts-1：/models 返回 404 → 仅回退 1 次短 TTS（共 2 次请求）
    calls_1: list[str] = []

    def handler_1(req: httpx.Request) -> httpx.Response:
        calls_1.append(f"{req.method} {req.url.path}")
        if req.url.path.endswith("/models"):
            return httpx.Response(404, json={"error": "not found"})
        return httpx.Response(200, content=mp3, headers={"content-type": "audio/mpeg"})

    _patch_openai_sdk_client(monkeypatch, oa_mod, handler_1)
    _patch_async_client(monkeypatch, oa_mod, handler_1)
    oa_provider = OpenAICompatProvider(api_key="test-key", base_url="https://mock.test/v1")
    res_1 = await ai_config_service._test_audio_config(
        oa_provider, _cfg("openai_compat", "tts-1"), time.perf_counter()
    )
    assert res_1.ok is True
    assert calls_1 == ["GET /v1/models", "POST /v1/audio/speech"]

    # 2) openai_compat + music-2.5：/models 返回 404 → 严禁回退高成本生成（仅 1 次请求）
    calls_2: list[str] = []

    def handler_2(req: httpx.Request) -> httpx.Response:
        calls_2.append(f"{req.method} {req.url.path}")
        return httpx.Response(404, json={"error": "not found"})

    _patch_openai_sdk_client(monkeypatch, oa_mod, handler_2)
    _patch_async_client(monkeypatch, oa_mod, handler_2)
    res_2 = await ai_config_service._test_audio_config(
        oa_provider, _cfg("openai_compat", "music-2.5"), time.perf_counter()
    )
    assert res_2.ok is False
    assert calls_2 == ["GET /v1/models"]

    # 3) openai_compat + tts-1：/models 返回 401 → 严禁回退 TTS（仅 1 次请求）
    calls_3: list[str] = []

    def handler_3(req: httpx.Request) -> httpx.Response:
        calls_3.append(f"{req.method} {req.url.path}")
        return httpx.Response(401, json={"error": "invalid api key"})

    _patch_openai_sdk_client(monkeypatch, oa_mod, handler_3)
    _patch_async_client(monkeypatch, oa_mod, handler_3)
    res_3 = await ai_config_service._test_audio_config(
        oa_provider, _cfg("openai_compat", "tts-1"), time.perf_counter()
    )
    assert res_3.ok is False
    assert calls_3 == ["GET /v1/models"]

    # 4) minimax + music-2.5：0 次网络请求（仅校验配置，不触发高费试听生成）
    calls_4: list[str] = []
    _patch_async_client(
        monkeypatch,
        minimax_mod,
        lambda req: calls_4.append(str(req.url)) or httpx.Response(200),
    )
    mm_provider = MiniMaxAudioProvider(api_key="test-key", base_url="https://minimax.test")
    res_4 = await ai_config_service._test_audio_config(
        mm_provider, _cfg("minimax", "music-2.5", "https://minimax.test"), time.perf_counter()
    )
    assert res_4.ok is True and "不触发高费试听生成" in res_4.message
    assert calls_4 == []

    # 5) elevenlabs：仅调用 GET /v1/models（0 次 POST）
    calls_5: list[str] = []

    def handler_5(req: httpx.Request) -> httpx.Response:
        calls_5.append(f"{req.method} {req.url.path}")
        return httpx.Response(200, json=[{"model_id": "eleven_multilingual_v2"}])

    _patch_async_client(monkeypatch, el_mod, handler_5)
    el_provider = ElevenLabsAudioProvider(api_key="test-key", base_url="https://el.test")
    res_5 = await ai_config_service._test_audio_config(
        el_provider, _cfg("elevenlabs", "eleven_multilingual_v2", "https://el.test"), time.perf_counter()
    )
    assert res_5.ok is True
    assert calls_5 == ["GET /v1/models"]


async def test_stream_io_oom_guards_and_duration_parsers():
    class _ChunkedStream(httpx.AsyncByteStream):
        def __init__(self, chunks: list[bytes]):
            self._chunks = chunks

        async def __aiter__(self):
            for c in self._chunks:
                yield c

    # 1) 缺 Content-Length 但分块累加越界
    resp_no_cl = httpx.Response(200, stream=_ChunkedStream([b"a" * 60, b"b" * 60]))
    with pytest.raises(AIProviderError, match="超出大小上限"):
        await read_stream_limited(resp_no_cl, max_bytes=100)

    # 2) 伪造极小 Content-Length 但实际响应体越界
    resp_forged = httpx.Response(
        200,
        headers={"content-length": "10"},
        stream=_ChunkedStream([b"x" * 50, b"y" * 60]),
    )
    with pytest.raises(AIProviderError, match="超出大小上限"):
        await read_stream_limited(resp_forged, max_bytes=100)

    # 3) 声称超大 Content-Length 直接拒收
    resp_huge_cl = httpx.Response(200, headers={"content-length": "999999"}, content=b"tiny")
    with pytest.raises(AIProviderError, match="超出大小上限"):
        await read_stream_limited(resp_huge_cl, max_bytes=100)

    # 4) hex / base64 解码上限校验
    with pytest.raises(AIProviderError, match="超出大小上限"):
        decode_hex_audio("aa" * 20, max_bytes=10)
    with pytest.raises(AIProviderError, match="十六进制"):
        decode_hex_audio("zzzz", max_bytes=10)
    with pytest.raises(AIProviderError, match="超出大小上限|大小异常"):
        decode_base64_audio(base64.b64encode(b"x" * 30).decode("ascii"), max_bytes=10)
    with pytest.raises(AIProviderError, match="超出大小上限"):
        decode_base64_audio(base64.b64encode(b"x" * 200).decode("ascii"), max_bytes=10)
    with pytest.raises(AIProviderError, match="Base64"):
        decode_base64_audio("!!!not-b64!!!", max_bytes=100)

    # 5) PCM→WAV 与内存时长解析（WAV / MP3 / 畸形安全返回 None）
    wav_1s = wrap_pcm_as_wav(b"\x00\x00" * 44100, sample_rate=44100, channels=1, sample_width=2)
    assert parse_wav_duration_ms(wav_1s) == 1000
    assert parse_wav_duration_ms(b"not a wav") is None

    mp3_frames = _make_mp3_frames(38)  # 38 * 1152 / 44100 ≈ 992.65ms
    mp3_ms = parse_mp3_duration_ms(mp3_frames)
    assert mp3_ms is not None and 980 <= mp3_ms <= 1010
    assert parse_mp3_duration_ms(b"random garbage bytes") is None
    assert normalize_duration_ms(1250) == 1250
    assert normalize_duration_ms(True) is None
    assert normalize_duration_ms(-10) is None

"""音频流式分块限额读取、编码安全解码、PCM→WAV 封装与格式魔数校验。"""

import base64
import binascii
import struct
from typing import Literal

import httpx

from app.ai.providers.base import AIProviderError

MAX_AUDIO_BYTES = 50 * 1024 * 1024
# hex 编码 2:1 膨胀 + 4 MiB JSON 元数据预算
MAX_HEX_JSON_BYTES = 104 * 1024 * 1024
# base64 编码 4:3 膨胀 + 3 MiB JSON 元数据预算
MAX_B64_JSON_BYTES = 70 * 1024 * 1024


async def read_stream_limited(response: httpx.Response, *, max_bytes: int, label: str = "音频响应") -> bytes:
    """分块流式读取响应并强制执行上限，防止无/伪造 Content-Length 导致内存耗尽。"""
    raw_len = response.headers.get("content-length")
    if raw_len is not None:
        cleaned = raw_len.strip()
        if cleaned.isascii() and cleaned.isdecimal() and int(cleaned) > max_bytes:
            raise AIProviderError(f"{label}超出大小上限")
    buf = bytearray()
    async for chunk in response.aiter_bytes():
        if not chunk:
            continue
        if len(buf) + len(chunk) > max_bytes:
            raise AIProviderError(f"{label}超出大小上限")
        buf.extend(chunk)
    return bytes(buf)


def decode_hex_audio(hex_audio: str, *, max_bytes: int = MAX_AUDIO_BYTES) -> bytes:
    """解码前先校验 hex 编码长度上限，避免巨型字符串触发内存峰值。"""
    cleaned = hex_audio.strip()
    if not cleaned:
        raise AIProviderError("音频接口未返回音频数据")
    if len(cleaned) > max_bytes * 2:
        raise AIProviderError("生成的音频超出大小上限")
    try:
        raw = bytes.fromhex(cleaned)
    except ValueError as exc:
        raise AIProviderError("音频接口返回的十六进制音频编码无效") from exc
    if not raw or len(raw) > max_bytes:
        raise AIProviderError("生成的音频大小异常")
    return raw


def decode_base64_audio(b64_audio: str, *, max_bytes: int = MAX_AUDIO_BYTES) -> bytes:
    """解码前先校验 base64 编码长度上限，拒绝无效或超限数据。"""
    cleaned = b64_audio.strip()
    if cleaned.startswith("data:") and "," in cleaned:
        cleaned = cleaned.split(",", 1)[1].strip()
    if not cleaned:
        raise AIProviderError("音频接口未返回音频数据")
    max_b64_chars = ((max_bytes + 2) // 3) * 4 + 64
    if len(cleaned) > max_b64_chars:
        raise AIProviderError("生成的音频超出大小上限")
    try:
        raw = base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise AIProviderError("音频接口返回的 Base64 音频编码无效") from exc
    if not raw or len(raw) > max_bytes:
        raise AIProviderError("生成的音频大小异常")
    return raw


def wrap_pcm_as_wav(
    pcm: bytes,
    *,
    sample_rate: int = 44100,
    channels: int = 1,
    sample_width: int = 2,
    max_bytes: int = MAX_AUDIO_BYTES,
) -> bytes:
    """将线性 16-bit PCM 原始字节流封装为标准 RIFF/WAVE 文件字节。"""
    if not pcm:
        raise AIProviderError("音频接口未返回有效的 PCM 音频数据")
    if len(pcm) + 44 > max_bytes:
        raise AIProviderError("生成的 WAV 音频超出大小上限")
    byte_rate = sample_rate * channels * sample_width
    block_align = channels * sample_width
    bits_per_sample = sample_width * 8
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm),
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        b"data",
        len(pcm),
    )
    return header + pcm


def _is_wav(data: bytes) -> bool:
    return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"


def _is_mp3(data: bytes) -> bool:
    if len(data) < 3:
        return False
    if data[:3] == b"ID3":
        return True
    # MPEG Audio frame sync: 11 个连续 1 bit（0xFF 后高三位为 111）且非全 1 层位
    return data[0] == 0xFF and (data[1] & 0xE0) == 0xE0 and (data[1] & 0x06) != 0


def _is_ogg(data: bytes) -> bool:
    return len(data) >= 4 and data[:4] == b"OggS"


def _is_flac(data: bytes) -> bool:
    return len(data) >= 4 and data[:4] == b"fLaC"


def _is_mp4_audio(data: bytes) -> bool:
    return len(data) >= 12 and data[4:8] == b"ftyp"


def validate_audio_bytes(
    data: bytes,
    *,
    expected_format: Literal["mp3", "wav"] | None = None,
    content_type: str | None = None,
) -> str:
    """校验返回字节为真实音频而非错误 HTML/JSON，并返回与字节一致的 MIME 类型。"""
    if not data or len(data) > MAX_AUDIO_BYTES:
        raise AIProviderError("生成的音频大小异常")
    if _is_wav(data):
        if expected_format == "mp3":
            raise AIProviderError("音频接口返回的格式与预期不符（收到 WAV 而非 MP3）")
        return "audio/wav"
    if _is_mp3(data):
        if expected_format == "wav":
            raise AIProviderError("音频接口返回的格式与预期不符（收到 MP3 而非 WAV）")
        return "audio/mpeg"
    if expected_format is None:
        if _is_ogg(data):
            return "audio/ogg"
        if _is_flac(data):
            return "audio/flac"
        if _is_mp4_audio(data):
            return "audio/mp4"
    # 拒绝明显文本/HTML/JSON 错误响应伪装成 200
    head = data[:32].lstrip()
    if head.startswith((b"{", b"[", b"<")):
        raise AIProviderError("音频接口未返回有效的二进制音频数据")
    if expected_format == "wav":
        raise AIProviderError("音频接口返回的 WAV 音频格式无效")
    if expected_format == "mp3":
        raise AIProviderError("音频接口返回的 MP3 音频格式无效")
    ct = (content_type or "").split(";", 1)[0].strip().lower()
    if ct in ("audio/mpeg", "audio/wav", "audio/x-wav", "audio/ogg", "audio/mp4", "audio/webm", "audio/flac"):
        return "audio/wav" if ct == "audio/x-wav" else ct
    raise AIProviderError("音频接口返回的音频格式无效")

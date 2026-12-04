"""音频字节时长轻量探测：内存 WAV/MP3 解析优先，受控超时 ffprobe 兜底。"""

import asyncio
import struct
from pathlib import Path
from tempfile import TemporaryDirectory

from app.core.errors import AppError
from app.media import ffmpeg
from app.models.ai_usage import MAX_AUDIO_DURATION_MS

# MPEG1 Layer III 比特率表 (kbps)
_MPEG1_L3_BITRATES = (
    None, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, None,
)
# MPEG2 / MPEG2.5 Layer III 比特率表 (kbps)
_MPEG2_L3_BITRATES = (
    None, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, None,
)
_SAMPLE_RATES = {
    3: (44100, 48000, 32000),  # MPEG1
    2: (22050, 24000, 16000),  # MPEG2
    0: (11025, 12000, 8000),   # MPEG2.5
}


def parse_wav_duration_ms(data: bytes) -> int | None:
    """纯内存解析 RIFF/WAVE 头部计算毫秒时长，零子进程开销。"""
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return None
    pos = 12
    byte_rate: int | None = None
    data_size: int | None = None
    total = len(data)
    while pos + 8 <= total:
        chunk_id = data[pos : pos + 4]
        chunk_size = struct.unpack_from("<I", data, pos + 4)[0]
        body_start = pos + 8
        if chunk_id == b"fmt " and body_start + 16 <= total and chunk_size >= 16:
            _, channels, sample_rate, br, _, bits = struct.unpack_from("<HHIIHH", data, body_start)
            if br > 0:
                byte_rate = br
            elif channels > 0 and sample_rate > 0 and bits > 0:
                byte_rate = sample_rate * channels * (bits // 8)
        elif chunk_id == b"data":
            available = max(0, total - body_start)
            data_size = min(chunk_size, available) if chunk_size > 0 else available
            break
        step = chunk_size + (chunk_size & 1)
        pos = body_start + step
    if not byte_rate or not data_size or data_size <= 0:
        return None
    ms = round(data_size * 1000 / byte_rate)
    return ms if 0 < ms <= MAX_AUDIO_DURATION_MS else None


def parse_mp3_duration_ms(data: bytes) -> int | None:
    """纯内存解析 MP3（跳过 ID3v2，优先 Xing/Info VBR 头，否则逐帧累加时长）。"""
    total = len(data)
    if total < 4:
        return None
    pos = 0
    if data[:3] == b"ID3" and total >= 10:
        size_bytes = data[6:10]
        if all((b & 0x80) == 0 for b in size_bytes):
            tag_size = (
                (size_bytes[0] << 21) | (size_bytes[1] << 14) | (size_bytes[2] << 7) | size_bytes[3]
            )
            has_footer = bool(data[5] & 0x10)
            pos = 10 + tag_size + (10 if has_footer else 0)
            if pos >= total:
                return None

    # 寻找首个有效 MPEG Layer III 同步帧
    limit_scan = min(total - 4, pos + 65536)
    first_frame: int | None = None
    while pos <= limit_scan:
        if data[pos] == 0xFF and (data[pos + 1] & 0xE0) == 0xE0:
            header = struct.unpack_from(">I", data, pos)[0]
            version_id = (header >> 19) & 0x03
            layer_id = (header >> 17) & 0x03
            bitrate_idx = (header >> 12) & 0x0F
            sr_idx = (header >> 10) & 0x03
            if version_id in _SAMPLE_RATES and layer_id == 1 and sr_idx < 3:
                bitrates = _MPEG1_L3_BITRATES if version_id == 3 else _MPEG2_L3_BITRATES
                if bitrates[bitrate_idx] is not None:
                    first_frame = pos
                    break
        pos += 1
    if first_frame is None:
        return None

    # 逐帧解析（最多扫描 200_000 帧防畸形死循环），如首帧含 Xing/Info 帧计数则直接计算
    pos = first_frame
    total_seconds = 0.0
    frames = 0
    while pos + 4 <= total and frames < 200_000:
        if data[pos] != 0xFF or (data[pos + 1] & 0xE0) != 0xE0:
            break
        header = struct.unpack_from(">I", data, pos)[0]
        version_id = (header >> 19) & 0x03
        layer_id = (header >> 17) & 0x03
        bitrate_idx = (header >> 12) & 0x0F
        sr_idx = (header >> 10) & 0x03
        padding = (header >> 9) & 0x01
        channel_mode = (header >> 6) & 0x03
        if version_id not in _SAMPLE_RATES or layer_id != 1 or sr_idx >= 3:
            break
        bitrates = _MPEG1_L3_BITRATES if version_id == 3 else _MPEG2_L3_BITRATES
        bitrate_kbps = bitrates[bitrate_idx]
        if bitrate_kbps is None:
            break
        sample_rate = _SAMPLE_RATES[version_id][sr_idx]
        samples_per_frame = 1152 if version_id == 3 else 576
        frame_len = (samples_per_frame // 8) * (bitrate_kbps * 1000) // sample_rate + padding
        if frame_len < 4:
            break

        if frames == 0:
            side_info = (17 if channel_mode == 3 else 32) if version_id == 3 else (9 if channel_mode == 3 else 17)
            xing_off = pos + 4 + side_info
            if xing_off + 12 <= total and data[xing_off : xing_off + 4] in (b"Xing", b"Info"):
                flags = struct.unpack_from(">I", data, xing_off + 4)[0]
                if flags & 0x01:
                    frame_count = struct.unpack_from(">I", data, xing_off + 8)[0]
                    if frame_count > 0:
                        ms = round(frame_count * samples_per_frame * 1000 / sample_rate)
                        return ms if 0 < ms <= MAX_AUDIO_DURATION_MS else None

        total_seconds += samples_per_frame / sample_rate
        frames += 1
        pos += frame_len

    if frames == 0 or total_seconds <= 0:
        return None
    ms = round(total_seconds * 1000)
    return ms if 0 < ms <= MAX_AUDIO_DURATION_MS else None


def normalize_duration_ms(value: object) -> int | None:
    if type(value) is int and 0 < value <= MAX_AUDIO_DURATION_MS:
        return value
    if type(value) is float and 0 < value <= MAX_AUDIO_DURATION_MS:
        rounded = round(value)
        return rounded if 0 < rounded <= MAX_AUDIO_DURATION_MS else None
    return None


async def probe_audio_bytes_duration_ms(
    data: bytes,
    mime_type: str,
    *,
    probe_timeout: float = 10.0,
) -> int | None:
    """探测音频字节真实毫秒时长：纯内存解析优先，兜底调用带超时的 ffprobe。"""
    if not data:
        return None
    if mime_type == "audio/wav" or (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"):
        parsed = parse_wav_duration_ms(data)
        if parsed is not None:
            return parsed
    is_mp3 = (
        mime_type == "audio/mpeg"
        or data[:3] == b"ID3"
        or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0)
    )
    if is_mp3:
        parsed = parse_mp3_duration_ms(data)
        if parsed is not None:
            return parsed
    try:
        async with asyncio.timeout(probe_timeout):
            with TemporaryDirectory(prefix="ainovel-audio-probe-") as directory:
                ext = ".wav" if mime_type == "audio/wav" else ".mp3"
                target = Path(directory) / f"probe{ext}"
                await asyncio.to_thread(target.write_bytes, data)
                ms = await ffmpeg.probe_audio_duration(target)
                return normalize_duration_ms(ms)
    except (AppError, TimeoutError, OSError):
        return None

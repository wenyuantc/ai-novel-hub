"""有界子进程封装；视频先归一化再拼接，不依赖媒体后端的本地路径。"""

import asyncio
import json
import logging
import math
import os
import re
import shutil
import struct
import unicodedata
import wave
from collections.abc import Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from app.core.errors import BadRequestError

logger = logging.getLogger(__name__)
_MAX_OUTPUT = 64 * 1024


class FfmpegError(BadRequestError):
    def __init__(self, detail: str, *, stderr: str = ""):
        super().__init__(detail)
        # 仅用于内部区分字幕运行环境故障；不加入公开响应。
        self.stderr = stderr[-_MAX_OUTPUT:]


def binary(name: str, *, settings=None) -> str:
    configured = (
        getattr(settings, f"{name}_bin", "") if settings is not None else os.getenv(f"{name.upper()}_BIN", "")
    ).strip()
    executable = shutil.which(configured or name)
    if not executable:
        label = "FFprobe" if name == "ffprobe" else "FFmpeg"
        raise FfmpegError(f"未找到 {label}，请先安装 FFmpeg 并检查 {name.upper()}_BIN 路径")
    return executable


def require_available(*, settings=None) -> None:
    binary("ffmpeg", settings=settings)
    binary("ffprobe", settings=settings)


async def _drain(reader, limit: int = _MAX_OUTPUT) -> bytes:
    if reader is None:
        return b""
    result = bytearray()
    while chunk := await reader.read(8192):
        result.extend(chunk)
        if len(result) > limit:
            del result[:-limit]
    return bytes(result)


async def _stop(process) -> None:
    if process.returncode is not None:
        return
    try:
        process.terminate()
    except ProcessLookupError:
        return
    try:
        async with asyncio.timeout(2):
            await process.wait()
    except TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()


async def _run(name: str, args: Sequence[str], *, deadline: float = 1800, settings=None) -> bytes:
    executable = binary(name, settings=settings)
    prefix = ["-nostdin", "-hide_banner", "-loglevel", "error"] if name == "ffmpeg" else ["-v", "error"]
    # 媒体内容即使包含外部引用，也只能读取本地输入，不能让解码器访问网络。
    prefix += ["-protocol_whitelist", "file,pipe"]
    try:
        process = await asyncio.create_subprocess_exec(
            executable, *prefix, *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
    except OSError as exc:
        raise FfmpegError("无法启动视频处理程序，请检查 FFmpeg 安装与执行权限") from exc
    # 一百章的 UTF-8 章名和时间码可能超过默认 64 KiB，仍保持有界读取。
    limit = 256 * 1024 if name == "ffprobe" and "-show_chapters" in args else _MAX_OUTPUT
    output = asyncio.create_task(_drain(process.stdout, limit))
    errors = asyncio.create_task(_drain(process.stderr))
    try:
        try:
            async with asyncio.timeout(deadline):
                code = await process.wait()
                stdout, stderr = await asyncio.gather(output, errors)
        except TimeoutError as exc:
            raise FfmpegError("视频处理超时，请减少本次导出的分镜数量后重试") from exc
        if code:
            diagnostic = stderr.decode("utf-8", errors="replace")
            logger.warning("%s failed (exit=%s): %s", name, code, diagnostic[-4096:])
            if "-vn" in args:
                raise FfmpegError("音频处理失败，请检查句段文件和 FFmpeg 音频编码器", stderr=diagnostic)
            raise FfmpegError(
                "视频处理失败，请检查分镜视频是否完整以及 FFmpeg 是否支持 H.264/AAC", stderr=diagnostic,
            )
        return stdout
    finally:
        await asyncio.shield(_stop(process))
        await asyncio.gather(output, errors, return_exceptions=True)


async def _probe(path: str | Path, *, settings=None) -> dict:
    source = await asyncio.to_thread(os.path.abspath, path)
    raw = await _run("ffprobe", [
        "-show_entries", "format=duration:stream=codec_type,codec_name,width,height", "-of", "json", source,
    ], deadline=30, settings=settings)
    try:
        result = json.loads(raw)
        seconds = float(result["format"]["duration"])
        if not math.isfinite(seconds) or seconds <= 0 or not any(
            item["codec_type"] == "video" for item in result["streams"]
        ):
            raise ValueError
    except (ValueError, TypeError, KeyError) as exc:
        raise FfmpegError("无法读取视频时长，请检查分镜视频是否完整") from exc
    return result


MAX_INTERPOLATE_DURATION_MS = 60_000
MAX_INTERPOLATE_SOURCE_FPS = 58.0


@dataclass(frozen=True)
class VideoMetadata:
    """FFprobe 解析出的视频基础元数据（分辨率、帧率、时长与是否含音轨）。"""

    width: int
    height: int
    fps: float
    duration_ms: int
    has_audio: bool


def _parse_fraction_fps(raw: object) -> float | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or text == "0/0":
        return None
    if "/" in text:
        num_s, _, den_s = text.partition("/")
        try:
            num = float(num_s)
            den = float(den_s)
        except ValueError:
            return None
        if den <= 0:
            return None
        value = num / den
    else:
        try:
            value = float(text)
        except ValueError:
            return None
    if not math.isfinite(value) or value <= 0 or value > 240:
        return None
    return value


async def probe_video_metadata(path: str | Path, *, settings=None) -> VideoMetadata:
    """使用 FFprobe 读取视频真实宽高、平均帧率、时长（毫秒）与音轨存在性。"""
    source = await asyncio.to_thread(os.path.abspath, path)
    raw = await _run(
        "ffprobe",
        [
            "-show_entries",
            "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
            source,
        ],
        deadline=30,
        settings=settings,
    )
    try:
        result = json.loads(raw)
        seconds = float(result["format"]["duration"])
        if not math.isfinite(seconds) or seconds <= 0:
            raise ValueError
        streams = result.get("streams") or []
        video = next((item for item in streams if item.get("codec_type") == "video"), None)
        if video is None:
            raise ValueError
        width = int(video["width"])
        height = int(video["height"])
        if width <= 0 or height <= 0:
            raise ValueError
        fps = _parse_fraction_fps(video.get("avg_frame_rate")) or _parse_fraction_fps(video.get("r_frame_rate"))
        if fps is None:
            raise ValueError
        has_audio = any(item.get("codec_type") == "audio" for item in streams)
    except (ValueError, TypeError, KeyError) as exc:
        raise FfmpegError("无法读取视频分辨率或帧率，请检查视频文件是否完整") from exc
    return VideoMetadata(
        width=width,
        height=height,
        fps=round(fps, 3),
        duration_ms=max(1, round(seconds * 1000)),
        has_audio=has_audio,
    )


async def probe_duration(path: str | Path, *, settings=None) -> int:
    return max(1, round(float((await _probe(path, settings=settings))["format"]["duration"]) * 1000))


async def probe_audio_duration(path: str | Path, *, settings=None) -> int:
    """使用 FFprobe 读取音频时长（毫秒）。"""
    source = await asyncio.to_thread(os.path.abspath, path)
    raw = await _run(
        "ffprobe",
        ["-show_entries", "format=duration:stream=codec_type,duration", "-of", "json", source],
        deadline=30,
        settings=settings,
    )
    try:
        result = json.loads(raw)
        streams = result.get("streams") or []
        audio_streams = [item for item in streams if item.get("codec_type") == "audio"]
        if not audio_streams:
            raise ValueError
        raw_dur = result.get("format", {}).get("duration") or audio_streams[0].get("duration")
        seconds = float(raw_dur)
        if not math.isfinite(seconds) or seconds <= 0:
            raise ValueError
    except (ValueError, TypeError, KeyError) as exc:
        raise FfmpegError("无法读取音频时长，请检查音频文件是否完整") from exc
    return max(1, round(seconds * 1000))


def _waveform_from_pcm(pcm: bytes, bars: int) -> list[float]:
    count = len(pcm) // 2
    if count <= 0:
        return [0.15] * bars
    samples = struct.unpack(f"<{count}h", pcm[: count * 2])
    bucket_size = max(1, count / bars)
    peaks: list[float] = []
    for i in range(bars):
        start = int(i * bucket_size)
        end = min(count, max(start + 1, int((i + 1) * bucket_size)))
        if start >= count:
            peaks.append(0.0)
            continue
        sq = sum(s * s for s in samples[start:end]) / max(1, end - start)
        peaks.append(math.sqrt(sq) / 32768.0)
    top = max(peaks) if peaks else 0.0
    if top <= 1e-6:
        return [0.12] * bars
    return [round(max(0.08, min(1.0, v / top)), 3) for v in peaks]


async def extract_audio_waveform(path: str | Path, *, bars: int = 32, settings=None) -> list[float]:
    """将音频解码为 1kHz 单声道 16-bit PCM 并计算归一化波形能量数组。"""
    bars = max(8, min(128, int(bars)))
    source = await asyncio.to_thread(os.path.abspath, path)
    executable = binary("ffmpeg", settings=settings)
    args = [
        "-nostdin", "-hide_banner", "-loglevel", "error",
        "-protocol_whitelist", "file,pipe",
        "-i", source, "-vn", "-ac", "1", "-ar", "1000", "-f", "s16le", "pipe:1",
    ]
    max_pcm_bytes = 2 * 1024 * 1024  # 约 17 分钟 1kHz s16le 上限
    try:
        process = await asyncio.create_subprocess_exec(
            executable, *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
    except OSError:
        return [0.25] * bars
    pcm = bytearray()
    err_task = asyncio.create_task(_drain(process.stderr))
    try:
        async with asyncio.timeout(30):
            assert process.stdout is not None
            while chunk := await process.stdout.read(16384):
                if len(pcm) < max_pcm_bytes:
                    pcm.extend(chunk[: max_pcm_bytes - len(pcm)])
            code = await process.wait()
            await err_task
        if code or not pcm:
            return [0.25] * bars
        return await asyncio.to_thread(_waveform_from_pcm, bytes(pcm), bars)
    except TimeoutError:
        return [0.25] * bars
    finally:
        await asyncio.shield(_stop(process))
        await asyncio.gather(err_task, return_exceptions=True)


async def extract_poster(path: str | Path, out: str | Path, at: float = 0.5, *, settings=None) -> None:
    duration = await probe_duration(path, settings=settings)
    position = max(0, min(at, max(0, duration / 1000 - 0.1)))
    source, target = await asyncio.gather(
        asyncio.to_thread(os.path.abspath, path), asyncio.to_thread(os.path.abspath, out),
    )
    await _run("ffmpeg", [
        "-y", "-ss", str(position), "-i", source, "-frames:v", "1", "-an",
        "-vf", "scale=960:960:force_original_aspect_ratio=decrease", target,
    ], deadline=60, settings=settings)


async def encode_image_sequence_to_mp4(
    frame_pattern: str | Path,
    output_path: str | Path,
    *,
    fps: int,
    width: int,
    height: int,
    settings=None,
    deadline: float = 120.0,
) -> None:
    """将本地编号图片帧序列编码为恒定帧率 H.264 yuv420p +faststart 静音 MP4。"""
    pattern, target = await asyncio.gather(
        asyncio.to_thread(os.path.abspath, frame_pattern),
        asyncio.to_thread(os.path.abspath, output_path),
    )
    safe_w = max(2, int(width) - (int(width) % 2))
    safe_h = max(2, int(height) - (int(height) % 2))
    await _run(
        "ffmpeg",
        [
            "-y",
            "-framerate",
            str(int(fps)),
            "-i",
            pattern,
            "-vf",
            f"scale={safe_w}:{safe_h}:flags=lanczos,format=yuv420p",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-an",
            target,
        ],
        deadline=deadline,
        settings=settings,
    )


async def extract_frame(
    path: str | Path,
    out: str | Path,
    *,
    position: float | str = "last",
    max_edge: int = 1920,
    settings=None,
) -> float:
    """从视频中抽取首帧、尾帧或指定时刻的高清帧，返回实际抽帧秒数。"""
    duration_ms = await probe_duration(path, settings=settings)
    duration_sec = duration_ms / 1000.0
    source, target = await asyncio.gather(
        asyncio.to_thread(os.path.abspath, path), asyncio.to_thread(os.path.abspath, out),
    )
    vf = f"scale={max_edge}:{max_edge}:force_original_aspect_ratio=decrease"
    if position == "last":
        # 从末尾前 1 秒起解码并以 -update 1 保留真正最后一帧，避免低帧率视频越过末帧时间戳。
        seek_sec = max(0.0, duration_sec - 1.0)
        at_sec = duration_sec
        await _run("ffmpeg", [
            "-y", "-ss", f"{seek_sec:.3f}", "-i", source, "-an", "-q:v", "2",
            "-vf", vf, "-f", "image2", "-update", "1", target,
        ], deadline=60, settings=settings)
    else:
        at_sec = 0.0 if position == "first" else max(0.0, min(float(position), max(0.0, duration_sec - 0.05)))
        await _run("ffmpeg", [
            "-y", "-ss", f"{at_sec:.3f}", "-i", source, "-frames:v", "1", "-an", "-q:v", "2",
            "-vf", vf, target,
        ], deadline=60, settings=settings)
    target_path = Path(target)
    if not await asyncio.to_thread(target_path.exists) or (await asyncio.to_thread(target_path.stat)).st_size == 0:
        at_sec = 0.0
        await _run("ffmpeg", [
            "-y", "-ss", "0.000", "-i", source, "-frames:v", "1", "-an", "-q:v", "2",
            "-vf", vf, target,
        ], deadline=60, settings=settings)
    return at_sec


@asynccontextmanager
async def temporary_directory(*, prefix: str, directory: str | Path | None = None):
    workspace = await asyncio.to_thread(TemporaryDirectory, prefix=prefix, dir=directory)
    try:
        yield Path(workspace.name)
    finally:
        await asyncio.shield(asyncio.to_thread(workspace.cleanup))


async def concat(inputs: Sequence[str | Path], out: str | Path, *, width: int, height: int, settings=None) -> None:
    if not inputs or len(inputs) > 200:
        raise FfmpegError("请选择 1 至 200 条分镜导出")
    if (type(width) is not int or type(height) is not int or min(width, height) < 2
            or max(width, height) > 3840 or width % 2 or height % 2):
        raise FfmpegError("导出分辨率无效")
    target = Path(await asyncio.to_thread(os.path.abspath, out))
    # 每段单独归一化，避免同时打开数百个解码器；无音轨的视频补静音。
    async with temporary_directory(prefix="drama-concat-", directory=target.parent) as work:
        normalized = []
        for index, source in enumerate(inputs):
            info = await _probe(source, settings=settings)
            seconds = str(float(info["format"]["duration"]))
            args = ["-y", "-i", await asyncio.to_thread(os.path.abspath, source)]
            if any(stream["codec_type"] == "audio" for stream in info["streams"]):
                audio_map = "0:a:0"
            else:
                args += ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"]
                audio_map = "1:a:0"
            segment = Path(work) / f"{index}.mp4"
            args += [
                "-map", "0:v:0", "-map", audio_map, "-t", seconds,
                "-vf", f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
                f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30",
                "-af", "aresample=48000:async=1:first_pts=0,apad", "-c:v", "libx264", "-preset", "medium",
                "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2", "-c:a", "aac", "-ar", "48000",
                "-ac", "2", "-b:a", "192k", "-movflags", "+faststart", str(segment),
            ]
            await _run("ffmpeg", args, settings=settings)
            normalized.append(segment)
        # 清单仅引用本函数生成的数字文件名，不拼入用户可控的转义内容。
        listing = Path(work) / "inputs.txt"
        await asyncio.to_thread(listing.write_text, "".join(f"file '{item.name}'\n" for item in normalized))
        await _run("ffmpeg", [
            "-y", "-f", "concat", "-safe", "1", "-i", str(listing), "-vf", "fps=30",
            "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
            "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart", str(target),
        ], settings=settings)


@dataclass(frozen=True)
class TimelineClipSpec:
    path: str | Path
    trim_start_ms: int = 0
    trim_end_ms: int | None = None
    mute: bool = False
    transition: str = "cut"  # cut | fade | dissolve
    transition_ms: int = 400


@dataclass(frozen=True)
class TimelineAudioSpec:
    path: str | Path
    offset_ms: int = 0
    volume: float = 1.0
    fade_in_ms: int = 0
    fade_out_ms: int = 0
    loop: bool = False


@dataclass(frozen=True)
class TimelineSubtitleSpec:
    id: str
    text: str
    start_ms: int
    end_ms: int
    speaker: str = ""
    font_size: int = 24
    color: str = "#FFFFFF"
    outline_color: str = "#000000"
    position: str = "bottom"
    margin_v: int = 36
    bg_opacity: float = 0.0


def _escape_ass_text(text: str) -> str:
    """保留可读文案，但不允许用户生成 ASS 覆写标签或反斜杠控制序列。"""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = "".join(
        " " if char == "\t" else char
        for char in normalized
        if char in "\n\t" or unicodedata.category(char) not in {"Cc", "Cs"}
    )
    # 全角括号不能被 libass 解释为 override block；零宽空格阻断用户的 \N/\n/\h。
    return cleaned.replace("\\", "\\\u200b").replace("{", "｛").replace("}", "｝").replace("\n", "\\N")


def _ass_timestamp(centiseconds: int) -> str:
    seconds, cs = divmod(centiseconds, 100)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02d}:{seconds:02d}.{cs:02d}"


def _ass_color(color: str, alpha: int = 0) -> str:
    if not re.fullmatch(r"#[0-9A-Fa-f]{6}", color):
        raise FfmpegError("字幕颜色无效")
    return f"&H{alpha:02X}{color[5:7]}{color[3:5]}{color[1:3]}".upper()


def build_ass_document(
    subtitles: Sequence[TimelineSubtitleSpec], *, width: int, height: int, font_family: str = "Sans",
) -> str:
    """按输出尺寸构造 ASS；相同的六项样式仅写入一次。"""
    if min(width, height) <= 0:
        raise FfmpegError("字幕分辨率无效")
    font = "".join(c for c in font_family if c.isprintable() and c not in ",{}\\").strip() or "Sans"
    scale = min(width, height) / 720.0
    margin_scale = height / 720.0
    side_margin = max(16, round(width * 0.04))
    styles: dict[tuple, str] = {}
    style_lines: list[str] = []
    event_lines: list[str] = []
    for sub in subtitles:
        key = (sub.font_size, sub.color.upper(), sub.outline_color.upper(), sub.position, sub.margin_v, sub.bg_opacity)
        style = styles.get(key)
        if style is None:
            style = f"S{len(styles)}"
            styles[key] = style
            boxed = sub.bg_opacity > 0.01
            alpha = round((1.0 - sub.bg_opacity) * 255)
            primary = _ass_color(sub.color)
            outline = _ass_color("#000000", alpha) if boxed else _ass_color(sub.outline_color)
            back = _ass_color("#000000", alpha if boxed else 128)
            alignment = {"bottom": 2, "middle": 5, "top": 8}.get(sub.position, 2)
            style_lines.append(
                f"Style: {style},{font},{max(1, round(sub.font_size * scale, 2)):g},"
                f"{primary},{primary},{outline},{back},0,0,0,0,100,100,0,0,"
                f"{3 if boxed else 1},{max(4, round(8 * scale)) if boxed else max(1, round(2 * scale))},"
                f"{0 if boxed else max(1, round(scale))},{alignment},{side_margin},{side_margin},"
                f"{max(0, round(sub.margin_v * margin_scale))},1"
            )
        start = max(0, sub.start_ms // 10)
        end = max(start + 1, math.ceil(sub.end_ms / 10))
        actor = _escape_ass_text(sub.speaker).replace("\\N", " ").replace(",", "，")
        event_lines.append(
            f"Dialogue: 0,{_ass_timestamp(start)},{_ass_timestamp(end)},{style},{actor},0,0,0,,"
            f"{_escape_ass_text(sub.text)}"
        )
    return "\n".join([
        "[Script Info]", "ScriptType: v4.00+", f"PlayResX: {width}", f"PlayResY: {height}",
        "WrapStyle: 0", "ScaledBorderAndShadow: yes", "", "[V4+ Styles]",
        "Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,"
        "Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,"
        "Alignment,MarginL,MarginR,MarginV,Encoding", *style_lines, "", "[Events]",
        "Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text", *event_lines, "",
    ])


def _escape_filter_path(path: str | Path) -> str:
    """先转义滤镜选项，再转义 filtergraph；返回无需额外加引号的值。"""
    option = "".join("\\" + c if c in "\\:'" else c for c in str(path))
    return "".join("\\" + c if c in "\\'[],; " else c for c in option)


_SUBTITLE_FONT_CACHE: tuple[str, bool] | None = None
_CJK_FONT_PRIORITY = (
    "Noto Sans CJK SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", "PingFang SC", "Hiragino Sans GB",
    "Source Han Sans SC", "Heiti SC", "Microsoft YaHei", "SimHei",
)


async def _resolve_subtitle_font() -> tuple[str, bool]:
    """只探测一次中文族名；探测失败使用 Sans，取消与超时均回收子进程。"""
    global _SUBTITLE_FONT_CACHE
    if _SUBTITLE_FONT_CACHE is not None:
        return _SUBTITLE_FONT_CACHE
    executable = shutil.which("fc-list")
    families: list[str] = []
    if executable:
        try:
            process = await asyncio.create_subprocess_exec(
                executable, ":lang=zh", "family", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
        except OSError:
            process = None
        if process is not None:
            stdout_task = asyncio.create_task(_drain(process.stdout))
            stderr_task = asyncio.create_task(_drain(process.stderr))
            try:
                async with asyncio.timeout(5):
                    code = await process.wait()
                    stdout, _ = await asyncio.gather(stdout_task, stderr_task)
                if code == 0:
                    families = sorted({
                        family.strip()
                        for line in stdout.decode("utf-8", errors="replace").splitlines()
                        for family in line.split(",")
                        if family.strip() and not family.strip().startswith(".") and family.strip() != "LastResort"
                    })
            except TimeoutError:
                pass
            finally:
                await asyncio.shield(_stop(process))
                await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
    preferred = next((name for name in _CJK_FONT_PRIORITY if name in families), None)
    _SUBTITLE_FONT_CACHE = ((preferred or families[0]), True) if families else ("Sans", False)
    if not families:
        logger.warning("未发现可用的中文字体，字幕将使用 Sans；建议安装 fontconfig 与中文字体包")
    return _SUBTITLE_FONT_CACHE


def _is_subtitle_environment_error(exc: FfmpegError) -> bool:
    diagnostic = (exc.stderr or str(exc)).lower()
    return (
        ("no such filter" in diagnostic and "subtitles" in diagnostic)
        or "libass" in diagnostic
        or "fontconfig" in diagnostic
        or ("cannot load" in diagnostic and "font" in diagnostic)
    )


async def _render_with_subtitle_fallback(
    args: Sequence[str], plain_args: Sequence[str], *, subtitle_burn_warnings: list[str] | None, settings=None,
) -> None:
    try:
        await _run("ffmpeg", args, settings=settings)
    except FfmpegError as exc:
        if not _is_subtitle_environment_error(exc):
            raise
        warning = "字幕烧录不可用（缺少 subtitles/libass 或字体环境故障），本次已导出无字幕视频"
        logger.warning(warning)
        if subtitle_burn_warnings is not None:
            subtitle_burn_warnings.append(warning)
        await _run("ffmpeg", plain_args, settings=settings)


async def render_timeline(
    clips: Sequence[TimelineClipSpec],
    audio_tracks: Sequence[TimelineAudioSpec],
    out: str | Path,
    *,
    width: int,
    height: int,
    fps: int = 30,
    subtitles: Sequence[TimelineSubtitleSpec] = (),
    subtitle_burn_warnings: list[str] | None = None,
    settings=None,
) -> int:
    """多轨时间线混流渲染：单段裁剪/静音归一化 → 硬切或 xfade 转场 → 配音/BGM 混音 → H.264/AAC MP4。"""
    if not clips or len(clips) > 200:
        raise FfmpegError("时间线须包含 1 至 200 段视频片段")
    if len(audio_tracks) > 50:
        raise FfmpegError("音频轨数量上限为 50 条")
    if len(subtitles) > 500:
        raise FfmpegError("字幕数量上限为 500 条")
    if (
        type(width) is not int
        or type(height) is not int
        or min(width, height) < 2
        or max(width, height) > 3840
        or width % 2
        or height % 2
    ):
        raise FfmpegError("导出分辨率无效")

    target = Path(await asyncio.to_thread(os.path.abspath, out))
    async with temporary_directory(prefix="drama-timeline-", directory=target.parent) as work:
        subtitle_filter = ""
        if subtitles:
            font_family, _ = await _resolve_subtitle_font()
            document = build_ass_document(subtitles, width=width, height=height, font_family=font_family)
            ass_file = work / "subtitles.ass"
            await asyncio.to_thread(ass_file.write_text, document, encoding="utf-8")
            # 滤镜中只有服务端控制的文件路径；用户文案只存在于 ASS 文件内。
            subtitle_filter = f"subtitles=filename={_escape_filter_path(ass_file)}"
        normalized: list[Path] = []
        durations: list[float] = []
        for idx, clip in enumerate(clips):
            info = await _probe(clip.path, settings=settings)
            raw_dur = float(info["format"]["duration"])
            start_sec = max(0.0, clip.trim_start_ms / 1000.0)
            if start_sec >= raw_dur - 0.05:
                start_sec = max(0.0, raw_dur - 0.1)
            end_sec = (
                min(raw_dur, clip.trim_end_ms / 1000.0)
                if clip.trim_end_ms is not None and clip.trim_end_ms > 0
                else raw_dur
            )
            seg_dur = max(0.1, end_sec - start_sec)
            src_abs = await asyncio.to_thread(os.path.abspath, clip.path)
            args = ["-y", "-ss", f"{start_sec:.3f}", "-i", src_abs]
            has_audio = (not clip.mute) and any(s["codec_type"] == "audio" for s in info["streams"])
            if has_audio:
                audio_map = "0:a:0"
            else:
                args += ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"]
                audio_map = "1:a:0"
            segment = Path(work) / f"seg-{idx}.mp4"
            args += [
                "-map", "0:v:0", "-map", audio_map, "-t", f"{seg_dur:.3f}",
                "-vf", (
                    f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
                    f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps}"
                ),
                "-af", "aresample=48000:async=1:first_pts=0,apad",
                "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart",
                str(segment),
            ]
            await _run("ffmpeg", args, settings=settings)
            normalized.append(segment)
            durations.append((await probe_duration(segment, settings=settings)) / 1000.0)

        use_xfade = len(normalized) > 1 and any(
            clips[i].transition in ("fade", "dissolve") and clips[i].transition_ms > 0
            for i in range(1, len(clips))
        )
        video_joined = target if not audio_tracks else (Path(work) / "joined.mp4")

        if len(normalized) == 1:
            if subtitle_filter:
                await _render_with_subtitle_fallback([
                    "-y", "-i", str(normalized[0]), "-vf", subtitle_filter,
                    "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
                    "-c:a", "copy", "-movflags", "+faststart", str(video_joined),
                ], [
                    "-y", "-i", str(normalized[0]), "-c", "copy", "-movflags", "+faststart", str(video_joined),
                ], subtitle_burn_warnings=subtitle_burn_warnings, settings=settings)
            elif video_joined != normalized[0]:
                await asyncio.to_thread(shutil.copyfile, normalized[0], video_joined)
        elif not use_xfade:
            listing = Path(work) / "inputs.txt"
            await asyncio.to_thread(listing.write_text, "".join(f"file '{item.name}'\n" for item in normalized))
            plain_args = [
                "-y", "-f", "concat", "-safe", "1", "-i", str(listing), "-vf", f"fps={fps}",
                "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart",
                str(video_joined),
            ]
            if subtitle_filter:
                burn_args = list(plain_args)
                burn_args[burn_args.index("-vf") + 1] += f",{subtitle_filter}"
                await _render_with_subtitle_fallback(
                    burn_args, plain_args, subtitle_burn_warnings=subtitle_burn_warnings, settings=settings,
                )
            else:
                await _run("ffmpeg", plain_args, settings=settings)
        else:
            xfade_args: list[str] = ["-y"]
            for seg in normalized:
                xfade_args += ["-i", str(seg)]
            v_filters: list[str] = []
            a_filters: list[str] = []
            for idx in range(len(normalized)):
                v_filters.append(f"[{idx}:v]setpts=PTS-STARTPTS,format=yuv420p[v{idx}]")
                a_filters.append(
                    f"[{idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a{idx}]"
                )
            cur_v = "v0"
            cur_a = "a0"
            acc_dur = durations[0]
            for idx in range(1, len(normalized)):
                spec = clips[idx]
                tr = spec.transition if spec.transition in ("fade", "dissolve") else "fade"
                req_d = (spec.transition_ms / 1000.0) if spec.transition in ("fade", "dissolve") else 0.04
                d = max(0.04, min(req_d, acc_dur * 0.4, durations[idx] * 0.4))
                offset = max(0.0, acc_dur - d)
                next_v = f"xv{idx}"
                next_a = f"xa{idx}"
                v_filters.append(
                    f"[{cur_v}][v{idx}]xfade=transition={tr}:duration={d:.3f}:offset={offset:.3f}[{next_v}]"
                )
                a_filters.append(f"[{cur_a}][a{idx}]acrossfade=d={d:.3f}[{next_a}]")
                cur_v, cur_a = next_v, next_a
                acc_dur = max(0.1, acc_dur + durations[idx] - d)
            joined_v = cur_v
            v_filters.append(f"[{joined_v}]fps={fps},format=yuv420p[vout]")
            cur_v = "vout"
            graph = ";".join([*v_filters, *a_filters])
            xfade_args += [
                "-filter_complex", graph,
                "-map", f"[{cur_v}]", "-map", f"[{cur_a}]",
                "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart",
                str(video_joined),
            ]
            if subtitle_filter:
                burn_args = list(xfade_args)
                v_filters[-1] = f"[{joined_v}]fps={fps},format=yuv420p,{subtitle_filter}[vout]"
                burn_args[burn_args.index("-filter_complex") + 1] = ";".join([*v_filters, *a_filters])
                await _render_with_subtitle_fallback(
                    burn_args, xfade_args, subtitle_burn_warnings=subtitle_burn_warnings, settings=settings,
                )
            else:
                await _run("ffmpeg", xfade_args, settings=settings)

        if audio_tracks:
            total_ms = await probe_duration(video_joined, settings=settings)
            total_sec = total_ms / 1000.0
            mix_args: list[str] = ["-y", "-i", str(video_joined)]
            filter_parts: list[str] = [
                "[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[amain]"
            ]
            mix_labels: list[str] = ["[amain]"]
            for idx, track in enumerate(audio_tracks, start=1):
                src_abs = await asyncio.to_thread(os.path.abspath, track.path)
                if track.loop:
                    mix_args += ["-stream_loop", "-1"]
                mix_args += ["-i", src_abs]
                vol = max(0.0, min(2.0, float(track.volume)))
                offset_ms = max(0, int(track.offset_ms))
                chain = [
                    "aresample=48000",
                    "aformat=sample_fmts=fltp:channel_layouts=stereo",
                    f"atrim=0:{total_sec:.3f}",
                    "asetpts=PTS-STARTPTS",
                    f"volume={vol:.3f}",
                ]
                if track.fade_in_ms > 0:
                    chain.append(f"afade=t=in:st=0:d={min(total_sec, track.fade_in_ms / 1000.0):.3f}")
                if track.fade_out_ms > 0:
                    fd = min(total_sec, track.fade_out_ms / 1000.0)
                    st = max(0.0, total_sec - fd)
                    chain.append(f"afade=t=out:st={st:.3f}:d={fd:.3f}")
                if offset_ms > 0:
                    chain.append(f"adelay={offset_ms}|{offset_ms}")
                label = f"at{idx}"
                filter_parts.append(f"[{idx}:a]{','.join(chain)}[{label}]")
                mix_labels.append(f"[{label}]")
            filter_parts.append(
                f"{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:normalize=0:dropout_transition=0,"
                "alimiter=limit=0.95[aout]"
            )
            mix_args += [
                "-filter_complex", ";".join(filter_parts),
                "-map", "0:v:0", "-map", "[aout]",
                "-c:v", "copy", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k",
                "-t", f"{total_sec:.3f}", "-movflags", "+faststart", str(target),
            ]
            await _run("ffmpeg", mix_args, settings=settings)

    return await probe_duration(target, settings=settings)


def video_region_pixels(width: int, height: int, regions: Sequence) -> list[dict[str, int]]:
    """将归一化矩形对齐到视频像素，并保留 delogo 插值所需的一像素边界。"""
    if width < 4 or height < 4 or not 1 <= len(regions) <= 8:
        raise FfmpegError("视频尺寸或擦除区域数量无效")
    result: list[dict[str, int]] = []
    for region in regions:
        try:
            values = [
                float(region[k] if isinstance(region, Mapping) else getattr(region, k)) for k in ("x", "y", "w", "h")
            ]
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise FfmpegError("擦除区域无效") from exc
        x, y, w, h = values
        if (not all(math.isfinite(v) for v in values) or not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1 and 0 < h <= 1)
                or x + w > 1.0001 or y + h > 1.0001):
            raise FfmpegError("擦除区域超出视频边界")
        px = max(1, min(width - 3, round(x * width)))
        py = max(1, min(height - 3, round(y * height)))
        result.append({
            "x": px, "y": py,
            "w": max(2, min(width - 1 - px, round(w * width))),
            "h": max(2, min(height - 1 - py, round(h * height))),
        })
    return result


async def erase_video_regions(
    source: str | Path,
    out: str | Path,
    regions: Sequence,
    *,
    start_ms: int | None = None,
    end_ms: int | None = None,
    settings=None,
) -> int:
    """串联 delogo 擦除矩形区域，保留音轨内容并输出 H.264/AAC MP4。"""
    info = await _probe(source, settings=settings)
    video = next(item for item in info["streams"] if item["codec_type"] == "video")
    rectangles = video_region_pixels(int(video["width"]), int(video["height"]), regions)
    duration_ms = max(1, round(float(info["format"]["duration"]) * 1000))
    start, end = (0 if start_ms is None else start_ms), (duration_ms if end_ms is None else end_ms)
    if (type(start) is not int or type(end) is not int or not 0 <= start < min(end, duration_ms)
            or end > 3_600_000):
        raise FfmpegError("擦除时间段无效或超出视频时长")
    end = min(end, duration_ms)
    time_filter = (
        f":enable='between(t,{start / 1000:.3f},{end / 1000:.3f})'"
        if start_ms is not None or end_ms is not None else ""
    )
    filters = [f"delogo=x={r['x']}:y={r['y']}:w={r['w']}:h={r['h']}{time_filter}" for r in rectangles]
    src_abs, target_abs = await asyncio.gather(
        asyncio.to_thread(os.path.abspath, source), asyncio.to_thread(os.path.abspath, out),
    )
    if src_abs == target_abs:
        raise FfmpegError("擦除结果必须使用独立的视频文件")
    audio = next((item for item in info["streams"] if item["codec_type"] == "audio"), None)
    args = [
        "-y", "-i", src_abs, "-map", "0:v:0", "-map", "0:a:0?", "-vf", ",".join(filters),
        "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
        "-c:a", "copy" if audio and audio.get("codec_name") == "aac" else "aac",
        "-movflags", "+faststart", target_abs,
    ]
    try:
        await _run("ffmpeg", args, settings=settings)
        return await probe_duration(target_abs, settings=settings)
    except BaseException:
        await asyncio.shield(asyncio.to_thread(Path(target_abs).unlink, missing_ok=True))
        raise


async def interpolate_video_frames(
    source: str | Path,
    out: str | Path,
    *,
    target_fps: int = 60,
    settings=None,
    deadline: float = 600.0,
) -> int:
    """使用 FFmpeg minterpolate 执行本地运动补偿插帧，规范输出 H.264 yuv420p（保留原音轨，无音轨时不强造音轨）。"""
    if target_fps != 60:
        raise FfmpegError("本地 FFmpeg 插帧当前仅支持 60fps 目标帧率")
    meta = await probe_video_metadata(source, settings=settings)
    if meta.duration_ms > MAX_INTERPOLATE_DURATION_MS:
        raise FfmpegError("本地 FFmpeg 插帧仅支持 60 秒以内的视频，更长视频请改用专有云端视频后处理模型")
    if meta.fps >= MAX_INTERPOLATE_SOURCE_FPS:
        raise FfmpegError(f"源视频帧率已达 {meta.fps:.1f}fps，无需再执行 60fps 插帧")
    src_abs, target_abs = await asyncio.gather(
        asyncio.to_thread(os.path.abspath, source),
        asyncio.to_thread(os.path.abspath, out),
    )
    if src_abs == target_abs:
        raise FfmpegError("插帧结果必须使用独立的视频文件")
    args = [
        "-y",
        "-i",
        src_abs,
        "-map",
        "0:v:0",
    ]
    if meta.has_audio:
        args += ["-map", "0:a:0", "-c:a", "aac", "-b:a", "192k"]
    else:
        args += ["-an"]
    args += [
        "-vf",
        f"minterpolate=fps={target_fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        target_abs,
    ]
    try:
        await _run("ffmpeg", args, deadline=deadline, settings=settings)
        return await probe_duration(target_abs, settings=settings)
    except BaseException:
        await asyncio.shield(asyncio.to_thread(Path(target_abs).unlink, missing_ok=True))
        raise


@dataclass(frozen=True)
class AudiobookChapterMark:
    chapter_id: int
    chapter_no: int
    title: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class AudiobookSubtitleEntry:
    start_ms: int
    end_ms: int
    text: str
    speaker: str | None = None


@dataclass(frozen=True)
class AudiobookSegment:
    path: Path
    text: str
    paragraph_start: int
    speaker: str | None = None


@dataclass(frozen=True)
class AudiobookChapterAudio:
    chapter_id: int
    chapter_no: int
    title: str
    segments: Sequence[AudiobookSegment]


@dataclass(frozen=True)
class AudiobookRenderResult:
    duration_ms: int
    chapter_marks: list[AudiobookChapterMark]
    entries: list[AudiobookSubtitleEntry]


def _single_line(value: str) -> str:
    return " ".join(value.replace("\x00", "").splitlines())


def escape_ffmetadata(value: str) -> str:
    return re.sub(r"[\\=;#]", lambda m: "\\" + m[0], _single_line(value))


def build_ffmetadata(book_title: str, chapters: Sequence[AudiobookChapterMark]) -> str:
    lines = [";FFMETADATA1", "title=" + escape_ffmetadata(book_title)]
    for chapter in chapters:
        lines.extend(["[CHAPTER]", "TIMEBASE=1/1000", f"START={chapter.start_ms}", f"END={chapter.end_ms}",
                      "title=" + escape_ffmetadata(chapter.title)])
    # 旧版 FFmpeg 即使遇到双反斜杠也会吞掉下一行。保留一个空行，隔离下一个章节头。
    return "".join(line + ("\n\n" if line.endswith("\\") else "\n") for line in lines)


def _subtitle_line(entry: AudiobookSubtitleEntry, include_speaker: bool) -> str:
    named = entry.speaker and entry.speaker not in {"@narrator", "@dialogue"}
    prefix = f"【{_single_line(entry.speaker)}】" if include_speaker and named else ""
    return prefix + _single_line(entry.text).strip()


def _srt_timestamp(ms: int) -> str:
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"


def build_srt_subtitles(entries: Sequence[AudiobookSubtitleEntry], *, include_speaker: bool = True) -> str:
    return "\n".join(
        f"{i}\n{_srt_timestamp(e.start_ms)} --> {_srt_timestamp(e.end_ms)}\n{_subtitle_line(e, include_speaker)}\n"
        for i, e in enumerate(entries, 1)
    )


def _lrc_timestamp(ms: int) -> str:
    return f"[{ms // 60000:02}:{ms // 1000 % 60:02}.{ms % 1000 // 10:02}]"


def build_lrc_subtitles(
    entries: Sequence[AudiobookSubtitleEntry], *, book_title: str, chapters: Sequence[AudiobookChapterMark],
    include_speaker: bool = True,
) -> str:
    lines = [f"[ti:{_single_line(book_title).replace(']', '］')}]"]
    next_chapter = 0
    for entry in entries:
        while next_chapter < len(chapters) and chapters[next_chapter].start_ms <= entry.start_ms:
            chapter = chapters[next_chapter]
            # 章标题不占用首句时间码，避免播放器将同一时间的两行互相覆盖。
            lines.append(f"【{_single_line(chapter.title)}】")
            next_chapter += 1
        lines.append(_lrc_timestamp(entry.start_ms) + _subtitle_line(entry, include_speaker))
    return "\n".join(lines) + "\n"


async def probe_audiobook_metadata(path: str | Path, *, settings=None) -> dict:
    raw = await _run("ffprobe", [
        "-show_entries", "format=duration:stream=codec_type,codec_name:chapter=start_time,end_time:chapter_tags=title",
        "-show_chapters", "-of", "json", await asyncio.to_thread(os.path.abspath, path),
    ], deadline=60, settings=settings)
    try:
        info = json.loads(raw)
        info["duration_ms"] = round(float(info["format"]["duration"]) * 1000)
        kinds = {stream["codec_type"] for stream in info["streams"]}
        if info["duration_ms"] <= 0 or "audio" not in kinds or "video" in kinds:
            raise ValueError
        for mark in info.get("chapters", []):
            mark["start_ms"] = round(float(mark["start_time"]) * 1000)
            mark["end_ms"] = round(float(mark["end_time"]) * 1000)
            mark["title"] = mark["tags"]["title"]
    except (ValueError, TypeError, KeyError, OverflowError) as exc:
        raise FfmpegError("无法读取有声书音轨、时长或章节书签") from exc
    return info


_AUDIO_RATE = 44100


def _silence(path: Path, frames: int) -> None:
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, _AUDIO_RATE, 0, "NONE", ""))
        out.writeframes(bytes(2 * frames))


def _wav_frames(path: Path) -> int:
    with wave.open(str(path), "rb") as audio:
        frames = audio.getnframes()
        if frames <= 0:
            raise FfmpegError("句段音频为空，无法生成有声书")
        return frames


async def _mp3_encoder(settings) -> str:
    encoders = await _run("ffmpeg", ["-encoders"], deadline=30, settings=settings)
    available = set(re.findall(rb"^\s*A\S{5}\s+(\w+)\s", encoders, re.M))
    for name in ("libmp3lame", "libshine", "mp3", "mp3_mf"):
        if name.encode() in available:
            return name
    raise FfmpegError("当前 FFmpeg 缺少 MP3 编码器，请使用包含 libmp3lame 的版本")


async def render_audiobook(
    chapters_audio: Sequence[AudiobookChapterAudio], out_path: str | Path, *, book_title: str,
    output_format: Literal["mp3", "m4b"], sentence_pause_ms: int = 220, paragraph_pause_ms: int = 480,
    chapter_pause_ms: int = 1000, settings=None,
) -> AudiobookRenderResult:
    if not chapters_audio or any(not chapter.segments for chapter in chapters_audio):
        raise FfmpegError("所选章节缺少可用的句段音频")
    if output_format not in ("mp3", "m4b") or min(sentence_pause_ms, paragraph_pause_ms, chapter_pause_ms) < 0:
        raise FfmpegError("有声书格式或停顿时长无效")
    target = Path(await asyncio.to_thread(os.path.abspath, out_path))
    marks: list[AudiobookChapterMark] = []
    entries: list[AudiobookSubtitleEntry] = []
    # 按解码出的实际 PCM 样本累加，仅在产生时间码时取整，避免长书上逐句漂移。
    samples = 0

    def timestamp() -> int:
        return round(samples * 1000 / _AUDIO_RATE)

    async with temporary_directory(prefix="reader-audio-", directory=target.parent) as work:
        files: list[str] = []
        normalized: dict[Path, tuple[str, int]] = {}
        silence: dict[int, str] = {}
        for number, chapter in enumerate(chapters_audio):
            start = timestamp()
            for index, segment in enumerate(chapter.segments):
                if segment.path not in normalized:
                    wav = work / f"{len(files)}.wav"
                    await _run("ffmpeg", [
                        "-y", "-i", await asyncio.to_thread(os.path.abspath, segment.path),
                        "-map", "0:a:0", "-vn", "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le", str(wav),
                    ], settings=settings)
                    normalized[segment.path] = wav.name, await asyncio.to_thread(_wav_frames, wav)
                name, frames = normalized[segment.path]
                files.append(name)
                begin = timestamp()
                samples += frames
                entries.append(AudiobookSubtitleEntry(begin, timestamp(), segment.text, segment.speaker))
                if index + 1 < len(chapter.segments):
                    same = segment.paragraph_start == chapter.segments[index + 1].paragraph_start
                    pause = sentence_pause_ms if same else paragraph_pause_ms
                else:
                    pause = chapter_pause_ms if number + 1 < len(chapters_audio) else 0
                if pause:
                    frames = round(pause * _AUDIO_RATE / 1000)
                    if frames not in silence:
                        wav = work / f"{len(files)}.wav"
                        await asyncio.to_thread(_silence, wav, frames)
                        silence[frames] = wav.name
                    files.append(silence[frames])
                    samples += frames
            marks.append(AudiobookChapterMark(chapter.chapter_id, chapter.chapter_no, _single_line(chapter.title),
                                              start, timestamp()))
        listing = work / "list.txt"
        await asyncio.to_thread(listing.write_text, "".join(f"file '{name}'\n" for name in files), encoding="ascii")
        args = ["-y", "-f", "concat", "-safe", "1", "-i", str(listing)]
        if output_format == "m4b":
            metadata = work / "meta.txt"
            await asyncio.to_thread(metadata.write_text, build_ffmetadata(book_title, marks), encoding="utf-8")
            args += ["-f", "ffmetadata", "-i", str(metadata), "-map", "0:a", "-map_metadata", "1", "-map_chapters", "1"]
            # 旧版读取续行后会多保留一个换行，使用独立的 metadata 参数恢复原值。
            for index, mark in enumerate(marks):
                if mark.title.endswith("\\"):
                    args += [f"-metadata:c:{index}", f"title={mark.title}"]
            if book_title.endswith("\\"):
                args += ["-metadata", f"title={_single_line(book_title)}"]
            # 与媒体服务的 ftyp 魔数识别一致，纯音频 MP4 使用 M4B 主品牌。
            codec = ["-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "-brand", "M4B ", "-f", "mp4"]
        else:
            encoder = await _mp3_encoder(settings)
            codec = ["-c:a", encoder, *(["-q:a", "4"] if encoder == "libmp3lame" else ["-b:a", "128k"]), "-f", "mp3"]
        await _run("ffmpeg", [*args, "-vn", "-ar", "44100", "-ac", "1", *codec, str(target)], settings=settings)
    info = await probe_audiobook_metadata(target, settings=settings)
    # MP3 的编码延迟和尾帧填充会令容器略长；字幕止于实际语音结束。
    if abs(info["duration_ms"] - timestamp()) > 80:
        raise FfmpegError("有声书总时长与句段时间轴不符")
    if output_format == "m4b":
        chapters = info.get("chapters", [])
        if len(chapters) != len(marks) or any(
            c["title"] != m.title or abs(c["start_ms"] - m.start_ms) > 1 or abs(c["end_ms"] - m.end_ms) > 1
            for c, m in zip(chapters, marks, strict=True)
        ):
            raise FfmpegError("有声书章节书签与句段时间轴不符")
    return AudiobookRenderResult(info["duration_ms"], marks, entries)

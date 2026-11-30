"""有界子进程封装；视频先归一化再拼接，不依赖媒体后端的本地路径。"""

import asyncio
import json
import logging
import math
import os
import shutil
import struct
from collections.abc import Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from app.core.errors import BadRequestError

logger = logging.getLogger(__name__)
_MAX_OUTPUT = 64 * 1024


class FfmpegError(BadRequestError):
    pass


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


async def _drain(reader) -> bytes:
    if reader is None:
        return b""
    result = bytearray()
    while chunk := await reader.read(8192):
        result.extend(chunk)
        if len(result) > _MAX_OUTPUT:
            del result[:-_MAX_OUTPUT]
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
    output = asyncio.create_task(_drain(process.stdout))
    errors = asyncio.create_task(_drain(process.stderr))
    try:
        try:
            async with asyncio.timeout(deadline):
                code = await process.wait()
                stdout, stderr = await asyncio.gather(output, errors)
        except TimeoutError as exc:
            raise FfmpegError("视频处理超时，请减少本次导出的分镜数量后重试") from exc
        if code:
            logger.warning("%s failed (exit=%s): %s", name, code, stderr[-4096:].decode("utf-8", errors="replace"))
            raise FfmpegError("视频处理失败，请检查分镜视频是否完整以及 FFmpeg 是否支持 H.264/AAC")
        return stdout
    finally:
        await asyncio.shield(_stop(process))
        await asyncio.gather(output, errors, return_exceptions=True)


async def _probe(path: str | Path, *, settings=None) -> dict:
    source = await asyncio.to_thread(os.path.abspath, path)
    raw = await _run("ffprobe", [
        "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", source,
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


async def render_timeline(
    clips: Sequence[TimelineClipSpec],
    audio_tracks: Sequence[TimelineAudioSpec],
    out: str | Path,
    *,
    width: int,
    height: int,
    fps: int = 30,
    settings=None,
) -> int:
    """多轨时间线混流渲染：单段裁剪/静音归一化 → 硬切或 xfade 转场 → 配音/BGM 混音 → H.264/AAC MP4。"""
    if not clips or len(clips) > 200:
        raise FfmpegError("时间线须包含 1 至 200 段视频片段")
    if len(audio_tracks) > 50:
        raise FfmpegError("音频轨数量上限为 50 条")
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
            if video_joined != normalized[0]:
                await asyncio.to_thread(shutil.copyfile, normalized[0], video_joined)
        elif not use_xfade:
            listing = Path(work) / "inputs.txt"
            await asyncio.to_thread(listing.write_text, "".join(f"file '{item.name}'\n" for item in normalized))
            await _run("ffmpeg", [
                "-y", "-f", "concat", "-safe", "1", "-i", str(listing), "-vf", f"fps={fps}",
                "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart",
                str(video_joined),
            ], settings=settings)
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
            v_filters.append(f"[{cur_v}]fps={fps},format=yuv420p[vout]")
            cur_v = "vout"
            graph = ";".join([*v_filters, *a_filters])
            xfade_args += [
                "-filter_complex", graph,
                "-map", f"[{cur_v}]", "-map", f"[{cur_a}]",
                "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
                "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart",
                str(video_joined),
            ]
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

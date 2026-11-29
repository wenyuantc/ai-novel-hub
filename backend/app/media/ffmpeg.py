"""有界子进程封装；视频先归一化再拼接，不依赖媒体后端的本地路径。"""

import asyncio
import json
import logging
import math
import os
import shutil
from collections.abc import Sequence
from contextlib import asynccontextmanager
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

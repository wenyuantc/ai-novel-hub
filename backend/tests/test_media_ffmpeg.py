"""用真实程序验证不同视频规格与音轨的归一化拼接。"""

import asyncio
import json
import shutil

import pytest

from app.core.config import Settings
from app.media import ffmpeg


async def clip(path, *, color, size, rate, sound=False):
    args = ["-f", "lavfi", "-i", f"color=c={color}:s={size}:r={rate}:d=0.6"]
    if sound:
        args += ["-f", "lavfi", "-i", "sine=frequency=500:duration=0.6", "-c:a", "aac"]
    await ffmpeg._run("ffmpeg", ["-y", *args, "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)])


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="需要 FFmpeg 与 FFprobe")
async def test_concat_normalizes_dimensions_frame_rate_and_missing_audio(tmp_path):
    first, second, result, poster = [tmp_path / name for name in ("a.mp4", "b.mp4", "out.mp4", "poster.jpg")]
    await clip(first, color="red", size="160x90", rate=24)
    await clip(second, color="blue", size="90x160", rate=15, sound=True)
    await ffmpeg.concat([first, second], result, width=320, height=180)
    assert 1100 <= await ffmpeg.probe_duration(result) <= 1500
    await ffmpeg.extract_poster(result, poster)
    assert poster.read_bytes().startswith(b"\xff\xd8")
    info = json.loads(await ffmpeg._run("ffprobe", [
        "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate", "-of", "json", str(result),
    ]))
    video = next(stream for stream in info["streams"] if stream["codec_type"] == "video")
    audio = next(stream for stream in info["streams"] if stream["codec_type"] == "audio")
    assert (video["width"], video["height"], video["r_frame_rate"], video["codec_name"]) == (320, 180, "30/1", "h264")
    assert audio["codec_name"] == "aac"
    assert not list(tmp_path.glob("drama-concat-*"))


async def test_missing_binary_has_clear_error(monkeypatch, tmp_path):
    monkeypatch.setenv("FFPROBE_BIN", str(tmp_path / "missing"))
    with pytest.raises(ffmpeg.FfmpegError, match="FFprobe.*安装|FFprobe.*路径"):
        await ffmpeg.probe_duration(tmp_path / "input.mp4")


async def test_settings_reads_binary_path_from_dotenv(tmp_path):
    dotenv = tmp_path / ".env"
    await asyncio.to_thread(dotenv.write_text, "FFPROBE_BIN=/configured-but-missing-ffprobe\n")
    settings = Settings(_env_file=dotenv)
    assert settings.ffprobe_bin == "/configured-but-missing-ffprobe"
    with pytest.raises(ffmpeg.FfmpegError, match="FFprobe"):
        await ffmpeg.probe_duration(tmp_path / "input.mp4", settings=settings)


async def test_timeout_terminates_child(monkeypatch):
    class Process:
        returncode = None
        stdout = None
        stderr = None
        killed = False

        async def wait(self):
            if not self.killed:
                await asyncio.Future()
            self.returncode = -15
            return self.returncode

        def terminate(self):
            self.killed = True

    process = Process()

    async def spawn(*args, **kwargs):
        return process

    monkeypatch.setattr(ffmpeg, "binary", lambda name, **kwargs: name)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    with pytest.raises(ffmpeg.FfmpegError, match="超时"):
        await ffmpeg._run("ffmpeg", [], deadline=0.01)
    assert process.killed


async def test_cancellation_terminates_child(monkeypatch):
    reached = asyncio.Event()
    stopped = asyncio.Event()

    class Process:
        returncode = None
        stdout = None
        stderr = None

        async def wait(self):
            reached.set()
            await stopped.wait()
            self.returncode = -15
            return self.returncode

        def terminate(self):
            stopped.set()

    async def spawn(*args, **kwargs):
        return Process()

    monkeypatch.setattr(ffmpeg, "binary", lambda name, **kwargs: name)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    worker = asyncio.create_task(ffmpeg._run("ffmpeg", []))
    await reached.wait()
    worker.cancel()
    with pytest.raises(asyncio.CancelledError):
        await worker
    assert stopped.is_set()

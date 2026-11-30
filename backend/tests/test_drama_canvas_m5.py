"""短剧画布 M5（时间线持久化、FFmpeg 多轨混流渲染与画布成片导出生命周期）测试。"""

import io
import math
import shutil
import struct
import subprocess
import wave
from pathlib import Path
from uuid import uuid4

import pytest

from app.media import ffmpeg
from tests.helpers import create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama

BASE = "/api/v1/plugins/drama"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def _make_wav_bytes(duration_sec: float = 0.8, sample_rate: int = 16000, freq: float = 440.0) -> bytes:
    nframes = int(duration_sec * sample_rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        frames = bytearray()
        for i in range(nframes):
            amp = int(10000 * math.sin(2.0 * math.pi * freq * i / sample_rate))
            frames.extend(struct.pack("<h", amp))
        wav.writeframes(bytes(frames))
    return buf.getvalue()


def _make_mp4_file(path: Path, *, duration_sec: float = 1.0, color: str = "blue") -> bytes:
    subprocess.run(
        [
            "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", f"color=c={color}:s=320x180:r=15:d={duration_sec}",
            "-f", "lavfi", "-i", f"sine=frequency=330:sample_rate=48000:duration={duration_sec}",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
            str(path),
        ],
        check=True,
    )
    return path.read_bytes()


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_ffmpeg_render_timeline_with_xfade_and_audio_mix(tmp_path):
    v1 = tmp_path / "v1.mp4"
    v2 = tmp_path / "v2.mp4"
    a1 = tmp_path / "bgm.wav"
    out = tmp_path / "final.mp4"
    _make_mp4_file(v1, duration_sec=1.2, color="navy")
    _make_mp4_file(v2, duration_sec=1.2, color="maroon")
    a1.write_bytes(_make_wav_bytes(1.0, freq=520.0))

    dur_ms = await ffmpeg.render_timeline(
        [
            ffmpeg.TimelineClipSpec(path=v1, trim_start_ms=100, trim_end_ms=1100, mute=False, transition="cut"),
            ffmpeg.TimelineClipSpec(
                path=v2, trim_start_ms=0, trim_end_ms=1000, mute=True, transition="fade", transition_ms=300
            ),
        ],
        [
            ffmpeg.TimelineAudioSpec(path=a1, offset_ms=150, volume=0.6, fade_in_ms=100, fade_out_ms=150, loop=True),
        ],
        out,
        width=320,
        height=180,
        fps=15,
    )
    assert out.exists() and out.stat().st_size > 1024
    # 1.0s + 1.0s - 0.3s xfade ≈ 1.7s
    assert 1200 <= dur_ms <= 2200


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_canvas_timeline_export_lifecycle(client, system_admin, tmp_path):
    await _enable_drama(system_admin)
    await register(client)
    proj = await create_project(client, title="成片时间线测试")
    series = (await client.post(f"{BASE}/projects/{proj['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "剪辑画布"})).json()
    cid = canvas["id"]

    v1_id = str(uuid4())
    v2_id = str(uuid4())
    a1_id = str(uuid4())

    saved = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": canvas["revision"],
            "ops": [
                {"op": "add_node", "id": v1_id, "type": "video", "x": 0, "y": 0, "text": "镜头一"},
                {"op": "add_node", "id": v2_id, "type": "video", "x": 360, "y": 0, "text": "镜头二"},
                {"op": "add_node", "id": a1_id, "type": "audio", "x": 180, "y": 300, "text": "背景配乐"},
            ],
        },
    )
    assert saved.status_code == 200, saved.text
    rev = saved.json()["revision"]

    mp4_1 = _make_mp4_file(tmp_path / "shot1.mp4", duration_sec=1.0, color="darkgreen")
    mp4_2 = _make_mp4_file(tmp_path / "shot2.mp4", duration_sec=1.0, color="darkblue")
    wav_1 = _make_wav_bytes(0.8, freq=440.0)

    r1 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{v1_id}/upload", files={"file": ("shot1.mp4", mp4_1, "video/mp4")}
    )
    r2 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{v2_id}/upload", files={"file": ("shot2.mp4", mp4_2, "video/mp4")}
    )
    ra = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{a1_id}/upload", files={"file": ("bgm.wav", wav_1, "audio/wav")}
    )
    assert r1.status_code == 201 and r2.status_code == 201 and ra.status_code == 201

    # 保存时间线草稿到画布
    timeline = {
        "clips": [
            {"id": "c1", "node_id": v1_id, "trim_start_ms": 0, "trim_end_ms": None, "mute": False, "transition": "cut"},
            {
                "id": "c2",
                "node_id": v2_id,
                "trim_start_ms": 0,
                "trim_end_ms": 900,
                "mute": False,
                "transition": "dissolve",
                "transition_ms": 250,
            },
        ],
        "audio_tracks": [
            {"id": "a1", "node_id": a1_id, "track_type": "bgm", "offset_ms": 0, "volume": 0.4, "loop": True},
        ],
    }
    saved_tl = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": rev, "ops": [{"op": "set_timeline", "timeline": timeline}]},
    )
    assert saved_tl.status_code == 200, saved_tl.text
    assert len(saved_tl.json()["timeline"]["clips"]) == 2

    # 发起画布多轨成片导出（不传 clips 时自动沿用画布时间线草稿）
    exp_res = await client.post(f"{BASE}/canvases/{cid}/exports", json={"resolution": "480p"})
    assert exp_res.status_code == 202, exp_res.text
    done = await wait_task(client, exp_res.json(), within=30)
    assert done["status"] == "succeeded", done

    exports_list = (await client.get(f"{BASE}/canvases/{cid}/exports")).json()
    assert len(exports_list) == 1
    item = exports_list[0]
    assert item["status"] == "ready"
    assert item["duration_ms"] >= 1000
    assert item["media_object_id"]

    # 下载成片 MP4 验证非空
    media_resp = await client.get(f"/api/v1/media/{item['media_object_id']}")
    assert media_resp.status_code == 200 and len(media_resp.content) > 1024

    # 删除导出记录并验证列表为空
    del_resp = await client.delete(f"{BASE}/canvases/{cid}/exports/{item['id']}")
    assert del_resp.status_code == 204
    assert (await client.get(f"{BASE}/canvases/{cid}/exports")).json() == []

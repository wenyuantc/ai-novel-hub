"""字幕轨安全烧录、备份往返与双引擎视频擦除的后端契约。"""

import asyncio
import base64
import json
import logging
import shutil
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from PIL import Image, ImageChops, ImageStat
from pydantic import ValidationError
from sqlalchemy import select

from app.ai.providers.base import AIProviderError
from app.ai.providers.video_erase import HttpVideoEraseProvider, build_binary_mask_png
from app.core.errors import BadRequestError
from app.media import ffmpeg
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasExport
from app.plugins.drama.canvas_schemas import (
    CanvasExportCreate,
    CanvasExportTaskRequest,
    CanvasTimelineIn,
    CanvasVideoEraseRequest,
    OpSetTimeline,
    TimelineSubtitleIn,
)
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_ai_config, create_project, register, task_params, wait_task
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_drama_canvas_m5 import _make_wav_bytes
from tests.test_project_transfer import _backup, _import, _without_author_notes

BASE = "/api/v1/plugins/drama"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
requires_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="需要 FFmpeg 与 FFprobe")
SUBTITLE = {
    "id": "subtitle-1",
    "text": "月色落在钟楼上\n我们出发吧！",
    "start_ms": 100,
    "end_ms": 1000,
    "speaker": "苏棠",
    "font_size": 72,
    "color": "#F4D35E",
    "outline_color": "#153045",
    "position": "bottom",
    "margin_v": 36,
    "bg_opacity": 0.6,
}
REGION = {"x": 0.25, "y": 0.6, "w": 0.5, "h": 0.3}


@pytest.fixture
def settings_overrides(request):
    return getattr(request, "param", {})


def _subtitle(**values):
    return TimelineSubtitleIn.model_validate({**SUBTITLE, **values})


def test_subtitle_schema_normalizes_text_colors_and_old_timeline_contract():
    subtitle = _subtitle(text=" \x00\x1b你好\r\n世界\x7f ", speaker=" 苏棠 ", color="#ff00aB")
    assert subtitle.text == "你好\n世界"
    assert subtitle.speaker == "苏棠"
    assert subtitle.color == "#FF00AB"
    assert OpSetTimeline(op="set_timeline", timeline={}).timeline.model_dump() == {
        "clips": [],
        "audio_tracks": [],
        "subtitles": [],
    }
    old = OpSetTimeline(op="set_timeline", timeline={"clips": [], "audio_tracks": []})
    assert old.timeline.subtitles == []
    assert CanvasExportCreate().subtitles is None
    assert CanvasExportCreate(subtitles=[]).subtitles == []
    assert CanvasTimelineIn(subtitles=[subtitle]).subtitles == [subtitle]


@pytest.mark.parametrize(
    "changes",
    [
        {"id": ""},
        {"id": "i" * 65},
        {"text": " \x00\x1b\t "},
        {"text": "字" * 1001},
        {"start_ms": -1},
        {"end_ms": 100},
        {"end_ms": 99},
        {"end_ms": 3_600_001},
        {"color": "white"},
        {"color": "#fff"},
        {"outline_color": "#GG0000"},
        {"font_size": 11},
        {"font_size": 97},
        {"speaker": "名" * 65},
        {"position": "left"},
        {"margin_v": 361},
        {"bg_opacity": -0.1},
        {"bg_opacity": 1.1},
        {"bg_opacity": float("nan")},
        {"bg_opacity": float("inf")},
        {"unexpected": True},
    ],
    ids=[
        "empty-id",
        "long-id",
        "empty-cleaned-text",
        "long-text",
        "negative-start",
        "equal-time",
        "reversed-time",
        "late-end",
        "named-color",
        "short-color",
        "invalid-outline",
        "small-font",
        "large-font",
        "long-speaker",
        "invalid-position",
        "large-margin",
        "negative-opacity",
        "large-opacity",
        "nan-opacity",
        "inf-opacity",
        "extra",
    ],
)
def test_subtitle_schema_rejects_invalid_fields(changes):
    with pytest.raises(ValidationError):
        _subtitle(**changes)


@pytest.mark.parametrize(
    "model", [CanvasTimelineIn, CanvasExportCreate, CanvasExportTaskRequest], ids=["timeline", "export", "task"]
)
def test_subtitle_lists_have_a_500_item_limit(model):
    required = (
        {"project_id": 1, "series_id": 1, "canvas_id": 1, "clips": [{"id": "c", "node_id": str(uuid4())}]}
        if model is CanvasExportTaskRequest
        else {}
    )
    assert len(model(**required, subtitles=[SUBTITLE] * 500).subtitles) == 500
    with pytest.raises(ValidationError):
        model(**required, subtitles=[SUBTITLE] * 501)


@pytest.mark.parametrize(
    "values",
    [
        {"regions": []},
        {"regions": [REGION] * 9},
        {"regions": [{**REGION, "x": -0.01}]},
        {"regions": [{**REGION, "w": 0}]},
        {"regions": [{**REGION, "x": 0.8}]},
        {"regions": [{**REGION, "y": float("nan")}]},
        {"start_ms": 900, "end_ms": 500},
        {"mode": "shell"},
        {"output_mode": "overwrite"},
    ],
    ids=["no-regions", "too-many-regions", "negative-x", "zero-width", "off-canvas", "nan", "time", "mode", "output"],
)
def test_video_erase_schema_rejects_invalid_regions_and_times(values):
    with pytest.raises(ValidationError):
        CanvasVideoEraseRequest.model_validate({"regions": [REGION], **values})


def test_ass_styles_are_deduplicated_scaled_and_injection_safe():
    plain = ffmpeg.TimelineSubtitleSpec(
        id="one",
        text="第一行\n第二行",
        start_ms=123,
        end_ms=1501,
        color="#123456",
        outline_color="#ABCDEF",
        font_size=48,
    )
    dangerous = replace(
        plain,
        id="two",
        text="{\\pos(0,0)}literal\\Nand\\hand\\n\x00\x1b",
        speaker="演员,{\\an8}",
    )
    boxed = replace(plain, id="three", position="top", bg_opacity=0.5, margin_v=90)
    middle = replace(plain, id="four", position="middle")
    document = ffmpeg.build_ass_document([plain, dangerous, boxed, middle], width=1280, height=720)
    assert "PlayResX: 1280" in document and "PlayResY: 720" in document
    lines = document.splitlines()
    fields = next(line for line in lines if line.startswith("Format: Name,")).removeprefix("Format: ").split(",")
    styles = [
        dict(zip(fields, line.removeprefix("Style: ").split(","), strict=True))
        for line in lines
        if line.startswith("Style: ")
    ]
    assert len(styles) == 3
    assert {style["Alignment"] for style in styles} == {"2", "5", "8"}
    assert styles[0]["PrimaryColour"] == "&H00563412"
    assert styles[0]["OutlineColour"] == "&H00EFCDAB"
    assert styles[0]["Fontsize"] == "48"
    boxed_style = next(style for style in styles if style["BorderStyle"] == "3")
    assert boxed_style["BackColour"] == "&H80000000"
    assert boxed_style["OutlineColour"] == "&H80000000"
    assert boxed_style["MarginV"] == "90"
    events = [line for line in lines if line.startswith("Dialogue: ")]
    assert len(events) == 4 and ",0:00:00.12,0:00:01.51," in events[0]
    assert "第一行\\N第二行" in events[0]
    assert "{" not in events[1] and "}" not in events[1]
    assert "\\N" not in events[1] and "\\h" not in events[1] and "\\n" not in events[1]
    assert "\x00" not in document and "\x1b" not in document
    assert "｛" in events[1] and "literal" in events[1]


@pytest.mark.parametrize(
    ("families", "expected"),
    [
        ("WenQuanYi Micro Hei\nNoto Sans CJK SC\nPingFang SC\n", ("Noto Sans CJK SC", True)),
        (".Hidden Font\nLastResort\n", ("Sans", False)),
        ("Custom CJK Family\n", ("Custom CJK Family", True)),
    ],
    ids=["cjk-priority", "hidden-fonts-ignored", "other-cjk-family"],
)
async def test_subtitle_font_discovery_uses_cjk_priority_and_cached_safe_fallback(monkeypatch, families, expected):
    calls = []

    class Process:
        returncode = 0

        def __init__(self):
            self.stdout, self.stderr = asyncio.StreamReader(), asyncio.StreamReader()
            self.stdout.feed_data(families.encode())
            self.stdout.feed_eof()
            self.stderr.feed_eof()

        async def wait(self):
            return 0

    async def spawn(*args, **kwargs):
        calls.append(args)
        return Process()

    monkeypatch.setattr(ffmpeg, "_SUBTITLE_FONT_CACHE", None)
    monkeypatch.setattr(ffmpeg.shutil, "which", lambda name: "/usr/bin/fc-list")
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    assert await ffmpeg._resolve_subtitle_font() == expected
    assert await ffmpeg._resolve_subtitle_font() == expected
    assert calls == [("/usr/bin/fc-list", ":lang=zh", "family")]


async def test_subtitle_font_discovery_without_fontconfig_falls_back_to_sans(monkeypatch, caplog):
    monkeypatch.setattr(ffmpeg, "_SUBTITLE_FONT_CACHE", None)
    monkeypatch.setattr(ffmpeg.shutil, "which", lambda name: None)
    assert await ffmpeg._resolve_subtitle_font() == ("Sans", False)
    assert "fontconfig" in caplog.text


async def _video(path, *, color="navy", duration=1.2, watermark=False):
    video_filter = "drawbox=x=104:y=120:w=100:h=20:color=white:t=fill" if watermark else "null"
    await ffmpeg._run(
        "ffmpeg",
        [
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"color=c={color}:s=320x180:r=20:d={duration}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={duration}",
            "-vf",
            video_filter,
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            str(path),
        ],
    )
    return path.read_bytes()


async def _frame(path, seconds):
    data = await ffmpeg._run(
        "ffmpeg",
        [
            "-ss",
            str(seconds),
            "-i",
            str(path),
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-c:v",
            "png",
            "pipe:1",
        ],
    )
    with Image.open(BytesIO(data)) as image:
        return image.convert("RGB")


def _track_directories(monkeypatch):
    directories = []
    original = ffmpeg.temporary_directory

    @asynccontextmanager
    async def tracked(*args, **kwargs):
        async with original(*args, **kwargs) as directory:
            directories.append(Path(directory))
            yield directory

    monkeypatch.setattr(ffmpeg, "temporary_directory", tracked)
    return directories


@requires_ffmpeg
@pytest.mark.parametrize("join", ["single", "concat", "xfade"])
async def test_real_subtitle_burn_changes_pixels_preserves_audio_duration_and_cleans_temp(tmp_path, monkeypatch, join):
    # 特殊目录名同时验证滤镜的文件路径转义；文案始终只进入 ASS 文件。
    root = tmp_path / "字幕 ' [安全],;:"
    root.mkdir()
    paths = [root / f"source-{index}.mp4" for index in range(3)]
    for path, color in zip(paths, ["navy", "maroon", "darkgreen"], strict=True):
        await _video(path, color=color)
    clips = [ffmpeg.TimelineClipSpec(path=path) for path in paths[: 1 if join == "single" else 3]]
    if join == "xfade":
        clips[1] = replace(clips[1], transition="fade", transition_ms=200)
        clips[2] = replace(clips[2], transition="dissolve", transition_ms=200)
    audio = root / "bgm.wav"
    audio.write_bytes(_make_wav_bytes(duration_sec=0.6))
    tracks = [ffmpeg.TimelineAudioSpec(path=audio, offset_ms=50, loop=True, volume=0.4)]
    baseline = root / "plain.mp4"
    rendered = root / "burned.mp4"
    directories = _track_directories(monkeypatch)
    baseline_duration = await ffmpeg.render_timeline(clips, tracks, baseline, width=320, height=180, fps=20)
    subtitles = [
        ffmpeg.TimelineSubtitleSpec(
            **_subtitle(
                text="中文第一句 {\\an8} \\N",
                start_ms=100,
                end_ms=900,
                font_size=80,
            ).model_dump()
        ),
        ffmpeg.TimelineSubtitleSpec(
            **_subtitle(
                id="second",
                text="多样式字幕",
                start_ms=1000,
                end_ms=2000,
                position="top",
                color="#00FF00",
                bg_opacity=0,
                font_size=80,
            ).model_dump()
        ),
        ffmpeg.TimelineSubtitleSpec(
            **_subtitle(
                id="third",
                text="剧情继续",
                start_ms=2200,
                end_ms=3000,
                position="middle",
                font_size=80,
            ).model_dump()
        ),
    ]
    warnings = []
    duration = await ffmpeg.render_timeline(
        clips,
        tracks,
        rendered,
        width=320,
        height=180,
        fps=20,
        subtitles=subtitles,
        subtitle_burn_warnings=warnings,
    )
    assert isinstance(duration, int) and not warnings
    expected = 1200 if join == "single" else 3200 if join == "xfade" else 3600
    assert abs(duration - expected) <= 200
    assert abs(duration - baseline_duration) <= 100
    info = json.loads(
        await ffmpeg._run(
            "ffprobe",
            [
                "-show_entries",
                "stream=codec_type,codec_name,width,height",
                "-of",
                "json",
                str(rendered),
            ],
        )
    )
    assert {stream["codec_name"] for stream in info["streams"]} >= {"h264", "aac"}
    for at in [0.5] if join == "single" else [0.5, 1.5, 2.5]:
        plain_frame, burned_frame = await _frame(baseline, at), await _frame(rendered, at)
        difference = ImageChops.difference(plain_frame, burned_frame).convert("L")
        assert sum(difference.histogram()[41:]) > 50
    assert directories and all(not path.exists() for path in directories)
    assert not list(root.rglob("*.ass"))


@requires_ffmpeg
@pytest.mark.parametrize(
    "diagnostic", ["No such filter: 'subtitles'", "Fontconfig error: Cannot load default config file"]
)
async def test_subtitle_environment_failure_falls_back_and_cleans(tmp_path, monkeypatch, caplog, diagnostic):
    source, output = tmp_path / "source.mp4", tmp_path / "output.mp4"
    await _video(source)
    directories = _track_directories(monkeypatch)
    original = ffmpeg._run
    burned_attempts = []

    async def run(name, args, **kwargs):
        if any("subtitles=" in str(arg) for arg in args):
            burned_attempts.append(list(args))
            raise ffmpeg.FfmpegError("视频处理失败", stderr=diagnostic)
        return await original(name, args, **kwargs)

    monkeypatch.setattr(ffmpeg, "_run", run)
    warnings = []
    duration = await ffmpeg.render_timeline(
        [ffmpeg.TimelineClipSpec(path=source)],
        [],
        output,
        width=320,
        height=180,
        subtitles=[ffmpeg.TimelineSubtitleSpec(**SUBTITLE)],
        subtitle_burn_warnings=warnings,
    )
    assert 1000 <= duration <= 1500 and output.exists()
    assert len(burned_attempts) == 1 and len(warnings) == 1
    assert "字幕" in warnings[0] and "字幕" in caplog.text
    assert directories and all(not path.exists() for path in directories)


@requires_ffmpeg
@pytest.mark.parametrize("cancel", [False, True], ids=["ordinary-failure", "cancellation"])
async def test_subtitle_non_environment_failure_is_not_swallowed_and_always_cleans(tmp_path, monkeypatch, cancel):
    source, output = tmp_path / "source.mp4", tmp_path / "output.mp4"
    await _video(source)
    directories = _track_directories(monkeypatch)
    original = ffmpeg._run
    reached = asyncio.Event()

    async def run(name, args, **kwargs):
        if any("subtitles=" in str(arg) for arg in args):
            reached.set()
            if cancel:
                await asyncio.Future()
            raise ffmpeg.FfmpegError("磁盘空间不足", stderr="No space left on device")
        return await original(name, args, **kwargs)

    monkeypatch.setattr(ffmpeg, "_run", run)
    warnings = []
    task = asyncio.create_task(
        ffmpeg.render_timeline(
            [ffmpeg.TimelineClipSpec(path=source)],
            [],
            output,
            width=320,
            height=180,
            subtitles=[ffmpeg.TimelineSubtitleSpec(**SUBTITLE)],
            subtitle_burn_warnings=warnings,
        )
    )
    if cancel:
        await asyncio.wait_for(reached.wait(), timeout=10)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(ffmpeg.FfmpegError, match="磁盘空间不足"):
            await task
    assert not warnings
    assert directories and all(not path.exists() for path in directories)


def test_binary_mask_is_pixel_aligned_and_client_mask_is_nearest_neighbor_binary():
    region = {"x": 0.25, "y": 0.2, "w": 0.5, "h": 0.4}
    with Image.open(BytesIO(build_binary_mask_png(100, 50, [region]))) as mask:
        assert mask.size == (100, 50)
        gray = mask.convert("L")
        assert gray.getpixel((24, 10)) == 0 and gray.getpixel((25, 10)) == 255
        assert gray.getpixel((74, 29)) == 255 and gray.getpixel((75, 30)) == 0
        assert set(gray.tobytes()) == {0, 255}
    client_mask = Image.new("L", (2, 2), 0)
    client_mask.putpixel((1, 0), 255)
    content = BytesIO()
    client_mask.save(content, "PNG")
    data_url = "data:image/png;base64," + base64.b64encode(content.getvalue()).decode()
    with Image.open(BytesIO(build_binary_mask_png(100, 50, [region], data_url))) as mask:
        gray = mask.convert("L")
        assert gray.size == (100, 50) and set(gray.tobytes()) == {0, 255}
        assert gray.getpixel((75, 5)) == 255 and gray.getpixel((25, 5)) == 0


@requires_ffmpeg
async def test_delogo_clamps_full_frame_and_respects_time_window_and_audio(tmp_path):
    source, erased, clamped = [tmp_path / name for name in ("logo.mp4", "erased.mp4", "edge.mp4")]
    await _video(source, watermark=True)
    duration = await ffmpeg.erase_video_regions(
        source,
        erased,
        [REGION, {"x": 0.02, "y": 0.05, "w": 0.1, "h": 0.1}],
        start_ms=400,
        end_ms=900,
    )
    assert abs(duration - await ffmpeg.probe_duration(source)) <= 100
    before = (await _frame(erased, 0.2)).crop((110, 123, 198, 136)).convert("L")
    during = (await _frame(erased, 0.6)).crop((110, 123, 198, 136)).convert("L")
    assert ImageStat.Stat(before).mean[0] > 200
    assert ImageStat.Stat(during).mean[0] < 100
    await ffmpeg.erase_video_regions(source, clamped, [{"x": 0, "y": 0, "w": 1, "h": 1}])
    assert clamped.exists() and await ffmpeg.probe_duration(clamped) >= 1000
    original_audio = await ffmpeg._run(
        "ffmpeg", ["-i", str(source), "-map", "0:a", "-c:a", "copy", "-f", "adts", "pipe:1"]
    )
    output_audio = await ffmpeg._run(
        "ffmpeg", ["-i", str(erased), "-map", "0:a", "-c:a", "copy", "-f", "adts", "pipe:1"]
    )
    assert output_audio == original_audio


async def _canvas(client, system_admin):
    await _enable_drama(system_admin)
    await register(client)
    project = await create_project(client, title="字幕擦除作品")
    response = await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "测试剧"})
    assert response.status_code == 201, response.text
    series = response.json()
    response = await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "字幕画布"})
    assert response.status_code == 201, response.text
    return project, series, response.json()


@pytest.fixture
async def video_canvas(client, system_admin, tmp_path):
    if not HAS_FFMPEG:
        pytest.skip("需要 FFmpeg 与 FFprobe")
    project, series, canvas = await _canvas(client, system_admin)
    node_id = str(uuid4())
    added = await client.post(
        f"{BASE}/canvases/{canvas['id']}/ops",
        json={
            "revision": 0,
            "ops": [{"op": "add_node", "id": node_id, "type": "video", "x": 0, "y": 0}],
        },
    )
    assert added.status_code == 200, added.text
    source = tmp_path / "source.mp4"
    video = await _video(source, watermark=True)
    uploaded = await client.post(
        f"{BASE}/canvases/{canvas['id']}/nodes/{node_id}/upload",
        files={
            "file": ("source.mp4", video, "video/mp4"),
        },
    )
    assert uploaded.status_code == 201, uploaded.text
    return {
        "project": project,
        "series": series,
        "canvas": added.json(),
        "node_id": node_id,
        "upload": uploaded.json(),
        "source": source,
        "video": video,
    }


async def _erase(client, target, **values):
    return await client.post(
        f"{BASE}/canvases/{target['canvas']['id']}/nodes/{target['node_id']}/erase-video",
        json={"regions": [REGION], **values},
    )


async def _detail(client, target):
    response = await client.get(f"{BASE}/canvases/{target['canvas']['id']}")
    assert response.status_code == 200, response.text
    return response.json()


async def test_local_erase_http_creates_independent_version_and_history_can_switch(client, video_canvas):
    target = video_canvas
    capabilities = await client.get(f"{BASE}/canvases/{target['canvas']['id']}/video-erase/capabilities")
    assert capabilities.status_code == 200, capabilities.text
    assert capabilities.json() == {
        "ffmpeg_delogo": True,
        "deployment_external_api": False,
        "supports_openai_compat_config": True,
    }
    started = await _erase(client, target, start_ms=200, end_ms=1000)
    assert started.status_code == 202, started.text
    assert started.json()["kind"] == "drama.canvas_video_erase"
    done = await wait_task(client, started.json(), within=30)
    assert done["status"] == "succeeded", done
    detail = await _detail(client, target)
    assert detail["revision"] == target["canvas"]["revision"]
    node = next(node for node in detail["nodes"] if node["id"] == target["node_id"])
    edited = node["current_result"]
    assert edited["id"] != target["upload"]["id"]
    assert (edited["kind"], edited["source"], edited["status"]) == ("video", "edited", "ready")
    assert edited["media_object_id"] != target["upload"]["media_object_id"]
    assert edited["poster_object_id"] and edited["duration_ms"] >= 1000
    assert (await client.get(f"/api/v1/media/{edited['media_object_id']}")).is_success
    assert (await client.get(f"/api/v1/media/{edited['poster_object_id']}")).is_success
    history = (await client.get(f"{BASE}/canvases/{detail['id']}/nodes/{node['id']}/results")).json()
    assert {entry["id"] for entry in history} == {edited["id"], target["upload"]["id"]}
    switched = await client.post(
        f"{BASE}/canvases/{detail['id']}/ops",
        json={
            "revision": detail["revision"],
            "ops": [
                {
                    "op": "set_current_result",
                    "node_id": node["id"],
                    "result_id": target["upload"]["id"],
                }
            ],
        },
    )
    assert switched.status_code == 200, switched.text
    original = next(node for node in switched.json()["nodes"] if node["id"] == target["node_id"])
    assert original["current_result_id"] == target["upload"]["id"]


@pytest.mark.parametrize("reference", [False, True], ids=["ordinary-new-node", "readonly-shot-forces-new-node"])
async def test_erase_derives_new_video_node_and_leaves_source_unchanged(client, video_canvas, reference):
    target = deepcopy(video_canvas)
    if reference:
        episode = (
            await client.post(f"{BASE}/series/{target['series']['id']}/episodes", json={"title": "第一集"})
        ).json()
        shot = (await client.post(f"{BASE}/episodes/{episode['id']}/shots", json={"title": "镜头"})).json()
        promoted = await client.post(
            f"{BASE}/canvases/{target['canvas']['id']}/nodes/{target['node_id']}/promote",
            json={"target_type": "shot", "target_id": shot["id"]},
        )
        assert promoted.status_code == 201, promoted.text
        selected = await client.patch(
            f"{BASE}/shot-videos/{promoted.json()['shot_video_id']}", json={"is_selected": True}
        )
        assert selected.status_code == 200, selected.text
        reference_id = str(uuid4())
        added = await client.post(
            f"{BASE}/canvases/{target['canvas']['id']}/ops",
            json={
                "revision": target["canvas"]["revision"],
                "ops": [
                    {
                        "op": "add_node",
                        "id": reference_id,
                        "type": "video",
                        "x": 400,
                        "y": 0,
                        "ref_type": "shot",
                        "ref_id": shot["id"],
                    }
                ],
            },
        )
        assert added.status_code == 200, added.text
        target["canvas"] = added.json()
        target["node_id"] = reference_id
    before = await _detail(client, target)
    response = await _erase(client, target, output_mode="new_version" if reference else "new_node")
    assert response.status_code == 202, response.text
    done = await wait_task(client, response.json(), within=30)
    assert done["status"] == "succeeded", done
    after = await _detail(client, target)
    old_ids = {node["id"] for node in before["nodes"]}
    new_nodes = [node for node in after["nodes"] if node["id"] not in old_ids]
    assert len(new_nodes) == 1
    assert new_nodes[0]["type"] == "video" and new_nodes[0]["ref_type"] is None
    assert new_nodes[0]["current_result"]["source"] == "edited"
    original = next(node for node in after["nodes"] if node["id"] == target["node_id"])
    old = next(node for node in before["nodes"] if node["id"] == target["node_id"])
    assert original["current_result_id"] == old["current_result_id"]
    assert original["reference"] == old["reference"]


async def _invite(client, guest, project_id, *, username, role, allow_owner_ai=False):
    await register(guest, username)
    invitation = await client.post(
        f"/api/v1/projects/{project_id}/collaborators",
        json={
            "username": username,
            "role": role,
            "allow_owner_ai": allow_owner_ai,
        },
    )
    assert invitation.status_code == 201, invitation.text
    item = invitation.json()
    accepted = await guest.post(
        f"/api/v1/collaboration/invitations/project/{item['invitation_id']}/accept",
        json={
            "expected_revision": item["revision"],
        },
    )
    assert accepted.is_success, accepted.text
    return item


async def test_erase_permissions_viewer_and_stranger_isolation_and_editor_local_use(client, make_client, video_canvas):
    target = video_canvas
    viewer, editor, stranger = make_client(), make_client(), make_client()
    await _invite(client, viewer, target["project"]["id"], username="erase-viewer", role="viewer")
    await _invite(client, editor, target["project"]["id"], username="erase-editor", role="editor")
    await register(stranger, "erase-stranger")
    capability_url = f"{BASE}/canvases/{target['canvas']['id']}/video-erase/capabilities"
    assert (await viewer.get(capability_url)).status_code == 200
    assert (await _erase(viewer, target)).status_code == 403
    assert (await stranger.get(capability_url)).status_code == 404
    assert (await _erase(stranger, target)).status_code == 404
    started = await _erase(editor, target)
    assert started.status_code == 202, started.text
    assert (await wait_task(editor, started.json(), within=30))["status"] == "succeeded"


@pytest.mark.parametrize("output_mode", ["new_version", "new_node"])
async def test_busy_erase_blocks_delete_duplicate_and_cancel_preserves_history(
    app, client, video_canvas, monkeypatch, output_mode
):
    target = video_canvas
    reached = asyncio.Event()
    directories = _track_directories(monkeypatch)

    async def held(source, output, regions, **kwargs):
        reached.set()
        await asyncio.Future()

    monkeypatch.setattr(ffmpeg, "erase_video_regions", held)
    response = await _erase(client, target, output_mode=output_mode)
    assert response.status_code == 202, response.text
    task = response.json()
    await asyncio.wait_for(reached.wait(), timeout=10)
    assert (await _erase(client, target)).status_code == 409
    current = await _detail(client, target)
    deleted = await client.post(
        f"{BASE}/canvases/{target['canvas']['id']}/ops",
        json={
            "revision": current["revision"],
            "ops": [{"op": "delete_node", "id": target["node_id"]}],
        },
    )
    assert deleted.status_code == 409, deleted.text
    assert (await client.delete(f"{BASE}/canvas-results/{target['upload']['id']}")).status_code == 409
    cancelled = await client.post(f"/api/v1/tasks/{task['id']}/cancel", params=task_params(task))
    assert cancelled.is_success, cancelled.text
    assert (await wait_task(client, task))["status"] == "cancelled"
    detail = await _detail(client, target)
    assert (
        next(node for node in detail["nodes"] if node["id"] == target["node_id"])["current_result_id"]
        == target["upload"]["id"]
    )
    history = (await client.get(f"{BASE}/canvases/{detail['id']}/nodes/{target['node_id']}/results")).json()
    if output_mode == "new_version":
        assert {entry["status"] for entry in history} == {"ready", "cancelled"}
    else:
        assert [entry["status"] for entry in history] == ["ready"]
        derived = next(node for node in detail["nodes"] if node["id"] != target["node_id"])
        derived_history = (await client.get(f"{BASE}/canvases/{detail['id']}/nodes/{derived['id']}/results")).json()
        assert [entry["status"] for entry in derived_history] == ["cancelled"]
    assert directories and all(not directory.exists() for directory in directories)
    async with app.state.sessionmaker() as db:
        unpublished = list(
            await db.scalars(
                select(MediaObject).where(
                    MediaObject.kind == "video",
                    MediaObject.id != target["upload"]["media_object_id"],
                    MediaObject.deleted_at.is_(None),
                )
            )
        )
    assert unpublished == []


async def test_timeline_backup_v22_roundtrip_remaps_video_audio_and_preserves_subtitles_and_timestamp(
    app, client, system_admin
):
    project, _, canvas = await _canvas(client, system_admin)
    video_id, audio_id = str(uuid4()), str(uuid4())
    timeline = {
        "clips": [{"id": "clip-1", "node_id": video_id, "trim_start_ms": 200, "trim_end_ms": 900}],
        "audio_tracks": [{"id": "audio-1", "node_id": audio_id, "offset_ms": 100, "volume": 0.4, "loop": True}],
        "subtitles": [SUBTITLE, {**SUBTITLE, "id": "subtitle-2", "text": "对白二", "position": "top"}],
    }
    saved = await client.post(
        f"{BASE}/canvases/{canvas['id']}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": video_id, "type": "video", "x": 0, "y": 0},
                {"op": "add_node", "id": audio_id, "type": "audio", "x": 0, "y": 250},
                {"op": "set_timeline", "timeline": timeline},
            ],
        },
    )
    assert saved.status_code == 200, saved.text
    saved_timeline = saved.json()["timeline"]
    exported = await _backup(client, project["id"])
    assert (exported["version"], exported["app_schema"]) == (30, "0102")
    old_row = exported["tables"]["drama_canvases"][0]
    assert old_row["timeline"] == saved_timeline
    restored = await _import(client, exported)
    again = await _backup(client, restored["project"]["id"])
    new_row = again["tables"]["drama_canvases"][0]
    assert new_row["updated_at"] == old_row["updated_at"]
    assert new_row["created_at"] == old_row["created_at"]
    restored_timeline = new_row["timeline"]
    assert restored_timeline["subtitles"] == saved_timeline["subtitles"]
    node_map = {node["type"]: node["id"] for node in again["tables"]["drama_canvas_nodes"]}
    assert set(node_map.values()).isdisjoint({video_id, audio_id})
    assert restored_timeline["clips"] == [{**saved_timeline["clips"][0], "node_id": node_map["video"]}]
    assert restored_timeline["audio_tracks"] == [{**saved_timeline["audio_tracks"][0], "node_id": node_map["audio"]}]
    async with app.state.sessionmaker() as db:
        row = await db.get(DramaCanvas, new_row["id"])
        assert row.timeline == restored_timeline

    # 任何非空时间线都必须验证；不能跨画布借用同一个备份中存在的节点。
    other_canvas = (
        await client.post(f"{BASE}/series/{canvas['series_id']}/canvases", json={"name": "另一画布"})
    ).json()
    foreign_id = str(uuid4())
    assert (
        await client.post(
            f"{BASE}/canvases/{other_canvas['id']}/ops",
            json={
                "revision": 0,
                "ops": [{"op": "add_node", "id": foreign_id, "type": "video", "x": 0, "y": 0}],
            },
        )
    ).is_success
    cross = await _backup(client, project["id"])
    cross["tables"]["drama_canvases"][0]["timeline"]["clips"][0]["node_id"] = foreign_id
    with pytest.raises(BadRequestError):
        parse_backup(json.dumps(cross).encode())
    for bad_timeline in [
        {"subtitles": [{**SUBTITLE, "color": "bad"}]},
        {"subtitles": [{**SUBTITLE, "end_ms": 0}]},
        {"subtitles": [SUBTITLE] * 501},
        {"clips": [{"id": "c", "node_id": str(uuid4())}]},
        [SUBTITLE],
        {"unexpected": True},
    ]:
        damaged = deepcopy(exported)
        damaged["tables"]["drama_canvases"][0]["timeline"] = bad_timeline
        with pytest.raises(BadRequestError):
            parse_backup(json.dumps(damaged).encode())


async def test_legacy_v19_v20_v21_and_v22_missing_or_empty_timeline_import(client, system_admin):
    project, _, canvas = await _canvas(client, system_admin)
    node_id = str(uuid4())
    assert (
        await client.post(
            f"{BASE}/canvases/{canvas['id']}/ops",
            json={
                "revision": 0,
                "ops": [{"op": "add_node", "id": node_id, "type": "video", "x": 0, "y": 0}],
            },
        )
    ).is_success
    exported = await _backup(client, project["id"])
    for version, missing in [(19, True), (20, True), (21, False), (22, True), (22, False)]:
        legacy = _without_author_notes(deepcopy(exported))
        legacy["version"] = version
        if version == 19:
            for table in (
                "drama_canvases",
                "drama_canvas_groups",
                "drama_canvas_nodes",
                "drama_canvas_edges",
                "drama_canvas_results",
            ):
                legacy["tables"].pop(table, None)
        else:
            if version == 20:
                legacy["tables"].pop("drama_canvas_groups", None)
                for node in legacy["tables"]["drama_canvas_nodes"]:
                    node.pop("group_id", None)
            if missing:
                legacy["tables"]["drama_canvases"][0].pop("timeline", None)
            else:
                legacy["tables"]["drama_canvases"][0]["timeline"] = {}
        imported = await _import(client, legacy)
        backup = await _backup(client, imported["project"]["id"])
        canvases = backup["tables"]["drama_canvases"]
        assert canvases == [] if version == 19 else canvases[0]["timeline"] == {}
    for version in (20, 21):
        illegal = deepcopy(exported)
        illegal["version"] = version
        illegal["tables"]["drama_canvases"][0]["timeline"] = {"subtitles": [SUBTITLE]}
        with pytest.raises(BadRequestError, match="旧版.*时间线"):
            parse_backup(json.dumps(illegal).encode())


@pytest.mark.parametrize(
    "diagnostic", ["No such filter: 'subtitles'", "Fontconfig error: Cannot load default config file"]
)
@pytest.mark.parametrize("tamper", [False, True], ids=["frozen", "frozen-params-changed"])
async def test_saved_subtitles_are_frozen_for_export_and_fallback_warning_is_published(
    app, client, video_canvas, monkeypatch, diagnostic, tamper
):
    target = video_canvas
    saved = await client.post(
        f"{BASE}/canvases/{target['canvas']['id']}/ops",
        json={
            "revision": target["canvas"]["revision"],
            "ops": [
                {
                    "op": "set_timeline",
                    "timeline": {
                        "clips": [{"id": "c", "node_id": target["node_id"]}],
                        "subtitles": [SUBTITLE],
                    },
                }
            ],
        },
    )
    assert saved.status_code == 200, saved.text
    reached, release = asyncio.Event(), asyncio.Event()
    original = ffmpeg.render_timeline
    original_run = ffmpeg._run
    captured = []

    async def render(clips, audio_tracks, output, **kwargs):
        captured.append(kwargs["subtitles"])
        reached.set()
        await release.wait()
        return await original(clips, audio_tracks, output, **kwargs)

    async def run(name, args, **kwargs):
        if any("subtitles=" in str(arg) for arg in args):
            raise ffmpeg.FfmpegError("视频处理失败", stderr=diagnostic)
        return await original_run(name, args, **kwargs)

    monkeypatch.setattr(ffmpeg, "render_timeline", render)
    monkeypatch.setattr(ffmpeg, "_run", run)
    started = await client.post(f"{BASE}/canvases/{target['canvas']['id']}/exports", json={"resolution": "480p"})
    assert started.status_code == 202, started.text
    await asyncio.wait_for(reached.wait(), timeout=10)
    changed = await client.post(
        f"{BASE}/canvases/{target['canvas']['id']}/ops",
        json={
            "revision": saved.json()["revision"],
            "ops": [{"op": "set_timeline", "timeline": {"subtitles": []}}],
        },
    )
    assert changed.status_code == 200, changed.text
    if tamper:
        async with app.state.sessionmaker.begin() as db:
            row = await db.scalar(select(DramaCanvasExport).where(DramaCanvasExport.task_id == started.json()["id"]))
            row.params = {**row.params, "tampered": True}
    release.set()
    done = await wait_task(client, started.json(), within=30)
    assert len(captured) == 1 and captured[0][0].text == SUBTITLE["text"]
    (record,) = (await client.get(f"{BASE}/canvases/{target['canvas']['id']}/exports")).json()
    if tamper:
        assert done["status"] == "failed", done
        assert record["status"] == "failed" and record["media_object_id"] is None
        assert "subtitle_burn_warning" not in record["params"]
        return
    assert done["status"] == "succeeded", done
    assert record["status"] == "ready" and record["media_object_id"]
    assert record["params"]["subtitles"] == [SUBTITLE]
    assert "字幕" in record["params"]["subtitle_burn_warning"]


async def test_export_explicit_empty_subtitles_overrides_saved_subtitles(client, video_canvas, monkeypatch):
    target = video_canvas
    saved = await client.post(
        f"{BASE}/canvases/{target['canvas']['id']}/ops",
        json={
            "revision": target["canvas"]["revision"],
            "ops": [
                {
                    "op": "set_timeline",
                    "timeline": {
                        "clips": [{"id": "c", "node_id": target["node_id"]}],
                        "subtitles": [SUBTITLE],
                    },
                }
            ],
        },
    )
    assert saved.status_code == 200, saved.text
    original = ffmpeg.render_timeline
    captured = []

    async def render(clips, audio_tracks, output, **kwargs):
        captured.extend(kwargs["subtitles"])
        return await original(clips, audio_tracks, output, **kwargs)

    monkeypatch.setattr(ffmpeg, "render_timeline", render)
    started = await client.post(
        f"{BASE}/canvases/{target['canvas']['id']}/exports",
        json={
            "resolution": "480p",
            "subtitles": [],
        },
    )
    assert started.status_code == 202, started.text
    done = await wait_task(client, started.json(), within=30)
    assert done["status"] == "succeeded", done
    assert captured == []
    (record,) = (await client.get(f"{BASE}/canvases/{target['canvas']['id']}/exports")).json()
    assert record["params"]["subtitles"] == []


@requires_ffmpeg
@pytest.mark.parametrize("protocol", ["binary", "url", "base64", "async"])
async def test_external_provider_uploads_video_mask_and_supports_sync_async_without_cdn_auth(
    tmp_path, monkeypatch, caplog, protocol
):
    caplog.set_level(logging.INFO)
    source, output = tmp_path / "source.mp4", tmp_path / "result.mp4"
    video = await _video(source)
    requests = []
    key = "erase-secret-never-leak"

    def respond(request):
        requests.append(request)
        if request.method == "POST":
            assert request.headers["authorization"] == f"Bearer {key}"
            assert request.headers["content-type"].startswith("multipart/form-data;")
            assert b'name="video"' in request.content and b'name="mask"' in request.content
            assert b"\x89PNG\r\n\x1a\n" in request.content and b'name="regions"' in request.content
            if protocol == "binary":
                return httpx.Response(200, headers={"content-type": "video/mp4"}, content=video)
            if protocol == "base64":
                return httpx.Response(200, json={"video_base64": base64.b64encode(video).decode()})
            if protocol == "async":
                return httpx.Response(202, json={"task_id": "erase-job-1", "status": "queued"})
            return httpx.Response(200, json={"video_url": "https://cdn.example.test/result.mp4?signature=private"})
        if request.url.host == "cdn.example.test":
            assert "authorization" not in request.headers
            return httpx.Response(200, headers={"content-type": "video/mp4"}, content=video)
        assert request.url.path == "/v1/videos/erase/erase-job-1"
        assert request.headers["authorization"] == f"Bearer {key}"
        if sum(item.method == "GET" for item in requests) == 1:
            return httpx.Response(200, json={"status": "running"})
        return httpx.Response(
            200, json={"status": "succeeded", "result": {"url": "https://cdn.example.test/result.mp4"}}
        )

    monkeypatch.setattr(HttpVideoEraseProvider, "_transport", httpx.MockTransport(respond))
    monkeypatch.setattr(HttpVideoEraseProvider, "poll_interval_seconds", 0)
    provider = HttpVideoEraseProvider(key, "https://erase.example.test/v1", model="video-erase", timeout=5)
    duration = await provider.erase(source, output, [REGION], width=320, height=180, start_ms=100, end_ms=900)
    assert output.read_bytes() == video
    assert abs(duration - await ffmpeg.probe_duration(source)) <= 100
    assert requests[0].url.path == "/v1/videos/erase"
    assert key not in caplog.text
    assert "signature=private" not in caplog.text


@requires_ffmpeg
@pytest.mark.parametrize("blocked_stage", ["endpoint", "download", "poll", "redirect"])
async def test_external_provider_blocks_private_targets_and_redirects(tmp_path, monkeypatch, blocked_stage):
    source, output = tmp_path / "source.mp4", tmp_path / "result.mp4"
    await _video(source)
    requests = []

    def respond(request):
        requests.append(request)
        if blocked_stage == "download":
            return httpx.Response(200, json={"video_url": "http://169.254.169.254/latest/meta-data"})
        if blocked_stage == "poll":
            return httpx.Response(202, json={"id": "one", "status": "queued", "status_url": "http://127.0.0.1/job"})
        if blocked_stage == "redirect":
            return httpx.Response(302, headers={"location": "http://127.0.0.1/result.mp4"})
        pytest.fail("私有 API 端点应在出站之前被拒绝")

    monkeypatch.setattr(HttpVideoEraseProvider, "_transport", httpx.MockTransport(respond))
    endpoint = "http://127.0.0.1/erase" if blocked_stage == "endpoint" else "https://erase.example.test/custom/erase"
    provider = HttpVideoEraseProvider("secret-key", endpoint, deployment_endpoint=True)
    with pytest.raises(AIProviderError):
        await provider.erase(source, output, [REGION], width=320, height=180)
    assert len(requests) == (0 if blocked_stage == "endpoint" else 1)
    assert not output.exists()


@requires_ffmpeg
@pytest.mark.parametrize("failure_mode", ["server", "network"])
async def test_external_provider_errors_are_redacted_and_invalid_media_is_rejected(
    tmp_path, monkeypatch, caplog, failure_mode
):
    caplog.set_level(logging.INFO)
    source, output = tmp_path / "source.mp4", tmp_path / "result.mp4"
    await _video(source)
    secret, signed = "sk-erase-sensitive", "https://cdn.example.test/secret?signature=do-not-show"
    failure = True

    def respond(request):
        if failure:
            if failure_mode == "network":
                raise httpx.ConnectError(f"{secret} {signed}", request=request)
            return httpx.Response(500, text=f"{secret} {signed}")
        return httpx.Response(200, headers={"content-type": "video/mp4"}, content=b"not a video")

    monkeypatch.setattr(HttpVideoEraseProvider, "_transport", httpx.MockTransport(respond))
    provider = HttpVideoEraseProvider(
        secret,
        "https://erase.example.test/erase?signature=api-secret",
        deployment_endpoint=True,
    )
    with pytest.raises(AIProviderError) as raised:
        await provider.erase(source, output, [REGION], width=320, height=180)
    assert secret not in str(raised.value) and signed not in str(raised.value)
    assert secret not in caplog.text and signed not in caplog.text
    assert "signature=api-secret" not in caplog.text
    failure = False
    with pytest.raises((AIProviderError, BadRequestError)):
        await provider.erase(source, output, [REGION], width=320, height=180)
    assert not output.exists()


async def test_external_http_erase_uses_owned_video_config_and_rejects_foreign_or_wrong_instance(
    client, make_client, video_canvas, monkeypatch
):
    target = video_canvas
    config = await create_ai_config(client, model_type="video", model="erase-model", api_key="sk-erase-owner")
    requests = []

    def respond(request):
        requests.append(request)
        assert request.headers["authorization"] == "Bearer sk-erase-owner"
        return httpx.Response(200, headers={"content-type": "video/mp4"}, content=target["video"])

    monkeypatch.setattr(HttpVideoEraseProvider, "_transport", httpx.MockTransport(respond))
    invalid = await _erase(
        client,
        target,
        mode="external_api",
        ai_config_id=config["id"],
        expected_config_instance_key=str(uuid4()),
    )
    assert invalid.status_code == 409, invalid.text
    assert requests == []
    owner = await _erase(
        client,
        target,
        mode="external_api",
        ai_config_id=config["id"],
        expected_config_instance_key=config["instance_key"],
    )
    assert owner.status_code == 202, owner.text
    done = await wait_task(client, owner.json(), within=30)
    assert done["status"] == "succeeded", done
    current = next(node for node in (await _detail(client, target))["nodes"] if node["id"] == target["node_id"])
    assert current["current_result"]["source"] == "edited"
    editor = make_client()
    await _invite(client, editor, target["project"]["id"], username="external-editor", role="editor")
    denied = await _erase(editor, target, mode="external_api", ai_config_id=config["id"])
    assert denied.status_code in (403, 404), denied.text
    assert len(requests) == 1
    other = await create_ai_config(editor, model_type="video", model="erase-model")
    foreign = await _erase(client, target, mode="external_api", ai_config_id=other["id"])
    assert foreign.status_code == 404, foreign.text
    assert len(requests) == 1


@pytest.mark.parametrize(
    "settings_overrides",
    [
        {
            "video_erase_api_url": "https://erase.example.test/deployment/erase",
            "video_erase_api_key": "deployment-erase-key",
        }
    ],
    indirect=True,
)
async def test_deployment_external_erase_runs_without_user_config(client, video_canvas, monkeypatch):
    target = video_canvas
    observed = []

    def respond(request):
        observed.append(request)
        assert request.url.path == "/deployment/erase"
        assert request.headers["authorization"] == "Bearer deployment-erase-key"
        return httpx.Response(200, headers={"content-type": "video/mp4"}, content=target["video"])

    monkeypatch.setattr(HttpVideoEraseProvider, "_transport", httpx.MockTransport(respond))
    capabilities = (await client.get(f"{BASE}/canvases/{target['canvas']['id']}/video-erase/capabilities")).json()
    assert capabilities["deployment_external_api"] is True
    response = await _erase(client, target, mode="external_api")
    assert response.status_code == 202, response.text
    done = await wait_task(client, response.json(), within=30)
    assert done["status"] == "succeeded", done
    assert len(observed) == 1

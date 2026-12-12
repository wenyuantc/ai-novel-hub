"""首帧运动轨迹笔刷（Motion Brush）：Schema 边界、贝塞尔黄金向量、蒙版光栅化、可灵协议与画布端到端测试。"""

from __future__ import annotations

import base64
import io
import json
from copy import deepcopy
from uuid import uuid4

import httpx
import pytest
from PIL import Image
from pydantic import ValidationError

from app.ai.providers.base import AIProviderError, ImageInput
from app.ai.providers.video import VideoRequest, build_video_provider
from app.ai.providers.video.motion_brush import (
    compile_kling_motion_brush,
    rasterize_strokes_png_b64,
    sample_bezier_normalized,
    sample_bezier_pixels,
)
from app.plugins.drama.canvas_schemas import CanvasMotionBrushSettings, validate_node_settings
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_ai_config, create_project, register
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_project_transfer import _backup, _import


def _make_first_frame(width: int = 640, height: int = 360) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color=(32, 68, 56)).save(buf, format="PNG")
    return buf.getvalue()


def _sample_brush_dict() -> dict:
    return {
        "regions": [
            {
                "id": "r1",
                "color_index": 0,
                "mask_strokes": [
                    {"radius": 0.05, "points": [[0.2, 0.4], [0.25, 0.42], [0.3, 0.44]]},
                ],
                "trajectory": [
                    {"x": 0.25, "y": 0.42, "cp_out": [0.4, 0.25]},
                    {"x": 0.75, "y": 0.55, "cp_in": [0.6, 0.7]},
                ],
            },
            {
                "id": "r2",
                "color_index": 1,
                "mask_strokes": [
                    {"radius": 0.04, "points": [[0.65, 0.25], [0.7, 0.3]]},
                ],
                "trajectory": [
                    {"x": 0.68, "y": 0.28},
                    {"x": 0.5, "y": 0.6},
                ],
            },
        ],
        "static_strokes": [
            {"radius": 0.06, "points": [[0.85, 0.8], [0.92, 0.85]]},
        ],
    }


def test_motion_brush_schema_limits_and_strict_types():
    valid = validate_node_settings("video", {"motion_brush": _sample_brush_dict()})
    assert len(valid["motion_brush"]["regions"]) == 2
    assert len(valid["motion_brush"]["static_strokes"]) == 1

    # 非视频节点禁止携带 motion_brush
    with pytest.raises(ValueError, match="图片节点"):
        validate_node_settings("image", {"motion_brush": _sample_brush_dict()})

    # 拒绝布尔值 / 越界坐标 / 重复区域 ID / 超过 6 组 / 超过 4000 总点数
    bad_bool = deepcopy(_sample_brush_dict())
    bad_bool["regions"][0]["trajectory"][0]["x"] = True
    with pytest.raises(ValidationError):
        CanvasMotionBrushSettings.model_validate(bad_bool)

    bad_range = deepcopy(_sample_brush_dict())
    bad_range["regions"][0]["trajectory"][0]["y"] = 1.2
    with pytest.raises(ValidationError):
        CanvasMotionBrushSettings.model_validate(bad_range)

    bad_dup = deepcopy(_sample_brush_dict())
    bad_dup["regions"][1]["id"] = "r1"
    with pytest.raises(ValidationError, match="重复"):
        CanvasMotionBrushSettings.model_validate(bad_dup)

    too_many_regions = {
        "regions": [
            {
                "id": f"r{i}",
                "color_index": i % 6,
                "mask_strokes": [{"radius": 0.05, "points": [[0.2, 0.2]]}],
                "trajectory": [{"x": 0.2, "y": 0.2}, {"x": 0.5, "y": 0.5}],
            }
            for i in range(7)
        ]
    }
    with pytest.raises(ValidationError):
        CanvasMotionBrushSettings.model_validate(too_many_regions)

    huge_points = {
        "regions": [
            {
                "id": "r1",
                "color_index": 0,
                "mask_strokes": [
                    {"radius": 0.02, "points": [[0.1, 0.1]] * 250} for _ in range(17)
                ],
                "trajectory": [{"x": 0.1, "y": 0.1}, {"x": 0.9, "y": 0.9}],
            }
        ]
    }
    with pytest.raises(ValidationError, match="总坐标点数"):
        CanvasMotionBrushSettings.model_validate(huge_points)


def test_bezier_sampling_golden_vectors_and_mask_rasterization():
    # 黄金向量 1：直线均匀采样（与前端 motionBrush.test.ts 锁死一致）
    line_traj = [{"x": 0.1, "y": 0.2}, {"x": 0.9, "y": 0.8}]
    line_px = sample_bezier_pixels(line_traj, 1280, 720, num_samples=5)
    assert line_px == [
        {"x": 128, "y": 144},
        {"x": 384, "y": 252},
        {"x": 639, "y": 359},
        {"x": 895, "y": 467},
        {"x": 1151, "y": 575},
    ]

    # 黄金向量 2：对称 S 型三次贝塞尔曲线（全 9 点与前端 motionBrush.test.ts 锁死一致）
    s_curve = [
        {"x": 0.1, "y": 0.5, "cp_out": [0.3, 0.1]},
        {"x": 0.9, "y": 0.5, "cp_in": [0.7, 0.9]},
    ]
    norm_pts = sample_bezier_normalized(s_curve, num_samples=9)
    assert len(norm_pts) == 9
    assert norm_pts[0] == pytest.approx((0.1, 0.5), abs=1e-6)
    assert norm_pts[4] == pytest.approx((0.5, 0.5), abs=1e-3)
    assert norm_pts[-1] == pytest.approx((0.9, 0.5), abs=1e-6)
    s_px = sample_bezier_pixels(s_curve, 1000, 1000, num_samples=9)
    assert s_px == [
        {"x": 100, "y": 500},
        {"x": 174, "y": 408},
        {"x": 289, "y": 389},
        {"x": 398, "y": 435},
        {"x": 499, "y": 500},
        {"x": 601, "y": 564},
        {"x": 710, "y": 610},
        {"x": 825, "y": 591},
        {"x": 899, "y": 500},
    ]

    # 蒙版光栅化：验证分辨率精确匹配首帧且选区内像素为白 (255)、选区外为黑 (0)
    b64, nonzero = rasterize_strokes_png_b64(
        [{"radius": 0.05, "points": [[0.25, 0.5], [0.5, 0.5]]}],
        640,
        360,
    )
    assert nonzero > 500
    with Image.open(io.BytesIO(base64.b64decode(b64))) as mask_img:
        assert mask_img.size == (640, 360)
        assert mask_img.mode == "L"
        assert mask_img.getpixel((160, 180)) == 255  # 选区内部
        assert mask_img.getpixel((600, 10)) == 0  # 背景黑色

    # 完整编译 dynamic_masks + static_mask
    img = ImageInput(_make_first_frame(640, 360), "image/png")
    dyn, static_b64 = compile_kling_motion_brush(_sample_brush_dict(), img)
    assert len(dyn) == 2
    assert all(len(item["trajectories"]) >= 2 and item["mask"] for item in dyn)
    assert static_b64 is not None


async def test_kling_motion_brush_payload_and_mutual_exclusions(monkeypatch):
    calls: list[httpx.Request] = []

    def respond(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return httpx.Response(200, json={"code": 0, "data": {"task_id": "mb-42"}})

    kling = build_video_provider("kling", "ak:sk", "https://8.8.8.8")
    monkeypatch.setattr(kling, "_transport", httpx.MockTransport(respond))
    first = ImageInput(_make_first_frame(640, 360), "image/png")
    brush = _sample_brush_dict()

    # 正常可灵 I2V + 2 组动态蒙版 + 静止锁区
    ext_id = await kling.submit(
        VideoRequest(
            prompt="海浪奔涌，帆船向右前方滑行",
            model="kling-v2-6",
            duration_seconds=5,
            aspect_ratio="16:9",
            resolution="720p",
            first_frame=first,
            motion_brush=brush,
        )
    )
    assert ext_id == "i2v--mb-42"
    assert calls[0].url.path == "/v1/videos/image2video"
    body = json.loads(calls[0].content)
    assert len(body["dynamic_masks"]) == 2
    assert body["static_mask"]
    for item in body["dynamic_masks"]:
        with Image.open(io.BytesIO(base64.b64decode(item["mask"]))) as im:
            assert im.size == (640, 360)
        assert all(0 <= pt["x"] < 640 and 0 <= pt["y"] < 360 for pt in item["trajectories"])

    # 互斥 1：缺首帧图硬拒
    with pytest.raises(AIProviderError, match="首帧"):
        kling.validate(VideoRequest("x", "kling-v2-6", 5, "16:9", "720p", motion_brush=brush))

    # 互斥 2：与尾帧互斥
    with pytest.raises(AIProviderError, match="尾帧"):
        kling.validate(
            VideoRequest("x", "kling-v2-6", 5, "16:9", "720p", first_frame=first, last_frame=first, motion_brush=brush)
        )

    # 互斥 3：与 camera_control 互斥
    with pytest.raises(AIProviderError, match="运镜"):
        kling.validate(
            VideoRequest(
                "x",
                "kling-v2-6",
                5,
                "16:9",
                "720p",
                first_frame=first,
                camera_control={"preset": "down_back"},
                motion_brush=brush,
            )
        )

    # 互斥 4：与 motion_ref 互斥
    with pytest.raises(AIProviderError, match="参考视频"):
        kling.validate(
            VideoRequest(
                "x",
                "kling-v2-6",
                5,
                "16:9",
                "720p",
                first_frame=first,
                video_urls=("https://8.8.8.8/m.mp4",),
                video_role="motion_ref",
                motion_brush=brush,
            )
        )

    # 非支持厂商（Volcengine / OpenAI 兼容 / 可灵 Omni）一律硬拦截
    for prov_name, model, res in (
        ("volcengine", "doubao-seedance-2-0", "720p"),
        ("openai_compat", "sora-2", "720p"),
        ("kling", "kling-video-o1", "720p"),
    ):
        prov = build_video_provider(prov_name, "sec", "https://8.8.8.8")
        with pytest.raises(AIProviderError, match="运动轨迹笔刷"):
            dur = 5 if prov_name != "openai_compat" else 4
            prov.validate(
                VideoRequest("x", model, dur, "16:9", res, first_frame=first, motion_brush=brush)
            )


async def test_motion_brush_canvas_backup_v28_and_v27_rejection(client, system_admin):
    await _enable_drama(system_admin)
    await register(client, "brush_director")
    project = await create_project(client, title="运动笔刷短剧")
    series = (await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "笔刷画布"})).json()
    cid = canvas["id"]

    await create_ai_config(
        client,
        name="火山",
        provider="volcengine",
        model="doubao-seedance-2-0",
        model_type="video",
        api_key="sk-volc",
        is_default=True,
    )

    img_id = str(uuid4())
    vid_id = str(uuid4())
    brush = _sample_brush_dict()
    ops_resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": canvas["revision"],
            "ops": [
                {"op": "add_node", "id": img_id, "type": "image", "x": 0, "y": 0, "text": ""},
                {
                    "op": "add_node",
                    "id": vid_id,
                    "type": "video",
                    "x": 380,
                    "y": 0,
                    "text": "主体向右移动",
                    "settings": {"duration_seconds": 5, "motion_brush": brush},
                },
                {"op": "add_edge", "source_id": img_id, "target_id": vid_id, "role": "first_frame"},
            ],
        },
    )
    assert ops_resp.status_code == 200, ops_resp.text

    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/upload",
        files={"file": ("first.png", _make_first_frame(), "image/png")},
    )
    assert up.status_code == 201

    # 默认火山不支持 motion_brush -> 运行 fail-closed 400
    bad_run = await client.post(f"{BASE}/canvases/{cid}/nodes/{vid_id}/run", json={})
    assert bad_run.status_code == 400
    assert "运动" in bad_run.text

    # v28 单书备份无损往返
    backup = await _backup(client, project["id"])
    assert (backup["version"], backup["app_schema"]) == (28, "0099")
    imported = await _import(client, backup)
    imp_pid = imported["id"] if "id" in imported else imported["project"]["id"]
    imp_series = (await client.get(f"{BASE}/projects/{imp_pid}/series")).json()
    imp_canvases = (await client.get(f"{BASE}/series/{imp_series[0]['id']}/canvases")).json()
    imp_detail = (await client.get(f"{BASE}/canvases/{imp_canvases[0]['id']}")).json()
    imp_vid = next(n for n in imp_detail["nodes"] if n["type"] == "video")
    assert imp_vid["settings"]["motion_brush"] == brush

    # 伪装 v27 备份夹带 motion_brush 必须拒收
    smuggled = deepcopy(backup)
    smuggled["version"] = 27
    smuggled["app_schema"] = "0097"
    with pytest.raises(Exception, match="旧版备份不支持"):
        parse_backup(json.dumps(smuggled).encode("utf-8"))

"""M3 专项测试：图像精修工坊（Inpaint 蒙版 / Outpaint 扩图 / 3D 导演机位台 / 2x 放大 / 透明抠图）。"""

import base64
from io import BytesIO
from uuid import uuid4

import pytest
from PIL import Image

from app.ai.providers.base import GeneratedImage
from app.core.errors import BadRequestError
from app.plugins.drama.services.canvas_image_edit import (
    build_camera_angle_prompt,
    postprocess_remove_bg_alpha,
    postprocess_upscale,
    prepare_outpaint_canvas,
    validate_and_align_mask,
)
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama, _png_bytes

BASE = "/api/v1/plugins/drama"


def _make_mask_data_url(width: int = 160, height: int = 90, hole: bool = True) -> str:
    img = Image.new("RGBA", (width, height), (255, 255, 255, 255))
    if hole:
        for y in range(20, 60):
            for x in range(40, 100):
                img.putpixel((x, y), (0, 0, 0, 0))
    buf = BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def test_m3_pure_pillow_helpers_and_camera_prompt():
    src = _png_bytes(160, 90, (50, 90, 140))

    # 1. 空涂抹蒙版必须拒绝
    solid_mask_buf = BytesIO()
    Image.new("RGBA", (80, 45), (255, 255, 255, 255)).save(solid_mask_buf, format="PNG")
    with pytest.raises(BadRequestError, match="涂抹"):
        validate_and_align_mask(src, solid_mask_buf.getvalue())

    # 2. 合法蒙版自动对齐源图尺寸
    hole_mask_buf = BytesIO()
    hole = Image.new("RGBA", (80, 45), (255, 255, 255, 255))
    hole.putpixel((20, 20), (0, 0, 0, 0))
    hole.save(hole_mask_buf, format="PNG")
    src_out, mask_out = validate_and_align_mask(src, hole_mask_buf.getvalue())
    with Image.open(BytesIO(src_out)) as s_im, Image.open(BytesIO(mask_out)) as m_im:
        assert s_im.size == m_im.size == (160, 90)

    # 3. Outpaint 扩画生成正确画布与保护/重绘蒙版
    padded, out_mask = prepare_outpaint_canvas(src, pad_left=0.25, pad_right=0.25, pad_top=0.0, pad_bottom=0.0)
    with Image.open(BytesIO(padded)) as p_im, Image.open(BytesIO(out_mask)) as om_im:
        assert p_im.size == om_im.size == (240, 90)
        assert om_im.getpixel((5, 45))[3] == 0  # 左侧外扩区透明（待重绘）
        assert om_im.getpixel((120, 45))[3] == 255  # 中间原图区不透明（受保护）

    # 4. 3D 导演机位提示词构建
    cam_prompt = build_camera_angle_prompt(
        yaw=-45, pitch=-28, shot_size="close_up", focal="85mm", keep_subject=True, extra_prompt="逆光轮廓光"
    )
    assert "左前 45°" in cam_prompt
    assert "仰拍" in cam_prompt
    assert "85mm" in cam_prompt
    assert "逆光轮廓光" in cam_prompt

    # 5. Upscale 默认 2x 保证输出分辨率达到原图 2 倍（PNG），4x 达到 4 倍
    upscaled, upscaled_mime = postprocess_upscale(src, src)
    assert upscaled_mime == "image/png"
    with Image.open(BytesIO(upscaled)) as up_im:
        assert up_im.size == (320, 180)
    upscaled4, _ = postprocess_upscale(src, src, 4)
    with Image.open(BytesIO(upscaled4)) as up_im:
        assert up_im.size == (640, 360)

    # 6. Remove BG 对纯白底主体自动泛洪抠出 Alpha 透明通道
    subject_im = Image.new("RGB", (100, 100), (255, 255, 255))
    for y in range(30, 70):
        for x in range(30, 70):
            subject_im.putpixel((x, y), (30, 80, 180))
    sb = BytesIO()
    subject_im.save(sb, format="PNG")
    cutout = postprocess_remove_bg_alpha(sb.getvalue())
    with Image.open(BytesIO(cutout)) as cut_im:
        assert cut_im.mode == "RGBA"
        assert cut_im.getpixel((2, 2))[3] == 0  # 四角背景已透明
        assert cut_im.getpixel((50, 50))[3] == 255  # 中心主体保留不透明


async def test_m3_http_inpaint_camera_rig_upscale_remove_bg(app, client, system_admin, fake_llm):
    await _enable_drama(system_admin)
    await register(client, "m3-artist")
    project = await create_project(client)
    pid = project["id"]
    img_cfg = await create_ai_config(client, name="img-cfg", model_type="image", model="gpt-image-1", is_default=True)
    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "M3剧"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "M3画布"})).json()
    cid = canvas["id"]

    img_id = str(uuid4())
    op_resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 0, "ops": [{"op": "add_node", "id": img_id, "type": "image", "x": 0, "y": 0}]},
    )
    assert op_resp.status_code == 200, op_resp.text

    # 上传初始底图
    base_png = _png_bytes(160, 90, (40, 100, 160))
    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/upload",
        files={"file": ("hero.png", base_png, "image/png")},
    )
    assert up.status_code == 201, up.text

    # 1. Inpaint 局部重绘（覆盖为本节点新版本）
    fake_llm.images.append(GeneratedImage(_png_bytes(160, 90, (200, 80, 60)), "image/png"))
    inp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/edit-image",
        json={
            "mode": "inpaint",
            "prompt": "替换为金色古剑",
            "mask_data_url": _make_mask_data_url(160, 90, hole=True),
            "output_mode": "new_version",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert inp.status_code == 202, inp.text
    inp_data = inp.json()
    assert inp_data["node_id"] == img_id
    done_inp = await wait_task(client, {"id": inp_data["task_id"], "task_key": inp_data["task_key"]})
    assert done_inp["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["options"].mask is not None
    assert fake_llm.image_calls[-1]["options"].edit_mode == "inpaint"

    # 2. 3D 导演机位台（派生新图片节点并连线）
    fake_llm.images.append(GeneratedImage(_png_bytes(160, 90, (80, 160, 90)), "image/png"))
    cam = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/edit-image",
        json={
            "mode": "camera_angle",
            "yaw": 45,
            "pitch": 20,
            "shot_size": "close_up",
            "focal": "85mm",
            "output_mode": "new_node",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert cam.status_code == 202, cam.text
    cam_data = cam.json()
    assert cam_data["node_id"] != img_id
    done_cam = await wait_task(client, {"id": cam_data["task_id"], "task_key": cam_data["task_key"]})
    assert done_cam["status"] == "succeeded"
    assert "右前 45°" in fake_llm.image_calls[-1]["prompt"]

    # 3. 2x 超清放大与透明抠图
    fake_llm.images.append(GeneratedImage(_png_bytes(160, 90, (70, 70, 180)), "image/png"))
    up2x = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/edit-image",
        json={"mode": "upscale", "output_mode": "new_version", "ai_config_id": img_cfg["id"]},
    )
    assert up2x.status_code == 202, up2x.text
    done_up2x = await wait_task(client, {"id": up2x.json()["task_id"], "task_key": up2x.json()["task_key"]})
    assert done_up2x["status"] == "succeeded"

    # 抠图结果包含透明通道
    white_bg = Image.new("RGB", (100, 100), (255, 255, 255))
    for y in range(25, 75):
        for x in range(25, 75):
            white_bg.putpixel((x, y), (40, 90, 160))
    wb_buf = BytesIO()
    white_bg.save(wb_buf, format="PNG")
    fake_llm.images.append(GeneratedImage(wb_buf.getvalue(), "image/png"))
    rmbg = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/edit-image",
        json={"mode": "remove_bg", "output_mode": "new_version", "ai_config_id": img_cfg["id"]},
    )
    assert rmbg.status_code == 202, rmbg.text
    done_rmbg = await wait_task(client, {"id": rmbg.json()["task_id"], "task_key": rmbg.json()["task_key"]})
    assert done_rmbg["status"] == "succeeded"

    detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    node_after = next(n for n in detail["nodes"] if n["id"] == img_id)
    assert node_after["current_result"]["source"] == "edited"
    assert node_after["current_result"]["params"]["edit_mode"] == "remove_bg"

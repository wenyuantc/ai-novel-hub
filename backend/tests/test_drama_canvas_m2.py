"""M2 专项测试：脚本分镜节点结构化拆镜、9 宫格生图与 Pillow 切图展开、分镜流展开、以及画布双向回写。"""

import json
from io import BytesIO
from uuid import uuid4

from PIL import Image
from sqlalchemy import select

from app.ai.providers.base import GeneratedImage
from app.plugins.drama.models import DramaAssetImage, DramaShot
from app.plugins.drama.services.canvas_storyboard import (
    build_grid_prompt,
    parse_canvas_script_shots,
    slice_grid_image,
)
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama, _png_bytes

BASE = "/api/v1/plugins/drama"


def _make_colored_grid(cols: int, rows: int, cell_w: int = 120, cell_h: int = 80, border: int = 0) -> bytes:
    w = cols * cell_w + border * 2
    h = rows * cell_h + border * 2
    img = Image.new("RGB", (w, h), (255, 255, 255))
    palette = [
        (220, 40, 40),
        (40, 200, 40),
        (40, 40, 220),
        (220, 200, 40),
        (200, 40, 220),
        (40, 200, 220),
        (220, 120, 40),
        (120, 220, 40),
        (120, 40, 220),
    ]
    for r in range(rows):
        for c in range(cols):
            idx = r * cols + c
            tile = Image.new("RGB", (cell_w, cell_h), palette[idx % len(palette)])
            img.paste(tile, (border + c * cell_w, border + r * cell_h))
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_parse_shots_and_pillow_grid_slicing_with_outer_border():
    raw = json.dumps(
        {
            "shots": [
                {
                    "index": 1,
                    "title": "雪夜拔剑",
                    "shot_size": "全景",
                    "camera_move": "缓推",
                    "visual_prompt": "雪夜古寺屋檐下，白衣剑客拔剑",
                    "video_prompt": "雪花飘落，镜头缓慢推进至剑锋",
                    "dialogue": "来者何人？",
                    "duration_seconds": 5,
                },
                {
                    "index": 2,
                    "title": "目光交锋",
                    "shot_size": "特写",
                    "camera_move": "固定",
                    "visual_prompt": "剑客冷峻眼神特写",
                    "video_prompt": "眼神微凝，风吹动额前发丝",
                    "dialogue": "",
                    "duration_seconds": 4,
                },
            ]
        },
        ensure_ascii=False,
    )
    shots = parse_canvas_script_shots(f"```json\n{raw}\n```")
    assert len(shots) == 2
    assert shots[0]["title"] == "雪夜拔剑"
    assert shots[1]["duration_seconds"] == 4

    prompt = build_grid_prompt(shots, cols=3, rows=3, style_key="3d")
    assert "3×3" in prompt and "雪夜古寺" in prompt

    # 3x3 接触表带 8px 纯白外边框，切图后应准确产出 9 张且主色调与各格一一对应
    grid_bytes = _make_colored_grid(3, 3, cell_w=120, cell_h=80, border=8)
    panels = slice_grid_image(grid_bytes, cols=3, rows=3, trim_margin_ratio=0.02)
    assert len(panels) == 9
    first_img = Image.open(BytesIO(panels[0]))
    last_img = Image.open(BytesIO(panels[8]))
    # 第一格应接近红色 (220, 40, 40)，第九格接近紫色 (120, 40, 220)
    r0, g0, b0 = first_img.getpixel((first_img.width // 2, first_img.height // 2))
    r8, g8, b8 = last_img.getpixel((last_img.width // 2, last_img.height // 2))
    assert r0 > 180 and g0 < 80 and b0 < 80
    assert r8 > 80 and g8 < 80 and b8 > 180


async def test_m2_script_node_9grid_split_expand_and_writeback(app, client, system_admin, fake_llm):
    await _enable_drama(system_admin)
    await register(client, "m2-director")
    project = await create_project(client)
    pid = project["id"]
    txt_cfg = await create_ai_config(client, name="txt-cfg", model_type="text", model="gpt-4o", is_default=True)
    img_cfg = await create_ai_config(client, name="img-cfg", model_type="image", model="gpt-image-1", is_default=True)

    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "M2剧"})).json()
    sid = series["id"]
    episode = (
        await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "第一集", "source_text": "风雪夜归人"})
    ).json()
    scene = (
        await client.post(f"{BASE}/series/{sid}/scenes", json={"location": "寒山古寺", "time_of_day": "雪夜"})
    ).json()
    canvas = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "M2画布"})).json()
    cid = canvas["id"]

    # 1. 新建脚本分镜节点并运行结构化拆镜
    script_id = str(uuid4())
    op_resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_node",
                    "id": script_id,
                    "type": "script",
                    "x": 0,
                    "y": 0,
                    "text": "风雪夜，两位剑客在古寺门前对峙决战",
                    "settings": {"shot_count": 4},
                }
            ],
        },
    )
    assert op_resp.status_code == 200, op_resp.text

    fake_shots = {
        "shots": [
            {
                "index": i,
                "title": f"第{i}镜",
                "shot_size": "中景",
                "camera_move": "缓推",
                "visual_prompt": f"镜头{i}：古寺雪夜剑客画面",
                "video_prompt": f"镜头{i}：雪花纷飞，人物缓步拔剑",
                "dialogue": f"第{i}句台词" if i == 1 else "",
                "duration_seconds": 5,
            }
            for i in range(1, 5)
        ]
    }
    fake_llm.push(json.dumps(fake_shots, ensure_ascii=False))
    run_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{script_id}/run",
        json={"ai_config_id": txt_cfg["id"]},
    )
    assert run_resp.status_code == 202, run_resp.text
    done = await wait_task(client, run_resp.json(), within=15)
    assert done["status"] == "succeeded"

    detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    script_node = next(n for n in detail["nodes"] if n["id"] == script_id)
    assert script_node["current_result"]["kind"] == "script"
    assert len(script_node["current_result"]["params"]["shots"]) == 4

    # 2. 修改并保存分镜表
    edited_shots = script_node["current_result"]["params"]["shots"]
    edited_shots[0]["title"] = "雪夜初逢（修订）"
    patch_shots = await client.patch(
        f"{BASE}/canvases/{cid}/nodes/{script_id}/script-shots",
        json={"shots": edited_shots},
    )
    assert patch_shots.status_code == 200, patch_shots.text
    updated_script = next(n for n in patch_shots.json()["nodes"] if n["id"] == script_id)
    assert updated_script["current_result"]["params"]["shots"][0]["title"] == "雪夜初逢（修订）"

    # 3. 一键生成 2×2 宫格分镜图并切图展开至画布
    fake_llm.images.append(GeneratedImage(_make_colored_grid(2, 2, 160, 90), "image/png"))
    grid_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{script_id}/generate-grid",
        json={"cols": 2, "rows": 2, "ai_config_id": img_cfg["id"], "auto_run": True},
    )
    assert grid_resp.status_code == 201, grid_resp.text
    grid_data = grid_resp.json()
    grid_node_id = grid_data["grid_node_id"]
    assert grid_data["task_id"] is not None
    grid_done = await wait_task(client, {"id": grid_data["task_id"], "task_key": grid_data["task_key"]}, within=15)
    assert grid_done["status"] == "succeeded"

    split_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{grid_node_id}/split-grid",
        json={"cols": 2, "rows": 2, "spawn_videos": True, "script_node_id": script_id},
    )
    assert split_resp.status_code == 201, split_resp.text
    split_data = split_resp.json()
    assert len(split_data["image_node_ids"]) == 4
    assert len(split_data["video_node_ids"]) == 4
    assert any(
        e["source_id"] == split_data["image_node_ids"][0]
        and e["target_id"] == split_data["video_node_ids"][0]
        and e["role"] == "first_frame"
        for e in split_data["canvas"]["edges"]
    )

    # 4. 结构化分镜流一键展开（含台词自动建音频节点）
    expand_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{script_id}/expand-shots",
        json={"include_audio": True},
    )
    assert expand_resp.status_code == 201, expand_resp.text
    # 4 镜 * 3 (text+image+video) + 1 audio (仅第 1 镜有台词) = 13 节点
    assert len(expand_resp.json()["created_node_ids"]) == 13

    # 5. 画布切图图片回写至剧内场景资产并立即选定（校验媒体副本隔离）
    first_panel_id = split_data["image_node_ids"][0]
    wb_asset = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{first_panel_id}/writeback-asset",
        json={"target_type": "scene", "target_id": scene["id"], "select": True},
    )
    assert wb_asset.status_code == 201, wb_asset.text
    assert wb_asset.json()["is_selected"] is True
    async with app.state.sessionmaker() as db:
        img_rows = list(
            await db.scalars(
                select(DramaAssetImage).where(
                    DramaAssetImage.owner_type == "scene", DramaAssetImage.owner_id == scene["id"]
                )
            )
        )
        assert len(img_rows) == 1
        assert img_rows[0].is_selected is True

    # 6. 脚本分镜表批量写入剧集分镜表（append 与 replace 模式）
    wb_ep = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{script_id}/writeback-episode-shots",
        json={"episode_id": episode["id"], "mode": "append"},
    )
    assert wb_ep.status_code == 201, wb_ep.text
    assert len(wb_ep.json()["created_shot_ids"]) == 4
    assert wb_ep.json()["total_shots"] == 4

    wb_ep_replace = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{script_id}/writeback-episode-shots",
        json={"episode_id": episode["id"], "mode": "replace"},
    )
    assert wb_ep_replace.status_code == 201, wb_ep_replace.text
    assert wb_ep_replace.json()["total_shots"] == 4
    async with app.state.sessionmaker() as db:
        db_shots = list(
            await db.scalars(
                select(DramaShot).where(DramaShot.episode_id == episode["id"]).order_by(DramaShot.position)
            )
        )
        assert len(db_shots) == 4
        assert db_shots[0].title == "雪夜初逢（修订）"

    # 7. sources 列表包含 episodes 与 chapters 供画布一键导入
    sources = (await client.get(f"{BASE}/series/{sid}/canvas-sources")).json()
    assert len(sources["episodes"]) == 1
    assert sources["episodes"][0]["shot_count"] == 4
    assert isinstance(sources["chapters"], list)
    # 顺带确认 _png_bytes 保持可用
    assert len(_png_bytes(16, 16, (10, 20, 30))) > 0

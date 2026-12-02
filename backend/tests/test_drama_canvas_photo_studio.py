"""第 37 项专项测试：专业摄影控制面板（一键角色三视图/设定表、无偏切图、电影布光控制器、原子受理与源素材保护）。"""

from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import pytest
from PIL import Image
from pydantic import ValidationError

from app.core.errors import BadRequestError
from app.plugins.drama.agent_tools import AgentNodeSettings
from app.plugins.drama.canvas_schemas import (
    CanvasCharacterSheetRequest,
    CanvasImageEditRequest,
    CanvasLightingSettings,
    CanvasLightSource,
    CanvasSplitGridRequest,
    validate_node_settings,
)
from app.plugins.drama.services.canvas_fingerprint import (
    compute_canvas_stale_map,
    compute_input_fingerprint,
)
from app.plugins.drama.services.canvas_lighting import (
    LIGHTING_PRESETS,
    build_lighting_prompt,
    describe_lighting,
)
from app.plugins.drama.services.canvas_run import (
    UpstreamNodeSnapshot,
    assemble_inputs,
    validate_image_model_capability,
)


def _sample_lighting(**overrides) -> dict:
    base = {
        "preset": "custom",
        "contrast_ratio": "4:1",
        "ambient_kelvin": 5600,
        "key": {"enabled": True, "azimuth": 75.0, "elevation": 35.0, "intensity": 90, "kelvin": 3200, "gel": "none"},
        "fill": {"enabled": True, "azimuth": -45.0, "elevation": 10.0, "intensity": 25, "kelvin": 5600, "gel": "none"},
        "rim": {
            "enabled": True,
            "azimuth": -110.0,
            "elevation": 30.0,
            "intensity": 85,
            "kelvin": 7600,
            "gel": "cool_blue",
        },
        "keep_subject": True,
    }
    base.update(overrides)
    return base


# ---------------- S1：契约、预设、能力矩阵与双源指纹 ----------------


def test_s1_lighting_schema_validation_and_agent_compatibility():
    # 1. 合法自定义布光与全部 5 套经典预设均可校验通过
    parsed = CanvasLightingSettings.model_validate(_sample_lighting())
    assert parsed.key.kelvin == 3200
    assert parsed.rim.gel == "cool_blue"

    for key, preset in LIGHTING_PRESETS.items():
        cfg = CanvasLightingSettings.model_validate(
            {k: v for k, v in preset.items() if k not in ("label", "description")}
        )
        assert cfg.preset == key

    # 2. 全灭光源或光强全 0 必须拒绝
    with pytest.raises(ValidationError, match="至少需要启用一盏"):
        CanvasLightingSettings.model_validate(
            _sample_lighting(
                key={"enabled": False, "azimuth": 45, "elevation": 30, "intensity": 90, "kelvin": 5000, "gel": "none"},
                fill={"enabled": True, "azimuth": -45, "elevation": 10, "intensity": 0, "kelvin": 5000, "gel": "none"},
                rim={
                    "enabled": False,
                    "azimuth": -135,
                    "elevation": 40,
                    "intensity": 80,
                    "kelvin": 7000,
                    "gel": "none",
                },
            )
        )

    # 3. 布尔角度、越界色温必须拒绝
    with pytest.raises(ValidationError):
        CanvasLightSource(azimuth=True)  # type: ignore[arg-type]
    with pytest.raises(ValidationError):
        CanvasLightSource(kelvin=2000)
    with pytest.raises(ValidationError):
        CanvasLightSource(kelvin=9000)

    # 4. 非图片节点严禁写入 lighting / sheet_mode / grid_rows=1
    cleaned_img = validate_node_settings(
        "image",
        {
            "aspect_ratio": "16:9",
            "grid_cols": 3,
            "grid_rows": 1,
            "sheet_mode": "turnaround_3view",
            "lighting": _sample_lighting(),
        },
    )
    assert cleaned_img["grid_cols"] == 3 and cleaned_img["grid_rows"] == 1
    assert cleaned_img["sheet_mode"] == "turnaround_3view"
    assert cleaned_img["lighting"]["key"]["kelvin"] == 3200

    for bad_type in ("text", "script", "video", "audio", "note"):
        with pytest.raises(ValueError):
            validate_node_settings(bad_type, {"lighting": _sample_lighting()})
        with pytest.raises(ValueError):
            validate_node_settings(bad_type, {"sheet_mode": "turnaround_3view"})

    # 5. 非法网格组合（2×1）必须拒绝
    with pytest.raises(ValueError, match="3×1"):
        validate_node_settings("image", {"grid_cols": 2, "grid_rows": 1})
    with pytest.raises(ValidationError):
        CanvasSplitGridRequest(cols=2, rows=1)
    with pytest.raises(ValidationError):
        CanvasSplitGridRequest(cols=3, rows=1, panel_labels=["正面", "侧面"])

    # 6. 图像编辑模式与布光参数交叉校验
    with pytest.raises(ValidationError, match="电影重打光"):
        CanvasImageEditRequest(mode="lighting")
    with pytest.raises(ValidationError, match="仅电影布光或导演机位"):
        CanvasImageEditRequest(mode="upscale", lighting=parsed)
    ok_combo = CanvasImageEditRequest(mode="camera_angle", yaw=30, pitch=10, lighting=parsed)
    assert ok_combo.lighting is not None

    # 7. 三视图不支持自定义表情，2×2 支持 4 项自定义表情
    with pytest.raises(ValidationError):
        CanvasCharacterSheetRequest(sheet_type="turnaround_3view", expressions=["喜", "怒", "哀", "惊"])
    ok_expr = CanvasCharacterSheetRequest(sheet_type="expression_2x2", expressions=[" 微笑 ", "怒目", "落泪", "惊愕"])
    assert ok_expr.expressions == ["微笑", "怒目", "落泪", "惊愕"]

    # 8. AgentNodeSettings 兼容嵌套 lighting 与 grid_rows=1，且可产出无整数 enum 的 JSON Schema
    agent_settings = AgentNodeSettings.model_validate(
        {"grid_cols": 3, "grid_rows": 1, "sheet_mode": "turnaround_3view", "lighting": _sample_lighting()}
    )
    assert agent_settings.grid_rows == 1
    assert agent_settings.lighting is not None
    schema = AgentNodeSettings.model_json_schema()
    assert "lighting" in schema["properties"]


def test_s1_lighting_prompt_presets_and_assemble_inputs():
    cfg = _sample_lighting()
    summary = describe_lighting(cfg)
    assert "右侧" in summary and "暖橙" in summary and "主光" in summary
    assert "左侧" in summary and "冷蓝" in summary and "轮廓光" in summary
    assert "4:1" in summary

    relight_prompt = build_lighting_prompt(cfg, relight=True, extra_prompt="保留背景雨滴反光")
    assert "电影级重打光 Relight" in relight_prompt
    assert "严格保持参考图中人物的面容五官" in relight_prompt
    assert "右侧 90°" in relight_prompt and "3200K" in relight_prompt
    assert "左侧 90°" in relight_prompt and "7600K" in relight_prompt
    assert "保留背景雨滴反光" in relight_prompt

    # 普通生图注入布光提示词，但空主体仍保持 prompt 为空以便守卫拦截
    assembled_with_text = assemble_inputs(
        "image",
        "古装白衣剑客特写",
        [],
        target_settings={"lighting": cfg},
    )
    assert "古装白衣剑客特写" in assembled_with_text.prompt
    assert "电影布光控制" in assembled_with_text.prompt
    assert "3200K" in assembled_with_text.prompt

    assembled_empty = assemble_inputs("image", "   ", [], target_settings={"lighting": cfg})
    assert assembled_empty.prompt == ""

    # 有上游文本时也自动注入
    assembled_upstream = assemble_inputs(
        "image",
        "",
        [UpstreamNodeSnapshot(node_id=str(uuid4()), node_type="text", x=0, y=0, text="雪夜孤影")],
        target_settings={"lighting": cfg},
    )
    assert "雪夜孤影" in assembled_upstream.prompt and "电影布光控制" in assembled_upstream.prompt


def test_s1_image_model_capability_matrix():
    # gpt-image-1 方形参考图允许，非方形拒绝
    validate_image_model_capability("openai_compat", "gpt-image-1", has_references=True, aspect_ratio="1:1")
    validate_image_model_capability("openai_compat", "gpt-image-1", has_references=True, aspect_ratio=None)
    with pytest.raises(BadRequestError, match="仅支持 1:1"):
        validate_image_model_capability("openai_compat", "gpt-image-1", has_references=True, aspect_ratio="16:9")

    # dall-e-3 / imagen 不支持参考图
    with pytest.raises(BadRequestError, match="不支持参考图"):
        validate_image_model_capability("openai_compat", "dall-e-3", has_references=True, aspect_ratio="1:1")
    with pytest.raises(BadRequestError, match="Gemini 原生生图模型"):
        validate_image_model_capability("gemini", "imagen-3.0-generate-002", has_references=True, aspect_ratio="16:9")

    # Gemini 原生多画幅参考图与非 gpt-image-1 OpenAI 兼容模型均允许
    validate_image_model_capability(
        "gemini", "gemini-2.5-flash-image-preview", has_references=True, aspect_ratio="16:9"
    )
    validate_image_model_capability("openai_compat", "flux-kontext-pro", has_references=True, aspect_ratio="16:9")


def test_s1_dual_source_fingerprint_for_generated_and_edited_results():
    # 1. generated 图片结果修改 lighting 触发过期
    nid = str(uuid4())
    l1 = _sample_lighting()
    l2 = _sample_lighting(contrast_ratio="16:1")
    fp1 = compute_input_fingerprint("image", "主角近景", {"lighting": l1}, [])
    node_gen = SimpleNamespace(
        id=nid, type="image", ref_type=None, text="主角近景", settings={"lighting": l1}, current_result_id=1
    )
    res_gen = SimpleNamespace(
        id=1, status="ready", source="generated", media_object_id="m-1", text="", params={"input_fingerprint": fp1}
    )
    assert compute_canvas_stale_map([node_gen], [], {1: res_gen}, {})[nid][0] is False

    node_gen.settings = {"lighting": l2}
    is_stale, _ = compute_canvas_stale_map([node_gen], [], {1: res_gen}, {})[nid]
    assert is_stale is True

    # 2. edited Relight new_version：完成瞬间不过期，修改或清除 lighting 后过期
    node_nv = SimpleNamespace(
        id=nid, type="image", ref_type=None, text="", settings={"lighting": l1}, current_result_id=2
    )
    res_nv = SimpleNamespace(
        id=2,
        status="ready",
        source="edited",
        media_object_id="m-relit",
        text="",
        params={
            "fingerprint_kind": "edit_lighting",
            "from_node_id": nid,
            "from_object_id": "m-orig",
            "lighting": l1,
        },
    )
    assert compute_canvas_stale_map([node_nv], [], {2: res_nv}, {})[nid][0] is False

    node_nv.settings = {"lighting": l2}
    assert compute_canvas_stale_map([node_nv], [], {2: res_nv}, {})[nid][0] is True

    node_nv.settings = {}
    assert compute_canvas_stale_map([node_nv], [], {2: res_nv}, {})[nid][0] is True

    # 3. edited Relight new_node（派生节点）：上游源图变化时触发过期
    src_id = str(uuid4())
    dst_id = str(uuid4())
    src_node = SimpleNamespace(id=src_id, type="image", ref_type=None, text="", settings={}, current_result_id=10)
    src_res_v1 = SimpleNamespace(
        id=10, status="ready", source="uploaded", media_object_id="m-src-1", text="", params={}
    )
    dst_node = SimpleNamespace(
        id=dst_id, type="image", ref_type=None, text="", settings={"lighting": l1}, current_result_id=11
    )
    dst_res = SimpleNamespace(
        id=11,
        status="ready",
        source="edited",
        media_object_id="m-dst-1",
        text="",
        params={
            "fingerprint_kind": "edit_lighting",
            "from_node_id": src_id,
            "from_object_id": "m-src-1",
            "lighting": l1,
        },
    )
    edge = SimpleNamespace(source_id=src_id, target_id=dst_id, role="reference")
    assert compute_canvas_stale_map([src_node, dst_node], [edge], {10: src_res_v1, 11: dst_res}, {})[dst_id][0] is False

    src_res_v2 = SimpleNamespace(
        id=10, status="ready", source="uploaded", media_object_id="m-src-2", text="", params={}
    )
    stale_dst, reason_dst = compute_canvas_stale_map([src_node, dst_node], [edge], {10: src_res_v2, 11: dst_res}, {})[
        dst_id
    ]
    assert stale_dst is True and "上游参考图" in reason_dst

    # 4. edited character_sheet（含非默认造型回退默认图）：完成瞬间不过期，原造型图更新后过期
    look_id = str(uuid4())
    sheet_id = str(uuid4())
    look_node = SimpleNamespace(id=look_id, type="image", ref_type="look", text="", settings={}, current_result_id=None)
    sheet_node = SimpleNamespace(id=sheet_id, type="image", ref_type=None, text="", settings={}, current_result_id=20)
    sheet_res = SimpleNamespace(
        id=20,
        status="ready",
        source="edited",
        media_object_id="m-sheet",
        text="",
        params={
            "fingerprint_kind": "edit_character_sheet",
            "from_node_id": look_id,
            "from_object_id": "m-default-look",
            "used_default_look_fallback": True,
        },
    )
    e_sheet = SimpleNamespace(source_id=look_id, target_id=sheet_id, role="reference")
    ref_no_own = SimpleNamespace(deleted=False, prompt="", media_object_id=None)
    stale_fallback = compute_canvas_stale_map(
        [look_node, sheet_node], [e_sheet], {20: sheet_res}, {look_id: ref_no_own}
    )[sheet_id][0]
    assert stale_fallback is False
    ref_new_own = SimpleNamespace(deleted=False, prompt="", media_object_id="m-look-own-new")
    stale_updated = compute_canvas_stale_map(
        [look_node, sheet_node], [e_sheet], {20: sheet_res}, {look_id: ref_new_own}
    )[sheet_id][0]
    assert stale_updated is True


def _make_borderless_3x1_sheet(width: int = 600, height: int = 200) -> bytes:
    """构造纯白底无边框 3×1 三视图，三栏分别放置不对称留白的红/绿/蓝主体色块。"""
    img = Image.new("RGB", (width, height), (255, 255, 255))
    third = width // 3
    # 左栏偏左不对称（右侧留白多）
    for y in range(20, height - 20):
        for x in range(8, third - 40):
            img.putpixel((x, y), (220, 40, 40))
    # 中栏居中
    for y in range(20, height - 20):
        for x in range(third + 20, third * 2 - 20):
            img.putpixel((x, y), (40, 190, 60))
    # 右栏偏右不对称（左侧留白多）
    for y in range(20, height - 20):
        for x in range(third * 2 + 40, width - 8):
            img.putpixel((x, y), (40, 80, 220))
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_s2_borderless_3x1_slicing_zero_bleed_asymmetric_and_non_divisible():
    from app.plugins.drama.services.canvas_storyboard import slice_grid_image

    sheet = _make_borderless_3x1_sheet(600, 200)
    panels = slice_grid_image(sheet, cols=3, rows=1, trim_margin_ratio=0.0, auto_trim_border=False)
    assert len(panels) == 3

    # 严格 200×200，且三栏零串栏像素
    for idx, raw in enumerate(panels):
        with Image.open(BytesIO(raw)) as im:
            assert im.size == (200, 200)
            px = im.load()
            pixels = [px[x, y] for y in range(im.height) for x in range(im.width)]
            has_red = any(r > 180 and g < 80 and b < 80 for r, g, b in pixels)
            has_green = any(g > 150 and r < 80 and b < 80 for r, g, b in pixels)
            has_blue = any(b > 180 and r < 80 and g < 120 for r, g, b in pixels)
            assert (has_red, has_green, has_blue) == (idx == 0, idx == 1, idx == 2)

    # 非整除宽度（1000×300）也能稳定切分 3 栏
    odd_sheet = _make_borderless_3x1_sheet(1000, 300)
    odd_panels = slice_grid_image(odd_sheet, cols=3, rows=1, trim_margin_ratio=0.0, auto_trim_border=False)
    assert len(odd_panels) == 3
    widths = []
    for raw in odd_panels:
        with Image.open(BytesIO(raw)) as im:
            widths.append(im.width)
            assert im.height == 300
    assert sum(widths) == 1000


async def test_s2_character_sheet_look_fallback_and_split_grid(app, client, system_admin, fake_llm):
    from app.ai.providers.base import GeneratedImage
    from tests.helpers import create_ai_config, create_project, register, wait_task
    from tests.test_drama_canvas_generation import _enable_drama, _png_bytes

    base = "/api/v1/plugins/drama"
    await _enable_drama(system_admin)
    await register(client, "sheet-director")
    project = await create_project(client)
    pid = project["id"]
    img_cfg = await create_ai_config(
        client,
        name="gemini-img",
        provider="gemini",
        model_type="image",
        model="gemini-2.5-flash-image",
        is_default=True,
    )
    series = (await client.post(f"{base}/projects/{pid}/series", json={"title": "定妆测试剧"})).json()
    sid = series["id"]
    char = (await client.post(f"{base}/series/{sid}/characters", json={"name": "林渊"})).json()
    default_look = char["looks"][0]
    alt_look = (
        await client.post(
            f"{base}/characters/{char['id']}/looks",
            json={"name": "夜行战甲", "styling": "玄黑披风"},
        )
    ).json()
    empty_char = (await client.post(f"{base}/series/{sid}/characters", json={"name": "无图角色"})).json()
    empty_look = empty_char["looks"][0]
    scene = (await client.post(f"{base}/series/{sid}/scenes", json={"location": "雨夜屋檐"})).json()
    canvas = (await client.post(f"{base}/series/{sid}/canvases", json={"name": "角色定妆板"})).json()
    cid = canvas["id"]

    # 创建辅助上传节点并回写给 default_look，让 alt_look 无自有图但可回退默认造型图
    seed_id, alt_ref_id, empty_ref_id, scene_ref_id, empty_img_id = (str(uuid4()) for _ in range(5))
    ops_resp = await client.post(
        f"{base}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": seed_id, "type": "image", "x": 0, "y": 0},
                {
                    "op": "add_node",
                    "id": alt_ref_id,
                    "type": "image",
                    "x": 0,
                    "y": 260,
                    "ref_type": "look",
                    "ref_id": alt_look["id"],
                },
                {
                    "op": "add_node",
                    "id": empty_ref_id,
                    "type": "image",
                    "x": 0,
                    "y": 520,
                    "ref_type": "look",
                    "ref_id": empty_look["id"],
                },
                {
                    "op": "add_node",
                    "id": scene_ref_id,
                    "type": "image",
                    "x": 0,
                    "y": 780,
                    "ref_type": "scene",
                    "ref_id": scene["id"],
                },
                {"op": "add_node", "id": empty_img_id, "type": "image", "x": 320, "y": 260},
                {"op": "add_edge", "source_id": alt_ref_id, "target_id": empty_img_id, "role": "reference"},
            ],
        },
    )
    assert ops_resp.status_code == 200, ops_resp.text

    up = await client.post(
        f"{base}/canvases/{cid}/nodes/{seed_id}/upload",
        files={"file": ("look.png", _png_bytes(160, 160, (90, 120, 180)), "image/png")},
    )
    assert up.status_code == 201, up.text
    wb = await client.post(
        f"{base}/canvases/{cid}/nodes/{seed_id}/writeback-asset",
        json={"target_type": "look", "target_id": default_look["id"], "select": True},
    )
    assert wb.status_code == 201, wb.text

    # 1. 非默认造型无图自动回退默认造型图生成 3×1 三视图
    low_res_sheet = _make_borderless_3x1_sheet(640, 360)
    fake_llm.images.append(GeneratedImage(low_res_sheet, "image/png"))
    resp_3v = await client.post(
        f"{base}/canvases/{cid}/nodes/{alt_ref_id}/character-sheet",
        json={"sheet_type": "turnaround_3view", "ai_config_id": img_cfg["id"]},
    )
    assert resp_3v.status_code == 202, resp_3v.text
    data_3v = resp_3v.json()
    assert data_3v["cols"] == 3 and data_3v["rows"] == 1
    assert data_3v["panel_labels"] == ["正面视图", "侧面视图", "背面视图"]
    assert data_3v["task"]["id"] == data_3v["task_id"]
    sheet_node_id = data_3v["node_id"]
    assert sheet_node_id != alt_ref_id
    done_3v = await wait_task(client, data_3v["task"])
    assert done_3v["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["options"].aspect_ratio == "16:9"
    assert fake_llm.image_calls[-1]["options"].edit_mode == "character_sheet"

    detail = (await client.get(f"{base}/canvases/{cid}")).json()
    sheet_node = next(n for n in detail["nodes"] if n["id"] == sheet_node_id)
    assert sheet_node["settings"]["grid_cols"] == 3 and sheet_node["settings"]["grid_rows"] == 1
    assert sheet_node["settings"]["sheet_mode"] == "turnaround_3view"
    cur_params = sheet_node["current_result"]["params"]
    assert cur_params["sheet_type"] == "turnaround_3view"
    assert cur_params["used_default_look_fallback"] is True
    assert sheet_node["is_stale"] is False

    # 2. 一键无边框 3×1 切图（指定 result_id + spawn_videos=False + auto_trim_border=False），触发低分辨率提示
    bad_split = await client.post(
        f"{base}/canvases/{cid}/nodes/{sheet_node_id}/split-grid",
        json={"cols": 3, "rows": 1, "result_id": 999999, "spawn_videos": False},
    )
    assert bad_split.status_code == 400

    split_low = await client.post(
        f"{base}/canvases/{cid}/nodes/{sheet_node_id}/split-grid",
        json={
            "cols": 3,
            "rows": 1,
            "result_id": sheet_node["current_result_id"],
            "spawn_videos": False,
            "auto_trim_border": False,
            "trim_margin_ratio": 0.0,
            "panel_labels": ["正面视图", "侧面视图", "背面视图"],
        },
    )
    assert split_low.status_code == 201, split_low.text
    split_data = split_low.json()
    assert len(split_data["image_node_ids"]) == 3
    assert split_data["video_node_ids"] == []
    assert any("分辨率较低" in w for w in split_data["warnings"])

    # 高清 3×1（900×300 -> 每栏 300×300 >= 256）不应产生低分辨率告警
    hd_up = await client.post(
        f"{base}/canvases/{cid}/nodes/{sheet_node_id}/upload",
        files={"file": ("hd3x1.png", _make_borderless_3x1_sheet(900, 300), "image/png")},
    )
    assert hd_up.status_code == 201
    split_hd = await client.post(
        f"{base}/canvases/{cid}/nodes/{sheet_node_id}/split-grid",
        json={
            "cols": 3,
            "rows": 1,
            "result_id": hd_up.json()["id"],
            "spawn_videos": False,
            "auto_trim_border": False,
            "trim_margin_ratio": 0.0,
            "panel_labels": ["正面视图", "侧面视图", "背面视图"],
        },
    )
    assert split_hd.status_code == 201, split_hd.text
    assert split_hd.json()["warnings"] == []

    # 3. 无任何图片的角色造型与非角色引用节点（scene）必须返回 400
    r_empty = await client.post(
        f"{base}/canvases/{cid}/nodes/{empty_ref_id}/character-sheet",
        json={"sheet_type": "turnaround_3view", "ai_config_id": img_cfg["id"]},
    )
    assert r_empty.status_code == 400
    r_scene = await client.post(
        f"{base}/canvases/{cid}/nodes/{scene_ref_id}/character-sheet",
        json={"sheet_type": "turnaround_3view", "ai_config_id": img_cfg["id"]},
    )
    assert r_scene.status_code == 400

    # 4. 普通空图片节点自动借用上游角色造型参考图生成自定义 4 表情 2×2 设定表
    fake_llm.images.append(GeneratedImage(_png_bytes(512, 512, (120, 90, 140)), "image/png"))
    resp_2x2 = await client.post(
        f"{base}/canvases/{cid}/nodes/{empty_img_id}/character-sheet",
        json={
            "sheet_type": "expression_2x2",
            "expressions": ["冷笑", "震惊", "落泪", "温柔"],
            "output_mode": "new_version",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert resp_2x2.status_code == 202, resp_2x2.text
    d2 = resp_2x2.json()
    assert d2["node_id"] == empty_img_id and d2["cols"] == 2 and d2["rows"] == 2
    assert d2["panel_labels"] == ["冷笑", "震惊", "落泪", "温柔"]
    done_2x2 = await wait_task(client, d2["task"])
    assert done_2x2["status"] == "succeeded"
    for expr in ("冷笑", "震惊", "落泪", "温柔"):
        assert expr in fake_llm.image_calls[-1]["prompt"]


async def test_s2_relight_aspect_inheritance_combo_and_stale_tracking(app, client, system_admin, fake_llm):
    from app.ai.providers.base import GeneratedImage
    from tests.helpers import create_ai_config, create_project, register, wait_task
    from tests.test_drama_canvas_generation import _enable_drama, _png_bytes

    base = "/api/v1/plugins/drama"
    await _enable_drama(system_admin)
    await register(client, "relight-dp")
    project = await create_project(client)
    pid = project["id"]
    img_cfg = await create_ai_config(
        client,
        name="gemini-relight",
        provider="gemini",
        model_type="image",
        model="gemini-2.5-flash-image",
        is_default=True,
    )
    series = (await client.post(f"{base}/projects/{pid}/series", json={"title": "布光剧"})).json()
    cid = (await client.post(f"{base}/series/{series['id']}/canvases", json={"name": "布光板"})).json()["id"]

    node_id, weird_id = str(uuid4()), str(uuid4())
    op_resp = await client.post(
        f"{base}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": node_id, "type": "image", "x": 0, "y": 0, "settings": {"aspect_ratio": "1:1"}},
                {"op": "add_node", "id": weird_id, "type": "image", "x": 360, "y": 0},
            ],
        },
    )
    assert op_resp.status_code == 200

    # 上传真实像素为 16:9 的横图（与 node.settings.aspect_ratio="1:1" 不同），验证 Relight 继承源图真实画幅
    up = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/upload",
        files={"file": ("wide.png", _png_bytes(320, 180, (50, 70, 90)), "image/png")},
    )
    assert up.status_code == 201

    l1 = _sample_lighting()
    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (180, 110, 60)), "image/png"))
    rel = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/edit-image",
        json={"mode": "lighting", "lighting": l1, "output_mode": "new_version", "ai_config_id": img_cfg["id"]},
    )
    assert rel.status_code == 202, rel.text
    rel_data = rel.json()
    assert rel_data["task"]["id"] == rel_data["task_id"]
    done_rel = await wait_task(client, rel_data["task"])
    assert done_rel["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["options"].aspect_ratio == "16:9"
    assert fake_llm.image_calls[-1]["options"].edit_mode == "lighting"

    # 刚完成不能自标过期；随后修改 settings.lighting 必须立即标记过期
    detail1 = (await client.get(f"{base}/canvases/{cid}")).json()
    n1 = next(n for n in detail1["nodes"] if n["id"] == node_id)
    assert n1["is_stale"] is False
    assert n1["settings"]["lighting"]["key"]["kelvin"] == 3200

    l2 = _sample_lighting(contrast_ratio="16:1")
    patch = await client.post(
        f"{base}/canvases/{cid}/ops",
        json={
            "revision": detail1["revision"],
            "ops": [{"op": "update_node", "id": node_id, "settings": {**n1["settings"], "lighting": l2}}],
        },
    )
    assert patch.status_code == 200, patch.text
    n2 = next(n for n in patch.json()["nodes"] if n["id"] == node_id)
    assert n2["is_stale"] is True and "电影布光" in n2["stale_reason"]

    # 非标准画幅（400×120）省略 aspect_ratio 必须返回 400
    await client.post(
        f"{base}/canvases/{cid}/nodes/{weird_id}/upload",
        files={"file": ("banner.png", _png_bytes(400, 120, (40, 40, 40)), "image/png")},
    )
    bad_rel = await client.post(
        f"{base}/canvases/{cid}/nodes/{weird_id}/edit-image",
        json={"mode": "lighting", "lighting": l1, "ai_config_id": img_cfg["id"]},
    )
    assert bad_rel.status_code == 400 and "画幅" in bad_rel.json()["detail"]

    # 3D 机位 + 电影布光组合模式
    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (90, 140, 180)), "image/png"))
    combo = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/edit-image",
        json={
            "mode": "camera_angle",
            "yaw": -45,
            "pitch": 15,
            "shot_size": "close_up",
            "focal": "85mm",
            "aspect_ratio": "16:9",
            "lighting": l2,
            "output_mode": "new_node",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert combo.status_code == 202, combo.text
    done_combo = await wait_task(client, combo.json()["task"])
    assert done_combo["status"] == "succeeded"
    combo_prompt = fake_llm.image_calls[-1]["prompt"]
    assert "左前 45°" in combo_prompt and "【电影布光控制】" in combo_prompt

    # 返回错误画幅（竖图代替 16:9）会被 _verify_ratio 拦截失败
    fake_llm.images.append(GeneratedImage(_png_bytes(90, 160, (120, 40, 40)), "image/png"))
    bad_ratio_res = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/edit-image",
        json={
            "mode": "lighting",
            "lighting": l1,
            "aspect_ratio": "16:9",
            "output_mode": "new_node",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert bad_ratio_res.status_code == 202
    failed_ratio = await wait_task(client, bad_ratio_res.json()["task"])
    assert failed_ratio["status"] == "failed"


async def test_s2_atomic_admission_rollback_concurrent_race_source_busy_and_retry(app, client, system_admin, fake_llm):
    import asyncio

    from app.ai.providers.base import AIProviderError, GeneratedImage
    from app.models import AIConfig
    from app.services import ai_usage_storage
    from tests.helpers import Gate, create_ai_config, create_project, register, wait_task
    from tests.test_drama_canvas_generation import _enable_drama, _png_bytes

    base = "/api/v1/plugins/drama"
    await _enable_drama(system_admin)
    await register(client, "atomic-tester")
    project = await create_project(client)
    pid = project["id"]
    img_cfg = await create_ai_config(
        client,
        name="gemini-atomic",
        provider="gemini",
        model_type="image",
        model="gemini-2.5-flash-image",
        is_default=True,
    )
    series = (await client.post(f"{base}/projects/{pid}/series", json={"title": "原子受理剧"})).json()
    cid = (await client.post(f"{base}/series/{series['id']}/canvases", json={"name": "原子板"})).json()["id"]

    src_id = str(uuid4())
    await client.post(
        f"{base}/canvases/{cid}/ops",
        json={"revision": 0, "ops": [{"op": "add_node", "id": src_id, "type": "image", "x": 0, "y": 0}]},
    )
    up = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/upload",
        files={"file": ("base.png", _png_bytes(160, 160, (80, 90, 100)), "image/png")},
    )
    assert up.status_code == 201
    src_result_id = up.json()["id"]

    before = (await client.get(f"{base}/canvases/{cid}")).json()
    rev0 = before["revision"]
    n_count0 = len(before["nodes"])

    # 1. expected_config_instance_key 变更 409：零节点残留、零 settings 修改、revision 不变
    r_409 = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/edit-image",
        json={
            "mode": "lighting",
            "lighting": _sample_lighting(),
            "output_mode": "new_node",
            "ai_config_id": img_cfg["id"],
            "expected_config_instance_key": str(uuid4()),
        },
    )
    assert r_409.status_code == 409
    after_409 = (await client.get(f"{base}/canvases/{cid}")).json()
    assert after_409["revision"] == rev0 and len(after_409["nodes"]) == n_count0

    # 2. 预算超限失败：new_node 与 new_version 均整事务回滚，settings 与 revision 零污染
    async with app.state.sessionmaker() as db:
        cfg_row = await db.get(AIConfig, img_cfg["id"])
        await ai_usage_storage.set_price(db, cfg_row, currency="CNY", image_price_nano=2_000_000_000)
        await ai_usage_storage.set_budget(
            db, project_id=pid, currency="CNY", limit_nano=1_000_000_000, threshold_percent=80
        )
        await db.commit()

    r_budget = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/edit-image",
        json={
            "mode": "lighting",
            "lighting": _sample_lighting(),
            "output_mode": "new_version",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert r_budget.status_code == 400 and "预算" in r_budget.json()["detail"]
    after_budget = (await client.get(f"{base}/canvases/{cid}")).json()
    assert after_budget["revision"] == rev0 and len(after_budget["nodes"]) == n_count0
    src_after_budget = next(n for n in after_budget["nodes"] if n["id"] == src_id)
    assert "lighting" not in (src_after_budget["settings"] or {})

    # 解除预算限制
    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(
            db, project_id=pid, currency="CNY", limit_nano=100_000_000_000, threshold_percent=80
        )
        await db.commit()

    # 3. 并发双 new_version 请求（L1 运行中，L2 被 409 拒绝且不污染 settings.lighting）
    gate1 = Gate()
    l1 = _sample_lighting(contrast_ratio="4:1")
    l2 = _sample_lighting(contrast_ratio="16:1")
    fake_llm.image_after_gates.append(gate1)
    fake_llm.images.append(GeneratedImage(_png_bytes(160, 160, (120, 80, 60)), "image/png"))

    r_l1 = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/edit-image",
        json={"mode": "lighting", "lighting": l1, "output_mode": "new_version", "ai_config_id": img_cfg["id"]},
    )
    assert r_l1.status_code == 202
    await asyncio.wait_for(gate1.reached.wait(), timeout=10)

    r_l2 = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/edit-image",
        json={"mode": "lighting", "lighting": l2, "output_mode": "new_version", "ai_config_id": img_cfg["id"]},
    )
    assert r_l2.status_code == 409
    mid = (await client.get(f"{base}/canvases/{cid}")).json()
    src_mid = next(n for n in mid["nodes"] if n["id"] == src_id)
    assert src_mid["settings"]["lighting"]["contrast_ratio"] == "4:1"

    gate1.released.set()
    done_l1 = await wait_task(client, r_l1.json()["task"])
    assert done_l1["status"] == "succeeded"

    # 4. 源节点与源历史结果忙碌保护（new_node 运行期间禁止删源节点与删源历史，完成后可删）
    gate2 = Gate()
    fake_llm.image_after_gates.append(gate2)
    fake_llm.images.append(GeneratedImage(_png_bytes(160, 160, (60, 120, 160)), "image/png"))
    r_fork = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/edit-image",
        json={
            "mode": "lighting",
            "result_id": src_result_id,
            "lighting": l1,
            "output_mode": "new_node",
            "ai_config_id": img_cfg["id"],
        },
    )
    assert r_fork.status_code == 202
    await asyncio.wait_for(gate2.reached.wait(), timeout=10)

    cur_rev = (await client.get(f"{base}/canvases/{cid}")).json()["revision"]
    del_node_busy = await client.post(
        f"{base}/canvases/{cid}/ops",
        json={"revision": cur_rev, "ops": [{"op": "delete_node", "id": src_id}]},
    )
    assert del_node_busy.status_code == 409
    del_res_busy = await client.delete(f"{base}/canvas-results/{src_result_id}")
    assert del_res_busy.status_code == 409

    gate2.released.set()
    done_fork = await wait_task(client, r_fork.json()["task"])
    assert done_fork["status"] == "succeeded"
    del_res_ok = await client.delete(f"{base}/canvas-results/{src_result_id}")
    assert del_res_ok.status_code == 204

    # 5. 失败派生任务重试：复用原 target_node_id，不创建第二个节点、不递增 revision
    fake_llm.images.append(AIProviderError("模拟上游失败"))
    r_fail = await client.post(
        f"{base}/canvases/{cid}/nodes/{src_id}/edit-image",
        json={"mode": "lighting", "lighting": l2, "output_mode": "new_node", "ai_config_id": img_cfg["id"]},
    )
    assert r_fail.status_code == 202
    fail_node_id = r_fail.json()["node_id"]
    failed = await wait_task(client, r_fail.json()["task"])
    assert failed["status"] == "failed"

    before_retry = (await client.get(f"{base}/canvases/{cid}")).json()
    fake_llm.images.append(GeneratedImage(_png_bytes(160, 160, (140, 140, 80)), "image/png"))
    retried = await client.post(
        f"/api/v1/tasks/{failed['id']}/retry",
        params={"task_key": failed["task_key"]},
    )
    assert retried.status_code == 202, retried.text
    done_retry = await wait_task(client, retried.json())
    assert done_retry["status"] == "succeeded"

    after_retry = (await client.get(f"{base}/canvases/{cid}")).json()
    assert after_retry["revision"] == before_retry["revision"]
    assert len(after_retry["nodes"]) == len(before_retry["nodes"])
    retried_node = next(n for n in after_retry["nodes"] if n["id"] == fail_node_id)
    assert retried_node["current_result"]["status"] == "ready"


async def test_s2_real_provider_adapter_contracts(monkeypatch):
    import base64

    import httpx
    from openai import AsyncOpenAI

    from app.ai.providers.base import ImageCapabilityError, ImageInput, ImageOptions
    from app.ai.providers.openai_compat import OpenAICompatProvider
    from tests.test_drama_canvas_generation import _png_bytes
    from tests.test_image_providers import gemini_provider, image_response

    # 1. OpenAI 兼容适配器：gpt-image-1 1:1 参考图成功，16:9 与 dall-e-3 拒绝
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(200, json=image_response())

    oai_client = AsyncOpenAI(api_key="test", http_client=httpx.AsyncClient(transport=httpx.MockTransport(handle)))
    oai = OpenAICompatProvider(api_key="test")
    monkeypatch.setattr(oai, "_client", lambda: oai_client)

    ref = (ImageInput(_png_bytes(64, 64, (80, 100, 120)), "image/png"),)
    await oai.generate_image("relight", "gpt-image-1", options=ImageOptions("1:1", ref, edit_mode="lighting"))
    assert len(calls) == 1 and b"1024x1024" in calls[0].content

    with pytest.raises(ImageCapabilityError):
        await oai.generate_image("3view", "gpt-image-1", options=ImageOptions("16:9", ref, edit_mode="character_sheet"))
    with pytest.raises(ImageCapabilityError):
        await oai.generate_image("relight", "dall-e-3", options=ImageOptions("1:1", ref, edit_mode="lighting"))

    # 2. Gemini 原生适配器：支持 16:9 参考图直传，Imagen 拒绝参考图
    wide_png = _png_bytes(160, 90, (50, 90, 140))
    gemini_resp = {
        "candidates": [
            {
                "content": {
                    "parts": [{"inlineData": {"mimeType": "image/png", "data": base64.b64encode(wide_png).decode()}}]
                }
            }
        ]
    }
    gem, gem_calls, _ = gemini_provider(monkeypatch, gemini_resp)
    out = await gem.generate_image(
        "character turnaround",
        "gemini-2.5-flash-image",
        options=ImageOptions("16:9", ref, edit_mode="character_sheet"),
    )
    assert out.data == wide_png
    assert gem_calls[0][1]["generationConfig"]["imageConfig"]["aspectRatio"] == "16:9"
    with pytest.raises(ImageCapabilityError):
        await gem.generate_image(
            "relight", "imagen-3.0-generate-002", options=ImageOptions("16:9", ref, edit_mode="lighting")
        )


async def test_s2_workflow_agent_v24_transfer_and_viewer_permissions(app, client, make_client, system_admin):
    from tests.helpers import create_project, register
    from tests.test_collaboration_cover_ai import _invite
    from tests.test_drama_canvas_generation import _enable_drama, _png_bytes
    from tests.test_project_transfer import _backup, _import

    base = "/api/v1/plugins/drama"
    await _enable_drama(system_admin)
    await register(client, "wf-owner")
    project = await create_project(client)
    pid = project["id"]
    series = (await client.post(f"{base}/projects/{pid}/series", json={"title": "模板备份剧"})).json()
    cid = (await client.post(f"{base}/series/{series['id']}/canvases", json={"name": "主画布"})).json()["id"]

    lighting = _sample_lighting()
    node_id = str(uuid4())
    op_resp = await client.post(
        f"{base}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_node",
                    "id": node_id,
                    "type": "image",
                    "x": 0,
                    "y": 0,
                    "text": "角色三视图布光节点",
                    "settings": {
                        "aspect_ratio": "16:9",
                        "grid_cols": 3,
                        "grid_rows": 1,
                        "sheet_mode": "turnaround_3view",
                        "lighting": lighting,
                    },
                }
            ],
        },
    )
    assert op_resp.status_code == 200, op_resp.text

    # 1. 工作流模板保存与查询保留 lighting / grid_rows=1 / sheet_mode
    wf_resp = await client.post(
        f"{base}/canvas-workflows",
        json={
            "name": "摄影定妆布光流",
            "description": "角色设定与布光模板",
            "graph": {
                "nodes": [
                    {
                        "key": "sheet_1",
                        "type": "image",
                        "x": 0,
                        "y": 0,
                        "text": "三视图",
                        "settings": {
                            "aspect_ratio": "16:9",
                            "grid_cols": 3,
                            "grid_rows": 1,
                            "sheet_mode": "turnaround_3view",
                            "lighting": lighting,
                        },
                    }
                ],
                "edges": [],
                "groups": [],
            },
        },
    )
    assert wf_resp.status_code == 201, wf_resp.text
    wf_data = wf_resp.json()
    wf_node = wf_data["graph"]["nodes"][0]
    assert wf_node["settings"]["grid_rows"] == 1
    assert wf_node["settings"]["sheet_mode"] == "turnaround_3view"
    assert wf_node["settings"]["lighting"]["key"]["kelvin"] == 3200

    # 1b. 智能体 drama_canvas_apply_workflow 套用含新布光与 3×1 设定表参数的工作流模板
    from sqlalchemy import select

    from app.models import Project, User
    from app.plugins.drama.agent_tools import CanvasApplyWorkflowArgs, _op_apply_workflow
    from app.services.agent.tools.base import ToolCtx

    async with app.state.sessionmaker() as db:
        owner = await db.scalar(select(User).where(User.username == "wf-owner"))
        proj_row = await db.get(Project, pid)
        tool_ctx = ToolCtx(db=db, project=proj_row, user_id=owner.id, task_context=app.state.task_engine.ctx)
        applied = await _op_apply_workflow(tool_ctx, CanvasApplyWorkflowArgs(canvas_id=cid, workflow_id=wf_data["id"]))
        assert len(applied["created_nodes"]) == 1
        await db.commit()
    after_wf = (await client.get(f"{base}/canvases/{cid}")).json()
    assert len(after_wf["nodes"]) == 2
    inserted = next(n for n in after_wf["nodes"] if n["id"] != node_id)
    assert inserted["settings"]["grid_rows"] == 1
    assert inserted["settings"]["sheet_mode"] == "turnaround_3view"
    assert inserted["settings"]["lighting"]["rim"]["gel"] == "cool_blue"

    # 2. v24 单书备份导出与导入往返保留全部新 settings
    backup_zip = await _backup(client, pid)
    imported_pid = (await _import(client, backup_zip))["project"]["id"]
    imp_series = (await client.get(f"{base}/projects/{imported_pid}/series")).json()
    imp_canvases = (await client.get(f"{base}/series/{imp_series[0]['id']}/canvases")).json()
    imp_detail = (await client.get(f"{base}/canvases/{imp_canvases[0]['id']}")).json()
    imp_node = imp_detail["nodes"][0]
    assert imp_node["settings"]["grid_cols"] == 3 and imp_node["settings"]["grid_rows"] == 1
    assert imp_node["settings"]["sheet_mode"] == "turnaround_3view"
    assert imp_node["settings"]["lighting"]["rim"]["gel"] == "cool_blue"

    # 3. 查看者协作者发起三视图与重打光必须返回 403
    await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/upload",
        files={"file": ("v.png", _png_bytes(160, 90, (50, 50, 50)), "image/png")},
    )
    viewer_client = make_client()
    await register(viewer_client, "wf-viewer")
    await _invite(client, viewer_client, f"/api/v1/projects/{pid}", "wf-viewer", role="viewer")
    v_sheet = await viewer_client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/character-sheet",
        json={"sheet_type": "turnaround_3view"},
    )
    assert v_sheet.status_code == 403
    v_relight = await viewer_client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/edit-image",
        json={"mode": "lighting", "lighting": lighting},
    )
    assert v_relight.status_code == 403


async def test_s2_explicit_model_switch_and_clear_on_edit_and_character_sheet(
    app, client, system_admin, fake_llm
):
    from app.ai.providers.base import GeneratedImage
    from tests.helpers import create_ai_config, create_project, register, wait_task
    from tests.test_drama_canvas_generation import _enable_drama, _png_bytes

    base = "/api/v1/plugins/drama"
    await _enable_drama(system_admin)
    await register(client, "model-switch-director")
    project = await create_project(client)
    pid = project["id"]
    cfg_default = await create_ai_config(
        client,
        name="gemini-default",
        provider="gemini",
        model_type="image",
        model="gemini-2.5-flash-image",
        is_default=True,
    )
    cfg_alt = await create_ai_config(
        client,
        name="openai-square-only",
        provider="openai_compat",
        model_type="image",
        model="gpt-image-1",
        is_default=False,
    )
    series = (await client.post(f"{base}/projects/{pid}/series", json={"title": "换模测试剧"})).json()
    cid = (await client.post(f"{base}/series/{series['id']}/canvases", json={"name": "换模画布"})).json()["id"]

    # 节点初始绑定仅支持 1:1 的 cfg_alt
    node_id = str(uuid4())
    op_resp = await client.post(
        f"{base}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_node",
                    "id": node_id,
                    "type": "image",
                    "x": 0,
                    "y": 0,
                    "text": "主角特写",
                    "settings": {"ai_config_id": cfg_alt["id"]},
                }
            ],
        },
    )
    assert op_resp.status_code == 200, op_resp.text
    await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/upload",
        files={"file": ("wide.png", _png_bytes(320, 180, (90, 120, 150)), "image/png")},
    )

    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (140, 100, 80)), "image/png"))
    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (110, 140, 90)), "image/png"))

    # 1. 不指定 ai_config_id 继承节点绑定 cfg_alt（gpt-image-1），16:9 三视图被能力矩阵拦截
    r_blocked = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/character-sheet",
        json={"sheet_type": "turnaround_3view", "aspect_ratio": "16:9"},
    )
    assert r_blocked.status_code == 400

    # 2. 在弹窗中手动切换为 cfg_default（gemini-2.5-flash-image），三视图成功且派生节点记住新模型
    r_switch = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/character-sheet",
        json={
            "sheet_type": "turnaround_3view",
            "aspect_ratio": "16:9",
            "output_mode": "new_node",
            "ai_config_id": cfg_default["id"],
            "expected_config_instance_key": cfg_default["instance_key"],
        },
    )
    assert r_switch.status_code == 202, r_switch.text
    sheet_data = r_switch.json()
    done_sheet = await wait_task(client, sheet_data["task"])
    assert done_sheet["status"] == "succeeded"
    sheet_node = next(n for n in sheet_data["canvas"]["nodes"] if n["id"] == sheet_data["node_id"])
    assert sheet_node["settings"]["ai_config_id"] == cfg_default["id"]

    # 3. 显式传入 ai_config_id=None（清空选择以跟随默认模型），原节点 new_version 重打光跳过旧 cfg_alt 并清空节点绑定
    r_clear = await client.post(
        f"{base}/canvases/{cid}/nodes/{node_id}/edit-image",
        json={
            "mode": "lighting",
            "lighting": _sample_lighting(),
            "output_mode": "new_version",
            "ai_config_id": None,
            "expected_config_instance_key": cfg_default["instance_key"],
        },
    )
    assert r_clear.status_code == 202, r_clear.text
    clear_data = r_clear.json()
    done_clear = await wait_task(client, clear_data["task"])
    assert done_clear["status"] == "succeeded"
    updated_src = next(n for n in clear_data["canvas"]["nodes"] if n["id"] == node_id)
    assert "ai_config_id" not in updated_src["settings"]
    final_detail = (await client.get(f"{base}/canvases/{cid}")).json()
    final_src = next(n for n in final_detail["nodes"] if n["id"] == node_id)
    assert final_src["current_result"]["params"]["model"] == "gemini-2.5-flash-image"

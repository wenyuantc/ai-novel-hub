"""短剧无限创作画布的作品备份 v20 导出、导入重映射、校验与旧版兼容测试。"""

import json
from copy import deepcopy
from io import BytesIO
from uuid import uuid4

import pytest
from PIL import Image

from app.core.errors import BadRequestError, ConflictError
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasNode, DramaCanvasResult
from app.schemas.transfer import BackupOptions
from app.services.project_transfer import exporter
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_ai_config, create_project, register
from tests.test_project_transfer import _backup, _import

BASE = "/api/v1/plugins/drama"


def _png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, "PNG")
    return buf.getvalue()


async def _enable_drama(system_admin):
    resp = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert resp.is_success, resp.text


async def test_canvas_backup_roundtrip_remaps_refs_excludes_media_and_supports_legacy(app, client, system_admin):
    await _enable_drama(system_admin)
    await register(client)
    project = await create_project(client)
    pid = project["id"]
    cfg = await create_ai_config(client, name="img-cfg", model_type="image", model="gpt-image-1")

    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "画布主剧"})).json()
    sid = series["id"]
    char = (await client.post(f"{BASE}/series/{sid}/characters", json={"name": "苏棠"})).json()
    look = char["looks"][0]
    scene = (await client.post(f"{BASE}/series/{sid}/scenes", json={"location": "钟楼"})).json()
    prop = (await client.post(f"{BASE}/series/{sid}/props", json={"name": "旧钥匙"})).json()
    dead_prop = (await client.post(f"{BASE}/series/{sid}/props", json={"name": "已删道具"})).json()
    ep = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "第一集"})).json()
    shot = (
        await client.post(
            f"{BASE}/episodes/{ep['id']}/shots",
            json={"title": "钟楼俯瞰", "video_prompt": "缓慢拉远", "duration_seconds": 5},
        )
    ).json()

    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "分镜试验板"})).json()["id"]
    g_main = str(uuid4())
    n_text, n_img, n_vid = str(uuid4()), str(uuid4()), str(uuid4())
    n_look, n_scene, n_prop, n_dead, n_shot = (str(uuid4()) for _ in range(5))

    ops = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_group",
                    "id": g_main,
                    "title": "主分镜组",
                    "color": "blue",
                    "x": -10,
                    "y": -20,
                    "width": 620,
                    "height": 340,
                },
                {
                    "op": "add_node",
                    "id": n_text,
                    "type": "text",
                    "group_id": g_main,
                    "x": 10.5,
                    "y": 20.5,
                    "text": "钟楼月色",
                },
                {
                    "op": "add_node",
                    "id": n_img,
                    "type": "image",
                    "group_id": g_main,
                    "x": 260,
                    "y": 40,
                    "text": "胶片质感",
                    "settings": {"aspect_ratio": "16:9", "ai_config_id": cfg["id"]},
                },
                {"op": "add_node", "id": n_vid, "type": "video", "x": 520, "y": 80},
                {
                    "op": "add_node", "id": n_look, "type": "image", "x": 10, "y": 200,
                    "ref_type": "look", "ref_id": look["id"],
                },
                {
                    "op": "add_node", "id": n_scene, "type": "image", "x": 10, "y": 320,
                    "ref_type": "scene", "ref_id": scene["id"],
                },
                {
                    "op": "add_node", "id": n_prop, "type": "image", "x": 10, "y": 440,
                    "ref_type": "prop", "ref_id": prop["id"],
                },
                {
                    "op": "add_node", "id": n_dead, "type": "image", "x": 10, "y": 560,
                    "ref_type": "prop", "ref_id": dead_prop["id"],
                },
                {
                    "op": "add_node", "id": n_shot, "type": "video", "x": 10, "y": 680,
                    "ref_type": "shot", "ref_id": shot["id"],
                },
                {"op": "add_edge", "source_id": n_text, "target_id": n_img},
                {"op": "add_edge", "source_id": n_look, "target_id": n_img},
                {"op": "add_edge", "source_id": n_shot, "target_id": n_vid},
                {"op": "set_viewport", "x": 42, "y": -18, "zoom": 0.85},
            ],
        },
    )
    assert ops.status_code == 200, ops.text

    # 删掉 dead_prop 使 n_dead 成为「来源已删除」引用节点
    assert (await client.delete(f"{BASE}/props/{dead_prop['id']}?revision={dead_prop['revision']}")).status_code == 204

    # 给图片节点上传一张图，给文本节点写一条已完成文本结果
    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img}/upload",
        files={"file": ("x.png", _png_bytes((20, 80, 180)), "image/png")},
    )
    assert up.status_code == 201
    async with app.state.sessionmaker.begin() as db:
        t_res = DramaCanvasResult(
            node_id=n_text,
            kind="text",
            text="钟楼顶层月色如银",
            status="ready",
            source="generated",
            params={"prompt": "钟楼月色", "text_node_ids": [n_text]},
        )
        db.add(t_res)
        await db.flush()
        t_node = await db.get(DramaCanvasNode, n_text)
        t_node.current_result_id = t_res.id

    # 1. 备份估算给出画布媒体未包含提示
    est = (await client.get(f"/api/v1/projects/{pid}/backup/estimate")).json()
    assert any("画布媒体结果" in w for w in est["warnings"])

    # 2. 导出 v21 备份：含分组、结构与文本结果，不含图片结果和 current_result_id
    exported = await _backup(client, pid)
    assert (exported["version"], exported["app_schema"]) == (22, "0089")
    tables = exported["tables"]
    assert len(tables["drama_canvases"]) == 1
    assert len(tables["drama_canvas_groups"]) == 1
    assert len(tables["drama_canvas_nodes"]) == 8
    assert all("current_result_id" not in row for row in tables["drama_canvas_nodes"])
    assert len(tables["drama_canvas_edges"]) == 3
    assert len(tables["drama_canvas_results"]) == 1
    assert tables["drama_canvas_results"][0]["kind"] == "text"
    assert tables["drama_canvas_results"][0]["text"] == "钟楼顶层月色如银"

    # 3. 校验各种恶意/损坏备份均被拒绝
    dup_uuid = deepcopy(exported)
    dup_uuid["tables"]["drama_canvas_nodes"].append(deepcopy(dup_uuid["tables"]["drama_canvas_nodes"][0]))
    with pytest.raises(BadRequestError, match="重复"):
        parse_backup(json.dumps(dup_uuid).encode())

    cycle = deepcopy(exported)
    cycle["tables"]["drama_canvas_edges"].append({"canvas_id": cid, "source_id": n_img, "target_id": n_text})
    with pytest.raises(BadRequestError, match="循环|不能连接"):
        parse_backup(json.dumps(cycle).encode())

    cross_series = deepcopy(exported)
    cross_series["tables"]["drama_series"].append({**cross_series["tables"]["drama_series"][0], "id": sid + 99})
    cross_series["tables"]["drama_props"][0]["series_id"] = sid + 99
    with pytest.raises(BadRequestError, match="跨剧|其他短剧"):
        parse_backup(json.dumps(cross_series).encode())

    smuggled_media = deepcopy(exported)
    smuggled_media["tables"]["drama_canvas_results"].append(
        {
            "id": 999,
            "node_id": n_img,
            "kind": "image",
            "text": "",
            "status": "ready",
            "source": "uploaded",
            "params": {},
        }
    )
    with pytest.raises(BadRequestError, match="仅支持普通文本或脚本节点"):
        parse_backup(json.dumps(smuggled_media).encode())

    legacy_smuggle = deepcopy(exported)
    legacy_smuggle["version"] = 19
    with pytest.raises(BadRequestError, match="旧版备份不支持短剧画布"):
        parse_backup(json.dumps(legacy_smuggle).encode())

    v20_smuggle = deepcopy(exported)
    v20_smuggle["version"] = 20
    with pytest.raises(BadRequestError, match="旧版备份不支持短剧画布分组"):
        parse_backup(json.dumps(v20_smuggle).encode())

    # 4. 导入到同库的新作品：节点/分组 UUID 全部重生成、位置/连线/视角/分组归属/引用重映射、媒体节点为空且可读
    imported_pid = (await _import(client, exported))["project"]["id"]
    new_series_list = (await client.get(f"{BASE}/projects/{imported_pid}/series")).json()
    new_sid = new_series_list[0]["id"]
    new_canvases = (await client.get(f"{BASE}/series/{new_sid}/canvases")).json()
    assert len(new_canvases) == 1 and new_canvases[0]["name"] == "分镜试验板"
    new_cid = new_canvases[0]["id"]
    detail = (await client.get(f"{BASE}/canvases/{new_cid}")).json()

    assert detail["viewport"] == {"x": 42.0, "y": -18.0, "zoom": 0.85}
    assert len(detail["groups"]) == 1
    new_group = detail["groups"][0]
    assert new_group["id"] != g_main and new_group["title"] == "主分镜组" and new_group["color"] == "blue"
    assert len(detail["nodes"]) == 8
    old_ids = {n_text, n_img, n_vid, n_look, n_scene, n_prop, n_dead, n_shot}
    assert old_ids.isdisjoint({n["id"] for n in detail["nodes"]})
    assert len(detail["edges"]) == 3

    new_img = next(n for n in detail["nodes"] if n["type"] == "image" and n["ref_type"] is None)
    assert new_img["group_id"] == new_group["id"]
    assert new_img["current_result"] is None and new_img["result_count"] == 0
    assert new_img["settings"] == {"aspect_ratio": "16:9"}  # ai_config_id 已剥离
    assert (new_img["x"], new_img["y"]) == (260.0, 40.0)

    new_text = next(n for n in detail["nodes"] if n["type"] == "text")
    assert new_text["group_id"] == new_group["id"]
    text_results = (await client.get(f"{BASE}/canvases/{new_cid}/nodes/{new_text['id']}/results")).json()
    assert len(text_results) == 1 and text_results[0]["text"] == "钟楼顶层月色如银"

    # 引用关系全部重映射到新剧的新素材，已删来源稳定标记 deleted=True
    new_look = next(n for n in detail["nodes"] if n["ref_type"] == "look")
    assert new_look["ref_id"] != look["id"] and new_look["reference"]["deleted"] is False
    assert new_look["reference"]["title"].startswith("苏棠·")

    new_scene = next(n for n in detail["nodes"] if n["ref_type"] == "scene")
    assert new_scene["ref_id"] != scene["id"] and new_scene["reference"]["title"] == "钟楼"

    new_shot = next(n for n in detail["nodes"] if n["ref_type"] == "shot")
    assert new_shot["ref_id"] != shot["id"] and new_shot["reference"]["prompt"] == "缓慢拉远"

    props_refs = [n for n in detail["nodes"] if n["ref_type"] == "prop"]
    live_prop = next(n for n in props_refs if not n["reference"]["deleted"])
    dead_prop_node = next(n for n in props_refs if n["reference"]["deleted"])
    assert live_prop["ref_id"] != prop["id"] and live_prop["reference"]["title"] == "旧钥匙"
    assert dead_prop_node["ref_id"] == 0 and dead_prop_node["reference"]["title"] == "来源已删除"

    # 5. 旧版本 v19 / v20 备份（无画布表 / 无分组表）仍可干净导入
    v20 = deepcopy(exported)
    v20["version"] = 20
    v20["tables"].pop("drama_canvas_groups", None)
    for node_row in v20["tables"]["drama_canvas_nodes"]:
        node_row.pop("group_id", None)
    v20_pid = (await _import(client, v20))["project"]["id"]
    v20_sid = (await client.get(f"{BASE}/projects/{v20_pid}/series")).json()[0]["id"]
    v20_cid = (await client.get(f"{BASE}/series/{v20_sid}/canvases")).json()[0]["id"]
    v20_detail = (await client.get(f"{BASE}/canvases/{v20_cid}")).json()
    assert v20_detail["groups"] == [] and len(v20_detail["nodes"]) == 8

    v19 = deepcopy(exported)
    v19["version"] = 19
    for tbl in (
        "drama_canvases",
        "drama_canvas_groups",
        "drama_canvas_nodes",
        "drama_canvas_edges",
        "drama_canvas_results",
    ):
        v19["tables"].pop(tbl, None)
    v19_pid = (await _import(client, v19))["project"]["id"]
    v19_sid = (await client.get(f"{BASE}/projects/{v19_pid}/series")).json()[0]["id"]
    assert (await client.get(f"{BASE}/series/{v19_sid}/canvases")).json() == []


async def test_canvas_concurrent_edit_blocks_export(app, client, system_admin):
    await _enable_drama(system_admin)
    user = await register(client)
    pid = (await create_project(client))["id"]
    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "并发测试剧"})).json()
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "板1"})).json()["id"]

    async with app.state.sessionmaker() as db:
        plan = await exporter.prepare_export(db, user["id"], pid, BackupOptions())
    async with app.state.sessionmaker.begin() as db:
        row = await db.get(DramaCanvas, cid)
        row.revision += 1
    async with app.state.sessionmaker() as db:
        with pytest.raises(ConflictError, match="插件资料已变化"):
            await exporter.validate_export(db, plan)

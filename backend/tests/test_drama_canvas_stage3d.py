"""短剧无限画布 3D 导演台（stage3d）：迁移 0094、快照恢复、两阶段上传、空间提示词、机位独立过期、智能体与备份 v25。"""

import asyncio
import json
import re
import sqlite3
import threading
import time
from contextlib import closing
from copy import deepcopy
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import select, text

from app.models.media import MediaObject
from app.plugins.drama.services import canvas_stage3d
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_agent_runtime import call, change_action
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_generation import _enable_drama, _png_bytes
from tests.test_drama_episode_models import share
from tests.test_drama_transfer import _seed_native
from tests.test_project_transfer import _backup, _import
from tests.test_task_worker_migration import migration_db as migration_db


def _sample_png() -> bytes:
    return _png_bytes(64, 64, (80, 120, 200))


def _make_render_meta(stage3d_cfg: dict, *, camera_id: str, channel: str = "clay", **extra) -> str:
    fp = canvas_stage3d.compute_stage3d_camera_fingerprint(stage3d_cfg, camera_id, channel)
    assert fp is not None
    payload = {
        "camera_id": camera_id,
        "channel": channel,
        "output_mode": "current_node",
        "rendered_scene_fingerprint": fp,
        "spatial_summary": {
            "camera_angle_hint": "eye_level",
            "visible_actors": [
                {
                    "name": "高个剑客",
                    "color": "cobalt",
                    "horizontal": "left",
                    "depth_layer": "midground",
                    "height_scale": 1.12,
                    "pose_preset": "sword_slash",
                    "left_hand_prop": "none",
                    "right_hand_prop": "sword",
                },
                {
                    "name": "矮个对手",
                    "color": "vermilion",
                    "horizontal": "right",
                    "depth_layer": "foreground",
                    "height_scale": 0.88,
                    "pose_preset": "guard",
                    "left_hand_prop": "none",
                    "right_hand_prop": "sword",
                },
            ],
            "prop_count": 2,
        },
        **extra,
    }
    return json.dumps(payload, ensure_ascii=False)


async def _setup_series_and_canvas(client, system_admin, *, title: str = "3D导演台作品"):
    await _enable_drama(system_admin)
    await register(client, f"u_{uuid4().hex[:8]}")
    pid = (await create_project(client, title=title))["id"]
    sid = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "主剧集"})).json()["id"]
    ch1 = (
        await client.post(f"{BASE}/series/{sid}/characters", json={"name": "陆沉", "description": "高大剑客"})
    ).json()
    ch2 = (
        await client.post(f"{BASE}/series/{sid}/characters", json={"name": "萧寒", "description": "灵巧对手"})
    ).json()
    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "3D主画布"})).json()["id"]
    return pid, sid, cid, ch1, ch2


async def test_migration_0094_autoincrement_highwater_and_snapshot_restore(migration_db, tmp_path):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0093")

    n1 = str(uuid4())
    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
        await _seed_native(db)
        await db.execute(
            text(
                "INSERT INTO drama_canvases (id, series_id, name, viewport, timeline, revision) "
                "VALUES (1, 1, 'c1', '{}', '{}', 0)"
            )
        )
        await db.execute(
            text(
                "INSERT INTO drama_canvas_nodes (id, canvas_id, type, x, y, text, settings) "
                "VALUES (:nid, 1, 'text', 0, 0, 'hi', '{}')"
            ),
            {"nid": n1},
        )
        result_id = await db.scalar(
            text(
                "INSERT INTO drama_canvas_results (node_id, kind, text, status, params, error_message, source) "
                "VALUES (:nid, 'text', 'r1', 'ready', '{}', '', 'generated') RETURNING id"
            ),
            {"nid": n1},
        )
        await db.execute(
            text("UPDATE drama_canvas_nodes SET current_result_id = :result_id WHERE id = :nid"),
            {"nid": n1, "result_id": result_id},
        )
        if engine.dialect.name == "sqlite":
            await db.execute(text("UPDATE sqlite_sequence SET seq = 99 WHERE name = 'drama_canvas_results'"))

    await asyncio.to_thread(command.upgrade, cfg, "0094")

    n3d = str(uuid4())
    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
            assert (await db.exec_driver_sql("PRAGMA foreign_key_check")).fetchall() == []
            ddl = (
                await db.exec_driver_sql(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_results'"
                )
            ).scalar_one()
            assert "AUTOINCREMENT" in ddl.upper()
        await db.execute(
            text(
                "INSERT INTO drama_canvas_nodes (id, canvas_id, type, x, y, text, settings) "
                "VALUES (:nid, 1, 'stage3d', 10, 20, '', '{}')"
            ),
            {"nid": n3d},
        )
        await db.execute(
            text(
                "INSERT INTO drama_canvas_results (node_id, kind, text, status, params, error_message, source) "
                "VALUES (:nid, 'text', 'after-0094', 'ready', '{}', '', 'generated')"
            ),
            {"nid": n1},
        )
        if engine.dialect.name == "sqlite":
            new_id = (await db.exec_driver_sql("SELECT last_insert_rowid()")).scalar_one()
            assert new_id == 100

    if engine.dialect.name == "sqlite":
        snap = tmp_path / "snap-0094.db"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snap, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snap, tmp_path / "ok-0094.db") == "0094"

        # 伪造 0093 版本号但保持 0094 约束结构 → 双向一致检查拒绝
        bad_ver = tmp_path / "bad-ver.db"
        bad_ver.write_bytes(snap.read_bytes())
        with closing(sqlite3.connect(bad_ver)) as conn:
            conn.execute("UPDATE alembic_version SET version_num = '0093'")
            conn.commit()
        with pytest.raises(ValueError, match="3D 导演台约束"):
            await asyncio.to_thread(restore_sqlite_snapshot, bad_ver, tmp_path / "out-bad-ver.db")

        # 伪造 0094 版本号但用注释夹带 'stage3d' 而 CHECK 未放行 → 精确命名 CHECK 解析器拒绝
        spoof_comment = tmp_path / "spoof-comment.db"
        spoof_comment.write_bytes(snap.read_bytes())
        with closing(sqlite3.connect(spoof_comment)) as conn:
            orig_sql = conn.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_nodes'"
            ).fetchone()[0]
            stripped_sql = re.sub(r",\s*'stage3d'", "", orig_sql)
            assert stripped_sql != orig_sql
            tampered_sql = stripped_sql + " -- 'stage3d'"
            conn.execute("PRAGMA writable_schema=ON")
            conn.execute(
                "UPDATE sqlite_schema SET sql = ? WHERE type='table' AND name='drama_canvas_nodes'",
                (tampered_sql,),
            )
            conn.execute("PRAGMA writable_schema=OFF")
            conn.commit()
        with pytest.raises(ValueError, match="3D 导演台约束"):
            await asyncio.to_thread(restore_sqlite_snapshot, spoof_comment, tmp_path / "out-spoof.db")

        # 伪造 drama_canvas_results 丢失 AUTOINCREMENT → 拒绝恢复
        no_autoinc = tmp_path / "no-autoinc.db"
        no_autoinc.write_bytes(snap.read_bytes())
        with closing(sqlite3.connect(no_autoinc)) as conn:
            orig_res_sql = conn.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_results'"
            ).fetchone()[0]
            tampered_res_sql = re.sub(r"\bAUTOINCREMENT\b", "", orig_res_sql, flags=re.IGNORECASE)
            assert tampered_res_sql != orig_res_sql
            conn.execute("PRAGMA writable_schema=ON")
            conn.execute(
                "UPDATE sqlite_schema SET sql = ? WHERE type='table' AND name='drama_canvas_results'",
                (tampered_res_sql,),
            )
            conn.execute("PRAGMA writable_schema=OFF")
            conn.commit()
        with pytest.raises(ValueError, match="AUTOINCREMENT"):
            await asyncio.to_thread(restore_sqlite_snapshot, no_autoinc, tmp_path / "out-no-autoinc.db")

    # 存在 stage3d 节点时拒绝降级到 0093
    with pytest.raises(RuntimeError, match="stage3d"):
        await asyncio.to_thread(command.downgrade, cfg, "0093")

    # 清除 stage3d 节点后，新增 rendered 结果同样拒绝降级
    async with engine.begin() as db:
        await db.execute(text("DELETE FROM drama_canvas_nodes WHERE type = 'stage3d'"))
        await db.execute(
            text(
                "INSERT INTO drama_canvas_results (node_id, kind, text, status, params, error_message, source) "
                "VALUES (:nid, 'image', '', 'pending', '{}', '', 'rendered')"
            ),
            {"nid": n1},
        )
    with pytest.raises(RuntimeError, match="rendered"):
        await asyncio.to_thread(command.downgrade, cfg, "0093")

    # 清除 rendered 结果后可干净降级到 0093 且保留 AUTOINCREMENT
    async with engine.begin() as db:
        await db.execute(text("DELETE FROM drama_canvas_results WHERE source = 'rendered'"))
    await asyncio.to_thread(command.downgrade, cfg, "0093")
    if engine.dialect.name == "sqlite":
        async with engine.connect() as db:
            ddl_after = (
                await db.exec_driver_sql(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_results'"
                )
            ).scalar_one()
            assert "AUTOINCREMENT" in ddl_after.upper()


async def test_stage3d_schema_bindings_permissions_and_render_lifecycle(
    app, client, make_client, system_admin
):
    pid, sid, cid, ch1, ch2 = await _setup_series_and_canvas(client, system_admin)
    other_sid = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "另一部剧"})).json()["id"]
    other_ch = (await client.post(f"{BASE}/series/{other_sid}/characters", json={"name": "跨剧角色"})).json()

    sources = (await client.get(f"{BASE}/series/{sid}/canvas-sources")).json()
    assert [c["id"] for c in sources["characters"]] == [ch1["id"], ch2["id"]]

    # 跨剧 character_id 拒绝 400
    bad_scene = canvas_stage3d.default_stage3d_settings("duel_confrontation")
    bad_scene["actors"][0]["character_id"] = other_ch["id"]
    r_cross = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [{"op": "add_node", "id": str(uuid4()), "type": "stage3d", "settings": {"stage3d": bad_scene}}],
        },
    )
    assert r_cross.status_code == 400

    # 合法 stage3d 节点（含三自由度肩部 yaw 与同剧角色绑定）
    scene = canvas_stage3d.default_stage3d_settings("duel_confrontation")
    scene["actors"][0]["character_id"] = ch1["id"]
    scene["actors"][0]["name"] = ch1["name"]
    scene["actors"][0]["joints"]["r_shoulder_yaw"] = -40.0
    scene["actors"][1]["character_id"] = ch2["id"]
    scene["actors"][1]["name"] = ch2["name"]
    stage_id = str(uuid4())
    res_add = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [{"op": "add_node", "id": stage_id, "type": "stage3d", "settings": {"stage3d": scene}}],
        },
    )
    assert res_add.status_code == 200
    rev = res_add.json()["revision"]
    stored_scene = res_add.json()["nodes"][0]["settings"]["stage3d"]
    assert stored_scene["actors"][0]["joints"]["r_shoulder_yaw"] == -40.0

    # bool 数字 / 额外字段 / 非法 JSON meta 均安全返回 422（不 500）
    r_bad_json = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("clay.png", _sample_png(), "image/png")},
        data={"meta": "{not-json"},
    )
    assert r_bad_json.status_code == 422
    r_extra = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("clay.png", _sample_png(), "image/png")},
        data={"meta": json.dumps({"camera_id": "cam-ots", "rendered_scene_fingerprint": "0" * 24, "evil": 1})},
    )
    assert r_extra.status_code == 422

    # 场景指纹失配（旧图上传）拒绝 409 stage3d_scene_changed，且无残留 ready 媒体
    r_stale_fp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("clay.png", _sample_png(), "image/png")},
        data={"meta": _make_render_meta(stored_scene, camera_id="cam-ots", rendered_scene_fingerprint="a" * 24)},
    )
    assert r_stale_fp.status_code == 409
    assert r_stale_fp.json().get("code") == "stage3d_scene_changed"

    # Viewer 只读权限 403
    viewer = make_client()
    await share(client, viewer, pid, "stage3d-viewer", "viewer")
    r_viewer = await viewer.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("clay.png", _sample_png(), "image/png")},
        data={"meta": _make_render_meta(stored_scene, camera_id="cam-ots")},
    )
    assert r_viewer.status_code == 403

    # 正常渲染落盘 1：保存到本 stage3d 节点（不递增 revision）
    r_cur = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("clay.png", _sample_png(), "image/png")},
        data={"meta": _make_render_meta(stored_scene, camera_id="cam-ots", channel="clay", output_mode="current_node")},
    )
    assert r_cur.status_code == 201
    cur_data = r_cur.json()
    assert cur_data["canvas"]["revision"] == rev
    assert cur_data["result"]["source"] == "rendered"
    assert cur_data["result"]["params"]["camera_name"] == "越肩机位"
    assert cur_data["result"]["params"]["focal_mm"] == 50.0

    # 正常渲染落盘 2：派生独立 image 节点（低仰拍深度图，原子创建节点 + reference 边，revision + 1）
    r_new = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("depth.png", _sample_png(), "image/png")},
        data={
            "meta": _make_render_meta(
                stored_scene, camera_id="cam-low", channel="depth", output_mode="new_node", expected_revision=rev
            )
        },
    )
    assert r_new.status_code == 201
    new_data = r_new.json()
    assert new_data["canvas"]["revision"] == rev + 1
    derived_id = new_data["node"]["id"]
    assert new_data["node"]["type"] == "image"
    assert new_data["result"]["params"]["from_node_id"] == stage_id
    assert new_data["result"]["params"]["channel"] == "depth"
    assert any(
        e["source_id"] == stage_id and e["target_id"] == derived_id and e["role"] == "reference"
        for e in new_data["canvas"]["edges"]
    )

    # 预期 revision 失配返回 409 且确认无未挂接 ready 媒体
    r_rev_conflict = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("depth.png", _sample_png(), "image/png")},
        data={
            "meta": _make_render_meta(
                stored_scene, camera_id="cam-low", channel="depth", output_mode="new_node", expected_revision=rev
            )
        },
    )
    assert r_rev_conflict.status_code == 409
    async with app.state.sessionmaker() as db:
        ready_roots = list(
            await db.scalars(
                select(MediaObject.id).where(
                    MediaObject.project_id == pid,
                    MediaObject.parent_id.is_(None),
                    MediaObject.status == "ready",
                )
            )
        )
        assert len(ready_roots) == 2


async def test_stage3d_spatial_prompt_priority_per_camera_stale_and_run_guards(
    app, client, system_admin
):
    pid, sid, cid, ch1, _ = await _setup_series_and_canvas(client, system_admin)
    scene = canvas_stage3d.default_stage3d_settings("duel_confrontation")
    scene["actors"][0]["character_id"] = ch1["id"]
    scene["actors"][0]["name"] = ch1["name"]

    stage_id = str(uuid4())
    downstream_id = str(uuid4())
    res_init = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": stage_id, "type": "stage3d", "settings": {"stage3d": scene}},
                {"op": "add_node", "id": downstream_id, "type": "image", "text": "古装武侠电影镜头"},
            ],
        },
    )
    assert res_init.status_code == 200
    rev = res_init.json()["revision"]
    stored_scene = next(n for n in res_init.json()["nodes"] if n["id"] == stage_id)["settings"]["stage3d"]

    # 渲染本节点 cam-ots（A），并派生 cam-low（B）为独立图片节点
    r_a = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("a.png", _sample_png(), "image/png")},
        data={"meta": _make_render_meta(stored_scene, camera_id="cam-ots", channel="clay", output_mode="current_node")},
    )
    assert r_a.status_code == 201
    r_b = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        files={"file": ("b.png", _sample_png(), "image/png")},
        data={"meta": _make_render_meta(stored_scene, camera_id="cam-low", channel="depth", output_mode="new_node")},
    )
    assert r_b.status_code == 201
    derived_b_id = r_b.json()["node"]["id"]
    rev = r_b.json()["canvas"]["revision"]

    # 显式 /run 拒绝 stage3d 与派生机位参考快照
    assert (await client.post(f"{BASE}/canvases/{cid}/nodes/{stage_id}/run", json={})).status_code == 400
    r_run_derived = await client.post(f"{BASE}/canvases/{cid}/nodes/{derived_b_id}/run", json={})
    assert r_run_derived.status_code == 400
    assert r_run_derived.json().get("code") == "stage3d_snapshot_readonly_run"

    # 连接 derived_b -> downstream_id，检查空间提示词注入与指纹
    res_edge = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": rev,
            "ops": [{"op": "add_edge", "source_id": derived_b_id, "target_id": downstream_id, "role": "reference"}],
        },
    )
    assert res_edge.status_code == 200
    rev = res_edge.json()["revision"]

    prev_on = (await client.get(f"{BASE}/canvases/{cid}/nodes/{downstream_id}/inputs")).json()
    assert len(prev_on["image_nodes"]) == 1
    assert len(prev_on["spatial_prompts"]) == 1
    assert "深度图" in prev_on["prompt"] and "高个剑客" in prev_on["prompt"]
    fp_on = prev_on["input_fingerprint"]

    # 在派生 image 节点覆盖关闭 inject_spatial_prompt -> 提示词移除且 input_fingerprint 变化！
    res_off = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": rev,
            "ops": [
                {
                    "op": "update_node",
                    "id": derived_b_id,
                    "settings": {"aspect_ratio": "16:9", "inject_spatial_prompt": False},
                }
            ],
        },
    )
    assert res_off.status_code == 200
    rev = res_off.json()["revision"]
    prev_off = (await client.get(f"{BASE}/canvases/{cid}/nodes/{downstream_id}/inputs")).json()
    assert prev_off["spatial_prompts"] == []
    assert "深度图" not in prev_off["prompt"]
    assert prev_off["input_fingerprint"] != fp_on

    # 机位独立过期验证：仅修改机位 A (cam-ots) 坐标 -> stage3d 当前图 A 标 stale，派生机位 B 必须保持 False！
    scene_mod_a = deepcopy(stored_scene)
    for cam in scene_mod_a["cameras"]:
        if cam["id"] == "cam-ots":
            cam["position"][0] += 1.5
    res_mod_a = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": rev, "ops": [{"op": "update_node", "id": stage_id, "settings": {"stage3d": scene_mod_a}}]},
    )
    assert res_mod_a.status_code == 200
    rev = res_mod_a.json()["revision"]
    nodes_by_id = {n["id"]: n for n in res_mod_a.json()["nodes"]}
    assert nodes_by_id[stage_id]["is_stale"] is True
    assert nodes_by_id[derived_b_id]["is_stale"] is False

    # 修改公共角色姿态 -> 机位 A 与派生机位 B 同时标 stale
    scene_mod_actor = deepcopy(scene_mod_a)
    scene_mod_actor["actors"][0]["rotation_y"] = 45.0
    res_mod_actor = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": rev,
            "ops": [{"op": "update_node", "id": stage_id, "settings": {"stage3d": scene_mod_actor}}],
        },
    )
    assert res_mod_actor.status_code == 200
    nodes_by_id = {n["id"]: n for n in res_mod_actor.json()["nodes"]}
    assert nodes_by_id[stage_id]["is_stale"] is True
    assert nodes_by_id[derived_b_id]["is_stale"] is True


async def test_stage3d_workflow_agent_and_v25_backup_remap_overlap(
    app, client, system_admin, fake_llm
):
    pid, sid, cid, ch1, ch2 = await _setup_series_and_canvas(client, system_admin)
    await create_ai_config(client, model_type="text", model="agent-model")

    # 1. 保存含完整自定义骨骼姿态的 3D 个人工作流模板 -> character_id 自动剥离
    custom_scene = canvas_stage3d.default_stage3d_settings("duel_confrontation")
    custom_scene["actors"][0]["character_id"] = ch1["id"]
    custom_scene["actors"][0]["joints"]["l_shoulder_yaw"] = 33.0
    wf_res = await client.post(
        f"{BASE}/canvas-workflows",
        json={
            "name": "3D自定义武打模板",
            "description": "保留自定义骨骼",
            "graph": {
                "groups": [
                    {"key": "g1", "title": "武打组", "color": "purple", "x": 0, "y": 0, "width": 700, "height": 340}
                ],
                "nodes": [
                    {
                        "key": "n1",
                        "type": "stage3d",
                        "x": 20,
                        "y": 40,
                        "text": "",
                        "settings": {"stage3d": custom_scene},
                        "group_key": "g1",
                    },
                    {
                        "key": "n2",
                        "type": "image",
                        "x": 360,
                        "y": 40,
                        "text": "写实成图",
                        "settings": {"aspect_ratio": "16:9"},
                        "group_key": "g1",
                    },
                ],
                "edges": [{"source_key": "n1", "target_key": "n2", "role": "reference"}],
            },
        },
    )
    assert wf_res.status_code == 201
    wf = wf_res.json()
    assert wf["graph"]["nodes"][0]["settings"]["stage3d"]["actors"][0]["character_id"] is None
    assert wf["graph"]["nodes"][0]["settings"]["stage3d"]["actors"][0]["joints"]["l_shoulder_yaw"] == 33.0

    # 2. 通过智能体 drama_canvas_apply_workflow 套用个人完整 3D 模板 -> 预览+确认无损还原骨骼
    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "3D导演会话"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"
    page_ctx = {
        "route": f"/projects/{pid}/drama/{sid}/canvas/{cid}",
        "drama_series_id": sid,
        "drama_canvas_id": cid,
    }
    fake_llm.push_tools(
        [call("drama_canvas_apply_workflow", {"canvas_id": cid, "workflow_id": wf["id"]}, "c1")]
    )
    fake_llm.push_tools([("text", {"text": "已为你提议套用 3D 自定义武打模板。"})])
    turn_res = await client.post(
        f"{conv_url}/messages",
        json={"content": "套用我的 3D 模板", "page_context": page_ctx},
    )
    assert turn_res.status_code == 202
    task_ref = turn_res.json()["task"]
    t1 = await wait_task(client, task_ref, statuses=("paused", "succeeded", "failed"))
    assert t1["status"] == "paused", t1
    detail_conv = (await client.get(conv_url)).json()
    assert len(detail_conv["changes"]) == 1
    wf_change = detail_conv["changes"][0]
    confirm_res = await client.post(
        f"{agent_base}/changes/{wf_change['id']}/confirm",
        json=change_action(wf_change),
    )
    assert confirm_res.status_code == 200, confirm_res.text
    await wait_task(client, task_ref)

    canvas_after = (await client.get(f"{BASE}/canvases/{cid}")).json()
    stage_node = next(n for n in canvas_after["nodes"] if n["type"] == "stage3d")
    assert stage_node["settings"]["stage3d"]["actors"][0]["joints"]["l_shoulder_yaw"] == 33.0
    # 验证 AI 导演系统提示词与画布工具描述均已覆盖 3D 导演台能力与协同约束
    sys_prompt = json.dumps(fake_llm.tool_calls[0]["messages"], ensure_ascii=False)
    assert "stage3d_director_shot" in sys_prompt
    assert "3D 导演台" in sys_prompt
    from app.plugins.drama.agent_tools import DRAMA_AGENT_TOOLS

    tool_desc_by_name = {t.name: t.description for t in DRAMA_AGENT_TOOLS}
    assert "stage3d" in tool_desc_by_name["drama_canvas_build_graph"]
    assert "stage3d_director_shot" in tool_desc_by_name["drama_canvas_apply_workflow"]
    assert "stage3d" in tool_desc_by_name["drama_canvas_run_nodes"]

    # 2b. 派生一张 3D 快照图，再通过智能体调用 drama_canvas_get / drama_canvas_build_graph(stage3d_preset)
    # 与 drama_canvas_run_nodes（验证摘要紧凑、preset 建图、跳过 stage3d 和派生快照）
    r_snap = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_node['id']}/stage3d-render",
        data={
            "meta": _make_render_meta(
                stage_node["settings"]["stage3d"],
                camera_id=stage_node["settings"]["stage3d"]["active_camera_id"],
                output_mode="new_node",
            )
        },
        files={"file": ("snap.png", _sample_png(), "image/png")},
    )
    assert r_snap.status_code == 201, r_snap.text
    derived_snap_id = r_snap.json()["node"]["id"]

    fake_llm.push_tools(
        [
            call("drama_canvas_get", {"canvas_id": cid}, "g1"),
            call(
                "drama_canvas_run_nodes",
                {"canvas_id": cid, "node_ids": [stage_node["id"]]},
                "r1",
            ),
            call(
                "drama_canvas_run_nodes",
                {"canvas_id": cid, "node_ids": [derived_snap_id]},
                "r2",
            ),
            call(
                "drama_canvas_build_graph",
                {
                    "canvas_id": cid,
                    "nodes": [
                        {
                            "key": "s3d",
                            "type": "stage3d",
                            "settings": {"stage3d_preset": "dialogue_two_shot"},
                        }
                    ],
                    "edges": [],
                },
                "b1",
            ),
        ]
    )
    fake_llm.push_tools([("text", {"text": "已查看 3D 导演台并生成预设提案。"})])
    turn2 = await client.post(
        f"{conv_url}/messages",
        json={"content": "检查画布并新增双人对话3D台且尝试运行3D节点", "page_context": page_ctx},
    )
    assert turn2.status_code == 202
    t2_ref = turn2.json()["task"]
    t2 = await wait_task(client, t2_ref, statuses=("paused", "succeeded", "failed"))
    assert t2["status"] == "paused", t2
    conv2 = (await client.get(conv_url)).json()
    tool_msgs = [m["content"] for m in conv2["messages"] if m["role"] == "tool"]
    get_msg = next(m for m in tool_msgs if "actor_count" in m and "active_camera_id" in m)
    assert "l_shoulder_yaw" not in get_msg
    assert "stage3d_director_shot" in get_msg
    assert len(get_msg) <= 7400
    err_msgs = [m for m in tool_msgs if '"error"' in m]
    assert len(err_msgs) == 2
    assert not any(c["tool_name"] == "drama_canvas_run_nodes" for c in conv2["changes"])
    pending_build = next(c for c in conv2["changes"] if c["status"] == "proposed")
    c_build = await client.post(
        f"{agent_base}/changes/{pending_build['id']}/confirm",
        json=change_action(pending_build),
    )
    assert c_build.status_code == 200, c_build.text
    await wait_task(client, t2_ref)
    canvas_after = (await client.get(f"{BASE}/canvases/{cid}")).json()
    stage_nodes = [n for n in canvas_after["nodes"] if n["type"] == "stage3d"]
    assert len(stage_nodes) == 2
    stage_node = next(
        n for n in stage_nodes if n["settings"]["stage3d"]["actors"][0]["joints"]["l_shoulder_yaw"] == 33.0
    )

    # 3. 绑定角色 ch1 & ch2，导出单书备份 v25，先在同库制造另一作品角色导致新旧 ID 交叠，再导入验证无二次映射错绑
    bound_scene = deepcopy(stage_node["settings"]["stage3d"])
    bound_scene["actors"][0]["character_id"] = ch1["id"]
    bound_scene["actors"][1]["character_id"] = ch2["id"]
    r_bind = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": canvas_after["revision"],
            "ops": [{"op": "update_node", "id": stage_node["id"], "settings": {"stage3d": bound_scene}}],
        },
    )
    assert r_bind.status_code == 200

    exported = await _backup(client, pid)
    assert (exported["version"], exported["app_schema"]) == (30, "0102")

    pid_pad = (await create_project(client, title="占位作品"))["id"]
    sid_pad = (await client.post(f"{BASE}/projects/{pid_pad}/series", json={"title": "占位剧"})).json()["id"]
    await client.post(f"{BASE}/series/{sid_pad}/characters", json={"name": "偏移角色"})

    imported_pid = (await _import(client, exported, title="导入3D作品"))["project"]["id"]
    imp_series = (await client.get(f"{BASE}/projects/{imported_pid}/series")).json()[0]
    imp_sources = (await client.get(f"{BASE}/series/{imp_series['id']}/canvas-sources")).json()
    char_by_name = {c["name"]: c["id"] for c in imp_sources["characters"]}
    imp_canvases = (await client.get(f"{BASE}/series/{imp_series['id']}/canvases")).json()
    imp_detail = (await client.get(f"{BASE}/canvases/{imp_canvases[0]['id']}")).json()
    imp_stage = next(
        n
        for n in imp_detail["nodes"]
        if n["type"] == "stage3d" and n["settings"]["stage3d"]["actors"][0]["joints"]["l_shoulder_yaw"] == 33.0
    )
    imp_actors = imp_stage["settings"]["stage3d"]["actors"]
    assert imp_actors[0]["character_id"] == char_by_name["陆沉"]
    assert imp_actors[1]["character_id"] == char_by_name["萧寒"]
    assert imp_actors[0]["joints"]["l_shoulder_yaw"] == 33.0

    # 4. 旧版 v24 夹带 stage3d 节点导入被明确拦截
    fake_v24 = deepcopy(exported)
    fake_v24["version"] = 24
    r_preview_v24 = await client.post(
        "/api/v1/projects/import/preview",
        files={"file": ("old.ainovel.json", json.dumps(fake_v24).encode("utf-8"), "application/json")},
    )
    assert r_preview_v24.status_code == 400
    assert "3D 导演台" in r_preview_v24.json()["detail"]

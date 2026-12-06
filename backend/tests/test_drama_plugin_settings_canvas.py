"""画布动态配额：保存即时生效，降额只限制新增，所有写入旁路使用同一设置。"""

import json
from dataclasses import replace
from io import BytesIO
from uuid import uuid4

import pytest
from PIL import Image

from app.core.errors import BadRequestError
from app.models import Project
from app.plugins.drama import agent_tools
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services.canvas_storyboard import parse_canvas_script_shots
from app.plugins.drama.settings import DramaSettings
from app.plugins.registry import use_registry
from app.services.agent.tools.base import ToolCtx
from tests.helpers import create_project, register

BASE = "/api/v1/plugins/drama"


async def _settings(admin, **changes):
    current = await admin.get("/api/v1/admin/plugins/drama/settings")
    assert current.status_code == 200, current.text
    saved = await admin.patch(
        "/api/v1/admin/plugins/drama/settings",
        json={"revision": current.json()["revision"], "changes": changes},
    )
    assert saved.status_code == 200, saved.text


async def _setup(client, admin):
    enabled = await admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert enabled.status_code == 200, enabled.text
    await register(client)
    project = await create_project(client)
    series = await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "配额测试"})
    assert series.status_code == 201, series.text
    return series.json()["id"]


async def _canvas(client, sid):
    response = await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "创作板"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


async def _ops(client, cid, operations):
    detail = await client.get(f"{BASE}/canvases/{cid}")
    assert detail.status_code == 200, detail.text
    return await client.post(
        f"{BASE}/canvases/{cid}/ops", json={"revision": detail.json()["revision"], "ops": operations},
    )


def _node(kind="text", **values):
    return {"op": "add_node", "id": str(uuid4()), "type": kind, **values}


def _group():
    return {"op": "add_group", "id": str(uuid4()), "title": "镜头组", "x": 0, "y": 0, "width": 600, "height": 400}


async def test_canvas_count_raise_then_lower_preserves_existing_edits(client, system_admin):
    sid = await _setup(client, system_admin)
    await _settings(system_admin, max_canvases_per_series=12)
    ids = [await _canvas(client, sid) for _ in range(11)]
    await _settings(system_admin, max_canvases_per_series=10)
    listed = await client.get(f"{BASE}/series/{sid}/canvases")
    assert listed.status_code == 200 and len(listed.json()) == 11
    renamed = await client.patch(f"{BASE}/canvases/{ids[0]}", json={"name": "超额仍可编辑"})
    assert renamed.status_code == 200, renamed.text
    assert (await client.get(f"{BASE}/canvases/{ids[0]}")).status_code == 200
    rejected = await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "禁止新增"})
    assert rejected.status_code == 400 and "10" in rejected.json()["detail"]
    assert (await client.delete(f"{BASE}/canvases/{ids[-1]}")).status_code == 204
    await _settings(system_admin, max_canvases_per_series=11)
    await _canvas(client, sid)


async def test_node_group_limits_preserve_edits_and_allow_atomic_replacement(client, system_admin):
    sid = await _setup(client, system_admin)
    cid = await _canvas(client, sid)
    await _settings(system_admin, max_nodes_per_canvas=11, max_groups_per_canvas=2)
    nodes = [_node() for _ in range(11)]
    groups = [_group(), _group()]
    added = await _ops(client, cid, groups + nodes)
    assert added.status_code == 200, added.text
    await _settings(system_admin, max_nodes_per_canvas=10, max_groups_per_canvas=1)
    edited = await _ops(client, cid, [
        {"op": "update_node", "id": nodes[0]["id"], "text": "超额仍可改"},
        {"op": "update_group", "id": groups[0]["id"], "title": "超额仍可改"},
    ])
    assert edited.status_code == 200, edited.text
    assert len(edited.json()["nodes"]) == 11 and len(edited.json()["groups"]) == 2
    blocked = await _ops(client, cid, [_node()])
    assert blocked.status_code == 400 and "10" in blocked.json()["detail"]
    blocked_group = await _ops(client, cid, [_group()])
    assert blocked_group.status_code == 400 and "1" in blocked_group.json()["detail"]
    duplicate = await client.post(f"{BASE}/canvases/{cid}/nodes/{nodes[0]['id']}/duplicate", json={})
    assert duplicate.status_code == 400 and "10" in duplicate.json()["detail"]
    # 一次事务内替换旧节点/组，净数量不增长，允许先增加再删除。
    replacement = await _ops(client, cid, [
        _node(), {"op": "delete_node", "id": nodes[-1]["id"]},
        _group(), {"op": "delete_group", "id": groups[-1]["id"]},
    ])
    assert replacement.status_code == 200, replacement.text
    assert len(replacement.json()["nodes"]) == 11 and len(replacement.json()["groups"]) == 2
    await _settings(system_admin, max_nodes_per_canvas=12, max_groups_per_canvas=3)
    allowed = await _ops(client, cid, [_node(), _group()])
    assert allowed.status_code == 200, allowed.text


async def test_result_history_capacity_keeps_versions_after_lowering(client, system_admin):
    sid = await _setup(client, system_admin)
    cid = await _canvas(client, sid)
    node = _node("image")
    assert (await _ops(client, cid, [node])).status_code == 200
    await _settings(system_admin, max_results_per_node=2)
    buffer = BytesIO()
    Image.new("RGB", (16, 16), "navy").save(buffer, format="PNG")
    path = f"{BASE}/canvases/{cid}/nodes/{node['id']}/upload"
    for _ in range(2):
        uploaded = await client.post(path, files={"file": ("frame.png", buffer.getvalue(), "image/png")})
        assert uploaded.status_code == 201, uploaded.text
    await _settings(system_admin, max_results_per_node=1)
    versions = await client.get(f"{BASE}/canvases/{cid}/nodes/{node['id']}/results")
    assert versions.status_code == 200 and len(versions.json()) == 2
    blocked = await client.post(path, files={"file": ("frame.png", buffer.getvalue(), "image/png")})
    assert blocked.status_code == 409 and "1" in blocked.json()["detail"]
    selected = await _ops(client, cid, [{
        "op": "set_current_result", "node_id": node["id"], "result_id": versions.json()[0]["id"],
    }])
    assert selected.status_code == 200, selected.text
    assert (await client.delete(f"{BASE}/canvas-results/{versions.json()[1]['id']}")).status_code == 204
    await _settings(system_admin, max_results_per_node=3)
    allowed = await client.post(path, files={"file": ("frame.png", buffer.getvalue(), "image/png")})
    assert allowed.status_code == 201, allowed.text


async def test_comments_and_replies_share_dynamic_capacity_replays_still_work(client, system_admin):
    sid = await _setup(client, system_admin)
    cid = await _canvas(client, sid)
    await _settings(system_admin, max_comments_per_canvas=11)
    operation_id = str(uuid4())
    first_body = {
        "target_type": "canvas", "body": "首条讨论", "anchor_x": 0, "anchor_y": 0, "operation_id": operation_id,
    }
    first = await client.post(f"{BASE}/canvases/{cid}/comments", json=first_body)
    assert first.status_code == 201, first.text
    for index in range(9):
        posted = await client.post(f"{BASE}/canvases/{cid}/comments", json={
            "target_type": "canvas", "body": f"讨论{index}", "anchor_x": index, "anchor_y": 0,
        })
        assert posted.status_code == 201, posted.text
    root_id = first.json()["id"]
    replied = await client.post(f"{BASE}/canvases/{cid}/comments/{root_id}/replies", json={"body": "回复也计数"})
    assert replied.status_code == 201, replied.text
    await _settings(system_admin, max_comments_per_canvas=10)
    replay = await client.post(f"{BASE}/canvases/{cid}/comments", json=first_body)
    assert replay.status_code == 201 and replay.json()["id"] == root_id
    blocked = await client.post(f"{BASE}/canvases/{cid}/comments/{root_id}/replies", json={"body": "不能新增"})
    assert blocked.status_code == 400 and "10" in blocked.json()["detail"]
    resolved = await client.patch(f"{BASE}/canvases/{cid}/comments/{root_id}", json={"resolved": True})
    assert resolved.status_code == 200, resolved.text
    listed = await client.get(f"{BASE}/canvases/{cid}/comments")
    assert listed.status_code == 200 and listed.json()["total_count"] == 10


async def test_personal_workflow_limit_is_dynamic_and_old_templates_remain_editable(client, system_admin):
    await _setup(client, system_admin)
    await _settings(system_admin, max_workflows_per_user=2)
    graph = {"nodes": [{"key": "start", "type": "text", "x": 0, "y": 0}], "groups": [], "edges": []}
    ids = []
    for index in range(2):
        created = await client.post(f"{BASE}/canvas-workflows", json={"name": f"模板{index}", "graph": graph})
        assert created.status_code == 201, created.text
        ids.append(created.json()["id"])
    await _settings(system_admin, max_workflows_per_user=1)
    assert len((await client.get(f"{BASE}/canvas-workflows")).json()) == 2
    edited = await client.patch(f"{BASE}/canvas-workflows/{ids[0]}", json={"name": "历史模板可编辑"})
    assert edited.status_code == 200, edited.text
    blocked = await client.post(f"{BASE}/canvas-workflows", json={"name": "新增受限", "graph": graph})
    assert blocked.status_code == 400 and "1" in blocked.json()["detail"]
    assert (await client.delete(f"{BASE}/canvas-workflows/{ids[1]}")).status_code == 204
    await _settings(system_admin, max_workflows_per_user=2)
    created = await client.post(f"{BASE}/canvas-workflows", json={"name": "提高后成功", "graph": graph})
    assert created.status_code == 201, created.text


async def test_canvas_duration_dynamic_range_preserves_unchanged_historical_value(client, system_admin):
    sid = await _setup(client, system_admin)
    cid = await _canvas(client, sid)
    await _settings(system_admin, shot_duration_min_seconds=1, shot_duration_max_seconds=50)
    node = _node("video", settings={"duration_seconds": 40})
    added = await _ops(client, cid, [node])
    assert added.status_code == 200, added.text
    await _settings(system_admin, shot_duration_min_seconds=2, shot_duration_max_seconds=30)
    edited = await _ops(client, cid, [{
        "op": "update_node", "id": node["id"], "settings": {"duration_seconds": 40, "resolution": "720p"},
    }])
    assert edited.status_code == 200, edited.text
    duplicated = await client.post(f"{BASE}/canvases/{cid}/nodes/{node['id']}/duplicate", json={})
    assert duplicated.status_code == 400 and "30" in duplicated.json()["detail"]
    continuation = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{node['id']}/extract-frame", json={"spawn_next_video": True},
    )
    assert continuation.status_code == 400 and "30" in continuation.json()["detail"]
    changed = await _ops(client, cid, [{"op": "update_node", "id": node["id"], "settings": {"duration_seconds": 41}}])
    assert changed.status_code == 400 and "30" in changed.json()["detail"]
    blocked = await _ops(client, cid, [_node("video", settings={"duration_seconds": 1})])
    assert blocked.status_code == 400 and "2" in blocked.json()["detail"]


def test_canvas_script_ai_duration_clamps_to_current_settings():
    cfg = replace(DramaSettings(), shot_duration_min_seconds=8, shot_duration_max_seconds=60)
    shots = parse_canvas_script_shots(json.dumps({"shots": [
        {"title": "太短", "duration_seconds": 1}, {"title": "长镜头", "duration_seconds": 50},
        {"title": "太长", "duration_seconds": 90},
    ]}), cfg=cfg)
    assert [s["duration_seconds"] for s in shots] == [8, 50, 60]


async def test_agent_build_preview_checks_dynamic_node_group_and_duration_limits(app, client, system_admin):
    sid = await _setup(client, system_admin)
    cid = await _canvas(client, sid)
    await _settings(system_admin, max_nodes_per_canvas=10, max_groups_per_canvas=1)
    added = await _ops(client, cid, [_group()] + [_node() for _ in range(10)])
    assert added.status_code == 200, added.text

    async def preview(**kwargs):
        with use_registry(app.state.task_engine.feature_plugins):
            async with app.state.sessionmaker() as db:
                series = await db.get(DramaSeries, sid)
                project = await db.get(Project, series.project_id)
                ctx = ToolCtx(db, project, project.user_id, app.state.task_engine.ctx)
                args = agent_tools.CanvasBuildGraphArgs(canvas_id=cid, **kwargs)
                graph = agent_tools._args_to_resolved_graph(args)
                return await agent_tools._build_graph_ops_from_resolved(ctx, graph, deterministic_ids=True)

    with pytest.raises(BadRequestError, match="10"):
        await preview(nodes=[{"key": "new", "type": "text"}])
    await _settings(system_admin, max_nodes_per_canvas=12)
    with pytest.raises(BadRequestError, match="1"):
        await preview(groups=[{"key": "new-group"}], nodes=[{"key": "new", "type": "text"}])
    with pytest.raises(BadRequestError, match="30"):
        await preview(nodes=[{"key": "new", "type": "video", "settings": {"duration_seconds": 40}}])
    await _settings(system_admin, shot_duration_max_seconds=50)
    _, ops, _, _ = await preview(nodes=[{"key": "new", "type": "video", "settings": {"duration_seconds": 40}}])
    assert ops[0]["settings"]["duration_seconds"] == 40


async def test_script_writeback_respects_dynamic_shot_count_and_durations(client, system_admin):
    sid = await _setup(client, system_admin)
    cid = await _canvas(client, sid)
    node = _node("script")
    assert (await _ops(client, cid, [node])).status_code == 200
    episode = await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "来源集"})
    assert episode.status_code == 201, episode.text
    eid = episode.json()["id"]
    await _settings(system_admin, max_shots_per_episode=2, shot_duration_max_seconds=50)
    shots = [{"title": "镜头一", "duration_seconds": 40}, {"title": "镜头二", "duration_seconds": 45}]
    edited = await client.patch(f"{BASE}/canvases/{cid}/nodes/{node['id']}/script-shots", json={"shots": shots})
    assert edited.status_code == 200, edited.text
    path = f"{BASE}/canvases/{cid}/nodes/{node['id']}/writeback-episode-shots"
    written = await client.post(path, json={"episode_id": eid, "mode": "append"})
    assert written.status_code == 201 and written.json()["total_shots"] == 2, written.text
    await _settings(system_admin, max_shots_per_episode=1, shot_duration_max_seconds=30)
    blocked = await client.post(path, json={"episode_id": eid, "mode": "append"})
    assert blocked.status_code == 400 and "1" in blocked.json()["detail"]
    # 原结构化分镜的时长未修改，允许编辑其他文本；写入新分镜按最新时长裁剪。
    shots[0]["title"] = "历史长镜头仍可编辑"
    edited = await client.patch(f"{BASE}/canvases/{cid}/nodes/{node['id']}/script-shots", json={"shots": shots})
    assert edited.status_code == 200, edited.text
    replaced = await client.post(path, json={"episode_id": eid, "mode": "replace"})
    assert replaced.status_code == 201 and replaced.json()["total_shots"] == 2, replaced.text
    actual = (await client.get(f"{BASE}/episodes/{eid}/shots")).json()
    assert [row["duration_seconds"] for row in actual] == [30, 30]

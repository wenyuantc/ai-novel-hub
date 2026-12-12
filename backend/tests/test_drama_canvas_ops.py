"""画布增改删、批量操作协议、连线与成环校验、并发冲突、节点上限与权限隔离测试。"""

import json
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

import pytest

from app.plugins.drama.canvas_models import DramaCanvasResult
from app.plugins.drama.services.canvas import validate_connection
from tests.helpers import create_project, register

BASE = "/api/v1/plugins/drama"
CASES_PATH = Path(__file__).resolve().parents[2] / "frontend/src/plugins/drama/canvas/connectionCases.json"


@dataclass
class _FakeNode:
    type: str
    ref_type: str | None


def _load_cases():
    return json.loads(CASES_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", _load_cases(), ids=lambda c: c["name"])
def test_shared_connection_cases(case):
    nodes = {n["id"]: _FakeNode(n["type"], n["ref_type"]) for n in case["nodes"]}
    edges = {(e["source_id"], e["target_id"]) for e in case["edges"]}
    edge_roles = {(e["source_id"], e["target_id"]): e.get("role", "default") for e in case["edges"]}
    err = validate_connection(
        nodes,
        edges,
        case["source"],
        case["target"],
        role=case.get("role", "default"),
        edge_roles=edge_roles,
    )
    assert (err is None) is case["allowed"], f"{case['name']}: got {err!r}"


async def _enable_drama(system_admin):
    resp = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert resp.is_success, resp.text


async def _setup_series(client, system_admin, title="测试短剧"):
    await _enable_drama(system_admin)
    user = await register(client)
    project = await create_project(client)
    created = await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": title})
    assert created.status_code == 201, created.text
    return user, project, created.json()


async def test_canvas_crud_and_limit(client, system_admin):
    _, _, series = await _setup_series(client, system_admin)
    sid = series["id"]

    assert (await client.get(f"{BASE}/series/{sid}/canvases")).json() == []
    first = await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "  第一块画布  "})
    assert first.status_code == 201, first.text
    c1 = first.json()
    assert c1["name"] == "第一块画布" and c1["revision"] == 0 and c1["node_count"] == 0

    renamed = await client.patch(f"{BASE}/canvases/{c1['id']}", json={"name": "主创作板"})
    assert renamed.status_code == 200 and renamed.json()["name"] == "主创作板"

    for idx in range(2, 11):
        resp = await client.post(f"{BASE}/series/{sid}/canvases", json={"name": f"画布 {idx}"})
        assert resp.status_code == 201, resp.text
    eleventh = await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "第十一块"})
    assert eleventh.status_code == 400 and "10" in eleventh.json()["detail"]

    deleted = await client.delete(f"{BASE}/canvases/{c1['id']}")
    assert deleted.status_code == 204
    assert len((await client.get(f"{BASE}/series/{sid}/canvases")).json()) == 9


async def test_canvas_ops_all_types_rollback_and_conflict(app, client, system_admin):
    _, _, series = await _setup_series(client, system_admin)
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "流程板"})).json()["id"]

    n_text = str(uuid4())
    n_img = str(uuid4())
    n_vid = str(uuid4())

    # 1. 一次批次执行 add_node + add_edge + set_viewport
    res = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": n_text, "type": "text", "x": 10, "y": 20, "text": "霓虹雨夜"},
                {
                    "op": "add_node",
                    "id": n_img,
                    "type": "image",
                    "x": 320,
                    "y": 40,
                    "text": "广角构图",
                    "settings": {"aspect_ratio": "16:9"},
                },
                {
                    "op": "add_node",
                    "id": n_vid,
                    "type": "video",
                    "x": 640,
                    "y": 60,
                    "settings": {"duration_seconds": 5, "resolution": "720p"},
                },
                {"op": "add_edge", "source_id": n_text, "target_id": n_img},
                {"op": "add_edge", "source_id": n_img, "target_id": n_vid},
                {"op": "set_viewport", "x": 120.5, "y": -45.0, "zoom": 1.25},
            ],
        },
    )
    assert res.status_code == 200, res.text
    detail = res.json()
    assert detail["revision"] == 1
    assert len(detail["nodes"]) == 3
    assert {(e["source_id"], e["target_id"]) for e in detail["edges"]} == {(n_text, n_img), (n_img, n_vid)}
    assert detail["viewport"] == {"x": 120.5, "y": -45.0, "zoom": 1.25}

    # 2. 过期修订号返回 409 且携带服务端当前画布
    stale = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 0, "ops": [{"op": "update_node", "id": n_text, "x": 99}]},
    )
    assert stale.status_code == 409
    body = stale.json()
    assert body["code"] == "stale_revision"
    assert body["canvas"]["revision"] == 1
    assert len(body["canvas"]["nodes"]) == 3

    # 3. 一批内包含合法 + 非法操作时整批回滚（revision 不递增、合法修改不落地）
    n_extra = str(uuid4())
    partial_fail = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 1,
            "ops": [
                {"op": "add_node", "id": n_extra, "type": "text", "x": 5, "y": 5, "text": "应回滚"},
                {"op": "add_edge", "source_id": n_vid, "target_id": n_text},  # 非法：视频连出
            ],
        },
    )
    assert partial_fail.status_code == 400 and "视频" in partial_fail.json()["detail"]
    after_fail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    assert after_fail["revision"] == 1
    assert {n["id"] for n in after_fail["nodes"]} == {n_text, n_img, n_vid}

    # 4. update_node、set_current_result、delete_edge、delete_node
    async with app.state.sessionmaker.begin() as db:
        r1 = DramaCanvasResult(node_id=n_text, kind="text", text="扩写版A", status="ready", source="generated")
        r2 = DramaCanvasResult(node_id=n_text, kind="text", text="失败版", status="failed", source="generated")
        db.add_all([r1, r2])
        await db.flush()
        r1_id, r2_id = r1.id, r2.id

    bad_switch = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 1, "ops": [{"op": "set_current_result", "node_id": n_text, "result_id": r2_id}]},
    )
    assert bad_switch.status_code == 400

    ok_batch = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 1,
            "ops": [
                {"op": "update_node", "id": n_text, "x": 50, "y": 60, "text": "改后提示"},
                {"op": "set_current_result", "node_id": n_text, "result_id": r1_id},
                {"op": "delete_edge", "source_id": n_img, "target_id": n_vid},
            ],
        },
    )
    assert ok_batch.status_code == 200, ok_batch.text
    d2 = ok_batch.json()
    assert d2["revision"] == 2
    t_node = next(n for n in d2["nodes"] if n["id"] == n_text)
    assert t_node["x"] == 50 and t_node["text"] == "改后提示"
    assert t_node["current_result"]["id"] == r1_id and t_node["current_result"]["text"] == "扩写版A"
    assert d2["edges"] == [{"source_id": n_text, "target_id": n_img, "role": "default"}]

    # 5. 删除节点带走连线与结果
    del_node = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 2, "ops": [{"op": "delete_node", "id": n_text}]},
    )
    assert del_node.status_code == 200
    d3 = del_node.json()
    assert d3["revision"] == 3
    assert {n["id"] for n in d3["nodes"]} == {n_img, n_vid}
    assert d3["edges"] == []


async def test_canvas_edge_cycles_and_300_node_limit(client, system_admin):
    _, _, series = await _setup_series(client, system_admin)
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "校验板"})).json()["id"]

    a, b, c = str(uuid4()), str(uuid4()), str(uuid4())
    resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": a, "type": "text", "x": 0, "y": 0},
                {"op": "add_node", "id": b, "type": "text", "x": 100, "y": 0},
                {"op": "add_node", "id": c, "type": "text", "x": 200, "y": 0},
                {"op": "add_edge", "source_id": a, "target_id": b},
                {"op": "add_edge", "source_id": b, "target_id": c},
            ],
        },
    )
    assert resp.status_code == 200

    # 成环、自连、重复连线
    for src, dst, msg in [(c, a, "循环"), (a, a, "自身"), (a, b, "已存在")]:
        bad = await client.post(
            f"{BASE}/canvases/{cid}/ops",
            json={"revision": 1, "ops": [{"op": "add_edge", "source_id": src, "target_id": dst}]},
        )
        assert bad.status_code == 400 and msg in bad.json()["detail"]

    # 凑满 300 个节点
    ops_297 = [{"op": "add_node", "id": str(uuid4()), "type": "text", "x": i * 10, "y": 0} for i in range(297)]
    filled = await client.post(f"{BASE}/canvases/{cid}/ops", json={"revision": 1, "ops": ops_297})
    assert filled.status_code == 200 and len(filled.json()["nodes"]) == 300

    overflow = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 2, "ops": [{"op": "add_node", "id": str(uuid4()), "type": "text", "x": 0, "y": 0}]},
    )
    assert overflow.status_code == 400 and "300" in overflow.json()["detail"]


async def test_canvas_permissions_and_cross_user_isolation(client, make_client, system_admin):
    _, project, series = await _setup_series(client, system_admin)
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "协作板"})).json()["id"]
    nid = str(uuid4())
    assert (
        await client.post(
            f"{BASE}/canvases/{cid}/ops",
            json={"revision": 0, "ops": [{"op": "add_node", "id": nid, "type": "text", "x": 0, "y": 0}]},
        )
    ).is_success

    # 查看者可读不可写
    viewer = make_client()
    v_user = await register(viewer, "canvas-viewer")
    inv = await client.post(
        f"/api/v1/projects/{project['id']}/collaborators",
        json={"username": v_user["username"], "role": "viewer", "allow_owner_ai": False},
    )
    assert inv.status_code == 201
    item = inv.json()
    assert (
        await viewer.post(
            f"/api/v1/collaboration/invitations/project/{item['invitation_id']}/accept",
            json={"expected_revision": item["revision"]},
        )
    ).is_success

    assert (await viewer.get(f"{BASE}/series/{series['id']}/canvases")).status_code == 200
    assert (await viewer.get(f"{BASE}/series/{series['id']}/canvas-sources")).status_code == 200
    assert (await viewer.get(f"{BASE}/canvases/{cid}")).status_code == 200
    assert (await viewer.get(f"{BASE}/canvases/{cid}/nodes/{nid}/results")).status_code == 200
    assert (await viewer.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "越权"})).status_code == 403
    assert (await viewer.patch(f"{BASE}/canvases/{cid}", json={"name": "改名"})).status_code == 403
    assert (await viewer.delete(f"{BASE}/canvases/{cid}")).status_code == 403
    assert (
        await viewer.post(
            f"{BASE}/canvases/{cid}/ops",
            json={"revision": 1, "ops": [{"op": "update_node", "id": nid, "x": 20}]},
        )
    ).status_code == 403

    # 陌生人全部 404
    stranger = make_client()
    await register(stranger, "canvas-stranger")
    assert (await stranger.get(f"{BASE}/series/{series['id']}/canvases")).status_code == 404
    assert (await stranger.get(f"{BASE}/canvases/{cid}")).status_code == 404
    assert (
        await stranger.post(
            f"{BASE}/canvases/{cid}/ops",
            json={"revision": 1, "ops": [{"op": "update_node", "id": nid, "x": 20}]},
        )
    ).status_code == 404
    assert (await stranger.delete(f"{BASE}/canvases/{cid}")).status_code == 404

    # 停用插件返回 403 plugin_disabled
    disabled = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 1, "enabled": False})
    assert disabled.is_success
    blocked = await client.get(f"{BASE}/canvases/{cid}")
    assert blocked.status_code == 403 and blocked.json()["code"] == "plugin_disabled"


async def test_canvas_group_ops_and_limits(client, system_admin):
    _, _, series = await _setup_series(client, system_admin, title="分组测试剧")
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "分组板"})).json()["id"]

    gid = str(uuid4())
    n1, n2 = str(uuid4()), str(uuid4())
    created = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_group",
                    "id": gid,
                    "title": "开场镜头",
                    "color": "blue",
                    "x": 0,
                    "y": 0,
                    "width": 640,
                    "height": 300,
                },
                {"op": "add_node", "id": n1, "type": "text", "group_id": gid, "x": 20, "y": 50, "text": "镜1"},
                {"op": "add_node", "id": n2, "type": "image", "group_id": gid, "x": 320, "y": 50},
            ],
        },
    )
    assert created.status_code == 200, created.text
    detail = created.json()
    assert len(detail["groups"]) == 1 and detail["groups"][0]["title"] == "开场镜头"
    assert {n["id"]: n["group_id"] for n in detail["nodes"]} == {n1: gid, n2: gid}

    # 更新分组标题/颜色/坐标，并将 n2 移出分组
    updated = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": detail["revision"],
            "ops": [
                {"op": "update_group", "id": gid, "title": "高潮镜头", "color": "amber", "x": 40, "width": 700},
                {"op": "update_node", "id": n2, "group_id": None},
            ],
        },
    )
    assert updated.status_code == 200, updated.text
    u_detail = updated.json()
    assert u_detail["groups"][0]["title"] == "高潮镜头"
    assert u_detail["groups"][0]["color"] == "amber"
    assert u_detail["groups"][0]["width"] == 700.0
    assert {n["id"]: n["group_id"] for n in u_detail["nodes"]} == {n1: gid, n2: None}

    # 引用不存在的 group_id 被 400 拒绝
    bad_group = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": u_detail["revision"], "ops": [{"op": "update_node", "id": n2, "group_id": str(uuid4())}]},
    )
    assert bad_group.status_code == 400 and "分组不存在" in bad_group.json()["detail"]

    # 删除分组后，原成员 n1 保留且 group_id 自动置空
    ungrouped = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": u_detail["revision"], "ops": [{"op": "delete_group", "id": gid}]},
    )
    assert ungrouped.status_code == 200, ungrouped.text
    ug_detail = ungrouped.json()
    assert ug_detail["groups"] == []
    assert {n["id"]: n["group_id"] for n in ug_detail["nodes"]} == {n1: None, n2: None}

    # 单画布 50 个分组上限校验
    fifty_ops = [
        {"op": "add_group", "id": str(uuid4()), "title": f"组{i}", "x": i * 10, "y": 0, "width": 200, "height": 200}
        for i in range(50)
    ]
    r50 = await client.post(f"{BASE}/canvases/{cid}/ops", json={"revision": ug_detail["revision"], "ops": fifty_ops})
    assert r50.status_code == 200, r50.text
    r51 = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": r50.json()["revision"],
            "ops": [
                {
                    "op": "add_group",
                    "id": str(uuid4()),
                    "title": "超限",
                    "x": 0,
                    "y": 0,
                    "width": 200,
                    "height": 200,
                }
            ],
        },
    )
    assert r51.status_code == 400 and "50" in r51.json()["detail"]

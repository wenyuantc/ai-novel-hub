"""个人跨剧画布工作流模板 CRUD、图结构校验、权限隔离与插件停用门禁测试。"""

from tests.helpers import register

BASE = "/api/v1/plugins/drama"


async def _enable_drama(system_admin, enabled=True, revision=0):
    resp = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": revision, "enabled": enabled})
    assert resp.is_success, resp.text
    return resp.json()["revision"]


def _valid_graph():
    return {
        "groups": [
            {"key": "g1", "title": "分镜生成流", "color": "blue", "x": -20, "y": -48, "width": 720, "height": 320}
        ],
        "nodes": [
            {
                "key": "n1",
                "type": "text",
                "x": 0,
                "y": 0,
                "text": "雨夜古巷中景",
                "settings": {"ai_config_id": 999},
                "group_key": "g1",
            },
            {
                "key": "n2",
                "type": "image",
                "x": 340,
                "y": 0,
                "text": "电影质感",
                "settings": {"aspect_ratio": "16:9", "ai_config_id": 888},
                "group_key": "g1",
            },
        ],
        "edges": [{"source_key": "n1", "target_key": "n2"}],
    }


async def test_canvas_workflow_crud_validation_and_isolation(client, make_client, system_admin):
    rev = await _enable_drama(system_admin, enabled=True, revision=0)
    await register(client, username="wf_owner")

    assert (await client.get(f"{BASE}/canvas-workflows")).json() == []

    # 创建并验证剥离 ai_config_id 与计数正确
    created = await client.post(
        f"{BASE}/canvas-workflows",
        json={"name": "  标准文生图流  ", "description": "  常用工作流  ", "graph": _valid_graph()},
    )
    assert created.status_code == 201, created.text
    wf = created.json()
    assert wf["name"] == "标准文生图流"
    assert wf["description"] == "常用工作流"
    assert (wf["node_count"], wf["edge_count"], wf["group_count"]) == (2, 1, 1)
    assert wf["graph"]["nodes"][0]["settings"] == {}
    assert wf["graph"]["nodes"][1]["settings"] == {"aspect_ratio": "16:9"}

    # 列表与更新
    listed = (await client.get(f"{BASE}/canvas-workflows")).json()
    assert [item["id"] for item in listed] == [wf["id"]]

    updated = await client.patch(
        f"{BASE}/canvas-workflows/{wf['id']}",
        json={"name": "高级文生图流", "description": "已更新"},
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "高级文生图流"
    assert updated.json()["description"] == "已更新"

    # 非法图校验：成环、图片连文本、缺失分组
    cycle_graph = {
        "groups": [],
        "nodes": [
            {"key": "a", "type": "text", "x": 0, "y": 0},
            {"key": "b", "type": "text", "x": 300, "y": 0},
        ],
        "edges": [{"source_key": "a", "target_key": "b"}, {"source_key": "b", "target_key": "a"}],
    }
    bad_cycle = await client.post(
        f"{BASE}/canvas-workflows", json={"name": "成环", "graph": cycle_graph}
    )
    assert bad_cycle.status_code == 400 and "循环" in bad_cycle.json()["detail"]

    img_to_text = {
        "groups": [],
        "nodes": [
            {"key": "a", "type": "image", "x": 0, "y": 0},
            {"key": "b", "type": "text", "x": 300, "y": 0},
        ],
        "edges": [{"source_key": "a", "target_key": "b"}],
    }
    bad_type = await client.post(
        f"{BASE}/canvas-workflows", json={"name": "图连文", "graph": img_to_text}
    )
    assert bad_type.status_code == 400 and "图片节点不能连接" in bad_type.json()["detail"]

    missing_group = {
        "groups": [],
        "nodes": [{"key": "a", "type": "text", "x": 0, "y": 0, "group_key": "no_such"}],
        "edges": [],
    }
    bad_group = await client.post(
        f"{BASE}/canvas-workflows", json={"name": "缺组", "graph": missing_group}
    )
    assert bad_group.status_code == 400 and "不存在的分组" in bad_group.json()["detail"]

    # 跨用户严格 404 隔离
    async with make_client() as other:
        await register(other, username="wf_other")
        assert (await other.get(f"{BASE}/canvas-workflows")).json() == []
        assert (
            await other.patch(f"{BASE}/canvas-workflows/{wf['id']}", json={"name": "越权"})
        ).status_code == 404
        assert (await other.delete(f"{BASE}/canvas-workflows/{wf['id']}")).status_code == 404

    # 停用插件后被 403 拦截
    await _enable_drama(system_admin, enabled=False, revision=rev)
    disabled_resp = await client.get(f"{BASE}/canvas-workflows")
    assert disabled_resp.status_code == 403

    await _enable_drama(system_admin, enabled=True, revision=rev + 1)
    assert (await client.delete(f"{BASE}/canvas-workflows/{wf['id']}")).status_code == 204
    assert (await client.get(f"{BASE}/canvas-workflows")).json() == []

"""短剧画布 M6（项目智能体双入口画布控制、插件停用隔离、跨项目校验与提案确认流）测试。"""

import json

from app.plugins.registry import use_registry
from app.services.agent import context as agent_context
from app.services.agent.tools import get_tool_for_db, list_tools_for_db
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_agent_runtime import call, change_action
from tests.test_drama_canvas_generation import _enable_drama

DRAMA_BASE = "/api/v1/plugins/drama"


async def test_drama_agent_tools_hidden_when_plugin_disabled(app, client, system_admin):
    await register(client)
    proj = await create_project(client, title="停用隔离作品")
    # 默认 drama 插件停用：工具清单不可见、按名查询返回 None、page_context 忽略 drama 字段
    with use_registry(app.state.task_engine.feature_plugins):
        async with app.state.sessionmaker() as db:
            names = {t.name for t in await list_tools_for_db(db)}
            assert not any(n.startswith("drama_canvas_") for n in names)
            assert await get_tool_for_db(db, "drama_canvas_get") is None
            cleaned = await agent_context.validate_page_context(
                db,
                proj["id"],
                {
                    "route": f"/projects/{proj['id']}/drama/1/canvas/1",
                    "drama_series_id": 1,
                    "drama_canvas_id": 1,
                },
            )
            assert "drama_canvas_id" not in cleaned
            assert "drama_series_id" not in cleaned

    # 启用 drama 插件后 10 个白名单工具立即可见
    await _enable_drama(system_admin)
    with use_registry(app.state.task_engine.feature_plugins):
        async with app.state.sessionmaker() as db:
            names = {t.name for t in await list_tools_for_db(db)}
            expected = {
                "drama_canvas_list",
                "drama_canvas_get",
                "drama_canvas_build_graph",
                "drama_canvas_update_nodes",
                "drama_canvas_apply_workflow",
                "drama_canvas_delete_elements",
                "drama_canvas_run_nodes",
                "drama_canvas_set_timeline",
                "drama_canvas_export",
                "drama_canvas_sync_assets",
            }
            assert expected.issubset(names)
            assert await get_tool_for_db(db, "drama_canvas_build_graph") is not None
            assert await get_tool_for_db(db, "drama_canvas_set_timeline") is not None
            assert await get_tool_for_db(db, "drama_canvas_export") is not None
            assert await get_tool_for_db(db, "drama_canvas_sync_assets") is not None


async def test_agent_page_context_blocks_cross_project_canvas_and_end_to_end_proposals(
    app, client, system_admin, fake_llm
):
    await _enable_drama(system_admin)
    await register(client)
    await create_ai_config(client, model_type="text", model="agent-model")

    proj_a = await create_project(client, title="短剧作品 A")
    proj_b = await create_project(client, title="短剧作品 B")

    series_a = (await client.post(f"{DRAMA_BASE}/projects/{proj_a['id']}/series", json={"title": "剧集 A"})).json()
    canvas_a = (await client.post(f"{DRAMA_BASE}/series/{series_a['id']}/canvases", json={"name": "主画布 A"})).json()
    series_b = (await client.post(f"{DRAMA_BASE}/projects/{proj_b['id']}/series", json={"title": "剧集 B"})).json()
    canvas_b = (await client.post(f"{DRAMA_BASE}/series/{series_b['id']}/canvases", json={"name": "画布 B"})).json()

    # 1. 跨项目 canvas_id 在 validate_page_context 中被过滤
    async with app.state.sessionmaker() as db:
        cleaned_cross = await agent_context.validate_page_context(
            db,
            proj_a["id"],
            {
                "route": f"/projects/{proj_a['id']}/drama/{series_a['id']}/canvas/{canvas_a['id']}",
                "drama_series_id": series_b["id"],
                "drama_canvas_id": canvas_b["id"],
            },
        )
        assert "drama_canvas_id" not in cleaned_cross
        assert "drama_series_id" not in cleaned_cross

        cleaned_ok = await agent_context.validate_page_context(
            db,
            proj_a["id"],
            {
                "route": f"/projects/{proj_a['id']}/drama/{series_a['id']}/canvas/{canvas_a['id']}",
                "drama_series_id": series_a["id"],
                "drama_canvas_id": canvas_a["id"],
            },
        )
        assert cleaned_ok["drama_canvas_id"] == canvas_a["id"]
        assert cleaned_ok["drama_canvas_name"] == "主画布 A"

    # 2. 创建项目 A 的智能体会话并开启 auto_execute=True，验证 drama_canvas_* 仍强制走确认卡片
    agent_base = f"/api/v1/projects/{proj_a['id']}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "画布导演"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"
    assert (await client.patch(conv_url, json={"auto_execute": True})).status_code == 200

    # 第 1 轮：先读画布 + 跨项目读被拦截，再提交 build_graph 提案
    fake_llm.push_tools(
        [
            call("drama_canvas_get", {"canvas_id": canvas_a["id"]}, "c1"),
            call("drama_canvas_get", {"canvas_id": canvas_b["id"]}, "c2"),
            call(
                "drama_canvas_build_graph",
                {
                    "canvas_id": canvas_a["id"],
                    "groups": [{"key": "g1", "title": "第一幕雨夜", "color": "blue"}],
                    "nodes": [
                        {"key": "t1", "type": "text", "text": "雨夜街头霓虹闪烁", "group_key": "g1"},
                        {"key": "i1", "type": "image", "text": "电影感广角首帧", "group_key": "g1"},
                        {"key": "v1", "type": "video", "text": "缓慢推进镜头", "group_key": "g1"},
                    ],
                    "edges": [
                        {"from_key": "t1", "to_key": "i1", "role": "default"},
                        {"from_key": "i1", "to_key": "v1", "role": "first_frame"},
                    ],
                },
                "c3",
            ),
        ]
    )
    fake_llm.push_tools([("text", {"text": "已为你生成 3 个节点的雨夜镜头工作流提案，请确认应用。"})])

    msg_res = await client.post(
        f"{conv_url}/messages",
        json={
            "content": "帮我搭建一个雨夜街头的文生图转视频链路",
            "page_context": {
                "route": f"/projects/{proj_a['id']}/drama/{series_a['id']}/canvas/{canvas_a['id']}",
                "drama_series_id": series_a["id"],
                "drama_canvas_id": canvas_a["id"],
            },
        },
    )
    assert msg_res.status_code == 202, msg_res.text
    task_ref = msg_res.json()["task"]
    t1 = await wait_task(client, task_ref, statuses=("paused", "succeeded", "failed"))
    if t1["status"] != "paused":
        msgs = (await client.get(conv_url)).json()["messages"]
        raise AssertionError((t1["status"], t1["error"], [(m["role"], m["tool_name"], m["content"]) for m in msgs]))

    # 验证 tool_calls 收到了 drama_canvas_* 工具定义，且只读跨项目调用报错、写提案保持 proposed
    assert any(t["name"] == "drama_canvas_build_graph" for t in fake_llm.tool_calls[0]["tools"])
    conv_detail = (await client.get(conv_url)).json()
    tool_msgs = [m for m in conv_detail["messages"] if m["role"] == "tool"]
    assert any("画布不存在" in m["content"] or "不存在" in m["content"] for m in tool_msgs)
    assert len(conv_detail["changes"]) == 1
    build_change = conv_detail["changes"][0]
    assert build_change["tool_name"] == "drama_canvas_build_graph"
    assert build_change["status"] == "proposed"

    # 确认建图提案 -> 节点、分组、连线真实落库并自动排布坐标
    confirm_res = await client.post(
        f"{agent_base}/changes/{build_change['id']}/confirm",
        json=change_action(build_change),
    )
    assert confirm_res.status_code == 200, confirm_res.text
    confirm_data = confirm_res.json()
    assert confirm_data["status"] == "executed"
    created_nodes = confirm_data["result"]["created_nodes"]
    assert set(created_nodes) == {"t1", "i1", "v1"}
    await wait_task(client, task_ref)

    canvas_after = (await client.get(f"{DRAMA_BASE}/canvases/{canvas_a['id']}")).json()
    assert len(canvas_after["groups"]) == 1
    assert len(canvas_after["nodes"]) == 3
    assert len(canvas_after["edges"]) == 2
    by_id = {n["id"]: n for n in canvas_after["nodes"]}
    # 验证自动排布从左到右：t1.x < i1.x < v1.x
    assert by_id[created_nodes["t1"]]["x"] < by_id[created_nodes["i1"]]["x"] < by_id[created_nodes["v1"]]["x"]

    # 第 2 轮：测试 update_nodes + run_nodes + delete_elements + apply_workflow 提案确认
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_update_nodes",
                {
                    "canvas_id": canvas_a["id"],
                    "node_updates": [{"node_id": created_nodes["t1"], "text": "暴雨霓虹的赛博雨夜街头"}],
                    "edge_updates": [
                        {
                            "from_node_id": created_nodes["i1"],
                            "to_node_id": created_nodes["v1"],
                            "role": "last_frame",
                        }
                    ],
                },
                "c4",
            ),
            call(
                "drama_canvas_run_nodes",
                {
                    "canvas_id": canvas_a["id"],
                    "node_ids": [created_nodes["v1"], created_nodes["t1"], created_nodes["i1"]],
                },
                "c5",
            ),
            call(
                "drama_canvas_apply_workflow",
                {
                    "canvas_id": canvas_a["id"],
                    "preset_id": "dialogue_av_shot",
                    "prompt_overrides": [{"node_key": "dialogue", "text": "今晚雨下得真大。"}],
                },
                "c6",
            ),
            call(
                "drama_canvas_list",
                {},
                "c7",
            ),
        ]
    )
    fake_llm.push_tools([("text", {"text": "已完成更新、拓扑运行与音画模板套用。"})])
    msg2 = await client.post(
        f"{conv_url}/messages",
        json={"content": "改写提示词、把图连视频改为尾帧、按顺序运行，再加一个音画同步模板"},
    )
    assert msg2.status_code == 202, msg2.text
    task2 = msg2.json()["task"]
    await wait_task(client, task2, statuses=("paused",))

    conv2 = (await client.get(conv_url)).json()
    pending = [c for c in conv2["changes"] if c["status"] == "proposed"]
    assert [c["tool_name"] for c in pending] == [
        "drama_canvas_update_nodes",
        "drama_canvas_run_nodes",
        "drama_canvas_apply_workflow",
    ]
    # 逐条确认（第一条修改会递增 canvas.revision，因此后续提案若命中 preview_changed 会自动刷新最新预览再确认）
    for ch in pending:
        resp = await client.post(f"{agent_base}/changes/{ch['id']}/confirm", json=change_action(ch))
        if resp.status_code == 409 and resp.json().get("code") == "preview_changed":
            refreshed = resp.json()["change"]
            resp = await client.post(f"{agent_base}/changes/{ch['id']}/confirm", json=change_action(refreshed))
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["status"] == "executed"
        if ch["tool_name"] == "drama_canvas_run_nodes":
            # 拓扑顺序必须保证 t1 -> i1 -> v1
            assert body["result"]["node_ids"] == [created_nodes["t1"], created_nodes["i1"], created_nodes["v1"]]
    await wait_task(client, task2)

    final_canvas = (await client.get(f"{DRAMA_BASE}/canvases/{canvas_a['id']}")).json()
    # 原 3 节点 + dialogue_av_shot 4 节点 = 7 节点
    assert len(final_canvas["nodes"]) == 7
    assert any(n["text"] == "暴雨霓虹的赛博雨夜街头" for n in final_canvas["nodes"])
    assert any(n["text"] == "今晚雨下得真大。" for n in final_canvas["nodes"])
    assert any(
        e["source_id"] == created_nodes["i1"] and e["target_id"] == created_nodes["v1"] and e["role"] == "last_frame"
        for e in final_canvas["edges"]
    )

    # 第 3 轮：测试 drama_canvas_delete_elements 提案与确认删除
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_delete_elements",
                {
                    "canvas_id": canvas_a["id"],
                    "node_ids": [created_nodes["v1"]],
                },
                "c8",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "已删除指定视频节点。"})])
    msg3 = await client.post(f"{conv_url}/messages", json={"content": "删掉那个旧的视频节点"})
    assert msg3.status_code == 202, msg3.text
    task3 = msg3.json()["task"]
    await wait_task(client, task3, statuses=("paused",))
    conv3 = (await client.get(conv_url)).json()
    del_change = next(c for c in conv3["changes"] if c["status"] == "proposed")
    assert del_change["tool_name"] == "drama_canvas_delete_elements"
    del_resp = await client.post(f"{agent_base}/changes/{del_change['id']}/confirm", json=change_action(del_change))
    assert del_resp.status_code == 200, del_resp.text
    await wait_task(client, task3)
    after_del = (await client.get(f"{DRAMA_BASE}/canvases/{canvas_a['id']}")).json()
    assert len(after_del["nodes"]) == 6
    assert all(n["id"] != created_nodes["v1"] for n in after_del["nodes"])

    # 检查 system prompt 中注入了 page_hint 的画布名称
    first_sys = json.dumps(fake_llm.tool_calls[0]["messages"], ensure_ascii=False)
    assert "主画布 A" in first_sys


def test_drama_agent_tool_schemas_accepted_by_gemini_sdk():
    from google.genai import types as gtypes

    from app.ai.providers.gemini import _gemini_schema
    from app.plugins.drama.agent_tools import DRAMA_AGENT_TOOLS

    assert len(DRAMA_AGENT_TOOLS) == 10
    for tool in DRAMA_AGENT_TOOLS:
        decl = gtypes.FunctionDeclaration(
            name=tool.name,
            description=tool.description,
            parameters=_gemini_schema(tool.parameters),
        )
        assert decl.name == tool.name

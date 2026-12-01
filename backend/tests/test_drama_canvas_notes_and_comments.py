"""便签与多锚点审片批注：真实 HTTP、成员权限、身份与删除生命周期。"""

import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.core.errors import BadRequestError
from app.models import Project
from app.models.media import MediaObject, MediaStorageLocation
from app.plugins.drama import agent_tools
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasComment, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services.canvas_fingerprint import compute_canvas_stale_map, compute_input_fingerprint
from app.services.agent.tools.base import TransactionSession
from tests.helpers import create_project, purge_trashed_project, register

BASE = "/api/v1/plugins/drama"
COLORS = ("default", "blue", "green", "amber", "purple", "rose")


def _ok(response, status=200):
    assert response.status_code == status, response.text
    return response.json()


async def _ops(client, canvas, ops, *, revision=None):
    if revision is None:
        revision = _ok(await client.get(canvas))["revision"]
    return await client.post(canvas + "/ops", json={"revision": revision, "ops": ops})


def _canvas_point(**values):
    return {"target_type": "canvas", "anchor_x": -32.5, "anchor_y": 48, "body": "调整节奏", **values}


@pytest.fixture
async def board(client, system_admin):
    _ok(await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True}))
    user = await register(client, "review-owner")
    project = await create_project(client)
    series = _ok(await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "审片剧"}), 201)
    canvas = _ok(await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "审片板"}), 201)
    path = f"{BASE}/canvases/{canvas['id']}"
    nodes = {kind: str(uuid4()) for kind in ("note", "text", "script", "image", "video", "audio")}
    group = str(uuid4())
    _ok(await _ops(client, path, [
        {"op": "add_group", "id": group, "title": "第一幕", "x": 0, "y": 0, "width": 1600, "height": 800},
        *[{"op": "add_node", "id": nid, "type": kind, "x": i * 280, "y": 50,
           "group_id": group, "text": "# 导演备注\n不要发送给 AI" if kind == "note" else "画面提示"}
          for i, (kind, nid) in enumerate(nodes.items())],
    ]))
    return {"user": user, "project": project, "series": series, "id": canvas["id"],
            "path": path, "comments": path + "/comments", "nodes": nodes, "group": group}


async def _member(client, make_client, board, name, role, *, accept=True):
    guest = make_client()
    user = await register(guest, name)
    invite = _ok(await client.post(f"/api/v1/projects/{board['project']['id']}/collaborators",
                                  json={"username": name, "role": role}), 201)
    if accept:
        _ok(await guest.post(f"/api/v1/collaboration/invitations/project/{invite['invitation_id']}/accept",
                             json={"expected_revision": invite["revision"]}))
    return guest, user, invite


async def _add_result(app, node_id, kind, *, current=False):
    async with app.state.sessionmaker.begin() as db:
        media_id = None
        if kind in ("image", "video", "audio"):
            pid, owner = (await db.execute(select(Project.id, Project.user_id)
                .join(DramaSeries, DramaSeries.project_id == Project.id)
                .join(DramaCanvas, DramaCanvas.series_id == DramaSeries.id)
                .join(DramaCanvasNode, DramaCanvasNode.canvas_id == DramaCanvas.id)
                .where(DramaCanvasNode.id == node_id))).one()
            media_id = str(uuid4())
            db.add(MediaObject(id=media_id, location_id=await db.scalar(select(MediaStorageLocation.id)),
                storage_key=f"review/{media_id}", owner_user_id=owner, project_id=pid, scope="project",
                plugin_id="drama", kind=kind, mime={"image": "image/png", "video": "video/mp4",
                    "audio": "audio/mpeg"}[kind], status="ready", size_bytes=1))
            await db.flush()
        result = DramaCanvasResult(node_id=node_id, kind=kind, text="媒体版本", status="ready", source="uploaded",
                                   media_object_id=media_id, duration_ms=4000 if kind in ("video", "audio") else None)
        db.add(result)
        await db.flush()
        if current:
            (await db.get(DramaCanvasNode, node_id)).current_result_id = result.id
        return result.id


async def test_note_edit_colors_group_duplicate_and_conflict_replay(client, board):
    path, nid = board["path"], board["nodes"]["note"]
    original = _ok(await client.get(path))
    note = next(n for n in original["nodes"] if n["id"] == nid)
    assert note["settings"] == {"color": "amber"}
    assert note["current_result"] is None and note["is_stale"] is False
    edited = _ok(await _ops(client, path, [{"op": "update_node", "id": nid,
        "text": "## 新备注\n- 保留 Markdown", "settings": {"title": " \x00导演\n备注\x7f ", "color": "blue"},
        "width": 300, "height": 240}]))
    note = next(n for n in edited["nodes"] if n["id"] == nid)
    assert note["settings"] == {"title": "导演备注", "color": "blue"}
    assert (note["width"], note["height"], note["group_id"]) == (300, 240, board["group"])
    stale = await _ops(client, path, [{"op": "update_node", "id": nid, "text": "冲突后重放"}],
                       revision=original["revision"])
    assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
    _ok(await _ops(client, path, [{"op": "update_node", "id": nid, "text": "冲突后重放"}],
                   revision=stale.json()["canvas"]["revision"]))
    for color in COLORS:
        result = _ok(await _ops(client, path, [{"op": "update_node", "id": nid,
                                               "settings": {"title": "导演备注", "color": color}}]))
        assert next(n for n in result["nodes"] if n["id"] == nid)["settings"]["color"] == color
    copied = _ok(await client.post(f"{path}/nodes/{nid}/duplicate"), 201)
    notes = [n for n in copied["nodes"] if n["type"] == "note"]
    assert len(notes) == 2
    assert all(n["text"] == "冲突后重放" and n["settings"] == {"title": "导演备注", "color": "rose"}
               and n["current_result"] is None for n in notes)
    moved = _ok(await _ops(client, path, [{"op": "update_node", "id": nid, "group_id": None, "x": -20}]))
    assert next(n for n in moved["nodes"] if n["id"] == nid)["group_id"] is None
    # 通用逆向 ops 恢复便签正文和分组，保持后端撤销/重做协议可用。
    restored = _ok(await _ops(client, path, [{"op": "update_node", "id": nid,
        "text": note["text"], "settings": note["settings"], "group_id": board["group"]}]))
    restored_note = next(n for n in restored["nodes"] if n["id"] == nid)
    assert restored_note["text"] == note["text"] and restored_note["group_id"] == board["group"]


async def test_note_rejects_settings_reference_text_overflow_and_all_edges(client, board):
    path, nodes = board["path"], board["nodes"]
    for settings in ({"ai_config_id": 1}, {"aspect_ratio": "16:9"}, {"color": "pink"}, {"title": "字" * 101}):
        response = await _ops(client, path, [{"op": "update_node", "id": nodes["note"], "settings": settings}])
        assert response.status_code in (400, 422), response.text
    for kind in ("text", "image", "video", "audio", "script"):
        for field, value in (("title", "便签专用"), ("color", "blue")):
            response = await _ops(client, path, [{"op": "update_node", "id": nodes[kind],
                                                 "settings": {field: value}}])
            assert response.status_code in (400, 422), response.text
        for source, target in ((nodes["note"], nodes[kind]), (nodes[kind], nodes["note"])):
            blocked = await _ops(client, path, [{"op": "add_edge", "source_id": source, "target_id": target}])
            assert blocked.status_code == 400 and "便签" in blocked.json()["detail"]
    for patch in ({"ref_type": "shot", "ref_id": 1}, {"text": "字" * 20_001}):
        response = await _ops(client, path, [{"op": "add_node", "id": str(uuid4()), "type": "note",
                                             "x": 0, "y": 0, **patch}])
        assert response.status_code in (400, 422), response.text
    assert _ok(await client.get(path))["edges"] == []


async def test_note_rejects_run_preview_media_and_result_side_effects(app, client, board, fake_llm):
    path, nid = board["path"], board["nodes"]["note"]
    node_url = f"{path}/nodes/{nid}"
    assert (await client.get(node_url + "/inputs")).status_code == 400
    for suffix, payload in (("run", {}), ("extract-frame", {}), ("generate-grid", {}), ("split-grid", {}),
                            ("expand-shots", {}), ("promote", {"target_type": "shot", "target_id": 1}),
                            ("writeback-asset", {"target_type": "look", "target_id": 1}),
                            ("writeback-shot", {"target_type": "shot", "target_id": 1}),
                            ("writeback-episode-shots", {"episode_id": 1}),
                            ("edit-image", {"mode": "upscale"}),
                            ("erase-video", {"regions": [{"x": 0, "y": 0, "w": .2, "h": .2}]})):
        rejected = await client.post(node_url + "/" + suffix, json=payload)
        assert rejected.status_code == 400, (suffix, rejected.text)
    uploaded = await client.post(node_url + "/upload", files={"file": ("image.png", b"not image", "image/png")})
    assert uploaded.status_code == 400, uploaded.text
    result_id = await _add_result(app, board["nodes"]["text"], "text")
    for rid in (None, result_id):
        rejected = await _ops(client, path, [{"op": "set_current_result", "node_id": nid, "result_id": rid}])
        assert rejected.status_code == 400, rejected.text
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(DramaCanvasResult)
                               .where(DramaCanvasResult.node_id == nid)) == 0
    assert not fake_llm.calls and not fake_llm.image_calls and not fake_llm.audio_calls


def test_note_fingerprint_always_fresh_and_cannot_change_neighbor_fingerprint():
    def node(nid, kind, text, result):
        return SimpleNamespace(id=nid, type=kind, text=text, settings={}, ref_type=None,
                               current_result_id=result)

    note = node("note", "note", "不该进入 AI 的便签", 1)
    target = node("image", "image", "画面提示", 2)
    results = {
        1: SimpleNamespace(status="ready", source="generated", kind="text", text="便签历史脏数据",
                           media_object_id=None, params={"input_fingerprint": "stale"}),
        2: SimpleNamespace(status="ready", source="generated", kind="image", text="", media_object_id=None,
                           params={"input_fingerprint": compute_input_fingerprint("image", target.text, {}, [])}),
    }
    # 兼容历史/导入脏连线时，也不能让 note 参与邻居的指纹。
    edges = [SimpleNamespace(source_id="note", target_id="image", role="default")]
    before = compute_canvas_stale_map([note, target], edges, results, {})
    note.text = "便签已完全改写"
    after = compute_canvas_stale_map([note, target], edges, results, {})
    assert before == after == {"note": (False, ""), "image": (False, "")}


async def test_note_workflow_agent_apply_and_group_run_skip(app, client, board):
    graph = {"groups": [], "nodes": [{"key": "memo", "type": "note", "x": 0, "y": 0,
        "text": "# 工作流备注", "settings": {"title": "工作流说明", "color": "purple"}}], "edges": []}
    workflow = _ok(await client.post(f"{BASE}/canvas-workflows", json={"name": "便签模板", "graph": graph}), 201)
    assert workflow["graph"]["nodes"][0]["settings"] == graph["nodes"][0]["settings"]
    async with app.state.sessionmaker() as db:
        ctx = SimpleNamespace(db=db, user_id=board["user"]["id"], project_id=board["project"]["id"], grant=None)
        result = await agent_tools._op_apply_workflow(ctx, agent_tools.CanvasApplyWorkflowArgs(
            canvas_id=board["id"], workflow_id=workflow["id"]))
        assert result["created_nodes"].keys() == {"memo"}
    copied = _ok(await client.get(board["path"]))
    memo = next(n for n in copied["nodes"] if n["id"] == result["created_nodes"]["memo"])
    assert memo["settings"] == graph["nodes"][0]["settings"]
    async with app.state.sessionmaker() as db:
        ctx = SimpleNamespace(db=db, user_id=board["user"]["id"], project_id=board["project"]["id"], grant=None)
        _, ordered = await agent_tools._resolve_run_order(ctx, agent_tools.CanvasRunNodesArgs(
            canvas_id=board["id"], group_id=board["group"]))
        assert {n.id for n in ordered} == {nid for kind, nid in board["nodes"].items() if kind != "note"}
        assert all(n.type != "note" for n in ordered)
        for values in ({"node_ids": [board["nodes"]["note"]]},
                       {"group_id": board["group"], "node_ids": [board["nodes"]["note"]]}):
            with pytest.raises(BadRequestError, match="便签"):
                await agent_tools._resolve_run_order(
                    ctx, agent_tools.CanvasRunNodesArgs(canvas_id=board["id"], **values)
                )


async def test_note_and_review_content_stays_out_of_agent_reads_and_previews(app, client, board):
    secret_body, secret_title, secret_comment = "private-director-body", "private-director-title", "private-review-body"
    nid = board["nodes"]["note"]
    _ok(await _ops(client, board["path"], [{"op": "update_node", "id": nid, "text": secret_body,
        "settings": {"title": secret_title, "color": "green"}}]))
    _ok(await client.post(board["comments"], json=_canvas_point(body=secret_comment)), 201)
    graph = {"groups": [], "nodes": [{"key": "memo", "type": "note", "x": 0, "y": 0,
        "text": secret_body + "备忘" * 5000, "settings": {"title": secret_title, "color": "purple"}}], "edges": []}
    workflow = _ok(await client.post(f"{BASE}/canvas-workflows", json={"name": "长便签模板", "graph": graph}), 201)
    async with app.state.sessionmaker() as db:
        ctx = SimpleNamespace(db=db, user_id=board["user"]["id"], project_id=board["project"]["id"], grant=None)
        read = await agent_tools._op_get_canvas(ctx, agent_tools.CanvasGetArgs(canvas_id=board["id"]))
        assert all(secret not in json.dumps(read, ensure_ascii=False)
                   for secret in (secret_body, secret_title, secret_comment))
    previews = [
        (agent_tools._preview_delete_elements,
         agent_tools.CanvasDeleteElementsArgs(canvas_id=board["id"], node_ids=[nid])),
        (agent_tools._preview_update_nodes,
         agent_tools.CanvasUpdateNodesArgs(canvas_id=board["id"], node_updates=[{
             "node_id": nid, "text": "新的私有备注", "settings": {"title": "新的私有标题"}}])),
        (agent_tools._preview_apply_workflow,
         agent_tools.CanvasApplyWorkflowArgs(canvas_id=board["id"], workflow_id=workflow["id"])),
    ]
    for operation, args in previews:
        async with app.state.sessionmaker() as db:
            transaction = await db.begin_nested()
            ctx = SimpleNamespace(db=TransactionSession(db), user_id=board["user"]["id"],
                                  project_id=board["project"]["id"], grant=None)
            preview = await operation(ctx, args)
            assert all(secret not in json.dumps(preview, ensure_ascii=False)
                       for secret in (secret_body, secret_title, secret_comment, "新的私有备注", "新的私有标题"))
            await transaction.rollback()
    async with app.state.sessionmaker() as db:
        ctx = SimpleNamespace(db=db, user_id=board["user"]["id"], project_id=board["project"]["id"], grant=None)
        receipt = await agent_tools._op_apply_workflow(ctx, agent_tools.CanvasApplyWorkflowArgs(
            canvas_id=board["id"], workflow_id=workflow["id"]))
        assert secret_body not in json.dumps(receipt) and secret_title not in json.dumps(receipt)
    detail = _ok(await client.get(board["path"]))
    copied = next(n for n in detail["nodes"] if n["id"] == receipt["created_nodes"]["memo"])
    assert copied["text"] == graph["nodes"][0]["text"]
    assert copied["settings"]["title"] == secret_title


async def test_all_five_anchors_threads_filters_resolution_and_revision(client, board):
    path, nodes = board["comments"], board["nodes"]
    revision = _ok(await client.get(board["path"]))["revision"]
    payloads = [_canvas_point(),
                {"target_type": "image", "node_id": nodes["image"], "anchor_x": 0, "anchor_y": 1},
                {"target_type": "video", "node_id": nodes["video"], "timecode_ms": 2400,
                 "anchor_x": .25, "anchor_y": .75},
                {"target_type": "audio", "node_id": nodes["audio"], "timecode_ms": 3_600_000},
                {"target_type": "node", "node_id": nodes["note"]}]
    created = [_ok(await client.post(path, json={**p, "body": "  \x00镜头意见\n第二行\x7f  "}), 201)
               for p in payloads]
    assert all(c["body"] == "镜头意见\n第二行" and c["result_outdated"] is False for c in created)
    replies = [_ok(await client.post(f"{path}/{created[0]['id']}/replies", json={"body": text}), 201)
               for text in ("导演答复", "审片复核")]
    assert [r["parent_id"] for r in replies] == [created[0]["id"]] * 2
    assert (await client.post(f"{path}/{replies[0]['id']}/replies", json={"body": "禁止第三层"})).status_code == 400
    assert (await client.patch(f"{path}/{replies[0]['id']}", json={"resolved": True})).status_code == 400
    resolved = _ok(await client.patch(f"{path}/{created[0]['id']}", json={"resolved": True}))
    assert resolved["resolved"] is True and resolved["resolved_by_name"] == board["user"]["username"]
    assert resolved["resolved_at"] is not None
    listing = _ok(await client.get(path))
    assert (listing["total_count"], listing["unresolved_count"]) == (5, 4)
    root = next(c for c in listing["items"] if c["id"] == created[0]["id"])
    assert [r["body"] for r in root["replies"]] == ["导演答复", "审片复核"]
    assert len(_ok(await client.get(path, params={"status": "resolved"}))["items"]) == 1
    assert len(_ok(await client.get(path, params={"status": "unresolved"}))["items"]) == 4
    image_only = _ok(await client.get(path, params={"target_type": "image", "node_id": nodes["image"]}))
    assert [c["id"] for c in image_only["items"]] == [created[1]["id"]]
    reopened = _ok(await client.patch(f"{path}/{created[0]['id']}", json={"resolved": False}))
    assert reopened["resolved"] is False and reopened["resolved_at"] is None and reopened["resolved_by_name"] is None
    assert (await client.delete(f"{path}/{replies[1]['id']}")).status_code == 204
    assert (await client.delete(f"{path}/{created[0]['id']}")).status_code == 204
    assert _ok(await client.get(path))["total_count"] == 4
    assert _ok(await client.get(board["path"]))["revision"] == revision


@pytest.mark.parametrize("payload", [
    {"target_type": "canvas"},
    {"target_type": "canvas", "anchor_x": 0},
    {"target_type": "canvas", "anchor_x": 1_000_001, "anchor_y": 0},
    {"target_type": "canvas", "anchor_x": 0, "anchor_y": 0, "timecode_ms": 1},
    {"target_type": "canvas", "anchor_x": 0, "anchor_y": 0, "node_id": "image"},
    {"target_type": "image", "node_id": "image", "anchor_x": -.001, "anchor_y": 0},
    {"target_type": "image", "node_id": "image", "anchor_x": 0, "anchor_y": 1.001},
    {"target_type": "image", "node_id": "image", "anchor_x": 0, "anchor_y": 0, "timecode_ms": 1},
    {"target_type": "image", "node_id": "video", "anchor_x": 0, "anchor_y": 0},
    {"target_type": "video", "node_id": "video", "timecode_ms": -1},
    {"target_type": "video", "node_id": "video", "timecode_ms": 3_600_001},
    {"target_type": "video", "node_id": "video", "timecode_ms": 2400, "anchor_x": .5},
    {"target_type": "video", "node_id": "video", "timecode_ms": 2400, "anchor_x": 1.1, "anchor_y": 0},
    {"target_type": "video", "node_id": "image", "timecode_ms": 0},
    {"target_type": "audio", "node_id": "audio"},
    {"target_type": "audio", "node_id": "audio", "timecode_ms": -1},
    {"target_type": "audio", "node_id": "audio", "timecode_ms": 0, "anchor_x": 0, "anchor_y": 0},
    {"target_type": "audio", "node_id": "video", "timecode_ms": 0},
    {"target_type": "node"},
    {"target_type": "node", "node_id": "note", "anchor_x": 0, "anchor_y": 0},
    {"target_type": "node", "node_id": "note", "timecode_ms": 0},
], ids=["canvas-missing-coords", "canvas-half-coords", "canvas-overflow", "canvas-time", "canvas-node",
        "image-negative", "image-overflow", "image-time", "image-wrong-type", "video-negative-time",
        "video-overflow-time", "video-half-anchor", "video-overflow-anchor", "video-wrong-type",
        "audio-missing-time", "audio-negative-time", "audio-anchor", "audio-wrong-type", "node-missing",
        "node-anchor", "node-time"])
async def test_anchor_validation_rejects_invalid_shape(client, board, payload):
    payload = {**payload, "body": "非法锚点"}
    if payload.get("node_id") in board["nodes"]:
        payload["node_id"] = board["nodes"][payload["node_id"]]
    response = await client.post(board["comments"], json=payload)
    assert response.status_code in (400, 422), response.text
    assert isinstance(response.json()["detail"], (str, list))
    assert _ok(await client.get(board["comments"]))["total_count"] == 0


async def test_comments_strict_body_uuid_integer_and_finite_coordinates(client, board):
    for body in ("  \x00\x7f\n  ", "字" * 2001):
        response = await client.post(board["comments"], json=_canvas_point(body=body))
        assert response.status_code == 422, response.text
    assert (await client.post(board["comments"], json=_canvas_point(body="字" * 2000))).status_code == 201
    for values in ({"operation_id": "not-a-uuid"}, {"target_type": "unknown"}, {"anchor_x": "NaN"},
                   {"anchor_y": "Infinity"}, {"target_type": "audio", "node_id": board["nodes"]["audio"],
                    "anchor_x": None, "anchor_y": None, "timecode_ms": 1.5},
                   {"target_type": "audio", "node_id": board["nodes"]["audio"],
                    "anchor_x": None, "anchor_y": None, "timecode_ms": True}):
        response = await client.post(board["comments"], json=_canvas_point(**values))
        assert response.status_code == 422, response.text


async def test_cross_canvas_node_result_and_reply_references_are_rejected(app, client, board):
    other = _ok(await client.post(f"{BASE}/series/{board['series']['id']}/canvases", json={"name": "另一板"}), 201)
    other_path = f"{BASE}/canvases/{other['id']}"
    cross_node = str(uuid4())
    _ok(await _ops(client, other_path, [{"op": "add_node", "id": cross_node, "type": "image", "x": 0, "y": 0}]))
    for nid in (cross_node, str(uuid4())):
        rejected = await client.post(board["comments"], json={"target_type": "image", "node_id": nid,
                                                             "anchor_x": 0, "anchor_y": 0, "body": "越界"})
        assert rejected.status_code == 400, rejected.text
    result_id = await _add_result(app, cross_node, "image")
    rejected = await client.post(board["comments"], json={"target_type": "image", "node_id": board["nodes"]["image"],
        "result_id": result_id, "anchor_x": 0, "anchor_y": 0, "body": "跨节点版本"})
    assert rejected.status_code == 400, rejected.text
    root = _ok(await client.post(board["comments"], json=_canvas_point()), 201)
    cross_reply = await client.post(f"{other_path}/comments/{root['id']}/replies", json={"body": "跨画布回复"})
    assert cross_reply.status_code == 404, cross_reply.text
    assert (await client.patch(f"{other_path}/comments/{root['id']}", json={"resolved": True})).status_code == 404
    assert (await client.delete(f"{other_path}/comments/{root['id']}")).status_code == 404


async def test_operation_ids_replay_and_conflict_for_roots_replies_and_versions(app, client, board):
    path = board["comments"]
    payload = _canvas_point(operation_id=str(uuid4()))
    root = _ok(await client.post(path, json=payload), 201)
    assert _ok(await client.post(path, json=payload), 201) == root
    for changed in ({"body": "另一个内容"}, {"anchor_x": 1}):
        conflict = await client.post(path, json={**payload, **changed})
        assert conflict.status_code == 409 and conflict.json()["code"] == "canvas_comment_operation_conflict"
    reply_data = {"body": "同一答复", "operation_id": str(uuid4())}
    reply_url = f"{path}/{root['id']}/replies"
    reply = _ok(await client.post(reply_url, json=reply_data), 201)
    assert _ok(await client.post(reply_url, json=reply_data), 201) == reply
    assert (await client.post(reply_url, json={**reply_data, "body": "不同答复"})).status_code == 409
    collision = await client.post(reply_url, json={"body": payload["body"], "operation_id": payload["operation_id"]})
    assert collision.status_code == 409
    other_root = _ok(await client.post(path, json=_canvas_point()), 201)
    assert (await client.post(f"{path}/{other_root['id']}/replies", json=reply_data)).status_code == 409
    nid = board["nodes"]["video"]
    first, second = await _add_result(app, nid, "video"), await _add_result(app, nid, "video")
    versioned = {"target_type": "video", "node_id": nid, "result_id": first, "timecode_ms": 2400,
                 "body": "版本意见", "operation_id": str(uuid4())}
    _ok(await client.post(path, json=versioned), 201)
    assert (await client.post(path, json={**versioned, "result_id": second})).status_code == 409


async def test_canvas_comment_limit_counts_replies_and_allows_idempotent_replay(app, client, board):
    payload = _canvas_point(operation_id=str(uuid4()))
    root = _ok(await client.post(board["comments"], json=payload), 201)
    async with app.state.sessionmaker.begin() as db:
        db.add_all([DramaCanvasComment(canvas_id=board["id"], parent_id=root["id"], target_type="canvas",
                                       body=f"历史回复 {i}", author_id=board["user"]["id"], author_name="审片人")
                    for i in range(999)])
    repeated = _ok(await client.post(board["comments"], json=payload), 201)
    assert repeated["id"] == root["id"]
    for url, body in ((board["comments"], _canvas_point()),
                      (f"{board['comments']}/{root['id']}/replies", {"body": "超限回复"})):
        rejected = await client.post(url, json=body)
        assert rejected.status_code == 400 and "1000" in rejected.json()["detail"]
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(DramaCanvasComment)) == 1000


async def test_result_outdated_replaced_deleted_and_unbound_history(app, client, board):
    nid, path = board["nodes"]["video"], board["comments"]
    old = await _add_result(app, nid, "video", current=True)
    bound = {"target_type": "video", "node_id": nid, "timecode_ms": 2400,
             "body": "原版审片", "result_id": old, "operation_id": str(uuid4())}
    root = _ok(await client.post(path, json=bound), 201)
    assert root["result_outdated"] is False
    unbound = _ok(await client.post(path, json={**bound, "result_id": None, "operation_id": None}), 201)
    newer = await _add_result(app, nid, "video", current=True)
    listing = {c["id"]: c for c in _ok(await client.get(path))["items"]}
    assert listing[root["id"]]["result_outdated"] is True
    assert listing[unbound["id"]]["result_outdated"] is False
    assert (await client.delete(f"{BASE}/canvas-results/{old}")).status_code == 204
    listing = {c["id"]: c for c in _ok(await client.get(path))["items"]}
    assert listing[root["id"]]["result_id"] is None and listing[root["id"]]["result_outdated"] is True
    assert _ok(await client.post(path, json=bound), 201)["id"] == root["id"]
    async with app.state.sessionmaker() as db:
        assert (await db.get(DramaCanvasComment, root["id"])).result_id is None
        assert (await db.get(DramaCanvasNode, nid)).current_result_id == newer


async def _all_comment_endpoints(actor, board, root_id, expected):
    path = board["comments"]
    calls = [actor.get(path), actor.post(path, json=_canvas_point()),
             actor.post(f"{path}/{root_id}/replies", json={"body": "回复"}),
             actor.patch(f"{path}/{root_id}", json={"resolved": True}), actor.delete(f"{path}/{root_id}")]
    for call in calls:
        response = await call
        assert response.status_code == expected, response.text


async def test_owner_editor_viewer_and_nonmember_permission_matrix(client, board, make_client, system_admin):
    editor, editor_user, _ = await _member(client, make_client, board, "review-editor", "editor")
    viewer, viewer_user, _ = await _member(client, make_client, board, "review-viewer", "viewer")
    stranger = make_client()
    await register(stranger, "review-stranger")
    path = board["comments"]
    owner_comment = _ok(await client.post(path, json=_canvas_point()), 201)
    for nonmember in (system_admin, stranger):
        await _all_comment_endpoints(nonmember, board, owner_comment["id"], 404)
    viewer_comment = _ok(await viewer.post(path, json=_canvas_point(body="审片者意见")), 201)
    assert viewer_comment["author_name"] == viewer_user["username"]
    editor_comment = _ok(await editor.post(path, json=_canvas_point(body="编辑意见")), 201)
    assert editor_comment["author_name"] == editor_user["username"]
    for actor in (client, editor, viewer):
        assert _ok(await actor.get(path))["total_count"] == 3
        assert (await actor.post(f"{path}/{owner_comment['id']}/replies", json={"body": "协作回复"})).status_code == 201
    for cid in (owner_comment["id"], viewer_comment["id"]):
        assert (await viewer.patch(f"{path}/{cid}", json={"resolved": True})).status_code == 403
        assert (await viewer.delete(f"{path}/{cid}")).status_code == 403
        assert (await editor.delete(f"{path}/{cid}")).status_code == 403
    assert (await editor.patch(f"{path}/{viewer_comment['id']}", json={"resolved": True})).status_code == 200
    assert (await editor.delete(f"{path}/{editor_comment['id']}")).status_code == 204
    assert (await client.delete(f"{path}/{viewer_comment['id']}")).status_code == 204
    forbidden_ops = [
        [{"op": "add_node", "id": str(uuid4()), "type": "note", "x": 0, "y": 0}],
        [{"op": "update_node", "id": board["nodes"]["note"], "text": "越权修改"}],
        [{"op": "delete_node", "id": board["nodes"]["note"]}],
    ]
    for operations in forbidden_ops:
        assert (await _ops(viewer, board["path"], operations)).status_code == 403


async def test_pending_and_revoked_members_are_rechecked_on_all_endpoints(client, board, make_client):
    guest, user, invite = await _member(client, make_client, board, "review-pending", "viewer", accept=False)
    root = _ok(await client.post(board["comments"], json=_canvas_point()), 201)
    await _all_comment_endpoints(guest, board, root["id"], 404)
    _ok(await guest.post(f"/api/v1/collaboration/invitations/project/{invite['invitation_id']}/accept",
                         json={"expected_revision": invite["revision"]}))
    historical = _ok(await guest.post(board["comments"], json=_canvas_point(body="撤权前记录")), 201)
    assert (await client.delete(f"/api/v1/projects/{board['project']['id']}/collaborators/{user['id']}",
                                params={"expected_revision": 2})).status_code == 204
    await _all_comment_endpoints(guest, board, root["id"], 404)
    listing = _ok(await client.get(board["comments"]))
    assert next(c for c in listing["items"] if c["id"] == historical["id"])["author_name"] == user["username"]


async def test_disabled_plugin_rejects_all_comment_endpoints(client, board, system_admin):
    root = _ok(await client.post(board["comments"], json=_canvas_point()), 201)
    _ok(await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 1, "enabled": False}))
    await _all_comment_endpoints(client, board, root["id"], 403)
    blocked = await client.get(board["comments"])
    assert blocked.json()["code"] == "plugin_disabled"


async def test_deleted_author_and_resolver_are_anonymized_in_same_transaction(
    app, client, board, make_client, system_admin
):
    editor, user, _ = await _member(client, make_client, board, "review-deleted", "editor")
    payload = _canvas_point(operation_id=str(uuid4()))
    authored = _ok(await editor.post(board["comments"], json=payload), 201)
    owner = _ok(await client.post(board["comments"], json=_canvas_point(body="作者意见")), 201)
    _ok(await editor.patch(f"{board['comments']}/{owner['id']}", json={"resolved": True}))
    reply = _ok(await editor.post(f"{board['comments']}/{owner['id']}/replies",
                                 json={"body": "留存答复", "operation_id": str(uuid4())}), 201)
    assert (await system_admin.delete(f"/api/v1/admin/users/{user['id']}")).status_code == 204
    listing = {c["id"]: c for c in _ok(await client.get(board["comments"]))["items"]}
    assert listing[authored["id"]]["author_name"] == "已注销用户"
    assert listing[owner["id"]]["resolved_by_name"] == "已注销用户"
    assert listing[owner["id"]]["replies"][0]["author_name"] == "已注销用户"
    async with app.state.sessionmaker() as db:
        for cid in (authored["id"], reply["id"]):
            row = await db.get(DramaCanvasComment, cid)
            assert row.author_id is None and row.operation_id is None and row.author_name == "已注销用户"
        assert (await db.get(DramaCanvasComment, owner["id"])).resolved_by_id is None


async def test_delete_node_cleans_its_threads_preserving_canvas_and_other_nodes(app, client, board):
    path = board["comments"]
    canvas = _ok(await client.post(path, json=_canvas_point()), 201)
    canvas_reply = _ok(await client.post(f"{path}/{canvas['id']}/replies", json={"body": "画布答复"}), 201)
    note = _ok(await client.post(path, json={"target_type": "node", "node_id": board["nodes"]["note"],
                                           "body": "删除便签的意见"}), 201)
    note_reply = _ok(await client.post(f"{path}/{note['id']}/replies", json={"body": "便签答复"}), 201)
    other = _ok(await client.post(path, json={"target_type": "node", "node_id": board["nodes"]["text"],
                                            "body": "其他节点意见"}), 201)
    _ok(await _ops(client, board["path"], [{"op": "delete_node", "id": board["nodes"]["note"]}]))
    assert {c["id"] for c in _ok(await client.get(path))["items"]} == {canvas["id"], other["id"]}
    async with app.state.sessionmaker() as db:
        assert await db.get(DramaCanvasComment, note["id"]) is None
        assert await db.get(DramaCanvasComment, note_reply["id"]) is None
        assert await db.get(DramaCanvasComment, canvas_reply["id"]) is not None


@pytest.mark.parametrize("target", ["canvas", "series", "project-purge"])
async def test_parent_deletion_cascades_all_comment_threads(app, client, board, system_admin, target):
    root = _ok(await client.post(board["comments"], json=_canvas_point()), 201)
    _ok(await client.post(f"{board['comments']}/{root['id']}/replies", json={"body": "画布回复"}), 201)
    node = _ok(await client.post(board["comments"], json={"target_type": "node", "node_id": board["nodes"]["video"],
                                                        "body": "视频节点意见"}), 201)
    _ok(await client.post(f"{board['comments']}/{node['id']}/replies", json={"body": "节点回复"}), 201)
    if target == "canvas":
        removed = await client.delete(board["path"])
    elif target == "series":
        removed = await client.delete(f"{BASE}/series/{board['series']['id']}", params={"revision": 0})
    else:
        removed = await client.delete(f"/api/v1/projects/{board['project']['id']}")
        assert removed.status_code == 204, removed.text
        assert (await client.get(board["comments"])).status_code == 404
        async with app.state.sessionmaker() as db:
            assert await db.scalar(select(func.count()).select_from(DramaCanvasComment)) == 4
        await purge_trashed_project(system_admin, board["project"]["id"])
    assert removed.status_code == 204, removed.text
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(DramaCanvasComment)) == 0

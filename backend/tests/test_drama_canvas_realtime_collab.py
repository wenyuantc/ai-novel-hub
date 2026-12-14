"""短剧无限画布多人实时协同端到端集成测试（WebSocket、增量同步、只读策略、撤权与多实例总线）。"""

from __future__ import annotations

import asyncio
import io
import json
import time
from typing import Any
from urllib.parse import urlencode
from uuid import uuid4

import pytest
from PIL import Image
from sqlalchemy import update

from app.models import User
from app.plugins.drama.services.canvas_collab import CanvasCollabManager
from app.plugins.drama.services.canvas_collab_bus import (
    PRESENCE_STALE_SECONDS,
    PresenceRecord,
    RedisCanvasRoomBus,
    presence_hash_key,
)
from tests.helpers import create_ai_config, create_project, register, wait_task

BASE = "/api/v1/plugins/drama"


def _ok(response, status: int = 200):
    assert response.status_code == status, response.text
    return response.json()


def _png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (32, 32), (40, 85, 72)).save(buf, format="PNG")
    return buf.getvalue()


class AsyncASGIWebSocketSession:
    """同事件循环 ASGI WebSocket 会话驱动，避免跨循环冲突，完整捕获 accept/send/close 帧。"""

    def __init__(
        self,
        app: Any,
        path: str,
        *,
        query: dict[str, str] | None = None,
        cookies: dict[str, str] | None = None,
        headers: dict[str, str] | None = None,
        origin: str | None = None,
        host: str = "testserver",
    ) -> None:
        self._app = app
        self._path = path
        self._query_string = urlencode(query or {})
        raw_headers: list[tuple[bytes, bytes]] = [(b"host", host.encode("latin-1"))]
        if origin is not None:
            raw_headers.append((b"origin", origin.encode("latin-1")))
        if cookies:
            cookie_header = "; ".join(f"{k}={v}" for k, v in cookies.items())
            raw_headers.append((b"cookie", cookie_header.encode("latin-1")))
        for key, value in (headers or {}).items():
            raw_headers.append((key.lower().encode("latin-1"), value.encode("latin-1")))
        self._scope: dict[str, Any] = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "scheme": "ws",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": self._query_string.encode("ascii"),
            "root_path": "",
            "headers": raw_headers,
            "client": ("127.0.0.1", 50000),
            "server": (host, 80),
            "subprotocols": [],
        }
        self._in_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._frames: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._ready = asyncio.Event()
        self._closed_ev = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self.accepted = False
        self.closed = False
        self.close_code: int | None = None
        self.close_reason: str = ""
        self.received_frames: list[dict[str, Any]] = []

    async def connect(self, wait_seconds: float = 3.0) -> AsyncASGIWebSocketSession:
        await self._in_q.put({"type": "websocket.connect"})

        async def _receive() -> dict[str, Any]:
            return await self._in_q.get()

        async def _send(message: dict[str, Any]) -> None:
            msg_type = message["type"]
            if msg_type == "websocket.accept":
                self.accepted = True
                self._ready.set()
            elif msg_type == "websocket.send":
                text = message.get("text")
                if text is not None:
                    parsed = json.loads(text)
                    self.received_frames.append(parsed)
                    await self._frames.put(parsed)
            elif msg_type == "websocket.close":
                self.closed = True
                self.close_code = int(message.get("code", 1000))
                self.close_reason = str(message.get("reason", ""))
                self._ready.set()
                self._closed_ev.set()
                await self._frames.put(None)

        async def _runner() -> None:
            try:
                await self._app(self._scope, _receive, _send)
            finally:
                if not self.closed:
                    self.closed = True
                    self._ready.set()
                    self._closed_ev.set()
                    await self._frames.put(None)

        self._task = asyncio.create_task(_runner(), name=f"test-ws-{self._path}")
        await asyncio.wait_for(self._ready.wait(), timeout=wait_seconds)
        return self

    async def send_json(self, payload: dict[str, Any]) -> None:
        await self._in_q.put({"type": "websocket.receive", "text": json.dumps(payload, ensure_ascii=False)})

    async def receive_json(self, wait_seconds: float = 3.0) -> dict[str, Any]:
        item = await asyncio.wait_for(self._frames.get(), timeout=wait_seconds)
        if item is None:
            raise AssertionError(f"WebSocket 已关闭：code={self.close_code}, reason={self.close_reason}")
        return item

    async def receive_until(self, predicate, wait_seconds: float = 3.0) -> dict[str, Any]:
        deadline = time.monotonic() + wait_seconds
        seen: list[dict[str, Any]] = []
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"等待目标帧超时，已收到帧：{seen}")
            item = await asyncio.wait_for(self._frames.get(), timeout=remaining)
            if item is None:
                raise AssertionError(
                    f"等待目标帧期间连接已关闭 code={self.close_code} reason={self.close_reason} seen={seen}"
                )
            seen.append(item)
            if predicate(item):
                return item

    async def wait_closed(self, wait_seconds: float = 3.0) -> tuple[int | None, str]:
        await asyncio.wait_for(self._closed_ev.wait(), timeout=wait_seconds)
        return self.close_code, self.close_reason

    async def assert_no_matching_frame(self, predicate, wait_seconds: float = 0.25) -> None:
        deadline = time.monotonic() + wait_seconds
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            try:
                item = await asyncio.wait_for(self._frames.get(), timeout=remaining)
            except TimeoutError:
                return
            if item is None:
                return
            assert not predicate(item), f"不应收到已拦截帧：{item}"

    async def aclose(self) -> None:
        if not self.closed:
            await self._in_q.put({"type": "websocket.disconnect", "code": 1000})
        if self._task is not None:
            try:
                await asyncio.wait_for(self._task, timeout=3.0)
            except TimeoutError:
                self._task.cancel()
                await asyncio.gather(self._task, return_exceptions=True)


def _cookies_of(http_client) -> dict[str, str]:
    return {k: v for k, v in http_client.cookies.items()}


async def _open_ws(
    app: Any,
    canvas_id: int,
    http_client: Any | None = None,
    *,
    client_id: str | None = None,
    origin: str | None = None,
    host: str = "testserver",
) -> AsyncASGIWebSocketSession:
    query = {"client_id": client_id} if client_id else None
    cookies = _cookies_of(http_client) if http_client is not None else None
    session = AsyncASGIWebSocketSession(
        app,
        f"{BASE}/canvases/{canvas_id}/ws",
        query=query,
        cookies=cookies,
        origin=origin,
        host=host,
    )
    return await session.connect()


@pytest.fixture
async def collab_board(client, make_client, system_admin):
    _ok(await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True}))
    owner = await register(client, "collab-owner")
    project = await create_project(client, title="实时协同测试剧")
    series = _ok(await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "协同剧集"}), 201)
    canvas = _ok(await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "协同画布"}), 201)
    path = f"{BASE}/canvases/{canvas['id']}"

    n1, n2, n_img = str(uuid4()), str(uuid4()), str(uuid4())
    _ok(
        await client.post(
            f"{path}/ops",
            json={
                "revision": canvas["revision"],
                "ops": [
                    {"op": "add_node", "id": n1, "type": "text", "x": 100, "y": 100, "text": "初始文本A"},
                    {"op": "add_node", "id": n2, "type": "text", "x": 420, "y": 100, "text": "初始文本B"},
                    {"op": "add_node", "id": n_img, "type": "image", "x": 740, "y": 100, "text": "画面提示"},
                    {"op": "add_edge", "source_id": n1, "target_id": n2, "role": "default"},
                ],
            },
        )
    )

    editor_client = make_client()
    editor = await register(editor_client, "collab-editor")
    inv_ed = _ok(
        await client.post(
            f"/api/v1/projects/{project['id']}/collaborators",
            json={"username": editor["username"], "role": "editor"},
        ),
        201,
    )
    _ok(
        await editor_client.post(
            f"/api/v1/collaboration/invitations/project/{inv_ed['invitation_id']}/accept",
            json={"expected_revision": inv_ed["revision"]},
        )
    )

    viewer_client = make_client()
    viewer = await register(viewer_client, "collab-viewer")
    inv_vw = _ok(
        await client.post(
            f"/api/v1/projects/{project['id']}/collaborators",
            json={"username": viewer["username"], "role": "viewer"},
        ),
        201,
    )
    _ok(
        await viewer_client.post(
            f"/api/v1/collaboration/invitations/project/{inv_vw['invitation_id']}/accept",
            json={"expected_revision": inv_vw["revision"]},
        )
    )

    return {
        "owner": owner,
        "owner_client": client,
        "editor": editor,
        "editor_client": editor_client,
        "viewer": viewer,
        "viewer_client": viewer_client,
        "project": project,
        "series": series,
        "canvas_id": canvas["id"],
        "path": path,
        "nodes": {"n1": n1, "n2": n2, "image": n_img},
    }


async def test_dual_editors_presence_cursor_drag_soft_lock_and_disconnect_cleanup(app, collab_board):
    cid = collab_board["canvas_id"]
    n1 = collab_board["nodes"]["n1"]
    ws_owner = await _open_ws(app, cid, collab_board["owner_client"], client_id="cli-owner")
    ws_editor = await _open_ws(app, cid, collab_board["editor_client"], client_id="cli-editor")
    try:
        welcome_owner = await ws_owner.receive_json()
        assert welcome_owner["type"] == "welcome"
        assert welcome_owner["role"] == "owner" and welcome_owner["can_edit"] is True

        welcome_editor = await ws_editor.receive_json()
        assert welcome_editor["type"] == "welcome"
        assert welcome_editor["role"] == "editor" and welcome_editor["can_edit"] is True
        assert {m["username"] for m in welcome_editor["members"]} == {"collab-owner", "collab-editor"}
        assert welcome_owner["color_index"] != welcome_editor["color_index"]

        # owner 收到 editor 加入的 presence_sync
        sync_join = await ws_owner.receive_until(
            lambda f: f.get("type") == "presence_sync" and len(f.get("members", [])) == 2
        )
        assert len(sync_join["members"]) == 2

        # 实时光标与拖拽预览互传（不含发送者自回声）
        await ws_owner.send_json({"type": "cursor", "x": 123.456, "y": -45.678})
        cursor_frame = await ws_editor.receive_until(lambda f: f.get("type") == "cursor_moved")
        assert cursor_frame["username"] == "collab-owner"
        assert cursor_frame["x"] == 123.46 and cursor_frame["y"] == -45.68

        await asyncio.sleep(0.03)
        await ws_owner.send_json(
            {
                "type": "drag_preview",
                "nodes": [{"id": n1, "x": 280, "y": 190, "width": 320, "height": 220}],
                "groups": [],
            }
        )
        drag_frame = await ws_editor.receive_until(lambda f: f.get("type") == "drag_preview")
        assert drag_frame["nodes"] == [{"id": n1, "x": 280.0, "y": 190.0, "width": 320.0, "height": 220.0}]

        # 提示性软锁广播（节点焦点）
        await ws_owner.send_json({"type": "node_focus", "node_id": n1, "field": "textarea"})
        lock_sync = await ws_editor.receive_until(
            lambda f: f.get("type") == "presence_sync" and n1 in f.get("locks", {})
        )
        assert lock_sync["locks"][n1][0]["username"] == "collab-owner"
        assert lock_sync["locks"][n1][0]["field"] == "textarea"

        # 断开 owner 后，editor 收到光标清空、拖拽清空与软锁释放
        await ws_owner.aclose()
        cursor_clear = await ws_editor.receive_until(
            lambda f: f.get("type") == "cursor_moved" and f.get("x") is None and f.get("y") is None
        )
        assert cursor_clear["username"] == "collab-owner"
        drag_clear = await ws_editor.receive_until(
            lambda f: f.get("type") == "drag_preview" and f.get("nodes") == [] and f.get("groups") == []
        )
        assert drag_clear["username"] == "collab-owner"
        leave_sync = await ws_editor.receive_until(
            lambda f: f.get("type") == "presence_sync" and len(f.get("members", [])) == 1
        )
        assert leave_sync["locks"] == {}
    finally:
        await ws_owner.aclose()
        await ws_editor.aclose()


async def test_ops_committed_broadcast_partial_patch_and_rollback_silence(app, collab_board):
    cid = collab_board["canvas_id"]
    path = collab_board["path"]
    n1 = collab_board["nodes"]["n1"]
    owner_client = collab_board["owner_client"]

    ws_editor = await _open_ws(app, cid, collab_board["editor_client"], client_id="cli-editor")
    try:
        welcome = await ws_editor.receive_json()
        rev = welcome["revision"]

        # 局部更新仅传 text，不应在广播 ops 中包含未传的 x/y/settings
        res = _ok(
            await owner_client.post(
                f"{path}/ops",
                json={
                    "revision": rev,
                    "client_id": "cli-owner-tab",
                    "ops": [{"op": "update_node", "id": n1, "text": "协作修订正文"}],
                },
            )
        )
        assert res["revision"] == rev + 1
        committed = await ws_editor.receive_until(lambda f: f.get("type") == "ops_committed")
        assert committed["from_revision"] == rev
        assert committed["revision"] == rev + 1
        assert committed["client_id"] == "cli-owner-tab"
        assert committed["actor_name"] == "collab-owner"
        assert committed["ops"] == [{"op": "update_node", "id": n1, "text": "协作修订正文"}]
        assert isinstance(committed["stale_map"], dict)

        # 事务失败/冲突（旧 revision -> 409）绝不广播 ops_committed
        conflict_resp = await owner_client.post(
            f"{path}/ops",
            json={
                "revision": rev,
                "client_id": "cli-owner-tab",
                "ops": [{"op": "update_node", "id": n1, "text": "应被回滚"}],
            },
        )
        assert conflict_resp.status_code == 409
        await ws_editor.assert_no_matching_frame(lambda f: f.get("type") == "ops_committed")
    finally:
        await ws_editor.aclose()


async def test_side_channel_broadcasts_meta_comments_upload_task_and_delete(app, collab_board, fake_llm):
    cid = collab_board["canvas_id"]
    path = collab_board["path"]
    n1 = collab_board["nodes"]["n1"]
    n_img = collab_board["nodes"]["image"]
    owner_client = collab_board["owner_client"]

    ws_editor = await _open_ws(app, cid, collab_board["editor_client"], client_id="cli-editor")
    try:
        await ws_editor.receive_json()  # welcome

        # 1. 重命名画布 -> canvas_meta
        _ok(await owner_client.patch(path, json={"name": "协同画布-新名"}))
        meta_ev = await ws_editor.receive_until(
            lambda f: f.get("type") == "canvas_changed" and f.get("reason") == "canvas_meta"
        )
        assert meta_ev["name"] == "协同画布-新名"

        # 2. 审片批注新建与解决 -> comments
        comment = _ok(
            await owner_client.post(
                f"{path}/comments",
                json={"target_type": "canvas", "anchor_x": 20, "anchor_y": 30, "body": "光影再亮一些"},
            ),
            201,
        )
        comment_ev = await ws_editor.receive_until(
            lambda f: f.get("type") == "canvas_changed" and f.get("reason") == "comments"
        )
        assert comment_ev["canvas_id"] == cid

        _ok(await owner_client.patch(f"{path}/comments/{comment['id']}", json={"resolved": True}))
        await ws_editor.receive_until(
            lambda f: f.get("type") == "canvas_changed" and f.get("reason") == "comments"
        )

        # 3. 节点媒体上传 -> result
        upload_resp = await owner_client.post(
            f"{path}/nodes/{n_img}/upload",
            files={"file": ("frame.png", _png_bytes(), "image/png")},
        )
        _ok(upload_resp, 201)
        result_ev = await ws_editor.receive_until(
            lambda f: f.get("type") == "canvas_changed" and f.get("reason") == "result"
        )
        assert n_img in result_ev["node_ids"]

        # 4. 节点生成任务入队与终态 -> task
        cfg = await create_ai_config(owner_client, model_type="text", is_default=True)
        fake_llm.push("协同生成文案结果")
        task = _ok(
            await owner_client.post(f"{path}/nodes/{n1}/run", json={"ai_config_id": cfg["id"]}),
            202,
        )
        await wait_task(owner_client, task)
        task_ev = await ws_editor.receive_until(
            lambda f: (
                f.get("type") == "canvas_changed"
                and f.get("reason") == "task"
                and f.get("task", {}).get("status") == "succeeded"
            )
        )
        assert task_ev["task"]["id"] == task["id"]

        # 5. 删除画布 -> deleted
        del_resp = await owner_client.delete(path)
        assert del_resp.status_code == 204
        deleted_ev = await ws_editor.receive_until(
            lambda f: f.get("type") == "canvas_changed" and f.get("reason") == "deleted"
        )
        assert deleted_ev["canvas_id"] == cid
    finally:
        await ws_editor.aclose()


async def test_viewer_is_visible_receives_downstream_and_rejects_upstream_mutations(app, collab_board):
    cid = collab_board["canvas_id"]
    path = collab_board["path"]
    n1 = collab_board["nodes"]["n1"]

    ws_owner = await _open_ws(app, cid, collab_board["owner_client"], client_id="cli-owner")
    ws_viewer = await _open_ws(app, cid, collab_board["viewer_client"], client_id="cli-viewer")
    try:
        welcome_owner = await ws_owner.receive_json()
        assert welcome_owner["type"] == "welcome"

        welcome_viewer = await ws_viewer.receive_json()
        assert welcome_viewer["role"] == "viewer" and welcome_viewer["can_edit"] is False
        viewer_member = next(m for m in welcome_viewer["members"] if m["username"] == "collab-viewer")
        assert viewer_member["role"] == "viewer" and viewer_member["can_edit"] is False

        # owner 在线列表中也能看到只读 viewer
        sync = await ws_owner.receive_until(
            lambda f: f.get("type") == "presence_sync" and any(m["username"] == "collab-viewer" for m in f["members"])
        )
        assert any(m["role"] == "viewer" and m["can_edit"] is False for m in sync["members"])

        # viewer 允许 ping -> pong
        await ws_viewer.send_json({"type": "ping"})
        pong = await ws_viewer.receive_until(lambda f: f.get("type") == "pong")
        assert isinstance(pong["ts"], int)

        # viewer 发送 cursor / drag_preview / node_focus 全部被拒绝且不广播给 owner
        for forbidden in (
            {"type": "cursor", "x": 10, "y": 20},
            {"type": "drag_preview", "nodes": [{"id": n1, "x": 10, "y": 20}], "groups": []},
            {"type": "node_focus", "node_id": n1, "field": "textarea"},
        ):
            await ws_viewer.send_json(forbidden)
            err = await ws_viewer.receive_until(lambda f: f.get("type") == "error")
            assert err["code"] == "project_readonly"
        await ws_owner.assert_no_matching_frame(
            lambda f: f.get("type") in ("cursor_moved", "drag_preview") and f.get("username") == "collab-viewer"
        )

        # viewer 可正常接收 owner 光标与提交的 ops_committed
        await ws_owner.send_json({"type": "cursor", "x": 55, "y": 66})
        cur = await ws_viewer.receive_until(lambda f: f.get("type") == "cursor_moved")
        assert cur["x"] == 55.0 and cur["y"] == 66.0

        rev = welcome_owner["revision"]
        _ok(
            await collab_board["owner_client"].post(
                f"{path}/ops",
                json={"revision": rev, "ops": [{"op": "update_node", "id": n1, "text": "只读同步可见"}]},
            )
        )
        ops_ev = await ws_viewer.receive_until(lambda f: f.get("type") == "ops_committed")
        assert ops_ev["revision"] == rev + 1
    finally:
        await ws_owner.aclose()
        await ws_viewer.aclose()


async def test_security_matrix_unauth_outsider_non_member_admin_plugin_disabled_and_cswsh(
    app, make_client, system_admin, collab_board
):
    cid = collab_board["canvas_id"]

    # 1. 未登录 -> 4401
    ws_unauth = await _open_ws(app, cid, None)
    try:
        code, _ = await ws_unauth.wait_closed()
        assert code == 4401
    finally:
        await ws_unauth.aclose()

    # 2. 非成员普通用户 -> 4404
    outsider = make_client()
    await register(outsider, "outsider-user")
    ws_out = await _open_ws(app, cid, outsider)
    try:
        code, _ = await ws_out.wait_closed()
        assert code == 4404
    finally:
        await ws_out.aclose()

    # 3. 决策 D2：非成员系统管理员 -> 4404（不准入实时协同房间）
    ws_admin = await _open_ws(app, cid, system_admin)
    try:
        code, _ = await ws_admin.wait_closed()
        assert code == 4404
    finally:
        await ws_admin.aclose()

    # 4. CSWSH 跨站非法 Origin（带 Cookie）在 accept 前以 1008 拒绝
    ws_cswsh = await _open_ws(
        app,
        cid,
        collab_board["owner_client"],
        origin="https://evil.attacker.example",
        host="testserver",
    )
    try:
        code, reason = await ws_cswsh.wait_closed()
        assert ws_cswsh.accepted is False
        assert code == 1008 and reason == "origin_not_allowed"
    finally:
        await ws_cswsh.aclose()

    # 同源 Origin 允许握手
    ws_same = await _open_ws(
        app,
        cid,
        collab_board["owner_client"],
        origin="http://testserver",
        host="testserver",
    )
    try:
        welcome = await ws_same.receive_json()
        assert welcome["type"] == "welcome"
    finally:
        await ws_same.aclose()

    # 5. 短剧插件停用 -> 4403 plugin_disabled
    _ok(await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 1, "enabled": False}))
    ws_disabled = await _open_ws(app, cid, collab_board["owner_client"])
    try:
        code, reason = await ws_disabled.wait_closed()
        assert code == 4403 and reason == "plugin_disabled"
    finally:
        await ws_disabled.aclose()


async def test_millisecond_downgrade_revocation_token_bump_and_zero_post_revoke_leakage(
    app, collab_board
):
    cid = collab_board["canvas_id"]
    pid = collab_board["project"]["id"]
    path = collab_board["path"]
    n1 = collab_board["nodes"]["n1"]
    owner_client = collab_board["owner_client"]
    editor = collab_board["editor"]
    editor_client = collab_board["editor_client"]

    # 1. 编辑者持有软锁，被作者降级为 viewer -> 毫秒级收到 permission_changed + 4403，软锁清除，且可按 viewer 重连
    ws_owner = await _open_ws(app, cid, owner_client, client_id="cli-owner")
    ws_editor = await _open_ws(app, cid, editor_client, client_id="cli-editor")
    try:
        await ws_owner.receive_json()
        await ws_editor.receive_json()
        await ws_editor.send_json({"type": "node_focus", "node_id": n1, "field": "textarea"})
        await ws_owner.receive_until(lambda f: f.get("type") == "presence_sync" and n1 in f.get("locks", {}))

        # 降级 editor -> viewer
        downgraded = _ok(
            await owner_client.patch(
                f"/api/v1/projects/{pid}/collaborators/{editor['id']}",
                json={"role": "viewer", "expected_revision": 2},
            )
        )
        perm_frame = await ws_editor.receive_until(lambda f: f.get("type") == "permission_changed")
        assert perm_frame["reason"] == "role_downgraded"
        assert perm_frame["role"] == "viewer" and perm_frame["can_edit"] is False
        code, reason = await ws_editor.wait_closed(wait_seconds=1.5)
        assert code == 4403 and reason == "role_downgraded"

        # 软锁立即从 owner 视图清除
        cleared = await ws_owner.receive_until(
            lambda f: f.get("type") == "presence_sync" and n1 not in f.get("locks", {})
        )
        assert cleared["locks"] == {}
    finally:
        await ws_editor.aclose()

    # 2. 降级后以 viewer 重连成功，随后被彻底撤权 -> 毫秒级 4404 且绝不收到撤权后的 ops_committed 泄露
    ws_reconn = await _open_ws(app, cid, editor_client, client_id="cli-editor-2")
    try:
        welcome_v = await ws_reconn.receive_json()
        assert welcome_v["role"] == "viewer" and welcome_v["can_edit"] is False

        del_resp = await owner_client.delete(
            f"/api/v1/projects/{pid}/collaborators/{editor['id']}",
            params={"expected_revision": downgraded["revision"]},
        )
        assert del_resp.status_code == 204
        # 撤权后立刻修改画布内容，验证被撤权连接零泄露
        cur_rev = _ok(await owner_client.get(path))["revision"]
        _ok(
            await owner_client.post(
                f"{path}/ops",
                json={"revision": cur_rev, "ops": [{"op": "update_node", "id": n1, "text": "撤权后机密文案"}]},
            )
        )
        code, _ = await ws_reconn.wait_closed(wait_seconds=1.5)
        assert code == 4404
        leaked = [
            f
            for f in ws_reconn.received_frames
            if f.get("type") == "ops_committed" and "撤权后机密文案" in json.dumps(f, ensure_ascii=False)
        ]
        assert leaked == []
    finally:
        await ws_reconn.aclose()

    # 3. 账号 token_version 递增后，活跃连接立即收到 4401 并断开
    ws_viewer = await _open_ws(app, cid, collab_board["viewer_client"], client_id="cli-v-tok")
    try:
        await ws_viewer.receive_json()
        async with app.state.sessionmaker.begin() as db:
            await db.execute(
                update(User)
                .where(User.id == collab_board["viewer"]["id"])
                .values(token_version=User.token_version + 1)
            )
        app.state.canvas_collab.notify_member_change(pid, collab_board["viewer"]["id"])
        code, reason = await ws_viewer.wait_closed(wait_seconds=1.5)
        assert code == 4401 and reason == "unauthorized"
    finally:
        await ws_viewer.aclose()
        await ws_owner.aclose()


async def test_reconnect_welcome_reports_latest_server_revision(app, collab_board):
    cid = collab_board["canvas_id"]
    path = collab_board["path"]
    n1 = collab_board["nodes"]["n1"]
    owner_client = collab_board["owner_client"]

    ws1 = await _open_ws(app, cid, collab_board["editor_client"], client_id="cli-ed-1")
    welcome1 = await ws1.receive_json()
    rev1 = welcome1["revision"]
    await ws1.aclose()

    # 离线期间服务端推进 2 个版本
    _ok(
        await owner_client.post(
            f"{path}/ops",
            json={"revision": rev1, "ops": [{"op": "update_node", "id": n1, "text": "离线1"}]},
        )
    )
    _ok(
        await owner_client.post(
            f"{path}/ops",
            json={"revision": rev1 + 1, "ops": [{"op": "update_node", "id": n1, "text": "离线2"}]},
        )
    )

    ws2 = await _open_ws(app, cid, collab_board["editor_client"], client_id="cli-ed-1")
    try:
        welcome2 = await ws2.receive_json()
        assert welcome2["revision"] == rev1 + 2
    finally:
        await ws2.aclose()


class _FakePubSub:
    def __init__(self, broker: _FakeRedisBroker) -> None:
        self._broker = broker
        self._channels: set[str] = set()
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def subscribe(self, *channels: str) -> None:
        for ch in channels:
            self._channels.add(ch)
            self._broker.register_sub(ch, self)

    async def unsubscribe(self, *channels: str) -> None:
        for ch in channels:
            self._channels.discard(ch)
            self._broker.unregister_sub(ch, self)

    async def get_message(self, *, ignore_subscribe_messages: bool = True, **kwargs: Any) -> dict[str, Any] | None:
        del ignore_subscribe_messages
        wait_sec = float(kwargs.get("timeout", 0.5))
        try:
            return await asyncio.wait_for(self._queue.get(), timeout=wait_sec)
        except TimeoutError:
            return None

    async def aclose(self) -> None:
        for ch in list(self._channels):
            self._broker.unregister_sub(ch, self)
        self._channels.clear()


class _FakeAsyncRedis:
    def __init__(self, broker: _FakeRedisBroker) -> None:
        self._broker = broker

    def pubsub(self) -> _FakePubSub:
        return _FakePubSub(self._broker)

    async def hset(self, key: str, field: str, value: str) -> int:
        self._broker.hashes.setdefault(key, {})[field] = value
        return 1

    async def hdel(self, key: str, *fields: str) -> int:
        bucket = self._broker.hashes.get(key)
        if not bucket:
            return 0
        removed = 0
        for field in fields:
            if field in bucket:
                del bucket[field]
                removed += 1
        return removed

    async def hgetall(self, key: str) -> dict[str, str]:
        return dict(self._broker.hashes.get(key, {}))

    async def expire(self, key: str, seconds: int) -> bool:
        self._broker.expiries[key] = seconds
        return True

    async def publish(self, channel: str, message: str) -> int:
        return self._broker.publish(channel, message)

    async def aclose(self) -> None:
        return None


class _FakeRedisBroker:
    def __init__(self) -> None:
        self.hashes: dict[str, dict[str, str]] = {}
        self.expiries: dict[str, int] = {}
        self._subs: dict[str, set[_FakePubSub]] = {}

    def client(self, _redis_url: str) -> _FakeAsyncRedis:
        return _FakeAsyncRedis(self)

    def register_sub(self, channel: str, sub: _FakePubSub) -> None:
        self._subs.setdefault(channel, set()).add(sub)

    def unregister_sub(self, channel: str, sub: _FakePubSub) -> None:
        bucket = self._subs.get(channel)
        if bucket is not None:
            bucket.discard(sub)

    def publish(self, channel: str, message: str) -> int:
        subs = tuple(self._subs.get(channel, ()))
        for sub in subs:
            sub._queue.put_nowait({"type": "message", "channel": channel, "data": message})
        return len(subs)


async def test_dual_instance_redis_bus_presence_sync_ops_stale_eviction_and_control_wake():
    broker = _FakeRedisBroker()
    bus_a = RedisCanvasRoomBus("redis://127.0.0.1:6379/0", client_factory=broker.client, instance_id="inst-a")
    bus_b = RedisCanvasRoomBus("redis://127.0.0.1:6379/0", client_factory=broker.client, instance_id="inst-b")
    mgr_a = CanvasCollabManager(bus=bus_a)
    mgr_b = CanvasCollabManager(bus=bus_b)
    await mgr_a.start()
    await mgr_b.start()

    async def _noop_close() -> None:
        return None

    try:
        # 注入一条已失联超过 30s 的僵尸进程残留项，验证读取时自动过滤并惰性 HDEL
        zombie = PresenceRecord(
            connection_id="zombie-conn",
            client_id="cli-z",
            canvas_id=88,
            project_id=10,
            user_id=999,
            username="crashed-worker",
            role="editor",
            can_edit=True,
            color_index=5,
            updated_at=time.time() - (PRESENCE_STALE_SECONDS + 15),
        )
        broker.hashes[presence_hash_key(88)] = {"zombie-conn": json.dumps(zombie.to_dict(), ensure_ascii=False)}

        q_a: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        q_b: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        rec_a, members_a, _ = await mgr_a.join(
            canvas_id=88,
            project_id=10,
            user_id=1,
            username="worker-a-owner",
            role="owner",
            can_edit=True,
            client_id="cli-a",
            queue=q_a,
            close_now=_noop_close,
        )
        assert [m["username"] for m in members_a] == ["worker-a-owner"]
        assert "zombie-conn" not in broker.hashes[presence_hash_key(88)]

        await mgr_a.update_node_focus(rec_a.connection_id, "node-1", "textarea")

        # 实例 B 加入同一画布，首次 welcome 即可从 Redis Presence Hash 看到实例 A 的成员与软锁
        rec_b, members_b, locks_b = await mgr_b.join(
            canvas_id=88,
            project_id=10,
            user_id=2,
            username="worker-b-editor",
            role="editor",
            can_edit=True,
            client_id="cli-b",
            queue=q_b,
            close_now=_noop_close,
        )
        assert {m["username"] for m in members_b} == {"worker-a-owner", "worker-b-editor"}
        assert locks_b["node-1"][0]["username"] == "worker-a-owner"

        # 跨实例光标与 ops_committed 同步
        await mgr_a.broadcast_cursor(rec_a.connection_id, 420.5, 310.25)
        cursor_on_b = None
        for _ in range(5):
            ev = await asyncio.wait_for(q_b.get(), timeout=2.0)
            if ev.get("type") == "cursor_moved":
                cursor_on_b = ev
                break
        assert cursor_on_b is not None and cursor_on_b["x"] == 420.5 and cursor_on_b["y"] == 310.25

        await mgr_a.publish_committed_events(
            [
                {
                    "type": "ops_committed",
                    "canvas_id": 88,
                    "from_revision": 3,
                    "revision": 4,
                    "actor_id": 1,
                    "actor_name": "worker-a-owner",
                    "client_id": "cli-a",
                    "ops": [{"op": "update_node", "id": "node-1", "text": "跨实例增量"}],
                    "stale_map": {},
                }
            ]
        )
        ops_on_b = None
        for _ in range(5):
            ev = await asyncio.wait_for(q_b.get(), timeout=2.0)
            if ev.get("type") == "ops_committed":
                ops_on_b = ev
                break
        assert ops_on_b is not None and ops_on_b["revision"] == 4

        # 跨实例权限复验通道（ainovel:drama:collab_control）唤醒实例 B 上的成员监视事件
        with mgr_b.watch_member(10, 2) as wake_b:
            assert not wake_b.is_set()
            mgr_a.notify_member_change(10, 2)
            await asyncio.wait_for(wake_b.wait(), timeout=2.0)
            assert wake_b.is_set()

        await mgr_b.leave(rec_b.connection_id)
        await mgr_a.leave(rec_a.connection_id)
    finally:
        await mgr_a.stop()
        await mgr_b.stop()

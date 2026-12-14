"""短剧无限画布多人实时协同 WebSocket 接口（复刻第 22 项协作者实时订阅安全契约）。"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from contextlib import nullcontext
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import Settings
from app.core.errors import AppError
from app.core.security import ACCESS_TOKEN_COOKIE, decode_access_token
from app.models import User
from app.plugins.drama.canvas_models import DramaCanvas
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services.canvas_collab import (
    MAX_WS_FRAME_BYTES,
    CanvasCollabManager,
    CanvasMemberBinding,
    is_valid_coord,
    sanitize_client_id,
    sanitize_drag_items,
)
from app.plugins.state import require_enabled
from app.services import project_access
from app.services.task_engine.engine import TaskEngine

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/plugins/drama", tags=["短剧画布实时协同"])

WS_CLOSE_POLICY_VIOLATION = 1008
WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_FORBIDDEN = 4403
WS_CLOSE_NOT_FOUND = 4404

RECHECK_INTERVAL_SECONDS = 2.0
OUTBOUND_QUEUE_SIZE = 128

_CONTENT_EVENT_TYPES = frozenset({"ops_committed", "canvas_changed"})
_VerifyStatus = Literal["ok", "downgraded", "revoked", "unauthorized", "plugin_disabled", "canvas_deleted"]


def _extract_ws_token(websocket: WebSocket) -> tuple[str | None, bool]:
    """返回 (token, from_cookie)。"""
    auth = websocket.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        bearer = auth[7:].strip()
        if bearer:
            return bearer, False
    cookie_token = websocket.cookies.get(ACCESS_TOKEN_COOKIE)
    if cookie_token:
        return cookie_token, True
    return None, False


def _origin_tuple(url: str) -> tuple[str, str, int] | None:
    parsed = urlsplit(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return parsed.scheme.lower(), parsed.hostname.lower(), port


def _is_origin_allowed(websocket: WebSocket, settings: Settings, *, from_cookie: bool) -> bool:
    """防御 CSWSH：使用 Cookie 鉴权且携带 Origin 时，Origin 须匹配同源、PUBLIC_BASE_URL 或 CORS_ORIGINS。"""
    origin = websocket.headers.get("origin")
    if not origin or not from_cookie:
        return True
    parsed_origin = _origin_tuple(origin)
    if parsed_origin is None:
        return False

    # 1. 允许 CORS 白名单与部署站点公网地址
    allowed_urls: list[str] = list(settings.cors_origin_list)
    if settings.public_base_url:
        allowed_urls.append(settings.public_base_url)
    for allowed in allowed_urls:
        if _origin_tuple(allowed) == parsed_origin:
            return True

    # 2. 同源 Host 校验（支持 X-Forwarded-Host / Host）
    raw_host = (websocket.headers.get("x-forwarded-host") or websocket.headers.get("host") or "").split(",")[0].strip()
    if not raw_host:
        return False
    forwarded_proto = (websocket.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    ws_scheme = str(websocket.scope.get("scheme", "ws")).lower()
    expected_scheme = (
        forwarded_proto
        if forwarded_proto in ("http", "https")
        else ("https" if ws_scheme == "wss" else "http")
    )
    host_parsed = urlsplit(f"{expected_scheme}://{raw_host}")
    if not host_parsed.hostname:
        return False
    expected_port = host_parsed.port or (443 if expected_scheme == "https" else 80)
    # 反向代理或本地开发可能存在 http/https 协议透传差异，要求主机与端口一致
    if parsed_origin[1] == host_parsed.hostname.lower() and parsed_origin[2] == expected_port:
        return True
    return False


async def _authenticate_handshake(
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
    canvas_id: int,
    token: str | None,
    client_id: str | None,
) -> tuple[dict[str, Any] | None, int, str]:
    """短生命周期只读会话核验握手身份与成员准入；绝不在长连接期间持有 DB 连接。"""
    async with sessionmaker() as db:
        try:
            await require_enabled(db, "drama")
        except AppError:
            return None, WS_CLOSE_FORBIDDEN, "plugin_disabled"

        decoded = decode_access_token(token, settings.jwt_secret) if token else None
        if decoded is None:
            return None, WS_CLOSE_UNAUTHORIZED, "unauthorized"
        user_id, token_version = decoded
        user = await db.get(User, user_id, populate_existing=True)
        if user is None or not user.is_active or user.token_version != token_version:
            return None, WS_CLOSE_UNAUTHORIZED, "unauthorized"

        scope = (
            await db.execute(
                select(DramaCanvas.id, DramaCanvas.series_id, DramaCanvas.revision, DramaSeries.project_id)
                .join(DramaSeries, DramaSeries.id == DramaCanvas.series_id)
                .where(DramaCanvas.id == canvas_id)
            )
        ).one_or_none()
        if scope is None:
            return None, WS_CLOSE_NOT_FOUND, "not_found"
        _, series_id, revision, project_id = scope

        try:
            _, access, _ = await project_access.resolve_access(db, user.id, project_id, for_update=False)
        except AppError:
            return None, WS_CLOSE_NOT_FOUND, "not_found"

        # 决策 D2：仅作品 owner 与已接受邀请的协作者（editor/viewer）准入，非成员管理员返回 4404
        if access.role != "owner" and not access.is_collaborator:
            return None, WS_CLOSE_NOT_FOUND, "not_found"

        role = "owner" if access.role == "owner" else ("editor" if access.role == "editor" else "viewer")
        can_edit = bool(role == "owner" or (role == "editor" and access.can_edit_content))
        return (
            {
                "canvas_id": canvas_id,
                "series_id": series_id,
                "project_id": project_id,
                "revision": revision,
                "user_id": user.id,
                "username": user.username,
                "token_version": token_version,
                "role": role,
                "can_edit": can_edit,
                "authorization_version": access.authorization_version,
                "client_id": client_id,
            },
            0,
            "",
        )


async def _reverify_binding(
    sessionmaker: async_sessionmaker[AsyncSession],
    binding: CanvasMemberBinding,
) -> _VerifyStatus:
    """短生命周期只读会话核验当前连接的插件、账号、协作授权版本与画布存在性。"""
    async with sessionmaker() as db:
        try:
            await require_enabled(db, "drama")
        except AppError:
            return "plugin_disabled"

        user = await db.get(User, binding.user_id, populate_existing=True)
        if user is None or not user.is_active or user.token_version != binding.token_version:
            return "unauthorized"

        try:
            _, access, _ = await project_access.resolve_access(
                db, binding.user_id, binding.project_id, for_update=False
            )
        except AppError:
            return "revoked"

        if access.role != "owner" and not access.is_collaborator:
            return "revoked"

        current_role = "owner" if access.role == "owner" else ("editor" if access.role == "editor" else "viewer")
        current_can_edit = bool(current_role == "owner" or (current_role == "editor" and access.can_edit_content))

        if binding.can_edit and not current_can_edit and current_role == "viewer":
            return "downgraded"
        if current_role != binding.role or current_can_edit != binding.can_edit:
            return "revoked"
        if binding.role != "owner" and access.authorization_version != binding.authorization_version:
            return "revoked"

        exists = await db.scalar(
            select(DramaCanvas.id)
            .join(DramaSeries, DramaSeries.id == DramaCanvas.series_id)
            .where(DramaCanvas.id == binding.canvas_id, DramaSeries.project_id == binding.project_id)
        )
        if exists is None:
            return "canvas_deleted"
        return "ok"


async def _safe_close(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except Exception:  # noqa: BLE001
        pass


async def _safe_send_json(websocket: WebSocket, payload: dict[str, Any]) -> bool:
    try:
        await websocket.send_text(json.dumps(payload, ensure_ascii=False))
        return True
    except Exception:  # noqa: BLE001
        return False


@router.websocket("/canvases/{cid}/ws")
async def canvas_collab_websocket(
    websocket: WebSocket,
    cid: int,
    client_id: str | None = Query(default=None, max_length=64),
) -> None:
    settings: Settings = websocket.app.state.settings
    sessionmaker: async_sessionmaker[AsyncSession] = websocket.app.state.sessionmaker
    engine: TaskEngine = websocket.app.state.task_engine
    manager: CanvasCollabManager = websocket.app.state.canvas_collab

    token, from_cookie = _extract_ws_token(websocket)
    if not _is_origin_allowed(websocket, settings, from_cookie=from_cookie):
        await _safe_close(websocket, WS_CLOSE_POLICY_VIOLATION, "origin_not_allowed")
        return

    if cid <= 0 or cid > 2_147_483_647:
        await websocket.accept()
        await _safe_close(websocket, WS_CLOSE_NOT_FOUND, "not_found")
        return

    cleaned_client_id = sanitize_client_id(client_id)
    handshake, err_code, err_reason = await _authenticate_handshake(
        sessionmaker, settings, cid, token, cleaned_client_id
    )
    if handshake is None:
        await websocket.accept()
        await _safe_close(websocket, err_code, err_reason)
        return

    await websocket.accept()
    outbound: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=OUTBOUND_QUEUE_SIZE)
    stop_event = asyncio.Event()
    close_decision: list[tuple[int, str, dict[str, Any] | None]] = []
    reverify_lock = asyncio.Lock()

    async def _request_shutdown_close() -> None:
        if not close_decision:
            close_decision.append((1001, "server_shutdown", None))
        stop_event.set()

    record, members, locks = await manager.join(
        canvas_id=handshake["canvas_id"],
        project_id=handshake["project_id"],
        user_id=handshake["user_id"],
        username=handshake["username"],
        role=handshake["role"],
        can_edit=handshake["can_edit"],
        client_id=handshake["client_id"],
        queue=outbound,
        close_now=_request_shutdown_close,
    )
    binding = CanvasMemberBinding(
        connection_id=record.connection_id,
        client_id=record.client_id,
        canvas_id=record.canvas_id,
        series_id=handshake["series_id"],
        project_id=record.project_id,
        user_id=record.user_id,
        username=record.username,
        token_version=handshake["token_version"],
        role=record.role,
        can_edit=record.can_edit,
        authorization_version=handshake["authorization_version"],
        color_index=record.color_index,
    )

    welcome_ok = await _safe_send_json(
        websocket,
        {
            "type": "welcome",
            "connection_id": binding.connection_id,
            "canvas_id": binding.canvas_id,
            "revision": handshake["revision"],
            "role": binding.role,
            "can_edit": binding.can_edit,
            "color_index": binding.color_index,
            "members": members,
            "locks": locks,
        },
    )
    if not welcome_ok:
        await manager.leave(binding.connection_id)
        return

    async def _enforce_binding(*, allow_canvas_deleted: bool = False) -> _VerifyStatus:
        """核验绑定；失效时记录关闭原因、置 stop_event 并返回状态。"""
        if stop_event.is_set():
            return "revoked"
        async with reverify_lock:
            if stop_event.is_set():
                return "revoked"
            status = await _reverify_binding(sessionmaker, binding)
            if status == "ok":
                return "ok"
            if status == "canvas_deleted":
                close_decision.append((WS_CLOSE_NOT_FOUND, "canvas_deleted", None))
                if not allow_canvas_deleted:
                    stop_event.set()
                return "canvas_deleted"
            if status == "downgraded":
                close_decision.append(
                    (
                        WS_CLOSE_FORBIDDEN,
                        "role_downgraded",
                        {
                            "type": "permission_changed",
                            "reason": "role_downgraded",
                            "role": "viewer",
                            "can_edit": False,
                        },
                    )
                )
            elif status == "plugin_disabled":
                close_decision.append((WS_CLOSE_FORBIDDEN, "plugin_disabled", None))
            elif status == "unauthorized":
                close_decision.append((WS_CLOSE_UNAUTHORIZED, "unauthorized", None))
            else:
                close_decision.append((WS_CLOSE_NOT_FOUND, "access_revoked", None))
            stop_event.set()
            return status

    peer_watch_cm = (
        engine.peer_wakes.watch_member(binding.project_id, binding.user_id)
        if binding.role != "owner"
        else nullcontext(None)
    )

    with peer_watch_cm as peer_wake_event, manager.watch_member(binding.project_id, binding.user_id) as bus_wake_event:

        async def _guard_loop() -> None:
            while not stop_event.is_set():
                stop_wait = asyncio.create_task(stop_event.wait())
                bus_wait = asyncio.create_task(bus_wake_event.wait())
                waiters = [stop_wait, bus_wait]
                peer_wait: asyncio.Task[bool] | None = None
                if peer_wake_event is not None:
                    peer_wait = asyncio.create_task(peer_wake_event.wait())
                    waiters.append(peer_wait)
                try:
                    done, pending = await asyncio.wait(
                        waiters,
                        timeout=RECHECK_INTERVAL_SECONDS,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)
                    if stop_wait in done or stop_event.is_set():
                        return
                    if bus_wake_event.is_set():
                        bus_wake_event.clear()
                    if peer_wake_event is not None and peer_wake_event.is_set():
                        peer_wake_event.clear()
                    if await _enforce_binding() != "ok":
                        return
                except asyncio.CancelledError:
                    for task in waiters:
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(*waiters, return_exceptions=True)
                    return

        async def _sender_loop() -> None:
            while not stop_event.is_set():
                get_task = asyncio.create_task(outbound.get())
                stop_task = asyncio.create_task(stop_event.wait())
                try:
                    done, pending = await asyncio.wait(
                        (get_task, stop_task),
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)
                    if stop_task in done or stop_event.is_set():
                        return
                    payload = get_task.result()
                except asyncio.CancelledError:
                    for task in (get_task, stop_task):
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(get_task, stop_task, return_exceptions=True)
                    return

                ev_type = payload.get("type")
                is_delete_notice = ev_type == "canvas_changed" and payload.get("reason") == "deleted"
                # 零泄露门禁：协作者下发权威内容变更帧前，或待复验标志已触发时，必须核验最新权限
                needs_check = (
                    (binding.role != "owner" and ev_type in _CONTENT_EVENT_TYPES)
                    or bus_wake_event.is_set()
                    or (peer_wake_event is not None and peer_wake_event.is_set())
                )
                if needs_check:
                    verify_status = await _enforce_binding(allow_canvas_deleted=is_delete_notice)
                    if verify_status == "canvas_deleted" and is_delete_notice:
                        await _safe_send_json(websocket, payload)
                        stop_event.set()
                        return
                    if verify_status != "ok":
                        return

                if not await _safe_send_json(websocket, payload):
                    stop_event.set()
                    return
                if is_delete_notice:
                    close_decision.append((WS_CLOSE_NOT_FOUND, "canvas_deleted", None))
                    stop_event.set()
                    return

        async def _receiver_loop() -> None:
            while not stop_event.is_set():
                recv_task = asyncio.create_task(websocket.receive_text())
                stop_task = asyncio.create_task(stop_event.wait())
                try:
                    done, pending = await asyncio.wait(
                        (recv_task, stop_task),
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)
                    if stop_task in done or stop_event.is_set():
                        return
                    raw_text = recv_task.result()
                except WebSocketDisconnect:
                    stop_event.set()
                    return
                except asyncio.CancelledError:
                    for task in (recv_task, stop_task):
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(recv_task, stop_task, return_exceptions=True)
                    return
                except Exception:  # noqa: BLE001
                    stop_event.set()
                    return

                if len(raw_text.encode("utf-8")) > MAX_WS_FRAME_BYTES:
                    await _safe_send_json(
                        websocket,
                        {"type": "error", "code": "frame_too_large", "detail": "协同消息体积超过上限"},
                    )
                    continue
                try:
                    msg = json.loads(raw_text)
                except json.JSONDecodeError:
                    await _safe_send_json(
                        websocket,
                        {"type": "error", "code": "invalid_json", "detail": "协同消息格式无效"},
                    )
                    continue
                if not isinstance(msg, dict) or not isinstance(msg.get("type"), str):
                    await _safe_send_json(
                        websocket,
                        {"type": "error", "code": "invalid_message", "detail": "协同消息缺少有效类型"},
                    )
                    continue

                msg_type = msg["type"]
                if msg_type == "ping":
                    await _safe_send_json(websocket, {"type": "pong", "ts": int(time.time() * 1000)})
                    continue

                # 决策 D2：查看者严格仅接收只读广播，拒绝除 ping 外的一切上行帧
                if not binding.can_edit:
                    await _safe_send_json(
                        websocket,
                        {
                            "type": "error",
                            "code": "project_readonly",
                            "detail": "只读查看者不能发送编辑或光标状态",
                        },
                    )
                    continue

                if bus_wake_event.is_set() or (peer_wake_event is not None and peer_wake_event.is_set()):
                    if await _enforce_binding() != "ok":
                        return

                if msg_type == "cursor":
                    x = msg.get("x")
                    y = msg.get("y")
                    if x is None and y is None:
                        await manager.broadcast_cursor(binding.connection_id, None, None)
                    elif is_valid_coord(x) and is_valid_coord(y):
                        await manager.broadcast_cursor(binding.connection_id, float(x), float(y))
                    else:
                        await _safe_send_json(
                            websocket,
                            {"type": "error", "code": "invalid_cursor", "detail": "光标坐标必须为有效数字"},
                        )
                elif msg_type == "drag_preview":
                    nodes = sanitize_drag_items(msg.get("nodes"))
                    groups = sanitize_drag_items(msg.get("groups"))
                    if nodes is None or groups is None:
                        await _safe_send_json(
                            websocket,
                            {"type": "error", "code": "invalid_drag_preview", "detail": "拖拽预览载荷无效"},
                        )
                    else:
                        await manager.broadcast_drag_preview(binding.connection_id, nodes, groups)
                elif msg_type == "node_focus":
                    node_id = msg.get("node_id")
                    field = msg.get("field")
                    if node_id is not None and (not isinstance(node_id, str) or not 1 <= len(node_id) <= 64):
                        await _safe_send_json(
                            websocket,
                            {"type": "error", "code": "invalid_node_focus", "detail": "焦点节点标识无效"},
                        )
                        continue
                    if field is not None and (not isinstance(field, str) or len(field) > 32):
                        field = None
                    await manager.update_node_focus(binding.connection_id, node_id, field)
                else:
                    await _safe_send_json(
                        websocket,
                        {"type": "error", "code": "unsupported_message", "detail": "不支持的协同消息类型"},
                    )

        guard_task = asyncio.create_task(_guard_loop(), name=f"canvas-ws-guard-{binding.connection_id[:8]}")
        sender_task = asyncio.create_task(_sender_loop(), name=f"canvas-ws-send-{binding.connection_id[:8]}")
        receiver_task = asyncio.create_task(_receiver_loop(), name=f"canvas-ws-recv-{binding.connection_id[:8]}")
        try:
            await asyncio.gather(guard_task, sender_task, receiver_task)
        finally:
            for task in (guard_task, sender_task, receiver_task):
                if not task.done():
                    task.cancel()
            await asyncio.gather(guard_task, sender_task, receiver_task, return_exceptions=True)

    # 先从房间移除在线态、光标与软锁，再发送降级控制帧并关闭套接字
    await manager.leave(binding.connection_id)
    if close_decision:
        code, reason, control_frame = close_decision[0]
        if control_frame is not None:
            await _safe_send_json(websocket, control_frame)
        await _safe_close(websocket, code, reason)

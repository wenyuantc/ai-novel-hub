"""短剧画布多人实时协同管理器、席位软锁聚合与 SQLAlchemy 提交后广播发件箱。"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.plugins.drama.canvas_models import DramaCanvas
from app.plugins.drama.services.canvas_collab_bus import (
    PRESENCE_STALE_SECONDS,
    CanvasRoomBus,
    CollabRole,
    InMemoryCanvasRoomBus,
    PresenceRecord,
    RedisCanvasRoomBus,
)

logger = logging.getLogger(__name__)

NUM_COLLAB_SEATS = 8
MAX_WS_FRAME_BYTES = 256 * 1024
MAX_COORD_ABS = 1_000_000.0
MAX_DIM_VALUE = 20_000.0
MAX_DRAG_PREVIEW_ITEMS = 200
MIN_EPHEMERAL_INTERVAL_SECONDS = 0.02
PRESENCE_REFRESH_INTERVAL_SECONDS = 10.0

_ROLE_PRIORITY: dict[CollabRole, int] = {"owner": 0, "editor": 1, "viewer": 2}
_OUTBOX_KEY = "_canvas_collab_outbox"
_SESSION_HOOKS_INSTALLED = False


@dataclass(frozen=True, slots=True)
class CanvasMemberBinding:
    connection_id: str
    client_id: str | None
    canvas_id: int
    series_id: int
    project_id: int
    user_id: int
    username: str
    token_version: int
    role: CollabRole
    can_edit: bool
    authorization_version: str | None
    color_index: int


def is_valid_coord(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
        and abs(float(value)) <= MAX_COORD_ABS
    )


def is_valid_dim(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
        and 0.0 < float(value) <= MAX_DIM_VALUE
    )


def sanitize_client_id(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 64 or any(ord(c) < 32 or c.isspace() for c in cleaned):
        return None
    return cleaned


def sanitize_drag_items(raw: Any) -> list[dict[str, Any]] | None:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_DRAG_PREVIEW_ITEMS:
        return None
    cleaned: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            return None
        item_id = item.get("id")
        if not isinstance(item_id, str) or not 1 <= len(item_id) <= 64:
            return None
        x = item.get("x")
        y = item.get("y")
        if not is_valid_coord(x) or not is_valid_coord(y):
            return None
        entry: dict[str, Any] = {
            "id": item_id,
            "x": round(float(x), 2),
            "y": round(float(y), 2),
        }
        if "width" in item and item["width"] is not None:
            if not is_valid_dim(item["width"]):
                return None
            entry["width"] = round(float(item["width"]), 2)
        if "height" in item and item["height"] is not None:
            if not is_valid_dim(item["height"]):
                return None
            entry["height"] = round(float(item["height"]), 2)
        cleaned.append(entry)
    return cleaned


def aggregate_room_state(
    records: list[PresenceRecord],
    *,
    now: float | None = None,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """按 user_id 聚合去重在线成员，并提取活跃编辑者软锁映射。"""
    ts = time.time() if now is None else now
    active = [rec for rec in records if ts - rec.updated_at <= PRESENCE_STALE_SECONDS]
    by_user: dict[int, dict[str, Any]] = {}
    locks: dict[str, list[dict[str, Any]]] = {}

    for rec in active:
        existing = by_user.get(rec.user_id)
        if existing is None:
            by_user[rec.user_id] = {
                "user_id": rec.user_id,
                "username": rec.username,
                "role": rec.role,
                "can_edit": rec.can_edit,
                "color_index": rec.color_index,
                "focus_node_id": rec.focus_node_id if rec.can_edit else None,
                "connection_count": 1,
            }
        else:
            existing["connection_count"] += 1
            if _ROLE_PRIORITY[rec.role] < _ROLE_PRIORITY[existing["role"]]:
                existing["role"] = rec.role
                existing["can_edit"] = rec.can_edit
            elif rec.can_edit:
                existing["can_edit"] = True
            if rec.can_edit and rec.focus_node_id and not existing["focus_node_id"]:
                existing["focus_node_id"] = rec.focus_node_id

        if rec.can_edit and rec.focus_node_id:
            locks.setdefault(rec.focus_node_id, []).append(
                {
                    "connection_id": rec.connection_id,
                    "user_id": rec.user_id,
                    "username": rec.username,
                    "color_index": rec.color_index,
                    "field": rec.focus_field,
                }
            )

    members = sorted(
        by_user.values(),
        key=lambda m: (_ROLE_PRIORITY[m["role"]], m["user_id"]),
    )
    for node_locks in locks.values():
        node_locks.sort(key=lambda item: (item["user_id"], item["connection_id"]))
    return members, locks


def choose_seat_color(user_id: int, existing: list[PresenceRecord]) -> int:
    """为同一用户保持稳定席位色；同房间不同用户优先避开已占用色槽。"""
    for rec in existing:
        if rec.user_id == user_id:
            return rec.color_index % NUM_COLLAB_SEATS
    used = {rec.color_index % NUM_COLLAB_SEATS for rec in existing}
    preferred = user_id % NUM_COLLAB_SEATS
    if preferred not in used:
        return preferred
    for offset in range(1, NUM_COLLAB_SEATS):
        candidate = (preferred + offset) % NUM_COLLAB_SEATS
        if candidate not in used:
            return candidate
    return preferred


def _on_after_commit(session: Session) -> None:
    events = session.info.pop(_OUTBOX_KEY, None)
    manager: CanvasCollabManager | None = session.info.get("canvas_collab")
    if not events or manager is None:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    loop.create_task(manager.publish_committed_events(events), name="canvas-collab-outbox")


def _on_after_rollback(session: Session, *_args: Any) -> None:
    session.info.pop(_OUTBOX_KEY, None)


def install_session_outbox_hooks() -> None:
    """幂等注册 SQLAlchemy Session 提交后发件箱钩子：仅真实提交后发布广播，回滚自动丢弃。"""
    global _SESSION_HOOKS_INSTALLED
    if _SESSION_HOOKS_INSTALLED:
        return
    event.listen(Session, "after_commit", _on_after_commit)
    event.listen(Session, "after_rollback", _on_after_rollback)
    event.listen(Session, "after_soft_rollback", _on_after_rollback)
    _SESSION_HOOKS_INSTALLED = True


def queue_canvas_broadcast(db: AsyncSession, event_payload: dict[str, Any]) -> None:
    """将画布权威变更事件排入当前事务发件箱，等待 db.commit() 真正成功后发出。"""
    info = db.sync_session.info
    if info.get("canvas_collab") is None:
        return
    info.setdefault(_OUTBOX_KEY, []).append(event_payload)


def queue_ops_committed(
    db: AsyncSession,
    *,
    canvas_id: int,
    project_id: int,
    from_revision: int,
    revision: int,
    actor_id: int,
    actor_name: str,
    client_id: str | None,
    ops: list[dict[str, Any]],
    stale_map: dict[str, tuple[bool, str]] | None = None,
) -> None:
    payload: dict[str, Any] = {
        "type": "ops_committed",
        "canvas_id": canvas_id,
        "project_id": project_id,
        "from_revision": from_revision,
        "revision": revision,
        "actor_id": actor_id,
        "actor_name": actor_name,
        "client_id": client_id,
        "ops": ops,
        "stale_map": (
            {nid: [bool(is_stale), str(reason)] for nid, (is_stale, reason) in stale_map.items()}
            if stale_map is not None
            else None
        ),
    }
    queue_canvas_broadcast(db, payload)


def queue_canvas_changed(
    db: AsyncSession,
    *,
    canvas_id: int,
    project_id: int,
    revision: int,
    reason: str,
    actor_id: int | None = None,
    client_id: str | None = None,
    node_ids: list[str] | tuple[str, ...] = (),
    name: str | None = None,
    task: dict[str, Any] | None = None,
) -> None:
    payload: dict[str, Any] = {
        "type": "canvas_changed",
        "canvas_id": canvas_id,
        "project_id": project_id,
        "revision": revision,
        "reason": reason,
        "actor_id": actor_id,
        "client_id": client_id,
        "node_ids": list(node_ids),
    }
    if name is not None:
        payload["name"] = name
    if task is not None:
        payload["task"] = task
    queue_canvas_broadcast(db, payload)


async def queue_canvas_task_event(
    db: AsyncSession,
    task: Any,
    *,
    status: str,
    node_ids: list[str] | tuple[str, ...] = (),
) -> None:
    """后台画布任务受理或终态落库时，向同房间广播脱敏任务状态变更。"""
    if db.sync_session.info.get("canvas_collab") is None:
        return
    payload = task.input if isinstance(getattr(task, "input", None), dict) else {}
    req = payload.get("request") if isinstance(payload.get("request"), dict) else {}
    canvas_id = req.get("canvas_id") or payload.get("canvas_id")
    project_id = getattr(task, "project_id", None) or req.get("project_id")
    if not isinstance(canvas_id, int) or not isinstance(project_id, int):
        return
    revision = await db.scalar(select(DramaCanvas.revision).where(DramaCanvas.id == canvas_id))
    if revision is None:
        return
    resolved_nodes = list(node_ids)
    if not resolved_nodes:
        for key in ("target_node_id", "node_id"):
            val = payload.get(key) or req.get(key)
            if isinstance(val, str) and val and val not in resolved_nodes:
                resolved_nodes.append(val)
    queue_canvas_changed(
        db,
        canvas_id=canvas_id,
        project_id=project_id,
        revision=int(revision),
        reason="task",
        actor_id=getattr(task, "user_id", None),
        node_ids=resolved_nodes,
        task={
            "id": getattr(task, "id", None),
            "kind": getattr(task, "kind", ""),
            "status": status,
        },
    )


class _LocalConnection:
    __slots__ = ("record", "queue", "close_now", "last_ephemeral_at")

    def __init__(
        self,
        record: PresenceRecord,
        queue: asyncio.Queue[dict[str, Any]],
        close_now: Callable[[], Awaitable[None]],
    ) -> None:
        self.record = record
        self.queue = queue
        self.close_now = close_now
        self.last_ephemeral_at = 0.0


class CanvasCollabManager:
    """短剧无限画布实时协同房间管理器。"""

    def __init__(self, settings: Settings | None = None, *, bus: CanvasRoomBus | None = None) -> None:
        if bus is not None:
            self.bus: CanvasRoomBus = bus
        elif settings is not None and settings.redis_url:
            self.bus = RedisCanvasRoomBus(settings.redis_url)
        else:
            self.bus = InMemoryCanvasRoomBus()
        self._started = False
        self._connections: dict[str, _LocalConnection] = {}
        self._room_conns: dict[int, set[str]] = {}
        self._room_handlers: dict[int, Callable[[dict[str, Any]], Awaitable[None]]] = {}
        self._member_waiters: dict[tuple[int, int], set[asyncio.Event]] = {}
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._refresh_task: asyncio.Task[None] | None = None
        self._closing = asyncio.Event()

    async def start(self) -> None:
        if self._started:
            return
        self._closing.clear()
        await self.bus.subscribe_control(self._on_control_message)
        await self.bus.start()
        self._refresh_task = asyncio.create_task(self._presence_refresh_loop(), name="canvas-collab-presence-refresh")
        self._started = True

    async def stop(self) -> None:
        if not self._started:
            return
        self._closing.set()
        if self._refresh_task is not None:
            self._refresh_task.cancel()
            await asyncio.gather(self._refresh_task, return_exceptions=True)
            self._refresh_task = None
        # 先通知全部本机连接关闭
        closers = [conn.close_now() for conn in list(self._connections.values())]
        if closers:
            await asyncio.gather(*closers, return_exceptions=True)
        self._connections.clear()
        self._room_conns.clear()
        self._room_handlers.clear()
        for task in list(self._bg_tasks):
            task.cancel()
        if self._bg_tasks:
            await asyncio.gather(*list(self._bg_tasks), return_exceptions=True)
            self._bg_tasks.clear()
        await self.bus.stop()
        self._started = False

    def _spawn(self, coro: Awaitable[Any], *, name: str) -> None:
        try:
            task = asyncio.create_task(coro, name=name)
        except RuntimeError:
            return
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def _presence_refresh_loop(self) -> None:
        while not self._closing.is_set():
            try:
                await asyncio.wait_for(self._closing.wait(), timeout=PRESENCE_REFRESH_INTERVAL_SECONDS)
                return
            except TimeoutError:
                pass
            now = time.time()
            for conn in list(self._connections.values()):
                conn.record.updated_at = now
                try:
                    await self.bus.set_presence(conn.record)
                except Exception as exc:  # noqa: BLE001
                    logger.debug("刷新画布在线心跳失败 error_type=%s", type(exc).__name__)

    async def _on_control_message(self, payload: dict[str, Any]) -> None:
        kind = payload.get("kind")
        if kind == "member_recheck":
            pid = payload.get("project_id")
            uid = payload.get("user_id")
            if isinstance(pid, int) and isinstance(uid, int):
                self._signal_local_member_waiters(pid, uid)
        elif kind == "member_recheck_all":
            self._signal_all_local_waiters()

    def _signal_local_member_waiters(self, project_id: int, user_id: int) -> None:
        for waiter in tuple(self._member_waiters.get((project_id, user_id), ())):
            waiter.set()

    def _signal_all_local_waiters(self) -> None:
        for waiters in tuple(self._member_waiters.values()):
            for waiter in tuple(waiters):
                waiter.set()

    @contextmanager
    def watch_member(self, project_id: int, user_id: int) -> Iterator[asyncio.Event]:
        key = (project_id, user_id)
        changed = asyncio.Event()
        bucket = self._member_waiters.setdefault(key, set())
        bucket.add(changed)
        try:
            yield changed
        finally:
            bucket.discard(changed)
            if not bucket:
                self._member_waiters.pop(key, None)

    def notify_member_change(self, project_id: int, user_id: int) -> None:
        """立即唤醒本机并经总线通知对端实例复验成员权限。"""
        self._signal_local_member_waiters(project_id, user_id)
        if self._started:
            self._spawn(
                self.bus.publish_member_recheck(project_id, user_id),
                name=f"canvas-collab-recheck-{project_id}-{user_id}",
            )

    def notify_all_members_change(self) -> None:
        self._signal_all_local_waiters()

    async def join(
        self,
        *,
        canvas_id: int,
        project_id: int,
        user_id: int,
        username: str,
        role: CollabRole,
        can_edit: bool,
        client_id: str | None,
        queue: asyncio.Queue[dict[str, Any]],
        close_now: Callable[[], Awaitable[None]],
    ) -> tuple[PresenceRecord, list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
        if not self._started:
            await self.start()
        existing = await self.bus.list_presence(canvas_id)
        color_index = choose_seat_color(user_id, existing)
        connection_id = uuid4().hex
        record = PresenceRecord(
            connection_id=connection_id,
            client_id=client_id,
            canvas_id=canvas_id,
            project_id=project_id,
            user_id=user_id,
            username=username,
            role=role,
            can_edit=can_edit,
            color_index=color_index,
            updated_at=time.time(),
        )
        local_conn = _LocalConnection(record, queue, close_now)
        self._connections[connection_id] = local_conn

        room_set = self._room_conns.setdefault(canvas_id, set())
        first_local = len(room_set) == 0
        room_set.add(connection_id)
        if first_local:
            async def _on_room_event(envelope: dict[str, Any], cid: int = canvas_id) -> None:
                await self._dispatch_local_room(cid, envelope)

            self._room_handlers[canvas_id] = _on_room_event
            await self.bus.subscribe_room(canvas_id, _on_room_event)

        await self.bus.set_presence(record)
        all_records = await self.bus.list_presence(canvas_id)
        members, locks = aggregate_room_state(all_records)
        await self.bus.publish_room(
            canvas_id,
            {
                "event": {"type": "presence_sync", "members": members, "locks": locks},
                "exclude_connection_id": connection_id,
            },
        )
        return record, members, locks

    async def leave(self, connection_id: str) -> None:
        conn = self._connections.pop(connection_id, None)
        if conn is None:
            return
        canvas_id = conn.record.canvas_id
        room_set = self._room_conns.get(canvas_id)
        if room_set is not None:
            room_set.discard(connection_id)
            if not room_set:
                self._room_conns.pop(canvas_id, None)
                handler = self._room_handlers.pop(canvas_id, None)
                if handler is not None:
                    await self.bus.unsubscribe_room(canvas_id, handler)

        await self.bus.remove_presence(canvas_id, connection_id)
        all_records = await self.bus.list_presence(canvas_id)
        members, locks = aggregate_room_state(all_records)
        if conn.record.can_edit:
            await self.bus.publish_room(
                canvas_id,
                {
                    "event": {
                        "type": "cursor_moved",
                        "connection_id": connection_id,
                        "user_id": conn.record.user_id,
                        "username": conn.record.username,
                        "color_index": conn.record.color_index,
                        "x": None,
                        "y": None,
                    },
                    "exclude_connection_id": connection_id,
                },
            )
            await self.bus.publish_room(
                canvas_id,
                {
                    "event": {
                        "type": "drag_preview",
                        "connection_id": connection_id,
                        "user_id": conn.record.user_id,
                        "username": conn.record.username,
                        "color_index": conn.record.color_index,
                        "nodes": [],
                        "groups": [],
                    },
                    "exclude_connection_id": connection_id,
                },
            )
        await self.bus.publish_room(
            canvas_id,
            {
                "event": {"type": "presence_sync", "members": members, "locks": locks},
                "exclude_connection_id": connection_id,
            },
        )

    def allow_ephemeral(self, connection_id: str, *, force: bool = False) -> bool:
        conn = self._connections.get(connection_id)
        if conn is None:
            return False
        now = time.monotonic()
        if not force and (now - conn.last_ephemeral_at) < MIN_EPHEMERAL_INTERVAL_SECONDS:
            return False
        conn.last_ephemeral_at = now
        return True

    async def broadcast_cursor(self, connection_id: str, x: float | None, y: float | None) -> None:
        conn = self._connections.get(connection_id)
        if conn is None or not conn.record.can_edit:
            return
        force = x is None or y is None
        if not self.allow_ephemeral(connection_id, force=force):
            return
        await self.bus.publish_room(
            conn.record.canvas_id,
            {
                "event": {
                    "type": "cursor_moved",
                    "connection_id": connection_id,
                    "user_id": conn.record.user_id,
                    "username": conn.record.username,
                    "color_index": conn.record.color_index,
                    "x": round(x, 2) if x is not None else None,
                    "y": round(y, 2) if y is not None else None,
                },
                "exclude_connection_id": connection_id,
            },
        )

    async def broadcast_drag_preview(
        self,
        connection_id: str,
        nodes: list[dict[str, Any]],
        groups: list[dict[str, Any]],
    ) -> None:
        conn = self._connections.get(connection_id)
        if conn is None or not conn.record.can_edit:
            return
        force = len(nodes) == 0 and len(groups) == 0
        if not self.allow_ephemeral(connection_id, force=force):
            return
        await self.bus.publish_room(
            conn.record.canvas_id,
            {
                "event": {
                    "type": "drag_preview",
                    "connection_id": connection_id,
                    "user_id": conn.record.user_id,
                    "username": conn.record.username,
                    "color_index": conn.record.color_index,
                    "nodes": nodes,
                    "groups": groups,
                },
                "exclude_connection_id": connection_id,
            },
        )

    async def update_node_focus(
        self,
        connection_id: str,
        node_id: str | None,
        field: str | None = None,
    ) -> None:
        conn = self._connections.get(connection_id)
        if conn is None or not conn.record.can_edit:
            return
        if conn.record.focus_node_id == node_id and conn.record.focus_field == field:
            conn.record.updated_at = time.time()
            await self.bus.set_presence(conn.record)
            return
        conn.record.focus_node_id = node_id
        conn.record.focus_field = field if node_id is not None else None
        conn.record.updated_at = time.time()
        await self.bus.set_presence(conn.record)
        all_records = await self.bus.list_presence(conn.record.canvas_id)
        members, locks = aggregate_room_state(all_records)
        await self.bus.publish_room(
            conn.record.canvas_id,
            {
                "event": {"type": "presence_sync", "members": members, "locks": locks},
                "exclude_connection_id": None,
            },
        )

    async def publish_committed_events(self, events: list[dict[str, Any]]) -> None:
        if not self._started and not isinstance(self.bus, InMemoryCanvasRoomBus):
            await self.start()
        for item in events:
            canvas_id = item.get("canvas_id")
            if not isinstance(canvas_id, int):
                continue
            try:
                await self.bus.publish_room(
                    canvas_id,
                    {"event": item, "exclude_connection_id": None},
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("广播画布提交事件失败 error_type=%s", type(exc).__name__)

    async def _dispatch_local_room(self, canvas_id: int, envelope: dict[str, Any]) -> None:
        event_payload = envelope.get("event")
        if not isinstance(event_payload, dict):
            return
        exclude_conn = envelope.get("exclude_connection_id")
        conn_ids = tuple(self._room_conns.get(canvas_id, ()))
        for cid in conn_ids:
            if exclude_conn is not None and cid == exclude_conn:
                continue
            conn = self._connections.get(cid)
            if conn is None:
                continue
            try:
                conn.queue.put_nowait(event_payload)
            except asyncio.QueueFull:
                # 队列满时仅丢弃瞬态光标/拖拽帧，不丢弃权威增量帧
                if event_payload.get("type") in ("cursor_moved", "drag_preview"):
                    continue
                try:
                    conn.queue.get_nowait()
                    conn.queue.put_nowait(event_payload)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

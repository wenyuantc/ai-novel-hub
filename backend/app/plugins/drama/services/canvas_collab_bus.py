"""短剧画布实时协同房间广播总线：单实例进程内内存广播 + 多实例可选 Redis Pub/Sub。"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from typing import Any, Literal, Protocol
from uuid import uuid4

logger = logging.getLogger(__name__)

PRESENCE_STALE_SECONDS = 30.0
PRESENCE_HASH_TTL_SECONDS = 90
CONTROL_CHANNEL = "ainovel:drama:collab_control"
ROOM_CHANNEL_PREFIX = "ainovel:drama:canvas:"
PRESENCE_KEY_SUFFIX = ":presence"

CollabRole = Literal["owner", "editor", "viewer"]
RoomSubscriber = Callable[[dict[str, Any]], Awaitable[None]]
ControlSubscriber = Callable[[dict[str, Any]], Awaitable[None]]


def room_channel(canvas_id: int) -> str:
    return f"{ROOM_CHANNEL_PREFIX}{canvas_id}"


def presence_hash_key(canvas_id: int) -> str:
    return f"{ROOM_CHANNEL_PREFIX}{canvas_id}{PRESENCE_KEY_SUFFIX}"


@dataclass(slots=True)
class PresenceRecord:
    connection_id: str
    client_id: str | None
    canvas_id: int
    project_id: int
    user_id: int
    username: str
    role: CollabRole
    can_edit: bool
    color_index: int
    focus_node_id: str | None = None
    focus_field: str | None = None
    updated_at: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> PresenceRecord | None:
        try:
            role = raw["role"]
            if role not in ("owner", "editor", "viewer"):
                return None
            return cls(
                connection_id=str(raw["connection_id"]),
                client_id=str(raw["client_id"]) if raw.get("client_id") is not None else None,
                canvas_id=int(raw["canvas_id"]),
                project_id=int(raw["project_id"]),
                user_id=int(raw["user_id"]),
                username=str(raw["username"]),
                role=role,
                can_edit=bool(raw["can_edit"]),
                color_index=int(raw["color_index"]),
                focus_node_id=str(raw["focus_node_id"]) if raw.get("focus_node_id") is not None else None,
                focus_field=str(raw["focus_field"]) if raw.get("focus_field") is not None else None,
                updated_at=float(raw["updated_at"]),
            )
        except (KeyError, TypeError, ValueError):
            return None


class CanvasRoomBus(Protocol):
    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    async def subscribe_control(self, callback: ControlSubscriber) -> None: ...
    async def subscribe_room(self, canvas_id: int, callback: RoomSubscriber) -> None: ...
    async def unsubscribe_room(self, canvas_id: int, callback: RoomSubscriber) -> None: ...
    async def set_presence(self, record: PresenceRecord) -> None: ...
    async def remove_presence(self, canvas_id: int, connection_id: str) -> None: ...
    async def list_presence(self, canvas_id: int, *, now: float | None = None) -> list[PresenceRecord]: ...
    async def publish_room(self, canvas_id: int, envelope: dict[str, Any]) -> None: ...
    async def publish_member_recheck(self, project_id: int, user_id: int) -> None: ...


class InMemoryCanvasRoomBus:
    """默认单实例进程内房间广播总线，零外部依赖。"""

    def __init__(self) -> None:
        self._presence: dict[int, dict[str, PresenceRecord]] = {}
        self._room_subs: dict[int, set[RoomSubscriber]] = {}
        self._control_subs: set[ControlSubscriber] = set()

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        self._presence.clear()
        self._room_subs.clear()
        self._control_subs.clear()

    async def subscribe_control(self, callback: ControlSubscriber) -> None:
        self._control_subs.add(callback)

    async def subscribe_room(self, canvas_id: int, callback: RoomSubscriber) -> None:
        self._room_subs.setdefault(canvas_id, set()).add(callback)

    async def unsubscribe_room(self, canvas_id: int, callback: RoomSubscriber) -> None:
        subs = self._room_subs.get(canvas_id)
        if not subs:
            return
        subs.discard(callback)
        if not subs:
            self._room_subs.pop(canvas_id, None)

    async def set_presence(self, record: PresenceRecord) -> None:
        self._presence.setdefault(record.canvas_id, {})[record.connection_id] = record

    async def remove_presence(self, canvas_id: int, connection_id: str) -> None:
        room = self._presence.get(canvas_id)
        if not room:
            return
        room.pop(connection_id, None)
        if not room:
            self._presence.pop(canvas_id, None)

    async def list_presence(self, canvas_id: int, *, now: float | None = None) -> list[PresenceRecord]:
        room = self._presence.get(canvas_id)
        if not room:
            return []
        ts = time.time() if now is None else now
        stale_ids = [cid for cid, rec in room.items() if ts - rec.updated_at > PRESENCE_STALE_SECONDS]
        for cid in stale_ids:
            room.pop(cid, None)
        if not room:
            self._presence.pop(canvas_id, None)
            return []
        return list(room.values())

    async def publish_room(self, canvas_id: int, envelope: dict[str, Any]) -> None:
        callbacks = tuple(self._room_subs.get(canvas_id, ()))
        if not callbacks:
            return
        results = await asyncio.gather(*(cb(envelope) for cb in callbacks), return_exceptions=True)
        for res in results:
            if isinstance(res, Exception):
                logger.warning("画布内存总线投递异常 error_type=%s", type(res).__name__)

    async def publish_member_recheck(self, project_id: int, user_id: int) -> None:
        payload = {"kind": "member_recheck", "project_id": project_id, "user_id": user_id}
        callbacks = tuple(self._control_subs)
        if not callbacks:
            return
        results = await asyncio.gather(*(cb(payload) for cb in callbacks), return_exceptions=True)
        for res in results:
            if isinstance(res, Exception):
                logger.warning("画布控制通道投递异常 error_type=%s", type(res).__name__)


def _default_redis_factory(redis_url: str) -> Any:
    import redis.asyncio as redis_async

    return redis_async.from_url(redis_url, decode_responses=True)


class RedisCanvasRoomBus:
    """多进程 / 多实例 Redis Pub/Sub + Presence Hash TTL 房间同步总线。"""

    def __init__(
        self,
        redis_url: str,
        *,
        client_factory: Callable[[str], Any] | None = None,
        instance_id: str | None = None,
    ) -> None:
        self._redis_url = redis_url
        self._client_factory = client_factory or _default_redis_factory
        self.instance_id = instance_id or uuid4().hex
        self._client: Any | None = None
        self._pubsub: Any | None = None
        self._listener: asyncio.Task[None] | None = None
        self._closing = asyncio.Event()
        self._room_subs: dict[int, set[RoomSubscriber]] = {}
        self._control_subs: set[ControlSubscriber] = set()
        self._local_presence: dict[tuple[int, str], PresenceRecord] = {}
        self._sub_lock = asyncio.Lock()
        self._started = False

    async def start(self) -> None:
        if self._started:
            return
        self._closing.clear()
        self._client = self._client_factory(self._redis_url)
        self._pubsub = self._client.pubsub()
        await self._pubsub.subscribe(CONTROL_CHANNEL)
        for canvas_id in list(self._room_subs):
            await self._pubsub.subscribe(room_channel(canvas_id))
        self._listener = asyncio.create_task(self._listen_loop(), name=f"canvas-redis-bus-{self.instance_id[:8]}")
        self._started = True

    async def stop(self) -> None:
        if not self._started:
            return
        self._closing.set()
        if self._listener is not None:
            self._listener.cancel()
            await asyncio.gather(self._listener, return_exceptions=True)
            self._listener = None
        if self._client is not None and self._local_presence:
            for canvas_id, conn_id in list(self._local_presence):
                try:
                    await self._client.hdel(presence_hash_key(canvas_id), conn_id)
                except Exception as exc:  # noqa: BLE001
                    logger.debug("停止时清理 Redis 在线状态失败 error_type=%s", type(exc).__name__)
        self._local_presence.clear()
        if self._pubsub is not None:
            try:
                await self._pubsub.aclose()
            except Exception as exc:  # noqa: BLE001
                logger.debug("关闭 Redis pubsub 失败 error_type=%s", type(exc).__name__)
            self._pubsub = None
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception as exc:  # noqa: BLE001
                logger.debug("关闭 Redis 客户端失败 error_type=%s", type(exc).__name__)
            self._client = None
        self._room_subs.clear()
        self._control_subs.clear()
        self._started = False

    async def subscribe_control(self, callback: ControlSubscriber) -> None:
        self._control_subs.add(callback)

    async def subscribe_room(self, canvas_id: int, callback: RoomSubscriber) -> None:
        async with self._sub_lock:
            subs = self._room_subs.setdefault(canvas_id, set())
            first = len(subs) == 0
            subs.add(callback)
            if first and self._pubsub is not None:
                try:
                    await self._pubsub.subscribe(room_channel(canvas_id))
                except Exception as exc:  # noqa: BLE001
                    logger.warning("订阅 Redis 画布频道失败 error_type=%s", type(exc).__name__)

    async def unsubscribe_room(self, canvas_id: int, callback: RoomSubscriber) -> None:
        async with self._sub_lock:
            subs = self._room_subs.get(canvas_id)
            if not subs:
                return
            subs.discard(callback)
            if not subs:
                self._room_subs.pop(canvas_id, None)
                if self._pubsub is not None:
                    try:
                        await self._pubsub.unsubscribe(room_channel(canvas_id))
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("退订 Redis 画布频道失败 error_type=%s", type(exc).__name__)

    async def set_presence(self, record: PresenceRecord) -> None:
        self._local_presence[(record.canvas_id, record.connection_id)] = record
        if self._client is None:
            return
        key = presence_hash_key(record.canvas_id)
        try:
            await self._client.hset(key, record.connection_id, json.dumps(record.to_dict(), ensure_ascii=False))
            await self._client.expire(key, PRESENCE_HASH_TTL_SECONDS)
        except Exception as exc:  # noqa: BLE001
            logger.warning("写入 Redis 画布在线状态失败 error_type=%s", type(exc).__name__)

    async def remove_presence(self, canvas_id: int, connection_id: str) -> None:
        self._local_presence.pop((canvas_id, connection_id), None)
        if self._client is None:
            return
        try:
            await self._client.hdel(presence_hash_key(canvas_id), connection_id)
        except Exception as exc:  # noqa: BLE001
            logger.debug("移除 Redis 画布在线状态失败 error_type=%s", type(exc).__name__)

    async def list_presence(self, canvas_id: int, *, now: float | None = None) -> list[PresenceRecord]:
        ts = time.time() if now is None else now
        if self._client is None:
            return [
                rec
                for (cid, _), rec in self._local_presence.items()
                if cid == canvas_id and ts - rec.updated_at <= PRESENCE_STALE_SECONDS
            ]
        key = presence_hash_key(canvas_id)
        try:
            raw_map = await self._client.hgetall(key)
        except Exception as exc:  # noqa: BLE001
            logger.warning("读取 Redis 画布在线状态失败 error_type=%s", type(exc).__name__)
            return [
                rec
                for (cid, _), rec in self._local_presence.items()
                if cid == canvas_id and ts - rec.updated_at <= PRESENCE_STALE_SECONDS
            ]
        active: list[PresenceRecord] = []
        stale_fields: list[str] = []
        for field_key, payload in raw_map.items():
            text = payload.decode("utf-8") if isinstance(payload, bytes) else str(payload)
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                stale_fields.append(str(field_key))
                continue
            record = PresenceRecord.from_dict(parsed) if isinstance(parsed, dict) else None
            if record is None or ts - record.updated_at > PRESENCE_STALE_SECONDS:
                stale_fields.append(str(field_key))
            else:
                active.append(record)
        if stale_fields:
            try:
                await self._client.hdel(key, *stale_fields)
            except Exception as exc:  # noqa: BLE001
                logger.debug("清理 Redis 过期在线状态失败 error_type=%s", type(exc).__name__)
        return active

    async def publish_room(self, canvas_id: int, envelope: dict[str, Any]) -> None:
        if self._client is None:
            return
        wire = json.dumps({"origin": self.instance_id, "payload": envelope}, ensure_ascii=False)
        try:
            await self._client.publish(room_channel(canvas_id), wire)
        except Exception as exc:  # noqa: BLE001
            logger.warning("发布 Redis 画布房间消息失败 error_type=%s", type(exc).__name__)

    async def publish_member_recheck(self, project_id: int, user_id: int) -> None:
        if self._client is None:
            return
        wire = json.dumps(
            {"origin": self.instance_id, "kind": "member_recheck", "project_id": project_id, "user_id": user_id},
            ensure_ascii=False,
        )
        try:
            await self._client.publish(CONTROL_CHANNEL, wire)
        except Exception as exc:  # noqa: BLE001
            logger.warning("发布 Redis 权限复验提醒失败 error_type=%s", type(exc).__name__)

    async def _listen_loop(self) -> None:
        backoff = 0.5
        while not self._closing.is_set():
            try:
                if self._pubsub is None:
                    await self._reconnect()
                assert self._pubsub is not None
                message = await self._pubsub.get_message(ignore_subscribe_messages=True, timeout=0.5)
                if message is None:
                    await asyncio.sleep(0.01)
                    continue
                backoff = 0.5
                await self._handle_pubsub_message(message)
            except asyncio.CancelledError:
                return
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis 画布总线监听断开，准备重连 error_type=%s", type(exc).__name__)
                await self._reset_pubsub()
                try:
                    await asyncio.wait_for(self._closing.wait(), timeout=backoff)
                    return
                except TimeoutError:
                    backoff = min(backoff * 2.0, 5.0)

    async def _reset_pubsub(self) -> None:
        if self._pubsub is not None:
            try:
                await self._pubsub.aclose()
            except Exception:  # noqa: BLE001
                pass
            self._pubsub = None

    async def _reconnect(self) -> None:
        if self._client is None:
            self._client = self._client_factory(self._redis_url)
        self._pubsub = self._client.pubsub()
        async with self._sub_lock:
            channels = [CONTROL_CHANNEL, *(room_channel(cid) for cid in self._room_subs)]
        await self._pubsub.subscribe(*channels)
        # 重连后重建本实例活动在线状态，确保跨实例视口完整收敛
        now = time.time()
        for record in list(self._local_presence.values()):
            record.updated_at = now
            await self.set_presence(record)

    async def _handle_pubsub_message(self, message: dict[str, Any]) -> None:
        if message.get("type") != "message":
            return
        raw_channel = message.get("channel")
        channel = raw_channel.decode("utf-8") if isinstance(raw_channel, bytes) else str(raw_channel or "")
        raw_data = message.get("data")
        text = raw_data.decode("utf-8") if isinstance(raw_data, bytes) else str(raw_data or "")
        try:
            decoded = json.loads(text)
        except json.JSONDecodeError:
            return
        if not isinstance(decoded, dict):
            return
        if channel == CONTROL_CHANNEL:
            for cb in tuple(self._control_subs):
                try:
                    await cb(decoded)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("处理 Redis 控制消息失败 error_type=%s", type(exc).__name__)
            return
        if not channel.startswith(ROOM_CHANNEL_PREFIX):
            return
        suffix = channel.removeprefix(ROOM_CHANNEL_PREFIX)
        if not suffix.isdigit():
            return
        canvas_id = int(suffix)
        payload = decoded.get("payload")
        if not isinstance(payload, dict):
            return
        for cb in tuple(self._room_subs.get(canvas_id, ())):
            try:
                await cb(payload)
            except Exception as exc:  # noqa: BLE001
                logger.warning("处理 Redis 画布房间消息失败 error_type=%s", type(exc).__name__)

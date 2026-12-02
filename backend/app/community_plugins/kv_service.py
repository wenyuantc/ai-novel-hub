"""按插件及作品/用户隔离的有界 JSON KV。"""

import json
import re
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.community_plugins.installer_service import require_runtime_plugin
from app.core.errors import BadRequestError, NotFoundError
from app.models import CommunityPluginKv, User
from app.schemas.community_plugins import CommunityKvListOut, CommunityKvOut
from app.services import authorization_service as authz
from app.services import project_access

MAX_VALUE_BYTES = 65536
MAX_SCOPE_KEYS = 200
MAX_SCOPE_BYTES = 2097152
_KEY = re.compile(r"[A-Za-z0-9_.:-]{1,128}")


def _validate_key(key: str) -> None:
    if not isinstance(key, str) or _KEY.fullmatch(key) is None:
        raise BadRequestError("KV 键只能包含 1–128 个字母、数字、下划线、点、冒号或连字符")


def _value_size(value: Any) -> int:
    try:
        size = len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise BadRequestError("KV 值必须为有效 JSON") from None
    if size > MAX_VALUE_BYTES:
        raise BadRequestError("KV 单值不能超过 65536 字节")
    return size


async def _target(
    db: AsyncSession, user: User, plugin_id: str, scope: str, project_id: int | None, *, write: bool,
) -> list:
    if scope == "project":
        if type(project_id) is not int or project_id <= 0:
            raise BadRequestError("作品级 KV 必须提供 project_id")
        await project_access.require_project(
            db, user.id, project_id, "content.edit" if write else "content.read", for_update=write,
        )
        target = [CommunityPluginKv.project_id == project_id, CommunityPluginKv.user_id.is_(None)]
    elif scope == "user":
        if project_id is not None:
            raise BadRequestError("用户级 KV 不允许提供 project_id")
        await authz.require_authenticated(db, user, write=write)
        target = [CommunityPluginKv.user_id == user.id, CommunityPluginKv.project_id.is_(None)]
    else:
        raise BadRequestError("KV scope 必须为 project 或 user")
    # 写路径的授权 gate 先于插件检查，安装/启停/卸载也持同一个跨进程 gate。
    await require_runtime_plugin(db, plugin_id, "kv:write" if write else "kv:read")
    return [CommunityPluginKv.plugin_id == plugin_id, CommunityPluginKv.scope == scope, *target]


def _out(row: CommunityPluginKv) -> CommunityKvOut:
    return CommunityKvOut(key=row.key, value=row.value_json)


async def list_keys(
    db: AsyncSession, user: User, plugin_id: str, *, scope: str, project_id: int | None = None,
) -> CommunityKvListOut:
    target = await _target(db, user, plugin_id, scope, project_id, write=False)
    rows = await db.scalars(select(CommunityPluginKv).where(*target).order_by(CommunityPluginKv.key)
                            .execution_options(populate_existing=True))
    return CommunityKvListOut(items=[_out(row) for row in rows])


async def get_value(
    db: AsyncSession, user: User, plugin_id: str, key: str, *, scope: str, project_id: int | None = None,
) -> CommunityKvOut:
    _validate_key(key)
    target = await _target(db, user, plugin_id, scope, project_id, write=False)
    row = await db.scalar(select(CommunityPluginKv).where(*target, CommunityPluginKv.key == key)
                          .execution_options(populate_existing=True))
    if row is None:
        raise NotFoundError("KV 键不存在")
    return _out(row)


async def put_value(
    db: AsyncSession, user: User, plugin_id: str, key: str, value: Any, *, scope: str, project_id: int | None = None,
) -> CommunityKvOut:
    _validate_key(key)
    size = _value_size(value)
    target = await _target(db, user, plugin_id, scope, project_id, write=True)
    # 授权 gate 的数据库行锁串行化所有参与者；首次插入也不能绕过配额统计。
    row = await db.scalar(select(CommunityPluginKv).where(*target, CommunityPluginKv.key == key)
                          .execution_options(populate_existing=True))
    count, total = (await db.execute(
        select(func.count(CommunityPluginKv.id), func.coalesce(func.sum(CommunityPluginKv.size_bytes), 0))
        .where(*target),
    )).one()
    if count + (row is None) > MAX_SCOPE_KEYS or total - (row.size_bytes if row else 0) + size > MAX_SCOPE_BYTES:
        raise BadRequestError("KV 作用域超过 200 键或 2097152 字节配额")
    if row is None:
        row = CommunityPluginKv(
            plugin_id=plugin_id, scope=scope, project_id=project_id if scope == "project" else None,
            user_id=user.id if scope == "user" else None, key=key,
        )
        db.add(row)
    # SQLAlchemy JSON 默认 none_as_null=False，将 None 保留为 JSON null 而非 SQL NULL。
    row.value_json, row.size_bytes, row.updated_at = value, size, datetime.now(UTC)
    await db.commit()
    return _out(row)


async def delete_value(
    db: AsyncSession, user: User, plugin_id: str, key: str, *, scope: str, project_id: int | None = None,
) -> None:
    _validate_key(key)
    target = await _target(db, user, plugin_id, scope, project_id, write=True)
    row = await db.scalar(select(CommunityPluginKv).where(*target, CommunityPluginKv.key == key)
                          .execution_options(populate_existing=True))
    if row is not None:
        await db.delete(row)
    await db.commit()

"""每个应用一份只读登记表。请求与执行者在各自的异步上下文中查找同一套处理器。"""

import re
from contextlib import contextmanager
from contextvars import ContextVar

from fastapi import routing

from app.models.entities import TASK_KINDS
from app.plugins.manifest import PluginManifest
from app.plugins.settings_schema import validate_settings_schema
from app.services.project_transfer.registry import build_transfer_catalog
from app.services.task_engine.registry import TaskHandler

_CORE_NAMESPACES = {kind.partition(".")[0] for kind in TASK_KINDS}


def _check_router(router: routing.APIRouter, prefix: str) -> None:
    if router.prefix != prefix and not router.prefix.startswith(prefix + "/"):
        raise ValueError(f"插件路由前缀无效：{router.prefix}")
    # 新版 FastAPI 延迟合成嵌套路由，旧版在 include_router 时已展开。
    contexts = getattr(routing, "iter_route_contexts", None)
    for route in contexts(router.routes) if contexts else router.routes:
        original = getattr(route, "original_route", route)
        if not isinstance(original, (routing.APIRoute, routing.APIWebSocketRoute)):
            raise ValueError(f"插件路由仅支持带 FastAPI 依赖的 HTTP 或 WebSocket 接口：{prefix}")
        if route.path.rstrip("/") == prefix + "/settings":
            raise ValueError(f"插件不能占用框架设置接口：{route.path}")
        if route.path != prefix and not route.path.startswith(prefix + "/"):
            raise ValueError(f"插件接口越出登记前缀：{route.path}")


def _upload_rule(rule: tuple[str, str, int, str], prefix: str):
    """只接收路由模板，不能用正则分支越出插件命名空间。"""
    if not isinstance(rule, tuple) or len(rule) != 4:
        raise ValueError(f"插件上传限制无效：{prefix}")
    method, path, limit, detail = rule
    if (method not in {"POST", "PUT", "PATCH"} or not isinstance(path, str)
            or not path.startswith(prefix + "/") or not re.fullmatch(r"[A-Za-z0-9_/{}-]+", path)
            or type(limit) is not int or limit <= 0 or not isinstance(detail, str) or not detail.strip()):
        raise ValueError(f"插件上传限制无效：{prefix}")
    parts = []
    for segment in path.split("/"):
        if "{" in segment or "}" in segment:
            if not re.fullmatch(r"\{[a-z][a-z0-9_]*\}", segment):
                raise ValueError(f"插件上传路径模板无效：{path}")
            parts.append(r"[^/]+")
        else:
            parts.append(re.escape(segment))
    return method, re.compile("/api/v1" + "/".join(parts)), limit, detail


class PluginRegistry:
    def __init__(self, manifests: tuple[PluginManifest, ...]):
        self.transfer_catalog = build_transfer_catalog(manifests)
        self._manifests = manifests
        self._by_id = {}
        self._owners = {}
        self._handlers = {}
        self._agent_tools: dict[str, tuple[str, object]] = {}
        self.upload_limits = []
        upload_paths = set()
        for item in manifests:
            if not re.fullmatch(r"[a-z][a-z0-9_]{1,31}", item.id) or item.id in self._by_id:
                raise ValueError(f"插件标识无效或重复：{item.id}")
            if (not item.name.strip() or len(item.name) > 50 or len(item.description) > 300
                    or not item.version.strip() or len(item.version) > 32):
                raise ValueError(f"插件元数据无效：{item.id}")
            if item.settings_schema is not None:
                validate_settings_schema(item.settings_schema)
            self._by_id[item.id] = item
            prefix = f"/plugins/{item.id}"
            for router in item.routers:
                _check_router(router, prefix)
            for rule in item.upload_limits:
                compiled = _upload_rule(rule, prefix)
                key = (compiled[0], compiled[1].pattern)
                if key in upload_paths:
                    raise ValueError(f"插件上传限制重复：{rule[1]}")
                upload_paths.add(key)
                self.upload_limits.append(compiled)
            for handler in item.task_handlers:
                for kind in handler.kinds:
                    if (item.id in _CORE_NAMESPACES or kind in self._handlers or len(kind) > 32
                            or not re.fullmatch(rf"{item.id}\.[a-z][a-z0-9_.]*", kind)):
                        raise ValueError(f"插件任务类型无效或重复：{kind}")
                    self._owners[kind] = item.id
                    self._handlers[kind] = handler
            for tool in item.agent_tools:
                tool_name = getattr(tool, "name", "")
                if (
                    not isinstance(tool_name, str)
                    or not tool_name.startswith(f"{item.id}_")
                    or tool_name in self._agent_tools
                ):
                    raise ValueError(f"插件智能体工具名称无效或重复：{tool_name}")
                self._agent_tools[tool_name] = (item.id, tool)

    def all(self) -> tuple[PluginManifest, ...]:
        return self._manifests

    def get(self, plugin_id: str) -> PluginManifest | None:
        return self._by_id.get(plugin_id)

    def plugin_of_kind(self, kind: str) -> str | None:
        return self._owners.get(kind)

    def handler(self, kind: str) -> TaskHandler | None:
        return self._handlers.get(kind)

    def agent_tools(self, enabled_ids: set[str]) -> list:
        return [tool for pid, tool in self._agent_tools.values() if pid in enabled_ids]

    def agent_tool(self, name: str) -> tuple[str, object] | None:
        return self._agent_tools.get(name)

    def task_scope(self, task) -> dict[str, int] | None:
        """插件自行投影公开定位；核心只接受有界的正整数资源 ID。"""
        handler = self._handlers.get(task.kind)
        project = getattr(handler, "scope_out", None)
        if project is None:
            return None
        try:
            scope = project(task)
            if (type(scope) is not dict or not scope or len(scope) > 16
                    or any(type(key) is not str or not re.fullmatch(r"[a-z][a-z0-9_]{0,62}_id", key)
                           or type(value) is not int or not 0 < value <= 2**63 - 1
                           for key, value in scope.items())):
                return None
            return dict(scope)
        except Exception:  # noqa: BLE001  损坏的只读定位不应泄漏原输入或阻断本人任务读取。
            return None


EMPTY = PluginRegistry(())
current: ContextVar[PluginRegistry] = ContextVar("feature_plugins", default=EMPTY)


@contextmanager
def use_registry(registry: PluginRegistry):
    token = current.set(registry)
    try:
        yield
    finally:
        current.reset(token)

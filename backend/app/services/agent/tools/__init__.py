"""项目智能体工具注册表。只暴露白名单工具，不动态导入模型指定的名称。

MCP 工具不在注册表里：按本轮映射表（checkpoint.mcp_tool_map）在 agent.mcp_tools 中解析。
"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.plugins import state as plugin_state
from app.plugins.registry import current as plugin_registry

from .base import Tool, ToolCtx
from .read import TOOLS as READ_TOOLS
from .skills import TOOLS as SKILL_TOOLS
from .tasks import TOOLS as TASK_TOOLS
from .write import TOOLS as WRITE_TOOLS
from .write_text import TOOLS as TEXT_TOOLS

_TOOLS = {tool.name: tool for tool in [*READ_TOOLS, *SKILL_TOOLS, *WRITE_TOOLS, *TEXT_TOOLS, *TASK_TOOLS]}


def get_tool(name: str) -> Tool | None:
    return _TOOLS.get(name)


def list_tools() -> list[Tool]:
    return list(_TOOLS.values())


async def list_tools_for_db(db: AsyncSession) -> list[Tool]:
    """返回核心白名单工具与当前已启用插件贡献的智能体工具。"""
    enabled = set(await plugin_state.enabled_ids(db))
    plugin_tools = plugin_registry.get().agent_tools(enabled)
    return [*_TOOLS.values(), *plugin_tools]


async def get_tool_for_db(db: AsyncSession, name: str) -> Tool | None:
    """按白名单查找工具；插件工具仅在对应插件已启用时返回。"""
    tool = _TOOLS.get(name)
    if tool is not None:
        return tool
    entry = plugin_registry.get().agent_tool(name)
    if entry is None:
        return None
    plugin_id, plugin_tool = entry
    if not await plugin_state.is_enabled(db, plugin_id):
        return None
    return plugin_tool  # type: ignore[return-value]


__all__ = ["Tool", "ToolCtx", "get_tool", "get_tool_for_db", "list_tools", "list_tools_for_db"]

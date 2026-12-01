from dataclasses import dataclass, field
from typing import Any

from fastapi import APIRouter

from app.plugins.settings_schema import PluginSettingsSchema
from app.services.project_transfer.rules import TableRule, TransferNotice, TransferSnapshot, TransferValidator
from app.services.task_engine.registry import TaskHandler


@dataclass(frozen=True)
class PluginManifest:
    id: str
    name: str
    description: str
    version: str
    routers: tuple[APIRouter, ...] = ()
    task_handlers: tuple[TaskHandler, ...] = ()
    transfer_rules: tuple[TableRule, ...] = ()
    not_exported: dict[str, str] = field(default_factory=dict)
    transfer_snapshot: TransferSnapshot | None = None
    transfer_validator: TransferValidator | None = None
    transfer_notice: TransferNotice | None = None
    # method、插件路由模板、请求体字节上限、超限说明；模板参数仅匹配一个路径段。
    upload_limits: tuple[tuple[str, str, int, str], ...] = ()
    # 插件贡献给项目智能体的白名单工具（启用插件时自动暴露，停用时彻底隐藏）。
    agent_tools: tuple[Any, ...] = ()
    settings_schema: PluginSettingsSchema | None = None

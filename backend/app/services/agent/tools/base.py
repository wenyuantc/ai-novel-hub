"""项目工具契约。业务服务的提交降为 flush，由提案服务持有最终事务。"""

import hashlib
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal

from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, ConfigDict, Field, ValidationError, create_model
from sqlalchemy import inspect
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError, BadRequestError, NotFoundError
from app.models import Base, Project
from app.schemas.career import CareerOut
from app.schemas.organization import OrganizationOut
from app.schemas.story import CharacterWithOrigin, WorldSettingWithOrigin
from app.services.ai_dispatch import VisibilityPolicyError
from app.services.project_transfer.remap import RemapContext, setting_event_value, setting_payload
from app.services.task_engine.registry import TaskContext

if TYPE_CHECKING:
    from app.services.agent.transactions import AgentAuditCoordinator
    from app.services.collaboration_task_access import GrantIdentity
    from app.services.project_ai_config import ResolvedProjectModel
    from app.services.setting_ai_context import AiScope
    from app.services.task_engine.execution_identity import TaskExecutionIdentity

ToolKind = Literal["read", "small", "delete", "task", "text", "external"]
Preview = dict[str, Any]


@dataclass
class ToolCtx:
    db: AsyncSession
    project: Project
    user_id: int
    task_context: TaskContext
    scope: "AiScope | None" = None
    # 审批服务已在本事务取得发送写门禁、项目锁并验证 scope 时，预览和执行不再重取门禁、不重验 scope；
    # 但 Agent 写能力（作者 / 原轮次 accepted editor）仍在每次写前锁后复核，不能因此跳过。
    visibility_locked: bool = False
    # 由根事务持有；所有嵌套工具共用同一个协调器，不能在保存点内持久化失败审计。
    audit_coordinator: "AgentAuditCoordinator | None" = None
    # 轮次绑定的协作授权 (invitation_id, revision)；作者轮次为 None。
    grant: "GrantIdentity | None" = None
    # 检索工具用已证明的执行身份关联用量，协作轮次还用冻结文本模型绑定建立 for_task 守卫。
    # 确认路径无执行身份，不能使用作者共享向量。
    execution: "Callable[[], TaskExecutionIdentity] | None" = None
    text_binding: "ResolvedProjectModel | None" = None
    # 确认服务在业务根锁外暂存的两阶段媒体凭据（仅供 drama_canvas_sync_assets 在业务事务内原子 CAS 提升）。
    prepared_media: Any = None

    @property
    def project_id(self) -> int:
        # SAVEPOINT 回滚会过期 ORM 属性；主键从 identity 读取，不触发隐式异步 IO。
        return inspect(self.project).identity[0]


def collaborative(ctx: ToolCtx, flag: str = "manual") -> dict[str, bool]:
    """协作轮次（带原 grant）改走 service 的协作者分支（`manual=True` / `manage=True`）。

    该分支只要求 `content.read/edit`，管理员人工来源也会放行；写工具的 Agent 能力（作者，或原轮次
    accepted editor + `ai.use`）已由 `_lock_write` 在同一事务锁后先行判定，管理员 `projects.edit` 不能补足。
    作者轮次不传参数，沿用原严格作者 / 管理员入口，行为不变。
    """
    return {flag: True} if ctx.grant is not None else {}


class TransactionSession:
    """复用现有 service，而不允许它提交或回滚调用方的审批事务。"""

    def __init__(
        self, db: AsyncSession, *, audit_coordinator: "AgentAuditCoordinator | None" = None,
        audit_mode: Literal["preview", "execute"] = "execute",
    ):
        self.db = db
        if audit_coordinator is not None:
            from app.services.agent.transactions import AgentAuditScope

            self._agent_audit_scope = AgentAuditScope(audit_coordinator, audit_mode)
        else:
            self._agent_audit_scope = None

    def __getattr__(self, name: str) -> Any:
        return getattr(self.db, name)

    async def commit(self) -> None:
        await self.db.flush()

    async def rollback(self) -> None:
        # service 在捕获 IntegrityError 后会立即重新抛出业务异常，外层 SAVEPOINT 负责回滚。
        pass


async def lock_project(
    db: AsyncSession, project_id: int, user_id: int, *, grant: "GrantIdentity | None" = None,
    visibility_write: bool = True,
) -> None:
    """串行项目写入，并在 SQLite legacy 模式中确保 SAVEPOINT 外已有物理事务。

    锁后要求作者本人，或原邀请轮次的 accepted editor（`ai.use`）；管理员人工来源不并入。
    授权失效抛 `AgentAuthorizationChangedError` 终止本轮。父行锁显式保留 updated_at。
    """
    from app.services.agent.access import lock_agent_write

    await lock_agent_write(db, user_id, project_id, grant=grant, visibility_write=visibility_write)


class EmptyArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


class IdArgs(EmptyArgs):
    id: int = Field(gt=0)


def arguments(name: str, schema: type[BaseModel], *, with_id: bool = False) -> type[BaseModel]:
    fields = {"id": (int, Field(gt=0))} if with_id else {}
    return create_model(name, __base__=schema, __config__=ConfigDict(extra="forbid"), **fields)


_IMAGE_PROJECTIONS = (CareerOut, OrganizationOut, CharacterWithOrigin, WorldSettingWithOrigin)


def _image_projection_exclusions(value: Any) -> dict:
    """只排除明确的人工作品 DTO 的图片属性，不改写普通用户 JSON。"""
    if isinstance(value, BaseModel):
        excluded: dict = ({"thumbnail": True, "thumbnail_editable": True}
                          if isinstance(value, _IMAGE_PROJECTIONS) else {})
        for name in type(value).model_fields:
            if name not in excluded:
                nested = _image_projection_exclusions(getattr(value, name))
                if nested:
                    excluded[name] = nested
        return excluded
    if isinstance(value, (list, tuple)):
        return {index: nested for index, item in enumerate(value)
                if (nested := _image_projection_exclusions(item))}
    if isinstance(value, dict):
        return {key: nested for key, item in value.items() if (nested := _image_projection_exclusions(item))}
    return {}


def serialized(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json", exclude=_image_projection_exclusions(value))
    if isinstance(value, list):
        return [serialized(item) for item in value]
    if isinstance(value, dict):
        return {key: serialized(item) for key, item in value.items()}
    if isinstance(value, Base):
        # 整理标签由专用 DTO/dict 显式承载，新增 ORM 列不能自动扩展旧工具的模型输入。
        return jsonable_encoder({
            col.key: getattr(value, col.key)
            for col in inspect(value).mapper.columns
            if col.key != "setting_tags" and not col.key.startswith(("ai_", "mention_"))
        })
    return jsonable_encoder(value)


def error_result(exc: AppError | ValidationError, *, scoped: bool = False) -> dict:
    if isinstance(exc, VisibilityPolicyError):
        raise exc
    if isinstance(exc, NotFoundError):
        return {"error": "不存在"}
    if isinstance(exc, ValidationError):
        errors = [
            {"field": ".".join(str(v) for v in e["loc"]), "message": e["msg"]}
            for e in exc.errors(include_input=False, include_context=False, include_url=False)
        ]
        return {"error": "工具参数校验失败", "errors": errors}
    # 底层业务错误可能引用未入选的同名对象、关系或依赖数据。人类预览与
    # 模型工具回执分开，不能把业务异常的详细文本送回模型。
    return {"error": "操作未完成，请检查允许的对象与输入"} if scoped else {"error": exc.detail}


Operation = Callable[[ToolCtx, BaseModel], Awaitable[Any]]


@dataclass
class Tool:
    name: str
    description: str
    schema: type[BaseModel]
    kind: ToolKind
    operation: Operation
    preview_operation: Operation | None = None
    id_model: type | None = None
    # 插件工具自行校验的插件域引用字段名（如 canvas_id / node_ids），仅放行非核心 _MODELS 的 *_id/*_ids 键
    extra_id_keys: frozenset[str] = frozenset()

    @property
    def parameters(self) -> dict:
        return self.schema.model_json_schema()

    async def _validate(self, ctx: ToolCtx, args: dict) -> BaseModel:
        from .references import validate_references
        from .visibility import ENTRY_KINDS, field_write_allowed

        if ctx.scope is not None and "always_in_context" in args:
            raise BadRequestError("AI 可见设置只能由作者维护")
        # 在丢弃未知字段之前检查引用，嵌套 params 中的越权 ID 也不例外。
        await validate_references(ctx, args, id_model=self.id_model, allowed_extra_keys=self.extra_id_keys)
        data = self.schema.model_validate(args)
        if self.kind != "read" and self.id_model in ENTRY_KINDS and "id" in args:
            field_write_allowed(ctx, ENTRY_KINDS[self.id_model], args["id"], data.model_fields_set)
        return data

    async def run(self, ctx: ToolCtx, args: dict) -> dict:
        try:
            if self.kind != "read":
                raise BadRequestError("写操作需要先生成提案")
            if ctx.scope is not None:
                await ctx.scope.verify(ctx.db)
            result = serialized(await self.operation(ctx, await self._validate(ctx, args)))
            return result if isinstance(result, dict) else {"items": result}
        except (AppError, ValidationError) as exc:
            return error_result(exc, scoped=ctx.scope is not None)

    async def _lock_write(self, ctx: ToolCtx) -> None:
        # 确认 / 自动执行路径（visibility_locked）同事务已持发送写门禁；能力复核仍须执行，
        # 否则管理员人工来源或已降级成员可沿确认路径写入（硬约束：确认路径不得跳过工具内复核）。
        await lock_project(
            ctx.db, ctx.project_id, ctx.user_id, grant=ctx.grant, visibility_write=not ctx.visibility_locked,
        )
        if not ctx.visibility_locked and ctx.scope is not None:
            await ctx.scope.verify(ctx.db)

    async def preview(self, ctx: ToolCtx, args: dict) -> Preview:
        from app.services.agent import effects

        try:
            data = await self._validate(ctx, args)
            if self.kind == "read":
                raise BadRequestError("读工具没有修改预览")
            await self._lock_write(ctx)
            tx = await ctx.db.begin_nested()
            try:
                scoped = replace(ctx, db=TransactionSession(
                    ctx.db, audit_coordinator=ctx.audit_coordinator, audit_mode="preview",
                ))
                if self.preview_operation is not None:
                    result = await self.preview_operation(scoped, data)
                else:
                    before = await effects.snapshot(ctx.db, ctx.project_id)
                    await self.operation(scoped, data)
                    await ctx.db.flush()
                    after = await effects.snapshot(ctx.db, ctx.project_id)
                    changes = effects.diff(before, after)
                    targets = [
                        change
                        for change in changes
                        if self.id_model is None or change["table"] == self.id_model.__tablename__
                    ]
                    row = (targets[0]["before"] or targets[0]["after"]) if targets else {}
                    result = {
                        "title": self.description,
                        "target": row.get("name") or row.get("title") or self.description,
                        "diff": preview_diff(changes, include_insert_sort="sort" in args),
                        "warnings": ["删除会同时影响下列关联数据"] if self.kind == "delete" else [],
                        # 比较完整旧行，未直接改写的字段及隐藏的正文指纹变化也会刷新提案。
                        "guards": [
                            {
                                "table": change["table"],
                                "pk": change["pk"],
                                "hash": hashlib.sha256(
                                    json.dumps(change["before"], ensure_ascii=False, sort_keys=True).encode()
                                ).hexdigest(),
                            }
                            for change in changes
                            if change["before"] is not None
                        ],
                    }
                return serialized(result)
            finally:
                await tx.rollback()
                await ctx.db.refresh(ctx.project)
        except (AppError, ValidationError) as exc:
            return error_result(exc, scoped=ctx.scope is not None)

    async def execute(self, ctx: ToolCtx, args: dict) -> dict:
        try:
            data = await self._validate(ctx, args)
            if self.kind == "read":
                raise BadRequestError("读工具不能执行修改")
            await self._lock_write(ctx)
            async with ctx.db.begin_nested():
                scoped = TransactionSession(ctx.db, audit_coordinator=ctx.audit_coordinator, audit_mode="execute")
                value = await self.operation(replace(ctx, db=scoped), data)
                await ctx.db.flush()
                result = serialized(value)
            return result if isinstance(result, dict) else {"items": result} if result is not None else {"ok": True}
        except VisibilityPolicyError:
            raise
        except (AppError, ValidationError) as exc:
            await ctx.db.refresh(ctx.project)
            return error_result(exc, scoped=ctx.scope is not None)


FIELD_LABELS = {
    "id": "编号",
    "project_id": "项目",
    "character_id": "角色",
    "organization_id": "组织",
    "career_id": "职业",
    "chapter_id": "章节",
    "outline_id": "大纲",
    "relationship_id": "人物关系",
    "type_id": "关系类型",
    "a_id": "角色甲",
    "b_id": "角色乙",
    "role_a": "甲方身份",
    "role_b": "乙方身份",
    "role_type": "角色定位",
    "aliases": "别名",
    "age": "年龄",
    "gender": "性别",
    "life_status": "生存状态",
    "always_in_context": "始终提供给模型",
    "relations_text": "关系备注",
    "genre": "主题材",
    "synopsis": "作品简介",
    "theme": "主题",
    "tags": "标签",
    "selling_points": "卖点",
    "audience": "目标读者",
    "target_words": "目标字数",
    "default_style_id": "默认写作风格",
    "org_type": "组织类型",
    "purpose": "宗旨",
    "location": "所在地",
    "power_level": "实力",
    "position": "职位或阶段顺序",
    "kind": "类型",
    "role": "主副职业",
    "requirements": "要求",
    "abilities": "能力",
    "rules": "规则",
    "intimacy": "亲密度",
    "category": "分类",
    "character_ids": "关联角色",
    "key_events": "关键事件",
    "emotion": "情感基调",
    "goal": "叙事目标",
    "est_words": "预计字数",
    "seq": "顺序",
    "importance": "重要度",
    "plant_hint": "埋设提示",
    "reveal_hint": "回收提示",
    "planned_plant_chapter": "计划埋设章节",
    "actual_plant_chapter": "实际埋设章节",
    "planned_resolve_chapter": "计划回收章节",
    "actual_resolve_chapter": "实际回收章节",
    "include_in_context": "提供给模型",
    "source": "来源",
    "changes": "关联变化",
    "ai_config_id": "模型配置",
    "instruction": "补充要求",
    "style": "写作风格",
    "skill_id": "Skill",
    "skill_inputs": "Skill 输入",
    "auto_continue": "自动续写",
    "analysis_id": "分析结果",
    "suggestion_ids": "选择的建议",
    "preserve": "保留要素",
    "start_chapter_id": "起始章节",
    "end_chapter_id": "结束章节",
    "include_written": "包含已写章节",
    "use_plan_words": "采用细纲字数",
    "review_every": "审核间隔",
    "skip_on_fail": "失败时跳过",
    "count": "数量",
    "direction": "发展方向",
    "new_volume": "新卷",
    "name": "名称",
    "title": "标题",
    "personality": "性格",
    "profile": "简介",
    "background": "背景",
    "appearance": "外貌",
    "current_state": "当前状态",
    "content": "内容",
    "description": "说明",
    "summary": "梗概",
    "chapter_no": "章节号",
    "volume_no": "卷号",
    "volume_title": "卷名",
    "status": "状态",
    "sort": "排序",
    "parent_id": "上级组织",
    "stage_id": "职业阶段",
    "note": "备注",
    "subject_kind": "设定主体类型",
    "related_character_id": "关联角色",
    "world_setting_id": "世界观",
    "timeline_id": "设定时间线",
    "baseline": "基础设定",
    "baseline_status": "基础设定状态",
    "legacy_compat_allowed": "旧历史兼容",
    "revision": "版本",
    "field_key": "设定字段",
    "custom_field_id": "自定义字段",
    "definition_id": "共享字段定义",
    "field_type": "字段类型",
    "applicable_types": "适用条目类型",
    "reference_types": "允许引用类型",
    "option_id": "字段选项",
    "reference_handle_id": "字段引用目标",
    "archived": "是否停用",
    "fields_revision": "字段目录版本",
    "expected_fields_revision": "预期字段目录版本",
    "expected_timeline_revision": "预期条目版本",
    "operation": "变化方式",
    "value": "变化值",
    "anchor_kind": "章节锚点类型",
    "anchor_label": "章节锚点",
    "boundary": "章节边界",
    "sort_order": "同章节顺序",
    "protection": "保护方式",
    "source_change_id": "来源变化",
    "source_content_hash": "来源正文摘要",
    "active": "是否生效",
    "superseded_by_id": "替代变化",
    "reverted_at": "撤销时间",
    "base_value": "基础值",
    "label": "字段名称",
    "is_present": "当前是否存在",
    "expected_revision": "预期版本",
    "edit_mode": "修改意图",
}


def preview_diff(changes: list[dict], *, include_insert_sort: bool = False) -> list[dict]:
    """临时新增 ID 用稳定占位符，PG 序列前进不会使同一提案永远无法确认。"""
    inserted: dict[tuple[str, Any], str] = {}
    counts: dict[str, int] = {}
    for change in changes:
        if change["before"] is None:
            table = change["table"]
            counts[table] = counts.get(table, 0) + 1
            if "id" in change["pk"]:
                inserted[(table, change["pk"]["id"])] = f"新增{table}:{counts[table]}"

    class PreviewRemap(RemapContext):
        def ref(self, table: str, old: Any, where: str) -> Any:
            if isinstance(old, int) and not isinstance(old, bool):
                return inserted.get((table, old), old)
            return old

    remap = PreviewRemap({})

    def normalized(table: str, row: dict | None) -> dict:
        if row is None:
            return {}
        result = dict(row)
        for column in Base.metadata.tables[table].columns:
            target = next((fk.column.table.name for fk in column.foreign_keys), table if column.primary_key else None)
            if target is not None and column.name in result:
                result[column.name] = inserted.get((target, result[column.name]), result[column.name])
        # 与备份导入复用相同的类型化引用语义；只生成预览副本，不改持久化值。
        if table == "setting_timelines" and "baseline" in result:
            result["baseline"] = setting_payload(result["baseline"], remap)
        if table == "setting_text_fields" and "base_value" in result:
            result["base_value"] = setting_payload(result["base_value"], remap)
        if table == "setting_progressions" and "value" in result:
            result["value"] = setting_event_value(result["value"], result.get("field_key"), remap)
        return result

    result = []
    for change in changes:
        table = change["table"]
        if table == "setting_thumbnail_bindings":
            # 绑定资源身份只用于内部撤销，不进入模型或公开预览。
            continue
        before, after = normalized(table, change["before"]), normalized(table, change["after"])
        pk = normalized(table, change["pk"])
        key = ":".join(str(value) for value in pk.values())
        for field in sorted(before.keys() | after.keys()):
            if field.startswith("_") or field in {"id", "project_id", "pair_low", "pair_high", "created_at"}:
                continue
            # 版本用于冲突判断，不作为读者可见的设定值；完整行仍由 guards 校验。
            if table == "setting_timelines" and field == "revision":
                continue
            if field == "sort" and change["before"] is None and not include_insert_sort:
                continue
            if before.get(field) in (None, "", [], {}) and after.get(field) in (None, "", [], {}):
                continue
            if before.get(field) != after.get(field):
                old, new = before.get(field), after.get(field)
                if (
                    table == "setting_timelines"
                    and field == "baseline"
                    and isinstance(old, dict)
                    and isinstance(new, dict)
                ):
                    missing = object()
                    changed = {key for key in old.keys() | new.keys() if old.get(key, missing) != new.get(key, missing)}
                    old = {key: value for key, value in old.items() if key in changed}
                    new = {key: value for key, value in new.items() if key in changed}
                result.append(
                    {
                        "field": f"{table}.{key}.{field}",
                        "label": FIELD_LABELS.get(field, field),
                        "before": old,
                        "after": new,
                    }
                )
    return result

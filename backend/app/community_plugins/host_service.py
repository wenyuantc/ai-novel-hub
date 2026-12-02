"""社区插件 Host Bridge：逐次授权、领域安全投影及受控文本模型调用。"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import aclosing, asynccontextmanager
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any, cast

from pydantic import BaseModel, ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.providers import ProviderFactory
from app.ai.providers.base import AIProviderError, ChatMessage, ThinkingLevel
from app.ai.providers.dispatch_hooks import DispatchHooks, use_dispatch_hooks
from app.ai.providers.usage import ModelUsage
from app.community_plugins import installer_service
from app.core.errors import AppError, BadRequestError, ConflictError
from app.models import AIConfig, AiUsageCall, Chapter, Organization, Relationship, TaskExecutionSlot, User
from app.models.ai_usage import NANOS_PER_UNIT
from app.schemas import open_api
from app.schemas.chapter import ChapterCreate, ChapterUpdate, ManualChapterUpdate
from app.schemas.community_plugins import CommunityAICompleteIn, CommunityHostReadIn, CommunityHostWriteIn
from app.schemas.story import (
    CharacterCreate,
    CharacterOut,
    CharacterUpdate,
    OutlineOut,
    WorldSettingCreate,
    WorldSettingOut,
    WorldSettingUpdate,
)
from app.services import (
    ai_config_service,
    ai_dispatch,
    ai_usage_query,
    ai_usage_recording,
    ai_usage_storage,
    chapter_service,
    collaboration_ai_guard,
    organization_service,
    project_access,
    project_ai_config,
    quota_service,
    relationship_service,
    scene_service,
    story_service,
    version_service,
)
from app.services import authorization_service as authz

_READ_PERMISSIONS = {
    "project.get": "project:read", "chapters.list": "chapters:read", "chapters.get": "chapters:read",
    "characters.list": "characters:read", "world.list": "world:read", "outlines.list": "outlines:read",
    "organizations.list": "organizations:read", "relationships.list": "relationships:read",
}
_WRITE_PERMISSIONS = {
    "chapters.create": "chapters:write", "chapters.update": "chapters:write",
    "characters.create": "characters:write", "characters.update": "characters:write",
    "world.create": "world:write", "world.update": "world:write",
}
_AI_KIND = "community_plugin.ai"
_MAX_OUTPUT_CHARS = 200_000


def _permission(action: str, permissions: dict[str, str]) -> str:
    if action not in permissions:
        raise BadRequestError("不支持的 Host Bridge 动作")
    return permissions[action]


def _target(params: dict[str, Any], key: str) -> int:
    value = params.get(key)
    if type(value) is not int or not 1 <= value <= 2_147_483_647:
        raise BadRequestError(f"{key} 必须为正整数")
    return value


def _validate[T: BaseModel](schema: type[T], values: dict[str, Any]) -> T:
    if values.keys() - schema.model_fields.keys():
        raise BadRequestError("Host Bridge 动作包含不支持的字段")
    try:
        return schema.model_validate(values, strict=True)
    except ValidationError:
        raise BadRequestError("Host Bridge 动作参数格式无效") from None


def _chapter(chapter: Chapter, *, full: bool) -> dict[str, Any]:
    fields = ("id", "project_id", "chapter_no", "title", "status", "word_count", "content_revision", "updated_at")
    data = {key: getattr(chapter, key) for key in fields}
    data["updated_at"] = open_api.as_utc(chapter.updated_at).isoformat()
    if full:
        data["content"] = chapter.content
    return data


async def host_read(
    db: AsyncSession, user: User, plugin_id: str, req: CommunityHostReadIn,
) -> dict[str, Any] | list[dict[str, Any]]:
    await installer_service.require_runtime_plugin(db, plugin_id, _permission(req.action, _READ_PERMISSIONS))
    project = await project_access.require_project(db, user.id, req.project_id, "content.read")
    if req.action == "chapters.get":
        if req.params.keys() - {"chapter_id"}:
            raise BadRequestError("章节读取包含不支持的字段")
        chapter = await chapter_service.get_manual_chapter(
            db, user.id, req.project_id, _target(req.params, "chapter_id"), "content.read",
        )
        return _chapter(chapter, full=True)
    if req.params:
        raise BadRequestError("该读取动作不接受额外参数")
    if req.action == "project.get":
        data = open_api.Novel.model_validate(project).model_dump(mode="json")
        count, words = (await db.execute(select(func.count(Chapter.id), func.sum(Chapter.word_count))
                                        .where(Chapter.project_id == req.project_id))).one()
        return {**data, "chapter_count": count, "total_words": words or 0}
    if req.action == "chapters.list":
        return [_chapter(row, full=False) for row in await chapter_service.list_manual_chapters(
            db, user.id, req.project_id,
        )]
    story_kinds = {
        "characters.list": (story_service.CHARACTERS, CharacterOut),
        "world.list": (story_service.WORLD, WorldSettingOut),
        "outlines.list": (story_service.OUTLINES, OutlineOut),
    }
    if req.action in story_kinds:
        kind, schema = story_kinds[req.action]
        return [schema.model_validate(row).model_dump(mode="json") for row in await story_service.list_items(
            db, kind, req.project_id,
        )]
    if req.action == "organizations.list":
        records = list(await db.scalars(select(Organization).where(Organization.project_id == req.project_id)
                                       .order_by(Organization.sort, Organization.id)))
        return [row.model_dump(mode="json") for row in await organization_service._outs(db, records)]
    records = list(await db.scalars(select(Relationship).where(
        Relationship.project_id == req.project_id, Relationship.is_present.is_(True),
        relationship_service.valid_relationship_condition(),
    ).order_by(Relationship.id)))
    return [row.model_dump(mode="json") for row in await relationship_service.to_outs(db, records)]


async def host_write(
    db: AsyncSession, user: User, plugin_id: str, req: CommunityHostWriteIn,
) -> dict[str, Any]:
    await installer_service.require_runtime_plugin(db, plugin_id, _permission(req.action, _WRITE_PERMISSIONS))
    await project_access.require_project(
        db, user.id, req.project_id, "content.edit", for_update=True,
        visibility_write=not req.action.startswith("chapters.") or req.params.get("status") is not None,
    )
    await installer_service.require_runtime_plugin(db, plugin_id, _WRITE_PERMISSIONS[req.action])
    params = dict(req.params)
    if req.action == "chapters.create":
        chapter = await chapter_service.create_chapter(db, user.id, req.project_id, _validate(ChapterCreate, params))
        return _chapter(chapter, full=True)
    if req.action == "chapters.update":
        target = _target(params, "chapter_id")
        params.pop("chapter_id")
        data = _validate(ManualChapterUpdate if params.get("title") is not None else ChapterUpdate, params)
        if data.content is not None and data.expected_content_revision is None:
            raise BadRequestError("修改章节正文必须提供 expected_content_revision")
        try:
            chapter = await chapter_service.get_manual_chapter(
                db, user.id, req.project_id, target, "content.edit", for_update=True,
                visibility_write=data.status is not None,
            )
            if chapter.status == "generating":
                raise ConflictError("该章节正在生成中，请等待完成后再编辑")
            if data.expected_content_revision is not None:
                await scene_service.check_revision(db, chapter, data.expected_content_revision)
            if data.content is not None and data.content != chapter.content:
                # 独立 baseline 阻止 record_manual 的 10 分钟合并吞掉修改前的稿件。
                # snapshot、核心正文修改和审计由 update_chapter 同一事务提交。
                await version_service.record(db, chapter, "baseline", note="社区插件修改前快照")
            chapter = await chapter_service.update_chapter(db, user.id, req.project_id, target, data, manual=True)
        except BaseException:
            await db.rollback()
            raise
        return _chapter(chapter, full=True)
    character = req.action.startswith("characters.")
    kind = story_service.CHARACTERS if character else story_service.WORLD
    if req.action.endswith(".create"):
        schema = CharacterCreate if character else WorldSettingCreate
        item = await story_service.create_owned(
            db, kind, user.id, req.project_id, _validate(schema, params), manage=True,
        )
    else:
        target = _target(params, "id")
        params.pop("id")
        schema = CharacterUpdate if character else WorldSettingUpdate
        item = await story_service.update_owned(
            db, kind, user.id, req.project_id, target, _validate(schema, params), manage=True,
        )
    output = CharacterOut if character else WorldSettingOut
    return output.model_validate(item).model_dump(mode="json")


class _UsageCapture:
    """转发现有计量观察器，保留本次尝试身份和供应商真实用量。"""

    def __init__(self, recorder: ai_usage_recording.UsageRecorder):
        self.recorder = recorder
        self.attempt_ids: set[str] = set()
        self.results: list[ModelUsage] = []
        self.reservation_failed = False

    @property
    def request_usage_options(self) -> bool:
        return self.recorder.request_usage_options

    async def begin(self, attempt_id: str, started_at: datetime) -> None:
        try:
            await self.recorder.begin(attempt_id, started_at)
        except BaseException:
            self.reservation_failed = True
            raise
        self.attempt_ids.add(attempt_id)

    async def finish(self, snapshot: ModelUsage) -> None:
        self.results.append(snapshot)
        await self.recorder.finish(snapshot)

    def usage(self) -> dict[str, int | None]:
        def total(field: str) -> int | None:
            values = [getattr(item, field) for item in self.results]
            return sum(values) if values and all(value is not None for value in values) else None
        return {field: total(field) for field in ("input_tokens", "output_tokens", "cached_input_tokens")}


async def _limits(
    db: AsyncSession, identity: ai_usage_storage.UsageCallIdentity, settings, *,
    input_chars: int, max_tokens: int, capture: _UsageCapture | None,
) -> None:
    if capture is not None and capture.reservation_failed:
        raise BadRequestError("AI 用量记录暂不可用，请稍后重试")
    actor_id = identity.actor_id
    limit = (await quota_service.task_limits(db, [actor_id], settings))[actor_id]
    if limit is not None:
        pending = select(func.count()).select_from(AiUsageCall).where(
            AiUsageCall.actor_id == actor_id, AiUsageCall.kind == _AI_KIND, AiUsageCall.status == "pending",
        )
        if capture is not None and capture.attempt_ids:
            pending = pending.where(AiUsageCall.id.not_in(capture.attempt_ids))
        used = int(await db.scalar(pending) or 0)
        used += int(await db.scalar(select(func.count()).select_from(TaskExecutionSlot)
                                    .where(TaskExecutionSlot.user_id == actor_id)) or 0)
        if used >= limit:
            raise ConflictError("AI 并发调用已达到该账号上限", extra={"code": "quota_exceeded"})
    price_snapshot = await ai_usage_storage.price_snapshot(db, identity)
    price = ai_usage_storage.price_at(price_snapshot, datetime.now(UTC)) if price_snapshot else None
    if price is None:
        # 沿用平台缺价语义：允许调用并记录缺口，不能把其他币种预算当成本次报价。
        return
    # 按 UTF-8 字节数保守估算输入上界；实际账本只记供应商用量。
    estimated = ai_usage_storage.estimate_amount_nano(
        "text", ai_usage_storage.UsageMeasurement(input_tokens=input_chars, output_tokens=max_tokens),
        input_price_nano=price.input_price_nano, output_price_nano=price.output_price_nano,
    )
    if estimated is None:
        return
    budgets = await ai_usage_query.budget_progress(db, identity.payer_id)
    if identity.author_paid and identity.project_id is not None:
        budgets += await ai_usage_query.budget_progress(db, identity.payer_id, project_id=identity.project_id)
    for budget in budgets:
        if (budget.currency == price.currency
            and Decimal(budget.spent) + Decimal(estimated) / NANOS_PER_UNIT > Decimal(budget.limit)
        ):
            raise BadRequestError("AI 调用超过可用预算", extra={"code": "budget_exceeded"})


def _snapshot(cfg: AIConfig) -> AIConfig:
    return AIConfig(**{key: getattr(cfg, key) for key in (
        "id", "instance_key", "user_id", "provider", "base_url", "api_key_enc", "model", "model_type",
        "thinking_level", "context_window_k", "max_output_k",
    )})


async def host_ai_complete(
    db: AsyncSession, user: User, plugin_id: str, req: CommunityAICompleteIn, *,
    settings, cipher, factory: ProviderFactory,
) -> dict[str, Any]:
    await installer_service.require_runtime_plugin(db, plugin_id, "ai:invoke")
    actor_id = user.id
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor):
        raise BadRequestError("AI 请求缺少有效登录身份")
    messages = [cast(ChatMessage, message.model_dump()) for message in req.messages]
    chars = sum(len(message["content"]) for message in messages)
    if chars > min(settings.context_char_budget * 2, 48_000):
        raise BadRequestError("AI 消息超过上下文字符上限")
    try:
        input_bytes = sum(len(message["content"].encode("utf-8")) for message in messages)
    except UnicodeError:
        raise BadRequestError("AI 消息必须为有效的 UTF-8 文本") from None
    maker = ai_dispatch.visibility_sessionmaker(db)
    capture: _UsageCapture | None = None
    bound = None
    binding = None
    guard = None
    config = None
    if req.project_id is not None:
        await project_access.require_project(db, actor_id, req.project_id, "ai.use")
        binding = await project_ai_config.resolve_project_model(
            db, actor_id, req.project_id, "text", cipher=cipher, config_id=req.ai_config_id,
            allow_private=settings.allow_private_ai_endpoints,
        )
        stamp = await ai_dispatch.read_visibility_stamp(db, req.project_id)

        async def verify_source(session: AsyncSession) -> None:
            await installer_service.require_runtime_plugin(session, plugin_id, "ai:invoke")
            await _limits(session, identity, settings, input_chars=input_bytes, max_tokens=max_tokens, capture=capture)

        guard = collaboration_ai_guard.for_http(
            db, actor_id, binding, stamp, cipher=cipher, allow_private=settings.allow_private_ai_endpoints,
            http_source_verify=verify_source,
        )
        await db.rollback()
        bound = await guard.prepare_provider(maker, factory, request_timeout=settings.ai_request_timeout,
                                             usage_kind=_AI_KIND)
        provider = bound.provider
        # 接管原守卫已冻结的计量身份，继续使用相同 record_operation，避免双记账。
        usage_binding = provider._usage_binding
        provider._usage_binding = None
        provider.reports_model_usage = provider._provider.reports_model_usage
        identity = usage_binding.identity
        model, thinking = bound.model, bound.thinking_level
        context_config = bound
    else:
        await ai_config_service.lock_config_owner(db, actor_id, write=False)
        config = _snapshot(await ai_config_service.resolve_config(db, actor_id, req.ai_config_id, model_type="text"))
        fingerprint = project_ai_config._fingerprint(config)
        created = await db.scalar(select(User.created_at).where(User.id == actor_id))
        identity = ai_usage_storage.UsageCallIdentity(
            actor_id=actor_id, payer_id=actor_id, provider=config.provider, model=config.model, model_type="text",
            kind=_AI_KIND, config_instance_key=config.instance_key, actor_created_at=created, payer_created_at=created,
        )
        usage_binding = ai_usage_recording.UsageBinding(identity, maker)
        model, thinking, context_config = config.model, config.thinking_level, config
        await db.rollback()
        if not collaboration_ai_guard._trusted_factory(factory):
            raise collaboration_ai_guard.CollaborationSendBlocked()
        provider = await ai_config_service.build_provider(
            config, cipher, factory, settings.ai_request_timeout, allow_private=settings.allow_private_ai_endpoints,
        )
        if not collaboration_ai_guard._trusted_provider(factory, provider, config.provider):
            raise collaboration_ai_guard.CollaborationSendBlocked()
    if chars > ai_config_service.context_char_budget(context_config, settings.context_char_budget):
        raise BadRequestError("AI 消息超过所选模型上下文限制")
    configured_max = ai_config_service.max_output_tokens(context_config)
    max_tokens = min(req.max_tokens or configured_max or 4096, configured_max or 8192, 8192)

    async def verify_global(session: AsyncSession, *, check_limits: bool = True) -> None:
        await authz.require_authenticated_for_send(session, actor)
        await installer_service.require_runtime_plugin(session, plugin_id, "ai:invoke")
        await ai_config_service.lock_config_owner(session, actor_id, write=False)
        current = await ai_config_service.get_config(session, actor_id, config.id)
        if (current.model_type != "text" or current.instance_key != config.instance_key
                or project_ai_config._fingerprint(current) != fingerprint):
            raise BadRequestError("模型配置已变化，请重新发起")
        if check_limits:
            await _limits(session, identity, settings, input_chars=input_bytes, max_tokens=max_tokens, capture=capture)

    @asynccontextmanager
    async def global_send_lease() -> AsyncIterator[None]:
        session = maker()
        try:
            await verify_global(session)
            yield
        finally:
            await ai_dispatch._close_send_session(session)

    async def stream() -> AsyncIterator[str]:
        if config is not None and not provider.uses_dispatch_hooks:
            async with maker() as session:
                await verify_global(session)
        async with aclosing(provider.generate_stream(
            messages, model, temperature=req.temperature, max_tokens=max_tokens, thinking=cast(ThinkingLevel, thinking),
        )) as chunks:
            async for chunk in chunks:
                yield chunk

    # 准入预检不预留调用；真正请求边界再次检查并排除本请求刚预留的 pending 行。
    async with maker() as session:
        await authz.lock_users(session, actor_id)
        await installer_service.require_runtime_plugin(session, plugin_id, "ai:invoke")
        await _limits(session, identity, settings, input_chars=input_bytes, max_tokens=max_tokens, capture=None)
    hooks = DispatchHooks(global_send_lease) if config is not None else None
    try:
        async with asyncio.timeout(settings.ai_request_timeout):
            async with ai_usage_recording.record_operation(usage_binding, model) as recorder:
                capture = _UsageCapture(recorder)
                observed = ai_usage_recording.observed_stream(provider, stream, capture)
                chunks, length = [], 0
                try:
                    async with aclosing(observed):
                        while True:
                            try:
                                if hooks is None:
                                    chunk = await anext(observed)
                                else:
                                    with use_dispatch_hooks(hooks):
                                        chunk = await anext(observed)
                            except StopAsyncIteration:
                                break
                            length += len(chunk)
                            if length > _MAX_OUTPUT_CHARS:
                                raise BadRequestError("AI 返回内容过长，请缩短生成要求")
                            chunks.append(chunk)
                finally:
                    # 无响应头的故障仍可能持有发送租约，先关闭才能收尾用量写入。
                    if hooks is not None:
                        await ai_dispatch._wait_send_cleanup(hooks.aclose())
    except TimeoutError:
        raise BadRequestError("AI 调用超时，请稍后重试") from None
    except AIProviderError as exc:
        original: BaseException | None = exc
        seen: set[int] = set()
        while original is not None and id(original) not in seen:
            seen.add(id(original))
            if isinstance(original, AppError):
                raise original from None
            original = original.__cause__ or original.__context__
        raise BadRequestError("AI 调用失败，请检查文本模型配置后重试") from None
    finally:
        if hooks is not None:
            await ai_dispatch._wait_send_cleanup(hooks.aclose())
    await installer_service.require_runtime_plugin(db, plugin_id, "ai:invoke")
    if binding is not None:
        await project_access.require_project(
            db, actor_id, req.project_id, "ai.use", grant_identity=binding.grant_identity,
        )
        await project_ai_config.revalidate_project_model(
            db, binding, cipher=cipher, allow_private=settings.allow_private_ai_endpoints,
        )
        await ai_dispatch.require_visibility_stamp(db, stamp)
    else:
        await verify_global(db, check_limits=False)
    return {"text": "".join(chunks), "usage": capture.usage()}

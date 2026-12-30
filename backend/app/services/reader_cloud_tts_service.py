"""作品配音设置、章节计划、试听和任务受理。读缓存无需取得模型使用权。"""

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.providers.audio import MAX_AUDIO_BYTES, parse_mp3_duration_ms, parse_wav_duration_ms
from app.ai.providers.base import AIProviderError, AudioOptions, GeneratedAudio
from app.core.errors import BadRequestError, ConflictError, ForbiddenError, NotFoundError
from app.media import cleanup, ffmpeg
from app.media import service as media_service
from app.models import AIConfig, Chapter, ReaderTtsChapterCue, ReaderTtsSegment, ReaderTtsSetting, ReaderTtsVoice, Task
from app.models.entities import ACTIVE_TASK_STATUSES
from app.models.media import MediaObject, MediaStorageSettings
from app.schemas import reader_tts as dto
from app.services import (
    ai_dispatch,
    ai_media_billing,
    authorization_service,
    collaboration_ai_guard,
    project_access,
    project_ai_config,
)
from app.services import reader_script_service as script
from app.services.ai_usage_storage import UsageCallIdentity
from app.services.collaboration_task_access import task_visible_to_actor
from app.services.task_engine.admission import prepare_task_admission

SYNTHESIZE = "reader.tts_synthesize"
EXPORT = "reader.audiobook_export"
USAGE_KIND = "reader.cloud_tts"


def _catalog(provider, label, presets):
    return dto.VoiceCatalogItem(
        provider=provider,
        provider_label=label,
        voices=[
            dto.VoicePreset(voice_id=voice, label=name, gender=gender, style=style)
            for voice, name, gender, style in presets
        ],
    )


VOICE_CATALOG = [
    _catalog(
        "openai_compat",
        "OpenAI 兼容",
        [
            ("alloy", "Alloy（中性自然）", "neutral", "自然均衡"),
            ("echo", "Echo", "male", "温和叙述"),
            ("nova", "Nova", "female", "轻快活泼"),
            ("onyx", "Onyx", "male", "低沉稳重"),
            ("shimmer", "Shimmer", "female", "温柔明亮"),
        ],
    ),
    _catalog(
        "minimax",
        "MiniMax",
        [
            ("male-qn-qingse", "青涩青年", "male", "清朗叙事"),
            ("male-qn-jingying", "精英青年", "male", "沉稳干练"),
            ("female-shaonv", "少女", "female", "清脆明快"),
            ("female-yujie", "御姐", "female", "成熟有力"),
            ("female-chengshu", "成熟女声", "female", "细腻舒缓"),
        ],
    ),
    _catalog(
        "elevenlabs",
        "ElevenLabs",
        [
            ("21m00Tcm4TlvDq8ikWAM", "Rachel（温和女声）", "female", "温和旁白"),
            ("EXAVITQu4vr4xnSDxMaL", "Sarah", "female", "柔和自然"),
            ("JBFqnCBsd6RMkjVDRZzb", "George", "male", "沉着叙述"),
            ("pNInz6obpgDQGcFmaJgB", "Adam", "male", "低沉浑厚"),
        ],
    ),
]


@dataclass
class Selection:
    owner: int
    settings: dto.ReaderTtsSettingsOut
    configs: list[dto.AudioConfigOut]
    own: dto.AudioConfigOut | None
    author: dto.AudioConfigOut | None
    cache_model: tuple[str, str] | None

    @property
    def config_id(self) -> int | None:
        return self.own.id if self.own else None

    @property
    def shared(self) -> bool:
        return self.own is None


async def selection(db: AsyncSession, actor: int, pid: int, requested: int | None = None) -> Selection:
    project, access, _ = await project_access.resolve_access(db, actor, pid)
    is_owner = actor == project.user_id
    row = await db.get(ReaderTtsSetting, pid, populate_existing=True)
    settings = dto.ReaderTtsSettingsOut.model_validate(row) if row else dto.ReaderTtsSettingsOut()
    own = author = None
    configs = []
    # 只查询响应所需列。只读方连他人的配置名、配置 ID 都拿不到。
    public = (
        select(AIConfig.id, AIConfig.name, AIConfig.provider, AIConfig.model, AIConfig.is_default)
        .where(
            AIConfig.model_type == "audio",
        )
        .order_by(AIConfig.is_default.desc(), AIConfig.id.desc())
    )
    if access.can_use_ai:
        configs = [
            dto.AudioConfigOut.model_validate(c) for c in await db.execute(public.where(AIConfig.user_id == actor))
        ]
        preferred = (requested or settings.audio_config_id) if is_owner else requested
        own = next((c for c in configs if c.id == preferred), None)
        if requested and own is None:
            raise BadRequestError("请选择本人的音频模型配置")
        if not own and configs:
            own = configs[0]
        if not is_owner and access.allow_owner_ai:
            default = (await db.execute(public.where(AIConfig.user_id == project.user_id).limit(1))).first()
            if default:
                author = dto.AudioConfigOut.model_validate(default)
    effective = own or author
    if effective:
        cache_model = (effective.provider, effective.model)
    else:
        # 只读共听仅在作者的音频配置内优先匹配作品偏好，忽略历史错绑的协作者配置。
        keys = select(AIConfig.provider, AIConfig.model).where(
            AIConfig.user_id == project.user_id, AIConfig.model_type == "audio",
        )
        if settings.audio_config_id is not None:
            keys = keys.order_by((AIConfig.id == settings.audio_config_id).desc())
        saved = (await db.execute(keys.order_by(AIConfig.is_default.desc(), AIConfig.id.desc()).limit(1))).first()
        cache_model = (saved.provider, saved.model) if saved else None
    if not is_owner or not any(c.id == settings.audio_config_id for c in configs):
        settings.audio_config_id = None
    return Selection(project.user_id, settings, configs, own, author, cache_model)


async def get_config(db, actor: int, pid: int) -> dto.ReaderCloudTtsConfigOut:
    choice = await selection(db, actor, pid)
    voices = list(
        await db.scalars(select(ReaderTtsVoice).where(ReaderTtsVoice.project_id == pid).order_by(ReaderTtsVoice.id))
    )
    effective = choice.own or choice.author
    return dto.ReaderCloudTtsConfigOut(
        settings=choice.settings,
        voices=voices,
        voice_catalog=VOICE_CATALOG,
        audio_configs=choice.configs,
        effective_audio_source="own" if choice.own else "owner" if choice.author else "none",
        effective_provider=effective.provider if effective else None,
        effective_model=effective.model if effective else None,
        effective_config_label=choice.own.name if choice.own else "作者共享音频模型" if choice.author else None,
        owner_audio_available=choice.author is not None,
    )


def check_revision(current: int, expected: int | None) -> None:
    if expected is not None and current != expected:
        raise ConflictError("配音设置已变化，请刷新后重试", extra={"code": "stale_revision"})


def check_content(current: str, expected: str | None) -> None:
    if expected is not None and current != expected:
        raise ConflictError("本章正文已修改，请刷新后重新配音", extra={"code": "reader_casting_content_changed"})


async def update_config(db, actor: int, pid: int, body: dto.ReaderCloudTtsConfigUpdate, ctx):
    project = await project_access.require_project(db, actor, pid, "ai.use", for_update=True, visibility_write=True)
    is_owner = actor == project.user_id
    if not is_owner and body.audio_config_id is not None:
        raise ForbiddenError("仅作品所有者可修改作品默认音频模型")
    row = await db.get(ReaderTtsSetting, pid, populate_existing=True)
    current = row.revision if row else 0
    check_revision(current, body.expected_revision)
    if is_owner and body.audio_config_id is not None:
        await project_ai_config.resolve_project_model(
            db,
            actor,
            pid,
            "audio",
            cipher=ctx.cipher,
            config_id=body.audio_config_id,
            allow_private=ctx.settings.allow_private_ai_endpoints,
        )
    if row is None:
        row = ReaderTtsSetting(project_id=pid)
        db.add(row)
    if is_owner:
        row.audio_config_id = body.audio_config_id
    row.sentence_pause_ms, row.paragraph_pause_ms = body.sentence_pause_ms, body.paragraph_pause_ms
    row.revision = current + 1
    await db.execute(delete(ReaderTtsVoice).where(ReaderTtsVoice.project_id == pid))
    db.add_all(ReaderTtsVoice(project_id=pid, **v.model_dump()) for v in body.voices)
    await db.commit()
    return await get_config(db, actor, pid)


async def active_task(db, actor, pid, cid):
    return await db.scalar(
        select(Task)
        .where(
            Task.project_id == pid,
            Task.chapter_id == cid,
            Task.kind == SYNTHESIZE,
            Task.status.in_(ACTIVE_TASK_STATUSES),
            task_visible_to_actor(db, actor, active_grant_required=True),
        )
        .execution_options(populate_existing=True)
    )


async def get_chapter_plan(db, actor: int, pid: int, cid: int, ai_config_id: int | None = None):
    choice = await selection(db, actor, pid, ai_config_id)
    (chapter,) = await script.load_scripts(db, pid, [cid], choice.cache_model, shared=choice.shared)
    task = await active_task(db, actor, pid, cid)
    if task:
        chapter.plan.active_task = dto.ActiveTtsTask(
            id=task.id,
            task_key=task.statistics_key,
            status=task.status,
            progress=task.progress,
            stage=task.stage,
        )
    return chapter.plan


async def chapters_summary(db, actor: int, pid: int):
    choice = await selection(db, actor, pid)
    return await script.chapters_summary(db, actor, pid, choice.cache_model, shared=choice.shared)


async def update_chapter_cues(db, actor: int, pid: int, cid: int, body: dto.ChapterCloudTtsCuesUpdate):
    await project_access.require_project(db, actor, pid, "ai.use", for_update=True, visibility_write=True)
    plan = await get_chapter_plan(db, actor, pid, cid)
    check_content(plan.content_hash, body.content_hash)
    check_revision(plan.cues_revision, body.expected_revision)
    if not {cue.start for cue in body.cues} <= {cue.start for cue in plan.cues}:
        raise BadRequestError("台词位置无效，请重新打开本章")
    row = await db.scalar(
        select(ReaderTtsChapterCue).where(
            ReaderTtsChapterCue.chapter_id == cid,
            ReaderTtsChapterCue.project_id == pid,
        )
    )
    if row is None:
        row = ReaderTtsChapterCue(project_id=pid, chapter_id=cid)
        db.add(row)
    row.content_hash, row.revision = body.content_hash, plan.cues_revision + 1
    row.cues = [c.model_dump() for c in body.cues]
    await db.commit()
    return await get_chapter_plan(db, actor, pid, cid)


async def require_chapter(db, pid, cid, expected=None):
    from app.services.scene_service import content_fingerprint

    content = await db.scalar(select(Chapter.content).where(Chapter.project_id == pid, Chapter.id == cid))
    if content is None:
        raise NotFoundError("章节不存在")
    check_content(content_fingerprint(content), expected)


async def check_quota(db, owner: int, *, minimum: int = 1) -> None:
    quota = await db.scalar(select(MediaStorageSettings.default_quota_bytes).where(MediaStorageSettings.id == 1))
    if await media_service.usage_of(db, owner) + minimum > quota:
        raise ConflictError("媒体占用超过用户配额", extra={"code": "media_quota_exceeded"})


async def preflight_audio(db, actor, pid, owner, cfg, missing: dict[str, str]) -> None:
    await check_quota(db, owner, minimum=44 * len(missing))
    identity = UsageCallIdentity(
        actor_id=actor,
        payer_id=cfg.user_id,
        project_id=pid,
        config_instance_key=cfg.instance_key,
        provider=cfg.provider,
        model=cfg.model,
        model_type="audio",
        kind=USAGE_KIND,
        author_paid=owner == cfg.user_id,
    )
    await ai_media_billing.check_audio_budget(
        db,
        identity,
        chars=sum(len(t.strip()) for t in missing.values()),
        calls=len(missing),
        duration_seconds=None,
        now=datetime.now(UTC),
    )


async def _duration(audio: GeneratedAudio, settings) -> int:
    if audio.duration_ms and audio.duration_ms > 0:
        return audio.duration_ms
    try:
        async with ffmpeg.temporary_directory(prefix="reader-probe-") as tmp:
            path = tmp / "audio"
            await asyncio.to_thread(path.write_bytes, audio.data)
            return await ffmpeg.probe_audio_duration(path, settings=settings)
    except ffmpeg.FfmpegError:
        parser = parse_wav_duration_ms if audio.mime_type == "audio/wav" else parse_mp3_duration_ms
        return parser(audio.data) or max(1, round(len(audio.data) / 16))


async def cache_hit(db, pid, digest) -> dto.CloudTtsPreviewOut | None:
    row = await db.scalar(script.ready_segments(pid).where(ReaderTtsSegment.segment_hash == digest))
    return _output(row, True) if row else None


def _output(row, cached):
    return dto.CloudTtsPreviewOut(
        segment_hash=row.segment_hash,
        media_object_id=row.media_object_id,
        duration_ms=row.duration_ms,
        mime_type=row.mime_type,
        cached=cached,
    )


async def synthesize_one(ctx, bound, *, pid, cid, owner, item, write_guard, progress=None) -> dto.CloudTtsPreviewOut:
    text = item.text.strip()
    speed = round(item.speed, 2)
    digest = script.segment_hash(bound.provider_name, bound.model, item.voice_id, item.emotion, speed, text)
    async with ctx.sessionmaker() as db:
        if hit := await cache_hit(db, pid, digest):
            return hit
        await check_quota(db, owner, minimum=44)
    try:
        async with asyncio.timeout(ctx.settings.ai_request_timeout):
            audio = await bound.provider.synthesize_speech(
                text,
                bound.model,
                options=AudioOptions(voice=item.voice_id, emotion=item.emotion, speed=speed),
            )
    except ai_dispatch.VisibilityPolicyError:
        raise
    except (AIProviderError, TimeoutError):
        raise BadRequestError("语音合成失败，请检查模型和音色配置后重试") from None
    duration = await _duration(audio, ctx.settings)

    async def chunks():
        yield audio.data

    oid = str(uuid4())
    try:
        async with ctx.sessionmaker() as db:
            await media_service.store(
                db,
                owner_id=owner,
                project_id=pid,
                scope="project",
                kind="audio",
                origin=USAGE_KIND,
                object_id=oid,
                mime=audio.mime_type,
                source=chunks(),
                max_bytes=MAX_AUDIO_BYTES,
                duration_ms=duration,
                write_guard=write_guard,
            )
        async with ctx.sessionmaker.begin() as db:
            await write_guard(db)
            # 已被管理员标记删除的原件不能继续占用唯一键。
            await db.execute(
                delete(ReaderTtsSegment).where(
                    ReaderTtsSegment.project_id == pid,
                    ReaderTtsSegment.segment_hash == digest,
                    ReaderTtsSegment.media_object_id.in_(
                        select(MediaObject.id).where(MediaObject.status == "deleting")
                    ),
                )
            )
            row = ReaderTtsSegment(
                project_id=pid,
                chapter_id=cid,
                segment_hash=digest,
                media_object_id=oid,
                mime_type=audio.mime_type,
                duration_ms=duration,
                char_count=len(text),
                provider=bound.provider_name,
                model=bound.model,
                voice_id=item.voice_id,
            )
            try:
                async with db.begin_nested():
                    db.add(row)
                    await db.flush()
            except IntegrityError:
                hit = await cache_hit(db, pid, digest)
                if not hit:
                    raise
                await cleanup.mark_deleted(db, [oid])
                return hit
            if progress:
                await progress(db)
            return _output(row, False)
    except BaseException:
        # 独立媒体事务可能已经提交。若业务提交结果未知，不能误删已挂接的胜出对象。
        async with ctx.sessionmaker.begin() as db:
            if not await db.scalar(select(ReaderTtsSegment.id).where(ReaderTtsSegment.media_object_id == oid)):
                await cleanup.mark_deleted(db, [oid])
        raise


async def preview_segment(db, actor, pid, cid, body: dto.CloudTtsPreviewRequest, ctx):
    await project_access.require_project(db, actor, pid, "ai.use")
    await require_chapter(db, pid, cid)
    choice = await selection(db, actor, pid, body.ai_config_id)
    model = choice.cache_model
    if model is None:
        latest = script.ready_segments(pid).where(ReaderTtsSegment.chapter_id == cid)
        latest = latest.with_only_columns(ReaderTtsSegment.provider, ReaderTtsSegment.model)
        row = (await db.execute(latest.order_by(ReaderTtsSegment.id.desc()).limit(1))).first()
        if row:
            model = (row.provider, row.model)
    if model:
        digest = script.segment_hash(*model, body.voice_id, body.emotion, body.speed, body.text)
        if hit := await cache_hit(db, pid, digest):
            return hit
    allow_private = ctx.settings.allow_private_ai_endpoints
    binding = await project_ai_config.resolve_project_model(
        db,
        actor,
        pid,
        "audio",
        cipher=ctx.cipher,
        config_id=choice.config_id,
        allow_private=allow_private,
    )
    stamp = await ai_dispatch.read_visibility_stamp(db, pid)
    identity = authorization_service.actor_snapshot(db, actor)
    guard = collaboration_ai_guard.for_http(db, actor, binding, stamp, cipher=ctx.cipher, allow_private=allow_private)
    await db.rollback()

    async def write_guard(session):
        session.info["authenticated_actor"] = identity
        await project_access.require_project(
            session,
            actor,
            pid,
            "ai.use",
            for_update=True,
            visibility_write=True,
            grant_identity=binding.grant_identity,
        )
        await project_ai_config.revalidate_project_model(
            session, binding, cipher=ctx.cipher, allow_private=allow_private
        )
        await ai_dispatch.require_visibility_stamp(session, stamp)
        await require_chapter(session, pid, cid)

    bound = await guard.prepare_provider(
        ctx.sessionmaker,
        ctx.factory,
        request_timeout=ctx.settings.ai_request_timeout,
        usage_kind=USAGE_KIND,
        usage_chapter_id=cid,
    )
    return await synthesize_one(ctx, bound, pid=pid, cid=cid, owner=choice.owner, item=body, write_guard=write_guard)


async def enqueue(db, engine, actor, kind, params, *, needs_ai, config_id):
    from app.services import task_service

    identity = authorization_service.actor_snapshot(db, actor)
    await db.rollback()
    proof = None
    if needs_ai:
        ctx = engine.ctx
        model = await project_ai_config.preflight_project_model(
            ctx.sessionmaker,
            identity,
            params["project_id"],
            "audio",
            cipher=ctx.cipher,
            config_id=config_id,
            allow_private=ctx.settings.allow_private_ai_endpoints,
            for_task_admission=True,
        )
        proof = await prepare_task_admission(ctx, identity, kind, params, model_preflight=model)
    return await task_service.create_task(db, engine, actor, kind, params, admission=proof)


async def start_synthesize(db, engine, actor, pid, cid, body: dto.ChapterCloudTtsSynthesizeRequest):
    from app.services import task_service

    await project_access.require_project(db, actor, pid, "ai.use")
    choice = await selection(db, actor, pid, body.ai_config_id)
    (chapter,) = await script.load_scripts(db, pid, [cid], choice.cache_model, shared=choice.shared)
    plan = chapter.plan
    check_content(plan.content_hash, body.content_hash)
    counts = dict(
        total_segments=plan.total_segments, cached_segments=plan.cached_segments, missing_segments=plan.missing_segments
    )
    if not plan.missing_segments:
        return dto.CloudTtsSynthesizeOut(**counts, already_cached=True, task=None)
    task = await active_task(db, actor, pid, cid)
    if not task:
        params = dict(project_id=pid, chapter_ids=[cid], content_hashes=[plan.content_hash])
        try:
            out = await enqueue(db, engine, actor, SYNTHESIZE, params, needs_ai=True, config_id=choice.config_id)
        except ConflictError:
            task = await active_task(db, actor, pid, cid)
            if not task:
                raise
    if task:
        out = await task_service.task_out(db, engine, task)
    return dto.CloudTtsSynthesizeOut(**counts, already_cached=False, task=out)

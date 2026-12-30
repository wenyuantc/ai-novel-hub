"""按句提交可共听的缓存，成品与任务成功终态一起发布。"""

import asyncio
from contextlib import aclosing
from dataclasses import asdict, dataclass
from functools import partial
from uuid import uuid4

from sqlalchemy import select, update

from app.core.errors import AppError, BadRequestError, ConflictError
from app.media import access, cleanup, ffmpeg
from app.media import service as media
from app.models import AIConfig, ReaderTtsSetting, Task
from app.models import ReaderAudiobookExport as Export
from app.models.media import MediaObject
from app.services import ai_dispatch, collaboration_ai_guard, project_access, project_ai_config
from app.services import reader_audiobook_service as books
from app.services import reader_cloud_tts_service as cloud
from app.services import reader_script_service as script
from app.services.collaboration_task_access import bind_task_grant, cached_audiobook
from app.services.task_engine.execution_identity import TaskExecutionIdentity, matches_running, require_write_execution
from app.services.task_engine.registry import TaskSpec, register


@dataclass
class ReaderJob:
    execution: TaskExecutionIdentity
    guard: collaboration_ai_guard.SendGuard
    owner: int
    chapters: list[script.ChapterScript]
    sentence_pause_ms: int
    paragraph_pause_ms: int
    rendered: ffmpeg.AudiobookRenderResult | None = None
    result: dict | None = None

    async def require_write(self, db):
        await self.guard.require_task_write(db)
        if self.execution.kind == cloud.EXPORT:
            await project_access.require_project(
                db,
                self.execution.actor_id,
                self.execution.project_id,
                "export",
                grant_identity=self.execution.grant_identity,
            )

    async def require_source(self, db, *, plan):
        await self.require_write(db)
        await cloud.require_chapter(db, self.execution.project_id, plan.chapter_id, plan.content_hash)


async def _scripts(db, actor, params, model, *, shared=False):
    pid = params["project_id"]
    if model is None:
        choice = await cloud.selection(db, actor, pid, params.get("ai_config_id"))
        chapters = await script.load_scripts(db, pid, params["chapter_ids"], choice.cache_model, shared=choice.shared)
    else:
        chapters = await script.load_scripts(db, pid, params["chapter_ids"], model, shared=shared)
    if [c.plan.chapter_id for c in chapters] != params["chapter_ids"]:
        raise ConflictError("章节顺序已变化，请重新选择章节")
    for chapter, expected in zip(chapters, params["content_hashes"], strict=True):
        cloud.check_content(chapter.plan.content_hash, expected)
    if not all(c.plan.total_segments for c in chapters):
        raise BadRequestError("所选章节没有可朗读的正文")
    if model is None and any(c.plan.missing_segments for c in chapters):
        raise BadRequestError(books.MISSING)
    return chapters


async def _copy_segment(ctx, job, oid, target):
    async with ctx.sessionmaker() as db:
        obj = await access.resolve(db, oid, actor_id=job.execution.actor_id)
        if obj.project_id != job.execution.project_id or obj.kind != "audio":
            raise BadRequestError("句段音频已失效，请重新合成")
        stream = await media.open_range(db, obj)
    async with aclosing(stream):
        with target.open("wb") as handle:
            async for chunk in stream:
                await asyncio.to_thread(handle.write, chunk)


async def _render(ctx, job):
    data = job.execution.input
    fmt = data["request"]["format"]
    async with ffmpeg.temporary_directory(prefix="reader-book-") as work:
        chapters, paths = [], {}
        for chapter in job.chapters:
            parts = []
            for segment in chapter.plan.segments:
                oid = segment.media_object_id
                if oid not in paths:
                    paths[oid] = work / f"{len(paths)}.audio"
                    await _copy_segment(ctx, job, oid, paths[oid])
                parts.append(
                    ffmpeg.AudiobookSegment(
                        paths[oid],
                        segment.text,
                        segment.paragraph_start,
                        segment.speaker,
                    )
                )
            chapters.append(
                ffmpeg.AudiobookChapterAudio(
                    chapter.plan.chapter_id,
                    chapter.chapter_no,
                    chapter.title,
                    parts,
                )
            )
        target = work / f"book.{fmt}"
        result = await ffmpeg.render_audiobook(
            chapters,
            target,
            book_title=data["title"],
            output_format=fmt,
            sentence_pause_ms=job.sentence_pause_ms,
            paragraph_pause_ms=job.paragraph_pause_ms,
            settings=ctx.settings,
        )

        async def chunks():
            with target.open("rb") as handle:
                while block := await asyncio.to_thread(handle.read, 256 * 1024):
                    yield block

        async with ctx.sessionmaker() as db:
            await media.store(
                db,
                owner_id=job.owner,
                project_id=job.execution.project_id,
                scope="project",
                kind="audio",
                origin=cloud.EXPORT,
                mime="audio/mpeg" if fmt == "mp3" else "audio/mp4",
                object_id=data["object_id"],
                source=chunks(),
                duration_ms=result.duration_ms,
                max_bytes=(await asyncio.to_thread(target.stat)).st_size,
                write_guard=job.require_write,
            )
        return result


async def _progress(db, execution, stage):
    await db.execute(
        update(Task)
        .where(
            Task.id == execution.task_id,
            Task.execution_key == execution.execution_key,
            Task.status == "running",
        )
        .values(**stage)
    )


async def _fill(ctx, job):
    execution = job.execution
    total = sum(c.plan.total_segments for c in job.chapters)
    count = 0
    for chapter in job.chapters:
        plan = chapter.plan
        bound = None
        for segment in plan.segments:
            count += 1
            if segment.cached:
                continue
            if bound is None:
                bound = await job.guard.prepare_provider(
                    ctx.sessionmaker,
                    ctx.factory,
                    request_timeout=ctx.settings.ai_request_timeout,
                    usage_kind=cloud.USAGE_KIND,
                    usage_chapter_id=plan.chapter_id,
                )
            stage = {
                "stage": f"正在合成第 {count}/{total} 句",
                "progress": count * (80 if execution.kind == cloud.EXPORT else 99) // total,
            }
            verify = partial(job.require_source, plan=plan)
            async with ctx.sessionmaker() as db:
                await verify(db)
            hit = await cloud.synthesize_one(
                ctx,
                bound,
                pid=execution.project_id,
                cid=plan.chapter_id,
                owner=job.owner,
                item=segment,
                write_guard=verify,
                progress=partial(_progress, execution=execution, stage=stage),
            )
            segment.media_object_id, segment.duration_ms, segment.cached = hit.media_object_id, hit.duration_ms, True
            yield "stage", stage


class ReaderHandler:
    kinds = (cloud.SYNTHESIZE, cloud.EXPORT)
    admission_preflight_aware = True
    admission_model_type = "audio"
    non_ai_admission = True
    collaboration_execution_ready = True
    execution_identity_aware = True
    atomic_finalization = True

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params, admission=None, accepted_model=None):
        pid = params["project_id"]
        exporting = kind == cloud.EXPORT
        project = await project_access.require_project(
            db,
            user_id,
            pid,
            "export" if exporting else "ai.use",
            for_update=True,
            visibility_write=True,
        )
        payload = {"request": params}
        model = None
        if accepted_model is not None:
            if (
                admission.binding != accepted_model
                or accepted_model.model_type != "audio"
                or (accepted_model.actor_id, accepted_model.project_id) != (user_id, pid)
                or (exporting and not params["synthesize_missing"])
            ):
                raise ConflictError("音频模型绑定已变化，请重新发起")
            model = admission.config.provider, admission.config.model
        elif exporting:
            _, access_out, member = await project_access.resolve_access(db, user_id, pid)
            grant = (member.invitation_id, member.revision) if access_out.is_collaborator else None
            payload = bind_task_grant(payload, grant)
            payload["_local_media"] = {"project_owner_id": project.user_id}
        else:
            raise BadRequestError("请选择音频模型")
        chapters = await _scripts(
            db, user_id, params, model, shared=accepted_model is not None and accepted_model.source == "owner",
        )
        missing = {s.segment_hash: s.text for c in chapters for s in c.plan.segments if not s.cached}
        if missing:
            await cloud.preflight_audio(db, user_id, pid, project.user_id, admission.config, missing)
        if not exporting:
            cid = chapters[0].plan.chapter_id
            return TaskSpec(pid, cid, f"reader.tts:{pid}:{cid}", f"阅读器语音合成 · {chapters[0].title}", payload)
        await cloud.check_quota(db, project.user_id)
        title = (
            params["title"]
            or (
                f"{project.title}（第{chapters[0].chapter_no}章）"
                if len(chapters) == 1
                else f"{project.title}（第{chapters[0].chapter_no}-{chapters[-1].chapter_no}章）"
            )[:240]
        )
        row = Export(
            project_id=pid,
            created_by_user_id=user_id,
            title=title,
            format=params["format"],
            chapter_ids=params["chapter_ids"],
            include_speaker_in_subtitles=params["include_speaker_in_subtitles"],
        )
        db.add(row)
        await db.flush()
        payload.update(export_id=row.id, object_id=str(uuid4()), title=title)
        return TaskSpec(pid, None, None, f"有声书导出 · {title}", payload, serial_key=f"reader.book:{pid}")

    async def bind_queued(self, db, task):
        if task.kind == cloud.EXPORT:
            await db.execute(update(Export).where(Export.id == task.input["export_id"]).values(task_id=task.id))

    async def build_job(self, ctx, task, *, execution):
        if not matches_running(execution, task):
            raise ConflictError("配音任务已变化")
        data = execution.input
        pid, actor = execution.project_id, execution.actor_id
        async with ctx.sessionmaker() as db:
            await require_write_execution(db, execution)
            project = await project_access.require_project(
                db,
                actor,
                pid,
                "export" if execution.kind == cloud.EXPORT else "ai.use",
                grant_identity=execution.grant_identity,
            )
            owner, model = project.user_id, None
            if cached_audiobook(task):
                binding = collaboration_ai_guard.CachedAudiobookBinding(actor, pid, owner, execution.grant_identity)
            else:
                binding = project_ai_config.deserialize_project_model(
                    data["_project_model"],
                    actor_id=actor,
                    project_id=pid,
                    project_owner_id=owner,
                )
                if not binding or binding.model_type != "audio":
                    raise ConflictError("音频模型已变化")
                config = await db.get(AIConfig, binding.config_id)
                if config is None:
                    raise ConflictError("音频模型已删除")
                model = config.provider, config.model
            guard = collaboration_ai_guard.for_task(
                execution,
                binding,
                await ai_dispatch.read_visibility_stamp(db, pid),
                cipher=ctx.cipher,
                allow_private=ctx.settings.allow_private_ai_endpoints,
            )
            await guard.require_task_write(db)
            chapters = await _scripts(
                db, actor, data["request"], model, shared=model is not None and binding.source == "owner",
            )
            settings = await db.get(ReaderTtsSetting, pid)
            job = ReaderJob(
                execution,
                guard,
                owner,
                chapters,
                settings.sentence_pause_ms if settings else 220,
                settings.paragraph_pause_ms if settings else 480,
            )
            if execution.kind == cloud.EXPORT:
                updated = await db.execute(
                    update(Export)
                    .where(
                        Export.id == data["export_id"],
                        Export.task_id == task.id,
                        Export.project_id == pid,
                        Export.status == "queued",
                    )
                    .values(status="running")
                )
                if updated.rowcount != 1:
                    raise ConflictError("有声书记录已变化")
                await db.commit()
            return job

    async def run(self, job, ctx):
        try:
            async with aclosing(_fill(ctx, job)) as events:
                async for event in events:
                    yield event
            if job.execution.kind == cloud.EXPORT:
                yield "stage", {"stage": "正在拼接有声书", "progress": 85}
                job.rendered = await _render(ctx, job)
                job.result = {"export_id": job.execution.input["export_id"], "duration_ms": job.rendered.duration_ms}
            else:
                job.result = {
                    "chapter_id": job.execution.chapter_id,
                    "total_segments": job.chapters[0].plan.total_segments,
                }
            yield "done", job.result
        except ai_dispatch.VisibilityPolicyError:
            raise
        except AppError as exc:
            yield "error", {"detail": exc.detail}

    async def verify_event(self, db, task, *, job, execution, current_execution, event, data):
        if (
            job.execution != execution
            or execution != current_execution
            or not matches_running(execution, task)
            or event not in ("stage", "done", "flush", "error")
            or (event == "done" and data != job.result)
        ):
            raise ConflictError("配音任务执行身份已变化")
        await job.require_write(db)

    def stream_guard(self, job, **kwargs):
        return job.guard

    async def verify_finalization(self, db, task, *, job, execution, current_execution, status, result, text):
        if job is None or status != "succeeded" or not result or result != job.result or text:
            raise ConflictError("配音任务结果不匹配")
        await self.verify_event(
            db, task, job=job, execution=execution, current_execution=current_execution, event="done", data=result
        )
        if execution.kind != cloud.EXPORT:
            return
        data = execution.input
        row = await db.get(Export, data["export_id"], with_for_update=True)
        obj = await access.ready_object(db, data["object_id"])
        if (
            not row
            or row.task_id != task.id
            or row.status != "running"
            or row.project_id != execution.project_id
            or obj.project_id != row.project_id
            or obj.owner_user_id != job.owner
            or obj.source != cloud.EXPORT
        ):
            raise ConflictError("有声书成品已变化")
        book = job.rendered
        row.status, row.audio_object_id, row.duration_ms = "succeeded", obj.id, book.duration_ms
        row.chapter_marks = [asdict(mark) for mark in book.chapter_marks]
        include = row.include_speaker_in_subtitles
        row.srt_text = ffmpeg.build_srt_subtitles(book.entries, include_speaker=include)
        row.lrc_text = ffmpeg.build_lrc_subtitles(
            book.entries,
            book_title=row.title,
            chapters=book.chapter_marks,
            include_speaker=include,
        )
        await db.flush()

    def progress(self, task, text):
        return task.progress

    async def on_abort(self, ctx, task, *, execution=None):
        # 取消可能发生在领取前。所有失败路径都在任务终态事务内处理，已发布的句段保留。
        pass


async def finalize_failure(db, task, status):
    data = task.input
    row = await db.scalar(
        select(Export)
        .where(
            Export.task_id == task.id,
            Export.project_id == task.project_id,
            Export.id == data.get("export_id"),
            Export.status.in_(("queued", "running")),
        )
        .with_for_update()
    )
    if row is None:
        return
    row.status = "cancelled" if status == "cancelled" else "failed"
    row.error_detail = ("有声书导出已取消" if status == "cancelled" else task.error or "有声书导出已中断")[:500]
    oid = await db.scalar(
        select(MediaObject.id).where(
            MediaObject.id == data.get("object_id"),
            MediaObject.project_id == task.project_id,
            MediaObject.source == cloud.EXPORT,
            MediaObject.kind == "audio",
        )
    )
    if oid:
        await cleanup.mark_deleted(db, [oid])


register(ReaderHandler())

"""有声书的导出、下载权限和成品生命周期。"""

from typing import Literal
from urllib.parse import quote

from fastapi import Response
from sqlalchemy import case, func, select

from app.core.errors import BadRequestError, ConflictError, ForbiddenError, NotFoundError
from app.media import cleanup, ffmpeg
from app.models import ReaderAudiobookExport as Export
from app.models import Task
from app.schemas import reader_tts as dto
from app.services import project_access
from app.services import reader_cloud_tts_service as cloud
from app.services import reader_script_service as script
from app.services.agent.export_reads import capture_document_access, verify_document_access

MISSING = "所选章节还有未合成的句段，请先合成或仅选择已就绪章节"


async def _exports(db, pid, actor: int, export_id=None):
    # 列表只投影字幕是否存在，避免把整本书的两套字幕加载到内存；非本人任务不暴露 task_id/task_key。
    columns = [getattr(Export, name) for name in dto.AudiobookExportOut.model_fields
               if name not in {"task_id", "task_key", "has_srt", "has_lrc"}]
    mine = Task.user_id == actor
    query = select(
        *columns,
        case((mine, Export.task_id), else_=None).label("task_id"),
        case((mine, Task.statistics_key), else_=None).label("task_key"),
        (func.length(Export.srt_text) > 0).label("has_srt"), (func.length(Export.lrc_text) > 0).label("has_lrc"),
    ).outerjoin(Task, Task.id == Export.task_id).where(Export.project_id == pid)
    if export_id is not None:
        query = query.where(Export.id == export_id)
    rows = await db.execute(query.order_by(Export.created_at.desc(), Export.id.desc()))
    return [dto.AudiobookExportOut.model_validate(r) for r in rows.mappings()]


async def list_exports(db, actor, pid):
    await project_access.require_project(db, actor, pid, "content.read")
    return await _exports(db, pid, actor)


async def create_export(db, engine, actor, pid, body: dto.AudiobookExportCreateRequest):
    await project_access.require_project(db, actor, pid, "export")
    choice = await cloud.selection(db, actor, pid, body.ai_config_id)
    chapters = await script.load_scripts(db, pid, body.chapter_ids, choice.cache_model, shared=choice.shared)
    if not all(c.plan.total_segments for c in chapters):
        raise BadRequestError("请选择已写且有可朗读正文的章节")
    missing = any(c.plan.missing_segments for c in chapters)
    if missing:
        if not body.synthesize_missing:
            raise BadRequestError(MISSING)
        await project_access.require_project(db, actor, pid, "ai.use")
    ffmpeg.require_available(settings=engine.ctx.settings)
    params = body.model_dump()
    params.update(project_id=pid, chapter_ids=[c.plan.chapter_id for c in chapters],
                  content_hashes=[c.plan.content_hash for c in chapters])
    task = await cloud.enqueue(db, engine, actor, cloud.EXPORT, params, needs_ai=missing, config_id=choice.config_id)
    eid = await db.scalar(select(Export.id).where(Export.project_id == pid, Export.task_id == task.id))
    await project_access.require_project(db, actor, pid, "export")
    if eid is None or not (rows := await _exports(db, pid, actor, eid)):
        raise NotFoundError("有声书记录不存在")
    return dto.AudiobookExportCreateOut(export=rows[0], task=task)


async def delete_export(db, actor, pid, eid):
    _, access, _ = await project_access.resolve_access(db, actor, pid, for_update=True)
    row = await db.scalar(select(Export).where(Export.project_id == pid, Export.id == eid).with_for_update())
    if not row:
        raise NotFoundError("有声书记录不存在")
    if not access.can_edit_content and not (access.can_export and row.created_by_user_id == actor):
        raise ForbiddenError("当前作品没有执行该操作的权限")
    if row.status in ("queued", "running"):
        raise ConflictError("请先取消正在进行的有声书导出任务")
    if row.audio_object_id:
        await cleanup.mark_deleted(db, [row.audio_object_id])
    await db.delete(row)
    await db.commit()


async def download_subtitles(db, actor, pid, eid, fmt: Literal["srt", "lrc"]) -> Response:
    capture = await capture_document_access(db, actor, pid, [])
    column = Export.srt_text if fmt == "srt" else Export.lrc_text
    row = (await db.execute(select(Export.status, Export.title, column).where(
        Export.project_id == pid, Export.id == eid,
    ))).first()
    if not row:
        raise NotFoundError("有声书记录不存在")
    status, title, text = row
    if status != "succeeded":
        raise BadRequestError("有声书尚未导出成功")
    name = "".join(ch if ch.isprintable() and ch not in '/\\:*?"<>|' else "_" for ch in title)
    disposition = f"attachment; filename=\"audiobook.{fmt}\"; filename*=UTF-8''{quote(name, safe='')}.{fmt}"
    response = Response(text, media_type="text/plain", headers={
        "Cache-Control": "private, no-store", "Content-Disposition": disposition,
    })
    await verify_document_access(db, capture)
    return response

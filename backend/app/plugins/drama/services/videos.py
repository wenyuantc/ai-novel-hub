"""分镜视频的持久历史。写操作在作品授权锁内完成，不依赖任务历史存在。"""

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import ConflictError, NotFoundError
from app.media.cleanup import mark_deleted
from app.models import Project, Task
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaEpisode, DramaSeries, DramaShot
from app.plugins.drama.services.episodes import get_episode
from app.plugins.drama.settings import get_drama_settings
from app.plugins.drama.video_models import DramaShotVideo
from app.plugins.drama.video_schemas import VideoOut

ACTIVE = {"pending", "generating"}


async def require_object(db, project_id, object_id, kind, *, parent_id=None):
    owner = select(Project.user_id).where(Project.id == project_id).scalar_subquery()
    obj = await db.scalar(select(MediaObject).where(
        MediaObject.id == object_id, MediaObject.project_id == project_id,
        MediaObject.owner_user_id == owner, MediaObject.scope == "project", MediaObject.plugin_id == "drama",
        MediaObject.kind == kind, MediaObject.parent_id == parent_id, MediaObject.status == "ready",
        MediaObject.deleted_at.is_(None),
    ))
    if obj is None:
        raise ConflictError("本作品的视频或海报文件不可用", extra={"code": "drama_video_reference_invalid"})
    return obj


async def require_capacity(db: AsyncSession, shot_id: int) -> None:
    cfg = await get_drama_settings(db)
    count = await db.scalar(select(func.count()).select_from(DramaShotVideo).where(DramaShotVideo.shot_id == shot_id))
    if count >= cfg.max_videos_per_shot:
        raise ConflictError(
            f"每条分镜最多保留 {cfg.max_videos_per_shot} 个视频版本，请先删除旧版本",
            extra={"code": "video_history_full"},
        )


async def scoped_shot(db, actor, shot_id, *, write=False):
    eid = await db.scalar(select(DramaShot.episode_id).where(DramaShot.id == shot_id))
    if eid is None:
        raise NotFoundError("分镜不存在")
    series, episode = await get_episode(db, actor, eid, "content.edit" if write else "content.read")
    shot = await db.get(DramaShot, shot_id, populate_existing=True)
    if shot is None or shot.episode_id != episode.id:
        raise NotFoundError("分镜不存在")
    return series, episode, shot


async def list_shot(db, actor, shot_id):
    await scoped_shot(db, actor, shot_id)
    rows = await db.scalars(select(DramaShotVideo).where(DramaShotVideo.shot_id == shot_id)
                            .order_by(DramaShotVideo.id.desc()))
    return [VideoOut.model_validate(row) for row in rows]


async def list_episode(db, actor, episode_id):
    await get_episode(db, actor, episode_id)
    rows = await db.scalars(select(DramaShotVideo).join(DramaShot).where(DramaShot.episode_id == episode_id)
                            .order_by(DramaShot.position, DramaShotVideo.id.desc()))
    return [VideoOut.model_validate(row) for row in rows]


async def _editable(db, actor, version_id):
    shot_id = await db.scalar(select(DramaShotVideo.shot_id).where(DramaShotVideo.id == version_id))
    if shot_id is None:
        raise NotFoundError("视频版本不存在")
    series, _, shot = await scoped_shot(db, actor, shot_id, write=True)
    row = await db.get(DramaShotVideo, version_id, populate_existing=True)
    if row is None or row.shot_id != shot.id:
        raise NotFoundError("视频版本不存在")
    return series, row


async def select_video(db, actor, version_id):
    series, row = await _editable(db, actor, version_id)
    if row.status != "ready":
        raise ConflictError("只能选用已生成的视频")
    await require_object(db, series.project_id, row.media_object_id, "video")
    if not row.is_selected:
        await db.execute(update(DramaShotVideo).where(DramaShotVideo.shot_id == row.shot_id,
                                                    DramaShotVideo.is_selected).values(is_selected=False))
        row.is_selected = True
        await db.flush()
        await db.refresh(row)
    result = VideoOut.model_validate(row)
    await db.commit()
    return result


async def discard_media(db, project_id, rows):
    """调用方持作品写锁；异常引用不得导致删除另一作品文件。"""
    roots = []
    owner = select(Project.user_id).where(Project.id == project_id).scalar_subquery()
    for row in rows:
        candidates = [(row.media_object_id, "video", True), (row.poster_object_id, "image", True)]
        # 媒体传输成功、业务关联确认前失联的收据也属于本版本，删除历史时一并回收。
        candidates.append((row.params.get("poster_storage_id"), "image", False))
        if row.job_id:
            job = await db.get(AiExternalJob, row.job_id)
            if job is not None and job.project_id == project_id and job.owner_ref == f"drama.shot_video:{row.id}":
                candidates.append((job.result_object_id, "video", False))
        for identifier, kind, required in candidates:
            if identifier is None:
                continue
            stored = await db.get(MediaObject, identifier)
            if stored is None and not required:
                continue
            obj = await db.scalar(select(MediaObject).where(
                MediaObject.id == identifier, MediaObject.project_id == project_id,
                MediaObject.owner_user_id == owner, MediaObject.scope == "project",
                MediaObject.plugin_id == "drama", MediaObject.kind == kind, MediaObject.parent_id.is_(None),
            ))
            if obj is None:
                raise ConflictError("视频媒体归属异常，无法删除", extra={"code": "drama_video_reference_invalid"})
            roots.append(identifier)
    if roots:
        await mark_deleted(db, list(dict.fromkeys(roots)))


async def delete_video(db, actor, version_id):
    series, row = await _editable(db, actor, version_id)
    if row.status in ACTIVE:
        raise ConflictError("视频正在生成，请先取消任务")
    # 导出已冻结的版本和原件必须保留到该轮任务结束，切换选定版本不改变旧快照。
    exports = await db.execute(select(DramaExport.shot_video_ids, DramaExport.params)
        .join(DramaEpisode, DramaEpisode.id == DramaExport.episode_id)
        .join(DramaSeries, DramaSeries.id == DramaEpisode.series_id)
        .join(Task, Task.id == DramaExport.task_id)
        .where(DramaSeries.project_id == series.project_id, Task.project_id == series.project_id,
               Task.kind == "drama.merge", Task.status.in_(("queued", "running", "paused")),
               DramaExport.status.in_(("pending", "processing"))))
    for ids, params in exports:
        if row.id in ids or row.media_object_id in params.get("object_ids", []):
            raise ConflictError("该视频正在用于成片导出，请先取消导出任务后再删除")
    from app.plugins.drama.services.media_lifecycle import require_shot_media_not_used_by_lip_sync

    await require_shot_media_not_used_by_lip_sync(
        db,
        series.project_id,
        shot_ids={row.shot_id},
        shot_video_ids={row.id},
        media_object_ids={row.media_object_id} if row.media_object_id else set(),
    )
    selected, shot_id = row.is_selected, row.shot_id
    await discard_media(db, series.project_id, [row])
    await db.delete(row)
    await db.flush()
    if selected:
        latest = await db.scalar(select(DramaShotVideo).where(DramaShotVideo.shot_id == shot_id,
                                                             DramaShotVideo.status == "ready")
                                 .order_by(DramaShotVideo.id.desc()).limit(1))
        if latest is not None:
            latest.is_selected = True
    await db.commit()


def project_versions(project_id):
    return (select(DramaShotVideo).join(DramaShot).join(DramaEpisode).join(DramaSeries)
            .where(DramaSeries.project_id == project_id))

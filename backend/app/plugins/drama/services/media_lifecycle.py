"""父级删除在作品写锁内清理媒体；活动制作须先显式取消。"""

from sqlalchemy import select

from app.core.errors import ConflictError
from app.media.cleanup import mark_deleted
from app.models import Project, Task
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaEpisode, DramaShot
from app.plugins.drama.video_models import DramaShotVideo


async def require_shot_media_not_used_by_lip_sync(
    db,
    project_id: int,
    *,
    series_id: int | None = None,
    shot_ids: set[int] | None = None,
    shot_video_ids: set[int] | None = None,
    media_object_ids: set[str] | None = None,
) -> None:
    """阻止删除仍被活动或可续等对口型任务引用的分镜视频、镜头或剧集（409）。"""
    shots = shot_ids or set()
    shot_videos = shot_video_ids or set()
    media_ids = {oid for oid in (media_object_ids or set()) if isinstance(oid, str) and oid}

    tasks = list(
        await db.scalars(
            select(Task).where(
                Task.project_id == project_id,
                Task.kind.in_(("drama.canvas_lip_sync", "drama.canvas_video_enhance")),
                Task.status.in_(("queued", "running", "paused")),
            )
        )
    )
    for task in tasks:
        payload = task.input if isinstance(task.input, dict) else {}
        req = payload.get("request") if isinstance(payload.get("request"), dict) else {}
        if (
            (series_id is not None and req.get("series_id") == series_id)
            or (shots and payload.get("source_shot_id") in shots)
            or (shot_videos and payload.get("source_shot_video_id") in shot_videos)
            or (media_ids and payload.get("source_video_object_id") in media_ids)
        ):
            label = "视频画质增强" if task.kind == "drama.canvas_video_enhance" else "对口型"
            raise ConflictError(f"该分镜视频正被画布{label}任务使用，请先取消{label}任务后再删除或替换")

    # 若存在尚未收尾的可续等外部对口型/视频后处理台账（created/submitting/submitted），同样保护真实源媒体不被回收。
    if media_ids:
        jobs = list(
            await db.scalars(
                select(AiExternalJob).where(
                    AiExternalJob.project_id == project_id,
                    AiExternalJob.kind.in_(("lip_sync", "video_tool")),
                    AiExternalJob.state.in_(("created", "submitting", "submitted")),
                )
            )
        )
        for job in jobs:
            req = job.request if isinstance(job.request, dict) else {}
            inputs = req.get("inputs") if isinstance(req.get("inputs"), dict) else {}
            if inputs.get("video_object_id") in media_ids:
                label = "视频画质增强" if job.kind == "video_tool" else "对口型"
                raise ConflictError(f"该分镜视频正被可续等的画布{label}任务引用，请先取消任务后再删除或替换")


async def require_idle(db, project_id, *, series_id=None, episode_ids=None, shot_ids=None):
    tasks = await db.scalars(select(Task).where(
        Task.project_id == project_id, Task.status.in_(("queued", "running", "paused")),
        Task.kind.in_(("drama.image", "drama.video", "drama.merge")),
    ))
    episodes, shots = set(episode_ids or ()), set(shot_ids or ())
    for task in tasks:
        request = (task.input or {}).get("request", {})
        if not isinstance(request, dict):
            raise ConflictError("短剧媒体任务信息异常，请先核对任务")
        if ((series_id is not None and request.get("series_id") == series_id)
                or request.get("episode_id") in episodes
                or shots.intersection(request.get("shot_ids", []))):
            raise ConflictError("素材图片、分镜视频或成片正在制作，请先取消任务后再删除或替换")

    affected_shots = set(shots)
    if episodes:
        affected_shots.update(
            await db.scalars(select(DramaShot.id).where(DramaShot.episode_id.in_(episodes)))
        )
    shot_video_ids: set[int] = set()
    media_object_ids: set[str] = set()
    if affected_shots:
        rows = (
            await db.execute(
                select(DramaShotVideo.id, DramaShotVideo.media_object_id).where(
                    DramaShotVideo.shot_id.in_(affected_shots)
                )
            )
        ).all()
        for sv_id, m_oid in rows:
            shot_video_ids.add(sv_id)
            if isinstance(m_oid, str) and m_oid:
                media_object_ids.add(m_oid)
    await require_shot_media_not_used_by_lip_sync(
        db,
        project_id,
        series_id=series_id,
        shot_ids=affected_shots,
        shot_video_ids=shot_video_ids,
        media_object_ids=media_object_ids,
    )


async def discard_shots(db, project_id, shot_ids):
    from app.plugins.drama.services.videos import discard_media

    ids = list(shot_ids)
    await require_idle(db, project_id, shot_ids=ids)
    rows = list(await db.scalars(select(DramaShotVideo).where(DramaShotVideo.shot_id.in_(ids))))
    await discard_media(db, project_id, rows)


async def _discard_exports(db, project_id, episode_ids):
    owner = select(Project.user_id).where(Project.id == project_id).scalar_subquery()
    rows = await db.scalars(select(DramaExport).where(DramaExport.episode_id.in_(episode_ids)))
    roots = []
    for row in rows:
        if row.media_object_id is None:
            continue
        obj = await db.scalar(select(MediaObject).where(
            MediaObject.id == row.media_object_id, MediaObject.project_id == project_id,
            MediaObject.owner_user_id == owner, MediaObject.scope == "project", MediaObject.plugin_id == "drama",
            MediaObject.kind == "video", MediaObject.parent_id.is_(None), MediaObject.source == "drama_export",
        ))
        if obj is None:
            raise ConflictError("成片的媒体归属异常，无法删除")
        roots.append(obj.id)
    if roots:
        await mark_deleted(db, roots)


async def discard_episodes(db, project_id, episode_ids, *, series_id=None):
    ids = list(episode_ids)
    await require_idle(db, project_id, series_id=series_id, episode_ids=ids)
    shots = list(await db.scalars(select(DramaShot.id).where(DramaShot.episode_id.in_(ids))))
    await discard_shots(db, project_id, shots)
    await _discard_exports(db, project_id, ids)


async def discard_series(db, series):
    from app.plugins.drama.services.canvas import discard_series_canvases

    await discard_series_canvases(db, series)
    episodes = await db.scalars(select(DramaEpisode.id).where(DramaEpisode.series_id == series.id))
    await discard_episodes(db, series.project_id, episodes, series_id=series.id)

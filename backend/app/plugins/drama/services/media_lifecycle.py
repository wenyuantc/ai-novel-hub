"""父级删除在作品写锁内清理媒体；活动制作须先显式取消。"""

from sqlalchemy import select

from app.core.errors import ConflictError
from app.media.cleanup import mark_deleted
from app.models import Project, Task
from app.models.media import MediaObject
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaEpisode, DramaShot
from app.plugins.drama.video_models import DramaShotVideo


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

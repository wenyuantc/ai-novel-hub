"""视频历史读取、选用和删除。生成统一走剧集任务受理入口。"""

from fastapi import APIRouter, Response

from app.core.deps import CurrentUser, DbDep, EditorUser
from app.plugins.drama.api.episodes import ResourceId
from app.plugins.drama.services import videos
from app.plugins.drama.video_schemas import SelectVideo, VideoOut

router = APIRouter(prefix="/plugins/drama", tags=["短剧视频"])


@router.get("/shots/{shot_id}/videos", response_model=list[VideoOut])
async def shot_videos(shot_id: ResourceId, user: CurrentUser, db: DbDep):
    return await videos.list_shot(db, user.id, shot_id)


@router.get("/episodes/{episode_id}/videos", response_model=list[VideoOut])
async def episode_videos(episode_id: ResourceId, user: CurrentUser, db: DbDep):
    return await videos.list_episode(db, user.id, episode_id)


@router.patch("/shot-videos/{version_id}", response_model=VideoOut)
async def select_video(version_id: ResourceId, body: SelectVideo, user: EditorUser, db: DbDep):
    return await videos.select_video(db, user.id, version_id)


@router.delete("/shot-videos/{version_id}", status_code=204)
async def delete_video(version_id: ResourceId, user: EditorUser, db: DbDep):
    await videos.delete_video(db, user.id, version_id)
    return Response(status_code=204)

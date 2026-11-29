from fastapi import APIRouter, Response

from app.core.deps import CurrentUser, DbDep, EditorUser
from app.plugins.drama.api.episodes import ResourceId
from app.plugins.drama.export_schemas import ExportOut
from app.plugins.drama.services import exports

router = APIRouter(prefix="/plugins/drama", tags=["短剧成片"])


@router.get("/episodes/{episode_id}/exports", response_model=list[ExportOut])
async def episode_exports(episode_id: ResourceId, user: CurrentUser, db: DbDep):
    return await exports.history(db, user.id, episode_id)


@router.delete("/exports/{export_id}", status_code=204)
async def delete_export(export_id: ResourceId, user: EditorUser, db: DbDep):
    await exports.delete_export(db, user.id, export_id)
    return Response(status_code=204)

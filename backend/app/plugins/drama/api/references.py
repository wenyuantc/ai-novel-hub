from typing import Annotated

from fastapi import APIRouter, Query, Response

from app.core.deps import CurrentUser, DbDep, TaskEngineDep
from app.plugins.drama.api.episodes import ResourceId
from app.plugins.drama.services import references

router = APIRouter(prefix="/plugins/drama", tags=["短剧参考图"])


@router.get("/shots/{shot_id}/references")
async def shot_references(
    shot_id: ResourceId,
    user: CurrentUser,
    db: DbDep,
    engine: TaskEngineDep,
    response: Response,
    ai_config_id: Annotated[int | None, Query(ge=1)] = None,
):
    response.headers["Cache-Control"] = "private, no-store"
    return await references.preview(db, user.id, shot_id, ai_config_id=ai_config_id, ctx=engine.ctx)

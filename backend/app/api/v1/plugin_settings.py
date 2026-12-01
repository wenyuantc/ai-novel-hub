from fastapi import APIRouter, Response

from app.core.deps import CurrentUser, DbDep
from app.plugins import settings
from app.schemas.feature_plugins import PluginPublicSettingsOut

router = APIRouter(prefix="/plugins", tags=["plugins"])


@router.get("/{plugin_id}/settings")
async def read_plugin_settings(
    plugin_id: str, user: CurrentUser, db: DbDep, response: Response,
) -> PluginPublicSettingsOut:
    response.headers["Cache-Control"] = "no-store"
    return await settings.get_public_settings(db, plugin_id)

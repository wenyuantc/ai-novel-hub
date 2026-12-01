from typing import Annotated

from fastapi import APIRouter, Depends, Response

from app.core.deps import DbDep, TaskEngineDep, require_permission
from app.models import User
from app.plugins import settings, state
from app.schemas.feature_plugins import (
    PluginListOut,
    PluginSettingsOut,
    PluginSettingsUpdate,
    PluginStateOut,
    PluginUpdate,
)
from app.services.authorization_service import AuthenticatedActor

PermissionPluginsRead = Annotated[User, Depends(require_permission("plugins.read"))]
PermissionPluginsUpdate = Annotated[User, Depends(require_permission("plugins.update"))]

router = APIRouter(prefix="/admin/plugins", tags=["admin"])


@router.get("")
async def list_plugins(user: PermissionPluginsRead, db: DbDep, response: Response) -> PluginListOut:
    response.headers["Cache-Control"] = "no-store"
    return PluginListOut(items=await state.list_states(db))


@router.patch("/{plugin_id}")
async def update_plugin(
    plugin_id: str, body: PluginUpdate, db: DbDep, engine: TaskEngineDep,
    user: PermissionPluginsUpdate, response: Response,
) -> PluginStateOut:
    response.headers["Cache-Control"] = "no-store"
    return await state.set_enabled(db, engine, AuthenticatedActor(user.id, user.token_version), plugin_id, body)


@router.get("/{plugin_id}/settings")
async def read_plugin_settings(
    plugin_id: str, user: PermissionPluginsRead, db: DbDep, response: Response,
) -> PluginSettingsOut:
    response.headers["Cache-Control"] = "no-store"
    return await settings.get_admin_settings(db, plugin_id)


@router.patch("/{plugin_id}/settings")
async def update_plugin_settings(
    plugin_id: str, body: PluginSettingsUpdate, user: PermissionPluginsUpdate, db: DbDep, response: Response,
) -> PluginSettingsOut:
    response.headers["Cache-Control"] = "no-store"
    return await settings.update_admin_settings(
        db, AuthenticatedActor(user.id, user.token_version), plugin_id, body,
    )

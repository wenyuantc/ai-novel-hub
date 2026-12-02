"""社区插件管理 HTTP 边界；业务与持久化均交给服务层。"""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.exceptions import HTTPException

from app.community_plugins import installer_service as installer
from app.community_plugins import sources_service as sources
from app.community_plugins.github_client import GitHubFetcher
from app.core.deps import CipherDep, DbDep, SettingsDep, require_permission
from app.core.errors import AppError
from app.models import User
from app.schemas.community_plugins import (
    CommunityPluginEnabled,
    CommunityPluginInstall,
    CommunityPluginListOut,
    CommunityPluginOut,
    CommunityPluginUpdate,
    CommunityRevision,
    CommunitySourceCreate,
    CommunitySourceListOut,
    CommunitySourceOut,
    CommunitySourceUpdate,
)
from app.services.authorization_service import AuthenticatedActor

logger = logging.getLogger(__name__)


class _NoStoreRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request: Request) -> Response:
            try:
                response = await original(request)
            except (AppError, RequestValidationError, HTTPException) as exc:
                kind = AppError if isinstance(exc, AppError) else (
                    RequestValidationError if isinstance(exc, RequestValidationError) else HTTPException
                )
                response = await request.app.exception_handlers[kind](request, exc)
            except Exception:
                # 局部凭据边界不把未知第三方异常或 SQL 参数交给全局 traceback 日志。
                logger.error("社区插件管理接口发生系统错误")
                response = JSONResponse(status_code=500, content={"detail": "服务器内部错误"})
            response.headers["Cache-Control"] = "no-store"
            return response

        return handler


def _github(request: Request) -> GitHubFetcher:
    return request.app.state.community_plugin_github


ReadUser = Annotated[User, Depends(require_permission("plugins.read"))]
UpdateUser = Annotated[User, Depends(require_permission("plugins.update"))]
GitHubDep = Annotated[GitHubFetcher, Depends(_github)]
RevisionQuery = Annotated[int, Query(ge=1)]

router = APIRouter(prefix="/admin/community-plugins", tags=["admin"], route_class=_NoStoreRoute)


@router.get("/sources")
async def list_sources(user: ReadUser, db: DbDep) -> CommunitySourceListOut:
    return CommunitySourceListOut(items=await sources.list_sources(db))


@router.post("/sources", status_code=201)
async def create_source(
    body: CommunitySourceCreate, user: UpdateUser, db: DbDep, cipher: CipherDep,
) -> CommunitySourceOut:
    return await sources.create_source(db, AuthenticatedActor(user.id, user.token_version), cipher, body)


@router.patch("/sources/{source_id}")
async def update_source(
    source_id: int, body: CommunitySourceUpdate, user: UpdateUser, db: DbDep, cipher: CipherDep,
) -> CommunitySourceOut:
    return await sources.update_source(
        db, AuthenticatedActor(user.id, user.token_version), cipher, source_id, body,
    )


@router.delete("/sources/{source_id}", status_code=204)
async def delete_source(source_id: int, revision: RevisionQuery, user: UpdateUser, db: DbDep) -> Response:
    await sources.delete_source(db, AuthenticatedActor(user.id, user.token_version), source_id, revision)
    return Response(status_code=204)


@router.post("/sources/{source_id}/sync")
async def sync_source(
    source_id: int, body: CommunityRevision, user: UpdateUser, db: DbDep, cipher: CipherDep, github: GitHubDep,
) -> CommunitySourceOut:
    return await sources.sync_source(
        db, AuthenticatedActor(user.id, user.token_version), cipher, github, source_id, body.revision,
    )


@router.get("")
async def list_installed(user: ReadUser, db: DbDep) -> CommunityPluginListOut:
    return CommunityPluginListOut(items=await installer.list_installed(db))


@router.post("/install", status_code=201)
async def install_plugin(
    body: CommunityPluginInstall, user: UpdateUser, db: DbDep,
    cipher: CipherDep, github: GitHubDep, settings: SettingsDep,
) -> CommunityPluginOut:
    return await installer.install_plugin(
        db, AuthenticatedActor(user.id, user.token_version), cipher, github, settings.media_dir, body,
    )


@router.post("/{plugin_id}/update")
async def update_plugin(
    plugin_id: str, body: CommunityPluginUpdate, user: UpdateUser, db: DbDep,
    cipher: CipherDep, github: GitHubDep, settings: SettingsDep,
) -> CommunityPluginOut:
    return await installer.update_plugin(
        db, AuthenticatedActor(user.id, user.token_version), cipher, github, settings.media_dir, plugin_id, body,
    )


@router.patch("/{plugin_id}")
async def set_enabled(
    plugin_id: str, body: CommunityPluginEnabled, user: UpdateUser, db: DbDep,
) -> CommunityPluginOut:
    return await installer.set_enabled(db, AuthenticatedActor(user.id, user.token_version), plugin_id, body)


@router.delete("/{plugin_id}", status_code=204)
async def uninstall_plugin(
    plugin_id: str, revision: RevisionQuery, user: UpdateUser, db: DbDep,
    settings: SettingsDep, purge_data: bool = False,
) -> Response:
    await installer.uninstall_plugin(
        db, AuthenticatedActor(user.id, user.token_version), settings.media_dir,
        plugin_id, revision, purge_data=purge_data,
    )
    return Response(status_code=204)

"""社区插件运行时 HTTP 边界；静态包凭短期签名，Host 和 KV 使用当前登录身份。"""

import logging
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.community_plugins import bundle_service, host_service, kv_service
from app.core.deps import CipherDep, CurrentUser, DbDep, FactoryDep, SettingsDep
from app.core.errors import AppError
from app.schemas.community_plugins import (
    CommunityAICompleteIn,
    CommunityHostReadIn,
    CommunityHostWriteIn,
    CommunityKvListOut,
    CommunityKvOut,
    CommunityKvPutIn,
    CommunityLaunchIn,
    CommunityLaunchOut,
)

logger = logging.getLogger(__name__)


class BundleResponseHeaders:
    """在全站 CORS 之外保持运行时禁缓存及匿名静态包的无凭据契约。"""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        path = scope.get("path", "")
        runtime = path == "/api/v1/community-plugins" or path.startswith("/api/v1/community-plugins/")
        bundle = path.startswith("/api/v1/community-plugins/bundle/")

        async def anonymous_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
                if bundle:
                    headers["Access-Control-Allow-Origin"] = "*"
                    headers["X-Content-Type-Options"] = "nosniff"
                    headers["Referrer-Policy"] = "no-referrer"
                    if "Access-Control-Allow-Credentials" in headers:
                        del headers["Access-Control-Allow-Credentials"]
            await send(message)

        await self.app(scope, receive, anonymous_send if scope["type"] == "http" and runtime else send)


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
                # 不记录插件原始参数、模型凭据或可能包含 SQL 参数的异常原文。
                logger.error("社区插件运行时接口发生系统错误")
                response = JSONResponse(status_code=500, content={"detail": "服务器内部错误"})
            response.headers["Cache-Control"] = "no-store"
            return response

        return handler


router = APIRouter(prefix="/community-plugins", tags=["community-plugins"], route_class=_NoStoreRoute)
KvScope = Annotated[Literal["project", "user"], Query()]
ProjectId = Annotated[int | None, Query(ge=1, le=2_147_483_647)]


@router.post("/{plugin_id}/launch")
async def launch(
    plugin_id: str, body: CommunityLaunchIn, user: CurrentUser, db: DbDep, settings: SettingsDep,
) -> CommunityLaunchOut:
    return await bundle_service.launch_plugin(
        db, user, plugin_id, project_id=body.project_id, page_path=body.page_path, settings=settings,
    )


@router.get("/bundle/{token}/{asset_path:path}")
async def bundle(token: str, asset_path: str, db: DbDep, settings: SettingsDep) -> Response:
    asset = await bundle_service.read_bundle_asset(db, settings, token, asset_path)
    return Response(content=asset.content, media_type=asset.media_type, headers=asset.headers)


@router.get("/{plugin_id}/kv")
async def kv_list(
    plugin_id: str, user: CurrentUser, db: DbDep, scope: KvScope, project_id: ProjectId = None,
) -> CommunityKvListOut:
    return await kv_service.list_keys(db, user, plugin_id, scope=scope, project_id=project_id)


@router.get("/{plugin_id}/kv/{key}")
async def kv_get(
    plugin_id: str, key: str, user: CurrentUser, db: DbDep, scope: KvScope, project_id: ProjectId = None,
) -> CommunityKvOut:
    return await kv_service.get_value(db, user, plugin_id, key, scope=scope, project_id=project_id)


@router.put("/{plugin_id}/kv/{key}")
async def kv_put(
    plugin_id: str, key: str, body: CommunityKvPutIn, user: CurrentUser, db: DbDep,
    scope: KvScope, project_id: ProjectId = None,
) -> CommunityKvOut:
    return await kv_service.put_value(db, user, plugin_id, key, body.value, scope=scope, project_id=project_id)


@router.delete("/{plugin_id}/kv/{key}", status_code=204)
async def kv_delete(
    plugin_id: str, key: str, user: CurrentUser, db: DbDep, scope: KvScope, project_id: ProjectId = None,
) -> Response:
    await kv_service.delete_value(db, user, plugin_id, key, scope=scope, project_id=project_id)
    return Response(status_code=204)


@router.post("/{plugin_id}/host/read")
async def host_read(plugin_id: str, body: CommunityHostReadIn, user: CurrentUser, db: DbDep) -> Any:
    return await host_service.host_read(db, user, plugin_id, body)


@router.post("/{plugin_id}/host/write")
async def host_write(plugin_id: str, body: CommunityHostWriteIn, user: CurrentUser, db: DbDep) -> Any:
    return await host_service.host_write(db, user, plugin_id, body)


@router.post("/{plugin_id}/host/ai/complete")
async def host_ai_complete(
    plugin_id: str, body: CommunityAICompleteIn, user: CurrentUser, db: DbDep,
    settings: SettingsDep, cipher: CipherDep, factory: FactoryDep,
) -> Any:
    return await host_service.host_ai_complete(
        db, user, plugin_id, body, settings=settings, cipher=cipher, factory=factory,
    )

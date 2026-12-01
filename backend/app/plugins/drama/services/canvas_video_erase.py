"""画布视频擦除的受理入口；源素材和输出版本由任务事务统一冻结。"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.core.errors import BadRequestError, ConflictError
from app.media import ffmpeg
from app.plugins.drama.canvas_schemas import (
    CanvasVideoEraseCapabilitiesOut,
    CanvasVideoEraseRequest,
    StrictModel,
    UUIDStr,
)
from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.services import canvas as canvas_svc
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service

KIND = "drama.canvas_video_erase"


class CanvasVideoEraseTaskParams(StrictModel):
    project_id: PositiveId
    series_id: PositiveId
    canvas_id: PositiveId
    node_id: UUIDStr
    erase: CanvasVideoEraseRequest


async def get_erase_capabilities(db: AsyncSession, actor_id: int, canvas_id: int, *, settings):
    await canvas_svc.get_canvas(db, actor_id, canvas_id)
    try:
        ffmpeg.require_available(settings=settings)
        available = True
    except ffmpeg.FfmpegError:
        available = False
    return CanvasVideoEraseCapabilitiesOut(
        ffmpeg_delogo=available,
        deployment_external_api=bool(settings.video_erase_api_url.strip()),
        supports_openai_compat_config=True,
    )


async def start_video_erase(
    db: AsyncSession, engine, actor_id: int, canvas_id: int, node_id: str, body: CanvasVideoEraseRequest,
):
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})
    series, _, node = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=True)
    if node.type != "video":
        raise BadRequestError("仅视频节点支持字幕或水印擦除")
    project_id, series_id = series.project_id, series.id
    if body.mode == "external_api":
        await project_access.require_project(db, actor_id, project_id, "ai.use")
    params = CanvasVideoEraseTaskParams(
        project_id=project_id, series_id=series_id, canvas_id=canvas_id, node_id=node_id, erase=body,
    ).model_dump(mode="json")
    # DNS 在业务写锁外检查；真正受理与每次出站还会校验原配置和端点。
    await db.rollback()
    if body.mode == "external_api":
        if body.ai_config_id is not None:
            model = await project_ai_config.preflight_project_model(
                engine.ctx.sessionmaker, actor, project_id, "video", config_id=body.ai_config_id,
                cipher=engine.ctx.cipher, allow_private=engine.ctx.settings.allow_private_ai_endpoints,
            )
            if model.config.provider != "openai_compat":
                raise BadRequestError("视频擦除仅支持 openai_compat 视频模型配置")
            if (body.expected_config_instance_key is not None
                    and model.binding.config_instance_key != body.expected_config_instance_key):
                raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
            endpoint = model.config.base_url
        else:
            endpoint = engine.ctx.settings.video_erase_api_url.strip()
            if not endpoint:
                raise BadRequestError("尚未配置第三方视频擦除接口，请选择视频模型或配置部署接口")
        if not engine.ctx.settings.allow_private_ai_endpoints:
            await ensure_endpoint_allowed(endpoint)
    return await task_service.create_task(db, engine, actor_id, KIND, params)

"""画布视频对口型受理入口与能力探测；结构变更与外部台账在任务写锁内原子冻结。"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.providers.base import AIProviderError
from app.ai.providers.lip_sync import lip_sync_provider_type
from app.core.errors import BadRequestError, ConflictError
from app.models import AIConfig, Project, Task
from app.models.media import MediaStorageLocation
from app.plugins.drama.canvas_models import DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasNodeOut,
    CanvasResultOut,
    CanvasVideoLipSyncCapabilitiesOut,
    CanvasVideoLipSyncOut,
    CanvasVideoLipSyncRequest,
    StrictModel,
    UUIDStr,
)
from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_models
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service
from app.services.task_engine.admission import prepare_task_admission

KIND = "drama.canvas_lip_sync"


class CanvasLipSyncTaskParams(StrictModel):
    project_id: PositiveId
    series_id: PositiveId
    canvas_id: PositiveId
    node_id: UUIDStr
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = None
    lip_sync: CanvasVideoLipSyncRequest


async def _has_public_media_url(db: AsyncSession, settings) -> bool:
    if (settings.public_base_url or "").strip():
        return True
    s3_id = await db.scalar(
        select(MediaStorageLocation.id)
        .where(MediaStorageLocation.kind == "s3", MediaStorageLocation.state == "active")
        .limit(1)
    )
    return s3_id is not None


async def get_lip_sync_capabilities(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
    *,
    ai_config_id: int | None = None,
    settings,
) -> CanvasVideoLipSyncCapabilitiesOut:
    """解析当前画布生效对口型模型的脱敏能力矩阵与公网媒体地址状态。"""
    series, canvas = await canvas_svc.get_canvas(db, actor_id, canvas_id, write=False)
    has_public = await _has_public_media_url(db, settings)
    try:
        await project_access.require_project(db, actor_id, series.project_id, "ai.use")
    except Exception:  # noqa: BLE001
        return CanvasVideoLipSyncCapabilitiesOut(available=False, has_public_media_url=has_public)

    chosen_id = ai_config_id
    if chosen_id is None:
        chosen_id = await canvas_models.resolve_canvas_model_id(db, canvas.id, actor_id, "lip_sync")

    cfg: AIConfig | None = None
    if chosen_id is not None:
        cfg = await db.scalar(
            select(AIConfig).where(
                AIConfig.id == chosen_id,
                AIConfig.user_id == actor_id,
                AIConfig.model_type == "lip_sync",
            )
        )
    if cfg is None and ai_config_id is None:
        cfg = await db.scalar(
            select(AIConfig)
            .where(AIConfig.user_id == actor_id, AIConfig.model_type == "lip_sync")
            .order_by(AIConfig.is_default.desc(), AIConfig.id.asc())
            .limit(1)
        )
    if cfg is None and ai_config_id is None:
        # 协作者授权回退作者默认对口型配置（仅暴露脱敏能力，不泄露配置名或密钥）
        _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id)
        if access.allow_owner_ai:
            project = await db.get(Project, series.project_id)
            if project is not None and project.user_id != actor_id:
                cfg = await db.scalar(
                    select(AIConfig)
                    .where(AIConfig.user_id == project.user_id, AIConfig.model_type == "lip_sync")
                    .order_by(AIConfig.is_default.desc(), AIConfig.id.asc())
                    .limit(1)
                )
    if cfg is None:
        return CanvasVideoLipSyncCapabilitiesOut(available=False, has_public_media_url=has_public)
    try:
        cap = lip_sync_provider_type(cfg.provider).capabilities(cfg.model)
    except AIProviderError:
        return CanvasVideoLipSyncCapabilitiesOut(available=False, has_public_media_url=has_public)
    return CanvasVideoLipSyncCapabilitiesOut(
        available=True,
        provider=cfg.provider,
        input_transport=cap.input_transport,
        supports_face_box=bool(cap.supports_face_box),
        supports_time_range=bool(cap.supports_time_range),
        supports_sync_mode=bool(cap.supports_sync_mode),
        supported_sync_modes=list(cap.supported_sync_modes),
        max_video_seconds=int(cap.max_video_seconds),
        has_public_media_url=has_public,
    )


async def start_lip_sync(
    db: AsyncSession,
    engine,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    body: CanvasVideoLipSyncRequest,
) -> CanvasVideoLipSyncOut:
    """按操作解析 lip_sync 模型、执行锁外预检并通过中央原子受理创建对口型任务。"""
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})

    series, canvas, node = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=False)
    if node.type != "video":
        raise BadRequestError("仅视频节点支持对口型处理")
    project_id = series.project_id
    series_id = series.id
    await project_access.require_project(db, actor_id, project_id, "content.edit")
    await project_access.require_project(db, actor_id, project_id, "ai.use")

    # 严格按「对口型操作」解析模型，绝不读取普通视频节点的 settings.ai_config_id。
    if "ai_config_id" in body.model_fields_set and body.ai_config_id is not None:
        ai_config_id: int | None = body.ai_config_id
    else:
        ai_config_id = await canvas_models.resolve_canvas_model_id(db, canvas.id, actor_id, "lip_sync")

    params = CanvasLipSyncTaskParams(
        project_id=project_id,
        series_id=series_id,
        canvas_id=canvas.id,
        node_id=node.id,
        ai_config_id=ai_config_id,
        expected_config_instance_key=body.expected_config_instance_key,
        lip_sync=body,
    ).model_dump(mode="json")

    await db.rollback()
    ctx = engine.ctx
    model = await project_ai_config.preflight_project_model(
        ctx.sessionmaker,
        actor,
        project_id,
        "lip_sync",
        config_id=ai_config_id,
        cipher=ctx.cipher,
        allow_private=ctx.settings.allow_private_ai_endpoints,
        for_task_admission=True,
    )
    if (
        body.expected_config_instance_key is not None
        and model.binding.config_instance_key != body.expected_config_instance_key
    ):
        raise ConflictError("所选对口型模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})

    proof = await prepare_task_admission(ctx, actor, KIND, params, model_preflight=model)
    task_out = await task_service.create_task(db, engine, actor_id, KIND, params, admission=proof)

    task_row = await db.get(Task, task_out.id, populate_existing=True)
    payload = task_row.input if (task_row is not None and isinstance(task_row.input, dict)) else {}
    target_node_id = str(payload.get("target_node_id") or node_id)
    result_id = payload.get("result_id")

    updated_canvas = await canvas_svc.read_canvas(db, actor_id, canvas_id)
    target_node_out: CanvasNodeOut | None = next((n for n in updated_canvas.nodes if n.id == target_node_id), None)
    result_row = (
        await db.get(DramaCanvasResult, result_id, populate_existing=True)
        if isinstance(result_id, int)
        else None
    )
    if target_node_out is None or result_row is None:
        raise ConflictError("对口型任务受理后未能读取目标节点，请刷新画布")

    return CanvasVideoLipSyncOut(
        canvas=updated_canvas,
        task=task_out,
        node=target_node_out,
        result=CanvasResultOut.model_validate(result_row),
    )

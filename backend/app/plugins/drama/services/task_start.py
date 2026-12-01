from app.core.errors import BadRequestError, ConflictError
from app.plugins.drama.services.task_material import require_batch_capacity, subjects
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service
from app.services.task_engine.admission import prepare_task_admission


async def start(db, engine, actor_id, data, *, episode_id=None, series_id=None):
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})
    if episode_id is None and data.kind not in ("drama.prompts", "drama.image"):
        raise BadRequestError("该任务需从本集发起")
    series, episode = await subjects(db, episode_id=episode_id, series_id=series_id)
    project_id = series.project_id
    await project_access.require_project(db, actor_id, project_id, "content.edit" if data.kind == "drama.merge"
                                         else "ai.use")
    if data.kind in ("drama.image", "drama.prompts", "drama.video"):
        count = len(data.shot_ids) if data.kind == "drama.video" else len(data.targets)
        await require_batch_capacity(db, data.kind, count)
    params = {
        **data.model_dump(mode="json"),
        "project_id": project_id,
        "series_id": series.id,
        "episode_id": episode.id if episode else None,
    }
    await db.rollback()
    ctx = engine.ctx
    if data.kind == "drama.merge":
        return await task_service.create_task(db, engine, actor_id, data.kind, params)
    model = await project_ai_config.preflight_project_model(
        ctx.sessionmaker,
        actor,
        project_id,
        "image" if data.kind == "drama.image" else "video" if data.kind == "drama.video" else "text",
        config_id=data.ai_config_id,
        cipher=ctx.cipher,
        allow_private=ctx.settings.allow_private_ai_endpoints,
        for_task_admission=True,
    )
    expected_key = getattr(data, "expected_config_instance_key", None)
    if expected_key is not None and model.binding.config_instance_key != expected_key:
        raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
    proof = await prepare_task_admission(ctx, actor, data.kind, params, model_preflight=model)
    return await task_service.create_task(db, engine, actor_id, data.kind, params, admission=proof)

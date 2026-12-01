"""视频版本和外部台账在任务受理事务内一并预留。"""

from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import select

from app.ai import external_jobs
from app.ai.providers.base import AIProviderError
from app.ai.providers.video import build_video_provider
from app.ai.video_job_inputs import VideoInputs
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.plugins.drama.models import DramaShot
from app.plugins.drama.services import references, videos
from app.plugins.drama.services.task_material import require_batch_capacity, subjects
from app.plugins.drama.video_models import DramaShotVideo
from app.plugins.drama.video_schemas import VideoRequest
from app.services import ai_media_billing, project_access, project_ai_config
from app.services.ai_usage_storage import UsageCallIdentity
from app.services.task_engine.registry import TaskSpec

KIND = "drama.video"


async def claim(db, ctx, *, user_id, kind, params, admission, accepted_model):
    request = VideoRequest.model_validate(params)
    if (kind != KIND or type(admission) is not project_ai_config.ProjectModelPreflight
            or admission.binding != accepted_model or accepted_model.model_type != "video"
            or (accepted_model.actor_id, accepted_model.project_id) != (user_id, request.project_id)):
        raise BadRequestError("视频模型受理身份已变化")
    project = await project_access.require_project(
        db, user_id, request.project_id, "ai.use", for_update=True, visibility_write=True,
        grant_identity=accepted_model.grant_identity,
    )
    await require_batch_capacity(db, kind, len(request.shot_ids))
    series, episode = await subjects(db, series_id=request.series_id, episode_id=request.episode_id)
    if series.project_id != project.id or episode is None:
        raise BadRequestError("视频任务目标无效")
    rows = list(await db.scalars(select(DramaShot).where(DramaShot.episode_id == episode.id,
                                                       DramaShot.id.in_(request.shot_ids))))
    shots = {row.id: row for row in rows}
    if set(shots) != set(request.shot_ids):
        raise NotFoundError("所选分镜不属于本集或已删除")
    cfg = admission.config
    try:
        provider = build_video_provider(cfg.provider, "", cfg.base_url,
                                        allow_private=ctx.settings.allow_private_ai_endpoints)
        capabilities = provider.capabilities(cfg.model)
    except AIProviderError as exc:
        raise BadRequestError(str(exc)) from exc
    identity = UsageCallIdentity(
        actor_id=user_id, payer_id=cfg.user_id, project_id=project.id,
        config_instance_key=cfg.instance_key, provider=cfg.provider, model=cfg.model,
        model_type="video", kind=KIND, author_paid=project.user_id == cfg.user_id,
    )
    await ai_media_billing.check_video_batch_budget(db, identity,
        durations=[shot.duration_seconds for shot in shots.values()], now=datetime.now(UTC))
    pairs = []
    for shot_id in request.shot_ids:
        shot = shots[shot_id]
        if not shot.video_prompt.strip():
            raise BadRequestError(f"分镜「{shot.title or shot.id}」缺少视频提示词")
        await videos.require_capacity(db, shot.id)
        resolved = await references.resolve(db, shot, max_images=capabilities.max_images)
        inputs = VideoInputs.parse({
            "prompt": resolved["prompt"], "duration_seconds": shot.duration_seconds,
            "aspect_ratio": series.aspect_ratio, "resolution": episode.resolution,
            "image_ids": [ref["media_object_id"] for ref in resolved["references"]],
        })
        try:
            provider.validate(await inputs.to_request(db, model=cfg.model, actor=user_id,
                                                      project=project.id, provider=cfg.provider))
        except AIProviderError as exc:
            raise BadRequestError(f"分镜「{shot.title or shot.id}」：{exc}") from exc
        version = DramaShotVideo(shot_id=shot.id, status="pending", params={
            **inputs.model_dump(), "model": cfg.model, "provider": cfg.provider,
            "reference_image_ids": [ref["image_id"] for ref in resolved["references"]],
            "references": resolved["references"], "missing": resolved["missing"], "dropped": resolved["dropped"],
            "poster_storage_id": str(uuid4()),
        })
        db.add(version)
        await db.flush()
        version.job_id = await external_jobs.create_job(
            db, ctx, actor_id=user_id, config=cfg, request=inputs.model_dump(), project_id=project.id,
            project_binding=accepted_model, plugin_id="drama", source_kind=KIND,
            owner_ref=f"drama.shot_video:{version.id}",
        )
        pairs.append({"video_id": version.id, "shot_id": shot.id, "job_id": version.job_id})
    return TaskSpec(project.id, None, f"drama.episode:{episode.id}:video", f"生成分镜视频 · {episode.title}", {
        "request": request.model_dump(), "videos": pairs,
        "external_job_ids": [pair["job_id"] for pair in pairs], "ai_config_id": accepted_model.config_id,
    })


async def retry(db, ctx, *, user_id, task, admission, accepted_model):
    original = project_ai_config.deserialize_project_model(
        task.input.get("_project_model"), actor_id=user_id, project_id=task.project_id,
        project_owner_id=accepted_model.project_owner_id,
    )
    if (task.kind != KIND or task.user_id != user_id or original != accepted_model
            or type(admission) is not project_ai_config.ProjectModelPreflight or admission.binding != accepted_model):
        raise ConflictError("原视频模型或协作授权已变化")
    await project_access.require_project(db, user_id, task.project_id, "ai.use", for_update=True,
                                         visibility_write=True, grant_identity=accepted_model.grant_identity)
    request = VideoRequest.model_validate(task.input["request"])
    series, episode = await subjects(db, series_id=request.series_id, episode_id=request.episode_id)
    if series.project_id != task.project_id or episode is None:
        raise ConflictError("原视频所属剧集不存在")
    for pair in task.input["videos"]:
        version = await db.get(DramaShotVideo, pair["video_id"])
        shot = await db.get(DramaShot, pair["shot_id"])
        if (version is None or shot is None or shot.episode_id != episode.id
                or (version.shot_id, version.job_id) != (pair["shot_id"], pair["job_id"])
                or version.task_id != task.id):
            raise ConflictError("原视频版本已删除或已由其他任务接管")
    # 原台账终态不会重新提交。单镜头重新生成须显式发起新任务，得到新版本。
    return TaskSpec(task.project_id, None, task.resource_key, task.title, dict(task.input))

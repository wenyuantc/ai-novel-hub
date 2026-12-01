"""素材图片生成。批量目标独立失败，发布与任务终态使用同一原始身份。"""

import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select

from app.ai.images import MAX_COVER_BYTES
from app.ai.providers.base import AIProviderError, ImageCapabilityError, ImageInput, ImageOptions
from app.core.errors import AppError, BadRequestError, ConflictError
from app.media import cleanup, service
from app.models.media import MediaObject
from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.models import DramaAssetImage
from app.plugins.drama.services import images
from app.plugins.drama.services.task_material import TaskRequest, material, require_batch_capacity, subjects
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.drama.settings import DRAMA_HARD_LIMITS
from app.plugins.drama.styles import STYLE_DIRECTIONS, STYLES
from app.services import ai_media_billing, collaboration_ai_guard, project_access, project_ai_config
from app.services.ai_dispatch import VisibilityPolicyError, read_visibility_stamp
from app.services.ai_usage_storage import UsageCallIdentity
from app.services.generated_media import _verify_ratio
from app.services.task_engine.execution_identity import matches_running, require_write_execution
from app.services.task_engine.registry import TaskSpec

KIND = "drama.image"


class LookTarget(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    type: Literal["look", "scene", "prop"]
    id: PositiveId


class ImageStart(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    kind: Literal["drama.image"]
    targets: list[LookTarget] = Field(min_length=1, max_length=DRAMA_HARD_LIMITS.max_batch_image_targets)
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )

    @model_validator(mode="after")
    def unique_targets(self):
        if len({(item.type, item.id) for item in self.targets}) != len(self.targets):
            raise ValueError("图片目标不能重复")
        return self


class ImageRequest(ImageStart):
    project_id: PositiveId
    series_id: PositiveId
    episode_id: PositiveId | None


async def _source(db, request):
    series, episode = await subjects(db, series_id=request.series_id, episode_id=request.episode_id)
    if series.project_id != request.project_id:
        raise BadRequestError("造型不属于当前作品")
    # 复用文本提示词的素材投影：包括剧/集边界与关联小说设定的 AI 隐藏字段。
    text_request = TaskRequest.model_validate(
        {**request.model_dump(exclude={"expected_config_instance_key"}), "kind": "drama.prompts"}
    )
    context = await material(db, text_request, series, episode)
    target = context["targets"][0]
    kind = request.targets[0].type
    look = await db.get(images.OWNER_MODELS[kind], target["id"])
    reference = await images.default_reference(db, look) if kind == "look" else None
    if kind == "look":
        fields = (
            f"绘制「{target['character']}」的「{target['name']}」造型定妆图",
            target["appearance"],
            target["styling"],
            "白色背景，全身正面、侧面与背面三视图，保持服装和人物比例一致",
        )
    elif kind == "scene":
        fields = (
            f"绘制「{target['location']}」的场景概念图",
            target["time_of_day"],
            target["description"],
            target["lighting"],
            "完整展示环境空间、构图与光影",
        )
    else:
        fields = (
            f"绘制「{target['name']}」的道具设定图",
            target["category"],
            target["description"],
            "干净背景，完整展示道具的结构、材质与细节",
        )
    description = look.image_prompt.strip() or "。".join(value for value in fields if value)
    prompt = f"{STYLES[series.style]}。{STYLE_DIRECTIONS[series.style]}\n{description}"
    if reference:
        prompt += "\n沿用参考造型中同一张脸的五官、脸型与体态，只替换当前造型的服饰和妆发。"

    return look, prompt, reference


def _ref_ids(reference):
    return [reference.id] if reference is not None else []


async def _references(db, object_id, binding):
    if object_id is None:
        return ()
    obj = await db.get(MediaObject, object_id)
    if (
        obj is None
        or obj.project_id != binding.project_id
        or obj.owner_user_id != binding.project_owner_id
        or obj.scope != "project"
        or obj.plugin_id != "drama"
        or obj.kind != "image"
        or obj.parent_id is not None
        or obj.size_bytes > MAX_COVER_BYTES
        or obj.deleted_at is not None
    ):
        raise ConflictError("原造型参考图不可用，请重新生成")
    data = bytearray()
    async with aclosing(await service.open_range(db, obj)) as chunks:
        async for chunk in chunks:
            data.extend(chunk)
            if len(data) > MAX_COVER_BYTES:
                raise BadRequestError("造型参考图超过大小限制")
    return (ImageInput(bytes(data), obj.mime),)


@dataclass
class ImageItem:
    request: ImageRequest
    object_id: str
    row_id: int
    prompt: str
    reference_ids: list[int]
    options: ImageOptions


@dataclass
class ImageJob:
    guard: collaboration_ai_guard.SendGuard
    provider: collaboration_ai_guard.BoundProvider
    request: ImageRequest
    owner_id: int
    items: list[ImageItem]


def _records(payload):
    # 兼容首批造型图任务已经持久化的受理快照。
    return payload.get("images") or [{key: payload[key] for key in ("image_id", "object_id", "reference_object_id")}]


def _single(request, target):
    return request.model_copy(update={"targets": [target]})


class ImageHandler:
    scope_out = staticmethod(scope_out)
    kinds = (KIND,)
    execution_identity_aware = True
    admission_preflight_aware = True
    collaboration_execution_ready = True
    atomic_finalization = True
    admission_model_type = "image"

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params, admission, accepted_model):
        request = ImageRequest.model_validate(params)
        if (
            kind != KIND
            or type(admission) is not project_ai_config.ProjectModelPreflight
            or admission.binding != accepted_model
            or accepted_model.model_type != "image"
            or (accepted_model.actor_id, accepted_model.project_id) != (user_id, request.project_id)
        ):
            raise BadRequestError("图片模型受理身份已变化")
        project = await project_access.require_project(
            db,
            user_id,
            request.project_id,
            "ai.use",
            for_update=True,
            visibility_write=True,
            grant_identity=accepted_model.grant_identity,
        )
        await require_batch_capacity(db, kind, len(request.targets))
        cfg = admission.config
        identity = UsageCallIdentity(
            actor_id=user_id,
            payer_id=cfg.user_id,
            project_id=project.id,
            config_instance_key=cfg.instance_key,
            provider=cfg.provider,
            model=cfg.model,
            model_type="image",
            kind=KIND,
            author_paid=project.user_id == cfg.user_id,
        )
        await ai_media_billing.check_image_budget(db, identity, now=datetime.now(UTC), count=len(request.targets))
        records = []
        for target in request.targets:
            owner, prompt, reference = await _source(db, _single(request, target))
            record = await images.reserve_generation(db, owner, prompt=prompt, reference_image_ids=_ref_ids(reference))
            records.append(
                {
                    "image_id": record.id,
                    "object_id": str(uuid4()),
                    "reference_object_id": reference.media_object_id if reference else None,
                }
            )
        first = request.targets[0]
        resource = (
            f"drama.image.{first.type}:{first.id}" if len(records) == 1 else f"drama.image.series:{request.series_id}"
        )
        return TaskSpec(
            project.id,
            None,
            resource,
            f"生成素材图 · {len(records)} 项",
            {
                "request": request.model_dump(),
                "images": records,
                **records[0],
                "ai_config_id": accepted_model.config_id,
            },
        )

    async def bind_queued(self, db, task):
        for record in _records(task.input):
            row = await db.get(DramaAssetImage, record["image_id"])
            if row is None or row.task_id is not None or row.status != "pending":
                raise ConflictError("图片预留已变化")
            row.task_id = task.id
        await db.flush()

    async def validate_retry(self, db, ctx, *, user_id, task, admission, accepted_model):
        binding = project_ai_config.deserialize_project_model(
            task.input.get("_project_model"),
            actor_id=user_id,
            project_id=task.project_id,
            project_owner_id=accepted_model.project_owner_id,
        )
        if task.user_id != user_id or task.kind != KIND or binding != accepted_model:
            raise ConflictError("造型生图的原模型或授权已变化")
        return await self.validate_and_claim(
            db,
            ctx,
            user_id=user_id,
            kind=KIND,
            params=task.input["request"],
            admission=admission,
            accepted_model=accepted_model,
        )

    async def build_job(self, ctx, task, *, execution):
        if execution.kind != KIND or not matches_running(execution, task):
            raise ConflictError("造型生图的执行身份已变化")
        original = execution.input
        request = ImageRequest.model_validate(original["request"])
        async with ctx.sessionmaker() as db:
            await require_write_execution(db, execution)
            project = await project_access.require_project(
                db, execution.actor_id, execution.project_id, "ai.use", grant_identity=execution.grant_identity
            )
            binding = project_ai_config.deserialize_project_model(
                original.get("_project_model"),
                actor_id=execution.actor_id,
                project_id=project.id,
                project_owner_id=project.user_id,
            )
            if (
                not binding
                or binding.model_type != "image"
                or binding.config_id != original.get("ai_config_id")
                or binding.grant_identity != execution.grant_identity
                or request.project_id != project.id
            ):
                raise ConflictError("造型生图的模型绑定已变化")
            prepared = []
            records = _records(original)
            if len(records) != len(request.targets):
                raise ConflictError("素材图片受理快照已变化")
            for target, record in zip(request.targets, records, strict=True):
                single = _single(request, target)
                owner, prompt, reference = await _source(db, single)
                row = await db.get(DramaAssetImage, record["image_id"])
                ref_object = reference.media_object_id if reference else None
                if (
                    not row
                    or row.series_id != request.series_id
                    or row.owner_id != owner.id
                    or row.owner_type != target.type
                    or row.task_id != task.id
                    or row.status != "pending"
                    or row.prompt != prompt
                    or row.reference_image_ids != _ref_ids(reference)
                    or ref_object != record["reference_object_id"]
                ):
                    raise ConflictError("素材资料或参考图已变化，请重新生成")
                references = await _references(db, ref_object, binding)
                prepared.append(
                    ImageItem(
                        single,
                        record["object_id"],
                        record["image_id"],
                        prompt,
                        _ref_ids(reference),
                        ImageOptions("1:1" if target.type == "prop" else "16:9", references),
                    )
                )
            stamp = await read_visibility_stamp(db, project.id)
        guard = collaboration_ai_guard.for_task(
            execution, binding, stamp, cipher=ctx.cipher, allow_private=ctx.settings.allow_private_ai_endpoints
        )
        provider = await guard.prepare_provider(
            ctx.sessionmaker, ctx.factory, request_timeout=ctx.settings.ai_request_timeout
        )
        return ImageJob(guard, provider, request, binding.project_owner_id, prepared)

    async def _generate(self, job, item, ctx):
        async with asyncio.timeout(ctx.settings.ai_request_timeout):
            image = await job.provider.provider.generate_image(item.prompt, job.provider.model, options=item.options)
        await asyncio.to_thread(_verify_ratio, image, item.options.aspect_ratio, job.provider.provider_name)

        async def chunks():
            yield image.data

        async with ctx.sessionmaker() as db:
            await service.store(
                db,
                owner_id=job.owner_id,
                project_id=job.request.project_id,
                plugin_id="drama",
                scope="project",
                kind="image",
                mime=image.mime_type,
                source=chunks(),
                max_bytes=MAX_COVER_BYTES,
                origin="generated",
                object_id=item.object_id,
                write_guard=job.guard.require_task_write,
            )
        result = {"image_id": item.row_id, "media_object_id": item.object_id}
        if item.request.targets[0].type == "look":
            result["look_id"] = item.request.targets[0].id
        return result

    async def run(self, job, ctx):
        results = []
        for index, item in enumerate(job.items, 1):
            yield (
                "stage",
                {"stage": f"生成素材图 {index}/{len(job.items)}", "progress": (index - 1) * 90 // len(job.items)},
            )
            try:
                result = await self._generate(job, item, ctx)
            except VisibilityPolicyError:
                raise
            except (ImageCapabilityError, AppError) as exc:
                detail = exc.detail if isinstance(exc, AppError) else str(exc)
                result = {"image_id": item.row_id, "error": detail}
            except (AIProviderError, TimeoutError):
                result = {"image_id": item.row_id, "error": "图片模型生成失败或超时，请核对图片模型配置后重试"}
            if len(job.items) == 1:
                if "error" in result:
                    yield "error", {"detail": result["error"]}
                else:
                    yield "done", result
                return
            results.append(result)
            state = "失败" if "error" in result else "完成"
            yield (
                "stage",
                {"stage": f"素材图 {index}/{len(job.items)} {state}", "progress": index * 90 // len(job.items)},
            )
        yield (
            "done",
            {
                "images": results,
                "succeeded": sum("error" not in item for item in results),
                "failed": sum("error" in item for item in results),
            },
        )

    def stream_guard(self, job, *, execution, current_execution, event, data):
        if execution != current_execution:
            raise ConflictError("造型生图执行身份已变化")
        return job.guard

    async def verify_event(self, db, task, *, job, execution, current_execution, event, data):
        await job.guard.require_task_write(db)

    async def verify_finalization(self, db, task, *, job, execution, current_execution, status, result, text):
        if not job or not isinstance(result, dict):
            raise ConflictError("素材图结果不匹配")
        await job.guard.require_task_write(db)
        results = result.get("images") if len(job.items) > 1 else [result]
        if not isinstance(results, list) or len(results) != len(job.items):
            raise ConflictError("素材图结果不匹配")
        for item, output in zip(job.items, results, strict=True):
            if not isinstance(output, dict) or output.get("image_id") != item.row_id:
                raise ConflictError("素材图结果不匹配")
            if "error" in output:
                row = await db.get(DramaAssetImage, item.row_id)
                if row is None or row.task_id != task.id or row.status != "pending":
                    raise ConflictError("图片生成记录已变化")
                row.status, row.error_message = "failed", str(output["error"])[:2000]
                await cleanup.mark_deleted(db, [item.object_id])
                continue
            if output.get("media_object_id") != item.object_id:
                raise ConflictError("素材图结果不匹配")
            target = item.request.targets[0]
            owner = await db.get(images.OWNER_MODELS[target.type], target.id)
            if owner is None:
                raise ConflictError("素材已删除")
            await images.add_generated(db, owner, item.object_id, item.prompt, item.reference_ids, task_id=task.id)

    async def finalize_failure(self, db, task):
        """终态 CAS 成功后收回本次受理的全部预留；旧执行不获得清理权。"""
        request = ImageRequest.model_validate(task.input["request"])
        for target, record in zip(request.targets, _records(task.input), strict=True):
            row = await db.get(DramaAssetImage, record["image_id"])
            if row and (row.series_id, row.owner_type, row.owner_id) == (request.series_id, target.type, target.id):
                if row.status == "ready":
                    continue
                if row.task_id == task.id:
                    row.status = "failed"
                    row.error_message = task.error or "图片生成已停止"
            obj = await db.scalar(
                select(MediaObject.id).where(
                    MediaObject.id == record["object_id"],
                    MediaObject.project_id == task.project_id,
                    MediaObject.scope == "project",
                    MediaObject.plugin_id == "drama",
                    MediaObject.kind == "image",
                    MediaObject.parent_id.is_(None),
                    MediaObject.source == "generated",
                )
            )
            if obj:
                await cleanup.mark_deleted(db, [obj])

    async def on_abort(self, ctx, task, **options):
        # 由引擎赢得终态 CAS 后执行 finalize_failure，旧轮次无权清理资产。
        return None

    def progress(self, task, text):
        return task.progress

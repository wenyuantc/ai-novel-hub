"""本地 delogo 与第三方视频擦除任务：冻结来源、独立版本和原执行写门禁。"""

import asyncio
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import func, select

from app.ai.providers.dispatch_hooks import DispatchHooks, use_dispatch_hooks
from app.ai.providers.video_erase import HttpVideoEraseProvider
from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models import AIConfig
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import CANVAS_TEXT_MAX
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_export, canvas_refs, canvas_video_erase, exports, videos
from app.plugins.drama.services.canvas_collab import queue_canvas_task_event
from app.plugins.drama.services.canvas_media import MAX_VIDEO_UPLOAD_BYTES
from app.plugins.drama.services.canvas_video_erase import CanvasVideoEraseTaskParams
from app.plugins.drama.services.task_scope import scope_out
from app.plugins.drama.settings import get_drama_settings
from app.plugins.state import require_enabled
from app.services import project_access, project_ai_config
from app.services.collaboration_task_access import bind_task_grant, task_grant_identity
from app.services.task_engine.execution_identity import matches_running, require_write_execution, same_execution
from app.services.task_engine.registry import TaskSpec

KIND = canvas_video_erase.KIND
ORIGIN = "drama_canvas_video_erase"


@dataclass(frozen=True, repr=False)
class CanvasVideoEraseJob:
    execution: object
    request: CanvasVideoEraseTaskParams
    result_id: int
    target_node_id: str
    owner_id: int
    object_id: str
    poster_object_id: str
    params: dict
    binding: object
    cipher: object
    settings: object

    async def require_write(self, db):
        await require_write_execution(
            db, self.execution,
            project_owner_id=self.owner_id if self.execution.grant_identity is not None else None,
        )
        project = await project_access.require_project(
            db, self.execution.actor_id, self.request.project_id, "content.edit",
            grant_identity=self.execution.grant_identity,
        )
        await require_enabled(db, "drama")
        if self.request.erase.mode == "external_api":
            await project_access.require_project(
                db, self.execution.actor_id, project.id, "ai.use", grant_identity=self.execution.grant_identity,
            )
            if self.binding is not None:
                await project_ai_config.revalidate_project_model(
                    db, self.binding, cipher=self.cipher, allow_private=self.settings.allow_private_ai_endpoints,
                )
        row = await db.get(DramaCanvasResult, self.result_id, populate_existing=True)
        node = await db.get(DramaCanvasNode, self.target_node_id, populate_existing=True)
        source = await db.get(DramaCanvasNode, self.request.node_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, self.request.canvas_id, populate_existing=True)
        series = await db.get(DramaSeries, self.request.series_id, populate_existing=True)
        if (
            project.user_id != self.owner_id or series is None or series.project_id != project.id
            or canvas is None or canvas.series_id != series.id
            or node is None or node.canvas_id != canvas.id or node.type != "video" or node.ref_type is not None
            or source is None or source.canvas_id != canvas.id or source.type != "video"
            or source.ref_type != self.params["from_ref_type"] or source.ref_id != self.params["from_ref_id"]
            or row is None or row.node_id != node.id or row.task_id != self.execution.task_id
            or row.source != "edited" or row.kind != "video" or row.status not in {"pending", "generating"}
            or row.params != self.params
        ):
            raise ConflictError("视频擦除的来源或执行身份已变化")
        if self.params["from_result_id"] is not None:
            original = await db.get(DramaCanvasResult, self.params["from_result_id"], populate_existing=True)
            if (original is None or original.node_id != source.id or original.status != "ready"
                    or original.kind != "video" or original.media_object_id != self.params["from_object_id"]):
                raise ConflictError("视频擦除的原视频版本已变化")
        await videos.require_object(db, project.id, self.params["from_object_id"], "video")
        return row

    @asynccontextmanager
    async def send_lease(self, ctx):
        # 每次真实 HTTP 请求至响应头保持原授权和配置屏障；响应体不占数据库锁。
        async with ctx.sessionmaker() as db:
            await self.require_write(db)
            yield


class CanvasVideoEraseHandler:
    kinds = (KIND,)
    scope_out = staticmethod(scope_out)
    execution_identity_aware = True
    collaboration_execution_ready = True
    non_ai_admission = True
    atomic_finalization = True

    async def validate_and_claim(self, db, ctx, *, user_id, kind, params):
        request = CanvasVideoEraseTaskParams.model_validate(params)
        if kind != KIND:
            raise BadRequestError("视频擦除任务类型无效")
        project = await project_access.require_project(
            db, user_id, request.project_id, "content.edit", for_update=True, visibility_write=True,
        )
        await require_enabled(db, "drama")
        series = await db.get(DramaSeries, request.series_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, request.canvas_id, populate_existing=True)
        source = await db.get(DramaCanvasNode, request.node_id, populate_existing=True)
        if (series is None or series.project_id != project.id or canvas is None or canvas.series_id != series.id
                or source is None or source.canvas_id != canvas.id or source.type != "video"):
            raise NotFoundError("视频画布节点不存在")
        _, access, member = await project_access.resolve_access(db, user_id, project.id, for_update=True)
        grant = (member.invitation_id, member.revision) if access.is_collaborator and member is not None else None
        body = request.erase
        binding = None
        if body.mode == "external_api":
            await project_access.require_project(db, user_id, project.id, "ai.use", grant_identity=grant)
            if body.ai_config_id is not None:
                binding = await project_ai_config.resolve_project_model(
                    db, user_id, project.id, "video", cipher=ctx.cipher, config_id=body.ai_config_id,
                    allow_private=ctx.settings.allow_private_ai_endpoints, for_update=True,
                )
                config = await db.get(AIConfig, binding.config_id, populate_existing=True)
                if config is None or config.provider != "openai_compat":
                    raise BadRequestError("视频擦除仅支持 openai_compat 视频模型配置")
                if (body.expected_config_instance_key is not None
                        and binding.config_instance_key != body.expected_config_instance_key):
                    raise ConflictError(
                        "所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"},
                    )
            elif not ctx.settings.video_erase_api_url.strip():
                raise BadRequestError("尚未配置第三方视频擦除接口")
        ffmpeg.require_available(settings=ctx.settings)
        await canvas_svc.require_nodes_idle(db, project.id, [source.id])
        from_result_id = None
        if source.ref_type == "shot":
            if body.result_id is not None:
                raise BadRequestError("分镜引用节点不能选择画布历史结果")
            ref = (await canvas_refs.resolve_nodes(db, series, [source])).get(source.id)
            if ref is None or ref.deleted or not ref.media_object_id:
                raise BadRequestError("该分镜引用尚无可用视频")
            source_object_id = ref.media_object_id
        else:
            if source.ref_type is not None:
                raise BadRequestError("该引用节点不支持视频擦除")
            from_result_id = body.result_id if body.result_id is not None else source.current_result_id
            original = await db.get(DramaCanvasResult, from_result_id) if from_result_id is not None else None
            if (original is None or original.node_id != source.id or original.kind != "video"
                    or original.status != "ready" or not original.media_object_id):
                raise BadRequestError("所选视频结果未完成，无法擦除")
            source_object_id = original.media_object_id
        obj = await videos.require_object(db, project.id, source_object_id, "video")
        if obj.size_bytes > MAX_VIDEO_UPLOAD_BYTES:
            raise BadRequestError("源视频超过 200MB，无法擦除")
        limits = await get_drama_settings(db)
        target = source
        if source.ref_type is not None or body.output_mode == "new_node":
            count = await db.scalar(
                select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
            )
            if (count or 0) >= limits.max_nodes_per_canvas:
                raise ConflictError(
                    f"画布节点数量已达上限 {limits.max_nodes_per_canvas}", extra={"code": "canvas_node_limit"},
                )
            target = DramaCanvasNode(
                id=str(uuid4()), canvas_id=canvas.id, group_id=source.group_id, type="video",
                x=source.x + (source.width or 280.0) + 84.0, y=source.y,
                text=("【字幕/水印擦除】" + source.text)[:CANVAS_TEXT_MAX],
                settings={},
            )
            db.add(target)
            canvas.revision += 1
            await db.flush()
        count = await db.scalar(
            select(func.count()).select_from(DramaCanvasResult).where(DramaCanvasResult.node_id == target.id)
        )
        if (count or 0) >= limits.max_results_per_node:
            raise ConflictError(
                f"节点历史结果数量已达上限 {limits.max_results_per_node}，请先删除旧版本",
                extra={"code": "canvas_result_limit"},
            )
        object_id, poster_id = str(uuid4()), str(uuid4())
        frozen = {
            "erase_mode": body.mode, "regions": [region.model_dump(mode="json") for region in body.regions],
            "start_ms": body.start_ms, "end_ms": body.end_ms, "from_object_id": source_object_id,
            "from_node_id": source.id, "from_result_id": from_result_id,
            "from_ref_type": source.ref_type, "from_ref_id": source.ref_id, "poster_storage_id": poster_id,
        }
        row = DramaCanvasResult(node_id=target.id, kind="video", status="pending", source="edited", params=frozen)
        db.add(row)
        await db.flush()
        task_input = {
            "request": request.model_dump(mode="json"), "node_id": target.id, "target_node_id": target.id,
            "result_id": row.id, "object_id": object_id, "poster_object_id": poster_id, "params": frozen,
            "_local_media": {"project_owner_id": project.user_id},
        }
        if binding is not None:
            task_input["_project_model"] = project_ai_config.serialize_project_model(binding)
        return TaskSpec(
            project.id, None, f"drama.canvas_node:{target.id}", f"视频字幕/水印擦除 · {canvas.name}",
            bind_task_grant(task_input, grant),
        )

    async def bind_queued(self, db, task):
        row = await db.get(DramaCanvasResult, task.input["result_id"])
        if (row is None or row.node_id != task.input["target_node_id"]
                or row.task_id is not None or row.status != "pending"):
            raise ConflictError("视频擦除结果预留已变化")
        row.task_id = task.id
        await queue_canvas_task_event(db, task, status="queued", node_ids=[task.input["target_node_id"]])
        await db.flush()

    async def validate_retry(self, db, ctx, *, user_id, task):
        # 不自动重放可能计费的第三方提交；用户可明确重新发起擦除。
        if task.input["request"]["erase"]["mode"] == "external_api":
            raise ConflictError("第三方擦除任务不能自动重试，请核对厂商结果后重新发起")
        spec = await self.validate_and_claim(db, ctx, user_id=user_id, kind=task.kind, params=task.input["request"])
        if task_grant_identity(spec.input) != task_grant_identity(task.input):
            raise ConflictError("视频擦除的原协作授权已变化")
        return spec

    async def build_job(self, ctx, task, *, execution):
        if not matches_running(execution, task) or execution.kind != KIND:
            raise ConflictError("视频擦除的执行身份已变化")
        data = execution.input
        request = CanvasVideoEraseTaskParams.model_validate(data["request"])
        owner_id = data["_local_media"]["project_owner_id"]
        binding = None
        if request.erase.mode == "external_api" and request.erase.ai_config_id is not None:
            binding = project_ai_config.deserialize_project_model(
                data.get("_project_model"), actor_id=execution.actor_id, project_id=request.project_id,
                project_owner_id=owner_id,
            )
            if (binding is None or binding.model_type != "video" or binding.config_id != request.erase.ai_config_id
                    or binding.grant_identity != execution.grant_identity):
                raise ConflictError("视频擦除的原模型绑定已变化")
        job = CanvasVideoEraseJob(
            execution, request, data["result_id"], data["target_node_id"], owner_id,
            data["object_id"], data["poster_object_id"], data["params"], binding, ctx.cipher, ctx.settings,
        )
        async with ctx.sessionmaker() as db:
            row = await job.require_write(db)
            row.status = "generating"
            await db.commit()
        return job

    async def run(self, job: CanvasVideoEraseJob, ctx):
        yield "stage", {"stage": "正在读取源视频", "progress": 10}
        try:
            async with ffmpeg.temporary_directory(prefix="drama-canvas-erase-") as directory:
                async with ctx.sessionmaker() as db:
                    await job.require_write(db)
                    obj = await videos.require_object(db, job.request.project_id, job.params["from_object_id"], "video")
                    await db.commit()
                    source = (await exports.download(db, [obj], directory))[0]
                output, poster = directory / "erased.mp4", directory / "poster.jpg"
                probe = await ffmpeg._probe(source, settings=ctx.settings)
                video = next(stream for stream in probe["streams"] if stream["codec_type"] == "video")
                body = job.request.erase
                yield "stage", {"stage": "正在擦除字幕或水印", "progress": 35}
                if body.mode == "ffmpeg_delogo":
                    duration = await ffmpeg.erase_video_regions(
                        source, output, body.regions, start_ms=body.start_ms, end_ms=body.end_ms, settings=ctx.settings,
                    )
                else:
                    async with ctx.sessionmaker() as db:
                        await job.require_write(db)
                        if job.binding is not None:
                            config = await db.get(AIConfig, job.binding.config_id, populate_existing=True)
                            provider = HttpVideoEraseProvider(
                                ctx.cipher.decrypt(config.api_key_enc), config.base_url, config.model,
                                ctx.settings.video_erase_api_timeout_seconds,
                                allow_private=ctx.settings.allow_private_ai_endpoints,
                            )
                        else:
                            provider = HttpVideoEraseProvider(
                                ctx.settings.video_erase_api_key, ctx.settings.video_erase_api_url, "",
                                ctx.settings.video_erase_api_timeout_seconds,
                                allow_private=ctx.settings.allow_private_ai_endpoints, deployment_endpoint=True,
                            )
                        await db.commit()
                    hooks = DispatchHooks(lambda: job.send_lease(ctx))
                    try:
                        with use_dispatch_hooks(hooks):
                            duration = await provider.erase(
                                source, output, body.regions, width=int(video["width"]), height=int(video["height"]),
                                mask_data_url=body.mask_data_url, start_ms=body.start_ms, end_ms=body.end_ms,
                                settings=ctx.settings,
                            )
                    finally:
                        await asyncio.shield(hooks.aclose())
                await ffmpeg.extract_poster(output, poster, settings=ctx.settings)
                with output.open("rb") as handle:
                    mime = service._sniff(handle.read(4096))
                if mime not in {"video/mp4", "video/webm"}:
                    raise BadRequestError("视频擦除未产出有效视频文件")
                yield "stage", {"stage": "正在保存擦除视频与海报", "progress": 90}
                for path, oid, kind, content_type in (
                    (output, job.object_id, "video", mime), (poster, job.poster_object_id, "image", "image/jpeg"),
                ):
                    async with ctx.sessionmaker() as db, aclosing(exports.file_chunks(path)) as chunks:
                        await service.store(
                            db, owner_id=job.owner_id, project_id=job.request.project_id, plugin_id="drama",
                            scope="project", kind=kind, mime=content_type, source=chunks,
                            max_bytes=MAX_VIDEO_UPLOAD_BYTES if kind == "video" else 10 * 1024 * 1024,
                            origin=ORIGIN, object_id=oid, duration_ms=duration if kind == "video" else None,
                            write_guard=job.require_write,
                        )
        except AppError as exc:
            yield "error", {"detail": exc.detail}
            return
        yield "done", {
            "result_id": job.result_id, "node_id": job.target_node_id, "media_object_id": job.object_id,
            "poster_object_id": job.poster_object_id, "duration_ms": duration,
        }

    async def verify_event(self, db, task, *, job, execution, current_execution, event, data):
        if not same_execution(job.execution, current_execution):
            raise ConflictError("视频擦除的执行身份已变化")
        await job.require_write(db)

    async def verify_finalization(self, db, task, *, job, execution, current_execution, status, result, text):
        if (
            job is None or not same_execution(job.execution, current_execution) or not isinstance(result, dict)
            or result.get("result_id") != job.result_id or result.get("node_id") != job.target_node_id
            or result.get("media_object_id") != job.object_id or result.get("poster_object_id") != job.poster_object_id
            or type(result.get("duration_ms")) is not int or result["duration_ms"] <= 0
        ):
            raise ConflictError("视频擦除结果与原执行不匹配")
        row = await job.require_write(db)
        for oid, kind in ((job.object_id, "video"), (job.poster_object_id, "image")):
            obj = await db.get(MediaObject, oid, populate_existing=True)
            if (not canvas_export.valid_media(obj, project_id=job.request.project_id, owner_id=job.owner_id, kind=kind)
                    or obj.source != ORIGIN):
                raise ConflictError("视频擦除文件尚未保存")
        row.status, row.media_object_id, row.poster_object_id = "ready", job.object_id, job.poster_object_id
        row.duration_ms, row.error_message = result["duration_ms"], ""
        node = await db.get(DramaCanvasNode, job.target_node_id)
        node.current_result_id = row.id
        await db.flush()
        await queue_canvas_task_event(db, task, status="succeeded", node_ids=[node.id])

    async def finalize_failure(self, db, task):
        data = task.input
        row = await db.get(DramaCanvasResult, data["result_id"])
        if row is not None and row.task_id == task.id and row.status == "ready":
            return
        if row is not None and row.task_id == task.id:
            row.status = "cancelled" if task.status == "cancelled" else "failed"
            row.error_message = task.error or "视频擦除已停止"
        ids = list(await db.scalars(select(MediaObject.id).where(
            MediaObject.id.in_((data["object_id"], data["poster_object_id"])),
            MediaObject.project_id == task.project_id,
            MediaObject.owner_user_id == data["_local_media"]["project_owner_id"],
            MediaObject.scope == "project", MediaObject.plugin_id == "drama", MediaObject.parent_id.is_(None),
            MediaObject.source == ORIGIN, MediaObject.kind.in_(("video", "image")),
        )))
        if ids:
            await cleanup.mark_deleted(db, ids)
        await queue_canvas_task_event(db, task, status=task.status or "failed")

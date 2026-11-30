"""画布生成的输入汇集（纯函数排序/拼接/截断）、预检预览与任务发起入口。"""

from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.providers.base import AIProviderError
from app.ai.providers.video import build_video_provider
from app.ai.references import MAX_IMAGE_REFERENCES
from app.core.errors import BadRequestError, ConflictError
from app.models import AIConfig, Project
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import CanvasRefOut, CanvasRunRequest
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_refs
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service
from app.services.task_engine.admission import prepare_task_admission

KIND = "drama.canvas"


@dataclass(frozen=True)
class UpstreamNodeSnapshot:
    node_id: str
    node_type: str
    x: float
    y: float
    ref_type: str | None = None
    ref_deleted: bool = False
    ref_title: str = ""
    text: str = ""
    media_object_id: str | None = None


@dataclass(frozen=True)
class AssembledInputs:
    node_type: str
    upstream_texts: list[str] = field(default_factory=list)
    instruction: str = ""
    prompt: str = ""
    text_node_ids: list[str] = field(default_factory=list)
    image_nodes: list[dict[str, Any]] = field(default_factory=list)
    dropped_image_nodes: list[dict[str, Any]] = field(default_factory=list)
    unready_nodes: list[dict[str, Any]] = field(default_factory=list)
    max_reference_images: int | None = None


def image_model_max_references(provider: str, model: str) -> int:
    lowered = model.lower()
    if provider == "openai_compat" and lowered in ("dall-e-2", "dall-e-3"):
        return 0
    if provider == "gemini" and "imagen" in lowered:
        return 0
    return MAX_IMAGE_REFERENCES


def assemble_inputs(
    target_type: str,
    target_text: str,
    upstreams: list[UpstreamNodeSnapshot],
    *,
    max_reference_images: int | None = None,
) -> AssembledInputs:
    """纯函数：按从上到下、从左到右排序上游节点，拼接文本并按上限截断参考图。"""
    ordered = sorted(upstreams, key=lambda item: (item.y, item.x, item.node_id))
    upstream_texts: list[str] = []
    text_node_ids: list[str] = []
    image_nodes: list[dict[str, Any]] = []
    dropped_image_nodes: list[dict[str, Any]] = []
    unready_nodes: list[dict[str, Any]] = []
    seen_media: set[str] = set()
    limit = max_reference_images if max_reference_images is not None else 2**31 - 1

    for item in ordered:
        label = item.ref_title or f"节点 {item.node_id[:8]}"
        if item.ref_type is not None and item.ref_deleted:
            unready_nodes.append(
                {
                    "node_id": item.node_id,
                    "reason": f"上游引用节点（{label}）来源已删除，无法作为输入",
                    "code": "canvas_ref_deleted",
                }
            )
            continue

        out_kind = "text" if item.ref_type == "shot" else item.node_type
        if out_kind == "text":
            content = item.text.strip()
            if not content:
                msg = (
                    f"上游分镜节点（{label}）尚无视频提示词"
                    if item.ref_type == "shot"
                    else f"上游文本节点（{label}）尚未填写内容或生成结果"
                )
                unready_nodes.append(
                    {"node_id": item.node_id, "reason": msg, "code": "canvas_upstream_not_ready"}
                )
                continue
            upstream_texts.append(content)
            text_node_ids.append(item.node_id)
        elif out_kind == "image":
            if not item.media_object_id:
                msg = (
                    f"上游引用节点（{label}）尚未选定图片"
                    if item.ref_type is not None
                    else f"上游图片节点（{label}）尚无可用图片结果"
                )
                unready_nodes.append(
                    {"node_id": item.node_id, "reason": msg, "code": "canvas_upstream_not_ready"}
                )
                continue
            if item.media_object_id in seen_media:
                continue
            entry = {
                "node_id": item.node_id,
                "media_object_id": item.media_object_id,
                "label": label,
            }
            if len(image_nodes) >= limit:
                dropped_image_nodes.append(entry)
                continue
            seen_media.add(item.media_object_id)
            image_nodes.append(entry)

    instruction = target_text.strip()
    parts = [*upstream_texts]
    if instruction:
        parts.append(instruction)
    prompt = "\n\n".join(parts)

    return AssembledInputs(
        node_type=target_type,
        upstream_texts=upstream_texts,
        instruction=instruction,
        prompt=prompt,
        text_node_ids=text_node_ids,
        image_nodes=image_nodes,
        dropped_image_nodes=dropped_image_nodes,
        unready_nodes=unready_nodes,
        max_reference_images=max_reference_images,
    )


async def load_upstream_snapshots(
    db: AsyncSession, series: DramaSeries, canvas: DramaCanvas, node: DramaCanvasNode
) -> list[UpstreamNodeSnapshot]:
    source_ids = list(
        await db.scalars(
            select(DramaCanvasEdge.source_id).where(
                DramaCanvasEdge.canvas_id == canvas.id, DramaCanvasEdge.target_id == node.id
            )
        )
    )
    if not source_ids:
        return []
    up_nodes = list(
        await db.scalars(
            select(DramaCanvasNode).where(
                DramaCanvasNode.canvas_id == canvas.id, DramaCanvasNode.id.in_(source_ids)
            )
        )
    )
    refs: dict[str, CanvasRefOut] = await canvas_refs.resolve_nodes(db, series, up_nodes)

    result_ids = [n.current_result_id for n in up_nodes if n.ref_type is None and n.current_result_id is not None]
    results_by_id: dict[int, DramaCanvasResult] = {}
    if result_ids:
        for row in await db.scalars(
            select(DramaCanvasResult).where(
                DramaCanvasResult.id.in_(result_ids), DramaCanvasResult.status == "ready"
            )
        ):
            results_by_id[row.id] = row

    # 仅采纳属于本作品、未删除、ready 的短剧图片原件
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    candidate_media = {
        row.media_object_id
        for row in results_by_id.values()
        if row.kind == "image" and row.media_object_id
    }
    valid_media: set[str] = set()
    if candidate_media:
        valid_media = set(
            await db.scalars(
                select(MediaObject.id).where(
                    MediaObject.id.in_(candidate_media),
                    MediaObject.project_id == series.project_id,
                    MediaObject.owner_user_id == owner_user_id,
                    MediaObject.scope == "project",
                    MediaObject.plugin_id == "drama",
                    MediaObject.kind == "image",
                    MediaObject.parent_id.is_(None),
                    MediaObject.status == "ready",
                    MediaObject.deleted_at.is_(None),
                )
            )
        )

    snapshots: list[UpstreamNodeSnapshot] = []
    for up in up_nodes:
        if up.ref_type is not None:
            ref = refs.get(up.id)
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id,
                    node_type=up.type,
                    x=up.x,
                    y=up.y,
                    ref_type=up.ref_type,
                    ref_deleted=True if ref is None else ref.deleted,
                    ref_title="" if ref is None else ref.title,
                    text="" if ref is None or ref.deleted else ref.prompt,
                    media_object_id=None if ref is None or ref.deleted else ref.media_object_id,
                )
            )
            continue

        cur = results_by_id.get(up.current_result_id) if up.current_result_id is not None else None
        if up.type == "text":
            effective_text = (cur.text if cur is not None and cur.text.strip() else up.text) or ""
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id, node_type="text", x=up.x, y=up.y, text=effective_text
                )
            )
        elif up.type == "image":
            media_id = cur.media_object_id if cur is not None and cur.media_object_id in valid_media else None
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id, node_type="image", x=up.x, y=up.y, media_object_id=media_id
                )
            )
        else:
            snapshots.append(UpstreamNodeSnapshot(node_id=up.id, node_type=up.type, x=up.x, y=up.y))
    return snapshots


def max_images_for_config(node_type: str, cfg: AIConfig, *, allow_private: bool) -> int | None:
    if node_type == "text":
        return None
    if node_type == "image":
        return image_model_max_references(cfg.provider, cfg.model)
    try:
        provider = build_video_provider(cfg.provider, "", cfg.base_url, allow_private=allow_private)
        return provider.capabilities(cfg.model).max_images
    except AIProviderError as exc:
        raise BadRequestError(str(exc)) from exc


async def prepare_node_inputs(
    db: AsyncSession,
    series: DramaSeries,
    canvas: DramaCanvas,
    node: DramaCanvasNode,
    *,
    max_reference_images: int | None,
    strict: bool = True,
) -> AssembledInputs:
    if node.ref_type is not None:
        raise BadRequestError("引用节点只读，不能直接生成")
    snapshots = await load_upstream_snapshots(db, series, canvas, node)
    assembled = assemble_inputs(
        node.type, node.text, snapshots, max_reference_images=max_reference_images
    )
    if not strict:
        return assembled
    if assembled.unready_nodes:
        first = assembled.unready_nodes[0]
        raise BadRequestError(
            first["reason"],
            extra={
                "code": first["code"],
                "node_id": first["node_id"],
                "unready_nodes": assembled.unready_nodes,
            },
        )
    if node.type == "text" and not assembled.upstream_texts and not assembled.instruction:
        raise BadRequestError("请先填写文本指令或连入上游文本节点")
    if node.type in ("image", "video") and not assembled.prompt:
        label = "图片" if node.type == "image" else "视频"
        raise BadRequestError(f"{label}生成缺少提示词，请连入文本节点或填写补充说明")
    return assembled


async def preview_node_inputs(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    *,
    ai_config_id: int | None = None,
    ctx,
) -> dict[str, Any]:
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=False)
    if node.ref_type is not None:
        raise BadRequestError("引用节点不支持生成")
    _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id)
    max_images: int | None = None
    if access.can_use_ai and node.type in ("image", "video"):
        chosen_id = ai_config_id if ai_config_id is not None else (node.settings or {}).get("ai_config_id")
        try:
            binding = await project_ai_config.resolve_project_model(
                db,
                actor_id,
                series.project_id,
                node.type,
                config_id=chosen_id,
                cipher=ctx.cipher,
                allow_private=ctx.settings.allow_private_ai_endpoints,
            )
            cfg = await db.get(AIConfig, binding.config_id)
            if cfg is not None:
                max_images = max_images_for_config(
                    node.type, cfg, allow_private=ctx.settings.allow_private_ai_endpoints
                )
        except Exception:  # noqa: BLE001  模型未配置时仍返回未裁剪预览，不阻塞查看上游状态
            max_images = None
    assembled = await prepare_node_inputs(
        db, series, canvas, node, max_reference_images=max_images, strict=False
    )
    return {
        "node_id": node.id,
        "node_type": node.type,
        "upstream_texts": assembled.upstream_texts,
        "instruction": assembled.instruction,
        "prompt": assembled.prompt,
        "image_nodes": assembled.image_nodes,
        "dropped_image_nodes": assembled.dropped_image_nodes,
        "unready_nodes": assembled.unready_nodes,
        "max_reference_images": assembled.max_reference_images,
    }


async def start_run(
    db: AsyncSession,
    engine,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    body: CanvasRunRequest,
):
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=False)
    if node.ref_type is not None:
        raise BadRequestError("引用节点只读，不能直接生成")
    project_id = series.project_id
    await project_access.require_project(db, actor_id, project_id, "ai.use")
    ai_config_id = body.ai_config_id if body.ai_config_id is not None else (node.settings or {}).get("ai_config_id")
    node_type = node.type
    params = {
        "project_id": project_id,
        "series_id": series.id,
        "canvas_id": canvas.id,
        "node_id": node.id,
        "node_type": node_type,
        "ai_config_id": ai_config_id,
        "expected_config_instance_key": body.expected_config_instance_key,
    }
    await db.rollback()
    ctx = engine.ctx
    model = await project_ai_config.preflight_project_model(
        ctx.sessionmaker,
        actor,
        project_id,
        node_type,
        config_id=ai_config_id,
        cipher=ctx.cipher,
        allow_private=ctx.settings.allow_private_ai_endpoints,
        for_task_admission=True,
    )
    if (
        body.expected_config_instance_key is not None
        and model.binding.config_instance_key != body.expected_config_instance_key
    ):
        raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
    proof = await prepare_task_admission(ctx, actor, KIND, params, model_preflight=model)
    return await task_service.create_task(db, engine, actor_id, KIND, params, admission=proof)

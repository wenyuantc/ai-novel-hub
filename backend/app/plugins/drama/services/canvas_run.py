"""画布生成的输入汇集（纯函数排序/拼接/截断）、预检预览与任务发起入口。"""

from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.providers.base import AIProviderError
from app.ai.providers.video import _provider_type, build_video_provider
from app.ai.references import MAX_IMAGE_REFERENCES
from app.core.errors import BadRequestError, ConflictError
from app.models import AIConfig, Project
from app.models.media import MediaObject, MediaStorageLocation
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasRefOut,
    CanvasRunRequest,
    CanvasStage3DVideoCapabilitiesOut,
    CanvasVideoCapabilitiesOut,
)
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_lighting, canvas_models, canvas_refs, canvas_stage3d
from app.plugins.drama.services.canvas_fingerprint import FingerprintUpstream, compute_input_fingerprint
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service
from app.services.task_engine.admission import prepare_task_admission

KIND = "drama.canvas"


def model_type_for_node(node_type: str) -> str:
    if node_type == "note":
        raise BadRequestError("便签节点不支持 AI 生成")
    if node_type == "stage3d":
        raise BadRequestError("3D 导演台节点请打开 3D 编辑器离屏渲染参考图，不支持直接 AI 生成")
    if node_type == "script":
        return "text"
    if node_type in ("text", "image", "video", "audio"):
        return node_type
    return "text"


@dataclass(frozen=True)
class UpstreamNodeSnapshot:
    node_id: str
    node_type: str
    x: float
    y: float
    edge_role: str = "default"
    ref_type: str | None = None
    ref_deleted: bool = False
    ref_title: str = ""
    text: str = ""
    media_object_id: str | None = None
    spatial_prompt: str = ""


@dataclass(frozen=True)
class AssembledInputs:
    node_type: str
    upstream_texts: list[str] = field(default_factory=list)
    spatial_prompts: list[str] = field(default_factory=list)
    instruction: str = ""
    prompt: str = ""
    text_node_ids: list[str] = field(default_factory=list)
    first_frame_node: dict[str, Any] | None = None
    last_frame_node: dict[str, Any] | None = None
    image_nodes: list[dict[str, Any]] = field(default_factory=list)
    dropped_image_nodes: list[dict[str, Any]] = field(default_factory=list)
    audio_nodes: list[dict[str, Any]] = field(default_factory=list)
    video_nodes: list[dict[str, Any]] = field(default_factory=list)
    unready_nodes: list[dict[str, Any]] = field(default_factory=list)
    max_reference_images: int | None = None
    input_fingerprint: str = ""


def image_model_max_references(provider: str, model: str) -> int:
    lowered = model.lower()
    if provider == "openai_compat" and lowered in ("dall-e-2", "dall-e-3"):
        return 0
    if provider == "gemini" and "imagen" in lowered:
        return 0
    return MAX_IMAGE_REFERENCES


def validate_image_model_capability(
    provider: str,
    model: str,
    *,
    has_references: bool = False,
    has_mask: bool = False,
    aspect_ratio: str | None = None,
) -> None:
    """受理前校验“图片模型 × 参考图/蒙版 × 画幅”能力矩阵，避免不兼容请求进入队列或静默裁图。"""
    lowered = (model or "").strip().lower()
    if provider == "openai_compat":
        if has_mask and lowered == "dall-e-3":
            raise BadRequestError(
                "当前图片模型不支持蒙版精修编辑，请换用支持参考图与蒙版编辑的图片模型",
                extra={"code": "image_model_capability"},
            )
        if has_references and not has_mask and lowered in ("dall-e-2", "dall-e-3"):
            raise BadRequestError(
                f"当前图片模型（{model}）不支持参考图输入，请换用支持参考图的图片模型",
                extra={"code": "image_model_capability"},
            )
        if aspect_ratio not in (None, "1:1") and lowered.startswith(("gpt-image-1", "dall-e-")):
            raise BadRequestError(
                f"当前图片模型（{model}）仅支持 1:1 画幅，无法按 {aspect_ratio} 生成；"
                "请将画幅切换为 1:1 或换用支持多画幅的参考图模型（如 Gemini 原生生图模型）",
                extra={"code": "image_model_capability"},
            )
    elif provider == "gemini":
        if (has_references or has_mask) and "imagen" in lowered:
            raise BadRequestError(
                f"当前图片模型（{model}）不支持参考图或蒙版精修，请换用 Gemini 原生生图模型",
                extra={"code": "image_model_capability"},
            )
    elif provider not in ("openai_compat", "gemini"):
        # 允许自定义/测试适配器自行处理
        return


def assemble_inputs(
    target_type: str,
    target_text: str,
    upstreams: list[UpstreamNodeSnapshot],
    *,
    target_settings: dict[str, Any] | None = None,
    max_reference_images: int | None = None,
) -> AssembledInputs:
    """纯函数：按从上到下、从左到右排序上游节点，分离首尾帧/参考图/音轨并计算输入指纹。"""
    if target_type == "note":
        raise BadRequestError("便签节点不支持生成或输入预览")
    if target_type == "stage3d":
        raise BadRequestError("3D 导演台节点不支持生成或输入预览")
    ordered = sorted(
        (item for item in upstreams if item.node_type != "note"),
        key=lambda item: (item.y, item.x, item.node_id),
    )
    upstream_texts: list[str] = []
    spatial_prompts: list[str] = []
    seen_spatial_prompts: set[str] = set()
    text_node_ids: list[str] = []
    first_frame_node: dict[str, Any] | None = None
    last_frame_node: dict[str, Any] | None = None
    raw_ref_images: list[dict[str, Any]] = []
    audio_nodes: list[dict[str, Any]] = []
    video_nodes: list[dict[str, Any]] = []
    unready_nodes: list[dict[str, Any]] = []
    seen_ref_media: set[str] = set()
    seen_audio_media: set[str] = set()
    seen_video_media: set[str] = set()
    fp_upstreams: list[FingerprintUpstream] = []

    for item in ordered:
        label = item.ref_title or f"节点 {item.node_id[:8]}"
        out_kind = "text" if item.ref_type == "shot" else ("image" if item.node_type == "stage3d" else item.node_type)
        fp_upstreams.append(
            FingerprintUpstream(
                node_id=item.node_id,
                edge_role=item.edge_role or "default",
                out_kind=out_kind,
                ref_deleted=item.ref_deleted,
                text=item.text,
                media_object_id=item.media_object_id,
                spatial_prompt=item.spatial_prompt,
            )
        )
        if item.ref_type is not None and item.ref_deleted:
            unready_nodes.append(
                {
                    "node_id": item.node_id,
                    "reason": f"上游引用节点（{label}）来源已删除，无法作为输入",
                    "code": "canvas_ref_deleted",
                }
            )
            continue

        if out_kind in ("text", "script"):
            content = item.text.strip()
            if not content:
                msg = (
                    f"上游分镜节点（{label}）尚无视频提示词"
                    if item.ref_type == "shot"
                    else f"上游{'脚本' if out_kind == 'script' else '文本'}节点（{label}）尚未填写内容或生成结果"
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
                    else (
                        f"上游 3D 导演台（{label}）尚未离屏渲染参考图，请先打开 3D 导演台出图"
                        if item.node_type == "stage3d"
                        else f"上游图片节点（{label}）尚无可用图片结果"
                    )
                )
                unready_nodes.append(
                    {"node_id": item.node_id, "reason": msg, "code": "canvas_upstream_not_ready"}
                )
                continue
            entry = {
                "node_id": item.node_id,
                "media_object_id": item.media_object_id,
                "label": label,
                "role": item.edge_role or "default",
            }
            sp = (item.spatial_prompt or "").strip()
            if sp and sp not in seen_spatial_prompts and target_type in ("image", "video"):
                seen_spatial_prompts.add(sp)
                spatial_prompts.append(sp)
            if target_type == "video" and item.edge_role == "first_frame" and first_frame_node is None:
                first_frame_node = entry
                continue
            if target_type == "video" and item.edge_role == "last_frame" and last_frame_node is None:
                last_frame_node = entry
                continue
            if item.media_object_id in seen_ref_media:
                continue
            seen_ref_media.add(item.media_object_id)
            raw_ref_images.append(entry)
        elif out_kind == "audio":
            if not item.media_object_id:
                unready_nodes.append(
                    {
                        "node_id": item.node_id,
                        "reason": f"上游音频节点（{label}）尚无可用音频结果",
                        "code": "canvas_upstream_not_ready",
                    }
                )
                continue
            if item.media_object_id in seen_audio_media:
                continue
            seen_audio_media.add(item.media_object_id)
            audio_nodes.append(
                {
                    "node_id": item.node_id,
                    "media_object_id": item.media_object_id,
                    "label": label,
                    "role": item.edge_role or "audio",
                }
            )
        elif out_kind == "video":
            if not item.media_object_id:
                unready_nodes.append(
                    {
                        "node_id": item.node_id,
                        "reason": f"上游源视频节点（{label}）尚无可用视频结果",
                        "code": "canvas_upstream_not_ready",
                    }
                )
                continue
            if item.media_object_id in seen_video_media:
                continue
            seen_video_media.add(item.media_object_id)
            video_nodes.append(
                {
                    "node_id": item.node_id,
                    "media_object_id": item.media_object_id,
                    "label": label,
                    "role": item.edge_role or "default",
                }
            )

    limit = max_reference_images if max_reference_images is not None else 2**31 - 1
    reserved = (1 if first_frame_node is not None else 0) + (1 if last_frame_node is not None else 0)
    ref_budget = max(0, limit - reserved)
    image_nodes = raw_ref_images[:ref_budget]
    dropped_image_nodes = raw_ref_images[ref_budget:]

    instruction = target_text.strip()
    parts = [*upstream_texts]
    if instruction:
        parts.append(instruction)
    if target_type in ("image", "video") and spatial_prompts:
        parts.extend(spatial_prompts)
    if target_type == "image" and parts and isinstance((target_settings or {}).get("lighting"), dict):
        parts.append(canvas_lighting.build_lighting_prompt(target_settings["lighting"], relight=False))
    prompt = "\n\n".join(parts)

    fingerprint = compute_input_fingerprint(target_type, target_text, target_settings, fp_upstreams)

    return AssembledInputs(
        node_type=target_type,
        upstream_texts=upstream_texts,
        spatial_prompts=spatial_prompts,
        instruction=instruction,
        prompt=prompt,
        text_node_ids=text_node_ids,
        first_frame_node=first_frame_node,
        last_frame_node=last_frame_node,
        image_nodes=image_nodes,
        dropped_image_nodes=dropped_image_nodes,
        audio_nodes=audio_nodes,
        video_nodes=video_nodes,
        unready_nodes=unready_nodes,
        max_reference_images=max_reference_images,
        input_fingerprint=fingerprint,
    )


async def load_upstream_snapshots(
    db: AsyncSession, series: DramaSeries, canvas: DramaCanvas, node: DramaCanvasNode
) -> list[UpstreamNodeSnapshot]:
    edge_rows = (
        await db.execute(
            select(DramaCanvasEdge.source_id, DramaCanvasEdge.role).where(
                DramaCanvasEdge.canvas_id == canvas.id, DramaCanvasEdge.target_id == node.id
            )
        )
    ).all()
    if not edge_rows:
        return []
    role_by_source = {src_id: (role or "default") for src_id, role in edge_rows}
    source_ids = list(role_by_source)
    up_nodes = list(
        await db.scalars(
            select(DramaCanvasNode).where(
                DramaCanvasNode.canvas_id == canvas.id,
                DramaCanvasNode.id.in_(source_ids),
                DramaCanvasNode.type != "note",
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

    # 仅采纳属于本作品、未删除、ready 的短剧图片/音频原件
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    candidate_images = {
        row.media_object_id
        for row in results_by_id.values()
        if row.kind == "image" and row.media_object_id
    }
    candidate_audios = {
        row.media_object_id
        for row in results_by_id.values()
        if row.kind == "audio" and row.media_object_id
    }
    candidate_videos = {
        row.media_object_id
        for row in results_by_id.values()
        if row.kind == "video" and row.media_object_id
    }
    valid_media: set[str] = set()
    if candidate_images:
        valid_media |= set(
            await db.scalars(
                select(MediaObject.id).where(
                    MediaObject.id.in_(candidate_images),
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
    valid_audio: set[str] = set()
    if candidate_audios:
        valid_audio |= set(
            await db.scalars(
                select(MediaObject.id).where(
                    MediaObject.id.in_(candidate_audios),
                    MediaObject.project_id == series.project_id,
                    MediaObject.owner_user_id == owner_user_id,
                    MediaObject.scope == "project",
                    MediaObject.plugin_id == "drama",
                    MediaObject.kind == "audio",
                    MediaObject.parent_id.is_(None),
                    MediaObject.status == "ready",
                    MediaObject.deleted_at.is_(None),
                )
            )
        )
    valid_video: set[str] = set()
    if candidate_videos:
        valid_video |= set(
            await db.scalars(
                select(MediaObject.id).where(
                    MediaObject.id.in_(candidate_videos),
                    MediaObject.project_id == series.project_id,
                    MediaObject.owner_user_id == owner_user_id,
                    MediaObject.scope == "project",
                    MediaObject.plugin_id == "drama",
                    MediaObject.kind == "video",
                    MediaObject.parent_id.is_(None),
                    MediaObject.status == "ready",
                    MediaObject.deleted_at.is_(None),
                )
            )
        )

    # 针对 rendered 派生图片上游，批量查找入边对应的父 stage3d 节点用于继承空间提示词注入开关
    derived_up_ids = [
        up.id
        for up in up_nodes
        if up.ref_type is None
        and up.type == "image"
        and up.current_result_id is not None
        and results_by_id.get(up.current_result_id) is not None
        and results_by_id[up.current_result_id].source == "rendered"
    ]
    parent_stage3d_by_derived: dict[str, DramaCanvasNode] = {}
    if derived_up_ids:
        parent_edges = (
            await db.execute(
                select(DramaCanvasEdge.source_id, DramaCanvasEdge.target_id).where(
                    DramaCanvasEdge.canvas_id == canvas.id,
                    DramaCanvasEdge.target_id.in_(derived_up_ids),
                )
            )
        ).all()
        parent_src_ids = {src_id for src_id, _ in parent_edges}
        if parent_src_ids:
            parent_nodes = {
                pn.id: pn
                for pn in await db.scalars(
                    select(DramaCanvasNode).where(
                        DramaCanvasNode.canvas_id == canvas.id,
                        DramaCanvasNode.id.in_(parent_src_ids),
                        DramaCanvasNode.type == "stage3d",
                    )
                )
            }
            for src_id, dst_id in parent_edges:
                pn = parent_nodes.get(src_id)
                if pn is None:
                    continue
                cur_derived = results_by_id.get(
                    next((u.current_result_id for u in up_nodes if u.id == dst_id), None) or -1
                )
                from_id = (
                    cur_derived.params.get("from_node_id")
                    if (cur_derived is not None and isinstance(cur_derived.params, dict))
                    else None
                )
                if from_id is None or from_id == src_id:
                    parent_stage3d_by_derived[dst_id] = pn

    snapshots: list[UpstreamNodeSnapshot] = []
    for up in up_nodes:
        edge_role = role_by_source.get(up.id, "default")
        if up.ref_type is not None:
            ref = refs.get(up.id)
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id,
                    node_type=up.type,
                    x=up.x,
                    y=up.y,
                    edge_role=edge_role,
                    ref_type=up.ref_type,
                    ref_deleted=True if ref is None else ref.deleted,
                    ref_title="" if ref is None else ref.title,
                    text="" if ref is None or ref.deleted else ref.prompt,
                    media_object_id=None if ref is None or ref.deleted else ref.media_object_id,
                )
            )
            continue

        cur = results_by_id.get(up.current_result_id) if up.current_result_id is not None else None
        if up.type in ("text", "script"):
            effective_text = (cur.text if cur is not None and cur.text.strip() else up.text) or ""
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id,
                    node_type=up.type,
                    x=up.x,
                    y=up.y,
                    edge_role=edge_role,
                    text=effective_text,
                )
            )
        elif up.type in ("image", "stage3d"):
            media_id = cur.media_object_id if cur is not None and cur.media_object_id in valid_media else None
            spatial_prompt = (
                canvas_stage3d.resolve_upstream_spatial_prompt(up, cur, parent_stage3d_by_derived.get(up.id))
                if media_id
                else ""
            )
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id,
                    node_type=up.type,
                    x=up.x,
                    y=up.y,
                    edge_role=edge_role,
                    media_object_id=media_id,
                    spatial_prompt=spatial_prompt,
                )
            )
        elif up.type == "audio":
            media_id = cur.media_object_id if cur is not None and cur.media_object_id in valid_audio else None
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id,
                    node_type="audio",
                    x=up.x,
                    y=up.y,
                    edge_role=edge_role,
                    media_object_id=media_id,
                )
            )
        elif up.type == "video":
            media_id = cur.media_object_id if cur is not None and cur.media_object_id in valid_video else None
            snapshots.append(
                UpstreamNodeSnapshot(
                    node_id=up.id,
                    node_type="video",
                    x=up.x,
                    y=up.y,
                    edge_role=edge_role,
                    media_object_id=media_id,
                )
            )
        else:
            snapshots.append(
                UpstreamNodeSnapshot(node_id=up.id, node_type=up.type, x=up.x, y=up.y, edge_role=edge_role)
            )
    return snapshots


def max_images_for_config(node_type: str, cfg: AIConfig, *, allow_private: bool) -> int | None:
    if node_type in ("text", "script", "audio"):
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
    if node.type == "note":
        raise BadRequestError("便签节点不支持生成或输入预览")
    if node.type == "stage3d":
        raise BadRequestError("3D 导演台节点不支持生成或输入预览")
    if node.ref_type is not None:
        raise BadRequestError("引用节点只读，不能直接生成")
    snapshots = await load_upstream_snapshots(db, series, canvas, node)
    assembled = assemble_inputs(
        node.type,
        node.text,
        snapshots,
        target_settings=node.settings or {},
        max_reference_images=max_reference_images,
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
    if node.type in ("text", "script") and not assembled.upstream_texts and not assembled.instruction:
        label = "脚本" if node.type == "script" else "文本"
        raise BadRequestError(f"请先填写{label}指令或连入上游文本节点")
    if node.type == "audio":
        audio_settings = node.settings or {}
        audio_mode = audio_settings.get("audio_mode") or "tts"
        style_tags = audio_settings.get("style_tags") or []
        if audio_mode == "tts" and not assembled.prompt:
            raise BadRequestError("音频配音缺少台词文案，请连入文本节点或填写配音台词")
        if audio_mode == "bgm" and not assembled.prompt and not style_tags:
            raise BadRequestError("背景配乐缺少描述或风格标签，请连入文本节点、填写乐曲描述或选择风格标签")
        if audio_mode == "sfx" and not assembled.prompt and not style_tags:
            raise BadRequestError("环境音效缺少描述或风格标签，请连入文本节点、填写音效描述或选择风格标签")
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
    if node.type == "note":
        raise BadRequestError("便签节点不支持输入预览")
    if node.type == "stage3d":
        raise BadRequestError("3D 导演台节点不支持输入预览")
    if node.ref_type is not None:
        raise BadRequestError("引用节点不支持生成")
    _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id)
    max_images: int | None = None
    if access.can_use_ai and node.type in ("image", "video"):
        chosen_id = ai_config_id if ai_config_id is not None else (node.settings or {}).get("ai_config_id")
        if chosen_id is None:
            chosen_id = await canvas_models.resolve_canvas_model_id(
                db, canvas.id, actor_id, model_type_for_node(node.type)
            )
        try:
            binding = await project_ai_config.resolve_project_model(
                db,
                actor_id,
                series.project_id,
                model_type_for_node(node.type),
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
        "spatial_prompts": assembled.spatial_prompts,
        "instruction": assembled.instruction,
        "prompt": assembled.prompt,
        "first_frame_node": assembled.first_frame_node,
        "last_frame_node": assembled.last_frame_node,
        "image_nodes": assembled.image_nodes,
        "dropped_image_nodes": assembled.dropped_image_nodes,
        "audio_nodes": assembled.audio_nodes,
        "video_nodes": assembled.video_nodes,
        "unready_nodes": assembled.unready_nodes,
        "max_reference_images": assembled.max_reference_images,
        "input_fingerprint": assembled.input_fingerprint,
    }


async def require_video_not_lip_sync_mode(db: AsyncSession, canvas_id: int, node: DramaCanvasNode) -> None:
    """入口与写锁内共用的模式消歧守卫：对口型模式或带有默认（对口型源）上游视频连线的节点禁止普通视频生成。"""
    if node.type != "video":
        return
    if (node.settings or {}).get("video_mode") == "lip_sync":
        raise BadRequestError(
            "该视频节点已切换为「对口型模式」，请使用对口型入口或一键重跑对口型",
            extra={"code": "video_node_lip_sync_mode"},
        )
    has_default_upstream_video = await db.scalar(
        select(DramaCanvasEdge.source_id)
        .join(DramaCanvasNode, DramaCanvasNode.id == DramaCanvasEdge.source_id)
        .where(
            DramaCanvasEdge.canvas_id == canvas_id,
            DramaCanvasEdge.target_id == node.id,
            DramaCanvasEdge.role == "default",
            DramaCanvasNode.type == "video",
            DramaCanvasNode.ref_type.is_(None),
        )
        .limit(1)
    )
    if has_default_upstream_video is not None:
        raise BadRequestError(
            "该视频节点已连入「对口型源视频（default）」，请切换为对口型模式运行，"
            "或将连线角色改为动作参考（motion_ref）/ 视频重绘（style_ref）",
            extra={"code": "video_node_has_upstream_video"},
        )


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
    if node.type == "note":
        raise BadRequestError("便签节点不支持 AI 生成")
    if node.type == "stage3d":
        raise BadRequestError("3D 导演台节点请打开 3D 编辑器离屏渲染参考图，不支持直接 AI 生成")
    if node.ref_type is not None:
        raise BadRequestError("引用节点只读，不能直接生成")
    if node.type in ("image", "video") and node.current_result_id is not None:
        cur_res = await db.get(DramaCanvasResult, node.current_result_id)
        if canvas_stage3d.is_stage3d_rendered_snapshot(node, cur_res):
            raise BadRequestError(
                "该节点为 3D 机位构图参考快照，请在其右侧连接新的图片或视频节点生成成图，"
                "或使用图像编辑工坊/重新渲染该机位",
                extra={"code": "stage3d_snapshot_readonly_run"},
            )
        if canvas_stage3d.is_stage3d_rendered_video(node, cur_res):
            raise BadRequestError(
                "该节点为 3D 导演台导出的预演动画视频，不支持直接 AI 生成；"
                "可直接加入多轨时间线剪辑，或返回 3D 导演台重新导出",
                extra={"code": "stage3d_video_readonly_run"},
            )
    node_settings = node.settings or {}
    if node.type == "video":
        await require_video_not_lip_sync_mode(db, canvas.id, node)
    count = body.count
    if count == 1 and node.type == "image" and node_settings.get("candidate_count") in (2, 4):
        count = int(node_settings["candidate_count"])
    if count > 1 and node.type != "image":
        raise BadRequestError("仅图片节点支持多候选并发生成")
    project_id = series.project_id
    await project_access.require_project(db, actor_id, project_id, "ai.use")
    if "ai_config_id" in body.model_fields_set:
        ai_config_id = body.ai_config_id
    else:
        ai_config_id = node_settings.get("ai_config_id")
        if ai_config_id is None:
            ai_config_id = await canvas_models.resolve_canvas_model_id(
                db,
                canvas.id,
                actor_id,
                model_type_for_node(node.type),
                audio_mode=node_settings.get("audio_mode") if node.type == "audio" else None,
            )
    node_type = node.type
    params = {
        "project_id": project_id,
        "series_id": series.id,
        "canvas_id": canvas.id,
        "node_id": node.id,
        "node_type": node_type,
        "ai_config_id": ai_config_id,
        "expected_config_instance_key": body.expected_config_instance_key,
        "count": count,
    }
    await db.rollback()
    ctx = engine.ctx
    model = await project_ai_config.preflight_project_model(
        ctx.sessionmaker,
        actor,
        project_id,
        model_type_for_node(node_type),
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


async def _has_public_media_url(db: AsyncSession, settings) -> bool:
    if settings is not None and (getattr(settings, "public_base_url", "") or "").strip():
        return True
    s3_id = await db.scalar(
        select(MediaStorageLocation.id)
        .where(MediaStorageLocation.kind == "s3", MediaStorageLocation.state == "active")
        .limit(1)
    )
    return s3_id is not None


async def _resolve_effective_video_config(
    db: AsyncSession,
    actor_id: int,
    series: DramaSeries,
    canvas: DramaCanvas,
    *,
    ai_config_id: int | None = None,
) -> AIConfig | None:
    chosen_id = ai_config_id
    if chosen_id is None:
        chosen_id = await canvas_models.resolve_canvas_model_id(db, canvas.id, actor_id, "video")
    cfg: AIConfig | None = None
    if chosen_id is not None:
        cfg = await db.scalar(
            select(AIConfig).where(
                AIConfig.id == chosen_id,
                AIConfig.user_id == actor_id,
                AIConfig.model_type == "video",
            )
        )
    if cfg is None and ai_config_id is None:
        cfg = await db.scalar(
            select(AIConfig)
            .where(AIConfig.user_id == actor_id, AIConfig.model_type == "video")
            .order_by(AIConfig.is_default.desc(), AIConfig.id.asc())
            .limit(1)
        )
    if cfg is None and ai_config_id is None:
        _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id)
        if access.allow_owner_ai:
            project = await db.get(Project, series.project_id)
            if project is not None and project.user_id != actor_id:
                cfg = await db.scalar(
                    select(AIConfig)
                    .where(AIConfig.user_id == project.user_id, AIConfig.model_type == "video")
                    .order_by(AIConfig.is_default.desc(), AIConfig.id.asc())
                    .limit(1)
                )
    return cfg


async def get_video_capabilities(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
    *,
    ai_config_id: int | None = None,
    settings=None,
) -> CanvasVideoCapabilitiesOut:
    """解析当前画布生效视频模型的脱敏能力矩阵（不泄露配置名或密钥）。"""
    series, canvas = await canvas_svc.get_canvas(db, actor_id, canvas_id, write=False)
    has_public = await _has_public_media_url(db, settings)
    try:
        await project_access.require_project(db, actor_id, series.project_id, "ai.use")
    except Exception:  # noqa: BLE001
        return CanvasVideoCapabilitiesOut(available=False, has_public_media_url=has_public)
    cfg = await _resolve_effective_video_config(db, actor_id, series, canvas, ai_config_id=ai_config_id)
    if cfg is None:
        return CanvasVideoCapabilitiesOut(available=False, has_public_media_url=has_public)
    try:
        cap = _provider_type(cfg.provider).capabilities(cfg.model)
    except AIProviderError:
        return CanvasVideoCapabilitiesOut(available=False, has_public_media_url=has_public)
    return CanvasVideoCapabilitiesOut(
        available=True,
        provider=cfg.provider,
        supports_first_frame=bool(cap.supports_first_frame),
        supports_last_frame=bool(cap.supports_last_frame),
        max_images=int(cap.max_images),
        max_videos=int(cap.max_videos),
        max_audios=int(cap.max_audios),
        allowed_durations=list(cap.effective_durations()),
        aspect_ratios=list(cap.aspect_ratios),
        resolutions=list(cap.resolutions),
        supports_motion_ref=bool(cap.supports_motion_ref),
        supports_style_ref=bool(cap.supports_style_ref),
        supports_camera_control=bool(cap.supports_camera_control),
        camera_presets=list(cap.camera_presets),
        supports_motion_strength=bool(cap.supports_motion_strength),
        supports_quality_mode=bool(cap.supports_quality_mode),
        supports_negative_prompt=bool(cap.supports_negative_prompt),
        supports_character_orientation=bool(cap.supports_character_orientation),
        supports_subject_binding=bool(cap.supports_subject_binding),
        supports_motion_brush=bool(cap.supports_motion_brush),
        has_public_media_url=has_public,
    )


async def get_stage3d_video_capabilities(
    db: AsyncSession,
    actor_id: int,
    canvas_id: int,
) -> CanvasStage3DVideoCapabilitiesOut:
    """解析当前画布生效视频模型的脱敏能力矩阵（仅输出首尾帧/时长/画幅能力，不泄露模型名或密钥）。"""
    caps = await get_video_capabilities(db, actor_id, canvas_id)
    if not caps.available:
        return CanvasStage3DVideoCapabilitiesOut(available=False)
    return CanvasStage3DVideoCapabilitiesOut(
        available=True,
        supports_first_frame=caps.supports_first_frame,
        supports_last_frame=caps.supports_last_frame,
        max_images=caps.max_images,
        allowed_durations=caps.allowed_durations,
        aspect_ratios=caps.aspect_ratios,
        resolutions=caps.resolutions,
    )

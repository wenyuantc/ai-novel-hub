"""短剧画布一键角色三视图（3×1）与 2×2 多表情设定表生成服务。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError
from app.models import Project, Task
from app.plugins.drama.canvas_models import DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasCharacterSheetOut,
    CanvasCharacterSheetRequest,
    CharacterSheetMode,
)
from app.plugins.drama.models import DramaCharacter, DramaLook, DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_models, canvas_refs, canvas_run, videos
from app.plugins.drama.styles import STYLES
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service
from app.services.task_engine.admission import prepare_task_admission

DEFAULT_TURNAROUND_LABELS: tuple[str, ...] = ("正面视图", "侧面视图", "背面视图")
DEFAULT_EXPRESSION_LABELS: tuple[str, ...] = ("平静", "喜悦", "愤怒", "悲伤")


async def resolve_look_image_with_fallback(
    db: AsyncSession,
    series: DramaSeries,
    look_id: int,
) -> tuple[DramaLook, DramaCharacter, str | None, bool]:
    """解析角色造型选定图片；若非默认造型尚无图，则自动回退同角色默认造型的选定图片。"""
    row = (
        await db.execute(
            select(DramaLook, DramaCharacter)
            .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
            .where(DramaCharacter.series_id == series.id, DramaLook.id == look_id)
        )
    ).one_or_none()
    if row is None:
        raise BadRequestError("该角色造型引用来源已删除，无法生成设定表")
    look, character = row
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    selected = await canvas_refs._selected_asset_images(  # noqa: SLF001
        db, series.id, series.project_id, owner_user_id, {"look": {look.id}}
    )
    direct = selected.get(("look", look.id))
    if direct:
        return look, character, direct, False
    if not look.is_default:
        default_look = await db.scalar(
            select(DramaLook).where(
                DramaLook.character_id == look.character_id,
                DramaLook.is_default.is_(True),
            )
        )
        if default_look is not None:
            fb_selected = await canvas_refs._selected_asset_images(  # noqa: SLF001
                db, series.id, series.project_id, owner_user_id, {"look": {default_look.id}}
            )
            fb_oid = fb_selected.get(("look", default_look.id))
            if fb_oid:
                return look, character, fb_oid, True
    return look, character, None, False


def build_character_sheet_prompt(
    sheet_type: CharacterSheetMode,
    *,
    subject_name: str = "",
    subject_desc: str = "",
    style_key: str = "3d",
    panel_labels: list[str] | None = None,
    extra_prompt: str = "",
) -> str:
    """组装高一致性角色三视图（3×1）或 2×2 多表情设定表生图提示词。"""
    style_label = STYLES.get(style_key, style_key)
    subject_line = f"角色主体：{subject_name}。" if subject_name else "角色主体：严格以参考图中的人物为核心角色。"
    desc_clean = subject_desc.strip()[:800]
    extra_clean = extra_prompt.strip()

    if sheet_type == "turnaround_3view":
        labels = panel_labels if panel_labels and len(panel_labels) == 3 else list(DEFAULT_TURNAROUND_LABELS)
        parts = [
            "【专业角色设定三视图 · 3×1 无边框等分】",
            f"请严格基于参考图生成一张专业影视动画角色全身三视图设定表（Character Turnaround Sheet），"
            f"画面水平严格均匀三等分（3 列 × 1 行，每栏占整图宽度的严格 1/3），画风统一为「{style_label}」。",
            subject_line,
            (
                f"从左到右三栏严格对应："
                f"左栏（1/3）：{labels[0]}（全身正视，自然直立 A-pose，面向镜头）；"
                f"中栏（1/3）：{labels[1]}（全身 90° 纯侧面轮廓，清晰呈现侧颜、发型与服装侧面剪裁）；"
                f"右栏（1/3）：{labels[2]}（全身正背面视角，清晰呈现背后发型、发饰与服装背部结构）。"
            ),
            "一致性强约束：三栏必须严格保持同一人物的五官特征、身高头身比、发型发色、服装款式材质、饰品配件与配色完全一致，"
            "头部与脚部水平基线对齐，站姿端正不遮挡关键服饰结构。",
            "排版与画质强约束：纯浅灰白无影摄影棚均匀柔和平光背景（neutral clean studio backdrop），"
            "严禁出现任何外边框、黑边、分割线、文字标签、英文标注、编号或水印，"
            "确保画面可直接按严格 1/3 边界裁切为三张独立参考图。",
        ]
    else:
        labels = panel_labels if panel_labels and len(panel_labels) == 4 else list(DEFAULT_EXPRESSION_LABELS)
        parts = [
            "【专业角色 2×2 多表情设定表 · 无边框等分】",
            f"请严格基于参考图生成一张专业角色多表情特写设定表（2×2 Character Expression Sheet），"
            f"画面严格均匀四等分（2 列 × 2 行，每格占宽 1/2、高 1/2），画风统一为「{style_label}」。",
            subject_line,
            (
                f"四格严格对应肩部以上近景特写（Head-and-Shoulders Close-Up）："
                f"左上格（第1行第1列）：「{labels[0]}」表情；"
                f"右上格（第1行第2列）：「{labels[1]}」表情；"
                f"左下格（第2行第1列）：「{labels[2]}」表情；"
                f"右下格（第2行第2列）：「{labels[3]}」表情。"
            ),
            "一致性强约束：四格必须严格保持同一人物的面容骨骼、发型、瞳色、衣领服装、景别构图与均匀柔和棚拍光影完全一致，"
            "仅精准演绎四种不同情绪的眉眼、嘴角与面部微表情张力。",
            "排版与画质强约束：纯浅灰白干净摄影棚背景，严禁出现任何外边框、网格分割线、文字标签、气泡、字幕或水印，"
            "确保画面可直接按严格 2×2 边界裁切为四张独立表情参考图。",
        ]

    if desc_clean:
        parts.append(f"角色外貌与造型设定：{desc_clean}")
    if extra_clean:
        parts.append(f"导演补充要求：{extra_clean}")
    return "\n".join(parts)


async def _resolve_normal_node_source(
    db: AsyncSession,
    series: DramaSeries,
    canvas_id: int,
    src: DramaCanvasNode,
    result_id: int | None,
) -> tuple[str, str, int | None, bool, str, str]:
    """解析普通图片节点的参考图：优先指定结果或当前结果，否则回退首个已就绪上游图片节点。"""
    if result_id is not None:
        res = await db.get(DramaCanvasResult, result_id, populate_existing=True)
        if res is None or res.node_id != src.id or res.status != "ready" or not res.media_object_id:
            raise BadRequestError("所选图片结果未完成，无法生成角色设定表")
        return res.media_object_id, src.id, res.id, False, "", (src.text or "").strip()

    if src.current_result_id is not None:
        cur = await db.get(DramaCanvasResult, src.current_result_id, populate_existing=True)
        if cur is not None and cur.node_id == src.id and cur.status == "ready" and cur.media_object_id:
            return cur.media_object_id, src.id, cur.id, False, "", (src.text or "").strip()

    upstream_nodes = list(
        await db.scalars(
            select(DramaCanvasNode)
            .join(DramaCanvasEdge, DramaCanvasEdge.source_id == DramaCanvasNode.id)
            .where(
                DramaCanvasEdge.canvas_id == canvas_id,
                DramaCanvasEdge.target_id == src.id,
                DramaCanvasNode.canvas_id == canvas_id,
                DramaCanvasNode.type == "image",
            )
            .order_by(DramaCanvasNode.x, DramaCanvasNode.y, DramaCanvasNode.id)
        )
    )
    for up in upstream_nodes:
        if up.ref_type == "look" and up.ref_id is not None:
            try:
                look, character, oid, used_fb = await resolve_look_image_with_fallback(db, series, up.ref_id)
            except BadRequestError:
                continue
            if oid:
                name = f"{character.name}·{look.name}"
                desc = "；".join(
                    p.strip()
                    for p in (character.appearance, look.styling, look.image_prompt, src.text)
                    if p and p.strip()
                )
                return oid, up.id, None, used_fb, name, desc
        elif up.ref_type is not None:
            ref = (await canvas_refs.resolve_nodes(db, series, [up])).get(up.id)
            if ref is not None and not ref.deleted and ref.media_object_id:
                desc = "；".join(p.strip() for p in (ref.prompt, src.text) if p and p.strip())
                return ref.media_object_id, up.id, None, False, ref.title, desc
        elif up.current_result_id is not None:
            up_res = await db.get(DramaCanvasResult, up.current_result_id, populate_existing=True)
            if up_res is not None and up_res.node_id == up.id and up_res.status == "ready" and up_res.media_object_id:
                desc = "；".join(p.strip() for p in (up.text, src.text) if p and p.strip())
                return up_res.media_object_id, up.id, up_res.id, False, "", desc

    raise BadRequestError("该图片节点及上游均尚无可用参考图，请先生成、上传图片或连接角色造型节点")


async def start_character_sheet(
    db: AsyncSession,
    engine,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    body: CanvasCharacterSheetRequest,
) -> CanvasCharacterSheetOut:
    """一键发起角色三视图（3×1）或 2×2 多表情设定表任务，复用中央单一原子受理事务。"""
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})

    # 阶段 1：短只读事务收集参考图、回退逻辑与静态校验，随后立即 rollback 释放事务
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=True)
    if src.type != "image":
        raise BadRequestError("仅角色造型引用节点或普通图片节点支持一键角色三视图与设定表")
    if src.ref_type not in (None, "look"):
        raise BadRequestError("仅角色造型引用节点或普通图片节点支持一键角色三视图与设定表")
    await project_access.require_project(db, actor_id, series.project_id, "ai.use")

    used_default_look_fallback = False
    from_result_id: int | None = None
    source_media_node_id = src.id
    subject_name = ""
    subject_desc = ""

    if src.ref_type == "look":
        if body.result_id is not None:
            raise BadRequestError("角色造型引用节点不支持选择画布历史结果")
        if src.ref_id is None:
            raise BadRequestError("该角色造型引用缺少来源标识，无法生成设定表")
        look, character, source_object_id, used_default_look_fallback = await resolve_look_image_with_fallback(
            db, series, src.ref_id
        )
        if not source_object_id:
            raise BadRequestError("该角色造型及默认造型均尚无可用参考图，请先生成或上传角色造型图")
        subject_name = f"{character.name}·{look.name}"
        subject_desc = "；".join(
            p.strip()
            for p in (character.appearance, look.styling, look.image_prompt)
            if p and p.strip()
        )
    else:
        (
            source_object_id,
            source_media_node_id,
            from_result_id,
            used_default_look_fallback,
            subject_name,
            subject_desc,
        ) = await _resolve_normal_node_source(db, series, canvas.id, src, body.result_id)

    await videos.require_object(db, series.project_id, source_object_id, "image")

    if body.sheet_type == "turnaround_3view":
        cols, rows = 3, 1
        panel_labels = list(DEFAULT_TURNAROUND_LABELS)
        default_ratio = "16:9"
        sheet_label = "角色三视图"
    else:
        cols, rows = 2, 2
        panel_labels = list(body.expressions) if body.expressions else list(DEFAULT_EXPRESSION_LABELS)
        default_ratio = "1:1"
        sheet_label = "2×2 多表情设定表"

    resolved_aspect_ratio = body.aspect_ratio or default_ratio
    output_mode = "new_node" if src.ref_type is not None else body.output_mode
    has_explicit_model = "ai_config_id" in body.model_fields_set
    pinned_ai_config_id = body.ai_config_id if has_explicit_model else (src.settings or {}).get("ai_config_id")
    ai_config_id = pinned_ai_config_id
    if ai_config_id is None:
        ai_config_id = await canvas_models.resolve_canvas_model_id(db, canvas.id, actor_id, "image")

    prompt = build_character_sheet_prompt(
        body.sheet_type,
        subject_name=subject_name,
        subject_desc=subject_desc,
        style_key=series.style,
        panel_labels=panel_labels,
        extra_prompt=body.prompt,
    )

    default_tail = "正/侧/背" if body.sheet_type == "turnaround_3view" else "四表情"
    label_tail = subject_name or body.prompt.strip() or default_tail
    new_node_settings: dict[str, Any] = {
        "aspect_ratio": resolved_aspect_ratio,
        "grid_cols": cols,
        "grid_rows": rows,
        "sheet_mode": body.sheet_type,
    }
    if pinned_ai_config_id is not None:
        new_node_settings["ai_config_id"] = pinned_ai_config_id

    apply_node_settings: dict[str, Any] = {
        "grid_cols": cols,
        "grid_rows": rows,
        "sheet_mode": body.sheet_type,
    }
    if body.aspect_ratio is not None:
        apply_node_settings["aspect_ratio"] = body.aspect_ratio
    if has_explicit_model:
        apply_node_settings["ai_config_id"] = body.ai_config_id

    edit_spec: dict[str, Any] = {
        "mode": "character_sheet",
        "sheet_type": body.sheet_type,
        "cols": cols,
        "rows": rows,
        "panel_labels": panel_labels,
        "used_default_look_fallback": used_default_look_fallback,
        "source_object_id": source_object_id,
        "from_node_id": src.id,
        "source_media_node_id": source_media_node_id,
        "from_result_id": from_result_id,
        "from_ref_type": src.ref_type,
        "from_ref_id": src.ref_id,
        "output_mode": output_mode,
        "aspect_ratio": resolved_aspect_ratio,
        "prompt": prompt,
        "new_node_text": f"【{sheet_label}】{label_tail}"[:4000],
        "new_node_settings": new_node_settings,
        "apply_node_settings": apply_node_settings,
    }

    project_id = series.project_id
    series_id = series.id
    src_id = src.id
    await db.rollback()

    # 阶段 2：锁外模型预检、模型能力预检与受理证明
    params = {
        "project_id": project_id,
        "series_id": series_id,
        "canvas_id": canvas_id,
        "node_id": src_id,
        "node_type": "image",
        "ai_config_id": ai_config_id,
        "expected_config_instance_key": body.expected_config_instance_key,
        "count": 1,
        "edit_spec": edit_spec,
    }
    ctx = engine.ctx
    model = await project_ai_config.preflight_project_model(
        ctx.sessionmaker,
        actor,
        project_id,
        "image",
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
    canvas_run.validate_image_model_capability(
        model.config.provider,
        model.config.model,
        has_references=True,
        has_mask=False,
        aspect_ratio=resolved_aspect_ratio,
    )
    proof = await prepare_task_admission(ctx, actor, canvas_run.KIND, params, model_preflight=model)

    # 阶段 3：中央单一受理事务原子创建派生节点/更新设定表元数据并入队
    task_out = await task_service.create_task(db, engine, actor_id, canvas_run.KIND, params, admission=proof)

    # 阶段 4：返回实际目标节点 ID、完整任务对象与最新画布
    task_row = await db.get(Task, task_out.id)
    target_node_id = (
        task_row.input.get("target_node_id")
        if task_row is not None and isinstance(task_row.input, dict)
        else None
    ) or src_id
    updated_canvas = await canvas_svc.read_canvas(db, actor_id, canvas_id)
    return CanvasCharacterSheetOut(
        node_id=target_node_id,
        sheet_type=body.sheet_type,
        cols=cols,
        rows=rows,
        panel_labels=panel_labels,
        task_id=task_out.id,
        task_key=task_out.task_key,
        task=task_out,
        canvas=updated_canvas,
    )

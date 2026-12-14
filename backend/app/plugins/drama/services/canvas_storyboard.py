"""画布脚本/9 宫格分镜服务：结构化拆镜解析、9 宫格生图、Pillow 精确切图与分镜流水线一键展开。"""

import asyncio
from contextlib import aclosing
from io import BytesIO
from typing import Any
from uuid import uuid4

from PIL import Image
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.images import MAX_COVER_BYTES
from app.ai.json_extract import extract_json
from app.core.errors import BadRequestError
from app.media import service
from app.models import Project
from app.plugins import state as plugin_state
from app.plugins.drama.canvas_models import (
    DramaCanvasEdge,
    DramaCanvasGroup,
    DramaCanvasNode,
    DramaCanvasResult,
)
from app.plugins.drama.canvas_schemas import (
    VALID_GRID_SHAPES,
    CanvasDetailOut,
    CanvasExpandShotsOut,
    CanvasExpandShotsRequest,
    CanvasGenerateGridOut,
    CanvasGenerateGridRequest,
    CanvasRunRequest,
    CanvasScriptShotsUpdate,
    CanvasSplitGridOut,
    CanvasSplitGridRequest,
    ScriptShotItem,
)
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_media, canvas_run, videos
from app.plugins.drama.services.canvas_collab import queue_canvas_changed
from app.plugins.drama.settings import DramaSettings, get_drama_settings
from app.plugins.drama.styles import STYLES


def parse_canvas_script_shots(raw: str, *, cfg: DramaSettings | None = None) -> list[dict[str, Any]]:
    """从模型输出中提取并规范化结构化分镜列表。"""
    limits = cfg if cfg is not None else DramaSettings()
    data = extract_json(raw)
    if isinstance(data, list):
        raw_shots = data
    elif isinstance(data, dict) and isinstance(data.get("shots"), list):
        raw_shots = data["shots"]
    else:
        raise BadRequestError("脚本拆镜输出格式无效，缺少 shots 数组")
    if not raw_shots:
        raise BadRequestError("脚本拆镜结果为空，请补充剧情内容后重试")

    normalized: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_shots[:24], start=1):
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or f"镜头 {idx}").strip()[:200] or f"镜头 {idx}"
        shot_size = str(item.get("shot_size") or "中景").strip()[:100] or "中景"
        camera_move = str(item.get("camera_move") or "固定").strip()[:100] or "固定"
        visual_prompt = str(item.get("visual_prompt") or item.get("description") or title).strip()[:4000]
        video_prompt = str(item.get("video_prompt") or visual_prompt).strip()[:4000]
        dialogue = str(item.get("dialogue") or "").strip()[:2000]
        try:
            dur = int(item.get("duration_seconds", 5))
        except (TypeError, ValueError):
            dur = 5
        dur = max(limits.shot_duration_min_seconds, min(limits.shot_duration_max_seconds, dur))
        normalized.append(
            ScriptShotItem(
                index=idx,
                title=title,
                shot_size=shot_size,
                camera_move=camera_move,
                visual_prompt=visual_prompt,
                video_prompt=video_prompt,
                dialogue=dialogue,
                duration_seconds=dur,
            ).model_dump()
        )
    if not normalized:
        raise BadRequestError("未能解析出有效分镜条目，请调整剧本指令后重试")
    return normalized


def format_shots_summary(shots: list[dict[str, Any]]) -> str:
    """将结构化分镜格式化为可读文本，供下游节点引用或预览。"""
    lines: list[str] = []
    for i, s in enumerate(shots, start=1):
        title = s.get("title", "")
        size = s.get("shot_size", "中景")
        move = s.get("camera_move", "固定")
        dur = s.get("duration_seconds", 5)
        lines.append(f"镜{i}【{title} | {size} · {move} · {dur}s】")
        if s.get("visual_prompt"):
            lines.append(f"画面：{s['visual_prompt']}")
        if s.get("dialogue"):
            lines.append(f"台词：{s['dialogue']}")
    return "\n".join(lines)


def build_grid_prompt(shots: list[dict[str, Any]], cols: int, rows: int, style_key: str) -> str:
    """组装 2×2 或 3×3 分镜接触表（Contact Sheet）生图提示词。"""
    total = cols * rows
    style_label = STYLES.get(style_key, style_key)
    selected = shots[:total]
    panel_lines: list[str] = []
    for idx in range(total):
        r = idx // cols + 1
        c = idx % cols + 1
        if idx < len(selected):
            shot = selected[idx]
            desc = (shot.get("visual_prompt") or shot.get("title") or f"Shot {idx + 1}").strip()
            shot_size = shot.get("shot_size") or ""
            panel_lines.append(f"第{r}行第{c}列（镜{idx + 1}，{shot_size}）：{desc}")
        else:
            panel_lines.append(f"第{r}行第{c}列：延续前镜氛围的空镜过场画面")
    header = (
        f"请生成一张严格对齐的 {rows}×{cols} 分镜接触表（Contact Sheet），共 {total} 个等大矩形画格，"
        f"画风统一为「{style_label}」，所有画格保持同一套主角外貌、服装、场景与光影质感。"
        "要求：严格均匀分格、无多余宽边框、画面内严禁出现任何文字/编号/字幕水印。\n"
    )
    return header + "\n".join(panel_lines)


def _auto_trim_outer_border(img: Image.Image) -> Image.Image:
    """自动检测并裁去整图四周最多 5% 的纯色白边/黑边。"""
    w, h = img.size
    if w < 64 or h < 64:
        return img
    rgb = img.convert("RGB")
    px = rgb.load()
    max_x = max(1, int(w * 0.05))
    max_y = max(1, int(h * 0.05))

    def _is_uniform_row(y: int) -> bool:
        step = max(1, w // 32)
        samples = [px[x, y] for x in range(0, w, step)]
        r0, g0, b0 = samples[0]
        if not ((r0 <= 18 and g0 <= 18 and b0 <= 18) or (r0 >= 238 and g0 >= 238 and b0 >= 238)):
            return False
        return all(abs(r - r0) <= 14 and abs(g - g0) <= 14 and abs(b - b0) <= 14 for r, g, b in samples)

    def _is_uniform_col(x: int) -> bool:
        step = max(1, h // 32)
        samples = [px[x, y] for y in range(0, h, step)]
        r0, g0, b0 = samples[0]
        if not ((r0 <= 18 and g0 <= 18 and b0 <= 18) or (r0 >= 238 and g0 >= 238 and b0 >= 238)):
            return False
        return all(abs(r - r0) <= 14 and abs(g - g0) <= 14 and abs(b - b0) <= 14 for r, g, b in samples)

    top = 0
    while top < max_y and _is_uniform_row(top):
        top += 1
    bottom = h - 1
    while bottom > h - 1 - max_y and _is_uniform_row(bottom):
        bottom -= 1
    left = 0
    while left < max_x and _is_uniform_col(left):
        left += 1
    right = w - 1
    while right > w - 1 - max_x and _is_uniform_col(right):
        right -= 1

    if right - left >= w * 0.8 and bottom - top >= h * 0.8 and (left > 0 or top > 0 or right < w - 1 or bottom < h - 1):
        return rgb.crop((left, top, right + 1, bottom + 1))
    return rgb


def slice_grid_image(
    image_bytes: bytes,
    *,
    cols: int = 3,
    rows: int = 3,
    trim_margin_ratio: float = 0.02,
    auto_trim_border: bool = True,
) -> list[bytes]:
    """将 3×1 / 2×2 / 2×3 / 3×2 / 3×3 接触表或设定表按精确网格切分为独立高质量 PNG 字节列表。"""
    if (cols, rows) not in VALID_GRID_SHAPES:
        raise BadRequestError("网格行列仅支持 3×1、2×2、2×3、3×2 或 3×3")
    with Image.open(BytesIO(image_bytes)) as opened:
        rgb = opened.convert("RGB")
        img = _auto_trim_outer_border(rgb) if auto_trim_border else rgb
        w, h = img.size
        if w < cols * 16 or h < rows * 16:
            raise BadRequestError("图片分辨率过小，无法进行宫格切分")
        cell_w = w / cols
        cell_h = h / rows
        clamped_margin = max(0.0, min(0.08, trim_margin_ratio))
        pad_x = int(cell_w * clamped_margin)
        pad_y = int(cell_h * clamped_margin)
        panels: list[bytes] = []
        for r in range(rows):
            for c in range(cols):
                x0 = int(round(c * cell_w)) + pad_x
                y0 = int(round(r * cell_h)) + pad_y
                x1 = int(round((c + 1) * cell_w)) - pad_x
                y1 = int(round((r + 1) * cell_h)) - pad_y
                if x1 - x0 < 8 or y1 - y0 < 8:
                    x0, y0 = int(round(c * cell_w)), int(round(r * cell_h))
                    x1, y1 = int(round((c + 1) * cell_w)), int(round((r + 1) * cell_h))
                crop = img.crop((x0, y0, x1, y1))
                buf = BytesIO()
                crop.save(buf, format="PNG")
                panels.append(buf.getvalue())
        return panels


def _inspect_panel_sizes(panels: list[bytes]) -> list[tuple[int, int]]:
    sizes: list[tuple[int, int]] = []
    for raw in panels:
        with Image.open(BytesIO(raw)) as im:
            sizes.append(im.size)
    return sizes


async def load_script_shots(db: AsyncSession, node: DramaCanvasNode) -> list[dict[str, Any]]:
    if node.type != "script" or node.ref_type is not None:
        raise BadRequestError("仅脚本分镜节点支持读取分镜表")
    if node.current_result_id is None:
        return []
    row = await db.get(DramaCanvasResult, node.current_result_id, populate_existing=True)
    if row is None or row.node_id != node.id or row.status != "ready":
        return []
    raw = (row.params or {}).get("shots")
    if isinstance(raw, list):
        return [item for item in raw if isinstance(item, dict)]
    return []


async def update_script_shots(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, body: CanvasScriptShotsUpdate
) -> CanvasDetailOut:
    """保存用户在脚本分镜节点内手工微调后的结构化分镜列表。"""
    series, canvas, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    if node.type != "script" or node.ref_type is not None:
        raise BadRequestError("仅脚本分镜节点支持编辑结构化分镜")
    shots = [
        ScriptShotItem(**{**s.model_dump(), "index": idx}).model_dump()
        for idx, s in enumerate(body.shots, start=1)
    ]
    limits = await get_drama_settings(db)
    previous = await load_script_shots(db, node)
    for index, shot in enumerate(shots):
        canvas_svc.validate_duration_settings(
            "video", shot, limits, previous=previous[index] if index < len(previous) else None,
        )
    summary_text = format_shots_summary(shots)
    row = (
        await db.get(DramaCanvasResult, node.current_result_id, populate_existing=True)
        if node.current_result_id is not None
        else None
    )
    if row is not None and row.node_id == node.id and row.status == "ready":
        row.text = summary_text
        row.params = {**(row.params or {}), "shots": shots}
    else:
        await canvas_media._ensure_result_capacity(db, node.id)
        row = DramaCanvasResult(
            node_id=node.id,
            kind="script",
            text=summary_text,
            status="ready",
            source="edited",
            params={"shots": shots},
        )
        db.add(row)
        await db.flush()
        node.current_result_id = row.id
    canvas.revision += 1
    await db.flush()
    await db.refresh(canvas)
    detail = await canvas_svc.build_canvas_detail(db, series, canvas)
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="structure",
        actor_id=actor,
        node_ids=[node.id],
    )
    await db.commit()
    return detail


async def generate_grid_node(
    db: AsyncSession,
    engine,
    actor: int,
    canvas_id: int,
    node_id: str,
    body: CanvasGenerateGridRequest,
) -> CanvasGenerateGridOut:
    """基于脚本节点的分镜表创建一张 2×2 或 3×3 宫格生图节点，并可选立即触发生成。"""
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    limits = await get_drama_settings(db)
    shots = await load_script_shots(db, src)
    if not shots:
        raise BadRequestError("请先运行脚本节点拆解分镜，再生成宫格概览图")
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if (node_count or 0) + 1 > limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
        )

    prompt = build_grid_prompt(shots, body.cols, body.rows, series.style)
    grid_node_id = str(uuid4())
    aspect = body.aspect_ratio or (src.settings or {}).get("aspect_ratio") or series.aspect_ratio
    node_settings: dict[str, Any] = {
        "aspect_ratio": aspect,
        "grid_cols": body.cols,
        "grid_rows": body.rows,
    }
    if body.ai_config_id is not None:
        node_settings["ai_config_id"] = body.ai_config_id

    grid_node = DramaCanvasNode(
        id=grid_node_id,
        canvas_id=canvas.id,
        group_id=src.group_id,
        type="image",
        x=src.x + (src.width or 340.0) + 90.0,
        y=src.y,
        text=prompt,
        settings=node_settings,
    )
    db.add(grid_node)
    await db.flush()

    # 将选定的角色/场景参考图节点连入宫格图片节点以保持角色一致
    if body.ref_node_ids:
        existing_refs = list(
            await db.scalars(
                select(DramaCanvasNode).where(
                    DramaCanvasNode.canvas_id == canvas.id,
                    DramaCanvasNode.id.in_(body.ref_node_ids),
                    DramaCanvasNode.type == "image",
                )
            )
        )
        for ref_node in existing_refs:
            db.add(
                DramaCanvasEdge(
                    canvas_id=canvas.id,
                    source_id=ref_node.id,
                    target_id=grid_node_id,
                    role="reference",
                )
            )

    canvas.revision += 1
    await db.flush()
    await db.refresh(canvas)
    detail = await canvas_svc.build_canvas_detail(db, series, canvas)
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="structure",
        actor_id=actor,
        node_ids=[grid_node_id],
    )
    await db.commit()

    task_id: int | None = None
    task_key: str | None = None
    if body.auto_run:
        run_kwargs: dict[str, Any] = {
            "expected_config_instance_key": body.expected_config_instance_key,
            "count": 1,
        }
        if "ai_config_id" in body.model_fields_set:
            run_kwargs["ai_config_id"] = body.ai_config_id
        run_req = CanvasRunRequest(**run_kwargs)
        task_out = await canvas_run.start_run(db, engine, actor, canvas_id, grid_node_id, run_req)
        task_id = task_out.id
        task_key = task_out.task_key
        detail = await canvas_svc.read_canvas(db, actor, canvas_id)

    return CanvasGenerateGridOut(
        grid_node_id=grid_node_id,
        cols=body.cols,
        rows=body.rows,
        prompt=prompt,
        task_id=task_id,
        task_key=task_key,
        canvas=detail,
    )


async def split_grid_to_canvas(
    db: AsyncSession,
    actor: int,
    canvas_id: int,
    node_id: str,
    body: CanvasSplitGridRequest,
) -> CanvasSplitGridOut:
    """将已就绪的 3×1 / 2×2 / 3×3 宫格或设定表图片切分为独立图片节点，并按需创建分组与首帧视频流水线。"""
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    limits = await get_drama_settings(db)
    if src.type != "image" or src.ref_type is not None:
        raise BadRequestError("仅普通图片节点支持宫格切图展开")
    target_result_id = body.result_id if body.result_id is not None else src.current_result_id
    if target_result_id is None:
        raise BadRequestError("该图片节点尚无已完成的图片结果，无法切图")
    res = await db.get(DramaCanvasResult, target_result_id, populate_existing=True)
    if res is None or res.node_id != src.id or res.status != "ready" or not res.media_object_id:
        raise BadRequestError("所选图片结果不存在或尚未完成，无法切图")
    source_media_id = res.media_object_id

    total_panels = body.cols * body.rows
    needed_nodes = total_panels * (2 if body.spawn_videos else 1)
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if (node_count or 0) + needed_nodes > limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"切图需新增 {needed_nodes} 个节点，将超过画布上限（{limits.max_nodes_per_canvas}）",
            extra={"code": "canvas_node_limit"},
        )
    group_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id)
    )
    if (group_count or 0) + 1 > limits.max_groups_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_groups_per_canvas} 个分组框",
            extra={"code": "canvas_group_limit"},
        )

    shots: list[dict[str, Any]] = []
    if body.script_node_id:
        script_node = await db.get(DramaCanvasNode, body.script_node_id, populate_existing=True)
        if script_node is not None and script_node.canvas_id == canvas.id and script_node.type == "script":
            shots = await load_script_shots(db, script_node)

    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    src_obj = await videos.require_object(db, series.project_id, source_media_id, "image")
    raw_bytes = bytearray()
    async with aclosing(await service.open_range(db, src_obj)) as chunks:
        async for chunk in chunks:
            raw_bytes.extend(chunk)
            if len(raw_bytes) > MAX_COVER_BYTES:
                raise BadRequestError("图片体积超出切分限制")

    panels = await asyncio.to_thread(
        slice_grid_image,
        bytes(raw_bytes),
        cols=body.cols,
        rows=body.rows,
        trim_margin_ratio=body.trim_margin_ratio,
        auto_trim_border=body.auto_trim_border,
    )
    panel_sizes = await asyncio.to_thread(_inspect_panel_sizes, panels)
    warnings: list[str] = []
    if not body.spawn_videos:
        low_res = [(pw, ph) for pw, ph in panel_sizes if pw < 256 or ph < 256]
        if low_res:
            min_w, min_h = min(low_res, key=lambda item: min(item[0], item[1]))
            warnings.append(
                f"部分切分参考图分辨率较低（{min_w}×{min_h}），建议放大或更换更高清底图后再作角色参考"
            )

    stored_ids: list[str] = []
    try:
        async def guard(session: AsyncSession) -> None:
            await plugin_state.require_enabled(session, "drama")
            await canvas_svc.get_canvas_node(session, actor, canvas_id, node_id, write=True)

        for panel_bytes in panels:
            oid = str(uuid4())

            async def _panel_stream(data: bytes = panel_bytes):
                yield data

            await service.store(
                db,
                owner_id=owner_user_id,
                scope="project",
                project_id=series.project_id,
                plugin_id="drama",
                kind="image",
                mime="image/png",
                source=_panel_stream(),
                max_bytes=MAX_COVER_BYTES,
                origin="generated",
                object_id=oid,
                write_guard=guard,
            )
            stored_ids.append(oid)

        series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
        locked_res = await db.get(DramaCanvasResult, target_result_id, populate_existing=True)
        if (
            locked_res is None
            or locked_res.node_id != src.id
            or locked_res.status != "ready"
            or locked_res.media_object_id != source_media_id
        ):
            raise BadRequestError("源图片版本已变化或已删除，无法完成切图")
        limits = await get_drama_settings(db)
        node_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
        )
        if (node_count or 0) + needed_nodes > limits.max_nodes_per_canvas:
            raise BadRequestError(
                f"切图需新增 {needed_nodes} 个节点，将超过画布上限（{limits.max_nodes_per_canvas}）",
                extra={"code": "canvas_node_limit"},
            )

        group_count = await db.scalar(
            select(func.count()).select_from(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id)
        )
        if (group_count or 0) + 1 > limits.max_groups_per_canvas:
            raise BadRequestError(
                f"单块画布最多包含 {limits.max_groups_per_canvas} 个分组框",
                extra={"code": "canvas_group_limit"},
            )

        origin_x = src.x + (src.width or 280.0) + 100.0
        origin_y = src.y
        row_step = 300.0
        col_gap = 350.0
        ref_col_step = 316.0
        if body.spawn_videos:
            group_w = 680.0
            group_h = max(240.0, total_panels * row_step + 76.0)
            default_group_title = f"宫格分镜展开（{total_panels} 镜）"
        else:
            group_w = max(336.0, body.cols * ref_col_step + 36.0)
            group_h = max(240.0, body.rows * row_step + 76.0)
            default_group_title = (
                f"角色参考图拆分（{total_panels} 图）"
                if body.panel_labels or body.rows == 1
                else f"宫格图片展开（{total_panels} 图）"
            )
        group_id = str(uuid4())
        group = DramaCanvasGroup(
            id=group_id,
            canvas_id=canvas.id,
            title=body.group_title or default_group_title,
            color="purple",
            x=origin_x - 28.0,
            y=origin_y - 54.0,
            width=group_w,
            height=group_h,
        )
        db.add(group)
        await db.flush()

        image_node_ids: list[str] = []
        video_node_ids: list[str] = []
        for idx, oid in enumerate(stored_ids):
            shot = shots[idx] if idx < len(shots) else {}
            custom_label = body.panel_labels[idx] if body.panel_labels else None
            title = custom_label or shot.get("title") or f"镜{idx + 1}"
            visual_prompt = shot.get("visual_prompt") or (
                f"参考图 #{idx + 1}" if custom_label else f"宫格分镜 #{idx + 1}"
            )
            video_prompt = shot.get("video_prompt") or visual_prompt
            dur = int(shot.get("duration_seconds") or 5)
            dur = max(limits.shot_duration_min_seconds, min(limits.shot_duration_max_seconds, dur))

            if body.spawn_videos:
                nx = origin_x
                ny = origin_y + idx * row_step
            else:
                nx = origin_x + (idx % body.cols) * ref_col_step
                ny = origin_y + (idx // body.cols) * row_step

            node_text = f"【{custom_label}】" if (custom_label and not shot) else f"【{title}】{visual_prompt}"
            img_id = str(uuid4())
            img_node = DramaCanvasNode(
                id=img_id,
                canvas_id=canvas.id,
                group_id=group_id,
                type="image",
                x=nx,
                y=ny,
                text=node_text[:4000],
                settings={},
            )
            db.add(img_node)
            await db.flush()
            res_params: dict[str, Any] = {
                "from_grid_node_id": src.id,
                "from_result_id": target_result_id,
                "panel_index": idx + 1,
                "cols": body.cols,
                "rows": body.rows,
            }
            if custom_label:
                res_params["panel_label"] = custom_label
            img_res = DramaCanvasResult(
                node_id=img_id,
                kind="image",
                media_object_id=oid,
                status="ready",
                source="extracted",
                params=res_params,
            )
            db.add(img_res)
            await db.flush()
            img_node.current_result_id = img_res.id
            image_node_ids.append(img_id)

            if body.spawn_videos:
                vid_id = str(uuid4())
                vid_node = DramaCanvasNode(
                    id=vid_id,
                    canvas_id=canvas.id,
                    group_id=group_id,
                    type="video",
                    x=origin_x + col_gap,
                    y=ny,
                    text=video_prompt,
                    settings={"duration_seconds": dur},
                )
                db.add(vid_node)
                await db.flush()
                db.add(
                    DramaCanvasEdge(
                        canvas_id=canvas.id,
                        source_id=img_id,
                        target_id=vid_id,
                        role="first_frame",
                    )
                )
                video_node_ids.append(vid_id)

        canvas.revision += 1
        await db.flush()
        await db.refresh(canvas)
        detail = await canvas_svc.build_canvas_detail(db, series, canvas)
        queue_canvas_changed(
            db,
            canvas_id=canvas.id,
            project_id=series.project_id,
            revision=canvas.revision,
            reason="structure",
            actor_id=actor,
            node_ids=image_node_ids + video_node_ids,
        )
        await db.commit()
        return CanvasSplitGridOut(
            group_id=group_id,
            image_node_ids=image_node_ids,
            video_node_ids=video_node_ids,
            warnings=warnings,
            canvas=detail,
        )
    except BaseException:
        await db.rollback()
        if stored_ids:
            await canvas_media._cleanup_unlinked_objects(db, series.project_id, owner_user_id, stored_ids)
        raise


async def expand_script_shots(
    db: AsyncSession,
    actor: int,
    canvas_id: int,
    node_id: str,
    body: CanvasExpandShotsRequest,
) -> CanvasExpandShotsOut:
    """将脚本节点的结构化分镜表展开为画布分组与逐镜「提示词 → 生图 → 首帧视频（→ 可选配音）」流水线。"""
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    limits = await get_drama_settings(db)
    shots = await load_script_shots(db, src)
    if not shots:
        raise BadRequestError("脚本节点尚无已生成的结构化分镜，请先点击拆解分镜")

    extra_audio = sum(1 for s in shots if body.include_audio and str(s.get("dialogue") or "").strip())
    needed_nodes = len(shots) * 3 + extra_audio
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if (node_count or 0) + needed_nodes > limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"展开分镜需新增 {needed_nodes} 个节点，将超过画布上限（{limits.max_nodes_per_canvas}）",
            extra={"code": "canvas_node_limit"},
        )
    group_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id)
    )
    if (group_count or 0) + 1 > limits.max_groups_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_groups_per_canvas} 个分组框",
            extra={"code": "canvas_group_limit"},
        )

    valid_ref_ids: list[str] = []
    if body.ref_node_ids:
        valid_ref_ids = list(
            await db.scalars(
                select(DramaCanvasNode.id).where(
                    DramaCanvasNode.canvas_id == canvas.id,
                    DramaCanvasNode.id.in_(body.ref_node_ids),
                    DramaCanvasNode.type == "image",
                )
            )
        )

    origin_x = src.x + (src.width or 340.0) + 110.0
    origin_y = src.y
    row_step = 310.0
    col_step = 350.0
    cols_count = 4 if extra_audio > 0 else 3
    group_id = str(uuid4())
    group = DramaCanvasGroup(
        id=group_id,
        canvas_id=canvas.id,
        title=body.group_title or f"脚本分镜流水线（{len(shots)} 镜）",
        color="blue",
        x=origin_x - 28.0,
        y=origin_y - 54.0,
        width=cols_count * col_step + 40.0,
        height=max(240.0, len(shots) * row_step + 76.0),
    )
    db.add(group)
    await db.flush()

    created_ids: list[str] = []
    aspect = (src.settings or {}).get("aspect_ratio") or series.aspect_ratio
    vid_aspect = aspect if aspect in ("16:9", "9:16", "1:1") else "16:9"

    for idx, shot in enumerate(shots):
        ny = origin_y + idx * row_step
        title = shot.get("title") or f"镜{idx + 1}"
        visual_prompt = shot.get("visual_prompt") or title
        video_prompt = shot.get("video_prompt") or visual_prompt
        dialogue = str(shot.get("dialogue") or "").strip()
        dur = max(
            limits.shot_duration_min_seconds,
            min(limits.shot_duration_max_seconds, int(shot.get("duration_seconds") or 5)),
        )

        txt_id = str(uuid4())
        img_id = str(uuid4())
        vid_id = str(uuid4())
        db.add_all(
            [
                DramaCanvasNode(
                    id=txt_id,
                    canvas_id=canvas.id,
                    group_id=group_id,
                    type="text",
                    x=origin_x,
                    y=ny,
                    text=f"【镜{idx + 1} · {title}（{shot.get('shot_size', '中景')}）】\n{visual_prompt}"[:4000],
                    settings={},
                ),
                DramaCanvasNode(
                    id=img_id,
                    canvas_id=canvas.id,
                    group_id=group_id,
                    type="image",
                    x=origin_x + col_step,
                    y=ny,
                    text="",
                    settings={"aspect_ratio": aspect},
                ),
                DramaCanvasNode(
                    id=vid_id,
                    canvas_id=canvas.id,
                    group_id=group_id,
                    type="video",
                    x=origin_x + col_step * 2,
                    y=ny,
                    text=video_prompt[:4000],
                    settings={"aspect_ratio": vid_aspect, "duration_seconds": dur},
                ),
            ]
        )
        await db.flush()
        created_ids.extend([txt_id, img_id, vid_id])
        edges_to_add = [
            DramaCanvasEdge(canvas_id=canvas.id, source_id=txt_id, target_id=img_id, role="default"),
            DramaCanvasEdge(canvas_id=canvas.id, source_id=img_id, target_id=vid_id, role="first_frame"),
        ]
        for ref_id in valid_ref_ids:
            edges_to_add.append(
                DramaCanvasEdge(canvas_id=canvas.id, source_id=ref_id, target_id=img_id, role="reference")
            )
        if body.include_audio and dialogue:
            aud_id = str(uuid4())
            db.add(
                DramaCanvasNode(
                    id=aud_id,
                    canvas_id=canvas.id,
                    group_id=group_id,
                    type="audio",
                    x=origin_x + col_step * 3,
                    y=ny,
                    text=dialogue[:2000],
                    settings={},
                )
            )
            await db.flush()
            created_ids.append(aud_id)
            edges_to_add.append(
                DramaCanvasEdge(canvas_id=canvas.id, source_id=aud_id, target_id=vid_id, role="audio")
            )
        db.add_all(edges_to_add)

    canvas.revision += 1
    await db.flush()
    await db.refresh(canvas)
    detail = await canvas_svc.build_canvas_detail(db, series, canvas)
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="structure",
        actor_id=actor,
        node_ids=created_ids,
    )
    await db.commit()
    return CanvasExpandShotsOut(group_id=group_id, created_node_ids=created_ids, canvas=detail)

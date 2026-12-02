"""短剧无限创作画布的项目智能体白名单工具（仅在 drama 插件启用时注入）。

所有工具遵循项目智能体统一安全契约：
- 只读工具（drama_canvas_list / drama_canvas_get）直接执行；
- 结构修改与任务启动工具一律通过提案预览（确定性 revision 守卫）由用户确认后执行；
- 严禁跨项目访问，每次读写前验证 drama 插件启用与画布归属 ctx.project_id；
- 参数字段避开 references.py 的全局保留 ID 名（如 target_id / parent_id / type_id）。
"""

from collections import defaultdict, deque
from typing import Any, Literal
from uuid import uuid4

from pydantic import Field, model_validator
from sqlalchemy import func, select

from app.core.errors import BadRequestError, NotFoundError
from app.plugins import state as plugin_state
from app.plugins.drama.canvas_models import (
    DramaCanvas,
    DramaCanvasEdge,
    DramaCanvasGroup,
    DramaCanvasNode,
    DramaCanvasWorkflow,
)
from app.plugins.drama.canvas_schemas import (
    CANVAS_TEXT_MAX,
    CanvasLightingSettings,
    CanvasOpsRequest,
    CharacterSheetMode,
    EdgeRole,
    GroupColor,
    ImageAspectRatio,
    NodeType,
    NoteColor,
    RefType,
    UUIDStr,
    VideoResolution,
    validate_node_settings,
)
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_refs
from app.plugins.drama.settings import DRAMA_HARD_LIMITS, get_drama_settings
from app.services import project_access
from app.services.agent.tools.base import EmptyArgs, Tool, ToolCtx

_BUILTIN_WORKFLOWS: dict[str, dict[str, Any]] = {
    "text_to_video": {
        "title": "文生图转视频标准链路",
        "color": "blue",
        "nodes": [
            {"key": "prompt", "type": "text", "text": "输入镜头视觉与动作提示词"},
            {"key": "frame", "type": "image", "text": "首帧关键画质与构图控制"},
            {"key": "shot", "type": "video", "text": "运镜与镜头节奏说明"},
        ],
        "edges": [
            {"from_key": "prompt", "to_key": "frame", "role": "default"},
            {"from_key": "frame", "to_key": "shot", "role": "first_frame"},
            {"from_key": "prompt", "to_key": "shot", "role": "default"},
        ],
    },
    "script_to_grid_pipeline": {
        "title": "剧本拆镜与分镜草图链路",
        "color": "purple",
        "nodes": [
            {
                "key": "script",
                "type": "script",
                "text": "输入本场剧情大纲，自动拆解 6 镜结构化分镜",
                "settings": {"shot_count": 6},
            },
            {"key": "grid", "type": "image", "text": "3x3 宫格分镜草图"},
        ],
        "edges": [
            {"from_key": "script", "to_key": "grid", "role": "default"},
        ],
    },
    "dialogue_av_shot": {
        "title": "音画同步单镜工作流",
        "color": "green",
        "nodes": [
            {"key": "dialogue", "type": "text", "text": "输入角色对白或旁白文案"},
            {"key": "voice", "type": "audio", "text": ""},
            {"key": "visual", "type": "image", "text": "输入角色出场画面提示词"},
            {"key": "video", "type": "video", "text": "口型与情绪同步表演镜头"},
        ],
        "edges": [
            {"from_key": "dialogue", "to_key": "voice", "role": "default"},
            {"from_key": "visual", "to_key": "video", "role": "first_frame"},
            {"from_key": "voice", "to_key": "video", "role": "audio"},
        ],
    },
    "first_last_frame_video": {
        "title": "首尾帧精准运镜视频",
        "color": "amber",
        "nodes": [
            {"key": "start_img", "type": "image", "text": "起始画面关键帧提示词"},
            {"key": "end_img", "type": "image", "text": "结尾画面关键帧提示词"},
            {"key": "motion", "type": "text", "text": "首尾帧过渡运镜与动作轨迹说明"},
            {"key": "video", "type": "video", "text": ""},
        ],
        "edges": [
            {"from_key": "start_img", "to_key": "video", "role": "first_frame"},
            {"from_key": "end_img", "to_key": "video", "role": "last_frame"},
            {"from_key": "motion", "to_key": "video", "role": "default"},
        ],
    },
}


async def _require_project_canvas(
    ctx: ToolCtx, canvas_id: int
) -> tuple[DramaSeries, DramaCanvas]:
    await plugin_state.require_enabled(ctx.db, "drama")
    row = (
        await ctx.db.execute(
            select(DramaSeries, DramaCanvas)
            .join(DramaCanvas, DramaCanvas.series_id == DramaSeries.id)
            .where(DramaCanvas.id == canvas_id, DramaSeries.project_id == ctx.project_id)
        )
    ).one_or_none()
    if row is None:
        raise NotFoundError("画布不存在或不属于当前作品")
    return row[0], row[1]


def _default_node_size(node_type: str) -> tuple[float, float]:
    if node_type == "note":
        return 260.0, 200.0
    if node_type == "script":
        return 340.0, 320.0
    if node_type == "audio":
        return 300.0, 248.0
    if node_type == "text":
        return 280.0, 196.0
    if node_type == "image":
        return 280.0, 250.0
    return 280.0, 260.0


def _compute_layout(
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    groups: list[dict[str, Any]],
    *,
    anchor_x: float,
    anchor_y: float,
) -> tuple[dict[str, tuple[float, float]], dict[str, dict[str, float]]]:
    """纯函数拓扑分层自动排布，返回节点坐标映射与分组外接矩形映射。"""
    keys = [n["key"] for n in nodes]
    key_set = set(keys)
    indeg: dict[str, int] = {k: 0 for k in keys}
    children: dict[str, list[str]] = defaultdict(list)
    for e in edges:
        src, dst = e["from_key"], e["to_key"]
        if src in key_set and dst in key_set and src != dst:
            children[src].append(dst)
            indeg[dst] += 1

    ranks: dict[str, int] = {k: 0 for k in keys}
    q = deque(k for k in keys if indeg[k] == 0)
    remaining = dict(indeg)
    while q:
        cur = q.popleft()
        for nxt in children[cur]:
            ranks[nxt] = max(ranks[nxt], ranks[cur] + 1)
            remaining[nxt] -= 1
            if remaining[nxt] == 0:
                q.append(nxt)

    layers: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for n in nodes:
        layers[ranks[n["key"]]].append(n)

    positions: dict[str, tuple[float, float]] = {}
    cursor_x = anchor_x
    for r in sorted(layers):
        col = layers[r]
        max_w = 280.0
        cursor_y = anchor_y
        for item in col:
            w, h = _default_node_size(item["type"])
            positions[item["key"]] = (round(cursor_x, 1), round(cursor_y, 1))
            max_w = max(max_w, w)
            cursor_y += h + 38.0
        cursor_x += max_w + 112.0

    group_boxes: dict[str, dict[str, float]] = {}
    for g in groups:
        gkey = g["key"]
        members = [n for n in nodes if n.get("group_key") == gkey]
        if not members:
            group_boxes[gkey] = {"x": anchor_x - 24.0, "y": anchor_y - 52.0, "width": 360.0, "height": 260.0}
            continue
        min_x = min(positions[m["key"]][0] for m in members)
        min_y = min(positions[m["key"]][1] for m in members)
        max_x = max(positions[m["key"]][0] + _default_node_size(m["type"])[0] for m in members)
        max_y = max(positions[m["key"]][1] + _default_node_size(m["type"])[1] for m in members)
        group_boxes[gkey] = {
            "x": round(min_x - 28.0, 1),
            "y": round(min_y - 54.0, 1),
            "width": round(max(320.0, max_x - min_x + 56.0), 1),
            "height": round(max(220.0, max_y - min_y + 82.0), 1),
        }
    return positions, group_boxes


async def _next_anchor(
    ctx: ToolCtx, canvas_id: int, anchor_x: float | None, anchor_y: float | None
) -> tuple[float, float]:
    if anchor_x is not None and anchor_y is not None:
        return float(anchor_x), float(anchor_y)
    nodes = list(await ctx.db.scalars(select(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas_id)))
    if not nodes:
        return (anchor_x if anchor_x is not None else 80.0), (anchor_y if anchor_y is not None else 80.0)
    min_x = min(n.x for n in nodes)
    max_y = max(n.y + (n.height or _default_node_size(n.type)[1]) for n in nodes)
    return (
        float(anchor_x) if anchor_x is not None else round(min_x, 1),
        float(anchor_y) if anchor_y is not None else round(max_y + 96.0, 1),
    )


# ---------------- 1. drama_canvas_list (read) ----------------


class CanvasListArgs(EmptyArgs):
    series_id: int | None = Field(default=None, gt=0, description="可选：仅列出指定短剧剧集下的画布")


async def _op_list_canvases(ctx: ToolCtx, args: CanvasListArgs) -> dict[str, Any]:
    await plugin_state.require_enabled(ctx.db, "drama")
    stmt = select(DramaSeries).where(DramaSeries.project_id == ctx.project_id).order_by(DramaSeries.id)
    if args.series_id is not None:
        stmt = stmt.where(DramaSeries.id == args.series_id)
    series_rows = list(await ctx.db.scalars(stmt))
    series_ids = [s.id for s in series_rows]
    canvases: list[DramaCanvas] = []
    if series_ids:
        canvases = list(
            await ctx.db.scalars(
                select(DramaCanvas).where(DramaCanvas.series_id.in_(series_ids)).order_by(DramaCanvas.id)
            )
        )
    counts: dict[int, int] = {}
    if canvases:
        cids = [c.id for c in canvases]
        rows = (
            await ctx.db.execute(
                select(DramaCanvasNode.canvas_id, func.count(DramaCanvasNode.id))
                .where(DramaCanvasNode.canvas_id.in_(cids))
                .group_by(DramaCanvasNode.canvas_id)
            )
        ).all()
        counts = {cid: int(cnt) for cid, cnt in rows}
    by_series: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for c in canvases:
        by_series[c.series_id].append(
            {
                "canvas_id": c.id,
                "name": c.name,
                "revision": c.revision,
                "node_count": counts.get(c.id, 0),
            }
        )
    return {
        "series": [
            {
                "series_id": s.id,
                "title": s.title,
                "aspect_ratio": s.aspect_ratio,
                "style": s.style,
                "canvases": by_series.get(s.id, []),
            }
            for s in series_rows
        ]
    }


# ---------------- 2. drama_canvas_get (read) ----------------


class CanvasGetArgs(EmptyArgs):
    canvas_id: int = Field(gt=0, description="画布 ID（可从当前页面上下文或 drama_canvas_list 获取）")


async def _op_get_canvas(ctx: ToolCtx, args: CanvasGetArgs) -> dict[str, Any]:
    series, canvas = await _require_project_canvas(ctx, args.canvas_id)
    detail = await canvas_svc.build_canvas_detail(ctx.db, series, canvas)
    sources = await canvas_refs.list_series_sources(ctx.db, series)
    return {
        "canvas_id": detail.id,
        "series_id": detail.series_id,
        "name": detail.name,
        "revision": detail.revision,
        "groups": [
            {"id": g.id, "title": g.title, "color": g.color, "x": g.x, "y": g.y}
            for g in detail.groups
        ],
        "nodes": [
            {
                "id": n.id,
                "type": n.type,
                "group_id": n.group_id,
                "ref_type": n.ref_type,
                "ref_id": n.ref_id,
                "ref_title": n.reference.title if n.reference else None,
                "text": "" if n.type == "note" else n.text[:400],
                "settings": {"color": n.settings.get("color", "amber")} if n.type == "note" else n.settings,
                "status": n.current_result.status if n.current_result else (
                    n.latest_result.status if n.latest_result else "empty"
                ),
                "has_media": bool(
                    (n.current_result and n.current_result.media_object_id)
                    or (n.reference and not n.reference.deleted and n.reference.media_object_id)
                ),
                "is_stale": n.is_stale,
                "x": n.x,
                "y": n.y,
            }
            for n in detail.nodes
        ],
        "edges": [
            {"from_node_id": e.source_id, "to_node_id": e.target_id, "role": e.role}
            for e in detail.edges
        ],
        "timeline_clip_count": len((detail.timeline or {}).get("clips") or []),
        "available_sources": {
            "looks": [{"id": x.id, "title": f"{x.character_name} · {x.name}"} for x in sources.looks[:20]],
            "scenes": [{"id": x.id, "title": f"{x.location} ({x.time_of_day})"} for x in sources.scenes[:20]],
            "props": [{"id": x.id, "title": x.name} for x in sources.props[:20]],
            "episodes": [{"id": x.id, "number": x.number, "title": x.title} for x in sources.episodes[:20]],
        },
        "builtin_workflows": [
            {"preset_id": pid, "title": meta["title"], "node_count": len(meta["nodes"])}
            for pid, meta in _BUILTIN_WORKFLOWS.items()
        ],
    }


# ---------------- 3. drama_canvas_build_graph (small) ----------------


class AgentNodeSettings(EmptyArgs):
    """Gemini / OpenAI 兼容的画布节点参数模型（避免整数 Literal 触发 Gemini enum 仅支持字符串限制）。"""

    aspect_ratio: ImageAspectRatio | None = Field(default=None, description="画幅：1:1 | 16:9 | 9:16 | 4:3 | 3:4")
    duration_seconds: int | None = Field(
        default=None, ge=DRAMA_HARD_LIMITS.shot_duration_min_seconds,
        le=DRAMA_HARD_LIMITS.shot_duration_max_seconds, description="视频时长（秒）",
    )
    resolution: VideoResolution | None = Field(default=None, description="视频分辨率：480p | 720p | 1080p")
    ai_config_id: int | None = Field(default=None, gt=0, description="可选：指定模型配置 ID")
    candidate_count: int | None = Field(default=None, ge=1, le=4, description="图片并发候选张数：1、2 或 4")
    shot_count: int | None = Field(default=None, ge=4, le=12, description="脚本拆解镜头数：4、6、9 或 12")
    grid_cols: int | None = Field(default=None, ge=2, le=3, description="宫格/设定表列数：2 或 3")
    grid_rows: int | None = Field(default=None, ge=1, le=3, description="宫格/设定表行数：1（三视图）、2 或 3")
    sheet_mode: CharacterSheetMode | None = Field(
        default=None, description="仅图片节点：角色设定表规格 turnaround_3view | expression_2x2"
    )
    lighting: CanvasLightingSettings | None = Field(
        default=None, description="仅图片节点：电影三点布光结构化参数"
    )
    voice: str | None = Field(default=None, max_length=64, description="音频音色标识")
    speed: float | None = Field(default=None, ge=0.5, le=2.0, description="音频语速：0.5 到 2.0")
    emotion: str | None = Field(default=None, max_length=32, description="音频情绪标签")
    generate_audio: bool | None = Field(default=None, description="视频节点是否开启原生音轨")
    title: str | None = Field(default=None, max_length=100, description="仅便签节点：标题")
    color: NoteColor | None = Field(default=None, description="仅便签节点：6 种语义底色，默认 amber")


class AgentBuildGroupItem(EmptyArgs):
    key: str = Field(min_length=1, max_length=40, description="本批次分组临时键")
    title: str = Field(default="新建分组", min_length=1, max_length=80)
    color: GroupColor = "default"


class AgentBuildNodeItem(EmptyArgs):
    key: str = Field(min_length=1, max_length=40, description="本批次节点临时键，供 edges 引用")
    type: NodeType = Field(description="节点类型：text | script | image | audio | video | note（便签不能运行或连线）")
    text: str = Field(default="", max_length=CANVAS_TEXT_MAX, description="提示词/台词/剧情文本或便签备注")
    group_key: str | None = Field(default=None, max_length=40, description="归属分组的 key")
    ref_type: RefType | None = Field(default=None, description="可选：引用剧内资产类型 look|scene|prop|shot")
    ref_id: int | None = Field(default=None, gt=0, description="可选：引用剧内资产 ID")
    settings: AgentNodeSettings = Field(
        default_factory=AgentNodeSettings,
        description="节点参数（如 aspect_ratio/shot_count/voice；便签仅 title/color）",
    )

    @model_validator(mode="after")
    def _validate_item(self):
        if self.type != "note" and len(self.text) > 8000:
            raise ValueError("生成节点文本不能超过 8000 字")
        if (self.ref_type is None) != (self.ref_id is None):
            raise ValueError("ref_type 与 ref_id 必须同时提供或同时省略")
        validate_node_settings(self.type, self.settings.model_dump(exclude_none=True))
        return self


class AgentBuildEdgeItem(EmptyArgs):
    from_key: str = Field(min_length=1, max_length=64, description="起点节点 key 或画布中已有节点 UUID")
    to_key: str = Field(min_length=1, max_length=64, description="终点节点 key 或画布中已有节点 UUID")
    role: EdgeRole = Field(default="default", description="连线角色：default|first_frame|last_frame|reference|audio")


class CanvasBuildGraphArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    groups: list[AgentBuildGroupItem] = Field(default_factory=list, max_length=10)
    nodes: list[AgentBuildNodeItem] = Field(min_length=1, max_length=30)
    edges: list[AgentBuildEdgeItem] = Field(default_factory=list, max_length=60)
    anchor_x: float | None = None
    anchor_y: float | None = None


async def _build_graph_ops(
    ctx: ToolCtx, args: CanvasBuildGraphArgs, *, deterministic_ids: bool
) -> tuple[DramaCanvas, list[dict[str, Any]], dict[str, str], dict[str, str]]:
    _, canvas = await _require_project_canvas(ctx, args.canvas_id)
    limits = await get_drama_settings(ctx.db)
    node_count = await ctx.db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if (node_count or 0) + len(args.nodes) > limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"},
        )
    group_count = await ctx.db.scalar(
        select(func.count()).select_from(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id)
    )
    if args.groups and (group_count or 0) + len(args.groups) > limits.max_groups_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_groups_per_canvas} 个分组", extra={"code": "canvas_group_limit"},
        )
    for node in args.nodes:
        canvas_svc.validate_duration_settings(node.settings.model_dump(exclude_none=True), limits)
    seen_group_keys: set[str] = set()
    group_id_by_key: dict[str, str] = {}
    for idx, g in enumerate(args.groups):
        if g.key in seen_group_keys:
            raise BadRequestError(f"分组 key 重复：{g.key}")
        seen_group_keys.add(g.key)
        group_id_by_key[g.key] = f"00000000-0000-4000-a000-{idx + 1:012d}" if deterministic_ids else str(uuid4())

    seen_node_keys: set[str] = set()
    node_id_by_key: dict[str, str] = {}
    node_dicts: list[dict[str, Any]] = []
    for idx, n in enumerate(args.nodes):
        if n.key in seen_node_keys:
            raise BadRequestError(f"节点 key 重复：{n.key}")
        if n.group_key is not None and n.group_key not in group_id_by_key:
            raise BadRequestError(f"节点 {n.key} 引用了不存在的分组 key：{n.group_key}")
        seen_node_keys.add(n.key)
        node_id_by_key[n.key] = f"00000000-0000-4000-b000-{idx + 1:012d}" if deterministic_ids else str(uuid4())
        node_dicts.append(n.model_dump())

    ax, ay = await _next_anchor(ctx, canvas.id, args.anchor_x, args.anchor_y)
    positions, group_boxes = _compute_layout(
        node_dicts,
        [e.model_dump() for e in args.edges],
        [g.model_dump() for g in args.groups],
        anchor_x=ax,
        anchor_y=ay,
    )

    ops: list[dict[str, Any]] = []
    for g in args.groups:
        box = group_boxes[g.key]
        ops.append(
            {
                "op": "add_group",
                "id": group_id_by_key[g.key],
                "title": g.title,
                "color": g.color,
                "x": box["x"],
                "y": box["y"],
                "width": box["width"],
                "height": box["height"],
            }
        )
    for n in args.nodes:
        nx, ny = positions[n.key]
        ops.append(
            {
                "op": "add_node",
                "id": node_id_by_key[n.key],
                "type": n.type,
                "x": nx,
                "y": ny,
                "group_id": group_id_by_key[n.group_key] if n.group_key else None,
                "ref_type": n.ref_type,
                "ref_id": n.ref_id,
                "text": "" if n.ref_type is not None else n.text,
                "settings": {} if n.ref_type is not None else n.settings.model_dump(exclude_none=True),
            }
        )
    for e in args.edges:
        src_id = node_id_by_key.get(e.from_key, e.from_key)
        dst_id = node_id_by_key.get(e.to_key, e.to_key)
        ops.append({"op": "add_edge", "source_id": src_id, "target_id": dst_id, "role": e.role})
    return canvas, ops, node_id_by_key, group_id_by_key


async def _preview_build_graph(ctx: ToolCtx, args: CanvasBuildGraphArgs) -> dict[str, Any]:
    canvas, ops, _, _ = await _build_graph_ops(ctx, args, deterministic_ids=True)
    orig_revision = canvas.revision
    # 在预览保存点中真跑一次 apply_ops 校验全部 DAG/引用/上限约束，外层 preview 自动回滚！
    await canvas_svc.apply_ops(ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=orig_revision, ops=ops))
    diff = [
        {
            "field": f"canvas.{canvas.id}.add_group.{g.key}",
            "label": f"新建分组 · {g.title}",
            "before": None,
            "after": g.color,
        }
        for g in args.groups
    ] + [
        {
            "field": f"canvas.{canvas.id}.add_node.{n.key}",
            "label": f"新建 {n.type} 节点 ({n.key})",
            "before": None,
            "after": (
                "便签正文" if n.type == "note"
                else f"引用 {n.ref_type}#{n.ref_id}" if n.ref_type
                else n.text[:80] or "空节点"
            ),
        }
        for n in args.nodes
    ] + [
        {
            "field": f"canvas.{canvas.id}.add_edge.{e.from_key}->{e.to_key}",
            "label": f"连线 ({e.role})",
            "before": None,
            "after": f"{e.from_key} → {e.to_key}",
        }
        for e in args.edges
    ]
    return {
        "title": "在短剧画布中批量编排节点与连线",
        "target": f"画布「{canvas.name}」(+{len(args.nodes)} 节点 / +{len(args.edges)} 连线)",
        "diff": diff,
        "warnings": [],
        "guards": [{"table": "drama_canvases", "pk": {"id": canvas.id}, "revision": orig_revision}],
    }


async def _op_build_graph(ctx: ToolCtx, args: CanvasBuildGraphArgs) -> dict[str, Any]:
    canvas, ops, node_id_by_key, group_id_by_key = await _build_graph_ops(ctx, args, deterministic_ids=False)
    detail = await canvas_svc.apply_ops(
        ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=canvas.revision, ops=ops)
    )
    return {
        "ok": True,
        "canvas_id": detail.id,
        "revision": detail.revision,
        "created_nodes": node_id_by_key,
        "created_groups": group_id_by_key,
        "edge_count": len(args.edges),
    }


# ---------------- 4. drama_canvas_update_nodes (small) ----------------


class AgentNodeUpdateItem(EmptyArgs):
    node_id: UUIDStr
    text: str | None = Field(default=None, max_length=CANVAS_TEXT_MAX)
    settings: AgentNodeSettings | None = None
    group_id: UUIDStr | None = None


class AgentEdgeUpdateItem(EmptyArgs):
    from_node_id: UUIDStr
    to_node_id: UUIDStr
    role: EdgeRole


class CanvasUpdateNodesArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    node_updates: list[AgentNodeUpdateItem] = Field(default_factory=list, max_length=30)
    edge_updates: list[AgentEdgeUpdateItem] = Field(default_factory=list, max_length=40)

    @model_validator(mode="after")
    def _non_empty(self):
        if not self.node_updates and not self.edge_updates:
            raise ValueError("node_updates 与 edge_updates 不能同时为空")
        return self


async def _build_update_ops(ctx: ToolCtx, args: CanvasUpdateNodesArgs):
    _, canvas = await _require_project_canvas(ctx, args.canvas_id)
    node_ids = [u.node_id for u in args.node_updates]
    nodes_map = {
        n.id: n
        for n in await ctx.db.scalars(
            select(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id, DramaCanvasNode.id.in_(node_ids))
        )
    } if node_ids else {}
    ops: list[dict[str, Any]] = []
    diff: list[dict[str, Any]] = []
    for u in args.node_updates:
        node = nodes_map.get(u.node_id)
        if node is None:
            raise NotFoundError(f"节点不存在：{u.node_id}")
        op: dict[str, Any] = {"op": "update_node", "id": u.node_id}
        fields = u.model_fields_set
        if "text" in fields and u.text is not None:
            if node.type != "note" and len(u.text) > 8000:
                raise BadRequestError("生成节点文本不能超过 8000 字")
            op["text"] = u.text
            diff.append(
                {
                    "field": f"node.{u.node_id}.text",
                    "label": f"节点 {u.node_id[:8]} 文本",
                    "before": "便签正文" if node.type == "note" else node.text[:80],
                    "after": "便签正文" if node.type == "note" else u.text[:80],
                }
            )
        if "settings" in fields and u.settings is not None:
            merged = {**(node.settings or {}), **u.settings.model_dump(exclude_none=True)}
            op["settings"] = validate_node_settings(node.type, merged)
            diff.append(
                {
                    "field": f"node.{u.node_id}.settings",
                    "label": f"节点 {u.node_id[:8]} 参数",
                    "before": {"color": node.settings.get("color", "amber")} if node.type == "note" else node.settings,
                    "after": {"color": op["settings"]["color"]} if node.type == "note" else op["settings"],
                }
            )
        if "group_id" in fields:
            op["group_id"] = u.group_id
            diff.append(
                {
                    "field": f"node.{u.node_id}.group_id",
                    "label": f"节点 {u.node_id[:8]} 分组",
                    "before": node.group_id,
                    "after": u.group_id,
                }
            )
        if len(op) > 2:
            ops.append(op)
    for eu in args.edge_updates:
        edge = await ctx.db.scalar(
            select(DramaCanvasEdge).where(
                DramaCanvasEdge.canvas_id == canvas.id,
                DramaCanvasEdge.source_id == eu.from_node_id,
                DramaCanvasEdge.target_id == eu.to_node_id,
            )
        )
        if edge is None:
            raise NotFoundError(f"连线不存在：{eu.from_node_id[:8]} → {eu.to_node_id[:8]}")
        ops.append({"op": "update_edge", "source_id": eu.from_node_id, "target_id": eu.to_node_id, "role": eu.role})
        diff.append(
            {
                "field": f"edge.{eu.from_node_id}->{eu.to_node_id}.role",
                "label": f"连线角色 ({eu.from_node_id[:8]} → {eu.to_node_id[:8]})",
                "before": edge.role,
                "after": eu.role,
            }
        )
    if not ops:
        raise BadRequestError("没有有效的画布修改项")
    return canvas, ops, diff


async def _preview_update_nodes(ctx: ToolCtx, args: CanvasUpdateNodesArgs) -> dict[str, Any]:
    canvas, ops, diff = await _build_update_ops(ctx, args)
    orig_revision = canvas.revision
    await canvas_svc.apply_ops(ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=orig_revision, ops=ops))
    return {
        "title": "修改画布节点提示词、参数或连线角色",
        "target": f"画布「{canvas.name}」({len(ops)} 项更新)",
        "diff": diff,
        "warnings": [],
        "guards": [{"table": "drama_canvases", "pk": {"id": canvas.id}, "revision": orig_revision}],
    }


async def _op_update_nodes(ctx: ToolCtx, args: CanvasUpdateNodesArgs) -> dict[str, Any]:
    canvas, ops, _ = await _build_update_ops(ctx, args)
    detail = await canvas_svc.apply_ops(
        ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=canvas.revision, ops=ops)
    )
    return {"ok": True, "canvas_id": detail.id, "revision": detail.revision, "updated_count": len(ops)}


# ---------------- 5. drama_canvas_apply_workflow (small) ----------------


class AgentPromptOverrideItem(EmptyArgs):
    node_key: str = Field(min_length=1, max_length=64, description="模板中待覆写节点的 key")
    text: str = Field(max_length=8000, description="覆写后的提示词/台词文本")


class CanvasApplyWorkflowArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    preset_id: Literal[
        "text_to_video",
        "script_to_grid_pipeline",
        "dialogue_av_shot",
        "first_last_frame_video",
    ] | None = Field(default=None, description="内置工作流模板 ID（与 workflow_id 二选一）")
    workflow_id: int | None = Field(default=None, gt=0, description="个人已保存工作流模板 ID（与 preset_id 二选一）")
    group_title: str | None = Field(default=None, min_length=1, max_length=80)
    prompt_overrides: list[AgentPromptOverrideItem] = Field(
        default_factory=list, max_length=30, description="按节点 key 覆写初始文本提示词"
    )

    @model_validator(mode="after")
    def _one_source(self):
        if (self.preset_id is None) == (self.workflow_id is None):
            raise ValueError("preset_id 与 workflow_id 必须且只能提供一个")
        return self


async def _resolve_workflow_as_build(ctx: ToolCtx, args: CanvasApplyWorkflowArgs) -> tuple[str, CanvasBuildGraphArgs]:
    override_map = {item.node_key: item.text for item in args.prompt_overrides}
    if args.preset_id is not None:
        tpl = _BUILTIN_WORKFLOWS[args.preset_id]
        gkey = "wf_group"
        title = args.group_title or tpl["title"]
        nodes = [
            AgentBuildNodeItem(
                key=n["key"],
                type=n["type"],
                text=override_map.get(n["key"], n.get("text", "")),
                group_key=gkey,
                settings=AgentNodeSettings.model_validate(n.get("settings") or {}),
            )
            for n in tpl["nodes"]
        ]
        edges = [
            AgentBuildEdgeItem(from_key=e["from_key"], to_key=e["to_key"], role=e.get("role", "default"))
            for e in tpl["edges"]
        ]
        return title, CanvasBuildGraphArgs(
            canvas_id=args.canvas_id,
            groups=[AgentBuildGroupItem(key=gkey, title=title, color=tpl.get("color", "blue"))],
            nodes=nodes,
            edges=edges,
        )

    wf = await ctx.db.scalar(
        select(DramaCanvasWorkflow).where(
            DramaCanvasWorkflow.id == args.workflow_id,
            DramaCanvasWorkflow.owner_id == ctx.user_id,
        )
    )
    if wf is None:
        raise NotFoundError("工作流模板不存在")
    graph = wf.graph or {}
    groups = [
        AgentBuildGroupItem(
            key=g["key"],
            title=(
                args.group_title
                if len(graph.get("groups") or []) == 1 and args.group_title
                else g.get("title", wf.name)
            ),
            color=g.get("color", "default"),
        )
        for g in (graph.get("groups") or [])
    ]
    nodes = [
        AgentBuildNodeItem(
            key=n["key"],
            type=n["type"],
            text=override_map.get(n["key"], n.get("text", "")),
            group_key=n.get("group_key"),
            settings=AgentNodeSettings.model_validate(n.get("settings") or {}),
        )
        for n in (graph.get("nodes") or [])
    ]
    edges = [
        AgentBuildEdgeItem(from_key=e["source_key"], to_key=e["target_key"], role=e.get("role", "default"))
        for e in (graph.get("edges") or [])
    ]
    return wf.name, CanvasBuildGraphArgs(canvas_id=args.canvas_id, groups=groups, nodes=nodes, edges=edges)


async def _preview_apply_workflow(ctx: ToolCtx, args: CanvasApplyWorkflowArgs) -> dict[str, Any]:
    title, build_args = await _resolve_workflow_as_build(ctx, args)
    preview = await _preview_build_graph(ctx, build_args)
    preview["title"] = f"套用画布工作流模板：{title}"
    return preview


async def _op_apply_workflow(ctx: ToolCtx, args: CanvasApplyWorkflowArgs) -> dict[str, Any]:
    title, build_args = await _resolve_workflow_as_build(ctx, args)
    res = await _op_build_graph(ctx, build_args)
    res["workflow_title"] = title
    return res


# ---------------- 6. drama_canvas_delete_elements (delete) ----------------


class AgentEdgeDeleteItem(EmptyArgs):
    from_node_id: UUIDStr
    to_node_id: UUIDStr


class CanvasDeleteElementsArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    node_ids: list[UUIDStr] = Field(default_factory=list, max_length=100)
    edges: list[AgentEdgeDeleteItem] = Field(default_factory=list, max_length=200)
    group_ids: list[UUIDStr] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def _non_empty(self):
        if not self.node_ids and not self.edges and not self.group_ids:
            raise ValueError("至少需要指定一个待删除的节点、连线或分组")
        return self


async def _build_delete_ops(ctx: ToolCtx, args: CanvasDeleteElementsArgs):
    _, canvas = await _require_project_canvas(ctx, args.canvas_id)
    ops: list[dict[str, Any]] = []
    diff: list[dict[str, Any]] = []
    for e in args.edges:
        ops.append({"op": "delete_edge", "source_id": e.from_node_id, "target_id": e.to_node_id})
        diff.append(
            {
                "field": f"edge.{e.from_node_id}->{e.to_node_id}",
                "label": "断开连线",
                "before": f"{e.from_node_id[:8]} → {e.to_node_id[:8]}",
                "after": None,
            }
        )
    if args.node_ids:
        existing_nodes = {
            n.id: n
            for n in await ctx.db.scalars(
                select(DramaCanvasNode).where(
                    DramaCanvasNode.canvas_id == canvas.id, DramaCanvasNode.id.in_(args.node_ids)
                )
            )
        }
        for nid in args.node_ids:
            node = existing_nodes.get(nid)
            if node is None:
                raise NotFoundError(f"节点不存在：{nid}")
            ops.append({"op": "delete_node", "id": nid})
            diff.append(
                {
                    "field": f"node.{nid}",
                    "label": f"删除 {node.type} 节点 ({nid[:8]})",
                    "before": "便签正文" if node.type == "note" else node.text[:60] or node.type,
                    "after": None,
                }
            )
    if args.group_ids:
        existing_groups = {
            g.id: g
            for g in await ctx.db.scalars(
                select(DramaCanvasGroup).where(
                    DramaCanvasGroup.canvas_id == canvas.id, DramaCanvasGroup.id.in_(args.group_ids)
                )
            )
        }
        for gid in args.group_ids:
            grp = existing_groups.get(gid)
            if grp is None:
                raise NotFoundError(f"分组不存在：{gid}")
            ops.append({"op": "delete_group", "id": gid})
            diff.append(
                {"field": f"group.{gid}", "label": f"解散分组 ({grp.title})", "before": grp.title, "after": None}
            )
    return canvas, ops, diff


async def _preview_delete_elements(ctx: ToolCtx, args: CanvasDeleteElementsArgs) -> dict[str, Any]:
    canvas, ops, diff = await _build_delete_ops(ctx, args)
    orig_revision = canvas.revision
    await canvas_svc.apply_ops(ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=orig_revision, ops=ops))
    return {
        "title": "删除画布节点、连线或分组",
        "target": f"画布「{canvas.name}」(共 {len(ops)} 项删除)",
        "diff": diff,
        "warnings": ["删除节点会同时断开相连边并移除节点未存回的临时结果"],
        "guards": [{"table": "drama_canvases", "pk": {"id": canvas.id}, "revision": orig_revision}],
    }


async def _op_delete_elements(ctx: ToolCtx, args: CanvasDeleteElementsArgs) -> dict[str, Any]:
    canvas, ops, _ = await _build_delete_ops(ctx, args)
    detail = await canvas_svc.apply_ops(
        ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=canvas.revision, ops=ops)
    )
    return {"ok": True, "canvas_id": detail.id, "revision": detail.revision, "deleted_count": len(ops)}


# ---------------- 7. drama_canvas_run_nodes (task) ----------------


class CanvasRunNodesArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    node_ids: list[UUIDStr] = Field(default_factory=list, max_length=30, description="待运行节点 UUID 列表")
    group_id: UUIDStr | None = Field(default=None, description="可选：运行整个分组内的全部可生成节点")

    @model_validator(mode="after")
    def _target_present(self):
        if not self.node_ids and self.group_id is None:
            raise ValueError("node_ids 与 group_id 至少需指定一项")
        return self


async def _resolve_run_order(
    ctx: ToolCtx, args: CanvasRunNodesArgs
) -> tuple[DramaCanvas, list[DramaCanvasNode]]:
    await project_access.require_project(ctx.db, ctx.user_id, ctx.project_id, "ai.use", grant_identity=ctx.grant)
    _, canvas = await _require_project_canvas(ctx, args.canvas_id)
    all_nodes = list(await ctx.db.scalars(select(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)))
    by_id = {n.id: n for n in all_nodes}
    target_set: set[str] = set()
    if args.group_id is not None:
        grp = await ctx.db.scalar(
            select(DramaCanvasGroup.id).where(
                DramaCanvasGroup.canvas_id == canvas.id, DramaCanvasGroup.id == args.group_id
            )
        )
        if grp is None:
            raise NotFoundError("指定分组不存在")
        for n in all_nodes:
            if n.group_id == args.group_id and n.ref_type is None and n.type != "note":
                target_set.add(n.id)
    for nid in args.node_ids:
        node = by_id.get(nid)
        if node is None:
            raise NotFoundError(f"节点不存在：{nid}")
        if node.type == "note":
            raise BadRequestError(f"节点 {nid[:8]} 为便签节点，不能直接生成")
        if node.ref_type is not None:
            raise BadRequestError(f"节点 {nid[:8]} 为只读引用节点，不能直接生成")
        target_set.add(nid)
    if not target_set:
        raise BadRequestError("目标范围内没有可生成的画布节点")

    edges = list(await ctx.db.scalars(select(DramaCanvasEdge).where(DramaCanvasEdge.canvas_id == canvas.id)))
    indeg: dict[str, int] = {nid: 0 for nid in target_set}
    adj: dict[str, list[str]] = defaultdict(list)
    for e in edges:
        if e.source_id in target_set and e.target_id in target_set:
            adj[e.source_id].append(e.target_id)
            indeg[e.target_id] += 1
    q = deque(sorted((nid for nid in target_set if indeg[nid] == 0), key=lambda i: (by_id[i].x, by_id[i].y, i)))
    ordered_ids: list[str] = []
    while q:
        cur = q.popleft()
        ordered_ids.append(cur)
        for nxt in adj[cur]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                q.append(nxt)
    for nid in sorted(target_set, key=lambda i: (by_id[i].x, by_id[i].y, i)):
        if nid not in ordered_ids:
            ordered_ids.append(nid)
    return canvas, [by_id[nid] for nid in ordered_ids]


async def _preview_run_nodes(ctx: ToolCtx, args: CanvasRunNodesArgs) -> dict[str, Any]:
    canvas, ordered = await _resolve_run_order(ctx, args)
    return {
        "title": "按拓扑顺序运行短剧画布节点生成",
        "target": f"画布「{canvas.name}」(共 {len(ordered)} 个节点)",
        "diff": [
            {
                "field": f"run.{idx + 1}.{n.id}",
                "label": f"第 {idx + 1} 步 · {n.type} ({n.id[:8]})",
                "before": "待运行",
                "after": n.text[:80] or f"运行 {n.type} 节点",
            }
            for idx, n in enumerate(ordered)
        ],
        "warnings": ["确认后将按上下游拓扑顺序依次消耗对应 AI 模型额度启动后台生成任务"],
        "guards": [{"table": "drama_canvases", "pk": {"id": canvas.id}, "revision": canvas.revision}],
    }


async def _op_run_nodes(ctx: ToolCtx, args: CanvasRunNodesArgs) -> dict[str, Any]:
    canvas, ordered = await _resolve_run_order(ctx, args)
    return {
        "ok": True,
        "action": "run_nodes",
        "canvas_id": canvas.id,
        "group_id": args.group_id,
        "node_ids": [n.id for n in ordered],
        "node_count": len(ordered),
    }


DRAMA_AGENT_TOOLS: tuple[Tool, ...] = (
    Tool(
        name="drama_canvas_list",
        description="列出当前作品的全部短剧剧集与无限画布清单（只读）。",
        schema=CanvasListArgs,
        kind="read",
        operation=_op_list_canvases,
        extra_id_keys=frozenset({"series_id"}),
    ),
    Tool(
        name="drama_canvas_get",
        description="读取指定短剧画布的完整分组、节点、连线、状态以及剧内可引用资产摘要（只读）。",
        schema=CanvasGetArgs,
        kind="read",
        operation=_op_get_canvas,
        extra_id_keys=frozenset({"canvas_id"}),
    ),
    Tool(
        name="drama_canvas_build_graph",
        description=(
            "在短剧画布中批量新建分组、节点（text/script/image/audio/video 或资产引用）和角色连线，"
            "自动按拓扑排布防重叠坐标（需用户确认）。"
        ),
        schema=CanvasBuildGraphArgs,
        kind="small",
        operation=_op_build_graph,
        preview_operation=_preview_build_graph,
        extra_id_keys=frozenset({"canvas_id", "ref_id"}),
    ),
    Tool(
        name="drama_canvas_update_nodes",
        description="批量更新短剧画布已有节点的提示词文本、便签正文/标题/底色、参数设置、归属分组或连线角色（首帧/尾帧/参考/音轨）（需用户确认）。",
        schema=CanvasUpdateNodesArgs,
        kind="small",
        operation=_op_update_nodes,
        preview_operation=_preview_update_nodes,
        extra_id_keys=frozenset({"canvas_id", "node_id", "group_id", "from_node_id", "to_node_id"}),
    ),
    Tool(
        name="drama_canvas_apply_workflow",
        description="向短剧画布一键套用内置或用户保存的工作流模板，支持按节点 key 覆写提示词（需用户确认）。",
        schema=CanvasApplyWorkflowArgs,
        kind="small",
        operation=_op_apply_workflow,
        preview_operation=_preview_apply_workflow,
        extra_id_keys=frozenset({"canvas_id", "preset_id", "workflow_id"}),
    ),
    Tool(
        name="drama_canvas_delete_elements",
        description="删除短剧画布中的指定节点、连线或解散分组（需用户确认）。",
        schema=CanvasDeleteElementsArgs,
        kind="delete",
        operation=_op_delete_elements,
        preview_operation=_preview_delete_elements,
        extra_id_keys=frozenset({"canvas_id", "node_ids", "group_ids", "from_node_id", "to_node_id"}),
    ),
    Tool(
        name="drama_canvas_run_nodes",
        description="提议按上下游拓扑顺序依次启动指定节点或整组节点的后台生成任务；整组跳过便签，显式指定便签会拒绝（需用户确认）。",
        schema=CanvasRunNodesArgs,
        kind="task",
        operation=_op_run_nodes,
        preview_operation=_preview_run_nodes,
        extra_id_keys=frozenset({"canvas_id", "node_ids", "group_id"}),
    ),
)

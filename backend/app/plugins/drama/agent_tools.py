"""短剧无限创作画布的项目智能体白名单工具（仅在 drama 插件启用时注入）。

所有工具遵循项目智能体统一安全契约：
- 只读工具（drama_canvas_list / drama_canvas_get）直接执行；
- 结构修改与任务启动工具一律通过提案预览（确定性 revision 守卫）由用户确认后执行；
- 严禁跨项目访问，每次读写前验证 drama 插件启用与画布归属 ctx.project_id；
- 参数字段避开 references.py 的全局保留 ID 名（如 target_id / parent_id / type_id）。
"""

import hashlib
import json
import math
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any, Literal
from uuid import uuid4

from pydantic import Field, ValidationError, model_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError, BadRequestError, ConflictError, NotFoundError
from app.media import service as media_service
from app.models import Project, Task
from app.models.entities import OPEN_TASK_STATUSES
from app.plugins import state as plugin_state
from app.plugins.drama.canvas_export_handler import CanvasExportHandler
from app.plugins.drama.canvas_models import (
    DramaCanvas,
    DramaCanvasEdge,
    DramaCanvasGroup,
    DramaCanvasNode,
    DramaCanvasResult,
    DramaCanvasWorkflow,
)
from app.plugins.drama.canvas_schemas import (
    CANVAS_TEXT_MAX,
    AudioNodeMode,
    CanvasCameraControlSettings,
    CanvasExportTaskRequest,
    CanvasLightingSettings,
    CanvasLipSyncSettings,
    CanvasOpsRequest,
    CanvasTimelineIn,
    CanvasWritebackEpisodeShotsRequest,
    CharacterOrientation,
    CharacterSheetMode,
    EdgeRole,
    GroupColor,
    ImageAspectRatio,
    NodeType,
    NoteColor,
    RefType,
    TimelineAudioTrackIn,
    TimelineClipIn,
    TimelineSubtitleIn,
    UUIDStr,
    VideoAspectRatio,
    VideoNodeMode,
    VideoQualityMode,
    VideoResolution,
    validate_node_settings,
)
from app.plugins.drama.models import (
    DramaAssetImage,
    DramaCharacter,
    DramaEpisode,
    DramaLook,
    DramaProp,
    DramaScene,
    DramaSeries,
    DramaShot,
)
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import (
    canvas_export,
    canvas_media,
    canvas_refs,
    canvas_stage3d,
    canvas_stage3d_anim,
    canvas_storyboard,
    canvas_timeline,
    canvas_writeback,
    media_lifecycle,
    videos,
)
from app.plugins.drama.settings import get_drama_settings
from app.plugins.drama.video_models import DramaShotVideo
from app.services import project_access, task_service
from app.services.agent.external_activity import drain
from app.services.agent.tools.base import EmptyArgs, Tool, ToolCtx
from app.services.agent.tools.tasks import DeferredEngine
from app.services.collaboration_task_access import task_grant_identity
from app.services.task_engine.drain import require_task_admission_open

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
    "stage3d_director_shot": {
        "title": "3D 空间导演构图流",
        "color": "purple",
        "nodes": [
            {
                "key": "stage",
                "type": "stage3d",
                "text": "",
                "settings": {"stage3d": canvas_stage3d.default_stage3d_settings("duel_confrontation")},
            },
            {"key": "prompt", "type": "text", "text": "古装武侠雨夜高台对峙，电影级写实光影与服饰细节"},
            {"key": "frame", "type": "image", "text": "", "settings": {"aspect_ratio": "16:9"}},
            {"key": "shot", "type": "video", "text": "缓推镜头，衣袂与剑光微动", "settings": {"aspect_ratio": "16:9"}},
        ],
        "edges": [
            {"from_key": "stage", "to_key": "frame", "role": "reference"},
            {"from_key": "prompt", "to_key": "frame", "role": "default"},
            {"from_key": "frame", "to_key": "shot", "role": "first_frame"},
            {"from_key": "prompt", "to_key": "shot", "role": "default"},
        ],
    },
    "stage3d_fight_anim_shot": {
        "title": "3D 动作首尾帧打斗流",
        "color": "rose",
        "nodes": [
            {
                "key": "stage",
                "type": "stage3d",
                "text": "",
                "settings": {"stage3d": canvas_stage3d.default_stage3d_settings("sword_clash_anim")},
            },
            {
                "key": "prompt",
                "type": "text",
                "text": "武侠雨夜高台剑戟交锋，电影级冷暖光影与飞溅雨丝，人物外貌服装前后帧严格一致",
            },
            {"key": "frame_start", "type": "image", "text": "起招蓄力瞬间关键帧", "settings": {"aspect_ratio": "16:9"}},
            {"key": "frame_end", "type": "image", "text": "交锋突刺落招关键帧", "settings": {"aspect_ratio": "16:9"}},
            {
                "key": "shot",
                "type": "video",
                "text": "高速打斗过招，剑光交错，镜头环绕推进",
                "settings": {"aspect_ratio": "16:9", "duration_seconds": 4},
            },
        ],
        "edges": [
            {"from_key": "stage", "to_key": "frame_start", "role": "reference"},
            {"from_key": "stage", "to_key": "frame_end", "role": "reference"},
            {"from_key": "prompt", "to_key": "frame_start", "role": "default"},
            {"from_key": "prompt", "to_key": "frame_end", "role": "default"},
            {"from_key": "frame_start", "to_key": "shot", "role": "first_frame"},
            {"from_key": "frame_end", "to_key": "shot", "role": "last_frame"},
            {"from_key": "prompt", "to_key": "shot", "role": "default"},
        ],
    },
    "v2v_motion_transfer": {
        "title": "V2V 动作迁移标准流",
        "color": "blue",
        "nodes": [
            {"key": "motion_src", "type": "video", "text": "上传或生成一段参考动作视频"},
            {"key": "char_frame", "type": "image", "text": "目标角色首帧定妆图", "settings": {"aspect_ratio": "16:9"}},
            {"key": "prompt", "type": "text", "text": "复刻参考视频的动作节奏与手势轨迹，保持目标角色外观一致"},
            {
                "key": "target_video",
                "type": "video",
                "text": "",
                "settings": {"aspect_ratio": "16:9", "character_orientation": "video"},
            },
        ],
        "edges": [
            {"from_key": "motion_src", "to_key": "target_video", "role": "motion_ref"},
            {"from_key": "char_frame", "to_key": "target_video", "role": "first_frame"},
            {"from_key": "prompt", "to_key": "target_video", "role": "default"},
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
    if node_type == "stage3d":
        return 320.0, 260.0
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

_GET_CANVAS_CHAR_BUDGET = 7200


class CanvasGetArgs(EmptyArgs):
    canvas_id: int = Field(gt=0, description="画布 ID（可从当前页面上下文或 drama_canvas_list 获取）")
    view: Literal["summary", "nodes", "sources", "timeline"] = Field(
        default="summary",
        description=(
            "视图模式：summary（默认全览摘要，含预算控制与时间线/来源摘要）| "
            "nodes（按页读取完整节点详情）| sources（按页读取同剧造型/场景/道具/分镜/剧集）| "
            "timeline（读取完整时间线三轨与预计时长）"
        ),
    )
    page: int = Field(default=1, ge=1, le=200, description="分视图页码（从 1 开始）")
    page_size: int = Field(default=30, ge=1, le=50, description="分视图每页条数（1–50）")


def _node_duration_ms(n: Any) -> int | None:
    if n.ref_type == "shot":
        if n.reference and not n.reference.deleted and n.reference.duration_ms and n.reference.duration_ms > 0:
            return int(n.reference.duration_ms)
        return None
    if n.current_result and n.current_result.status == "ready" and n.current_result.duration_ms:
        return int(n.current_result.duration_ms)
    return None


def _node_script_shot_count(n: Any) -> int | None:
    if n.type != "script":
        return None
    if n.current_result and n.current_result.status == "ready" and isinstance(n.current_result.params, dict):
        shots = n.current_result.params.get("shots")
        if isinstance(shots, list):
            return len(shots)
    return 0


def _format_canvas_node(n: Any, *, text_limit: int, compact: bool, omit_settings: bool = False) -> dict[str, Any]:
    # 便签严格走字段白名单，绝不向模型暴露正文与标题；stage3d 仅输出紧凑摘要防止撑爆 7200 预算
    is_note = n.type == "note"
    is_stage3d = n.type == "stage3d"
    text_val = "" if (is_note or is_stage3d) else (n.text[:text_limit] if text_limit > 0 else "")
    settings_val = (
        {"color": n.settings.get("color", "amber")}
        if is_note
        else (canvas_stage3d.summarize_stage3d_for_agent(n.settings, n.current_result) if is_stage3d else n.settings)
    )
    duration_ms = _node_duration_ms(n)
    script_shot_count = _node_script_shot_count(n)
    item: dict[str, Any] = {
        "id": n.id,
        "type": n.type,
        "status": n.current_result.status if n.current_result else (
            n.latest_result.status if n.latest_result else "empty"
        ),
        "has_media": bool(
            (n.current_result and n.current_result.media_object_id)
            or (n.reference and not n.reference.deleted and n.reference.media_object_id)
        ),
        "x": n.x,
        "y": n.y,
    }
    if not compact or n.group_id is not None:
        item["group_id"] = n.group_id
    if not compact or n.ref_type is not None:
        item["ref_type"] = n.ref_type
        item["ref_id"] = n.ref_id
        item["ref_title"] = n.reference.title if n.reference else None
    item["text"] = text_val
    if not omit_settings and (not compact or bool(settings_val)):
        item["settings"] = settings_val
    if not compact or n.is_stale:
        item["is_stale"] = n.is_stale
    if duration_ms is not None or n.type in ("video", "audio") or not compact:
        item["duration_ms"] = duration_ms
    if n.type == "video":
        if (n.settings or {}).get("video_mode") == "lip_sync":
            item["video_mode"] = "lip_sync"
        if (
            n.current_result
            and isinstance(n.current_result.params, dict)
            and n.current_result.params.get("operation") == "lip_sync"
        ):
            item["lip_synced"] = True
    if script_shot_count is not None or not compact:
        item["script_shot_count"] = script_shot_count
    return item


def _format_sources_slice(sources: Any, *, start: int, limit: int) -> dict[str, Any]:
    end = start + limit
    raw_chars = getattr(sources, "characters", []) or []
    return {
        "characters": [{"drama_character_id": x.id, "name": x.name} for x in raw_chars[start:end]],
        "looks": [{"id": x.id, "title": f"{x.character_name} · {x.name}"} for x in sources.looks[start:end]],
        "scenes": [{"id": x.id, "title": f"{x.location} ({x.time_of_day})"} for x in sources.scenes[start:end]],
        "props": [{"id": x.id, "title": x.name} for x in sources.props[start:end]],
        "episodes": [
            {"id": x.id, "number": x.number, "title": x.title, "shot_count": x.shot_count}
            for x in sources.episodes[start:end]
        ],
        "shots": [
            {
                "id": x.id,
                "episode_id": x.episode_id,
                "episode_number": x.episode_number,
                "position": x.position,
                "title": x.title,
            }
            for x in sources.shots[start:end]
        ],
        "totals": {
            "characters": len(raw_chars),
            "looks": len(sources.looks),
            "scenes": len(sources.scenes),
            "props": len(sources.props),
            "episodes": len(sources.episodes),
            "shots": len(sources.shots),
        },
    }


def _format_timeline_summary(
    tl: canvas_timeline.ExistingTimelineSummary,
    *,
    clip_cap: int = 20,
    audio_cap: int = 15,
    sub_cap: int = 8,
) -> dict[str, Any]:
    return {
        "clip_count": tl.clip_count,
        "audio_track_count": tl.audio_track_count,
        "subtitle_count": tl.subtitle_count,
        "estimated_duration_ms": tl.estimated_duration_ms,
        "invalid_clip_count": tl.invalid_clip_count,
        "invalid_audio_count": tl.invalid_audio_count,
        "clips": [
            {
                "id": c.get("id"),
                "node_id": c.get("node_id"),
                "trim_start_ms": c.get("trim_start_ms", 0),
                "trim_end_ms": c.get("trim_end_ms"),
                "mute": bool(c.get("mute")),
                "transition": c.get("transition", "cut"),
                "transition_ms": c.get("transition_ms", 400),
            }
            for c in tl.clips[:clip_cap]
        ],
        "audio_tracks": [
            {
                "id": a.get("id"),
                "node_id": a.get("node_id"),
                "track_type": a.get("track_type", "voiceover"),
                "offset_ms": a.get("offset_ms", 0),
                "volume": a.get("volume", 1.0),
                "loop": bool(a.get("loop")),
            }
            for a in tl.audio_tracks[:audio_cap]
        ],
        "subtitles_preview": [
            {
                "id": s.get("id"),
                "start_ms": s.get("start_ms"),
                "end_ms": s.get("end_ms"),
                "speaker": s.get("speaker", ""),
                "text": str(s.get("text") or "")[:60],
            }
            for s in tl.subtitles[:sub_cap]
        ],
    }


def _json_len(payload: dict[str, Any]) -> int:
    return len(json.dumps(payload, ensure_ascii=False))


async def _op_get_canvas(ctx: ToolCtx, args: CanvasGetArgs) -> dict[str, Any]:
    series, canvas = await _require_project_canvas(ctx, args.canvas_id)
    detail = await canvas_svc.build_canvas_detail(ctx.db, series, canvas)
    offset = (args.page - 1) * args.page_size

    if args.view == "nodes":
        total_nodes = len(detail.nodes)
        page_nodes = detail.nodes[offset : offset + args.page_size]
        page_ids = {n.id for n in page_nodes}
        page_edges = [
            {"from_node_id": e.source_id, "to_node_id": e.target_id, "role": e.role}
            for e in detail.edges
            if e.source_id in page_ids or e.target_id in page_ids
        ]
        total_pages = max(1, math.ceil(total_nodes / args.page_size))

        def _build_nodes_payload(
            *,
            text_limit: int,
            compact: bool,
            omit_settings: bool,
            node_count: int,
            edge_count: int,
        ) -> dict[str, Any]:
            result: dict[str, Any] = {
                "view": "nodes",
                "canvas_id": detail.id,
                "series_id": detail.series_id,
                "name": detail.name,
                "revision": detail.revision,
                "page": args.page,
                "page_size": args.page_size,
                "total_nodes": total_nodes,
                "total_pages": total_pages,
                "nodes": [
                    _format_canvas_node(n, text_limit=text_limit, compact=compact, omit_settings=omit_settings)
                    for n in page_nodes[:node_count]
                ],
                "edges": page_edges[:edge_count],
            }
            if edge_count < len(page_edges):
                result["edges_truncated"] = True
                result["total_page_edges"] = len(page_edges)
            if node_count < len(page_nodes):
                result["nodes_truncated_in_page"] = True
                result["hint"] = "单页内容超出字符预算，请减小 page_size 后翻页读取"
            return result

        for text_limit, compact, omit_settings in (
            (400, False, False),
            (160, False, False),
            (80, True, False),
            (32, True, False),
            (32, True, True),
            (0, True, True),
        ):
            payload = _build_nodes_payload(
                text_limit=text_limit,
                compact=compact,
                omit_settings=omit_settings,
                node_count=len(page_nodes),
                edge_count=len(page_edges),
            )
            if _json_len(payload) <= _GET_CANVAS_CHAR_BUDGET:
                return payload

        edge_cap = len(page_edges)
        while edge_cap > 0:
            edge_cap = edge_cap // 2
            payload = _build_nodes_payload(
                text_limit=0, compact=True, omit_settings=True, node_count=len(page_nodes), edge_count=edge_cap
            )
            if _json_len(payload) <= _GET_CANVAS_CHAR_BUDGET:
                return payload

        node_cap = len(page_nodes)
        while node_cap > 1:
            node_cap = max(1, node_cap // 2)
            payload = _build_nodes_payload(
                text_limit=0, compact=True, omit_settings=True, node_count=node_cap, edge_count=0
            )
            if _json_len(payload) <= _GET_CANVAS_CHAR_BUDGET:
                return payload
        return _build_nodes_payload(text_limit=0, compact=True, omit_settings=True, node_count=1, edge_count=0)

    if args.view == "sources":
        sources = await canvas_refs.list_series_sources(ctx.db, series)
        effective_limit = args.page_size
        while True:
            sliced = _format_sources_slice(sources, start=offset, limit=effective_limit)
            max_total = max(sliced["totals"].values(), default=0)
            payload = {
                "view": "sources",
                "canvas_id": detail.id,
                "series_id": detail.series_id,
                "name": detail.name,
                "revision": detail.revision,
                "page": args.page,
                "page_size": args.page_size,
                "total_pages": max(1, math.ceil(max_total / args.page_size)),
                "available_sources": sliced,
            }
            if effective_limit < args.page_size:
                payload["truncated"] = True
            if _json_len(payload) <= _GET_CANVAS_CHAR_BUDGET or effective_limit <= 2:
                return payload
            effective_limit = max(2, effective_limit // 2)

    if args.view == "timeline":
        tl = canvas_timeline.summarize_existing_timeline(detail.timeline, detail)
        total_subs = tl.subtitle_count
        page_subs = tl.subtitles[offset : offset + args.page_size]
        clip_cap, audio_cap, sub_cap = len(tl.clips), len(tl.audio_tracks), len(page_subs)
        while True:
            payload = {
                "view": "timeline",
                "canvas_id": detail.id,
                "series_id": detail.series_id,
                "name": detail.name,
                "revision": detail.revision,
                "clip_count": tl.clip_count,
                "audio_track_count": tl.audio_track_count,
                "subtitle_count": total_subs,
                "estimated_duration_ms": tl.estimated_duration_ms,
                "invalid_clip_count": tl.invalid_clip_count,
                "invalid_audio_count": tl.invalid_audio_count,
                "clips": tl.clips[:clip_cap],
                "audio_tracks": tl.audio_tracks[:audio_cap],
                "subtitles": page_subs[:sub_cap],
                "page": args.page,
                "page_size": args.page_size,
                "total_pages": max(1, math.ceil(total_subs / args.page_size)),
            }
            if clip_cap < len(tl.clips) or audio_cap < len(tl.audio_tracks) or sub_cap < len(page_subs):
                payload["truncated"] = True
            if _json_len(payload) <= _GET_CANVAS_CHAR_BUDGET or (clip_cap <= 5 and audio_cap <= 3 and sub_cap <= 5):
                return payload
            if sub_cap > 5:
                sub_cap = max(5, sub_cap // 2)
            elif audio_cap > 3:
                audio_cap = max(3, audio_cap // 2)
            else:
                clip_cap = max(5, clip_cap // 2)

    # 默认 view="summary"：自适应字符预算，绝不让 tool_result 8000 字硬截断掉 timeline 或 available_sources
    sources = await canvas_refs.list_series_sources(ctx.db, series)
    tl = canvas_timeline.summarize_existing_timeline(detail.timeline, detail)
    total_nodes = len(detail.nodes)
    total_edges = len(detail.edges)
    initial_text = 160 if total_nodes <= 15 else (80 if total_nodes <= 30 else 48)
    builtin_wfs = [
        {"preset_id": pid, "title": meta["title"], "node_count": len(meta["nodes"])}
        for pid, meta in _BUILTIN_WORKFLOWS.items()
    ]
    groups_data = [
        {"id": g.id, "title": g.title, "color": g.color, "x": g.x, "y": g.y}
        for g in detail.groups
    ]

    def _build_summary(
        *,
        text_limit: int,
        node_cap: int,
        edge_cap: int,
        source_cap: int,
        omit_settings: bool,
        clip_cap: int,
        audio_cap: int,
        sub_cap: int,
    ) -> dict[str, Any]:
        avail = _format_sources_slice(sources, start=0, limit=source_cap)
        sources_truncated = any(cnt > source_cap for cnt in avail["totals"].values())
        nodes_truncated = total_nodes > node_cap
        edges_truncated = total_edges > edge_cap
        hints: list[str] = []
        if nodes_truncated or text_limit < 160:
            hints.append('节点已按摘要预算精简，可用 view="nodes" 配合 page/page_size 分页查看完整节点详情')
        if sources_truncated:
            hints.append('同剧资产/分镜数量较多，可用 view="sources" 配合 page/page_size 分页查看全部 ID')
        if tl.clip_count > clip_cap or tl.audio_track_count > audio_cap or tl.subtitle_count > sub_cap:
            hints.append('时间线条目较多，可用 view="timeline" 查看完整三轨与字幕')
        payload: dict[str, Any] = {
            "view": "summary",
            "canvas_id": detail.id,
            "series_id": detail.series_id,
            "name": detail.name,
            "revision": detail.revision,
            "total_nodes": total_nodes,
            "total_edges": total_edges,
            "nodes_truncated": nodes_truncated,
            "edges_truncated": edges_truncated,
            "sources_truncated": sources_truncated,
            "groups": groups_data,
            "nodes": [
                _format_canvas_node(n, text_limit=text_limit, compact=True, omit_settings=omit_settings)
                for n in detail.nodes[:node_cap]
            ],
            "edges": [
                {"from_node_id": e.source_id, "to_node_id": e.target_id, "role": e.role}
                for e in detail.edges[:edge_cap]
            ],
            "timeline_clip_count": tl.clip_count,
            "timeline": _format_timeline_summary(tl, clip_cap=clip_cap, audio_cap=audio_cap, sub_cap=sub_cap),
            "available_sources": avail,
            "builtin_workflows": builtin_wfs,
        }
        if hints:
            payload["hints"] = hints
        return payload

    steps = [
        (initial_text, 40, 80, 15, False, 20, 15, 8),
        (min(initial_text, 40), 30, 50, 15, True, 20, 15, 6),
        (16, 24, 30, 12, True, 16, 10, 4),
        (0, 16, 16, 10, True, 12, 8, 2),
        (0, 8, 0, 8, True, 8, 4, 0),
        (0, 4, 0, 5, True, 4, 2, 0),
    ]
    payload = _build_summary(
        text_limit=steps[0][0],
        node_cap=steps[0][1],
        edge_cap=steps[0][2],
        source_cap=steps[0][3],
        omit_settings=steps[0][4],
        clip_cap=steps[0][5],
        audio_cap=steps[0][6],
        sub_cap=steps[0][7],
    )
    for text_limit, node_cap, edge_cap, source_cap, omit_settings, clip_cap, audio_cap, sub_cap in steps[1:]:
        if _json_len(payload) <= _GET_CANVAS_CHAR_BUDGET:
            break
        payload = _build_summary(
            text_limit=text_limit,
            node_cap=node_cap,
            edge_cap=edge_cap,
            source_cap=source_cap,
            omit_settings=omit_settings,
            clip_cap=clip_cap,
            audio_cap=audio_cap,
            sub_cap=sub_cap,
        )
    return payload


# ---------------- 3. drama_canvas_build_graph (small) ----------------


class AgentNodeSettings(EmptyArgs):
    """Gemini / OpenAI 兼容的画布节点参数模型（避免整数 Literal 触发 Gemini enum 仅支持字符串限制）。"""

    aspect_ratio: ImageAspectRatio | None = Field(default=None, description="画幅：1:1 | 16:9 | 9:16 | 4:3 | 3:4")
    duration_seconds: float | None = Field(
        default=None, ge=0.5, le=300.0,
        description="时长（秒）：视频须为整数秒；音频 bgm 为 3~300 秒，sfx 为 0.5~30 秒，tts 不填",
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
    audio_mode: AudioNodeMode | None = Field(
        default=None, description="仅音频节点：tts（配音）| bgm（背景配乐）| sfx（环境音效）"
    )
    voice: str | None = Field(default=None, max_length=64, description="音频 TTS 音色标识")
    speed: float | None = Field(default=None, ge=0.5, le=2.0, description="音频 TTS 语速：0.5 到 2.0")
    emotion: str | None = Field(default=None, max_length=32, description="音频 TTS 情绪标签")
    instrumental: bool | None = Field(default=None, description="仅音频 BGM：是否纯音乐（默认 true）")
    style_tags: list[str] | None = Field(
        default=None, max_length=10, description="仅音频 BGM/SFX：风格标签列表（最多 10 项）"
    )
    prompt_influence: float | None = Field(
        default=None, ge=0.0, le=1.0, description="仅音频 SFX：提示词贴合度 0.0 到 1.0"
    )
    loop: bool | None = Field(default=None, description="仅音频 SFX：是否生成可无缝循环音效")
    generate_audio: bool | None = Field(default=None, description="视频节点是否开启原生音轨")
    video_mode: VideoNodeMode | None = Field(
        default=None, description="仅视频节点：generate（普通生成）| lip_sync（后配音对口型）"
    )
    lip_sync: CanvasLipSyncSettings | None = Field(
        default=None, description="仅视频节点：后配音对口型参数（face_box/start_ms/end_ms/sync_mode）"
    )
    camera_control: CanvasCameraControlSettings | None = Field(
        default=None, description="仅视频节点：原生运镜预设与 6 轴自定义微调（如可灵 camera_control）"
    )
    motion_strength: float | None = Field(
        default=None, ge=0.0, le=1.0, description="仅视频节点：运动幅度 / 自由度（0.0 到 1.0）"
    )
    video_quality_mode: VideoQualityMode | None = Field(
        default=None, description="仅视频节点：生成档位 std（标准）| pro（高品质）"
    )
    negative_prompt: str | None = Field(
        default=None, max_length=2000, description="仅视频节点：负向提示词（排除不希望出现的画面元素）"
    )
    character_orientation: CharacterOrientation | None = Field(
        default=None, description="仅视频节点：动作迁移朝向对齐 video | image"
    )
    subject_binding: bool | None = Field(
        default=None, description="仅视频节点：是否开启多参考图主体一致性绑定"
    )
    title: str | None = Field(default=None, max_length=100, description="仅便签节点：标题")
    color: NoteColor | None = Field(default=None, description="仅便签节点：6 种语义底色，默认 amber")
    inject_spatial_prompt: bool | None = Field(
        default=None, description="图片/3D 导演台节点：是否向提示词注入 3D 空间构图说明"
    )
    stage3d_preset: canvas_stage3d.Stage3DPresetKey | None = Field(
        default=None,
        description=(
            "仅 3D 导演台节点（stage3d）：预设舞台模板 "
            "empty | duel_confrontation | dialogue_two_shot | over_shoulder | sword_clash_anim | chase_dodge_anim"
        ),
    )
    stage3d_scene_spec: canvas_stage3d_anim.AgentStage3DSceneSpec | None = Field(
        default=None,
        description="仅 3D 导演台节点：整场定制初始舞台（人数/站位/朝向/道具清单/机位景别与角度）",
    )
    stage3d_patch_spec: canvas_stage3d_anim.AgentStage3DPatchSpec | None = Field(
        default=None,
        description="仅 3D 导演台节点：按 0-based 索引增量增删改角色/道具/机位并保留未删对象动画轨道",
    )
    stage3d_choreography: canvas_stage3d_anim.AgentStage3DChoreography | None = Field(
        default=None,
        description="仅 3D 导演台节点：结构化动作节拍与运镜编舞，由后端编译为 16 关节关键帧时间轴",
    )


def _expand_agent_node_settings(
    node_type: str, settings: AgentNodeSettings, *, existing: dict[str, Any] | None = None
) -> dict[str, Any]:
    raw = settings.model_dump(exclude_none=True)
    stage3d_keys = {
        "stage3d_preset",
        "inject_spatial_prompt",
        "stage3d_scene_spec",
        "stage3d_patch_spec",
        "stage3d_choreography",
    }
    if node_type == "stage3d":
        forbidden = set(raw) - stage3d_keys
        if forbidden:
            raise ValueError(
                "3D 导演台节点仅支持通过 stage3d_preset、stage3d_scene_spec、stage3d_patch_spec、"
                "stage3d_choreography 或 inject_spatial_prompt 配置"
            )
        if settings.stage3d_scene_spec is not None and settings.stage3d_patch_spec is not None:
            raise ValueError("stage3d_scene_spec 与 stage3d_patch_spec 不能同时指定")
        existing_stage = (existing or {}).get("stage3d") if isinstance((existing or {}).get("stage3d"), dict) else None
        if settings.stage3d_scene_spec is not None:
            scene_spec = settings.stage3d_scene_spec
            if settings.stage3d_preset is not None and scene_spec.base_preset is None:
                scene_spec = scene_spec.model_copy(update={"base_preset": settings.stage3d_preset})
            stage3d_cfg = canvas_stage3d_anim.compile_stage3d_design(
                existing_stage,
                mode="replace",
                scene=scene_spec,
                choreography=settings.stage3d_choreography,
            )
        elif settings.stage3d_patch_spec is not None:
            base = (
                canvas_stage3d.default_stage3d_settings(settings.stage3d_preset)
                if settings.stage3d_preset is not None
                else existing_stage
            )
            stage3d_cfg = canvas_stage3d_anim.compile_stage3d_design(
                base,
                mode="patch",
                patch=settings.stage3d_patch_spec,
                choreography=settings.stage3d_choreography,
            )
        else:
            if settings.stage3d_preset is not None or existing_stage is None:
                stage3d_cfg = canvas_stage3d.default_stage3d_settings(settings.stage3d_preset or "duel_confrontation")
            else:
                stage3d_cfg = dict(existing_stage)
            if settings.stage3d_choreography is not None:
                stage3d_cfg = canvas_stage3d_anim.compile_stage3d_choreography(
                    stage3d_cfg, settings.stage3d_choreography
                )
        if "inject_spatial_prompt" in raw:
            stage3d_cfg["inject_spatial_prompt"] = bool(raw["inject_spatial_prompt"])
        return validate_node_settings("stage3d", {"stage3d": stage3d_cfg})
    if set(raw) & {"stage3d_preset", "stage3d_scene_spec", "stage3d_patch_spec", "stage3d_choreography"}:
        raise ValueError("仅 3D 导演台节点支持设置 stage3d 预设、定制舞台或编舞参数")
    if node_type == "video" and isinstance(raw.get("duration_seconds"), float):
        if raw["duration_seconds"].is_integer():
            raw["duration_seconds"] = int(raw["duration_seconds"])
    if existing is not None:
        if (
            node_type == "audio"
            and "audio_mode" in raw
            and raw["audio_mode"] != (existing.get("audio_mode") or "tts")
        ):
            base_existing = {k: v for k, v in existing.items() if k == "ai_config_id"}
            merged = {**base_existing, **raw}
        else:
            merged = {**existing, **raw}
    else:
        merged = raw
    return validate_node_settings(node_type, merged)


class AgentBuildGroupItem(EmptyArgs):
    key: str = Field(min_length=1, max_length=40, description="本批次分组临时键")
    title: str = Field(default="新建分组", min_length=1, max_length=80)
    color: GroupColor = "default"


class AgentBuildNodeItem(EmptyArgs):
    key: str = Field(min_length=1, max_length=40, description="本批次节点临时键，供 edges 引用")
    type: NodeType = Field(
        description="节点类型：text | script | image | audio | video | note | stage3d（便签禁连线，stage3d 为出图源）"
    )
    text: str = Field(default="", max_length=CANVAS_TEXT_MAX, description="提示词/台词/剧情文本或便签备注")
    group_key: str | None = Field(default=None, max_length=40, description="归属分组的 key")
    ref_type: RefType | None = Field(default=None, description="可选：引用剧内资产类型 look|scene|prop|shot")
    ref_id: int | None = Field(default=None, gt=0, description="可选：引用剧内资产 ID")
    settings: AgentNodeSettings = Field(
        default_factory=AgentNodeSettings,
        description=(
            "节点参数（如 aspect_ratio/shot_count/voice；"
            "便签仅 title/color；stage3d 仅 stage3d_preset/inject_spatial_prompt）"
        ),
    )

    @model_validator(mode="after")
    def _validate_item(self):
        if self.type != "note" and len(self.text) > 8000:
            raise ValueError("生成节点文本不能超过 8000 字")
        if (self.ref_type is None) != (self.ref_id is None):
            raise ValueError("ref_type 与 ref_id 必须同时提供或同时省略")
        _expand_agent_node_settings(self.type, self.settings)
        return self


class AgentBuildEdgeItem(EmptyArgs):
    from_key: str = Field(min_length=1, max_length=64, description="起点节点 key 或画布中已有节点 UUID")
    to_key: str = Field(min_length=1, max_length=64, description="终点节点 key 或画布中已有节点 UUID")
    role: EdgeRole = Field(
        default="default",
        description=(
            "连线角色：default（text/script 连下游节点，或普通 video 连下游对口型 video 必用）| "
            "reference（image 或造型/场景/道具引用 → script/image/video，或 stage3d → image/video）| "
            "first_frame / last_frame（image/stage3d → video）| audio（仅 audio → video）| "
            "motion_ref / style_ref（仅普通 video → 普通 video，用于动作迁移或视频重绘）"
        ),
    )


class CanvasBuildGraphArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    groups: list[AgentBuildGroupItem] = Field(default_factory=list, max_length=10)
    nodes: list[AgentBuildNodeItem] = Field(min_length=1, max_length=30)
    edges: list[AgentBuildEdgeItem] = Field(default_factory=list, max_length=60)
    anchor_x: float | None = None
    anchor_y: float | None = None

    @model_validator(mode="after")
    def _validate_batch_structure(self):
        # 纯输入校验（零 DB 读取）：在 scoped 模式下返回明确参数错误，帮助模型直接修正。
        group_keys: set[str] = set()
        for g in self.groups:
            if g.key in group_keys:
                raise ValueError(f"重复的分组 key：{g.key}")
            group_keys.add(g.key)
        nodes_by_key: dict[str, AgentBuildNodeItem] = {}
        for n in self.nodes:
            if n.key in nodes_by_key:
                raise ValueError(f"重复的节点 key：{n.key}")
            if n.group_key is not None and n.group_key not in group_keys:
                raise ValueError(f"节点 {n.key} 引用了不存在的分组 key：{n.group_key}")
            nodes_by_key[n.key] = n
        batch_edges: set[tuple[str, str]] = set()
        batch_roles: dict[tuple[str, str], str] = {}
        for e in self.edges:
            if e.from_key in nodes_by_key and e.to_key in nodes_by_key:
                err = canvas_svc.validate_connection(
                    nodes_by_key,
                    batch_edges,
                    e.from_key,
                    e.to_key,
                    role=e.role,
                    edge_roles=batch_roles,
                )
                if err is not None:
                    hint = "（text/script 节点连向下游请使用 role='default'）" if e.role == "reference" else ""
                    raise ValueError(f"连线 {e.from_key}->{e.to_key}（role={e.role}）无效：{err}{hint}")
                key = (e.from_key, e.to_key)
                batch_edges.add(key)
                batch_roles[key] = e.role
        return self


@dataclass(frozen=True)
class _ResolvedBuildNode:
    key: str
    type: str
    text: str
    group_key: str | None
    ref_type: str | None
    ref_id: int | None
    settings: dict[str, Any]


@dataclass(frozen=True)
class _ResolvedBuildGraph:
    canvas_id: int
    groups: list[AgentBuildGroupItem]
    nodes: list[_ResolvedBuildNode]
    edges: list[AgentBuildEdgeItem]
    anchor_x: float | None = None
    anchor_y: float | None = None


def _args_to_resolved_graph(args: CanvasBuildGraphArgs) -> _ResolvedBuildGraph:
    return _ResolvedBuildGraph(
        canvas_id=args.canvas_id,
        groups=args.groups,
        nodes=[
            _ResolvedBuildNode(
                key=n.key,
                type=n.type,
                text="" if n.ref_type is not None else n.text,
                group_key=n.group_key,
                ref_type=n.ref_type,
                ref_id=n.ref_id,
                settings={} if n.ref_type is not None else _expand_agent_node_settings(n.type, n.settings),
            )
            for n in args.nodes
        ],
        edges=args.edges,
        anchor_x=args.anchor_x,
        anchor_y=args.anchor_y,
    )


async def _build_graph_ops_from_resolved(
    ctx: ToolCtx, graph: _ResolvedBuildGraph, *, deterministic_ids: bool
) -> tuple[DramaCanvas, list[dict[str, Any]], dict[str, str], dict[str, str]]:
    _, canvas = await _require_project_canvas(ctx, graph.canvas_id)
    limits = await get_drama_settings(ctx.db)
    node_count = await ctx.db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    if (node_count or 0) + len(graph.nodes) > limits.max_nodes_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"},
        )
    group_count = await ctx.db.scalar(
        select(func.count()).select_from(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id)
    )
    if graph.groups and (group_count or 0) + len(graph.groups) > limits.max_groups_per_canvas:
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_groups_per_canvas} 个分组", extra={"code": "canvas_group_limit"},
        )
    for node in graph.nodes:
        canvas_svc.validate_duration_settings(node.type, node.settings, limits)
    seen_group_keys: set[str] = set()
    group_id_by_key: dict[str, str] = {}
    for idx, g in enumerate(graph.groups):
        if g.key in seen_group_keys:
            raise BadRequestError(f"分组 key 重复：{g.key}")
        seen_group_keys.add(g.key)
        group_id_by_key[g.key] = f"00000000-0000-4000-a000-{idx + 1:012d}" if deterministic_ids else str(uuid4())

    seen_node_keys: set[str] = set()
    node_id_by_key: dict[str, str] = {}
    node_dicts: list[dict[str, Any]] = []
    for idx, n in enumerate(graph.nodes):
        if n.key in seen_node_keys:
            raise BadRequestError(f"节点 key 重复：{n.key}")
        if n.group_key is not None and n.group_key not in group_id_by_key:
            raise BadRequestError(f"节点 {n.key} 引用了不存在的分组 key：{n.group_key}")
        seen_node_keys.add(n.key)
        node_id_by_key[n.key] = f"00000000-0000-4000-b000-{idx + 1:012d}" if deterministic_ids else str(uuid4())
        node_dicts.append({"key": n.key, "type": n.type, "group_key": n.group_key})

    ax, ay = await _next_anchor(ctx, canvas.id, graph.anchor_x, graph.anchor_y)
    positions, group_boxes = _compute_layout(
        node_dicts,
        [e.model_dump() for e in graph.edges],
        [g.model_dump() for g in graph.groups],
        anchor_x=ax,
        anchor_y=ay,
    )

    ops: list[dict[str, Any]] = []
    for g in graph.groups:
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
    for n in graph.nodes:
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
                "settings": {} if n.ref_type is not None else n.settings,
            }
        )
    for e in graph.edges:
        src_id = node_id_by_key.get(e.from_key, e.from_key)
        dst_id = node_id_by_key.get(e.to_key, e.to_key)
        ops.append({"op": "add_edge", "source_id": src_id, "target_id": dst_id, "role": e.role})
    return canvas, ops, node_id_by_key, group_id_by_key


async def _preview_resolved_graph(ctx: ToolCtx, graph: _ResolvedBuildGraph) -> dict[str, Any]:
    canvas, ops, _, _ = await _build_graph_ops_from_resolved(ctx, graph, deterministic_ids=True)
    orig_revision = canvas.revision
    await canvas_svc.apply_ops(ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=orig_revision, ops=ops))
    diff = [
        {
            "field": f"canvas.{canvas.id}.add_group.{g.key}",
            "label": f"新建分组 · {g.title}",
            "before": None,
            "after": g.color,
        }
        for g in graph.groups
    ] + [
        {
            "field": f"canvas.{canvas.id}.add_node.{n.key}",
            "label": f"新建 {n.type} 节点 ({n.key})",
            "before": None,
            "after": (
                "便签正文" if n.type == "note"
                else "3D 导演台舞台" if n.type == "stage3d"
                else f"引用 {n.ref_type}#{n.ref_id}" if n.ref_type
                else n.text[:80] or "空节点"
            ),
        }
        for n in graph.nodes
    ] + [
        {
            "field": f"canvas.{canvas.id}.add_edge.{e.from_key}->{e.to_key}",
            "label": f"连线 ({e.role})",
            "before": None,
            "after": f"{e.from_key} → {e.to_key}",
        }
        for e in graph.edges
    ]
    return {
        "title": "在短剧画布中批量编排节点与连线",
        "target": f"画布「{canvas.name}」(+{len(graph.nodes)} 节点 / +{len(graph.edges)} 连线)",
        "diff": diff,
        "warnings": [],
        "guards": [{"table": "drama_canvases", "pk": {"id": canvas.id}, "revision": orig_revision}],
    }


async def _op_resolved_graph(ctx: ToolCtx, graph: _ResolvedBuildGraph) -> dict[str, Any]:
    canvas, ops, node_id_by_key, group_id_by_key = await _build_graph_ops_from_resolved(
        ctx, graph, deterministic_ids=False
    )
    detail = await canvas_svc.apply_ops(
        ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=canvas.revision, ops=ops)
    )
    return {
        "ok": True,
        "canvas_id": detail.id,
        "revision": detail.revision,
        "created_nodes": node_id_by_key,
        "created_groups": group_id_by_key,
        "edge_count": len(graph.edges),
    }


async def _preview_build_graph(ctx: ToolCtx, args: CanvasBuildGraphArgs) -> dict[str, Any]:
    return await _preview_resolved_graph(ctx, _args_to_resolved_graph(args))


async def _op_build_graph(ctx: ToolCtx, args: CanvasBuildGraphArgs) -> dict[str, Any]:
    return await _op_resolved_graph(ctx, _args_to_resolved_graph(args))


# ---------------- 4. drama_canvas_update_nodes (small) ----------------


class AgentNodeUpdateItem(EmptyArgs):
    node_id: UUIDStr
    text: str | None = Field(default=None, max_length=CANVAS_TEXT_MAX)
    settings: AgentNodeSettings | None = None
    group_id: UUIDStr | None = None


class AgentEdgeUpdateItem(EmptyArgs):
    from_node_id: UUIDStr
    to_node_id: UUIDStr
    role: EdgeRole = Field(
        description=(
            "连线角色：default（text/script 连下游或普通 video 连下游对口型 video 必用）| "
            "reference（仅 image/资产引用 → script/image/video）| "
            "first_frame / last_frame（仅 image → video）| audio（仅 audio → video）| "
            "motion_ref / style_ref（仅普通 video → 普通 video）"
        ),
    )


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
            try:
                op["settings"] = _expand_agent_node_settings(node.type, u.settings, existing=node.settings or {})
            except ValueError as exc:
                raise BadRequestError(str(exc)) from exc
            diff.append(
                {
                    "field": f"node.{u.node_id}.settings",
                    "label": f"节点 {u.node_id[:8]} 参数",
                    "before": (
                        {"color": node.settings.get("color", "amber")} if node.type == "note"
                        else canvas_stage3d.summarize_stage3d_for_agent(node.settings, None) if node.type == "stage3d"
                        else node.settings
                    ),
                    "after": (
                        {"color": op["settings"]["color"]} if node.type == "note"
                        else canvas_stage3d.summarize_stage3d_for_agent(op["settings"], None) if node.type == "stage3d"
                        else op["settings"]
                    ),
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
        "stage3d_director_shot",
        "stage3d_fight_anim_shot",
        "v2v_motion_transfer",
    ] | None = Field(
        default=None,
        description=(
            "内置工作流模板 ID（含 stage3d_director_shot、stage3d_fight_anim_shot 与 "
            "V2V 动作迁移流 v2v_motion_transfer，与 workflow_id 二选一）"
        ),
    )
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


async def _resolve_workflow_as_graph(ctx: ToolCtx, args: CanvasApplyWorkflowArgs) -> tuple[str, _ResolvedBuildGraph]:
    """将内置模板或个人数据库工作流解析为内部构建图。

    个人已保存模板中的完整 stage3d 场景直接经内部严格模型校验，不强过 LLM AgentNodeSettings。
    """
    override_map = {item.node_key: item.text for item in args.prompt_overrides}
    if args.preset_id is not None:
        tpl = _BUILTIN_WORKFLOWS[args.preset_id]
        gkey = "wf_group"
        title = args.group_title or tpl["title"]
        nodes = [
            _ResolvedBuildNode(
                key=n["key"],
                type=n["type"],
                text=override_map.get(n["key"], n.get("text", "")),
                group_key=gkey,
                ref_type=None,
                ref_id=None,
                settings=validate_node_settings(n["type"], n.get("settings") or {}),
            )
            for n in tpl["nodes"]
        ]
        edges = [
            AgentBuildEdgeItem(from_key=e["from_key"], to_key=e["to_key"], role=e.get("role", "default"))
            for e in tpl["edges"]
        ]
        return title, _ResolvedBuildGraph(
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
    nodes: list[_ResolvedBuildNode] = []
    for n in (graph.get("nodes") or []):
        ntype = n["type"]
        raw_settings = n.get("settings") or {}
        cleaned = (
            raw_settings
            if ntype in ("note", "stage3d")
            else {k: v for k, v in raw_settings.items() if k != "ai_config_id"}
        )
        validated = validate_node_settings(ntype, cleaned)
        if ntype == "stage3d" and isinstance(validated.get("stage3d"), dict):
            validated = {"stage3d": canvas_stage3d.strip_stage3d_series_bindings(validated["stage3d"])}
        nodes.append(
            _ResolvedBuildNode(
                key=n["key"],
                type=ntype,
                text=override_map.get(n["key"], n.get("text", "")),
                group_key=n.get("group_key"),
                ref_type=None,
                ref_id=None,
                settings=validated,
            )
        )
    edges = [
        AgentBuildEdgeItem(from_key=e["source_key"], to_key=e["target_key"], role=e.get("role", "default"))
        for e in (graph.get("edges") or [])
    ]
    return wf.name, _ResolvedBuildGraph(canvas_id=args.canvas_id, groups=groups, nodes=nodes, edges=edges)


async def _preview_apply_workflow(ctx: ToolCtx, args: CanvasApplyWorkflowArgs) -> dict[str, Any]:
    title, graph = await _resolve_workflow_as_graph(ctx, args)
    preview = await _preview_resolved_graph(ctx, graph)
    preview["title"] = f"套用画布工作流模板：{title}"
    return preview


async def _op_apply_workflow(ctx: ToolCtx, args: CanvasApplyWorkflowArgs) -> dict[str, Any]:
    title, graph = await _resolve_workflow_as_graph(ctx, args)
    res = await _op_resolved_graph(ctx, graph)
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
    cur_result_ids = [n.current_result_id for n in all_nodes if n.current_result_id is not None]
    cur_results_by_id: dict[int, DramaCanvasResult] = {}
    if cur_result_ids:
        for row in await ctx.db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.id.in_(cur_result_ids))):
            cur_results_by_id[row.id] = row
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
            cur_res = cur_results_by_id.get(n.current_result_id) if n.current_result_id is not None else None
            if (
                n.group_id == args.group_id
                and n.ref_type is None
                and n.type not in ("note", "stage3d")
                and not canvas_stage3d.is_stage3d_rendered_derived(n, cur_res)
            ):
                target_set.add(n.id)
    for nid in args.node_ids:
        node = by_id.get(nid)
        if node is None:
            raise NotFoundError(f"节点不存在：{nid}")
        if node.type == "note":
            raise BadRequestError(f"节点 {nid[:8]} 为便签节点，不能直接生成")
        if node.type == "stage3d":
            raise BadRequestError(f"节点 {nid[:8]} 为 3D 导演台节点，请在 3D 编辑器离屏出图，不支持直接 AI 生成")
        if node.ref_type is not None:
            raise BadRequestError(f"节点 {nid[:8]} 为只读引用节点，不能直接生成")
        cur_res = cur_results_by_id.get(node.current_result_id) if node.current_result_id is not None else None
        if canvas_stage3d.is_stage3d_rendered_snapshot(node, cur_res):
            raise BadRequestError(f"节点 {nid[:8]} 为 3D 机位构图参考快照，不能直接生成，请运行其下游节点")
        if canvas_stage3d.is_stage3d_rendered_video(node, cur_res):
            raise BadRequestError(f"节点 {nid[:8]} 为 3D 导演台预演动画视频，不能直接 AI 生成，可直接加入时间线剪辑")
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


# ---------------- 8. drama_canvas_set_timeline (small) ----------------


class AgentTimelineClipItem(EmptyArgs):
    node_id: UUIDStr = Field(description="画布中已就绪的视频节点 UUID")
    trim_start_ms: int = Field(default=0, ge=0, le=3_600_000, description="裁剪起点（毫秒）")
    trim_end_ms: int | None = Field(default=None, gt=0, le=3_600_000, description="可选：裁剪终点（毫秒）")
    mute: bool = Field(default=False, description="是否静音该视频片段原声")
    transition: Literal["cut", "fade", "dissolve"] = Field(
        default="cut", description="与前一段的转场效果：cut|fade|dissolve"
    )
    transition_ms: int = Field(default=400, ge=0, le=3000, description="转场时长（毫秒，0 表示硬切无重叠）")

    @model_validator(mode="after")
    def _check_trim(self):
        if self.trim_end_ms is not None and self.trim_end_ms <= self.trim_start_ms:
            raise ValueError("裁剪结束时间必须大于开始时间")
        return self


class AgentTimelineAudioItem(EmptyArgs):
    node_id: UUIDStr = Field(description="画布中已就绪的音频节点 UUID")
    track_type: Literal["voiceover", "bgm", "sfx"] = Field(
        default="voiceover", description="音轨类型：voiceover（配音）| bgm（配乐）| sfx（音效）"
    )
    offset_ms: int = Field(default=0, ge=0, le=3_600_000, description="时间线起始偏移（毫秒）")
    volume: float = Field(default=1.0, ge=0.0, le=2.0, description="音量倍率（0.0–2.0）")
    fade_in_ms: int = Field(default=0, ge=0, le=10_000, description="淡入时长（毫秒）")
    fade_out_ms: int = Field(default=0, ge=0, le=10_000, description="淡出时长（毫秒）")
    loop: bool = Field(default=False, description="是否循环铺满整条成片")


class AgentTimelineSubtitleItem(EmptyArgs):
    text: str = Field(min_length=1, max_length=1000, description="字幕文案")
    start_ms: int = Field(ge=0, le=3_600_000, description="字幕起始时间（毫秒）")
    end_ms: int = Field(gt=0, le=3_600_000, description="字幕结束时间（毫秒）")
    speaker: str = Field(default="", max_length=64, description="可选：说话人")
    font_size: int = Field(default=24, ge=12, le=96, description="字号（12–96）")
    position: Literal["bottom", "center", "top"] = Field(default="bottom", description="字幕位置：bottom|center|top")

    @model_validator(mode="after")
    def _check_times(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("字幕结束时间必须大于开始时间")
        return self


class CanvasSetTimelineArgs(EmptyArgs):
    canvas_id: int = Field(gt=0, description="画布 ID")
    auto_collect_videos: bool = Field(
        default=False, description="是否按严格全序拓扑自动收集画布全部就绪视频节点"
    )
    default_transition: Literal["cut", "fade", "dissolve"] = Field(
        default="cut", description="自动收集视频时的默认转场：cut|fade|dissolve"
    )
    default_transition_ms: int = Field(
        default=400, ge=0, le=3000, description="自动收集视频时的默认转场时长（毫秒）"
    )
    auto_collect_audios: bool = Field(
        default=False, description="是否自动挂载直连视频的配音轨（voiceover）与独立配乐轨（bgm）"
    )
    auto_collect_subtitles: bool = Field(
        default=False, description="是否从上游音频台词或剧本分镜自动生成不重叠字幕"
    )
    clips: list[AgentTimelineClipItem] | None = Field(
        default=None, max_length=200, description="显式视频片段列表；省略且 auto_collect_videos=false 时保留现有视频轨"
    )
    audio_tracks: list[AgentTimelineAudioItem] | None = Field(
        default=None, max_length=50, description="显式音频轨列表；省略且 auto_collect_audios=false 时保留现有音轨"
    )
    subtitles: list[AgentTimelineSubtitleItem] | None = Field(
        default=None, max_length=500, description="显式字幕列表；省略且 auto_collect_subtitles=false 时保留现有字幕"
    )

    @model_validator(mode="after")
    def _check_mode(self):
        if self.auto_collect_videos and self.clips is not None:
            raise ValueError("auto_collect_videos=true 时请勿同时传入 clips")
        if self.auto_collect_audios and self.audio_tracks is not None:
            raise ValueError("auto_collect_audios=true 时请勿同时传入 audio_tracks")
        if self.auto_collect_subtitles and self.subtitles is not None:
            raise ValueError("auto_collect_subtitles=true 时请勿同时传入 subtitles")
        if (
            not self.auto_collect_videos
            and not self.auto_collect_audios
            and not self.auto_collect_subtitles
            and self.clips is None
            and self.audio_tracks is None
            and self.subtitles is None
        ):
            raise ValueError("请至少开启一项自动收集或显式传入时间线轨道")
        return self


def _to_timeline_clips(items: list[AgentTimelineClipItem]) -> list[TimelineClipIn]:
    return [
        TimelineClipIn(
            id=f"clip-{idx + 1}-{item.node_id[:8]}",
            node_id=item.node_id,
            trim_start_ms=item.trim_start_ms,
            trim_end_ms=item.trim_end_ms,
            mute=item.mute,
            transition=item.transition,
            transition_ms=item.transition_ms,
        )
        for idx, item in enumerate(items)
    ]


def _to_timeline_audios(items: list[AgentTimelineAudioItem]) -> list[TimelineAudioTrackIn]:
    return [
        TimelineAudioTrackIn(
            id=f"aud-{idx + 1}-{item.node_id[:8]}",
            node_id=item.node_id,
            track_type=item.track_type,
            offset_ms=item.offset_ms,
            volume=item.volume,
            fade_in_ms=item.fade_in_ms,
            fade_out_ms=item.fade_out_ms,
            loop=item.loop,
        )
        for idx, item in enumerate(items)
    ]


def _to_timeline_subtitles(items: list[AgentTimelineSubtitleItem]) -> list[TimelineSubtitleIn]:
    return [
        TimelineSubtitleIn(
            id=f"sub-{idx + 1}-{item.start_ms}"[:64],
            text=item.text,
            start_ms=item.start_ms,
            end_ms=item.end_ms,
            speaker=item.speaker,
            font_size=item.font_size,
            position=item.position,
        )
        for idx, item in enumerate(items)
    ]


async def _resolve_set_timeline(
    ctx: ToolCtx, args: CanvasSetTimelineArgs
) -> tuple[
    DramaCanvas,
    CanvasTimelineIn,
    canvas_timeline.ExistingTimelineSummary,
    int,
    list[str],
    list[dict[str, Any]],
]:
    series, canvas = await _require_project_canvas(ctx, args.canvas_id)
    detail = await canvas_svc.build_canvas_detail(ctx.db, series, canvas)
    nodes_by_id = {n.id: n for n in detail.nodes}
    old_summary = canvas_timeline.summarize_existing_timeline(detail.timeline, detail)
    warnings: list[str] = []

    if args.auto_collect_videos:
        clips = canvas_timeline.collect_ready_video_clips(
            detail,
            default_transition=args.default_transition,
            default_transition_ms=args.default_transition_ms,
        )
        if not clips:
            raise BadRequestError("画布中尚无已就绪的视频节点可供编排时间线")
    elif args.clips is not None:
        clips = _to_timeline_clips(args.clips)
    else:
        if old_summary.invalid_clip_count > 0:
            raise BadRequestError("原时间线包含失效视频片段，请传入 clips 或开启 auto_collect_videos=true 重新编排")
        try:
            clips = [TimelineClipIn.model_validate(item) for item in old_summary.clips]
        except ValidationError as exc:
            raise BadRequestError("原时间线视频轨数据无效，请传入 clips 或开启 auto_collect_videos=true") from exc

    ranges, estimated_ms = canvas_timeline.compute_clip_time_ranges(clips, nodes_by_id)

    if args.auto_collect_audios:
        audio_tracks, audio_warnings = canvas_timeline.collect_connected_audio_tracks(clips, ranges, detail)
        warnings.extend(audio_warnings)
    elif args.audio_tracks is not None:
        audio_tracks = _to_timeline_audios(args.audio_tracks)
    else:
        if old_summary.invalid_audio_count > 0:
            raise BadRequestError(
                "原时间线包含失效音频轨，请传入 audio_tracks 或开启 auto_collect_audios=true 一并更新"
            )
        try:
            audio_tracks = [TimelineAudioTrackIn.model_validate(item) for item in old_summary.audio_tracks]
        except ValidationError as exc:
            raise BadRequestError(
                "原时间线音频轨数据无效，请传入 audio_tracks 或开启 auto_collect_audios=true"
            ) from exc

    canvas_timeline.validate_audio_tracks(audio_tracks, nodes_by_id)

    if args.auto_collect_subtitles:
        subtitles = canvas_timeline.generate_subtitles_from_upstream(clips, ranges, detail)
    elif args.subtitles is not None:
        subtitles = _to_timeline_subtitles(args.subtitles)
    else:
        try:
            subtitles = [TimelineSubtitleIn.model_validate(item) for item in old_summary.subtitles]
        except ValidationError as exc:
            raise BadRequestError("原时间线字幕数据无效，请传入 subtitles 或开启 auto_collect_subtitles=true") from exc

    if old_summary.invalid_clip_count > 0 or old_summary.invalid_audio_count > 0:
        warnings.append(
            f"原时间线含失效条目（视频 {old_summary.invalid_clip_count} / 音频 {old_summary.invalid_audio_count}），"
            "确认后将替换为校验通过的新时间线"
        )

    referenced_ids = sorted({*(c.node_id for c in clips), *(a.node_id for a in audio_tracks)})
    media_refs = [
        {
            "node_id": nid,
            "result_id": nodes_by_id[nid].current_result_id,
            "ref_media": nodes_by_id[nid].reference.media_object_id if nodes_by_id[nid].reference else None,
        }
        for nid in referenced_ids
    ]
    timeline_in = CanvasTimelineIn(clips=clips, audio_tracks=audio_tracks, subtitles=subtitles)
    return canvas, timeline_in, old_summary, estimated_ms, warnings, media_refs


async def _preview_set_timeline(ctx: ToolCtx, args: CanvasSetTimelineArgs) -> dict[str, Any]:
    canvas, timeline_in, old_summary, estimated_ms, warnings, media_refs = await _resolve_set_timeline(ctx, args)
    orig_revision = canvas.revision
    await canvas_svc.apply_ops(
        ctx.db,
        ctx.user_id,
        canvas.id,
        CanvasOpsRequest(
            revision=orig_revision,
            ops=[{"op": "set_timeline", "timeline": timeline_in.model_dump(mode="json")}],
        ),
    )
    before_duration = (
        f"未知（原时间线含 {old_summary.invalid_clip_count} 段失效片段）"
        if old_summary.estimated_duration_ms is None
        else f"{old_summary.estimated_duration_ms / 1000:.2f} 秒"
    )
    after_duration = f"{estimated_ms / 1000:.2f} 秒（预计总时长）"
    diff = [
        {
            "field": f"canvas.{canvas.id}.timeline.clips",
            "label": "视频轨片段",
            "before": f"{old_summary.clip_count} 段",
            "after": (
                f"{len(timeline_in.clips)} 段（"
                + " → ".join(c.node_id[:8] for c in timeline_in.clips[:6])
                + (" …" if len(timeline_in.clips) > 6 else "")
                + "）"
                if timeline_in.clips
                else "0 段"
            ),
        },
        {
            "field": f"canvas.{canvas.id}.timeline.audio_tracks",
            "label": "音频轨（配音/配乐/音效）",
            "before": f"{old_summary.audio_track_count} 条",
            "after": f"{len(timeline_in.audio_tracks)} 条",
        },
        {
            "field": f"canvas.{canvas.id}.timeline.subtitles",
            "label": "字幕轨",
            "before": f"{old_summary.subtitle_count} 条",
            "after": f"{len(timeline_in.subtitles)} 条",
        },
        {
            "field": f"canvas.{canvas.id}.timeline.duration",
            "label": "预计成片时长",
            "before": before_duration,
            "after": after_duration,
        },
    ]
    target_summary = (
        f"画布「{canvas.name}」({len(timeline_in.clips)} 视频 / "
        f"{len(timeline_in.audio_tracks)} 音频 / {len(timeline_in.subtitles)} 字幕)"
    )
    return {
        "title": "编排短剧画布多轨时间线",
        "target": target_summary,
        "diff": diff,
        "warnings": warnings,
        "guards": [
            {
                "table": "drama_canvases",
                "pk": {"id": canvas.id},
                "revision": orig_revision,
                "media_refs": media_refs,
            }
        ],
    }


async def _op_set_timeline(ctx: ToolCtx, args: CanvasSetTimelineArgs) -> dict[str, Any]:
    canvas, timeline_in, _, estimated_ms, warnings, _ = await _resolve_set_timeline(ctx, args)
    detail = await canvas_svc.apply_ops(
        ctx.db,
        ctx.user_id,
        canvas.id,
        CanvasOpsRequest(
            revision=canvas.revision,
            ops=[{"op": "set_timeline", "timeline": timeline_in.model_dump(mode="json")}],
        ),
    )
    return {
        "ok": True,
        "action": "set_timeline",
        "canvas_id": detail.id,
        "revision": detail.revision,
        "clip_count": len(timeline_in.clips),
        "audio_track_count": len(timeline_in.audio_tracks),
        "subtitle_count": len(timeline_in.subtitles),
        "estimated_duration_ms": estimated_ms,
        "warnings": warnings,
    }


# ---------------- 9. drama_canvas_export (task) ----------------


class CanvasExportToolArgs(EmptyArgs):
    canvas_id: int = Field(gt=0, description="画布 ID")
    resolution: VideoResolution | None = Field(default=None, description="成片分辨率：480p | 720p | 1080p，默认 720p")
    aspect_ratio: VideoAspectRatio | None = Field(
        default=None, description="成片画幅：16:9 | 9:16 | 1:1，省略时跟随剧集画幅"
    )
    clips: list[AgentTimelineClipItem] | None = Field(
        default=None, max_length=200, description="可选：临时指定导出视频片段；省略时使用画布已保存时间线"
    )
    audio_tracks: list[AgentTimelineAudioItem] | None = Field(
        default=None, max_length=50, description="可选：临时指定导出音轨；省略时使用画布已保存时间线"
    )
    subtitles: list[AgentTimelineSubtitleItem] | None = Field(
        default=None, max_length=500, description="可选：临时指定导出字幕；省略时使用画布已保存时间线"
    )


async def _resolve_export_request(
    ctx: ToolCtx, args: CanvasExportToolArgs
) -> tuple[DramaSeries, DramaCanvas, dict[str, Any], int]:
    series, canvas = await _require_project_canvas(ctx, args.canvas_id)
    saved_timeline = canvas.timeline if isinstance(canvas.timeline, dict) else {}
    try:
        clips_in = (
            _to_timeline_clips(args.clips)
            if args.clips is not None
            else [TimelineClipIn.model_validate(item) for item in (saved_timeline.get("clips") or [])]
        )
        audios_in = (
            _to_timeline_audios(args.audio_tracks)
            if args.audio_tracks is not None
            else [TimelineAudioTrackIn.model_validate(item) for item in (saved_timeline.get("audio_tracks") or [])]
        )
        subtitles_in = (
            _to_timeline_subtitles(args.subtitles)
            if args.subtitles is not None
            else [TimelineSubtitleIn.model_validate(item) for item in (saved_timeline.get("subtitles") or [])]
        )
    except ValidationError as exc:
        raise BadRequestError("当前画布时间线存在无效条目，请先使用 drama_canvas_set_timeline 重新编排") from exc

    if not clips_in:
        raise BadRequestError(
            "画布时间线尚无视频片段，请先调用 drama_canvas_set_timeline 编排时间线并等待用户确认后再发起导出"
        )
    detail = await canvas_svc.build_canvas_detail(ctx.db, series, canvas)
    nodes_by_id = {n.id: n for n in detail.nodes}
    _, estimated_ms = canvas_timeline.compute_clip_time_ranges(clips_in, nodes_by_id)
    canvas_timeline.validate_audio_tracks(audios_in, nodes_by_id)

    aspect_ratio = args.aspect_ratio or (
        series.aspect_ratio if series.aspect_ratio in {"16:9", "9:16", "1:1"} else "16:9"
    )
    resolution = args.resolution or "720p"
    params = CanvasExportTaskRequest(
        project_id=series.project_id,
        series_id=series.id,
        canvas_id=canvas.id,
        clips=clips_in,
        audio_tracks=audios_in,
        subtitles=subtitles_in,
        resolution=resolution,
        aspect_ratio=aspect_ratio,
    ).model_dump(mode="json")
    return series, canvas, params, estimated_ms


async def _preview_export(ctx: ToolCtx, args: CanvasExportToolArgs) -> dict[str, Any]:
    await require_task_admission_open(ctx.db)
    _, canvas, params, estimated_ms = await _resolve_export_request(ctx, args)
    active_export = await ctx.db.scalar(
        select(Task.id)
        .where(
            Task.resource_key == f"drama.canvas:{canvas.id}:export",
            Task.status.in_(OPEN_TASK_STATUSES),
        )
        .limit(1)
    )
    if active_export is not None:
        raise ConflictError("当前画布已有导出任务正在进行中，请等待完成或取消后再试")

    # 在预览保存点内调用真实 handler 校验内容权限、FFmpeg 可用性、媒体元数据与 2GB 上限（外层自动回滚零残留）
    spec = await CanvasExportHandler().validate_and_claim(
        ctx.db,
        ctx.task_context,
        user_id=ctx.user_id,
        kind=canvas_export.KIND,
        params=params,
    )
    if task_grant_identity(spec.input if isinstance(spec.input, dict) else {}) != ctx.grant:
        from app.services.agent.transactions import AgentAuthorizationChangedError

        raise AgentAuthorizationChangedError()

    frozen = spec.input["params"]
    video_oids = [c["media_object_id"] for c in frozen["clips"]]
    audio_oids = [a["media_object_id"] for a in frozen["audio_tracks"]]
    subtitles_hash = hashlib.sha256(
        json.dumps(frozen.get("subtitles") or [], ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()

    return {
        "title": "导出画布时间线成片 MP4",
        "target": f"画布「{canvas.name}」({params['resolution']} · {params['aspect_ratio']})",
        "diff": [
            {"field": "resolution", "label": "输出分辨率", "before": None, "after": params["resolution"]},
            {"field": "aspect_ratio", "label": "输出画幅", "before": None, "after": params["aspect_ratio"]},
            {"field": "clips", "label": "视频片段数", "before": None, "after": f"{len(video_oids)} 段"},
            {"field": "audio_tracks", "label": "音频轨数", "before": None, "after": f"{len(audio_oids)} 条"},
            {
                "field": "subtitles",
                "label": "字幕条数",
                "before": None,
                "after": f"{len(frozen.get('subtitles') or [])} 条",
            },
            {
                "field": "estimated_duration",
                "label": "预计成片时长",
                "before": None,
                "after": f"{estimated_ms / 1000:.2f} 秒（预计总时长）",
            },
        ],
        "warnings": [
            "本地 FFmpeg 多轨渲染，不消耗 AI 模型额度；确认后将在后台排队生成 MP4 成片，可随时在任务面板取消"
        ],
        "guards": [
            {
                "table": "drama_canvases",
                "pk": {"id": canvas.id},
                "revision": canvas.revision,
                "video_objects": video_oids,
                "audio_objects": audio_oids,
                "subtitles_hash": subtitles_hash,
                "resolution": params["resolution"],
                "aspect_ratio": params["aspect_ratio"],
            }
        ],
    }


async def _op_export(ctx: ToolCtx, args: CanvasExportToolArgs) -> dict[str, Any]:
    _, canvas, params, _ = await _resolve_export_request(ctx, args)
    task_out = await task_service.create_task(
        ctx.db,
        DeferredEngine(ctx.task_context),
        ctx.user_id,
        canvas_export.KIND,
        params,
    )
    row = await ctx.db.get(Task, task_out.id)
    if row is None or row.project_id != ctx.project_id or row.user_id != ctx.user_id:
        raise NotFoundError("不存在")
    if task_grant_identity(row.input if isinstance(row.input, dict) else {}) != ctx.grant:
        from app.services.agent.transactions import AgentAuthorizationChangedError

        raise AgentAuthorizationChangedError()
    export_id = row.input.get("export_id") if isinstance(row.input, dict) else None
    return {
        "ok": True,
        "action": "export_canvas",
        "canvas_id": canvas.id,
        "export_id": export_id,
        "task_id": task_out.id,
        "task_key": task_out.task_key,
        "task": task_out.model_dump(mode="json"),
        "resolution": params["resolution"],
        "aspect_ratio": params["aspect_ratio"],
    }


# ---------------- 10. drama_canvas_sync_assets (small, two-phase staged copy) ----------------

SyncDestType = Literal["look", "scene", "prop", "shot", "episode_shots"]


class AgentSyncAssetItem(EmptyArgs):
    node_id: UUIDStr = Field(description="画布源节点 UUID（图片/视频/脚本节点）")
    dest_type: SyncDestType = Field(
        description=(
            "入库目标类型（仅支持同剧已有目标，不自动新建）："
            "look|scene|prop（图片存回已有素材）、shot（视频存回已有分镜）、episode_shots（脚本分镜写入已有剧集）"
        )
    )
    dest_id: int = Field(
        gt=0, description="同剧已有目标的 ID（造型/场景/道具/分镜/剧集 ID，可从 drama_canvas_get 获取）"
    )
    result_id: int | None = Field(default=None, gt=0, description="可选：指定节点历史结果 ID，省略时使用当前展示结果")
    select: bool | None = Field(
        default=None, description="可选：是否立即设为当前选用版本（资产图默认 true，分镜视频默认 false）"
    )
    episode_mode: Literal["append", "replace"] = Field(
        default="append", description="仅 dest_type=episode_shots：append（追加分镜）或 replace（覆盖原有分镜）"
    )


class CanvasSyncAssetsArgs(EmptyArgs):
    canvas_id: int = Field(gt=0, description="画布 ID")
    items: list[AgentSyncAssetItem] = Field(min_length=1, max_length=30, description="批量入库同步项（最多 30 项）")


@dataclass(frozen=True, slots=True)
class StagedSyncMediaItem:
    item_index: int
    node_id: str
    result_id: int
    dest_type: str
    dest_id: int
    source_media_id: str
    staged_media_id: str
    source_poster_id: str | None = None
    staged_poster_id: str | None = None


@dataclass(frozen=True, slots=True)
class PreparedSyncAssetsMedia:
    change_key: str
    project_id: int
    owner_id: int
    items_by_index: dict[int, StagedSyncMediaItem]
    all_root_ids: tuple[str, ...]
    expected_rows: int


@dataclass(frozen=True, slots=True)
class _ValidatedSyncItem:
    index: int
    kind: Literal["image", "video", "episode_shots"]
    node_id: str
    dest_type: SyncDestType
    dest_id: int
    target_label: str
    result_id: int | None
    source_media_id: str | None = None
    source_poster_id: str | None = None
    duration_ms: int | None = None
    result_source: str = "generated"
    prompt: str = ""
    select: bool = False
    episode_mode: Literal["append", "replace"] = "append"
    episode_revision: int | None = None
    existing_shot_count: int = 0
    new_shot_count: int = 0


@dataclass(frozen=True, slots=True)
class _ValidatedSyncPlan:
    series: DramaSeries
    canvas: DramaCanvas
    owner_user_id: int
    items: list[_ValidatedSyncItem]
    asset_counts: dict[tuple[str, int], int]
    shot_counts: dict[int, int]

    @property
    def has_media_items(self) -> bool:
        return any(item.kind in ("image", "video") for item in self.items)


async def _validate_sync_plan(
    db: AsyncSession,
    *,
    project_id: int,
    args: CanvasSyncAssetsArgs,
    check_lifecycle: bool,
) -> _ValidatedSyncPlan:
    await plugin_state.require_enabled(db, "drama")
    row = (
        await db.execute(
            select(DramaSeries, DramaCanvas)
            .join(DramaCanvas, DramaCanvas.series_id == DramaSeries.id)
            .where(DramaCanvas.id == args.canvas_id, DramaSeries.project_id == project_id)
        )
    ).one_or_none()
    if row is None:
        raise NotFoundError("画布不存在或不属于当前作品")
    series, canvas = row[0], row[1]
    owner_user_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
    if owner_user_id is None:
        raise NotFoundError("作品不存在")
    limits = await get_drama_settings(db)

    node_ids = list({item.node_id for item in args.items})
    nodes_by_id = {
        n.id: n
        for n in await db.scalars(
            select(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id, DramaCanvasNode.id.in_(node_ids))
        )
    }

    seen_episode_ops: dict[int, str] = {}
    replaced_episode_ids: set[int] = set()
    for item in args.items:
        if item.dest_type == "episode_shots":
            if item.dest_id in seen_episode_ops:
                raise BadRequestError(f"同批次不能对剧集 #{item.dest_id} 重复执行分镜回写")
            seen_episode_ops[item.dest_id] = item.episode_mode
            if item.episode_mode == "replace":
                replaced_episode_ids.add(item.dest_id)

    asset_added: dict[tuple[str, int], int] = defaultdict(int)
    shot_added: dict[int, int] = defaultdict(int)
    validated: list[_ValidatedSyncItem] = []

    for idx, item in enumerate(args.items):
        node = nodes_by_id.get(item.node_id)
        if node is None:
            raise NotFoundError(f"画布节点不存在：{item.node_id}")
        if node.ref_type is not None:
            raise BadRequestError(f"引用节点（{node.id[:8]}）不支持入库同步")

        if item.dest_type in ("look", "scene", "prop"):
            if node.type != "image":
                raise BadRequestError(f"节点（{node.id[:8]}）不是图片节点，无法存回造型/场景/道具")
            if item.dest_type == "look":
                target_row = (
                    await db.execute(
                        select(DramaLook.name, DramaCharacter.name)
                        .join(DramaCharacter, DramaCharacter.id == DramaLook.character_id)
                        .where(DramaLook.id == item.dest_id, DramaCharacter.series_id == series.id)
                    )
                ).one_or_none()
                if target_row is None:
                    raise NotFoundError(f"目标造型 #{item.dest_id} 不存在或不属于当前短剧")
                target_label = f"造型 · {target_row[1]}·{target_row[0]}"
            elif item.dest_type == "scene":
                scene_row = await db.scalar(
                    select(DramaScene).where(DramaScene.id == item.dest_id, DramaScene.series_id == series.id)
                )
                if scene_row is None:
                    raise NotFoundError(f"目标场景 #{item.dest_id} 不存在或不属于当前短剧")
                target_label = f"场景 · {scene_row.location}" + (
                    f" ({scene_row.time_of_day})" if scene_row.time_of_day else ""
                )
            else:
                prop_row = await db.scalar(
                    select(DramaProp).where(DramaProp.id == item.dest_id, DramaProp.series_id == series.id)
                )
                if prop_row is None:
                    raise NotFoundError(f"目标道具 #{item.dest_id} 不存在或不属于当前短剧")
                target_label = f"道具 · {prop_row.name}"

            res_id = item.result_id if item.result_id is not None else node.current_result_id
            if res_id is None:
                raise BadRequestError(f"图片节点（{node.id[:8]}）尚无可供存回的已完成结果")
            res_row = await db.get(DramaCanvasResult, res_id, populate_existing=True)
            if res_row is None or res_row.node_id != node.id:
                raise NotFoundError("画布结果不存在")
            if res_row.status != "ready" or res_row.kind != "image" or not res_row.media_object_id:
                raise BadRequestError(f"图片节点（{node.id[:8]}）只能存回已完成的图片结果")
            await videos.require_object(db, series.project_id, res_row.media_object_id, "image")
            asset_added[(item.dest_type, item.dest_id)] += 1
            prompt = (
                res_row.params["prompt"]
                if isinstance(res_row.params, dict) and isinstance(res_row.params.get("prompt"), str)
                else ""
            )
            validated.append(
                _ValidatedSyncItem(
                    index=idx,
                    kind="image",
                    node_id=node.id,
                    dest_type=item.dest_type,
                    dest_id=item.dest_id,
                    target_label=target_label,
                    result_id=res_row.id,
                    source_media_id=res_row.media_object_id,
                    result_source=res_row.source,
                    prompt=prompt,
                    select=True if item.select is None else bool(item.select),
                )
            )
            continue

        if item.dest_type == "shot":
            if node.type != "video":
                raise BadRequestError(f"节点（{node.id[:8]}）不是视频节点，无法存回分镜")
            shot_ep = (
                await db.execute(
                    select(DramaShot, DramaEpisode)
                    .join(DramaEpisode, DramaEpisode.id == DramaShot.episode_id)
                    .where(DramaShot.id == item.dest_id, DramaEpisode.series_id == series.id)
                )
            ).one_or_none()
            if shot_ep is None:
                raise NotFoundError(f"目标分镜 #{item.dest_id} 不存在或不属于当前短剧")
            shot, ep = shot_ep[0], shot_ep[1]
            if ep.id in replaced_episode_ids:
                raise BadRequestError("同批次不能同时覆盖整集分镜并向该集旧分镜存回视频")
            res_id = item.result_id if item.result_id is not None else node.current_result_id
            if res_id is None:
                raise BadRequestError(f"视频节点（{node.id[:8]}）尚无可供存回的已完成结果")
            res_row = await db.get(DramaCanvasResult, res_id, populate_existing=True)
            if res_row is None or res_row.node_id != node.id:
                raise NotFoundError("画布结果不存在")
            if res_row.status != "ready" or res_row.kind != "video" or not res_row.media_object_id:
                raise BadRequestError(f"视频节点（{node.id[:8]}）只能存回已完成的视频结果")
            if not res_row.duration_ms or res_row.duration_ms <= 0:
                raise BadRequestError(f"视频节点（{node.id[:8]}）缺少有效时长，无法存回分镜")
            await videos.require_object(db, series.project_id, res_row.media_object_id, "video")
            if res_row.poster_object_id:
                await videos.require_object(db, series.project_id, res_row.poster_object_id, "image")
            shot_added[item.dest_id] += 1
            prompt = (
                res_row.params.get("prompt", "")
                if isinstance(res_row.params, dict) and isinstance(res_row.params.get("prompt"), str)
                else ""
            )
            validated.append(
                _ValidatedSyncItem(
                    index=idx,
                    kind="video",
                    node_id=node.id,
                    dest_type="shot",
                    dest_id=item.dest_id,
                    target_label=f"第 {ep.number} 集 · {shot.title or f'分镜 #{shot.id}'}",
                    result_id=res_row.id,
                    source_media_id=res_row.media_object_id,
                    source_poster_id=res_row.poster_object_id,
                    duration_ms=int(res_row.duration_ms),
                    result_source=res_row.source,
                    prompt=prompt,
                    select=False if item.select is None else bool(item.select),
                )
            )
            continue

        # episode_shots
        if node.type != "script":
            raise BadRequestError(f"节点（{node.id[:8]}）不是脚本节点，无法批量写入剧集分镜")
        ep = await db.get(DramaEpisode, item.dest_id, populate_existing=True)
        if ep is None or ep.series_id != series.id:
            raise NotFoundError(f"目标剧集 #{item.dest_id} 不存在或不属于当前短剧")
        shots_payload = await canvas_storyboard.load_script_shots(db, node)
        if not shots_payload:
            raise BadRequestError(f"脚本节点（{node.id[:8]}）尚无结构化分镜可供写入")
        existing_shots = list(
            await db.scalars(
                select(DramaShot).where(DramaShot.episode_id == ep.id).order_by(DramaShot.position, DramaShot.id)
            )
        )
        total = len(shots_payload) + (len(existing_shots) if item.episode_mode == "append" else 0)
        if total > max(limits.max_shots_per_episode, len(existing_shots)):
            raise BadRequestError(f"每集最多 {limits.max_shots_per_episode} 条分镜")
        if check_lifecycle and item.episode_mode == "replace" and existing_shots:
            await media_lifecycle.require_idle(
                db, series.project_id, episode_ids=[ep.id], shot_ids=[s.id for s in existing_shots]
            )
        validated.append(
            _ValidatedSyncItem(
                index=idx,
                kind="episode_shots",
                node_id=node.id,
                dest_type="episode_shots",
                dest_id=ep.id,
                target_label=f"第 {ep.number} 集 · {ep.title}",
                result_id=node.current_result_id,
                episode_mode=item.episode_mode,
                episode_revision=ep.revision,
                existing_shot_count=len(existing_shots),
                new_shot_count=len(shots_payload),
            )
        )

    asset_counts: dict[tuple[str, int], int] = {}
    for (owner_type, owner_id), added in asset_added.items():
        existing = int(
            await db.scalar(
                select(func.count())
                .select_from(DramaAssetImage)
                .where(DramaAssetImage.owner_type == owner_type, DramaAssetImage.owner_id == owner_id)
            )
            or 0
        )
        if existing + added > limits.max_images_per_asset:
            raise ConflictError(
                f"每个素材最多保留 {limits.max_images_per_asset} 张图片，请先删除旧图",
                extra={"code": "image_history_full"},
            )
        asset_counts[(owner_type, owner_id)] = existing

    shot_counts: dict[int, int] = {}
    for shot_id, added in shot_added.items():
        existing = int(
            await db.scalar(
                select(func.count()).select_from(DramaShotVideo).where(DramaShotVideo.shot_id == shot_id)
            )
            or 0
        )
        if existing + added > limits.max_videos_per_shot:
            raise ConflictError(
                f"每条分镜最多保留 {limits.max_videos_per_shot} 个视频版本，请先删除旧版本",
                extra={"code": "video_history_full"},
            )
        shot_counts[shot_id] = existing

    return _ValidatedSyncPlan(
        series=series,
        canvas=canvas,
        owner_user_id=owner_user_id,
        items=validated,
        asset_counts=asset_counts,
        shot_counts=shot_counts,
    )


async def prepare_sync_assets_media(
    sessionmaker,
    *,
    change_key: str,
    project_id: int,
    user_id: int,
    raw_arguments: dict[str, Any],
) -> PreparedSyncAssetsMedia | None:
    """在业务根锁外执行两阶段无锁媒体暂存拷贝（pending），失败时立即回收已暂存项。"""
    del user_id  # 写权限已在确认服务入口及锁内双端核验，这里按项目归属安全拷贝
    try:
        args = CanvasSyncAssetsArgs.model_validate(raw_arguments)
    except ValidationError:
        return None

    async with sessionmaker() as db:
        try:
            plan = await _validate_sync_plan(db, project_id=project_id, args=args, check_lifecycle=False)
        except AppError:
            # 业务校验失败（如节点/目标已删、配额不足、插件停用）交由锁内 tool.preview 精准记录失败或 preview_changed
            return None
        owner_id = plan.owner_user_id
        if not plan.has_media_items:
            return PreparedSyncAssetsMedia(
                change_key=change_key,
                project_id=project_id,
                owner_id=owner_id,
                items_by_index={},
                all_root_ids=(),
                expected_rows=0,
            )

        staged_by_index: dict[int, StagedSyncMediaItem] = {}
        staged_root_ids: list[str] = []
        total_rows = 0
        try:
            for item in plan.items:
                if item.kind == "image":
                    assert item.source_media_id is not None and item.result_id is not None
                    src_img = await videos.require_object(db, project_id, item.source_media_id, "image")
                    copied_img, rows_cnt = await media_service.copy_staged(
                        db,
                        src_img,
                        owner_id=owner_id,
                        scope="project",
                        project_id=project_id,
                        plugin_id="drama",
                    )
                    copied_img_id = copied_img.id
                    staged_root_ids.append(copied_img_id)
                    total_rows += rows_cnt
                    staged_by_index[item.index] = StagedSyncMediaItem(
                        item_index=item.index,
                        node_id=item.node_id,
                        result_id=item.result_id,
                        dest_type=item.dest_type,
                        dest_id=item.dest_id,
                        source_media_id=item.source_media_id,
                        staged_media_id=copied_img_id,
                    )
                elif item.kind == "video":
                    assert item.source_media_id is not None and item.result_id is not None
                    src_vid = await videos.require_object(db, project_id, item.source_media_id, "video")
                    copied_vid, vid_rows = await media_service.copy_staged(
                        db,
                        src_vid,
                        owner_id=owner_id,
                        scope="project",
                        project_id=project_id,
                        plugin_id="drama",
                    )
                    # copy_staged 后续可能 rollback 结束只读事务并使先前 ORM 实例过期，必须立即提取标量 ID。
                    copied_vid_id = copied_vid.id
                    staged_root_ids.append(copied_vid_id)
                    total_rows += vid_rows
                    staged_poster_id: str | None = None
                    if item.source_poster_id:
                        src_poster = await videos.require_object(db, project_id, item.source_poster_id, "image")
                        copied_poster, poster_rows = await media_service.copy_staged(
                            db,
                            src_poster,
                            owner_id=owner_id,
                            scope="project",
                            project_id=project_id,
                            plugin_id="drama",
                        )
                        staged_poster_id = copied_poster.id
                        staged_root_ids.append(staged_poster_id)
                        total_rows += poster_rows
                    staged_by_index[item.index] = StagedSyncMediaItem(
                        item_index=item.index,
                        node_id=item.node_id,
                        result_id=item.result_id,
                        dest_type=item.dest_type,
                        dest_id=item.dest_id,
                        source_media_id=item.source_media_id,
                        staged_media_id=copied_vid_id,
                        source_poster_id=item.source_poster_id,
                        staged_poster_id=staged_poster_id,
                    )
        except BaseException:
            await db.rollback()
            if staged_root_ids:
                await drain(
                    media_service.discard_staged(
                        sessionmaker,
                        staged_root_ids,
                        owner_id=owner_id,
                        project_id=project_id,
                    )
                )
            raise

        return PreparedSyncAssetsMedia(
            change_key=change_key,
            project_id=project_id,
            owner_id=owner_id,
            items_by_index=staged_by_index,
            all_root_ids=tuple(staged_root_ids),
            expected_rows=total_rows,
        )


async def _preview_sync_assets(ctx: ToolCtx, args: CanvasSyncAssetsArgs) -> dict[str, Any]:
    await project_access.require_project(ctx.db, ctx.user_id, ctx.project_id, "content.edit", grant_identity=ctx.grant)
    plan = await _validate_sync_plan(ctx.db, project_id=ctx.project_id, args=args, check_lifecycle=True)
    diff: list[dict[str, Any]] = []
    warnings: list[str] = []
    item_guards: list[dict[str, Any]] = []
    has_select = False
    for item in plan.items:
        if item.kind == "image":
            if item.select:
                has_select = True
            diff.append(
                {
                    "field": f"sync.{item.index}.{item.dest_type}.{item.dest_id}",
                    "label": f"图片入库 → {item.target_label}",
                    "before": f"已有 {plan.asset_counts[(item.dest_type, item.dest_id)]} 张",
                    "after": f"节点 {item.node_id[:8]}（{'设为当前主图' if item.select else '加入历史'}）",
                }
            )
            item_guards.append(
                {
                    "index": item.index,
                    "node_id": item.node_id,
                    "result_id": item.result_id,
                    "media_object_id": item.source_media_id,
                    "dest_type": item.dest_type,
                    "dest_id": item.dest_id,
                    "existing_count": plan.asset_counts[(item.dest_type, item.dest_id)],
                }
            )
        elif item.kind == "video":
            if item.select:
                has_select = True
            diff.append(
                {
                    "field": f"sync.{item.index}.shot.{item.dest_id}",
                    "label": f"视频入库 → {item.target_label}",
                    "before": f"已有 {plan.shot_counts[item.dest_id]} 个版本",
                    "after": f"节点 {item.node_id[:8]}（{'设为当前选用视频' if item.select else '存为候选版本'}）",
                }
            )
            item_guards.append(
                {
                    "index": item.index,
                    "node_id": item.node_id,
                    "result_id": item.result_id,
                    "media_object_id": item.source_media_id,
                    "poster_object_id": item.source_poster_id,
                    "dest_type": "shot",
                    "dest_id": item.dest_id,
                    "existing_count": plan.shot_counts[item.dest_id],
                }
            )
        else:
            mode_label = "覆盖替换原有分镜" if item.episode_mode == "replace" else "追加至现有分镜"
            if item.episode_mode == "replace" and item.existing_shot_count > 0:
                warnings.append(
                    f"{item.target_label}将采用覆盖模式，替换原有的 {item.existing_shot_count} 条分镜并回收旧分镜视频"
                )
            diff.append(
                {
                    "field": f"sync.{item.index}.episode.{item.dest_id}",
                    "label": f"脚本分镜入库 → {item.target_label}",
                    "before": f"现有 {item.existing_shot_count} 条分镜",
                    "after": f"{mode_label}（写入 {item.new_shot_count} 条）",
                }
            )
            item_guards.append(
                {
                    "index": item.index,
                    "node_id": item.node_id,
                    "result_id": item.result_id,
                    "dest_type": "episode_shots",
                    "dest_id": item.dest_id,
                    "episode_revision": item.episode_revision,
                    "existing_shot_count": item.existing_shot_count,
                    "new_shot_count": item.new_shot_count,
                }
            )
    if has_select:
        warnings.append("标记为立即选用的素材或分镜将替换原当前选用版本（旧版本仍保留在历史中）")

    return {
        "title": "批量将画布生成结果存回短剧资产库与分镜表",
        "target": f"画布「{plan.canvas.name}」→ 短剧「{plan.series.title}」(共 {len(plan.items)} 项)",
        "diff": diff,
        "warnings": warnings,
        "guards": [
            {
                "table": "drama_canvases",
                "pk": {"id": plan.canvas.id},
                "revision": plan.canvas.revision,
                "items": item_guards,
            }
        ],
    }


async def _op_sync_assets(ctx: ToolCtx, args: CanvasSyncAssetsArgs) -> dict[str, Any]:
    await project_access.require_project(ctx.db, ctx.user_id, ctx.project_id, "content.edit", grant_identity=ctx.grant)
    plan = await _validate_sync_plan(ctx.db, project_id=ctx.project_id, args=args, check_lifecycle=True)

    staged_map: dict[int, StagedSyncMediaItem] = {}
    if plan.has_media_items:
        prepared = ctx.prepared_media
        if not isinstance(prepared, PreparedSyncAssetsMedia):
            raise ConflictError("暂存媒体凭据缺失，请刷新后重新确认")
        if prepared.project_id != plan.series.project_id or prepared.owner_id != plan.owner_user_id:
            raise ConflictError("暂存媒体归属不匹配，请刷新后重新确认")
        expected_media_indices = {item.index for item in plan.items if item.kind in ("image", "video")}
        if set(prepared.items_by_index.keys()) != expected_media_indices:
            raise ConflictError("暂存媒体清单与当前批次不一致，请刷新后重新确认")
        for item in plan.items:
            if item.kind not in ("image", "video"):
                continue
            staged = prepared.items_by_index.get(item.index)
            if (
                staged is None
                or staged.node_id != item.node_id
                or staged.result_id != item.result_id
                or staged.dest_type != item.dest_type
                or staged.dest_id != item.dest_id
                or staged.source_media_id != item.source_media_id
                or staged.source_poster_id != item.source_poster_id
            ):
                raise ConflictError("画布节点源结果已变化，请刷新后重新确认")
            staged_map[item.index] = staged
        await media_service.promote_staged(
            ctx.db,
            prepared.all_root_ids,
            owner_id=plan.owner_user_id,
            project_id=plan.series.project_id,
            expected_rows=prepared.expected_rows,
        )

    synced_items: list[dict[str, Any]] = []
    for item in plan.items:
        if item.kind == "image":
            staged = staged_map[item.index]
            asset_image = await canvas_media.attach_promoted_asset_image(
                ctx.db,
                series_id=plan.series.id,
                target_type=item.dest_type,
                target_id=item.dest_id,
                media_object_id=staged.staged_media_id,
                source=item.result_source,
                prompt=item.prompt,
                select=item.select,
            )
            synced_items.append(
                {
                    "node_id": item.node_id,
                    "dest_type": item.dest_type,
                    "dest_id": item.dest_id,
                    "asset_image_id": asset_image.id,
                    "media_object_id": staged.staged_media_id,
                    "is_selected": item.select,
                }
            )
        elif item.kind == "video":
            staged = staged_map[item.index]
            assert item.result_id is not None and item.duration_ms is not None
            version = await canvas_media.attach_promoted_shot_video(
                ctx.db,
                shot_id=item.dest_id,
                canvas_id=plan.canvas.id,
                node_id=item.node_id,
                result_id=item.result_id,
                media_object_id=staged.staged_media_id,
                poster_object_id=staged.staged_poster_id,
                duration_ms=item.duration_ms,
                prompt=item.prompt,
                select=item.select,
            )
            synced_items.append(
                {
                    "node_id": item.node_id,
                    "dest_type": "shot",
                    "dest_id": item.dest_id,
                    "shot_video_id": version.id,
                    "media_object_id": staged.staged_media_id,
                    "poster_object_id": staged.staged_poster_id,
                    "is_selected": item.select,
                }
            )
        else:
            out = await canvas_writeback.writeback_episode_shots(
                ctx.db,
                ctx.user_id,
                plan.canvas.id,
                item.node_id,
                CanvasWritebackEpisodeShotsRequest(episode_id=item.dest_id, mode=item.episode_mode),
            )
            synced_items.append(
                {
                    "node_id": item.node_id,
                    "dest_type": "episode_shots",
                    "dest_id": out.episode_id,
                    "episode_mode": item.episode_mode,
                    "created_shot_ids": out.created_shot_ids,
                    "total_shots": out.total_shots,
                }
            )

    return {
        "ok": True,
        "action": "sync_assets",
        "canvas_id": plan.canvas.id,
        "synced_count": len(synced_items),
        "items": synced_items,
    }


# ---------------- 11. drama_canvas_design_stage3d (small) ----------------


class CanvasDesignStage3DArgs(EmptyArgs):
    canvas_id: int = Field(gt=0)
    node_id: UUIDStr = Field(description="目标 3D 导演台节点 UUID（必须为 stage3d 类型）")
    mode: Literal["replace", "patch"] = Field(
        default="patch",
        description="replace=整场重建初始舞台；patch=按显式索引增量增删改并保留未删对象动画轨道",
    )
    scene: canvas_stage3d_anim.AgentStage3DSceneSpec | None = Field(
        default=None,
        description="仅 mode='replace'：整场定制舞台规格（人数/站位/朝向/同剧角色绑定/道具清单/机位景别与角度）",
    )
    patch: canvas_stage3d_anim.AgentStage3DPatchSpec | None = Field(
        default=None,
        description="仅 mode='patch'：显式 actor_ops / prop_ops / camera_ops 增删改操作清单",
    )
    choreography: canvas_stage3d_anim.AgentStage3DChoreography | None = Field(
        default=None,
        description="可选：结构化动作节拍与运镜编舞，由后端确定性编译器展开为 16 关节关键帧时间轴",
    )
    clear_animation: bool = Field(default=False, description="可选：清空当前舞台上的关键帧动画回到静态舞台")
    summary_note: str = Field(default="", max_length=120, description="可选：本次 3D 搭景/编舞的简短中文说明")

    @model_validator(mode="after")
    def _validate_mode_payload(self):
        if self.mode == "replace" and self.patch is not None:
            raise ValueError("mode='replace' 时请使用 scene 参数，不要同时传 patch")
        if self.mode == "patch" and self.scene is not None:
            raise ValueError("mode='patch' 时请使用 patch 参数（或切换 mode='replace'）")
        if self.scene is None and self.patch is None and self.choreography is None and not self.clear_animation:
            raise ValueError("scene、patch、choreography 与 clear_animation 至少须提供一项")
        return self


async def _prepare_design_stage3d(
    ctx: ToolCtx, args: CanvasDesignStage3DArgs
) -> tuple[DramaSeries, DramaCanvas, DramaCanvasNode, dict[str, Any]]:
    series, canvas = await _require_project_canvas(ctx, args.canvas_id)
    node = await ctx.db.scalar(
        select(DramaCanvasNode).where(
            DramaCanvasNode.canvas_id == canvas.id,
            DramaCanvasNode.id == args.node_id,
        )
    )
    if node is None:
        raise NotFoundError(f"节点不存在：{args.node_id}")
    if node.type != "stage3d" or node.ref_type is not None:
        raise BadRequestError("目标节点不是 3D 导演台（stage3d）节点")
    existing_stage = (node.settings or {}).get("stage3d") if isinstance(node.settings, dict) else None
    try:
        compiled = canvas_stage3d_anim.compile_stage3d_design(
            existing_stage,
            mode=args.mode,
            scene=args.scene,
            patch=args.patch,
            choreography=args.choreography,
            clear_animation=args.clear_animation,
        )
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc
    return series, canvas, node, compiled


def _stage3d_brief_line(stage3d: dict[str, Any]) -> str:
    actors = stage3d.get("actors") or []
    props = stage3d.get("props") or []
    cams = stage3d.get("cameras") or []
    anim = stage3d.get("animation") if isinstance(stage3d.get("animation"), dict) else None
    parts = [f"{len(actors)} 名角色", f"{len(props)} 件道具", f"{len(cams)} 个机位"]
    if anim is not None:
        parts.append(f"{anim.get('duration_ms', 0) / 1000.0:.1f}s @ {anim.get('fps', 24)}fps 动画")
    else:
        parts.append("静态舞台")
    return " · ".join(parts)


async def _preview_design_stage3d(ctx: ToolCtx, args: CanvasDesignStage3DArgs) -> dict[str, Any]:
    _, canvas, node, compiled = await _prepare_design_stage3d(ctx, args)
    orig_revision = canvas.revision
    before_summary = canvas_stage3d.summarize_stage3d_for_agent(node.settings, None)
    op = {"op": "update_node", "id": node.id, "settings": {"stage3d": compiled}}
    await canvas_svc.apply_ops(ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=orig_revision, ops=[op]))
    after_summary = canvas_stage3d.summarize_stage3d_for_agent({"stage3d": compiled}, None)
    note = args.summary_note.strip()
    return {
        "title": f"定制 3D 导演台场景：{note}" if note else "定制 3D 导演台场景与关键帧动画",
        "target": f"画布「{canvas.name}」· 3D 导演台 ({node.id[:8]})",
        "diff": [
            {
                "field": f"node.{node.id}.stage3d",
                "label": f"3D 导演台 ({node.id[:8]})",
                "before": before_summary,
                "after": after_summary,
            }
        ],
        "warnings": [],
        "guards": [{"table": "drama_canvases", "pk": {"id": canvas.id}, "revision": orig_revision}],
        "stage3d_draft": compiled,
        "stage3d_summary_line": _stage3d_brief_line(compiled),
    }


async def _op_design_stage3d(ctx: ToolCtx, args: CanvasDesignStage3DArgs) -> dict[str, Any]:
    _, canvas, node, compiled = await _prepare_design_stage3d(ctx, args)
    op = {"op": "update_node", "id": node.id, "settings": {"stage3d": compiled}}
    detail = await canvas_svc.apply_ops(
        ctx.db, ctx.user_id, canvas.id, CanvasOpsRequest(revision=canvas.revision, ops=[op])
    )
    return {
        "ok": True,
        "action": "design_stage3d",
        "canvas_id": detail.id,
        "node_id": node.id,
        "revision": detail.revision,
        "summary_line": _stage3d_brief_line(compiled),
        "summary": canvas_stage3d.summarize_stage3d_for_agent({"stage3d": compiled}, None),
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
        description=(
            "读取指定短剧画布的分组、节点（含时长、拆镜数与 3D 导演台角色/道具/机位/动画摘要）、连线、"
            "时间线摘要及剧内已有角色/造型/场景/道具/分镜/剧集 ID；"
            "支持 view=summary|nodes|sources|timeline 与分页（只读）。"
        ),
        schema=CanvasGetArgs,
        kind="read",
        operation=_op_get_canvas,
        extra_id_keys=frozenset({"canvas_id"}),
    ),
    Tool(
        name="drama_canvas_build_graph",
        description=(
            "在短剧画布中批量新建分组、节点（text/script/image/audio/video/note/stage3d 或资产引用）和角色连线，"
            "自动按拓扑排布防重叠坐标；stage3d 支持通过 stage3d_preset、stage3d_scene_spec（定制人数/站位/道具/机位）"
            "与 stage3d_choreography（动作节拍编舞）初始化；"
            "text/script 连下游与普通 video 连下游对口型 video 用 role='default'，"
            "reference 用于 image/资产引用→script/image/video 或 stage3d→image/video，"
            "first_frame/last_frame 用于 image/stage3d→video，audio 仅用于 audio→video，"
            "motion_ref/style_ref 仅用于普通 video→video（动作迁移/视频重绘），"
            "note 不可连线，stage3d 仅作为上游构图参考源不可连入（需用户确认）。"
        ),
        schema=CanvasBuildGraphArgs,
        kind="small",
        operation=_op_build_graph,
        preview_operation=_preview_build_graph,
        extra_id_keys=frozenset({"canvas_id", "ref_id", "drama_character_id"}),
    ),
    Tool(
        name="drama_canvas_update_nodes",
        description=(
            "批量更新短剧画布已有节点的提示词文本、便签正文/标题/底色、"
            "参数设置（含 stage3d 预设、定制舞台、显式 patch 与动作节拍编舞）、"
            "归属分组或连线角色（首帧/尾帧/参考/音轨）（需用户确认）。"
        ),
        schema=CanvasUpdateNodesArgs,
        kind="small",
        operation=_op_update_nodes,
        preview_operation=_preview_update_nodes,
        extra_id_keys=frozenset(
            {"canvas_id", "node_id", "group_id", "from_node_id", "to_node_id", "drama_character_id"}
        ),
    ),
    Tool(
        name="drama_canvas_design_stage3d",
        description=(
            "专为指定 3D 导演台节点（stage3d）搭建或增量修改定制 3D 舞台与关键帧打斗动画："
            "支持 mode='replace' 按自然语言定制人数/站位/朝向/同剧角色（drama_character_id）/道具清单/机位景别，"
            "或 mode='patch' 按 0-based 索引增删改角色/道具/机位并保留既有动画轨道，"
            "配合 choreography 动作节拍由后端确定性编译为 16 关节关键帧与运镜时间轴；"
            "编排近身剑斗交锋时请使用显式 x/z 控制交锋瞬间双人间距在 1.8~2.1m"
            "（左方 z=-0.07、右方 z=+0.07 微错位便于双剑交叉），"
            "并避免防守方 guard_retreat 后撤幅度过大导致隔空挥剑（需用户确认）。"
        ),
        schema=CanvasDesignStage3DArgs,
        kind="small",
        operation=_op_design_stage3d,
        preview_operation=_preview_design_stage3d,
        extra_id_keys=frozenset({"canvas_id", "node_id", "drama_character_id"}),
    ),
    Tool(
        name="drama_canvas_apply_workflow",
        description=(
            "向短剧画布一键套用内置（含 3D 空间导演构图流 stage3d_director_shot 与 "
            "3D 动作首尾帧打斗流 stage3d_fight_anim_shot）"
            "或用户保存的工作流模板，支持按节点 key 覆写提示词（需用户确认）。"
        ),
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
        description=(
            "提议按上下游拓扑顺序依次启动指定节点或整组节点的后台生成任务；"
            "整组自动跳过便签、stage3d 节点及 3D 派生参考快照/预演视频，显式指定它们会拒绝（需用户确认）。"
        ),
        schema=CanvasRunNodesArgs,
        kind="task",
        operation=_op_run_nodes,
        preview_operation=_preview_run_nodes,
        extra_id_keys=frozenset({"canvas_id", "node_ids", "group_id"}),
    ),
    Tool(
        name="drama_canvas_set_timeline",
        description=(
            "编排短剧画布底部多轨时间线（视频剪辑/转场、音频配音与配乐、字幕），支持自动按拓扑收集就绪视频、"
            "自动挂接音频与上游台词字幕，确认后立即写入时间线；若后续需要导出成片，"
            "请先等待本提案确认完成后再提议 drama_canvas_export（需用户确认）。"
        ),
        schema=CanvasSetTimelineArgs,
        kind="small",
        operation=_op_set_timeline,
        preview_operation=_preview_set_timeline,
        extra_id_keys=frozenset({"canvas_id", "node_id"}),
    ),
    Tool(
        name="drama_canvas_export",
        description=(
            "使用画布已保存时间线（或显式片段）启动本地 FFmpeg 后台成片 MP4 导出任务（不消耗 AI 额度）。"
            "若画布时间线尚为空，请先提议并等待用户确认 drama_canvas_set_timeline，再在续跑中调用本工具（需用户确认）。"
        ),
        schema=CanvasExportToolArgs,
        kind="task",
        operation=_op_export,
        preview_operation=_preview_export,
        extra_id_keys=frozenset({"canvas_id", "node_id"}),
    ),
    Tool(
        name="drama_canvas_sync_assets",
        description=(
            "将画布中已完成的图片、视频或脚本分镜批量存回同剧已有的角色造型/场景/道具/分镜或剧集分镜表（不自动新建目标，需用户确认）。"
        ),
        schema=CanvasSyncAssetsArgs,
        kind="small",
        operation=_op_sync_assets,
        preview_operation=_preview_sync_assets,
        extra_id_keys=frozenset({"canvas_id", "node_id", "dest_id", "result_id"}),
    ),
)

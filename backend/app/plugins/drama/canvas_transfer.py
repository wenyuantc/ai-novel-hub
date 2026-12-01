"""短剧无限创作画布的作品备份规则：三张结构表 + 文本结果导出，引用重映射与导入图校验。"""

from collections import Counter
from copy import deepcopy
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError
from app.plugins.drama import canvas_models as cm
from app.plugins.drama import models as m
from app.plugins.drama.canvas_schemas import CanvasTimelineIn, CanvasViewport, validate_node_settings
from app.plugins.drama.services.canvas import (
    MAX_CANVASES_PER_SERIES,
    MAX_GROUPS_PER_CANVAS,
    MAX_NODES_PER_CANVAS,
    MAX_RESULTS_PER_NODE,
    validate_connection,
)
from app.services.project_transfer import remap
from app.services.project_transfer.rules import TableRule

_REF_TABLES = {
    "look": "drama_looks",
    "scene": "drama_scenes",
    "prop": "drama_props",
    "shot": "drama_shots",
}


def _series(pid: int):
    return select(m.DramaSeries.id).where(m.DramaSeries.project_id == pid)


def _canvases(pid: int):
    return select(cm.DramaCanvas.id).where(cm.DramaCanvas.series_id.in_(_series(pid)))


def _nodes(pid: int):
    return select(cm.DramaCanvasNode.id).where(cm.DramaCanvasNode.canvas_id.in_(_canvases(pid)))


def remap_node_settings(value: Any, _ctx: remap.RemapContext) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    # 个人模型配置 ID 属于原实例，导入后移除。
    return {k: v for k, v in value.items() if k != "ai_config_id"}


def remap_result_params(value: Any, ctx: remap.RemapContext) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    node_map = ctx.maps.get("drama_canvas_nodes", {})
    cleaned: dict[str, Any] = {}
    for key in ("prompt", "upstream_texts", "instruction", "shots", "input_fingerprint"):
        if key in value:
            cleaned[key] = value[key]
    if isinstance(value.get("text_node_ids"), list):
        cleaned["text_node_ids"] = [node_map[nid] for nid in value["text_node_ids"] if nid in node_map]
    return cleaned


def remap_node_row(values: dict[str, Any], ctx: remap.RemapContext) -> dict[str, Any]:
    ref_type = values.get("ref_type")
    ref_id = values.get("ref_id")
    if ref_type in _REF_TABLES and isinstance(ref_id, int):
        target_map = ctx.maps.get(_REF_TABLES[ref_type], {})
        # 来源在导出前已被删除（不在目标映射表内）时置为 0，读取时稳定显示「来源已删除」。
        values = {**values, "ref_id": target_map.get(ref_id, 0)}
    return values


def remap_canvas_timeline(value: Any, ctx: remap.RemapContext) -> dict[str, Any]:
    if not isinstance(value, dict) or not value:
        return {}
    mapped = deepcopy(value)
    node_map = ctx.maps.get("drama_canvas_nodes", {})
    for track in ("clips", "audio_tracks"):
        if track in mapped:
            mapped[track] = [
                {**item, "node_id": node_map[item["node_id"]]}
                for item in mapped[track]
                if item["node_id"] in node_map
            ]
    return mapped


CANVAS_TRANSFER_RULES = (
    TableRule(
        "drama_canvases",
        cm.DramaCanvas,
        lambda pid: cm.DramaCanvas.series_id.in_(_series(pid)),
        fk={"series_id": "drama_series"},
        json_refs={"timeline": remap_canvas_timeline},
        json_plain=("viewport",),
    ),
    TableRule(
        "drama_canvas_groups",
        cm.DramaCanvasGroup,
        lambda pid: cm.DramaCanvasGroup.canvas_id.in_(_canvases(pid)),
        fk={"canvas_id": "drama_canvases"},
    ),
    TableRule(
        "drama_canvas_nodes",
        cm.DramaCanvasNode,
        lambda pid: cm.DramaCanvasNode.canvas_id.in_(_canvases(pid)),
        fk={"canvas_id": "drama_canvases", "group_id": "drama_canvas_groups"},
        exclude=("current_result_id",),
        json_refs={"settings": remap_node_settings},
        row_remap=remap_node_row,
    ),
    TableRule(
        "drama_canvas_edges",
        cm.DramaCanvasEdge,
        lambda pid: cm.DramaCanvasEdge.canvas_id.in_(_canvases(pid)),
        fk={
            "canvas_id": "drama_canvases",
            "source_id": "drama_canvas_nodes",
            "target_id": "drama_canvas_nodes",
        },
    ),
    TableRule(
        "drama_canvas_results",
        cm.DramaCanvasResult,
        lambda pid: (
            cm.DramaCanvasResult.node_id.in_(_nodes(pid))
            & cm.DramaCanvasResult.kind.in_(("text", "script"))
            & (cm.DramaCanvasResult.status == "ready")
        ),
        fk={"node_id": "drama_canvas_nodes"},
        exclude=("media_object_id", "poster_object_id", "duration_ms", "job_id", "task_id"),
        json_refs={"params": remap_result_params},
    ),
)


async def canvas_backup_state(db: AsyncSession, pid: int) -> tuple:
    return tuple(
        await db.execute(
            select(cm.DramaCanvas.id, cm.DramaCanvas.revision)
            .where(cm.DramaCanvas.series_id.in_(_series(pid)))
            .order_by(cm.DramaCanvas.id)
        )
    )


async def canvas_has_media_results(db: AsyncSession, pid: int) -> bool:
    exists_q = select(cm.DramaCanvasResult.id).where(
        cm.DramaCanvasResult.node_id.in_(_nodes(pid)),
        cm.DramaCanvasResult.kind.in_(("image", "video", "audio")),
    )
    if await db.scalar(select(exists_q.exists())):
        return True
    export_q = select(cm.DramaCanvasExport.id).where(cm.DramaCanvasExport.canvas_id.in_(_canvases(pid)))
    return bool(await db.scalar(select(export_q.exists())))


@dataclass
class _BackupNode:
    type: str
    ref_type: str | None


def validate_canvas_backup(tables: dict[str, list[dict[str, Any]]]) -> None:
    for rule in CANVAS_TRANSFER_RULES:
        if rule.table not in tables:
            raise BadRequestError(f"备份缺少短剧画布表 {rule.table}")

    canvases = tables["drama_canvases"]
    groups = tables["drama_canvas_groups"]
    nodes = tables["drama_canvas_nodes"]
    edges = tables["drama_canvas_edges"]
    results = tables["drama_canvas_results"]

    # 画布上限与基础字段
    canvas_series: dict[int, int] = {}
    per_series = Counter()
    for row in canvases:
        if not str(row.get("name") or "").strip():
            raise BadRequestError("短剧画布名称不能为空")
        if row.get("revision", 0) < 0:
            raise BadRequestError("短剧画布修订号不能为负")
        try:
            CanvasViewport.model_validate(row.get("viewport") or {})
        except Exception as exc:  # noqa: BLE001
            raise BadRequestError("短剧画布视角参数不合法") from exc
        sid = row["series_id"]
        per_series[sid] += 1
        if per_series[sid] > MAX_CANVASES_PER_SERIES:
            raise BadRequestError(f"单部短剧的画布数量超过上限 {MAX_CANVASES_PER_SERIES}")
        canvas_series[row["id"]] = sid

    # 预先建立各来源表 ID -> 所属 series_id 映射，用于阻止跨剧伪造引用
    episodes = {r["id"]: r["series_id"] for r in tables["drama_episodes"]}
    characters = {r["id"]: r["series_id"] for r in tables["drama_characters"]}
    source_series: dict[str, dict[int, int]] = {
        "look": {r["id"]: characters[r["character_id"]] for r in tables["drama_looks"]},
        "scene": {r["id"]: r["series_id"] for r in tables["drama_scenes"]},
        "prop": {r["id"]: r["series_id"] for r in tables["drama_props"]},
        "shot": {r["id"]: episodes[r["episode_id"]] for r in tables["drama_shots"]},
    }

    group_canvas: dict[str, int] = {}
    groups_per_canvas = Counter()
    for row in groups:
        gid = row["id"]
        try:
            parsed = UUID(gid)
            if str(parsed) != gid.lower():
                raise ValueError
        except (TypeError, ValueError) as exc:
            raise BadRequestError("短剧画布分组 ID 必须为合法 UUID") from exc
        cid = row["canvas_id"]
        groups_per_canvas[cid] += 1
        if groups_per_canvas[cid] > MAX_GROUPS_PER_CANVAS:
            raise BadRequestError(f"单块画布分组数超过上限 {MAX_GROUPS_PER_CANVAS}")
        title = str(row.get("title") or "").strip()
        if not title or len(title) > 100:
            raise BadRequestError("短剧画布分组名称不能为空且不能超过 100 字")
        if row.get("color", "default") not in cm.CANVAS_GROUP_COLORS:
            raise BadRequestError("短剧画布分组颜色取值不合法")
        width, height = row.get("width"), row.get("height")
        if width is None or height is None or width <= 0 or height <= 0:
            raise BadRequestError("短剧画布分组尺寸必须为正数")
        group_canvas[gid] = cid

    node_canvas: dict[str, int] = {}
    nodes_by_canvas: dict[int, dict[str, _BackupNode]] = {}
    per_canvas = Counter()
    for row in nodes:
        nid = row["id"]
        try:
            parsed = UUID(nid)
            if str(parsed) != nid.lower():
                raise ValueError
        except (TypeError, ValueError) as exc:
            raise BadRequestError("短剧画布节点 ID 必须为合法 UUID") from exc
        cid = row["canvas_id"]
        per_canvas[cid] += 1
        if per_canvas[cid] > MAX_NODES_PER_CANVAS:
            raise BadRequestError(f"单块画布节点数超过上限 {MAX_NODES_PER_CANVAS}")
        gid = row.get("group_id")
        if gid is not None and group_canvas.get(gid) != cid:
            raise BadRequestError("短剧画布节点的分组归属跨画布或引用了不存在的分组")
        ntype = row.get("type")
        if ntype not in cm.CANVAS_NODE_TYPES:
            raise BadRequestError("短剧画布节点类型不合法")
        width, height = row.get("width"), row.get("height")
        if (width is not None and width <= 0) or (height is not None and height <= 0):
            raise BadRequestError("短剧画布节点尺寸必须为正数")
        ref_type, ref_id = row.get("ref_type"), row.get("ref_id")
        if (ref_type is None) != (ref_id is None):
            raise BadRequestError("短剧画布引用节点的 ref_type 与 ref_id 必须同时存在或为空")
        if ref_type is not None:
            if ref_type not in cm.CANVAS_REF_TYPES or ref_id < 0:
                raise BadRequestError("短剧画布引用节点来源不合法")
            expected_type = "video" if ref_type == "shot" else "image"
            if ntype != expected_type:
                raise BadRequestError("短剧画布引用节点类型与来源不匹配")
            if ref_id > 0 and ref_id in source_series[ref_type]:
                if source_series[ref_type][ref_id] != canvas_series[cid]:
                    raise BadRequestError("短剧画布节点引用了其他短剧的素材")
        else:
            raw_settings = row.get("settings") or {}
            cleaned = {k: v for k, v in raw_settings.items() if k != "ai_config_id"}
            try:
                validate_node_settings(ntype, cleaned)
            except Exception as exc:  # noqa: BLE001
                raise BadRequestError("短剧画布节点参数不合法") from exc
        node_canvas[nid] = cid
        nodes_by_canvas.setdefault(cid, {})[nid] = _BackupNode(ntype, ref_type)

    # 时间线节点引用需在所有节点归属确定后校验。
    for row in canvases:
        raw_timeline = row.get("timeline")
        if raw_timeline is None or raw_timeline == {}:
            continue
        try:
            timeline = CanvasTimelineIn.model_validate(raw_timeline)
        except Exception as exc:  # noqa: BLE001
            raise BadRequestError("短剧画布时间线参数不合法") from exc
        for item in (*timeline.clips, *timeline.audio_tracks):
            if node_canvas.get(item.node_id) != row["id"]:
                raise BadRequestError("短剧画布时间线跨画布或引用了不存在的节点")

    # 连线校验（同画布、禁自连、禁重边、类型与角色规则、禁环）
    edges_by_canvas: dict[int, set[tuple[str, str]]] = {}
    edge_roles_by_canvas: dict[int, dict[tuple[str, str], str]] = {}
    for row in edges:
        cid, src, dst = row["canvas_id"], row["source_id"], row["target_id"]
        role = row.get("role") or "default"
        if role not in cm.CANVAS_EDGE_ROLES:
            raise BadRequestError("短剧画布连线角色不合法")
        if node_canvas.get(src) != cid or node_canvas.get(dst) != cid:
            raise BadRequestError("短剧画布连线跨画布或引用了不存在的节点")
        canvas_edges = edges_by_canvas.setdefault(cid, set())
        canvas_roles = edge_roles_by_canvas.setdefault(cid, {})
        err = validate_connection(
            nodes_by_canvas.get(cid, {}), canvas_edges, src, dst, role=role, edge_roles=canvas_roles
        )
        if err is not None:
            raise BadRequestError(f"短剧画布连线非法：{err}")
        canvas_edges.add((src, dst))
        canvas_roles[(src, dst)] = role

    # 结果表只允许文本/脚本就绪结果，每节点最多 MAX_RESULTS_PER_NODE 条
    per_node_results = Counter()
    for row in results:
        nid = row["node_id"]
        cid = node_canvas.get(nid)
        node_info = nodes_by_canvas.get(cid, {}).get(nid) if cid is not None else None
        if node_info is None or node_info.type not in ("text", "script") or node_info.ref_type is not None:
            raise BadRequestError("短剧画布备份仅支持普通文本或脚本节点的结果")
        if (
            row.get("kind") != node_info.type
            or row.get("status") != "ready"
            or row.get("source", "generated") != "generated"
        ):
            raise BadRequestError("短剧画布备份结果仅包含已完成的文本或脚本生成结果")
        per_node_results[nid] += 1
        if per_node_results[nid] > MAX_RESULTS_PER_NODE:
            raise BadRequestError(f"短剧画布单节点结果数量超过上限 {MAX_RESULTS_PER_NODE}")

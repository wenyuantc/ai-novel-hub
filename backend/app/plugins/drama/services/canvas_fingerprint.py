"""画布节点输入指纹与 DAG 过期（Stale）传递计算（纯函数）。"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any

from app.plugins.drama.services import canvas_stage3d, canvas_stage3d_anim

_STALE_RELEVANT_SETTINGS = (
    "aspect_ratio",
    "duration_seconds",
    "resolution",
    "shot_count",
    "audio_mode",
    "voice",
    "speed",
    "emotion",
    "instrumental",
    "style_tags",
    "prompt_influence",
    "loop",
    "generate_audio",
    "camera_control",
    "motion_strength",
    "video_quality_mode",
    "negative_prompt",
    "character_orientation",
    "subject_binding",
    "motion_brush",
    "lighting",
)


def canonical_json(value: Any) -> str:
    """递归键排序序列化，用于嵌套参数（如 lighting）的稳定比对与指纹计算。"""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def compute_edit_lighting_fingerprint(
    source_object_id: str | None,
    lighting: dict[str, Any] | None,
    *,
    include_source: bool,
) -> str:
    """计算重打光结果的依赖指纹（new_version 仅依赖布光参数，派生节点同时依赖源图 UUID）。"""
    payload: dict[str, Any] = {"kind": "edit_lighting", "lighting": lighting or None}
    if include_source:
        payload["source_object_id"] = source_object_id or ""
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()[:24]


def compute_character_sheet_fingerprint(source_object_id: str | None) -> str:
    """计算角色三视图/设定表结果的依赖指纹。"""
    payload = {"kind": "edit_character_sheet", "source_object_id": source_object_id or ""}
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()[:24]


def normalize_lip_sync_options_for_fingerprint(raw: dict[str, Any] | None) -> dict[str, Any]:
    """规范化对口型纯参数，保证默认值省略与显式传入生成一致指纹。"""
    if not isinstance(raw, dict):
        return {"sync_mode": "cut_off"}
    normalized: dict[str, Any] = {"sync_mode": raw.get("sync_mode") or "cut_off"}
    face_box = raw.get("face_box")
    if isinstance(face_box, dict):
        normalized["face_box"] = {
            k: round(float(face_box[k]), 6) for k in ("x", "y", "w", "h") if k in face_box
        }
    if raw.get("start_ms") is not None:
        normalized["start_ms"] = int(raw["start_ms"])
    if raw.get("end_ms") is not None:
        normalized["end_ms"] = int(raw["end_ms"])
    return normalized


def compute_lip_sync_fingerprint(
    source_video_object_id: str | None,
    source_audio_object_id: str | None,
    lip_sync_options: dict[str, Any] | None,
) -> str:
    """计算对口型结果的依赖指纹（源视频、目标音频与规范化对口型参数）。"""
    payload = {
        "kind": "lip_sync",
        "source_video_object_id": source_video_object_id or "",
        "source_audio_object_id": source_audio_object_id or "",
        "lip_sync": normalize_lip_sync_options_for_fingerprint(lip_sync_options),
    }
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()[:24]


@dataclass(frozen=True)
class FingerprintUpstream:
    node_id: str
    edge_role: str
    out_kind: str
    ref_deleted: bool = False
    text: str = ""
    media_object_id: str | None = None
    spatial_prompt: str = ""


def compute_input_fingerprint(
    node_type: str,
    node_text: str,
    node_settings: dict[str, Any] | None,
    upstreams: list[FingerprintUpstream],
) -> str:
    """对节点自身指令、关键生成参数与上游有效内容计算稳定指纹（不随画布坐标微调失效）。"""
    settings = node_settings if isinstance(node_settings, dict) else {}
    relevant_settings = {
        k: settings[k]
        for k in _STALE_RELEVANT_SETTINGS
        if k in settings and settings[k] is not None
    }
    ordered_upstreams = sorted(
        (item for item in upstreams if item.out_kind != "note"),
        key=lambda item: (item.edge_role, item.node_id),
    )
    payload = {
        "type": node_type,
        "text": (node_text or "").strip(),
        "settings": relevant_settings,
        "upstreams": [
            {
                "id": item.node_id,
                "role": item.edge_role,
                "kind": item.out_kind,
                "ref_deleted": item.ref_deleted,
                "text": (item.text or "").strip(),
                "media": item.media_object_id or "",
                "spatial_prompt": (item.spatial_prompt or "").strip(),
            }
            for item in ordered_upstreams
        ],
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def _effective_output(
    node: Any, cur_result: Any, ref: Any, parent_stage3d: Any = None
) -> tuple[str, bool, str, str | None, str]:
    """返回 (out_kind, ref_deleted, effective_text, media_object_id, spatial_prompt)。"""
    if node.ref_type is not None:
        out_kind = "text" if node.ref_type == "shot" else "image"
        if ref is None or ref.deleted:
            return out_kind, True, "", None, ""
        return out_kind, False, ref.prompt or "", ref.media_object_id, ""

    if node.type in ("text", "script"):
        cur_text = cur_result.text if (cur_result is not None and cur_result.status == "ready") else ""
        effective_text = cur_text if (cur_text or "").strip() else (node.text or "")
        return node.type, False, effective_text, None, ""

    if node.type in ("image", "stage3d", "audio", "video"):
        media_id = (
            cur_result.media_object_id
            if (cur_result is not None and cur_result.status == "ready" and cur_result.media_object_id)
            else None
        )
        out_kind = "image" if node.type == "stage3d" else node.type
        spatial_prompt = (
            canvas_stage3d.resolve_upstream_spatial_prompt(node, cur_result, parent_stage3d)
            if (media_id and node.type in ("image", "stage3d"))
            else ""
        )
        return out_kind, False, "", media_id, spatial_prompt

    return node.type, False, "", None, ""


def compute_canvas_stale_map(
    nodes: list[Any],
    edges: list[Any],
    current_results_by_id: dict[int, Any],
    refs_by_node_id: dict[str, Any],
) -> dict[str, tuple[bool, str]]:
    """按 DAG 拓扑序计算每个节点的 (is_stale, stale_reason)。"""
    nodes_by_id = {n.id: n for n in nodes}
    incoming: dict[str, list[tuple[str, str]]] = defaultdict(list)
    outgoing: dict[str, list[str]] = defaultdict(list)
    indegree: dict[str, int] = {n.id: 0 for n in nodes}

    for edge in edges:
        if (
            edge.source_id in nodes_by_id
            and edge.target_id in nodes_by_id
            and nodes_by_id[edge.source_id].type != "note"
            and nodes_by_id[edge.target_id].type != "note"
        ):
            role = getattr(edge, "role", "default") or "default"
            incoming[edge.target_id].append((edge.source_id, role))
            outgoing[edge.source_id].append(edge.target_id)
            indegree[edge.target_id] += 1

    def _parent_stage3d_of(node: Any, cur: Any) -> Any:
        if node.type not in ("image", "video") or cur is None or cur.source != "rendered":
            return None
        params = cur.params if isinstance(cur.params, dict) else {}
        from_id = params.get("from_node_id")
        for src_id, _ in incoming.get(node.id, ()):
            src_node = nodes_by_id.get(src_id)
            if src_node is not None and src_node.type == "stage3d":
                if from_id is None or from_id == src_id:
                    return src_node
        return None

    outputs: dict[str, tuple[str, bool, str, str | None, str]] = {}
    for n in nodes:
        cur = current_results_by_id.get(n.current_result_id) if n.current_result_id is not None else None
        outputs[n.id] = _effective_output(n, cur, refs_by_node_id.get(n.id), _parent_stage3d_of(n, cur))

    queue = deque(nid for nid, deg in indegree.items() if deg == 0)
    topo: list[str] = []
    while queue:
        nid = queue.popleft()
        topo.append(nid)
        for dst in outgoing.get(nid, ()):
            indegree[dst] -= 1
            if indegree[dst] == 0:
                queue.append(dst)
    # 兜底补充任何未入队节点
    if len(topo) < len(nodes):
        seen = set(topo)
        topo.extend(n.id for n in nodes if n.id not in seen)

    stale_map: dict[str, tuple[bool, str]] = {}
    for nid in topo:
        node = nodes_by_id[nid]
        if node.type == "note" or node.ref_type is not None:
            stale_map[nid] = (False, "")
            continue
        cur = current_results_by_id.get(node.current_result_id) if node.current_result_id is not None else None
        if cur is None or cur.status != "ready":
            stale_map[nid] = (False, "")
            continue

        params = cur.params if isinstance(cur.params, dict) else {}
        incoming_edges = incoming.get(nid, ())
        any_upstream_stale = any(stale_map.get(src_id, (False, ""))[0] for src_id, _ in incoming_edges)

        if cur.source == "rendered":
            cam_id = params.get("camera_id")
            channel = params.get("channel") or "clay"
            stored_scene_fp = params.get("scene_fingerprint")
            raw_time_ms = params.get("time_ms")
            time_ms = raw_time_ms if (isinstance(raw_time_ms, int) and not isinstance(raw_time_ms, bool)) else None
            if node.type == "stage3d":
                if isinstance(cam_id, str) and isinstance(stored_scene_fp, str):
                    cur_fp = canvas_stage3d_anim.compute_stage3d_frame_fingerprint(
                        (node.settings or {}).get("stage3d"), cam_id, channel, time_ms
                    )
                    if cur_fp is None or cur_fp != stored_scene_fp:
                        stale_map[nid] = (True, "3D 舞台布景或当前机位已变更，建议重新渲染")
                        continue
                stale_map[nid] = (False, "")
                continue
            if node.type == "image":
                # 派生机位参考图按 (camera_id, channel, time_ms) 独立判过期，不误继承无关机位/时刻
                parent_stage3d = _parent_stage3d_of(node, cur)
                if parent_stage3d is not None and isinstance(cam_id, str) and isinstance(stored_scene_fp, str):
                    cur_fp = canvas_stage3d_anim.compute_stage3d_frame_fingerprint(
                        (parent_stage3d.settings or {}).get("stage3d"), cam_id, channel, time_ms
                    )
                    if cur_fp is None or cur_fp != stored_scene_fp:
                        stale_map[nid] = (True, "上游 3D 舞台该机位或采样时刻已变更，建议重新渲染")
                        continue
                stale_map[nid] = (False, "")
                continue
            if node.type == "video":
                # 派生 3D 动画预演视频仅按自身 (camera_id, channel, fps) 独立判过期
                parent_stage3d = _parent_stage3d_of(node, cur)
                stored_anim_fp = params.get("animation_fingerprint")
                raw_fps = params.get("fps")
                fps = raw_fps if (isinstance(raw_fps, int) and not isinstance(raw_fps, bool)) else None
                if parent_stage3d is not None and isinstance(cam_id, str) and isinstance(stored_anim_fp, str):
                    cur_fp = canvas_stage3d_anim.compute_stage3d_animation_fingerprint(
                        (parent_stage3d.settings or {}).get("stage3d"), cam_id, channel, fps
                    )
                    if cur_fp is None or cur_fp != stored_anim_fp:
                        stale_map[nid] = (True, "上游 3D 舞台动画或该机位运镜已变更，建议重新导出预演视频")
                        continue
                stale_map[nid] = (False, "")
                continue

        if cur.source == "edited":
            fp_kind = params.get("fingerprint_kind")
            from_node_id = params.get("from_node_id")
            from_object_id = params.get("from_object_id")
            incoming_ids = {src_id for src_id, _ in incoming_edges}
            if fp_kind == "edit_lighting":
                cur_lighting = (node.settings or {}).get("lighting")
                if canonical_json(params.get("lighting")) != canonical_json(cur_lighting):
                    stale_map[nid] = (True, "电影布光参数已变更，建议重新打光")
                    continue
                if isinstance(from_node_id, str) and from_node_id != nid and from_node_id in incoming_ids:
                    _, ref_deleted, _, media_id, _ = outputs[from_node_id]
                    if ref_deleted or media_id != from_object_id:
                        stale_map[nid] = (True, "上游参考图已变更，建议重新打光")
                        continue
                if any_upstream_stale:
                    stale_map[nid] = (True, "上游链路存在过期节点，建议按序重跑")
                    continue
            elif fp_kind == "edit_character_sheet":
                if isinstance(from_node_id, str) and from_node_id != nid and from_node_id in incoming_ids:
                    _, ref_deleted, _, media_id, _ = outputs[from_node_id]
                    used_fallback = bool(params.get("used_default_look_fallback"))
                    if used_fallback:
                        media_changed = media_id is not None and media_id != from_object_id
                    else:
                        media_changed = media_id != from_object_id
                    if ref_deleted or media_changed:
                        stale_map[nid] = (True, "角色参考造型图已更新，建议重新生成设定表")
                        continue
                if any_upstream_stale:
                    stale_map[nid] = (True, "上游链路存在过期节点，建议按序重跑")
                    continue
            elif fp_kind == "lip_sync":
                ls_mode = params.get("lip_sync_mode") or (
                    "downstream"
                    if isinstance(params.get("source_video_node_id"), str) and params.get("source_video_node_id") != nid
                    else "in_place"
                )
                frozen_video_nid = params.get("source_video_node_id")
                frozen_video_oid = params.get("source_video_object_id")
                frozen_audio_nid = params.get("source_audio_node_id")
                frozen_audio_oid = params.get("source_audio_object_id")

                # 1. 校验当前实际音频入边（改接、断开或配音重生成均立即标脏）
                audio_in = [src_id for src_id, _ in incoming_edges if outputs[src_id][0] == "audio"]
                if not audio_in or audio_in[0] != frozen_audio_nid:
                    stale_map[nid] = (True, "上游配音连线已变更或断开，建议重新对口型")
                    continue
                _, audio_deleted, _, cur_audio_oid, _ = outputs[audio_in[0]]
                if audio_deleted or cur_audio_oid != frozen_audio_oid:
                    stale_map[nid] = (True, "上游配音已更新，建议重新对口型")
                    continue

                # 2. 下游 DAG 模式同时校验当前实际源视频入边（含分镜引用派生）
                if ls_mode == "downstream":
                    if params.get("from_ref_type") == "shot":
                        if not isinstance(frozen_video_nid, str) or frozen_video_nid not in incoming_ids:
                            stale_map[nid] = (True, "上游源分镜连线已变更或断开，建议重新对口型")
                            continue
                        _, vid_deleted, _, cur_video_oid, _ = outputs[frozen_video_nid]
                        if vid_deleted or cur_video_oid != frozen_video_oid:
                            stale_map[nid] = (True, "上游源分镜视频已更新，建议重新对口型")
                            continue
                    else:
                        video_in = [
                            src_id
                            for src_id, role in incoming_edges
                            if outputs[src_id][0] == "video" and (role or "default") == "default"
                        ]
                        if not video_in or video_in[0] != frozen_video_nid:
                            stale_map[nid] = (True, "上游源视频连线已变更或断开，建议重新对口型")
                            continue
                        _, vid_deleted, _, cur_video_oid, _ = outputs[video_in[0]]
                        if vid_deleted or cur_video_oid != frozen_video_oid:
                            stale_map[nid] = (True, "上游源视频已更新，建议重新对口型")
                            continue

                # 3. 校验节点对口型参数是否变更
                cur_ls = normalize_lip_sync_options_for_fingerprint((node.settings or {}).get("lip_sync"))
                frozen_ls = normalize_lip_sync_options_for_fingerprint(params.get("lip_sync"))
                if canonical_json(cur_ls) != canonical_json(frozen_ls):
                    stale_map[nid] = (True, "对口型参数已变更，建议重新对口型")
                    continue

                if any_upstream_stale:
                    stale_map[nid] = (True, "上游链路存在过期节点，建议按序重跑")
                    continue
            stale_map[nid] = (False, "")
            continue

        if cur.source != "generated":
            stale_map[nid] = (False, "")
            continue

        stored_fp = params.get("input_fingerprint")
        upstreams: list[FingerprintUpstream] = []
        for src_id, role in incoming_edges:
            out_kind, ref_deleted, eff_text, media_id, eff_spatial = outputs[src_id]
            upstreams.append(
                FingerprintUpstream(
                    node_id=src_id,
                    edge_role=role,
                    out_kind=out_kind,
                    ref_deleted=ref_deleted,
                    text=eff_text,
                    media_object_id=media_id,
                    spatial_prompt=eff_spatial,
                )
            )

        if isinstance(stored_fp, str) and stored_fp:
            current_fp = compute_input_fingerprint(node.type, node.text, node.settings, upstreams)
            if current_fp != stored_fp:
                stale_map[nid] = (True, "上游内容或节点参数已变更，建议重新生成")
                continue

        if any_upstream_stale:
            stale_map[nid] = (True, "上游链路存在过期节点，建议按序重跑")
            continue

        stale_map[nid] = (False, "")

    return stale_map

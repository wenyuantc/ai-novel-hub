"""画布时间线纯逻辑：严格全序拓扑收集、预计时长计算、宽松旧时间线摘要、自动音轨与上游台词字幕。"""

import math
import re
import unicodedata
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any, Literal

from app.core.errors import BadRequestError
from app.plugins.drama.canvas_schemas import (
    CanvasDetailOut,
    CanvasEdgeOut,
    CanvasNodeOut,
    TimelineAudioTrackIn,
    TimelineClipIn,
    TimelineSubtitleIn,
    resolve_audio_result_loop,
    resolve_audio_result_mode,
)

MAX_CLIPS = 200
MAX_AUDIO_TRACKS = 50
MAX_SUBTITLES = 500
MAX_TIME_MS = 3_600_000
ROW_BAND_PX = 80.0

_SPEAKER_RE = re.compile(r"^([^\W\d_][\w ·・_-]{0,11})[：:]\s*(\S[\s\S]*)$", re.UNICODE)
_SHOT_MARKER_RE = re.compile(r"【镜\s*(\d+)")


@dataclass(frozen=True, slots=True)
class ClipTimeRange:
    clip: TimelineClipIn
    index: int
    start_ms: int
    end_ms: int
    duration_ms: int
    source_start_ms: int
    source_end_ms: int
    transition_ms: int


@dataclass(frozen=True, slots=True)
class ExistingTimelineSummary:
    clip_count: int
    audio_track_count: int
    subtitle_count: int
    estimated_duration_ms: int | None
    invalid_clip_count: int
    invalid_audio_count: int
    clips: list[dict[str, Any]]
    audio_tracks: list[dict[str, Any]]
    subtitles: list[dict[str, Any]]


def resolve_video_media(node: CanvasNodeOut) -> tuple[str, int] | None:
    """解析就绪视频节点的 (media_object_id, duration_ms)；未就绪或缺时长返回 None。"""
    if node.type != "video":
        return None
    if node.ref_type == "shot":
        ref = node.reference
        if ref is not None and not ref.deleted and ref.media_object_id and ref.duration_ms and ref.duration_ms > 0:
            return ref.media_object_id, int(ref.duration_ms)
        return None
    cur = node.current_result
    if (
        cur is not None
        and cur.status == "ready"
        and cur.kind == "video"
        and cur.media_object_id
        and cur.duration_ms
        and cur.duration_ms > 0
    ):
        return cur.media_object_id, int(cur.duration_ms)
    return None


def resolve_audio_media(node: CanvasNodeOut) -> tuple[str, int] | None:
    """解析就绪音频节点的 (media_object_id, duration_ms)；未就绪返回 None。"""
    if node.type != "audio" or node.ref_type is not None:
        return None
    cur = node.current_result
    if cur is not None and cur.status == "ready" and cur.kind == "audio" and cur.media_object_id:
        dur = int(cur.duration_ms) if cur.duration_ms and cur.duration_ms > 0 else 0
        return cur.media_object_id, dur
    return None


def compute_topological_ranks(nodes: list[CanvasNodeOut], edges: list[CanvasEdgeOut]) -> dict[str, int]:
    """按画布 DAG 计算每个节点的最长前驱拓扑层级（与前端 collectReadyVideoClips 完全一致）。"""
    by_id = {n.id: n for n in nodes}
    indeg: dict[str, int] = {n.id: 0 for n in nodes}
    nexts: dict[str, list[str]] = {n.id: [] for n in nodes}
    for e in edges:
        if e.source_id in by_id and e.target_id in by_id:
            nexts[e.source_id].append(e.target_id)
            indeg[e.target_id] += 1
    rank: dict[str, int] = {}
    q: deque[str] = deque()
    for nid, deg in indeg.items():
        if deg == 0:
            rank[nid] = 0
            q.append(nid)
    while q:
        cur = q.popleft()
        cur_r = rank.get(cur, 0)
        for nxt in nexts[cur]:
            rank[nxt] = max(rank.get(nxt, 0), cur_r + 1)
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                q.append(nxt)
    return rank


def node_total_order_key(node: CanvasNodeOut, ranks: dict[str, int]) -> tuple[int, int, float, float, str]:
    """前后端共用的确定性严格全序键：(topo_rank, floor(y/80), x, y, id)，满足传递性与输入排列不变性。"""
    return (ranks.get(node.id, 0), math.floor(node.y / ROW_BAND_PX), node.x, node.y, node.id)


def collect_ready_video_clips(
    detail: CanvasDetailOut,
    *,
    default_transition: Literal["cut", "fade", "dissolve"] = "cut",
    default_transition_ms: int = 400,
) -> list[TimelineClipIn]:
    """按严格全序拓扑收集画布处理链末端就绪视频节点（排除被下游就绪视频消费的中间源视频），生成确定性 clip ID。"""
    ready_videos = [n for n in detail.nodes if resolve_video_media(n) is not None]
    if not ready_videos:
        return []
    ready_ids = {n.id for n in ready_videos}
    # 末端优先：若某就绪视频节点有连向同画布另一就绪普通视频节点（如对口型下游产物）的出边，则自动收集时排除该中间源。
    ordinary_video_ready_ids = {n.id for n in ready_videos if n.type == "video" and n.ref_type is None}
    consumed_sources = {
        e.source_id
        for e in detail.edges
        if e.source_id in ready_ids and e.target_id in ordinary_video_ready_ids and e.source_id != e.target_id
    }
    terminal_videos = [n for n in ready_videos if n.id not in consumed_sources]
    if not terminal_videos:
        terminal_videos = ready_videos
    ranks = compute_topological_ranks(detail.nodes, detail.edges)
    ordered = sorted(terminal_videos, key=lambda n: node_total_order_key(n, ranks))[:MAX_CLIPS]
    clips: list[TimelineClipIn] = []
    for idx, node in enumerate(ordered):
        clips.append(
            TimelineClipIn(
                id=f"clip-{idx + 1}-{node.id[:8]}",
                node_id=node.id,
                trim_start_ms=0,
                trim_end_ms=None,
                mute=False,
                transition="cut" if idx == 0 else default_transition,
                transition_ms=default_transition_ms,
            )
        )
    return clips


def compute_clip_time_ranges(
    clips: list[TimelineClipIn],
    nodes_by_id: dict[str, CanvasNodeOut],
    *,
    fps: int = 30,
) -> tuple[list[ClipTimeRange], int]:
    """严格校验新视频轨并计算各片段起止时间及预计总时长（对齐前端 subtitles.ts 与 ffmpeg.render_timeline）。"""
    if len(clips) > MAX_CLIPS:
        raise BadRequestError(f"时间线最多允许 {MAX_CLIPS} 段视频")
    if not clips:
        return [], 0
    use_xfade = len(clips) > 1 and any(
        clip.transition in ("fade", "dissolve") and clip.transition_ms > 0
        for clip in clips[1:]
    )
    accumulated = 0.0
    ranges: list[ClipTimeRange] = []
    for idx, clip in enumerate(clips):
        node = nodes_by_id.get(clip.node_id)
        if node is None:
            raise BadRequestError(f"第 {idx + 1} 段视频引用的画布节点不存在：{clip.node_id[:8]}")
        if node.type != "video":
            raise BadRequestError(f"第 {idx + 1} 段视频节点（{node.id[:8]}）不是视频类型")
        media = resolve_video_media(node)
        if media is None:
            raise BadRequestError(f"第 {idx + 1} 段视频节点（{node.id[:8]}）尚未就绪或缺少有效时长")
        _, raw_duration = media
        source_start = clip.trim_start_ms
        if source_start >= raw_duration - 50:
            source_start = max(0, raw_duration - 100)
        source_end = min(raw_duration, clip.trim_end_ms) if clip.trim_end_ms is not None else raw_duration
        trimmed = max(100, source_end - source_start)
        duration = max(trimmed, math.ceil(round(trimmed * fps / 1000) * 1000 / fps))
        transition = 0.0
        if use_xfade and idx > 0:
            requested = clip.transition_ms if clip.transition in ("fade", "dissolve") else 40
            transition = max(40.0, min(float(requested), accumulated * 0.4, duration * 0.4))
        start = max(0.0, accumulated - transition)
        accumulated = max(100.0, accumulated + duration - transition)
        ranges.append(
            ClipTimeRange(
                clip=clip,
                index=idx,
                start_ms=round(start),
                end_ms=round(accumulated),
                duration_ms=int(duration),
                source_start_ms=int(source_start),
                source_end_ms=min(raw_duration, int(source_start + trimmed)),
                transition_ms=round(transition),
            )
        )
    return ranges, round(accumulated)


def validate_audio_tracks(
    audio_tracks: list[TimelineAudioTrackIn],
    nodes_by_id: dict[str, CanvasNodeOut],
) -> None:
    """严格校验新音频轨引用的节点全部属于本画布且为就绪音频节点。"""
    if len(audio_tracks) > MAX_AUDIO_TRACKS:
        raise BadRequestError(f"时间线最多允许 {MAX_AUDIO_TRACKS} 条音频轨")
    for idx, track in enumerate(audio_tracks):
        node = nodes_by_id.get(track.node_id)
        if node is None:
            raise BadRequestError(f"第 {idx + 1} 条音频轨引用的画布节点不存在：{track.node_id[:8]}")
        if node.type != "audio" or node.ref_type is not None:
            raise BadRequestError(f"第 {idx + 1} 条音频轨节点（{node.id[:8]}）不是音频节点")
        if resolve_audio_media(node) is None:
            raise BadRequestError(f"第 {idx + 1} 条音频轨节点（{node.id[:8]}）尚未有就绪音频结果")


def summarize_existing_timeline(raw_timeline: Any, detail: CanvasDetailOut) -> ExistingTimelineSummary:
    """宽松解析已有画布时间线，即使包含已删除/未就绪旧片段也绝不抛错阻断修复。"""
    data = raw_timeline if isinstance(raw_timeline, dict) else {}
    raw_clips = data.get("clips") if isinstance(data.get("clips"), list) else []
    raw_audios = data.get("audio_tracks") if isinstance(data.get("audio_tracks"), list) else []
    raw_subs = data.get("subtitles") if isinstance(data.get("subtitles"), list) else []

    nodes_by_id = {n.id: n for n in detail.nodes}
    parsed_clips: list[TimelineClipIn] = []
    invalid_clips = 0
    for item in raw_clips:
        try:
            clip = TimelineClipIn.model_validate(item)
        except Exception:  # noqa: BLE001
            invalid_clips += 1
            continue
        node = nodes_by_id.get(clip.node_id)
        if node is None or resolve_video_media(node) is None:
            invalid_clips += 1
        else:
            parsed_clips.append(clip)

    invalid_audios = 0
    for item in raw_audios:
        try:
            track = TimelineAudioTrackIn.model_validate(item)
        except Exception:  # noqa: BLE001
            invalid_audios += 1
            continue
        node = nodes_by_id.get(track.node_id)
        if node is None or resolve_audio_media(node) is None:
            invalid_audios += 1

    estimated_ms: int | None
    if invalid_clips > 0:
        estimated_ms = None
    elif not parsed_clips:
        estimated_ms = 0
    else:
        try:
            _, estimated_ms = compute_clip_time_ranges(parsed_clips, nodes_by_id)
        except BadRequestError:
            estimated_ms = None

    return ExistingTimelineSummary(
        clip_count=len(raw_clips),
        audio_track_count=len(raw_audios),
        subtitle_count=len(raw_subs),
        estimated_duration_ms=estimated_ms,
        invalid_clip_count=invalid_clips,
        invalid_audio_count=invalid_audios,
        clips=[c for c in raw_clips if isinstance(c, dict)],
        audio_tracks=[a for a in raw_audios if isinstance(a, dict)],
        subtitles=[s for s in raw_subs if isinstance(s, dict)],
    )


def collect_connected_audio_tracks(
    clips: list[TimelineClipIn],
    ranges: list[ClipTimeRange],
    detail: CanvasDetailOut,
) -> tuple[list[TimelineAudioTrackIn], list[str]]:
    """按明确契约自动编排音轨：直连视频的音频按视频起点作为 voiceover，独立音频作为 bgm。"""
    nodes_by_id = {n.id: n for n in detail.nodes}
    ready_audios = {n.id: n for n in detail.nodes if resolve_audio_media(n) is not None}
    if not ready_audios:
        return [], []

    ranks = compute_topological_ranks(detail.nodes, detail.edges)
    audio_by_video: dict[str, list[CanvasNodeOut]] = defaultdict(list)
    linked_audio_ids: set[str] = set()
    for edge in detail.edges:
        if edge.source_id in ready_audios and edge.role in ("audio", "default"):
            target = nodes_by_id.get(edge.target_id)
            if target is not None and target.type == "video":
                audio_by_video[target.id].append(ready_audios[edge.source_id])
    for vid in audio_by_video:
        audio_by_video[vid].sort(key=lambda n: node_total_order_key(n, ranks))

    tracks: list[TimelineAudioTrackIn] = []
    warnings: list[str] = []
    trimmed_warned = False
    native_audio_warned = False
    truncated = False

    for item in ranges:
        vnode = nodes_by_id.get(item.clip.node_id)
        connected = audio_by_video.get(item.clip.node_id, [])
        if not connected:
            continue
        if item.clip.trim_start_ms > 0 and not trimmed_warned:
            warnings.append("音频轨不支持源音频裁剪，已裁剪视频的配音起点请按需微调偏移")
            trimmed_warned = True
        if (
            vnode is not None
            and bool((vnode.settings or {}).get("generate_audio"))
            and not item.clip.mute
            and not native_audio_warned
        ):
            warnings.append("部分视频片段开启了原生音轨，导出时将与外部音轨混音；如需替换原声可将对应视频静音")
            native_audio_warned = True
        for anode in connected:
            linked_audio_ids.add(anode.id)
            if len(tracks) >= MAX_AUDIO_TRACKS:
                truncated = True
                continue
            mode = resolve_audio_result_mode(anode.current_result)
            if mode == "bgm":
                track_type: Literal["voiceover", "bgm", "sfx"] = "bgm"
                volume, fade_in, fade_out, loop = 0.35, 500, 800, True
            elif mode == "sfx":
                track_type = "sfx"
                volume, fade_in, fade_out = 1.0, 0, 0
                loop = resolve_audio_result_loop(anode.current_result)
            else:
                track_type = "voiceover"
                volume, fade_in, fade_out, loop = 1.0, 0, 0, False
            tracks.append(
                TimelineAudioTrackIn(
                    id=f"aud-{len(tracks) + 1}-{anode.id[:8]}",
                    node_id=anode.id,
                    track_type=track_type,
                    offset_ms=min(MAX_TIME_MS, max(0, item.start_ms)),
                    volume=volume,
                    fade_in_ms=fade_in,
                    fade_out_ms=fade_out,
                    loop=loop,
                )
            )

    unconnected = sorted(
        (n for nid, n in ready_audios.items() if nid not in linked_audio_ids),
        key=lambda n: node_total_order_key(n, ranks),
    )
    for anode in unconnected:
        if len(tracks) >= MAX_AUDIO_TRACKS:
            truncated = True
            break
        mode = resolve_audio_result_mode(anode.current_result)
        if mode == "sfx":
            track_type = "sfx"
            volume, fade_in, fade_out = 1.0, 0, 0
            loop = resolve_audio_result_loop(anode.current_result)
        elif mode == "bgm":
            track_type = "bgm"
            volume, fade_in, fade_out, loop = 0.35, 500, 800, True
        else:
            track_type = "bgm"
            volume, fade_in, fade_out, loop = 0.5, 0, 0, False
        tracks.append(
            TimelineAudioTrackIn(
                id=f"aud-{len(tracks) + 1}-{anode.id[:8]}",
                node_id=anode.id,
                track_type=track_type,
                offset_ms=0,
                volume=volume,
                fade_in_ms=fade_in,
                fade_out_ms=fade_out,
                loop=loop,
            )
        )

    if truncated:
        warnings.append(f"音频轨数量超过上限 {MAX_AUDIO_TRACKS} 条，已自动截断")
    return tracks, warnings


def _clean_text(text: str) -> str:
    value = text.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")
    return "".join(c for c in value if c == "\n" or unicodedata.category(c) != "Cc").strip()


def _parse_dialogue(text: str) -> tuple[str, str] | None:
    normalized = _clean_text(text)
    if not normalized:
        return None
    match = _SPEAKER_RE.match(normalized)
    if not match or match.group(1).lower() in ("http", "https"):
        return normalized[:1000], ""
    return match.group(2).strip()[:1000], match.group(1).strip()[:64]


def _upstream_nodes(
    node_id: str,
    nodes_by_id: dict[str, CanvasNodeOut],
    edges: list[CanvasEdgeOut],
) -> list[CanvasNodeOut]:
    visited = {node_id}
    result: list[CanvasNodeOut] = []
    frontier = [node_id]
    while frontier:
        fset = set(frontier)
        nxt_nodes = [
            nodes_by_id[e.source_id]
            for e in edges
            if e.target_id in fset and e.source_id in nodes_by_id and e.source_id not in visited
        ]
        nxt_nodes.sort(key=lambda n: (n.y, n.x, n.id))
        frontier = []
        for n in nxt_nodes:
            if n.id in visited:
                continue
            visited.add(n.id)
            result.append(n)
            frontier.append(n.id)
    return result


def _script_shots(node: CanvasNodeOut) -> list[dict[str, Any]]:
    cur = node.current_result
    if node.type != "script" or cur is None or cur.status != "ready":
        return []
    raw = (cur.params or {}).get("shots")
    if not isinstance(raw, list):
        return []
    return [item for item in raw if isinstance(item, dict)]


def _script_dialogue(
    script: CanvasNodeOut,
    video: CanvasNodeOut,
    clip_index: int,
    upstream: list[CanvasNodeOut],
) -> tuple[tuple[str, str] | None, int] | None:
    shots = _script_shots(script)
    if not shots:
        return None
    prompts = [
        p.strip()
        for p in (
            video.text,
            (video.current_result.params or {}).get("prompt") if video.current_result else None,
        )
        if isinstance(p, str) and p.strip()
    ]

    def _vp(shot: dict[str, Any]) -> str:
        val = shot.get("video_prompt")
        return val.strip() if isinstance(val, str) else ""

    selected = next((s for s in shots if _vp(s) in prompts), None)
    rank = 3 if selected is not None else 0
    if selected is None:
        selected = next(
            (
                s
                for s in shots
                if len(_vp(s)) >= 8 and any(len(p) >= 8 and (p in _vp(s) or _vp(s) in p) for p in prompts)
            ),
            None,
        )
        if selected is not None:
            rank = 2

    shot_index: int | None = None
    for rel in (video, *upstream):
        panel = (rel.current_result.params or {}).get("panel_index") if rel.current_result else None
        if isinstance(panel, int) and not isinstance(panel, bool) and panel > 0:
            shot_index = panel
            break
        m = _SHOT_MARKER_RE.search(rel.text or "")
        if m:
            shot_index = int(m.group(1))
            break

    if selected is None and shot_index is not None:
        selected = next((s for s in shots if s.get("index") == shot_index), None)
        if selected is None and 1 <= shot_index <= len(shots):
            selected = shots[shot_index - 1]
        if selected is not None:
            rank = 1

    if selected is None and 0 <= clip_index < len(shots):
        selected = shots[clip_index]
    if selected is None:
        return None
    raw_dlg = selected.get("dialogue")
    return (_parse_dialogue(raw_dlg) if isinstance(raw_dlg, str) else None), rank


def _extract_upstream_dialogue_for_clip(
    clip: TimelineClipIn,
    clip_index: int,
    detail: CanvasDetailOut,
    nodes_by_id: dict[str, CanvasNodeOut],
) -> tuple[str, str] | None:
    video = nodes_by_id.get(clip.node_id)
    if video is None:
        return None
    incoming = {e.source_id for e in detail.edges if e.target_id == video.id}
    direct_audios = sorted(
        (n for n in detail.nodes if n.type == "audio" and n.id in incoming),
        key=lambda n: (n.y, n.x, n.id),
    )
    upstream = _upstream_nodes(video.id, nodes_by_id, detail.edges)
    for audio in direct_audios:
        if audio.current_result is not None:
            audio_mode = resolve_audio_result_mode(audio.current_result)
        else:
            audio_mode = (audio.settings or {}).get("audio_mode") or "tts"
        if audio_mode != "tts":
            continue
        prompt = (audio.current_result.params or {}).get("prompt") if audio.current_result else None
        own = _parse_dialogue(audio.text) or (_parse_dialogue(prompt) if isinstance(prompt, str) else None)
        if own is not None:
            return own
        for src in _upstream_nodes(audio.id, nodes_by_id, detail.edges):
            if src.type == "text":
                val = _parse_dialogue(src.text) or (
                    _parse_dialogue(src.current_result.text) if src.current_result and src.current_result.text else None
                )
                if val is not None:
                    return val
            elif src.type == "script":
                res = _script_dialogue(src, video, clip_index, upstream)
                if res is not None:
                    return res[0]

    upstream_ids = {n.id for n in upstream}
    scripts = [
        *(n for n in upstream if n.type == "script"),
        *sorted(
            (n for n in detail.nodes if n.type == "script" and n.id not in upstream_ids),
            key=lambda n: (n.y, n.x, n.id),
        ),
    ]
    matches = []
    for script in scripts:
        res = _script_dialogue(script, video, clip_index, upstream)
        if res is not None:
            matches.append(res)
    matches.sort(key=lambda item: item[1], reverse=True)
    return matches[0][0] if matches else None


def generate_subtitles_from_upstream(
    clips: list[TimelineClipIn],
    ranges: list[ClipTimeRange],
    detail: CanvasDetailOut,
) -> list[TimelineSubtitleIn]:
    """按上游音频台词优先、其次剧本拆镜 dialogue 生成不重叠字幕（确定性 ID）。"""
    nodes_by_id = {n.id: n for n in detail.nodes}
    subtitles: list[TimelineSubtitleIn] = []
    for idx, item in enumerate(ranges):
        content = _extract_upstream_dialogue_for_clip(item.clip, idx, detail, nodes_by_id)
        if content is None:
            continue
        text, speaker = content
        if not text:
            continue
        next_start = ranges[idx + 1].start_ms if idx + 1 < len(ranges) else item.end_ms
        end = min(item.end_ms, next_start)
        if end <= item.start_ms:
            continue
        subtitles.append(
            TimelineSubtitleIn(
                id=f"sub-{idx + 1}-{item.clip.id}"[:64],
                text=text,
                speaker=speaker,
                start_ms=item.start_ms,
                end_ms=end,
            )
        )
        if len(subtitles) >= MAX_SUBTITLES:
            break
    return subtitles

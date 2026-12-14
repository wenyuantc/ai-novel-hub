"""画布管理、批量操作执行、连线校验、结果查询与媒体清理。"""

from collections import defaultdict, deque
from typing import Any, Protocol

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.media.cleanup import mark_deleted
from app.models import Project, Task, User
from app.models.ai_external_jobs import AiExternalJob
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import (
    DramaCanvas,
    DramaCanvasComment,
    DramaCanvasEdge,
    DramaCanvasExport,
    DramaCanvasGroup,
    DramaCanvasNode,
    DramaCanvasResult,
)
from app.plugins.drama.canvas_schemas import (
    AUDIO_BGM_MAX_SECONDS,
    AUDIO_BGM_MIN_SECONDS,
    AUDIO_SFX_MAX_SECONDS,
    AUDIO_SFX_MIN_SECONDS,
    CanvasCreate,
    CanvasDetailOut,
    CanvasEdgeOut,
    CanvasGroupOut,
    CanvasNodeOut,
    CanvasOpsRequest,
    CanvasPatch,
    CanvasResultOut,
    CanvasSummaryOut,
    CanvasViewport,
    OpAddEdge,
    OpAddGroup,
    OpAddNode,
    OpDeleteEdge,
    OpDeleteGroup,
    OpDeleteNode,
    OpSetCurrentResult,
    OpSetTimeline,
    OpSetViewport,
    OpUpdateEdge,
    OpUpdateGroup,
    OpUpdateNode,
    validate_node_settings,
)
from app.plugins.drama.models import DramaCharacter, DramaSeries
from app.plugins.drama.services import canvas_refs
from app.plugins.drama.services.canvas_collab import (
    queue_canvas_changed,
    queue_ops_committed,
    sanitize_client_id,
)
from app.plugins.drama.services.canvas_fingerprint import compute_canvas_stale_map
from app.plugins.drama.services.episodes import check_revision, get_series
from app.plugins.drama.settings import DramaSettings, get_drama_settings

ACTIVE_RESULT_STATUSES = frozenset({"pending", "generating"})


def validate_duration_settings(
    node_type: str,
    settings: dict[str, Any],
    limits: DramaSettings,
    *,
    previous: dict[str, Any] | None = None,
) -> None:
    """按节点类型隔离时长业务范围校验：视频套分镜范围，音频套模式范围，时长未变保留历史配置。"""
    duration = settings.get("duration_seconds")
    if duration is None:
        return
    if node_type == "video":
        if previous is not None and duration == previous.get("duration_seconds"):
            return
        if type(duration) is not int or not (
            limits.shot_duration_min_seconds <= duration <= limits.shot_duration_max_seconds
        ):
            raise BadRequestError(
                f"分镜时长必须在 {limits.shot_duration_min_seconds} 到 {limits.shot_duration_max_seconds} 秒之间"
            )
        return
    if node_type == "audio":
        mode = settings.get("audio_mode") or "tts"
        if previous is not None and duration == previous.get("duration_seconds") and mode == (
            previous.get("audio_mode") or "tts"
        ):
            return
        if isinstance(duration, bool) or not isinstance(duration, (int, float)):
            raise BadRequestError("音频时长必须为有效数字")
        if mode == "tts":
            raise BadRequestError("配音（TTS）模式不支持设置目标时长")
        if mode == "bgm" and not (AUDIO_BGM_MIN_SECONDS <= float(duration) <= AUDIO_BGM_MAX_SECONDS):
            raise BadRequestError(
                f"背景配乐时长必须在 {AUDIO_BGM_MIN_SECONDS:g} 到 {AUDIO_BGM_MAX_SECONDS:g} 秒之间"
            )
        if mode == "sfx" and not (AUDIO_SFX_MIN_SECONDS <= float(duration) <= AUDIO_SFX_MAX_SECONDS):
            raise BadRequestError(
                f"环境音效时长必须在 {AUDIO_SFX_MIN_SECONDS:g} 到 {AUDIO_SFX_MAX_SECONDS:g} 秒之间"
            )


class _NodeLike(Protocol):
    type: str
    ref_type: str | None


def output_kind(node: _NodeLike) -> str:
    """分镜引用输出文本，3D 导演台输出构图参考图，其余节点输出与自身类型一致。"""
    if node.ref_type == "shot":
        return "text"
    if node.type == "stage3d":
        return "image"
    return node.type


def validate_edge_role(
    source: _NodeLike,
    target: _NodeLike,
    role: str,
    *,
    existing_roles_for_target: dict[tuple[str, str], str] | None = None,
    edge_key: tuple[str, str] | None = None,
) -> str | None:
    """校验连线角色与首尾帧唯一性约束；返回中文错误或 None。"""
    if source.type == "note" or target.type == "note":
        return "便签节点不支持连线"
    if target.type == "stage3d":
        return "3D 导演台节点仅作为上游构图参考源，不支持连入"
    src_kind = output_kind(source)
    if role in ("first_frame", "last_frame"):
        if src_kind != "image" or target.type != "video":
            return "首帧与尾帧角色仅支持图片节点连接到视频节点"
        if existing_roles_for_target:
            for key, existing_role in existing_roles_for_target.items():
                if key == edge_key:
                    continue
                if existing_role == role:
                    label = "首帧" if role == "first_frame" else "尾帧"
                    return f"该视频节点已连接{label}，请先更改或断开原有{label}连线"
    elif role == "reference":
        if src_kind != "image" or target.type not in ("script", "image", "video"):
            return "参考图角色仅支持图片节点连接到脚本、图片或视频节点"
    elif role == "audio":
        if src_kind != "audio" or target.type != "video":
            return "音轨角色仅支持音频节点连接到视频节点"
        if existing_roles_for_target:
            for key, existing_role in existing_roles_for_target.items():
                if key == edge_key:
                    continue
                if existing_role == "audio":
                    return "该视频节点已连接音轨，请先更改或断开原有音轨连线"
    elif role in ("motion_ref", "style_ref"):
        if src_kind != "video" or target.type != "video" or target.ref_type is not None:
            return "动作迁移与视频重绘角色仅支持普通视频节点连接到普通视频节点"
    elif role != "default":
        return "不支持的连线角色类型"
    return None


def validate_connection(
    nodes_by_id: dict[str, _NodeLike],
    edges: set[tuple[str, str]],
    source_id: str,
    target_id: str,
    *,
    role: str = "default",
    edge_roles: dict[tuple[str, str], str] | None = None,
) -> str | None:
    """纯函数连线规则校验；返回中文错误原因，None 表示允许。"""
    source = nodes_by_id.get(source_id)
    target = nodes_by_id.get(target_id)
    if source is None or target is None:
        return "连线的源节点或目标节点不存在"
    if source.type == "note" or target.type == "note":
        return "便签节点不支持连线"
    if target.type == "stage3d":
        return "3D 导演台节点仅作为上游构图参考源，不支持连入"
    if source_id == target_id:
        return "不能将节点连接到自身"
    if (source_id, target_id) in edges:
        return "这两个节点之间已存在连线"
    if target.ref_type is not None:
        return "引用节点只能作为上游参考，不能作为下游目标"
    src_kind = output_kind(source)
    if src_kind == "video":
        if target.type != "video":
            return "普通视频节点仅支持连接到下游视频节点（用于动作迁移、视频重绘或对口型），不能连入其他类型节点"
        if role not in ("default", "motion_ref", "style_ref"):
            return "视频到视频连线仅支持动作迁移（motion_ref）、视频重绘（style_ref）或对口型源视频（default）角色"
        for existing_src, existing_dst in edges:
            if existing_dst != target_id:
                continue
            existing_node = nodes_by_id.get(existing_src)
            if existing_node is not None and output_kind(existing_node) == "video":
                return "该视频节点已连接上游视频，请先断开原有上游视频连线"
    if src_kind == "image" and target.type in ("text", "audio"):
        return "图片节点不能连接到文本或音频节点"
    if source.type == "stage3d" and target.type == "script":
        return "3D 导演台节点仅支持连接到图片或视频节点"
    if src_kind == "audio" and target.type != "video":
        return "音频节点仅支持连接到视频节点"
    if src_kind == "audio" and target.type == "video":
        for existing_src, existing_dst in edges:
            if existing_dst != target_id:
                continue
            existing_node = nodes_by_id.get(existing_src)
            if existing_node is not None and output_kind(existing_node) == "audio":
                return "该视频节点已连接上游音频节点，请先断开原有音频连线"
    if src_kind not in ("text", "script", "image", "audio", "video") or target.type not in (
        "text",
        "script",
        "image",
        "video",
        "audio",
    ):
        return "不支持的节点连线组合"

    target_roles = (
        {k: r for k, r in edge_roles.items() if k[1] == target_id}
        if edge_roles is not None
        else None
    )
    role_err = validate_edge_role(source, target, role, existing_roles_for_target=target_roles)
    if role_err is not None:
        return role_err

    # 可达性搜索：若从 target 可到达 source，则新增 source -> target 会成环。
    adj: dict[str, list[str]] = defaultdict(list)
    for src, dst in edges:
        adj[src].append(dst)
    visited = {target_id}
    queue = deque([target_id])
    while queue:
        current = queue.popleft()
        for nxt in adj.get(current, ()):
            if nxt == source_id:
                return "连线不能形成循环"
            if nxt not in visited:
                visited.add(nxt)
                queue.append(nxt)
    return None


async def get_canvas(
    db: AsyncSession, actor: int, canvas_id: int, *, write: bool = False
) -> tuple[DramaSeries, DramaCanvas]:
    sid = await db.scalar(select(DramaCanvas.series_id).where(DramaCanvas.id == canvas_id))
    if sid is None:
        raise NotFoundError("画布不存在")
    series = await get_series(db, actor, sid, "content.edit" if write else "content.read")
    canvas = await db.get(DramaCanvas, canvas_id, populate_existing=True)
    if canvas is None or canvas.series_id != series.id:
        raise NotFoundError("画布不存在")
    return series, canvas


async def get_canvas_node(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, *, write: bool = False
) -> tuple[DramaSeries, DramaCanvas, DramaCanvasNode]:
    series, canvas = await get_canvas(db, actor, canvas_id, write=write)
    node = await db.get(DramaCanvasNode, node_id, populate_existing=True)
    if node is None or node.canvas_id != canvas.id:
        raise NotFoundError("画布节点不存在")
    return series, canvas, node


async def _active_node_task(
    db: AsyncSession,
    project_id: int,
    node_ids: list[str],
    *,
    kinds: tuple[str, ...] = (
        "drama.canvas",
        "drama.canvas_video_erase",
        "drama.canvas_video_enhance",
        "drama.canvas_lip_sync",
    ),
    include_edit_sources: bool = False,
) -> int | None:
    keys = [f"drama.canvas_node:{nid}" for nid in node_ids]
    clauses = [
        Task.resource_key.in_(keys),
        and_(
            Task.kind == "drama.canvas_video_erase",
            Task.input["request"]["node_id"].as_string().in_(node_ids),
        ),
        and_(
            Task.kind == "drama.canvas_video_enhance",
            or_(
                Task.input["source_node_id"].as_string().in_(node_ids),
                Task.input["target_node_id"].as_string().in_(node_ids),
            ),
        ),
        and_(
            Task.kind == "drama.canvas_lip_sync",
            or_(
                Task.input["source_video_node_id"].as_string().in_(node_ids),
                Task.input["source_audio_node_id"].as_string().in_(node_ids),
                Task.input["target_node_id"].as_string().in_(node_ids),
            ),
        ),
    ]
    if include_edit_sources:
        clauses.append(
            and_(
                Task.kind == "drama.canvas",
                or_(
                    Task.input["edit_spec"]["from_node_id"].as_string().in_(node_ids),
                    Task.input["edit_spec"]["source_media_node_id"].as_string().in_(node_ids),
                ),
            )
        )
    return await db.scalar(
        select(Task.id)
        .where(
            Task.project_id == project_id,
            Task.kind.in_(kinds),
            Task.status.in_(("queued", "running", "paused")),
            or_(*clauses),
        )
        .limit(1)
    )


async def require_nodes_idle(
    db: AsyncSession,
    project_id: int,
    node_ids: list[str],
    *,
    include_edit_sources: bool = False,
) -> None:
    if not node_ids:
        return
    active_result = await db.scalar(
        select(DramaCanvasResult.id)
        .where(
            DramaCanvasResult.node_id.in_(node_ids),
            DramaCanvasResult.status.in_(ACTIVE_RESULT_STATUSES),
        )
        .limit(1)
    )
    if active_result is not None:
        raise ConflictError("画布节点正在生成，请先取消任务后再删除", extra={"code": "canvas_node_busy"})
    active_task = await _active_node_task(
        db, project_id, node_ids, include_edit_sources=include_edit_sources
    )
    if active_task is not None:
        raise ConflictError(
            "画布节点正在生成或被精修任务引用，请先取消任务后再删除", extra={"code": "canvas_node_busy"}
        )


async def discard_result_media(db: AsyncSession, project_id: int, rows: list[DramaCanvasResult]) -> None:
    """调用方须持有作品写锁；核对归属后标记原件、海报与外部台账未关联结果删除。"""
    if not rows:
        return
    owner = select(Project.user_id).where(Project.id == project_id).scalar_subquery()
    roots: list[str] = []
    for row in rows:
        candidates: list[tuple[str | None, str, bool]] = []
        if row.media_object_id is not None:
            expected_kind = row.kind if row.kind in ("video", "audio") else "image"
            candidates.append((row.media_object_id, expected_kind, True))
        if row.poster_object_id is not None:
            candidates.append((row.poster_object_id, "image", True))
        if isinstance(row.params, dict) and row.params.get("poster_storage_id"):
            candidates.append((row.params["poster_storage_id"], "image", False))
        if row.job_id:
            job = await db.get(AiExternalJob, row.job_id)
            if job is not None and job.project_id == project_id and job.owner_ref == f"drama.canvas_result:{row.id}":
                candidates.append((job.result_object_id, "video", False))
        for identifier, kind, required in candidates:
            if not identifier:
                continue
            stored = await db.get(MediaObject, identifier)
            if stored is None and not required:
                continue
            obj = await db.scalar(
                select(MediaObject).where(
                    MediaObject.id == identifier,
                    MediaObject.project_id == project_id,
                    MediaObject.owner_user_id == owner,
                    MediaObject.scope == "project",
                    MediaObject.plugin_id == "drama",
                    MediaObject.kind == kind,
                    MediaObject.parent_id.is_(None),
                )
            )
            if obj is None:
                raise ConflictError("画布媒体归属异常，无法删除", extra={"code": "canvas_media_reference_invalid"})
            roots.append(identifier)
    if roots:
        await mark_deleted(db, list(dict.fromkeys(roots)))


async def discard_canvas_exports(db: AsyncSession, project_id: int, canvas_ids: list[int]) -> None:
    if not canvas_ids:
        return
    exports_rows = list(
        await db.scalars(select(DramaCanvasExport).where(DramaCanvasExport.canvas_id.in_(canvas_ids)))
    )
    if not exports_rows:
        return
    if any(r.status in ("pending", "processing") for r in exports_rows):
        raise ConflictError("画布成片正在导出，请先取消任务后再删除", extra={"code": "canvas_export_busy"})
    owner = select(Project.user_id).where(Project.id == project_id).scalar_subquery()
    roots: list[str] = []
    for row in exports_rows:
        if not row.media_object_id:
            continue
        obj = await db.scalar(
            select(MediaObject).where(
                MediaObject.id == row.media_object_id,
                MediaObject.project_id == project_id,
                MediaObject.owner_user_id == owner,
                MediaObject.scope == "project",
                MediaObject.plugin_id == "drama",
                MediaObject.kind == "video",
                MediaObject.parent_id.is_(None),
            )
        )
        if obj is not None:
            roots.append(row.media_object_id)
    if roots:
        await mark_deleted(db, list(dict.fromkeys(roots)))


async def discard_series_canvases(db: AsyncSession, series: DramaSeries) -> None:
    """删剧前检查画布无活动任务并标记所有画布结果与成片的媒体对象删除。"""
    canvas_ids = list(await db.scalars(select(DramaCanvas.id).where(DramaCanvas.series_id == series.id)))
    if not canvas_ids:
        return
    node_ids = list(await db.scalars(select(DramaCanvasNode.id).where(DramaCanvasNode.canvas_id.in_(canvas_ids))))
    await require_nodes_idle(db, series.project_id, node_ids, include_edit_sources=True)
    await discard_canvas_exports(db, series.project_id, canvas_ids)
    if node_ids:
        rows = list(await db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.node_id.in_(node_ids))))
        await discard_result_media(db, series.project_id, rows)


async def list_canvases(db: AsyncSession, actor: int, series_id: int) -> list[CanvasSummaryOut]:
    await get_series(db, actor, series_id)
    canvases = list(
        await db.scalars(select(DramaCanvas).where(DramaCanvas.series_id == series_id).order_by(DramaCanvas.id))
    )
    if not canvases:
        return []
    counts = dict(
        (
            await db.execute(
                select(DramaCanvasNode.canvas_id, func.count())
                .where(DramaCanvasNode.canvas_id.in_([c.id for c in canvases]))
                .group_by(DramaCanvasNode.canvas_id)
            )
        ).all()
    )
    return [
        CanvasSummaryOut(
            id=c.id,
            series_id=c.series_id,
            name=c.name,
            revision=c.revision,
            node_count=counts.get(c.id, 0),
            created_at=c.created_at,
            updated_at=c.updated_at,
        )
        for c in canvases
    ]


async def create_canvas(db: AsyncSession, actor: int, series_id: int, body: CanvasCreate) -> CanvasSummaryOut:
    await get_series(db, actor, series_id, "content.edit")
    limits = await get_drama_settings(db)
    count = await db.scalar(select(func.count()).select_from(DramaCanvas).where(DramaCanvas.series_id == series_id))
    if count >= limits.max_canvases_per_series:
        raise BadRequestError(
            f"每部剧最多创建 {limits.max_canvases_per_series} 块画布", extra={"code": "canvas_limit_reached"}
        )
    canvas = DramaCanvas(series_id=series_id, name=body.name)
    db.add(canvas)
    await db.flush()
    await db.refresh(canvas)
    out = CanvasSummaryOut(
        id=canvas.id,
        series_id=canvas.series_id,
        name=canvas.name,
        revision=canvas.revision,
        node_count=0,
        created_at=canvas.created_at,
        updated_at=canvas.updated_at,
    )
    await db.commit()
    return out


async def update_canvas(db: AsyncSession, actor: int, canvas_id: int, body: CanvasPatch) -> CanvasSummaryOut:
    series, canvas = await get_canvas(db, actor, canvas_id, write=True)
    if body.revision is not None:
        check_revision(canvas, body.revision)
        canvas.revision += 1
    canvas.name = body.name
    await db.flush()
    await db.refresh(canvas)
    node_count = await db.scalar(
        select(func.count()).select_from(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id)
    )
    out = CanvasSummaryOut(
        id=canvas.id,
        series_id=canvas.series_id,
        name=canvas.name,
        revision=canvas.revision,
        node_count=node_count or 0,
        created_at=canvas.created_at,
        updated_at=canvas.updated_at,
    )
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="canvas_meta",
        actor_id=actor,
        name=canvas.name,
    )
    await db.commit()
    return out


async def delete_canvas(db: AsyncSession, actor: int, canvas_id: int) -> None:
    series, canvas = await get_canvas(db, actor, canvas_id, write=True)
    deleted_canvas_id = canvas.id
    deleted_revision = canvas.revision
    node_ids = list(await db.scalars(select(DramaCanvasNode.id).where(DramaCanvasNode.canvas_id == canvas.id)))
    await require_nodes_idle(db, series.project_id, node_ids, include_edit_sources=True)
    await _delete_canvas_comments(db, canvas.id)
    await discard_canvas_exports(db, series.project_id, [canvas.id])
    await db.execute(delete(DramaCanvasExport).where(DramaCanvasExport.canvas_id == canvas.id))
    if node_ids:
        rows = list(await db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.node_id.in_(node_ids))))
        await discard_result_media(db, series.project_id, rows)
        await db.execute(
            DramaCanvasNode.__table__.update()
            .where(DramaCanvasNode.canvas_id == canvas.id)
            .values(current_result_id=None)
        )
        await db.execute(delete(DramaCanvasEdge).where(DramaCanvasEdge.canvas_id == canvas.id))
        await db.execute(delete(DramaCanvasResult).where(DramaCanvasResult.node_id.in_(node_ids)))
        await db.execute(delete(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id))
    await db.execute(delete(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id))
    await db.delete(canvas)
    queue_canvas_changed(
        db,
        canvas_id=deleted_canvas_id,
        project_id=series.project_id,
        revision=deleted_revision,
        reason="deleted",
        actor_id=actor,
    )
    await db.commit()


async def _delete_canvas_comments(db: AsyncSession, canvas_id: int, *, node_id: str | None = None) -> None:
    """先删回复再删根，避免自引用清理时将回复临时变为非法的无锚点根批注。"""
    conditions = [DramaCanvasComment.canvas_id == canvas_id]
    if node_id is not None:
        conditions.append(DramaCanvasComment.node_id == node_id)
    await db.execute(delete(DramaCanvasComment).where(*conditions, DramaCanvasComment.parent_id.is_not(None)))
    await db.execute(delete(DramaCanvasComment).where(*conditions))


async def build_canvas_detail(db: AsyncSession, series: DramaSeries, canvas: DramaCanvas) -> CanvasDetailOut:
    groups = list(
        await db.scalars(
            select(DramaCanvasGroup)
            .where(DramaCanvasGroup.canvas_id == canvas.id)
            .order_by(DramaCanvasGroup.created_at, DramaCanvasGroup.id)
        )
    )
    nodes = list(
        await db.scalars(
            select(DramaCanvasNode)
            .where(DramaCanvasNode.canvas_id == canvas.id)
            .order_by(DramaCanvasNode.created_at, DramaCanvasNode.id)
        )
    )
    edges = list(
        await db.scalars(
            select(DramaCanvasEdge)
            .where(DramaCanvasEdge.canvas_id == canvas.id)
            .order_by(DramaCanvasEdge.source_id, DramaCanvasEdge.target_id)
        )
    )
    node_ids = [n.id for n in nodes]
    result_counts: dict[str, int] = {}
    current_results: dict[int, CanvasResultOut] = {}
    latest_results: dict[str, CanvasResultOut] = {}
    batch_results_by_node: dict[str, list[CanvasResultOut]] = {}

    if node_ids:
        result_counts = dict(
            (
                await db.execute(
                    select(DramaCanvasResult.node_id, func.count())
                    .where(DramaCanvasResult.node_id.in_(node_ids))
                    .group_by(DramaCanvasResult.node_id)
                )
            ).all()
        )
        current_ids = [n.current_result_id for n in nodes if n.current_result_id is not None]
        if current_ids:
            for row in await db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.id.in_(current_ids))):
                current_results[row.id] = CanvasResultOut.model_validate(row)
        latest_ids_subq = (
            select(func.max(DramaCanvasResult.id).label("max_id"))
            .where(DramaCanvasResult.node_id.in_(node_ids))
            .group_by(DramaCanvasResult.node_id)
            .subquery()
        )
        for row in await db.scalars(
            select(DramaCanvasResult).join(latest_ids_subq, DramaCanvasResult.id == latest_ids_subq.c.max_id)
        ):
            latest_results[row.node_id] = CanvasResultOut.model_validate(row)

        # 加载带有 batch_id 的同批次多候选结果（用于 2x2 择优展示）
        batch_nodes: dict[str, str] = {}
        for n in nodes:
            cur = current_results.get(n.current_result_id) if n.current_result_id is not None else None
            bid = cur.params.get("batch_id") if cur and isinstance(cur.params, dict) else None
            if isinstance(bid, str) and bid:
                batch_nodes[n.id] = bid
        if batch_nodes:
            for row in await db.scalars(
                select(DramaCanvasResult)
                .where(
                    DramaCanvasResult.node_id.in_(list(batch_nodes)),
                    DramaCanvasResult.status == "ready",
                )
                .order_by(DramaCanvasResult.id.asc())
            ):
                if isinstance(row.params, dict) and row.params.get("batch_id") == batch_nodes.get(row.node_id):
                    batch_results_by_node.setdefault(row.node_id, []).append(CanvasResultOut.model_validate(row))

    refs = await canvas_refs.resolve_nodes(db, series, nodes)
    stale_map = compute_canvas_stale_map(nodes, edges, current_results, refs)

    node_outs = [
        CanvasNodeOut(
            id=n.id,
            canvas_id=n.canvas_id,
            group_id=n.group_id,
            type=n.type,
            x=n.x,
            y=n.y,
            width=n.width,
            height=n.height,
            ref_type=n.ref_type,
            ref_id=n.ref_id,
            text=n.text,
            settings=n.settings or {},
            current_result_id=n.current_result_id,
            current_result=current_results.get(n.current_result_id) if n.current_result_id is not None else None,
            latest_result=latest_results.get(n.id),
            batch_results=batch_results_by_node.get(n.id, []),
            result_count=result_counts.get(n.id, 0),
            reference=refs.get(n.id),
            is_stale=stale_map.get(n.id, (False, ""))[0],
            stale_reason=stale_map.get(n.id, (False, ""))[1],
            created_at=n.created_at,
            updated_at=n.updated_at,
        )
        for n in nodes
    ]
    raw_vp = canvas.viewport if isinstance(canvas.viewport, dict) else {}
    viewport = CanvasViewport(
        x=float(raw_vp.get("x", 0.0)),
        y=float(raw_vp.get("y", 0.0)),
        zoom=float(raw_vp.get("zoom", 1.0)),
    )
    raw_timeline = canvas.timeline if isinstance(canvas.timeline, dict) else {}
    return CanvasDetailOut(
        id=canvas.id,
        series_id=canvas.series_id,
        project_id=series.project_id,
        name=canvas.name,
        viewport=viewport,
        timeline=raw_timeline,
        revision=canvas.revision,
        groups=[CanvasGroupOut.model_validate(g) for g in groups],
        nodes=node_outs,
        edges=[
            CanvasEdgeOut(source_id=e.source_id, target_id=e.target_id, role=e.role or "default")
            for e in edges
        ],
        created_at=canvas.created_at,
        updated_at=canvas.updated_at,
    )


async def read_canvas(db: AsyncSession, actor: int, canvas_id: int) -> CanvasDetailOut:
    series, canvas = await get_canvas(db, actor, canvas_id, write=False)
    return await build_canvas_detail(db, series, canvas)


async def _require_stage3d_characters(db: AsyncSession, series_id: int, settings: dict[str, Any]) -> None:
    """校验 stage3d 场景中绑定的所有 character_id 均属于当前短剧，禁止跨剧引用。"""
    stage3d = settings.get("stage3d") if isinstance(settings, dict) else None
    if not isinstance(stage3d, dict):
        return
    char_ids = {
        actor["character_id"]
        for actor in (stage3d.get("actors") or [])
        if isinstance(actor, dict) and isinstance(actor.get("character_id"), int)
    }
    if not char_ids:
        return
    valid = set(
        await db.scalars(
            select(DramaCharacter.id).where(
                DramaCharacter.series_id == series_id,
                DramaCharacter.id.in_(char_ids),
            )
        )
    )
    if valid != char_ids:
        raise BadRequestError("3D 导演台绑定的角色不存在或不属于当前短剧", extra={"code": "canvas_ref_invalid"})


async def apply_ops(db: AsyncSession, actor: int, canvas_id: int, body: CanvasOpsRequest) -> CanvasDetailOut:
    series, canvas = await get_canvas(db, actor, canvas_id, write=True)
    if canvas.revision != body.revision:
        current = await build_canvas_detail(db, series, canvas)
        raise ConflictError(
            "画布已被其他编辑更新，请查看最新内容后处理冲突",
            extra={"code": "stale_revision", "canvas": current.model_dump(mode="json")},
        )

    existing_groups = list(
        await db.scalars(select(DramaCanvasGroup).where(DramaCanvasGroup.canvas_id == canvas.id))
    )
    groups_by_id: dict[str, DramaCanvasGroup] = {g.id: g for g in existing_groups}
    existing_nodes = list(
        await db.scalars(select(DramaCanvasNode).where(DramaCanvasNode.canvas_id == canvas.id))
    )
    nodes_by_id: dict[str, DramaCanvasNode] = {n.id: n for n in existing_nodes}
    existing_edges = list(
        await db.scalars(select(DramaCanvasEdge).where(DramaCanvasEdge.canvas_id == canvas.id))
    )
    edges_set: set[tuple[str, str]] = {(e.source_id, e.target_id) for e in existing_edges}
    edges_by_key: dict[tuple[str, str], DramaCanvasEdge] = {(e.source_id, e.target_id): e for e in existing_edges}
    media_to_discard: list[DramaCanvasResult] = []
    limits = await get_drama_settings(db)
    final_nodes = set(nodes_by_id)
    final_groups = set(groups_by_id)
    for op in body.ops:
        if isinstance(op, OpAddNode):
            final_nodes.add(op.id)
        elif isinstance(op, OpDeleteNode):
            final_nodes.discard(op.id)
        elif isinstance(op, OpAddGroup):
            final_groups.add(op.id)
        elif isinstance(op, OpDeleteGroup):
            final_groups.discard(op.id)
    if len(final_nodes) > max(limits.max_nodes_per_canvas, len(nodes_by_id)):
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_nodes_per_canvas} 个节点", extra={"code": "canvas_node_limit"}
        )
    if len(final_groups) > max(limits.max_groups_per_canvas, len(groups_by_id)):
        raise BadRequestError(
            f"单块画布最多包含 {limits.max_groups_per_canvas} 个分组", extra={"code": "canvas_group_limit"}
        )

    try:
        for op in body.ops:
            if isinstance(op, OpAddGroup):
                if op.id in groups_by_id or await db.get(DramaCanvasGroup, op.id) is not None:
                    raise ConflictError("分组标识已存在", extra={"code": "canvas_group_exists"})
                group = DramaCanvasGroup(
                    id=op.id,
                    canvas_id=canvas.id,
                    title=op.title,
                    color=op.color,
                    x=op.x,
                    y=op.y,
                    width=op.width,
                    height=op.height,
                )
                db.add(group)
                await db.flush()
                groups_by_id[group.id] = group

            elif isinstance(op, OpUpdateGroup):
                group = groups_by_id.get(op.id)
                if group is None:
                    raise NotFoundError("画布分组不存在")
                fields = op.model_fields_set - {"op", "id"}
                if "title" in fields and op.title is not None:
                    group.title = op.title
                if "color" in fields and op.color is not None:
                    group.color = op.color
                if "x" in fields and op.x is not None:
                    group.x = op.x
                if "y" in fields and op.y is not None:
                    group.y = op.y
                if "width" in fields and op.width is not None:
                    group.width = op.width
                if "height" in fields and op.height is not None:
                    group.height = op.height

            elif isinstance(op, OpDeleteGroup):
                group = groups_by_id.get(op.id)
                if group is None:
                    raise NotFoundError("画布分组不存在")
                for member in nodes_by_id.values():
                    if member.group_id == group.id:
                        member.group_id = None
                await db.flush()
                await db.delete(group)
                await db.flush()
                del groups_by_id[group.id]

            elif isinstance(op, OpAddNode):
                validate_duration_settings(op.type, op.settings, limits)
                if op.id in nodes_by_id or await db.get(DramaCanvasNode, op.id) is not None:
                    raise ConflictError("节点标识已存在", extra={"code": "canvas_node_exists"})
                if op.group_id is not None and op.group_id not in groups_by_id:
                    raise BadRequestError("目标画布分组不存在", extra={"code": "canvas_group_not_found"})
                if op.ref_type is not None and op.ref_id is not None:
                    await canvas_refs.require_same_series_ref(db, series.id, op.ref_type, op.ref_id)
                if op.type == "stage3d":
                    await _require_stage3d_characters(db, series.id, op.settings)
                node = DramaCanvasNode(
                    id=op.id,
                    canvas_id=canvas.id,
                    group_id=op.group_id,
                    type=op.type,
                    x=op.x,
                    y=op.y,
                    width=op.width,
                    height=op.height,
                    ref_type=op.ref_type,
                    ref_id=op.ref_id,
                    text=op.text,
                    settings=op.settings,
                )
                db.add(node)
                await db.flush()
                nodes_by_id[node.id] = node

            elif isinstance(op, OpUpdateNode):
                node = nodes_by_id.get(op.id)
                if node is None:
                    raise NotFoundError("画布节点不存在")
                fields = op.model_fields_set - {"op", "id"}
                if node.ref_type is not None and ({"text", "settings"} & fields):
                    raise BadRequestError("引用节点内容只读，不可修改", extra={"code": "canvas_ref_readonly"})
                if "group_id" in fields:
                    if op.group_id is not None and op.group_id not in groups_by_id:
                        raise BadRequestError("目标画布分组不存在", extra={"code": "canvas_group_not_found"})
                    node.group_id = op.group_id
                if "x" in fields and op.x is not None:
                    node.x = op.x
                if "y" in fields and op.y is not None:
                    node.y = op.y
                if "width" in fields:
                    node.width = op.width
                if "height" in fields:
                    node.height = op.height
                if "text" in fields and op.text is not None:
                    node.text = op.text
                if "settings" in fields and op.settings is not None:
                    try:
                        cleaned_settings = validate_node_settings(node.type, op.settings)
                        validate_duration_settings(node.type, cleaned_settings, limits, previous=node.settings)
                        if node.type == "stage3d":
                            await _require_stage3d_characters(db, series.id, cleaned_settings)
                        node.settings = cleaned_settings
                    except ValueError as exc:
                        raise BadRequestError(str(exc)) from exc

            elif isinstance(op, OpDeleteNode):
                node = nodes_by_id.get(op.id)
                if node is None:
                    raise NotFoundError("画布节点不存在")
                await require_nodes_idle(db, series.project_id, [node.id], include_edit_sources=True)
                await _delete_canvas_comments(db, canvas.id, node_id=node.id)
                node_results = list(
                    await db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.node_id == node.id))
                )
                media_to_discard.extend(node_results)
                node.current_result_id = None
                await db.flush()
                incident = [key for key in edges_set if key[0] == node.id or key[1] == node.id]
                for key in incident:
                    edges_set.remove(key)
                    edge_obj = edges_by_key.pop(key, None)
                    if edge_obj is not None:
                        await db.delete(edge_obj)
                if node_results:
                    await db.execute(delete(DramaCanvasResult).where(DramaCanvasResult.node_id == node.id))
                await db.delete(node)
                await db.flush()
                del nodes_by_id[node.id]

            elif isinstance(op, OpAddEdge):
                current_roles = {k: e.role for k, e in edges_by_key.items()}
                err = validate_connection(
                    nodes_by_id,
                    edges_set,
                    op.source_id,
                    op.target_id,
                    role=op.role,
                    edge_roles=current_roles,
                )
                if err is not None:
                    raise BadRequestError(err, extra={"code": "canvas_edge_invalid"})
                edge = DramaCanvasEdge(
                    canvas_id=canvas.id,
                    source_id=op.source_id,
                    target_id=op.target_id,
                    role=op.role,
                )
                db.add(edge)
                await db.flush()
                key = (op.source_id, op.target_id)
                edges_set.add(key)
                edges_by_key[key] = edge

            elif isinstance(op, OpUpdateEdge):
                key = (op.source_id, op.target_id)
                edge_obj = edges_by_key.get(key)
                if edge_obj is None:
                    raise NotFoundError("连线不存在")
                src_node = nodes_by_id.get(op.source_id)
                dst_node = nodes_by_id.get(op.target_id)
                if src_node is None or dst_node is None:
                    raise NotFoundError("连线关联的节点不存在")
                target_roles = {k: e.role for k, e in edges_by_key.items() if k[1] == op.target_id}
                role_err = validate_edge_role(
                    src_node, dst_node, op.role, existing_roles_for_target=target_roles, edge_key=key
                )
                if role_err is not None:
                    raise BadRequestError(role_err, extra={"code": "canvas_edge_invalid"})
                edge_obj.role = op.role
                await db.flush()

            elif isinstance(op, OpDeleteEdge):
                key = (op.source_id, op.target_id)
                if key not in edges_set:
                    raise NotFoundError("连线不存在")
                edges_set.remove(key)
                edge_obj = edges_by_key.pop(key, None)
                if edge_obj is not None:
                    await db.delete(edge_obj)
                await db.flush()

            elif isinstance(op, OpSetViewport):
                canvas.viewport = {"x": op.x, "y": op.y, "zoom": op.zoom}

            elif isinstance(op, OpSetTimeline):
                canvas.timeline = op.timeline.model_dump(mode="json")

            elif isinstance(op, OpSetCurrentResult):
                node = nodes_by_id.get(op.node_id)
                if node is None:
                    raise NotFoundError("画布节点不存在")
                if node.type == "note":
                    raise BadRequestError("便签节点不支持设置当前结果")
                if node.ref_type is not None:
                    raise BadRequestError("引用节点不支持切换结果")
                if op.result_id is None:
                    node.current_result_id = None
                else:
                    res = await db.get(DramaCanvasResult, op.result_id, populate_existing=True)
                    if res is None or res.node_id != node.id:
                        raise NotFoundError("画布节点结果不存在")
                    if res.status != "ready":
                        raise BadRequestError("只能切换至已完成的结果")
                    node.current_result_id = res.id

        if media_to_discard:
            await discard_result_media(db, series.project_id, media_to_discard)
        from_revision = canvas.revision
        canvas.revision += 1
        await db.flush()
        await db.refresh(canvas)
        detail = await build_canvas_detail(db, series, canvas)
        actor_name = await db.scalar(select(User.username).where(User.id == actor)) or ""
        queue_ops_committed(
            db,
            canvas_id=canvas.id,
            project_id=series.project_id,
            from_revision=from_revision,
            revision=canvas.revision,
            actor_id=actor,
            actor_name=actor_name,
            client_id=sanitize_client_id(body.client_id),
            ops=[op.model_dump(mode="json", exclude_unset=True) for op in body.ops],
            stale_map={n.id: (n.is_stale, n.stale_reason) for n in detail.nodes},
        )
        await db.commit()
        return detail
    except BaseException:
        await db.rollback()
        raise


async def list_node_results(db: AsyncSession, actor: int, canvas_id: int, node_id: str) -> list[CanvasResultOut]:
    _, _, node = await get_canvas_node(db, actor, canvas_id, node_id, write=False)
    rows = await db.scalars(
        select(DramaCanvasResult)
        .where(DramaCanvasResult.node_id == node.id)
        .order_by(DramaCanvasResult.id.desc())
    )
    return [CanvasResultOut.model_validate(row) for row in rows]


async def delete_result(db: AsyncSession, actor: int, result_id: int) -> None:
    point = (
        await db.execute(
            select(DramaCanvasNode.canvas_id, DramaCanvasResult.node_id)
            .select_from(DramaCanvasResult)
            .join(DramaCanvasNode, DramaCanvasNode.id == DramaCanvasResult.node_id)
            .where(DramaCanvasResult.id == result_id)
        )
    ).one_or_none()
    if point is None:
        raise NotFoundError("画布结果不存在")
    series, canvas, node = await get_canvas_node(db, actor, point.canvas_id, point.node_id, write=True)
    row = await db.get(DramaCanvasResult, result_id, populate_existing=True)
    if row is None or row.node_id != node.id:
        raise NotFoundError("画布结果不存在")
    if row.status in ACTIVE_RESULT_STATUSES:
        raise ConflictError("结果正在生成，请先取消任务后再删除")
    # 擦除、对口型的派生目标和被冻结的源节点/结果都不可删历史；
    # 排队/运行中的图像精修与设定表任务引用的源结果同样不可删除。
    if await _active_node_task(db, series.project_id, [node.id], kinds=("drama.canvas_video_erase",)) is not None:
        raise ConflictError("视频正在擦除，请先取消任务后再删除", extra={"code": "canvas_node_busy"})
    if await _active_node_task(db, series.project_id, [node.id], kinds=("drama.canvas_video_enhance",)) is not None:
        raise ConflictError("视频正在画质增强，请先取消任务后再删除", extra={"code": "canvas_node_busy"})
    active_lip_sync_tasks = list(
        await db.scalars(
            select(Task).where(
                Task.project_id == series.project_id,
                Task.kind == "drama.canvas_lip_sync",
                Task.status.in_(("queued", "running", "paused")),
                or_(
                    Task.input["source_video_node_id"].as_string() == node.id,
                    Task.input["source_audio_node_id"].as_string() == node.id,
                    Task.input["target_node_id"].as_string() == node.id,
                ),
            )
        )
    )
    for active_ls in active_lip_sync_tasks:
        payload = active_ls.input if isinstance(active_ls.input, dict) else {}
        if (
            payload.get("result_id") == row.id
            or payload.get("source_video_result_id") == row.id
            or payload.get("source_audio_result_id") == row.id
            or (
                row.media_object_id
                and row.media_object_id
                in {payload.get("source_video_object_id"), payload.get("source_audio_object_id")}
            )
        ):
            raise ConflictError(
                "该音视频结果正被对口型任务引用，请先取消任务后再删除",
                extra={"code": "canvas_node_busy"},
            )
    active_edit_tasks = list(
        await db.scalars(
            select(Task).where(
                Task.project_id == series.project_id,
                Task.kind == "drama.canvas",
                Task.status.in_(("queued", "running", "paused")),
                or_(
                    Task.input["edit_spec"]["from_node_id"].as_string() == node.id,
                    Task.input["edit_spec"]["source_media_node_id"].as_string() == node.id,
                ),
            )
        )
    )
    for active_task in active_edit_tasks:
        spec = active_task.input.get("edit_spec") if isinstance(active_task.input, dict) else None
        if not isinstance(spec, dict):
            continue
        from_rid = spec.get("from_result_id")
        from_oid = spec.get("source_object_id")
        if (from_rid is not None and from_rid == row.id) or (
            from_rid is None and row.media_object_id and from_oid == row.media_object_id
        ):
            raise ConflictError(
                "该图片结果正被图像精修或设定表任务引用，请先取消任务后再删除",
                extra={"code": "canvas_node_busy"},
            )
    was_current = node.current_result_id == row.id
    if was_current:
        node.current_result_id = None
        await db.flush()
    await discard_result_media(db, series.project_id, [row])
    await db.delete(row)
    await db.flush()
    if was_current:
        fallback = await db.scalar(
            select(DramaCanvasResult.id)
            .where(DramaCanvasResult.node_id == node.id, DramaCanvasResult.status == "ready")
            .order_by(DramaCanvasResult.id.desc())
            .limit(1)
        )
        node.current_result_id = fallback
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="result",
        actor_id=actor,
        node_ids=[node.id],
    )
    await db.commit()

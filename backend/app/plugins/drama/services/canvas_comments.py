"""作品成员的画布审片讨论；与结构 revision、AI 输入和媒体生命周期隔离。"""

import math
from datetime import UTC, datetime
from typing import Literal

from sqlalchemy import case, delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError, ForbiddenError, NotFoundError
from app.models import User
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasComment, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.canvas_schemas import (
    CanvasCommentCreate,
    CanvasCommentListOut,
    CanvasCommentPatch,
    CanvasCommentReplyCreate,
    CanvasCommentReplyOut,
    CanvasCommentThreadOut,
    CommentTargetType,
)
from app.plugins.drama.models import DramaSeries
from app.plugins.drama.services.canvas_collab import queue_canvas_changed
from app.plugins.drama.settings import get_drama_settings
from app.schemas.project import ProjectAccessOut
from app.services import project_access

CommentStatus = Literal["all", "unresolved", "resolved"]


async def _get_comment_canvas(
    db: AsyncSession, actor_id: int, canvas_id: int, *, write: bool = False,
) -> tuple[DramaSeries, DramaCanvas, ProjectAccessOut]:
    # 先找作品以取得统一 User / Project 屏障，锁后再重读目标，不能借管理员内容权限读取讨论。
    with db.no_autoflush:
        scope = (await db.execute(
            select(DramaCanvas.series_id, DramaSeries.project_id)
            .join(DramaSeries, DramaSeries.id == DramaCanvas.series_id)
            .where(DramaCanvas.id == canvas_id)
        )).one_or_none()
        if scope is None:
            raise NotFoundError("画布不存在")
        series_id, project_id = scope
        _, access, _ = await project_access.resolve_access(db, actor_id, project_id, for_update=write)
        if access.role != "owner" and not access.is_collaborator:
            raise NotFoundError("画布不存在")
        series = await db.get(DramaSeries, series_id, populate_existing=True)
        canvas = await db.get(DramaCanvas, canvas_id, populate_existing=True)
        if (series is None or series.project_id != project_id
                or canvas is None or canvas.series_id != series_id):
            raise NotFoundError("画布不存在")
    return series, canvas, access


def validate_comment_anchor(
    target_type: str, *, node_type: str | None, node_id: str | None,
    result_id: int | None, anchor_x: float | None, anchor_y: float | None, timecode_ms: int | None,
) -> None:
    """运行时与单书校验共用的锚点形态；归属与外键存在性由调用方校验。"""
    if (anchor_x is None) != (anchor_y is None):
        raise ValueError("批注坐标必须同时提供")
    for coordinate in (anchor_x, anchor_y):
        if coordinate is not None and (
            isinstance(coordinate, bool) or not math.isfinite(coordinate) or abs(coordinate) > 1_000_000
        ):
            raise ValueError("批注坐标必须为允许范围内的有限数字")
    if timecode_ms is not None and (
        isinstance(timecode_ms, bool) or not isinstance(timecode_ms, int) or not 0 <= timecode_ms <= 3_600_000
    ):
        raise ValueError("批注时间码须为 0 到 3600000 的整数毫秒")
    if target_type == "canvas":
        if node_id is not None or result_id is not None or timecode_ms is not None or anchor_x is None:
            raise ValueError("画布批注仅支持画布坐标，不能关联节点、结果或时间码")
        return
    if node_id is None or node_type is None:
        raise ValueError("节点批注必须关联当前画布的节点")
    if target_type in {"image", "video", "audio"} and node_type != target_type:
        raise ValueError("批注锚点类型与节点类型不匹配")
    if target_type == "image":
        if anchor_x is None or timecode_ms is not None:
            raise ValueError("图片批注必须提供局部坐标，不能提供时间码")
    elif target_type == "video":
        if timecode_ms is None:
            raise ValueError("视频批注必须提供毫秒时间码")
    elif target_type == "audio":
        if timecode_ms is None or anchor_x is not None:
            raise ValueError("音频批注必须提供时间码，不能提供坐标")
    elif target_type == "node":
        if anchor_x is not None or timecode_ms is not None:
            raise ValueError("节点批注不能提供坐标或时间码")
    else:
        raise ValueError("不支持的批注锚点类型")
    if anchor_x is not None and not (0 <= anchor_x <= 1 and 0 <= anchor_y <= 1):
        raise ValueError("媒体局部坐标须在 0 到 1 之间")


async def _validate_target(db: AsyncSession, canvas_id: int, body: CanvasCommentCreate) -> None:
    node = None
    if body.node_id is not None:
        node = await db.scalar(select(DramaCanvasNode).where(
            DramaCanvasNode.id == body.node_id, DramaCanvasNode.canvas_id == canvas_id,
        ).execution_options(populate_existing=True))
        if node is None:
            raise BadRequestError("批注节点不存在或不属于当前画布")
    try:
        validate_comment_anchor(
            body.target_type, node_type=node.type if node is not None else None, node_id=body.node_id,
            result_id=body.result_id, anchor_x=body.anchor_x, anchor_y=body.anchor_y,
            timecode_ms=body.timecode_ms,
        )
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc
    if body.result_id is not None:
        result_node_id = await db.scalar(select(DramaCanvasResult.node_id).where(
            DramaCanvasResult.id == body.result_id,
        ))
        if result_node_id is None or result_node_id != body.node_id:
            raise BadRequestError("批注媒体结果不存在或不属于目标节点")


def _bound_result_id(comment: DramaCanvasComment) -> int | None:
    # SET NULL 后保留原操作载荷，既能提示过期，也能重放删除前已成功的弱网请求。
    return comment.result_id_snapshot if comment.result_id_snapshot is not None else comment.result_id


async def _present_threads(
    db: AsyncSession, canvas_id: int, threads: list[DramaCanvasComment],
) -> list[CanvasCommentThreadOut]:
    if not threads:
        return []
    replies: dict[int, list[CanvasCommentReplyOut]] = {row.id: [] for row in threads}
    for row in await db.scalars(select(DramaCanvasComment).where(
        DramaCanvasComment.canvas_id == canvas_id, DramaCanvasComment.parent_id.in_(replies),
    ).order_by(DramaCanvasComment.id).execution_options(populate_existing=True)):
        replies[row.parent_id].append(CanvasCommentReplyOut.model_validate(row))
    node_ids = {row.node_id for row in threads if row.node_id is not None}
    current = dict((await db.execute(select(DramaCanvasNode.id, DramaCanvasNode.current_result_id).where(
        DramaCanvasNode.canvas_id == canvas_id, DramaCanvasNode.id.in_(node_ids),
    ))).all()) if node_ids else {}
    return [CanvasCommentThreadOut(
        **CanvasCommentReplyOut.model_validate(row).model_dump(),
        replies=replies[row.id],
        result_outdated=(_bound_result_id(row) is not None and (
            row.result_id is None or current.get(row.node_id) != _bound_result_id(row)
        )),
    ) for row in threads]


async def list_comments(
    db: AsyncSession, actor: User, canvas_id: int, *, status: CommentStatus = "all",
    target_type: CommentTargetType | None = None, node_id: str | None = None,
) -> CanvasCommentListOut:
    await _get_comment_canvas(db, actor.id, canvas_id)
    root_scope = (DramaCanvasComment.canvas_id == canvas_id, DramaCanvasComment.parent_id.is_(None))
    total, unresolved = (await db.execute(select(
        func.count(DramaCanvasComment.id),
        func.count(case((DramaCanvasComment.resolved.is_(False), 1))),
    ).where(*root_scope))).one()
    query = select(DramaCanvasComment).where(*root_scope)
    if status != "all":
        if status not in {"resolved", "unresolved"}:
            raise BadRequestError("不支持的批注状态")
        query = query.where(DramaCanvasComment.resolved.is_(status == "resolved"))
    if target_type is not None:
        query = query.where(DramaCanvasComment.target_type == target_type)
    if node_id is not None:
        query = query.where(DramaCanvasComment.node_id == node_id)
    rows = list(await db.scalars(query.order_by(DramaCanvasComment.id).execution_options(populate_existing=True)))
    return CanvasCommentListOut(
        items=await _present_threads(db, canvas_id, rows), unresolved_count=unresolved, total_count=total,
    )


async def _prior(db: AsyncSession, actor_id: int, operation_id: str | None) -> DramaCanvasComment | None:
    if operation_id is None:
        return None
    return await db.scalar(select(DramaCanvasComment).where(
        DramaCanvasComment.author_id == actor_id, DramaCanvasComment.operation_id == str(operation_id),
    ).execution_options(populate_existing=True))


def _operation_conflict() -> ConflictError:
    return ConflictError("该操作标识已用于另一条批注", extra={"code": "canvas_comment_operation_conflict"})


async def _check_limit(db: AsyncSession, canvas_id: int) -> None:
    limits = await get_drama_settings(db)
    count = await db.scalar(select(func.count(DramaCanvasComment.id)).where(
        DramaCanvasComment.canvas_id == canvas_id,
    ))
    if count >= limits.max_comments_per_canvas:
        raise BadRequestError(f"单画布批注及回复不能超过 {limits.max_comments_per_canvas} 条")


async def create_comment(
    db: AsyncSession, actor: User, canvas_id: int, body: CanvasCommentCreate,
) -> CanvasCommentThreadOut:
    series, canvas, _ = await _get_comment_canvas(db, actor.id, canvas_id, write=True)
    prior = await _prior(db, actor.id, body.operation_id)
    if prior is not None:
        if (prior.canvas_id != canvas_id or prior.parent_id is not None
                or prior.target_type != body.target_type or prior.node_id != body.node_id
                or _bound_result_id(prior) != body.result_id or prior.anchor_x != body.anchor_x
                or prior.anchor_y != body.anchor_y or prior.timecode_ms != body.timecode_ms or prior.body != body.body):
            raise _operation_conflict()
        result, = await _present_threads(db, canvas_id, [prior])
        await db.commit()
        return result
    await _validate_target(db, canvas_id, body)
    await _check_limit(db, canvas_id)
    comment = DramaCanvasComment(
        canvas_id=canvas_id, node_id=body.node_id, result_id=body.result_id, result_id_snapshot=body.result_id,
        target_type=body.target_type, anchor_x=body.anchor_x, anchor_y=body.anchor_y, timecode_ms=body.timecode_ms,
        body=body.body, author_id=actor.id, author_name=actor.username,
        operation_id=str(body.operation_id) if body.operation_id is not None else None,
    )
    db.add(comment)
    await db.flush()
    result, = await _present_threads(db, canvas_id, [comment])
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="comments",
        actor_id=actor.id,
        node_ids=[body.node_id] if body.node_id else (),
    )
    await db.commit()
    return result


async def _comment(db: AsyncSession, canvas_id: int, comment_id: int) -> DramaCanvasComment:
    row = await db.scalar(select(DramaCanvasComment).where(
        DramaCanvasComment.id == comment_id, DramaCanvasComment.canvas_id == canvas_id,
    ).execution_options(populate_existing=True))
    if row is None:
        raise NotFoundError("批注不存在")
    return row


async def create_reply(
    db: AsyncSession, actor: User, canvas_id: int, comment_id: int, body: CanvasCommentReplyCreate,
) -> CanvasCommentReplyOut:
    series, canvas, _ = await _get_comment_canvas(db, actor.id, canvas_id, write=True)
    parent = await _comment(db, canvas_id, comment_id)
    if parent.parent_id is not None:
        raise BadRequestError("只能回复顶层批注，不能对回复继续嵌套")
    prior = await _prior(db, actor.id, body.operation_id)
    if prior is not None:
        if (prior.canvas_id != canvas_id or prior.parent_id != comment_id or prior.body != body.body
                or prior.node_id != parent.node_id or prior.target_type != parent.target_type):
            raise _operation_conflict()
        result = CanvasCommentReplyOut.model_validate(prior)
        await db.commit()
        return result
    await _check_limit(db, canvas_id)
    reply = DramaCanvasComment(
        canvas_id=canvas_id, parent_id=parent.id, node_id=parent.node_id, target_type=parent.target_type,
        body=body.body, author_id=actor.id, author_name=actor.username,
        operation_id=str(body.operation_id) if body.operation_id is not None else None,
    )
    db.add(reply)
    await db.flush()
    result = CanvasCommentReplyOut.model_validate(reply)
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="comments",
        actor_id=actor.id,
        node_ids=[parent.node_id] if parent.node_id else (),
    )
    await db.commit()
    return result


async def patch_comment(
    db: AsyncSession, actor: User, canvas_id: int, comment_id: int, body: CanvasCommentPatch,
) -> CanvasCommentThreadOut:
    series, canvas, access = await _get_comment_canvas(db, actor.id, canvas_id, write=True)
    if access.role not in {"owner", "editor"}:
        raise ForbiddenError("只有作品作者与协作编辑者可以处理审片批注")
    row = await _comment(db, canvas_id, comment_id)
    if row.parent_id is not None:
        raise BadRequestError("只能修改顶层批注的解决状态")
    if row.resolved != body.resolved:
        row.resolved = body.resolved
        row.resolved_by_id = actor.id if body.resolved else None
        row.resolved_by_name = actor.username if body.resolved else None
        row.resolved_at = datetime.now(UTC) if body.resolved else None
        await db.flush()
        await db.refresh(row)
    result, = await _present_threads(db, canvas_id, [row])
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="comments",
        actor_id=actor.id,
        node_ids=[row.node_id] if row.node_id else (),
    )
    await db.commit()
    return result


async def delete_comment(db: AsyncSession, actor: User, canvas_id: int, comment_id: int) -> None:
    series, canvas, access = await _get_comment_canvas(db, actor.id, canvas_id, write=True)
    row = await _comment(db, canvas_id, comment_id)
    if access.role != "owner" and (access.role != "editor" or row.author_id != actor.id):
        raise ForbiddenError("只有作品作者可以删除他人的批注；查看者不能删除批注")
    target_node_id = row.node_id
    if row.parent_id is None:
        await db.execute(delete(DramaCanvasComment).where(
            DramaCanvasComment.canvas_id == canvas_id, DramaCanvasComment.parent_id == row.id,
        ))
    await db.delete(row)
    queue_canvas_changed(
        db,
        canvas_id=canvas.id,
        project_id=series.project_id,
        revision=canvas.revision,
        reason="comments",
        actor_id=actor.id,
        node_ids=[target_node_id] if target_node_id else (),
    )
    await db.commit()

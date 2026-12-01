"""画布 ↔ 剧集 / 资产双向回写服务：支持立即选定资产图/分镜视频，以及脚本分镜表批量写入剧集。"""

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.plugins.drama.canvas_schemas import (
    CanvasPromoteOut,
    CanvasPromoteRequest,
    CanvasWritebackEpisodeShotsOut,
    CanvasWritebackEpisodeShotsRequest,
)
from app.plugins.drama.models import DramaEpisode, DramaShot
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_media, canvas_storyboard
from app.plugins.drama.settings import get_drama_settings
from app.plugins.drama.video_models import DramaShotVideo


async def writeback_asset(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, body: CanvasPromoteRequest
) -> CanvasPromoteOut:
    """将画布图片回写至角色造型/场景/道具（默认立即可选定为当前主图）。"""
    if body.target_type not in ("look", "scene", "prop"):
        raise BadRequestError("资产回写目标仅支持 look、scene 或 prop")
    return await canvas_media.promote_result(db, actor, canvas_id, node_id, body)


async def writeback_shot(
    db: AsyncSession, actor: int, canvas_id: int, node_id: str, body: CanvasPromoteRequest
) -> CanvasPromoteOut:
    """将画布视频回写至指定分镜版本。"""
    if body.target_type != "shot":
        raise BadRequestError("分镜回写目标必须为 shot")
    return await canvas_media.promote_result(db, actor, canvas_id, node_id, body)


async def writeback_episode_shots(
    db: AsyncSession,
    actor: int,
    canvas_id: int,
    node_id: str,
    body: CanvasWritebackEpisodeShotsRequest,
) -> CanvasWritebackEpisodeShotsOut:
    """将脚本分镜节点的结构化分镜批量写入或追加至同剧指定剧集。"""
    series, _, node = await canvas_svc.get_canvas_node(db, actor, canvas_id, node_id, write=True)
    if node.type != "script" or node.ref_type is not None:
        raise BadRequestError("仅脚本分镜节点支持批量写入剧集分镜")

    episode = await db.get(DramaEpisode, body.episode_id, populate_existing=True)
    if episode is None or episode.series_id != series.id:
        raise NotFoundError("目标剧集不存在，或不属于当前短剧")

    shots = (
        [s.model_dump() for s in body.shots]
        if body.shots
        else await canvas_storyboard.load_script_shots(db, node)
    )
    if not shots:
        raise BadRequestError("脚本节点尚无结构化分镜可供写入")

    existing_shots = list(
        await db.scalars(
            select(DramaShot)
            .where(DramaShot.episode_id == episode.id)
            .order_by(DramaShot.position, DramaShot.id)
        )
    )

    limits = await get_drama_settings(db)
    total = len(shots) + (len(existing_shots) if body.mode == "append" else 0)
    if total > max(limits.max_shots_per_episode, len(existing_shots)):
        raise BadRequestError(f"每集最多 {limits.max_shots_per_episode} 条分镜")

    if body.mode == "replace":
        if existing_shots:
            shot_ids = [s.id for s in existing_shots]
            active_vid = await db.scalar(
                select(DramaShotVideo.id)
                .where(
                    DramaShotVideo.shot_id.in_(shot_ids),
                    DramaShotVideo.status.in_(("pending", "generating")),
                )
                .limit(1)
            )
            if active_vid is not None:
                raise ConflictError("目标剧集存在正在生成的分镜视频，请先取消后再覆盖分镜")
            await db.execute(delete(DramaShot).where(DramaShot.episode_id == episode.id))
            await db.flush()
        next_pos = 1
    else:
        max_pos = max((s.position for s in existing_shots), default=0)
        next_pos = max_pos + 1

    created: list[DramaShot] = []
    for item in shots:
        title = str(item.get("title") or f"镜头 {next_pos}").strip()[:200] or f"镜头 {next_pos}"
        shot_size = str(item.get("shot_size") or "中景").strip()[:100]
        camera_move = str(item.get("camera_move") or "").strip()[:100]
        visual_prompt = str(item.get("visual_prompt") or title).strip()
        video_prompt = str(item.get("video_prompt") or visual_prompt).strip()
        dialogue = str(item.get("dialogue") or "").strip()
        desc = f"{visual_prompt}\n台词：{dialogue}" if dialogue else visual_prompt
        dur = max(
            limits.shot_duration_min_seconds,
            min(limits.shot_duration_max_seconds, int(item.get("duration_seconds") or 5)),
        )
        row = DramaShot(
            episode_id=episode.id,
            position=next_pos,
            title=title,
            description=desc[:60000],
            shot_size=shot_size,
            atmosphere=camera_move,
            duration_seconds=dur,
            video_prompt=video_prompt[:60000],
        )
        db.add(row)
        created.append(row)
        next_pos += 1

    episode.revision += 1
    await db.flush()
    total_shots = int(
        await db.scalar(select(func.count()).select_from(DramaShot).where(DramaShot.episode_id == episode.id)) or 0
    )
    created_ids = [r.id for r in created]
    await db.commit()
    return CanvasWritebackEpisodeShotsOut(
        episode_id=episode.id,
        created_shot_ids=created_ids,
        total_shots=total_shots,
    )

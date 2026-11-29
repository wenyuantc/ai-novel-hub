"""成片顺序与媒体归属快照；本地合成不选择或调用 AI 模型。"""

import asyncio
from contextlib import aclosing
from pathlib import Path

from sqlalchemy import select

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.media import cleanup, ffmpeg, service
from app.models import Project
from app.models.media import MediaObject
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaShot
from app.plugins.drama.services.episodes import get_episode
from app.plugins.drama.video_models import DramaShotVideo

MAX_INPUT_BYTES = 2 * 1024**3
MAX_OUTPUT_BYTES = 2 * 1024**3


def dimensions(resolution: str, aspect_ratio: str) -> tuple[int, int]:
    short = {"480p": 480, "720p": 720, "1080p": 1080}[resolution]
    if aspect_ratio == "1:1":
        return short, short
    long = round(short * 16 / 9 / 2) * 2
    return (short, long) if aspect_ratio == "9:16" else (long, short)


def valid_media(obj: MediaObject | None, *, project_id: int, owner_id: int) -> bool:
    return bool(
        obj is not None and obj.project_id == project_id and obj.owner_user_id == owner_id
        and obj.scope == "project" and obj.plugin_id == "drama" and obj.kind == "video"
        and obj.status == "ready" and obj.deleted_at is None and obj.parent_id is None
    )


async def snapshot(db, request, *, owner_id: int, width: int, height: int) -> DramaExport:
    shots = dict((await db.execute(select(DramaShot.id, DramaShot.position).where(
        DramaShot.id.in_(request.shot_ids), DramaShot.episode_id == request.episode_id,
    ))).all())
    if len(shots) != len(request.shot_ids):
        raise NotFoundError("所选分镜不属于本集或已删除")
    versions = {row.shot_id: row for row in await db.scalars(select(DramaShotVideo).where(
        DramaShotVideo.shot_id.in_(request.shot_ids), DramaShotVideo.status == "ready",
        DramaShotVideo.is_selected.is_(True),
    ))}
    missing = [str(shots[sid] // 10) for sid in request.shot_ids if sid not in versions]
    if missing:
        raise BadRequestError("以下分镜没有选定的可用视频：" + "、".join(missing))
    ordered = [versions[sid] for sid in request.shot_ids]
    ids = [row.media_object_id for row in ordered]
    await source_objects(db, ids, project_id=request.project_id, owner_id=owner_id)
    row = DramaExport(
        episode_id=request.episode_id, shot_video_ids=[row.id for row in ordered],
        params={"object_ids": ids, "width": width, "height": height},
    )
    db.add(row)
    await db.flush()
    return row


async def source_objects(db, object_ids, *, project_id: int, owner_id: int) -> list[MediaObject]:
    objects = {row.id: row for row in await db.scalars(select(MediaObject).where(MediaObject.id.in_(object_ids)))}
    if any(not valid_media(objects.get(oid), project_id=project_id, owner_id=owner_id) for oid in object_ids):
        raise ConflictError("选定的分镜视频已删除或不可用，请重新选择")
    result = [objects[oid] for oid in object_ids]
    if sum(item.size_bytes for item in result) > MAX_INPUT_BYTES:
        raise BadRequestError("本次分镜视频总大小超过 2GB，请分批导出")
    return result


async def download(db, objects: list[MediaObject], directory: Path) -> list[Path]:
    paths = []
    total = 0
    for index, obj in enumerate(objects):
        path = directory / f"source-{index}.video"
        target = await asyncio.to_thread(path.open, "wb")
        copied = 0
        try:
            async with aclosing(await service.open_range(db, obj)) as chunks:
                async for chunk in chunks:
                    copied += len(chunk)
                    total += len(chunk)
                    if copied > obj.size_bytes or total > MAX_INPUT_BYTES:
                        raise BadRequestError("分镜视频大小异常，请重新生成后导出")
                    await asyncio.to_thread(target.write, chunk)
        finally:
            await asyncio.to_thread(target.close)
        if copied != obj.size_bytes:
            raise BadRequestError("分镜视频不完整，请重新生成后导出")
        paths.append(path)
    return paths


async def file_chunks(path: Path):
    source = await asyncio.to_thread(path.open, "rb")
    try:
        while chunk := await asyncio.to_thread(source.read, 256 * 1024):
            yield chunk
    finally:
        await asyncio.to_thread(source.close)


async def history(db, actor_id: int, episode_id: int):
    await get_episode(db, actor_id, episode_id)
    return list(await db.scalars(select(DramaExport).where(
        DramaExport.episode_id == episode_id,
    ).order_by(DramaExport.id.desc())))


async def delete_export(db, actor_id: int, export_id: int) -> None:
    episode_id = await db.scalar(select(DramaExport.episode_id).where(DramaExport.id == export_id))
    if episode_id is None:
        raise NotFoundError("成片不存在")
    series, _ = await get_episode(db, actor_id, episode_id, "content.edit")
    row = await db.get(DramaExport, export_id, populate_existing=True)
    if row is None or row.episode_id != episode_id:
        raise NotFoundError("成片不存在")
    if row.status in {"pending", "processing"}:
        raise ConflictError("请先取消正在导出的任务")
    if row.media_object_id:
        obj = await db.get(MediaObject, row.media_object_id)
        if obj is not None:
            owner_id = await db.scalar(select(Project.user_id).where(Project.id == series.project_id))
            if (obj.project_id != series.project_id or obj.owner_user_id != owner_id or obj.scope != "project"
                    or obj.plugin_id != "drama" or obj.kind != "video" or obj.parent_id is not None
                    or obj.source != "drama_export"):
                raise ConflictError("成片媒体的归属异常，无法删除")
            await cleanup.mark_deleted(db, [obj.id])
    await db.delete(row)
    await db.commit()


async def render(db, record: DramaExport, *, owner_id: int, project_id: int, output: Path):
    params = dict(record.params)
    settings = db.info["media_settings"]
    objects = await source_objects(db, params["object_ids"], project_id=project_id, owner_id=owner_id)
    paths = await download(db, objects, output.parent)
    await db.rollback()  # 编码不占数据库事务或连接上的写锁。
    await ffmpeg.concat(paths, output, width=params["width"], height=params["height"], settings=settings)
    return await ffmpeg.probe_duration(output, settings=settings)

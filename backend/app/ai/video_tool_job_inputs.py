"""视频后处理外部任务输入快照：台账仅存源视频 UUID 与冻结参数，支持签名外链与受控暂存流式上传。"""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
from contextlib import aclosing, asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.providers.lip_sync.base import mime_extension
from app.ai.providers.video_tool import (
    VideoToolOperation,
    VideoToolRequest,
    VideoToolResolution,
    video_tool_provider_type,
)
from app.core.errors import BadRequestError
from app.media import access, service, signing
from app.models.ai_external_jobs import AiExternalJob
from app.models.ai_usage import MAX_VIDEO_SECONDS

logger = logging.getLogger(__name__)

ObjectId = Annotated[str, StringConstraints(min_length=36, max_length=36)]
_STAGING_SUBDIR = ".tmp/video_tool_staging"
_ORPHAN_FALLBACK_HOURS = 4


class VideoToolInputs(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    video_object_id: ObjectId
    operation: VideoToolOperation
    duration_seconds: int = Field(ge=1, le=MAX_VIDEO_SECONDS)
    target_resolution: VideoToolResolution | None = None
    target_fps: int | None = None
    fidelity: float | None = Field(default=None, ge=0.0, le=1.0, allow_inf_nan=False)
    source_width: int | None = Field(default=None, ge=1, le=16384)
    source_height: int | None = Field(default=None, ge=1, le=16384)
    source_fps: float | None = Field(default=None, gt=0.0, le=240.0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _check_operation_fields(self):
        if self.operation == "upscale":
            if self.target_resolution is None:
                raise ValueError("视频超分必须指定目标分辨率")
            if self.target_fps is not None:
                raise ValueError("视频超分不能指定目标帧率")
        else:
            if self.target_fps != 60:
                raise ValueError("视频插帧目标帧率当前仅支持 60fps")
            if self.target_resolution is not None or self.fidelity is not None:
                raise ValueError("视频插帧不能指定超分分辨率或保真度")
        return self

    @classmethod
    def parse(cls, value) -> VideoToolInputs:
        try:
            return cls.model_validate(value)
        except ValidationError:
            raise BadRequestError("视频后处理参数或源视频素材无效") from None

    async def references(self, db: AsyncSession, actor: int, project: int | None, provider: str, model: str = ""):
        cap = video_tool_provider_type(provider).capabilities(model)
        video_obj = await access.resolve(db, self.video_object_id, actor_id=actor)
        if video_obj.kind != "video" or video_obj.parent_id or (
            video_obj.scope == "project" and video_obj.project_id != project
        ):
            raise access.missing()
        if video_obj.size_bytes > cap.max_video_bytes:
            raise BadRequestError(
                f"源视频文件超过该视频后处理服务上限（{cap.max_video_bytes // (1024 * 1024)} MB）"
            )
        if self.duration_seconds > cap.max_video_seconds:
            raise BadRequestError(f"源视频时长超过该视频后处理服务上限（{cap.max_video_seconds} 秒）")
        yield video_obj

    async def _copy_to_staging(self, db: AsyncSession, obj, dest: Path, max_bytes: int) -> None:
        total = 0
        with await asyncio.to_thread(dest.open, "wb") as handle:
            async with aclosing(await service.open_range(db, obj)) as chunks:
                async for chunk in chunks:
                    total += len(chunk)
                    if total > max_bytes:
                        raise BadRequestError("待上传的视频文件超过大小上限")
                    await asyncio.to_thread(handle.write, chunk)
        if total == 0:
            raise BadRequestError("待上传的视频文件内容为空")

    @asynccontextmanager
    async def open_request(
        self,
        sessionmaker,
        *,
        model: str,
        actor: int,
        project: int | None,
        provider: str,
        media_dir: str | Path,
        job_id: str,
        execution_key: str = "exec",
    ):
        """解析并按传输模式准备视频后处理请求；准备完毕释放 DB 会话，退出时清理暂存目录。"""
        cap = video_tool_provider_type(provider).capabilities(model)
        staging_dir: Path | None = None
        video_path: Path | None = None
        video_url: str | None = None
        video_mime = "video/mp4"
        try:
            async with sessionmaker() as db:
                objs = [obj async for obj in self.references(db, actor, project, provider, model)]
                video_obj = objs[0]
                video_mime = video_obj.mime

                if cap.input_transport in ("signed_url", "auto"):
                    signed = await signing.external_url(db, video_obj)
                    if signed:
                        video_url = signed
                    elif cap.input_transport == "signed_url":
                        raise BadRequestError("当前视频后处理服务需要公网媒体地址，请配置 PUBLIC_BASE_URL 或 S3 存储")

                if video_url is None:
                    root = staging_root(media_dir)
                    safe_exec = "".join(
                        ch for ch in (execution_key or "exec")[:24] if ch.isalnum() or ch in ("-", "_")
                    )
                    staging_dir = root / f"{job_id}-{safe_exec or 'exec'}"
                    await asyncio.to_thread(staging_dir.mkdir, parents=True, exist_ok=True)
                    meta = {
                        "job_id": job_id,
                        "execution_key": execution_key,
                        "created_at": datetime.now(UTC).isoformat(),
                    }
                    await asyncio.to_thread(
                        (staging_dir / "meta.json").write_text,
                        json.dumps(meta, ensure_ascii=False),
                        "utf-8",
                    )
                    video_path = staging_dir / f"video{mime_extension(video_obj.mime, '.mp4')}"
                    await self._copy_to_staging(db, video_obj, video_path, cap.max_video_bytes)

            yield VideoToolRequest(
                model=model,
                operation=self.operation,
                duration_seconds=self.duration_seconds,
                target_resolution=self.target_resolution,
                target_fps=self.target_fps,
                fidelity=self.fidelity,
                video_url=video_url,
                video_path=video_path,
                video_mime=video_mime,
                source_width=self.source_width,
                source_height=self.source_height,
                source_fps=self.source_fps,
            )
        finally:
            if staging_dir is not None:
                await asyncio.to_thread(shutil.rmtree, staging_dir, True)


def staging_root(media_dir: str | Path) -> Path:
    return Path(media_dir).resolve() / _STAGING_SUBDIR


async def sweep_orphan_video_tool_staging(
    db: AsyncSession,
    media_dir: str | Path,
    *,
    now: datetime | None = None,
    stale_after_seconds: int = _ORPHAN_FALLBACK_HOURS * 3600,
) -> int:
    """回收进程硬杀残留的视频后处理暂存目录（对应台账终态、缺失或超期时清理）。"""
    root = staging_root(media_dir)
    if not await asyncio.to_thread(root.is_dir):
        return 0
    current = now or datetime.now(UTC)
    cutoff = current - timedelta(seconds=stale_after_seconds)
    entries = await asyncio.to_thread(lambda: [p for p in root.iterdir() if p.is_dir()])
    if not entries:
        return 0
    terminal_states = {"succeeded", "failed", "cancelled", "expired"}
    removed = 0
    for entry in entries:
        job_id: str | None = None
        created_at: datetime | None = None
        meta_path = entry / "meta.json"
        try:
            if await asyncio.to_thread(meta_path.is_file):
                raw = json.loads(await asyncio.to_thread(meta_path.read_text, "utf-8"))
                if isinstance(raw, dict):
                    if isinstance(raw.get("job_id"), str):
                        job_id = raw["job_id"]
                    if isinstance(raw.get("created_at"), str):
                        created_at = datetime.fromisoformat(raw["created_at"])
        except (OSError, ValueError):
            pass
        if created_at is None:
            try:
                mtime = (await asyncio.to_thread(entry.stat)).st_mtime
                created_at = datetime.fromtimestamp(mtime, tz=UTC)
            except OSError:
                continue
        should_remove = created_at <= cutoff
        if not should_remove and job_id:
            state = await db.scalar(select(AiExternalJob.state).where(AiExternalJob.id == job_id))
            if state is None or state in terminal_states:
                should_remove = True
        if should_remove:
            await asyncio.to_thread(shutil.rmtree, entry, True)
            removed += 1
    if removed:
        logger.info("已清理 %d 个残留的视频后处理临时上传目录", removed)
    return removed

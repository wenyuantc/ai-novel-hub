"""对口型外部任务输入快照：台账仅存素材 UUID 与冻结参数，支持签名外链与受控暂存流式上传。"""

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

from app.ai.providers.lip_sync import (
    LipSyncFaceBox,
    LipSyncOptions,
    LipSyncRequest,
    LipSyncSyncMode,
    estimate_lip_sync_duration_seconds,
    lip_sync_provider_type,
)
from app.ai.providers.lip_sync.base import mime_extension
from app.core.errors import BadRequestError
from app.media import access, service, signing
from app.models.ai_external_jobs import AiExternalJob
from app.models.ai_usage import MAX_VIDEO_SECONDS

logger = logging.getLogger(__name__)

ObjectId = Annotated[str, StringConstraints(min_length=36, max_length=36)]
_STAGING_SUBDIR = ".tmp/lip_sync_staging"
_COPY_CHUNK_BYTES = 64 * 1024
_ORPHAN_FALLBACK_HOURS = 4


class LipSyncFaceBoxIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    x: float = Field(ge=0.0, lt=1.0, allow_inf_nan=False)
    y: float = Field(ge=0.0, lt=1.0, allow_inf_nan=False)
    w: float = Field(gt=0.0, le=1.0, allow_inf_nan=False)
    h: float = Field(gt=0.0, le=1.0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _bounds(self):
        if self.x + self.w > 1.0001 or self.y + self.h > 1.0001:
            raise ValueError("人脸区域不能超出视频画面边界")
        return self


class LipSyncInputs(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    video_object_id: ObjectId
    audio_object_id: ObjectId
    duration_seconds: int = Field(ge=1, le=MAX_VIDEO_SECONDS)
    face_box: LipSyncFaceBoxIn | None = None
    start_ms: int | None = Field(default=None, ge=0, le=3_600_000)
    end_ms: int | None = Field(default=None, gt=0, le=3_600_000)
    sync_mode: LipSyncSyncMode = "cut_off"

    @model_validator(mode="after")
    def _check_times(self):
        if self.end_ms is not None and self.end_ms <= (self.start_ms or 0):
            raise ValueError("对口型结束时间必须大于开始时间")
        return self

    @classmethod
    def parse(cls, value) -> LipSyncInputs:
        try:
            return cls.model_validate(value)
        except ValidationError:
            raise BadRequestError("对口型参数或源音视频素材无效") from None

    def to_options(self) -> LipSyncOptions:
        box = (
            LipSyncFaceBox(self.face_box.x, self.face_box.y, self.face_box.w, self.face_box.h)
            if self.face_box is not None
            else None
        )
        return LipSyncOptions(
            face_box=box,
            start_ms=self.start_ms,
            end_ms=self.end_ms,
            sync_mode=self.sync_mode,
        )

    async def references(self, db: AsyncSession, actor: int, project: int | None, provider: str, model: str = ""):
        cap = lip_sync_provider_type(provider).capabilities(model)
        video_obj = await access.resolve(db, self.video_object_id, actor_id=actor)
        if video_obj.kind != "video" or video_obj.parent_id or (
            video_obj.scope == "project" and video_obj.project_id != project
        ):
            raise access.missing()
        audio_obj = await access.resolve(db, self.audio_object_id, actor_id=actor)
        if audio_obj.kind != "audio" or audio_obj.parent_id or (
            audio_obj.scope == "project" and audio_obj.project_id != project
        ):
            raise access.missing()
        if video_obj.size_bytes > cap.max_video_bytes:
            raise BadRequestError(f"源视频文件超过该对口型服务上限（{cap.max_video_bytes // (1024 * 1024)} MB）")
        if audio_obj.size_bytes > cap.max_audio_bytes:
            raise BadRequestError(f"目标音频文件超过该对口型服务上限（{cap.max_audio_bytes // (1024 * 1024)} MB）")
        # 复核服务端基于真实素材时长计算的预计秒数，避免篡改或越界。
        expected_seconds = estimate_lip_sync_duration_seconds(
            video_obj.duration_ms,
            audio_obj.duration_ms,
            start_ms=self.start_ms,
            end_ms=self.end_ms,
            sync_mode=self.sync_mode,
        )
        if expected_seconds > cap.max_video_seconds:
            raise BadRequestError(f"预计对口型视频时长超过该服务上限（{cap.max_video_seconds} 秒）")
        yield video_obj
        yield audio_obj

    async def _copy_to_staging(self, db: AsyncSession, obj, dest: Path, max_bytes: int) -> None:
        total = 0
        with await asyncio.to_thread(dest.open, "wb") as handle:
            async with aclosing(await service.open_range(db, obj)) as chunks:
                async for chunk in chunks:
                    total += len(chunk)
                    if total > max_bytes:
                        raise BadRequestError("待上传的对口型音视频文件超过大小上限")
                    await asyncio.to_thread(handle.write, chunk)
        if total == 0:
            raise BadRequestError("待上传的对口型音视频文件内容为空")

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
        """解析并按适配器传输模式准备对口型请求；准备完毕即释放数据库会话，退出时回收暂存目录。"""
        cap = lip_sync_provider_type(provider).capabilities(model)
        staging_dir: Path | None = None
        video_path: Path | None = None
        audio_path: Path | None = None
        video_url: str | None = None
        audio_url: str | None = None
        video_mime = "video/mp4"
        audio_mime = "audio/mpeg"
        video_duration_ms: int | None = None
        audio_duration_ms: int | None = None
        try:
            async with sessionmaker() as db:
                objs = [obj async for obj in self.references(db, actor, project, provider, model)]
                video_obj, audio_obj = objs[0], objs[1]
                video_mime = video_obj.mime
                audio_mime = audio_obj.mime
                video_duration_ms = video_obj.duration_ms
                audio_duration_ms = audio_obj.duration_ms

                if cap.input_transport in ("signed_url", "auto"):
                    v_url = await signing.external_url(db, video_obj)
                    a_url = await signing.external_url(db, audio_obj)
                    if v_url and a_url:
                        video_url, audio_url = v_url, a_url
                    elif cap.input_transport == "signed_url":
                        raise BadRequestError("当前对口型服务需要公网媒体地址，请配置 PUBLIC_BASE_URL 或 S3 存储")

                if video_url is None or audio_url is None:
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
                    audio_path = staging_dir / f"audio{mime_extension(audio_obj.mime, '.mp3')}"
                    await self._copy_to_staging(db, video_obj, video_path, cap.max_video_bytes)
                    await self._copy_to_staging(db, audio_obj, audio_path, cap.max_audio_bytes)

            yield LipSyncRequest(
                model=model,
                duration_seconds=self.duration_seconds,
                video_url=video_url,
                audio_url=audio_url,
                video_path=video_path,
                audio_path=audio_path,
                video_mime=video_mime,
                audio_mime=audio_mime,
                video_duration_ms=video_duration_ms,
                audio_duration_ms=audio_duration_ms,
                options=self.to_options(),
            )
        finally:
            if staging_dir is not None:
                await asyncio.to_thread(shutil.rmtree, staging_dir, True)


def staging_root(media_dir: str | Path) -> Path:
    return Path(media_dir).resolve() / _STAGING_SUBDIR


async def sweep_orphan_lip_sync_staging(
    db: AsyncSession,
    media_dir: str | Path,
    *,
    now: datetime | None = None,
    stale_after_seconds: int = _ORPHAN_FALLBACK_HOURS * 3600,
) -> int:
    """回收进程硬杀残留的对口型暂存目录（对应台账终态、缺失或超期时清理）。"""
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
        logger.info("已清理 %d 个残留的对口型临时上传目录", removed)
    return removed

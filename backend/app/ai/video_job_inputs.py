"""台账仅保存素材 UUID。服务端按执行者权限读取图片或签发有期限的音视频外链。"""

import asyncio
from contextlib import aclosing
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator

from app.ai.images import MAX_COVER_BYTES
from app.ai.providers.base import ImageInput
from app.ai.providers.video import VideoRequest
from app.ai.references import normalize_images
from app.core.errors import BadRequestError
from app.media import access, service, signing

ObjectId = Annotated[str, StringConstraints(min_length=36, max_length=36)]


class VideoInputs(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    prompt: str = Field(min_length=1, max_length=32000)
    duration_seconds: int = Field(gt=0, le=600)
    resolution: str = Field(min_length=1, max_length=16)
    aspect_ratio: str = Field(min_length=1, max_length=16)
    image_ids: list[ObjectId] = Field(default_factory=list, max_length=16)
    first_frame_id: ObjectId | None = None
    last_frame_id: ObjectId | None = None
    video_ids: list[ObjectId] = Field(default_factory=list, max_length=16)
    audio_ids: list[ObjectId] = Field(default_factory=list, max_length=16)
    generate_audio: bool = True
    video_role: Literal["motion_ref", "style_ref"] | None = None
    camera_control: dict[str, Any] | None = None
    motion_strength: float | None = Field(default=None, ge=0.0, le=1.0, allow_inf_nan=False)
    quality_mode: Literal["std", "pro"] | None = None
    negative_prompt: str = Field(default="", max_length=2000)
    character_orientation: Literal["video", "image"] | None = None
    subject_binding: bool = False
    motion_brush: dict[str, Any] | None = None

    @field_validator("motion_strength", mode="before")
    @classmethod
    def _reject_bool_motion_strength(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("motion_strength 不能为布尔值")
        if isinstance(value, int):
            return float(value)
        return value

    @classmethod
    def parse(cls, value):
        try:
            return cls.model_validate(value)
        except ValidationError:
            raise BadRequestError("视频生成参数或参考素材列表无效") from None

    async def _read_image(self, db, obj) -> ImageInput:
        if obj.size_bytes > MAX_COVER_BYTES:
            raise BadRequestError("参考图超过 10 MB")
        buf = bytearray()
        async with aclosing(await service.open_range(db, obj)) as chunks:
            async for chunk in chunks:
                if len(buf) + len(chunk) > MAX_COVER_BYTES:
                    raise BadRequestError("参考图超过 10 MB")
                buf.extend(chunk)
        return ImageInput(bytes(buf), obj.mime)

    async def references(self, db, actor, project, provider):
        audio_ms = 0
        video_ms = self.duration_seconds * 1000
        all_image_ids = [
            oid for oid in (self.first_frame_id, self.last_frame_id, *self.image_ids) if oid is not None
        ]
        for kind, ids in (("image", all_image_ids), ("video", self.video_ids), ("audio", self.audio_ids)):
            for oid in dict.fromkeys(ids):
                obj = await access.resolve(db, oid, actor_id=actor)
                if obj.kind != kind or obj.parent_id or (obj.scope == "project" and obj.project_id != project):
                    raise access.missing()
                if kind == "audio" and provider in ("aliyun_wan", "minimax"):
                    audio_ms += obj.duration_ms or 0
                    if obj.size_bytes > 15 * 1024**2 or audio_ms > 15_000:
                        raise BadRequestError("每段参考音频上限为 15 MB，音频总时长上限为 15 秒")
                if kind == "video" and provider == "aliyun_wan":
                    video_ms += obj.duration_ms or 0
                    if video_ms > 30_000:
                        raise BadRequestError("万相的参考视频和输出视频总时长不能超过 30 秒")
                yield obj

    async def to_request(self, db, *, model, actor, project, provider):
        image_by_id: dict[str, ImageInput] = {}
        urls = {"video": [], "audio": []}
        async for obj in self.references(db, actor, project, provider):
            if obj.kind == "image":
                image_by_id[obj.id] = await self._read_image(db, obj)
            else:
                url = await signing.external_url(db, obj)
                if url is None:
                    raise BadRequestError("参考音视频需要公网媒体地址，请配置 PUBLIC_BASE_URL 或 S3 存储")
                urls[obj.kind].append(url)
        first_frame = None
        if self.first_frame_id is not None:
            (first_frame,) = await asyncio.to_thread(normalize_images, [image_by_id[self.first_frame_id]])
        last_frame = None
        if self.last_frame_id is not None:
            (last_frame,) = await asyncio.to_thread(normalize_images, [image_by_id[self.last_frame_id]])
        ref_images = [image_by_id[oid] for oid in dict.fromkeys(self.image_ids) if oid in image_by_id]
        normalized_refs = await asyncio.to_thread(normalize_images, ref_images) if ref_images else ()
        return VideoRequest(
            prompt=self.prompt,
            model=model,
            duration_seconds=self.duration_seconds,
            aspect_ratio=self.aspect_ratio,
            resolution=self.resolution,
            images=normalized_refs,
            first_frame=first_frame,
            last_frame=last_frame,
            generate_audio=self.generate_audio,
            video_urls=tuple(urls["video"]),
            audio_urls=tuple(urls["audio"]),
            video_role=self.video_role,
            camera_control=self.camera_control,
            motion_strength=self.motion_strength,
            quality_mode=self.quality_mode,
            negative_prompt=self.negative_prompt,
            character_orientation=self.character_orientation,
            subject_binding=self.subject_binding,
            motion_brush=self.motion_brush,
        )

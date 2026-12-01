"""视频任务和版本列表的 HTTP 契约。"""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.settings import DRAMA_HARD_LIMITS


class VideoStart(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    kind: Literal["drama.video"]
    shot_ids: list[PositiveId] = Field(min_length=1, max_length=DRAMA_HARD_LIMITS.max_batch_video_shots)
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = None

    @field_validator("shot_ids")
    @classmethod
    def distinct(cls, value):
        if len(value) != len(set(value)):
            raise ValueError("同一分镜只能出现一次")
        return value

    @field_validator("expected_config_instance_key")
    @classmethod
    def config_key(cls, value):
        if value is not None and str(UUID(value)) != value:
            raise ValueError("模型配置身份无效")
        return value


class VideoRequest(VideoStart):
    project_id: PositiveId
    series_id: PositiveId
    episode_id: PositiveId


class SelectVideo(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    is_selected: Literal[True]


class VideoOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    shot_id: int
    task_id: int | None
    status: Literal["pending", "generating", "ready", "failed", "cancelled"]
    media_object_id: str | None
    poster_object_id: str | None
    duration_ms: int | None
    params: dict
    error_message: str
    is_selected: bool
    created_at: datetime
    updated_at: datetime

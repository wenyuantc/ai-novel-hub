"""成片导出的公开输入与结果。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.plugins.drama.episode_schemas import PositiveId
from app.plugins.drama.settings import DRAMA_HARD_LIMITS


class MergeStart(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    kind: Literal["drama.merge"]
    shot_ids: list[PositiveId] = Field(min_length=1, max_length=DRAMA_HARD_LIMITS.max_shots_per_episode)

    @model_validator(mode="after")
    def unique_shots(self):
        if len(set(self.shot_ids)) != len(self.shot_ids):
            raise ValueError("分镜不能重复")
        return self


class MergeRequest(MergeStart):
    project_id: PositiveId
    series_id: PositiveId
    episode_id: PositiveId


class ExportOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    episode_id: int
    status: Literal["pending", "processing", "ready", "failed"]
    shot_video_ids: list[int]
    media_object_id: str | None
    duration_ms: int | None
    error_message: str
    created_at: datetime

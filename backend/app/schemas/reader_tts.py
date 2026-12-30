"""阅读器云端配音与有声书的公开契约。"""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from app.schemas.reader import ReaderEmotion
from app.schemas.task import TaskOut

type Id = Annotated[int, Field(gt=0, le=2147483647, strict=True)]
type Speaker = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
type VoiceId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
type Speed = Annotated[float, Field(ge=0.5, le=2.0, allow_inf_nan=False)]
type Fingerprint = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
type AudiobookFormat = Literal["mp3", "m4b"]


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ReaderTtsVoiceIn(_Request):
    speaker: Speaker
    voice_id: VoiceId
    voice_label: str = Field(default="", max_length=160)
    speed: Speed = 1.0
    emotion: ReaderEmotion | Literal[""] = ""


class ReaderTtsVoiceOut(ReaderTtsVoiceIn):
    model_config = ConfigDict(from_attributes=True)
    id: int
    updated_at: datetime


class ReaderTtsSettingsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    audio_config_id: int | None = None
    sentence_pause_ms: int = 220
    paragraph_pause_ms: int = 480
    revision: int = 0
    updated_at: datetime | None = None


class AudioConfigOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    name: str
    provider: str
    model: str
    is_default: bool


class VoicePreset(BaseModel):
    voice_id: str
    label: str
    gender: Literal["neutral", "male", "female"]
    style: str


class VoiceCatalogItem(BaseModel):
    provider: str
    provider_label: str
    voices: list[VoicePreset]


class ReaderCloudTtsConfigOut(BaseModel):
    settings: ReaderTtsSettingsOut
    voices: list[ReaderTtsVoiceOut]
    audio_configs: list[AudioConfigOut]
    effective_audio_source: Literal["own", "owner", "none"]
    effective_provider: str | None
    effective_model: str | None
    effective_config_label: str | None
    owner_audio_available: bool
    voice_catalog: list[VoiceCatalogItem]


class ReaderCloudTtsConfigUpdate(_Request):
    expected_revision: int = Field(ge=0)
    audio_config_id: Id | None = None
    sentence_pause_ms: int = Field(default=220, ge=0, le=2000)
    paragraph_pause_ms: int = Field(default=480, ge=0, le=3000)
    voices: list[ReaderTtsVoiceIn]

    @field_validator("voices")
    @classmethod
    def distinct_roles(cls, voices):
        if len({v.speaker for v in voices}) != len(voices):
            raise ValueError("角色不能重复")
        return voices


class ChapterCueIn(_Request):
    start: int = Field(ge=0)
    speaker: Speaker | None
    emotion: ReaderEmotion
    source: Literal["ai", "manual"]

    @field_validator("speaker")
    @classmethod
    def named_speaker(cls, speaker):
        if speaker is not None and (speaker in {"@dialogue", "@narrator"} or not speaker.isprintable()):
            raise ValueError("请填写角色姓名，未指定对白使用空值")
        return speaker


class ChapterCloudTtsCuesUpdate(_Request):
    content_hash: Fingerprint
    expected_revision: int | None = Field(None, ge=0)
    cues: list[ChapterCueIn]

    @field_validator("cues")
    @classmethod
    def distinct_starts(cls, cues):
        if len({c.start for c in cues}) != len(cues):
            raise ValueError("台词位置不能重复")
        return cues


class ChapterCueOut(BaseModel):
    start: int
    end: int
    paragraph_start: int
    text: str
    speaker: str | None
    emotion: ReaderEmotion
    source: Literal["ai", "manual", "rule"]


class TtsSegmentPlan(BaseModel):
    index: int
    paragraph_start: int
    start: int
    end: int
    text: str
    kind: Literal["narration", "dialogue"]
    speaker: str | None
    role: str
    emotion: ReaderEmotion
    voice_id: str
    speed: float
    segment_hash: str
    cached: bool = False
    media_object_id: str | None = None
    duration_ms: int | None = None


class ActiveTtsTask(BaseModel):
    id: int
    task_key: str | None
    status: Literal["queued", "running"]
    progress: int
    stage: str


class _Counts(BaseModel):
    total_segments: int
    cached_segments: int
    missing_segments: int


class ChapterCloudTtsPlanOut(_Counts):
    chapter_id: int
    content_hash: str
    cues_stale: bool
    cues_revision: int
    cues: list[ChapterCueOut]
    roles: list[str]
    estimated_missing_chars: int
    total_cached_duration_ms: int
    segments: list[TtsSegmentPlan]
    active_task: ActiveTtsTask | None = None


class ChapterCloudTtsSummaryItem(_Counts):
    chapter_id: int
    chapter_no: int
    title: str
    word_count: int
    volume_no: int | None
    volume_title: str | None
    estimated_missing_chars: int


class CloudTtsPreviewRequest(_Request):
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    voice_id: VoiceId
    emotion: ReaderEmotion = "neutral"
    speed: Speed = 1.0
    ai_config_id: Id | None = None


class CloudTtsPreviewOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    segment_hash: str
    media_object_id: str
    mime_type: str
    duration_ms: int
    cached: bool


class ChapterCloudTtsSynthesizeRequest(_Request):
    content_hash: Fingerprint | None = None
    ai_config_id: Id | None = None


class CloudTtsSynthesizeOut(_Counts):
    task: TaskOut | None
    already_cached: bool


class AudiobookExportCreateRequest(_Request):
    chapter_ids: list[Id] = Field(min_length=1, max_length=100)
    format: AudiobookFormat
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=240)] | None = None
    synthesize_missing: bool = True
    include_speaker_in_subtitles: bool = True
    ai_config_id: Id | None = None

    @field_validator("chapter_ids")
    @classmethod
    def distinct_chapters(cls, chapter_ids):
        if len(set(chapter_ids)) != len(chapter_ids):
            raise ValueError("请选择不同的章节")
        return chapter_ids


class ChapterMarkOut(BaseModel):
    chapter_id: int
    chapter_no: int
    title: str
    start_ms: int
    end_ms: int


class AudiobookExportOut(BaseModel):
    id: int
    project_id: int
    created_by_user_id: int | None
    task_id: int | None
    task_key: str | None
    title: str
    format: AudiobookFormat
    status: Literal["queued", "running", "succeeded", "failed", "cancelled"]
    chapter_ids: list[int]
    chapter_marks: list[ChapterMarkOut]
    audio_object_id: str | None
    duration_ms: int | None
    include_speaker_in_subtitles: bool
    has_srt: bool
    has_lrc: bool
    error_detail: str
    created_at: datetime
    updated_at: datetime


class AudiobookExportCreateOut(BaseModel):
    export: AudiobookExportOut
    task: TaskOut

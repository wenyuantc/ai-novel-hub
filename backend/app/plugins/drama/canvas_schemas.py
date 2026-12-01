"""短剧无限创作画布的 HTTP 契约与批量操作校验。"""

import math
import re
import unicodedata
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator, model_validator

from app.plugins.drama.episode_schemas import PositiveId, Revision, Title
from app.plugins.drama.settings import DRAMA_HARD_LIMITS

NodeType = Literal["text", "image", "video", "audio", "script", "note"]
ResultKind = Literal["text", "image", "video", "audio", "script"]
RefType = Literal["look", "scene", "prop", "shot"]
GroupColor = Literal["default", "blue", "green", "amber", "purple", "rose"]
NoteColor = GroupColor
CommentTargetType = Literal["canvas", "image", "video", "audio", "node"]
EdgeRole = Literal["default", "first_frame", "last_frame", "reference", "audio"]
ResultStatus = Literal["pending", "generating", "ready", "failed", "cancelled"]
ResultSource = Literal["generated", "uploaded", "extracted", "edited"]
ImageAspectRatio = Literal["1:1", "16:9", "9:16", "4:3", "3:4"]
VideoAspectRatio = Literal["16:9", "9:16", "1:1"]
VideoResolution = Literal["480p", "720p", "1080p"]
CandidateCount = Literal[1, 2, 4]
ShotCount = Literal[4, 6, 9, 12]
ImageEditMode = Literal["inpaint", "outpaint", "upscale", "remove_bg", "camera_angle"]
SubtitlePosition = Literal["bottom", "middle", "top"]
VideoEraseMode = Literal["ffmpeg_delogo", "external_api"]

CANVAS_TEXT_MAX = 20_000
MAX_OPS_PER_BATCH = 500
MAX_WORKFLOW_NODES = 100
MAX_WORKFLOW_EDGES = 300
MAX_WORKFLOW_GROUPS = 20


def _check_short_title(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("名称不能为空")
    if len(cleaned) > 100:
        raise ValueError("名称不能超过 100 字")
    return cleaned


def _check_workflow_key(value: str) -> str:
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 64:
        raise ValueError("模板内部标识长度须在 1 到 64 之间")
    return cleaned


def _check_finite(value: float) -> float:
    if isinstance(value, bool) or not math.isfinite(value):
        raise ValueError("坐标与尺寸必须为有限数字")
    if abs(value) > 1_000_000:
        raise ValueError("坐标超出允许范围")
    return float(value)


def _check_positive_dim(value: float) -> float:
    value = _check_finite(value)
    if value <= 0 or value > 10_000:
        raise ValueError("尺寸必须在 0 到 10000 之间")
    return value


def _check_zoom(value: float) -> float:
    value = _check_finite(value)
    if value < 0.05 or value > 10.0:
        raise ValueError("缩放比例必须在 0.05 到 10 之间")
    return value


def _check_uuid(value: str) -> str:
    try:
        parsed = UUID(value)
    except ValueError as exc:
        raise ValueError("节点 ID 必须为合法 UUID") from exc
    canonical = str(parsed)
    if canonical != value.lower():
        raise ValueError("节点 ID 必须为标准 UUID 格式")
    return canonical


FiniteFloat = Annotated[float, AfterValidator(_check_finite)]
PositiveDim = Annotated[float, AfterValidator(_check_positive_dim)]
ZoomFloat = Annotated[float, AfterValidator(_check_zoom)]
UUIDStr = Annotated[str, AfterValidator(_check_uuid)]
ShortTitle = Annotated[str, AfterValidator(_check_short_title)]
WorkflowKey = Annotated[str, AfterValidator(_check_workflow_key)]
CanvasText = Annotated[str, Field(max_length=CANVAS_TEXT_MAX)]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", from_attributes=True)


class CanvasViewport(StrictModel):
    x: FiniteFloat = 0.0
    y: FiniteFloat = 0.0
    zoom: ZoomFloat = 1.0


class CanvasNodeSettings(StrictModel):
    """节点生成参数；全部可选，未填时按节点类型与剧设置取默认。"""

    aspect_ratio: ImageAspectRatio | None = None
    duration_seconds: Annotated[int, Field(
        strict=True, ge=DRAMA_HARD_LIMITS.shot_duration_min_seconds,
        le=DRAMA_HARD_LIMITS.shot_duration_max_seconds,
    )] | None = None
    resolution: VideoResolution | None = None
    ai_config_id: PositiveId | None = None
    candidate_count: CandidateCount | None = None
    shot_count: ShotCount | None = None
    grid_cols: Literal[2, 3] | None = None
    grid_rows: Literal[2, 3] | None = None
    voice: Annotated[str, Field(max_length=64)] | None = None
    speed: Annotated[float, Field(ge=0.5, le=2.0)] | None = None
    emotion: Annotated[str, Field(max_length=32)] | None = None
    generate_audio: bool | None = None
    title: Annotated[str, Field(max_length=100)] | None = None
    color: NoteColor | None = None

    @field_validator("title", mode="before")
    @classmethod
    def clean_note_title(cls, value):
        if not isinstance(value, str):
            return value
        return "".join(c for c in value if unicodedata.category(c) != "Cc").strip()


def validate_node_settings(node_type: str, raw: dict[str, Any]) -> dict[str, Any]:
    if node_type == "note":
        if set(raw) - {"title", "color"}:
            raise ValueError("便签节点仅支持设置标题与底色")
    elif {"title", "color"} & set(raw):
        raise ValueError("仅便签节点支持设置标题与底色")
    parsed = CanvasNodeSettings.model_validate(raw)
    cleaned = parsed.model_dump(exclude_none=True)
    if node_type == "text":
        forbidden = set(cleaned) - {"ai_config_id"}
        if forbidden:
            raise ValueError("文本节点仅支持设置模型配置")
    elif node_type == "script":
        forbidden = set(cleaned) - {"ai_config_id", "shot_count", "aspect_ratio"}
        if forbidden:
            raise ValueError("脚本分镜节点仅支持设置分镜数量、画幅与模型配置")
    elif node_type == "image":
        forbidden = set(cleaned) - {"aspect_ratio", "ai_config_id", "candidate_count", "grid_cols", "grid_rows"}
        if forbidden:
            raise ValueError("图片节点仅支持设置画幅、候选张数、宫格配置与模型配置")
    elif node_type == "video":
        forbidden = set(cleaned) - {"aspect_ratio", "duration_seconds", "resolution", "ai_config_id", "generate_audio"}
        if forbidden:
            raise ValueError("视频节点仅支持设置画幅、时长、分辨率、音轨开关与模型配置")
        if "aspect_ratio" in cleaned and cleaned["aspect_ratio"] not in {"16:9", "9:16", "1:1"}:
            raise ValueError("视频节点画幅仅支持 16:9、9:16 或 1:1")
    elif node_type == "audio":
        forbidden = set(cleaned) - {"ai_config_id", "voice", "speed", "emotion"}
        if forbidden:
            raise ValueError("音频节点仅支持设置音色、语速、情绪与模型配置")
    elif node_type == "note":
        cleaned.setdefault("color", "amber")
    else:
        raise ValueError("不支持的画布节点类型")
    return cleaned


class CanvasCreate(StrictModel):
    name: Title


class CanvasPatch(StrictModel):
    name: Title
    revision: Revision | None = None


class CanvasSummaryOut(StrictModel):
    id: int
    series_id: int
    name: str
    revision: int
    node_count: int
    created_at: datetime
    updated_at: datetime


class CanvasResultOut(StrictModel):
    id: int
    node_id: str
    kind: ResultKind
    text: str
    media_object_id: str | None
    poster_object_id: str | None
    duration_ms: int | None
    job_id: str | None
    task_id: int | None
    status: ResultStatus
    params: dict[str, Any]
    error_message: str
    source: ResultSource
    created_at: datetime
    updated_at: datetime


class CanvasRefOut(StrictModel):
    ref_type: RefType
    ref_id: int
    deleted: bool
    title: str
    subtitle: str
    prompt: str
    media_object_id: str | None = None
    poster_object_id: str | None = None
    duration_ms: int | None = None
    episode_id: int | None = None


class CanvasGroupOut(StrictModel):
    id: str
    canvas_id: int
    title: str
    color: GroupColor
    x: float
    y: float
    width: float
    height: float
    created_at: datetime
    updated_at: datetime


class CanvasNodeOut(StrictModel):
    id: str
    canvas_id: int
    group_id: str | None = None
    type: NodeType
    x: float
    y: float
    width: float | None
    height: float | None
    ref_type: RefType | None
    ref_id: int | None
    text: str
    settings: dict[str, Any]
    current_result_id: int | None
    current_result: CanvasResultOut | None
    latest_result: CanvasResultOut | None
    batch_results: list[CanvasResultOut] = Field(default_factory=list)
    result_count: int
    reference: CanvasRefOut | None
    is_stale: bool = False
    stale_reason: str = ""
    created_at: datetime
    updated_at: datetime


class CanvasEdgeOut(StrictModel):
    source_id: str
    target_id: str
    role: EdgeRole = "default"


class CanvasDetailOut(StrictModel):
    id: int
    series_id: int
    project_id: int
    name: str
    viewport: CanvasViewport
    timeline: dict[str, Any] = Field(default_factory=dict)
    revision: int
    groups: list[CanvasGroupOut] = Field(default_factory=list)
    nodes: list[CanvasNodeOut]
    edges: list[CanvasEdgeOut]
    created_at: datetime
    updated_at: datetime


# ---------------- 审片批注（不递增画布 revision） ----------------


class CanvasCommentReplyCreate(StrictModel):
    body: Annotated[str, Field(min_length=1, max_length=2000)]
    operation_id: UUIDStr | None = None

    @field_validator("body", mode="before")
    @classmethod
    def clean_body(cls, value):
        if not isinstance(value, str):
            return value
        value = value.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")
        return "".join(c for c in value if c == "\n" or unicodedata.category(c) != "Cc").strip()


class CanvasCommentCreate(CanvasCommentReplyCreate):
    target_type: CommentTargetType
    node_id: UUIDStr | None = None
    result_id: PositiveId | None = None
    anchor_x: FiniteFloat | None = None
    anchor_y: FiniteFloat | None = None
    timecode_ms: Annotated[int, Field(strict=True, ge=0, le=3_600_000)] | None = None


class CanvasCommentPatch(StrictModel):
    resolved: bool


class CanvasCommentReplyOut(StrictModel):
    id: int
    canvas_id: int
    node_id: str | None
    result_id: int | None
    parent_id: int | None
    target_type: CommentTargetType
    anchor_x: float | None
    anchor_y: float | None
    timecode_ms: int | None
    body: str
    author_id: int | None
    author_name: str
    operation_id: str | None
    resolved: bool
    resolved_by_id: int | None
    resolved_by_name: str | None
    resolved_at: datetime | None
    created_at: datetime
    updated_at: datetime


class CanvasCommentThreadOut(CanvasCommentReplyOut):
    result_outdated: bool = False
    replies: list[CanvasCommentReplyOut] = Field(default_factory=list)


class CanvasCommentListOut(StrictModel):
    items: list[CanvasCommentThreadOut]
    unresolved_count: int
    total_count: int


# ---------------- 批量操作 ----------------


class OpAddGroup(StrictModel):
    op: Literal["add_group"]
    id: UUIDStr
    title: ShortTitle = "新建分组"
    color: GroupColor = "default"
    x: FiniteFloat = 0.0
    y: FiniteFloat = 0.0
    width: PositiveDim = 360.0
    height: PositiveDim = 260.0


class OpUpdateGroup(StrictModel):
    op: Literal["update_group"]
    id: UUIDStr
    title: ShortTitle | None = None
    color: GroupColor | None = None
    x: FiniteFloat | None = None
    y: FiniteFloat | None = None
    width: PositiveDim | None = None
    height: PositiveDim | None = None

    @model_validator(mode="after")
    def check_changes(self):
        changes = self.model_fields_set - {"op", "id"}
        if not changes:
            raise ValueError("分组更新至少包含一项变更")
        for non_null in ("title", "color", "x", "y", "width", "height"):
            if non_null in changes and getattr(self, non_null) is None:
                raise ValueError(f"字段 {non_null} 不能为空值")
        return self


class OpDeleteGroup(StrictModel):
    op: Literal["delete_group"]
    id: UUIDStr


class OpAddNode(StrictModel):
    op: Literal["add_node"]
    id: UUIDStr
    type: NodeType
    x: FiniteFloat = 0.0
    y: FiniteFloat = 0.0
    width: PositiveDim | None = None
    height: PositiveDim | None = None
    group_id: UUIDStr | None = None
    ref_type: RefType | None = None
    ref_id: PositiveId | None = None
    text: CanvasText = ""
    settings: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def check_ref_and_settings(self):
        if (self.ref_type is None) != (self.ref_id is None):
            raise ValueError("引用类型与引用 ID 必须同时给出或同时为空")
        if self.ref_type is not None:
            expected_type = "video" if self.ref_type == "shot" else "image"
            if self.type != expected_type:
                raise ValueError("引用节点类型与素材来源不匹配")
            if self.text or self.settings:
                raise ValueError("引用节点不能写入自定义文本或生成参数")
        else:
            self.settings = validate_node_settings(self.type, self.settings)
        return self


class OpUpdateNode(StrictModel):
    op: Literal["update_node"]
    id: UUIDStr
    x: FiniteFloat | None = None
    y: FiniteFloat | None = None
    width: PositiveDim | None = None
    height: PositiveDim | None = None
    group_id: UUIDStr | None = None
    text: CanvasText | None = None
    settings: dict[str, Any] | None = None

    @model_validator(mode="after")
    def check_changes(self):
        changes = self.model_fields_set - {"op", "id"}
        if not changes:
            raise ValueError("节点更新至少包含一项变更")
        for non_null in ("x", "y", "text", "settings"):
            if non_null in changes and getattr(self, non_null) is None:
                raise ValueError(f"字段 {non_null} 不能为空值")
        return self


class OpDeleteNode(StrictModel):
    op: Literal["delete_node"]
    id: UUIDStr


class OpAddEdge(StrictModel):
    op: Literal["add_edge"]
    source_id: UUIDStr
    target_id: UUIDStr
    role: EdgeRole = "default"


class OpUpdateEdge(StrictModel):
    op: Literal["update_edge"]
    source_id: UUIDStr
    target_id: UUIDStr
    role: EdgeRole


class OpDeleteEdge(StrictModel):
    op: Literal["delete_edge"]
    source_id: UUIDStr
    target_id: UUIDStr


class OpSetViewport(StrictModel):
    op: Literal["set_viewport"]
    x: FiniteFloat
    y: FiniteFloat
    zoom: ZoomFloat


class TimelineClipIn(StrictModel):
    id: Annotated[str, Field(min_length=1, max_length=64)]
    node_id: UUIDStr
    trim_start_ms: Annotated[int, Field(ge=0, le=3_600_000)] = 0
    trim_end_ms: Annotated[int, Field(gt=0, le=3_600_000)] | None = None
    mute: bool = False
    transition: Literal["cut", "fade", "dissolve"] = "cut"
    transition_ms: Annotated[int, Field(ge=0, le=3000)] = 400

    @model_validator(mode="after")
    def check_trim(self):
        if self.trim_end_ms is not None and self.trim_end_ms <= self.trim_start_ms:
            raise ValueError("裁剪结束时间必须大于开始时间")
        return self


class TimelineAudioTrackIn(StrictModel):
    id: Annotated[str, Field(min_length=1, max_length=64)]
    node_id: UUIDStr
    track_type: Literal["voiceover", "bgm", "sfx"] = "voiceover"
    offset_ms: Annotated[int, Field(ge=0, le=3_600_000)] = 0
    volume: Annotated[float, Field(ge=0.0, le=2.0)] = 1.0
    fade_in_ms: Annotated[int, Field(ge=0, le=10_000)] = 0
    fade_out_ms: Annotated[int, Field(ge=0, le=10_000)] = 0
    loop: bool = False


class TimelineSubtitleIn(StrictModel):
    id: Annotated[str, Field(min_length=1, max_length=64)]
    text: Annotated[str, Field(min_length=1, max_length=1000)]
    start_ms: Annotated[int, Field(strict=True, ge=0, le=3_600_000)]
    end_ms: Annotated[int, Field(strict=True, gt=0, le=3_600_000)]
    speaker: Annotated[str, Field(max_length=64)] = ""
    font_size: Annotated[int, Field(strict=True, ge=12, le=96)] = 24
    color: str = "#FFFFFF"
    outline_color: str = "#000000"
    position: SubtitlePosition = "bottom"
    margin_v: Annotated[int, Field(strict=True, ge=0, le=360)] = 36
    bg_opacity: Annotated[float, Field(ge=0.0, le=1.0, allow_inf_nan=False)] = 0.0

    @field_validator("id", mode="before")
    @classmethod
    def clean_id(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("text", "speaker", mode="before")
    @classmethod
    def clean_text(cls, value):
        if not isinstance(value, str):
            return value
        value = value.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")
        return "".join(c for c in value if c == "\n" or unicodedata.category(c) != "Cc").strip()

    @field_validator("color", "outline_color")
    @classmethod
    def check_color(cls, value: str) -> str:
        if re.fullmatch(r"#[0-9a-fA-F]{6}", value) is None:
            raise ValueError("字幕颜色必须为 #RRGGBB 格式")
        return value.upper()

    @model_validator(mode="after")
    def check_times(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("字幕结束时间必须大于开始时间")
        return self


class CanvasTimelineIn(StrictModel):
    clips: list[TimelineClipIn] = Field(default_factory=list, max_length=200)
    audio_tracks: list[TimelineAudioTrackIn] = Field(default_factory=list, max_length=50)
    subtitles: list[TimelineSubtitleIn] = Field(default_factory=list, max_length=500)


class OpSetTimeline(StrictModel):
    op: Literal["set_timeline"]
    timeline: CanvasTimelineIn


class OpSetCurrentResult(StrictModel):
    op: Literal["set_current_result"]
    node_id: UUIDStr
    result_id: PositiveId | None


CanvasOp = Annotated[
    OpAddGroup
    | OpUpdateGroup
    | OpDeleteGroup
    | OpAddNode
    | OpUpdateNode
    | OpDeleteNode
    | OpAddEdge
    | OpUpdateEdge
    | OpDeleteEdge
    | OpSetViewport
    | OpSetTimeline
    | OpSetCurrentResult,
    Field(discriminator="op"),
]


class CanvasOpsRequest(StrictModel):
    revision: Revision
    ops: list[CanvasOp] = Field(min_length=1, max_length=MAX_OPS_PER_BATCH)


class CanvasRunRequest(StrictModel):
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )
    count: CandidateCount = 1


class CanvasExtractFrameRequest(StrictModel):
    position: Literal["first", "last"] | Annotated[float, Field(ge=0.0, le=3600.0)] = "last"
    spawn_next_video: bool = True
    predict_next_prompt: bool = False
    ai_config_id: PositiveId | None = None


class CanvasExtractFrameOut(StrictModel):
    image_node_id: str
    video_node_id: str | None = None
    media_object_id: str
    predicted_prompt: str = ""
    canvas: CanvasDetailOut


class CanvasDuplicateRequest(StrictModel):
    id: UUIDStr | None = None
    x: FiniteFloat | None = None
    y: FiniteFloat | None = None


class CanvasPromoteRequest(StrictModel):
    target_type: RefType
    target_id: PositiveId
    result_id: PositiveId | None = None
    select: bool = False

    @field_validator("target_id")
    @classmethod
    def check_target_id(cls, value: int) -> int:
        if value <= 0:
            raise ValueError("目标 ID 必须为正整数")
        return value


class CanvasPromoteOut(StrictModel):
    target_type: RefType
    target_id: int
    asset_image_id: int | None = None
    shot_video_id: int | None = None
    media_object_id: str
    poster_object_id: str | None = None
    is_selected: bool = False


# ---------------- 脚本/9宫格分镜与批量回写 ----------------


class ScriptShotItem(StrictModel):
    index: Annotated[int, Field(ge=1, le=200)] = 1
    title: Annotated[str, Field(max_length=200)] = ""
    shot_size: Annotated[str, Field(max_length=100)] = "中景"
    camera_move: Annotated[str, Field(max_length=100)] = "固定"
    visual_prompt: Annotated[str, Field(max_length=4000)] = ""
    video_prompt: Annotated[str, Field(max_length=4000)] = ""
    dialogue: Annotated[str, Field(max_length=2000)] = ""
    duration_seconds: Annotated[int, Field(
        ge=DRAMA_HARD_LIMITS.shot_duration_min_seconds, le=DRAMA_HARD_LIMITS.shot_duration_max_seconds,
    )] = 5


class CanvasScriptShotsUpdate(StrictModel):
    shots: list[ScriptShotItem] = Field(min_length=1, max_length=24)


class CanvasGenerateGridRequest(StrictModel):
    cols: Literal[2, 3] = 3
    rows: Literal[2, 3] = 3
    aspect_ratio: ImageAspectRatio | None = None
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )
    ref_node_ids: list[UUIDStr] = Field(default_factory=list, max_length=8)
    auto_run: bool = True


class CanvasGenerateGridOut(StrictModel):
    grid_node_id: str
    cols: int
    rows: int
    prompt: str
    task_id: int | None = None
    task_key: str | None = None
    canvas: CanvasDetailOut


class CanvasSplitGridRequest(StrictModel):
    cols: Literal[2, 3] = 3
    rows: Literal[2, 3] = 3
    trim_margin_ratio: Annotated[float, Field(ge=0.0, le=0.08)] = 0.02
    spawn_videos: bool = True
    script_node_id: UUIDStr | None = None
    group_title: ShortTitle | None = None


class CanvasSplitGridOut(StrictModel):
    group_id: str
    image_node_ids: list[str]
    video_node_ids: list[str]
    canvas: CanvasDetailOut


class CanvasExpandShotsRequest(StrictModel):
    ref_node_ids: list[UUIDStr] = Field(default_factory=list, max_length=8)
    include_audio: bool = False
    group_title: ShortTitle | None = None


class CanvasExpandShotsOut(StrictModel):
    group_id: str
    created_node_ids: list[str]
    canvas: CanvasDetailOut


class CanvasWritebackEpisodeShotsRequest(StrictModel):
    episode_id: PositiveId
    mode: Literal["append", "replace"] = "append"
    shots: list[ScriptShotItem] | None = Field(default=None, max_length=24)


class CanvasWritebackEpisodeShotsOut(StrictModel):
    episode_id: int
    created_shot_ids: list[int]
    total_shots: int


# ---------------- 图像精修工坊与 3D 导演机位台 ----------------


class CanvasImageEditRequest(StrictModel):
    mode: ImageEditMode
    prompt: Annotated[str, Field(max_length=4000)] = ""
    result_id: PositiveId | None = None
    output_mode: Literal["new_version", "new_node"] = "new_version"
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )
    aspect_ratio: ImageAspectRatio | None = None
    # Inpaint 涂抹蒙版（data:image/png;base64,...）
    mask_data_url: Annotated[str, Field(max_length=4_000_000)] | None = None
    # Outpaint 四周外扩比例（0~0.5）
    pad_left: Annotated[float, Field(ge=0.0, le=0.5)] = 0.0
    pad_right: Annotated[float, Field(ge=0.0, le=0.5)] = 0.0
    pad_top: Annotated[float, Field(ge=0.0, le=0.5)] = 0.0
    pad_bottom: Annotated[float, Field(ge=0.0, le=0.5)] = 0.0
    # 3D 导演机位参数
    yaw: Annotated[float, Field(ge=-180.0, le=180.0)] = 0.0
    pitch: Annotated[float, Field(ge=-45.0, le=60.0)] = 0.0
    shot_size: Literal["extreme_wide", "wide", "medium", "close_up", "extreme_close_up"] = "medium"
    focal: Literal["24mm", "35mm", "50mm", "85mm"] = "50mm"
    keep_subject: bool = True


class CanvasImageEditOut(StrictModel):
    node_id: str
    task_id: int
    task_key: str
    mode: ImageEditMode
    canvas: CanvasDetailOut | None = None


class CanvasSourceEpisodeOut(StrictModel):
    id: int
    number: int
    title: str
    shot_count: int = 0
    text: str = ""


class CanvasSourceChapterOut(StrictModel):
    id: int
    chapter_no: int
    title: str
    text: str = ""


# ---------------- 素材侧栏源列表 ----------------


class CanvasSourceLookOut(StrictModel):
    id: int
    character_id: int
    character_name: str
    name: str
    is_default: bool
    image_prompt: str
    media_object_id: str | None


class CanvasSourceSceneOut(StrictModel):
    id: int
    location: str
    time_of_day: str
    image_prompt: str
    media_object_id: str | None


class CanvasSourcePropOut(StrictModel):
    id: int
    name: str
    category: str
    image_prompt: str
    media_object_id: str | None


class CanvasSourceShotOut(StrictModel):
    id: int
    episode_id: int
    episode_number: int
    episode_title: str
    position: int
    title: str
    video_prompt: str
    media_object_id: str | None
    poster_object_id: str | None
    duration_ms: int | None


class CanvasSourcesOut(StrictModel):
    looks: list[CanvasSourceLookOut]
    scenes: list[CanvasSourceSceneOut]
    props: list[CanvasSourcePropOut]
    shots: list[CanvasSourceShotOut]
    episodes: list[CanvasSourceEpisodeOut] = Field(default_factory=list)
    chapters: list[CanvasSourceChapterOut] = Field(default_factory=list)


# ---------------- 个人跨剧工作流模板 ----------------


class CanvasWorkflowGroupItem(StrictModel):
    key: WorkflowKey
    title: ShortTitle = "新建分组"
    color: GroupColor = "default"
    x: FiniteFloat = 0.0
    y: FiniteFloat = 0.0
    width: PositiveDim = 360.0
    height: PositiveDim = 260.0


class CanvasWorkflowNodeItem(StrictModel):
    key: WorkflowKey
    type: NodeType
    x: FiniteFloat = 0.0
    y: FiniteFloat = 0.0
    width: PositiveDim | None = None
    height: PositiveDim | None = None
    text: CanvasText = ""
    settings: dict[str, Any] = Field(default_factory=dict)
    group_key: WorkflowKey | None = None

    @model_validator(mode="after")
    def sanitize_settings(self):
        cleaned = (
            self.settings
            if self.type == "note"
            else {k: v for k, v in self.settings.items() if k != "ai_config_id"}
        )
        self.settings = validate_node_settings(self.type, cleaned)
        return self


class CanvasWorkflowEdgeItem(StrictModel):
    source_key: WorkflowKey
    target_key: WorkflowKey
    role: EdgeRole = "default"


class CanvasWorkflowGraph(StrictModel):
    nodes: list[CanvasWorkflowNodeItem] = Field(min_length=1, max_length=MAX_WORKFLOW_NODES)
    edges: list[CanvasWorkflowEdgeItem] = Field(default_factory=list, max_length=MAX_WORKFLOW_EDGES)
    groups: list[CanvasWorkflowGroupItem] = Field(default_factory=list, max_length=MAX_WORKFLOW_GROUPS)


class CanvasWorkflowCreate(StrictModel):
    name: ShortTitle
    description: Annotated[str, Field(max_length=500)] = ""
    graph: CanvasWorkflowGraph

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: str) -> str:
        return value.strip()


class CanvasWorkflowPatch(StrictModel):
    name: ShortTitle | None = None
    description: Annotated[str, Field(max_length=500)] | None = None

    @field_validator("description")
    @classmethod
    def clean_description(cls, value: str | None) -> str | None:
        return value.strip() if value is not None else None

    @model_validator(mode="after")
    def check_changes(self):
        changes = self.model_fields_set
        if not changes:
            raise ValueError("模板更新至少包含一项变更")
        for field in ("name", "description"):
            if field in changes and getattr(self, field) is None:
                raise ValueError(f"字段 {field} 不能为空值")
        return self


class CanvasWorkflowOut(StrictModel):
    id: int
    name: str
    description: str
    graph: CanvasWorkflowGraph
    node_count: int
    edge_count: int
    group_count: int
    created_at: datetime
    updated_at: datetime


# ---------------- M5 画布时间线多轨导出 ----------------


class CanvasExportCreate(StrictModel):
    subtitles: list[TimelineSubtitleIn] | None = Field(default=None, max_length=500)
    clips: list[TimelineClipIn] | None = Field(default=None, max_length=200)
    audio_tracks: list[TimelineAudioTrackIn] | None = Field(default=None, max_length=50)
    resolution: VideoResolution | None = None
    aspect_ratio: VideoAspectRatio | None = None


class CanvasExportTaskRequest(StrictModel):
    subtitles: list[TimelineSubtitleIn] = Field(default_factory=list, max_length=500)
    project_id: PositiveId
    series_id: PositiveId
    canvas_id: PositiveId
    clips: list[TimelineClipIn] = Field(min_length=1, max_length=200)
    audio_tracks: list[TimelineAudioTrackIn] = Field(default_factory=list, max_length=50)
    resolution: VideoResolution = "720p"
    aspect_ratio: VideoAspectRatio = "16:9"


class CanvasExportOut(StrictModel):
    id: int
    canvas_id: int
    task_id: int | None
    status: Literal["pending", "processing", "ready", "failed"]
    params: dict[str, Any]
    media_object_id: str | None
    duration_ms: int | None
    error_message: str
    created_at: datetime
    updated_at: datetime


# ---------------- 视频字幕与水印擦除 ----------------


class VideoEraseRegion(StrictModel):
    x: Annotated[float, Field(ge=0.0, lt=1.0, allow_inf_nan=False)]
    y: Annotated[float, Field(ge=0.0, lt=1.0, allow_inf_nan=False)]
    w: Annotated[float, Field(gt=0.0, le=1.0, allow_inf_nan=False)]
    h: Annotated[float, Field(gt=0.0, le=1.0, allow_inf_nan=False)]

    @model_validator(mode="after")
    def check_bounds(self):
        if self.x + self.w > 1.0001 or self.y + self.h > 1.0001:
            raise ValueError("擦除区域不能超出视频边界")
        self.w = min(self.w, 1.0 - self.x)
        self.h = min(self.h, 1.0 - self.y)
        return self


class CanvasVideoEraseRequest(StrictModel):
    mode: VideoEraseMode = "ffmpeg_delogo"
    regions: list[VideoEraseRegion] = Field(min_length=1, max_length=8)
    result_id: PositiveId | None = None
    output_mode: Literal["new_version", "new_node"] = "new_version"
    start_ms: Annotated[int, Field(strict=True, ge=0, le=3_600_000)] | None = None
    end_ms: Annotated[int, Field(strict=True, gt=0, le=3_600_000)] | None = None
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )
    mask_data_url: Annotated[str, Field(max_length=4_000_000)] | None = None

    @model_validator(mode="after")
    def check_times(self):
        if self.end_ms is not None and self.end_ms <= (self.start_ms or 0):
            raise ValueError("擦除结束时间必须大于开始时间")
        return self


class CanvasVideoEraseOut(StrictModel):
    node_id: str
    task_id: int
    task_key: str
    mode: VideoEraseMode
    canvas: CanvasDetailOut | None = None


class CanvasVideoEraseCapabilitiesOut(StrictModel):
    ffmpeg_delogo: bool
    deployment_external_api: bool
    supports_openai_compat_config: bool = True

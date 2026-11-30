"""短剧无限创作画布的 HTTP 契约与批量操作校验。"""

import math
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator, model_validator

from app.plugins.drama.episode_schemas import PositiveId, Revision, Title

NodeType = Literal["text", "image", "video"]
RefType = Literal["look", "scene", "prop", "shot"]
GroupColor = Literal["default", "blue", "green", "amber", "purple", "rose"]
ResultStatus = Literal["pending", "generating", "ready", "failed", "cancelled"]
ResultSource = Literal["generated", "uploaded"]
ImageAspectRatio = Literal["1:1", "16:9", "9:16", "4:3", "3:4"]
VideoAspectRatio = Literal["16:9", "9:16", "1:1"]
VideoResolution = Literal["480p", "720p", "1080p"]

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
    duration_seconds: Annotated[int, Field(strict=True, ge=2, le=30)] | None = None
    resolution: VideoResolution | None = None
    ai_config_id: PositiveId | None = None


def validate_node_settings(node_type: str, raw: dict[str, Any]) -> dict[str, Any]:
    parsed = CanvasNodeSettings.model_validate(raw)
    cleaned = parsed.model_dump(exclude_none=True)
    if node_type == "text":
        forbidden = set(cleaned) - {"ai_config_id"}
        if forbidden:
            raise ValueError("文本节点仅支持设置模型配置")
    elif node_type == "image":
        forbidden = set(cleaned) - {"aspect_ratio", "ai_config_id"}
        if forbidden:
            raise ValueError("图片节点仅支持设置画幅与模型配置")
    elif node_type == "video":
        if "aspect_ratio" in cleaned and cleaned["aspect_ratio"] not in {"16:9", "9:16", "1:1"}:
            raise ValueError("视频节点画幅仅支持 16:9、9:16 或 1:1")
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
    kind: NodeType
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
    result_count: int
    reference: CanvasRefOut | None
    created_at: datetime
    updated_at: datetime


class CanvasEdgeOut(StrictModel):
    source_id: str
    target_id: str


class CanvasDetailOut(StrictModel):
    id: int
    series_id: int
    project_id: int
    name: str
    viewport: CanvasViewport
    revision: int
    groups: list[CanvasGroupOut] = Field(default_factory=list)
    nodes: list[CanvasNodeOut]
    edges: list[CanvasEdgeOut]
    created_at: datetime
    updated_at: datetime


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


class OpDeleteEdge(StrictModel):
    op: Literal["delete_edge"]
    source_id: UUIDStr
    target_id: UUIDStr


class OpSetViewport(StrictModel):
    op: Literal["set_viewport"]
    x: FiniteFloat
    y: FiniteFloat
    zoom: ZoomFloat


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
    | OpDeleteEdge
    | OpSetViewport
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


class CanvasDuplicateRequest(StrictModel):
    id: UUIDStr | None = None
    x: FiniteFloat | None = None
    y: FiniteFloat | None = None


class CanvasPromoteRequest(StrictModel):
    target_type: RefType
    target_id: PositiveId
    result_id: PositiveId | None = None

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
        cleaned = {k: v for k, v in (self.settings or {}).items() if k != "ai_config_id"}
        self.settings = validate_node_settings(self.type, cleaned)
        return self


class CanvasWorkflowEdgeItem(StrictModel):
    source_key: WorkflowKey
    target_key: WorkflowKey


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

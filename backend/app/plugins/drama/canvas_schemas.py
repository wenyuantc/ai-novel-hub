"""短剧无限创作画布的 HTTP 契约与批量操作校验。"""

import math
import re
import unicodedata
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field, field_validator, model_validator

from app.plugins.drama.episode_schemas import ConfigId, PositiveId, Revision, Title
from app.plugins.drama.services.canvas_stage3d import (
    Stage3DSettings,
    default_stage3d_settings,
    dump_stage3d_settings,
    strip_stage3d_series_bindings,
)
from app.plugins.drama.settings import DRAMA_HARD_LIMITS
from app.schemas.task import TaskOut

NodeType = Literal["text", "image", "video", "audio", "script", "note", "stage3d"]
ResultKind = Literal["text", "image", "video", "audio", "script"]
RefType = Literal["look", "scene", "prop", "shot"]
GroupColor = Literal["default", "blue", "green", "amber", "purple", "rose"]
NoteColor = GroupColor
CommentTargetType = Literal["canvas", "image", "video", "audio", "node"]
EdgeRole = Literal["default", "first_frame", "last_frame", "reference", "audio", "motion_ref", "style_ref"]
VideoCameraPreset = Literal[
    "none", "simple", "down_back", "forward_up", "right_turn_forward", "left_turn_forward"
]
VideoQualityMode = Literal["std", "pro"]
CharacterOrientation = Literal["video", "image"]
ResultStatus = Literal["pending", "generating", "ready", "failed", "cancelled"]
ResultSource = Literal["generated", "uploaded", "extracted", "edited", "rendered"]
ImageAspectRatio = Literal["1:1", "16:9", "9:16", "4:3", "3:4"]
VideoAspectRatio = Literal["16:9", "9:16", "1:1"]
VideoResolution = Literal["480p", "720p", "1080p"]
CandidateCount = Literal[1, 2, 4]
ShotCount = Literal[4, 6, 9, 12]
ImageEditMode = Literal["inpaint", "outpaint", "upscale", "remove_bg", "camera_angle", "lighting"]
ImageEditEngine = Literal["model", "tool"]
UpscaleScale = Literal[2, 4]
CharacterSheetMode = Literal["turnaround_3view", "expression_2x2"]
LightingPresetKey = Literal["custom", "rembrandt", "butterfly", "cyber_neon", "golden_hour", "low_key"]
LightingContrastRatio = Literal["1:1", "2:1", "4:1", "8:1", "16:1"]
LightingGelColor = Literal["none", "warm_amber", "cool_blue", "cyan", "magenta", "red", "emerald"]
SubtitlePosition = Literal["bottom", "middle", "top"]
VideoEraseMode = Literal["ffmpeg_delogo", "external_api"]
VideoNodeMode = Literal["generate", "lip_sync"]
AudioNodeMode = Literal["tts", "bgm", "sfx"]
LipSyncSyncMode = Literal["cut_off", "loop", "bounce", "silence"]
VALID_GRID_SHAPES: frozenset[tuple[int, int]] = frozenset({(3, 1), (2, 2), (2, 3), (3, 2), (3, 3)})
AUDIO_BGM_MIN_SECONDS = 3.0
AUDIO_BGM_MAX_SECONDS = 300.0
AUDIO_SFX_MIN_SECONDS = 0.5
AUDIO_SFX_MAX_SECONDS = 30.0
_VALID_AUDIO_MODES: frozenset[str] = frozenset({"tts", "bgm", "sfx"})


def resolve_audio_result_mode(result_or_params: Any) -> AudioNodeMode:
    """读取音频结果冻结的模式（tts/bgm/sfx）；历史旧结果缺省返回 tts。"""
    params = (
        result_or_params
        if isinstance(result_or_params, dict)
        else getattr(result_or_params, "params", None)
    )
    if isinstance(params, dict):
        raw = params.get("audio_mode")
        if raw in _VALID_AUDIO_MODES:
            return raw  # type: ignore[return-value]
    return "tts"


def resolve_audio_result_loop(result_or_params: Any) -> bool:
    """读取音频结果冻结的 SFX loop 参数（不回退读取节点当前可变设置）。"""
    params = (
        result_or_params
        if isinstance(result_or_params, dict)
        else getattr(result_or_params, "params", None)
    )
    if isinstance(params, dict):
        opts = params.get("audio_options")
        if isinstance(opts, dict) and isinstance(opts.get("loop"), bool):
            return opts["loop"]
        if isinstance(params.get("loop"), bool):
            return params["loop"]
    return False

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


def _check_angle(value: float, lo: float, hi: float, label: str) -> float:
    if isinstance(value, bool) or not math.isfinite(value):
        raise ValueError(f"{label}必须为有限数字")
    val = float(value)
    if val < lo or val > hi:
        raise ValueError(f"{label}必须在 {lo:g} 到 {hi:g} 之间")
    return val


def _check_azimuth(value: float) -> float:
    return _check_angle(value, -180.0, 180.0, "光源方位角")


def _check_elevation(value: float) -> float:
    return _check_angle(value, -30.0, 85.0, "光源俯仰角")


def _clean_short_label(value: str) -> str:
    cleaned = "".join(c for c in value if unicodedata.category(c) != "Cc").strip()
    if not cleaned:
        raise ValueError("标签不能为空")
    if len(cleaned) > 32:
        raise ValueError("标签不能超过 32 字")
    return cleaned


AzimuthFloat = Annotated[
    float,
    Field(strict=True, ge=-180.0, le=180.0, allow_inf_nan=False),
    AfterValidator(_check_azimuth),
]
ElevationFloat = Annotated[
    float,
    Field(strict=True, ge=-30.0, le=85.0, allow_inf_nan=False),
    AfterValidator(_check_elevation),
]
ExpressionLabel = Annotated[str, AfterValidator(_clean_short_label)]


class CanvasLightSource(StrictModel):
    """单盏影视灯具结构化参数（方位角、俯仰高度、光强、色温与可选色纸）。"""

    enabled: bool = True
    azimuth: AzimuthFloat = 45.0
    elevation: ElevationFloat = 35.0
    intensity: Annotated[int, Field(strict=True, ge=0, le=100)] = 85
    kelvin: Annotated[int, Field(strict=True, ge=2700, le=8000)] = 5600
    gel: LightingGelColor = "none"


class CanvasLightingSettings(StrictModel):
    """电影三点布光（Key/Fill/Rim）与明暗光比结构化配置。"""

    preset: LightingPresetKey = "custom"
    contrast_ratio: LightingContrastRatio = "4:1"
    ambient_kelvin: Annotated[int, Field(strict=True, ge=2700, le=8000)] = 5600
    key: CanvasLightSource = Field(
        default_factory=lambda: CanvasLightSource(
            enabled=True, azimuth=45.0, elevation=35.0, intensity=90, kelvin=4500, gel="none"
        )
    )
    fill: CanvasLightSource = Field(
        default_factory=lambda: CanvasLightSource(
            enabled=True, azimuth=-50.0, elevation=15.0, intensity=40, kelvin=5600, gel="none"
        )
    )
    rim: CanvasLightSource = Field(
        default_factory=lambda: CanvasLightSource(
            enabled=True, azimuth=-135.0, elevation=45.0, intensity=70, kelvin=6800, gel="none"
        )
    )
    keep_subject: bool = True

    @model_validator(mode="after")
    def check_at_least_one_light(self):
        if not any(light.enabled and light.intensity > 0 for light in (self.key, self.fill, self.rim)):
            raise ValueError("电影布光至少需要启用一盏光强大于 0 的光源")
        return self


class CanvasFaceBox(StrictModel):
    """对口型归一化人脸/角色区域矩形（严格有限浮点数，拒绝布尔与非有限值）。"""

    x: Annotated[float, Field(strict=True, ge=0.0, lt=1.0, allow_inf_nan=False)]
    y: Annotated[float, Field(strict=True, ge=0.0, lt=1.0, allow_inf_nan=False)]
    w: Annotated[float, Field(strict=True, gt=0.0, le=1.0, allow_inf_nan=False)]
    h: Annotated[float, Field(strict=True, gt=0.0, le=1.0, allow_inf_nan=False)]

    @model_validator(mode="after")
    def check_bounds(self):
        if self.x + self.w > 1.0001 or self.y + self.h > 1.0001:
            raise ValueError("人脸区域不能超出视频画面边界")
        self.w = min(float(self.w), 1.0 - float(self.x))
        self.h = min(float(self.h), 1.0 - float(self.y))
        return self


class CanvasLipSyncSettings(StrictModel):
    """视频节点对口型纯参数配置（绝不保存节点 UUID 或结果 ID，天然兼容工作流与单书备份）。"""

    face_box: CanvasFaceBox | None = None
    start_ms: Annotated[int, Field(strict=True, ge=0, le=3_600_000)] | None = None
    end_ms: Annotated[int, Field(strict=True, gt=0, le=3_600_000)] | None = None
    sync_mode: LipSyncSyncMode = "cut_off"

    @model_validator(mode="after")
    def check_times(self):
        if self.end_ms is not None and self.end_ms <= (self.start_ms or 0):
            raise ValueError("对口型结束时间必须大于开始时间")
        return self


def _strict_finite_number(value: Any) -> int | float | None:
    """在 Pydantic 类型转换前显式拒绝 bool、字符串与非有限浮点，防止隐式强转。"""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("数值参数必须为有效数字，不能为布尔值或字符串")
    if not math.isfinite(value):
        raise ValueError("数值参数必须为有限数字")
    return value


def _check_camera_axis(value: float) -> float:
    return _check_angle(value, -10.0, 10.0, "运镜轴数值")


StrictFiniteDuration = Annotated[int | float, BeforeValidator(_strict_finite_number)]
StrictBool = Annotated[bool, Field(strict=True)]
StyleTag = Annotated[str, AfterValidator(_clean_short_label)]
CameraAxisFloat = Annotated[
    float,
    Field(strict=True, ge=-10.0, le=10.0, allow_inf_nan=False),
    AfterValidator(_check_camera_axis),
]
NormFloat = Annotated[float, Field(strict=True, ge=0.0, le=1.0, allow_inf_nan=False)]
MotionBrushRadiusFloat = Annotated[float, Field(strict=True, ge=0.005, le=0.25, allow_inf_nan=False)]
MotionBrushColorIndex = Annotated[int, Field(strict=True, ge=0, le=5)]
MAX_MOTION_BRUSH_TOTAL_POINTS = 4000


class CanvasMotionBrushStroke(StrictModel):
    """运动笔刷单笔归一化涂抹路径。"""

    radius: MotionBrushRadiusFloat
    points: list[tuple[NormFloat, NormFloat]] = Field(min_length=1, max_length=256)


class CanvasMotionBrushPoint(StrictModel):
    """三次贝塞尔运动轨迹锚点（归一化 [0, 1] 坐标，可选入/出控制柄）。"""

    x: NormFloat
    y: NormFloat
    cp_in: tuple[NormFloat, NormFloat] | None = None
    cp_out: tuple[NormFloat, NormFloat] | None = None


class CanvasMotionBrushRegion(StrictModel):
    """单组运动主体：涂抹选区 + 三次贝塞尔轨迹（每节点 1–6 组）。"""

    id: Annotated[str, Field(min_length=1, max_length=32)]
    color_index: MotionBrushColorIndex
    mask_strokes: list[CanvasMotionBrushStroke] = Field(min_length=1, max_length=64)
    trajectory: list[CanvasMotionBrushPoint] = Field(min_length=2, max_length=16)

    @field_validator("id", mode="before")
    @classmethod
    def _clean_region_id(cls, value: Any) -> Any:
        if isinstance(value, str):
            cleaned = value.strip()
            if not cleaned:
                raise ValueError("运动笔刷区域 ID 不能为空")
            return cleaned
        return value


class CanvasMotionBrushSettings(StrictModel):
    """视频节点首帧运动轨迹笔刷配置（分辨率无关，持久化到 settings.motion_brush）。"""

    regions: list[CanvasMotionBrushRegion] = Field(min_length=1, max_length=6)
    static_strokes: list[CanvasMotionBrushStroke] = Field(default_factory=list, max_length=64)

    @model_validator(mode="after")
    def check_uniqueness_and_budget(self):
        seen: set[str] = set()
        total_points = 0
        for region in self.regions:
            if region.id in seen:
                raise ValueError("运动笔刷区域 ID 不能重复")
            seen.add(region.id)
            for stroke in region.mask_strokes:
                total_points += len(stroke.points)
            total_points += len(region.trajectory)
        for stroke in self.static_strokes:
            total_points += len(stroke.points)
        if total_points > MAX_MOTION_BRUSH_TOTAL_POINTS:
            raise ValueError(f"运动笔刷总坐标点数超过上限（{MAX_MOTION_BRUSH_TOTAL_POINTS} 点），请简化笔画")
        return self


class CanvasCameraControlSettings(StrictModel):
    """视频原生运镜控制参数（支持预设运镜与 6 轴自定义微调）。"""

    preset: VideoCameraPreset = "none"
    horizontal: CameraAxisFloat = 0.0
    vertical: CameraAxisFloat = 0.0
    pan: CameraAxisFloat = 0.0
    tilt: CameraAxisFloat = 0.0
    roll: CameraAxisFloat = 0.0
    zoom: CameraAxisFloat = 0.0

    @model_validator(mode="after")
    def check_axes(self):
        axes = (self.horizontal, self.vertical, self.pan, self.tilt, self.roll, self.zoom)
        if self.preset == "simple":
            if not any(float(v) != 0.0 for v in axes):
                raise ValueError("自定义运镜（simple）至少需要设置一个非零运镜轴")
        else:
            if any(float(v) != 0.0 for v in axes):
                raise ValueError("仅自定义运镜（simple）模式支持设置 6 轴数值")
        return self


def _clean_negative_prompt(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    normalized = value.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")
    return "".join(c for c in normalized if c == "\n" or unicodedata.category(c) != "Cc").strip()


class CanvasNodeSettings(StrictModel):
    """节点生成参数；全部可选，未填时按节点类型与剧设置取默认。"""

    aspect_ratio: ImageAspectRatio | None = None
    duration_seconds: StrictFiniteDuration | None = None
    resolution: VideoResolution | None = None
    ai_config_id: PositiveId | None = None
    candidate_count: CandidateCount | None = None
    shot_count: ShotCount | None = None
    grid_cols: Literal[2, 3] | None = None
    grid_rows: Literal[1, 2, 3] | None = None
    sheet_mode: CharacterSheetMode | None = None
    lighting: CanvasLightingSettings | None = None
    audio_mode: AudioNodeMode | None = None
    voice: Annotated[str, Field(max_length=64)] | None = None
    speed: Annotated[float, BeforeValidator(_strict_finite_number), Field(ge=0.5, le=2.0)] | None = None
    emotion: Annotated[str, Field(max_length=32)] | None = None
    instrumental: StrictBool | None = None
    style_tags: list[StyleTag] | None = Field(default=None, max_length=10)
    prompt_influence: Annotated[float, BeforeValidator(_strict_finite_number), Field(ge=0.0, le=1.0)] | None = None
    loop: StrictBool | None = None
    generate_audio: bool | None = None
    video_mode: VideoNodeMode | None = None
    lip_sync: CanvasLipSyncSettings | None = None
    camera_control: CanvasCameraControlSettings | None = None
    motion_strength: Annotated[float, BeforeValidator(_strict_finite_number), Field(ge=0.0, le=1.0)] | None = None
    video_quality_mode: VideoQualityMode | None = None
    negative_prompt: Annotated[str, BeforeValidator(_clean_negative_prompt), Field(max_length=2000)] | None = None
    character_orientation: CharacterOrientation | None = None
    subject_binding: StrictBool | None = None
    motion_brush: CanvasMotionBrushSettings | None = None
    title: Annotated[str, Field(max_length=100)] | None = None
    color: NoteColor | None = None
    inject_spatial_prompt: bool | None = None
    stage3d: Stage3DSettings | None = None

    @field_validator("title", mode="before")
    @classmethod
    def clean_note_title(cls, value):
        if not isinstance(value, str):
            return value
        return "".join(c for c in value if unicodedata.category(c) != "Cc").strip()

    @model_validator(mode="after")
    def check_grid_shape(self):
        if self.grid_rows == 1 and self.grid_cols != 3:
            raise ValueError("单行三视图设定表仅支持 3×1（grid_cols=3, grid_rows=1）")
        if self.grid_cols is not None and self.grid_rows is not None:
            if (self.grid_cols, self.grid_rows) not in VALID_GRID_SHAPES:
                raise ValueError("宫格/设定表行列仅支持 3×1、2×2、2×3、3×2 或 3×3")
        if self.style_tags is not None:
            self.style_tags = list(dict.fromkeys(self.style_tags))
        return self


def validate_node_settings(node_type: str, raw: dict[str, Any]) -> dict[str, Any]:
    if node_type == "note":
        if set(raw) - {"title", "color"}:
            raise ValueError("便签节点仅支持设置标题与底色")
    elif {"title", "color"} & set(raw):
        raise ValueError("仅便签节点支持设置标题与底色")
    if node_type == "stage3d":
        if set(raw) - {"stage3d"}:
            raise ValueError("3D 导演台节点仅支持设置 stage3d 场景参数")
    elif "stage3d" in raw:
        raise ValueError("仅 3D 导演台节点支持设置 stage3d 场景参数")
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
        forbidden = set(cleaned) - {
            "aspect_ratio",
            "ai_config_id",
            "candidate_count",
            "grid_cols",
            "grid_rows",
            "sheet_mode",
            "lighting",
            "inject_spatial_prompt",
        }
        if forbidden:
            raise ValueError("图片节点仅支持设置画幅、候选张数、宫格/设定表、电影布光、空间提示词开关与模型配置")
    elif node_type == "video":
        forbidden = set(cleaned) - {
            "aspect_ratio",
            "duration_seconds",
            "resolution",
            "ai_config_id",
            "generate_audio",
            "video_mode",
            "lip_sync",
            "camera_control",
            "motion_strength",
            "video_quality_mode",
            "negative_prompt",
            "character_orientation",
            "subject_binding",
            "motion_brush",
        }
        if forbidden:
            raise ValueError(
                "视频节点仅支持设置画幅、时长、分辨率、音轨开关、模式、对口型参数、运镜、运动幅度、品质档位、负向提示词、朝向对齐、主体绑定与模型配置"
            )
        if isinstance(cleaned.get("camera_control"), dict):
            cam = cleaned["camera_control"]
            if cam.get("preset") == "none":
                cleaned.pop("camera_control", None)
            elif cam.get("preset") != "simple":
                cleaned["camera_control"] = {"preset": cam["preset"]}
        if "negative_prompt" in cleaned and not cleaned["negative_prompt"]:
            cleaned.pop("negative_prompt", None)
        if "motion_strength" in cleaned:
            cleaned["motion_strength"] = round(float(cleaned["motion_strength"]), 2)
        if "aspect_ratio" in cleaned and cleaned["aspect_ratio"] not in {"16:9", "9:16", "1:1"}:
            raise ValueError("视频节点画幅仅支持 16:9、9:16 或 1:1")
        if "duration_seconds" in cleaned:
            dur = cleaned["duration_seconds"]
            if type(dur) is not int or not (
                DRAMA_HARD_LIMITS.shot_duration_min_seconds <= dur <= DRAMA_HARD_LIMITS.shot_duration_max_seconds
            ):
                raise ValueError(
                    f"视频节点时长必须为 {DRAMA_HARD_LIMITS.shot_duration_min_seconds} 到 "
                    f"{DRAMA_HARD_LIMITS.shot_duration_max_seconds} 秒之间的整数"
                )
    elif node_type == "audio":
        mode = cleaned.get("audio_mode") or "tts"
        if mode == "tts":
            forbidden = set(cleaned) - {"ai_config_id", "audio_mode", "voice", "speed", "emotion"}
            if forbidden:
                raise ValueError("配音（TTS）模式仅支持设置音色、语速、情绪与模型配置")
        elif mode == "bgm":
            forbidden = set(cleaned) - {"ai_config_id", "audio_mode", "duration_seconds", "instrumental", "style_tags"}
            if forbidden:
                raise ValueError("背景配乐（BGM）模式仅支持设置时长、纯音乐开关、风格标签与模型配置")
            if "duration_seconds" in cleaned:
                dur = float(cleaned["duration_seconds"])
                if not AUDIO_BGM_MIN_SECONDS <= dur <= AUDIO_BGM_MAX_SECONDS:
                    raise ValueError(
                        f"背景配乐时长必须在 {AUDIO_BGM_MIN_SECONDS:g} 到 {AUDIO_BGM_MAX_SECONDS:g} 秒之间"
                    )
        elif mode == "sfx":
            forbidden = set(cleaned) - {
                "ai_config_id",
                "audio_mode",
                "duration_seconds",
                "style_tags",
                "prompt_influence",
                "loop",
            }
            if forbidden:
                raise ValueError("环境音效（SFX）模式仅支持设置时长、风格标签、提示词贴合度、无缝循环与模型配置")
            if "duration_seconds" in cleaned:
                dur = float(cleaned["duration_seconds"])
                if not AUDIO_SFX_MIN_SECONDS <= dur <= AUDIO_SFX_MAX_SECONDS:
                    raise ValueError(
                        f"环境音效时长必须在 {AUDIO_SFX_MIN_SECONDS:g} 到 {AUDIO_SFX_MAX_SECONDS:g} 秒之间"
                    )
        else:
            raise ValueError("不支持的音频节点模式")
    elif node_type == "note":
        cleaned.setdefault("color", "amber")
    elif node_type == "stage3d":
        if parsed.stage3d is not None:
            cleaned["stage3d"] = dump_stage3d_settings(parsed.stage3d)
        else:
            cleaned["stage3d"] = default_stage3d_settings()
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
    client_id: Annotated[str, Field(min_length=1, max_length=64)] | None = None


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
    rows: Literal[1, 2, 3] = 3
    result_id: PositiveId | None = None
    trim_margin_ratio: Annotated[float, Field(ge=0.0, le=0.08)] = 0.02
    auto_trim_border: bool = True
    spawn_videos: bool = True
    script_node_id: UUIDStr | None = None
    group_title: ShortTitle | None = None
    panel_labels: list[ShortTitle] | None = Field(default=None, max_length=9)

    @model_validator(mode="after")
    def check_grid_and_labels(self):
        if (self.cols, self.rows) not in VALID_GRID_SHAPES:
            raise ValueError("宫格/设定表切分仅支持 3×1、2×2、2×3、3×2 或 3×3")
        if self.panel_labels is not None and len(self.panel_labels) != self.cols * self.rows:
            raise ValueError(f"分格标签数量必须与宫格总数（{self.cols * self.rows}）一致")
        return self


class CanvasSplitGridOut(StrictModel):
    group_id: str
    image_node_ids: list[str]
    video_node_ids: list[str]
    warnings: list[str] = Field(default_factory=list)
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


# ---------------- 图像精修工坊、3D 导演机位台、电影布光与角色三视图 ----------------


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
    # 电影布光结构化参数（lighting 必填，camera_angle 可选组合）
    lighting: CanvasLightingSettings | None = None
    # 抠图/超分处理引擎：model=图片生成模型重绘（默认），tool=专有图像后处理模型（ai_config_id 指向 image_tool 配置）
    engine: ImageEditEngine = "model"
    # AI 超分倍率与保真度（仅 upscale；fidelity=None 表示服务或模型默认）
    scale: UpscaleScale = 2
    fidelity: Annotated[float, Field(ge=0.0, le=1.0, allow_inf_nan=False, strict=True)] | None = None
    # 局部重绘蒙版羽化半径（仅 inpaint；0 表示不羽化，结果与模型输出一致）
    feather_px: Annotated[int, Field(ge=0, le=64, strict=True)] = 0

    @model_validator(mode="after")
    def check_lighting_mode(self):
        if self.mode == "lighting" and self.lighting is None:
            raise ValueError("电影重打光模式必须提供结构化布光参数")
        if self.mode not in ("lighting", "camera_angle") and self.lighting is not None:
            raise ValueError("仅电影布光或导演机位模式支持附加布光参数")
        return self

    @model_validator(mode="after")
    def check_mode_options(self):
        # 单次请求参数只对适用模式生效；非适用模式携带非默认值显式拒收，禁止静默丢弃。
        if self.engine == "tool" and self.mode not in ("upscale", "remove_bg"):
            raise ValueError("仅超清放大与透明抠图支持图像后处理引擎")
        if self.engine == "tool" and self.mode == "remove_bg" and self.prompt.strip():
            raise ValueError("专有抠图不使用描述词，请清空后再提交")
        if self.mode != "upscale" and (self.scale != 2 or self.fidelity is not None):
            raise ValueError("仅 AI 超分支持倍率与保真度参数")
        if self.mode != "inpaint" and self.feather_px != 0:
            raise ValueError("仅局部重绘支持蒙版羽化")
        return self


class CanvasImageEditOut(StrictModel):
    node_id: str
    task_id: int
    task_key: str
    mode: ImageEditMode
    task: TaskOut | None = None
    canvas: CanvasDetailOut | None = None


SegmentPromptKind = Literal["point", "box"]
_StrictUnitFloat = Annotated[float, Field(ge=0.0, le=1.0, allow_inf_nan=False, strict=True)]


class CanvasImageSegmentModelOut(StrictModel):
    id: int
    name: str
    provider: str
    model: str
    instance_key: str
    prompts: list[SegmentPromptKind]
    is_default: bool = False


class CanvasImageSegmentCapabilitiesOut(StrictModel):
    available: bool = False
    default_config_id: int | None = None
    using_owner_default: bool = False
    prompts: list[SegmentPromptKind] = Field(default_factory=list)
    models: list[CanvasImageSegmentModelOut] = Field(default_factory=list)


class CanvasSegmentPointPrompt(StrictModel):
    type: Literal["point"]
    x: _StrictUnitFloat
    y: _StrictUnitFloat
    label: Annotated[int, Field(ge=0, le=1, strict=True)]


class CanvasSegmentBoxPrompt(StrictModel):
    type: Literal["box"]
    x: _StrictUnitFloat
    y: _StrictUnitFloat
    w: _StrictUnitFloat
    h: _StrictUnitFloat

    @model_validator(mode="after")
    def check_box_bounds(self):
        if self.w <= 0.0 or self.h <= 0.0:
            raise ValueError("框选矩形的宽高必须大于 0")
        if self.x + self.w > 1.0 + 1e-6 or self.y + self.h > 1.0 + 1e-6:
            raise ValueError("框选矩形超出图片归一化边界")
        return self


CanvasSegmentPrompt = Annotated[
    CanvasSegmentPointPrompt | CanvasSegmentBoxPrompt,
    Field(discriminator="type"),
]


class CanvasImageSegmentRequest(StrictModel):
    prompts: list[CanvasSegmentPrompt] = Field(min_length=1, max_length=32)
    result_id: PositiveId | None = None
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )


class CanvasImageSegmentOut(StrictModel):
    mask_data_url: str
    width: int
    height: int
    input_downscaled: bool = False
    model_source: Literal["actor", "owner"] = "actor"


class CanvasCharacterSheetRequest(StrictModel):
    sheet_type: CharacterSheetMode = "turnaround_3view"
    result_id: PositiveId | None = None
    prompt: Annotated[str, Field(max_length=4000)] = ""
    expressions: list[ExpressionLabel] | None = Field(default=None, min_length=4, max_length=4)
    aspect_ratio: ImageAspectRatio | None = None
    output_mode: Literal["new_node", "new_version"] = "new_node"
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )

    @model_validator(mode="after")
    def check_expressions(self):
        if self.sheet_type == "turnaround_3view" and self.expressions is not None:
            raise ValueError("正/侧/背三视图不支持传入自定义表情列表")
        return self


class CanvasCharacterSheetOut(StrictModel):
    node_id: str
    sheet_type: CharacterSheetMode
    cols: Literal[2, 3]
    rows: Literal[1, 2]
    panel_labels: list[str]
    task_id: int
    task_key: str
    task: TaskOut
    canvas: CanvasDetailOut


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


class CanvasSourceCharacterOut(StrictModel):
    id: int
    name: str
    default_look_id: int | None = None
    media_object_id: str | None = None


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
    characters: list[CanvasSourceCharacterOut] = Field(default_factory=list)
    looks: list[CanvasSourceLookOut]
    scenes: list[CanvasSourceSceneOut]
    props: list[CanvasSourcePropOut]
    shots: list[CanvasSourceShotOut]
    episodes: list[CanvasSourceEpisodeOut] = Field(default_factory=list)
    chapters: list[CanvasSourceChapterOut] = Field(default_factory=list)


class CanvasStage3DRenderOut(StrictModel):
    canvas: CanvasDetailOut
    node: CanvasNodeOut
    result: CanvasResultOut


class CanvasStage3DVideoCapabilitiesOut(StrictModel):
    available: bool = False
    supports_first_frame: bool = False
    supports_last_frame: bool = False
    max_images: int = 0
    allowed_durations: list[int] = Field(default_factory=list)
    aspect_ratios: list[str] = Field(default_factory=list)
    resolutions: list[str] = Field(default_factory=list)


class CanvasVideoCapabilitiesOut(StrictModel):
    available: bool = False
    provider: str | None = None
    supports_first_frame: bool = False
    supports_last_frame: bool = False
    max_images: int = 0
    max_videos: int = 0
    max_audios: int = 0
    allowed_durations: list[int] = Field(default_factory=list)
    aspect_ratios: list[str] = Field(default_factory=list)
    resolutions: list[str] = Field(default_factory=list)
    supports_motion_ref: bool = False
    supports_style_ref: bool = False
    supports_camera_control: bool = False
    camera_presets: list[str] = Field(default_factory=list)
    supports_motion_strength: bool = False
    supports_quality_mode: bool = False
    supports_negative_prompt: bool = False
    supports_character_orientation: bool = False
    supports_subject_binding: bool = False
    supports_motion_brush: bool = False
    has_public_media_url: bool = False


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
            if self.type in ("note", "stage3d")
            else {k: v for k, v in self.settings.items() if k != "ai_config_id"}
        )
        validated = validate_node_settings(self.type, cleaned)
        if self.type == "stage3d" and isinstance(validated.get("stage3d"), dict):
            validated = {"stage3d": strip_stage3d_series_bindings(validated["stage3d"])}
        self.settings = validated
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


class CanvasVideoLipSyncRequest(StrictModel):
    """发起视频对口型请求；纯参数总是回写目标节点 settings.lip_sync，统一单一真相。"""

    audio_node_id: UUIDStr | None = None
    audio_result_id: PositiveId | None = None
    source_video_node_id: UUIDStr | None = None
    source_result_id: PositiveId | None = None
    output_mode: Literal["new_version", "new_node"] = "new_version"
    face_box: CanvasFaceBox | None = None
    start_ms: Annotated[int, Field(strict=True, ge=0, le=3_600_000)] | None = None
    end_ms: Annotated[int, Field(strict=True, gt=0, le=3_600_000)] | None = None
    sync_mode: LipSyncSyncMode = "cut_off"
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )

    @model_validator(mode="after")
    def check_times(self):
        if self.end_ms is not None and self.end_ms <= (self.start_ms or 0):
            raise ValueError("对口型结束时间必须大于开始时间")
        return self


class CanvasVideoLipSyncOut(StrictModel):
    canvas: CanvasDetailOut
    task: TaskOut
    node: CanvasNodeOut
    result: CanvasResultOut


class CanvasVideoLipSyncCapabilitiesOut(StrictModel):
    available: bool = False
    provider: str | None = None
    input_transport: Literal["signed_url", "multipart_upload", "auto"] | None = None
    supports_face_box: bool = False
    supports_time_range: bool = False
    supports_sync_mode: bool = False
    supported_sync_modes: list[LipSyncSyncMode] = Field(default_factory=list)
    max_video_seconds: int | None = None
    has_public_media_url: bool = False


CanvasVideoEnhanceOperation = Literal["upscale", "interpolate"]
CanvasVideoEnhanceEngine = Literal["local_ffmpeg", "video_tool"]
CanvasVideoEnhanceResolution = Literal["1080p", "4k"]


class CanvasVideoEnhanceRequest(StrictModel):
    """发起视频后期画质增强（AI 超分 / 60fps 插帧）请求。"""

    operation: CanvasVideoEnhanceOperation
    engine: CanvasVideoEnhanceEngine
    target_resolution: CanvasVideoEnhanceResolution | None = None
    target_fps: Literal[60] | None = None
    fidelity: float | None = Field(default=None, ge=0.0, le=1.0, allow_inf_nan=False)
    result_id: PositiveId | None = None
    output_mode: Literal["new_version", "new_node"] = "new_version"
    ai_config_id: PositiveId | None = None
    expected_config_instance_key: str | None = Field(
        default=None,
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )

    @field_validator("fidelity", mode="before")
    @classmethod
    def reject_bool_fidelity(cls, value):
        if isinstance(value, bool):
            raise ValueError("保真度须为 0 到 1 之间的数字")
        return value

    @model_validator(mode="after")
    def validate_operation_and_engine(self):
        if self.operation == "upscale":
            if self.engine == "local_ffmpeg":
                raise ValueError(
                    "AI 视频超分必须使用专有视频后处理模型（video_tool），不能使用本地 FFmpeg 缩放冒充超分"
                )
            if self.target_fps is not None:
                raise ValueError("视频超分不支持指定目标帧率")
            if self.target_resolution is None:
                self.target_resolution = "1080p"
        else:
            if self.target_resolution is not None or self.fidelity is not None:
                raise ValueError("视频插帧不支持指定超分分辨率或保真度")
            if self.target_fps is None:
                self.target_fps = 60
            if self.engine == "local_ffmpeg" and (
                self.ai_config_id is not None or self.expected_config_instance_key is not None
            ):
                raise ValueError("本地 FFmpeg 插帧不需要指定模型配置")
        return self


class CanvasVideoEnhanceToolSlotOut(StrictModel):
    available: bool = False
    provider: str | None = None
    input_transport: Literal["signed_url", "multipart_upload", "auto"] | None = None
    upscale_resolutions: list[CanvasVideoEnhanceResolution] = Field(default_factory=list)
    interpolate_fps: list[int] = Field(default_factory=list)
    supports_fidelity: bool = False
    max_video_seconds: int | None = None


class CanvasVideoEnhanceCapabilitiesOut(StrictModel):
    local_ffmpeg_available: bool = False
    local_ffmpeg_max_duration_seconds: int = 60
    max_source_video_mb: int = 200
    has_public_media_url: bool = False
    upscale_tool: CanvasVideoEnhanceToolSlotOut = Field(default_factory=CanvasVideoEnhanceToolSlotOut)
    interpolate_tool: CanvasVideoEnhanceToolSlotOut = Field(default_factory=CanvasVideoEnhanceToolSlotOut)


class CanvasVideoEnhanceOut(StrictModel):
    canvas: CanvasDetailOut
    task: TaskOut
    node: CanvasNodeOut
    result: CanvasResultOut


CanvasModelKind = Literal[
    "text",
    "image",
    "video",
    "audio",
    "audio_bgm",
    "audio_sfx",
    "lip_sync",
    "image_remove_bg",
    "image_upscale",
    "video_upscale",
    "video_interpolate",
]


class CanvasModels(StrictModel):
    text: ConfigId | None = None
    image: ConfigId | None = None
    video: ConfigId | None = None
    audio: ConfigId | None = None
    audio_bgm: ConfigId | None = None
    audio_sfx: ConfigId | None = None
    lip_sync: ConfigId | None = None
    # 图片槽位下的图像后处理（image_tool）子槽位：抠图 / 超分各自选择，不回退图片主槽位
    image_remove_bg: ConfigId | None = None
    image_upscale: ConfigId | None = None
    # 视频槽位下的视频后处理（video_tool）子槽位：超分 / 插帧各自选择，不回退视频主槽位
    video_upscale: ConfigId | None = None
    video_interpolate: ConfigId | None = None


class CanvasModelsPatch(CanvasModels):
    expected_instances: dict[CanvasModelKind, str] = Field(default_factory=dict)

    @field_validator("expected_instances")
    @classmethod
    def identities(cls, value: dict[CanvasModelKind, str]) -> dict[CanvasModelKind, str]:
        if any(str(UUID(key)) != key for key in value.values()):
            raise ValueError("模型配置身份无效")
        return value


class CanvasModelsOut(CanvasModels):
    instances: dict[CanvasModelKind, str | None] = Field(default_factory=dict)

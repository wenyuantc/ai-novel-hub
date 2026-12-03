"""3D 导演台节点（stage3d）严格 Schema、机位指纹、空间提示词与预设工厂。"""

from __future__ import annotations

import hashlib
import json
import math
import unicodedata
from copy import deepcopy
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator, model_validator

from app.plugins.drama.episode_schemas import PositiveId, Revision

Stage3DColor = Literal["cobalt", "vermilion", "emerald", "amber", "violet", "teal", "rose", "slate"]
Stage3DPosePreset = Literal[
    "custom",
    "idle",
    "walk",
    "run",
    "combat_stance",
    "sword_slash",
    "guard",
    "sit_talk",
    "look_back",
    "arms_crossed",
    "sword_thrust",
    "high_guard",
    "punch_strike",
    "high_kick",
    "pistol_aim",
    "point_accuse",
    "kneel_plead",
    "bow_salute",
    "hands_up",
    "hold_head",
    "lean_think",
    "crouch_sneak",
    "jump_leap",
    "stagger_hit",
    "dodge_lean",
]
Stage3DHandProp = Literal["none", "sword", "spear", "dagger", "pistol", "shield", "fan", "cup"]
Stage3DPropKind = Literal["floor", "wall", "pillar", "table", "chair", "doorway", "window", "stairs", "box"]
Stage3DAspectRatio = Literal["16:9", "9:16", "1:1"]
Stage3DChannel = Literal["clay", "depth"]
Stage3DOutputMode = Literal["current_node", "new_node"]
Stage3DPresetKey = Literal[
    "empty",
    "duel_confrontation",
    "dialogue_two_shot",
    "over_shoulder",
    "sword_clash_anim",
    "chase_dodge_anim",
]
Stage3DEasing = Literal["linear", "ease_in_out", "ease_out_snap", "ease_in_rush", "step"]
Stage3DActionClipKey = Literal[
    "idle_breathe",
    "walk_forward",
    "dash_sprint",
    "draw_sword_slash",
    "thrust_lunge",
    "spin_slash",
    "guard_retreat",
    "dodge_sidestep",
    "knockback_stagger",
    "turn_look_back",
]
Stage3DCameraMotionKey = Literal[
    "static",
    "dolly_in",
    "dolly_out",
    "orbit_left",
    "orbit_right",
    "whip_rise_low",
]

STAGE3D_MAX_ACTORS = 12
STAGE3D_MAX_PROPS = 48
STAGE3D_MAX_CAMERAS = 12
STAGE3D_ANIM_MIN_DURATION_MS = 500
STAGE3D_ANIM_MAX_DURATION_MS = 10_000
STAGE3D_ANIM_VALID_FPS = (15, 24)
STAGE3D_MAX_KEYFRAMES_PER_TRACK = 32
STAGE3D_MAX_EXPORT_FRAMES = 240
MAX_STAGE3D_VIDEO_BUNDLE_BYTES = 50 * 1024 * 1024

_COLOR_LABELS: dict[str, str] = {
    "cobalt": "钴蓝",
    "vermilion": "朱红",
    "emerald": "翠绿",
    "amber": "琥珀黄",
    "violet": "暮紫",
    "teal": "青碧",
    "rose": "绯红",
    "slate": "冷灰",
}

_POSE_LABELS: dict[str, str] = {
    "custom": "自定义动作",
    "idle": "自然站立",
    "walk": "迈步行走",
    "run": "疾步奔跑",
    "combat_stance": "格斗对峙",
    "sword_slash": "挥剑劈砍",
    "guard": "举械格挡",
    "sit_talk": "坐姿交谈",
    "look_back": "回眸顾盼",
    "arms_crossed": "抱臂冷视",
    "sword_thrust": "弓步突刺",
    "high_guard": "高举蓄势",
    "punch_strike": "重拳出击",
    "high_kick": "凌空侧踢",
    "pistol_aim": "双手举枪",
    "point_accuse": "怒指质问",
    "kneel_plead": "单膝跪地",
    "bow_salute": "抱拳行礼",
    "hands_up": "举手投降",
    "hold_head": "抱头崩溃",
    "lean_think": "抚额沉思",
    "crouch_sneak": "潜行蹲伏",
    "jump_leap": "腾空飞跃",
    "stagger_hit": "中招后仰",
    "dodge_lean": "侧身闪避",
}

_HAND_PROP_LABELS: dict[str, str] = {
    "none": "",
    "sword": "长剑",
    "spear": "长枪/法杖",
    "dagger": "短刀",
    "pistol": "手枪",
    "shield": "盾牌",
    "fan": "折扇",
    "cup": "杯盏",
}


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", from_attributes=True)


def _clean_text(value: str, *, max_len: int, allow_empty: bool = False, label: str = "文本") -> str:
    cleaned = "".join(c for c in value if unicodedata.category(c) != "Cc").strip()
    if not allow_empty and not cleaned:
        raise ValueError(f"{label}不能为空")
    if len(cleaned) > max_len:
        raise ValueError(f"{label}不能超过 {max_len} 字")
    return cleaned


def _check_id(value: str) -> str:
    return _clean_text(value, max_len=48, allow_empty=False, label="标识")


def _check_name(value: str) -> str:
    return _clean_text(value, max_len=40, allow_empty=False, label="名称")


def _bound_float(value: float, lo: float, hi: float, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ValueError(f"{label}必须为有限数字")
    val = float(value)
    if val < lo or val > hi:
        raise ValueError(f"{label}必须在 {lo:g} 到 {hi:g} 之间")
    # 统一持久化与前端清洗精度至毫单位（精确半偶），防止加载回写触发 409 指纹冲突
    return int(round(val * 1000.0)) / 1000.0


def _make_float(lo: float, hi: float, label: str):
    def _validator(v: float) -> float:
        return _bound_float(v, lo, hi, label)

    return Annotated[float, Field(allow_inf_nan=False), AfterValidator(_validator)]


def _check_vec3(
    value: list[float],
    *,
    lo: float,
    hi: float,
    y_lo: float | None = None,
    y_hi: float | None = None,
    label: str,
) -> list[float]:
    if not isinstance(value, list) or len(value) != 3:
        raise ValueError(f"{label}必须为 3 元数字数组")
    out: list[float] = []
    for idx, item in enumerate(value):
        low = y_lo if (idx == 1 and y_lo is not None) else lo
        high = y_hi if (idx == 1 and y_hi is not None) else hi
        out.append(_bound_float(item, low, high, label))
    return out


Stage3DId = Annotated[str, AfterValidator(_check_id)]
Stage3DName = Annotated[str, AfterValidator(_check_name)]


class Stage3DJoints(_StrictModel):
    """程序化人体素模 16 关节角度（单位：度，统一按 Euler('YXZ') 应用）。"""

    head_pitch: _make_float(-45.0, 45.0, "头部俯仰角") = 0.0
    head_yaw: _make_float(-80.0, 80.0, "头部偏航角") = 0.0
    torso_pitch: _make_float(-45.0, 70.0, "躯干前倾角") = 0.0
    torso_yaw: _make_float(-60.0, 60.0, "躯干扭转角") = 0.0
    l_shoulder_pitch: _make_float(-180.0, 90.0, "左肩俯仰角") = 0.0
    l_shoulder_roll: _make_float(-15.0, 165.0, "左肩外展角") = 12.0
    l_shoulder_yaw: _make_float(-90.0, 90.0, "左肩旋转角") = 0.0
    l_elbow_pitch: _make_float(-150.0, 10.0, "左肘屈曲角") = -10.0
    r_shoulder_pitch: _make_float(-180.0, 90.0, "右肩俯仰角") = 0.0
    r_shoulder_roll: _make_float(-15.0, 165.0, "右肩外展角") = 12.0
    r_shoulder_yaw: _make_float(-90.0, 90.0, "右肩旋转角") = 0.0
    r_elbow_pitch: _make_float(-150.0, 10.0, "右肘屈曲角") = -10.0
    l_hip_pitch: _make_float(-120.0, 45.0, "左髋俯仰角") = 0.0
    l_hip_roll: _make_float(-45.0, 60.0, "左髋外展角") = 3.0
    l_knee_pitch: _make_float(0.0, 150.0, "左膝屈曲角") = 0.0
    r_hip_pitch: _make_float(-120.0, 45.0, "右髋俯仰角") = 0.0
    r_hip_roll: _make_float(-45.0, 60.0, "右髋外展角") = 3.0
    r_knee_pitch: _make_float(0.0, 150.0, "右膝屈曲角") = 0.0


class Stage3DActor(_StrictModel):
    id: Stage3DId
    name: Stage3DName
    character_id: PositiveId | None = None
    color: Stage3DColor = "cobalt"
    position: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0])
    rotation_y: _make_float(-360.0, 360.0, "角色朝向角") = 0.0
    height_scale: _make_float(0.6, 1.4, "角色身高比例") = 1.0
    pose_preset: Stage3DPosePreset = "idle"
    joints: Stage3DJoints = Field(default_factory=Stage3DJoints)
    left_hand_prop: Stage3DHandProp = "none"
    right_hand_prop: Stage3DHandProp = "none"

    @field_validator("position")
    @classmethod
    def check_position(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-50.0, hi=50.0, y_lo=-5.0, y_hi=20.0, label="角色坐标")


class Stage3DProp(_StrictModel):
    id: Stage3DId
    kind: Stage3DPropKind = "box"
    name: Stage3DName = "几何道具"
    position: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0])
    rotation: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0])
    scale: list[float] = Field(default_factory=lambda: [1.0, 1.0, 1.0])

    @field_validator("position")
    @classmethod
    def check_position(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-50.0, hi=50.0, label="道具坐标")

    @field_validator("rotation")
    @classmethod
    def check_rotation(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-360.0, hi=360.0, label="道具旋转角")

    @field_validator("scale")
    @classmethod
    def check_scale(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=0.1, hi=30.0, label="道具缩放")


class Stage3DCamera(_StrictModel):
    id: Stage3DId
    name: Stage3DName = "主镜头"
    position: list[float] = Field(default_factory=lambda: [0.0, 1.7, 5.2])
    target: list[float] = Field(default_factory=lambda: [0.0, 1.2, 0.0])
    focal_mm: _make_float(16.0, 200.0, "等效焦段") = 50.0
    aspect_ratio: Stage3DAspectRatio = "16:9"

    @field_validator("position")
    @classmethod
    def check_position(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-80.0, hi=80.0, label="机位坐标")

    @field_validator("target")
    @classmethod
    def check_target(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-80.0, hi=80.0, label="机位目标点")

    @model_validator(mode="after")
    def check_distance(self):
        dx = self.position[0] - self.target[0]
        dy = self.position[1] - self.target[1]
        dz = self.position[2] - self.target[2]
        if math.sqrt(dx * dx + dy * dy + dz * dz) < 0.05:
            raise ValueError("机位坐标与目标注视点不能重合")
        return self


def _check_time_ms(value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("关键帧时间戳必须为整数毫秒")
    if value < 0 or value > STAGE3D_ANIM_MAX_DURATION_MS:
        raise ValueError(f"关键帧时间戳必须在 0 到 {STAGE3D_ANIM_MAX_DURATION_MS} 毫秒之间")
    return value


Stage3DTimeMs = Annotated[int, Field(strict=True), AfterValidator(_check_time_ms)]


class Stage3DActorKeyframe(_StrictModel):
    """单个角色在指定时刻的完整位姿与 18-DOF 骨骼快照。"""

    time_ms: Stage3DTimeMs
    easing: Stage3DEasing = "ease_in_out"
    position: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0])
    rotation_y: _make_float(-360.0, 360.0, "角色朝向角") = 0.0
    pose_preset: Stage3DPosePreset = "custom"
    joints: Stage3DJoints = Field(default_factory=Stage3DJoints)

    @field_validator("position")
    @classmethod
    def check_position(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-50.0, hi=50.0, y_lo=-5.0, y_hi=20.0, label="角色关键帧坐标")


class Stage3DCameraKeyframe(_StrictModel):
    """单个虚拟机位在指定时刻的运镜位姿与焦段。"""

    time_ms: Stage3DTimeMs
    easing: Stage3DEasing = "ease_in_out"
    position: list[float] = Field(default_factory=lambda: [0.0, 1.7, 5.2])
    target: list[float] = Field(default_factory=lambda: [0.0, 1.2, 0.0])
    focal_mm: _make_float(16.0, 200.0, "等效焦段") = 50.0

    @field_validator("position")
    @classmethod
    def check_position(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-80.0, hi=80.0, label="机位关键帧坐标")

    @field_validator("target")
    @classmethod
    def check_target(cls, value: list[float]) -> list[float]:
        return _check_vec3(value, lo=-80.0, hi=80.0, label="机位关键帧目标点")

    @model_validator(mode="after")
    def check_distance(self):
        dx = self.position[0] - self.target[0]
        dy = self.position[1] - self.target[1]
        dz = self.position[2] - self.target[2]
        if math.sqrt(dx * dx + dy * dy + dz * dz) < 0.05:
            raise ValueError("机位关键帧坐标与目标注视点不能重合")
        return self


class Stage3DActorTrack(_StrictModel):
    actor_id: Stage3DId
    keyframes: list[Stage3DActorKeyframe] = Field(min_length=1, max_length=STAGE3D_MAX_KEYFRAMES_PER_TRACK)

    @model_validator(mode="after")
    def check_sorted_unique_times(self):
        prev = -1
        for kf in self.keyframes:
            if kf.time_ms <= prev:
                raise ValueError("角色动画轨道关键帧必须按时间戳严格递增且不重复")
            prev = kf.time_ms
        return self


class Stage3DCameraTrack(_StrictModel):
    camera_id: Stage3DId
    keyframes: list[Stage3DCameraKeyframe] = Field(min_length=1, max_length=STAGE3D_MAX_KEYFRAMES_PER_TRACK)

    @model_validator(mode="after")
    def check_sorted_unique_times(self):
        prev = -1
        for kf in self.keyframes:
            if kf.time_ms <= prev:
                raise ValueError("机位动画轨道关键帧必须按时间戳严格递增且不重复")
            prev = kf.time_ms
        return self


class Stage3DAnimation(_StrictModel):
    """持久化于 Stage3DSettings.animation 的时间轴关键帧数据（可选，保持静态节点向后兼容）。"""

    duration_ms: Annotated[
        int, Field(strict=True, ge=STAGE3D_ANIM_MIN_DURATION_MS, le=STAGE3D_ANIM_MAX_DURATION_MS)
    ] = 3600
    fps: Annotated[int, Field(strict=True)] = 24
    actor_tracks: list[Stage3DActorTrack] = Field(default_factory=list, max_length=STAGE3D_MAX_ACTORS)
    camera_tracks: list[Stage3DCameraTrack] = Field(default_factory=list, max_length=STAGE3D_MAX_CAMERAS)

    @field_validator("fps")
    @classmethod
    def check_fps(cls, value: int) -> int:
        if isinstance(value, bool) or value not in STAGE3D_ANIM_VALID_FPS:
            raise ValueError("3D 动画帧率仅支持 15 或 24 fps")
        return value

    @model_validator(mode="after")
    def check_track_bounds(self):
        actor_ids = [t.actor_id for t in self.actor_tracks]
        if len(actor_ids) != len(set(actor_ids)):
            raise ValueError("角色动画轨道 actor_id 不能重复")
        cam_ids = [t.camera_id for t in self.camera_tracks]
        if len(cam_ids) != len(set(cam_ids)):
            raise ValueError("机位动画轨道 camera_id 不能重复")
        for t in self.actor_tracks:
            for kf in t.keyframes:
                if kf.time_ms > self.duration_ms:
                    raise ValueError("角色关键帧时间戳不能超过动画总时长")
        for t in self.camera_tracks:
            for kf in t.keyframes:
                if kf.time_ms > self.duration_ms:
                    raise ValueError("机位关键帧时间戳不能超过动画总时长")
        return self


class Stage3DSettings(_StrictModel):
    """持久化于 DramaCanvasNode.settings['stage3d'] 的紧凑 3D 场景描述。"""

    version: Literal[1] = 1
    active_camera_id: Stage3DId | None = None
    inject_spatial_prompt: bool = True
    grid_snap: bool = True
    actors: list[Stage3DActor] = Field(default_factory=list, max_length=STAGE3D_MAX_ACTORS)
    props: list[Stage3DProp] = Field(default_factory=list, max_length=STAGE3D_MAX_PROPS)
    cameras: list[Stage3DCamera] = Field(
        default_factory=lambda: [Stage3DCamera(id="cam-main", name="中景主位")],
        min_length=1,
        max_length=STAGE3D_MAX_CAMERAS,
    )
    animation: Stage3DAnimation | None = None

    @model_validator(mode="after")
    def check_uniqueness_and_active_camera(self):
        actor_ids = [a.id for a in self.actors]
        if len(actor_ids) != len(set(actor_ids)):
            raise ValueError("3D 舞台中的角色 ID 不能重复")
        prop_ids = [p.id for p in self.props]
        if len(prop_ids) != len(set(prop_ids)):
            raise ValueError("3D 舞台中的道具 ID 不能重复")
        cam_ids = [c.id for c in self.cameras]
        if len(cam_ids) != len(set(cam_ids)):
            raise ValueError("3D 舞台中的机位 ID 不能重复")
        if self.active_camera_id is None:
            self.active_camera_id = self.cameras[0].id
        elif self.active_camera_id not in cam_ids:
            raise ValueError("当前激活机位不存在于机位列表中")
        if self.animation is not None:
            actor_id_set = set(actor_ids)
            cam_id_set = set(cam_ids)
            for track in self.animation.actor_tracks:
                if track.actor_id not in actor_id_set:
                    raise ValueError(f"角色动画轨道引用了不存在的角色 ID：{track.actor_id}")
            for track in self.animation.camera_tracks:
                if track.camera_id not in cam_id_set:
                    raise ValueError(f"机位动画轨道引用了不存在的机位 ID：{track.camera_id}")
        return self


def dump_stage3d_settings(model: Stage3DSettings) -> dict[str, Any]:
    """序列化 Stage3DSettings：未启用动画时省略 animation 键，确保静态节点与旧版结构完全一致。"""
    data = model.model_dump()
    if data.get("animation") is None:
        data.pop("animation", None)
    return data


class Stage3DSpatialActorSummary(_StrictModel):
    name: Stage3DName
    color: Stage3DColor = "cobalt"
    horizontal: Literal["left", "center", "right"] = "center"
    depth_layer: Literal["foreground", "midground", "background"] = "midground"
    height_scale: _make_float(0.6, 1.4, "身高比例") = 1.0
    pose_preset: Stage3DPosePreset = "idle"
    left_hand_prop: Stage3DHandProp = "none"
    right_hand_prop: Stage3DHandProp = "none"


class Stage3DSpatialSummary(_StrictModel):
    camera_angle_hint: Literal["eye_level", "low_angle", "high_angle"] = "eye_level"
    visible_actors: list[Stage3DSpatialActorSummary] = Field(default_factory=list, max_length=STAGE3D_MAX_ACTORS)
    prop_count: Annotated[int, Field(strict=True, ge=0, le=STAGE3D_MAX_PROPS)] = 0


def _check_optional_frame_label(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = _clean_text(value, max_len=40, allow_empty=True, label="关键帧标签")
    return cleaned or None


def _check_optional_client_request_id(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) < 8 or len(cleaned) > 64 or any(not (ch.isalnum() or ch in "-_") for ch in cleaned):
        raise ValueError("幂等请求标识须为 8~64 位字母、数字、连字符或下划线")
    return cleaned


class Stage3DRenderMetaIn(_StrictModel):
    camera_id: Stage3DId
    channel: Stage3DChannel = "clay"
    output_mode: Stage3DOutputMode = "current_node"
    rendered_scene_fingerprint: Annotated[str, Field(min_length=8, max_length=64)]
    expected_revision: Revision | None = None
    spatial_summary: Stage3DSpatialSummary = Field(default_factory=Stage3DSpatialSummary)
    target_x: _make_float(-1_000_000.0, 1_000_000.0, "目标 X 坐标") | None = None
    target_y: _make_float(-1_000_000.0, 1_000_000.0, "目标 Y 坐标") | None = None
    target_node_id: Annotated[str, Field(min_length=32, max_length=40)] | None = None
    time_ms: Stage3DTimeMs | None = None
    frame_label: Annotated[str | None, AfterValidator(_check_optional_frame_label)] = None

    @field_validator("rendered_scene_fingerprint")
    @classmethod
    def check_fp(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if not cleaned or any(ch not in "0123456789abcdef" for ch in cleaned):
            raise ValueError("场景指纹格式无效")
        return cleaned


class Stage3DVideoRenderMetaIn(_StrictModel):
    camera_id: Stage3DId
    channel: Stage3DChannel = "clay"
    fps: Annotated[int, Field(strict=True)] = 24
    duration_ms: Annotated[
        int, Field(strict=True, ge=STAGE3D_ANIM_MIN_DURATION_MS, le=STAGE3D_ANIM_MAX_DURATION_MS)
    ]
    rendered_animation_fingerprint: Annotated[str, Field(min_length=8, max_length=64)]
    expected_revision: Revision | None = None
    target_x: _make_float(-1_000_000.0, 1_000_000.0, "目标 X 坐标") | None = None
    target_y: _make_float(-1_000_000.0, 1_000_000.0, "目标 Y 坐标") | None = None
    target_node_id: Annotated[str, Field(min_length=32, max_length=40)] | None = None
    client_request_id: Annotated[str | None, AfterValidator(_check_optional_client_request_id)] = None

    @field_validator("fps")
    @classmethod
    def check_fps(cls, value: int) -> int:
        if isinstance(value, bool) or value not in STAGE3D_ANIM_VALID_FPS:
            raise ValueError("3D 动画导出帧率仅支持 15 或 24 fps")
        return value

    @field_validator("rendered_animation_fingerprint")
    @classmethod
    def check_fp(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if not cleaned or any(ch not in "0123456789abcdef" for ch in cleaned):
            raise ValueError("动画场景指纹格式无效")
        return cleaned


def default_stage3d_settings(preset: Stage3DPresetKey = "duel_confrontation") -> dict[str, Any]:
    """生成经过严格校验的内置 3D 舞台默认场景 JSON。"""
    if preset in ("sword_clash_anim", "chase_dodge_anim"):
        from app.plugins.drama.services import canvas_stage3d_anim

        return canvas_stage3d_anim.build_animated_scene_preset(preset)
    if preset == "empty":
        model = Stage3DSettings(
            active_camera_id="cam-main",
            actors=[],
            props=[],
            cameras=[
                Stage3DCamera(
                    id="cam-main", name="全景主位", position=[0.0, 2.2, 6.0], target=[0.0, 1.1, 0.0],
                    focal_mm=35.0, aspect_ratio="16:9",
                )
            ],
        )
        return dump_stage3d_settings(model)

    if preset == "dialogue_two_shot":
        model = Stage3DSettings(
            active_camera_id="cam-two-shot",
            actors=[
                Stage3DActor(
                    id="actor-a", name="角色甲", color="cobalt", position=[-0.85, 0.0, 0.0],
                    rotation_y=70.0, height_scale=1.02, pose_preset="sit_talk",
                    joints=Stage3DJoints(
                        head_yaw=12.0, torso_pitch=6.0,
                        l_shoulder_pitch=-35.0, l_shoulder_roll=14.0, l_elbow_pitch=-70.0,
                        r_shoulder_pitch=-42.0, r_shoulder_roll=16.0, r_elbow_pitch=-78.0,
                        l_hip_pitch=-82.0, l_knee_pitch=85.0, r_hip_pitch=-82.0, r_knee_pitch=85.0,
                    ),
                    right_hand_prop="cup",
                ),
                Stage3DActor(
                    id="actor-b", name="角色乙", color="vermilion", position=[0.85, 0.0, 0.0],
                    rotation_y=-70.0, height_scale=0.96, pose_preset="sit_talk",
                    joints=Stage3DJoints(
                        head_yaw=-10.0, torso_pitch=4.0,
                        l_shoulder_pitch=-30.0, l_shoulder_roll=12.0, l_elbow_pitch=-65.0,
                        r_shoulder_pitch=-30.0, r_shoulder_roll=12.0, r_elbow_pitch=-65.0,
                        l_hip_pitch=-82.0, l_knee_pitch=85.0, r_hip_pitch=-82.0, r_knee_pitch=85.0,
                    ),
                ),
            ],
            props=[
                Stage3DProp(
                    id="prop-table", kind="table", name="方桌",
                    position=[0.0, 0.0, 0.0], scale=[1.1, 0.78, 0.85],
                ),
                Stage3DProp(
                    id="prop-chair-1", kind="chair", name="木椅左",
                    position=[-0.85, 0.0, 0.0], rotation=[0.0, 90.0, 0.0],
                ),
                Stage3DProp(
                    id="prop-chair-2", kind="chair", name="木椅右",
                    position=[0.85, 0.0, 0.0], rotation=[0.0, -90.0, 0.0],
                ),
            ],
            cameras=[
                Stage3DCamera(
                    id="cam-two-shot", name="双人中景", position=[0.0, 1.45, 3.6], target=[0.0, 1.05, 0.0],
                    focal_mm=50.0, aspect_ratio="16:9",
                ),
                Stage3DCamera(
                    id="cam-ots-a", name="正反打甲", position=[-2.1, 1.4, 1.2], target=[0.85, 1.15, 0.0],
                    focal_mm=85.0, aspect_ratio="16:9",
                ),
            ],
        )
        return dump_stage3d_settings(model)

    if preset == "over_shoulder":
        model = Stage3DSettings(
            active_camera_id="cam-ots",
            actors=[
                Stage3DActor(
                    id="actor-a", name="前景角色", color="cobalt", position=[-0.8, 0.0, 0.6],
                    rotation_y=145.0, height_scale=1.05, pose_preset="idle",
                ),
                Stage3DActor(
                    id="actor-b", name="对面角色", color="amber", position=[0.7, 0.0, -1.2],
                    rotation_y=-25.0, height_scale=0.95, pose_preset="look_back",
                    joints=Stage3DJoints(head_yaw=-42.0, torso_yaw=-25.0),
                ),
            ],
            props=[
                Stage3DProp(
                    id="prop-door", kind="doorway", name="门框",
                    position=[1.6, 0.0, -2.4], scale=[1.5, 2.4, 0.4],
                ),
            ],
            cameras=[
                Stage3DCamera(
                    id="cam-ots", name="越肩镜头", position=[-1.65, 1.58, 1.95], target=[0.65, 1.38, -1.15],
                    focal_mm=50.0, aspect_ratio="16:9",
                ),
            ],
        )
        return dump_stage3d_settings(model)

    # 默认：duel_confrontation（一高一矮持剑对峙 + 越肩与低仰拍双机位）
    model = Stage3DSettings(
        active_camera_id="cam-ots",
        actors=[
            Stage3DActor(
                id="actor-tall", name="高个剑客", color="cobalt", position=[-1.05, 0.0, -0.07],
                rotation_y=88.0, height_scale=1.12, pose_preset="sword_slash",
                joints=Stage3DJoints(
                    head_yaw=4.0, torso_pitch=14.0, torso_yaw=6.0,
                    l_shoulder_pitch=-26.0, l_shoulder_roll=26.0, l_shoulder_yaw=14.0, l_elbow_pitch=-50.0,
                    r_shoulder_pitch=-58.0, r_shoulder_roll=12.0, r_shoulder_yaw=14.0, r_elbow_pitch=-26.0,
                    l_hip_pitch=-28.0, l_hip_roll=8.0, l_knee_pitch=32.0,
                    r_hip_pitch=20.0, r_hip_roll=8.0, r_knee_pitch=18.0,
                ),
                right_hand_prop="sword",
            ),
            Stage3DActor(
                id="actor-short", name="矮个对手", color="vermilion", position=[1.05, 0.0, 0.07],
                rotation_y=-92.0, height_scale=0.88, pose_preset="guard",
                joints=Stage3DJoints(
                    head_pitch=-6.0, head_yaw=-4.0, torso_pitch=12.0, torso_yaw=6.0,
                    l_shoulder_pitch=-46.0, l_shoulder_roll=22.0, l_shoulder_yaw=16.0, l_elbow_pitch=-80.0,
                    r_shoulder_pitch=-44.0, r_shoulder_roll=16.0, r_shoulder_yaw=14.0, r_elbow_pitch=-56.0,
                    l_hip_pitch=-20.0, l_hip_roll=10.0, l_knee_pitch=28.0,
                    r_hip_pitch=22.0, r_hip_roll=8.0, r_knee_pitch=22.0,
                ),
                right_hand_prop="sword",
            ),
        ],
        props=[
            Stage3DProp(
                id="prop-pillar", kind="pillar", name="石柱",
                position=[0.0, 0.0, -3.2], scale=[0.85, 3.6, 0.85],
            ),
            Stage3DProp(
                id="prop-stairs", kind="stairs", name="石阶",
                position=[-2.6, 0.0, -2.6], scale=[1.8, 1.0, 1.8],
            ),
        ],
        cameras=[
            Stage3DCamera(
                id="cam-ots", name="越肩机位", position=[-2.55, 1.72, 1.45], target=[1.0, 1.22, -0.1],
                focal_mm=50.0, aspect_ratio="16:9",
            ),
            Stage3DCamera(
                id="cam-low", name="低仰拍机位", position=[0.1, 0.55, 3.5], target=[0.0, 1.48, 0.0],
                focal_mm=28.0, aspect_ratio="16:9",
            ),
            Stage3DCamera(
                id="cam-wide", name="全景对峙", position=[0.0, 2.2, 5.6], target=[0.0, 1.25, 0.0],
                focal_mm=35.0, aspect_ratio="16:9",
            ),
        ],
    )
    return dump_stage3d_settings(model)


def strip_stage3d_series_bindings(stage3d: dict[str, Any] | None) -> dict[str, Any]:
    """跨剧工作流模板保存时剥离单剧专属 character_id，保留角色名称、色板、身高、姿态、机位与动画轨道。"""
    if not isinstance(stage3d, dict):
        return default_stage3d_settings()
    cloned = deepcopy(stage3d)
    actors = cloned.get("actors")
    if isinstance(actors, list):
        for actor in actors:
            if isinstance(actor, dict):
                actor["character_id"] = None
    return dump_stage3d_settings(Stage3DSettings.model_validate(cloned))


def _q(value: float) -> int:
    """将有限浮点按毫单位取整，确保 Python 与 JavaScript JSON 序列化字节级一致。"""
    return int(round(float(value) * 1000.0))


def _q_vec(vec: list[float]) -> list[int]:
    return [_q(v) for v in vec]


def compute_stage3d_camera_fingerprint(
    stage3d: dict[str, Any] | None,
    camera_id: str,
    channel: str,
) -> str | None:
    """计算指定机位与渲染通道的规范化场景指纹（排除 grid_snap / active_camera_id / 无关机位）。"""
    if not isinstance(stage3d, dict):
        return None
    try:
        parsed = Stage3DSettings.model_validate(stage3d)
    except Exception:  # noqa: BLE001
        return None
    cam = next((c for c in parsed.cameras if c.id == camera_id), None)
    if cam is None:
        return None

    actors_payload = [
        {
            "id": a.id,
            "name": a.name,
            "character_id": a.character_id,
            "color": a.color,
            "position": _q_vec(a.position),
            "rotation_y": _q(a.rotation_y),
            "height_scale": _q(a.height_scale),
            "pose_preset": a.pose_preset,
            "joints": {k: _q(v) for k, v in sorted(a.joints.model_dump().items())},
            "left_hand_prop": a.left_hand_prop,
            "right_hand_prop": a.right_hand_prop,
        }
        for a in parsed.actors
    ]
    props_payload = [
        {
            "id": p.id,
            "kind": p.kind,
            "name": p.name,
            "position": _q_vec(p.position),
            "rotation": _q_vec(p.rotation),
            "scale": _q_vec(p.scale),
        }
        for p in parsed.props
    ]
    payload = {
        "version": parsed.version,
        "channel": channel,
        "camera": {
            "id": cam.id,
            "name": cam.name,
            "position": _q_vec(cam.position),
            "target": _q_vec(cam.target),
            "focal_mm": _q(cam.focal_mm),
            "aspect_ratio": cam.aspect_ratio,
        },
        "actors": actors_payload,
        "props": props_payload,
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def is_stage3d_rendered_snapshot(node: Any, cur_result: Any) -> bool:
    """判断是否为由 stage3d 派生的固定机位构图参考快照图片节点。"""
    return (
        getattr(node, "type", None) == "image"
        and getattr(node, "ref_type", None) is None
        and cur_result is not None
        and getattr(cur_result, "status", None) == "ready"
        and getattr(cur_result, "source", None) == "rendered"
    )


def is_stage3d_rendered_video(node: Any, cur_result: Any) -> bool:
    """判断是否为由 stage3d 派生的 3D 动态预演视频节点（不可直接 AI 生成，可进时间线剪辑）。"""
    return (
        getattr(node, "type", None) == "video"
        and getattr(node, "ref_type", None) is None
        and cur_result is not None
        and getattr(cur_result, "status", None) == "ready"
        and getattr(cur_result, "source", None) == "rendered"
    )


def is_stage3d_rendered_derived(node: Any, cur_result: Any) -> bool:
    """判断是否为任意 3D 导演台派生的只读渲染产物节点（静态快照图或预演动画视频）。"""
    return is_stage3d_rendered_snapshot(node, cur_result) or is_stage3d_rendered_video(node, cur_result)


def build_stage3d_spatial_prompt(params: dict[str, Any] | None) -> str:
    """根据服务端持久化的渲染参数与结构化空间摘要，拼装规范化下游空间构图引导词。"""
    if not isinstance(params, dict):
        return ""
    raw_summary = params.get("spatial_summary")
    if not isinstance(raw_summary, dict):
        return ""
    try:
        summary = Stage3DSpatialSummary.model_validate(raw_summary)
    except Exception:  # noqa: BLE001
        return ""

    channel = params.get("channel") if params.get("channel") in ("clay", "depth") else "clay"
    camera_name = str(params.get("camera_name") or "虚拟机位")[:40]
    focal_mm = params.get("focal_mm")
    aspect_ratio = str(params.get("aspect_ratio") or "16:9")
    channel_label = "深度图（Depth Map）" if channel == "depth" else "3D 素模构图图"
    angle_label = {
        "low_angle": "低机位仰拍",
        "high_angle": "高机位俯拍",
        "eye_level": "平视镜头",
    }.get(summary.camera_angle_hint, "平视镜头")
    focal_part = f"{int(round(float(focal_mm)))}mm" if isinstance(focal_mm, int | float) else "50mm"
    frame_label = str(params.get("frame_label") or "").strip()[:40]
    time_ms = params.get("time_ms")
    moment_part = ""
    if frame_label:
        moment_part = f"｜{frame_label}"
    elif isinstance(time_ms, int) and not isinstance(time_ms, bool) and time_ms >= 0:
        moment_part = f"｜时刻 {time_ms / 1000.0:.2f}s"

    header = (
        f"【3D空间构图参考｜{channel_label}｜{camera_name}{moment_part}"
        f"｜{angle_label}｜{focal_part}｜{aspect_ratio}】"
    )
    actor_chunks: list[str] = []
    horiz_map = {"left": "画面左侧", "center": "画面中央", "right": "画面右侧"}
    depth_map = {"foreground": "前景", "midground": "中景", "background": "后景"}
    for actor in summary.visible_actors:
        pos_desc = f"{horiz_map[actor.horizontal]}{depth_map[actor.depth_layer]}"
        color_desc = _COLOR_LABELS.get(actor.color, actor.color)
        pose_desc = _POSE_LABELS.get(actor.pose_preset, actor.pose_preset)
        height_desc = ""
        if actor.height_scale >= 1.07:
            height_desc = "身材偏高"
        elif actor.height_scale <= 0.93:
            height_desc = "身材偏矮"
        hand_parts: list[str] = []
        if actor.left_hand_prop != "none":
            hand_parts.append(f"左手持{_HAND_PROP_LABELS[actor.left_hand_prop]}")
        if actor.right_hand_prop != "none":
            hand_parts.append(f"右手持{_HAND_PROP_LABELS[actor.right_hand_prop]}")
        details = [f"动作：{pose_desc}"]
        if height_desc:
            details.append(height_desc)
        details.extend(hand_parts)
        actor_chunks.append(f"{pos_desc}（{color_desc}标记）为「{actor.name}」（{'，'.join(details)}）")

    actor_clause = f"人物空间站位与姿态：{'；'.join(actor_chunks)}。" if actor_chunks else ""
    if channel == "depth":
        style_rule = (
            "参考图为近亮远暗线性深度图，请严格锁定参考图中的前景/中景/后景遮挡关系、人物身高透视与空间纵深层次，"
            "切勿保留黑白灰度深度图外观，完全按剧情与剧内角色设定以真实电影质感渲染。"
        )
    else:
        style_rule = (
            "请严格锁定参考图中的人物左右站位、前后景深、身高比例、肢体姿态与镜头透视关系，"
            "忽略参考图的素模纯色几何材质与简化人偶外观，完全按剧情与剧内角色造型设定以写实影视质感渲染。"
        )
    return f"{header}{actor_clause}{style_rule}"


def resolve_upstream_spatial_prompt(
    node: Any,
    cur_result: Any,
    parent_stage3d_node: Any = None,
) -> str:
    """确定性空间注入开关优先级解析（canvas_run 与 canvas_fingerprint 共用）：
    1. stage3d 节点：读 settings.stage3d.inject_spatial_prompt（默认 True）
    2. rendered 派生 image 节点：本节点 settings.inject_spatial_prompt > 父 stage3d 节点开关 > 渲染快照 params > True
    """
    if cur_result is None or getattr(cur_result, "status", None) != "ready":
        return ""
    if getattr(cur_result, "source", None) != "rendered":
        return ""
    params = cur_result.params if isinstance(getattr(cur_result, "params", None), dict) else {}
    settings = node.settings if isinstance(getattr(node, "settings", None), dict) else {}
    node_type = getattr(node, "type", None)

    enabled: bool
    if node_type == "stage3d":
        st = settings.get("stage3d") if isinstance(settings.get("stage3d"), dict) else {}
        enabled = bool(st.get("inject_spatial_prompt", True))
    elif node_type == "image":
        override = settings.get("inject_spatial_prompt")
        if isinstance(override, bool):
            enabled = override
        elif parent_stage3d_node is not None and getattr(parent_stage3d_node, "type", None) == "stage3d":
            p_settings = parent_stage3d_node.settings if isinstance(parent_stage3d_node.settings, dict) else {}
            p_st = p_settings.get("stage3d") if isinstance(p_settings.get("stage3d"), dict) else {}
            enabled = bool(p_st.get("inject_spatial_prompt", True))
        else:
            enabled = bool(params.get("inject_spatial_prompt", True))
    else:
        return ""

    if not enabled:
        return ""
    return build_stage3d_spatial_prompt(params)


def summarize_stage3d_for_agent(node_settings: dict[str, Any] | None, cur_result: Any) -> dict[str, Any]:
    """为智能体 drama_canvas_get 与 3D 悬浮面板生成紧凑舞台摘要（含 0-based 索引与动画概要，保护 7200 字符预算）。"""
    st = (node_settings or {}).get("stage3d") if isinstance(node_settings, dict) else None
    if not isinstance(st, dict):
        return {"actor_count": 0, "prop_count": 0, "cameras": [], "has_render": False, "has_animation": False}
    actors = st.get("actors") if isinstance(st.get("actors"), list) else []
    props = st.get("props") if isinstance(st.get("props"), list) else []
    cameras = st.get("cameras") if isinstance(st.get("cameras"), list) else []
    anim = st.get("animation") if isinstance(st.get("animation"), dict) else None
    params = cur_result.params if (cur_result is not None and isinstance(cur_result.params, dict)) else {}
    summary: dict[str, Any] = {
        "actor_count": len(actors),
        "actors": [
            {
                "index": idx,
                "name": str(a.get("name") or "")[:24],
                "bound_character_id": a.get("character_id"),
                "pose": a.get("pose_preset", "idle"),
                "right_hand_prop": a.get("right_hand_prop", "none"),
            }
            for idx, a in enumerate(actors[:STAGE3D_MAX_ACTORS])
            if isinstance(a, dict)
        ],
        "prop_count": len(props),
        "props": [
            {
                "index": idx,
                "prop_kind": str(p.get("kind") or "box"),
                "name": str(p.get("name") or "")[:20],
            }
            for idx, p in enumerate(props[:12])
            if isinstance(p, dict)
        ],
        "active_camera_id": st.get("active_camera_id"),
        "cameras": [
            {
                "index": idx,
                "id": str(c.get("id") or "")[:32],
                "name": str(c.get("name") or "")[:24],
                "focal_mm": c.get("focal_mm", 50),
                "aspect_ratio": c.get("aspect_ratio", "16:9"),
            }
            for idx, c in enumerate(cameras[:STAGE3D_MAX_CAMERAS])
            if isinstance(c, dict)
        ],
        "inject_spatial_prompt": bool(st.get("inject_spatial_prompt", True)),
        "has_render": bool(cur_result is not None and cur_result.status == "ready" and cur_result.media_object_id),
        "last_render_camera": params.get("camera_name") if cur_result is not None else None,
        "last_render_channel": params.get("channel") if cur_result is not None else None,
        "has_animation": anim is not None,
    }
    if anim is not None:
        a_tracks = anim.get("actor_tracks") if isinstance(anim.get("actor_tracks"), list) else []
        c_tracks = anim.get("camera_tracks") if isinstance(anim.get("camera_tracks"), list) else []
        summary["animation"] = {
            "duration_ms": anim.get("duration_ms", 3600),
            "fps": anim.get("fps", 24),
            "actor_track_count": len(a_tracks),
            "actor_keyframe_total": sum(
                len(t.get("keyframes", [])) for t in a_tracks if isinstance(t, dict)
            ),
            "camera_track_count": len(c_tracks),
            "camera_keyframe_total": sum(
                len(t.get("keyframes", [])) for t in c_tracks if isinstance(t, dict)
            ),
        }
    return summary

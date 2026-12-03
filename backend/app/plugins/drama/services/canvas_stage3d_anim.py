"""3D 导演台关键帧动画求值器、动作/运镜预设库、三级指纹及 AI 搭景/节拍编舞编译器。

所有插值与量化公式严格与前端 stage3d/animation.ts 一一对应：
- 帧数与时间戳采用纯整数公式，彻底消除 Python round 与 JS Math.round 漂移；
- 最短角弧采用跨语言正模公式；
- 机位安全投影严格保持在 [-80, 80]^3 内；
- 所有智能体参数模型禁绝整数 Literal 枚举与 references.py 保留键。
"""

from __future__ import annotations

import hashlib
import json
import math
from copy import deepcopy
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.plugins.drama.services.canvas_stage3d import (
    STAGE3D_ANIM_MAX_DURATION_MS,
    STAGE3D_ANIM_MIN_DURATION_MS,
    STAGE3D_ANIM_VALID_FPS,
    STAGE3D_MAX_ACTORS,
    STAGE3D_MAX_CAMERAS,
    STAGE3D_MAX_EXPORT_FRAMES,
    STAGE3D_MAX_KEYFRAMES_PER_TRACK,
    STAGE3D_MAX_PROPS,
    Stage3DActionClipKey,
    Stage3DActor,
    Stage3DActorKeyframe,
    Stage3DActorTrack,
    Stage3DAnimation,
    Stage3DAspectRatio,
    Stage3DCamera,
    Stage3DCameraKeyframe,
    Stage3DCameraMotionKey,
    Stage3DCameraTrack,
    Stage3DColor,
    Stage3DEasing,
    Stage3DHandProp,
    Stage3DJoints,
    Stage3DPosePreset,
    Stage3DPresetKey,
    Stage3DProp,
    Stage3DPropKind,
    Stage3DSettings,
    _q,
    _q_vec,
    compute_stage3d_camera_fingerprint,
    default_stage3d_settings,
    dump_stage3d_settings,
)

Stage3DZoneX = Literal["left", "center_left", "center", "center_right", "right"]
Stage3DZoneZ = Literal["foreground", "midground", "background"]
Stage3DFacing = Literal["camera", "away", "left", "right", "center"]
Stage3DScalePreset = Literal["small", "medium", "large"]
Stage3DShotSize = Literal["extreme_wide", "wide", "medium", "close_up", "over_shoulder"]
Stage3DCameraAngle = Literal["eye_level", "low_angle", "high_angle"]
Stage3DOpKind = Literal["add", "update", "remove"]

_ZONE_X_METERS: dict[str, float] = {
    "left": -3.2,
    "center_left": -1.5,
    "center": 0.0,
    "center_right": 1.5,
    "right": 3.2,
}
_ZONE_Z_METERS: dict[str, float] = {
    "foreground": 2.2,
    "midground": 0.0,
    "background": -2.6,
}
_FACING_DEG: dict[str, float] = {
    "camera": 0.0,
    "away": 180.0,
    "left": -90.0,
    "right": 90.0,
    "center": 0.0,
}
_ACTOR_COLOR_CYCLE: tuple[Stage3DColor, ...] = (
    "cobalt",
    "vermilion",
    "emerald",
    "amber",
    "violet",
    "teal",
    "rose",
    "slate",
)
_SHOT_DISTANCE: dict[str, float] = {
    "extreme_wide": 8.5,
    "wide": 5.8,
    "medium": 3.6,
    "close_up": 1.85,
    "over_shoulder": 2.6,
}
_SHOT_DEFAULT_FOCAL: dict[str, float] = {
    "extreme_wide": 24.0,
    "wide": 35.0,
    "medium": 50.0,
    "close_up": 85.0,
    "over_shoulder": 50.0,
}
_PROP_DEFAULT_SCALE: dict[str, tuple[float, float, float]] = {
    "floor": (8.0, 0.2, 8.0),
    "wall": (4.0, 3.0, 0.3),
    "pillar": (0.85, 3.6, 0.85),
    "table": (1.2, 0.78, 0.85),
    "chair": (0.6, 0.9, 0.6),
    "doorway": (1.6, 2.5, 0.4),
    "window": (1.8, 1.5, 0.3),
    "stairs": (1.8, 1.0, 1.8),
    "box": (1.0, 1.0, 1.0),
}
_SCALE_MULT: dict[str, float] = {"small": 0.72, "medium": 1.0, "large": 1.45}

_JOINT_KEYS: tuple[str, ...] = tuple(Stage3DJoints.model_fields.keys())
_DEFAULT_JOINTS_DICT: dict[str, float] = Stage3DJoints().model_dump()

POSE_PRESET_JOINTS: dict[str, dict[str, float]] = {
    "idle": {**_DEFAULT_JOINTS_DICT},
    "custom": {**_DEFAULT_JOINTS_DICT},
    "walk": {
        **_DEFAULT_JOINTS_DICT,
        "torso_pitch": 6.0,
        "torso_yaw": 8.0,
        "l_shoulder_pitch": -28.0,
        "l_elbow_pitch": -24.0,
        "r_shoulder_pitch": 22.0,
        "r_elbow_pitch": -18.0,
        "l_hip_pitch": 20.0,
        "l_knee_pitch": 18.0,
        "r_hip_pitch": -26.0,
        "r_knee_pitch": 14.0,
    },
    "run": {
        **_DEFAULT_JOINTS_DICT,
        "torso_pitch": 20.0,
        "torso_yaw": 12.0,
        "l_shoulder_pitch": -56.0,
        "l_elbow_pitch": -82.0,
        "r_shoulder_pitch": 42.0,
        "r_elbow_pitch": -74.0,
        "l_hip_pitch": 34.0,
        "l_knee_pitch": 68.0,
        "r_hip_pitch": -52.0,
        "r_knee_pitch": 24.0,
    },
    "combat_stance": {
        **_DEFAULT_JOINTS_DICT,
        "head_yaw": -8.0,
        "torso_pitch": 12.0,
        "torso_yaw": 10.0,
        "l_shoulder_pitch": -46.0,
        "l_shoulder_roll": 24.0,
        "l_elbow_pitch": -78.0,
        "r_shoulder_pitch": -38.0,
        "r_shoulder_roll": 14.0,
        "r_shoulder_yaw": 10.0,
        "r_elbow_pitch": -56.0,
        "l_hip_pitch": -26.0,
        "l_hip_roll": 12.0,
        "l_knee_pitch": 34.0,
        "r_hip_pitch": 18.0,
        "r_hip_roll": 10.0,
        "r_knee_pitch": 24.0,
    },
    "sword_slash": {
        **_DEFAULT_JOINTS_DICT,
        "head_yaw": 4.0,
        "torso_pitch": 16.0,
        "torso_yaw": 6.0,
        "l_shoulder_pitch": -26.0,
        "l_shoulder_roll": 26.0,
        "l_shoulder_yaw": 14.0,
        "l_elbow_pitch": -50.0,
        "r_shoulder_pitch": -62.0,
        "r_shoulder_roll": 12.0,
        "r_shoulder_yaw": 14.0,
        "r_elbow_pitch": -24.0,
        "l_hip_pitch": -28.0,
        "l_hip_roll": 8.0,
        "l_knee_pitch": 32.0,
        "r_hip_pitch": 20.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 18.0,
    },
    "guard": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -6.0,
        "head_yaw": -4.0,
        "torso_pitch": 12.0,
        "torso_yaw": 6.0,
        "l_shoulder_pitch": -46.0,
        "l_shoulder_roll": 22.0,
        "l_shoulder_yaw": 16.0,
        "l_elbow_pitch": -80.0,
        "r_shoulder_pitch": -44.0,
        "r_shoulder_roll": 16.0,
        "r_shoulder_yaw": 14.0,
        "r_elbow_pitch": -56.0,
        "l_hip_pitch": -20.0,
        "l_hip_roll": 10.0,
        "l_knee_pitch": 28.0,
        "r_hip_pitch": 22.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 22.0,
    },
    "sit_talk": {
        **_DEFAULT_JOINTS_DICT,
        "head_yaw": 8.0,
        "torso_pitch": 6.0,
        "l_shoulder_pitch": -34.0,
        "l_shoulder_roll": 14.0,
        "l_elbow_pitch": -72.0,
        "r_shoulder_pitch": -40.0,
        "r_shoulder_roll": 16.0,
        "r_elbow_pitch": -76.0,
        "l_hip_pitch": -82.0,
        "l_knee_pitch": 85.0,
        "r_hip_pitch": -82.0,
        "r_knee_pitch": 85.0,
    },
    "look_back": {
        **_DEFAULT_JOINTS_DICT,
        "head_yaw": -46.0,
        "torso_yaw": -28.0,
        "l_shoulder_pitch": -10.0,
        "r_shoulder_pitch": 12.0,
    },
    "arms_crossed": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -6.0,
        "head_yaw": 12.0,
        "torso_pitch": -4.0,
        "torso_yaw": -10.0,
        "l_shoulder_pitch": -34.0,
        "l_shoulder_roll": 12.0,
        "l_shoulder_yaw": -42.0,
        "l_elbow_pitch": -102.0,
        "r_shoulder_pitch": -42.0,
        "r_shoulder_roll": 12.0,
        "r_shoulder_yaw": 44.0,
        "r_elbow_pitch": -108.0,
        "l_hip_pitch": -8.0,
        "l_hip_roll": 8.0,
        "l_knee_pitch": 12.0,
        "r_hip_pitch": 6.0,
        "r_hip_roll": 6.0,
        "r_knee_pitch": 6.0,
    },
    "sword_thrust": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -6.0,
        "head_yaw": -6.0,
        "torso_pitch": 16.0,
        "torso_yaw": 8.0,
        "l_shoulder_pitch": 28.0,
        "l_shoulder_roll": 24.0,
        "l_shoulder_yaw": 10.0,
        "l_elbow_pitch": -68.0,
        "r_shoulder_pitch": -96.0,
        "r_shoulder_roll": 8.0,
        "r_shoulder_yaw": 14.0,
        "r_elbow_pitch": -8.0,
        "l_hip_pitch": -52.0,
        "l_hip_roll": 8.0,
        "l_knee_pitch": 56.0,
        "r_hip_pitch": 32.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 14.0,
    },
    "high_guard": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -10.0,
        "head_yaw": 6.0,
        "torso_pitch": -8.0,
        "torso_yaw": -18.0,
        "l_shoulder_pitch": -136.0,
        "l_shoulder_roll": 18.0,
        "l_shoulder_yaw": -26.0,
        "l_elbow_pitch": -46.0,
        "r_shoulder_pitch": -148.0,
        "r_shoulder_roll": 22.0,
        "r_shoulder_yaw": 18.0,
        "r_elbow_pitch": -38.0,
        "l_hip_pitch": -28.0,
        "l_hip_roll": 12.0,
        "l_knee_pitch": 34.0,
        "r_hip_pitch": 20.0,
        "r_hip_roll": 10.0,
        "r_knee_pitch": 20.0,
    },
    "punch_strike": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 4.0,
        "head_yaw": -14.0,
        "torso_pitch": 18.0,
        "torso_yaw": 24.0,
        "l_shoulder_pitch": -44.0,
        "l_shoulder_roll": 18.0,
        "l_shoulder_yaw": -28.0,
        "l_elbow_pitch": -116.0,
        "r_shoulder_pitch": -96.0,
        "r_shoulder_roll": 10.0,
        "r_shoulder_yaw": 16.0,
        "r_elbow_pitch": -6.0,
        "l_hip_pitch": -38.0,
        "l_hip_roll": 10.0,
        "l_knee_pitch": 42.0,
        "r_hip_pitch": 24.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 18.0,
    },
    "high_kick": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 4.0,
        "head_yaw": -12.0,
        "torso_pitch": -16.0,
        "torso_yaw": -24.0,
        "l_shoulder_pitch": -46.0,
        "l_shoulder_roll": 28.0,
        "l_shoulder_yaw": -18.0,
        "l_elbow_pitch": -92.0,
        "r_shoulder_pitch": -24.0,
        "r_shoulder_roll": 36.0,
        "r_shoulder_yaw": 12.0,
        "r_elbow_pitch": -78.0,
        "l_hip_pitch": -8.0,
        "l_hip_roll": 6.0,
        "l_knee_pitch": 14.0,
        "r_hip_pitch": -102.0,
        "r_hip_roll": 28.0,
        "r_knee_pitch": 12.0,
    },
    "pistol_aim": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 4.0,
        "head_yaw": -10.0,
        "torso_pitch": 10.0,
        "torso_yaw": 14.0,
        "l_shoulder_pitch": -88.0,
        "l_shoulder_roll": 8.0,
        "l_shoulder_yaw": -28.0,
        "l_elbow_pitch": -16.0,
        "r_shoulder_pitch": -94.0,
        "r_shoulder_roll": 6.0,
        "r_shoulder_yaw": 16.0,
        "r_elbow_pitch": -8.0,
        "l_hip_pitch": -24.0,
        "l_hip_roll": 12.0,
        "l_knee_pitch": 30.0,
        "r_hip_pitch": 14.0,
        "r_hip_roll": 10.0,
        "r_knee_pitch": 20.0,
    },
    "point_accuse": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -4.0,
        "head_yaw": -6.0,
        "torso_pitch": 14.0,
        "torso_yaw": 16.0,
        "l_shoulder_pitch": 18.0,
        "l_shoulder_roll": 22.0,
        "l_shoulder_yaw": 8.0,
        "l_elbow_pitch": -56.0,
        "r_shoulder_pitch": -96.0,
        "r_shoulder_roll": 10.0,
        "r_shoulder_yaw": 10.0,
        "r_elbow_pitch": -6.0,
        "l_hip_pitch": -24.0,
        "l_hip_roll": 8.0,
        "l_knee_pitch": 28.0,
        "r_hip_pitch": 18.0,
        "r_hip_roll": 6.0,
        "r_knee_pitch": 12.0,
    },
    "kneel_plead": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 16.0,
        "head_yaw": 0.0,
        "torso_pitch": 18.0,
        "torso_yaw": 0.0,
        "l_shoulder_pitch": -36.0,
        "l_shoulder_roll": 14.0,
        "l_shoulder_yaw": -22.0,
        "l_elbow_pitch": -74.0,
        "r_shoulder_pitch": -36.0,
        "r_shoulder_roll": 14.0,
        "r_shoulder_yaw": 22.0,
        "r_elbow_pitch": -74.0,
        "l_hip_pitch": -86.0,
        "l_hip_roll": 10.0,
        "l_knee_pitch": 92.0,
        "r_hip_pitch": 12.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 118.0,
    },
    "bow_salute": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 18.0,
        "head_yaw": 0.0,
        "torso_pitch": 24.0,
        "torso_yaw": 0.0,
        "l_shoulder_pitch": -56.0,
        "l_shoulder_roll": 24.0,
        "l_shoulder_yaw": -42.0,
        "l_elbow_pitch": -96.0,
        "r_shoulder_pitch": -56.0,
        "r_shoulder_roll": 24.0,
        "r_shoulder_yaw": 42.0,
        "r_elbow_pitch": -96.0,
        "l_hip_pitch": -6.0,
        "l_hip_roll": 5.0,
        "l_knee_pitch": 8.0,
        "r_hip_pitch": -6.0,
        "r_hip_roll": 5.0,
        "r_knee_pitch": 8.0,
    },
    "hands_up": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -6.0,
        "head_yaw": 8.0,
        "torso_pitch": -8.0,
        "torso_yaw": 6.0,
        "l_shoulder_pitch": -124.0,
        "l_shoulder_roll": 42.0,
        "l_shoulder_yaw": 12.0,
        "l_elbow_pitch": -62.0,
        "r_shoulder_pitch": -124.0,
        "r_shoulder_roll": 42.0,
        "r_shoulder_yaw": -12.0,
        "r_elbow_pitch": -62.0,
        "l_hip_pitch": -10.0,
        "l_hip_roll": 8.0,
        "l_knee_pitch": 16.0,
        "r_hip_pitch": 10.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 12.0,
    },
    "hold_head": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 28.0,
        "head_yaw": 0.0,
        "torso_pitch": 26.0,
        "torso_yaw": 0.0,
        "l_shoulder_pitch": -116.0,
        "l_shoulder_roll": 38.0,
        "l_shoulder_yaw": -26.0,
        "l_elbow_pitch": -132.0,
        "r_shoulder_pitch": -116.0,
        "r_shoulder_roll": 38.0,
        "r_shoulder_yaw": 26.0,
        "r_elbow_pitch": -132.0,
        "l_hip_pitch": -20.0,
        "l_hip_roll": 8.0,
        "l_knee_pitch": 28.0,
        "r_hip_pitch": -16.0,
        "r_hip_roll": 8.0,
        "r_knee_pitch": 24.0,
    },
    "lean_think": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": 12.0,
        "head_yaw": -14.0,
        "torso_pitch": 6.0,
        "torso_yaw": -8.0,
        "l_shoulder_pitch": 16.0,
        "l_shoulder_roll": 12.0,
        "l_shoulder_yaw": -18.0,
        "l_elbow_pitch": -68.0,
        "r_shoulder_pitch": -66.0,
        "r_shoulder_roll": 16.0,
        "r_shoulder_yaw": 34.0,
        "r_elbow_pitch": -126.0,
        "l_hip_pitch": -6.0,
        "l_hip_roll": 6.0,
        "l_knee_pitch": 8.0,
        "r_hip_pitch": 6.0,
        "r_hip_roll": 4.0,
        "r_knee_pitch": 4.0,
    },
    "crouch_sneak": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -18.0,
        "head_yaw": 6.0,
        "torso_pitch": 38.0,
        "torso_yaw": 10.0,
        "l_shoulder_pitch": -44.0,
        "l_shoulder_roll": 20.0,
        "l_shoulder_yaw": -18.0,
        "l_elbow_pitch": -86.0,
        "r_shoulder_pitch": -36.0,
        "r_shoulder_roll": 18.0,
        "r_shoulder_yaw": 14.0,
        "r_elbow_pitch": -74.0,
        "l_hip_pitch": -96.0,
        "l_hip_roll": 14.0,
        "l_knee_pitch": 112.0,
        "r_hip_pitch": -72.0,
        "r_hip_roll": 12.0,
        "r_knee_pitch": 106.0,
    },
    "jump_leap": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -10.0,
        "head_yaw": 0.0,
        "torso_pitch": 24.0,
        "torso_yaw": 12.0,
        "l_shoulder_pitch": -126.0,
        "l_shoulder_roll": 34.0,
        "l_shoulder_yaw": 12.0,
        "l_elbow_pitch": -32.0,
        "r_shoulder_pitch": 42.0,
        "r_shoulder_roll": 36.0,
        "r_shoulder_yaw": -10.0,
        "r_elbow_pitch": -42.0,
        "l_hip_pitch": -88.0,
        "l_hip_roll": 10.0,
        "l_knee_pitch": 94.0,
        "r_hip_pitch": 34.0,
        "r_hip_roll": 10.0,
        "r_knee_pitch": 68.0,
    },
    "stagger_hit": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -28.0,
        "head_yaw": 14.0,
        "torso_pitch": -30.0,
        "torso_yaw": -18.0,
        "l_shoulder_pitch": -38.0,
        "l_shoulder_roll": 62.0,
        "l_shoulder_yaw": 24.0,
        "l_elbow_pitch": -34.0,
        "r_shoulder_pitch": -42.0,
        "r_shoulder_roll": 58.0,
        "r_shoulder_yaw": -22.0,
        "r_elbow_pitch": -38.0,
        "l_hip_pitch": -16.0,
        "l_hip_roll": 10.0,
        "l_knee_pitch": 30.0,
        "r_hip_pitch": 26.0,
        "r_hip_roll": 10.0,
        "r_knee_pitch": 36.0,
    },
    "dodge_lean": {
        **_DEFAULT_JOINTS_DICT,
        "head_pitch": -12.0,
        "head_yaw": 24.0,
        "torso_pitch": 36.0,
        "torso_yaw": -36.0,
        "l_shoulder_pitch": -34.0,
        "l_shoulder_roll": 32.0,
        "l_shoulder_yaw": 14.0,
        "l_elbow_pitch": -82.0,
        "r_shoulder_pitch": 26.0,
        "r_shoulder_roll": 28.0,
        "r_shoulder_yaw": -12.0,
        "r_elbow_pitch": -64.0,
        "l_hip_pitch": -52.0,
        "l_hip_roll": 18.0,
        "l_knee_pitch": 64.0,
        "r_hip_pitch": -26.0,
        "r_hip_roll": 16.0,
        "r_knee_pitch": 48.0,
    },
}


def _round3(value: float) -> float:
    return int(round(float(value) * 1000.0)) / 1000.0


def _clamp(value: float, lo: float, hi: float) -> float:
    return lo if value < lo else (hi if value > hi else value)


def expected_frame_count(duration_ms: int, fps: int) -> int:
    """纯整数帧数公式（与前端 animation.ts 完全一致，杜绝 round vs Math.round 漂移）。"""
    return min(STAGE3D_MAX_EXPORT_FRAMES, max(2, (duration_ms * fps + 500) // 1000))


def sample_frame_timestamps(duration_ms: int, fps: int) -> list[int]:
    """纯整数半上舍入采样时间戳序列，首帧必为 0ms，末帧必为 duration_ms。"""
    count = expected_frame_count(duration_ms, fps)
    denom = 2 * (count - 1)
    return [((i * duration_ms * 2) + (count - 1)) // denom for i in range(count)]


def apply_easing(u: float, easing: Stage3DEasing) -> float:
    t = _clamp(float(u), 0.0, 1.0)
    if easing == "linear":
        return t
    if easing == "ease_in_out":
        return 2.0 * t * t if t < 0.5 else 1.0 - ((-2.0 * t + 2.0) ** 2) / 2.0
    if easing == "ease_out_snap":
        return 1.0 - ((1.0 - t) ** 3)
    if easing == "ease_in_rush":
        return t * t * t
    if easing == "step":
        return 0.0 if t < 1.0 else 1.0
    return t


def lerp_angle_deg(a: float, b: float, t: float) -> float:
    """跨语言正模最短角弧插值（结果与 JS 版本按位一致，规范在 [-360, 360]）。"""
    rem = ((b - a) % 360.0 + 360.0) % 360.0
    delta = ((rem + 180.0) % 360.0) - 180.0
    val = a + delta * t
    while val > 360.0:
        val -= 360.0
    while val < -360.0:
        val += 360.0
    return _round3(val)


def _lerp_vec3(a: list[float], b: list[float], t: float) -> list[float]:
    return [
        _round3(a[0] + (b[0] - a[0]) * t),
        _round3(a[1] + (b[1] - a[1]) * t),
        _round3(a[2] + (b[2] - a[2]) * t),
    ]


def safe_project_camera_position(
    pos: list[float],
    target: list[float],
    preferred_dir: list[float] | None = None,
) -> list[float]:
    """确保插值后的机位坐标与目标点距离 >= 0.05 且严格位于 [-80, 80]^3 内。"""
    clamped = [_round3(_clamp(v, -80.0, 80.0)) for v in pos]
    dx = clamped[0] - target[0]
    dy = clamped[1] - target[1]
    dz = clamped[2] - target[2]
    if math.sqrt(dx * dx + dy * dy + dz * dz) >= 0.05:
        return clamped

    candidates: list[tuple[float, float, float]] = []
    if preferred_dir is not None and len(preferred_dir) == 3:
        plen = math.sqrt(preferred_dir[0] ** 2 + preferred_dir[1] ** 2 + preferred_dir[2] ** 2)
        if plen >= 1e-6:
            candidates.append((preferred_dir[0] / plen, preferred_dir[1] / plen, preferred_dir[2] / plen))
    candidates.extend(
        [
            (0.0, 0.0, 1.0),
            (0.0, 0.0, -1.0),
            (1.0, 0.0, 0.0),
            (-1.0, 0.0, 0.0),
            (0.0, 1.0, 0.0),
            (0.0, -1.0, 0.0),
        ]
    )
    for ux, uy, uz in candidates:
        cand = [
            _round3(target[0] + ux * 0.5),
            _round3(target[1] + uy * 0.5),
            _round3(target[2] + uz * 0.5),
        ]
        if all(-80.0 <= c <= 80.0 for c in cand):
            return cand
    return [_round3(_clamp(target[0], -79.5, 79.5)), _round3(target[1]), _round3(_clamp(target[2] + 0.5, -80.0, 80.0))]


def _eval_actor_track(actor: Stage3DActor, keyframes: list[Stage3DActorKeyframe], time_ms: int) -> dict[str, Any]:
    out = actor.model_dump()
    if not keyframes:
        return out
    if time_ms <= keyframes[0].time_ms:
        kf = keyframes[0]
        out["position"] = list(kf.position)
        out["rotation_y"] = kf.rotation_y
        out["pose_preset"] = kf.pose_preset
        out["joints"] = kf.joints.model_dump()
        return out
    if time_ms >= keyframes[-1].time_ms:
        kf = keyframes[-1]
        out["position"] = list(kf.position)
        out["rotation_y"] = kf.rotation_y
        out["pose_preset"] = kf.pose_preset
        out["joints"] = kf.joints.model_dump()
        return out

    prev_kf = keyframes[0]
    next_kf = keyframes[-1]
    for idx in range(len(keyframes) - 1):
        if keyframes[idx].time_ms <= time_ms <= keyframes[idx + 1].time_ms:
            prev_kf = keyframes[idx]
            next_kf = keyframes[idx + 1]
            break

    span = max(1, next_kf.time_ms - prev_kf.time_ms)
    u = apply_easing((time_ms - prev_kf.time_ms) / span, prev_kf.easing)
    pos = _lerp_vec3(prev_kf.position, next_kf.position, u)
    pos = [
        _round3(_clamp(pos[0], -50.0, 50.0)),
        _round3(_clamp(pos[1], -5.0, 20.0)),
        _round3(_clamp(pos[2], -50.0, 50.0)),
    ]
    rot = lerp_angle_deg(prev_kf.rotation_y, next_kf.rotation_y, u)
    j0 = prev_kf.joints.model_dump()
    j1 = next_kf.joints.model_dump()
    joints = {k: _round3(j0[k] + (j1[k] - j0[k]) * u) for k in _JOINT_KEYS}
    out["position"] = pos
    out["rotation_y"] = rot
    out["pose_preset"] = prev_kf.pose_preset if u < 0.5 else next_kf.pose_preset
    out["joints"] = joints
    return out


def _eval_camera_track(cam: Stage3DCamera, keyframes: list[Stage3DCameraKeyframe], time_ms: int) -> dict[str, Any]:
    out = cam.model_dump()
    if not keyframes:
        return out
    if time_ms <= keyframes[0].time_ms:
        kf = keyframes[0]
        out["position"] = list(kf.position)
        out["target"] = list(kf.target)
        out["focal_mm"] = kf.focal_mm
        return out
    if time_ms >= keyframes[-1].time_ms:
        kf = keyframes[-1]
        out["position"] = list(kf.position)
        out["target"] = list(kf.target)
        out["focal_mm"] = kf.focal_mm
        return out

    prev_kf = keyframes[0]
    next_kf = keyframes[-1]
    for idx in range(len(keyframes) - 1):
        if keyframes[idx].time_ms <= time_ms <= keyframes[idx + 1].time_ms:
            prev_kf = keyframes[idx]
            next_kf = keyframes[idx + 1]
            break

    span = max(1, next_kf.time_ms - prev_kf.time_ms)
    u = apply_easing((time_ms - prev_kf.time_ms) / span, prev_kf.easing)
    target = [_round3(_clamp(v, -80.0, 80.0)) for v in _lerp_vec3(prev_kf.target, next_kf.target, u)]
    raw_pos = _lerp_vec3(prev_kf.position, next_kf.position, u)
    pref_dir = [
        prev_kf.position[0] - prev_kf.target[0],
        prev_kf.position[1] - prev_kf.target[1],
        prev_kf.position[2] - prev_kf.target[2],
    ]
    pos = safe_project_camera_position(raw_pos, target, pref_dir)
    focal = _round3(_clamp(prev_kf.focal_mm + (next_kf.focal_mm - prev_kf.focal_mm) * u, 16.0, 200.0))
    out["position"] = pos
    out["target"] = target
    out["focal_mm"] = focal
    return out


def evaluate_stage3d_at_time(
    stage3d: dict[str, Any] | Stage3DSettings,
    time_ms: int,
) -> dict[str, Any]:
    """将含 animation 的 3D 场景在指定时刻 time_ms 求值为瞬时静态 Stage3DSettings 字典（不含 animation）。"""
    parsed = stage3d if isinstance(stage3d, Stage3DSettings) else Stage3DSettings.model_validate(stage3d)
    if parsed.animation is None:
        return dump_stage3d_settings(parsed)
    clamped_ms = max(0, min(int(time_ms), parsed.animation.duration_ms))
    actor_tracks = {t.actor_id: t.keyframes for t in parsed.animation.actor_tracks}
    cam_tracks = {t.camera_id: t.keyframes for t in parsed.animation.camera_tracks}
    actors_out = [_eval_actor_track(actor, actor_tracks.get(actor.id, []), clamped_ms) for actor in parsed.actors]
    cams_out = [_eval_camera_track(cam, cam_tracks.get(cam.id, []), clamped_ms) for cam in parsed.cameras]
    evaluated = Stage3DSettings(
        version=parsed.version,
        active_camera_id=parsed.active_camera_id,
        inject_spatial_prompt=parsed.inject_spatial_prompt,
        grid_snap=parsed.grid_snap,
        actors=[Stage3DActor.model_validate(a) for a in actors_out],
        props=list(parsed.props),
        cameras=[Stage3DCamera.model_validate(c) for c in cams_out],
        animation=None,
    )
    return dump_stage3d_settings(evaluated)


def compute_stage3d_frame_fingerprint(
    stage3d: dict[str, Any] | None,
    camera_id: str,
    channel: str,
    time_ms: int | None = None,
) -> str | None:
    """计算静态机位（time_ms=None）或动画指定时刻采样帧（time_ms!=None）的规范化指纹。"""
    if not isinstance(stage3d, dict):
        return None
    if time_ms is None:
        return compute_stage3d_camera_fingerprint(stage3d, camera_id, channel)
    try:
        evaluated = evaluate_stage3d_at_time(stage3d, time_ms)
    except Exception:  # noqa: BLE001
        return None
    return compute_stage3d_camera_fingerprint(evaluated, camera_id, channel)


def compute_stage3d_animation_fingerprint(
    stage3d: dict[str, Any] | None,
    camera_id: str,
    channel: str,
    fps: int | None = None,
) -> str | None:
    """计算整段 3D 动画导出（MP4）的规范化指纹：隔离无关机位及其运镜轨道。"""
    if not isinstance(stage3d, dict):
        return None
    try:
        parsed = Stage3DSettings.model_validate(stage3d)
    except Exception:  # noqa: BLE001
        return None
    if parsed.animation is None:
        return None
    cam = next((c for c in parsed.cameras if c.id == camera_id), None)
    if cam is None:
        return None
    effective_fps = parsed.animation.fps if fps is None else fps
    if effective_fps not in STAGE3D_ANIM_VALID_FPS:
        return None

    actor_tracks_by_id = {t.actor_id: t.keyframes for t in parsed.animation.actor_tracks}
    cam_track = next((t for t in parsed.animation.camera_tracks if t.camera_id == camera_id), None)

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
            "keyframes": [
                {
                    "time_ms": kf.time_ms,
                    "easing": kf.easing,
                    "position": _q_vec(kf.position),
                    "rotation_y": _q(kf.rotation_y),
                    "pose_preset": kf.pose_preset,
                    "joints": {k: _q(v) for k, v in sorted(kf.joints.model_dump().items())},
                }
                for kf in actor_tracks_by_id.get(a.id, [])
            ],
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
        "kind": "animation",
        "channel": channel,
        "fps": effective_fps,
        "duration_ms": parsed.animation.duration_ms,
        "camera": {
            "id": cam.id,
            "name": cam.name,
            "position": _q_vec(cam.position),
            "target": _q_vec(cam.target),
            "focal_mm": _q(cam.focal_mm),
            "aspect_ratio": cam.aspect_ratio,
            "keyframes": [
                {
                    "time_ms": kf.time_ms,
                    "easing": kf.easing,
                    "position": _q_vec(kf.position),
                    "target": _q_vec(kf.target),
                    "focal_mm": _q(kf.focal_mm),
                }
                for kf in (cam_track.keyframes if cam_track is not None else [])
            ],
        },
        "actors": actors_payload,
        "props": props_payload,
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


# ---------------- 动作片段库与运镜预设编译器 ----------------


def _joints_with(base: dict[str, float], **overrides: float) -> Stage3DJoints:
    merged = {**base, **overrides}
    return Stage3DJoints.model_validate(merged)


def _mirror_step_joints(stride_sign: int, *, sprint: bool) -> Stage3DJoints:
    """生成交替迈步/奔跑的单步骨骼姿态（stride_sign=+1 左脚前，-1 右脚前）。"""
    pitch_arm = 54.0 if sprint else 28.0
    elbow = -82.0 if sprint else -26.0
    hip_fwd = -50.0 if sprint else -26.0
    hip_back = 34.0 if sprint else 20.0
    knee_fwd = 26.0 if sprint else 14.0
    knee_back = 72.0 if sprint else 22.0
    torso_pitch = 20.0 if sprint else 6.0
    torso_yaw = 12.0 * stride_sign if sprint else 7.0 * stride_sign
    if stride_sign >= 0:
        return _joints_with(
            _DEFAULT_JOINTS_DICT,
            torso_pitch=torso_pitch,
            torso_yaw=torso_yaw,
            l_shoulder_pitch=pitch_arm,
            l_elbow_pitch=elbow,
            r_shoulder_pitch=-pitch_arm,
            r_elbow_pitch=elbow,
            l_hip_pitch=hip_fwd,
            l_knee_pitch=knee_fwd,
            r_hip_pitch=hip_back,
            r_knee_pitch=knee_back,
        )
    return _joints_with(
        _DEFAULT_JOINTS_DICT,
        torso_pitch=torso_pitch,
        torso_yaw=torso_yaw,
        l_shoulder_pitch=-pitch_arm,
        l_elbow_pitch=elbow,
        r_shoulder_pitch=pitch_arm,
        r_elbow_pitch=elbow,
        l_hip_pitch=hip_back,
        l_knee_pitch=knee_back,
        r_hip_pitch=hip_fwd,
        r_knee_pitch=knee_fwd,
    )


def compile_action_clip(
    action: Stage3DActionClipKey,
    *,
    start_ms: int,
    end_ms: int,
    start_pos: list[float],
    start_rot_y: float,
    move_dx: float = 0.0,
    move_dz: float = 0.0,
    turn_deg: float = 0.0,
    easing: Stage3DEasing = "ease_in_out",
    max_keyframes: int = STAGE3D_MAX_KEYFRAMES_PER_TRACK,
) -> list[Stage3DActorKeyframe]:
    """将单段动作片段编译为确定性关键帧列表（时间严格递增，自动尊重单轨帧数上限）。"""
    span = max(100, end_ms - start_ms)

    def _pt(u: float, dy: float = 0.0, extra_rot: float = 0.0) -> tuple[list[float], float]:
        pos = [
            _round3(_clamp(start_pos[0] + move_dx * u, -50.0, 50.0)),
            _round3(_clamp(start_pos[1] + dy, -5.0, 20.0)),
            _round3(_clamp(start_pos[2] + move_dz * u, -50.0, 50.0)),
        ]
        rot = start_rot_y + turn_deg * u + extra_rot
        while rot > 360.0:
            rot -= 360.0
        while rot < -360.0:
            rot += 360.0
        return pos, _round3(rot)

    def _time(u: float) -> int:
        return start_ms + ((round(u * 1000) * span + 500) // 1000)

    # 连续循环步态：支持「角色一直跑动/行走」跨长时段自动铺步频且不爆 32 帧预算
    if action in ("walk_forward", "dash_sprint"):
        sprint = action == "dash_sprint"
        step_ms = 340 if sprint else 520
        raw_steps = max(2, min(max(2, max_keyframes - 1), (span + step_ms // 2) // step_ms))
        out: list[Stage3DActorKeyframe] = []
        used_times: set[int] = set()
        for idx in range(raw_steps + 1):
            u = idx / raw_steps
            t = start_ms if idx == 0 else (end_ms if idx == raw_steps else _time(u))
            if t in used_times:
                continue
            used_times.add(t)
            stride = 1 if idx % 2 == 0 else -1
            bob = 0.08 if (sprint and idx % 2 == 1 and 0 < idx < raw_steps) else 0.0
            pos, rot = _pt(u, dy=bob)
            out.append(
                Stage3DActorKeyframe(
                    time_ms=t,
                    easing="linear",
                    position=pos,
                    rotation_y=rot,
                    pose_preset="run" if sprint else "walk",
                    joints=_mirror_step_joints(stride, sprint=sprint),
                )
            )
        return out

    # 固定多相动作模板：(u, easing, pose_preset, dy, extra_rot, joints)
    phases: list[tuple[float, Stage3DEasing, Stage3DPosePreset, float, float, Stage3DJoints]]
    if action == "idle_breathe":
        phases = [
            (0.0, "ease_in_out", "idle", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["idle"])),
            (
                0.5,
                "ease_in_out",
                "idle",
                0.0,
                0.0,
                _joints_with(POSE_PRESET_JOINTS["idle"], torso_pitch=-3.0, l_shoulder_roll=16.0, r_shoulder_roll=16.0),
            ),
            (1.0, "ease_in_out", "idle", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["idle"])),
        ]
    elif action == "draw_sword_slash":
        phases = [
            (
                0.0,
                "ease_in_rush",
                "combat_stance",
                0.0,
                0.0,
                Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
            ),
            (
                0.32,
                "ease_out_snap",
                "sword_slash",
                0.0,
                -20.0,
                _joints_with(
                    POSE_PRESET_JOINTS["sword_slash"],
                    torso_pitch=6.0,
                    torso_yaw=-28.0,
                    r_shoulder_pitch=-146.0,
                    r_shoulder_roll=28.0,
                    r_shoulder_yaw=-14.0,
                    r_elbow_pitch=-40.0,
                ),
            ),
            (
                0.68,
                "ease_in_out",
                "sword_slash",
                0.0,
                4.0,
                _joints_with(
                    POSE_PRESET_JOINTS["sword_slash"],
                    torso_pitch=18.0,
                    torso_yaw=6.0,
                    r_shoulder_pitch=-56.0,
                    r_shoulder_roll=12.0,
                    r_shoulder_yaw=16.0,
                    r_elbow_pitch=-20.0,
                    l_hip_pitch=-36.0,
                    l_knee_pitch=44.0,
                ),
            ),
            (1.0, easing, "combat_stance", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"])),
        ]
    elif action == "thrust_lunge":
        phases = [
            (
                0.0,
                "ease_in_rush",
                "combat_stance",
                0.0,
                0.0,
                Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
            ),
            (
                0.3,
                "ease_out_snap",
                "combat_stance",
                0.0,
                -16.0,
                _joints_with(
                    POSE_PRESET_JOINTS["combat_stance"],
                    torso_pitch=14.0,
                    torso_yaw=-22.0,
                    r_shoulder_pitch=-14.0,
                    r_shoulder_yaw=6.0,
                    r_elbow_pitch=-108.0,
                ),
            ),
            (
                0.65,
                "ease_in_out",
                "sword_slash",
                0.0,
                4.0,
                _joints_with(
                    POSE_PRESET_JOINTS["sword_slash"],
                    torso_pitch=14.0,
                    torso_yaw=6.0,
                    r_shoulder_pitch=-98.0,
                    r_shoulder_roll=8.0,
                    r_shoulder_yaw=14.0,
                    r_elbow_pitch=-8.0,
                    l_hip_pitch=-48.0,
                    l_knee_pitch=54.0,
                    r_hip_pitch=30.0,
                    r_knee_pitch=14.0,
                ),
            ),
            (1.0, easing, "combat_stance", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"])),
        ]
    elif action == "spin_slash":
        phases = [
            (
                0.0,
                "ease_in_rush",
                "combat_stance",
                0.0,
                0.0,
                Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
            ),
            (
                0.33,
                "linear",
                "sword_slash",
                0.1,
                120.0,
                _joints_with(
                    POSE_PRESET_JOINTS["sword_slash"],
                    torso_pitch=18.0,
                    torso_yaw=34.0,
                    r_shoulder_pitch=-84.0,
                    r_shoulder_roll=72.0,
                    r_elbow_pitch=-14.0,
                ),
            ),
            (
                0.68,
                "ease_out_snap",
                "sword_slash",
                0.06,
                240.0,
                _joints_with(
                    POSE_PRESET_JOINTS["sword_slash"],
                    torso_pitch=16.0,
                    torso_yaw=-34.0,
                    r_shoulder_pitch=-78.0,
                    r_shoulder_roll=66.0,
                    r_elbow_pitch=-12.0,
                ),
            ),
            (
                1.0,
                easing,
                "combat_stance",
                0.0,
                360.0,
                Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
            ),
        ]
    elif action == "guard_retreat":
        phases = [
            (0.0, "ease_out_snap", "guard", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["guard"])),
            (
                0.45,
                "ease_in_out",
                "guard",
                0.0,
                2.0,
                _joints_with(
                    POSE_PRESET_JOINTS["guard"],
                    torso_pitch=12.0,
                    torso_yaw=6.0,
                    l_shoulder_pitch=-54.0,
                    r_shoulder_pitch=-40.0,
                    r_shoulder_roll=16.0,
                    r_shoulder_yaw=16.0,
                    r_elbow_pitch=-55.0,
                    l_hip_pitch=-28.0,
                    l_knee_pitch=38.0,
                ),
            ),
            (1.0, easing, "guard", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["guard"])),
        ]
    elif action == "dodge_sidestep":
        phases = [
            (
                0.0,
                "ease_out_snap",
                "combat_stance",
                0.0,
                0.0,
                Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
            ),
            (
                0.45,
                "ease_in_out",
                "run",
                0.08,
                -22.0,
                _joints_with(
                    POSE_PRESET_JOINTS["combat_stance"],
                    torso_pitch=34.0,
                    torso_yaw=-32.0,
                    l_hip_pitch=-48.0,
                    l_knee_pitch=62.0,
                    r_hip_pitch=-32.0,
                    r_knee_pitch=48.0,
                ),
            ),
            (1.0, easing, "combat_stance", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"])),
        ]
    elif action == "knockback_stagger":
        phases = [
            (0.0, "ease_out_snap", "guard", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["guard"])),
            (
                0.38,
                "ease_in_out",
                "custom",
                0.0,
                -14.0,
                _joints_with(
                    _DEFAULT_JOINTS_DICT,
                    head_pitch=-26.0,
                    torso_pitch=-28.0,
                    torso_yaw=-18.0,
                    l_shoulder_pitch=-42.0,
                    l_shoulder_roll=54.0,
                    r_shoulder_pitch=-38.0,
                    r_shoulder_roll=50.0,
                    l_hip_pitch=-12.0,
                    l_knee_pitch=28.0,
                    r_hip_pitch=24.0,
                    r_knee_pitch=34.0,
                ),
            ),
            (1.0, easing, "combat_stance", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"])),
        ]
    else:  # turn_look_back
        phases = [
            (0.0, "ease_in_out", "idle", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["idle"])),
            (0.55, "ease_in_out", "look_back", 0.0, 0.0, Stage3DJoints.model_validate(POSE_PRESET_JOINTS["look_back"])),
            (
                1.0,
                easing,
                "look_back",
                0.0,
                0.0,
                _joints_with(POSE_PRESET_JOINTS["look_back"], head_yaw=-62.0, torso_yaw=-38.0),
            ),
        ]

    out_kfs: list[Stage3DActorKeyframe] = []
    seen_t: set[int] = set()
    for idx, (u, seg_ease, preset, dy, extra_rot, joints) in enumerate(phases):
        t = start_ms if idx == 0 else (end_ms if idx == len(phases) - 1 else _time(u))
        if t in seen_t:
            continue
        seen_t.add(t)
        pos, rot = _pt(u, dy=dy, extra_rot=extra_rot)
        out_kfs.append(
            Stage3DActorKeyframe(
                time_ms=t,
                easing=seg_ease,
                position=pos,
                rotation_y=rot,
                pose_preset=preset,
                joints=joints,
            )
        )
    return out_kfs


def compile_camera_motion(
    camera: Stage3DCamera,
    motion: Stage3DCameraMotionKey,
    *,
    duration_ms: int,
    intensity: float = 1.0,
) -> list[Stage3DCameraKeyframe]:
    """根据基础机位与运镜预设生成确定性机位关键帧。"""
    k = _clamp(float(intensity), 0.2, 2.0)
    p0 = list(camera.position)
    t0 = list(camera.target)
    f0 = float(camera.focal_mm)
    dx, dy, dz = p0[0] - t0[0], p0[1] - t0[1], p0[2] - t0[2]
    dist = max(0.5, math.sqrt(dx * dx + dy * dy + dz * dz))

    if motion == "static":
        return [
            Stage3DCameraKeyframe(time_ms=0, easing="linear", position=p0, target=t0, focal_mm=f0),
            Stage3DCameraKeyframe(time_ms=duration_ms, easing="linear", position=p0, target=t0, focal_mm=f0),
        ]

    if motion in ("dolly_in", "dolly_out"):
        scale = max(0.35, 1.0 - 0.32 * k) if motion == "dolly_in" else min(2.4, 1.0 + 0.45 * k)
        end_pos = safe_project_camera_position(
            [t0[0] + dx * scale, t0[1] + dy * scale, t0[2] + dz * scale],
            t0,
            [dx, dy, dz],
        )
        end_focal = _round3(_clamp(f0 + (10.0 * k if motion == "dolly_in" else -8.0 * k), 16.0, 200.0))
        return [
            Stage3DCameraKeyframe(time_ms=0, easing="ease_in_out", position=p0, target=t0, focal_mm=f0),
            Stage3DCameraKeyframe(
                time_ms=duration_ms, easing="ease_in_out", position=end_pos, target=t0, focal_mm=end_focal
            ),
        ]

    if motion in ("orbit_left", "orbit_right"):
        total_rad = math.radians((38.0 if motion == "orbit_left" else -38.0) * k)
        steps = 4
        kfs: list[Stage3DCameraKeyframe] = []
        for idx in range(steps + 1):
            u = idx / steps
            ang = total_rad * u
            ca, sa = math.cos(ang), math.sin(ang)
            rx = dx * ca - dz * sa
            rz = dx * sa + dz * ca
            pos = safe_project_camera_position([t0[0] + rx, p0[1], t0[2] + rz], t0, [rx, dy, rz])
            t_ms = ((idx * duration_ms * 2) + steps) // (2 * steps)
            kfs.append(Stage3DCameraKeyframe(time_ms=t_ms, easing="ease_in_out", position=pos, target=t0, focal_mm=f0))
        return kfs

    # whip_rise_low：低机位压低并略微侧推抬升
    mid_pos = safe_project_camera_position(
        [t0[0] + dx * 0.85, _clamp(0.55, -80.0, 80.0), t0[2] + dz * 0.85],
        t0,
        [dx, 0.55 - t0[1], dz],
    )
    end_pos = safe_project_camera_position(
        [
            t0[0] + dx * max(0.45, 0.72 - 0.1 * k),
            _clamp(t0[1] + 0.55 * k, -80.0, 80.0),
            t0[2] + dz * max(0.45, 0.72 - 0.1 * k),
        ],
        t0,
        [dx, dy, dz],
    )
    end_focal = _round3(_clamp(f0 + (8.0 * k if dist > 2.5 else 0.0), 16.0, 200.0))
    return [
        Stage3DCameraKeyframe(time_ms=0, easing="ease_out_snap", position=p0, target=t0, focal_mm=f0),
        Stage3DCameraKeyframe(time_ms=duration_ms // 2, easing="ease_in_out", position=mid_pos, target=t0, focal_mm=f0),
        Stage3DCameraKeyframe(
            time_ms=duration_ms, easing="ease_in_out", position=end_pos, target=t0, focal_mm=end_focal
        ),
    ]


def build_animated_scene_preset(preset: Literal["sword_clash_anim", "chase_dodge_anim"]) -> dict[str, Any]:
    """构建开箱即播的内置 3D 动作打斗动画舞台预设。"""
    if preset == "chase_dodge_anim":
        base = Stage3DSettings(
            active_camera_id="cam-low",
            actors=[
                Stage3DActor(
                    id="actor-chaser",
                    name="追击剑客",
                    color="cobalt",
                    position=[-2.8, 0.0, 0.4],
                    rotation_y=84.0,
                    height_scale=1.08,
                    pose_preset="run",
                    joints=Stage3DJoints.model_validate(POSE_PRESET_JOINTS["run"]),
                    right_hand_prop="sword",
                ),
                Stage3DActor(
                    id="actor-runner",
                    name="闪避目标",
                    color="vermilion",
                    position=[0.2, 0.0, 0.0],
                    rotation_y=84.0,
                    height_scale=0.95,
                    pose_preset="combat_stance",
                    joints=Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
                    right_hand_prop="dagger",
                ),
            ],
            props=[
                Stage3DProp(
                    id="prop-pillar-1", kind="pillar", name="前柱", position=[-1.4, 0.0, -2.5], scale=[0.85, 3.6, 0.85]
                ),
                Stage3DProp(
                    id="prop-pillar-2", kind="pillar", name="后柱", position=[2.0, 0.0, -2.5], scale=[0.85, 3.6, 0.85]
                ),
            ],
            cameras=[
                Stage3DCamera(
                    id="cam-low",
                    name="低仰跟拍",
                    position=[0.4, 0.85, 4.4],
                    target=[0.0, 1.25, 0.0],
                    focal_mm=32.0,
                    aspect_ratio="16:9",
                ),
                Stage3DCamera(
                    id="cam-wide",
                    name="全景追踪",
                    position=[0.0, 2.3, 6.2],
                    target=[0.2, 1.15, 0.0],
                    focal_mm=35.0,
                    aspect_ratio="16:9",
                ),
            ],
        )
        choreo = AgentStage3DChoreography(
            duration_ms=4000,
            fps=24,
            camera_motion="whip_rise_low",
            camera_intensity=1.0,
            beats=[
                AgentStage3DActionBeat(
                    actor_index=0, start_ms=0, end_ms=2200, action="dash_sprint", move_dx=2.2, move_dz=-0.3
                ),
                AgentStage3DActionBeat(
                    actor_index=0, start_ms=2200, end_ms=4000, action="thrust_lunge", move_dx=0.9, move_dz=0.0
                ),
                AgentStage3DActionBeat(
                    actor_index=1,
                    start_ms=0,
                    end_ms=1800,
                    action="dodge_sidestep",
                    move_dx=1.2,
                    move_dz=-0.9,
                    turn_deg=-160.0,
                ),
                AgentStage3DActionBeat(
                    actor_index=1, start_ms=1800, end_ms=4000, action="spin_slash", move_dx=-0.5, move_dz=0.6
                ),
            ],
        )
        return compile_stage3d_choreography(dump_stage3d_settings(base), choreo)

    # sword_clash_anim（3.6s 剑戟交锋动画：双人两回合实刃交锋 + 右环绕运镜）
    base_dict = default_stage3d_settings("duel_confrontation")
    choreo = AgentStage3DChoreography(
        duration_ms=3600,
        fps=24,
        camera_motion="orbit_right",
        camera_intensity=0.85,
        beats=[
            AgentStage3DActionBeat(
                actor_index=0, start_ms=0, end_ms=1800, action="draw_sword_slash", move_dx=0.16, move_dz=0.0
            ),
            AgentStage3DActionBeat(
                actor_index=0, start_ms=1800, end_ms=3600, action="guard_retreat", move_dx=-0.18, move_dz=0.0
            ),
            AgentStage3DActionBeat(
                actor_index=1, start_ms=0, end_ms=1800, action="guard_retreat", move_dx=0.12, move_dz=0.0
            ),
            AgentStage3DActionBeat(
                actor_index=1, start_ms=1800, end_ms=3600, action="thrust_lunge", move_dx=-0.32, move_dz=0.0
            ),
        ],
    )
    return compile_stage3d_choreography(base_dict, choreo)


# ---------------- LLM 友好 / Gemini 兼容的场景与编舞 Spec ----------------


class _AgentModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AgentStage3DActorSpec(_AgentModel):
    name: str = Field(min_length=1, max_length=40, description="角色显示名")
    drama_character_id: int | None = Field(default=None, gt=0, description="可选：绑定同剧集角色 ID")
    color: Stage3DColor | None = Field(default=None, description="可选：语义配色")
    zone_x: Stage3DZoneX | None = Field(
        default=None, description="水平站位区：left|center_left|center|center_right|right"
    )
    zone_z: Stage3DZoneZ | None = Field(default=None, description="前后景深区：foreground|midground|background")
    x: float | None = Field(
        default=None,
        ge=-20.0,
        le=20.0,
        description=(
            "可选：显式世界 X 坐标（米）；近身刀剑交锋建议双方间距 1.8~2.1m"
            "（如 -1.0 与 +1.0），匕首/徒手 1.3~1.6m，避免过远隔空挥砍"
        ),
    )
    z: float | None = Field(
        default=None,
        ge=-20.0,
        le=20.0,
        description=(
            "可选：显式世界 Z 坐标（米）；双方右手持剑对决时可微错位"
            "（左方 -0.07、右方 +0.07）使双刃实打实交叉交锋"
        ),
    )
    facing: Stage3DFacing | None = Field(default=None, description="朝向：camera|away|left|right|center")
    face_actor_index: int | None = Field(default=None, ge=0, le=11, description="可选：面向指定索引的角色")
    rotation_y: float | None = Field(default=None, ge=-360.0, le=360.0, description="可选：显式朝向角（度）")
    height_scale: float | None = Field(default=None, ge=0.6, le=1.4, description="身高比例 0.6~1.4")
    pose_preset: Stage3DPosePreset | None = Field(default=None, description="初始姿态预设")
    left_hand_prop: Stage3DHandProp | None = Field(default=None, description="左手手持物")
    right_hand_prop: Stage3DHandProp | None = Field(default=None, description="右手手持物")


class AgentStage3DPropSpec(_AgentModel):
    prop_kind: Stage3DPropKind = Field(
        default="box", description="道具类型：floor|wall|pillar|table|chair|doorway|window|stairs|box"
    )
    name: str = Field(default="场景道具", min_length=1, max_length=40, description="道具显示名")
    zone_x: Stage3DZoneX | None = Field(default=None, description="水平区")
    zone_z: Stage3DZoneZ | None = Field(default=None, description="景深区")
    x: float | None = Field(default=None, ge=-25.0, le=25.0, description="可选：显式 X 坐标")
    y: float | None = Field(default=None, ge=0.0, le=10.0, description="可选：显式 Y 高度")
    z: float | None = Field(default=None, ge=-25.0, le=25.0, description="可选：显式 Z 坐标")
    rotation_y: float | None = Field(default=None, ge=-360.0, le=360.0, description="可选：绕 Y 旋转角")
    scale_preset: Stage3DScalePreset | None = Field(default=None, description="可选尺寸：small|medium|large")
    scale_x: float | None = Field(default=None, ge=0.2, le=20.0)
    scale_y: float | None = Field(default=None, ge=0.2, le=20.0)
    scale_z: float | None = Field(default=None, ge=0.2, le=20.0)


class AgentStage3DCameraSpec(_AgentModel):
    name: str = Field(default="主镜头", min_length=1, max_length=40, description="机位名称")
    shot_size: Stage3DShotSize = Field(
        default="medium", description="景别：extreme_wide|wide|medium|close_up|over_shoulder"
    )
    angle: Stage3DCameraAngle = Field(default="eye_level", description="仰俯角：eye_level|low_angle|high_angle")
    focal_mm: float | None = Field(default=None, ge=16.0, le=200.0, description="等效焦段")
    aspect_ratio: Stage3DAspectRatio = Field(default="16:9", description="画幅")
    focus_actor_index: int | None = Field(default=None, ge=0, le=11, description="可选：聚焦角色索引")
    orbit_deg: float = Field(default=0.0, ge=-180.0, le=180.0, description="水平偏角（度）")


class AgentStage3DSceneSpec(_AgentModel):
    """整场重建（replace）规格：按自然语言声明定制 3D 初始舞台。"""

    base_preset: Stage3DPresetKey | None = Field(default=None, description="可选初始预设底图")
    actors: list[AgentStage3DActorSpec] | None = Field(default=None, max_length=STAGE3D_MAX_ACTORS)
    props: list[AgentStage3DPropSpec] | None = Field(default=None, max_length=STAGE3D_MAX_PROPS)
    cameras: list[AgentStage3DCameraSpec] | None = Field(default=None, max_length=STAGE3D_MAX_CAMERAS)
    active_camera_index: int | None = Field(default=None, ge=0, le=11)
    inject_spatial_prompt: bool | None = None


class AgentStage3DActorOp(_AgentModel):
    op: Stage3DOpKind = Field(description="操作：add|update|remove")
    index: int | None = Field(default=None, ge=0, le=11, description="update/remove 必填：目标角色 0-based 索引")
    name: str | None = Field(default=None, min_length=1, max_length=40)
    drama_character_id: int | None = Field(default=None, gt=0)
    color: Stage3DColor | None = None
    zone_x: Stage3DZoneX | None = None
    zone_z: Stage3DZoneZ | None = None
    x: float | None = Field(default=None, ge=-20.0, le=20.0)
    z: float | None = Field(default=None, ge=-20.0, le=20.0)
    facing: Stage3DFacing | None = None
    face_actor_index: int | None = Field(default=None, ge=0, le=11)
    rotation_y: float | None = Field(default=None, ge=-360.0, le=360.0)
    height_scale: float | None = Field(default=None, ge=0.6, le=1.4)
    pose_preset: Stage3DPosePreset | None = None
    left_hand_prop: Stage3DHandProp | None = None
    right_hand_prop: Stage3DHandProp | None = None

    @model_validator(mode="after")
    def check_index(self):
        if self.op in ("update", "remove") and self.index is None:
            raise ValueError("角色 update/remove 操作必须指定 index")
        return self


class AgentStage3DPropOp(_AgentModel):
    op: Stage3DOpKind = Field(description="操作：add|update|remove")
    index: int | None = Field(default=None, ge=0, le=47, description="update/remove 必填：目标道具 0-based 索引")
    prop_kind: Stage3DPropKind | None = None
    name: str | None = Field(default=None, min_length=1, max_length=40)
    zone_x: Stage3DZoneX | None = None
    zone_z: Stage3DZoneZ | None = None
    x: float | None = Field(default=None, ge=-25.0, le=25.0)
    y: float | None = Field(default=None, ge=0.0, le=10.0)
    z: float | None = Field(default=None, ge=-25.0, le=25.0)
    rotation_y: float | None = Field(default=None, ge=-360.0, le=360.0)
    scale_preset: Stage3DScalePreset | None = None
    scale_x: float | None = Field(default=None, ge=0.2, le=20.0)
    scale_y: float | None = Field(default=None, ge=0.2, le=20.0)
    scale_z: float | None = Field(default=None, ge=0.2, le=20.0)

    @model_validator(mode="after")
    def check_index(self):
        if self.op in ("update", "remove") and self.index is None:
            raise ValueError("道具 update/remove 操作必须指定 index")
        return self


class AgentStage3DCameraOp(_AgentModel):
    op: Stage3DOpKind = Field(description="操作：add|update|remove")
    index: int | None = Field(default=None, ge=0, le=11, description="update/remove 必填：目标机位 0-based 索引")
    name: str | None = Field(default=None, min_length=1, max_length=40)
    shot_size: Stage3DShotSize | None = None
    angle: Stage3DCameraAngle | None = None
    focal_mm: float | None = Field(default=None, ge=16.0, le=200.0)
    aspect_ratio: Stage3DAspectRatio | None = None
    focus_actor_index: int | None = Field(default=None, ge=0, le=11)
    orbit_deg: float | None = Field(default=None, ge=-180.0, le=180.0)

    @model_validator(mode="after")
    def check_index(self):
        if self.op in ("update", "remove") and self.index is None:
            raise ValueError("机位 update/remove 操作必须指定 index")
        return self


class AgentStage3DPatchSpec(_AgentModel):
    """增量微调（patch）规格：按显式索引增删改对象并保留未删对象的 ID 与动画轨道。"""

    actor_ops: list[AgentStage3DActorOp] = Field(default_factory=list, max_length=STAGE3D_MAX_ACTORS)
    prop_ops: list[AgentStage3DPropOp] = Field(default_factory=list, max_length=STAGE3D_MAX_PROPS)
    camera_ops: list[AgentStage3DCameraOp] = Field(default_factory=list, max_length=STAGE3D_MAX_CAMERAS)
    active_camera_index: int | None = Field(default=None, ge=0, le=11)
    inject_spatial_prompt: bool | None = None


class AgentStage3DActionBeat(_AgentModel):
    actor_index: int = Field(ge=0, le=11, description="角色 0-based 索引")
    actor_name: str | None = Field(default=None, min_length=1, max_length=40, description="可选：覆写角色名")
    hand_prop: Stage3DHandProp | None = Field(default=None, description="可选：设置右手持物")
    start_ms: int = Field(ge=0, le=STAGE3D_ANIM_MAX_DURATION_MS - 100, description="起止时间起点（毫秒）")
    end_ms: int = Field(ge=100, le=STAGE3D_ANIM_MAX_DURATION_MS, description="起止时间终点（毫秒）")
    action: Stage3DActionClipKey = Field(description="动作片段枚举")
    move_dx: float = Field(default=0.0, ge=-12.0, le=12.0, description="X 轴位移（米）")
    move_dz: float = Field(default=0.0, ge=-12.0, le=12.0, description="Z 轴位移（米）")
    turn_deg: float = Field(default=0.0, ge=-360.0, le=360.0, description="额外转身角度（度）")
    easing: Stage3DEasing = Field(default="ease_in_out", description="缓动类型")

    @model_validator(mode="after")
    def check_span(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("动作节拍 end_ms 必须大于 start_ms")
        return self


class AgentStage3DChoreography(_AgentModel):
    """结构化 3D 动作节拍编舞指令（严禁整数 Literal，兼容 Gemini SDK）。"""

    duration_ms: int = Field(default=3600, ge=STAGE3D_ANIM_MIN_DURATION_MS, le=STAGE3D_ANIM_MAX_DURATION_MS)
    fps: int = Field(default=24, ge=15, le=24, description="导出帧率：仅支持 15 或 24")
    camera_motion: Stage3DCameraMotionKey = Field(default="dolly_in", description="激活机位运镜预设")
    camera_intensity: float = Field(default=1.0, ge=0.2, le=2.0, description="运镜幅度系数")
    beats: list[AgentStage3DActionBeat] = Field(default_factory=list, max_length=24)

    @field_validator("fps")
    @classmethod
    def check_fps(cls, value: int) -> int:
        if isinstance(value, bool) or value not in STAGE3D_ANIM_VALID_FPS:
            raise ValueError("3D 编舞帧率仅支持 15 或 24 fps")
        return value

    @model_validator(mode="after")
    def check_beats_within_duration(self):
        for beat in self.beats:
            if beat.end_ms > self.duration_ms:
                raise ValueError(f"动作节拍 end_ms({beat.end_ms}) 不能超过总时长 duration_ms({self.duration_ms})")
        return self


# ---------------- 场景与编舞编译实现 ----------------


def _next_unique_id(prefix: str, existing: set[str]) -> str:
    for idx in range(1, 999):
        cand = f"{prefix}-{idx}"
        if cand not in existing:
            existing.add(cand)
            return cand
    cand = f"{prefix}-{len(existing) + 1}"
    existing.add(cand)
    return cand


def _resolve_zone_position(
    zone_x: str | None,
    zone_z: str | None,
    explicit_x: float | None,
    explicit_z: float | None,
    slot_counts: dict[tuple[str, str], int],
    *,
    y: float = 0.0,
) -> list[float]:
    if explicit_x is not None or explicit_z is not None:
        return [
            _round3(
                _clamp(
                    explicit_x if explicit_x is not None else _ZONE_X_METERS.get(zone_x or "center", 0.0), -25.0, 25.0
                )
            ),
            _round3(_clamp(y, 0.0, 10.0)),
            _round3(
                _clamp(
                    explicit_z if explicit_z is not None else _ZONE_Z_METERS.get(zone_z or "midground", 0.0),
                    -25.0,
                    25.0,
                )
            ),
        ]
    zx = zone_x or "center"
    zz = zone_z or "midground"
    count = slot_counts.get((zx, zz), 0)
    slot_counts[(zx, zz)] = count + 1
    # 同语义区多人/多道具自动水平错开 1.25m 防穿模
    shift = 0.0 if count == 0 else (1.25 * ((count + 1) // 2) * (1 if count % 2 == 1 else -1))
    return [
        _round3(_clamp(_ZONE_X_METERS[zx] + shift, -25.0, 25.0)),
        _round3(_clamp(y, 0.0, 10.0)),
        _round3(_ZONE_Z_METERS[zz]),
    ]


def _compute_camera_from_spec(
    cam_id: str,
    spec: AgentStage3DCameraSpec,
    actors: list[Stage3DActor],
) -> Stage3DCamera:
    if spec.focus_actor_index is not None and 0 <= spec.focus_actor_index < len(actors):
        focus = actors[spec.focus_actor_index]
        target = [
            _round3(focus.position[0]),
            _round3(
                _clamp(
                    focus.position[1] + (1.42 if spec.shot_size == "close_up" else 1.18) * focus.height_scale, 0.2, 18.0
                )
            ),
            _round3(focus.position[2]),
        ]
    elif actors:
        cx = sum(a.position[0] for a in actors) / len(actors)
        cz = sum(a.position[2] for a in actors) / len(actors)
        cy = sum(a.position[1] + 1.18 * a.height_scale for a in actors) / len(actors)
        target = [_round3(cx), _round3(_clamp(cy, 0.2, 18.0)), _round3(cz)]
    else:
        target = [0.0, 1.2, 0.0]

    dist = _SHOT_DISTANCE[spec.shot_size]
    if spec.shot_size == "over_shoulder" and len(actors) >= 2:
        fg = actors[0]
        bg = actors[1] if spec.focus_actor_index != 0 else actors[0]
        target = [_round3(bg.position[0]), _round3(bg.position[1] + 1.25 * bg.height_scale), _round3(bg.position[2])]
        vx = fg.position[0] - bg.position[0]
        vz = fg.position[2] - bg.position[2]
        vlen = max(0.5, math.sqrt(vx * vx + vz * vz))
        ux, uz = vx / vlen, vz / vlen
        # 绕过前景角色肩后侧方
        px = fg.position[0] + ux * 1.45 - uz * 0.55
        pz = fg.position[2] + uz * 1.45 + ux * 0.55
        py = 0.65 if spec.angle == "low_angle" else (2.7 if spec.angle == "high_angle" else 1.62)
        pos = safe_project_camera_position([px, py, pz], target, [ux, 0.2, uz])
    else:
        rad = math.radians(spec.orbit_deg)
        py = 0.62 if spec.angle == "low_angle" else (3.35 if spec.angle == "high_angle" else 1.55)
        px = target[0] + math.sin(rad) * dist
        pz = target[2] + math.cos(rad) * dist
        pos = safe_project_camera_position([px, py, pz], target, [math.sin(rad), 0.1, math.cos(rad)])

    focal = _round3(spec.focal_mm if spec.focal_mm is not None else _SHOT_DEFAULT_FOCAL[spec.shot_size])
    return Stage3DCamera(
        id=cam_id,
        name=spec.name,
        position=pos,
        target=target,
        focal_mm=focal,
        aspect_ratio=spec.aspect_ratio,
    )


def _apply_actor_facing(
    actors: list[Stage3DActor], facing_specs: list[tuple[str | None, int | None, float | None]]
) -> None:
    for idx, actor in enumerate(actors):
        facing, face_idx, explicit_rot = facing_specs[idx]
        if explicit_rot is not None:
            actor.rotation_y = _round3(explicit_rot)
        elif face_idx is not None and 0 <= face_idx < len(actors) and face_idx != idx:
            other = actors[face_idx]
            dx = other.position[0] - actor.position[0]
            dz = other.position[2] - actor.position[2]
            if math.hypot(dx, dz) >= 1e-4:
                actor.rotation_y = _round3(math.degrees(math.atan2(dx, dz)))
        elif facing == "center":
            dx = -actor.position[0]
            dz = -actor.position[2]
            if math.hypot(dx, dz) >= 1e-4:
                actor.rotation_y = _round3(math.degrees(math.atan2(dx, dz)))
        elif facing is not None and facing in _FACING_DEG:
            actor.rotation_y = _FACING_DEG[facing]


def compile_stage3d_choreography(
    stage3d: dict[str, Any],
    choreography: AgentStage3DChoreography,
) -> dict[str, Any]:
    """将结构化动作节拍与运镜指令确定性编译为 Stage3DAnimation 并校验每轨 <= 32 帧。"""
    parsed = Stage3DSettings.model_validate(stage3d)
    actors = list(parsed.actors)
    existing_actor_ids = {a.id for a in actors}

    # 若节拍引用了超出当前角色数的索引，按顺序补齐默认角色，避免模型额外往返
    max_needed_idx = max((b.actor_index for b in choreography.beats), default=-1)
    while len(actors) <= max_needed_idx:
        if len(actors) >= STAGE3D_MAX_ACTORS:
            raise ValueError(f"角色数量超出上限（最多 {STAGE3D_MAX_ACTORS} 名）")
        new_idx = len(actors)
        actors.append(
            Stage3DActor(
                id=_next_unique_id("actor", existing_actor_ids),
                name=f"角色{new_idx + 1}",
                color=_ACTOR_COLOR_CYCLE[new_idx % len(_ACTOR_COLOR_CYCLE)],
                position=[_round3((-1.2 if new_idx % 2 == 0 else 1.2) * (1 + new_idx // 2)), 0.0, 0.0],
                rotation_y=85.0 if new_idx % 2 == 0 else -85.0,
                pose_preset="combat_stance",
                joints=Stage3DJoints.model_validate(POSE_PRESET_JOINTS["combat_stance"]),
            )
        )

    beats_by_actor: dict[int, list[AgentStage3DActionBeat]] = {}
    for beat in choreography.beats:
        beats_by_actor.setdefault(beat.actor_index, []).append(beat)

    actor_tracks: list[Stage3DActorTrack] = []
    for actor_idx, actor_beats in sorted(beats_by_actor.items()):
        actor = actors[actor_idx]
        sorted_beats = sorted(actor_beats, key=lambda b: (b.start_ms, b.end_ms))
        for i in range(1, len(sorted_beats)):
            if sorted_beats[i].start_ms < sorted_beats[i - 1].end_ms:
                raise ValueError(
                    f"角色 #{actor_idx}（「{actor.name}」）的动作节拍存在时间重叠"
                    f"（{sorted_beats[i - 1].start_ms}~{sorted_beats[i - 1].end_ms}ms 与 "
                    f"{sorted_beats[i].start_ms}~{sorted_beats[i].end_ms}ms），请按先后顺序排布起止时间"
                )
        for beat in sorted_beats:
            if beat.actor_name:
                actor.name = beat.actor_name
            if beat.hand_prop is not None:
                actor.right_hand_prop = beat.hand_prop

        cur_pos = list(actor.position)
        cur_rot = float(actor.rotation_y)
        compiled_kfs: list[Stage3DActorKeyframe] = []
        # 如果首条节拍不从 0ms 开始，保留 0ms 初始姿态帧
        if sorted_beats and sorted_beats[0].start_ms > 0:
            compiled_kfs.append(
                Stage3DActorKeyframe(
                    time_ms=0,
                    easing="ease_in_out",
                    position=list(cur_pos),
                    rotation_y=cur_rot,
                    pose_preset=actor.pose_preset,
                    joints=actor.joints,
                )
            )
        for beat_i, beat in enumerate(sorted_beats):
            remaining_beats = len(sorted_beats) - beat_i - 1
            remaining_budget = STAGE3D_MAX_KEYFRAMES_PER_TRACK - len(compiled_kfs) - remaining_beats * 2
            if remaining_budget < 2:
                raise ValueError(
                    f"角色 #{actor_idx}（「{actor.name}」）动作节拍过多，"
                    f"单轨超过 {STAGE3D_MAX_KEYFRAMES_PER_TRACK} 帧上限，请精简该角色节拍数量"
                )
            seg_kfs = compile_action_clip(
                beat.action,
                start_ms=beat.start_ms,
                end_ms=beat.end_ms,
                start_pos=cur_pos,
                start_rot_y=cur_rot,
                move_dx=beat.move_dx,
                move_dz=beat.move_dz,
                turn_deg=beat.turn_deg,
                easing=beat.easing,
                max_keyframes=remaining_budget,
            )
            for kf in seg_kfs:
                if compiled_kfs and compiled_kfs[-1].time_ms == kf.time_ms:
                    compiled_kfs[-1] = kf
                else:
                    compiled_kfs.append(kf)
            cur_pos = list(compiled_kfs[-1].position)
            cur_rot = float(compiled_kfs[-1].rotation_y)

        if len(compiled_kfs) > STAGE3D_MAX_KEYFRAMES_PER_TRACK:
            raise ValueError(
                f"角色 #{actor_idx}（「{actor.name}」）展开后共 {len(compiled_kfs)} 帧，"
                f"超出单轨 {STAGE3D_MAX_KEYFRAMES_PER_TRACK} 帧上限，请精简该角色节拍数量"
            )
        actor_tracks.append(Stage3DActorTrack(actor_id=actor.id, keyframes=compiled_kfs))

    active_cam = next((c for c in parsed.cameras if c.id == parsed.active_camera_id), parsed.cameras[0])
    cam_kfs = compile_camera_motion(
        active_cam,
        choreography.camera_motion,
        duration_ms=choreography.duration_ms,
        intensity=choreography.camera_intensity,
    )
    camera_tracks = [Stage3DCameraTrack(camera_id=active_cam.id, keyframes=cam_kfs)]

    next_model = Stage3DSettings(
        version=parsed.version,
        active_camera_id=parsed.active_camera_id,
        inject_spatial_prompt=parsed.inject_spatial_prompt,
        grid_snap=parsed.grid_snap,
        actors=actors,
        props=list(parsed.props),
        cameras=list(parsed.cameras),
        animation=Stage3DAnimation(
            duration_ms=choreography.duration_ms,
            fps=choreography.fps,
            actor_tracks=actor_tracks,
            camera_tracks=camera_tracks,
        ),
    )
    return dump_stage3d_settings(next_model)


def compile_stage3d_design(
    existing_stage3d: dict[str, Any] | None,
    *,
    mode: Literal["replace", "patch"] = "patch",
    scene: AgentStage3DSceneSpec | None = None,
    patch: AgentStage3DPatchSpec | None = None,
    choreography: AgentStage3DChoreography | None = None,
    clear_animation: bool = False,
) -> dict[str, Any]:
    """统一 3D 舞台设计/增量修改/动作编舞编译入口（供专用工具、build_graph、update_nodes 共用）。"""
    if mode == "replace":
        base_preset = scene.base_preset if (scene and scene.base_preset is not None) else "empty"
        base = Stage3DSettings.model_validate(default_stage3d_settings(base_preset))
        actors = list(base.actors)
        props = list(base.props)
        cameras = list(base.cameras)
        active_cam_id = base.active_camera_id
        inject_sp = base.inject_spatial_prompt
        animation = base.animation

        if scene is not None:
            if scene.inject_spatial_prompt is not None:
                inject_sp = scene.inject_spatial_prompt
            if scene.actors is not None:
                actor_ids: set[str] = set()
                slot_counts: dict[tuple[str, str], int] = {}
                built_actors: list[Stage3DActor] = []
                facing_specs: list[tuple[str | None, int | None, float | None]] = []
                for idx, spec in enumerate(scene.actors):
                    pose = spec.pose_preset or "idle"
                    pos = _resolve_zone_position(spec.zone_x, spec.zone_z, spec.x, spec.z, slot_counts)
                    built_actors.append(
                        Stage3DActor(
                            id=_next_unique_id("actor", actor_ids),
                            name=spec.name,
                            character_id=spec.drama_character_id,
                            color=spec.color or _ACTOR_COLOR_CYCLE[idx % len(_ACTOR_COLOR_CYCLE)],
                            position=pos,
                            rotation_y=0.0,
                            height_scale=spec.height_scale if spec.height_scale is not None else 1.0,
                            pose_preset=pose,
                            joints=Stage3DJoints.model_validate(POSE_PRESET_JOINTS.get(pose, _DEFAULT_JOINTS_DICT)),
                            left_hand_prop=spec.left_hand_prop or "none",
                            right_hand_prop=spec.right_hand_prop or "none",
                        )
                    )
                    facing_specs.append((spec.facing, spec.face_actor_index, spec.rotation_y))
                _apply_actor_facing(built_actors, facing_specs)
                actors = built_actors
                animation = None

            if scene.props is not None:
                prop_ids: set[str] = set()
                prop_slots: dict[tuple[str, str], int] = {}
                built_props: list[Stage3DProp] = []
                for spec in scene.props:
                    pos = _resolve_zone_position(spec.zone_x, spec.zone_z, spec.x, spec.z, prop_slots, y=spec.y or 0.0)
                    def_s = _PROP_DEFAULT_SCALE[spec.prop_kind]
                    mult = _SCALE_MULT.get(spec.scale_preset or "medium", 1.0)
                    scale = [
                        _round3(spec.scale_x if spec.scale_x is not None else def_s[0] * mult),
                        _round3(spec.scale_y if spec.scale_y is not None else def_s[1] * mult),
                        _round3(spec.scale_z if spec.scale_z is not None else def_s[2] * mult),
                    ]
                    built_props.append(
                        Stage3DProp(
                            id=_next_unique_id("prop", prop_ids),
                            kind=spec.prop_kind,
                            name=spec.name,
                            position=pos,
                            rotation=[0.0, _round3(spec.rotation_y or 0.0), 0.0],
                            scale=scale,
                        )
                    )
                props = built_props

            if scene.cameras is not None and len(scene.cameras) > 0:
                cam_ids: set[str] = set()
                cameras = [
                    _compute_camera_from_spec(_next_unique_id("cam", cam_ids), cspec, actors) for cspec in scene.cameras
                ]
                active_cam_id = cameras[0].id
                animation = None

            if scene.active_camera_index is not None:
                if scene.active_camera_index >= len(cameras):
                    raise ValueError(f"active_camera_index({scene.active_camera_index}) 超出机位数量（{len(cameras)}）")
                active_cam_id = cameras[scene.active_camera_index].id

        if clear_animation:
            animation = None

        model = Stage3DSettings(
            version=1,
            active_camera_id=active_cam_id,
            inject_spatial_prompt=inject_sp,
            grid_snap=base.grid_snap,
            actors=actors,
            props=props,
            cameras=cameras,
            animation=animation,
        )
        compiled = dump_stage3d_settings(model)
        return compile_stage3d_choreography(compiled, choreography) if choreography is not None else compiled

    # mode == "patch"：严格保留既有对象 ID，仅更新显式字段，删除时级联清理对应动画轨道
    base_dict = deepcopy(existing_stage3d) if isinstance(existing_stage3d, dict) else default_stage3d_settings()
    current = Stage3DSettings.model_validate(base_dict)
    actors = list(current.actors)
    props = list(current.props)
    cameras = list(current.cameras)
    active_cam_id = current.active_camera_id
    inject_sp = current.inject_spatial_prompt
    animation = deepcopy(current.animation)

    actor_ids = {a.id for a in actors}
    prop_ids = {p.id for p in props}
    cam_ids = {c.id for c in cameras}
    removed_actor_ids: set[str] = set()
    removed_cam_ids: set[str] = set()

    if patch is not None:
        if patch.inject_spatial_prompt is not None:
            inject_sp = patch.inject_spatial_prompt

        # 先处理 actor_ops（按原索引定位，remove 延迟统一清理避免前移错位）
        remove_actor_indices: set[int] = set()
        actor_slots: dict[tuple[str, str], int] = {}
        pending_facings: list[tuple[Stage3DActor, str | None, int | None, float | None]] = []
        for op in patch.actor_ops:
            if op.op == "remove":
                assert op.index is not None
                if op.index >= len(actors):
                    raise ValueError(f"待删除角色索引 {op.index} 超出范围（共 {len(actors)} 名）")
                remove_actor_indices.add(op.index)
                removed_actor_ids.add(actors[op.index].id)
            elif op.op == "update":
                assert op.index is not None
                if op.index >= len(actors):
                    raise ValueError(f"待更新角色索引 {op.index} 超出范围（共 {len(actors)} 名）")
                target = actors[op.index]
                if op.name is not None:
                    target.name = op.name
                if op.drama_character_id is not None:
                    target.character_id = op.drama_character_id
                if op.color is not None:
                    target.color = op.color
                if any(v is not None for v in (op.zone_x, op.zone_z, op.x, op.z)):
                    target.position = _resolve_zone_position(op.zone_x, op.zone_z, op.x, op.z, actor_slots)
                if op.height_scale is not None:
                    target.height_scale = _round3(op.height_scale)
                if op.pose_preset is not None:
                    target.pose_preset = op.pose_preset
                    target.joints = Stage3DJoints.model_validate(
                        POSE_PRESET_JOINTS.get(op.pose_preset, _DEFAULT_JOINTS_DICT)
                    )
                if op.left_hand_prop is not None:
                    target.left_hand_prop = op.left_hand_prop
                if op.right_hand_prop is not None:
                    target.right_hand_prop = op.right_hand_prop
                if any(v is not None for v in (op.facing, op.face_actor_index, op.rotation_y)):
                    pending_facings.append((target, op.facing, op.face_actor_index, op.rotation_y))
            else:  # add
                pose = op.pose_preset or "idle"
                pos = _resolve_zone_position(op.zone_x, op.zone_z, op.x, op.z, actor_slots)
                new_actor = Stage3DActor(
                    id=_next_unique_id("actor", actor_ids),
                    name=op.name or f"角色{len(actors) + 1}",
                    character_id=op.drama_character_id,
                    color=op.color or _ACTOR_COLOR_CYCLE[len(actors) % len(_ACTOR_COLOR_CYCLE)],
                    position=pos,
                    rotation_y=0.0,
                    height_scale=op.height_scale if op.height_scale is not None else 1.0,
                    pose_preset=pose,
                    joints=Stage3DJoints.model_validate(POSE_PRESET_JOINTS.get(pose, _DEFAULT_JOINTS_DICT)),
                    left_hand_prop=op.left_hand_prop or "none",
                    right_hand_prop=op.right_hand_prop or "none",
                )
                actors.append(new_actor)
                pending_facings.append((new_actor, op.facing, op.face_actor_index, op.rotation_y))

        actors = [a for idx, a in enumerate(actors) if idx not in remove_actor_indices]
        if len(actors) > STAGE3D_MAX_ACTORS:
            raise ValueError(f"角色数量超过上限（最多 {STAGE3D_MAX_ACTORS} 名）")
        for target, facing, face_idx, explicit_rot in pending_facings:
            if target.id in removed_actor_ids:
                continue
            if explicit_rot is not None:
                target.rotation_y = _round3(explicit_rot)
            elif face_idx is not None and 0 <= face_idx < len(actors) and actors[face_idx].id != target.id:
                other = actors[face_idx]
                dx, dz = other.position[0] - target.position[0], other.position[2] - target.position[2]
                if math.hypot(dx, dz) >= 1e-4:
                    target.rotation_y = _round3(math.degrees(math.atan2(dx, dz)))
            elif facing == "center":
                dx, dz = -target.position[0], -target.position[2]
                if math.hypot(dx, dz) >= 1e-4:
                    target.rotation_y = _round3(math.degrees(math.atan2(dx, dz)))
            elif facing is not None and facing in _FACING_DEG:
                target.rotation_y = _FACING_DEG[facing]

        # prop_ops
        remove_prop_indices: set[int] = set()
        prop_slots: dict[tuple[str, str], int] = {}
        for op in patch.prop_ops:
            if op.op == "remove":
                assert op.index is not None
                if op.index >= len(props):
                    raise ValueError(f"待删除道具索引 {op.index} 超出范围（共 {len(props)} 件）")
                remove_prop_indices.add(op.index)
            elif op.op == "update":
                assert op.index is not None
                if op.index >= len(props):
                    raise ValueError(f"待更新道具索引 {op.index} 超出范围（共 {len(props)} 件）")
                tp = props[op.index]
                if op.prop_kind is not None:
                    tp.kind = op.prop_kind
                if op.name is not None:
                    tp.name = op.name
                if any(v is not None for v in (op.zone_x, op.zone_z, op.x, op.y, op.z)):
                    tp.position = _resolve_zone_position(
                        op.zone_x, op.zone_z, op.x, op.z, prop_slots, y=op.y if op.y is not None else tp.position[1]
                    )
                if op.rotation_y is not None:
                    tp.rotation = [tp.rotation[0], _round3(op.rotation_y), tp.rotation[2]]
                if op.scale_preset is not None or any(v is not None for v in (op.scale_x, op.scale_y, op.scale_z)):
                    def_s = _PROP_DEFAULT_SCALE[tp.kind]
                    mult = _SCALE_MULT.get(op.scale_preset or "medium", 1.0)
                    tp.scale = [
                        _round3(
                            op.scale_x
                            if op.scale_x is not None
                            else (def_s[0] * mult if op.scale_preset else tp.scale[0])
                        ),
                        _round3(
                            op.scale_y
                            if op.scale_y is not None
                            else (def_s[1] * mult if op.scale_preset else tp.scale[1])
                        ),
                        _round3(
                            op.scale_z
                            if op.scale_z is not None
                            else (def_s[2] * mult if op.scale_preset else tp.scale[2])
                        ),
                    ]
            else:  # add
                kind = op.prop_kind or "box"
                pos = _resolve_zone_position(op.zone_x, op.zone_z, op.x, op.z, prop_slots, y=op.y or 0.0)
                def_s = _PROP_DEFAULT_SCALE[kind]
                mult = _SCALE_MULT.get(op.scale_preset or "medium", 1.0)
                props.append(
                    Stage3DProp(
                        id=_next_unique_id("prop", prop_ids),
                        kind=kind,
                        name=op.name or "场景道具",
                        position=pos,
                        rotation=[0.0, _round3(op.rotation_y or 0.0), 0.0],
                        scale=[
                            _round3(op.scale_x if op.scale_x is not None else def_s[0] * mult),
                            _round3(op.scale_y if op.scale_y is not None else def_s[1] * mult),
                            _round3(op.scale_z if op.scale_z is not None else def_s[2] * mult),
                        ],
                    )
                )
        props = [p for idx, p in enumerate(props) if idx not in remove_prop_indices]
        if len(props) > STAGE3D_MAX_PROPS:
            raise ValueError(f"道具数量超过上限（最多 {STAGE3D_MAX_PROPS} 件）")

        # camera_ops（更新保留原 camera.id 以维系运镜轨道）
        remove_cam_indices: set[int] = set()
        for op in patch.camera_ops:
            if op.op == "remove":
                assert op.index is not None
                if op.index >= len(cameras):
                    raise ValueError(f"待删除机位索引 {op.index} 超出范围（共 {len(cameras)} 个）")
                remove_cam_indices.add(op.index)
                removed_cam_ids.add(cameras[op.index].id)
            elif op.op == "update":
                assert op.index is not None
                if op.index >= len(cameras):
                    raise ValueError(f"待更新机位索引 {op.index} 超出范围（共 {len(cameras)} 个）")
                tc = cameras[op.index]
                if any(v is not None for v in (op.shot_size, op.angle, op.focus_actor_index, op.orbit_deg)):
                    rebuilt = _compute_camera_from_spec(
                        tc.id,
                        AgentStage3DCameraSpec(
                            name=op.name or tc.name,
                            shot_size=op.shot_size or "medium",
                            angle=op.angle or "eye_level",
                            focal_mm=op.focal_mm if op.focal_mm is not None else tc.focal_mm,
                            aspect_ratio=op.aspect_ratio or tc.aspect_ratio,
                            focus_actor_index=op.focus_actor_index,
                            orbit_deg=op.orbit_deg if op.orbit_deg is not None else 0.0,
                        ),
                        actors,
                    )
                    cameras[op.index] = rebuilt
                else:
                    if op.name is not None:
                        tc.name = op.name
                    if op.focal_mm is not None:
                        tc.focal_mm = _round3(op.focal_mm)
                    if op.aspect_ratio is not None:
                        tc.aspect_ratio = op.aspect_ratio
            else:  # add
                cameras.append(
                    _compute_camera_from_spec(
                        _next_unique_id("cam", cam_ids),
                        AgentStage3DCameraSpec(
                            name=op.name or f"机位{len(cameras) + 1}",
                            shot_size=op.shot_size or "medium",
                            angle=op.angle or "eye_level",
                            focal_mm=op.focal_mm,
                            aspect_ratio=op.aspect_ratio or "16:9",
                            focus_actor_index=op.focus_actor_index,
                            orbit_deg=op.orbit_deg if op.orbit_deg is not None else 0.0,
                        ),
                        actors,
                    )
                )
        cameras = [c for idx, c in enumerate(cameras) if idx not in remove_cam_indices]
        if not cameras:
            raise ValueError("3D 舞台至少需要保留 1 个虚拟机位")
        if len(cameras) > STAGE3D_MAX_CAMERAS:
            raise ValueError(f"机位数量超过上限（最多 {STAGE3D_MAX_CAMERAS} 个）")
        if patch.active_camera_index is not None:
            if patch.active_camera_index >= len(cameras):
                raise ValueError(f"active_camera_index({patch.active_camera_index}) 超出机位数量（{len(cameras)}）")
            active_cam_id = cameras[patch.active_camera_index].id
        elif active_cam_id not in {c.id for c in cameras}:
            active_cam_id = cameras[0].id

    if clear_animation:
        animation = None
    elif animation is not None and (removed_actor_ids or removed_cam_ids):
        animation = Stage3DAnimation(
            duration_ms=animation.duration_ms,
            fps=animation.fps,
            actor_tracks=[t for t in animation.actor_tracks if t.actor_id not in removed_actor_ids],
            camera_tracks=[t for t in animation.camera_tracks if t.camera_id not in removed_cam_ids],
        )

    patched = Stage3DSettings(
        version=current.version,
        active_camera_id=active_cam_id,
        inject_spatial_prompt=inject_sp,
        grid_snap=current.grid_snap,
        actors=actors,
        props=props,
        cameras=cameras,
        animation=animation,
    )
    compiled = dump_stage3d_settings(patched)
    return compile_stage3d_choreography(compiled, choreography) if choreography is not None else compiled

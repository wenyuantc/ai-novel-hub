/**
 * 轻量 WebGL 3D 导演台节点（stage3d）纯 TypeScript 类型定义。
 * 与后端 backend/app/plugins/drama/services/canvas_stage3d.py 一一对应；
 * 禁止在此模块导入 three，保证静态与主包零耦合。
 */

import type { Stage3DActorColorKey } from '../../../../theme/palette'

export type Stage3DColor = Stage3DActorColorKey

export type Stage3DPoseCategory = 'acting' | 'combat' | 'drama' | 'stunt'

export type Stage3DPosePreset =
  | 'custom'
  | 'idle'
  | 'walk'
  | 'run'
  | 'combat_stance'
  | 'sword_slash'
  | 'guard'
  | 'sit_talk'
  | 'look_back'
  | 'arms_crossed'
  | 'sword_thrust'
  | 'high_guard'
  | 'punch_strike'
  | 'high_kick'
  | 'pistol_aim'
  | 'point_accuse'
  | 'kneel_plead'
  | 'bow_salute'
  | 'hands_up'
  | 'hold_head'
  | 'lean_think'
  | 'crouch_sneak'
  | 'jump_leap'
  | 'stagger_hit'
  | 'dodge_lean'

export type Stage3DHandProp = 'none' | 'sword' | 'spear' | 'dagger' | 'pistol' | 'shield' | 'fan' | 'cup'

export type Stage3DPropKind =
  | 'floor'
  | 'wall'
  | 'pillar'
  | 'table'
  | 'chair'
  | 'doorway'
  | 'window'
  | 'stairs'
  | 'box'

export type Stage3DAspectRatio = '16:9' | '9:16' | '1:1'
export type Stage3DChannel = 'clay' | 'depth'
export type Stage3DOutputMode = 'current_node' | 'new_node'
export type Stage3DPresetKey =
  | 'empty'
  | 'duel_confrontation'
  | 'dialogue_two_shot'
  | 'over_shoulder'
  | 'sword_clash_anim'
  | 'chase_dodge_anim'

export type Stage3DEasing = 'linear' | 'ease_in_out' | 'ease_out_snap' | 'ease_in_rush' | 'step'
export type Stage3DActionClipKey =
  | 'idle_breathe'
  | 'walk_forward'
  | 'dash_sprint'
  | 'draw_sword_slash'
  | 'thrust_lunge'
  | 'spin_slash'
  | 'guard_retreat'
  | 'dodge_sidestep'
  | 'knockback_stagger'
  | 'turn_look_back'

export type Stage3DCameraMotionKey =
  | 'static'
  | 'dolly_in'
  | 'dolly_out'
  | 'orbit_left'
  | 'orbit_right'
  | 'whip_rise_low'

export type Vec3 = [number, number, number]

export const STAGE3D_MAX_ACTORS = 12
export const STAGE3D_MAX_PROPS = 48
export const STAGE3D_MAX_CAMERAS = 12
export const STAGE3D_ANIM_MIN_DURATION_MS = 500
export const STAGE3D_ANIM_MAX_DURATION_MS = 10_000
export const STAGE3D_MAX_KEYFRAMES_PER_TRACK = 32
export const STAGE3D_MAX_EXPORT_FRAMES = 240

/** 程序化人体素模 18 自由度关节角（单位：度，渲染端统一按 Euler('YXZ') 应用）。 */
export interface Stage3DJoints {
  head_pitch: number
  head_yaw: number
  torso_pitch: number
  torso_yaw: number
  l_shoulder_pitch: number
  l_shoulder_roll: number
  l_shoulder_yaw: number
  l_elbow_pitch: number
  r_shoulder_pitch: number
  r_shoulder_roll: number
  r_shoulder_yaw: number
  r_elbow_pitch: number
  l_hip_pitch: number
  l_hip_roll: number
  l_knee_pitch: number
  r_hip_pitch: number
  r_hip_roll: number
  r_knee_pitch: number
}

export type Stage3DJointKey = keyof Stage3DJoints

export interface Stage3DActor {
  id: string
  name: string
  character_id: number | null
  color: Stage3DColor
  position: Vec3
  rotation_y: number
  height_scale: number
  pose_preset: Stage3DPosePreset
  joints: Stage3DJoints
  left_hand_prop: Stage3DHandProp
  right_hand_prop: Stage3DHandProp
}

export interface Stage3DProp {
  id: string
  kind: Stage3DPropKind
  name: string
  position: Vec3
  rotation: Vec3
  scale: Vec3
}

export interface Stage3DCamera {
  id: string
  name: string
  position: Vec3
  target: Vec3
  focal_mm: number
  aspect_ratio: Stage3DAspectRatio
}

export interface Stage3DActorKeyframe {
  time_ms: number
  easing: Stage3DEasing
  position: Vec3
  rotation_y: number
  pose_preset: Stage3DPosePreset
  joints: Stage3DJoints
}

export interface Stage3DCameraKeyframe {
  time_ms: number
  easing: Stage3DEasing
  position: Vec3
  target: Vec3
  focal_mm: number
}

export interface Stage3DActorTrack {
  actor_id: string
  keyframes: Stage3DActorKeyframe[]
}

export interface Stage3DCameraTrack {
  camera_id: string
  keyframes: Stage3DCameraKeyframe[]
}

export interface Stage3DAnimation {
  duration_ms: number
  fps: 15 | 24
  actor_tracks: Stage3DActorTrack[]
  camera_tracks: Stage3DCameraTrack[]
}

export interface Stage3DSettings {
  version: 1
  active_camera_id: string | null
  inject_spatial_prompt: boolean
  grid_snap: boolean
  actors: Stage3DActor[]
  props: Stage3DProp[]
  cameras: Stage3DCamera[]
  animation?: Stage3DAnimation
}

export interface Stage3DSpatialActorSummary {
  name: string
  color: Stage3DColor
  horizontal: 'left' | 'center' | 'right'
  depth_layer: 'foreground' | 'midground' | 'background'
  height_scale: number
  pose_preset: Stage3DPosePreset
  left_hand_prop: Stage3DHandProp
  right_hand_prop: Stage3DHandProp
}

export interface Stage3DSpatialSummary {
  camera_angle_hint: 'eye_level' | 'low_angle' | 'high_angle'
  visible_actors: Stage3DSpatialActorSummary[]
  prop_count: number
}

export interface Stage3DRenderMeta {
  camera_id: string
  channel: Stage3DChannel
  output_mode: Stage3DOutputMode
  rendered_scene_fingerprint: string
  expected_revision?: number | null
  spatial_summary: Stage3DSpatialSummary
  target_x?: number | null
  target_y?: number | null
  target_node_id?: string | null
  time_ms?: number | null
  frame_label?: string | null
}

export interface Stage3DVideoRenderMeta {
  camera_id: string
  channel: Stage3DChannel
  fps: 15 | 24
  duration_ms: number
  rendered_animation_fingerprint: string
  expected_revision?: number | null
  target_x?: number | null
  target_y?: number | null
  target_node_id?: string | null
  client_request_id?: string | null
}

export interface Stage3DVideoCapabilities {
  available: boolean
  supports_first_frame: boolean
  supports_last_frame: boolean
  max_images: number
  allowed_durations: number[]
  aspect_ratios: string[]
  resolutions: string[]
}

export type Stage3DSelection =
  | { kind: 'actor'; id: string }
  | { kind: 'prop'; id: string }
  | { kind: 'camera'; id: string }
  | null

export type Stage3DGizmoMode = 'translate' | 'rotate' | 'scale'
export type Stage3DViewMode = 'free' | 'camera'

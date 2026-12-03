/**
 * 3D 导演台关键帧时间轴纯 TypeScript 引擎（零 three 导入，可在 Vitest Node 与浏览器安全运行）：
 * - 与后端 canvas_stage3d_anim.py 保持逐位一致的纯整数帧数/时间戳、正模最短角弧、边界安全机位投影与三级指纹；
 * - 内置 10 套武打/动作多帧片段、6 套机位运镜预设与 2 套开箱即播打斗动画舞台预设；
 * - 提供 S3DF 二进制帧包打包器、轨道编辑纯函数与按视频模型能力自适应的下游自动建链构造器。
 */

import type { CanvasNode, CanvasOp } from '../types'
import {
  DEFAULT_STAGE3D_JOINTS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_POSE_PRESETS,
  createDefaultStage3DSettings,
} from './presets'
import {
  canonicalJsonForHash,
  cloneStage3DSettings,
  computeStage3DCameraFingerprint,
  quantizeMilli,
  quantizeVec,
  round3,
  sha256Hex,
} from './schema'
import {
  STAGE3D_ANIM_MAX_DURATION_MS,
  STAGE3D_ANIM_MIN_DURATION_MS,
  STAGE3D_MAX_EXPORT_FRAMES,
  STAGE3D_MAX_KEYFRAMES_PER_TRACK,
  type Stage3DActionClipKey,
  type Stage3DActor,
  type Stage3DActorKeyframe,
  type Stage3DCamera,
  type Stage3DCameraKeyframe,
  type Stage3DCameraMotionKey,
  type Stage3DChannel,
  type Stage3DEasing,
  type Stage3DJointKey,
  type Stage3DJoints,
  type Stage3DPosePreset,
  type Stage3DPresetKey,
  type Stage3DSettings,
  type Stage3DVideoCapabilities,
  type Vec3,
} from './types'

const JOINT_KEYS: readonly Stage3DJointKey[] = STAGE3D_JOINT_CONSTRAINTS.map((c) => c.key)

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

/** 与后端 canvas_stage3d_anim.expected_frame_count 完全一致的纯整数帧数公式。 */
export function expectedFrameCount(durationMs: number, fps: number): number {
  return Math.min(STAGE3D_MAX_EXPORT_FRAMES, Math.max(2, Math.floor((durationMs * fps + 500) / 1000)))
}

/** 与后端 canvas_stage3d_anim.sample_frame_timestamps 完全一致的纯整数半上舍入采样序列。 */
export function sampleFrameTimestamps(durationMs: number, fps: number): number[] {
  const count = expectedFrameCount(durationMs, fps)
  const denom = 2 * (count - 1)
  const out: number[] = []
  for (let i = 0; i < count; i += 1) {
    out.push(Math.floor((i * durationMs * 2 + (count - 1)) / denom))
  }
  return out
}

export function applyEasing(u: number, easing: Stage3DEasing): number {
  const t = clamp(u, 0, 1)
  if (easing === 'linear') return t
  if (easing === 'ease_in_out') return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2
  if (easing === 'ease_out_snap') return 1 - (1 - t) ** 3
  if (easing === 'ease_in_rush') return t * t * t
  if (easing === 'step') return t < 1 ? 0 : 1
  return t
}

/** 跨语言正模最短角弧插值（与 Python lerp_angle_deg 逐位一致，结果落在 [-360, 360]）。 */
export function lerpAngleDeg(a: number, b: number, t: number): number {
  const rem = (((b - a) % 360) + 360) % 360
  const delta = ((rem + 180) % 360) - 180
  let val = a + delta * t
  while (val > 360) val -= 360
  while (val < -360) val += 360
  return round3(val)
}

function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [
    round3(a[0] + (b[0] - a[0]) * t),
    round3(a[1] + (b[1] - a[1]) * t),
    round3(a[2] + (b[2] - a[2]) * t),
  ]
}

/** 保证机位坐标与目标点距离 >= 0.05 且严格落在 [-80, 80]^3 内（与后端 safe_project_camera_position 一致）。 */
export function safeProjectCameraPosition(
  pos: Vec3,
  target: Vec3,
  preferredDir?: Vec3 | null,
): Vec3 {
  const clamped: Vec3 = [
    round3(clamp(pos[0], -80, 80)),
    round3(clamp(pos[1], -80, 80)),
    round3(clamp(pos[2], -80, 80)),
  ]
  const dx = clamped[0] - target[0]
  const dy = clamped[1] - target[1]
  const dz = clamped[2] - target[2]
  if (Math.sqrt(dx * dx + dy * dy + dz * dz) >= 0.05) {
    return clamped
  }

  const candidates: Array<[number, number, number]> = []
  if (preferredDir) {
    const plen = Math.hypot(preferredDir[0], preferredDir[1], preferredDir[2])
    if (plen >= 1e-6) {
      candidates.push([preferredDir[0] / plen, preferredDir[1] / plen, preferredDir[2] / plen])
    }
  }
  candidates.push([0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0])
  for (const [ux, uy, uz] of candidates) {
    const cand: Vec3 = [
      round3(target[0] + ux * 0.5),
      round3(target[1] + uy * 0.5),
      round3(target[2] + uz * 0.5),
    ]
    if (cand[0] >= -80 && cand[0] <= 80 && cand[1] >= -80 && cand[1] <= 80 && cand[2] >= -80 && cand[2] <= 80) {
      return cand
    }
  }
  return [round3(clamp(target[0], -79.5, 79.5)), round3(target[1]), round3(clamp(target[2] + 0.5, -80, 80))]
}

function evalActorTrack(actor: Stage3DActor, keyframes: readonly Stage3DActorKeyframe[], timeMs: number): Stage3DActor {
  if (keyframes.length === 0) {
    return { ...actor, position: [...actor.position] as Vec3, joints: { ...actor.joints } }
  }
  if (timeMs <= keyframes[0].time_ms) {
    const kf = keyframes[0]
    return {
      ...actor,
      position: [...kf.position] as Vec3,
      rotation_y: kf.rotation_y,
      pose_preset: kf.pose_preset,
      joints: { ...kf.joints },
    }
  }
  const last = keyframes[keyframes.length - 1]
  if (timeMs >= last.time_ms) {
    return {
      ...actor,
      position: [...last.position] as Vec3,
      rotation_y: last.rotation_y,
      pose_preset: last.pose_preset,
      joints: { ...last.joints },
    }
  }
  let prevKf = keyframes[0]
  let nextKf = last
  for (let i = 0; i < keyframes.length - 1; i += 1) {
    if (keyframes[i].time_ms <= timeMs && timeMs <= keyframes[i + 1].time_ms) {
      prevKf = keyframes[i]
      nextKf = keyframes[i + 1]
      break
    }
  }
  const span = Math.max(1, nextKf.time_ms - prevKf.time_ms)
  const u = applyEasing((timeMs - prevKf.time_ms) / span, prevKf.easing)
  const rawPos = lerpVec3(prevKf.position, nextKf.position, u)
  const pos: Vec3 = [
    round3(clamp(rawPos[0], -50, 50)),
    round3(clamp(rawPos[1], -5, 20)),
    round3(clamp(rawPos[2], -50, 50)),
  ]
  const joints: Stage3DJoints = { ...DEFAULT_STAGE3D_JOINTS }
  for (const k of JOINT_KEYS) {
    joints[k] = round3(prevKf.joints[k] + (nextKf.joints[k] - prevKf.joints[k]) * u)
  }
  return {
    ...actor,
    position: pos,
    rotation_y: lerpAngleDeg(prevKf.rotation_y, nextKf.rotation_y, u),
    pose_preset: u < 0.5 ? prevKf.pose_preset : nextKf.pose_preset,
    joints,
  }
}

function evalCameraTrack(cam: Stage3DCamera, keyframes: readonly Stage3DCameraKeyframe[], timeMs: number): Stage3DCamera {
  if (keyframes.length === 0) {
    return { ...cam, position: [...cam.position] as Vec3, target: [...cam.target] as Vec3 }
  }
  if (timeMs <= keyframes[0].time_ms) {
    const kf = keyframes[0]
    return { ...cam, position: [...kf.position] as Vec3, target: [...kf.target] as Vec3, focal_mm: kf.focal_mm }
  }
  const last = keyframes[keyframes.length - 1]
  if (timeMs >= last.time_ms) {
    return { ...cam, position: [...last.position] as Vec3, target: [...last.target] as Vec3, focal_mm: last.focal_mm }
  }
  let prevKf = keyframes[0]
  let nextKf = last
  for (let i = 0; i < keyframes.length - 1; i += 1) {
    if (keyframes[i].time_ms <= timeMs && timeMs <= keyframes[i + 1].time_ms) {
      prevKf = keyframes[i]
      nextKf = keyframes[i + 1]
      break
    }
  }
  const span = Math.max(1, nextKf.time_ms - prevKf.time_ms)
  const u = applyEasing((timeMs - prevKf.time_ms) / span, prevKf.easing)
  const rawTarget = lerpVec3(prevKf.target, nextKf.target, u)
  const target: Vec3 = [
    round3(clamp(rawTarget[0], -80, 80)),
    round3(clamp(rawTarget[1], -80, 80)),
    round3(clamp(rawTarget[2], -80, 80)),
  ]
  const rawPos = lerpVec3(prevKf.position, nextKf.position, u)
  const prefDir: Vec3 = [
    prevKf.position[0] - prevKf.target[0],
    prevKf.position[1] - prevKf.target[1],
    prevKf.position[2] - prevKf.target[2],
  ]
  const pos = safeProjectCameraPosition(rawPos, target, prefDir)
  const focal = round3(clamp(prevKf.focal_mm + (nextKf.focal_mm - prevKf.focal_mm) * u, 16, 200))
  return { ...cam, position: pos, target, focal_mm: focal }
}

/** 将含 animation 的 3D 舞台在指定时刻求值为瞬时静态 Stage3DSettings（不含 animation 键）。 */
export function evaluateStage3DAtTime(settings: Stage3DSettings, timeMs: number): Stage3DSettings {
  if (!settings.animation) {
    return cloneStage3DSettings(settings)
  }
  const clamped = Math.max(0, Math.min(Math.round(timeMs), settings.animation.duration_ms))
  const actorTracks = new Map<string, Stage3DActorKeyframe[]>()
  for (const t of settings.animation.actor_tracks) actorTracks.set(t.actor_id, t.keyframes)
  const camTracks = new Map<string, Stage3DCameraKeyframe[]>()
  for (const t of settings.animation.camera_tracks) camTracks.set(t.camera_id, t.keyframes)

  return {
    version: 1,
    active_camera_id: settings.active_camera_id,
    inject_spatial_prompt: settings.inject_spatial_prompt,
    grid_snap: settings.grid_snap,
    actors: settings.actors.map((a) => evalActorTrack(a, actorTracks.get(a.id) ?? [], clamped)),
    props: settings.props.map((p) => ({
      ...p,
      position: [...p.position] as Vec3,
      rotation: [...p.rotation] as Vec3,
      scale: [...p.scale] as Vec3,
    })),
    cameras: settings.cameras.map((c) => evalCameraTrack(c, camTracks.get(c.id) ?? [], clamped)),
  }
}

/** 计算静态机位（timeMs=null）或动画时刻采样帧指纹，与后端逐字节一致。 */
export function computeStage3DFrameFingerprint(
  settings: Stage3DSettings,
  cameraId: string,
  channel: Stage3DChannel,
  timeMs?: number | null,
): string | null {
  if (timeMs == null) {
    return computeStage3DCameraFingerprint(settings, cameraId, channel)
  }
  const evaluated = evaluateStage3DAtTime(settings, timeMs)
  return computeStage3DCameraFingerprint(evaluated, cameraId, channel)
}

/** 计算整段 3D 动画导出指纹，与后端 canvas_stage3d_anim.compute_stage3d_animation_fingerprint 逐字节一致。 */
export function computeStage3DAnimationFingerprint(
  settings: Stage3DSettings,
  cameraId: string,
  channel: Stage3DChannel,
  fps?: 15 | 24,
): string | null {
  if (!settings.animation) return null
  const cam = settings.cameras.find((c) => c.id === cameraId)
  if (!cam) return null
  const effectiveFps = fps ?? settings.animation.fps
  if (effectiveFps !== 15 && effectiveFps !== 24) return null

  const actorTracks = new Map<string, Stage3DActorKeyframe[]>()
  for (const t of settings.animation.actor_tracks) actorTracks.set(t.actor_id, t.keyframes)
  const camTrack = settings.animation.camera_tracks.find((t) => t.camera_id === cameraId)

  const quantizeJoints = (j: Stage3DJoints): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const c of STAGE3D_JOINT_CONSTRAINTS) out[c.key] = quantizeMilli(j[c.key])
    return out
  }

  const payload = {
    version: settings.version,
    kind: 'animation',
    channel,
    fps: effectiveFps,
    duration_ms: settings.animation.duration_ms,
    camera: {
      id: cam.id,
      name: cam.name,
      position: quantizeVec(cam.position),
      target: quantizeVec(cam.target),
      focal_mm: quantizeMilli(cam.focal_mm),
      aspect_ratio: cam.aspect_ratio,
      keyframes: (camTrack?.keyframes ?? []).map((kf) => ({
        time_ms: kf.time_ms,
        easing: kf.easing,
        position: quantizeVec(kf.position),
        target: quantizeVec(kf.target),
        focal_mm: quantizeMilli(kf.focal_mm),
      })),
    },
    actors: settings.actors.map((a) => ({
      id: a.id,
      name: a.name,
      character_id: a.character_id,
      color: a.color,
      position: quantizeVec(a.position),
      rotation_y: quantizeMilli(a.rotation_y),
      height_scale: quantizeMilli(a.height_scale),
      pose_preset: a.pose_preset,
      joints: quantizeJoints(a.joints),
      left_hand_prop: a.left_hand_prop,
      right_hand_prop: a.right_hand_prop,
      keyframes: (actorTracks.get(a.id) ?? []).map((kf) => ({
        time_ms: kf.time_ms,
        easing: kf.easing,
        position: quantizeVec(kf.position),
        rotation_y: quantizeMilli(kf.rotation_y),
        pose_preset: kf.pose_preset,
        joints: quantizeJoints(kf.joints),
      })),
    })),
    props: settings.props.map((p) => ({
      id: p.id,
      kind: p.kind,
      name: p.name,
      position: quantizeVec(p.position),
      rotation: quantizeVec(p.rotation),
      scale: quantizeVec(p.scale),
    })),
  }
  return sha256Hex(canonicalJsonForHash(payload)).slice(0, 24)
}

// ---------------- 10 套动作片段库、6 套运镜预设与 2 套动画舞台预设（与后端数值完全对齐） ----------------

const EXTRA_POSE_JOINTS: Partial<Record<Stage3DPosePreset, Stage3DJoints>> = Object.fromEntries(
  STAGE3D_POSE_PRESETS.map((p) => [p.key, { ...p.joints }]),
)

const ANIM_POSE_JOINTS: Record<Stage3DPosePreset, Stage3DJoints> = {
  ...(EXTRA_POSE_JOINTS as Record<Stage3DPosePreset, Stage3DJoints>),
  idle: { ...DEFAULT_STAGE3D_JOINTS },
  custom: { ...DEFAULT_STAGE3D_JOINTS },
  walk: {
    ...DEFAULT_STAGE3D_JOINTS,
    torso_pitch: 6,
    torso_yaw: 8,
    l_shoulder_pitch: -28,
    l_elbow_pitch: -24,
    r_shoulder_pitch: 22,
    r_elbow_pitch: -18,
    l_hip_pitch: 20,
    l_knee_pitch: 18,
    r_hip_pitch: -26,
    r_knee_pitch: 14,
  },
  run: {
    ...DEFAULT_STAGE3D_JOINTS,
    torso_pitch: 20,
    torso_yaw: 12,
    l_shoulder_pitch: -56,
    l_elbow_pitch: -82,
    r_shoulder_pitch: 42,
    r_elbow_pitch: -74,
    l_hip_pitch: 34,
    l_knee_pitch: 68,
    r_hip_pitch: -52,
    r_knee_pitch: 24,
  },
  combat_stance: {
    ...DEFAULT_STAGE3D_JOINTS,
    head_yaw: -8,
    torso_pitch: 12,
    torso_yaw: 10,
    l_shoulder_pitch: -46,
    l_shoulder_roll: 24,
    l_elbow_pitch: -78,
    r_shoulder_pitch: -38,
    r_shoulder_roll: 14,
    r_shoulder_yaw: 10,
    r_elbow_pitch: -56,
    l_hip_pitch: -26,
    l_hip_roll: 12,
    l_knee_pitch: 34,
    r_hip_pitch: 18,
    r_hip_roll: 10,
    r_knee_pitch: 24,
  },
  sword_slash: {
    ...DEFAULT_STAGE3D_JOINTS,
    head_yaw: 4,
    torso_pitch: 16,
    torso_yaw: 6,
    l_shoulder_pitch: -26,
    l_shoulder_roll: 26,
    l_shoulder_yaw: 14,
    l_elbow_pitch: -50,
    r_shoulder_pitch: -62,
    r_shoulder_roll: 12,
    r_shoulder_yaw: 14,
    r_elbow_pitch: -24,
    l_hip_pitch: -28,
    l_hip_roll: 8,
    l_knee_pitch: 32,
    r_hip_pitch: 20,
    r_hip_roll: 8,
    r_knee_pitch: 18,
  },
  guard: {
    ...DEFAULT_STAGE3D_JOINTS,
    head_pitch: -6,
    head_yaw: -4,
    torso_pitch: 12,
    torso_yaw: 6,
    l_shoulder_pitch: -46,
    l_shoulder_roll: 22,
    l_shoulder_yaw: 16,
    l_elbow_pitch: -80,
    r_shoulder_pitch: -44,
    r_shoulder_roll: 16,
    r_shoulder_yaw: 14,
    r_elbow_pitch: -56,
    l_hip_pitch: -20,
    l_hip_roll: 10,
    l_knee_pitch: 28,
    r_hip_pitch: 22,
    r_hip_roll: 8,
    r_knee_pitch: 22,
  },
  sit_talk: {
    ...DEFAULT_STAGE3D_JOINTS,
    head_yaw: 8,
    torso_pitch: 6,
    l_shoulder_pitch: -34,
    l_shoulder_roll: 14,
    l_elbow_pitch: -72,
    r_shoulder_pitch: -40,
    r_shoulder_roll: 16,
    r_elbow_pitch: -76,
    l_hip_pitch: -82,
    l_knee_pitch: 85,
    r_hip_pitch: -82,
    r_knee_pitch: 85,
  },
  look_back: {
    ...DEFAULT_STAGE3D_JOINTS,
    head_yaw: -46,
    torso_yaw: -28,
    l_shoulder_pitch: -10,
    r_shoulder_pitch: 12,
  },
}

export const STAGE3D_EASING_OPTIONS: ReadonlyArray<{ value: Stage3DEasing; label: string }> = [
  { value: 'ease_in_out', label: '缓入缓出' },
  { value: 'linear', label: '线性匀速' },
  { value: 'ease_out_snap', label: '爆发顿挫' },
  { value: 'ease_in_rush', label: '蓄力加速' },
  { value: 'step', label: '定格跳变' },
]

export const STAGE3D_ACTION_CLIPS: ReadonlyArray<{
  key: Stage3DActionClipKey
  label: string
  defaultDurationMs: number
  defaultMoveForward: number
}> = [
  { key: 'draw_sword_slash', label: '拔剑劈砍', defaultDurationMs: 1800, defaultMoveForward: 0.4 },
  { key: 'thrust_lunge', label: '前冲突刺', defaultDurationMs: 1500, defaultMoveForward: 0.9 },
  { key: 'spin_slash', label: '旋身回斩', defaultDurationMs: 1800, defaultMoveForward: 0.2 },
  { key: 'guard_retreat', label: '格挡后撤', defaultDurationMs: 1600, defaultMoveForward: -0.6 },
  { key: 'dodge_sidestep', label: '侧身闪避', defaultDurationMs: 1200, defaultMoveForward: 0.3 },
  { key: 'dash_sprint', label: '疾步前冲', defaultDurationMs: 1600, defaultMoveForward: 2.0 },
  { key: 'walk_forward', label: '迈步前行', defaultDurationMs: 2000, defaultMoveForward: 1.4 },
  { key: 'knockback_stagger', label: '受击踉跄', defaultDurationMs: 1400, defaultMoveForward: -0.8 },
  { key: 'turn_look_back', label: '转身回眸', defaultDurationMs: 1400, defaultMoveForward: 0 },
  { key: 'idle_breathe', label: '待机呼吸', defaultDurationMs: 1600, defaultMoveForward: 0 },
]

export const STAGE3D_CAMERA_MOTIONS: ReadonlyArray<{ key: Stage3DCameraMotionKey; label: string }> = [
  { key: 'dolly_in', label: '缓推拉近' },
  { key: 'dolly_out', label: '缓拉全景' },
  { key: 'orbit_left', label: '左环绕跟拍' },
  { key: 'orbit_right', label: '右环绕跟拍' },
  { key: 'whip_rise_low', label: '低仰拍抬升' },
  { key: 'static', label: '固定机位' },
]

function mirrorStepJoints(strideSign: number, sprint: boolean): Stage3DJoints {
  const pitchArm = sprint ? 54 : 28
  const elbow = sprint ? -82 : -26
  const hipFwd = sprint ? -50 : -26
  const hipBack = sprint ? 34 : 20
  const kneeFwd = sprint ? 26 : 14
  const kneeBack = sprint ? 72 : 22
  const torsoPitch = sprint ? 20 : 6
  const torsoYaw = (sprint ? 12 : 7) * strideSign
  if (strideSign >= 0) {
    return {
      ...DEFAULT_STAGE3D_JOINTS,
      torso_pitch: torsoPitch,
      torso_yaw: torsoYaw,
      l_shoulder_pitch: pitchArm,
      l_elbow_pitch: elbow,
      r_shoulder_pitch: -pitchArm,
      r_elbow_pitch: elbow,
      l_hip_pitch: hipFwd,
      l_knee_pitch: kneeFwd,
      r_hip_pitch: hipBack,
      r_knee_pitch: kneeBack,
    }
  }
  return {
    ...DEFAULT_STAGE3D_JOINTS,
    torso_pitch: torsoPitch,
    torso_yaw: torsoYaw,
    l_shoulder_pitch: -pitchArm,
    l_elbow_pitch: elbow,
    r_shoulder_pitch: pitchArm,
    r_elbow_pitch: elbow,
    l_hip_pitch: hipBack,
    l_knee_pitch: kneeBack,
    r_hip_pitch: hipFwd,
    r_knee_pitch: kneeFwd,
  }
}

export function compileActionClip(
  action: Stage3DActionClipKey,
  options: {
    startMs: number
    endMs: number
    startPos: Vec3
    startRotY: number
    moveDx?: number
    moveDz?: number
    turnDeg?: number
    easing?: Stage3DEasing
    maxKeyframes?: number
  },
): Stage3DActorKeyframe[] {
  const { startMs, endMs, startPos, startRotY } = options
  const moveDx = options.moveDx ?? 0
  const moveDz = options.moveDz ?? 0
  const turnDeg = options.turnDeg ?? 0
  const easing: Stage3DEasing = options.easing ?? 'ease_in_out'
  const maxKeyframes = options.maxKeyframes ?? STAGE3D_MAX_KEYFRAMES_PER_TRACK
  const span = Math.max(100, endMs - startMs)

  const pt = (u: number, dy = 0, extraRot = 0): { pos: Vec3; rot: number } => {
    const pos: Vec3 = [
      round3(clamp(startPos[0] + moveDx * u, -50, 50)),
      round3(clamp(startPos[1] + dy, -5, 20)),
      round3(clamp(startPos[2] + moveDz * u, -50, 50)),
    ]
    let rot = startRotY + turnDeg * u + extraRot
    while (rot > 360) rot -= 360
    while (rot < -360) rot += 360
    return { pos, rot: round3(rot) }
  }

  const timeAt = (u: number): number => startMs + Math.floor((Math.round(u * 1000) * span + 500) / 1000)

  if (action === 'walk_forward' || action === 'dash_sprint') {
    const sprint = action === 'dash_sprint'
    const stepMs = sprint ? 340 : 520
    const rawSteps = Math.max(2, Math.min(Math.max(2, maxKeyframes - 1), Math.floor((span + Math.floor(stepMs / 2)) / stepMs)))
    const out: Stage3DActorKeyframe[] = []
    const seen = new Set<number>()
    for (let i = 0; i <= rawSteps; i += 1) {
      const u = i / rawSteps
      const t = i === 0 ? startMs : i === rawSteps ? endMs : timeAt(u)
      if (seen.has(t)) continue
      seen.add(t)
      const stride = i % 2 === 0 ? 1 : -1
      const bob = sprint && i % 2 === 1 && i > 0 && i < rawSteps ? 0.08 : 0
      const { pos, rot } = pt(u, bob)
      out.push({
        time_ms: t,
        easing: 'linear',
        position: pos,
        rotation_y: rot,
        pose_preset: sprint ? 'run' : 'walk',
        joints: mirrorStepJoints(stride, sprint),
      })
    }
    return out
  }

  type Phase = [number, Stage3DEasing, Stage3DPosePreset, number, number, Stage3DJoints]
  let phases: Phase[]
  if (action === 'idle_breathe') {
    phases = [
      [0, 'ease_in_out', 'idle', 0, 0, { ...ANIM_POSE_JOINTS.idle }],
      [0.5, 'ease_in_out', 'idle', 0, 0, { ...ANIM_POSE_JOINTS.idle, torso_pitch: -3, l_shoulder_roll: 16, r_shoulder_roll: 16 }],
      [1, 'ease_in_out', 'idle', 0, 0, { ...ANIM_POSE_JOINTS.idle }],
    ]
  } else if (action === 'draw_sword_slash') {
    phases = [
      [0, 'ease_in_rush', 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
      [0.32, 'ease_out_snap', 'sword_slash', 0, -20, { ...ANIM_POSE_JOINTS.sword_slash, torso_pitch: 6, torso_yaw: -28, r_shoulder_pitch: -146, r_shoulder_roll: 28, r_shoulder_yaw: -14, r_elbow_pitch: -40 }],
      [0.68, 'ease_in_out', 'sword_slash', 0, 4, { ...ANIM_POSE_JOINTS.sword_slash, torso_pitch: 18, torso_yaw: 6, r_shoulder_pitch: -56, r_shoulder_roll: 12, r_shoulder_yaw: 16, r_elbow_pitch: -20, l_hip_pitch: -36, l_knee_pitch: 44 }],
      [1, easing, 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
    ]
  } else if (action === 'thrust_lunge') {
    phases = [
      [0, 'ease_in_rush', 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
      [0.3, 'ease_out_snap', 'combat_stance', 0, -16, { ...ANIM_POSE_JOINTS.combat_stance, torso_pitch: 14, torso_yaw: -22, r_shoulder_pitch: -14, r_shoulder_yaw: 6, r_elbow_pitch: -108 }],
      [0.65, 'ease_in_out', 'sword_slash', 0, 4, { ...ANIM_POSE_JOINTS.sword_slash, torso_pitch: 14, torso_yaw: 6, r_shoulder_pitch: -98, r_shoulder_roll: 8, r_shoulder_yaw: 14, r_elbow_pitch: -8, l_hip_pitch: -48, l_knee_pitch: 54, r_hip_pitch: 30, r_knee_pitch: 14 }],
      [1, easing, 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
    ]
  } else if (action === 'spin_slash') {
    phases = [
      [0, 'ease_in_rush', 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
      [0.33, 'linear', 'sword_slash', 0.1, 120, { ...ANIM_POSE_JOINTS.sword_slash, torso_pitch: 18, torso_yaw: 34, r_shoulder_pitch: -84, r_shoulder_roll: 72, r_elbow_pitch: -14 }],
      [0.68, 'ease_out_snap', 'sword_slash', 0.06, 240, { ...ANIM_POSE_JOINTS.sword_slash, torso_pitch: 16, torso_yaw: -34, r_shoulder_pitch: -78, r_shoulder_roll: 66, r_elbow_pitch: -12 }],
      [1, easing, 'combat_stance', 0, 360, { ...ANIM_POSE_JOINTS.combat_stance }],
    ]
  } else if (action === 'guard_retreat') {
    phases = [
      [0, 'ease_out_snap', 'guard', 0, 0, { ...ANIM_POSE_JOINTS.guard }],
      [0.45, 'ease_in_out', 'guard', 0, 2, { ...ANIM_POSE_JOINTS.guard, torso_pitch: 12, torso_yaw: 6, l_shoulder_pitch: -54, r_shoulder_pitch: -40, r_shoulder_roll: 16, r_shoulder_yaw: 16, r_elbow_pitch: -55, l_hip_pitch: -28, l_knee_pitch: 38 }],
      [1, easing, 'guard', 0, 0, { ...ANIM_POSE_JOINTS.guard }],
    ]
  } else if (action === 'dodge_sidestep') {
    phases = [
      [0, 'ease_out_snap', 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
      [0.45, 'ease_in_out', 'run', 0.08, -22, { ...ANIM_POSE_JOINTS.combat_stance, torso_pitch: 34, torso_yaw: -32, l_hip_pitch: -48, l_knee_pitch: 62, r_hip_pitch: -32, r_knee_pitch: 48 }],
      [1, easing, 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
    ]
  } else if (action === 'knockback_stagger') {
    phases = [
      [0, 'ease_out_snap', 'guard', 0, 0, { ...ANIM_POSE_JOINTS.guard }],
      [0.38, 'ease_in_out', 'custom', 0, -14, { ...DEFAULT_STAGE3D_JOINTS, head_pitch: -26, torso_pitch: -28, torso_yaw: -18, l_shoulder_pitch: -42, l_shoulder_roll: 54, r_shoulder_pitch: -38, r_shoulder_roll: 50, l_hip_pitch: -12, l_knee_pitch: 28, r_hip_pitch: 24, r_knee_pitch: 34 }],
      [1, easing, 'combat_stance', 0, 0, { ...ANIM_POSE_JOINTS.combat_stance }],
    ]
  } else {
    phases = [
      [0, 'ease_in_out', 'idle', 0, 0, { ...ANIM_POSE_JOINTS.idle }],
      [0.55, 'ease_in_out', 'look_back', 0, 0, { ...ANIM_POSE_JOINTS.look_back }],
      [1, easing, 'look_back', 0, 0, { ...ANIM_POSE_JOINTS.look_back, head_yaw: -62, torso_yaw: -38 }],
    ]
  }

  const out: Stage3DActorKeyframe[] = []
  const seen = new Set<number>()
  for (let i = 0; i < phases.length; i += 1) {
    const [u, segEase, preset, dy, extraRot, joints] = phases[i]
    const t = i === 0 ? startMs : i === phases.length - 1 ? endMs : timeAt(u)
    if (seen.has(t)) continue
    seen.add(t)
    const { pos, rot } = pt(u, dy, extraRot)
    out.push({
      time_ms: t,
      easing: segEase,
      position: pos,
      rotation_y: rot,
      pose_preset: preset,
      joints,
    })
  }
  return out
}

export function compileCameraMotion(
  camera: Stage3DCamera,
  motion: Stage3DCameraMotionKey,
  durationMs: number,
  intensity = 1,
): Stage3DCameraKeyframe[] {
  const k = clamp(intensity, 0.2, 2)
  const p0: Vec3 = [...camera.position]
  const t0: Vec3 = [...camera.target]
  const f0 = camera.focal_mm
  const dx = p0[0] - t0[0]
  const dy = p0[1] - t0[1]
  const dz = p0[2] - t0[2]
  const dist = Math.max(0.5, Math.hypot(dx, dy, dz))

  if (motion === 'static') {
    return [
      { time_ms: 0, easing: 'linear', position: p0, target: t0, focal_mm: f0 },
      { time_ms: durationMs, easing: 'linear', position: [...p0], target: [...t0], focal_mm: f0 },
    ]
  }
  if (motion === 'dolly_in' || motion === 'dolly_out') {
    const scale = motion === 'dolly_in' ? Math.max(0.35, 1 - 0.32 * k) : Math.min(2.4, 1 + 0.45 * k)
    const endPos = safeProjectCameraPosition(
      [t0[0] + dx * scale, t0[1] + dy * scale, t0[2] + dz * scale],
      t0,
      [dx, dy, dz],
    )
    const endFocal = round3(clamp(f0 + (motion === 'dolly_in' ? 10 * k : -8 * k), 16, 200))
    return [
      { time_ms: 0, easing: 'ease_in_out', position: p0, target: t0, focal_mm: f0 },
      { time_ms: durationMs, easing: 'ease_in_out', position: endPos, target: [...t0], focal_mm: endFocal },
    ]
  }
  if (motion === 'orbit_left' || motion === 'orbit_right') {
    const totalRad = (((motion === 'orbit_left' ? 38 : -38) * k) * Math.PI) / 180
    const steps = 4
    const out: Stage3DCameraKeyframe[] = []
    for (let idx = 0; idx <= steps; idx += 1) {
      const ang = totalRad * (idx / steps)
      const ca = Math.cos(ang)
      const sa = Math.sin(ang)
      const rx = dx * ca - dz * sa
      const rz = dx * sa + dz * ca
      const pos = safeProjectCameraPosition([t0[0] + rx, p0[1], t0[2] + rz], t0, [rx, dy, rz])
      const tMs = Math.floor((idx * durationMs * 2 + steps) / (2 * steps))
      out.push({ time_ms: tMs, easing: 'ease_in_out', position: pos, target: [...t0], focal_mm: f0 })
    }
    return out
  }

  const midPos = safeProjectCameraPosition(
    [t0[0] + dx * 0.85, clamp(0.55, -80, 80), t0[2] + dz * 0.85],
    t0,
    [dx, 0.55 - t0[1], dz],
  )
  const factor = Math.max(0.45, 0.72 - 0.1 * k)
  const endPos = safeProjectCameraPosition(
    [t0[0] + dx * factor, clamp(t0[1] + 0.55 * k, -80, 80), t0[2] + dz * factor],
    t0,
    [dx, dy, dz],
  )
  const endFocal = round3(clamp(f0 + (dist > 2.5 ? 8 * k : 0), 16, 200))
  return [
    { time_ms: 0, easing: 'ease_out_snap', position: p0, target: t0, focal_mm: f0 },
    { time_ms: Math.floor(durationMs / 2), easing: 'ease_in_out', position: midPos, target: [...t0], focal_mm: f0 },
    { time_ms: durationMs, easing: 'ease_in_out', position: endPos, target: [...t0], focal_mm: endFocal },
  ]
}

function mergeBeatsForActor(
  actor: Stage3DActor,
  beats: ReadonlyArray<{
    startMs: number
    endMs: number
    action: Stage3DActionClipKey
    moveDx?: number
    moveDz?: number
    turnDeg?: number
  }>,
): Stage3DActorKeyframe[] {
  let curPos: Vec3 = [...actor.position]
  let curRot = actor.rotation_y
  const compiled: Stage3DActorKeyframe[] = []
  for (let i = 0; i < beats.length; i += 1) {
    const b = beats[i]
    const remainingBudget = STAGE3D_MAX_KEYFRAMES_PER_TRACK - compiled.length - (beats.length - i - 1) * 2
    const seg = compileActionClip(b.action, {
      startMs: b.startMs,
      endMs: b.endMs,
      startPos: curPos,
      startRotY: curRot,
      moveDx: b.moveDx ?? 0,
      moveDz: b.moveDz ?? 0,
      turnDeg: b.turnDeg ?? 0,
      maxKeyframes: Math.max(2, remainingBudget),
    })
    for (const kf of seg) {
      if (compiled.length > 0 && compiled[compiled.length - 1].time_ms === kf.time_ms) {
        compiled[compiled.length - 1] = kf
      } else {
        compiled.push(kf)
      }
    }
    curPos = [...compiled[compiled.length - 1].position]
    curRot = compiled[compiled.length - 1].rotation_y
  }
  return compiled
}

/** 构造与后端完全数值一致的任意 3D 舞台预设（含 4 套静态与 2 套开箱即播打斗动画）。 */
export function createStage3DSceneByPreset(preset: Stage3DPresetKey = 'duel_confrontation'): Stage3DSettings {
  if (preset === 'sword_clash_anim') {
    const base = createDefaultStage3DSettings('duel_confrontation')
    const activeCam = base.cameras.find((c) => c.id === base.active_camera_id) ?? base.cameras[0]
    base.animation = {
      duration_ms: 3600,
      fps: 24,
      actor_tracks: [
        {
          actor_id: base.actors[0].id,
          keyframes: mergeBeatsForActor(base.actors[0], [
            { startMs: 0, endMs: 1800, action: 'draw_sword_slash', moveDx: 0.16, moveDz: 0 },
            { startMs: 1800, endMs: 3600, action: 'guard_retreat', moveDx: -0.18, moveDz: 0 },
          ]),
        },
        {
          actor_id: base.actors[1].id,
          keyframes: mergeBeatsForActor(base.actors[1], [
            { startMs: 0, endMs: 1800, action: 'guard_retreat', moveDx: 0.12, moveDz: 0 },
            { startMs: 1800, endMs: 3600, action: 'thrust_lunge', moveDx: -0.32, moveDz: 0 },
          ]),
        },
      ],
      camera_tracks: [
        {
          camera_id: activeCam.id,
          keyframes: compileCameraMotion(activeCam, 'orbit_right', 3600, 0.85),
        },
      ],
    }
    return base
  }
  if (preset === 'chase_dodge_anim') {
    const actorChaser: Stage3DActor = {
      id: 'actor-chaser',
      name: '追击剑客',
      character_id: null,
      color: 'cobalt',
      position: [-2.8, 0, 0.4],
      rotation_y: 84,
      height_scale: 1.08,
      pose_preset: 'run',
      joints: { ...ANIM_POSE_JOINTS.run },
      left_hand_prop: 'none',
      right_hand_prop: 'sword',
    }
    const actorRunner: Stage3DActor = {
      id: 'actor-runner',
      name: '闪避目标',
      character_id: null,
      color: 'vermilion',
      position: [0.2, 0, 0],
      rotation_y: 84,
      height_scale: 0.95,
      pose_preset: 'combat_stance',
      joints: { ...ANIM_POSE_JOINTS.combat_stance },
      left_hand_prop: 'none',
      right_hand_prop: 'dagger',
    }
    const camLow: Stage3DCamera = {
      id: 'cam-low',
      name: '低仰跟拍',
      position: [0.4, 0.85, 4.4],
      target: [0, 1.25, 0],
      focal_mm: 32,
      aspect_ratio: '16:9',
    }
    return {
      version: 1,
      active_camera_id: 'cam-low',
      inject_spatial_prompt: true,
      grid_snap: true,
      actors: [actorChaser, actorRunner],
      props: [
        { id: 'prop-pillar-1', kind: 'pillar', name: '前柱', position: [-1.4, 0, -2.5], rotation: [0, 0, 0], scale: [0.85, 3.6, 0.85] },
        { id: 'prop-pillar-2', kind: 'pillar', name: '后柱', position: [2, 0, -2.5], rotation: [0, 0, 0], scale: [0.85, 3.6, 0.85] },
      ],
      cameras: [
        camLow,
        { id: 'cam-wide', name: '全景追踪', position: [0, 2.3, 6.2], target: [0.2, 1.15, 0], focal_mm: 35, aspect_ratio: '16:9' },
      ],
      animation: {
        duration_ms: 4000,
        fps: 24,
        actor_tracks: [
          {
            actor_id: actorChaser.id,
            keyframes: mergeBeatsForActor(actorChaser, [
              { startMs: 0, endMs: 2200, action: 'dash_sprint', moveDx: 2.2, moveDz: -0.3 },
              { startMs: 2200, endMs: 4000, action: 'thrust_lunge', moveDx: 0.9, moveDz: 0 },
            ]),
          },
          {
            actor_id: actorRunner.id,
            keyframes: mergeBeatsForActor(actorRunner, [
              { startMs: 0, endMs: 1800, action: 'dodge_sidestep', moveDx: 1.2, moveDz: -0.9, turnDeg: -160 },
              { startMs: 1800, endMs: 4000, action: 'spin_slash', moveDx: -0.5, moveDz: 0.6 },
            ]),
          },
        ],
        camera_tracks: [{ camera_id: camLow.id, keyframes: compileCameraMotion(camLow, 'whip_rise_low', 4000, 1) }],
      },
    }
  }
  return createDefaultStage3DSettings(preset)
}

// ---------------- 轨道编辑纯函数（支持撤销重做、删除级联清理） ----------------

export function ensureStage3DAnimation(settings: Stage3DSettings, durationMs = 3600, fps: 15 | 24 = 24): Stage3DSettings {
  const next = cloneStage3DSettings(settings)
  if (!next.animation) {
    next.animation = {
      duration_ms: clamp(Math.round(durationMs), STAGE3D_ANIM_MIN_DURATION_MS, STAGE3D_ANIM_MAX_DURATION_MS),
      fps,
      actor_tracks: [],
      camera_tracks: [],
    }
  }
  return next
}

export function upsertActorKeyframe(
  settings: Stage3DSettings,
  actorId: string,
  keyframe: Stage3DActorKeyframe,
): Stage3DSettings {
  const next = ensureStage3DAnimation(settings)
  const anim = next.animation!
  const t = clamp(Math.round(keyframe.time_ms), 0, anim.duration_ms)
  const normalized: Stage3DActorKeyframe = {
    ...keyframe,
    time_ms: t,
    position: [round3(keyframe.position[0]), round3(keyframe.position[1]), round3(keyframe.position[2])],
    rotation_y: round3(keyframe.rotation_y),
    joints: { ...keyframe.joints },
  }
  let track = anim.actor_tracks.find((tr) => tr.actor_id === actorId)
  if (!track) {
    track = { actor_id: actorId, keyframes: [] }
    anim.actor_tracks.push(track)
  }
  const existingIdx = track.keyframes.findIndex((kf) => Math.abs(kf.time_ms - t) <= 15)
  if (existingIdx >= 0) {
    track.keyframes[existingIdx] = normalized
  } else if (track.keyframes.length < STAGE3D_MAX_KEYFRAMES_PER_TRACK) {
    track.keyframes.push(normalized)
  }
  track.keyframes.sort((a, b) => a.time_ms - b.time_ms)
  return next
}

export function removeActorKeyframe(settings: Stage3DSettings, actorId: string, timeMs: number): Stage3DSettings {
  if (!settings.animation) return settings
  const next = cloneStage3DSettings(settings)
  const anim = next.animation!
  anim.actor_tracks = anim.actor_tracks
    .map((t) => (t.actor_id === actorId ? { ...t, keyframes: t.keyframes.filter((k) => k.time_ms !== timeMs) } : t))
    .filter((t) => t.keyframes.length > 0)
  return next
}

export function upsertCameraKeyframe(
  settings: Stage3DSettings,
  cameraId: string,
  keyframe: Stage3DCameraKeyframe,
): Stage3DSettings {
  const next = ensureStage3DAnimation(settings)
  const anim = next.animation!
  const t = clamp(Math.round(keyframe.time_ms), 0, anim.duration_ms)
  const target: Vec3 = [round3(keyframe.target[0]), round3(keyframe.target[1]), round3(keyframe.target[2])]
  const pos = safeProjectCameraPosition(keyframe.position, target)
  const normalized: Stage3DCameraKeyframe = {
    ...keyframe,
    time_ms: t,
    position: pos,
    target,
    focal_mm: round3(clamp(keyframe.focal_mm, 16, 200)),
  }
  let track = anim.camera_tracks.find((tr) => tr.camera_id === cameraId)
  if (!track) {
    track = { camera_id: cameraId, keyframes: [] }
    anim.camera_tracks.push(track)
  }
  const existingIdx = track.keyframes.findIndex((kf) => Math.abs(kf.time_ms - t) <= 15)
  if (existingIdx >= 0) {
    track.keyframes[existingIdx] = normalized
  } else if (track.keyframes.length < STAGE3D_MAX_KEYFRAMES_PER_TRACK) {
    track.keyframes.push(normalized)
  }
  track.keyframes.sort((a, b) => a.time_ms - b.time_ms)
  return next
}

export function removeCameraKeyframe(settings: Stage3DSettings, cameraId: string, timeMs: number): Stage3DSettings {
  if (!settings.animation) return settings
  const next = cloneStage3DSettings(settings)
  const anim = next.animation!
  anim.camera_tracks = anim.camera_tracks
    .map((t) => (t.camera_id === cameraId ? { ...t, keyframes: t.keyframes.filter((k) => k.time_ms !== timeMs) } : t))
    .filter((t) => t.keyframes.length > 0)
  return next
}

export function retimeKeyframe(
  settings: Stage3DSettings,
  kind: 'actor' | 'camera',
  ownerId: string,
  oldTimeMs: number,
  newTimeMs: number,
): Stage3DSettings {
  if (!settings.animation) return settings
  const next = cloneStage3DSettings(settings)
  const anim = next.animation!
  const clamped = clamp(Math.round(newTimeMs), 0, anim.duration_ms)
  if (kind === 'actor') {
    const tr = anim.actor_tracks.find((t) => t.actor_id === ownerId)
    if (!tr || tr.keyframes.some((k) => k.time_ms === clamped && k.time_ms !== oldTimeMs)) return settings
    const target = tr.keyframes.find((k) => k.time_ms === oldTimeMs)
    if (!target) return settings
    target.time_ms = clamped
    tr.keyframes.sort((a, b) => a.time_ms - b.time_ms)
    return next
  }
  const tr = anim.camera_tracks.find((t) => t.camera_id === ownerId)
  if (!tr || tr.keyframes.some((k) => k.time_ms === clamped && k.time_ms !== oldTimeMs)) return settings
  const target = tr.keyframes.find((k) => k.time_ms === oldTimeMs)
  if (!target) return settings
  target.time_ms = clamped
  tr.keyframes.sort((a, b) => a.time_ms - b.time_ms)
  return next
}

export function setAnimationDurationAndFps(
  settings: Stage3DSettings,
  durationMs: number,
  fps: 15 | 24,
): Stage3DSettings {
  const next = ensureStage3DAnimation(settings, durationMs, fps)
  const anim = next.animation!
  const safeDur = clamp(Math.round(durationMs), STAGE3D_ANIM_MIN_DURATION_MS, STAGE3D_ANIM_MAX_DURATION_MS)
  anim.duration_ms = safeDur
  anim.fps = fps
  anim.actor_tracks = anim.actor_tracks
    .map((t) => ({ ...t, keyframes: t.keyframes.filter((k) => k.time_ms <= safeDur) }))
    .filter((t) => t.keyframes.length > 0)
  anim.camera_tracks = anim.camera_tracks
    .map((t) => ({ ...t, keyframes: t.keyframes.filter((k) => k.time_ms <= safeDur) }))
    .filter((t) => t.keyframes.length > 0)
  return next
}

export function insertActionClipIntoTrack(
  settings: Stage3DSettings,
  actorId: string,
  action: Stage3DActionClipKey,
  startMs: number,
  clipDurationMs: number,
  moveForward: number,
): Stage3DSettings {
  const next = ensureStage3DAnimation(settings)
  const anim = next.animation!
  const actor = next.actors.find((a) => a.id === actorId)
  if (!actor) return settings
  const evaluated = evaluateStage3DAtTime(next, startMs)
  const evalActor = evaluated.actors.find((a) => a.id === actorId) ?? actor
  const safeStart = clamp(Math.round(startMs), 0, Math.max(0, anim.duration_ms - 200))
  const safeEnd = clamp(safeStart + Math.max(200, Math.round(clipDurationMs)), safeStart + 200, anim.duration_ms)
  const rad = (evalActor.rotation_y * Math.PI) / 180
  const moveDx = round3(Math.sin(rad) * moveForward)
  const moveDz = round3(Math.cos(rad) * moveForward)

  const existingTrack = anim.actor_tracks.find((t) => t.actor_id === actorId)
  const outside = (existingTrack?.keyframes ?? []).filter((k) => k.time_ms < safeStart || k.time_ms > safeEnd)
  const budget = Math.max(2, STAGE3D_MAX_KEYFRAMES_PER_TRACK - outside.length)
  const clipKfs = compileActionClip(action, {
    startMs: safeStart,
    endMs: safeEnd,
    startPos: evalActor.position,
    startRotY: evalActor.rotation_y,
    moveDx,
    moveDz,
    maxKeyframes: budget,
  })
  const byTime = new Map<number, Stage3DActorKeyframe>()
  for (const kf of outside) byTime.set(kf.time_ms, kf)
  for (const kf of clipKfs) byTime.set(kf.time_ms, kf)
  const merged = Array.from(byTime.values())
    .sort((a, b) => a.time_ms - b.time_ms)
    .slice(0, STAGE3D_MAX_KEYFRAMES_PER_TRACK)

  if (existingTrack) {
    existingTrack.keyframes = merged
  } else {
    anim.actor_tracks.push({ actor_id: actorId, keyframes: merged })
  }
  return next
}

export function applyCameraMotionToTrack(
  settings: Stage3DSettings,
  cameraId: string,
  motion: Stage3DCameraMotionKey,
  intensity = 1,
): Stage3DSettings {
  const next = ensureStage3DAnimation(settings)
  const anim = next.animation!
  const cam = next.cameras.find((c) => c.id === cameraId)
  if (!cam) return settings
  const kfs = compileCameraMotion(cam, motion, anim.duration_ms, intensity)
  const existing = anim.camera_tracks.find((t) => t.camera_id === cameraId)
  if (existing) {
    existing.keyframes = kfs
  } else {
    anim.camera_tracks.push({ camera_id: cameraId, keyframes: kfs })
  }
  return next
}

export function pruneOrphanAnimationTracks(settings: Stage3DSettings): Stage3DSettings {
  if (!settings.animation) return settings
  const actorIds = new Set(settings.actors.map((a) => a.id))
  const camIds = new Set(settings.cameras.map((c) => c.id))
  const next = cloneStage3DSettings(settings)
  next.animation!.actor_tracks = next.animation!.actor_tracks.filter((t) => actorIds.has(t.actor_id))
  next.animation!.camera_tracks = next.animation!.camera_tracks.filter((t) => camIds.has(t.camera_id))
  return next
}

// ---------------- S3DF 单文件二进制帧包打包器（与后端 parse_s3df_frame_bundle 字节级一致） ----------------

export function packS3dfFrameBundle(
  frames: readonly Uint8Array[],
  width: number,
  height: number,
): Uint8Array {
  let totalBytes = 20
  for (const f of frames) {
    totalBytes += 4 + f.byteLength
  }
  const out = new Uint8Array(totalBytes)
  const view = new DataView(out.buffer)
  // Magic "S3DF"
  out[0] = 0x53
  out[1] = 0x33
  out[2] = 0x44
  out[3] = 0x46
  view.setUint32(4, 1, false)
  view.setUint32(8, frames.length, false)
  view.setUint32(12, width, false)
  view.setUint32(16, height, false)
  let offset = 20
  for (const frame of frames) {
    view.setUint32(offset, frame.byteLength, false)
    offset += 4
    out.set(frame, offset)
    offset += frame.byteLength
  }
  return out
}

// ---------------- 能力感知的关键帧采样下游自动建链构造器（P1-13 & P2-02） ----------------

export interface SampledKeyframeNodeRef {
  nodeId: string
  timeMs: number
  label: string
  x: number
  y: number
}

export interface AutoLinkPlanResult {
  ops: CanvasOp[]
  addedNodeCount: number
  mode: 'first_last_frame' | 'first_frame_only'
  warning: string | null
}

function pickNearestDuration(targetSec: number, allowedDurations: readonly number[]): number {
  if (allowedDurations.length === 0) {
    return Math.min(10, Math.max(4, Math.round(targetSec)))
  }
  let best = allowedDurations[0]
  let bestDist = Math.abs(best - targetSec)
  for (const d of allowedDurations) {
    const dist = Math.abs(d - targetSec)
    if (dist < bestDist) {
      best = d
      bestDist = dist
    }
  }
  return best
}

/**
 * 按画布当前视频模型真实能力构造采样关键帧下游精绘 + 视频连线 ops：
 * - 支持 last_frame（如 Seedance）：2 帧建 1 段首尾帧视频，3~4 帧建 k-1 段首尾衔接视频；
 * - 仅支持首帧（如 OpenAI 兼容视频接口）：绝不静默丢尾帧或建不可运行连线，改为清晰首帧起势链路并返回说明提示。
 */
export function buildStage3DKeyframeLinkOps(params: {
  sourceNode: Pick<CanvasNode, 'id' | 'group_id'>
  snapshots: readonly SampledKeyframeNodeRef[]
  aspectRatio: '16:9' | '9:16' | '1:1'
  videoCapabilities: Stage3DVideoCapabilities | null
  createUuid: () => string
  forceFirstFrameOnly?: boolean
}): AutoLinkPlanResult {
  const { sourceNode, snapshots, aspectRatio, videoCapabilities, createUuid, forceFirstFrameOnly = false } = params
  if (snapshots.length === 0) {
    return { ops: [], addedNodeCount: 0, mode: 'first_frame_only', warning: null }
  }

  const supportsLast = !forceFirstFrameOnly && (videoCapabilities?.available ? videoCapabilities.supports_last_frame : true)
  const allowedDurations = videoCapabilities?.available ? videoCapabilities.allowed_durations : [4, 5, 6, 8, 10]
  const safeVideoAspect =
    videoCapabilities?.available &&
    videoCapabilities.aspect_ratios.length > 0 &&
    !videoCapabilities.aspect_ratios.includes(aspectRatio)
      ? (videoCapabilities.aspect_ratios[0] as '16:9' | '9:16' | '1:1')
      : aspectRatio

  const ops: CanvasOp[] = []
  const refinedIds: string[] = []
  for (const snap of snapshots) {
    const imgId = createUuid()
    refinedIds.push(imgId)
    ops.push({
      op: 'add_node',
      id: imgId,
      type: 'image',
      group_id: sourceNode.group_id ?? null,
      x: snap.x + 360,
      y: snap.y,
      text: `${snap.label}精绘关键帧，保持角色外貌服装与场景光影连贯`,
      settings: { aspect_ratio: aspectRatio },
    })
    ops.push({
      op: 'add_edge',
      source_id: snap.nodeId,
      target_id: imgId,
      role: 'reference',
    })
  }

  if (snapshots.length === 1 || !supportsLast) {
    const vidId = createUuid()
    const totalSec =
      snapshots.length >= 2
        ? Math.max(2, (snapshots[snapshots.length - 1].timeMs - snapshots[0].timeMs) / 1000)
        : 4
    const dur = pickNearestDuration(totalSec, allowedDurations)
    ops.push({
      op: 'add_node',
      id: vidId,
      type: 'video',
      group_id: sourceNode.group_id ?? null,
      x: snapshots[0].x + 720,
      y: snapshots[0].y,
      text: '按 3D 动作起势自然推进连贯打斗动作与电影运镜',
      settings: { aspect_ratio: safeVideoAspect, duration_seconds: dur },
    })
    ops.push({
      op: 'add_edge',
      source_id: refinedIds[0],
      target_id: vidId,
      role: 'first_frame',
    })
    const warning =
      snapshots.length >= 2 && !supportsLast
        ? '当前画布所选视频模型不支持尾帧约束，已按首帧起势模式建链（如需精准首尾帧过招，请先切换支持尾帧的视频模型）'
        : null
    return { ops, addedNodeCount: refinedIds.length + 1, mode: 'first_frame_only', warning }
  }

  let videoCount = 0
  for (let i = 0; i < snapshots.length - 1; i += 1) {
    const startSnap = snapshots[i]
    const endSnap = snapshots[i + 1]
    const segSec = Math.max(2, (endSnap.timeMs - startSnap.timeMs) / 1000)
    const dur = pickNearestDuration(segSec, allowedDurations)
    const vidId = createUuid()
    videoCount += 1
    ops.push({
      op: 'add_node',
      id: vidId,
      type: 'video',
      group_id: sourceNode.group_id ?? null,
      x: startSnap.x + 720,
      y: Math.round((startSnap.y + endSnap.y) / 2),
      text: `从「${startSnap.label}」流畅过渡至「${endSnap.label}」，保持高速打斗连贯性与运镜张力`,
      settings: { aspect_ratio: safeVideoAspect, duration_seconds: dur },
    })
    ops.push({ op: 'add_edge', source_id: refinedIds[i], target_id: vidId, role: 'first_frame' })
    ops.push({ op: 'add_edge', source_id: refinedIds[i + 1], target_id: vidId, role: 'last_frame' })
  }
  return {
    ops,
    addedNodeCount: refinedIds.length + videoCount,
    mode: 'first_last_frame',
    warning: null,
  }
}

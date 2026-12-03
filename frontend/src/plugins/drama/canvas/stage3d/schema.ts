/**
 * 3D 导演台纯逻辑：深拷贝、参数归一化、工作流剥离、焦段↔FOV、视图空间线性深度边界与跨语言一致机位指纹。
 * 零 three 导入，可在 Node Vitest 与浏览器主包安全使用。
 */

import {
  DEFAULT_STAGE3D_JOINTS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_JOINT_LIMITS,
  createDefaultStage3DSettings,
} from './presets'
import {
  STAGE3D_ANIM_MAX_DURATION_MS,
  STAGE3D_ANIM_MIN_DURATION_MS,
  STAGE3D_MAX_ACTORS,
  STAGE3D_MAX_CAMERAS,
  STAGE3D_MAX_KEYFRAMES_PER_TRACK,
  STAGE3D_MAX_PROPS,
  type Stage3DActor,
  type Stage3DActorKeyframe,
  type Stage3DActorTrack,
  type Stage3DAnimation,
  type Stage3DAspectRatio,
  type Stage3DCamera,
  type Stage3DCameraKeyframe,
  type Stage3DCameraTrack,
  type Stage3DChannel,
  type Stage3DColor,
  type Stage3DEasing,
  type Stage3DHandProp,
  type Stage3DJoints,
  type Stage3DPosePreset,
  type Stage3DProp,
  type Stage3DPropKind,
  type Stage3DSettings,
  type Vec3,
} from './types'

const VALID_COLORS = new Set<Stage3DColor>([
  'cobalt', 'vermilion', 'emerald', 'amber', 'violet', 'teal', 'rose', 'slate',
])
const VALID_POSES = new Set<Stage3DPosePreset>([
  'custom', 'idle', 'walk', 'run', 'combat_stance', 'sword_slash', 'guard', 'sit_talk', 'look_back',
  'arms_crossed', 'sword_thrust', 'high_guard', 'punch_strike', 'high_kick', 'pistol_aim',
  'point_accuse', 'kneel_plead', 'bow_salute', 'hands_up', 'hold_head', 'lean_think',
  'crouch_sneak', 'jump_leap', 'stagger_hit', 'dodge_lean',
])
const VALID_HAND_PROPS = new Set<Stage3DHandProp>([
  'none', 'sword', 'spear', 'dagger', 'pistol', 'shield', 'fan', 'cup',
])
const VALID_PROP_KINDS = new Set<Stage3DPropKind>([
  'floor', 'wall', 'pillar', 'table', 'chair', 'doorway', 'window', 'stairs', 'box',
])
const VALID_ASPECTS = new Set<Stage3DAspectRatio>(['16:9', '9:16', '1:1'])
const VALID_EASINGS = new Set<Stage3DEasing>(['linear', 'ease_in_out', 'ease_out_snap', 'ease_in_rush', 'step'])

function clamp(v: number, lo: number, hi: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  return Math.min(hi, Math.max(lo, v))
}

/**
 * 与 Python `int(round(float(value) * 1000.0))` 完全一致的毫单位整数化（精确 IEEE 四舍六入五成双，无容差歧义）。
 */
export function quantizeMilli(value: number): number {
  const scaled = Number.isFinite(value) ? value * 1000 : 0
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

export function round3(v: number): number {
  const n = quantizeMilli(v) / 1000
  return Object.is(n, -0) ? 0 : n
}

function sanitizeVec3(
  raw: unknown,
  lo: number,
  hi: number,
  fallback: Vec3,
  yLo: number = lo,
  yHi: number = hi,
): Vec3 {
  if (!Array.isArray(raw) || raw.length !== 3) return [...fallback]
  return [
    round3(clamp(Number(raw[0]), lo, hi, fallback[0])),
    round3(clamp(Number(raw[1]), yLo, yHi, fallback[1])),
    round3(clamp(Number(raw[2]), lo, hi, fallback[2])),
  ]
}

export function cloneStage3DJoints(joints: Stage3DJoints): Stage3DJoints {
  return { ...joints }
}

export function cloneStage3DAnimation(animation: Stage3DAnimation): Stage3DAnimation {
  return {
    duration_ms: animation.duration_ms,
    fps: animation.fps,
    actor_tracks: animation.actor_tracks.map((t) => ({
      actor_id: t.actor_id,
      keyframes: t.keyframes.map((kf) => ({
        ...kf,
        position: [...kf.position] as Vec3,
        joints: { ...kf.joints },
      })),
    })),
    camera_tracks: animation.camera_tracks.map((t) => ({
      camera_id: t.camera_id,
      keyframes: t.keyframes.map((kf) => ({
        ...kf,
        position: [...kf.position] as Vec3,
        target: [...kf.target] as Vec3,
      })),
    })),
  }
}

export function cloneStage3DSettings(settings: Stage3DSettings): Stage3DSettings {
  const base: Stage3DSettings = {
    version: 1,
    active_camera_id: settings.active_camera_id,
    inject_spatial_prompt: Boolean(settings.inject_spatial_prompt),
    grid_snap: Boolean(settings.grid_snap),
    actors: settings.actors.map((a) => ({
      ...a,
      position: [...a.position] as Vec3,
      joints: { ...a.joints },
    })),
    props: settings.props.map((p) => ({
      ...p,
      position: [...p.position] as Vec3,
      rotation: [...p.rotation] as Vec3,
      scale: [...p.scale] as Vec3,
    })),
    cameras: settings.cameras.map((c) => ({
      ...c,
      position: [...c.position] as Vec3,
      target: [...c.target] as Vec3,
    })),
  }
  if (settings.animation) {
    base.animation = cloneStage3DAnimation(settings.animation)
  }
  return base
}

export function sanitizeStage3DJoints(raw: unknown): Stage3DJoints {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: Stage3DJoints = { ...DEFAULT_STAGE3D_JOINTS }
  for (const c of STAGE3D_JOINT_CONSTRAINTS) {
    const val = src[c.key]
    const lim = STAGE3D_JOINT_LIMITS[c.key]
    out[c.key] = round3(clamp(typeof val === 'number' ? val : lim.defaultValue, lim.min, lim.max, lim.defaultValue))
  }
  return out
}

export function sanitizeStage3DSettings(raw: unknown): Stage3DSettings {
  if (!raw || typeof raw !== 'object') {
    return createDefaultStage3DSettings()
  }
  const obj = raw as Record<string, unknown>

  const seenActorIds = new Set<string>()
  const actors: Stage3DActor[] = []
  if (Array.isArray(obj.actors)) {
    for (const item of obj.actors) {
      if (actors.length >= STAGE3D_MAX_ACTORS) break
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      const id = typeof a.id === 'string' && a.id.trim() ? a.id.trim().slice(0, 48) : `actor-${actors.length + 1}`
      if (seenActorIds.has(id)) continue
      seenActorIds.add(id)
      const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim().slice(0, 40) : `角色 ${actors.length + 1}`
      const charId = typeof a.character_id === 'number' && Number.isInteger(a.character_id) && a.character_id > 0
        ? a.character_id
        : null
      const color = VALID_COLORS.has(a.color as Stage3DColor) ? (a.color as Stage3DColor) : 'cobalt'
      const pose = VALID_POSES.has(a.pose_preset as Stage3DPosePreset) ? (a.pose_preset as Stage3DPosePreset) : 'idle'
      const lHand = VALID_HAND_PROPS.has(a.left_hand_prop as Stage3DHandProp) ? (a.left_hand_prop as Stage3DHandProp) : 'none'
      const rHand = VALID_HAND_PROPS.has(a.right_hand_prop as Stage3DHandProp) ? (a.right_hand_prop as Stage3DHandProp) : 'none'
      actors.push({
        id,
        name,
        character_id: charId,
        color,
        position: sanitizeVec3(a.position, -50, 50, [0, 0, 0], -5, 20),
        rotation_y: round3(clamp(Number(a.rotation_y), -360, 360, 0)),
        height_scale: round3(clamp(Number(a.height_scale), 0.6, 1.4, 1)),
        pose_preset: pose,
        joints: sanitizeStage3DJoints(a.joints),
        left_hand_prop: lHand,
        right_hand_prop: rHand,
      })
    }
  }

  const seenPropIds = new Set<string>()
  const props: Stage3DProp[] = []
  if (Array.isArray(obj.props)) {
    for (const item of obj.props) {
      if (props.length >= STAGE3D_MAX_PROPS) break
      if (!item || typeof item !== 'object') continue
      const p = item as Record<string, unknown>
      const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim().slice(0, 48) : `prop-${props.length + 1}`
      if (seenPropIds.has(id)) continue
      seenPropIds.add(id)
      const kind = VALID_PROP_KINDS.has(p.kind as Stage3DPropKind) ? (p.kind as Stage3DPropKind) : 'box'
      const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 40) : `道具 ${props.length + 1}`
      props.push({
        id,
        kind,
        name,
        position: sanitizeVec3(p.position, -50, 50, [0, 0, 0]),
        rotation: sanitizeVec3(p.rotation, -360, 360, [0, 0, 0]),
        scale: sanitizeVec3(p.scale, 0.1, 30, [1, 1, 1]),
      })
    }
  }

  const seenCamIds = new Set<string>()
  const cameras: Stage3DCamera[] = []
  if (Array.isArray(obj.cameras)) {
    for (const item of obj.cameras) {
      if (cameras.length >= STAGE3D_MAX_CAMERAS) break
      if (!item || typeof item !== 'object') continue
      const c = item as Record<string, unknown>
      const id = typeof c.id === 'string' && c.id.trim() ? c.id.trim().slice(0, 48) : `cam-${cameras.length + 1}`
      if (seenCamIds.has(id)) continue
      seenCamIds.add(id)
      const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim().slice(0, 40) : `机位 ${cameras.length + 1}`
      const position = sanitizeVec3(c.position, -80, 80, [0, 1.7, 5.2])
      const target = sanitizeVec3(c.target, -80, 80, [0, 1.2, 0])
      const dist = Math.hypot(position[0] - target[0], position[1] - target[1], position[2] - target[2])
      const safePos: Vec3 = dist < 0.05 ? [target[0], target[1] + 0.5, target[2] + 3] : position
      cameras.push({
        id,
        name,
        position: safePos,
        target,
        focal_mm: round3(clamp(Number(c.focal_mm), 16, 200, 50)),
        aspect_ratio: VALID_ASPECTS.has(c.aspect_ratio as Stage3DAspectRatio) ? (c.aspect_ratio as Stage3DAspectRatio) : '16:9',
      })
    }
  }
  if (cameras.length === 0) {
    cameras.push({
      id: 'cam-main',
      name: '中景主位',
      position: [0, 1.7, 5.2],
      target: [0, 1.2, 0],
      focal_mm: 50,
      aspect_ratio: '16:9',
    })
  }

  const rawActive = typeof obj.active_camera_id === 'string' ? obj.active_camera_id : null
  const activeCameraId = rawActive && cameras.some((c) => c.id === rawActive) ? rawActive : cameras[0].id

  const out: Stage3DSettings = {
    version: 1,
    active_camera_id: activeCameraId,
    inject_spatial_prompt: typeof obj.inject_spatial_prompt === 'boolean' ? obj.inject_spatial_prompt : true,
    grid_snap: typeof obj.grid_snap === 'boolean' ? obj.grid_snap : true,
    actors,
    props,
    cameras,
  }
  const animation = sanitizeStage3DAnimation(obj.animation, seenActorIds, seenCamIds)
  if (animation) {
    out.animation = animation
  }
  return out
}

function sanitizeStage3DAnimation(
  raw: unknown,
  validActorIds: ReadonlySet<string>,
  validCamIds: ReadonlySet<string>,
): Stage3DAnimation | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const durationMs = Math.round(
    clamp(
      typeof obj.duration_ms === 'number' ? obj.duration_ms : 3600,
      STAGE3D_ANIM_MIN_DURATION_MS,
      STAGE3D_ANIM_MAX_DURATION_MS,
      3600,
    ),
  )
  const fps: 15 | 24 = obj.fps === 15 ? 15 : 24

  const seenAT = new Set<string>()
  const actorTracks: Stage3DActorTrack[] = []
  if (Array.isArray(obj.actor_tracks)) {
    for (const item of obj.actor_tracks) {
      if (!item || typeof item !== 'object') continue
      const t = item as Record<string, unknown>
      const aid = typeof t.actor_id === 'string' ? t.actor_id.trim() : ''
      if (!aid || !validActorIds.has(aid) || seenAT.has(aid)) continue
      const kfs: Stage3DActorKeyframe[] = []
      const seenTimes = new Set<number>()
      if (Array.isArray(t.keyframes)) {
        for (const rawKf of t.keyframes) {
          if (kfs.length >= STAGE3D_MAX_KEYFRAMES_PER_TRACK) break
          if (!rawKf || typeof rawKf !== 'object') continue
          const k = rawKf as Record<string, unknown>
          const tMs = Math.round(clamp(Number(k.time_ms), 0, durationMs, 0))
          if (seenTimes.has(tMs)) continue
          seenTimes.add(tMs)
          const easing = VALID_EASINGS.has(k.easing as Stage3DEasing) ? (k.easing as Stage3DEasing) : 'ease_in_out'
          const pose = VALID_POSES.has(k.pose_preset as Stage3DPosePreset) ? (k.pose_preset as Stage3DPosePreset) : 'custom'
          kfs.push({
            time_ms: tMs,
            easing,
            position: sanitizeVec3(k.position, -50, 50, [0, 0, 0], -5, 20),
            rotation_y: round3(clamp(Number(k.rotation_y), -360, 360, 0)),
            pose_preset: pose,
            joints: sanitizeStage3DJoints(k.joints),
          })
        }
      }
      if (kfs.length > 0) {
        kfs.sort((a, b) => a.time_ms - b.time_ms)
        seenAT.add(aid)
        actorTracks.push({ actor_id: aid, keyframes: kfs })
      }
    }
  }

  const seenCT = new Set<string>()
  const cameraTracks: Stage3DCameraTrack[] = []
  if (Array.isArray(obj.camera_tracks)) {
    for (const item of obj.camera_tracks) {
      if (!item || typeof item !== 'object') continue
      const t = item as Record<string, unknown>
      const cid = typeof t.camera_id === 'string' ? t.camera_id.trim() : ''
      if (!cid || !validCamIds.has(cid) || seenCT.has(cid)) continue
      const kfs: Stage3DCameraKeyframe[] = []
      const seenTimes = new Set<number>()
      if (Array.isArray(t.keyframes)) {
        for (const rawKf of t.keyframes) {
          if (kfs.length >= STAGE3D_MAX_KEYFRAMES_PER_TRACK) break
          if (!rawKf || typeof rawKf !== 'object') continue
          const k = rawKf as Record<string, unknown>
          const tMs = Math.round(clamp(Number(k.time_ms), 0, durationMs, 0))
          if (seenTimes.has(tMs)) continue
          seenTimes.add(tMs)
          const easing = VALID_EASINGS.has(k.easing as Stage3DEasing) ? (k.easing as Stage3DEasing) : 'ease_in_out'
          const position = sanitizeVec3(k.position, -80, 80, [0, 1.7, 5.2])
          const target = sanitizeVec3(k.target, -80, 80, [0, 1.2, 0])
          const dist = Math.hypot(position[0] - target[0], position[1] - target[1], position[2] - target[2])
          const safePos: Vec3 = dist < 0.05 ? [target[0], target[1], target[2] + 0.5 <= 80 ? target[2] + 0.5 : target[2] - 0.5] : position
          kfs.push({
            time_ms: tMs,
            easing,
            position: safePos,
            target,
            focal_mm: round3(clamp(Number(k.focal_mm), 16, 200, 50)),
          })
        }
      }
      if (kfs.length > 0) {
        kfs.sort((a, b) => a.time_ms - b.time_ms)
        seenCT.add(cid)
        cameraTracks.push({ camera_id: cid, keyframes: kfs })
      }
    }
  }

  return {
    duration_ms: durationMs,
    fps,
    actor_tracks: actorTracks,
    camera_tracks: cameraTracks,
  }
}

/** 工作流模板保存时剥离单剧专属 character_id，保留角色名称、身高、配色、全部关节角与机位。 */
export function stripStage3DCharacterBindings(settings: Stage3DSettings): Stage3DSettings {
  const cloned = cloneStage3DSettings(settings)
  for (const actor of cloned.actors) {
    actor.character_id = null
  }
  return cloned
}

/** 35mm 全画幅等效焦段（24mm 感光器高度）换算垂直视场角（度）。 */
export function focalMmToVerticalFov(focalMm: number): number {
  const safeMm = clamp(focalMm, 16, 200, 50)
  return (2 * Math.atan(24 / (2 * safeMm)) * 180) / Math.PI
}

export function verticalFovToFocalMm(fovDeg: number): number {
  const rad = (clamp(fovDeg, 6, 120, 27) * Math.PI) / 180
  return round3(clamp(24 / (2 * Math.tan(rad / 2)), 16, 200, 50))
}

export function aspectRatioToResolution(aspect: Stage3DAspectRatio): { width: number; height: number; ratio: number } {
  if (aspect === '9:16') return { width: 720, height: 1280, ratio: 9 / 16 }
  if (aspect === '1:1') return { width: 1024, height: 1024, ratio: 1 }
  return { width: 1280, height: 720, ratio: 16 / 9 }
}

/**
 * 视图空间（相机前方正深度 z > 0）动态边界计算：
 * 用于 Depth 通道线性归一化着色器，带空舞台、全在镜头后方及贴脸裁切保护。
 */
export function computeViewSpaceDepthRange(
  viewDepths: readonly number[],
  fallbackNear: number = 0.5,
  fallbackFar: number = 25,
): { near: number; far: number } {
  let minD = Number.POSITIVE_INFINITY
  let maxD = Number.NEGATIVE_INFINITY
  for (const d of viewDepths) {
    if (!Number.isFinite(d) || d <= 0.05) continue
    if (d < minD) minD = d
    if (d > maxD) maxD = d
  }
  if (!Number.isFinite(minD) || !Number.isFinite(maxD)) {
    return { near: fallbackNear, far: Math.max(fallbackNear + 1, fallbackFar) }
  }
  const span = Math.max(0.5, maxD - minD)
  const pad = Math.min(1.5, Math.max(0.25, span * 0.12))
  const near = Math.max(0.15, minD - pad)
  const far = Math.max(near + 1.0, maxD + pad)
  return { near: round3(near), far: round3(far) }
}

export function quantizeVec(vec: Vec3): [number, number, number] {
  return [quantizeMilli(vec[0]), quantizeMilli(vec[1]), quantizeMilli(vec[2])]
}

/** 与 Python `json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':'))` 字节级一致。 */
export function canonicalJsonForHash(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonForHash(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const parts: string[] = []
  for (const key of keys) {
    if (obj[key] === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalJsonForHash(obj[key])}`)
  }
  return `{${parts.join(',')}}`
}

// 轻量无依赖同步 SHA-256（RFC 6234），确保浏览器与 Node Vitest 均同步得到与 Python hashlib.sha256 相同的摘要。
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, '0'))
    .join('')
}

/**
 * 计算与后端 `canvas_stage3d.compute_stage3d_camera_fingerprint` 字节级一致的 24 位十六进制指纹。
 */
export function computeStage3DCameraFingerprint(
  settings: Stage3DSettings,
  cameraId: string,
  channel: Stage3DChannel,
): string | null {
  const cam = settings.cameras.find((c) => c.id === cameraId)
  if (!cam) return null
  const payload = {
    version: settings.version,
    channel,
    camera: {
      id: cam.id,
      name: cam.name,
      position: quantizeVec(cam.position),
      target: quantizeVec(cam.target),
      focal_mm: quantizeMilli(cam.focal_mm),
      aspect_ratio: cam.aspect_ratio,
    },
    actors: settings.actors.map((a) => {
      const jointsObj: Record<string, number> = {}
      for (const c of STAGE3D_JOINT_CONSTRAINTS) {
        jointsObj[c.key] = quantizeMilli(a.joints[c.key])
      }
      return {
        id: a.id,
        name: a.name,
        character_id: a.character_id,
        color: a.color,
        position: quantizeVec(a.position),
        rotation_y: quantizeMilli(a.rotation_y),
        height_scale: quantizeMilli(a.height_scale),
        pose_preset: a.pose_preset,
        joints: jointsObj,
        left_hand_prop: a.left_hand_prop,
        right_hand_prop: a.right_hand_prop,
      }
    }),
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

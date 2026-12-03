/**
 * 3D 导演台纯数学相机投影与空间构图摘要计算（零 three 导入）。
 * 在实时预览与离屏渲染之间共用同一投影逻辑，保证所见即所得并向后端上传可验证的结构化 spatial_summary。
 */

import { aspectRatioToResolution, focalMmToVerticalFov } from './schema'
import type {
  Stage3DCamera,
  Stage3DSettings,
  Stage3DSpatialActorSummary,
  Stage3DSpatialSummary,
  Vec3,
} from './types'

interface Vec3Math {
  x: number
  y: number
  z: number
}

function sub(a: Vec3Math, b: Vec3Math): Vec3Math {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function dot(a: Vec3Math, b: Vec3Math): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3Math, b: Vec3Math): Vec3Math {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function normalize(v: Vec3Math): Vec3Math {
  const len = Math.hypot(v.x, v.y, v.z)
  if (len < 1e-8) return { x: 0, y: 0, z: -1 }
  return { x: v.x / len, y: v.y / len, z: v.z / len }
}

function toVec(v: Vec3): Vec3Math {
  return { x: v[0], y: v[1], z: v[2] }
}

/** 构造相机正交基（右手坐标系：forward 指向 target，right 指向画面右侧，up 指向画面上方）。 */
export function buildCameraBasis(camera: Stage3DCamera): {
  origin: Vec3Math
  forward: Vec3Math
  right: Vec3Math
  up: Vec3Math
  tanHalfFovY: number
  tanHalfFovX: number
} {
  const origin = toVec(camera.position)
  const target = toVec(camera.target)
  const forward = normalize(sub(target, origin))
  const worldUp: Vec3Math = Math.abs(forward.y) > 0.98 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 }
  const right = normalize(cross(forward, worldUp))
  const up = normalize(cross(right, forward))
  const fovYRad = (focalMmToVerticalFov(camera.focal_mm) * Math.PI) / 180
  const tanHalfFovY = Math.tan(fovYRad / 2)
  const { ratio } = aspectRatioToResolution(camera.aspect_ratio)
  const tanHalfFovX = tanHalfFovY * ratio
  return { origin, forward, right, up, tanHalfFovY, tanHalfFovX }
}

/** 将世界坐标投影到指定机位 NDC（nx ∈ [-1, 1] 左到右，ny ∈ [-1, 1] 下到上，depth > 0 为相机前方距离）。 */
export function projectPointToCamera(
  point: Vec3,
  camera: Stage3DCamera,
): { nx: number; ny: number; depth: number; inFrustum: boolean } {
  const { origin, forward, right, up, tanHalfFovX, tanHalfFovY } = buildCameraBasis(camera)
  const rel = sub(toVec(point), origin)
  const depth = dot(rel, forward)
  if (depth <= 0.05) {
    return { nx: 0, ny: 0, depth, inFrustum: false }
  }
  const rx = dot(rel, right)
  const ry = dot(rel, up)
  const nx = rx / (depth * tanHalfFovX)
  const ny = ry / (depth * tanHalfFovY)
  // 留 15% 边缘宽容度，避免半身在画面边缘的角色丢失空间描述
  const inFrustum = Math.abs(nx) <= 1.15 && Math.abs(ny) <= 1.15
  return { nx, ny, depth, inFrustum }
}

/** 估算相机仰俯角提示（低机位仰拍 / 高机位俯拍 / 平视）。 */
export function inferCameraAngleHint(camera: Stage3DCamera): 'eye_level' | 'low_angle' | 'high_angle' {
  const dy = camera.target[1] - camera.position[1]
  const horiz = Math.hypot(camera.target[0] - camera.position[0], camera.target[2] - camera.position[2])
  if (horiz < 1e-4) return dy >= 0 ? 'low_angle' : 'high_angle'
  const pitchDeg = (Math.atan2(dy, horiz) * 180) / Math.PI
  if (pitchDeg >= 10) return 'low_angle'
  if (pitchDeg <= -12) return 'high_angle'
  return 'eye_level'
}

/** 生成传给后端的结构化空间摘要（由后端拼装为规范化空间构图提示词）。 */
export function computeStage3DSpatialSummary(
  settings: Stage3DSettings,
  cameraId: string,
): Stage3DSpatialSummary {
  const camera = settings.cameras.find((c) => c.id === cameraId) ?? settings.cameras[0]
  if (!camera) {
    return {
      camera_angle_hint: 'eye_level',
      visible_actors: [],
      prop_count: settings.props.length,
    }
  }

  const projected: Array<{
    actor: Stage3DSettings['actors'][number]
    nx: number
    depth: number
  }> = []

  for (const actor of settings.actors) {
    // 取角色胸口中心作为主投影锚点（约 1.15m * height_scale）
    const anchor: Vec3 = [
      actor.position[0],
      actor.position[1] + 1.15 * actor.height_scale,
      actor.position[2],
    ]
    const proj = projectPointToCamera(anchor, camera)
    if (proj.inFrustum) {
      projected.push({ actor, nx: proj.nx, depth: proj.depth })
    }
  }

  // 按画面从左到右排序，便于模型与人类按视觉阅读顺序理解构图
  projected.sort((a, b) => a.nx - b.nx || a.depth - b.depth)

  const depths = projected.map((p) => p.depth)
  const minDepth = depths.length > 0 ? Math.min(...depths) : 0
  const maxDepth = depths.length > 0 ? Math.max(...depths) : 0
  const depthSpan = maxDepth - minDepth

  const visibleActors: Stage3DSpatialActorSummary[] = projected.map(({ actor, nx, depth }) => {
    const horizontal: 'left' | 'center' | 'right' =
      nx < -0.22 ? 'left' : nx > 0.22 ? 'right' : 'center'
    let depthLayer: 'foreground' | 'midground' | 'background' = 'midground'
    if (projected.length >= 2 && depthSpan >= 0.45) {
      const ratio = (depth - minDepth) / depthSpan
      if (ratio <= 0.33) depthLayer = 'foreground'
      else if (ratio >= 0.67) depthLayer = 'background'
      else depthLayer = 'midground'
    } else if (depth <= 2.4) {
      depthLayer = 'foreground'
    } else if (depth >= 5.2) {
      depthLayer = 'background'
    }
    return {
      name: actor.name,
      color: actor.color,
      horizontal,
      depth_layer: depthLayer,
      height_scale: actor.height_scale,
      pose_preset: actor.pose_preset,
      left_hand_prop: actor.left_hand_prop,
      right_hand_prop: actor.right_hand_prop,
    }
  })

  return {
    camera_angle_hint: inferCameraAngleHint(camera),
    visible_actors: visibleActors,
    prop_count: settings.props.length,
  }
}

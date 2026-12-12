/** 首帧运动轨迹笔刷纯逻辑：深拷贝、归一化坐标换算、笔画抽稀、三次贝塞尔采样（与后端 motion_brush.py 共享黄金公式）。 */

import type {
  CanvasEdge,
  CanvasMotionBrushPoint,
  CanvasMotionBrushRegion,
  CanvasMotionBrushSettings,
  CanvasMotionBrushStroke,
  CanvasNode,
} from './types'

export const MOTION_BRUSH_MAX_REGIONS = 6
export const MOTION_BRUSH_MAX_STROKES = 64
export const MOTION_BRUSH_MAX_STROKE_POINTS = 256
export const MOTION_BRUSH_MAX_TRAJECTORY_POINTS = 16
export const MOTION_BRUSH_MAX_TOTAL_POINTS = 4000
export const MOTION_BRUSH_MIN_RADIUS = 0.005
export const MOTION_BRUSH_MAX_RADIUS = 0.25
export const MOTION_BRUSH_BEZIER_SUBSTEPS = 32
export const MOTION_BRUSH_DEFAULT_SAMPLES = 24

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

function roundHalfUp(v: number): number {
  return Math.floor(v + 0.5)
}

function roundCoord(v: number): number {
  return Math.round(clamp01(v) * 10000) / 10000
}

export function cloneMotionBrushStroke(stroke: CanvasMotionBrushStroke): CanvasMotionBrushStroke {
  return {
    radius: stroke.radius,
    points: stroke.points.map(([x, y]) => [x, y]),
  }
}

export function cloneMotionBrushPoint(pt: CanvasMotionBrushPoint): CanvasMotionBrushPoint {
  return {
    x: pt.x,
    y: pt.y,
    ...(pt.cp_in ? { cp_in: [pt.cp_in[0], pt.cp_in[1]] } : {}),
    ...(pt.cp_out ? { cp_out: [pt.cp_out[0], pt.cp_out[1]] } : {}),
  }
}

export function cloneMotionBrushRegion(region: CanvasMotionBrushRegion): CanvasMotionBrushRegion {
  return {
    id: region.id,
    color_index: region.color_index,
    mask_strokes: region.mask_strokes.map(cloneMotionBrushStroke),
    trajectory: region.trajectory.map(cloneMotionBrushPoint),
  }
}

export function cloneMotionBrushSettings(cfg: CanvasMotionBrushSettings): CanvasMotionBrushSettings {
  return {
    regions: cfg.regions.map(cloneMotionBrushRegion),
    static_strokes: (cfg.static_strokes ?? []).map(cloneMotionBrushStroke),
  }
}

export function hasActiveMotionBrush(cfg: CanvasMotionBrushSettings | null | undefined): boolean {
  return Boolean(cfg && Array.isArray(cfg.regions) && cfg.regions.length > 0)
}

export function countMotionBrushPoints(cfg: CanvasMotionBrushSettings): number {
  let total = 0
  for (const r of cfg.regions) {
    for (const s of r.mask_strokes) total += s.points.length
    total += r.trajectory.length
  }
  for (const s of cfg.static_strokes ?? []) {
    total += s.points.length
  }
  return total
}

export function describeMotionBrush(cfg: CanvasMotionBrushSettings | null | undefined): string {
  if (!hasActiveMotionBrush(cfg) || !cfg) return ''
  const hasStatic = (cfg.static_strokes?.length ?? 0) > 0
  return `运动笔刷 · ${cfg.regions.length} 组轨迹${hasStatic ? '（含静止区）' : ''}`
}

/** 查找视频节点已就绪的首帧图片（role === 'first_frame'）的媒体对象 UUID。 */
export function resolveVideoFirstFrameObjectId(
  nodeId: string,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
): string | null {
  const edge = edges.find((e) => e.target_id === nodeId && (e.role ?? 'default') === 'first_frame')
  if (!edge) return null
  const src = nodes.find((n) => n.id === edge.source_id)
  if (!src || (src.type !== 'image' && src.type !== 'stage3d')) return null
  if (src.ref_type != null) {
    return src.reference && !src.reference.deleted ? (src.reference.media_object_id ?? null) : null
  }
  if (src.current_result?.status === 'ready' && src.current_result.media_object_id) {
    return src.current_result.media_object_id
  }
  return null
}

/** 对画笔采样点做最小步距抽稀并限制单笔点数，兼顾绘制流畅度与 JSON 体积。 */
export function thinStrokePoints(
  points: ReadonlyArray<[number, number]>,
  minStep = 0.008,
  maxPoints = MOTION_BRUSH_MAX_STROKE_POINTS,
): Array<[number, number]> {
  if (points.length === 0) return []
  const kept: Array<[number, number]> = [[roundCoord(points[0][0]), roundCoord(points[0][1])]]
  for (let i = 1; i < points.length; i += 1) {
    const [rawX, rawY] = points[i]
    const nx = roundCoord(rawX)
    const ny = roundCoord(rawY)
    const prev = kept[kept.length - 1]
    const dist = Math.hypot(nx - prev[0], ny - prev[1])
    if (dist >= minStep || i === points.length - 1) {
      if (nx !== prev[0] || ny !== prev[1]) {
        kept.push([nx, ny])
      }
    }
  }
  if (kept.length <= maxPoints) return kept
  // 超限时按均匀步长降采样并严格保留首尾点
  const result: Array<[number, number]> = [kept[0]]
  const span = kept.length - 1
  for (let i = 1; i < maxPoints - 1; i += 1) {
    const idx = Math.round((span * i) / (maxPoints - 1))
    result.push(kept[idx])
  }
  result.push(kept[kept.length - 1])
  return result
}

function cubicBezier(
  p0: [number, number],
  c1: [number, number],
  c2: [number, number],
  p1: [number, number],
  t: number,
): [number, number] {
  const mt = 1 - t
  const mt2 = mt * mt
  const t2 = t * t
  const w0 = mt2 * mt
  const w1 = 3 * mt2 * t
  const w2 = 3 * mt * t2
  const w3 = t2 * t
  return [
    w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p1[0],
    w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p1[1],
  ]
}

/** 按分段弦长近似弧长对三次贝塞尔路径做均匀重采样（与后端 motion_brush.py 100% 同公式）。 */
export function sampleBezierNormalized(
  trajectory: readonly CanvasMotionBrushPoint[],
  numSamples = MOTION_BRUSH_DEFAULT_SAMPLES,
): Array<[number, number]> {
  if (trajectory.length < 2) return []
  const n = Math.max(2, Math.min(77, Math.trunc(numSamples)))
  const dense: Array<[number, number]> = []

  for (let idx = 0; idx < trajectory.length - 1; idx += 1) {
    const pt0 = trajectory[idx]
    const pt1 = trajectory[idx + 1]
    const p0: [number, number] = [clamp01(pt0.x), clamp01(pt0.y)]
    const p1: [number, number] = [clamp01(pt1.x), clamp01(pt1.y)]
    const c1: [number, number] = pt0.cp_out ? [clamp01(pt0.cp_out[0]), clamp01(pt0.cp_out[1])] : p0
    const c2: [number, number] = pt1.cp_in ? [clamp01(pt1.cp_in[0]), clamp01(pt1.cp_in[1])] : p1
    const startK = idx === 0 ? 0 : 1
    for (let k = startK; k <= MOTION_BRUSH_BEZIER_SUBSTEPS; k += 1) {
      const t = k / MOTION_BRUSH_BEZIER_SUBSTEPS
      const [bx, by] = cubicBezier(p0, c1, c2, p1, t)
      dense.push([clamp01(bx), clamp01(by)])
    }
  }

  const cum: number[] = [0]
  for (let i = 1; i < dense.length; i += 1) {
    const dx = dense[i][0] - dense[i - 1][0]
    const dy = dense[i][1] - dense[i - 1][1]
    cum.push(cum[i - 1] + Math.hypot(dx, dy))
  }
  const totalLen = cum[cum.length - 1]
  if (totalLen <= 1e-9) {
    return [dense[0], dense[dense.length - 1]]
  }

  const sampled: Array<[number, number]> = [dense[0]]
  let seg = 0
  const lastIdx = dense.length - 1
  for (let i = 1; i < n - 1; i += 1) {
    const target = (totalLen * i) / (n - 1)
    while (seg < lastIdx - 1 && cum[seg + 1] < target) {
      seg += 1
    }
    const segLen = cum[seg + 1] - cum[seg]
    if (segLen <= 1e-12) {
      sampled.push(dense[seg])
    } else {
      const frac = (target - cum[seg]) / segLen
      const x = dense[seg][0] + (dense[seg + 1][0] - dense[seg][0]) * frac
      const y = dense[seg][1] + (dense[seg + 1][1] - dense[seg][1]) * frac
      sampled.push([clamp01(x), clamp01(y)])
    }
  }
  sampled.push(dense[lastIdx])
  return sampled
}

/** 映射至像素坐标系（与后端 sample_bezier_pixels 同公式与舍入规则）。 */
export function sampleBezierPixels(
  trajectory: readonly CanvasMotionBrushPoint[],
  width: number,
  height: number,
  numSamples = MOTION_BRUSH_DEFAULT_SAMPLES,
): Array<{ x: number; y: number }> {
  if (width < 2 || height < 2 || trajectory.length < 2) return []
  const norm = sampleBezierNormalized(trajectory, numSamples)
  const maxX = width - 1
  const maxY = height - 1
  const pixels: Array<{ x: number; y: number }> = []
  for (const [nx, ny] of norm) {
    const px = Math.min(maxX, Math.max(0, roundHalfUp(nx * maxX)))
    const py = Math.min(maxY, Math.max(0, roundHalfUp(ny * maxY)))
    const last = pixels[pixels.length - 1]
    if (!last || last.x !== px || last.y !== py) {
      pixels.push({ x: px, y: py })
    }
  }
  if (pixels.length === 1) {
    pixels.push({ ...pixels[0] })
  }
  return pixels
}

export interface ContainedImageRect {
  left: number
  top: number
  width: number
  height: number
}

/** 计算 object-fit: contain 图片在舞台容器内的实际像素矩形，保证高 DPI 与留白区零错位。 */
export function computeContainedImageRect(
  containerWidth: number,
  containerHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): ContainedImageRect {
  if (containerWidth <= 0 || containerHeight <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
    return { left: 0, top: 0, width: Math.max(0, containerWidth), height: Math.max(0, containerHeight) }
  }
  const containerRatio = containerWidth / containerHeight
  const imageRatio = naturalWidth / naturalHeight
  if (imageRatio > containerRatio) {
    const width = containerWidth
    const height = containerWidth / imageRatio
    return { left: 0, top: (containerHeight - height) / 2, width, height }
  }
  const height = containerHeight
  const width = containerHeight * imageRatio
  return { left: (containerWidth - width) / 2, top: 0, width, height }
}

export function clientToNormalized(
  localX: number,
  localY: number,
  rect: ContainedImageRect,
): [number, number] {
  if (rect.width <= 0 || rect.height <= 0) return [0, 0]
  return [
    roundCoord((localX - rect.left) / rect.width),
    roundCoord((localY - rect.top) / rect.height),
  ]
}

export function normalizedToLocal(
  nx: number,
  ny: number,
  rect: ContainedImageRect,
): [number, number] {
  return [rect.left + clamp01(nx) * rect.width, rect.top + clamp01(ny) * rect.height]
}

/** 生成 SVG `<path d="...">` 字符串用于渲染三次贝塞尔轨迹。 */
export function buildBezierSvgPath(
  trajectory: readonly CanvasMotionBrushPoint[],
  rect: ContainedImageRect,
): string {
  if (trajectory.length < 2) return ''
  const [sx, sy] = normalizedToLocal(trajectory[0].x, trajectory[0].y, rect)
  const parts: string[] = [`M ${sx.toFixed(1)} ${sy.toFixed(1)}`]
  for (let i = 0; i < trajectory.length - 1; i += 1) {
    const a = trajectory[i]
    const b = trajectory[i + 1]
    const c1 = a.cp_out ?? [a.x, a.y]
    const c2 = b.cp_in ?? [b.x, b.y]
    const [c1x, c1y] = normalizedToLocal(c1[0], c1[1], rect)
    const [c2x, c2y] = normalizedToLocal(c2[0], c2[1], rect)
    const [ex, ey] = normalizedToLocal(b.x, b.y, rect)
    parts.push(
      `C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    )
  }
  return parts.join(' ')
}

/** 校验草稿是否符合后端保存契约，返回缺失或超限错误列表（空数组表示可保存）。 */
export function validateMotionBrushDraft(draft: CanvasMotionBrushSettings): string[] {
  const errors: string[] = []
  if (draft.regions.length === 0) {
    return errors // 空草稿表示清除节点上的 motion_brush
  }
  if (draft.regions.length > MOTION_BRUSH_MAX_REGIONS) {
    errors.push(`运动主体区域最多支持 ${MOTION_BRUSH_MAX_REGIONS} 组`)
  }
  draft.regions.forEach((region, idx) => {
    if (region.mask_strokes.length === 0) {
      errors.push(`运动主体 #${idx + 1} 尚未涂抹选区`)
    }
    if (region.trajectory.length < 2) {
      errors.push(`运动主体 #${idx + 1} 至少需要绘制 2 个轨迹锚点`)
    }
  })
  const total = countMotionBrushPoints(draft)
  if (total > MOTION_BRUSH_MAX_TOTAL_POINTS) {
    errors.push(`总点数（${total}）超过上限 ${MOTION_BRUSH_MAX_TOTAL_POINTS}，请精简笔画`)
  }
  return errors
}

/** 构造一条默认平滑贝塞尔新锚点时自动计算中间控制柄（平滑曲线默认）。 */
export function appendTrajectoryPointWithSmoothHandle(
  trajectory: readonly CanvasMotionBrushPoint[],
  x: number,
  y: number,
): CanvasMotionBrushPoint[] {
  const nx = roundCoord(x)
  const ny = roundCoord(y)
  const next = trajectory.map(cloneMotionBrushPoint)
  if (next.length === 0) {
    next.push({ x: nx, y: ny })
    return next
  }
  const prev = next[next.length - 1]
  // 默认给新段设置 1/3 和 2/3 控制柄，便于用户立刻拖拽掰弯成平滑贝塞尔曲线
  prev.cp_out = [
    roundCoord(prev.x + (nx - prev.x) / 3),
    roundCoord(prev.y + (ny - prev.y) / 3),
  ]
  next.push({
    x: nx,
    y: ny,
    cp_in: [
      roundCoord(prev.x + ((nx - prev.x) * 2) / 3),
      roundCoord(prev.y + ((ny - prev.y) * 2) / 3),
    ],
  })
  return next
}

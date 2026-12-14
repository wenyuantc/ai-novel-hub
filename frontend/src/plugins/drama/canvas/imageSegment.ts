/**
 * 画布图像工坊 SAM 智能选区（点击 / 框选）纯函数模块：
 * 归一化坐标换算、框选防微抖、提示队列操作、能力探测过滤、单通道二值蒙版像素提取。
 * 不依赖 React 与 DOM，便于在 node 环境下单测。
 */

import type { AIConfig } from '../../../api/types'
import type {
  CanvasImageSegmentCapabilities,
  CanvasSegmentBoxPrompt,
  CanvasSegmentPointPrompt,
  CanvasSegmentPrompt,
  SegmentPromptKind,
} from './types'

export const MAX_SEGMENT_PROMPTS = 32
/** 防止轻点抖动误产生零面积或不可见框选矩形（归一化边长下限） */
export const MIN_SEGMENT_BOX_NORM = 0.01

export interface NormalizedPoint {
  x: number
  y: number
}

export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  const clamped = Math.min(1, Math.max(0, value))
  return Math.round(clamped * 1_000_000) / 1_000_000
}

export function pointerToNormalized(
  clientX: number,
  clientY: number,
  rect: RectLike,
): NormalizedPoint | null {
  if (!(rect.width > 0 && rect.height > 0)) return null
  return {
    x: clampUnit((clientX - rect.left) / rect.width),
    y: clampUnit((clientY - rect.top) / rect.height),
  }
}

export function normalizeDragBox(
  start: NormalizedPoint,
  end: NormalizedPoint,
): CanvasSegmentBoxPrompt | null {
  const x1 = clampUnit(Math.min(start.x, end.x))
  const y1 = clampUnit(Math.min(start.y, end.y))
  const x2 = clampUnit(Math.max(start.x, end.x))
  const y2 = clampUnit(Math.max(start.y, end.y))
  const w = Math.round((x2 - x1) * 1_000_000) / 1_000_000
  const h = Math.round((y2 - y1) * 1_000_000) / 1_000_000
  if (w < MIN_SEGMENT_BOX_NORM || h < MIN_SEGMENT_BOX_NORM) return null
  return { type: 'box', x: x1, y: y1, w, h }
}

export function appendPointPrompt(
  list: readonly CanvasSegmentPrompt[],
  point: NormalizedPoint,
  label: 0 | 1,
): { prompts: CanvasSegmentPrompt[]; limitReached: boolean } {
  if (list.length >= MAX_SEGMENT_PROMPTS) {
    return { prompts: [...list], limitReached: true }
  }
  const next: CanvasSegmentPointPrompt = {
    type: 'point',
    x: clampUnit(point.x),
    y: clampUnit(point.y),
    label,
  }
  return { prompts: [...list, next], limitReached: false }
}

/** 同一轮识别中重新框选时替换已有待识别框，保留全部正/负微调点击点。 */
export function upsertBoxPrompt(
  list: readonly CanvasSegmentPrompt[],
  box: CanvasSegmentBoxPrompt,
): { prompts: CanvasSegmentPrompt[]; limitReached: boolean } {
  const withoutBox = list.filter((item) => item.type !== 'box')
  if (withoutBox.length >= MAX_SEGMENT_PROMPTS) {
    return { prompts: [...list], limitReached: true }
  }
  return { prompts: [...withoutBox, box], limitReached: false }
}

export function undoSegmentPrompt(list: readonly CanvasSegmentPrompt[]): CanvasSegmentPrompt[] {
  return list.length > 0 ? list.slice(0, -1) : []
}

export function clearSegmentPrompts(): CanvasSegmentPrompt[] {
  return []
}

export interface SegmentPromptSummary {
  positivePoints: number
  negativePoints: number
  boxes: number
  text: string
}

export function summarizeSegmentPrompts(list: readonly CanvasSegmentPrompt[]): SegmentPromptSummary {
  let positivePoints = 0
  let negativePoints = 0
  let boxes = 0
  for (const item of list) {
    if (item.type === 'box') {
      boxes += 1
    } else if (item.label === 1) {
      positivePoints += 1
    } else {
      negativePoints += 1
    }
  }
  const parts: string[] = []
  if (positivePoints > 0) parts.push(`${positivePoints} 正`)
  if (negativePoints > 0) parts.push(`${negativePoints} 负`)
  if (boxes > 0) parts.push(`${boxes} 框`)
  return {
    positivePoints,
    negativePoints,
    boxes,
    text: parts.length > 0 ? `已标 ${parts.join(' · ')}` : '尚未标记提示',
  }
}

/** 仅当本人有通用协议 image_tool 配置（跳过 Stability），或无本人配置但作品允许作者授权回退时才发起零成本能力探测。 */
export function shouldProbeSegmentCapabilities(
  imageToolConfigs: readonly Pick<AIConfig, 'model_type' | 'provider'>[],
  ownerFallback: boolean,
): boolean {
  const ownTool = imageToolConfigs.filter((cfg) => cfg.model_type === 'image_tool')
  if (ownTool.length > 0) {
    return ownTool.some((cfg) => cfg.provider === 'self_hosted_image' || cfg.provider === 'openai_compat')
  }
  return ownerFallback
}

export interface ActiveSegmentCapability {
  available: boolean
  configId: number | null
  expectedInstanceKey: string | null
  prompts: readonly SegmentPromptKind[]
  usingOwnerDefault: boolean
}

export function resolveActiveSegmentCapability(
  caps: CanvasImageSegmentCapabilities | null,
  selectedConfigId: number | null,
): ActiveSegmentCapability {
  if (!caps || !caps.available) {
    return {
      available: false,
      configId: null,
      expectedInstanceKey: null,
      prompts: [],
      usingOwnerDefault: false,
    }
  }
  if (caps.using_owner_default) {
    return {
      available: caps.prompts.length > 0,
      configId: null,
      expectedInstanceKey: null,
      prompts: caps.prompts,
      usingOwnerDefault: true,
    }
  }
  const matched =
    (selectedConfigId != null ? caps.models.find((m) => m.id === selectedConfigId) : null) ??
    (caps.default_config_id != null ? caps.models.find((m) => m.id === caps.default_config_id) : null) ??
    caps.models[0] ??
    null
  if (!matched || matched.prompts.length === 0) {
    return {
      available: false,
      configId: null,
      expectedInstanceKey: null,
      prompts: [],
      usingOwnerDefault: false,
    }
  }
  return {
    available: true,
    configId: matched.id,
    expectedInstanceKey: matched.instance_key,
    prompts: matched.prompts,
    usingOwnerDefault: false,
  }
}

/** 从解码后的单通道灰度 PNG RGBA 缓冲区提取二值选区掩码（255=选中，0=未选）。 */
export function extractBinaryMaskAlpha(rgba: Uint8ClampedArray): Uint8ClampedArray {
  const count = Math.floor(rgba.length / 4)
  const out = new Uint8ClampedArray(count)
  for (let i = 0; i < count; i += 1) {
    const offset = i * 4
    out[i] = rgba[offset + 3] >= 128 && rgba[offset] >= 128 ? 255 : 0
  }
  return out
}

/** 判断离屏覆盖画布是否存在至少一个选中像素（alpha >= 128）。 */
export function hasAnySelectedPixel(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] >= 128) return true
  }
  return false
}

/** 是否存在任何蒙版编辑状态（支持纯智能选区、画笔或纯反选）。 */
export function hasMaskEditHistory(actionCount: number, inverted: boolean): boolean {
  return actionCount > 0 || inverted
}

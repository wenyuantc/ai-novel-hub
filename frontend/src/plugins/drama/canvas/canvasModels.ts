/** 短剧画布顶部模型偏好的纯函数解析、目录核验与任务模型优先级计算。 */

import type { AIConfig } from '../../../api/types'
import type { AudioNodeMode } from './types'

export const CANVAS_MODEL_TYPES = ['text', 'image', 'video', 'audio', 'lip_sync'] as const
export type CanvasModelType = (typeof CANVAS_MODEL_TYPES)[number]

export const CANVAS_MODEL_SLOTS = [
  'text',
  'image',
  'video',
  'audio',
  'audio_bgm',
  'audio_sfx',
  'lip_sync',
  'image_remove_bg',
  'image_upscale',
  'video_upscale',
  'video_interpolate',
] as const
export type CanvasModelSlot = (typeof CANVAS_MODEL_SLOTS)[number]

/** 图像工坊专有后处理引擎（抠图 / 超分）的子槽位，类型为 image_tool，不作为独立主槽位展示。 */
export type ImageToolSlot = 'image_remove_bg' | 'image_upscale'
export type ImageToolOperation = 'remove_bg' | 'upscale'
/** 视频后期增强专有引擎（AI 超分 / 云端插帧）的子槽位，类型为 video_tool，不作为独立主槽位展示。 */
export type VideoToolSlot = 'video_upscale' | 'video_interpolate'
export type VideoToolOperation = 'upscale' | 'interpolate'
/** 槽位实际要求的配置类型：主槽位类型、图像后处理 image_tool 或视频后处理 video_tool。 */
export type CanvasSlotModelType = CanvasModelType | 'image_tool' | 'video_tool'

export function slotModelType(slot: CanvasModelSlot): CanvasSlotModelType {
  if (slot === 'audio_bgm' || slot === 'audio_sfx') return 'audio'
  if (slot === 'image_remove_bg' || slot === 'image_upscale') return 'image_tool'
  if (slot === 'video_upscale' || slot === 'video_interpolate') return 'video_tool'
  return slot
}

/** 精修模式对应的图像后处理子槽位。 */
export function imageToolSlotFor(operation: ImageToolOperation): ImageToolSlot {
  return operation === 'remove_bg' ? 'image_remove_bg' : 'image_upscale'
}

/** 视频后期增强操作对应的视频后处理子槽位。 */
export function videoToolSlotFor(operation: VideoToolOperation): VideoToolSlot {
  return operation === 'upscale' ? 'video_upscale' : 'video_interpolate'
}

export type CanvasModelInstances = Partial<Record<CanvasModelSlot, string | null>>

export interface CanvasModelIds {
  text: number | null
  image: number | null
  video: number | null
  audio: number | null
  audio_bgm?: number | null
  audio_sfx?: number | null
  lip_sync: number | null
  image_remove_bg?: number | null
  image_upscale?: number | null
  video_upscale?: number | null
  video_interpolate?: number | null
  instances?: CanvasModelInstances
}

export interface CanvasModelBinding {
  ready: boolean
  saving?: boolean
  unavailable?: readonly CanvasModelSlot[]
  /** undefined 表示选择尚未确认，null 表示使用账号/作者默认模型（或子槽位跟随音频主槽位）。 */
  configFor: (slot: CanvasModelSlot) => number | null | undefined
  instanceFor?: (slot: CanvasModelSlot) => string | undefined
  reload?: () => void
}

export type ResolvedCanvasTaskModel =
  | {
      ok: true
      source: 'node' | 'canvas' | 'default'
      aiConfigId: number | null
      expectedInstanceKey?: string
    }
  | {
      ok: false
      reason: string
    }

/** 核对服务端保存的画布偏好与本地配置目录（含 model_type 与 instance_key），防止数值 ID 复用误扣费。 */
export function confirmCanvasModel(
  prefs: CanvasModelIds,
  slot: CanvasModelSlot,
  catalog: readonly AIConfig[],
): number | null | undefined {
  const id = prefs[slot] ?? null
  if (id === null) return null
  const expectedType = slotModelType(slot)
  const instance = prefs.instances?.[slot]
  return catalog.some(
    (config) =>
      config.id === id &&
      config.model_type === expectedType &&
      (instance == null || config.instance_key === instance),
  )
    ? id
    : undefined
}

function unavailableReason(binding: CanvasModelBinding, slot: CanvasModelSlot): string {
  if (binding.unavailable?.includes(slot)) {
    const label =
      slot === 'audio_bgm'
        ? '配乐模型'
        : slot === 'audio_sfx'
          ? '音效模型'
          : slot === 'image_remove_bg'
            ? '抠图模型'
            : slot === 'image_upscale'
              ? '图像超分模型'
              : slot === 'video_upscale'
                ? '视频超分模型'
                : slot === 'video_interpolate'
                  ? '视频插帧模型'
                  : '顶部已保存的模型'
    return `${label}配置已变更或不可确认，请先在画布顶部重新读取或清除该类型模型选择。`
  }
  return binding.saving
    ? '正在保存画布模型切换，请稍候片刻再发起任务。'
    : '画布模型选择尚未加载完成，请稍候或点击顶部刷新重试。'
}

/**
 * 解析画布任务实际应使用的模型配置，严格执行：
 * 节点单独指定 > 音频模式子槽位（audio_bgm / audio_sfx）> 画布顶部主槽位 > 账号/作者默认模型。
 */
export function resolveCanvasTaskModel(
  type: CanvasModelType,
  nodeAiConfigId: number | null | undefined,
  binding: CanvasModelBinding,
  catalog: readonly AIConfig[],
  audioMode?: AudioNodeMode,
): ResolvedCanvasTaskModel {
  if (nodeAiConfigId != null) {
    const seen = catalog.find((cfg) => cfg.id === nodeAiConfigId && cfg.model_type === type)
    return {
      ok: true,
      source: 'node',
      aiConfigId: nodeAiConfigId,
      expectedInstanceKey: seen?.instance_key,
    }
  }

  if (type === 'audio' && (audioMode === 'bgm' || audioMode === 'sfx')) {
    const subSlot: CanvasModelSlot = audioMode === 'bgm' ? 'audio_bgm' : 'audio_sfx'
    const subId = binding.configFor(subSlot)
    if (!binding.ready || subId === undefined) {
      return { ok: false, reason: unavailableReason(binding, subSlot) }
    }
    if (subId != null) {
      return {
        ok: true,
        source: 'canvas',
        aiConfigId: subId,
        expectedInstanceKey: binding.instanceFor?.(subSlot),
      }
    }
  }

  const canvasId = binding.configFor(type)
  if (!binding.ready || canvasId === undefined) {
    return { ok: false, reason: unavailableReason(binding, type) }
  }

  return {
    ok: true,
    source: canvasId != null ? 'canvas' : 'default',
    aiConfigId: canvasId,
    expectedInstanceKey: binding.instanceFor?.(type),
  }
}

/** 解析用于界面展示或预览的画布生效模型 ID（仅采纳与当前目录核验一致的偏好）。 */
export function resolveConfirmedCanvasModelId(
  values: CanvasModelIds | null | undefined,
  type: CanvasModelType,
  catalog: readonly AIConfig[],
  audioMode?: AudioNodeMode,
): number | null {
  if (!values) return null
  if (type === 'audio' && (audioMode === 'bgm' || audioMode === 'sfx')) {
    const subSlot: CanvasModelSlot = audioMode === 'bgm' ? 'audio_bgm' : 'audio_sfx'
    const subConfirmed = confirmCanvasModel(values, subSlot, catalog)
    if (subConfirmed != null) return subConfirmed
  }
  const confirmed = confirmCanvasModel(values, type, catalog)
  return confirmed ?? null
}

/**
 * 按操作类型解析对口型模型：显式选择 > 画布顶部 lip_sync 槽位 > 账号/作者默认 lip_sync。
 * 严禁读取视频节点的 settings.ai_config_id（该字段属于普通视频生成），并拒绝类型不匹配配置。
 */
export function resolveLipSyncModelConfig(
  explicitConfigId: number | null | undefined,
  binding: CanvasModelBinding,
  catalog: readonly AIConfig[],
): ResolvedCanvasTaskModel {
  if (explicitConfigId != null) {
    const seen = catalog.find((cfg) => cfg.id === explicitConfigId)
    if (seen && seen.model_type !== 'lip_sync') {
      return {
        ok: false,
        reason: '所选配置不是对口型模型，请选择「对口型」类型的模型配置。',
      }
    }
    return {
      ok: true,
      source: 'node',
      aiConfigId: explicitConfigId,
      expectedInstanceKey: seen?.instance_key,
    }
  }
  return resolveCanvasTaskModel('lip_sync', null, binding, catalog)
}

/**
 * 解析图像工坊专有引擎（抠图 / 超分）实际使用的图像后处理配置（与服务端 start_image_edit 顺序一致）：
 * 显式选择 > 画布顶部对应子槽位（image_remove_bg / image_upscale）> 本人默认图像后处理模型 > 作者授权默认模型。
 * 不读取图片节点的 settings.ai_config_id，也不回退图片主槽位（类型不同）；子槽位失配或未就绪时 fail-closed。
 * 本人有配置时返回显式配置 ID 与实例键；仅当协作者未配置本人模型且作品授权回退作者模型（`ownerFallback`）时
 * 返回 `aiConfigId: null`，由服务端在受理时解析作者授权的 image_tool 默认模型并按作者计费。
 */
export function resolveImageToolModel(
  explicitConfigId: number | null | undefined,
  operation: ImageToolOperation,
  binding: CanvasModelBinding,
  catalog: readonly AIConfig[],
  options: { ownerFallback?: boolean } = {},
): ResolvedCanvasTaskModel {
  if (explicitConfigId != null) {
    const seen = catalog.find((cfg) => cfg.id === explicitConfigId)
    if (!seen) {
      return { ok: false, reason: '所选图像后处理模型已不存在，请刷新模型列表后重新选择。' }
    }
    if (seen.model_type !== 'image_tool') {
      return { ok: false, reason: '所选配置不是图像后处理模型，请选择「图像后处理」类型的模型配置。' }
    }
    return { ok: true, source: 'node', aiConfigId: seen.id, expectedInstanceKey: seen.instance_key }
  }
  const slot = imageToolSlotFor(operation)
  const slotId = binding.configFor(slot)
  if (!binding.ready || slotId === undefined) {
    return { ok: false, reason: unavailableReason(binding, slot) }
  }
  if (slotId != null) {
    return { ok: true, source: 'canvas', aiConfigId: slotId, expectedInstanceKey: binding.instanceFor?.(slot) }
  }
  const fallback = catalog.find((cfg) => cfg.model_type === 'image_tool' && cfg.is_default)
  if (!fallback) {
    const hasOwn = catalog.some((cfg) => cfg.model_type === 'image_tool')
    if (!hasOwn && options.ownerFallback) {
      return { ok: true, source: 'default', aiConfigId: null }
    }
    return {
      ok: false,
      reason: '请先选择图像后处理模型：可在画布顶部「抠图/超分」中指定，或在图像工坊内手动选择。',
    }
  }
  return { ok: true, source: 'default', aiConfigId: fallback.id, expectedInstanceKey: fallback.instance_key }
}

/** 界面展示用：图像工坊专有引擎在未手动选择时实际会采用的配置（子槽位 > 默认）。 */
export function previewImageToolConfig(
  explicitConfigId: number | null | undefined,
  canvasSlotConfigId: number | null | undefined,
  toolConfigs: readonly AIConfig[],
): AIConfig | null {
  const pick = (id: number | null | undefined) =>
    id != null ? (toolConfigs.find((cfg) => cfg.id === id && cfg.model_type === 'image_tool') ?? null) : null
  if (explicitConfigId != null) return pick(explicitConfigId)
  if (canvasSlotConfigId != null) return pick(canvasSlotConfigId)
  return toolConfigs.find((cfg) => cfg.model_type === 'image_tool' && cfg.is_default) ?? null
}

/**
 * 解析视频后期增强（AI 超分 / 云端插帧）实际使用的视频后处理配置（与服务端 start_video_enhance 顺序一致）：
 * 显式选择 > 画布顶部对应子槽位（video_upscale / video_interpolate）> 本人默认 video_tool > 作者授权默认模型。
 * 严禁读取视频节点的 settings.ai_config_id，也绝不回退视频生成主槽位。
 */
export function resolveVideoToolModel(
  explicitConfigId: number | null | undefined,
  operation: VideoToolOperation,
  binding: CanvasModelBinding,
  catalog: readonly AIConfig[],
  options: { ownerFallback?: boolean } = {},
): ResolvedCanvasTaskModel {
  if (explicitConfigId != null) {
    const seen = catalog.find((cfg) => cfg.id === explicitConfigId)
    if (!seen) {
      return { ok: false, reason: '所选视频后处理模型已不存在，请刷新模型列表后重新选择。' }
    }
    if (seen.model_type !== 'video_tool') {
      return { ok: false, reason: '所选配置不是视频后处理模型，请选择「视频后处理」类型的模型配置。' }
    }
    return { ok: true, source: 'node', aiConfigId: seen.id, expectedInstanceKey: seen.instance_key }
  }
  const slot = videoToolSlotFor(operation)
  const slotId = binding.configFor(slot)
  if (!binding.ready || slotId === undefined) {
    return { ok: false, reason: unavailableReason(binding, slot) }
  }
  if (slotId != null) {
    return { ok: true, source: 'canvas', aiConfigId: slotId, expectedInstanceKey: binding.instanceFor?.(slot) }
  }
  const fallback = catalog.find((cfg) => cfg.model_type === 'video_tool' && cfg.is_default)
  if (!fallback) {
    const hasOwn = catalog.some((cfg) => cfg.model_type === 'video_tool')
    if (!hasOwn && options.ownerFallback) {
      return { ok: true, source: 'default', aiConfigId: null }
    }
    return {
      ok: false,
      reason: '尚未配置「视频后处理」模型：可前往「模型配置」添加自托管或兼容视频后处理服务，或在顶部「超分/插帧」中指定。',
    }
  }
  return { ok: true, source: 'default', aiConfigId: fallback.id, expectedInstanceKey: fallback.instance_key }
}

/** 界面展示用：视频后期增强在未手动选择时实际会采用的 video_tool 配置（子槽位 > 默认）。 */
export function previewVideoToolConfig(
  explicitConfigId: number | null | undefined,
  canvasSlotConfigId: number | null | undefined,
  videoToolConfigs: readonly AIConfig[],
): AIConfig | null {
  const pick = (id: number | null | undefined) =>
    id != null ? (videoToolConfigs.find((cfg) => cfg.id === id && cfg.model_type === 'video_tool') ?? null) : null
  if (explicitConfigId != null) return pick(explicitConfigId)
  if (canvasSlotConfigId != null) return pick(canvasSlotConfigId)
  return videoToolConfigs.find((cfg) => cfg.model_type === 'video_tool' && cfg.is_default) ?? null
}

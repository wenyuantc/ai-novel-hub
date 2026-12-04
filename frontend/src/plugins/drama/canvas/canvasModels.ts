/** 短剧画布顶部模型偏好的纯函数解析、目录核验与任务模型优先级计算。 */

import type { AIConfig } from '../../../api/types'
import type { AudioNodeMode } from './types'

export const CANVAS_MODEL_TYPES = ['text', 'image', 'video', 'audio', 'lip_sync'] as const
export type CanvasModelType = (typeof CANVAS_MODEL_TYPES)[number]

export const CANVAS_MODEL_SLOTS = ['text', 'image', 'video', 'audio', 'audio_bgm', 'audio_sfx', 'lip_sync'] as const
export type CanvasModelSlot = (typeof CANVAS_MODEL_SLOTS)[number]

export function slotModelType(slot: CanvasModelSlot): CanvasModelType {
  if (slot === 'audio_bgm' || slot === 'audio_sfx') return 'audio'
  return slot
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
    const label = slot === 'audio_bgm' ? '配乐模型' : slot === 'audio_sfx' ? '音效模型' : '顶部已保存的模型'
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

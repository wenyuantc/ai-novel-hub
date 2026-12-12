/** 短剧画布视频后期增强（AI 超分 / 60fps 插帧）的纯逻辑校验与历史版本标签投影。 */

import type { AIConfig } from '../../../api/types'
import { type CanvasModelBinding, resolveVideoToolModel } from './canvasModels'
import type {
  CanvasResult,
  CanvasVideoEnhanceCapabilities,
  CanvasVideoEnhanceRequest,
  VideoEnhanceEngine,
  VideoEnhanceOperation,
  VideoEnhanceResolution,
} from './types'

export interface VideoEnhanceDraftState {
  operation: VideoEnhanceOperation
  engine: VideoEnhanceEngine
  targetResolution: VideoEnhanceResolution
  fidelity: number
  outputMode: 'new_version' | 'new_node'
  explicitConfigId: number | null
}

export interface VideoEnhanceValidationResult {
  ok: boolean
  reason?: string
  request?: CanvasVideoEnhanceRequest
}

/** 校验并构造视频画质增强请求：硬性拒绝 upscale + local_ffmpeg，并按 video_tool 子槽位独立解析模型。 */
export function buildVideoEnhanceRequest(
  draft: VideoEnhanceDraftState,
  options: {
    capabilities: CanvasVideoEnhanceCapabilities | null
    canUseAI: boolean
    isShotRef: boolean
    resultId?: number | null
    binding: CanvasModelBinding
    catalog: readonly AIConfig[]
    ownerFallback?: boolean
  },
): VideoEnhanceValidationResult {
  const { capabilities, canUseAI, isShotRef, resultId, binding, catalog, ownerFallback } = options
  const outputMode = isShotRef ? 'new_node' : draft.outputMode

  if (draft.operation === 'upscale') {
    if (draft.engine === 'local_ffmpeg') {
      return {
        ok: false,
        reason: 'AI 视频超分必须使用专有视频后处理模型（video_tool），不能使用本地 FFmpeg 缩放冒充超分。',
      }
    }
    if (!canUseAI) {
      return { ok: false, reason: '当前作品没有使用 AI 模型的权限，无法发起 AI 视频超分。' }
    }
    const resolved = resolveVideoToolModel(draft.explicitConfigId, 'upscale', binding, catalog, { ownerFallback })
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason }
    }
    const slotCap = capabilities?.upscale_tool
    if (slotCap && !slotCap.available && resolved.aiConfigId == null) {
      return { ok: false, reason: '尚未配置「视频后处理」模型，请先在「模型配置」中添加超分服务。' }
    }
    return {
      ok: true,
      request: {
        operation: 'upscale',
        engine: 'video_tool',
        target_resolution: draft.targetResolution,
        fidelity: Number(Math.max(0, Math.min(1, draft.fidelity)).toFixed(2)),
        output_mode: outputMode,
        ...(isShotRef ? {} : resultId != null ? { result_id: resultId } : {}),
        ...(resolved.aiConfigId != null ? { ai_config_id: resolved.aiConfigId } : {}),
        ...(resolved.expectedInstanceKey ? { expected_config_instance_key: resolved.expectedInstanceKey } : {}),
      },
    }
  }

  // 插帧提帧率：支持本地 FFmpeg 轻量引擎或云端专有 video_tool 引擎
  if (draft.engine === 'local_ffmpeg') {
    if (capabilities && !capabilities.local_ffmpeg_available) {
      return { ok: false, reason: '当前部署环境未检测到可用 FFmpeg，无法执行本地插帧，请改用专有云端模型。' }
    }
    return {
      ok: true,
      request: {
        operation: 'interpolate',
        engine: 'local_ffmpeg',
        target_fps: 60,
        output_mode: outputMode,
        ...(isShotRef ? {} : resultId != null ? { result_id: resultId } : {}),
      },
    }
  }

  if (!canUseAI) {
    return { ok: false, reason: '当前作品没有使用 AI 模型的权限，请改用本地 FFmpeg 免费插帧。' }
  }
  const resolved = resolveVideoToolModel(draft.explicitConfigId, 'interpolate', binding, catalog, { ownerFallback })
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason }
  }
  return {
    ok: true,
    request: {
      operation: 'interpolate',
      engine: 'video_tool',
      target_fps: 60,
      output_mode: outputMode,
      ...(isShotRef ? {} : resultId != null ? { result_id: resultId } : {}),
      ...(resolved.aiConfigId != null ? { ai_config_id: resolved.aiConfigId } : {}),
      ...(resolved.expectedInstanceKey ? { expected_config_instance_key: resolved.expectedInstanceKey } : {}),
    },
  }
}

/** 投影历史视频结果上的后期增强短标签（1080p 超分 / 4K 超分 / 60fps 本地插帧 / 60fps 云端插帧）。 */
export function videoEnhanceHistoryBadge(result: Pick<CanvasResult, 'params'> | null | undefined): string | null {
  const params = result?.params
  if (!params || params.fingerprint_kind !== 'video_enhance') return null
  const op = params.enhance_operation
  const engine = params.enhance_engine
  if (op === 'upscale') {
    const res = params.target_resolution === '4k' ? '4K' : '1080p'
    return `${res} 超分`
  }
  if (op === 'interpolate') {
    const fps = typeof params.target_fps === 'number' ? params.target_fps : 60
    return engine === 'local_ffmpeg' ? `${fps}fps 本地插帧` : `${fps}fps 云端插帧`
  }
  return '画质增强'
}

/** 投影历史视频结果上的增强详情提示（真实输出分辨率与帧率）。 */
export function videoEnhanceResultMeta(result: Pick<CanvasResult, 'params'> | null | undefined): string | null {
  const params = result?.params
  if (!params || params.fingerprint_kind !== 'video_enhance') return null
  const parts: string[] = []
  if (typeof params.output_resolution === 'string' && params.output_resolution) {
    parts.push(params.output_resolution)
  }
  if (typeof params.output_fps === 'number' && Number.isFinite(params.output_fps)) {
    parts.push(`${Math.round(params.output_fps)}fps`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

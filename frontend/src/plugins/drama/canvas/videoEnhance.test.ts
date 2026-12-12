import { describe, expect, it } from 'vitest'
import type { AIConfig } from '../../../api/types'
import { confirmCanvasModel, type CanvasModelBinding, type CanvasModelIds } from './canvasModels'
import type { CanvasResult, CanvasVideoEnhanceCapabilities } from './types'
import {
  buildVideoEnhanceRequest,
  videoEnhanceHistoryBadge,
  videoEnhanceResultMeta,
  type VideoEnhanceDraftState,
} from './videoEnhance'

function makeConfig(overrides: Partial<AIConfig> & Pick<AIConfig, 'id' | 'model_type' | 'model'>): AIConfig {
  return {
    name: overrides.model,
    provider: 'openai_compat',
    base_url: 'https://video-tool.example.test/v1',
    api_key_masked: 'sk-****',
    is_default: false,
    thinking_level: 'off',
    context_window_k: null,
    max_output_k: null,
    instance_key: `inst-${overrides.id}`,
    created_at: '2026-12-12T00:00:00Z',
    updated_at: '2026-12-12T00:00:00Z',
    ...overrides,
  }
}

const CATALOG: AIConfig[] = [
  makeConfig({ id: 20, model_type: 'video', provider: 'kling', model: 'kling-v2-1', is_default: true, instance_key: 'inst-vid-def' }),
  makeConfig({ id: 60, model_type: 'video_tool', provider: 'self_hosted_video', model: 'realesrgan-x4', instance_key: 'inst-vt-up' }),
  makeConfig({ id: 61, model_type: 'video_tool', provider: 'openai_compat', model: 'rife-60fps', instance_key: 'inst-vt-int' }),
]

function makeBinding(
  prefs: CanvasModelIds,
  catalog: AIConfig[] = CATALOG,
  unavailable: CanvasModelBinding['unavailable'] = [],
): CanvasModelBinding {
  return {
    ready: true,
    unavailable,
    configFor: (slot) => (unavailable?.includes(slot) ? undefined : confirmCanvasModel(prefs, slot, catalog)),
    instanceFor: (slot) => {
      const id = confirmCanvasModel(prefs, slot, catalog)
      return catalog.find((c) => c.id === id)?.instance_key
    },
  }
}

const DEFAULT_CAPS: CanvasVideoEnhanceCapabilities = {
  local_ffmpeg_available: true,
  local_ffmpeg_max_duration_seconds: 60,
  max_source_video_mb: 256,
  has_public_media_url: true,
  upscale_tool: {
    available: true,
    provider: 'self_hosted_video',
    input_transport: 'multipart_upload',
    upscale_resolutions: ['1080p', '4k'],
    interpolate_fps: [],
    supports_fidelity: true,
    max_video_seconds: 120,
  },
  interpolate_tool: {
    available: true,
    provider: 'openai_compat',
    input_transport: 'signed_url',
    upscale_resolutions: [],
    interpolate_fps: [60],
    supports_fidelity: false,
    max_video_seconds: 120,
  },
}

const BASE_PREFS: CanvasModelIds = {
  text: null,
  image: null,
  video: 20,
  audio: null,
  lip_sync: null,
  video_upscale: 60,
  video_interpolate: 61,
  instances: {
    video: 'inst-vid-def',
    video_upscale: 'inst-vt-up',
    video_interpolate: 'inst-vt-int',
  },
}

const BASE_DRAFT: VideoEnhanceDraftState = {
  operation: 'upscale',
  engine: 'video_tool',
  targetResolution: '1080p',
  fidelity: 0.72,
  outputMode: 'new_version',
  explicitConfigId: null,
}

describe('buildVideoEnhanceRequest 校验与模型解析', () => {
  it('严格拒绝 AI 超分使用 local_ffmpeg（反伪 AI 缩放红线）', () => {
    const res = buildVideoEnhanceRequest(
      { ...BASE_DRAFT, operation: 'upscale', engine: 'local_ffmpeg' },
      {
        capabilities: DEFAULT_CAPS,
        canUseAI: true,
        isShotRef: false,
        resultId: 12,
        binding: makeBinding(BASE_PREFS),
        catalog: CATALOG,
      },
    )
    expect(res.ok).toBe(false)
    expect(res.reason).toContain('不能使用本地 FFmpeg 缩放冒充超分')
  })

  it('AI 超分独立解析 video_upscale 子槽位，不回退 video 主槽位，分镜引用强制派生新节点', () => {
    const res = buildVideoEnhanceRequest(
      { ...BASE_DRAFT, targetResolution: '4k', fidelity: 1.35 },
      {
        capabilities: DEFAULT_CAPS,
        canUseAI: true,
        isShotRef: false,
        resultId: 15,
        binding: makeBinding(BASE_PREFS),
        catalog: CATALOG,
      },
    )
    expect(res).toEqual({
      ok: true,
      request: {
        operation: 'upscale',
        engine: 'video_tool',
        target_resolution: '4k',
        fidelity: 1,
        output_mode: 'new_version',
        result_id: 15,
        ai_config_id: 60,
        expected_config_instance_key: 'inst-vt-up',
      },
    })

    // 分镜引用节点强制派生 new_node 且不附带 result_id
    const shotRef = buildVideoEnhanceRequest(
      { ...BASE_DRAFT, outputMode: 'new_version' },
      {
        capabilities: DEFAULT_CAPS,
        canUseAI: true,
        isShotRef: true,
        resultId: 99,
        binding: makeBinding(BASE_PREFS),
        catalog: CATALOG,
      },
    )
    expect(shotRef.ok).toBe(true)
    expect(shotRef.request?.output_mode).toBe('new_node')
    expect(shotRef.request?.result_id).toBeUndefined()

    // 没有 video_tool 配置时绝不借用 video 主槽位 20
    const videoOnlyCatalog = CATALOG.filter((c) => c.model_type === 'video')
    const emptyPrefs: CanvasModelIds = { ...BASE_PREFS, video_upscale: null, video_interpolate: null }
    const noTool = buildVideoEnhanceRequest(BASE_DRAFT, {
      capabilities: { ...DEFAULT_CAPS, upscale_tool: { ...DEFAULT_CAPS.upscale_tool, available: false } },
      canUseAI: true,
      isShotRef: false,
      binding: makeBinding(emptyPrefs, videoOnlyCatalog),
      catalog: videoOnlyCatalog,
    })
    expect(noTool.ok).toBe(false)
    expect(noTool.reason).toContain('视频后处理')
  })

  it('无 AI 权限时拦截云端超分与云端插帧，但放行本地 FFmpeg 免费 60fps 插帧', () => {
    const emptyPrefs: CanvasModelIds = { text: null, image: null, video: null, audio: null, lip_sync: null }
    const upscaleBlocked = buildVideoEnhanceRequest(BASE_DRAFT, {
      capabilities: DEFAULT_CAPS,
      canUseAI: false,
      isShotRef: false,
      binding: makeBinding(emptyPrefs, []),
      catalog: [],
    })
    expect(upscaleBlocked.ok).toBe(false)
    expect(upscaleBlocked.reason).toContain('AI')

    const cloudInterpBlocked = buildVideoEnhanceRequest(
      { ...BASE_DRAFT, operation: 'interpolate', engine: 'video_tool' },
      {
        capabilities: DEFAULT_CAPS,
        canUseAI: false,
        isShotRef: false,
        binding: makeBinding(emptyPrefs, []),
        catalog: [],
      },
    )
    expect(cloudInterpBlocked.ok).toBe(false)
    expect(cloudInterpBlocked.reason).toContain('本地 FFmpeg')

    // 零 AI 配置 + 无 AI 权限：本地 FFmpeg 60fps 插帧可正常提交
    const localOk = buildVideoEnhanceRequest(
      { ...BASE_DRAFT, operation: 'interpolate', engine: 'local_ffmpeg', outputMode: 'new_node' },
      {
        capabilities: DEFAULT_CAPS,
        canUseAI: false,
        isShotRef: false,
        resultId: 21,
        binding: makeBinding(emptyPrefs, []),
        catalog: [],
      },
    )
    expect(localOk).toEqual({
      ok: true,
      request: {
        operation: 'interpolate',
        engine: 'local_ffmpeg',
        target_fps: 60,
        output_mode: 'new_node',
        result_id: 21,
      },
    })

    // 部署环境无 FFmpeg 时阻断本地插帧
    const noFfmpeg = buildVideoEnhanceRequest(
      { ...BASE_DRAFT, operation: 'interpolate', engine: 'local_ffmpeg' },
      {
        capabilities: { ...DEFAULT_CAPS, local_ffmpeg_available: false },
        canUseAI: false,
        isShotRef: false,
        binding: makeBinding(emptyPrefs, []),
        catalog: [],
      },
    )
    expect(noFfmpeg.ok).toBe(false)
    expect(noFfmpeg.reason).toContain('FFmpeg')
  })

  it('协作者授权 ownerFallback 且本人无 video_tool 时留空交由服务端回退作者模型', () => {
    const emptyPrefs: CanvasModelIds = { text: null, image: null, video: null, audio: null, lip_sync: null }
    const ownerCaps: CanvasVideoEnhanceCapabilities = {
      ...DEFAULT_CAPS,
      upscale_tool: { ...DEFAULT_CAPS.upscale_tool, available: true },
    }
    const res = buildVideoEnhanceRequest(BASE_DRAFT, {
      capabilities: ownerCaps,
      canUseAI: true,
      isShotRef: false,
      binding: makeBinding(emptyPrefs, []),
      catalog: [],
      ownerFallback: true,
    })
    expect(res).toEqual({
      ok: true,
      request: {
        operation: 'upscale',
        engine: 'video_tool',
        target_resolution: '1080p',
        fidelity: 0.72,
        output_mode: 'new_version',
      },
    })
  })
})

describe('videoEnhanceHistoryBadge 与 videoEnhanceResultMeta', () => {
  const result = (params: Record<string, unknown>): Pick<CanvasResult, 'params'> => ({ params })

  it('按操作与引擎投影短标签及真实输出规格', () => {
    expect(videoEnhanceHistoryBadge(result({ fingerprint_kind: 'video_enhance', enhance_operation: 'upscale', target_resolution: '1080p' })))
      .toBe('1080p 超分')
    expect(videoEnhanceHistoryBadge(result({ fingerprint_kind: 'video_enhance', enhance_operation: 'upscale', target_resolution: '4k' })))
      .toBe('4K 超分')
    expect(videoEnhanceHistoryBadge(result({ fingerprint_kind: 'video_enhance', enhance_operation: 'interpolate', enhance_engine: 'local_ffmpeg', target_fps: 60 })))
      .toBe('60fps 本地插帧')
    expect(videoEnhanceHistoryBadge(result({ fingerprint_kind: 'video_enhance', enhance_operation: 'interpolate', enhance_engine: 'video_tool', target_fps: 60 })))
      .toBe('60fps 云端插帧')
    expect(videoEnhanceHistoryBadge(result({ fingerprint_kind: 'lip_sync' }))).toBeNull()
    expect(videoEnhanceHistoryBadge(null)).toBeNull()

    expect(videoEnhanceResultMeta(result({ fingerprint_kind: 'video_enhance', output_resolution: '1920x1080', output_fps: 59.94 })))
      .toBe('1920x1080 · 60fps')
    expect(videoEnhanceResultMeta(result({ fingerprint_kind: 'video_enhance', output_resolution: '3840x2160' })))
      .toBe('3840x2160')
    expect(videoEnhanceResultMeta(result({ fingerprint_kind: 'video_enhance' }))).toBeNull()
    expect(videoEnhanceResultMeta(result({ fingerprint_kind: 'video' }))).toBeNull()
  })
})

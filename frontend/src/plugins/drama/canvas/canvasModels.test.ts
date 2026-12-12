import { describe, expect, it } from 'vitest'
import type { AIConfig } from '../../../api/types'
import {
  CANVAS_MODEL_SLOTS,
  CANVAS_MODEL_TYPES,
  confirmCanvasModel,
  imageToolSlotFor,
  previewImageToolConfig,
  previewVideoToolConfig,
  resolveCanvasTaskModel,
  resolveConfirmedCanvasModelId,
  resolveImageToolModel,
  resolveVideoToolModel,
  slotModelType,
  videoToolSlotFor,
  type CanvasModelBinding,
  type CanvasModelIds,
} from './canvasModels'

function makeConfig(overrides: Partial<AIConfig> & Pick<AIConfig, 'id' | 'model_type' | 'model'>): AIConfig {
  return {
    name: overrides.model,
    provider: 'openai_compat',
    base_url: 'https://example.test/v1',
    api_key_masked: 'sk-****',
    is_default: false,
    thinking_level: 'off',
    context_window_k: null,
    max_output_k: null,
    instance_key: `inst-${overrides.id}`,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

const CATALOG: AIConfig[] = [
  makeConfig({ id: 1, model_type: 'text', model: 'gpt-4o-mini', is_default: true, instance_key: 'inst-txt-def' }),
  makeConfig({ id: 2, model_type: 'text', model: 'gpt-4o-pro', instance_key: 'inst-txt-alt' }),
  makeConfig({ id: 10, model_type: 'image', model: 'dall-e-3', is_default: true, instance_key: 'inst-img-def' }),
  makeConfig({ id: 11, model_type: 'image', provider: 'gemini', model: 'gemini-2.5-flash-image', instance_key: 'inst-img-alt' }),
  makeConfig({ id: 20, model_type: 'video', model: 'seedance-1', is_default: true, instance_key: 'inst-vid-def' }),
  makeConfig({ id: 21, model_type: 'video', model: 'seedance-2', instance_key: 'inst-vid-alt' }),
  makeConfig({ id: 30, model_type: 'audio', model: 'tts-1', is_default: true, instance_key: 'inst-aud-def' }),
  makeConfig({ id: 31, model_type: 'audio', model: 'tts-1-hd', instance_key: 'inst-aud-alt' }),
  makeConfig({ id: 40, model_type: 'lip_sync', provider: 'kling', model: 'kling-lip-sync', is_default: true, instance_key: 'inst-ls-def' }),
  makeConfig({ id: 41, model_type: 'lip_sync', provider: 'sync', model: 'lipsync-2', instance_key: 'inst-ls-alt' }),
]

describe('canvasModels 纯函数契约', () => {
  it('画布支持文本、图片、视频、音频、对口型五类模型（不含向量模型）', () => {
    expect(CANVAS_MODEL_TYPES).toEqual(['text', 'image', 'video', 'audio', 'lip_sync'])
  })

  it('confirmCanvasModel 校验模型类型与 instance_key，防数值 ID 复用误扣费', () => {
    const prefs: CanvasModelIds = {
      text: 2,
      image: 11,
      video: 21,
      audio: null,
      lip_sync: 41,
      instances: { text: 'inst-txt-alt', image: 'old-instance', video: 'inst-vid-alt', audio: null, lip_sync: 'inst-ls-alt' },
    }
    expect(confirmCanvasModel(prefs, 'text', CATALOG)).toBe(2)
    expect(confirmCanvasModel(prefs, 'video', CATALOG)).toBe(21)
    expect(confirmCanvasModel(prefs, 'audio', CATALOG)).toBeNull()
    expect(confirmCanvasModel(prefs, 'lip_sync', CATALOG)).toBe(41)
    expect(confirmCanvasModel(prefs, 'image', CATALOG)).toBeUndefined()
    expect(confirmCanvasModel({ ...prefs, text: 11, instances: { text: 'inst-img-alt' } }, 'text', CATALOG)).toBeUndefined()
    expect(resolveConfirmedCanvasModelId(prefs, 'text', CATALOG)).toBe(2)
    expect(resolveConfirmedCanvasModelId(prefs, 'image', CATALOG)).toBeNull()
  })

  it('resolveCanvasTaskModel 严格执行 节点单独指定 > 画布顶部模型 > 账号默认模型', () => {
    const prefs: CanvasModelIds = {
      text: 2,
      image: 11,
      video: null,
      audio: 31,
      lip_sync: 41,
      instances: { text: 'inst-txt-alt', image: 'inst-img-alt', video: null, audio: 'inst-aud-alt', lip_sync: 'inst-ls-alt' },
    }
    const binding: CanvasModelBinding = {
      ready: true,
      unavailable: [],
      configFor: (type) => confirmCanvasModel(prefs, type, CATALOG),
      instanceFor: (type) => {
        const id = confirmCanvasModel(prefs, type, CATALOG)
        const cfg = CATALOG.find((c) => c.id === id || (id === null && c.model_type === type && c.is_default))
        return cfg?.instance_key
      },
    }

    // 1. 节点显式指定优先于画布顶部
    expect(resolveCanvasTaskModel('image', 10, binding, CATALOG)).toEqual({
      ok: true,
      source: 'node',
      aiConfigId: 10,
      expectedInstanceKey: 'inst-img-def',
    })

    // 2. 节点未指定时跟随画布顶部
    expect(resolveCanvasTaskModel('image', undefined, binding, CATALOG)).toEqual({
      ok: true,
      source: 'canvas',
      aiConfigId: 11,
      expectedInstanceKey: 'inst-img-alt',
    })
    expect(resolveCanvasTaskModel('audio', null, binding, CATALOG)).toEqual({
      ok: true,
      source: 'canvas',
      aiConfigId: 31,
      expectedInstanceKey: 'inst-aud-alt',
    })

    // 3. 画布顶部留空时回退默认模型
    expect(resolveCanvasTaskModel('video', undefined, binding, CATALOG)).toEqual({
      ok: true,
      source: 'default',
      aiConfigId: null,
      expectedInstanceKey: 'inst-vid-def',
    })
  })

  it('画布偏好未就绪或配置失配时阻止静默回退默认，但节点独立绑定不受阻塞', () => {
    const savingBinding: CanvasModelBinding = {
      ready: false,
      saving: true,
      unavailable: [],
      configFor: () => undefined,
    }
    const blocked = resolveCanvasTaskModel('text', undefined, savingBinding, CATALOG)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toContain('保存')

    // 单节点绑定直接生效，不受画布保存阻塞
    expect(resolveCanvasTaskModel('text', 2, savingBinding, CATALOG)).toEqual({
      ok: true,
      source: 'node',
      aiConfigId: 2,
      expectedInstanceKey: 'inst-txt-alt',
    })

    const mismatchBinding: CanvasModelBinding = {
      ready: true,
      unavailable: ['image'],
      configFor: (type) => (type === 'image' ? undefined : null),
    }
    const mismatchRes = resolveCanvasTaskModel('image', null, mismatchBinding, CATALOG)
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) expect(mismatchRes.reason).toContain('清除')
  })

  it('音频模式子槽位（audio_bgm / audio_sfx）按 节点覆盖 > 子槽位 > 音频主槽位 > 默认 解析且失配时拦截', () => {
    expect(CANVAS_MODEL_SLOTS).toEqual([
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
    ])
    expect(slotModelType('audio_bgm')).toBe('audio')
    expect(slotModelType('audio_sfx')).toBe('audio')

    const audioCatalog: AIConfig[] = [
      ...CATALOG,
      makeConfig({ id: 32, model_type: 'audio', provider: 'elevenlabs', model: 'music_v1', instance_key: 'inst-bgm' }),
      makeConfig({ id: 33, model_type: 'audio', provider: 'openai_compat', model: 'sfx-v1', instance_key: 'inst-sfx' }),
    ]
    const prefs: CanvasModelIds = {
      text: null,
      image: null,
      video: null,
      audio: 31,
      audio_bgm: 32,
      audio_sfx: null,
      lip_sync: null,
      instances: { audio: 'inst-aud-alt', audio_bgm: 'inst-bgm', audio_sfx: null },
    }
    const binding: CanvasModelBinding = {
      ready: true,
      unavailable: [],
      configFor: (slot) => confirmCanvasModel(prefs, slot, audioCatalog),
      instanceFor: (slot) => {
        const id = confirmCanvasModel(prefs, slot, audioCatalog)
        const expectedType = slotModelType(slot)
        const cfg = audioCatalog.find((c) => c.id === id || (id === null && c.model_type === expectedType && c.is_default))
        return cfg?.instance_key
      },
    }

    // BGM 命中 audio_bgm 子槽位
    expect(resolveCanvasTaskModel('audio', null, binding, audioCatalog, 'bgm')).toEqual({
      ok: true,
      source: 'canvas',
      aiConfigId: 32,
      expectedInstanceKey: 'inst-bgm',
    })
    expect(resolveConfirmedCanvasModelId(prefs, 'audio', audioCatalog, 'bgm')).toBe(32)

    // SFX 未设置子槽位，自动回退 audio 主槽位
    expect(resolveCanvasTaskModel('audio', null, binding, audioCatalog, 'sfx')).toEqual({
      ok: true,
      source: 'canvas',
      aiConfigId: 31,
      expectedInstanceKey: 'inst-aud-alt',
    })
    expect(resolveConfirmedCanvasModelId(prefs, 'audio', audioCatalog, 'sfx')).toBe(31)

    // 节点级覆盖优先于子槽位
    expect(resolveCanvasTaskModel('audio', 33, binding, audioCatalog, 'bgm')).toEqual({
      ok: true,
      source: 'node',
      aiConfigId: 33,
      expectedInstanceKey: 'inst-sfx',
    })

    // 子槽位失配时 fail-closed 拦截，不静默回退主槽位
    const badBgmBinding: CanvasModelBinding = {
      ready: true,
      unavailable: ['audio_bgm'],
      configFor: (slot) => (slot === 'audio_bgm' ? undefined : 31),
    }
    const blocked = resolveCanvasTaskModel('audio', null, badBgmBinding, audioCatalog, 'bgm')
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toContain('配乐模型')
  })
})

describe('图像工坊专有引擎（image_tool 子槽位）', () => {
  const TOOL_CATALOG: AIConfig[] = [
    ...CATALOG,
    makeConfig({ id: 50, model_type: 'image_tool', provider: 'stability', model: 'fast', instance_key: 'inst-tool-st' }),
    makeConfig({ id: 51, model_type: 'image_tool', provider: 'self_hosted_image', model: 'birefnet', instance_key: 'inst-tool-self' }),
  ]

  function bindingFor(prefs: CanvasModelIds, catalog: AIConfig[], unavailable: CanvasModelBinding['unavailable'] = []): CanvasModelBinding {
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

  it('抠图 / 超分子槽位要求 image_tool 类型，且不作为画布主槽位', () => {
    expect(slotModelType('image_remove_bg')).toBe('image_tool')
    expect(slotModelType('image_upscale')).toBe('image_tool')
    expect(imageToolSlotFor('remove_bg')).toBe('image_remove_bg')
    expect(imageToolSlotFor('upscale')).toBe('image_upscale')
    expect(CANVAS_MODEL_TYPES).not.toContain('image_tool' as never)
    const prefs: CanvasModelIds = {
      text: null, image: 10, video: null, audio: null, lip_sync: null,
      image_remove_bg: 51, image_upscale: 10,
      instances: { image: 'inst-img-def', image_remove_bg: 'inst-tool-self', image_upscale: 'inst-img-def' },
    }
    expect(confirmCanvasModel(prefs, 'image_remove_bg', TOOL_CATALOG)).toBe(51)
    // 图片配置误存进超分子槽位：类型不符视为失配
    expect(confirmCanvasModel(prefs, 'image_upscale', TOOL_CATALOG)).toBeUndefined()
    // 旧后端不返回子槽位键：视为未指定
    expect(confirmCanvasModel({ text: null, image: null, video: null, audio: null, lip_sync: null }, 'image_upscale', TOOL_CATALOG)).toBeNull()
  })

  it('解析优先级：显式选择 > 对应子槽位 > 默认图像后处理模型，且不回退图片主槽位', () => {
    const prefs: CanvasModelIds = {
      text: null, image: 11, video: null, audio: null, lip_sync: null,
      image_remove_bg: 51, image_upscale: null,
      instances: { image: 'inst-img-alt', image_remove_bg: 'inst-tool-self', image_upscale: null },
    }
    const binding = bindingFor(prefs, TOOL_CATALOG)
    expect(resolveImageToolModel(50, 'remove_bg', binding, TOOL_CATALOG)).toEqual({
      ok: true, source: 'node', aiConfigId: 50, expectedInstanceKey: 'inst-tool-st',
    })
    expect(resolveImageToolModel(null, 'remove_bg', binding, TOOL_CATALOG)).toEqual({
      ok: true, source: 'canvas', aiConfigId: 51, expectedInstanceKey: 'inst-tool-self',
    })
    // 超分子槽位为空、无默认 image_tool：拒绝而不是借用图片主槽位 11
    const noDefault = resolveImageToolModel(null, 'upscale', binding, TOOL_CATALOG)
    expect(noDefault.ok).toBe(false)
    if (!noDefault.ok) expect(noDefault.reason).toContain('请先选择图像后处理模型')

    const withDefault = TOOL_CATALOG.map((c) => (c.id === 50 ? { ...c, is_default: true } : c))
    expect(resolveImageToolModel(null, 'upscale', bindingFor(prefs, withDefault), withDefault)).toEqual({
      ok: true, source: 'default', aiConfigId: 50, expectedInstanceKey: 'inst-tool-st',
    })
  })

  it('显式选择图片配置或已删除配置被拒绝；子槽位失配或未就绪时 fail-closed', () => {
    const prefs: CanvasModelIds = {
      text: null, image: null, video: null, audio: null, lip_sync: null, image_remove_bg: 51, image_upscale: null,
    }
    const binding = bindingFor(prefs, TOOL_CATALOG)
    const wrongType = resolveImageToolModel(10, 'upscale', binding, TOOL_CATALOG)
    expect(wrongType.ok).toBe(false)
    if (!wrongType.ok) expect(wrongType.reason).toContain('不是图像后处理模型')
    expect(resolveImageToolModel(999, 'upscale', binding, TOOL_CATALOG).ok).toBe(false)

    const mismatch = resolveImageToolModel(null, 'remove_bg', bindingFor(prefs, TOOL_CATALOG, ['image_remove_bg']), TOOL_CATALOG)
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.reason).toContain('抠图模型')

    const loading: CanvasModelBinding = { ready: false, saving: true, unavailable: [], configFor: () => undefined }
    const blocked = resolveImageToolModel(null, 'upscale', loading, TOOL_CATALOG)
    expect(blocked.ok).toBe(false)
    // 显式选择不受画布偏好加载状态阻塞
    expect(resolveImageToolModel(51, 'upscale', loading, TOOL_CATALOG).ok).toBe(true)
  })

  it('协作者未配置本人模型且作品授权回退作者模型：留空交由服务端解析作者授权默认 image_tool', () => {
    const prefs: CanvasModelIds = {
      text: null, image: null, video: null, audio: null, lip_sync: null, image_remove_bg: null, image_upscale: null,
    }
    const binding = bindingFor(prefs, CATALOG)
    // 本人无任何 image_tool 配置：ownerFallback 时返回 null，由服务端受理时选作者授权默认模型
    expect(resolveImageToolModel(null, 'remove_bg', binding, CATALOG, { ownerFallback: true })).toEqual({
      ok: true, source: 'default', aiConfigId: null,
    })
    // 未授权回退：仍要求先选择，不借用图片主槽位
    const denied = resolveImageToolModel(null, 'upscale', binding, CATALOG)
    expect(denied.ok).toBe(false)
    // 本人已有配置（即便无默认）：不回退作者模型，保持显式选择
    const own = resolveImageToolModel(null, 'upscale', bindingFor(prefs, TOOL_CATALOG), TOOL_CATALOG, { ownerFallback: true })
    expect(own.ok).toBe(false)
    // 子槽位失配仍 fail-closed，不因作者授权而放行
    const mismatch = resolveImageToolModel(null, 'upscale', bindingFor(prefs, CATALOG, ['image_upscale']), CATALOG, {
      ownerFallback: true,
    })
    expect(mismatch.ok).toBe(false)
  })

  it('previewImageToolConfig 只在 image_tool 配置中取值', () => {
    const tools = TOOL_CATALOG.filter((c) => c.model_type === 'image_tool')
    expect(previewImageToolConfig(null, 51, tools)?.id).toBe(51)
    expect(previewImageToolConfig(50, 51, tools)?.id).toBe(50)
    expect(previewImageToolConfig(null, null, tools)).toBeNull()
    expect(previewImageToolConfig(null, null, tools.map((c) => ({ ...c, is_default: c.id === 51 })))?.id).toBe(51)
    expect(previewImageToolConfig(10, null, tools)).toBeNull()
  })
})

describe('视频后期增强专有引擎（video_tool 子槽位）', () => {
  const VIDEO_TOOL_CATALOG: AIConfig[] = [
    ...CATALOG,
    makeConfig({ id: 60, model_type: 'video_tool', provider: 'self_hosted_video', model: 'realesrgan-x4', instance_key: 'inst-vtool-up' }),
    makeConfig({ id: 61, model_type: 'video_tool', provider: 'openai_compat', model: 'rife-60fps', instance_key: 'inst-vtool-int' }),
  ]

  function bindingFor(prefs: CanvasModelIds, catalog: AIConfig[], unavailable: CanvasModelBinding['unavailable'] = []): CanvasModelBinding {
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

  it('视频超分 / 插帧子槽位要求 video_tool 类型，且不作为画布主槽位', () => {
    expect(slotModelType('video_upscale')).toBe('video_tool')
    expect(slotModelType('video_interpolate')).toBe('video_tool')
    expect(videoToolSlotFor('upscale')).toBe('video_upscale')
    expect(videoToolSlotFor('interpolate')).toBe('video_interpolate')
    expect(CANVAS_MODEL_TYPES).not.toContain('video_tool' as never)
    const prefs: CanvasModelIds = {
      text: null, image: null, video: 20, audio: null, lip_sync: null,
      video_upscale: 60, video_interpolate: 20,
      instances: { video: 'inst-vid-def', video_upscale: 'inst-vtool-up', video_interpolate: 'inst-vid-def' },
    }
    expect(confirmCanvasModel(prefs, 'video_upscale', VIDEO_TOOL_CATALOG)).toBe(60)
    // 视频生成配置误存进插帧子槽位：类型不符视为失配
    expect(confirmCanvasModel(prefs, 'video_interpolate', VIDEO_TOOL_CATALOG)).toBeUndefined()
  })

  it('解析优先级：显式选择 > 对应子槽位 > 默认 video_tool，不回退 video 主槽位且支持协作者 ownerFallback', () => {
    const prefs: CanvasModelIds = {
      text: null, image: null, video: 21, audio: null, lip_sync: null,
      video_upscale: 60, video_interpolate: null,
      instances: { video: 'inst-vid-alt', video_upscale: 'inst-vtool-up', video_interpolate: null },
    }
    const binding = bindingFor(prefs, VIDEO_TOOL_CATALOG)
    expect(resolveVideoToolModel(61, 'upscale', binding, VIDEO_TOOL_CATALOG)).toEqual({
      ok: true, source: 'node', aiConfigId: 61, expectedInstanceKey: 'inst-vtool-int',
    })
    expect(resolveVideoToolModel(null, 'upscale', binding, VIDEO_TOOL_CATALOG)).toEqual({
      ok: true, source: 'canvas', aiConfigId: 60, expectedInstanceKey: 'inst-vtool-up',
    })
    // 插帧子槽位为空、无默认 video_tool：拒绝而不是借用视频主槽位 21
    const noDefault = resolveVideoToolModel(null, 'interpolate', binding, VIDEO_TOOL_CATALOG)
    expect(noDefault.ok).toBe(false)

    // 显式选择 video 配置被拒绝；失配 fail-closed
    expect(resolveVideoToolModel(20, 'upscale', binding, VIDEO_TOOL_CATALOG).ok).toBe(false)
    expect(resolveVideoToolModel(null, 'upscale', bindingFor(prefs, VIDEO_TOOL_CATALOG, ['video_upscale']), VIDEO_TOOL_CATALOG).ok).toBe(false)

    // 协作者无本人 video_tool 且授权回退作者模型：留空由服务端解析
    const emptyPrefs: CanvasModelIds = { text: null, image: null, video: null, audio: null, lip_sync: null }
    expect(resolveVideoToolModel(null, 'upscale', bindingFor(emptyPrefs, CATALOG), CATALOG, { ownerFallback: true })).toEqual({
      ok: true, source: 'default', aiConfigId: null,
    })

    // previewVideoToolConfig 只在 video_tool 配置中取值
    const tools = VIDEO_TOOL_CATALOG.filter((c) => c.model_type === 'video_tool')
    expect(previewVideoToolConfig(null, 60, tools)?.id).toBe(60)
    expect(previewVideoToolConfig(61, 60, tools)?.id).toBe(61)
    expect(previewVideoToolConfig(20, null, tools)).toBeNull()
  })
})

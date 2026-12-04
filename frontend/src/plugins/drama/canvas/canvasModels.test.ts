import { describe, expect, it } from 'vitest'
import type { AIConfig } from '../../../api/types'
import {
  CANVAS_MODEL_SLOTS,
  CANVAS_MODEL_TYPES,
  confirmCanvasModel,
  resolveCanvasTaskModel,
  resolveConfirmedCanvasModelId,
  slotModelType,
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
    expect(CANVAS_MODEL_SLOTS).toEqual(['text', 'image', 'video', 'audio', 'audio_bgm', 'audio_sfx', 'lip_sync'])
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

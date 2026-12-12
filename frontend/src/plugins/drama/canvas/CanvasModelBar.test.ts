import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import type { AIConfig } from '../../../api/types'
import CanvasModelBar from './CanvasModelBar'
import type { CanvasModelSettingsState } from './useCanvasModelSettings'

vi.mock('../../../hooks/useAIModelSource', () => ({
  useAIModelSource: () => 'actor',
}))

function makeConfig(id: number, modelType: AIConfig['model_type'], name: string, model: string, isDefault = false): AIConfig {
  return {
    id,
    name,
    provider: 'openai_compat',
    model_type: modelType,
    base_url: 'https://example.test/v1',
    model,
    api_key_masked: 'sk-****',
    is_default: isDefault,
    thinking_level: 'off',
    context_window_k: null,
    max_output_k: null,
    instance_key: `inst-${id}`,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  }
}

const CONFIGS: AIConfig[] = [
  makeConfig(1, 'text', '主力文本', 'gpt-4o', true),
  makeConfig(2, 'image', '主力生图', 'gemini-2.5-flash-image', true),
  makeConfig(3, 'video', '主力视频', 'seedance-1', true),
  makeConfig(4, 'audio', '主力配音', 'tts-1-hd', true),
  makeConfig(5, 'lip_sync', '主力对口型', 'kling-lip-sync', true),
  makeConfig(6, 'image_tool', '专业抠图', 'birefnet-portrait', true),
  makeConfig(7, 'video_tool', '专业视频超分', 'realesrgan-x4', true),
]

function renderBar(settings: CanvasModelSettingsState) {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(CanvasModelBar, { settings, aiConfigs: CONFIGS }),
    ),
  )
}

it('画布顶部展示文本、图片、视频、音频与对口型五类模型选择器及保存态与配置入口', () => {
  const html = renderBar({
    values: { text: 1, image: 2, video: 3, audio: 4, lip_sync: 5 },
    ready: false,
    saving: true,
    unavailable: [],
    error: '',
    reload: vi.fn(),
    change: vi.fn(),
    binding: { ready: false, saving: true, unavailable: [], configFor: () => undefined, reload: vi.fn() },
  })
  for (const [type, label] of [
    ['text', '文本模型'],
    ['image', '图片模型'],
    ['video', '视频模型'],
    ['audio', '音频 / 配音'],
    ['lip_sync', '对口型'],
  ]) {
    expect(html).toContain(`data-model-type="${type}"`)
    expect(html).toContain(`for="drama-canvas-model-${type}"`)
    expect(html).toContain(label)
  }
  expect(html).not.toContain('向量模型')
  expect(html).toContain('配乐/音效')
  // 图片槽位旁的抠图 / 超分细分入口；image_tool 不作为独立主槽位
  expect(html).toContain('抠图/超分')
  expect(html).toContain('data-subslot-trigger="image_tool"')
  expect(html).toContain('aria-label="scissor"')
  expect(html).not.toContain('data-model-type="image_tool"')
  expect(html).not.toContain('图像后处理')
  // 视频槽位旁的超分 / 插帧细分入口；video_tool 不作为独立主槽位
  expect(html).toContain('超分/插帧')
  expect(html).toContain('data-subslot-trigger="video_tool"')
  expect(html).not.toContain('data-model-type="video_tool"')
  expect(html).not.toContain('视频后处理')
  expect(html).toContain('保存中')
  expect(html).toContain('/settings/ai')
  expect(html).toContain('模型配置')
})

it('偏好失配槽位展示配置待确认并给出重读与清除操作，同时保留其余槽位', () => {
  const html = renderBar({
    values: { text: 1, image: 99, video: null, audio: 4, lip_sync: null },
    ready: true,
    saving: false,
    unavailable: ['image'],
    error: '画布模型选择未确认',
    reload: vi.fn(),
    change: vi.fn(),
    binding: { ready: true, unavailable: ['image'], configFor: () => undefined, reload: vi.fn() },
  })
  expect(html).toContain('配置待确认')
  expect(html).toContain('重读')
  expect(html).toContain('清除')
  expect(html).toContain('画布模型选择未确认')
  expect(html).toContain('重新读取')
})

it('抠图/超分子槽位失配时在图片槽位旁给出待确认提示，主槽位不受影响', () => {
  const html = renderBar({
    values: { text: 1, image: 2, video: null, audio: 4, lip_sync: null, image_remove_bg: 99, image_upscale: null },
    ready: true,
    saving: false,
    unavailable: ['image_remove_bg'],
    error: '',
    reload: vi.fn(),
    change: vi.fn(),
    binding: { ready: true, unavailable: ['image_remove_bg'], configFor: () => undefined, reload: vi.fn() },
  })
  expect(html).toContain('data-subslot-trigger="image_tool"')
  expect(html).toContain('aria-label="配置专有抠图与超分模型"')
  // 失配时触发按钮改用警示图标，主槽位仍是正常选择器
  expect(html).toContain('aria-label="exclamation-circle"')
  expect(html).not.toContain('aria-label="scissor"')
  expect(html).not.toContain('配置待确认')
})

it('视频超分/插帧子槽位失配时在视频槽位旁给出警示，主槽位不受影响', () => {
  const html = renderBar({
    values: { text: 1, image: 2, video: 3, audio: 4, lip_sync: null, video_upscale: 99, video_interpolate: null },
    ready: true,
    saving: false,
    unavailable: ['video_upscale'],
    error: '',
    reload: vi.fn(),
    change: vi.fn(),
    binding: { ready: true, unavailable: ['video_upscale'], configFor: () => undefined, reload: vi.fn() },
  })
  expect(html).toContain('data-subslot-trigger="video_tool"')
  expect(html).toContain('aria-label="配置视频超分与插帧模型"')
  expect(html).toContain('aria-label="exclamation-circle"')
  expect(html).not.toContain('配置待确认')
})

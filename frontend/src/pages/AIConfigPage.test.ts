import { App, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AIConfig } from '../api/types'

const state = vi.hoisted(() => ({
  loading: false,
  configs: [] as AIConfig[],
  usageKey: 'user:1' as string | null,
}))

vi.mock('../stores/aiConfigs', () => ({
  useAIConfigStore: () => ({
    configs: state.configs,
    loading: state.loading,
    load: vi.fn(async () => {}),
  }),
}))

vi.mock('../components/aiUsage/useAiUsageRequest', () => ({
  useAiUsageSession: () => (state.usageKey ? { key: state.usageKey, userId: 1 } : null),
}))

const { default: AIConfigPage } = await import('./AIConfigPage')

function makeConfig(overrides: Partial<AIConfig>): AIConfig {
  return {
    id: 1,
    instance_key: '11111111-1111-4111-8111-111111111111',
    name: '配置',
    provider: 'openai_compat',
    base_url: 'https://api.example.com/v1',
    model: 'gpt-test',
    model_type: 'text',
    api_key_masked: 'sk-***1234',
    is_default: false,
    thinking_level: 'off',
    context_window_k: null,
    max_output_k: null,
    created_at: '2026-11-30T10:00:00Z',
    updated_at: '2026-11-30T10:00:00Z',
    ...overrides,
  }
}

const renderPage = () => renderToString(
  createElement(
    MemoryRouter,
    null,
    createElement(ConfigProvider, { locale: zhCN }, createElement(App, null, createElement(AIConfigPage))),
  ),
).replaceAll('<!-- -->', '')

const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/\s/g, '')
const rowHtml = (html: string, id: number) => {
  const match = html.match(new RegExp(`<tr\\b[^>]*data-row-key="${id}"[^>]*>[\\s\\S]*?<\\/tr>`))
  expect(match, `模型配置行 #${id}`).not.toBeNull()
  return match![0]
}
const buttonNames = (html: string) => [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)]
  .map((match) => text(match[1]))

afterEach(() => {
  state.loading = false
  state.configs = []
  state.usageKey = 'user:1'
})

describe('模型配置页表格操作与复制入口', () => {
  it('为各类模型配置渲染复制按钮，保持现有默认与视频/音频操作规则', () => {
    state.configs = [
      makeConfig({ id: 1, name: '文本默认', model_type: 'text', is_default: true }),
      makeConfig({ id: 2, name: '视频模型', model_type: 'video', provider: 'volcengine', is_default: false }),
      makeConfig({ id: 3, name: '配音模型', model_type: 'audio', provider: 'minimax', is_default: false }),
      makeConfig({ id: 4, name: 'ElevenLabs 音乐', model_type: 'audio', provider: 'elevenlabs', model: 'music_v1', is_default: false }),
    ]
    const html = renderPage()
    expect(text(html)).toContain('模型配置')
    expect(text(html)).toContain('新增配置')
    expect(text(html)).toContain('ElevenLabs')

    expect(buttonNames(rowHtml(html, 1))).toEqual(['测试', '编辑', '复制', '设置单价', '删除'])
    expect(buttonNames(rowHtml(html, 2))).toEqual(['测试生成', '编辑', '复制', '设置单价', '设为默认', '删除'])
    expect(buttonNames(rowHtml(html, 3))).toEqual(['测试', '编辑', '复制', '设置单价', '设为默认', '删除'])
    expect(buttonNames(rowHtml(html, 4))).toEqual(['测试', '编辑', '复制', '设置单价', '设为默认', '删除'])
  })
})

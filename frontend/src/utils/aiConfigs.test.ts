import { describe, expect, it } from 'vitest'
import { modelTypesFor, providersFor } from '../api/aiConfigs'
import type { AIConfig } from '../api/types'
import {
  AI_CONFIG_COPY_SUFFIX,
  AI_CONFIG_DECRYPT_FAILED_MASK,
  AI_CONFIG_NAME_MAX,
  allowsEmptyApiKey,
  apiKeyHint,
  apiKeyPlaceholder,
  buildCreateConfigPayload,
  canReuseCopiedApiKey,
  copyConfigName,
  copyFormValues,
  defaultCreateFormValues,
  editFormValues,
  isApiKeyRequired,
  modalKeyConfigId,
  modalTitle,
} from './aiConfigs'

function makeConfig(overrides: Partial<AIConfig> = {}): AIConfig {
  return {
    id: 7,
    instance_key: '11111111-1111-4111-8111-111111111111',
    name: 'DeepSeek 主力',
    provider: 'openai_compat',
    base_url: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    model_type: 'text',
    api_key_masked: 'sk-***1234',
    is_default: true,
    thinking_level: 'medium',
    context_window_k: 128,
    max_output_k: 16,
    created_at: '2026-11-30T10:00:00Z',
    updated_at: '2026-11-30T10:00:00Z',
    ...overrides,
  }
}

describe('模型配置复制纯逻辑', () => {
  it('copyConfigName 拼接副本后缀并尊重 100 字符上限与多字节边界', () => {
    expect(copyConfigName('  主力模型  ')).toBe(`主力模型${AI_CONFIG_COPY_SUFFIX}`)

    const longName = '甲'.repeat(AI_CONFIG_NAME_MAX)
    const copied = copyConfigName(longName)
    expect(copied.endsWith(AI_CONFIG_COPY_SUFFIX)).toBe(true)
    expect(copied.length).toBe(AI_CONFIG_NAME_MAX)
    expect(Array.from(copied).length).toBe(AI_CONFIG_NAME_MAX)

    // 边界处含 2 字节 UTF-16 代理对时不会劈开字符
    const emojiName = 'a'.repeat(95) + '🚀' + 'b'.repeat(10)
    const emojiCopied = copyConfigName(emojiName)
    expect(emojiCopied.length).toBeLessThanOrEqual(AI_CONFIG_NAME_MAX)
    expect(emojiCopied).toBe(`${'a'.repeat(95)}${AI_CONFIG_COPY_SUFFIX}`)
  })

  it('copyFormValues 预填源配置字段、清空 api_key 并取消默认勾选', () => {
    const source = makeConfig({ is_default: true, base_url: null })
    expect(copyFormValues(source)).toEqual({
      name: 'DeepSeek 主力（副本）',
      provider: 'openai_compat',
      base_url: '',
      api_key: '',
      clear_api_key: false,
      model: 'deepseek-chat',
      model_type: 'text',
      is_default: false,
      thinking_level: 'medium',
      context_window_k: 128,
      max_output_k: 16,
    })

    expect(editFormValues(source).is_default).toBe(true)
    expect(defaultCreateFormValues([]).is_default).toBe(true)
    expect(defaultCreateFormValues([source]).is_default).toBe(false)
  })

  it('按原 Key 状态与目标提供方判定 API Key 复用、必填与提示', () => {
    const normal = makeConfig({ api_key_masked: 'sk-***1234' })
    const empty = makeConfig({ api_key_masked: '' })
    const broken = makeConfig({ api_key_masked: AI_CONFIG_DECRYPT_FAILED_MASK })

    expect(canReuseCopiedApiKey(normal)).toBe(true)
    expect(canReuseCopiedApiKey(empty)).toBe(false)
    expect(canReuseCopiedApiKey(broken)).toBe(false)

    expect(modalTitle({ mode: 'create' })).toBe('新增配置')
    expect(modalTitle({ mode: 'edit', config: normal })).toBe('编辑配置')
    expect(modalTitle({ mode: 'copy', source: normal })).toBe('复制配置')

    expect(modalKeyConfigId({ mode: 'copy', source: normal })).toBe(7)
    expect(modalKeyConfigId({ mode: 'copy', source: empty })).toBeNull()
    expect(modalKeyConfigId({ mode: 'copy', source: broken })).toBeNull()
    expect(modalKeyConfigId({ mode: 'edit', config: normal })).toBe(7)

    // 有可复用 Key 时切任何提供方在表单侧均允许留空（由服务端复用）
    expect(isApiKeyRequired({ mode: 'copy', source: normal }, 'anthropic')).toBe(false)
    // 原无 Key 的本地配置切到 Anthropic 时必须填写新 Key，留在 openai_compat 可留空
    expect(isApiKeyRequired({ mode: 'copy', source: empty }, 'openai_compat')).toBe(false)
    expect(isApiKeyRequired({ mode: 'copy', source: empty }, 'anthropic')).toBe(true)
    // 原 Key 解密失败时强制重新填写
    expect(isApiKeyRequired({ mode: 'copy', source: broken }, 'openai_compat')).toBe(true)

    expect(apiKeyHint({ mode: 'copy', source: normal }, 'openai_compat')).toContain('sk-***1234')
    expect(apiKeyHint({ mode: 'copy', source: broken }, 'openai_compat')).toContain('解密失败')
    expect(apiKeyPlaceholder({ mode: 'copy', source: normal })).toBe('留空复用原 Key')
    expect(apiKeyPlaceholder({ mode: 'copy', source: empty })).toBe('sk-...')

    // 对口型与视频提供方：可灵同时支持 video 与 lip_sync，且强制要求 Key；自托管允许留空
    expect(modelTypesFor('kling')).toEqual(['video', 'lip_sync'])
    expect(providersFor('video')).toContain('kling')
    expect(providersFor('lip_sync')).toContain('kling')
    expect(allowsEmptyApiKey('self_hosted_lipsync')).toBe(true)
    expect(allowsEmptyApiKey('kling')).toBe(false)
    expect(allowsEmptyApiKey('sync')).toBe(false)
    expect(isApiKeyRequired({ mode: 'create' }, 'self_hosted_lipsync')).toBe(false)
    expect(isApiKeyRequired({ mode: 'create' }, 'kling')).toBe(true)
    expect(isApiKeyRequired({ mode: 'create' }, 'sync')).toBe(true)

    // 图像后处理：自托管允许空 Key，Stability 云端必须填写
    expect(allowsEmptyApiKey('self_hosted_image')).toBe(true)
    expect(allowsEmptyApiKey('stability')).toBe(false)
    expect(isApiKeyRequired({ mode: 'create' }, 'self_hosted_image')).toBe(false)
    expect(isApiKeyRequired({ mode: 'create' }, 'stability')).toBe(true)
    expect(apiKeyPlaceholder({ mode: 'create' }, 'self_hosted_image')).toBe('无鉴权可留空')
    expect(apiKeyHint({ mode: 'create' }, 'stability', 'image_tool')).toContain('Stability')
    expect(apiKeyHint({ mode: 'create' }, 'openai_compat', 'image_tool')).toContain('图像后处理')

    // 视频后处理：自托管允许空 Key，OpenAI 兼容视频后处理按通用协议 v1 提示
    expect(allowsEmptyApiKey('self_hosted_video')).toBe(true)
    expect(isApiKeyRequired({ mode: 'create' }, 'self_hosted_video')).toBe(false)
    expect(apiKeyPlaceholder({ mode: 'create' }, 'self_hosted_video')).toBe('无鉴权可留空')
    expect(apiKeyHint({ mode: 'create' }, 'self_hosted_video', 'video_tool')).toContain('自托管')
    expect(apiKeyHint({ mode: 'create' }, 'openai_compat', 'video_tool')).toContain('视频后处理')
  })

  it('buildCreateConfigPayload 正确区分沿用原 Key、覆盖新 Key 与非文本参数清理', () => {
    const source = makeConfig({ id: 9, api_key_masked: 'sk-***9999' })
    const values = copyFormValues(source)

    // 1) 留空时携带 source_config_id 复用源 Key
    expect(buildCreateConfigPayload({ ...values, model: ' deepseek-reasoner ' }, source)).toEqual({
      name: 'DeepSeek 主力（副本）',
      provider: 'openai_compat',
      base_url: 'https://api.deepseek.com/v1',
      api_key: '',
      source_config_id: 9,
      model: 'deepseek-reasoner',
      model_type: 'text',
      is_default: false,
      thinking_level: 'medium',
      context_window_k: 128,
      max_output_k: 16,
    })

    // 2) 输入新 Key 时直接发送新 Key，不依赖 source_config_id
    expect(buildCreateConfigPayload({ ...values, api_key: ' sk-new-8888 ' }, source)).toEqual({
      name: 'DeepSeek 主力（副本）',
      provider: 'openai_compat',
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-new-8888',
      model: 'deepseek-chat',
      model_type: 'text',
      is_default: false,
      thinking_level: 'medium',
      context_window_k: 128,
      max_output_k: 16,
    })

    // 3) 切换为图片等非文本模型时清空思考与上下文参数；原配置无 Key 时不带 source_config_id
    const localEmpty = makeConfig({ id: 10, api_key_masked: '' })
    expect(buildCreateConfigPayload({
      ...copyFormValues(localEmpty),
      model_type: 'image',
      thinking_level: 'high',
      context_window_k: 128,
      max_output_k: 16,
    }, localEmpty)).toEqual({
      name: 'DeepSeek 主力（副本）',
      provider: 'openai_compat',
      base_url: 'https://api.deepseek.com/v1',
      api_key: '',
      model: 'deepseek-chat',
      model_type: 'image',
      is_default: false,
      thinking_level: 'off',
      context_window_k: null,
      max_output_k: null,
    })
  })
})

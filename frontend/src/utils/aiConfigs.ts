import type {
  AIConfig,
  AIConfigCreate,
  ModelType,
  ProviderName,
  ThinkingLevel,
} from '../api/types'

export const AI_CONFIG_NAME_MAX = 100
export const AI_CONFIG_COPY_SUFFIX = '（副本）'
export const AI_CONFIG_DECRYPT_FAILED_MASK = '（解密失败）'

export interface AIConfigFormValues {
  name: string
  provider: ProviderName
  base_url?: string
  api_key?: string
  clear_api_key?: boolean
  model: string
  model_type: ModelType
  is_default: boolean
  thinking_level: ThinkingLevel
  context_window_k?: number | null
  max_output_k?: number | null
}

export type AIConfigModalMode =
  | { mode: 'create' }
  | { mode: 'edit'; config: AIConfig }
  | { mode: 'copy'; source: AIConfig }

/** 按最大长度截断字符（同时兼顾 UTF-16 与 Unicode 码点上限），不切开代理对。 */
function takePrefixWithin(text: string, maxUnits: number): string {
  let out = ''
  let points = 0
  for (const ch of text) {
    if (points + 1 > maxUnits || out.length + ch.length > maxUnits) break
    out += ch
    points += 1
  }
  return out
}

/** 生成复制配置时的默认名称，确保不超过后端与表单 100 字符上限。 */
export function copyConfigName(name: string, maxLength = AI_CONFIG_NAME_MAX): string {
  const base = name.trim()
  const maxBase = Math.max(0, maxLength - AI_CONFIG_COPY_SUFFIX.length)
  const prefix = takePrefixWithin(base, maxBase).trimEnd()
  return `${prefix}${AI_CONFIG_COPY_SUFFIX}`
}

function fromExistingConfig(config: AIConfig, overrides: Pick<AIConfigFormValues, 'name' | 'is_default'>): AIConfigFormValues {
  return {
    name: overrides.name,
    provider: config.provider,
    base_url: config.base_url ?? '',
    api_key: '',
    clear_api_key: false,
    model: config.model,
    model_type: config.model_type,
    is_default: overrides.is_default,
    thinking_level: config.thinking_level,
    context_window_k: config.context_window_k,
    max_output_k: config.max_output_k,
  }
}

/** 新增弹窗的默认表单值。 */
export function defaultCreateFormValues(configs: readonly AIConfig[]): AIConfigFormValues {
  return {
    name: '',
    provider: 'openai_compat',
    base_url: '',
    api_key: '',
    clear_api_key: false,
    model: '',
    model_type: 'text',
    is_default: !configs.some((c) => c.model_type === 'text'),
    thinking_level: 'off',
    context_window_k: null,
    max_output_k: null,
  }
}

/** 编辑弹窗的表单初始值（API Key 始终留空，表示不修改）。 */
export function editFormValues(config: AIConfig): AIConfigFormValues {
  return fromExistingConfig(config, { name: config.name, is_default: config.is_default })
}

/** 复制弹窗的表单初始值（名称附加副本后缀，默认不勾选「设为默认」）。 */
export function copyFormValues(source: AIConfig): AIConfigFormValues {
  return fromExistingConfig(source, { name: copyConfigName(source.name), is_default: false })
}

/** 源配置是否拥有可由服务端安全复用的已加密 API Key。 */
export function canReuseCopiedApiKey(source: Pick<AIConfig, 'api_key_masked'>): boolean {
  return Boolean(source.api_key_masked) && source.api_key_masked !== AI_CONFIG_DECRYPT_FAILED_MASK
}

/** 弹窗标题。 */
export function modalTitle(modalState: AIConfigModalMode | null): string {
  if (modalState?.mode === 'edit') return '编辑配置'
  if (modalState?.mode === 'copy') return '复制配置'
  return '新增配置'
}

/** 获取模型列表时用于回退读取已保存 Key 的配置 ID。 */
export function modalKeyConfigId(modalState: AIConfigModalMode | null): number | null {
  if (modalState?.mode === 'edit') return modalState.config.id
  if (modalState?.mode === 'copy' && canReuseCopiedApiKey(modalState.source)) return modalState.source.id
  return null
}

/** 是否允许该提供方不设置 API Key（如本地 Ollama、无鉴权自托管对口型 / 图像 / 视频后处理服务）。 */
export function allowsEmptyApiKey(provider?: ProviderName): boolean {
  return (
    provider === 'openai_compat' ||
    provider === 'self_hosted_lipsync' ||
    provider === 'self_hosted_image' ||
    provider === 'self_hosted_video'
  )
}

/** 弹窗表单中 API Key 是否必须填写。 */
export function isApiKeyRequired(modalState: AIConfigModalMode | null, provider?: ProviderName): boolean {
  if (modalState?.mode === 'edit') return false
  if (modalState?.mode === 'copy') {
    if (canReuseCopiedApiKey(modalState.source)) return false
    if (modalState.source.api_key_masked === AI_CONFIG_DECRYPT_FAILED_MASK) return true
    return !allowsEmptyApiKey(provider)
  }
  return !allowsEmptyApiKey(provider)
}

/** API Key 输入框下方辅助提示文案。 */
export function apiKeyHint(
  modalState: AIConfigModalMode | null,
  provider?: ProviderName,
  modelType: ModelType = 'text',
): string | undefined {
  if (modalState?.mode === 'edit') {
    const suffix = allowsEmptyApiKey(provider) && modalState.config.api_key_masked
      ? '；如需清空已保存密钥请勾选下方清空选项'
      : ''
    return `当前：${modalState.config.api_key_masked || '（未设置）'}；留空表示不修改${suffix}`
  }
  if (modalState?.mode === 'copy') {
    const mask = modalState.source.api_key_masked
    if (mask === AI_CONFIG_DECRYPT_FAILED_MASK) {
      return '原配置 API Key 解密失败，无法复用；请重新填写 API Key'
    }
    if (mask) {
      return `留空将复用原配置 Key（当前：${mask}）；填写则使用新 Key`
    }
  }
  if (provider === 'kling') {
    return '支持 AccessKey:SecretKey（英文冒号分隔，服务端签发 HS256 JWT）或直接填写 Bearer Token'
  }
  if (provider === 'sync') {
    return '填写 Sync Labs API Key（请求头 x-api-key）'
  }
  if (provider === 'elevenlabs') {
    return '填写 ElevenLabs API Key（请求头 xi-api-key）'
  }
  if (provider === 'self_hosted_lipsync') {
    return '无鉴权的本地 MuseTalk / LatentSync 服务可留空；若启用 Bearer 鉴权请填写密钥'
  }
  if (provider === 'self_hosted_image') {
    return '无鉴权的自托管抠图 / 超分服务可留空；若启用 Bearer 鉴权请填写密钥'
  }
  if (provider === 'self_hosted_video') {
    return '无鉴权的自托管视频超分 / 插帧服务可留空；若启用 Bearer 鉴权请填写密钥'
  }
  if (provider === 'stability') {
    return '填写 Stability AI API Key（Bearer 鉴权）'
  }
  if (provider === 'openai_compat' && modelType === 'lip_sync') {
    return '兼容对口型网关若无鉴权可留空'
  }
  if (provider === 'openai_compat' && modelType === 'image_tool') {
    return '兼容图像后处理网关若无鉴权可留空'
  }
  if (provider === 'openai_compat' && modelType === 'video_tool') {
    return '兼容视频后处理网关若无鉴权可留空'
  }
  if (provider === 'openai_compat' && modelType !== 'video') {
    return '本地 LLM（如 Ollama）可留空'
  }
  return undefined
}

/** API Key 输入框占位提示。 */
export function apiKeyPlaceholder(modalState: AIConfigModalMode | null, provider?: ProviderName): string {
  if (modalState?.mode === 'edit') return '留空不修改'
  if (modalState?.mode === 'copy' && canReuseCopiedApiKey(modalState.source)) return '留空复用原 Key'
  if (provider === 'kling') return 'AccessKey:SecretKey 或 Bearer Token'
  if (
    provider === 'self_hosted_lipsync' ||
    provider === 'self_hosted_image' ||
    provider === 'self_hosted_video'
  ) {
    return '无鉴权可留空'
  }
  if (provider === 'elevenlabs') return 'sk_...'
  return 'sk-...'
}

/** 构造新增/更新共享的基础字段（非文本模型清空思考与上下文参数）。 */
export function buildConfigBaseBody(
  v: AIConfigFormValues,
): Omit<AIConfigCreate, 'api_key' | 'source_config_id'> {
  const isText = v.model_type === 'text'
  return {
    name: v.name.trim(),
    provider: v.provider,
    base_url: v.base_url?.trim() ? v.base_url.trim() : null,
    model: v.model.trim(),
    model_type: v.model_type,
    is_default: v.is_default,
    // 图片 / 向量 / 视频 / 音频模型不使用思考与上下文参数，统一清空
    thinking_level: isText ? v.thinking_level : 'off',
    // null = 清空恢复默认
    context_window_k: isText ? (v.context_window_k ?? null) : null,
    max_output_k: isText ? (v.max_output_k ?? null) : null,
  }
}

/** 构造新建（含复制新建）请求体：填写新 Key 优先直传，留空且源 Key 可复用时携带 source_config_id。 */
export function buildCreateConfigPayload(
  v: AIConfigFormValues,
  copySource?: AIConfig | null,
): AIConfigCreate {
  const base = buildConfigBaseBody(v)
  const key = v.api_key?.trim() ?? ''
  if (key) {
    return { ...base, api_key: key }
  }
  if (copySource && canReuseCopiedApiKey(copySource)) {
    return { ...base, api_key: '', source_config_id: copySource.id }
  }
  return { ...base, api_key: '' }
}

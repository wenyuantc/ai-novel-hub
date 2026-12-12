import { api } from './client'
import type {
  AIConfig,
  AIConfigCreate,
  AIConfigTestResult,
  AIConfigUpdate,
  ModelInfo,
  ModelListRequest,
  ModelType,
  ThinkingLevel,
} from './types'

export const aiConfigApi = {
  list: () => api.get<AIConfig[]>('/ai-configs'),
  create: (body: AIConfigCreate) => api.post<AIConfig>('/ai-configs', body),
  update: (id: number, body: AIConfigUpdate) => api.patch<AIConfig>(`/ai-configs/${id}`, body),
  remove: (id: number) => api.del(`/ai-configs/${id}`),
  setDefault: (id: number) => api.post<AIConfig>(`/ai-configs/${id}/default`),
  test: (id: number) => api.post<AIConfigTestResult>(`/ai-configs/${id}/test`),
  listModels: (body: ModelListRequest) =>
    api.post<{ models: ModelInfo[] }>('/ai-configs/models', body).then((r) => r.models),
}

export const PROVIDER_LABELS: Record<AIConfig['provider'], string> = {
  openai_compat: 'OpenAI 兼容',
  anthropic: 'Anthropic Claude',
  gemini: 'Google Gemini',
  volcengine: '火山引擎 Seedance',
  minimax: 'MiniMax',
  aliyun_wan: '阿里云百炼 Wan',
  kling: '可灵 Kling',
  sync: 'Sync Labs',
  self_hosted_lipsync: '自托管对口型（MuseTalk / LatentSync）',
  elevenlabs: 'ElevenLabs',
  self_hosted_image: '自托管图像后处理（rembg / Real-ESRGAN）',
  stability: 'Stability AI',
  self_hosted_video: '自托管视频后处理（Real-ESRGAN / RIFE / Topaz）',
}

export const MODEL_TYPE_LABELS: Record<ModelType, string> = {
  text: '文本模型',
  image: '图片模型',
  embedding: '向量模型',
  video: '视频模型',
  audio: '音频 / 配音',
  lip_sync: '对口型',
  image_tool: '图像后处理',
  video_tool: '视频后处理',
}

const PROVIDER_MODEL_TYPES: Record<AIConfig['provider'], readonly ModelType[]> = {
  openai_compat: ['text', 'image', 'embedding', 'video', 'audio', 'lip_sync', 'image_tool', 'video_tool'],
  anthropic: ['text', 'image'],
  gemini: ['text', 'image', 'embedding'],
  volcengine: ['video'],
  minimax: ['video', 'audio'],
  aliyun_wan: ['video'],
  kling: ['video', 'lip_sync'],
  sync: ['lip_sync'],
  self_hosted_lipsync: ['lip_sync'],
  elevenlabs: ['audio'],
  self_hosted_image: ['image_tool'],
  stability: ['image_tool'],
  self_hosted_video: ['video_tool'],
}

export function modelTypesFor(provider?: AIConfig['provider']): readonly ModelType[] {
  return provider ? PROVIDER_MODEL_TYPES[provider] : Object.keys(MODEL_TYPE_LABELS) as ModelType[]
}

export function providersFor(type: ModelType) {
  return (Object.keys(PROVIDER_LABELS) as AIConfig['provider'][]).filter((p) => modelTypesFor(p).includes(type))
}

export const EMBEDDING_HELP = '用于知识库与剧情记忆的语义检索，不配置时使用关键词检索'
export const AUDIO_HELP = '用于短剧画布配音（TTS）、背景配乐（BGM）与环境音效（SFX），支持 OpenAI 兼容、MiniMax 与 ElevenLabs'
export const LIP_SYNC_HELP = '用于短剧画布后配音口型同步，支持可灵 Kling、Sync Labs、OpenAI 兼容及自托管 MuseTalk / LatentSync 服务'
export const IMAGE_TOOL_HELP =
  '用于短剧画布图像工坊的专有「透明抠图」与「AI 超分」（2× / 4×、保真度），按每次处理计价；支持 Stability AI、自托管服务及实现通用图像后处理协议 v1 的 OpenAI 兼容网关'
export const VIDEO_TOOL_HELP =
  '用于短剧画布视频后期「AI 超分（1080p / 4K）」与「专有云端 60fps 插帧」，按输出视频秒数计价；支持自托管服务（Real-ESRGAN / RIFE / Topaz 薄代理）及实现通用视频后处理协议 v1 的 OpenAI 兼容网关'

/** Stability AI 图像后处理可填写的模型名：决定超分端点，抠图忽略模型名。 */
export const STABILITY_IMAGE_TOOL_MODELS = ['fast', 'conservative', 'creative'] as const

/** 从向量模型连通性测试的 message（「连接成功，向量维度 1536」）读出维度；没有时为 null */
export function embeddingDimension(message: string): number | null {
  const m = /向量维度\s*(\d+)/.exec(message)
  return m ? Number(m[1]) : null
}

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: '关闭',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

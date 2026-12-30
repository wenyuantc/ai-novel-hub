// 阅读器：目录、阅读进度、AI 分角、云端多角色 TTS 与有声书导出
import { api, ApiError, buildUrl, request, type RequestOptions } from './client'
import type { ReaderEmotion } from '../utils/readerDialogue'
import type { ReaderVoice } from '../utils/readerVoices'
import type {
  AudiobookExport,
  AudiobookExportCreateRequest,
  AudiobookExportCreateResult,
  Chapter,
  ChapterCloudTtsCuesUpdate,
  ChapterCloudTtsPlan,
  ChapterCloudTtsSummaryItem,
  ChapterCloudTtsSynthesizeRequest,
  ChapterCloudTtsSynthesizeResult,
  CloudTtsPreviewRequest,
  CloudTtsPreviewResult,
  ReaderCloudTtsConfig,
  ReaderCloudTtsConfigUpdate,
  ReaderTocItem,
  ReadingProgressUpdate,
} from './types'

export interface ReaderRun { start: number; end: number; bold: boolean; italic: boolean }
export interface ReaderBlock {
  kind: 'paragraph' | 'heading' | 'bullet_list' | 'ordered_list' | 'blockquote'
  start: number; end: number; level: number | null; runs: ReaderRun[]
}
export interface ReaderChapter { chapter: Chapter; blocks: ReaderBlock[] | null; content_hash: string }

export interface ReaderAICastingRequest {
  content_hash: string
  cues: { start: number; end: number }[]
  voices: ReaderVoice[]
  ai_config_id: number | null
}

export interface ReaderAICastingResult {
  content_hash: string
  cues: { start: number; speaker: string | null; emotion: ReaderEmotion }[]
  voices: { speaker: string; voice_id: string }[]
}

export type ReaderRequestScope = Pick<RequestOptions, 'signal' | 'isCurrent'>

export function castingContentChanged(error: unknown) {
  return error instanceof ApiError && error.status === 409 && error.body?.code === 'reader_casting_content_changed'
}

export function isStaleRevisionError(error: unknown) {
  return error instanceof ApiError && error.status === 409 && error.body?.code === 'stale_revision'
}

/** 鉴权媒体音频流或下载链接（浏览器携带登录 cookie） */
export function mediaUrl(objectId: string, download = false): string {
  return buildUrl(`/media/${encodeURIComponent(objectId)}`, download ? { download: 1 } : undefined)
}

/** 有声书对齐字幕下载链接 */
export function audiobookSubtitleUrl(pid: number, exportId: number, format: 'srt' | 'lrc'): string {
  return buildUrl(`/projects/${pid}/reader/audiobooks/${exportId}/subtitles`, { format })
}

export const readerApi = {
  toc: (pid: number) => api.get<ReaderTocItem[]>(`/projects/${pid}/reader/toc`),
  chapter: (pid: number, cid: number) => api.get<ReaderChapter>(`/projects/${pid}/reader/chapters/${cid}`),
  aiCasting: (pid: number, cid: number, body: ReaderAICastingRequest, signal: AbortSignal, isCurrent: () => boolean) =>
    request<ReaderAICastingResult>(`/projects/${pid}/reader/chapters/${cid}/ai-casting`, { method: 'POST', body, signal, isCurrent }),
  saveProgress: (pid: number, body: ReadingProgressUpdate) => api.put<void>(`/projects/${pid}/reading-progress`, body),

  // 云端多角色神经 TTS
  cloudTtsConfig: (pid: number, scope?: ReaderRequestScope) =>
    request<ReaderCloudTtsConfig>(`/projects/${pid}/reader/cloud-tts/config`, scope),
  updateCloudTtsConfig: (pid: number, body: ReaderCloudTtsConfigUpdate, scope?: ReaderRequestScope) =>
    request<ReaderCloudTtsConfig>(`/projects/${pid}/reader/cloud-tts/config`, { method: 'PUT', body, ...scope }),
  chapterCloudTts: (pid: number, cid: number, aiConfigId?: number | null, scope?: ReaderRequestScope) =>
    request<ChapterCloudTtsPlan>(`/projects/${pid}/reader/chapters/${cid}/cloud-tts`, {
      query: aiConfigId != null ? { ai_config_id: aiConfigId } : undefined,
      ...scope,
    }),
  updateChapterCloudTtsCues: (pid: number, cid: number, body: ChapterCloudTtsCuesUpdate, scope?: ReaderRequestScope) =>
    request<ChapterCloudTtsPlan>(`/projects/${pid}/reader/chapters/${cid}/cloud-tts/cues`, { method: 'PUT', body, ...scope }),
  previewCloudTts: (pid: number, cid: number, body: CloudTtsPreviewRequest, scope?: ReaderRequestScope) =>
    request<CloudTtsPreviewResult>(`/projects/${pid}/reader/chapters/${cid}/cloud-tts/preview`, { method: 'POST', body, ...scope }),
  synthesizeChapterCloudTts: (pid: number, cid: number, body: ChapterCloudTtsSynthesizeRequest, scope?: ReaderRequestScope) =>
    request<ChapterCloudTtsSynthesizeResult>(`/projects/${pid}/reader/chapters/${cid}/cloud-tts/synthesize`, {
      method: 'POST',
      body,
      ...scope,
    }),
  cloudTtsChaptersSummary: (pid: number, scope?: ReaderRequestScope) =>
    request<ChapterCloudTtsSummaryItem[]>(`/projects/${pid}/reader/cloud-tts/chapters-summary`, scope),

  // 有声书导出
  listAudiobooks: (pid: number, scope?: ReaderRequestScope) =>
    request<AudiobookExport[]>(`/projects/${pid}/reader/audiobooks`, scope),
  createAudiobook: (pid: number, body: AudiobookExportCreateRequest, scope?: ReaderRequestScope) =>
    request<AudiobookExportCreateResult>(`/projects/${pid}/reader/audiobooks`, { method: 'POST', body, ...scope }),
  deleteAudiobook: (pid: number, exportId: number, scope?: ReaderRequestScope) =>
    request<void>(`/projects/${pid}/reader/audiobooks/${exportId}`, { method: 'DELETE', ...scope }),
}

/**
 * 页面隐藏 / 卸载时上报进度：fetch keepalive（页面关闭后请求仍会发出），失败静默。
 * 不走 api 客户端：卸载时不需要读响应，也不触发 401 处理。
 */
export function saveProgressKeepalive(pid: number, body: ReadingProgressUpdate): void {
  try {
    void fetch(buildUrl(`/projects/${pid}/reading-progress`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      credentials: 'include',
      keepalive: true,
    }).catch(() => {})
  } catch {
    // 忽略
  }
}

// 阅读器云端多角色神经 TTS 与有声书导出纯函数（状态计算、墨尺比例、校验与文案）
import type {
  AudiobookExportStatus,
  AudiobookFormat,
  ChapterCloudTtsCue,
  ChapterCloudTtsPlan,
  ChapterCloudTtsSegment,
  ChapterCloudTtsSummaryItem,
  ReaderCloudTtsCatalogGroup,
  ReaderCloudTtsCatalogVoice,
  ReaderCloudTtsConfig,
  ReaderCloudTtsConfigUpdate,
  ReaderCloudTtsVoice,
} from '../api/types'
import { READER_EMOTIONS, READER_EMOTION_LABELS, type ReaderEmotion } from './readerDialogue'
import { DIALOGUE_ROLE, NARRATOR_ROLE, readerRoleLabel, type ReaderVoice } from './readerVoices'

export type ReaderTtsEngine = 'local' | 'cloud'

export const CUSTOM_VOICE_OPTION = '__custom__'
export const MAX_CUSTOM_VOICE_ID_LENGTH = 160

function engineStorageKey(projectId: number): string {
  return `ainovel.reader.ttsEngine.${projectId}`
}

/** 读取用户在当前作品下的朗读引擎偏好（默认设备本地免费语音） */
export function readReaderTtsEngine(projectId: number): ReaderTtsEngine {
  try {
    const raw = localStorage.getItem(engineStorageKey(projectId))
    return raw === 'cloud' ? 'cloud' : 'local'
  } catch {
    return 'local'
  }
}

/** 按作品保存当前用户的朗读引擎偏好，不影响作品共享配置 */
export function writeReaderTtsEngine(projectId: number, engine: ReaderTtsEngine): void {
  try {
    localStorage.setItem(engineStorageKey(projectId), engine)
  } catch {
    // 不可写时忽略
  }
}

function collaboratorAudioConfigKey(userId: number, projectId: number): string {
  return `ainovel.reader.cloudAudioConfig.${userId}.${projectId}`
}

/** 读取非所有者协作者在当前作品下的本人音频模型本地偏好（不写入作品共享配置） */
export function readCollaboratorAudioConfigId(userId: number, projectId: number): number | null {
  try {
    const raw = localStorage.getItem(collaboratorAudioConfigKey(userId, projectId))
    if (!raw || !/^[1-9]\d*$/.test(raw)) return null
    const id = Number(raw)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

/** 保存非所有者协作者在当前作品下的本人音频模型本地偏好 */
export function writeCollaboratorAudioConfigId(userId: number, projectId: number, configId: number | null): void {
  try {
    const key = collaboratorAudioConfigKey(userId, projectId)
    if (configId === null) localStorage.removeItem(key)
    else localStorage.setItem(key, String(configId))
  } catch {
    // 不可写时忽略
  }
}

/** 计算当前请求应携带的 ai_config_id：所有者用作品设置，协作者用本人有效本地偏好 */
export function resolveEffectiveAudioConfigId(
  isOwner: boolean,
  config: Pick<ReaderCloudTtsConfig, 'settings' | 'audio_configs'> | null,
  localAudioConfigId: number | null,
): number | null {
  if (isOwner) return config?.settings.audio_config_id ?? null
  if (localAudioConfigId !== null && config?.audio_configs.some((c) => c.id === localAudioConfigId)) {
    return localAudioConfigId
  }
  return null
}

/**
 * 构造 PUT /cloud-tts/config 的全量载荷：
 * - 始终补齐 expected_revision、audio_config_id、sentence_pause_ms、paragraph_pause_ms 与 voices；
 * - 非所有者固定发送 audio_config_id: null，绝不提交本人私有配置 ID，后端将保留作者原值。
 */
export function buildCloudTtsConfigPayload(
  config: ReaderCloudTtsConfig,
  isOwner: boolean,
  patch: Partial<Omit<ReaderCloudTtsConfigUpdate, 'expected_revision'>>,
): ReaderCloudTtsConfigUpdate {
  return {
    expected_revision: config.settings.revision,
    audio_config_id: isOwner
      ? (patch.audio_config_id !== undefined ? patch.audio_config_id : config.settings.audio_config_id)
      : null,
    sentence_pause_ms: patch.sentence_pause_ms ?? config.settings.sentence_pause_ms,
    paragraph_pause_ms: patch.paragraph_pause_ms ?? config.settings.paragraph_pause_ms,
    voices:
      patch.voices
      ?? config.voices.map((v) => ({
        speaker: v.speaker,
        voice_id: v.voice_id,
        voice_label: v.voice_label,
        speed: v.speed,
        emotion: v.emotion,
      })),
  }
}

/** 解析当前生效音频厂商（协作者本地指定了本人音频配置时优先采用该配置的厂商） */
export function resolveActiveAudioProvider(
  config: Pick<ReaderCloudTtsConfig, 'effective_provider' | 'audio_configs'> | null,
  selectedAudioConfigId: number | null,
): string | null {
  if (!config) return null
  if (selectedAudioConfigId !== null) {
    const matched = config.audio_configs.find((c) => c.id === selectedAudioConfigId)
    if (matched) return matched.provider
  }
  return config.effective_provider
}

/** 按当前生效音频厂商过滤 AI 分角候选音色；该厂商分组为空时才回退全目录 */
export function selectAiCastingVoiceCandidates(
  catalog: readonly ReaderCloudTtsCatalogGroup[],
  effectiveProvider: string | null,
  limit = 128,
): ReaderVoice[] {
  const providerGroups = effectiveProvider
    ? catalog.filter((g) => g.provider === effectiveProvider && g.voices.length > 0)
    : []
  const sourceGroups = providerGroups.length > 0 ? providerGroups : catalog
  return sourceGroups
    .flatMap((g) => g.voices.map((v) => ({ id: v.voice_id, name: `${v.label}（${g.provider_label}）`, lang: 'zh-CN' })))
    .slice(0, limit)
}

/** 按当前生效厂商匹配默认音色，无匹配时兜底目录首个音色 */
export function providerDefaultVoiceId(
  catalog: readonly ReaderCloudTtsCatalogGroup[],
  effectiveProvider: string | null,
): string {
  if (effectiveProvider) {
    const matched = catalog.find((g) => g.provider === effectiveProvider && g.voices.length > 0)
    if (matched) return matched.voices[0].voice_id
  }
  return catalog.find((g) => g.voices.length > 0)?.voices[0]?.voice_id ?? ''
}

export interface ResolvedRoleVoice {
  voiceId: string
  speed: number
  emotion: ReaderEmotion | ''
}

function asReaderEmotionOrEmpty(raw: string | null | undefined): ReaderEmotion | '' {
  if (!raw) return ''
  return (READER_EMOTIONS as readonly string[]).includes(raw) ? (raw as ReaderEmotion) : ''
}

/**
 * 严格对齐后端 `_make_plan` 的角色音色继承回退链：
 * - `@narrator`: `voices["@narrator"] -> segVoice -> providerDefaultVoice`
 * - 其他角色: `voices[role] -> voices["@dialogue"] -> voices["@narrator"] -> segVoice -> providerDefaultVoice`
 * 同时沿同一继承链解析 `speed` 与 `emotion`。
 */
export function resolveInheritedRoleVoice(
  role: string,
  voices: readonly ReaderCloudTtsVoice[],
  options: {
    segments?: readonly ChapterCloudTtsSegment[]
    catalog?: readonly ReaderCloudTtsCatalogGroup[]
    effectiveProvider?: string | null
  } = {},
): ResolvedRoleVoice {
  const bySpeaker = new Map<string, ReaderCloudTtsVoice>()
  for (const v of voices) bySpeaker.set(v.speaker, v)

  const chain: ReaderCloudTtsVoice[] = []
  const pushUnique = (entry: ReaderCloudTtsVoice | undefined) => {
    if (entry && !chain.includes(entry)) chain.push(entry)
  }
  pushUnique(bySpeaker.get(role))
  if (role !== NARRATOR_ROLE) {
    pushUnique(bySpeaker.get(DIALOGUE_ROLE))
  }
  pushUnique(bySpeaker.get(NARRATOR_ROLE))

  const binding = chain.find((entry) => Boolean(entry.voice_id)) ?? chain[0]
  const segVoice = options.segments?.find((s) => s.role === role && s.voice_id)?.voice_id ?? ''
  const fallbackDefault = providerDefaultVoiceId(options.catalog ?? [], options.effectiveProvider ?? null)
  const voiceId = binding?.voice_id || segVoice || fallbackDefault
  const speed = binding?.speed ?? 1.0
  const emotion = asReaderEmotionOrEmpty(binding?.emotion)
  return { voiceId, speed, emotion }
}

export interface CloudPreviewParams {
  text: string
  voiceId: string
  speed: number
  emotion: ReaderEmotion
}

/** 解析角色试听参数（复用继承链的 voice_id、speed、emotion，情绪缺省回退 neutral） */
export function resolveRolePreviewParams(
  role: string,
  sampleText: string,
  voices: readonly ReaderCloudTtsVoice[],
  options: {
    segments?: readonly ChapterCloudTtsSegment[]
    catalog?: readonly ReaderCloudTtsCatalogGroup[]
    effectiveProvider?: string | null
  } = {},
): CloudPreviewParams | null {
  const inherited = resolveInheritedRoleVoice(role, voices, options)
  if (!inherited.voiceId) return null
  return {
    text: sampleText,
    voiceId: inherited.voiceId,
    speed: inherited.speed,
    emotion: inherited.emotion || 'neutral',
  }
}

/**
 * 解析单句台词试听参数：
 * 优先直接复用 `matchedSeg` 的 `voice_id`、`speed`、`emotion`（与后端缓存哈希完全一致），
 * 无 `matchedSeg` 时按角色继承链回退。
 */
export function resolveCuePreviewParams(
  cue: Pick<ChapterCloudTtsCue, 'text' | 'speaker' | 'emotion'>,
  matchedSeg: Pick<ChapterCloudTtsSegment, 'text' | 'voice_id' | 'speed' | 'emotion'> | null,
  voices: readonly ReaderCloudTtsVoice[],
  options: {
    segments?: readonly ChapterCloudTtsSegment[]
    catalog?: readonly ReaderCloudTtsCatalogGroup[]
    effectiveProvider?: string | null
  } = {},
): CloudPreviewParams | null {
  const text = Array.from((matchedSeg?.text || cue.text).trim()).slice(0, 120).join('')
  if (!text) return null
  const role = cue.speaker || DIALOGUE_ROLE
  const inherited = resolveInheritedRoleVoice(role, voices, options)
  if (matchedSeg) {
    const voiceId = matchedSeg.voice_id || inherited.voiceId
    if (!voiceId) return null
    return {
      text,
      voiceId,
      speed: matchedSeg.speed,
      emotion: matchedSeg.emotion,
    }
  }
  if (!inherited.voiceId) return null
  return {
    text,
    voiceId: inherited.voiceId,
    speed: inherited.speed,
    emotion: inherited.emotion || cue.emotion,
  }
}

/** 合并后台合成失败提示与计划加载失败提示，确保局部计划刷新不会覆盖任务失败原因 */
export function combineCloudErrors(taskError: string | null, planError: string | null): string | null {
  return taskError || planError || null
}

export interface CacheInkMeter {
  readyRatio: number
  activeRatio: number
  missingRatio: number
  total: number
  cached: number
  missing: number
  synthesizing: boolean
}

/** 计算 6px 句段缓存进度墨尺三段比例（已缓存 / 正在合成 / 待合成） */
export function computeCacheInkMeter(
  plan: Pick<ChapterCloudTtsPlan, 'total_segments' | 'cached_segments' | 'missing_segments'> | null,
  synthesizing: boolean,
): CacheInkMeter {
  if (!plan || plan.total_segments <= 0) {
    return { readyRatio: 0, activeRatio: 0, missingRatio: 1, total: 0, cached: 0, missing: 0, synthesizing: false }
  }
  const total = plan.total_segments
  const cached = Math.min(total, Math.max(0, plan.cached_segments))
  const missing = Math.max(0, total - cached)
  const isActive = synthesizing && missing > 0
  const readyRatio = cached / total
  const activeRatio = isActive ? 1 / total : 0
  const missingRatio = Math.max(0, 1 - readyRatio - activeRatio)
  return { readyRatio, activeRatio, missingRatio, total, cached, missing, synthesizing: isActive }
}

export interface CloudTtsStatusSummary {
  kind: 'empty' | 'none' | 'partial' | 'synthesizing' | 'ready'
  title: string
  hint: string | null
  staleNotice: string | null
}

/** 生成面向用户的章节云端语音状态文案（严禁暴露内部实现词） */
export function cloudTtsStatusSummary(
  plan: Pick<ChapterCloudTtsPlan, 'total_segments' | 'cached_segments' | 'missing_segments' | 'cues_stale'> | null,
  options: { synthesizing?: boolean; activeStage?: string | null; readOnly?: boolean } = {},
): CloudTtsStatusSummary {
  const { synthesizing = false, activeStage = null, readOnly = false } = options
  if (!plan || plan.total_segments <= 0) {
    return { kind: 'empty', title: '本章暂无可朗读正文', hint: null, staleNotice: null }
  }
  const total = plan.total_segments
  const cached = Math.min(total, Math.max(0, plan.cached_segments))
  const missing = Math.max(0, total - cached)
  const staleNotice = plan.cues_stale
    ? '正文已改动，旧分角方案待重新核对；未改句段仍可复用缓存'
    : null

  if (synthesizing && missing > 0) {
    const nextSentence = Math.min(total, cached + 1)
    const stageText = activeStage?.trim()
    return {
      kind: 'synthesizing',
      title: stageText || `正在合成第 ${nextSentence} 句（已完成 ${cached}/${total} 句）`,
      hint: '可立即边合成边听，后台持续生成剩余句段',
      staleNotice,
    }
  }
  if (cached === 0) {
    return {
      kind: 'none',
      title: `尚未合成（共 ${total} 句）`,
      hint: readOnly
        ? '本章尚未生成云端语音，作者或编辑者合成后即可在此直接收听；当前可先使用设备本地语音。'
        : '合成后本章可反复免费收听，并支持导出有声书',
      staleNotice,
    }
  }
  if (missing > 0) {
    return {
      kind: 'partial',
      title: `已缓存 ${cached} 句，待补合成 ${missing} 句`,
      hint: readOnly
        ? '部分句段尚未合成，作者或编辑者补齐后即可完整收听'
        : '正文或音色已更新，未变句段继续复用',
      staleNotice,
    }
  }
  return {
    kind: 'ready',
    title: `已全部就绪（${total}/${total} 句，重复收听零费用）`,
    hint: null,
    staleNotice,
  }
}

export interface CustomVoiceValidation {
  valid: boolean
  value: string
  error: string | null
}

/** 校验用户输入的自定义音色 ID（1..160 非空白字符） */
export function validateCustomVoiceId(raw: string): CustomVoiceValidation {
  const value = raw.trim()
  if (!value) return { valid: false, value: '', error: '请输入自定义音色 ID' }
  if (Array.from(value).length > MAX_CUSTOM_VOICE_ID_LENGTH) {
    return { valid: false, value, error: `音色 ID 最多 ${MAX_CUSTOM_VOICE_ID_LENGTH} 个字符` }
  }
  return { valid: true, value, error: null }
}

/** 在内置厂商音色目录中查找匹配的预设音色 */
export function findCatalogVoice(
  catalog: readonly ReaderCloudTtsCatalogGroup[],
  voiceId: string,
): { group: ReaderCloudTtsCatalogGroup; voice: ReaderCloudTtsCatalogVoice } | null {
  for (const group of catalog) {
    const voice = group.voices.find((item) => item.voice_id === voiceId)
    if (voice) return { group, voice }
  }
  return null
}

/** 格式化音频毫秒时长（mm:ss 或 hh:mm:ss） */
export function formatAudioDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '00:00'
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/** 说话人与情绪展示：「林夏（高兴）」或「旁白」 */
export function formatSpeakerEmotion(role: string | null, emotion: ReaderEmotion | null): string {
  if (!role) return ''
  const label = readerRoleLabel(role)
  if (!emotion || emotion === 'neutral') return label
  return `${label}（${READER_EMOTION_LABELS[emotion]}）`
}

export const AUDIOBOOK_FORMAT_OPTIONS: ReadonlyArray<{
  value: AudiobookFormat
  label: string
  shortLabel: string
  description: string
}> = [
  {
    value: 'mp3',
    label: 'MP3 通用音频',
    shortLabel: 'MP3',
    description: '适合网盘分享、手机直接播放',
  },
  {
    value: 'm4b',
    label: 'M4B 含章节书签',
    shortLabel: 'M4B',
    description: '适合播客与有声书播放器按章跳转',
  },
]

export const AUDIOBOOK_STATUS_LABELS: Record<AudiobookExportStatus, string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '生成失败',
  cancelled: '已取消',
}

export function audiobookFormatShortLabel(format: AudiobookFormat): string {
  return format === 'm4b' ? 'M4B' : 'MP3'
}

export function audiobookChapterCacheLabel(item: Pick<ChapterCloudTtsSummaryItem, 'total_segments' | 'cached_segments' | 'missing_segments'>): string {
  if (item.total_segments <= 0) return '无正文'
  if (item.missing_segments <= 0) return '已就绪'
  if (item.cached_segments <= 0) return '未合成'
  return `待补 ${item.missing_segments} 句`
}

export interface AudiobookVolumeGroup {
  volumeNo: number | null
  label: string
  items: ChapterCloudTtsSummaryItem[]
}

/** 按卷分组可导出的已写章节列表 */
export function groupCloudTtsChapters(items: readonly ChapterCloudTtsSummaryItem[]): AudiobookVolumeGroup[] {
  const sorted = [...items].sort((a, b) => a.chapter_no - b.chapter_no || a.chapter_id - b.chapter_id)
  const groups: (AudiobookVolumeGroup & { title: string })[] = []
  for (const item of sorted) {
    const last = groups[groups.length - 1]
    if (last && last.volumeNo === item.volume_no) {
      if (!last.title && item.volume_title) last.title = item.volume_title
      last.items.push(item)
    } else {
      groups.push({ volumeNo: item.volume_no, title: item.volume_title ?? '', label: '', items: [item] })
    }
  }
  return groups.map(({ title, ...group }) => ({
    ...group,
    label: group.volumeNo === null ? '' : `第${group.volumeNo}卷${title ? ` ${title}` : ''}`,
  }))
}

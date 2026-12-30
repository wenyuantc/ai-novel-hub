import { CaretDownOutlined, CaretRightOutlined, SoundOutlined, StopOutlined } from '@ant-design/icons'
import { App, Button, Input, InputNumber, Pagination, Select, Space, Spin, Typography } from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ApiError, errorMessage } from '../../api/client'
import { castingContentChanged, isStaleRevisionError, mediaUrl, readerApi } from '../../api/reader'
import type {
  ChapterCloudTtsCue,
  ChapterCloudTtsPlan,
  Project,
  ReaderCloudTtsConfig,
  ReaderCloudTtsConfigUpdate,
  ReaderCloudTtsVoice,
  ReaderCloudTtsVoiceInput,
  Task,
} from '../../api/types'
import { READER_EMOTIONS, READER_EMOTION_LABELS, type ReaderEmotion } from '../../utils/readerDialogue'
import {
  buildCloudTtsConfigPayload,
  cloudTtsStatusSummary,
  computeCacheInkMeter,
  CUSTOM_VOICE_OPTION,
  findCatalogVoice,
  MAX_CUSTOM_VOICE_ID_LENGTH,
  resolveActiveAudioProvider,
  resolveCuePreviewParams,
  resolveInheritedRoleVoice,
  resolveRolePreviewParams,
  selectAiCastingVoiceCandidates,
  validateCustomVoiceId,
} from '../../utils/readerCloudTts'
import { DIALOGUE_ROLE, NARRATOR_ROLE, readerRoleLabel } from '../../utils/readerVoices'

const CUE_PAGE_SIZE = 8
const SAMPLE_PREVIEW_TEXT = '你好，让我们一起听听这个声音。'

export interface CloudPlayerHandle {
  status: 'idle' | 'waiting' | 'playing' | 'paused'
  previewing: boolean
  message: string | null
  start: (fromIndex?: number, opts?: { expectSynthesizing?: boolean }) => void
  stop: () => void
  playPreviewUrl: (url: string) => void
}

export interface ReaderCloudCastingPanelProps {
  project: Project
  chapterId: number
  contentHash: string
  hasText: boolean
  /** 仅 owner 与具备 ai.use 的 accepted editor 为 true；viewer 与纯代管非协作者管理员恒为 false */
  canEditCloud: boolean
  /** 当前请求生效的音频配置 ID：作者取作品配置，协作者取本人本地偏好 */
  selectedAudioConfigId?: number | null
  /** 协作者切换本人本地音频模型偏好（不写 PUT /cloud-tts/config） */
  onSelectLocalAudioConfig?: (configId: number | null) => void
  config: ReaderCloudTtsConfig | null
  configLoading: boolean
  plan: ChapterCloudTtsPlan | null
  planLoading: boolean
  planError: string | null
  synthesizing: boolean
  activeStage: string | null
  player: CloudPlayerHandle
  onStopOtherAudio: () => void
  onReloadAll: () => Promise<void>
  onReloadPlan: () => Promise<void>
  onReloadChapter: () => void
  onConfigUpdated: (next: ReaderCloudTtsConfig) => void
  onPlanUpdated: (next: ChapterCloudTtsPlan) => void
  onTaskStarted: (task: Task) => void
  onCancelSynthesize: () => Promise<void>
  sessionCurrent: () => boolean
  recheckAccess: (current: () => boolean) => Promise<void>
}

function buildVoiceInputs(
  existing: readonly ReaderCloudTtsVoice[],
  patch: ReaderCloudTtsVoiceInput | null,
  removeSpeaker?: string,
): ReaderCloudTtsVoiceInput[] {
  const map = new Map<string, ReaderCloudTtsVoiceInput>()
  for (const v of existing) {
    map.set(v.speaker, {
      speaker: v.speaker,
      voice_id: v.voice_id,
      voice_label: v.voice_label,
      speed: v.speed,
      emotion: v.emotion,
    })
  }
  if (removeSpeaker) map.delete(removeSpeaker)
  if (patch) map.set(patch.speaker, patch)
  return Array.from(map.values())
}

function isAuthFailure(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 403 || err.status === 404 || err.body?.code === 'permission_denied')
}

/** 云端多角色神经 TTS 配音面板：缓存进度墨尺、音频模型归属、角色音色绑定与台词分角。 */
export default function ReaderCloudCastingPanel({
  project,
  chapterId,
  contentHash,
  hasText,
  canEditCloud,
  selectedAudioConfigId,
  onSelectLocalAudioConfig,
  config,
  configLoading,
  plan,
  planLoading,
  planError,
  synthesizing,
  activeStage,
  player,
  onStopOtherAudio,
  onReloadAll,
  onReloadPlan,
  onReloadChapter,
  onConfigUpdated,
  onPlanUpdated,
  onTaskStarted,
  onCancelSynthesize,
  sessionCurrent,
  recheckAccess,
}: ReaderCloudCastingPanelProps) {
  const { message } = App.useApp()
  const [modelExpanded, setModelExpanded] = useState(false)
  const [expandedRole, setExpandedRole] = useState<string | null>(null)
  const [customRole, setCustomRole] = useState<string | null>(null)
  const [customDraft, setCustomDraft] = useState('')
  const [customError, setCustomError] = useState<string | null>(null)
  const [cuePage, setCuePage] = useState(1)
  const [addingRoleForCue, setAddingRoleForCue] = useState<number | null>(null)
  const [newRoleName, setNewRoleName] = useState('')
  const [savingConfig, setSavingConfig] = useState(false)
  const [savingCues, setSavingCues] = useState(false)
  const [synthBusy, setSynthBusy] = useState(false)
  const [aiCastingBusy, setAiCastingBusy] = useState(false)
  const [previewBusyKey, setPreviewBusyKey] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [contentStale, setContentStale] = useState(false)
  const [pauseSentenceDraft, setPauseSentenceDraft] = useState<number | null>(null)
  const [pauseParagraphDraft, setPauseParagraphDraft] = useState<number | null>(null)
  const aliveRef = useRef(true)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      controllerRef.current?.abort()
    }
  }, [])

  const effectivePauseSentence = pauseSentenceDraft ?? config?.settings.sentence_pause_ms ?? 220
  const effectivePauseParagraph = pauseParagraphDraft ?? config?.settings.paragraph_pause_ms ?? 480

  const meter = useMemo(() => computeCacheInkMeter(plan, synthesizing), [plan, synthesizing])
  const summary = useMemo(
    () => cloudTtsStatusSummary(plan, { synthesizing, activeStage, readOnly: !canEditCloud }),
    [plan, synthesizing, activeStage, canEditCloud],
  )

  const isOwner = project.access.role === 'owner'
  const effectiveAudioConfigId = isOwner
    ? (config?.settings.audio_config_id ?? null)
    : (selectedAudioConfigId ?? null)
  const activeAudioConfig = useMemo(
    () => (effectiveAudioConfigId !== null ? config?.audio_configs.find((c) => c.id === effectiveAudioConfigId) ?? null : null),
    [config, effectiveAudioConfigId],
  )
  const activeProvider = useMemo(
    () => resolveActiveAudioProvider(config, effectiveAudioConfigId),
    [config, effectiveAudioConfigId],
  )
  const hasAudioModel = config !== null && config.effective_audio_source !== 'none'
  const showModelDetail = modelExpanded || config?.effective_audio_source === 'owner' || config?.effective_audio_source === 'none'

  const voiceBySpeaker = useMemo(() => {
    const map = new Map<string, ReaderCloudTtsVoice>()
    for (const v of config?.voices ?? []) map.set(v.speaker, v)
    return map
  }, [config])

  const roles = useMemo(() => {
    const seen = new Set<string>([NARRATOR_ROLE])
    const ordered: string[] = [NARRATOR_ROLE]
    const add = (r: string) => {
      if (!r || seen.has(r)) return
      seen.add(r)
      ordered.push(r)
    }
    if ((plan?.roles ?? []).includes(DIALOGUE_ROLE) || voiceBySpeaker.has(DIALOGUE_ROLE)) add(DIALOGUE_ROLE)
    for (const r of plan?.roles ?? []) add(r)
    for (const v of config?.voices ?? []) add(v.speaker)
    return ordered
  }, [plan, config, voiceBySpeaker])

  const cueRoleChoices = useMemo(() => {
    const set = new Set<string>([DIALOGUE_ROLE, ...roles.filter((r) => r !== NARRATOR_ROLE)])
    for (const c of plan?.cues ?? []) {
      if (c.speaker && c.speaker !== NARRATOR_ROLE) set.add(c.speaker)
    }
    return Array.from(set)
  }, [roles, plan])

  const effectiveVoiceIdForRole = (role: string): string =>
    resolveInheritedRoleVoice(role, config?.voices ?? [], {
      segments: plan?.segments,
      catalog: config?.voice_catalog,
      effectiveProvider: activeProvider,
    }).voiceId

  const catalogOptionsForRole = (role: string, savedVoiceId: string) => {
    const groups: Array<{ label: string; options: Array<{ value: string; label: string }> }> = []
    const baseOptions: Array<{ value: string; label: string }> = [
      { value: '', label: role === NARRATOR_ROLE ? '跟随模型默认' : '跟随旁白' },
    ]
    const knownInCatalog = savedVoiceId ? findCatalogVoice(config?.voice_catalog ?? [], savedVoiceId) : null
    if (savedVoiceId && !knownInCatalog) {
      baseOptions.push({ value: savedVoiceId, label: `自定义音色：${savedVoiceId}` })
    }
    groups.push({ label: '默认与当前', options: baseOptions })
    for (const group of config?.voice_catalog ?? []) {
      if (!group.voices.length) continue
      groups.push({
        label: group.provider_label,
        options: group.voices.map((v) => ({
          value: v.voice_id,
          label: `${v.label}${v.style ? ` · ${v.style}` : ''}`,
        })),
      })
    }
    groups.push({
      label: '自定义',
      options: [{ value: CUSTOM_VOICE_OPTION, label: '输入自定义音色 ID…' }],
    })
    return groups
  }

  const handleRequestError = async (err: unknown, current: () => boolean) => {
    if (!current()) return
    const text = errorMessage(err)
    setActionError(text)
    if (castingContentChanged(err)) setContentStale(true)
    if (isStaleRevisionError(err)) {
      message.warning('配置已被其他成员更新，已为您刷新最新内容')
      await onReloadAll()
    }
    if (isAuthFailure(err)) await recheckAccess(current)
  }

  const saveConfigUpdate = async (
    patch: Partial<Omit<ReaderCloudTtsConfigUpdate, 'expected_revision'>>,
    successText?: string,
  ) => {
    if (!canEditCloud || !config || !sessionCurrent()) return
    setSavingConfig(true)
    setActionError(null)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      const updated = await readerApi.updateCloudTtsConfig(
        project.id,
        buildCloudTtsConfigPayload(config, isOwner, patch),
        { isCurrent: current },
      )
      if (!current()) return
      onConfigUpdated(updated)
      await onReloadPlan()
      if (successText) message.success(successText)
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (aliveRef.current) setSavingConfig(false)
    }
  }

  const handleVoiceChange = async (role: string, nextValue: string) => {
    if (!canEditCloud || !config) return
    if (nextValue === CUSTOM_VOICE_OPTION) {
      setCustomRole(role)
      setCustomDraft(voiceBySpeaker.get(role)?.voice_id ?? '')
      setCustomError(null)
      return
    }
    const existing = voiceBySpeaker.get(role)
    if (!nextValue) {
      const voices = buildVoiceInputs(config.voices, null, role)
      await saveConfigUpdate({ voices })
      return
    }
    const hit = findCatalogVoice(config.voice_catalog, nextValue)
    const voices = buildVoiceInputs(config.voices, {
      speaker: role,
      voice_id: nextValue,
      voice_label: hit ? hit.voice.label : (existing?.voice_label ?? ''),
      speed: existing?.speed ?? 1.0,
      emotion: existing?.emotion ?? '',
    })
    await saveConfigUpdate({ voices })
  }

  const commitCustomVoice = async (role: string) => {
    if (!canEditCloud || !config) return
    const check = validateCustomVoiceId(customDraft)
    if (!check.valid) {
      setCustomError(check.error)
      return
    }
    setCustomError(null)
    const existing = voiceBySpeaker.get(role)
    const voices = buildVoiceInputs(config.voices, {
      speaker: role,
      voice_id: check.value,
      voice_label: '',
      speed: existing?.speed ?? 1.0,
      emotion: existing?.emotion ?? '',
    })
    setCustomRole(null)
    await saveConfigUpdate({ voices }, '已保存自定义音色')
  }

  const handleVoiceTuningSave = async (role: string, nextSpeed: number, nextEmotion: string) => {
    if (!canEditCloud || !config) return
    const voiceId = effectiveVoiceIdForRole(role)
    if (!voiceId) {
      message.warning('请先为该角色选择音色')
      return
    }
    const existing = voiceBySpeaker.get(role)
    const voices = buildVoiceInputs(config.voices, {
      speaker: role,
      voice_id: existing?.voice_id || voiceId,
      voice_label: existing?.voice_label ?? '',
      speed: Math.min(2, Math.max(0.5, Number(nextSpeed.toFixed(2)))),
      emotion: nextEmotion,
    })
    await saveConfigUpdate({ voices }, '已更新角色语速与情绪')
  }

  const handlePreviewRole = async (role: string) => {
    if (!canEditCloud || !config || !hasAudioModel || !sessionCurrent()) return
    const previewParams = resolveRolePreviewParams(role, SAMPLE_PREVIEW_TEXT, config.voices, {
      segments: plan?.segments,
      catalog: config.voice_catalog,
      effectiveProvider: activeProvider,
    })
    if (!previewParams) {
      message.warning('请先为该角色选择云端音色')
      return
    }
    const key = `role:${role}`
    setPreviewBusyKey(key)
    setActionError(null)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      const res = await readerApi.previewCloudTts(
        project.id,
        chapterId,
        {
          text: previewParams.text,
          voice_id: previewParams.voiceId,
          emotion: previewParams.emotion,
          speed: previewParams.speed,
          ai_config_id: effectiveAudioConfigId,
        },
        { isCurrent: current },
      )
      if (!current()) return
      onStopOtherAudio()
      player.playPreviewUrl(mediaUrl(res.media_object_id))
      message.info(res.cached ? '已命中缓存，零费用试听' : '已试听（新合成 1 句）')
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (aliveRef.current) setPreviewBusyKey(null)
    }
  }

  const handlePreviewCue = async (cue: ChapterCloudTtsCue) => {
    if (!plan || !sessionCurrent()) return
    const matchedSeg = plan.segments.find((s) => s.start >= cue.start && s.start < cue.end) ?? null
    if (matchedSeg?.cached && matchedSeg.media_object_id) {
      onStopOtherAudio()
      player.playPreviewUrl(mediaUrl(matchedSeg.media_object_id))
      return
    }
    if (!canEditCloud || !config || !hasAudioModel) return
    const previewParams = resolveCuePreviewParams(cue, matchedSeg, config.voices, {
      segments: plan.segments,
      catalog: config.voice_catalog,
      effectiveProvider: activeProvider,
    })
    if (!previewParams) {
      message.warning('请先为该角色配置云端音色')
      return
    }
    const key = `cue:${cue.start}`
    setPreviewBusyKey(key)
    setActionError(null)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      const res = await readerApi.previewCloudTts(
        project.id,
        chapterId,
        {
          text: previewParams.text,
          voice_id: previewParams.voiceId,
          emotion: previewParams.emotion,
          speed: previewParams.speed,
          ai_config_id: effectiveAudioConfigId,
        },
        { isCurrent: current },
      )
      if (!current()) return
      onStopOtherAudio()
      player.playPreviewUrl(mediaUrl(res.media_object_id))
      if (!res.cached) await onReloadPlan()
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (aliveRef.current) setPreviewBusyKey(null)
    }
  }

  const handleStartSynthesize = async (playImmediately: boolean) => {
    if (!canEditCloud || !hasAudioModel || !sessionCurrent()) return
    setSynthBusy(true)
    setActionError(null)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      const res = await readerApi.synthesizeChapterCloudTts(
        project.id,
        chapterId,
        {
          content_hash: plan?.content_hash ?? contentHash,
          ai_config_id: effectiveAudioConfigId,
        },
        { isCurrent: current },
      )
      if (!current()) return
      if (res.already_cached || !res.task) {
        await onReloadPlan()
        if (playImmediately) {
          onStopOtherAudio()
          player.start(0)
        } else {
          message.success('本章句段已全部就绪，无需重复合成')
        }
        return
      }
      onTaskStarted(res.task)
      if (playImmediately) {
        onStopOtherAudio()
        player.start(0, { expectSynthesizing: true })
      }
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (aliveRef.current) setSynthBusy(false)
    }
  }

  const handleCueChange = async (cueStart: number, patch: { speaker?: string | null; emotion?: ReaderEmotion }) => {
    if (!canEditCloud || !plan || !sessionCurrent()) return
    setSavingCues(true)
    setActionError(null)
    const current = () => aliveRef.current && sessionCurrent()
    const nextCues = plan.cues.map((c) => {
      if (c.start !== cueStart) {
        return {
          start: c.start,
          speaker: c.speaker,
          emotion: c.emotion,
          source: c.source === 'ai' ? ('ai' as const) : ('manual' as const),
        }
      }
      return {
        start: c.start,
        speaker: patch.speaker !== undefined ? patch.speaker : c.speaker,
        emotion: patch.emotion ?? c.emotion,
        source: 'manual' as const,
      }
    })
    try {
      const updated = await readerApi.updateChapterCloudTtsCues(
        project.id,
        chapterId,
        {
          content_hash: plan.content_hash,
          expected_revision: plan.cues_revision,
          cues: nextCues,
        },
        { isCurrent: current },
      )
      if (!current()) return
      onPlanUpdated(updated)
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (aliveRef.current) setSavingCues(false)
    }
  }

  const handleRunAiCasting = async () => {
    if (!canEditCloud || !plan || !config || !hasText || !sessionCurrent()) return
    if (plan.cues.length > 400) {
      setActionError('本章超过单次可分析的 400 条台词。')
      return
    }
    const candidates = selectAiCastingVoiceCandidates(config.voice_catalog, activeProvider, 128)
    if (!candidates.length) {
      setActionError('当前暂无可供参考的云端推荐音色目录。')
      return
    }
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const current = () => aliveRef.current && controllerRef.current === controller && !controller.signal.aborted && sessionCurrent()
    setAiCastingBusy(true)
    setActionError(null)
    try {
      const aiRes = await readerApi.aiCasting(
        project.id,
        chapterId,
        {
          content_hash: plan.content_hash,
          cues: plan.cues.map(({ start, end }) => ({ start, end })),
          voices: candidates,
          ai_config_id: null,
        },
        controller.signal,
        current,
      )
      if (!current()) return
      if (aiRes.content_hash !== plan.content_hash) {
        setContentStale(true)
        throw new Error('章节正文已变化，请刷新本章后重试。')
      }
      const updatedPlan = await readerApi.updateChapterCloudTtsCues(
        project.id,
        chapterId,
        {
          content_hash: plan.content_hash,
          expected_revision: plan.cues_revision,
          cues: aiRes.cues.map((c) => ({
            start: c.start,
            speaker: c.speaker,
            emotion: c.emotion,
            source: 'ai' as const,
          })),
        },
        { signal: controller.signal, isCurrent: current },
      )
      if (!current()) return
      onPlanUpdated(updatedPlan)

      // 仅对尚未绑定的角色补充 AI 推荐的云端音色，不覆盖用户已手选的音色
      const existingSpeakers = new Set(config.voices.map((v) => v.speaker))
      const additions: ReaderCloudTtsVoiceInput[] = []
      for (const rec of aiRes.voices) {
        if (!existingSpeakers.has(rec.speaker) && rec.voice_id) {
          const hit = findCatalogVoice(config.voice_catalog, rec.voice_id)
          additions.push({
            speaker: rec.speaker,
            voice_id: rec.voice_id,
            voice_label: hit ? hit.voice.label : '',
            speed: 1.0,
            emotion: '',
          })
        }
      }
      if (additions.length) {
        const merged: ReaderCloudTtsVoiceInput[] = [
          ...config.voices.map((v) => ({
            speaker: v.speaker,
            voice_id: v.voice_id,
            voice_label: v.voice_label,
            speed: v.speed,
            emotion: v.emotion,
          })),
          ...additions,
        ]
        const nextConfig = await readerApi.updateCloudTtsConfig(
          project.id,
          buildCloudTtsConfigPayload(config, isOwner, { voices: merged }),
          { signal: controller.signal, isCurrent: current },
        )
        if (current()) {
          onConfigUpdated(nextConfig)
          await onReloadPlan()
        }
      }
      message.success('已完成本章 AI 分角与云端音色匹配')
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
      if (aliveRef.current) setAiCastingBusy(false)
    }
  }

  const handleConfirmCuesAfterStale = async () => {
    if (!canEditCloud || !plan || !sessionCurrent()) return
    setSavingCues(true)
    setActionError(null)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      const updated = await readerApi.updateChapterCloudTtsCues(
        project.id,
        chapterId,
        {
          content_hash: plan.content_hash,
          expected_revision: plan.cues_revision,
          cues: plan.cues.map((c) => ({
            start: c.start,
            speaker: c.speaker,
            emotion: c.emotion,
            source: c.source === 'ai' ? ('ai' as const) : ('manual' as const),
          })),
        },
        { isCurrent: current },
      )
      if (!current()) return
      onPlanUpdated(updated)
      message.success('已按当前正文更新分角方案')
    } catch (err) {
      await handleRequestError(err, current)
    } finally {
      if (aliveRef.current) setSavingCues(false)
    }
  }

  const isPlayingOrWaiting = player.status === 'playing' || player.status === 'waiting'
  const cues = plan?.cues ?? []
  const currentPage = Math.min(cuePage, Math.max(1, Math.ceil(cues.length / CUE_PAGE_SIZE)))
  const pageCues = cues.slice((currentPage - 1) * CUE_PAGE_SIZE, currentPage * CUE_PAGE_SIZE)

  if ((configLoading || planLoading) && !plan) {
    return (
      <div style={{ padding: 32, textAlign: 'center' }}>
        <Spin />
      </div>
    )
  }

  return (
    <div className="reader-cloud-casting-panel">
      {/* 1. 本章语音状态 + 6px 句段缓存进度墨尺 */}
      <section className="reader-section">
        <div className="reader-section-head">
          <h3 className="reader-section-title">本章语音状态</h3>
          <span className="reader-muted reader-tabular">
            {meter.cached} / {meter.total} 句
          </span>
        </div>
        <div
          className="reader-ink-meter"
          role="progressbar"
          aria-label="本章语音缓存进度"
          aria-valuenow={meter.cached}
          aria-valuemin={0}
          aria-valuemax={meter.total}
        >
          <div className="reader-ink-meter-ready" style={{ width: `${(meter.readyRatio * 100).toFixed(2)}%` }} />
          {meter.activeRatio > 0 && (
            <div className="reader-ink-meter-active" style={{ width: `${(meter.activeRatio * 100).toFixed(2)}%` }} />
          )}
        </div>
        <div role="status" style={{ fontSize: 13 }}>
          {summary.title}
        </div>
        {summary.hint && (
          <div className="reader-muted" style={{ marginTop: 4 }}>
            {summary.hint}
          </div>
        )}

        {(planError || actionError) && (
          <div className="reader-notice reader-notice-danger" role="alert">
            <div>{actionError || planError}</div>
            {canEditCloud && (
              <div style={{ marginTop: 6, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <Link to="/settings/ai">前往模型配置</Link>
                {contentStale && (
                  <Button size="small" onClick={() => { setContentStale(false); onReloadChapter() }}>
                    刷新本章
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 主/次操作按钮区（严格按权限矩阵） */}
        <Space wrap style={{ marginTop: 10 }}>
          {canEditCloud ? (
            synthesizing ? (
              <>
                <Button
                  type="primary"
                  icon={<SoundOutlined />}
                  disabled={isPlayingOrWaiting}
                  onClick={() => {
                    onStopOtherAudio()
                    player.start(0)
                  }}
                >
                  {isPlayingOrWaiting ? '跟读中' : '边合成边听'}
                </Button>
                <Button onClick={() => void onCancelSynthesize()}>取消任务</Button>
              </>
            ) : meter.total === 0 ? null : meter.missing === 0 ? (
              <>
                <Button
                  type="primary"
                  icon={isPlayingOrWaiting ? <StopOutlined /> : <SoundOutlined />}
                  onClick={() => {
                    if (isPlayingOrWaiting) {
                      player.stop()
                    } else {
                      onStopOtherAudio()
                      player.start(0)
                    }
                  }}
                >
                  {isPlayingOrWaiting ? '停止播放' : '播放云端语音'}
                </Button>
                <Button size="small" type="text" onClick={() => void onReloadPlan()}>
                  重新核对
                </Button>
              </>
            ) : meter.cached === 0 ? (
              <Button
                type="primary"
                loading={synthBusy}
                disabled={!hasAudioModel || synthBusy}
                onClick={() => void handleStartSynthesize(false)}
              >
                合成整章语音
              </Button>
            ) : (
              <>
                <Button
                  type="primary"
                  loading={synthBusy}
                  disabled={!hasAudioModel || synthBusy}
                  onClick={() => void handleStartSynthesize(false)}
                >
                  补齐剩余 {meter.missing} 句
                </Button>
                <Button
                  loading={synthBusy}
                  disabled={!hasAudioModel || synthBusy}
                  onClick={() => void handleStartSynthesize(true)}
                >
                  边合成边听
                </Button>
              </>
            )
          ) : (
            // viewer 与纯代管非协作者管理员：零写零 AI，已全部就绪时零扣费直听
            meter.total > 0 && meter.missing === 0 && (
              <Button
                type="primary"
                icon={isPlayingOrWaiting ? <StopOutlined /> : <SoundOutlined />}
                onClick={() => {
                  if (isPlayingOrWaiting) {
                    player.stop()
                  } else {
                    onStopOtherAudio()
                    player.start(0)
                  }
                }}
              >
                {isPlayingOrWaiting ? '停止播放' : '播放云端语音'}
              </Button>
            )
          )}
          {player.previewing && (
            <Button size="small" icon={<StopOutlined />} onClick={player.stop}>
              停止试听
            </Button>
          )}
        </Space>
      </section>

      {/* 2. 音频模型与停顿（仅 canEditCloud 可见） */}
      {canEditCloud && config && (
        <section className="reader-section">
          <div className="reader-section-head">
            <h3 className="reader-section-title">音频模型与停顿</h3>
            <Button
              size="small"
              type="text"
              onClick={() => setModelExpanded((prev) => !prev)}
              aria-expanded={showModelDetail}
            >
              {showModelDetail ? '收起' : '展开'}
            </Button>
          </div>
          {config.effective_audio_source === 'own' && (
            <div className="reader-muted">
              当前：{activeAudioConfig ? `${activeAudioConfig.name}（${activeAudioConfig.model}）` : (config.effective_config_label || config.effective_model || '默认音频模型')}（使用本人配置）
            </div>
          )}
          {config.effective_audio_source === 'owner' && (
            <div className="reader-notice reader-notice-warn">
              当前使用作者授权的默认音频模型（{config.effective_config_label || config.effective_model || '默认配置'}），本次合成可能产生作者费用。
            </div>
          )}
          {config.effective_audio_source === 'none' && (
            <div className="reader-notice reader-notice-warn">
              当前没有可用的云端音频模型。请先前往 <Link to="/settings/ai">模型配置</Link> 添加音频模型后使用合成与试听。
            </div>
          )}

          {showModelDetail && (
            <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {config.audio_configs.length > 0 && (
                <div>
                  <div className="reader-muted" style={{ marginBottom: 4 }}>
                    {isOwner ? '作品音频模型' : '本人音频模型（仅本地生效，不影响作品配置）'}
                  </div>
                  <Select<number | 'default'>
                    style={{ width: '100%' }}
                    aria-label={isOwner ? '作品音频模型' : '本人音频模型'}
                    disabled={savingConfig}
                    value={effectiveAudioConfigId ?? 'default'}
                    onChange={(val) => {
                      const nextId = val === 'default' ? null : val
                      if (isOwner) {
                        void saveConfigUpdate({ audio_config_id: nextId }, '已更新音频模型')
                      } else {
                        onSelectLocalAudioConfig?.(nextId)
                      }
                    }}
                    options={[
                      { value: 'default', label: '跟随默认音频配置' },
                      ...config.audio_configs.map((c) => ({
                        value: c.id,
                        label: `${c.name}（${c.model}）${c.is_default ? ' · 默认' : ''}`,
                      })),
                    ]}
                  />
                </div>
              )}
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div>
                  <div className="reader-muted" style={{ marginBottom: 4 }}>句间停顿（毫秒）</div>
                  <InputNumber
                    min={0}
                    max={2000}
                    step={20}
                    precision={0}
                    size="small"
                    value={effectivePauseSentence}
                    onChange={(v) => setPauseSentenceDraft(typeof v === 'number' ? Math.round(v) : 220)}
                    disabled={savingConfig}
                  />
                </div>
                <div>
                  <div className="reader-muted" style={{ marginBottom: 4 }}>段间停顿（毫秒）</div>
                  <InputNumber
                    min={0}
                    max={3000}
                    step={40}
                    precision={0}
                    size="small"
                    value={effectivePauseParagraph}
                    onChange={(v) => setPauseParagraphDraft(typeof v === 'number' ? Math.round(v) : 480)}
                    disabled={savingConfig}
                  />
                </div>
                <Button
                  size="small"
                  loading={savingConfig}
                  disabled={
                    effectivePauseSentence === config.settings.sentence_pause_ms
                    && effectivePauseParagraph === config.settings.paragraph_pause_ms
                  }
                  onClick={() =>
                    void saveConfigUpdate(
                      {
                        sentence_pause_ms: effectivePauseSentence,
                        paragraph_pause_ms: effectivePauseParagraph,
                      },
                      '已保存停顿时长',
                    ).then(() => {
                      setPauseSentenceDraft(null)
                      setPauseParagraphDraft(null)
                    })
                  }
                >
                  保存停顿
                </Button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 3. 角色云端音色（全书共享） */}
      <section className="reader-section">
        <div className="reader-section-head">
          <h3 className="reader-section-title">角色云端音色（全书共享）</h3>
        </div>
        {canEditCloud && config ? (
          <div>
            {roles.map((role) => {
              const saved = voiceBySpeaker.get(role)
              const savedVoiceId = saved?.voice_id ?? ''
              const roleLabel = readerRoleLabel(role)
              const isCustomEditing = customRole === role
              const isExpanded = expandedRole === role
              const effectiveVoice = effectiveVoiceIdForRole(role)
              return (
                <div key={role} className="reader-cloud-voice-row">
                  <div className="reader-cloud-voice-main">
                    <span className="reader-cloud-voice-name" title={roleLabel}>
                      {roleLabel}
                    </span>
                    <div className="reader-cloud-voice-selector" style={{ minWidth: 0 }}>
                      {isCustomEditing ? (
                        <div>
                          <div className="reader-cloud-custom-input">
                            <Input
                              size="small"
                              maxLength={MAX_CUSTOM_VOICE_ID_LENGTH}
                              placeholder="输入自定义音色 ID"
                              aria-label={`${roleLabel}自定义音色 ID`}
                              value={customDraft}
                              onChange={(e) => {
                                setCustomDraft(e.target.value)
                                if (customError) setCustomError(null)
                              }}
                              onPressEnter={() => void commitCustomVoice(role)}
                              onBlur={() => {
                                if (customDraft.trim()) void commitCustomVoice(role)
                              }}
                            />
                            <Button size="small" onMouseDown={(e) => e.preventDefault()} onClick={() => setCustomRole(null)}>
                              预设
                            </Button>
                          </div>
                          {customError && (
                            <div className="reader-muted" style={{ marginTop: 2 }}>
                              {customError}
                            </div>
                          )}
                        </div>
                      ) : (
                        <Select
                          size="small"
                          style={{ width: '100%' }}
                          aria-label={`${roleLabel}云端音色`}
                          disabled={savingConfig}
                          value={savedVoiceId}
                          onChange={(val) => void handleVoiceChange(role, val)}
                          options={catalogOptionsForRole(role, savedVoiceId)}
                        />
                      )}
                    </div>
                    <div className="reader-cloud-voice-actions">
                      <Button
                        size="small"
                        aria-label={`试听${roleLabel}`}
                        loading={previewBusyKey === `role:${role}`}
                        disabled={!hasAudioModel || !effectiveVoice || previewBusyKey !== null}
                        onClick={() => void handlePreviewRole(role)}
                      >
                        试听
                      </Button>
                      <Button
                        size="small"
                        type="text"
                        aria-label={`展开${roleLabel}语速与情绪`}
                        aria-expanded={isExpanded}
                        icon={isExpanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
                        onClick={() => setExpandedRole(isExpanded ? null : role)}
                      />
                    </div>
                  </div>
                  {isExpanded && (
                    <VoiceTuningRow
                      key={`${role}:${saved?.speed ?? 1}:${saved?.emotion ?? ''}`}
                      role={role}
                      speed={saved?.speed ?? 1.0}
                      emotion={saved?.emotion ?? ''}
                      disabled={savingConfig}
                      onSave={(speed, emotion) => void handleVoiceTuningSave(role, speed, emotion)}
                    />
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          // 只读视图：展示已绑定的角色音色，绝不渲染写入控件
          <div>
            {(config?.voices.length ?? 0) > 0 ? (
              config!.voices.map((v) => {
                const hit = findCatalogVoice(config?.voice_catalog ?? [], v.voice_id)
                return (
                  <div key={v.speaker} className="reader-cloud-voice-row">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span>{readerRoleLabel(v.speaker)}</span>
                      <span className="reader-muted">{hit ? hit.voice.label : (v.voice_label || `自定义音色：${v.voice_id}`)}</span>
                    </div>
                  </div>
                )
              })
            ) : (
              <Typography.Text type="secondary">作品尚未单独配置角色云端音色。</Typography.Text>
            )}
          </div>
        )}
      </section>

      {/* 4. 本章台词与 AI 分角（仅 canEditCloud 可编辑与触发 AI 分角） */}
      {canEditCloud && plan && (
        <section className="reader-section">
          <div className="reader-section-head">
            <h3 className="reader-section-title">本章台词与 AI 分角</h3>
            <Button
              size="small"
              loading={aiCastingBusy}
              disabled={!hasText || aiCastingBusy || savingCues}
              onClick={() => void handleRunAiCasting()}
            >
              AI 分角
            </Button>
          </div>

          {summary.staleNotice && (
            <div className="reader-notice reader-notice-warn">
              <div>{summary.staleNotice}</div>
              <Space style={{ marginTop: 6 }}>
                <Button size="small" loading={savingCues} onClick={() => void handleConfirmCuesAfterStale()}>
                  重新核对台词
                </Button>
              </Space>
            </div>
          )}

          {cues.length > 0 ? (
            <>
              <ol className="reader-cloud-cue-list" start={(currentPage - 1) * CUE_PAGE_SIZE + 1}>
                {pageCues.map((cue, idx) => {
                  const seq = (currentPage - 1) * CUE_PAGE_SIZE + idx + 1
                  const matchedSeg = plan.segments.find((s) => s.start >= cue.start && s.start < cue.end) ?? null
                  const isCached = Boolean(matchedSeg?.cached && matchedSeg.media_object_id)
                  const canPreviewCue = isCached || (hasAudioModel && previewBusyKey === null)
                  return (
                    <li key={cue.start} className="reader-cloud-cue-item">
                      <p className="reader-cloud-cue-text">
                        {seq}. {cue.text}
                      </p>
                      <div className="reader-cloud-cue-controls">
                        <Select<string>
                          size="small"
                          style={{ minWidth: 112 }}
                          aria-label={`第 ${seq} 句说话人`}
                          disabled={savingCues}
                          value={cue.speaker ?? DIALOGUE_ROLE}
                          onChange={(val) => {
                            if (val === '__new_role__') {
                              setAddingRoleForCue(cue.start)
                              setNewRoleName('')
                            } else {
                              void handleCueChange(cue.start, { speaker: val === DIALOGUE_ROLE ? null : val })
                            }
                          }}
                          options={[
                            ...cueRoleChoices.map((r) => ({ value: r, label: readerRoleLabel(r) })),
                            { value: '__new_role__', label: '新增角色…' },
                          ]}
                        />
                        <Select<ReaderEmotion>
                          size="small"
                          style={{ minWidth: 84 }}
                          aria-label={`第 ${seq} 句情绪`}
                          disabled={savingCues}
                          value={cue.emotion}
                          onChange={(val) => void handleCueChange(cue.start, { emotion: val })}
                          options={READER_EMOTIONS.map((e) => ({ value: e, label: READER_EMOTION_LABELS[e] }))}
                        />
                        <Button
                          size="small"
                          loading={previewBusyKey === `cue:${cue.start}`}
                          disabled={!canPreviewCue}
                          title={isCached ? '已缓存，零费用试听' : '未缓存，试听将合成 1 句'}
                          onClick={() => void handlePreviewCue(cue)}
                        >
                          试听这句
                        </Button>
                        <span className="reader-muted">{isCached ? '已缓存' : '需合成 1 句'}</span>
                      </div>
                      {addingRoleForCue === cue.start && (
                        <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                          <Input
                            size="small"
                            maxLength={64}
                            placeholder="输入新角色名"
                            value={newRoleName}
                            onChange={(e) => setNewRoleName(e.target.value)}
                            onPressEnter={() => {
                              const trimmed = newRoleName.trim()
                              if (trimmed) {
                                setAddingRoleForCue(null)
                                void handleCueChange(cue.start, { speaker: trimmed })
                              }
                            }}
                          />
                          <Button
                            size="small"
                            type="primary"
                            disabled={!newRoleName.trim()}
                            onClick={() => {
                              const trimmed = newRoleName.trim()
                              if (trimmed) {
                                setAddingRoleForCue(null)
                                void handleCueChange(cue.start, { speaker: trimmed })
                              }
                            }}
                          >
                            确定
                          </Button>
                          <Button size="small" onClick={() => setAddingRoleForCue(null)}>
                            取消
                          </Button>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
              {cues.length > CUE_PAGE_SIZE && (
                <Pagination
                  simple
                  size="small"
                  current={currentPage}
                  pageSize={CUE_PAGE_SIZE}
                  total={cues.length}
                  showSizeChanger={false}
                  onChange={setCuePage}
                />
              )}
            </>
          ) : (
            <Typography.Text type="secondary">本章未识别到引号台词，正文由旁白朗读。</Typography.Text>
          )}
        </section>
      )}
    </div>
  )
}

function VoiceTuningRow({
  role,
  speed,
  emotion,
  disabled,
  onSave,
}: {
  role: string
  speed: number
  emotion: string
  disabled: boolean
  onSave: (speed: number, emotion: string) => void
}) {
  const [speedDraft, setSpeedDraft] = useState(speed)
  const [emotionDraft, setEmotionDraft] = useState(emotion)
  const dirty = speedDraft !== speed || emotionDraft !== emotion

  return (
    <div className="reader-cloud-voice-extra">
      <div className="reader-cloud-voice-extra-row">
        <span className="reader-muted">默认合成语速（0.5–2.0）</span>
        <InputNumber
          size="small"
          min={0.5}
          max={2.0}
          step={0.05}
          aria-label={`${readerRoleLabel(role)}默认合成语速`}
          value={speedDraft}
          disabled={disabled}
          onChange={(v) => setSpeedDraft(typeof v === 'number' ? v : 1.0)}
        />
      </div>
      <div className="reader-muted">修改默认语速会更新该角色后续待合成句段</div>
      <div className="reader-cloud-voice-extra-row">
        <span className="reader-muted">固定情绪</span>
        <Select<string>
          size="small"
          style={{ minWidth: 132 }}
          aria-label={`${readerRoleLabel(role)}固定情绪`}
          value={emotionDraft}
          disabled={disabled}
          onChange={setEmotionDraft}
          options={[
            { value: '', label: '跟随台词情绪' },
            ...READER_EMOTIONS.map((e) => ({ value: e, label: READER_EMOTION_LABELS[e] })),
          ]}
        />
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button size="small" type="primary" disabled={!dirty || disabled} onClick={() => onSave(speedDraft, emotionDraft)}>
          应用设置
        </Button>
      </div>
    </div>
  )
}

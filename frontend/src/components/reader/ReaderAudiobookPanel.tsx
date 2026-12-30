import { DeleteOutlined, DownloadOutlined, SoundOutlined, StopOutlined } from '@ant-design/icons'
import { App, Button, Checkbox, Popconfirm, Radio, Segmented, Space, Spin, Switch, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorMessage } from '../../api/client'
import { audiobookSubtitleUrl, mediaUrl, readerApi } from '../../api/reader'
import { hasTaskIdentity, subscribeTask, taskApi } from '../../api/tasks'
import type { AudiobookExport, AudiobookFormat, ChapterCloudTtsSummaryItem } from '../../api/types'
import { useTasksStore } from '../../stores/tasks'
import {
  AUDIOBOOK_FORMAT_OPTIONS,
  AUDIOBOOK_STATUS_LABELS,
  audiobookChapterCacheLabel,
  audiobookFormatShortLabel,
  formatAudioDuration,
  groupCloudTtsChapters,
} from '../../utils/readerCloudTts'

export interface ReaderAudiobookPanelProps {
  projectId: number
  currentChapterId: number
  canUseAI: boolean
  hasAudioModel: boolean
  audioConfigId: number | null
  currentUserId: number | null
  canEditContent: boolean
  activePreviewId: number | null
  onPreviewOpen: (exportId: number | null) => void
  onStopMainPlayers: () => void
  sessionCurrent: () => boolean
  recheckAccess: (current: () => boolean) => Promise<void>
}

interface LiveTaskProgress {
  progress: number
  stage: string
}

/** 阅读器有声书导出面板：单章/多章选择、MP3/M4B 与 SRT/LRC 字幕导出、历史记录在线试听与管理。 */
export default function ReaderAudiobookPanel({
  projectId,
  currentChapterId,
  canUseAI,
  hasAudioModel,
  audioConfigId,
  currentUserId,
  canEditContent,
  activePreviewId,
  onPreviewOpen,
  onStopMainPlayers,
  sessionCurrent,
  recheckAccess,
}: ReaderAudiobookPanelProps) {
  const { message } = App.useApp()
  const trackTask = useTasksStore((s) => s.track)
  const [scopeMode, setScopeMode] = useState<'current' | 'multi'>('current')
  const [selectedIds, setSelectedIds] = useState<number[]>([currentChapterId])
  const [format, setFormat] = useState<AudiobookFormat>('mp3')
  const [includeSpeaker, setIncludeSpeaker] = useState(true)
  const [synthesizeMissingOverride, setSynthesizeMissingOverride] = useState<boolean | null>(null)
  const [chapters, setChapters] = useState<ChapterCloudTtsSummaryItem[]>([])
  const [exportsList, setExportsList] = useState<AudiobookExport[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [cancellingId, setCancellingId] = useState<number | null>(null)
  const [liveProgress, setLiveProgress] = useState<Record<number, LiveTaskProgress>>({})
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const fetchLatest = useCallback(async (isCurrent: () => boolean) => {
    try {
      const [summaryList, list] = await Promise.all([
        readerApi.cloudTtsChaptersSummary(projectId, { isCurrent }),
        readerApi.listAudiobooks(projectId, { isCurrent }),
      ])
      if (!isCurrent()) return
      setChapters(summaryList)
      setExportsList(list)
      setLoadError(null)
    } catch (err) {
      if (!isCurrent()) return
      setLoadError(errorMessage(err))
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        await recheckAccess(isCurrent)
      }
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [projectId, recheckAccess])

  const loadData = useCallback(async (showSpin = false) => {
    const current = () => aliveRef.current && sessionCurrent()
    if (showSpin) setLoading(true)
    await fetchLatest(current)
  }, [fetchLatest, sessionCurrent])

  useEffect(() => {
    let active = true
    const current = () => active && aliveRef.current && sessionCurrent()
    void fetchLatest(current)
    return () => { active = false }
  }, [fetchLatest, sessionCurrent])

  // 监听进行中的导出任务（优先 SSE 订阅本人任务，同时兜底轮询同步终态）
  const activeExports = useMemo(
    () => exportsList.filter((item) => item.status === 'queued' || item.status === 'running'),
    [exportsList],
  )
  const activeKey = activeExports.map((e) => `${e.id}:${e.task_id ?? ''}:${e.task_key ?? ''}:${e.status}`).join(',')

  useEffect(() => {
    if (!activeExports.length) return
    const controller = new AbortController()
    const current = () => aliveRef.current && !controller.signal.aborted && sessionCurrent()

    for (const item of activeExports) {
      if (item.task_id !== null && hasTaskIdentity({ id: item.task_id, task_key: item.task_key })) {
        const identity = { id: item.task_id, task_key: item.task_key }
        void subscribeTask(
          identity,
          {
            onSnapshot: (t) => {
              if (!current() || !t) return
              setLiveProgress((prev) => ({ ...prev, [item.id]: { progress: t.progress, stage: t.stage } }))
            },
            onProgress: (p) => {
              if (!current()) return
              setLiveProgress((prev) => ({ ...prev, [item.id]: { progress: p.progress, stage: p.stage } }))
            },
          },
          controller.signal,
        )
          .then(() => {
            if (current()) void loadData(false)
          })
          .catch(() => {
            // 非本人任务或断线由定时刷新兜底
          })
      }
    }

    const timer = window.setInterval(() => {
      if (current()) void loadData(false)
    }, 3000)

    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [activeKey, activeExports, loadData, sessionCurrent])

  const effectiveChapterIds = useMemo(() => {
    if (scopeMode === 'current') return [currentChapterId]
    const valid = new Set(chapters.map((c) => c.chapter_id))
    return selectedIds.filter((id) => valid.has(id))
  }, [scopeMode, currentChapterId, chapters, selectedIds])

  const selectedSummaries = useMemo(() => {
    const picked = new Set(effectiveChapterIds)
    return chapters.filter((c) => picked.has(c.chapter_id))
  }, [chapters, effectiveChapterIds])

  const totalMissingSegments = useMemo(
    () => selectedSummaries.reduce((sum, c) => sum + c.missing_segments, 0),
    [selectedSummaries],
  )
  const totalMissingChars = useMemo(
    () => selectedSummaries.reduce((sum, c) => sum + c.estimated_missing_chars, 0),
    [selectedSummaries],
  )

  const canAutoSynthesize = canUseAI && hasAudioModel
  const effectiveSynthesizeMissing = canAutoSynthesize && (synthesizeMissingOverride ?? true)
  const blockedByMissing = totalMissingSegments > 0 && !effectiveSynthesizeMissing
  const volumeGroups = useMemo(() => groupCloudTtsChapters(chapters), [chapters])

  const handleToggleChapter = (chapterId: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(chapterId)
      else next.delete(chapterId)
      return chapters.filter((c) => next.has(c.chapter_id)).map((c) => c.chapter_id)
    })
  }

  const handleExport = async () => {
    if (!effectiveChapterIds.length || blockedByMissing || !sessionCurrent()) return
    setSubmitting(true)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      const res = await readerApi.createAudiobook(
        projectId,
        {
          chapter_ids: effectiveChapterIds,
          format,
          synthesize_missing: effectiveSynthesizeMissing,
          include_speaker_in_subtitles: includeSpeaker,
          ai_config_id: effectiveSynthesizeMissing ? audioConfigId : null,
        },
        { isCurrent: current },
      )
      if (!current()) return
      trackTask(res.task)
      setExportsList((prev) => [res.export, ...prev.filter((item) => item.id !== res.export.id)])
      message.success(`已开始生成 ${audiobookFormatShortLabel(format)} 有声书`)
    } catch (err) {
      if (!current()) return
      message.error(errorMessage(err))
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        await recheckAccess(current)
      }
    } finally {
      if (aliveRef.current) setSubmitting(false)
    }
  }

  const handleCancelExport = async (record: AudiobookExport) => {
    if (record.task_id === null || !hasTaskIdentity({ id: record.task_id, task_key: record.task_key })) return
    setCancellingId(record.id)
    try {
      const updated = await taskApi.cancel({ id: record.task_id, task_key: record.task_key })
      trackTask(updated)
      message.info('已请求取消有声书生成')
      await loadData(false)
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      if (aliveRef.current) setCancellingId(null)
    }
  }

  const handleDeleteExport = async (record: AudiobookExport) => {
    if (!sessionCurrent()) return
    setDeletingId(record.id)
    const current = () => aliveRef.current && sessionCurrent()
    try {
      await readerApi.deleteAudiobook(projectId, record.id, { isCurrent: current })
      if (!current()) return
      if (activePreviewId === record.id) onPreviewOpen(null)
      setExportsList((prev) => prev.filter((item) => item.id !== record.id))
      message.success('已删除导出记录')
    } catch (err) {
      if (current()) message.error(errorMessage(err))
    } finally {
      if (aliveRef.current) setDeletingId(null)
    }
  }

  const formatShort = audiobookFormatShortLabel(format)
  const submitLabel =
    totalMissingSegments > 0 && effectiveSynthesizeMissing
      ? `补齐 ${totalMissingSegments} 句并导出 ${formatShort}（${effectiveChapterIds.length} 章）`
      : `导出 ${formatShort} 有声书（${effectiveChapterIds.length} 章）`

  if (loading && !chapters.length && !exportsList.length) {
    return (
      <div style={{ padding: 32, textAlign: 'center' }}>
        <Spin />
      </div>
    )
  }

  return (
    <div className="reader-audiobook-panel">
      {loadError && (
        <div className="reader-notice reader-notice-danger" role="alert">
          {loadError}
        </div>
      )}

      {/* 1. 导出范围 */}
      <section className="reader-section">
        <div className="reader-section-head">
          <h3 className="reader-section-title">导出范围</h3>
          <Segmented<'current' | 'multi'>
            size="small"
            value={scopeMode}
            onChange={(val) => {
              setScopeMode(val)
              if (val === 'multi' && selectedIds.length === 0) setSelectedIds([currentChapterId])
            }}
            options={[
              { value: 'current', label: '当前章节' },
              { value: 'multi', label: '多章合并' },
            ]}
          />
        </div>

        {scopeMode === 'multi' && (
          <div>
            <Space size={8} style={{ marginTop: 4 }}>
              <Button size="small" onClick={() => setSelectedIds(chapters.map((c) => c.chapter_id))}>
                全选
              </Button>
              <Button
                size="small"
                onClick={() =>
                  setSelectedIds(chapters.filter((c) => c.total_segments > 0 && c.missing_segments === 0).map((c) => c.chapter_id))
                }
              >
                仅已全部就绪
              </Button>
              <span className="reader-muted reader-tabular">已选 {effectiveChapterIds.length} 章</span>
            </Space>
            <div className="reader-audiobook-chapters">
              {volumeGroups.map((group, idx) => (
                <div key={idx}>
                  {group.label && <div className="reader-audiobook-volume">{group.label}</div>}
                  {group.items.map((item) => {
                    const checked = effectiveChapterIds.includes(item.chapter_id)
                    return (
                      <div key={item.chapter_id} className="reader-audiobook-chapter-row">
                        <Checkbox
                          checked={checked}
                          onChange={(e) => handleToggleChapter(item.chapter_id, e.target.checked)}
                        />
                        <span className="reader-audiobook-chapter-title" title={`第 ${item.chapter_no} 章 ${item.title}`}>
                          第 {item.chapter_no} 章{item.title ? ` ${item.title}` : ''}
                        </span>
                        <span className="reader-muted reader-tabular">{item.word_count.toLocaleString('zh-CN')} 字</span>
                        <span className="reader-muted reader-tabular" style={{ minWidth: 58 }}>
                          {audiobookChapterCacheLabel(item)}
                        </span>
                      </div>
                    )
                  })}
                </div>
              ))}
              {!chapters.length && (
                <div style={{ padding: 12 }}>
                  <Typography.Text type="secondary">暂无可导出的已写章节。</Typography.Text>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 2. 格式与选项 */}
      <section className="reader-section">
        <div className="reader-section-head">
          <h3 className="reader-section-title">音频格式</h3>
        </div>
        <Radio.Group
          value={format}
          onChange={(e) => setFormat(e.target.value as AudiobookFormat)}
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          {AUDIOBOOK_FORMAT_OPTIONS.map((opt) => (
            <Radio key={opt.value} value={opt.value}>
              <div>
                <div>{opt.label}</div>
                <div className="reader-muted">{opt.description}</div>
              </div>
            </Radio>
          ))}
        </Radio.Group>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 14 }}>
          <div>
            <div>字幕包含说话人前缀</div>
            <div className="reader-muted">示例：【林夏】别怕。</div>
          </div>
          <Switch checked={includeSpeaker} onChange={setIncludeSpeaker} aria-label="字幕包含说话人前缀" />
        </div>

        <div style={{ marginTop: 12 }}>
          <Checkbox
            checked={effectiveSynthesizeMissing}
            disabled={!canAutoSynthesize}
            onChange={(e) => setSynthesizeMissingOverride(e.target.checked)}
          >
            导出前自动补齐未合成句段
            {totalMissingSegments > 0 && (
              <span className="reader-muted">
                （预计 {totalMissingSegments} 句，约 {totalMissingChars.toLocaleString('zh-CN')} 字）
              </span>
            )}
          </Checkbox>
          {!canUseAI && (
            <div className="reader-muted" style={{ marginTop: 4, paddingLeft: 24 }}>
              需由作者或编辑者先完成语音合成；您可直接零费用导出已全部就绪的章节。
            </div>
          )}
          {canUseAI && !hasAudioModel && (
            <div className="reader-muted" style={{ marginTop: 4, paddingLeft: 24 }}>
              尚未配置可用音频模型，当前仅可直接导出已全部就绪的章节。
            </div>
          )}
        </div>

        {blockedByMissing && (
          <div className="reader-notice reader-notice-warn">
            所选章节含未合成句段。请联系作者或编辑者先完成语音合成，或只勾选已就绪章节。
          </div>
        )}

        <div style={{ marginTop: 14 }}>
          <Button
            type="primary"
            block
            loading={submitting}
            disabled={effectiveChapterIds.length === 0 || blockedByMissing || submitting}
            onClick={() => void handleExport()}
          >
            {submitLabel}
          </Button>
        </div>
      </section>

      {/* 3. 导出记录 */}
      <section className="reader-section">
        <div className="reader-section-head">
          <h3 className="reader-section-title">导出记录</h3>
          <Button size="small" type="text" onClick={() => void loadData(false)}>
            刷新
          </Button>
        </div>

        {exportsList.length === 0 ? (
          <Typography.Text type="secondary">还没有导出记录。</Typography.Text>
        ) : (
          exportsList.map((rec) => {
            const live = liveProgress[rec.id]
            const isRunning = rec.status === 'queued' || rec.status === 'running'
            const progress = live?.progress ?? (rec.status === 'running' ? 15 : 0)
            const stage = live?.stage || (rec.status === 'queued' ? '排队中，等待音频合成' : '正在生成有声书')
            const isPreviewOpen = activePreviewId === rec.id && rec.status === 'succeeded' && !!rec.audio_object_id
            const canDelete =
              !isRunning
              && (canEditContent || (currentUserId !== null && rec.created_by_user_id === currentUserId))
            const canCancel =
              isRunning
              && rec.task_id !== null
              && hasTaskIdentity({ id: rec.task_id, task_key: rec.task_key })

            return (
              <div key={rec.id} className="reader-audiobook-record">
                <div className="reader-audiobook-record-head">
                  <span className="reader-audiobook-record-title" title={rec.title}>
                    {rec.title}（{audiobookFormatShortLabel(rec.format)}）
                  </span>
                  {rec.duration_ms !== null && (
                    <span className="reader-muted reader-tabular">{formatAudioDuration(rec.duration_ms)}</span>
                  )}
                  <span className="reader-muted reader-tabular">
                    {isRunning && rec.status === 'running' ? `生成中 ${progress}%` : AUDIOBOOK_STATUS_LABELS[rec.status]}
                  </span>
                </div>

                {isRunning && (
                  <div style={{ marginTop: 6 }}>
                    <div className="reader-ink-meter" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                      <div className="reader-ink-meter-ready" style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} />
                      <div className="reader-ink-meter-active" style={{ width: `${Math.max(0, Math.min(15, 100 - progress))}%` }} />
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span className="reader-muted">{stage}</span>
                      {canCancel && (
                        <Button
                          size="small"
                          loading={cancellingId === rec.id}
                          onClick={() => void handleCancelExport(rec)}
                        >
                          取消
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {rec.status === 'failed' && rec.error_detail && (
                  <div className="reader-notice reader-notice-danger">{rec.error_detail}</div>
                )}

                <div className="reader-audiobook-record-actions">
                  {rec.status === 'succeeded' && rec.audio_object_id && (
                    <>
                      <Button
                        size="small"
                        icon={isPreviewOpen ? <StopOutlined /> : <SoundOutlined />}
                        onClick={() => {
                          if (isPreviewOpen) {
                            onPreviewOpen(null)
                          } else {
                            onStopMainPlayers()
                            onPreviewOpen(rec.id)
                          }
                        }}
                      >
                        {isPreviewOpen ? '收起试听' : '试听'}
                      </Button>
                      <Button
                        size="small"
                        icon={<DownloadOutlined />}
                        href={mediaUrl(rec.audio_object_id, true)}
                        download
                      >
                        下载音频
                      </Button>
                    </>
                  )}
                  {rec.status === 'succeeded' && rec.has_srt && (
                    <Button size="small" href={audiobookSubtitleUrl(projectId, rec.id, 'srt')} download>
                      SRT 字幕
                    </Button>
                  )}
                  {rec.status === 'succeeded' && rec.has_lrc && (
                    <Button size="small" href={audiobookSubtitleUrl(projectId, rec.id, 'lrc')} download>
                      LRC 字幕
                    </Button>
                  )}
                  {canDelete && (
                    <Popconfirm
                      title="删除这条导出记录？"
                      description="服务器上的音频文件将一并清理并释放空间。"
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void handleDeleteExport(rec)}
                    >
                      <Button size="small" danger type="text" icon={<DeleteOutlined />} loading={deletingId === rec.id}>
                        删除
                      </Button>
                    </Popconfirm>
                  )}
                </div>

                {isPreviewOpen && rec.audio_object_id && (
                  <div className="reader-audiobook-preview-bar">
                    <audio
                      controls
                      autoPlay
                      src={mediaUrl(rec.audio_object_id)}
                      onPlay={onStopMainPlayers}
                    />
                  </div>
                )}
              </div>
            )
          })
        )}
      </section>
    </div>
  )
}

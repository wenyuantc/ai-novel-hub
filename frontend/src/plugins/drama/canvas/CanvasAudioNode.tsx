import {
  CommentOutlined,
  CopyOutlined,
  DeleteOutlined,
  HistoryOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusCircleOutlined,
  PlusOutlined,
  SoundOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { Handle, Position, useConnection, type NodeProps } from '@xyflow/react'
import { Button, Input, InputNumber, Progress, Radio, Select, Switch, Tag, Tooltip } from 'antd'
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { buildUrl } from '../../../api/client'
import { usePalette } from '../../../theme/usePalette'
import { CanvasNodeResizer } from './CanvasNodeResizer'
import { formatTimecodeMs } from './comments'
import { applyPendingReviewSeek, createReviewSeekState, queueReviewSeek } from './mediaReview'
import {
  AUDIO_BGM_STYLE_OPTIONS,
  AUDIO_EMOTION_OPTIONS,
  AUDIO_MODE_LABELS,
  AUDIO_SFX_STYLE_OPTIONS,
  AUDIO_SPEED_OPTIONS,
  AUDIO_VOICE_OPTIONS,
  buildAudioModeSwitchSettings,
  resolveAudioNodeMode,
  resolveAudioResultMode,
} from './model'
import { CanvasNodeActionContext, type BusinessFlowNode } from './nodeContext'
import type { AudioNodeMode } from './types'

const DEFAULT_WAVEFORM = [
  0.2, 0.35, 0.55, 0.42, 0.72, 0.85, 0.5, 0.32, 0.64, 0.9, 0.78, 0.45, 0.3, 0.62, 0.82, 0.54,
  0.38, 0.74, 0.92, 0.68, 0.4, 0.28, 0.58, 0.76, 0.6, 0.36, 0.48, 0.7, 0.52, 0.34, 0.24, 0.18,
]

const MODE_TAG_COLOR: Record<AudioNodeMode, string> = {
  tts: 'magenta',
  bgm: 'purple',
  sfx: 'cyan',
}

function sanitizeStyleTags(raw: string[]): string[] | undefined {
  const cleaned = raw
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 40)
    .slice(0, 10)
  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined
}

function formatDurationSec(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`
}

function readWaveform(params: Record<string, unknown> | undefined): number[] {
  const raw = params?.waveform
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_WAVEFORM
  return raw.slice(0, 48).map((v) => {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : 0.25
    return Math.max(0.08, Math.min(1, n))
  })
}

function areAudioNodePropsEqual(
  prev: NodeProps<BusinessFlowNode>,
  next: NodeProps<BusinessFlowNode>,
): boolean {
  return (
    prev.selected === next.selected &&
    prev.data.node === next.data.node &&
    prev.data.taskState === next.data.taskState &&
    prev.data.submitting === next.data.submitting &&
    prev.data.incomingTextCount === next.data.incomingTextCount &&
    prev.data.outgoingCount === next.data.outgoingCount
  )
}

export const AudioCanvasNode = memo(function AudioCanvasNode({
  data,
  selected,
}: NodeProps<BusinessFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const palette = usePalette()
  const { node, taskState, submitting, incomingTextCount } = data
  const { capabilities } = actions

  const conn = useConnection((c) => ({
    inProgress: c.inProgress,
    fromNodeId: c.fromNode?.id ?? null,
    fromHandleType: c.fromHandle?.type ?? null,
  }))
  const connActive = Boolean(conn.inProgress && conn.fromNodeId && conn.fromNodeId !== node.id)
  const fromType = conn.fromHandleType === 'target' ? 'target' : 'source'
  const connOk = connActive ? actions.canConnectFrom(conn.fromNodeId!, node.id, fromType) : false
  const isValidTarget = connActive && fromType === 'source' && connOk
  const isValidSource = connActive && fromType === 'target' && connOk
  const isDimmed = connActive && !connOk

  const latest = node.latest_result
  const cur = node.current_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const isStale = !isRunning && Boolean(node.is_stale)
  const showError = !isRunning && latest?.status === 'failed' && latest.error_message

  const mediaObjectId = cur?.status === 'ready' ? cur.media_object_id : null
  const audioSrc = useMemo(
    () => (mediaObjectId ? buildUrl('/media/' + encodeURIComponent(mediaObjectId)) : null),
    [mediaObjectId],
  )
  const waveform = useMemo(() => readWaveform(cur?.params), [cur?.params])
  const knownDurationSec = cur?.duration_ms ? cur.duration_ms / 1000 : 0

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const pendingSeekRef = useRef(createReviewSeekState())
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [durationSec, setDurationSec] = useState(knownDurationSec)

  useEffect(() => {
    setPlaying(false)
    setCurrentTime(0)
    setDurationSec(knownDurationSec)
  }, [audioSrc, knownDurationSec])

  const applyPendingSeek = useCallback(() => {
    const el = audioRef.current
    if (!actions.canComment) return
    const actualMs = applyPendingReviewSeek(el, pendingSeekRef.current)
    if (actualMs === null || !el) return
    setCurrentTime(actualMs / 1000)
    setDurationSec(el.duration)
    void el.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
  }, [actions.canComment])

  useEffect(() => {
    const request = actions.audioSeekRequest
    if (!actions.canComment || !audioSrc || request?.nodeId !== node.id) {
      pendingSeekRef.current.pending = null
      return
    }
    if (queueReviewSeek(pendingSeekRef.current, request)) applyPendingSeek()
  }, [actions.audioSeekRequest, actions.canComment, audioSrc, node.id, applyPendingSeek])

  const togglePlay = () => {
    const el = audioRef.current
    if (!el || !audioSrc) return
    if (el.paused) {
      void el.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
    } else {
      el.pause()
      setPlaying(false)
    }
  }

  const handleSeekRatio = (ratio: number) => {
    const el = audioRef.current
    const dur = durationSec || el?.duration || 0
    if (!el || !Number.isFinite(dur) || dur <= 0) return
    const next = Math.max(0, Math.min(dur, dur * ratio))
    el.currentTime = next
    setCurrentTime(next)
  }

  const effectiveDuration = durationSec > 0 ? durationSec : knownDurationSec
  const progressRatio = effectiveDuration > 0 ? Math.min(1, currentTime / effectiveDuration) : 0

  const handleClass = (side: 'target' | 'source') => {
    if (side === 'target' && isValidTarget) return 'drama-canvas-handle is-valid-target'
    if (side === 'source' && isValidSource) return 'drama-canvas-handle is-valid-source'
    return 'drama-canvas-handle'
  }

  const patchSettings = (patch: Partial<typeof node.settings>) => {
    const next = { ...node.settings, ...patch }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k as keyof typeof next]
    }
    actions.onSettingsChange(node.id, next)
  }

  const audioMode = resolveAudioNodeMode(node)
  const frozenResultMode = cur?.status === 'ready' ? resolveAudioResultMode(cur) : null
  const modeActionLabel = audioMode === 'bgm' ? '配乐' : audioMode === 'sfx' ? '音效' : 'TTS 配音'
  const textPlaceholder =
    audioMode === 'bgm'
      ? (node.settings.instrumental ?? true)
        ? '描述配乐氛围、乐器、节奏（如：古风悬疑弦乐，渐强紧张感）…'
        : '输入歌词或音乐氛围描述（可结合下方风格标签）…'
      : audioMode === 'sfx'
        ? '描述环境音或拟音效果（如：雨夜急促脚步声、古寺钟鸣）…'
        : incomingTextCount > 0
          ? '可选：补充台词或旁白（不填则自动朗读上游文本）'
          : '输入配音台词 / 旁白文案，或直接上传 BGM / 音效…'

  return (
    <div
      className={`drama-canvas-node drama-canvas-audio-node${selected ? ' is-selected' : ''}${isRunning ? ' is-running' : ''}${isStale ? ' is-stale' : ''}${isDimmed ? ' is-connect-dimmed' : ''}`}
      style={{ width: '100%' }}
    >
      {capabilities.canEdit && (
        <CanvasNodeResizer
          kind="audio"
          isVisible={Boolean(selected)}
          onCommit={(rect) => actions.onResizeNode(node.id, rect)}
        />
      )}

      <Handle
        type="target"
        position={Position.Left}
        className={handleClass('target')}
        aria-label="连入上游台词文本"
      />
      {capabilities.canEdit && (
        <button
          type="button"
          className="drama-canvas-port-add is-left nodrag nopan"
          title="新建上游台词/剧本节点并自动连入"
          aria-label="新建上游台词节点"
          onClick={(e) => {
            e.stopPropagation()
            actions.onQuickAddFromPort(node.id, 'target', e.clientX, e.clientY)
          }}
        >
          <PlusOutlined />
        </button>
      )}

      <Handle
        type="source"
        position={Position.Right}
        className={handleClass('source')}
        aria-label="连出音轨至视频节点"
      />
      {capabilities.canEdit && (
        <button
          type="button"
          className="drama-canvas-port-add is-right nodrag nopan"
          title="新建下游视频节点并作为参考音轨连入"
          aria-label="新建下游视频节点"
          onClick={(e) => {
            e.stopPropagation()
            actions.onQuickAddFromPort(node.id, 'source', e.clientX, e.clientY)
          }}
        >
          <PlusOutlined />
        </button>
      )}

      <div className="drama-canvas-node-header">
        <div className="drama-canvas-node-title">
          <Tag color={MODE_TAG_COLOR[audioMode]} style={{ margin: 0, fontSize: 11, lineHeight: '18px' }}>
            <SoundOutlined /> {AUDIO_MODE_LABELS[audioMode]}
          </Tag>
          {frozenResultMode && frozenResultMode !== audioMode && (
            <Tooltip title={`当前已生成音频属于「${AUDIO_MODE_LABELS[frozenResultMode]}」，重跑前加入时间线或下游引用仍沿用此模式`}>
              <Tag style={{ margin: 0, fontSize: 10, lineHeight: '16px', paddingInline: 4 }}>
                结果:{frozenResultMode.toUpperCase()}
              </Tag>
            </Tooltip>
          )}
          {isStale && (
            <Tooltip title={node.stale_reason || '上游文本或音频参数已更新，建议重新生成'}>
              <Tag color="warning" style={{ margin: 0, fontSize: 10, lineHeight: '16px', paddingInline: 4 }}>
                上游已改
              </Tag>
            </Tooltip>
          )}
          {incomingTextCount > 0 && (
            <span className="drama-canvas-node-meta">已连 {incomingTextCount} 文本</span>
          )}
        </div>
        <div className="drama-canvas-node-actions nodrag nopan">
          {capabilities.canGenerate && (
            <Tooltip title={isRunning ? `停止${modeActionLabel}生成` : `生成${modeActionLabel}`}>
              <Button
                type="text"
                size="small"
                loading={submitting}
                icon={isRunning ? <StopOutlined /> : <ThunderboltOutlined />}
                danger={isRunning}
                onClick={(e) => {
                  e.stopPropagation()
                  if (isRunning) actions.onCancelNode(node.id)
                  else actions.onRunNode(node.id)
                }}
              />
            </Tooltip>
          )}
          {capabilities.canEdit && audioSrc && (
            <Tooltip title="一键加入底部成片时间线音轨">
              <Button
                type="text"
                size="small"
                icon={<PlusCircleOutlined />}
                aria-label="加入时间线"
                onClick={(e) => {
                  e.stopPropagation()
                  actions.onAddAudioToTimeline(node.id)
                }}
              />
            </Tooltip>
          )}
          {capabilities.canUpload && !isRunning && (
            <Tooltip title="上传本地音频（MP3/WAV/M4A/OGG/WebM）">
              <Button
                type="text"
                size="small"
                icon={<UploadOutlined />}
                onClick={(e) => {
                  e.stopPropagation()
                  actions.onTriggerUpload(node.id)
                }}
              />
            </Tooltip>
          )}
          <Tooltip title={node.result_count > 0 ? `查看详情与历史（${node.result_count} 条）` : '查看节点详情'}>
            <Button
              type="text"
              size="small"
              icon={<HistoryOutlined />}
              onClick={(e) => {
                e.stopPropagation()
                actions.onOpenInspector(node.id)
              }}
            />
          </Tooltip>
          {capabilities.canEdit && (
            <Tooltip title="复制节点">
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                onClick={(e) => {
                  e.stopPropagation()
                  actions.onDuplicateNode(node.id)
                }}
              />
            </Tooltip>
          )}
          {capabilities.canEdit && (
            <Tooltip title="删除节点">
              <Button
                type="text"
                size="small"
                danger
                icon={<DeleteOutlined />}
                onClick={(e) => {
                  e.stopPropagation()
                  actions.onDeleteNode(node.id)
                }}
              />
            </Tooltip>
          )}
        </div>
      </div>

      <div className="drama-canvas-audio-player nodrag nopan">
        {audioSrc && (
          <audio
            ref={audioRef}
            src={audioSrc}
            preload="metadata"
            onLoadedMetadata={(e) => {
              const dur = e.currentTarget.duration
              if (Number.isFinite(dur) && dur > 0) setDurationSec(dur)
              applyPendingSeek()
            }}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onEnded={() => {
              setPlaying(false)
              setCurrentTime(0)
            }}
          />
        )}
        <button
          type="button"
          className="drama-canvas-audio-play-btn"
          disabled={!audioSrc}
          aria-label={playing ? '暂停音频' : '播放音频'}
          onClick={(e) => {
            e.stopPropagation()
            togglePlay()
          }}
        >
          {playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
        </button>
        <div
          className="drama-canvas-audio-waveform"
          role="slider"
          aria-label="音频波形进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progressRatio * 100)}
          tabIndex={0}
          onClick={(e) => {
            if (!audioSrc) return
            const rect = e.currentTarget.getBoundingClientRect()
            if (rect.width <= 0) return
            handleSeekRatio((e.clientX - rect.left) / rect.width)
          }}
        >
          {waveform.map((amp, idx) => {
            const barRatio = (idx + 0.5) / waveform.length
            const played = Boolean(audioSrc) && barRatio <= progressRatio
            return (
              <span
                key={idx}
                className="drama-canvas-audio-bar"
                style={{
                  height: `${Math.round(amp * 100)}%`,
                  background: !audioSrc
                    ? 'var(--color-border-secondary)'
                    : played
                      ? palette.series.coherence
                      : 'var(--color-text-tertiary)',
                  opacity: !audioSrc ? 0.45 : played ? 1 : 0.42,
                }}
              />
            )
          })}
        </div>
        {actions.canComment && audioSrc && (
          <Tooltip title={`在 ${formatTimecodeMs(currentTime * 1000)} 添加音频时间码批注`}>
            <Button size="small" type="text" icon={<CommentOutlined />} aria-label="添加当前音频时间码批注"
              onClick={(event) => {
                event.stopPropagation()
                audioRef.current?.pause()
                setPlaying(false)
                actions.onAddAudioComment(node.id, Math.max(0, Math.min(3_600_000,
                  Math.round((audioRef.current?.currentTime ?? currentTime) * 1000))))
              }} />
          </Tooltip>
        )}
        <span className="drama-canvas-audio-time">
          {audioSrc
            ? `${formatDurationSec(currentTime)} / ${formatDurationSec(effectiveDuration)}`
            : '暂无音频'}
        </span>
      </div>

      {isRunning && (
        <div className="drama-canvas-node-progress">
          <div className="drama-canvas-node-progress-label">
            <span>{taskState?.task.stage || '正在合成配音…'}</span>
            <span>{taskState?.task.progress ?? 15}%</span>
          </div>
          <Progress percent={taskState?.task.progress ?? 15} size="small" showInfo={false} />
        </div>
      )}

      {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}

      <div className="drama-canvas-node-body nodrag nopan nowheel">
        {capabilities.canEdit && (
          <div className="drama-canvas-audio-mode-row">
            <Radio.Group
              size="small"
              optionType="button"
              buttonStyle="solid"
              disabled={isRunning || submitting}
              value={audioMode}
              onChange={(e) => {
                const nextMode = e.target.value as AudioNodeMode
                if (nextMode === audioMode) return
                actions.onSettingsChange(node.id, buildAudioModeSwitchSettings(node.settings, nextMode))
              }}
            >
              <Radio.Button value="tts">TTS 配音</Radio.Button>
              <Radio.Button value="bgm">BGM 配乐</Radio.Button>
              <Radio.Button value="sfx">SFX 音效</Radio.Button>
            </Radio.Group>
          </div>
        )}
        <Input.TextArea
          value={node.text}
          readOnly={!capabilities.canEdit}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder={textPlaceholder}
          onChange={(e) => actions.onTextChange(node.id, e.target.value)}
        />
        {capabilities.canEdit && audioMode === 'tts' && (
          <div className="drama-canvas-audio-controls">
            <Select
              size="small"
              className="drama-canvas-audio-select"
              value={node.settings.voice ?? 'alloy'}
              options={AUDIO_VOICE_OPTIONS}
              popupMatchSelectWidth={false}
              onChange={(val) => patchSettings({ voice: val })}
            />
            <Select
              size="small"
              style={{ width: 68 }}
              value={node.settings.speed ?? 1}
              options={AUDIO_SPEED_OPTIONS}
              onChange={(val) => patchSettings({ speed: val })}
            />
            <Select
              size="small"
              style={{ width: 84 }}
              value={node.settings.emotion ?? ''}
              options={AUDIO_EMOTION_OPTIONS}
              onChange={(val) => patchSettings({ emotion: val || undefined })}
            />
          </div>
        )}
        {capabilities.canEdit && audioMode === 'bgm' && (
          <div className="drama-canvas-audio-mode-params">
            <div className="drama-canvas-audio-controls">
              <InputNumber
                size="small"
                style={{ width: 96 }}
                min={3}
                max={300}
                step={5}
                changeOnBlur={false}
                addonAfter="秒"
                placeholder="时长"
                aria-label="配乐时长秒数"
                value={node.settings.duration_seconds ?? null}
                onChange={(val) =>
                  patchSettings({ duration_seconds: typeof val === 'number' ? val : undefined })
                }
              />
              <label className="drama-canvas-audio-switch">
                <Switch
                  size="small"
                  checked={node.settings.instrumental ?? true}
                  onChange={(checked) => patchSettings({ instrumental: checked })}
                />
                <span>纯音乐</span>
              </label>
            </div>
            <Select<string[]>
              size="small"
              mode="tags"
              style={{ width: '100%' }}
              maxCount={10}
              maxTagCount="responsive"
              placeholder="风格标签（可选，如古风/悬疑/弦乐）"
              value={node.settings.style_tags ?? []}
              options={AUDIO_BGM_STYLE_OPTIONS}
              onChange={(vals) => patchSettings({ style_tags: sanitizeStyleTags(vals) })}
            />
          </div>
        )}
        {capabilities.canEdit && audioMode === 'sfx' && (
          <div className="drama-canvas-audio-mode-params">
            <div className="drama-canvas-audio-controls">
              <InputNumber
                size="small"
                style={{ width: 94 }}
                min={0.5}
                max={30}
                step={0.5}
                precision={1}
                changeOnBlur={false}
                addonAfter="秒"
                placeholder="时长"
                aria-label="音效时长秒数"
                value={node.settings.duration_seconds ?? null}
                onChange={(val) =>
                  patchSettings({ duration_seconds: typeof val === 'number' ? val : undefined })
                }
              />
              <Tooltip title="提示词紧贴度（0–1，越高越贴近文字描述）">
                <InputNumber
                  size="small"
                  style={{ width: 76 }}
                  min={0}
                  max={1}
                  step={0.1}
                  precision={2}
                  changeOnBlur={false}
                  placeholder="紧贴度"
                  aria-label="提示词紧贴度"
                  value={node.settings.prompt_influence ?? null}
                  onChange={(val) =>
                    patchSettings({ prompt_influence: typeof val === 'number' ? val : undefined })
                  }
                />
              </Tooltip>
              <label className="drama-canvas-audio-switch">
                <Switch
                  size="small"
                  checked={Boolean(node.settings.loop)}
                  onChange={(checked) => patchSettings({ loop: checked })}
                />
                <span>循环</span>
              </label>
            </div>
            <Select<string[]>
              size="small"
              mode="tags"
              style={{ width: '100%' }}
              maxCount={10}
              maxTagCount="responsive"
              placeholder="音效标签（可选，如雨声/脚步/剑鸣）"
              value={node.settings.style_tags ?? []}
              options={AUDIO_SFX_STYLE_OPTIONS}
              onChange={(vals) => patchSettings({ style_tags: sanitizeStyleTags(vals) })}
            />
          </div>
        )}
      </div>
    </div>
  )
}, areAudioNodePropsEqual)

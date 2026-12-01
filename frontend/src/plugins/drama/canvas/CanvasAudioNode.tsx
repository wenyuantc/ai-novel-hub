import {
  CommentOutlined,
  CopyOutlined,
  DeleteOutlined,
  HistoryOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SoundOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { Handle, NodeResizer, Position, useConnection, type NodeProps } from '@xyflow/react'
import { Button, Input, Progress, Select, Tag, Tooltip } from 'antd'
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { buildUrl } from '../../../api/client'
import { usePalette } from '../../../theme/usePalette'
import { formatTimecodeMs } from './comments'
import { applyPendingReviewSeek, createReviewSeekState, queueReviewSeek } from './mediaReview'
import { CanvasNodeActionContext, type BusinessFlowNode } from './nodeContext'

const DEFAULT_WAVEFORM = [
  0.2, 0.35, 0.55, 0.42, 0.72, 0.85, 0.5, 0.32, 0.64, 0.9, 0.78, 0.45, 0.3, 0.62, 0.82, 0.54,
  0.38, 0.74, 0.92, 0.68, 0.4, 0.28, 0.58, 0.76, 0.6, 0.36, 0.48, 0.7, 0.52, 0.34, 0.24, 0.18,
]

const VOICE_OPTIONS = [
  { value: 'alloy', label: 'Alloy · 中性均衡' },
  { value: 'nova', label: 'Nova · 明亮女声' },
  { value: 'shimmer', label: 'Shimmer · 柔和女声' },
  { value: 'onyx', label: 'Onyx · 沉稳男声' },
  { value: 'echo', label: 'Echo · 磁性男声' },
  { value: 'fable', label: 'Fable · 叙事旁白' },
  { value: 'male-qn-qingse', label: 'MiniMax · 青涩男声' },
  { value: 'female-shaonv', label: 'MiniMax · 少女音色' },
  { value: 'presenter_male', label: 'MiniMax · 播音男声' },
]

const SPEED_OPTIONS = [
  { value: 0.75, label: '0.75x' },
  { value: 0.9, label: '0.9x' },
  { value: 1, label: '1.0x' },
  { value: 1.15, label: '1.15x' },
  { value: 1.3, label: '1.3x' },
  { value: 1.5, label: '1.5x' },
]

const EMOTION_OPTIONS = [
  { value: '', label: '默认情绪' },
  { value: 'neutral', label: '平静' },
  { value: 'happy', label: '欢快' },
  { value: 'sad', label: '低沉' },
  { value: 'angry', label: '激烈' },
  { value: 'fearful', label: '紧张' },
]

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
    actions.onSettingsChange(node.id, { ...node.settings, ...patch })
  }

  return (
    <div
      className={`drama-canvas-node drama-canvas-audio-node${selected ? ' is-selected' : ''}${isRunning ? ' is-running' : ''}${isStale ? ' is-stale' : ''}${isDimmed ? ' is-connect-dimmed' : ''}`}
      style={{ width: '100%' }}
    >
      {capabilities.canEdit && (
        <NodeResizer
          isVisible={selected}
          minWidth={260}
          maxWidth={480}
          minHeight={220}
          maxHeight={520}
          handleClassName="drama-canvas-resize-handle"
          lineClassName="drama-canvas-resize-line"
          onResizeEnd={(_evt, params) => {
            actions.onResizeNode(node.id, Math.round(params.width), Math.round(params.height))
          }}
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
          <Tag color="magenta" style={{ margin: 0, fontSize: 11, lineHeight: '18px' }}>
            <SoundOutlined /> 音频
          </Tag>
          {isStale && (
            <Tooltip title={node.stale_reason || '上游文本已更新，建议重新配音'}>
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
            <Tooltip title={isRunning ? '停止配音生成' : '生成 TTS 配音'}>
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
        <Input.TextArea
          value={node.text}
          readOnly={!capabilities.canEdit}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder={
            incomingTextCount > 0
              ? '可选：补充台词或旁白（不填则自动朗读上游文本）'
              : '输入配音台词 / 旁白文案，或直接上传 BGM / 音效…'
          }
          onChange={(e) => actions.onTextChange(node.id, e.target.value)}
        />
        {capabilities.canEdit && (
          <div className="drama-canvas-audio-controls">
            <Select
              size="small"
              className="drama-canvas-audio-select"
              value={node.settings.voice ?? 'alloy'}
              options={VOICE_OPTIONS}
              popupMatchSelectWidth={false}
              onChange={(val) => patchSettings({ voice: val })}
            />
            <Select
              size="small"
              style={{ width: 68 }}
              value={node.settings.speed ?? 1}
              options={SPEED_OPTIONS}
              onChange={(val) => patchSettings({ speed: val })}
            />
            <Select
              size="small"
              style={{ width: 84 }}
              value={node.settings.emotion ?? ''}
              options={EMOTION_OPTIONS}
              onChange={(val) => patchSettings({ emotion: val || undefined })}
            />
          </div>
        )}
      </div>
    </div>
  )
}, areAudioNodePropsEqual)

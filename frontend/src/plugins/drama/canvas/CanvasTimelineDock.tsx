import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  AudioMutedOutlined,
  CloseOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  ExportOutlined,
  HistoryOutlined,
  PlayCircleOutlined,
  PauseCircleOutlined,
  PlusOutlined,
  ScissorOutlined,
  SoundOutlined,
  ThunderboltOutlined,
  UploadOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  App,
  Alert,
  Button,
  Dropdown,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Popover,
  Progress,
  Select,
  Slider,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { buildUrl, errorMessage } from '../../../api/client'
import type { Task } from '../../../api/types'
import MediaImage from '../../../components/media/MediaImage'
import { SUBTITLE_COLOR_PRESETS, SUBTITLE_STYLE_DEFAULTS } from '../../../theme/palette'
import { canvasApi } from './api'
import type { CanvasExportState } from './exportController'
import {
  AUDIO_MODE_LABELS,
  MAX_TIMELINE_AUDIO_TRACKS,
  buildAudioTimelineTrack,
  collectReadyVideoClips,
  resolveAudioNodeMedia,
  resolveAudioResultMode,
  resolveVideoNodeMedia,
} from './model'
import {
  computeClipTimeRanges,
  findActiveSubtitles,
  generateSubtitlesFromUpstream,
  mergeSubtitles,
  parseSrt,
  serializeSrt,
  splitSubtitle,
} from './subtitles'
import type {
  CanvasDetail,
  CanvasExportRecord,
  CanvasTimeline,
  CanvasTimelineAudioTrack,
  CanvasTimelineClip,
  CanvasTimelineSubtitle,
  CanvasSubtitleStyle,
  VideoAspectRatio,
  VideoResolution,
} from './types'

interface Props {
  canvasId: number
  canvas: CanvasDetail
  canEdit: boolean
  isCurrent: () => boolean
  ensureSaved: () => Promise<boolean>
  exportState: CanvasExportState
  highlightedAudioTrackId?: string | null
  onAttachExportTask: (task: Task) => void
  onRefreshExports: () => Promise<CanvasExportRecord[] | null>
  onPlayExport: (record: CanvasExportRecord) => void
  onDismissReadyBanner: () => void
  onChangeTimeline: (timeline: CanvasTimeline, label?: string) => void
  onFocusNode: (nodeId: string) => void
  onClose: () => void
}

function formatMs(ms: number): string {
  const sec = Math.max(0, ms / 1000)
  const mins = Math.floor(sec / 60)
  const rem = (sec % 60).toFixed(1)
  return mins > 0 ? `${mins}:${Number(rem) < 10 ? '0' : ''}${rem}` : `${rem}s`
}

const TRANSITION_LABELS: Record<'cut' | 'fade' | 'dissolve', string> = {
  cut: '硬切',
  fade: '淡入淡出',
  dissolve: '叠化',
}

const TRACK_TYPE_LABELS: Record<'voiceover' | 'bgm' | 'sfx', string> = {
  voiceover: '旁白',
  bgm: 'BGM',
  sfx: '音效',
}

function makeTimelineItemId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

const MAX_SUBTITLE_MS = 3_600_000
const MAX_SUBTITLES = 500

function subtitleStyle(subtitle: CanvasTimelineSubtitle): CanvasSubtitleStyle {
  return {
    font_size: subtitle.font_size ?? SUBTITLE_STYLE_DEFAULTS.font_size,
    color: subtitle.color ?? SUBTITLE_STYLE_DEFAULTS.color,
    outline_color: subtitle.outline_color ?? SUBTITLE_STYLE_DEFAULTS.outline_color,
    position: subtitle.position ?? SUBTITLE_STYLE_DEFAULTS.position,
    margin_v: subtitle.margin_v ?? SUBTITLE_STYLE_DEFAULTS.margin_v,
    bg_opacity: subtitle.bg_opacity ?? SUBTITLE_STYLE_DEFAULTS.bg_opacity,
  }
}

function SubtitleEditor({
  subtitle,
  onSave,
  onClose,
}: {
  subtitle: CanvasTimelineSubtitle
  onSave: (subtitle: CanvasTimelineSubtitle, applyStyle: boolean) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState(() => ({ ...subtitle, ...subtitleStyle(subtitle) }))
  const [applyStyle, setApplyStyle] = useState(false)
  const [error, setError] = useState('')
  const patch = (values: Partial<CanvasTimelineSubtitle>) => setDraft((current) => ({ ...current, ...values }))
  const save = () => {
    const text = draft.text.trim()
    const speaker = draft.speaker?.trim() ?? ''
    if (!text || Array.from(text).length > 1000 || Array.from(speaker).length > 64) {
      setError('字幕正文须为 1–1000 字，说话人最多 64 字')
      return
    }
    if (!Number.isInteger(draft.start_ms) || !Number.isInteger(draft.end_ms)
      || draft.start_ms < 0 || draft.end_ms <= draft.start_ms || draft.end_ms > MAX_SUBTITLE_MS) {
      setError('起止时间须在 0–3600 秒内，结束时间必须晚于开始时间')
      return
    }
    if (![draft.color, draft.outline_color].every((color) => /^#[\da-f]{6}$/i.test(color))) {
      setError('文字色与描边色须为六位十六进制颜色')
      return
    }
    onSave({ ...draft, text, speaker, color: draft.color.toUpperCase(), outline_color: draft.outline_color.toUpperCase() }, applyStyle)
  }
  return (
    <Modal
      title="编辑字幕"
      open
      width={560}
      okText="保存字幕"
      cancelText="取消"
      onOk={save}
      onCancel={onClose}
    >
      <div className="drama-canvas-subtitle-form">
        {error && <Alert type="error" showIcon message={error} />}
        <label>
          字幕正文
          <Input.TextArea
            autoFocus
            aria-label="字幕正文"
            value={draft.text}
            maxLength={2000}
            autoSize={{ minRows: 3, maxRows: 8 }}
            onChange={(event) => patch({ text: event.target.value })}
          />
        </label>
        <label>
          说话人（可选）
          <Input aria-label="字幕说话人" value={draft.speaker ?? ''} maxLength={128} onChange={(event) => patch({ speaker: event.target.value })} />
        </label>
        <div className="drama-canvas-subtitle-form-grid">
          <label>
            开始（秒）
            <InputNumber aria-label="字幕开始秒数" min={0} max={3600} step={0.1} precision={3} value={draft.start_ms / 1000} onChange={(value) => value !== null && patch({ start_ms: Math.round(value * 1000) })} />
          </label>
          <label>
            结束（秒）
            <InputNumber aria-label="字幕结束秒数" min={0.001} max={3600} step={0.1} precision={3} value={draft.end_ms / 1000} onChange={(value) => value !== null && patch({ end_ms: Math.round(value * 1000) })} />
          </label>
          <label>
            字号
            <InputNumber aria-label="字幕字号" min={12} max={96} precision={0} value={draft.font_size} onChange={(value) => value !== null && patch({ font_size: value })} />
          </label>
          <label>
            位置
            <Select
              aria-label="字幕位置"
              value={draft.position}
              options={[{ value: 'bottom', label: '底部居中' }, { value: 'middle', label: '画面居中' }, { value: 'top', label: '顶部居中' }]}
              onChange={(value) => patch({ position: value })}
            />
          </label>
          <label>
            文字色
            <Input aria-label="字幕文字色" value={draft.color} onChange={(event) => patch({ color: event.target.value })} />
            <Select aria-label="字幕文字预设色" value={SUBTITLE_COLOR_PRESETS.some((item) => item.value === draft.color) ? draft.color : undefined} placeholder="选择预设色" options={SUBTITLE_COLOR_PRESETS} onChange={(value) => patch({ color: value })} />
          </label>
          <label>
            描边色
            <Input aria-label="字幕描边色" value={draft.outline_color} onChange={(event) => patch({ outline_color: event.target.value })} />
            <Select aria-label="字幕描边预设色" value={SUBTITLE_COLOR_PRESETS.some((item) => item.value === draft.outline_color) ? draft.outline_color : undefined} placeholder="选择预设色" options={SUBTITLE_COLOR_PRESETS} onChange={(value) => patch({ outline_color: value })} />
          </label>
          <label>
            上下边距
            <InputNumber aria-label="字幕上下边距" min={0} max={360} precision={0} value={draft.margin_v} onChange={(value) => value !== null && patch({ margin_v: value })} />
          </label>
          <label>
            底框不透明度
            <InputNumber aria-label="字幕底框不透明度" min={0} max={1} step={0.05} value={draft.bg_opacity} onChange={(value) => value !== null && patch({ bg_opacity: value })} />
          </label>
        </div>
        <label className="drama-canvas-subtitle-apply-style">
          <Switch checked={applyStyle} onChange={setApplyStyle} />
          将本条的六项样式应用到全部字幕
        </label>
      </div>
    </Modal>
  )
}

type SubtitleDragMode = 'move' | 'start' | 'end'

function shiftedSubtitle(subtitle: CanvasTimelineSubtitle, delta: number, mode: SubtitleDragMode): CanvasTimelineSubtitle {
  const snap = (ms: number) => Math.round(ms / 100) * 100
  if (mode === 'start') return { ...subtitle, start_ms: Math.max(0, Math.min(subtitle.end_ms - 1, snap(subtitle.start_ms + delta))) }
  if (mode === 'end') return { ...subtitle, end_ms: Math.min(MAX_SUBTITLE_MS, Math.max(subtitle.start_ms + 1, snap(subtitle.end_ms + delta))) }
  const duration = subtitle.end_ms - subtitle.start_ms
  const start = Math.max(0, Math.min(MAX_SUBTITLE_MS - duration, snap(subtitle.start_ms + delta)))
  return { ...subtitle, start_ms: start, end_ms: start + duration }
}

function SubtitleTrack({
  subtitles,
  durationMs,
  canEdit,
  onChange,
  onEdit,
}: {
  subtitles: CanvasTimelineSubtitle[]
  durationMs: number
  canEdit: boolean
  onChange: (subtitles: CanvasTimelineSubtitle[], label: string) => void
  onEdit: (subtitle: CanvasTimelineSubtitle) => void
}) {
  const [zoom, setZoom] = useState(80)
  const [draft, setDraft] = useState<CanvasTimelineSubtitle | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const drag = useRef<{ subtitle: CanvasTimelineSubtitle; clientX: number; pointerId: number; mode: SubtitleDragMode; changed: boolean } | null>(null)
  const draftRef = useRef<CanvasTimelineSubtitle | null>(null)
  const suppressClick = useRef(false)
  const endMs = Math.max(1000, durationMs, ...subtitles.map((subtitle) => subtitle.end_ms))
  const width = Math.max(600, endMs / 1000 * zoom)
  const pxPerMs = zoom / 1000
  const tickMs = endMs > 300_000 ? 10_000 : endMs > 60_000 ? 5000 : 1000
  const rows = useMemo(() => {
    const ends: number[] = []
    return [...subtitles].sort((a, b) => a.start_ms - b.start_ms).map((subtitle) => {
      const available = ends.findIndex((end) => end <= subtitle.start_ms)
      const lane = available < 0 ? ends.length : available
      ends[lane] = subtitle.end_ms
      return { subtitle, lane }
    })
  }, [subtitles])
  const startDrag = (event: PointerEvent<HTMLButtonElement>, subtitle: CanvasTimelineSubtitle, mode: SubtitleDragMode) => {
    if (!canEdit || event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { subtitle, clientX: event.clientX, pointerId: event.pointerId, mode, changed: false }
    draftRef.current = subtitle
    suppressClick.current = false
  }
  const moveDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const current = drag.current
    if (!current || event.pointerId !== current.pointerId) return
    const delta = event.clientX - current.clientX
    if (Math.abs(delta) < 3 && !current.changed) return
    current.changed = true
    suppressClick.current = true
    const next = shiftedSubtitle(current.subtitle, delta / pxPerMs, current.mode)
    draftRef.current = next
    setDraft(next)
  }
  const endDrag = (event: PointerEvent<HTMLButtonElement>, cancelled = false) => {
    const current = drag.current
    if (!current || event.pointerId !== current.pointerId) return
    const next = draftRef.current
    drag.current = null
    draftRef.current = null
    setDraft(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (!cancelled && current.changed && next) {
      onChange(subtitles.map((item) => item.id === next.id ? next : item), '拖动字幕时间')
      setAnnouncement(`字幕时间已调整为 ${formatMs(next.start_ms)} 至 ${formatMs(next.end_ms)}`)
    }
  }
  const keyboardMove = (event: KeyboardEvent<HTMLButtonElement>, subtitle: CanvasTimelineSubtitle, mode: SubtitleDragMode) => {
    if (!canEdit || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    const next = shiftedSubtitle(subtitle, event.key === 'ArrowLeft' ? -100 : 100, mode)
    onChange(subtitles.map((item) => item.id === next.id ? next : item), '使用方向键调整字幕时间')
    setAnnouncement(`字幕时间已调整为 ${formatMs(next.start_ms)} 至 ${formatMs(next.end_ms)}`)
  }
  const handlers = {
    onPointerMove: moveDrag,
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => endDrag(event),
    onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => endDrag(event, true),
    onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => endDrag(event, true),
  }
  return (
    <div className="drama-canvas-subtitle-track">
      <div className="drama-canvas-subtitle-track-help">
        <Typography.Text type="secondary">拖动中间平移，拖动两端调时；聚焦后用左右键微调 0.1 秒，也可点击字幕编辑。</Typography.Text>
        <Select aria-label="字幕时间尺缩放" size="small" value={zoom} options={[{ value: 40, label: '40px/秒' }, { value: 80, label: '80px/秒' }, { value: 120, label: '120px/秒' }]} onChange={setZoom} />
      </div>
      <div className="drama-canvas-subtitle-scroll">
        <div className="drama-canvas-subtitle-axis" style={{ width, height: 30 + Math.max(1, ...rows.map((row) => row.lane + 1)) * 46 }}>
          {Array.from({ length: Math.floor(endMs / tickMs) + 1 }, (_, index) => (
            <span key={index} className="drama-canvas-subtitle-tick" style={{ left: index * tickMs * pxPerMs }}>
              {formatMs(index * tickMs)}
            </span>
          ))}
          {rows.map(({ subtitle: saved, lane }) => {
            const subtitle = draft?.id === saved.id ? draft : saved
            return (
              <div key={subtitle.id} className={`drama-canvas-subtitle-bar${draft?.id === subtitle.id ? ' is-dragging' : ''}`} style={{ left: subtitle.start_ms * pxPerMs, width: Math.max(28, (subtitle.end_ms - subtitle.start_ms) * pxPerMs), top: 30 + lane * 46 }}>
                <button type="button" className="drama-canvas-subtitle-handle" disabled={!canEdit} aria-label={`调整字幕开始时间：${subtitle.text.slice(0, 20)}，左右键微调`} onPointerDown={(event) => startDrag(event, saved, 'start')} onKeyDown={(event) => keyboardMove(event, saved, 'start')} {...handlers}>‹</button>
                <button type="button" className="drama-canvas-subtitle-body" disabled={!canEdit} title={`${formatMs(subtitle.start_ms)} → ${formatMs(subtitle.end_ms)} ${subtitle.speaker ?? ''} ${subtitle.text}`} aria-label={`编辑字幕：${subtitle.text.slice(0, 30)}，左右键平移`} onClick={() => { if (!suppressClick.current) onEdit(saved); suppressClick.current = false }} onPointerDown={(event) => startDrag(event, saved, 'move')} onKeyDown={(event) => keyboardMove(event, saved, 'move')} {...handlers}>
                  <span>{subtitle.speaker ? `${subtitle.speaker}：` : ''}{subtitle.text}</span>
                  <small>{formatMs(subtitle.start_ms)}–{formatMs(subtitle.end_ms)}</small>
                </button>
                <button type="button" className="drama-canvas-subtitle-handle" disabled={!canEdit} aria-label={`调整字幕结束时间：${subtitle.text.slice(0, 20)}，左右键微调`} onPointerDown={(event) => startDrag(event, saved, 'end')} onKeyDown={(event) => keyboardMove(event, saved, 'end')} {...handlers}>›</button>
              </div>
            )
          })}
          {subtitles.length === 0 && <div className="drama-canvas-timeline-empty">暂无字幕，可新增、从上游台词生成，或导入 SRT。</div>}
        </div>
      </div>
      <span className="drama-canvas-subtitle-announcement" aria-live="polite">{announcement}</span>
    </div>
  )
}

export default function CanvasTimelineDock({
  canvasId,
  canvas,
  canEdit,
  isCurrent,
  ensureSaved,
  exportState,
  highlightedAudioTrackId = null,
  onAttachExportTask,
  onRefreshExports,
  onPlayExport,
  onDismissReadyBanner,
  onChangeTimeline,
  onFocusNode,
  onClose,
}: Props) {
  const { message, modal } = App.useApp()
  const timeline: CanvasTimeline = useMemo(
    () => ({
      clips: canvas.timeline?.clips ?? [],
      audio_tracks: canvas.timeline?.audio_tracks ?? [],
      subtitles: canvas.timeline?.subtitles ?? [],
    }),
    [canvas.timeline],
  )

  const nodeById = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas.nodes])
  const readyVideos = useMemo(
    () =>
      canvas.nodes
        .map((n) => {
          const media = resolveVideoNodeMedia(n)
          return media ? { node: n, media } : null
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    [canvas.nodes],
  )
  const readyAudios = useMemo(
    () =>
      canvas.nodes
        .map((n) => {
          const media = resolveAudioNodeMedia(n)
          return media ? { node: n, media } : null
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    [canvas.nodes],
  )

  const rangeState = useMemo(() => {
    try {
      return { ranges: computeClipTimeRanges(timeline.clips, canvas.nodes), error: '' }
    } catch (error) {
      return { ranges: [], error: errorMessage(error) }
    }
  }, [timeline.clips, canvas.nodes])
  const totalDurationMs = rangeState.ranges.at(-1)?.end_ms ?? 0

  const [resolution, setResolution] = useState<VideoResolution>('720p')
  const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>('16:9')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewMs, setPreviewMs] = useState(0)
  const [previewPlaying, setPreviewPlaying] = useState(false)
  const [previewSize, setPreviewSize] = useState({ width: 640, height: 360 })
  const [editingSubtitle, setEditingSubtitle] = useState<CanvasTimelineSubtitle | null>(null)
  const [importingSubtitles, setImportingSubtitles] = useState(false)
  const previewVideoRefs = useRef(new Map<string, HTMLVideoElement>())
  const previewFrameRef = useRef<HTMLDivElement | null>(null)
  const previewAudioRefs = useRef<Array<HTMLAudioElement | null>>([])
  const srtInputRef = useRef<HTMLInputElement | null>(null)
  const previewClock = useRef({ fromMs: 0, startedAt: 0 })

  const { activeTask, exportsList, latestReadyExport, syncWarning } = exportState

  const updateClips = (nextClips: CanvasTimelineClip[], label = '调整时间线视频轨') => {
    onChangeTimeline({ ...timeline, clips: nextClips }, label)
  }

  const updateAudios = (nextAudios: CanvasTimelineAudioTrack[], label = '调整时间线音轨') => {
    onChangeTimeline({ ...timeline, audio_tracks: nextAudios }, label)
  }

  const handleCollectAllVideos = () => {
    const collected = collectReadyVideoClips(canvas.nodes, canvas.edges)
    if (collected.length === 0) {
      message.warning('画布中暂无已完成的视频节点')
      return
    }
    updateClips(collected, '一键收集画布视频到时间线')
    message.success(`已按拓扑顺序收集 ${collected.length} 段视频到时间线`)
  }

  const handleAddVideoClip = (nodeId: string) => {
    const next: CanvasTimelineClip = {
      id: makeTimelineItemId('clip'),
      node_id: nodeId,
      trim_start_ms: 0,
      trim_end_ms: null,
      mute: false,
      transition: 'cut',
      transition_ms: 400,
    }
    updateClips([...timeline.clips, next], '添加视频片段到时间线')
  }

  const handleMoveClip = (idx: number, delta: -1 | 1) => {
    const target = idx + delta
    if (target < 0 || target >= timeline.clips.length) return
    const next = [...timeline.clips]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item)
    updateClips(next, '重排时间线视频顺序')
  }

  const handlePatchClip = (clipId: string, patch: Partial<CanvasTimelineClip>) => {
    updateClips(
      timeline.clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
      '更新片段剪辑参数',
    )
  }

  const handleRemoveClip = (clipId: string) => {
    updateClips(
      timeline.clips.filter((c) => c.id !== clipId),
      '移除时间线视频片段',
    )
  }

  const handleAddAudioTrack = (nodeId: string) => {
    if (timeline.audio_tracks.length >= MAX_TIMELINE_AUDIO_TRACKS) {
      message.warning(`时间线最多支持 ${MAX_TIMELINE_AUDIO_TRACKS} 条音频轨，请先移除不需要的音轨`)
      return
    }
    const audioNode = nodeById.get(nodeId)
    const next: CanvasTimelineAudioTrack = audioNode
      ? buildAudioTimelineTrack(audioNode, makeTimelineItemId('aud'))
      : {
          id: makeTimelineItemId('aud'),
          node_id: nodeId,
          track_type: 'voiceover',
          offset_ms: 0,
          volume: 1,
          fade_in_ms: 0,
          fade_out_ms: 0,
          loop: false,
        }
    updateAudios([...timeline.audio_tracks, next], '添加音频轨到时间线')
  }

  const handlePatchAudio = (trackId: string, patch: Partial<CanvasTimelineAudioTrack>) => {
    updateAudios(
      timeline.audio_tracks.map((a) => (a.id === trackId ? { ...a, ...patch } : a)),
      '更新音轨参数',
    )
  }

  const handleRemoveAudio = (trackId: string) => {
    updateAudios(
      timeline.audio_tracks.filter((a) => a.id !== trackId),
      '移除时间线音频轨',
    )
  }

  const updateSubtitles = (subtitles: CanvasTimelineSubtitle[], label: string) => {
    if (!canEdit || !isCurrent()) return
    if (subtitles.length > MAX_SUBTITLES) {
      message.error('每条时间线最多保留 500 条字幕')
      return
    }
    onChangeTimeline({ ...timeline, subtitles }, label)
  }

  const handleAddSubtitle = () => {
    if (!canEdit || timeline.subtitles.length >= MAX_SUBTITLES) return
    const start = Math.min(MAX_SUBTITLE_MS - 100, Math.round(previewMs / 100) * 100)
    setEditingSubtitle({
      ...SUBTITLE_STYLE_DEFAULTS,
      id: makeTimelineItemId('sub'),
      text: '新字幕',
      speaker: '',
      start_ms: start,
      end_ms: Math.min(MAX_SUBTITLE_MS, start + 2000),
    })
  }

  const handleSaveSubtitle = (subtitle: CanvasTimelineSubtitle, applyStyle: boolean) => {
    if (!canEdit || !isCurrent()) return
    const exists = timeline.subtitles.some((item) => item.id === subtitle.id)
    const next = exists
      ? timeline.subtitles.map((item) => item.id === subtitle.id ? subtitle : item)
      : [...timeline.subtitles, subtitle]
    updateSubtitles(applyStyle ? next.map((item) => ({ ...item, ...subtitleStyle(subtitle) })) : next, '编辑时间线字幕')
    setEditingSubtitle(null)
  }

  const handleSplitSubtitle = (subtitle: CanvasTimelineSubtitle) => {
    try {
      const pieces = splitSubtitle(subtitle)
      updateSubtitles(timeline.subtitles.flatMap((item) => item.id === subtitle.id ? pieces : [item]), '拆分字幕')
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const sortedSubtitles = useMemo(
    () => [...timeline.subtitles].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms),
    [timeline.subtitles],
  )

  const handleMergeSubtitle = (subtitle: CanvasTimelineSubtitle, next: CanvasTimelineSubtitle) => {
    try {
      const merged = mergeSubtitles(subtitle, next)
      updateSubtitles(timeline.subtitles.filter((item) => item.id !== next.id).map((item) => item.id === subtitle.id ? merged : item), '合并相邻字幕')
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const handleGenerateSubtitles = () => {
    if (!canEdit || !isCurrent()) return
    try {
      const clips = timeline.clips.length > 0 ? timeline.clips : collectReadyVideoClips(canvas.nodes, canvas.edges)
      if (clips.length === 0) {
        message.warning('画布中暂无就绪视频，请先生成或上传视频')
        return
      }
      const subtitles = generateSubtitlesFromUpstream(clips, canvas.nodes, canvas.edges)
      if (subtitles.length === 0) {
        message.warning('未找到关联的音频台词或剧本分镜对白，请先补充上游内容')
        return
      }
      const apply = () => {
        if (!canEdit || !isCurrent()) return
        onChangeTimeline({ ...timeline, clips, subtitles }, '从上游台词生成字幕轨')
        message.success(`已生成 ${subtitles.length} 条字幕，可继续微调时间与样式`)
      }
      if (timeline.subtitles.length > 0) {
        modal.confirm({ title: '重新生成字幕轨？', content: '将替换当前字幕，已手动调整的内容可通过撤销恢复。', okText: '替换字幕', cancelText: '保留当前', onOk: apply })
      } else apply()
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const handleImportSrt = async (file: File) => {
    if (!canEdit || !isCurrent()) return
    setImportingSubtitles(true)
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('SRT 文件过大，上限为 2MB')
      const subtitles = parseSrt(await file.text())
      if (!isCurrent() || !canEdit) return
      const apply = () => {
        updateSubtitles(subtitles, '导入 SRT 字幕')
        message.success(`已导入 ${subtitles.length} 条字幕`)
      }
      if (timeline.subtitles.length > 0) {
        modal.confirm({ title: '导入并替换字幕轨？', content: `将用文件中的 ${subtitles.length} 条字幕替换当前字幕，支持撤销。`, okText: '导入替换', cancelText: '取消', onOk: apply })
      } else apply()
    } catch (error) {
      if (isCurrent()) message.error(errorMessage(error))
    } finally {
      setImportingSubtitles(false)
    }
  }

  const handleExportSrt = () => {
    try {
      const text = serializeSrt(timeline.subtitles)
      const url = URL.createObjectURL(new Blob([text], { type: 'application/x-subrip;charset=utf-8' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${canvas.name || '时间线字幕'}.srt`
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      message.error(errorMessage(error))
    }
  }

  const handleExport = async () => {
    if (!canEdit || !isCurrent()) return
    if (timeline.clips.length === 0) {
      message.warning('请先添加至少一段视频到时间线')
      return
    }
    setExporting(true)
    try {
      const saved = await ensureSaved()
      if (!saved) {
        message.error('保存画布时间线失败，无法发起导出')
        return
      }
      if (!isCurrent()) return
      const task = await canvasApi.createExport(
        canvasId,
        {
          clips: timeline.clips,
          audio_tracks: timeline.audio_tracks,
          subtitles: timeline.subtitles,
          resolution,
          aspect_ratio: aspectRatio,
        },
        isCurrent,
      )
      if (!isCurrent()) return
      onAttachExportTask(task)
      message.info('已发起画布成片多轨导出任务，正在后台渲染…')
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setExporting(false)
    }
  }

  const handleDeleteExport = async (exportId: number) => {
    if (!canEdit || !isCurrent()) return
    try {
      await canvasApi.deleteExport(canvasId, exportId, isCurrent)
      message.success('已删除导出记录')
      await onRefreshExports()
    } catch (e) {
      message.error(errorMessage(e))
    }
  }

  const previewClips = useMemo(
    () =>
      rangeState.ranges
        .map((range) => {
          const clip = range.clip
          const node = nodeById.get(clip.node_id)
          const media = node ? resolveVideoNodeMedia(node) : null
          return media ? { clip, media, range } : null
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    [rangeState.ranges, nodeById],
  )

  const previewAudios = useMemo(
    () =>
      timeline.audio_tracks
        .map((track) => {
          const node = nodeById.get(track.node_id)
          const media = node ? resolveAudioNodeMedia(node) : null
          return media ? { track, media } : null
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    [timeline.audio_tracks, nodeById],
  )

  const isExportRunning = Boolean(
    activeTask && (activeTask.status === 'queued' || activeTask.status === 'running'),
  )

  const startPreviewModal = () => {
    if (previewClips.length === 0) {
      message.warning('时间线中没有可预览的就绪视频片段')
      return
    }
    previewClock.current = { fromMs: 0, startedAt: performance.now() }
    setPreviewMs(0)
    setPreviewPlaying(false)
    setPreviewOpen(true)
  }

  const previewFrameMs = Math.min(previewMs, Math.max(0, totalDurationMs - 1))
  const activePreviewClips = previewClips.filter(({ range }) => range.start_ms <= previewFrameMs && previewFrameMs < range.end_ms)
  const activePreviewSubtitles = findActiveSubtitles(timeline.subtitles, previewMs)
  const previewIdx = activePreviewClips.at(-1)?.range.index ?? Math.max(0, previewClips.length - 1)

  const seekPreview = (timeMs: number) => {
    const next = Math.max(0, Math.min(totalDurationMs, timeMs))
    previewClock.current = { fromMs: next, startedAt: performance.now() }
    setPreviewMs(next)
  }

  const togglePreviewPlayback = () => {
    if (previewMs >= totalDurationMs) seekPreview(0)
    else previewClock.current = { fromMs: previewMs, startedAt: performance.now() }
    setPreviewPlaying((playing) => !playing)
  }

  const closePreview = () => {
    setPreviewPlaying(false)
    setPreviewOpen(false)
  }

  useEffect(() => {
    if (!previewOpen || !previewPlaying) return
    let frame = 0
    let lastUpdate = 0
    const tick = (now: number) => {
      if (now - lastUpdate >= 30) {
        const next = Math.min(totalDurationMs, previewClock.current.fromMs + now - previewClock.current.startedAt)
        setPreviewMs(next)
        lastUpdate = now
        if (next >= totalDurationMs) {
          setPreviewPlaying(false)
          return
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [previewOpen, previewPlaying, totalDurationMs])

  useEffect(() => {
    if (!previewOpen) return
    const frame = previewFrameRef.current
    if (!frame) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setPreviewSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(frame)
    return () => observer.disconnect()
  }, [previewOpen, aspectRatio])

  useEffect(() => {
    const shouldPlay = previewOpen && previewPlaying
    for (const { clip, range } of previewClips) {
      const video = previewVideoRefs.current.get(clip.id)
      if (!video) continue
      const frameMs = Math.min(previewMs, Math.max(0, totalDurationMs - 1))
      const active = range.start_ms <= frameMs && frameMs < range.end_ms
      if (!active || !shouldPlay) video.pause()
      if (!active) continue
      const sourceTime = Math.min(range.source_end_ms, range.source_start_ms + previewMs - range.start_ms) / 1000
      if (video.readyState >= 1 && Math.abs(video.currentTime - sourceTime) > 0.15) video.currentTime = sourceTime
      const incoming = range.transition_ms > 0 ? Math.min(1, (previewMs - range.start_ms) / range.transition_ms) : 1
      const nextRange = previewClips[range.index + 1]?.range
      const outgoing = nextRange && nextRange.transition_ms > 0 && previewMs >= nextRange.start_ms
        ? Math.max(0, 1 - (previewMs - nextRange.start_ms) / nextRange.transition_ms)
        : 1
      video.volume = clip.mute ? 0 : Math.max(0, Math.min(1, incoming * outgoing))
      if (shouldPlay && video.paused) void video.play().catch(() => {
        setPreviewPlaying(false)
        message.info('视频暂未就绪，请稍后点击播放继续预览')
      })
    }
    previewAudioRefs.current.forEach((audio, index) => {
      const item = previewAudios[index]
      if (!audio || !item) return
      const elapsed = previewMs - (item.track.offset_ms ?? 0)
      const duration = item.media.durationMs
      const active = elapsed >= 0 && (Boolean(item.track.loop) || elapsed < duration)
      if (!active || !shouldPlay) audio.pause()
      if (!active) return
      const time = (item.track.loop && duration > 0 ? elapsed % duration : elapsed) / 1000
      if (audio.readyState >= 1 && Math.abs(audio.currentTime - time) > 0.15) audio.currentTime = time
      const fadeIn = item.track.fade_in_ms ? Math.min(1, elapsed / item.track.fade_in_ms) : 1
      const fadeOut = item.track.fade_out_ms ? Math.min(1, Math.max(0, totalDurationMs - elapsed) / item.track.fade_out_ms) : 1
      audio.volume = Math.max(0, Math.min(1, (item.track.volume ?? 1) * fadeIn * fadeOut))
      if (shouldPlay && audio.paused) void audio.play().catch(() => {})
    })
  }, [previewOpen, previewPlaying, previewMs, previewClips, previewAudios, totalDurationMs, message])

  return (
    <section
      className="drama-canvas-timeline-dock"
      aria-label="画布时间线剪辑轨"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('.ant-modal-content')) event.stopPropagation()
      }}
    >
      <div className="drama-canvas-timeline-header">
        <Space size={8} wrap>
          <Typography.Text strong style={{ fontSize: 13 }}>
            <ScissorOutlined /> 时间线成片剪辑
          </Typography.Text>
          <Tag style={{ margin: 0 }}>
            {timeline.clips.length} 片段 · {timeline.audio_tracks.length} 音轨 · {timeline.subtitles.length} 字幕 · 总时长 {formatMs(totalDurationMs)}
          </Tag>
          {canEdit && (
            <Button size="small" icon={<ThunderboltOutlined />} onClick={handleCollectAllVideos}>
              一键收集视频 ({readyVideos.length})
            </Button>
          )}
          <Button
            size="small"
            icon={<PlayCircleOutlined />}
            disabled={previewClips.length === 0}
            onClick={startPreviewModal}
          >
            串联预览
          </Button>
        </Space>

        <Space size={6} wrap>
          <Select
            size="small"
            value={aspectRatio}
            style={{ width: 76 }}
            options={[
              { value: '16:9', label: '16:9' },
              { value: '9:16', label: '9:16' },
              { value: '1:1', label: '1:1' },
            ]}
            onChange={(val) => setAspectRatio(val)}
          />
          <Select
            size="small"
            value={resolution}
            style={{ width: 78 }}
            options={[
              { value: '480p', label: '480p' },
              { value: '720p', label: '720p' },
              { value: '1080p', label: '1080p' },
            ]}
            onChange={(val) => setResolution(val)}
          />
          <Button
            size="small"
            icon={<HistoryOutlined />}
            onClick={() => {
              void onRefreshExports()
              setHistoryOpen(true)
            }}
          >
            成片历史 ({exportsList.length})
          </Button>
          {canEdit && (
            <Button
              size="small"
              type="primary"
              icon={<ExportOutlined />}
              loading={exporting || isExportRunning}
              disabled={timeline.clips.length === 0}
              onClick={() => void handleExport()}
            >
              {isExportRunning ? `导出中 ${activeTask?.progress ?? 20}%` : '导出成片 MP4'}
            </Button>
          )}
          <Button size="small" type="text" icon={<CloseOutlined />} aria-label="收起时间线" onClick={onClose} />
        </Space>
      </div>

      {isExportRunning && activeTask && (
        <div className="drama-canvas-timeline-progress">
          <span>{activeTask.stage || '正在合成成片…'}</span>
          <Progress percent={activeTask.progress ?? 25} size="small" style={{ width: 180, margin: 0 }} />
        </div>
      )}

      {!isExportRunning && latestReadyExport?.media_object_id && (
        <div className="drama-canvas-timeline-ready" role="status">
          <Space size={8} wrap>
            <Tag color="success" style={{ margin: 0 }}>成片已就绪</Tag>
            <Typography.Text strong style={{ fontSize: 12 }}>
              成片 #{latestReadyExport.id}
            </Typography.Text>
            {latestReadyExport.duration_ms && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {formatMs(latestReadyExport.duration_ms)}
              </Typography.Text>
            )}
          </Space>
          <Space size={6} wrap>
            <Button
              size="small"
              type="primary"
              icon={<PlayCircleOutlined />}
              onClick={() => onPlayExport(latestReadyExport)}
            >
              立即播放
            </Button>
            <Button
              size="small"
              icon={<DownloadOutlined />}
              href={buildUrl('/media/' + encodeURIComponent(latestReadyExport.media_object_id))}
              target="_blank"
              rel="noreferrer"
            >
              下载 MP4
            </Button>
            <Button
              size="small"
              icon={<HistoryOutlined />}
              onClick={() => {
                void onRefreshExports()
                setHistoryOpen(true)
              }}
            >
              查看历史
            </Button>
            <Button
              size="small"
              type="text"
              icon={<CloseOutlined />}
              aria-label="关闭成片就绪提示"
              onClick={onDismissReadyBanner}
            />
          </Space>
        </div>
      )}

      {!isExportRunning && syncWarning && !latestReadyExport && (
        <Alert
          type="info"
          showIcon
          closable
          message={syncWarning}
          onClose={onDismissReadyBanner}
        />
      )}

      {rangeState.error && (
        <Alert type="warning" showIcon message={`时间线素材需要检查：${rangeState.error}`} />
      )}

      <div className="drama-canvas-timeline-tracks">
        {/* 视频轨 */}
        <div className="drama-canvas-timeline-row">
          <div className="drama-canvas-timeline-track-label">
            <VideoCameraOutlined /> 视频轨
            {canEdit && (
              <Dropdown
                trigger={['click']}
                menu={{
                  items:
                    readyVideos.length > 0
                      ? readyVideos.map(({ node, media }) => ({
                          key: node.id,
                          label: `${media.label} (${formatMs(media.durationMs)})`,
                          onClick: () => handleAddVideoClip(node.id),
                        }))
                      : [{ key: 'empty', label: '暂无就绪视频节点', disabled: true }],
                }}
              >
                <Button size="small" type="link" icon={<PlusOutlined />} style={{ paddingInline: 2 }}>
                  添加
                </Button>
              </Dropdown>
            )}
          </div>
          <div className="drama-canvas-timeline-strip">
            {timeline.clips.length === 0 ? (
              <div className="drama-canvas-timeline-empty">
                点击「一键收集视频」或「+ 添加」编排镜头顺序与转场
              </div>
            ) : (
              timeline.clips.map((clip, idx) => {
                const node = nodeById.get(clip.node_id)
                const media = node ? resolveVideoNodeMedia(node) : null
                const rawDur = media?.durationMs ?? 5000
                const startMs = clip.trim_start_ms ?? 0
                const endMs = clip.trim_end_ms ?? rawDur
                const effMs = Math.max(100, endMs - startMs)
                const tr = clip.transition ?? 'cut'
                return (
                  <div key={clip.id} className="drama-canvas-timeline-clip">
                    <div
                      className="drama-canvas-timeline-clip-thumb"
                      title="点击在画布中定位该视频节点"
                      onClick={() => onFocusNode(clip.node_id)}
                    >
                      {media?.posterObjectId ? (
                        <MediaImage objectId={media.posterObjectId} variant="thumb" alt={media.label} />
                      ) : (
                        <VideoCameraOutlined />
                      )}
                      <span className="drama-canvas-timeline-clip-badge">#{idx + 1}</span>
                      <span className="drama-canvas-timeline-clip-dur">{formatMs(effMs)}</span>
                    </div>
                    <div className="drama-canvas-timeline-clip-meta">
                      <div className="drama-canvas-timeline-clip-title" title={media?.label ?? '节点已失效'}>
                        {media ? media.label : '视频节点已移除'}
                      </div>
                      {canEdit && (
                        <div className="drama-canvas-timeline-clip-controls">
                          <Tooltip title="左移">
                            <Button
                              size="small"
                              type="text"
                              icon={<ArrowLeftOutlined />}
                              disabled={idx === 0}
                              onClick={() => handleMoveClip(idx, -1)}
                            />
                          </Tooltip>
                          <Tooltip title="右移">
                            <Button
                              size="small"
                              type="text"
                              icon={<ArrowRightOutlined />}
                              disabled={idx === timeline.clips.length - 1}
                              onClick={() => handleMoveClip(idx, 1)}
                            />
                          </Tooltip>
                          <Tooltip title={clip.mute ? '取消原声静音' : '静音原声'}>
                            <Button
                              size="small"
                              type="text"
                              danger={Boolean(clip.mute)}
                              icon={clip.mute ? <AudioMutedOutlined /> : <SoundOutlined />}
                              onClick={() => handlePatchClip(clip.id, { mute: !clip.mute })}
                            />
                          </Tooltip>
                          <Popover
                            trigger="click"
                            title="片段裁剪与转场"
                            content={
                              <Space direction="vertical" size={8} style={{ width: 220 }}>
                                <Space size={6}>
                                  <span>起(秒)</span>
                                  <InputNumber
                                    size="small"
                                    min={0}
                                    max={Math.max(0, rawDur / 1000 - 0.2)}
                                    step={0.1}
                                    value={Number((startMs / 1000).toFixed(1))}
                                    onChange={(v) =>
                                      handlePatchClip(clip.id, { trim_start_ms: Math.max(0, Math.round((v ?? 0) * 1000)) })
                                    }
                                  />
                                </Space>
                                <Space size={6}>
                                  <span>止(秒)</span>
                                  <InputNumber
                                    size="small"
                                    min={0.2}
                                    max={rawDur / 1000}
                                    step={0.1}
                                    value={Number((endMs / 1000).toFixed(1))}
                                    onChange={(v) =>
                                      handlePatchClip(clip.id, {
                                        trim_end_ms: v != null ? Math.round(v * 1000) : null,
                                      })
                                    }
                                  />
                                </Space>
                                {idx > 0 && (
                                  <Space size={6}>
                                    <span>转场</span>
                                    <Select
                                      size="small"
                                      style={{ width: 112 }}
                                      value={tr}
                                      options={[
                                        { value: 'cut', label: '硬切' },
                                        { value: 'fade', label: '淡入淡出' },
                                        { value: 'dissolve', label: '叠化' },
                                      ]}
                                      onChange={(val) => handlePatchClip(clip.id, { transition: val })}
                                    />
                                  </Space>
                                )}
                              </Space>
                            }
                          >
                            <Button size="small" type="text" style={{ fontSize: 11, paddingInline: 4 }}>
                              {idx > 0 ? TRANSITION_LABELS[tr] : '裁剪'}
                            </Button>
                          </Popover>
                          <Tooltip title="移除片段">
                            <Button
                              size="small"
                              type="text"
                              danger
                              icon={<DeleteOutlined />}
                              onClick={() => handleRemoveClip(clip.id)}
                            />
                          </Tooltip>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* 音频轨 */}
        <div className="drama-canvas-timeline-row">
          <div className="drama-canvas-timeline-track-label">
            <SoundOutlined /> 音频轨
            {canEdit && (
              <Dropdown
                trigger={['click']}
                menu={{
                  items:
                    readyAudios.length > 0
                      ? readyAudios.map(({ node, media }) => {
                          const modeLabel = AUDIO_MODE_LABELS[resolveAudioResultMode(node.current_result)]
                          return {
                            key: node.id,
                            label: `[${modeLabel}] ${media.label} (${formatMs(media.durationMs)})`,
                            onClick: () => handleAddAudioTrack(node.id),
                          }
                        })
                      : [{ key: 'empty', label: '暂无就绪音频节点', disabled: true }],
                }}
              >
                <Button size="small" type="link" icon={<PlusOutlined />} style={{ paddingInline: 2 }}>
                  添加
                </Button>
              </Dropdown>
            )}
          </div>
          <div className="drama-canvas-timeline-strip">
            {timeline.audio_tracks.length === 0 ? (
              <div className="drama-canvas-timeline-empty">
                可选：添加旁白、配音或 BGM 音频节点进行混音导出
              </div>
            ) : (
              timeline.audio_tracks.map((track) => {
                const node = nodeById.get(track.node_id)
                const media = node ? resolveAudioNodeMedia(node) : null
                const trackType = track.track_type ?? 'voiceover'
                const tagColor = trackType === 'bgm' ? 'purple' : trackType === 'sfx' ? 'cyan' : 'magenta'
                const isHighlighted = highlightedAudioTrackId === track.id
                return (
                  <div
                    key={track.id}
                    className={`drama-canvas-timeline-audio-chip${isHighlighted ? ' is-highlighted' : ''}`}
                  >
                    <Tag color={tagColor} style={{ margin: 0, fontSize: 11 }}>
                      {TRACK_TYPE_LABELS[trackType]}
                    </Tag>
                    <span
                      className="drama-canvas-timeline-audio-name"
                      title={media?.label ?? '音频节点已失效'}
                      onClick={() => onFocusNode(track.node_id)}
                    >
                      {media ? media.label : '音频已移除'}
                    </span>
                    {canEdit && (
                      <>
                        <Popover
                          trigger="click"
                          title="音轨混音参数"
                          content={
                            <Space direction="vertical" size={8} style={{ width: 220 }}>
                              <Space size={6}>
                                <span>类型</span>
                                <Select
                                  size="small"
                                  style={{ width: 120 }}
                                  value={trackType}
                                  options={[
                                    { value: 'voiceover', label: '旁白 / 配音' },
                                    { value: 'bgm', label: 'BGM 背景乐' },
                                    { value: 'sfx', label: '音效' },
                                  ]}
                                  onChange={(val) => handlePatchAudio(track.id, { track_type: val })}
                                />
                              </Space>
                              <Space size={6}>
                                <span>起始偏移(秒)</span>
                                <InputNumber
                                  size="small"
                                  min={0}
                                  max={600}
                                  step={0.5}
                                  value={Number(((track.offset_ms ?? 0) / 1000).toFixed(1))}
                                  onChange={(v) =>
                                    handlePatchAudio(track.id, { offset_ms: Math.max(0, Math.round((v ?? 0) * 1000)) })
                                  }
                                />
                              </Space>
                              <div>
                                <div style={{ fontSize: 12 }}>音量：{Math.round((track.volume ?? 1) * 100)}%</div>
                                <Slider
                                  min={0}
                                  max={200}
                                  value={Math.round((track.volume ?? 1) * 100)}
                                  onChange={(v) => handlePatchAudio(track.id, { volume: v / 100 })}
                                />
                              </div>
                              <Space size={8}>
                                <span>循环铺满</span>
                                <Switch
                                  size="small"
                                  checked={Boolean(track.loop)}
                                  onChange={(checked) => handlePatchAudio(track.id, { loop: checked })}
                                />
                              </Space>
                            </Space>
                          }
                        >
                          <Button size="small" type="text" style={{ fontSize: 11, paddingInline: 4 }}>
                            {Math.round((track.volume ?? 1) * 100)}%
                            {track.loop ? ' · 循环' : ''}
                          </Button>
                        </Popover>
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          onClick={() => handleRemoveAudio(track.id)}
                        />
                      </>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>
      </div>

      <div className="drama-canvas-subtitle-section">
        <div className="drama-canvas-subtitle-toolbar">
          <Typography.Text strong>字幕轨 · {timeline.subtitles.length}/{MAX_SUBTITLES}</Typography.Text>
          <Space size={6} wrap>
            {canEdit && (
              <>
                <Button size="small" icon={<PlusOutlined />} disabled={timeline.subtitles.length >= MAX_SUBTITLES} onClick={handleAddSubtitle}>新增字幕</Button>
                <Button size="small" icon={<ThunderboltOutlined />} onClick={handleGenerateSubtitles}>从上游台词生成字幕</Button>
                <Button size="small" icon={<UploadOutlined />} loading={importingSubtitles} onClick={() => srtInputRef.current?.click()}>导入 SRT</Button>
                <input ref={srtInputRef} type="file" accept=".srt,application/x-subrip,text/plain" hidden onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void handleImportSrt(file)
                }} />
              </>
            )}
            <Button size="small" icon={<DownloadOutlined />} disabled={timeline.subtitles.length === 0} onClick={handleExportSrt}>导出 SRT</Button>
          </Space>
        </div>
        <SubtitleTrack subtitles={timeline.subtitles} durationMs={totalDurationMs} canEdit={canEdit} onChange={updateSubtitles} onEdit={setEditingSubtitle} />
        {sortedSubtitles.length > 0 && (
          <div className="drama-canvas-subtitle-list">
            {sortedSubtitles.map((subtitle, index) => (
              <div key={subtitle.id} className="drama-canvas-subtitle-list-item">
                <span className="drama-canvas-subtitle-time">{formatMs(subtitle.start_ms)} → {formatMs(subtitle.end_ms)}</span>
                {subtitle.speaker && <Tag>{subtitle.speaker}</Tag>}
                <span className="drama-canvas-subtitle-excerpt" title={subtitle.text}>{subtitle.text}</span>
                {canEdit && (
                  <Space size={2} wrap>
                    <Button size="small" type="text" icon={<EditOutlined />} aria-label={`编辑第 ${index + 1} 条字幕`} onClick={() => setEditingSubtitle(subtitle)}>编辑</Button>
                    <Button size="small" type="text" icon={<ScissorOutlined />} disabled={timeline.subtitles.length >= MAX_SUBTITLES || subtitle.end_ms - subtitle.start_ms < 2} onClick={() => handleSplitSubtitle(subtitle)}>拆分</Button>
                    <Button size="small" type="text" disabled={index + 1 >= sortedSubtitles.length} onClick={() => {
                      const next = sortedSubtitles[index + 1]
                      if (next) handleMergeSubtitle(subtitle, next)
                    }}>与下一条合并</Button>
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除第 ${index + 1} 条字幕`} onClick={() => updateSubtitles(timeline.subtitles.filter((item) => item.id !== subtitle.id), '删除字幕')} />
                  </Space>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {editingSubtitle && canEdit && (
        <SubtitleEditor key={editingSubtitle.id} subtitle={editingSubtitle} onSave={handleSaveSubtitle} onClose={() => setEditingSubtitle(null)} />
      )}

      {/* 全局成片时钟保证裁剪、转场重叠、音轨与字幕使用同一时间坐标。 */}
      <Modal
        title={`时间线多轨预览 · ${formatMs(previewMs)} / ${formatMs(totalDurationMs)}`}
        open={previewOpen}
        footer={null}
        width={800}
        destroyOnHidden
        onCancel={closePreview}
      >
        {previewClips.length > 0 && (
          <div className="drama-canvas-timeline-preview">
            <div
              ref={previewFrameRef}
              className="drama-canvas-timeline-preview-frame"
              style={{
                aspectRatio: aspectRatio.replace(':', '/'),
                width: `min(100%, ${380 * Number(aspectRatio.split(':')[0]) / Number(aspectRatio.split(':')[1])}px)`,
                background: SUBTITLE_STYLE_DEFAULTS.outline_color,
              }}
            >
              {activePreviewClips.map(({ clip, media, range }, index) => (
                <video
                  key={clip.id}
                  ref={(element) => {
                    if (element) previewVideoRefs.current.set(clip.id, element)
                    else previewVideoRefs.current.delete(clip.id)
                  }}
                  className="drama-canvas-timeline-preview-video"
                  aria-label={`第 ${range.index + 1} 段：${media.label}`}
                  playsInline
                  preload="auto"
                  muted={Boolean(clip.mute)}
                  src={buildUrl('/media/' + encodeURIComponent(media.mediaObjectId))}
                  poster={media.posterObjectId ? buildUrl('/media/' + encodeURIComponent(media.posterObjectId)) : undefined}
                  style={{ opacity: index > 0 && range.transition_ms > 0 ? Math.min(1, (previewMs - range.start_ms) / range.transition_ms) : 1 }}
                  onLoadedMetadata={(event) => {
                    event.currentTarget.currentTime = Math.max(0, Math.min(range.source_end_ms, range.source_start_ms + previewMs - range.start_ms)) / 1000
                  }}
                  onError={() => {
                    setPreviewPlaying(false)
                    message.error('预览视频加载失败，请检查素材是否仍可访问')
                  }}
                />
              ))}
              <div className="drama-canvas-timeline-preview-captions">
                {activePreviewSubtitles.map((subtitle) => {
                  const style = subtitleStyle(subtitle)
                  const scale = Math.min(previewSize.width, previewSize.height) / 720
                  const margin = style.margin_v * previewSize.height / 720
                  const stroke = Math.max(1, Math.round(2 * scale))
                  const css: CSSProperties = {
                    color: style.color,
                    fontSize: Math.max(1, style.font_size * scale),
                    left: '50%',
                    transform: style.position === 'middle' ? 'translate(-50%, -50%)' : 'translateX(-50%)',
                    top: style.position === 'top' ? margin : style.position === 'middle' ? '50%' : undefined,
                    bottom: style.position === 'bottom' ? margin : undefined,
                    textShadow: style.bg_opacity > 0.01 ? undefined : [
                      `${-stroke}px ${-stroke}px 0 ${style.outline_color}`,
                      `${stroke}px ${-stroke}px 0 ${style.outline_color}`,
                      `${-stroke}px ${stroke}px 0 ${style.outline_color}`,
                      `${stroke}px ${stroke}px 0 ${style.outline_color}`,
                    ].join(','),
                    backgroundColor: style.bg_opacity > 0.01
                      ? `${SUBTITLE_STYLE_DEFAULTS.outline_color}${Math.round(style.bg_opacity * 255).toString(16).padStart(2, '0')}`
                      : undefined,
                    padding: style.bg_opacity > 0.01 ? `${Math.max(4, Math.round(8 * scale))}px` : undefined,
                  }
                  return <span key={subtitle.id} className="drama-canvas-timeline-preview-subtitle" style={css}>{subtitle.text}</span>
                })}
              </div>
            </div>
            {previewAudios.map((item, index) => (
              <audio
                key={item.track.id}
                ref={(element) => { previewAudioRefs.current[index] = element }}
                src={buildUrl('/media/' + encodeURIComponent(item.media.mediaObjectId))}
                preload="metadata"
              />
            ))}
            <div className="drama-canvas-timeline-preview-controls">
              <Button icon={previewPlaying ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={togglePreviewPlayback}>{previewPlaying ? '暂停' : '播放'}</Button>
              <Slider
                aria-label="成片预览播放进度"
                min={0}
                max={Math.max(1, totalDurationMs)}
                step={10}
                value={previewMs}
                tooltip={{ formatter: (value) => formatMs(value ?? 0) }}
                onChange={seekPreview}
              />
              <Typography.Text>{formatMs(previewMs)} / {formatMs(totalDurationMs)}</Typography.Text>
            </div>
            <Typography.Text type="secondary">按裁剪与转场偏移同步预览字幕及音轨；最终转场和混音效果以导出 MP4 为准。</Typography.Text>
            <Space wrap>
              {previewClips.map((item, index) => (
                <Button key={item.clip.id} size="small" type={index === previewIdx ? 'primary' : 'default'} onClick={() => seekPreview(item.range.start_ms)}>
                  #{index + 1} {item.media.label}
                </Button>
              ))}
            </Space>
            {activePreviewSubtitles.length > 0 && (
              <div className="drama-canvas-timeline-preview-transcript">
                <Typography.Text type="secondary">当前字幕：</Typography.Text>
                {activePreviewSubtitles.map((subtitle) => <div key={subtitle.id}>{subtitle.speaker ? `${subtitle.speaker}：` : ''}{subtitle.text}</div>)}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* 成片导出历史弹窗 */}
      <Modal
        title="画布成片导出历史"
        open={historyOpen}
        footer={null}
        width={640}
        onCancel={() => setHistoryOpen(false)}
      >
        {exportsList.length === 0 ? (
          <Empty description="暂无画布成片导出记录" />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {exportsList.map((item) => (
              <div key={item.id} className="drama-canvas-history-item">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <Space size={8}>
                    <Tag
                      color={
                        item.status === 'ready'
                          ? 'success'
                          : item.status === 'failed'
                            ? 'error'
                            : 'processing'
                      }
                    >
                      {item.status === 'ready'
                        ? '已完成'
                        : item.status === 'failed'
                          ? '失败'
                          : '渲染中'}
                    </Tag>
                    <Typography.Text strong>成片 #{item.id}</Typography.Text>
                    {item.duration_ms && (
                      <Typography.Text type="secondary">{formatMs(item.duration_ms)}</Typography.Text>
                    )}
                    {typeof item.params?.resolution === 'string' && (
                      <Tag>{item.params.resolution}</Tag>
                    )}
                  </Space>
                  <Space size={4}>
                    {item.status === 'ready' && item.media_object_id && (
                      <>
                        <Button size="small" icon={<PlayCircleOutlined />} onClick={() => onPlayExport(item)}>
                          播放
                        </Button>
                        <Button
                          size="small"
                          type="link"
                          icon={<DownloadOutlined />}
                          href={buildUrl('/media/' + encodeURIComponent(item.media_object_id))}
                          target="_blank"
                          rel="noreferrer"
                        >
                          下载
                        </Button>
                      </>
                    )}
                    {canEdit && item.status !== 'pending' && item.status !== 'processing' && (
                      <Popconfirm
                        title="确认删除该导出记录与成片文件？"
                        okText="删除"
                        cancelText="取消"
                        onConfirm={() => void handleDeleteExport(item.id)}
                      >
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    )}
                  </Space>
                </div>
                {item.error_message && (
                  <Typography.Text type="danger" style={{ fontSize: 12 }}>
                    {item.error_message}
                  </Typography.Text>
                )}
                {typeof item.params.subtitle_burn_warning === 'string' && item.params.subtitle_burn_warning.trim() && (
                  <Alert type="warning" showIcon message={item.params.subtitle_burn_warning} />
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>
    </section>
  )
}

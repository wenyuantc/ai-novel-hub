import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  AudioMutedOutlined,
  CloseOutlined,
  DeleteOutlined,
  DownloadOutlined,
  ExportOutlined,
  HistoryOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ScissorOutlined,
  SoundOutlined,
  ThunderboltOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  App,
  Button,
  Dropdown,
  Empty,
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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildUrl, errorMessage } from '../../../api/client'
import { taskApi } from '../../../api/tasks'
import type { Task } from '../../../api/types'
import MediaImage from '../../../components/media/MediaImage'
import MediaVideo from '../../../components/media/MediaVideo'
import { canvasApi } from './api'
import {
  collectReadyVideoClips,
  computeTimelineDurationMs,
  resolveAudioNodeMedia,
  resolveVideoNodeMedia,
} from './model'
import type {
  CanvasDetail,
  CanvasExportRecord,
  CanvasTimeline,
  CanvasTimelineAudioTrack,
  CanvasTimelineClip,
  VideoAspectRatio,
  VideoResolution,
} from './types'

interface Props {
  canvasId: number
  canvas: CanvasDetail
  canEdit: boolean
  isCurrent: () => boolean
  ensureSaved: () => Promise<boolean>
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

export default function CanvasTimelineDock({
  canvasId,
  canvas,
  canEdit,
  isCurrent,
  ensureSaved,
  onChangeTimeline,
  onFocusNode,
  onClose,
}: Props) {
  const { message } = App.useApp()
  const timeline: CanvasTimeline = useMemo(
    () => ({
      clips: canvas.timeline?.clips ?? [],
      audio_tracks: canvas.timeline?.audio_tracks ?? [],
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

  const totalDurationMs = useMemo(
    () => computeTimelineDurationMs(timeline, canvas.nodes),
    [timeline, canvas.nodes],
  )

  const [resolution, setResolution] = useState<VideoResolution>('720p')
  const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>('16:9')
  const [exportsList, setExportsList] = useState<CanvasExportRecord[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [activeTask, setActiveTask] = useState<Task | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewIdx, setPreviewIdx] = useState(0)
  const [previewVideoModal, setPreviewVideoModal] = useState<CanvasExportRecord | null>(null)
  const previewVideoRef = useRef<HTMLVideoElement | null>(null)
  const previewAudioRefs = useRef<Array<HTMLAudioElement | null>>([])

  const loadExports = useCallback(async () => {
    try {
      const list = await canvasApi.listExports(canvasId)
      setExportsList(list)
    } catch {
      // 忽略静默拉取失败
    }
  }, [canvasId])

  useEffect(() => {
    let alive = true
    void canvasApi
      .listExports(canvasId)
      .then((list) => {
        if (alive) setExportsList(list)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [canvasId])

  // 轮询正在导出的画布成片任务
  useEffect(() => {
    if (!activeTask) return
    if (activeTask.status === 'succeeded' || activeTask.status === 'failed' || activeTask.status === 'cancelled') {
      return
    }
    let alive = true
    const timer = window.setInterval(() => {
      void taskApi
        .get(activeTask)
        .then((next) => {
          if (!alive) return
          setActiveTask(next)
          if (next.status === 'succeeded') {
            message.success('画布成片 MP4 导出成功！')
            void loadExports()
            setHistoryOpen(true)
          } else if (next.status === 'failed' || next.status === 'cancelled') {
            message.error(next.error || '画布成片导出失败')
            void loadExports()
          }
        })
        .catch(() => {})
    }, 1200)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [activeTask, loadExports, message])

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
    const next: CanvasTimelineAudioTrack = {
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

  const handleExport = async () => {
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
      const task = await canvasApi.createExport(
        canvasId,
        {
          clips: timeline.clips,
          audio_tracks: timeline.audio_tracks,
          resolution,
          aspect_ratio: aspectRatio,
        },
        isCurrent,
      )
      setActiveTask(task)
      message.info('已发起画布成片多轨导出任务，正在后台渲染…')
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setExporting(false)
    }
  }

  const handleDeleteExport = async (exportId: number) => {
    try {
      await canvasApi.deleteExport(canvasId, exportId, isCurrent)
      message.success('已删除导出记录')
      await loadExports()
    } catch (e) {
      message.error(errorMessage(e))
    }
  }

  const previewClips = useMemo(
    () =>
      timeline.clips
        .map((clip) => {
          const node = nodeById.get(clip.node_id)
          const media = node ? resolveVideoNodeMedia(node) : null
          return media ? { clip, media } : null
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    [timeline.clips, nodeById],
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
    setPreviewIdx(0)
    setPreviewOpen(true)
  }

  const syncAudiosOnPlay = () => {
    previewAudioRefs.current.forEach((el, idx) => {
      const item = previewAudios[idx]
      if (!el || !item) return
      el.volume = Math.max(0, Math.min(1, item.track.volume ?? 1))
      el.loop = Boolean(item.track.loop)
      if (el.paused) void el.play().catch(() => {})
    })
  }

  const stopPreviewAudios = () => {
    previewAudioRefs.current.forEach((el) => {
      if (el && !el.paused) el.pause()
    })
  }

  return (
    <section className="drama-canvas-timeline-dock" aria-label="画布时间线剪辑轨">
      <div className="drama-canvas-timeline-header">
        <Space size={8} wrap>
          <Typography.Text strong style={{ fontSize: 13 }}>
            <ScissorOutlined /> 时间线成片剪辑
          </Typography.Text>
          <Tag style={{ margin: 0 }}>
            {timeline.clips.length} 片段 · {timeline.audio_tracks.length} 音轨 · 总时长 {formatMs(totalDurationMs)}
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
              void loadExports()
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
                      ? readyAudios.map(({ node, media }) => ({
                          key: node.id,
                          label: `${media.label} (${formatMs(media.durationMs)})`,
                          onClick: () => handleAddAudioTrack(node.id),
                        }))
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
                return (
                  <div key={track.id} className="drama-canvas-timeline-audio-chip">
                    <Tag color="magenta" style={{ margin: 0, fontSize: 11 }}>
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

      {/* 串联预览弹窗 */}
      <Modal
        title={`时间线串联预览 (${previewIdx + 1}/${previewClips.length})`}
        open={previewOpen}
        footer={null}
        width={680}
        destroyOnClose
        onCancel={() => {
          stopPreviewAudios()
          setPreviewOpen(false)
        }}
      >
        {previewClips[previewIdx] && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <video
              key={`${previewClips[previewIdx].clip.id}-${previewIdx}`}
              ref={previewVideoRef}
              controls
              autoPlay
              muted={Boolean(previewClips[previewIdx].clip.mute)}
              src={buildUrl('/media/' + encodeURIComponent(previewClips[previewIdx].media.mediaObjectId))}
              style={{ width: '100%', maxHeight: 380, borderRadius: 8 }}
              onPlay={syncAudiosOnPlay}
              onPause={stopPreviewAudios}
              onEnded={() => {
                if (previewIdx + 1 < previewClips.length) {
                  setPreviewIdx((i) => i + 1)
                } else {
                  stopPreviewAudios()
                }
              }}
            />
            {previewAudios.map((item, idx) => (
              <audio
                key={item.track.id}
                ref={(el) => {
                  previewAudioRefs.current[idx] = el
                }}
                src={buildUrl('/media/' + encodeURIComponent(item.media.mediaObjectId))}
                preload="auto"
              />
            ))}
            <Space wrap>
              {previewClips.map((item, idx) => (
                <Button
                  key={item.clip.id}
                  size="small"
                  type={idx === previewIdx ? 'primary' : 'default'}
                  onClick={() => setPreviewIdx(idx)}
                >
                  #{idx + 1} {item.media.label}
                </Button>
              ))}
            </Space>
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
                        <Button size="small" icon={<PlayCircleOutlined />} onClick={() => setPreviewVideoModal(item)}>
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
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        title={previewVideoModal ? `成片预览 #${previewVideoModal.id}` : '成片预览'}
        open={Boolean(previewVideoModal)}
        footer={null}
        width={720}
        destroyOnClose
        onCancel={() => setPreviewVideoModal(null)}
      >
        {previewVideoModal?.media_object_id && (
          <MediaVideo objectId={previewVideoModal.media_object_id} label={`画布成片 #${previewVideoModal.id}`} />
        )}
      </Modal>
    </section>
  )
}

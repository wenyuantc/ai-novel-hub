import { CommentOutlined, PauseCircleOutlined, PlayCircleOutlined, ReloadOutlined } from '@ant-design/icons'
import { Alert, Button, Modal, Slider, Space, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { buildUrl } from '../../../api/client'
import { useModalWidth } from '../../../hooks/useIsMobile'
import { usePalette } from '../../../theme/usePalette'
import { CanvasCommentThreadList, CommentComposer } from './CanvasCommentThreadList'
import { clampUnitCoord, formatTimecodeMs } from './comments'
import { applyPendingReviewSeek, createReviewSeekState, queueReviewSeek } from './mediaReview'
import type { CanvasCommentControls, CanvasVideoReviewTarget } from './reviewTypes'
import type { CanvasCommentThread, CanvasDetail } from './types'

interface Props {
  target: CanvasVideoReviewTarget | null
  canvas: CanvasDetail
  review?: CanvasCommentControls
  onClose: () => void
}

interface FrameAnchor {
  timecodeMs: number
  x?: number
  y?: number
}

const MAX_TIMECODE_MS = 3_600_000

/** 仅在打开时挂载；按媒体对象重建播放器，避免旧版本元数据污染新版本。 */
export default function CanvasVideoReviewModal({ target, canvas, review, onClose }: Props) {
  if (!target) return null
  return <VideoReviewContent key={`${target.nodeId}:${target.objectId}`} target={target} canvas={canvas}
    review={review} onClose={onClose} />
}

function VideoReviewContent({ target, canvas, review, onClose }: Omit<Props, 'target'> & {
  target: CanvasVideoReviewTarget
}) {
  const width = useModalWidth(1180)
  const palette = usePalette()
  const videoRef = useRef<HTMLVideoElement>(null)
  const pendingSeekMsRef = useRef(createReviewSeekState())
  const seekSequenceRef = useRef(0)
  const node = canvas.nodes.find((candidate) => candidate.id === target.nodeId)
  const knownDuration = node?.ref_type ? node.reference?.duration_ms : node?.current_result?.duration_ms
  const [durationMs, setDurationMs] = useState(Math.min(MAX_TIMECODE_MS, knownDuration ?? 0))
  const [playing, setPlaying] = useState(false)
  const [pointMode, setPointMode] = useState(false)
  const targetScope = `${target.seekNonce}:${target.timecodeMs ?? 0}:${target.commentId ?? ''}`
  const [playback, setPlayback] = useState({ scope: targetScope, timecodeMs: target.timecodeMs ?? 0 })
  const currentMs = playback.scope === targetScope ? playback.timecodeMs : target.timecodeMs ?? 0
  const setCurrentMs = useCallback((timecodeMs: number) => setPlayback({ scope: targetScope, timecodeMs }), [targetScope])
  const [draft, setDraft] = useState<{ scope: string; anchor: FrameAnchor | null }>({ scope: targetScope, anchor: null })
  const anchor = draft.scope === targetScope ? draft.anchor : null
  const setAnchor = (value: FrameAnchor | null) => setDraft((current) => (
    value === null && current.scope !== targetScope ? current : { scope: targetScope, anchor: value }
  ))
  const [selection, setSelection] = useState({ scope: targetScope, id: target.commentId ?? null })
  const selectedId = selection.scope === targetScope ? selection.id : target.commentId ?? null
  const setSelectedId = (id: number | null) => setSelection({ scope: targetScope, id })
  const [size, setSize] = useState({ width: 16, height: 9 })
  const [error, setError] = useState('')
  const items = useMemo(() => (review?.items ?? [])
    .filter((item) => item.node_id === target.nodeId && item.target_type === 'video')
    .sort((a, b) => (a.timecode_ms ?? 0) - (b.timecode_ms ?? 0) || a.id - b.id), [review?.items, target.nodeId])
  const source = buildUrl('/media/' + encodeURIComponent(target.objectId))

  const seekTo = useCallback((requested: number) => {
    const state = pendingSeekMsRef.current
    queueReviewSeek(state, { nonce: ++seekSequenceRef.current, timecodeMs: requested })
    const requestedMs = state.pending?.timecodeMs ?? 0
    const actualMs = applyPendingReviewSeek(videoRef.current, state)
    setPlaying(false)
    setCurrentMs(actualMs ?? requestedMs)
  }, [setCurrentMs])

  useEffect(() => {
    // 这里只同步原生播放器；时间与暂停状态由原生 seeked/pause 事件更新。
    const state = pendingSeekMsRef.current
    queueReviewSeek(state, { nonce: ++seekSequenceRef.current, timecodeMs: target.timecodeMs ?? 0 })
    applyPendingReviewSeek(videoRef.current, state)
  }, [target.seekNonce, target.timecodeMs, target.commentId])

  const togglePlay = () => {
    const video = videoRef.current
    if (!video) return
    if (!video.paused) {
      video.pause()
      setPlaying(false)
      return
    }
    setError('')
    void video.play().then(() => setPlaying(true)).catch(() => {
      setPlaying(false)
      setError('暂时无法播放该视频，请重试或检查媒体文件。')
    })
  }

  const freezeFrame = (event?: MouseEvent<HTMLVideoElement>) => {
    const video = videoRef.current
    if (!video || !review?.canComment || review.busy || video.readyState < 1) return
    video.pause()
    setPlaying(false)
    const timecodeMs = Math.max(0, Math.min(MAX_TIMECODE_MS, Math.round(video.currentTime * 1000)))
    const point = event ? (() => {
      const rect = event.currentTarget.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return {}
      return { x: clampUnitCoord((event.clientX - rect.left) / rect.width),
        y: clampUnitCoord((event.clientY - rect.top) / rect.height) }
    })() : {}
    setCurrentMs(timecodeMs)
    setSelectedId(null)
    setAnchor({ timecodeMs, ...point })
  }

  const selectThread = (comment: CanvasCommentThread) => {
    setSelectedId(comment.id)
    seekTo(comment.timecode_ms ?? 0)
  }

  return (
    <Modal open title={target.title || '视频帧级审片'} width={width} footer={null} onCancel={onClose}
      className="drama-canvas-review-modal" centered>
      <div className={`drama-canvas-review-layout${review ? ' has-sidebar' : ''}`}>
        <section className="drama-canvas-review-player" aria-label="视频帧级定位">
          {error && <Alert type="error" showIcon message={error} />}
          <div className="drama-canvas-review-video-stage"
            style={{ maxWidth: `calc(62vh * ${size.width / size.height})`, marginInline: 'auto', position: 'relative' }}>
            <video ref={videoRef} src={source} playsInline preload="auto" aria-label={target.title || '审片视频'}
              style={{ display: 'block', width: '100%', height: 'auto' }}
              onLoadedMetadata={(event) => {
                const video = event.currentTarget
                if (video.videoWidth > 0 && video.videoHeight > 0) {
                  setSize({ width: video.videoWidth, height: video.videoHeight })
                }
                if (Number.isFinite(video.duration) && video.duration > 0) {
                  setDurationMs(Math.min(MAX_TIMECODE_MS, Math.round(video.duration * 1000)))
                }
                const actualMs = applyPendingReviewSeek(video, pendingSeekMsRef.current)
                if (actualMs !== null) {
                  setCurrentMs(actualMs)
                  setPlaying(false)
                }
              }}
              onTimeUpdate={(event) => setCurrentMs(Math.round(event.currentTarget.currentTime * 1000))}
              onSeeked={(event) => setCurrentMs(Math.round(event.currentTarget.currentTime * 1000))}
              onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
              onError={() => setError('视频加载失败，关联媒体可能已更新或删除。')}
              onClick={(event) => {
                if (pointMode && review?.canComment) freezeFrame(event)
                else togglePlay()
              }} />
            {items.filter((comment) => comment.anchor_x != null && comment.anchor_y != null
              && (comment.id === selectedId || Math.abs((comment.timecode_ms ?? 0) - currentMs) <= 300))
              .map((comment, index) => (
                <button type="button" key={comment.id}
                  className={`drama-canvas-comment-media-pin${comment.id === selectedId ? ' is-selected' : ''}`}
                  style={{ position: 'absolute', left: `${comment.anchor_x! * 100}%`, top: `${comment.anchor_y! * 100}%`,
                    background: comment.resolved ? palette.canvasComments.pinResolvedBg : palette.canvasComments.pinBg,
                    color: comment.resolved ? palette.canvasComments.pinResolvedText : palette.canvasComments.pinText,
                    borderColor: palette.canvasComments.pinBorder }}
                  aria-label={`定位${formatTimecodeMs(comment.timecode_ms ?? 0)}视频批注：${comment.body}`}
                  onClick={(event) => { event.stopPropagation(); selectThread(comment) }}>
                  {comment.resolved ? '✓' : index + 1}
                </button>
              ))}
            {anchor?.x != null && anchor.y != null && (
              <span className="drama-canvas-comment-media-pin is-draft" aria-label="待发表视频打点"
                style={{ position: 'absolute', left: `${anchor.x * 100}%`, top: `${anchor.y * 100}%`,
                  background: palette.canvasComments.pinBg, color: palette.canvasComments.pinText,
                  borderColor: palette.canvasComments.pinBorder }}>＋</span>
            )}
          </div>
          <div className="drama-canvas-review-timeline">
            <div className="drama-canvas-review-markers" aria-label="视频批注时间点">
              {items.map((comment) => (
                <button type="button" key={comment.id}
                  className={`drama-canvas-review-time-marker${comment.resolved ? ' is-resolved' : ''}${comment.id === selectedId ? ' is-selected' : ''}`}
                  style={{ left: `${Math.min(1, (comment.timecode_ms ?? 0) / Math.max(1, durationMs)) * 100}%`,
                    background: comment.resolved ? palette.canvasComments.timelineMarkerResolved
                      : palette.canvasComments.timelineMarker }}
                  title={`${formatTimecodeMs(comment.timecode_ms ?? 0)} · ${comment.body}`}
                  aria-label={`跳转视频批注 ${formatTimecodeMs(comment.timecode_ms ?? 0)}${comment.resolved ? '，已解决' : ''}`}
                  onClick={() => selectThread(comment)} />
              ))}
            </div>
            <Slider min={0} max={Math.max(1, durationMs)} value={Math.min(currentMs, Math.max(1, durationMs))}
              step={1} disabled={durationMs <= 0} tooltip={{ formatter: (value) => formatTimecodeMs(value ?? 0) }}
              ariaLabelForHandle="视频毫秒进度" onChange={seekTo} />
          </div>
          <Space wrap className="drama-canvas-review-controls">
            <Button icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={togglePlay}>
              {playing ? '暂停' : '播放'}
            </Button>
            {[-100, -40, 40, 100].map((step) => (
              <Button key={step} size="small" onClick={() => seekTo(currentMs + step)}>
                {step > 0 ? '+' : ''}{step}ms
              </Button>
            ))}
            <Typography.Text className="drama-canvas-review-timecode">
              {formatTimecodeMs(currentMs)} / {formatTimecodeMs(durationMs)}
            </Typography.Text>
          </Space>
          {review?.canComment && (
            <Space wrap className="drama-canvas-review-controls">
              <Button icon={<CommentOutlined />} onClick={() => freezeFrame()} disabled={durationMs <= 0 || review.busy}>
                在当前帧批注
              </Button>
              <Button type={pointMode ? 'primary' : 'default'} aria-pressed={pointMode}
                onClick={() => setPointMode((value) => !value)}>
                {pointMode ? '画面打点已开启' : '画面打点'}
              </Button>
              <Typography.Text type="secondary">点击画面时暂停并记录当前位置。</Typography.Text>
            </Space>
          )}
        </section>
        {review && (
          <aside className="drama-canvas-review-sidebar" aria-label="视频批注列表">
            <div className="drama-canvas-review-sidebar-heading">
              <Typography.Text strong>视频批注（{items.length}）</Typography.Text>
              <Button size="small" type="text" icon={<ReloadOutlined />} loading={review.loading}
                onClick={() => void review.onRefresh().catch(() => {})}>刷新</Button>
            </div>
            {anchor && review.canComment && (
              <div className="drama-canvas-comment-composer-panel">
                <Typography.Text strong>批注帧 {formatTimecodeMs(anchor.timecodeMs)}</Typography.Text>
                {anchor.x != null && <Typography.Text type="secondary"> · 已记录画面位置</Typography.Text>}
                <CommentComposer disabled={review.canCreate === false} key={`${anchor.timecodeMs}:${anchor.x ?? ''}:${anchor.y ?? ''}`}
                  autoFocus busy={review.busy} placeholder="记录这一帧需要调整的内容…" submitLabel="发表帧批注"
                  onCancel={() => setAnchor(null)}
                  onSubmit={async (body) => {
                    await review.onCreate({ target_type: 'video', node_id: target.nodeId,
                      result_id: target.resultId ?? undefined, timecode_ms: anchor.timecodeMs,
                      anchor_x: anchor.x, anchor_y: anchor.y, body })
                    setAnchor(null)
                  }} />
              </div>
            )}
            <CanvasCommentThreadList items={items} canvas={canvas} review={review}
              selectedCommentId={selectedId} onSelect={selectThread} />
          </aside>
        )}
      </div>
    </Modal>
  )
}

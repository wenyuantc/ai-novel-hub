import { CheckOutlined, CloseOutlined, PushpinOutlined } from '@ant-design/icons'
import { ViewportPortal, useStore, useViewport } from '@xyflow/react'
import { Button, Typography, theme } from 'antd'
import { memo, useEffect, useMemo, useRef } from 'react'
import { usePalette } from '../../../theme/usePalette'
import { CommentComposer } from './CanvasCommentThreadList'
import type { CanvasCommentCreateRequest, CanvasCommentThread } from './types'

export interface CanvasCommentPinsProps {
  items: CanvasCommentThread[]
  canComment: boolean
  placementMode: boolean
  draftPoint: { x: number; y: number } | null
  onCancelPlacement: () => void
  onSelect: (comment: CanvasCommentThread) => void
  onCreate: (request: CanvasCommentCreateRequest) => Promise<void>
  selectedCommentId?: number | null
  busy?: boolean
}

function PointCommentComposer({
  point, onCreate, onCancelPlacement, busy,
}: {
  point: { x: number; y: number }
  onCreate: CanvasCommentPinsProps['onCreate']
  onCancelPlacement: () => void
  busy?: boolean
}) {
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  return (
    <CommentComposer
      autoFocus
      busy={busy}
      placeholder="在此处写下审片意见"
      onCancel={onCancelPlacement}
      onSubmit={async (body) => {
        await onCreate({ target_type: 'canvas', anchor_x: point.x, anchor_y: point.y, body })
        if (mountedRef.current) onCancelPlacement()
      }}
    />
  )
}

const CanvasPinMarkers = memo(function CanvasPinMarkers({
  pins,
  selectedCommentId,
  onSelect,
}: {
  pins: CanvasCommentThread[]
  selectedCommentId?: number | null
  onSelect: (comment: CanvasCommentThread) => void
}) {
  // 仅订阅 zoom（不订阅 x/y），画布平移时不触发图钉重渲染
  const zoom = useStore((state) => state.transform[2])
  const palette = usePalette()
  const pinScale = 1 / Math.max(zoom, 0.2)
  return (
    <>
      {pins.map((comment, index) => (
        <button
          type="button"
          key={comment.id}
          className={`drama-canvas-comment-pin nodrag nopan nowheel${comment.resolved ? ' is-resolved' : ''}${
            comment.id === selectedCommentId ? ' is-selected' : ''}`}
          style={{
            position: 'absolute',
            left: comment.anchor_x ?? 0,
            top: comment.anchor_y ?? 0,
            transform: `translate(-50%, -100%) scale(${pinScale})`,
            transformOrigin: 'center bottom',
            pointerEvents: 'auto',
            background: comment.resolved ? palette.canvasComments.pinResolvedBg : palette.canvasComments.pinBg,
            color: comment.resolved ? palette.canvasComments.pinResolvedText : palette.canvasComments.pinText,
            borderColor: palette.canvasComments.pinBorder,
            boxShadow: comment.id === selectedCommentId ? `0 0 0 5px ${palette.canvasComments.pinActiveHalo}` : undefined,
          }}
          title={`${comment.resolved ? '已解决' : '待处理'}的画布批注：${comment.body}`}
          aria-label={`定位${comment.resolved ? '已解决' : '待处理'}画布批注 ${index + 1}`}
          aria-pressed={comment.id === selectedCommentId}
          onClick={(event) => { event.stopPropagation(); onSelect(comment) }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {comment.resolved ? <CheckOutlined /> : index + 1}
        </button>
      ))}
    </>
  )
})

function DraftCommentPopover({
  draftPoint,
  busy,
  onCreate,
  onCancelPlacement,
}: {
  draftPoint: { x: number; y: number }
  busy: boolean
  onCreate: CanvasCommentPinsProps['onCreate']
  onCancelPlacement: () => void
}) {
  const viewport = useViewport()
  const flowWidth = useStore((state) => state.width)
  const flowHeight = useStore((state) => state.height)
  const { token } = theme.useToken()
  const inverseZoom = 1 / Math.max(viewport.zoom, 0.01)
  const popupWidth = Math.min(320, Math.max(160, flowWidth - 32))
  const screenX = draftPoint.x * viewport.zoom + viewport.x
  const screenY = draftPoint.y * viewport.zoom + viewport.y
  const popupX = (Math.min(Math.max(screenX, 16), Math.max(16, flowWidth - popupWidth - 16)) - viewport.x) * inverseZoom
  const popupY = (Math.min(Math.max(screenY + 12, 16), Math.max(16, flowHeight - 250)) - viewport.y) * inverseZoom
  return (
    <div
      key={`${draftPoint.x}:${draftPoint.y}`}
      role="dialog"
      aria-label="在画布当前位置发表批注"
      className="drama-canvas-comment-point-popover nodrag nopan nowheel"
      style={{
        position: 'absolute', left: popupX, top: popupY, width: popupWidth,
        transform: `scale(${inverseZoom})`, transformOrigin: 'left top', pointerEvents: 'auto',
        background: token.colorBgElevated, color: token.colorText,
        borderColor: token.colorBorderSecondary, boxShadow: token.boxShadowSecondary,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="drama-canvas-comment-point-title">
        <Typography.Text strong><PushpinOutlined /> 画布批注</Typography.Text>
        <Button type="text" size="small" aria-label="退出画布打点" icon={<CloseOutlined />}
          disabled={busy} onClick={onCancelPlacement} />
      </div>
      <Typography.Paragraph type="secondary" className="drama-canvas-comment-point-coordinates">
        ({Math.round(draftPoint.x * 10) / 10}, {Math.round(draftPoint.y * 10) / 10})
      </Typography.Paragraph>
      <PointCommentComposer point={draftPoint} onCreate={onCreate} onCancelPlacement={onCancelPlacement} busy={busy} />
    </div>
  )
}

/** 画布流坐标下的图钉与浮窗，只有控件自身接收指针事件；无图钉且非打点态时不订阅视口。 */
export function CanvasCommentPins({
  items, canComment, placementMode, draftPoint, onCancelPlacement, onSelect, onCreate,
  selectedCommentId, busy = false,
}: CanvasCommentPinsProps) {
  const pins = useMemo(
    () => items.filter((comment) => comment.parent_id == null && comment.target_type === 'canvas'
      && comment.anchor_x != null && comment.anchor_y != null),
    [items],
  )
  const showDraft = Boolean(placementMode && canComment && draftPoint)
  if (pins.length === 0 && !showDraft) return null

  return (
    <ViewportPortal>
      <div className="drama-canvas-comment-pin-layer" style={{ pointerEvents: 'none', position: 'absolute', inset: 0 }}>
        {pins.length > 0 ? (
          <CanvasPinMarkers pins={pins} selectedCommentId={selectedCommentId} onSelect={onSelect} />
        ) : null}
        {showDraft && draftPoint ? (
          <DraftCommentPopover
            draftPoint={draftPoint}
            busy={busy}
            onCreate={onCreate}
            onCancelPlacement={onCancelPlacement}
          />
        ) : null}
      </div>
    </ViewportPortal>
  )
}

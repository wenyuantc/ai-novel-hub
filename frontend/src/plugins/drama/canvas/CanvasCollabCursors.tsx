import { ViewportPortal, useStore } from '@xyflow/react'
import { memo, useMemo } from 'react'
import { usePalette } from '../../../theme/usePalette'
import type { CanvasFlowNode } from './nodeContext'
import type { CanvasRemoteCursor, CanvasSoftLockItem } from './types'

export interface CanvasCollabCursorsProps {
  cursors: readonly CanvasRemoteCursor[]
  locks: Readonly<Record<string, readonly CanvasSoftLockItem[]>>
  nodes: readonly CanvasFlowNode[]
  localConnectionId: string | null
}

const CollabOverlayInner = memo(function CollabOverlayInner({
  remoteCursors,
  nodeLockBadges,
}: {
  remoteCursors: readonly CanvasRemoteCursor[]
  nodeLockBadges: ReadonlyArray<{
    nodeId: string
    x: number
    y: number
    label: string
    colorIndex: number
  }>
}) {
  // 仅订阅 zoom（不订阅 x/y），画布平移时不触发协同光标与软锁标签重渲染
  const zoom = useStore((state) => state.transform[2])
  const palette = usePalette()
  const seats = palette.canvasCollab.seats
  const inverseScale = 1 / Math.max(zoom, 0.2)

  return (
    <div className="drama-canvas-collab-layer" style={{ pointerEvents: 'none', position: 'absolute', inset: 0 }}>
      {nodeLockBadges.map((badge) => {
        const seat = seats[Math.abs(badge.colorIndex) % seats.length]
        return (
          <div
            key={`lock-${badge.nodeId}`}
            className="drama-canvas-collab-lock-pill"
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              transform: `translate3d(${badge.x}px, ${badge.y - 6}px, 0) translateY(-100%) scale(${inverseScale})`,
              transformOrigin: 'left bottom',
              background: seat.solid,
              color: seat.textOnSolid,
              borderColor: seat.border,
              boxShadow: `0 2px 8px ${seat.halo}`,
            }}
          >
            <span className="drama-canvas-collab-lock-dot" style={{ background: seat.textOnSolid }} />
            <span>{badge.label}</span>
          </div>
        )
      })}

      {remoteCursors.map((cursor) => {
        const seat = seats[Math.abs(cursor.color_index) % seats.length]
        return (
          <div
            key={cursor.connection_id}
            className="drama-canvas-collab-cursor"
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              transform: `translate3d(${cursor.x}px, ${cursor.y}px, 0) scale(${inverseScale})`,
              transformOrigin: '0 0',
            }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 18 18"
              fill="none"
              aria-hidden="true"
              className="drama-canvas-collab-cursor-arrow"
            >
              <path
                d="M2.2 1.8L15.4 7.4L9.5 9.6L7.3 15.6L2.2 1.8Z"
                fill={seat.solid}
                stroke={seat.textOnSolid}
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
            </svg>
            <span
              className="drama-canvas-collab-cursor-label"
              style={{
                background: seat.solid,
                color: seat.textOnSolid,
              }}
            >
              {cursor.username}
            </span>
          </div>
        )
      })}
    </div>
  )
})

/** 画布世界坐标下的远端协作者实时光标与节点提示性软锁胶囊（零指针事件拦截）。 */
export function CanvasCollabCursors({
  cursors,
  locks,
  nodes,
  localConnectionId,
}: CanvasCollabCursorsProps) {
  const remoteCursors = useMemo(
    () => cursors.filter((cursor) => cursor.connection_id !== localConnectionId),
    [cursors, localConnectionId],
  )

  const nodeLockBadges = useMemo(() => {
    const entries = Object.entries(locks)
    if (entries.length === 0) return []
    const nodePos = new Map(nodes.map((node) => [node.id, node.position]))
    const result: Array<{ nodeId: string; x: number; y: number; label: string; colorIndex: number }> = []
    for (const [nodeId, list] of entries) {
      const pos = nodePos.get(nodeId)
      if (!pos) continue
      const uniqueUsers = new Map<number, CanvasSoftLockItem>()
      for (const item of list) {
        if (localConnectionId && item.connection_id === localConnectionId) continue
        if (!uniqueUsers.has(item.user_id)) uniqueUsers.set(item.user_id, item)
      }
      if (uniqueUsers.size === 0) continue
      const users = [...uniqueUsers.values()]
      const primary = users[0]
      const label =
        users.length === 1
          ? `${primary.username} 正在编辑`
          : `${primary.username} 等 ${users.length} 人正在编辑`
      result.push({
        nodeId,
        x: pos.x,
        y: pos.y,
        label,
        colorIndex: primary.color_index,
      })
    }
    return result
  }, [locks, nodes, localConnectionId])

  if (remoteCursors.length === 0 && nodeLockBadges.length === 0) return null

  return (
    <ViewportPortal>
      <CollabOverlayInner remoteCursors={remoteCursors} nodeLockBadges={nodeLockBadges} />
    </ViewportPortal>
  )
}

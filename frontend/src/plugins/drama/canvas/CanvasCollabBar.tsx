import { EyeOutlined } from '@ant-design/icons'
import { Popover, Tooltip, theme } from 'antd'
import { memo, useMemo } from 'react'
import { usePalette } from '../../../theme/usePalette'
import { nodeDisplayTitle } from './model'
import type {
  CanvasCollabConnectionStatus,
  CanvasCollabMember,
  CanvasCollabRole,
  CanvasNode,
  CanvasRemoteCursor,
} from './types'

const MAX_VISIBLE_MEMBERS = 5

const ROLE_LABELS: Record<CanvasCollabRole, string> = {
  owner: '作者',
  editor: '协作者',
  viewer: '只读查看',
}

export interface CanvasCollabBarProps {
  enabled: boolean
  status: CanvasCollabConnectionStatus
  members: readonly CanvasCollabMember[]
  cursors: readonly CanvasRemoteCursor[]
  currentUserId: number | null
  nodes: readonly CanvasNode[]
  onFocusMember: (member: CanvasCollabMember, cursor: CanvasRemoteCursor | null) => void
}

function initialChar(username: string): string {
  const trimmed = username.trim()
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?'
}

export const CanvasCollabBar = memo(function CanvasCollabBar({
  enabled,
  status,
  members,
  cursors,
  currentUserId,
  nodes,
  onFocusMember,
}: CanvasCollabBarProps) {
  const palette = usePalette()
  const { token } = theme.useToken()
  const collabPalette = palette.canvasCollab

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])
  const cursorByUser = useMemo(() => {
    const map = new Map<number, CanvasRemoteCursor>()
    for (const item of cursors) {
      const prev = map.get(item.user_id)
      if (!prev || item.updated_at >= prev.updated_at) map.set(item.user_id, item)
    }
    return map
  }, [cursors])

  const orderedMembers = useMemo(() => {
    if (members.length <= 1 || currentUserId == null) return [...members]
    const selfList = members.filter((m) => m.user_id === currentUserId)
    const others = members.filter((m) => m.user_id !== currentUserId)
    return [...selfList, ...others]
  }, [members, currentUserId])

  if (!enabled) return null

  const statusColor =
    status === 'connected'
      ? collabPalette.statusConnected
      : status === 'connecting' || status === 'reconnecting'
        ? collabPalette.statusReconnecting
        : collabPalette.statusOffline
  const statusLabel =
    status === 'connected'
      ? `实时协同已连接（${orderedMembers.length} 人在线）`
      : status === 'connecting'
        ? '正在连接实时协同…'
        : status === 'reconnecting'
          ? '实时协同重连中（本地编辑可照常保存）'
          : '实时协同离线（仍可通过保存按钮同步）'

  const visible = orderedMembers.slice(0, MAX_VISIBLE_MEMBERS)
  const overflow = orderedMembers.slice(MAX_VISIBLE_MEMBERS)

  const renderMemberChip = (member: CanvasCollabMember, inPopover = false) => {
    const seat = collabPalette.seats[Math.abs(member.color_index) % collabPalette.seats.length]
    const isSelf = currentUserId != null && member.user_id === currentUserId
    const focusedNode = member.focus_node_id ? nodeById.get(member.focus_node_id) ?? null : null
    const cursor = cursorByUser.get(member.user_id) ?? null
    const canLocate = !isSelf && Boolean(focusedNode || cursor)
    const isViewer = member.role === 'viewer'
    const tooltipLines = [
      `${member.username}${isSelf ? '（我）' : ''} · ${ROLE_LABELS[member.role]}`,
      focusedNode ? `正在编辑：${nodeDisplayTitle(focusedNode)}` : null,
      canLocate ? '点击定位到其所在位置' : null,
    ].filter((line): line is string => Boolean(line))

    const button = (
      <button
        key={member.user_id}
        type="button"
        className={`drama-canvas-collab-member${canLocate ? ' is-locatable' : ''}${inPopover ? ' is-list-row' : ''}`}
        style={{
          borderColor: focusedNode ? seat.border : token.colorBorderSecondary,
          background: focusedNode ? seat.softBg : token.colorBgContainer,
          color: token.colorText,
        }}
        disabled={!canLocate}
        aria-label={tooltipLines.join('，')}
        onClick={() => {
          if (canLocate) onFocusMember(member, cursor)
        }}
      >
        <span
          className="drama-canvas-collab-avatar"
          style={{
            background: seat.solid,
            color: seat.textOnSolid,
            boxShadow: focusedNode ? `0 0 0 2px ${seat.halo}` : undefined,
          }}
        >
          {initialChar(member.username)}
        </span>
        <span className="drama-canvas-collab-name">
          {member.username}
          {isSelf ? '（我）' : ''}
        </span>
        {isViewer && (
          <span
            className="drama-canvas-collab-readonly-tag"
            style={{
              background: collabPalette.readonlyBg,
              color: collabPalette.readonlyText,
              borderColor: collabPalette.readonlyBorder,
            }}
          >
            <EyeOutlined /> 只读
          </span>
        )}
      </button>
    )

    if (inPopover) return button
    return (
      <Tooltip key={member.user_id} title={tooltipLines.join(' · ')}>
        {button}
      </Tooltip>
    )
  }

  return (
    <div className="drama-canvas-collab-bar" role="region" aria-label="画布实时协同在线成员">
      <Tooltip title={statusLabel}>
        <span className="drama-canvas-collab-status">
          <span className="drama-canvas-collab-dot" style={{ background: statusColor }} />
          {status === 'reconnecting' && <span className="drama-canvas-collab-status-text">重连中</span>}
          {status === 'offline' && <span className="drama-canvas-collab-status-text">离线</span>}
        </span>
      </Tooltip>
      <div className="drama-canvas-collab-members">
        {visible.map((member) => renderMemberChip(member, false))}
        {overflow.length > 0 && (
          <Popover
            trigger="click"
            title={`其余 ${overflow.length} 位在线成员`}
            content={
              <div className="drama-canvas-collab-overflow-list">
                {overflow.map((member) => renderMemberChip(member, true))}
              </div>
            }
          >
            <button
              type="button"
              className="drama-canvas-collab-overflow-btn"
              style={{
                background: token.colorFillSecondary,
                color: token.colorText,
                borderColor: token.colorBorderSecondary,
              }}
              aria-label={`查看其余 ${overflow.length} 位在线成员`}
            >
              +{overflow.length}
            </button>
          </Popover>
        )}
      </div>
    </div>
  )
})

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  currentRequestGeneration,
  notifyUnauthorized,
  watchRequestGeneration,
} from '../../../api/client'
import { useAuthStore } from '../../../stores/auth'
import { useProjectStore } from '../../../stores/project'
import type { Access } from '../components/PageScope'
import { CanvasCollabClient, emptyCollabSnapshot, type CanvasCollabSnapshot } from './collab'
import { createNodeId } from './model'
import type {
  CanvasChangedEvent,
  CanvasDragPreviewItem,
  CanvasOpsCommittedEvent,
} from './types'

function subscribeGeneration(listener: () => void): () => void {
  return watchRequestGeneration(listener).dispose
}

export interface UseCanvasCollabOptions {
  pid: number
  cid: number
  access: Access
  clientId?: string
  onWelcome?: (revision: number) => void
  onOpsCommitted?: (event: CanvasOpsCommittedEvent) => void
  onCanvasChanged?: (event: CanvasChangedEvent) => void
  onRoleDowngraded?: () => void
  onAccessRevoked?: () => void
  onPluginDisabled?: () => void
}

/**
 * 短剧画布多人实时协同 Hook：
 * - 严格仅对作品 owner 及已接受邀请的协作者（editor/viewer）建立 WebSocket，非成员管理员永不连入；
 * - 按账号、会话代次、作品作用域及授权版本隔离快照，切换身份/降级/撤权立即销毁旧连接并拒绝旧状态。
 */
export function useCanvasCollab({
  pid,
  cid,
  access,
  clientId: providedClientId,
  onWelcome,
  onOpsCommitted,
  onCanvasChanged,
  onRoleDowngraded,
  onAccessRevoked,
  onPluginDisabled,
}: UseCanvasCollabOptions) {
  const actor = useAuthStore((state) => state.user)
  const actorId = actor?.id
  const actorCreatedAt = actor?.created_at
  const generation = useSyncExternalStore(subscribeGeneration, currentRequestGeneration, currentRequestGeneration)
  const scopeVersion = useProjectStore((state) => state.scopeVersion)

  const role = access.role
  const isCollaborator = access.isCollaborator
  const authorizationVersion = access.authorizationVersion
  const canReadNow = access.canReadNow
  // 决策 D2：仅作品 owner 或已接受邀请的协作者（editor/viewer）连入实时协同房间
  const enabled = access.ready && access.canRead && (role === 'owner' || isCollaborator)

  const scopeKey = [
    pid,
    cid,
    actorId,
    actorCreatedAt,
    generation,
    scopeVersion,
    role,
    isCollaborator,
    authorizationVersion,
  ].join('/')

  const [generatedClientId] = useState(() => `c-${createNodeId()}`)
  const clientId = providedClientId ?? generatedClientId
  const [snapshot, setSnapshot] = useState<CanvasCollabSnapshot>(() => emptyCollabSnapshot(scopeKey, clientId))

  const isCurrent = useCallback(() => {
    const auth = useAuthStore.getState()
    const project = useProjectStore.getState()
    return (
      auth.status === 'authenticated' &&
      auth.user?.id === actorId &&
      auth.user?.created_at === actorCreatedAt &&
      currentRequestGeneration() === generation &&
      project.scopeVersion === scopeVersion &&
      project.project?.id === pid &&
      project.project.access.role === role &&
      project.project.access.is_collaborator === isCollaborator &&
      project.project.access.authorization_version === authorizationVersion &&
      canReadNow()
    )
  }, [actorId, actorCreatedAt, generation, scopeVersion, pid, role, isCollaborator, authorizationVersion, canReadNow])

  const client = useMemo(
    () =>
      new CanvasCollabClient({
        scopeKey,
        canvasId: cid,
        clientId,
        enabled,
        isCurrent,
        onChange: setSnapshot,
      }),
    [scopeKey, cid, clientId, enabled, isCurrent],
  )

  useEffect(() => {
    client.setCallbacks({
      onWelcome,
      onOpsCommitted,
      onCanvasChanged,
      onRoleDowngraded: () => {
        onRoleDowngraded?.()
        void useProjectStore.getState().verifyAccess()
      },
      onAccessRevoked: () => {
        onAccessRevoked?.()
        void useProjectStore.getState().verifyAccess()
      },
      onPluginDisabled: () => {
        onPluginDisabled?.()
        void useProjectStore.getState().verifyAccess()
      },
      onUnauthorized: () => {
        if (isCurrent()) notifyUnauthorized()
      },
    })
  }, [
    client,
    isCurrent,
    onWelcome,
    onOpsCommitted,
    onCanvasChanged,
    onRoleDowngraded,
    onAccessRevoked,
    onPluginDisabled,
  ])

  useEffect(() => {
    client.start()
    return () => client.stop()
  }, [client])

  const state =
    snapshot.scopeKey === scopeKey && enabled && isCurrent()
      ? snapshot
      : emptyCollabSnapshot(scopeKey, clientId)

  const sendCursor = useCallback(
    (x: number | null, y: number | null) => {
      client.sendCursor(x, y)
    },
    [client],
  )

  const sendDragPreview = useCallback(
    (nodes: CanvasDragPreviewItem[], groups: CanvasDragPreviewItem[]) => {
      client.sendDragPreview(nodes, groups)
    },
    [client],
  )

  const setFocusedNode = useCallback(
    (nodeId: string | null, field: string | null = null) => {
      client.sendNodeFocus(nodeId, field)
    },
    [client],
  )

  return {
    enabled,
    scopeKey,
    clientId,
    status: state.status,
    connectionId: state.connectionId,
    role: state.role,
    canEdit: state.canEdit,
    colorIndex: state.colorIndex,
    members: state.members,
    locks: state.locks,
    cursors: state.cursors,
    dragPreviews: state.dragPreviews,
    sendCursor,
    sendDragPreview,
    setFocusedNode,
  }
}

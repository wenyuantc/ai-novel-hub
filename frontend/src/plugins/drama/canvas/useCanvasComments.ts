import { App } from 'antd'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ApiError, currentRequestGeneration, errorMessage, watchRequestGeneration } from '../../../api/client'
import { useAuthStore } from '../../../stores/auth'
import { useProjectStore } from '../../../stores/project'
import type { Access } from '../components/PageScope'
import { useDramaSettings } from '../settings'
import { canvasApi } from './api'
import { CanvasCommentsController, emptyCommentsSnapshot } from './commentController'
import { createNodeId } from './model'
import { countCommentsWithReplies } from './comments'
import type { CanvasCommentControls } from './reviewTypes'
import type { CanvasCommentReply } from './types'

function subscribeGeneration(listener: () => void): () => void {
  return watchRequestGeneration(listener).dispose
}

/** 作品成员的审片状态按账号、页面及邀请轮次隔离，404 后立即撤下私有内容。 */
export function useCanvasComments({
  pid, cid, access, onRevoked,
}: { pid: number; cid: number; access: Access; onRevoked: () => void }) {
  const { message } = App.useApp()
  const settings = useDramaSettings()
  const actor = useAuthStore((state) => state.user)
  const actorId = actor?.id
  const actorCreatedAt = actor?.created_at
  const generation = useSyncExternalStore(subscribeGeneration, currentRequestGeneration, currentRequestGeneration)
  const scopeVersion = useProjectStore((state) => state.scopeVersion)
  const role = access.role
  const isCollaborator = access.isCollaborator
  const authorizationVersion = access.authorizationVersion
  const enabled = access.ready && access.canRead && (role === 'owner' || isCollaborator)
  const resolveAllowed = enabled && (role === 'owner' || (role === 'editor' && isCollaborator))
  const canReadNow = access.canReadNow
  const scopeKey = [pid, cid, actorId, actorCreatedAt, generation, scopeVersion, role,
    isCollaborator, authorizationVersion].join('/')
  const [snapshot, setSnapshot] = useState(() => emptyCommentsSnapshot(scopeKey))

  const isCurrent = useCallback(() => {
    const auth = useAuthStore.getState()
    const project = useProjectStore.getState()
    return auth.status === 'authenticated' && auth.user?.id === actorId
      && auth.user?.created_at === actorCreatedAt && currentRequestGeneration() === generation
      && project.scopeVersion === scopeVersion && project.project?.id === pid
      && project.project.access.role === role && project.project.access.is_collaborator === isCollaborator
      && project.project.access.authorization_version === authorizationVersion && canReadNow()
  }, [actorId, actorCreatedAt, generation, scopeVersion, pid, role, isCollaborator, authorizationVersion, canReadNow])

  const mayDelete = useCallback((comment: CanvasCommentReply) => enabled && (
    role === 'owner' || (role === 'editor' && isCollaborator && comment.author_id === actorId)
  ), [enabled, role, isCollaborator, actorId])
  const reportError = useCallback((error: unknown) => {
    message.error(errorMessage(error))
    if (error instanceof ApiError && error.status === 403) void useProjectStore.getState().refresh()
  }, [message])
  const revoked = useCallback(() => {
    message.warning('审片权限已变化，已清空当前批注，请刷新作品权限')
    onRevoked()
    void useProjectStore.getState().refresh()
  }, [message, onRevoked])
  const controller = useMemo(() => new CanvasCommentsController({
    scopeKey, canvasId: cid, enabled, canResolve: resolveAllowed, canDelete: mayDelete, isCurrent,
    transport: canvasApi, createId: createNodeId, onChange: setSnapshot, onError: reportError, onRevoked: revoked,
  }), [scopeKey, cid, enabled, resolveAllowed, mayDelete, isCurrent, reportError, revoked])

  useEffect(() => {
    controller.start()
    return () => controller.stop()
  }, [controller])

  // render 中即拒绝旧轮次快照，不能等待 effect 才清掉上一个账号的留言。
  const state = snapshot.scopeKey === scopeKey && enabled && isCurrent()
    ? snapshot : emptyCommentsSnapshot(scopeKey)
  const canComment = enabled && !state.blocked && isCurrent()
  const countWithReplies = countCommentsWithReplies(state.items)
  const canCreate = canComment && countWithReplies < settings.max_comments_per_canvas
  const assertCapacity = useCallback(() => {
    if (countWithReplies >= settings.max_comments_per_canvas) {
      const detail = `画布批注及回复已达上限（${settings.max_comments_per_canvas}），请先删除旧批注`
      message.warning(detail)
      throw new Error(detail)
    }
  }, [countWithReplies, settings.max_comments_per_canvas, message])
  const controls = useMemo<CanvasCommentControls>(() => ({
    items: state.items, loading: state.loading, busy: state.busy, canComment, canCreate,
    canResolve: canComment && resolveAllowed,
    canDelete: (comment) => canComment && mayDelete(comment),
    onCreate: async (request) => { assertCapacity(); await controller.create(request) },
    onReply: async (id, body) => { assertCapacity(); await controller.reply(id, body) },
    onResolve: (id, resolved) => controller.resolve(id, resolved),
    onDelete: (id) => controller.delete(id),
    onRefresh: () => controller.refresh(),
  }), [state.items, state.loading, state.busy, canComment, canCreate, resolveAllowed, mayDelete, controller, assertCapacity])
  return { controls, scopeKey, unresolvedCount: state.unresolvedCount, totalCount: state.totalCount, blocked: state.blocked }
}

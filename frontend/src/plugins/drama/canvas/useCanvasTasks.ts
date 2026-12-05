import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ApiError,
  captureProjectFailureForRequest,
  errorMessage,
  watchRequestGeneration,
} from '../../../api/client'
import { isAbortError } from '../../../api/sse'
import { hasTaskIdentity, subscribeTask, taskApi } from '../../../api/tasks'
import type { Task } from '../../../api/types'
import { useProjectStore } from '../../../stores/project'
import { useTasksStore } from '../../../stores/tasks'
import {
  applyTaskEventToNodeState,
  applyTaskEventToNodeStates,
  bindTaskToNodeStates,
  clearTaskNodeStates,
  canFollowCanvasTask,
  isCurrentCanvasTask,
  matchTaskToNodeIds,
  type NodeTaskState,
} from './taskState'
import type { CanvasTaskStatusOutcome } from './imageStudio'
import type { CanvasNode } from './types'

/** 画布任务跟踪结束结果：成功时 result 为后端终态载荷（图片任务为 {result_id, node_id, kind, media_object_id}）。 */
export interface CanvasTaskOutcome {
  status: CanvasTaskStatusOutcome
  result: unknown
  detail: string
}

const DETACHED: CanvasTaskOutcome = { status: 'detached', result: null, detail: '' }

export interface UnmappedCanvasTask {
  key: string
  task: Task
  reconnecting: boolean
}

interface TrackedStream {
  nodeId: string | null
  nodeIds: string[]
  identity: Pick<Task, 'id' | 'task_key'>
  controller: AbortController
  projectScope: ReturnType<typeof captureProjectFailureForRequest> | null
  /** 本次订阅的结束结果；trackSubmittedTask 遇到已被接续的同一任务时复用，避免误报 detached */
  outcome?: Promise<CanvasTaskOutcome>
}

function taskInstanceKey(task: Pick<Task, 'id' | 'task_key'>): string {
  return `${task.id}:${task.task_key ?? ''}`
}

/**
 * 画布多节点并行任务订阅管理：
 * - 不同节点可以同时运行、互不阻塞；
 * - 刷新页面后自动按 plugin_scope 与 latest_result.task_id 接续仍在运行的任务；
 * - 卸载或权限/会话变更仅断开 SSE 订阅，不取消后台任务。
 */
export function useCanvasTasks({
  pid,
  sid,
  cid,
  canEditNow,
  canUseAINow,
  onRefresh,
}: {
  pid: number
  sid: number
  cid: number
  canEditNow: () => boolean
  canUseAINow: () => boolean
  onRefresh: () => void
}) {
  const [byNode, setByNode] = useState<Record<string, NodeTaskState>>({})
  const [submittingNodes, setSubmittingNodes] = useState<ReadonlySet<string>>(() => new Set())
  const [unmappedTasks, setUnmappedTasks] = useState<UnmappedCanvasTask[]>([])
  const [taskError, setTaskError] = useState('')

  const canEditRef = useRef(canEditNow)
  const canUseAIRef = useRef(canUseAINow)
  const refreshRef = useRef(onRefresh)
  useEffect(() => { canEditRef.current = canEditNow }, [canEditNow])
  useEffect(() => { canUseAIRef.current = canUseAINow }, [canUseAINow])
  useEffect(() => { refreshRef.current = onRefresh }, [onRefresh])

  const generationRef = useRef(0)
  const controllersRef = useRef<Map<string, TrackedStream>>(new Map())
  const submittingRef = useRef<Set<string>>(new Set())

  const resetAll = useCallback(() => {
    generationRef.current += 1
    for (const entry of controllersRef.current.values()) entry.controller.abort()
    controllersRef.current.clear()
    submittingRef.current = new Set()
    setByNode({})
    setSubmittingNodes(new Set())
    setUnmappedTasks([])
    setTaskError('')
  }, [])

  useEffect(() => {
    const controllers = controllersRef.current
    const unsubProject = useProjectStore.subscribe(() => {
      const revokedTasks: Array<Pick<Task, 'id' | 'task_key'>> = []
      const revokedKeys: string[] = []
      for (const [key, entry] of controllers.entries()) {
        if (entry.projectScope && !entry.projectScope.isCurrent()) {
          entry.controller.abort()
          controllers.delete(key)
          revokedKeys.push(key)
          revokedTasks.push(entry.identity)
        }
      }
      if (revokedTasks.length > 0) {
        setByNode((prev) => revokedTasks.reduce((states, task) => clearTaskNodeStates(states, task), prev))
      }
      if (revokedKeys.length > 0) {
        const set = new Set(revokedKeys)
        setUnmappedTasks((prev) => prev.filter((item) => !set.has(item.key)))
      }
    })
    const genWatch = watchRequestGeneration(resetAll)
    return () => {
      unsubProject()
      genWatch.dispose()
      generationRef.current += 1
      for (const entry of controllers.values()) entry.controller.abort()
      controllers.clear()
    }
  }, [resetAll])

  const runFollow = useCallback(
    async (
      initial: Task,
      mappedNodeId: string | null,
      aliases: readonly string[] = [],
    ): Promise<CanvasTaskOutcome> => {
      if (!hasTaskIdentity(initial)) return DETACHED
      const key = taskInstanceKey(initial)
      if (controllersRef.current.has(key)) return DETACHED

      const gen = generationRef.current
      const identity = { id: initial.id, task_key: initial.task_key }
      const controller = new AbortController()
      const projectId = initial.project_id
      const projectFailure =
        typeof projectId === 'number' && Number.isSafeInteger(projectId) && projectId > 0
          ? captureProjectFailureForRequest(`/projects/${projectId}/tasks`)
          : null
      const nodeIds = [...new Set([...(mappedNodeId ? [mappedNodeId] : []), ...aliases])]
      controllersRef.current.set(key, {
        nodeId: mappedNodeId, nodeIds, identity, controller, projectScope: projectFailure,
      })

      const isCurrent = () =>
        gen === generationRef.current &&
        controllersRef.current.get(key)?.controller === controller &&
        (!projectFailure || projectFailure.isCurrent())

      if (nodeIds.length > 0) {
        setByNode((prev) => bindTaskToNodeStates(prev, initial, nodeIds))
      } else {
        setUnmappedTasks((prev) => [
          ...prev.filter((item) => item.key !== key),
          { key, task: initial, reconnecting: false },
        ])
      }

      const updateNode = (event: Parameters<typeof applyTaskEventToNodeState>[2]) => {
        const aliases = controllersRef.current.get(key)?.nodeIds ?? []
        if (aliases.length === 0) return
        setByNode((prev) => applyTaskEventToNodeStates(prev, identity, aliases, event))
      }

      const updateUnmapped = (updater: (item: UnmappedCanvasTask) => UnmappedCanvasTask) => {
        setUnmappedTasks((prev) => prev.map((item) => (item.key === key ? updater(item) : item)))
      }

      try {
        const end = await subscribeTask(
          identity,
          {
            onSnapshot: (task, text) => {
              if (!isCurrent()) return
              if (controllersRef.current.get(key)?.nodeId) {
                updateNode({ type: 'snapshot', task, text })
              } else {
                updateUnmapped((item) => ({ ...item, reconnecting: false, task: task ?? item.task }))
              }
            },
            onDelta: (delta) => {
              if (!isCurrent()) return
              updateNode({ type: 'delta', text: delta })
            },
            onReset: () => {
              if (!isCurrent()) return
              updateNode({ type: 'reset' })
            },
            onStage: (stage) => {
              if (!isCurrent()) return
              if (controllersRef.current.get(key)?.nodeId) {
                updateNode({ type: 'stage', stage })
              } else {
                updateUnmapped((item) => ({ ...item, task: { ...item.task, stage } }))
              }
            },
            onProgress: (progress) => {
              if (!isCurrent()) return
              if (controllersRef.current.get(key)?.nodeId) {
                updateNode({ type: 'progress', progress })
              } else {
                updateUnmapped((item) => ({
                  ...item,
                  task: { ...item.task, status: progress.status, progress: progress.progress, stage: progress.stage },
                }))
                if (progress.status === 'running') refreshRef.current()
              }
            },
            onReconnect: () => {
              if (!isCurrent()) return
              if (controllersRef.current.get(key)?.nodeId) updateNode({ type: 'reconnect' })
              else updateUnmapped((item) => ({ ...item, reconnecting: true }))
            },
            onProjectAccessDenied: () => {
              if (!isCurrent()) return
              setByNode((prev) => clearTaskNodeStates(prev, identity))
              setUnmappedTasks((prev) => prev.filter((item) => item.key !== key))
            },
          },
          controller.signal,
          { projectFailure },
        )
        if (!isCurrent()) return DETACHED
        if ((end.status === 'failed' || end.status === 'interrupted') && end.detail) {
          setTaskError(end.detail)
        }
        refreshRef.current()
        if (end.status === 'succeeded') {
          return { status: 'done', result: end.unpublished ? null : end.result, detail: end.unpublished ? end.detail : '' }
        }
        if (end.status === 'failed' || end.status === 'cancelled' || end.status === 'interrupted') {
          return { status: end.status, result: null, detail: end.detail }
        }
        return DETACHED
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || !isCurrent()) return DETACHED
        const detail = errorMessage(err)
        setTaskError(detail)
        refreshRef.current()
        return { status: 'failed', result: null, detail }
      } finally {
        if (gen === generationRef.current && controllersRef.current.get(key)?.controller === controller) {
          controllersRef.current.delete(key)
          setByNode((prev) => clearTaskNodeStates(prev, identity))
          setUnmappedTasks((prev) => prev.filter((item) => item.key !== key))
        }
      }
    },
    [],
  )

  /** 订阅任务直到终态；runFollow 在首个 await 前同步登记跟踪项，这里把结束 Promise 挂到新登记项上供复用。 */
  const followTask = useCallback(
    (initial: Task, mappedNodeId: string | null, aliases: readonly string[] = []): Promise<CanvasTaskOutcome> => {
      const outcome = runFollow(initial, mappedNodeId, aliases)
      if (hasTaskIdentity(initial)) {
        const entry = controllersRef.current.get(taskInstanceKey(initial))
        if (entry && entry.outcome === undefined) entry.outcome = outcome
      }
      return outcome
    },
    [runFollow],
  )

  /** 首次加载画布后自动接续该画布下仍在排队或运行中的任务。 */
  const syncActiveTasks = useCallback(
    async (nodes: readonly CanvasNode[]) => {
      if (!pid || !canEditRef.current()) return
      const gen = generationRef.current
      try {
        const tasks = await taskApi.list({ project_id: pid, active: true, limit: 100 })
        if (gen !== generationRef.current || !canEditRef.current()) return
        const matching = tasks.filter((task) => isCurrentCanvasTask(task, sid, cid))
        for (const task of matching) {
          if (!canFollowCanvasTask(task, { canEdit: canEditRef.current(), canUseAI: canUseAIRef.current() })) continue
          const nodeIds = matchTaskToNodeIds(task, nodes)
          const nid = nodeIds[0] ?? null
          const key = taskInstanceKey(task)
          const tracked = controllersRef.current.get(key)
          if (tracked) {
            if (nid) {
              tracked.nodeId = nid
              const aliases = [...new Set([...tracked.nodeIds, ...nodeIds])]
              if (aliases.length !== tracked.nodeIds.length || aliases.some((id, index) => id !== tracked.nodeIds[index])) {
                tracked.nodeIds = aliases
                setUnmappedTasks((prev) => prev.filter((item) => item.key !== key))
                setByNode((prev) => bindTaskToNodeStates(prev, task, aliases))
              }
            }
            continue
          }
          void followTask(task, nid, nodeIds)
        }
      } catch (err) {
        if (gen === generationRef.current && canEditRef.current()) {
          setTaskError(errorMessage(err))
        }
      }
    },
    [pid, sid, cid, followTask],
  )

  const startNodeRun = useCallback(
    async (
      nodeId: string,
      submit: () => Promise<Task>,
      waitForCompletion = false,
      options: { requiresAI?: boolean; resolveNodeIds?: (task: Task) => readonly string[] } = {},
    ): Promise<CanvasTaskStatusOutcome> => {
      const requiresAI = options.requiresAI ?? true
      if (!canEditRef.current() || (requiresAI && !canUseAIRef.current())) return 'detached'
      if (submittingRef.current.has(nodeId)) return 'detached'
      const gen = generationRef.current
      const nextSub = new Set(submittingRef.current)
      nextSub.add(nodeId)
      submittingRef.current = nextSub
      setSubmittingNodes(nextSub)
      setTaskError('')
      let followPromise: Promise<CanvasTaskOutcome>
      try {
        const task = await submit()
        if (gen !== generationRef.current || !canEditRef.current() || (requiresAI && !canUseAIRef.current())) {
          return 'detached'
        }
        useTasksStore.getState().track(task)
        const aliases = options.resolveNodeIds ? options.resolveNodeIds(task) : []
        followPromise = followTask(task, aliases[0] ?? nodeId, aliases.length > 0 ? aliases : [nodeId])
        refreshRef.current()
      } catch (err) {
        if (gen === generationRef.current && canEditRef.current()) {
          setTaskError(errorMessage(err))
        }
        return 'failed'
      } finally {
        if (gen === generationRef.current) {
          const cleared = new Set(submittingRef.current)
          cleared.delete(nodeId)
          submittingRef.current = cleared
          setSubmittingNodes(cleared)
        }
      }
      return waitForCompletion ? (await followPromise).status : 'done'
    },
    [followTask],
  )

  /**
   * 显式登记由 edit-image / character-sheet 等接口返回的已入队任务，并返回跟踪结束的 Promise（调用方可忽略）：
   * - 若短任务在响应返回前已达终态，直接刷新画布（并暴露错误）绝不卡在 pending；此时 result 为 null，
   *   需要结果的调用方应按任务 ID 从节点历史结果中读取（TaskOut 不含 result）；
   * - 若仍处于排队/运行中，立即进入全局任务追踪并建立 SSE 订阅，结束时带回终态载荷。
   */
  const trackSubmittedTask = useCallback(
    (task: Task | null | undefined, nodeId: string, aliases: readonly string[] = []): Promise<CanvasTaskOutcome> => {
      if (!task || !hasTaskIdentity(task) || !canEditRef.current()) return Promise.resolve(DETACHED)
      useTasksStore.getState().track(task)
      if (
        task.status === 'succeeded' ||
        task.status === 'failed' ||
        task.status === 'cancelled' ||
        task.status === 'interrupted'
      ) {
        if ((task.status === 'failed' || task.status === 'interrupted') && task.error) {
          setTaskError(task.error)
        }
        refreshRef.current()
        return Promise.resolve({
          status: task.status === 'succeeded' ? 'done' : task.status,
          result: null,
          detail: task.error,
        })
      }
      if (!canFollowCanvasTask(task, { canEdit: canEditRef.current(), canUseAI: canUseAIRef.current() })) {
        return Promise.resolve(DETACHED)
      }
      // 自动接续（syncActiveTasks）可能已抢先订阅同一任务：复用其结束结果，而不是返回 detached
      const existing = controllersRef.current.get(taskInstanceKey(task))?.outcome
      if (existing) return existing
      return followTask(task, nodeId, aliases)
    },
    [followTask],
  )

  const cancelTask = useCallback(async (task: Task) => {
    try {
      await taskApi.cancel(task)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return
      if (canEditRef.current()) setTaskError(errorMessage(err))
    }
  }, [])

  const clearError = useCallback(() => setTaskError(''), [])

  return {
    byNode,
    submittingNodes,
    unmappedTasks,
    taskError,
    clearError,
    syncActiveTasks,
    startNodeRun,
    trackSubmittedTask,
    cancelTask,
  }
}

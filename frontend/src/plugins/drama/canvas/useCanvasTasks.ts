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
  isCurrentCanvasTask,
  matchTaskToNodeId,
  type NodeTaskState,
} from './taskState'
import type { CanvasNode } from './types'

export interface UnmappedCanvasTask {
  key: string
  task: Task
  reconnecting: boolean
}

interface TrackedStream {
  nodeId: string | null
  controller: AbortController
  projectScope: ReturnType<typeof captureProjectFailureForRequest> | null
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
      const revokedNodes: string[] = []
      const revokedKeys: string[] = []
      for (const [key, entry] of controllers.entries()) {
        if (entry.projectScope && !entry.projectScope.isCurrent()) {
          entry.controller.abort()
          controllers.delete(key)
          revokedKeys.push(key)
          if (entry.nodeId) revokedNodes.push(entry.nodeId)
        }
      }
      if (revokedNodes.length > 0) {
        setByNode((prev) => {
          const next = { ...prev }
          for (const nid of revokedNodes) delete next[nid]
          return next
        })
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

  const followTask = useCallback(
    async (
      initial: Task,
      mappedNodeId: string | null,
    ): Promise<'done' | 'failed' | 'cancelled' | 'interrupted' | 'detached'> => {
      if (!hasTaskIdentity(initial)) return 'detached'
      const key = taskInstanceKey(initial)
      if (controllersRef.current.has(key)) return 'detached'

      const gen = generationRef.current
      const identity = { id: initial.id, task_key: initial.task_key }
      const controller = new AbortController()
      const projectId = initial.project_id
      const projectFailure =
        typeof projectId === 'number' && Number.isSafeInteger(projectId) && projectId > 0
          ? captureProjectFailureForRequest(`/projects/${projectId}/tasks`)
          : null
      controllersRef.current.set(key, { nodeId: mappedNodeId, controller, projectScope: projectFailure })

      const isCurrent = () =>
        gen === generationRef.current &&
        controllersRef.current.get(key)?.controller === controller &&
        (!projectFailure || projectFailure.isCurrent())

      if (mappedNodeId) {
        setByNode((prev) => ({
          ...prev,
          [mappedNodeId]: applyTaskEventToNodeState(prev[mappedNodeId], mappedNodeId, {
            type: 'start',
            task: initial,
          })!,
        }))
      } else {
        setUnmappedTasks((prev) => [
          ...prev.filter((item) => item.key !== key),
          { key, task: initial, reconnecting: false },
        ])
      }

      const updateNode = (event: Parameters<typeof applyTaskEventToNodeState>[2]) => {
        const currentNodeId = controllersRef.current.get(key)?.nodeId
        if (!currentNodeId) return
        setByNode((prev) => {
          const updated = applyTaskEventToNodeState(prev[currentNodeId], currentNodeId, event)
          if (!updated) return prev
          return { ...prev, [currentNodeId]: updated }
        })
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
              const nid = controllersRef.current.get(key)?.nodeId
              if (nid) {
                setByNode((prev) => {
                  const next = { ...prev }
                  delete next[nid]
                  return next
                })
              }
              setUnmappedTasks((prev) => prev.filter((item) => item.key !== key))
            },
          },
          controller.signal,
          { projectFailure },
        )
        if (!isCurrent()) return 'detached'
        if ((end.status === 'failed' || end.status === 'interrupted') && end.detail) {
          setTaskError(end.detail)
        }
        refreshRef.current()
        if (end.status === 'succeeded') return 'done'
        if (end.status === 'failed' || end.status === 'cancelled' || end.status === 'interrupted') {
          return end.status
        }
        return 'detached'
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || !isCurrent()) return 'detached'
        setTaskError(errorMessage(err))
        refreshRef.current()
        return 'failed'
      } finally {
        if (gen === generationRef.current && controllersRef.current.get(key)?.controller === controller) {
          const nid = controllersRef.current.get(key)?.nodeId
          controllersRef.current.delete(key)
          if (nid) {
            setByNode((prev) => {
              if (prev[nid]?.task.id !== initial.id) return prev
              const next = { ...prev }
              delete next[nid]
              return next
            })
          }
          setUnmappedTasks((prev) => prev.filter((item) => item.key !== key))
        }
      }
    },
    [],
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
          if (!canUseAIRef.current()) continue
          const nid = matchTaskToNodeId(task.id, nodes)
          const key = taskInstanceKey(task)
          const tracked = controllersRef.current.get(key)
          if (tracked) {
            if (!tracked.nodeId && nid) {
              tracked.nodeId = nid
              setUnmappedTasks((prev) => prev.filter((item) => item.key !== key))
              setByNode((prev) => ({
                ...prev,
                [nid]: { nodeId: nid, task, streamText: '', reconnecting: false },
              }))
            }
            continue
          }
          void followTask(task, nid)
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
    ): Promise<'done' | 'failed' | 'cancelled' | 'interrupted' | 'detached'> => {
      if (!canEditRef.current() || !canUseAIRef.current()) return 'detached'
      if (submittingRef.current.has(nodeId)) return 'detached'
      const gen = generationRef.current
      const nextSub = new Set(submittingRef.current)
      nextSub.add(nodeId)
      submittingRef.current = nextSub
      setSubmittingNodes(nextSub)
      setTaskError('')
      let followPromise: Promise<'done' | 'failed' | 'cancelled' | 'interrupted' | 'detached'>
      try {
        const task = await submit()
        if (gen !== generationRef.current || !canEditRef.current()) return 'detached'
        useTasksStore.getState().track(task)
        followPromise = followTask(task, nodeId)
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
      return waitForCompletion ? followPromise : 'done'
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
    cancelTask,
  }
}

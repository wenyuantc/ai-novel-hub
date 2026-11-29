import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, captureProjectFailureForRequest, errorMessage, watchRequestGeneration } from '../../api/client'
import { isAbortError } from '../../api/sse'
import { hasTaskIdentity, subscribeTask, taskApi } from '../../api/tasks'
import type { Task } from '../../api/types'
import { useProjectStore } from '../../stores/project'
import { useTasksStore } from '../../stores/tasks'
import type { ImageTarget } from './assetTypes'
import { assetTargetKey } from './assetBatch'

export interface ActiveImageTask {
  key: string
  task: Task
  mode: 'single' | 'batch'
  reconnecting: boolean
}

interface TrackedStream {
  controller: AbortController
  projectScope: ReturnType<typeof captureProjectFailureForRequest> | null
}

function taskInstanceKey(task: Pick<Task, 'id' | 'task_key'>): string {
  return `${task.id}:${task.task_key ?? ''}`
}

/**
 * 独立管理短剧素材生图任务：不同素材的单次生图互不阻塞，且不与文本/提示词任务共用锁。
 * 卸载或切换作品/会话仅断开订阅，不取消后台任务。
 */
export function useImageTasks({
  canRunNow,
  onRefresh,
}: {
  canRunNow: () => boolean
  onRefresh: () => void
}) {
  const [pendingTargets, setPendingTargets] = useState<ReadonlySet<string>>(() => new Set())
  const [batchPending, setBatchPending] = useState(false)
  const [activeTasks, setActiveTasks] = useState<ActiveImageTask[]>([])
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  const canRunRef = useRef(canRunNow)
  const refreshRef = useRef(onRefresh)
  useEffect(() => { canRunRef.current = canRunNow }, [canRunNow])
  useEffect(() => { refreshRef.current = onRefresh }, [onRefresh])

  const generationRef = useRef(0)
  const pendingRef = useRef<Set<string>>(new Set())
  const batchRef = useRef(false)
  const controllersRef = useRef<Map<string, TrackedStream>>(new Map())

  const removePending = useCallback((keys: string[], isBatch: boolean) => {
    if (keys.length > 0) {
      const next = new Set(pendingRef.current)
      for (const key of keys) next.delete(key)
      pendingRef.current = next
      setPendingTargets(next)
    }
    if (isBatch) {
      batchRef.current = false
      setBatchPending(false)
    }
  }, [])

  const addPending = useCallback((keys: string[], isBatch: boolean) => {
    const next = new Set(pendingRef.current)
    for (const key of keys) next.add(key)
    pendingRef.current = next
    setPendingTargets(next)
    if (isBatch) {
      batchRef.current = true
      setBatchPending(true)
    }
  }, [])

  const resetAll = useCallback(() => {
    generationRef.current += 1
    for (const entry of controllersRef.current.values()) entry.controller.abort()
    controllersRef.current.clear()
    pendingRef.current = new Set()
    batchRef.current = false
    setPendingTargets(new Set())
    setBatchPending(false)
    setActiveTasks([])
    setError('')
    setSaved(false)
  }, [])

  useEffect(() => {
    const controllers = controllersRef.current
    const unsubscribeProject = useProjectStore.subscribe(() => {
      const revokedKeys: string[] = []
      for (const [key, entry] of controllers.entries()) {
        if (entry.projectScope && !entry.projectScope.isCurrent()) {
          entry.controller.abort()
          controllers.delete(key)
          revokedKeys.push(key)
        }
      }
      if (revokedKeys.length > 0) {
        const revokedSet = new Set(revokedKeys)
        setActiveTasks((prev) => prev.filter((item) => !revokedSet.has(item.key)))
      }
    })
    const generation = watchRequestGeneration(resetAll)
    return () => {
      unsubscribeProject()
      generation.dispose()
      generationRef.current += 1
      for (const entry of controllers.values()) entry.controller.abort()
      controllers.clear()
    }
  }, [resetAll])

  const followTask = useCallback(async (initial: Task, mode: 'single' | 'batch') => {
    if (!hasTaskIdentity(initial)) {
      if (canRunRef.current()) setError('任务身份不可确认，请刷新列表后重新打开。')
      return
    }
    const key = taskInstanceKey(initial)
    if (controllersRef.current.has(key)) return

    const gen = generationRef.current
    const identity = { id: initial.id, task_key: initial.task_key }
    const controller = new AbortController()
    const projectId = initial.project_id
    const projectFailure = typeof projectId === 'number' && Number.isSafeInteger(projectId) && projectId > 0
      ? captureProjectFailureForRequest(`/projects/${projectId}/tasks`) : null
    controllersRef.current.set(key, { controller, projectScope: projectFailure })

    const isCurrent = () =>
      gen === generationRef.current &&
      controllersRef.current.get(key)?.controller === controller &&
      (!projectFailure || projectFailure.isCurrent())

    setActiveTasks((prev) => [...prev.filter((item) => item.key !== key), { key, task: initial, mode, reconnecting: false }])

    const updateTask = (updater: (current: ActiveImageTask) => ActiveImageTask) => {
      setActiveTasks((prev) => prev.map((item) => (item.key === key ? updater(item) : item)))
    }

    try {
      const end = await subscribeTask(
        identity,
        {
          onSnapshot: (task) => {
            if (!isCurrent()) return
            updateTask((item) => ({ ...item, reconnecting: false, task: task ?? item.task }))
          },
          onStage: (stage) => {
            if (!isCurrent()) return
            updateTask((item) => ({ ...item, task: { ...item.task, stage } }))
          },
          onProgress: (p) => {
            if (!isCurrent()) return
            updateTask((item) => ({
              ...item,
              task: {
                ...item.task,
                status: p.status,
                progress: p.progress,
                stage: p.stage,
                queue_position:
                  p.queue_position !== undefined ? p.queue_position : p.status === 'queued' ? item.task.queue_position : null,
              },
            }))
          },
          onReconnect: () => {
            if (!isCurrent()) return
            updateTask((item) => ({ ...item, reconnecting: true }))
          },
          onProjectAccessDenied: () => {
            if (!isCurrent()) return
            setActiveTasks((prev) => prev.filter((item) => item.key !== key))
          },
        },
        controller.signal,
        { projectFailure },
      )
      if (!isCurrent() || !canRunRef.current()) return
      if (end.status === 'failed' || end.status === 'interrupted') {
        setError(end.detail)
      } else if (end.status === 'succeeded' && !('unpublished' in end && end.unpublished)) {
        setSaved(true)
      }
      refreshRef.current()
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || !isCurrent()) return
      if (canRunRef.current()) {
        setError(errorMessage(err))
        refreshRef.current()
      }
    } finally {
      if (gen === generationRef.current && controllersRef.current.get(key)?.controller === controller) {
        controllersRef.current.delete(key)
        setActiveTasks((prev) => prev.filter((item) => item.key !== key))
      }
    }
  }, [])

  const start = useCallback(async (
    targets: ImageTarget[],
    mode: 'single' | 'batch',
    submit: () => Promise<Task>,
    onReject?: () => void,
  ) => {
    if (!targets.length || !canRunRef.current()) return
    const isBatch = mode === 'batch'
    if (isBatch && batchRef.current) return
    const keys = targets.map((target) => assetTargetKey(target.type, target.id))
    if (keys.some((key) => pendingRef.current.has(key))) return

    const gen = generationRef.current
    addPending(keys, isBatch)
    setSaved(false)
    setError('')
    try {
      const task = await submit()
      if (gen !== generationRef.current || !canRunRef.current()) return
      useTasksStore.getState().track(task)
      refreshRef.current()
      await followTask(task, mode)
    } catch (err) {
      if (gen === generationRef.current && canRunRef.current()) {
        setError(errorMessage(err))
        onReject?.()
      }
    } finally {
      if (gen === generationRef.current) removePending(keys, isBatch)
    }
  }, [addPending, followTask, removePending])

  const attach = useCallback((task: Task) => {
    if (!hasTaskIdentity(task)) return
    void followTask(task, 'single')
  }, [followTask])

  const cancel = useCallback(async (task: Task) => {
    try {
      await taskApi.cancel(task)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return
      if (canRunRef.current()) setError(errorMessage(err))
    }
  }, [])

  const clearSaved = useCallback(() => setSaved(false), [])

  return {
    pendingTargets,
    batchPending,
    activeTasks,
    error,
    saved,
    clearSaved,
    start,
    attach,
    cancel,
  }
}

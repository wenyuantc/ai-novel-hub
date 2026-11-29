import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../api/client'
import { taskApi } from '../../api/tasks'
import type { Task } from '../../api/types'

/** 合成是本地任务；按受理时的稳定身份查询状态，卸载仅停止查询。 */
export function useMergeTask() {
  const [task, setTask] = useState<Task | null>(null)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  const currentTask = useRef<Task | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const follow = useCallback(async (initial: Task) => {
    controller.current?.abort()
    const owner = new AbortController()
    controller.current = owner
    currentTask.current = initial
    setTask(initial)
    setError('')
    try {
      let current = initial
      while (current.status === 'queued' || current.status === 'running') {
        await new Promise<void>((resolve, reject) => {
          const stop = () => { clearTimeout(timer); reject(new DOMException('已离开页面', 'AbortError')) }
          const timer = setTimeout(() => { owner.signal.removeEventListener('abort', stop); resolve() }, 1500)
          owner.signal.addEventListener('abort', stop, {once:true})
        })
        current = await taskApi.get(initial, owner.signal)
        if (owner.signal.aborted) return {status:'detached' as const}
        setTask(current)
      }
      if (current.status === 'failed' || current.status === 'interrupted') setError(current.error)
      return {status:current.status}
    } catch (e) {
      if (owner.signal.aborted) return {status:'detached' as const}
      setTask(null)
      setError(errorMessage(e))
      return {status:'lost' as const}
    } finally { if (controller.current === owner) controller.current = null }
  }, [])
  const cancel = useCallback(async () => {
    if (currentTask.current) await taskApi.cancel(currentTask.current)
  }, [])
  return {task, error, follow, cancel, running:task?.status === 'queued' || task?.status === 'running'}
}

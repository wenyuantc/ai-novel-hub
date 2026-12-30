import { useEffect, useRef, useState } from 'react'
import { analysisApi } from '../../api/analysis'
import { ApiError } from '../../api/client'
import { isActiveTask } from '../../api/tasks'
import type { AnalysisTrendsQuery, ProjectAnalysisTrends } from '../../api/types'
import { useProjectRefresh } from '../../hooks/useProjectRefresh'
import { useTasksStore } from '../../stores/tasks'
import { serializePacingQuery } from '../../utils/pacingDiagnostics'

interface Snapshot {
  key: string
  refreshId: number
  data?: ProjectAnalysisTrends
  error?: unknown
}

export function isPacingAccessDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 403 || error.status === 404)
}

export interface PendingAnalyzeDeps {
  analyzePending: () => Promise<{ queued: number }>
  refreshTasks: () => Promise<void>
  refreshTrends: () => void
  isCurrent: () => boolean
  onQueued: (queued: number) => void
  onEmpty: () => void
}

/** 先等待活动任务列表刷新落定，再刷新趋势，避免快速完成/失败任务在 trends 先返回 analyzing 后卡死。 */
export async function submitPendingAnalysis({
  analyzePending, refreshTasks, refreshTrends, isCurrent, onQueued, onEmpty,
}: PendingAnalyzeDeps) {
  const { queued } = await analyzePending()
  if (!isCurrent()) return
  if (queued > 0) {
    onQueued(queued)
    await refreshTasks()
  } else {
    onEmpty()
  }
  if (isCurrent()) refreshTrends()
}

/** 同一范围的任务刷新保留当前画卷，换范围立即撤下旧章。权限失败不保留任何快照。 */
export function usePacingTrends(pid: number, query: AnalysisTrendsQuery, canReadNow: () => boolean) {
  const version = useTasksStore((s) => s.version)
  const active = useTasksStore((s) => s.active.filter((t) => t.project_id === pid && isActiveTask(t.status)
    && (t.kind === 'chapter.analyze' || t.kind === 'chapter.batch')).length)
  const [refreshId, setRefreshId] = useState(0)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const generation = useRef(0)
  const key = serializePacingQuery(query).toString()
  const denied = isPacingAccessDenied(snapshot?.error)
  const refresh = () => setRefreshId((n) => n + 1)
  useProjectRefresh(pid, ['chapters', 'outlines'], refresh)

  useEffect(() => {
    if (denied || !canReadNow()) return
    const ticket = ++generation.current
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && ticket === generation.current && canReadNow()
    void analysisApi.trends(pid, query, controller.signal, current).then((data) => {
      if (current()) setSnapshot({ key, refreshId, data })
    }, (error: unknown) => {
      if (!current()) return
      const lost = isPacingAccessDenied(error)
      setSnapshot((prev) => ({ key, refreshId, error, data: !lost && prev?.key === key ? prev.data : undefined }))
    })
    return () => controller.abort()
  }, [pid, key, query, canReadNow, version, active, refreshId, denied])

  const result = snapshot?.key === key ? snapshot : undefined
  return {
    data: result?.data, error: result?.error, denied, refresh, refreshing: result?.refreshId !== refreshId,
    volumes: snapshot?.data?.volumes ?? [], unassigned: snapshot?.data?.unassigned_chapter_count ?? 0,
  }
}

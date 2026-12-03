/** 画布成片导出无头控制器（挂载于 CanvasPage 级，跨时间线 Dock 收起/重开与刷新恢复）。 */

import type { AgentChange, Task } from '../../../api/types'
import { extractCanvasExportTask } from '../../../utils/agent'
import { canFollowCanvasExportTask, isCurrentCanvasExportTask } from './taskState'
import type { CanvasExportRecord } from './types'

export interface CanvasExportState {
  activeTask: Task | null
  exportsList: CanvasExportRecord[]
  latestReadyExport: CanvasExportRecord | null
  playerExport: CanvasExportRecord | null
  syncWarning: string | null
}

export type CanvasExportNotifyKind = 'success' | 'error' | 'warning' | 'info'

export interface CanvasExportControllerDeps {
  projectId: number
  seriesId: number
  canvasId: number
  isCurrent: () => boolean
  canFollow: () => boolean
  listTasks: (projectId: number) => Promise<Task[]>
  getTask: (task: Task) => Promise<Task>
  listExports: (canvasId: number) => Promise<CanvasExportRecord[]>
  onNotify?: (kind: CanvasExportNotifyKind, text: string) => void
  onChange: (state: CanvasExportState) => void
  pollIntervalMs?: number
  retryMatchDelayMs?: number
}

export interface AttachedExportTask {
  task: Task
  exportId: number | null
}

export interface CoalescedCanvasAgentBatch {
  keys: string[]
  hasStructureEdit: boolean
  hasTimelineEdit: boolean
  shouldFitView: boolean
  runChanges: AgentChange[]
  exportTasks: AttachedExportTask[]
  hasSyncAssets: boolean
}

function taskIdentityKey(task: Pick<Task, 'id' | 'task_key'>): string {
  return `${task.id}:${task.task_key ?? ''}`
}

function isOpenExportStatus(status: Task['status']): boolean {
  return status === 'queued' || status === 'running'
}

function findMatchedReadyExport(
  items: readonly CanvasExportRecord[],
  canvasId: number,
  task: Pick<Task, 'id'>,
  expectedExportId: number | null,
): CanvasExportRecord | null {
  return (
    items.find(
      (item) =>
        item.canvas_id === canvasId &&
        item.status === 'ready' &&
        Boolean(item.media_object_id) &&
        (expectedExportId !== null
          ? item.id === expectedExportId && (item.task_id === null || item.task_id === task.id)
          : item.task_id === task.id),
    ) ?? null
  )
}

/** 归并同一事件批次内匹配当前画布的未处理智能体提案（不提前写入 ACK，由调用方在刷新成功后登记）。 */
export function coalesceCanvasAgentChanges(
  changes: readonly AgentChange[],
  canvasId: number,
  handledKeys: ReadonlySet<string>,
): CoalescedCanvasAgentBatch {
  const keys: string[] = []
  let hasStructureEdit = false
  let hasTimelineEdit = false
  let shouldFitView = false
  let hasSyncAssets = false
  const runChanges: AgentChange[] = []
  const exportTasks: AttachedExportTask[] = []
  const seenInBatch = new Set<string>()

  for (const ch of changes) {
    const targetCanvasId = Number(
      (ch.result && typeof ch.result.canvas_id === 'number' ? ch.result.canvas_id : undefined) ??
        (ch.arguments && typeof ch.arguments.canvas_id === 'number' ? ch.arguments.canvas_id : undefined),
    )
    if (targetCanvasId !== canvasId) continue
    const key = `${ch.id}:${ch.change_key ?? ''}:${ch.status}`
    if (handledKeys.has(key) || seenInBatch.has(key)) continue
    seenInBatch.add(key)
    keys.push(key)

    if (
      ch.tool_name === 'drama_canvas_build_graph' ||
      ch.tool_name === 'drama_canvas_update_nodes' ||
      ch.tool_name === 'drama_canvas_design_stage3d' ||
      ch.tool_name === 'drama_canvas_apply_workflow' ||
      ch.tool_name === 'drama_canvas_delete_elements'
    ) {
      hasStructureEdit = true
    }
    if (
      ch.status === 'executed' &&
      (ch.tool_name === 'drama_canvas_build_graph' || ch.tool_name === 'drama_canvas_apply_workflow')
    ) {
      shouldFitView = true
    }
    if (ch.status === 'executed' && ch.tool_name === 'drama_canvas_set_timeline') {
      hasTimelineEdit = true
    }
    if (ch.status === 'executed' && ch.tool_name === 'drama_canvas_run_nodes') {
      runChanges.push(ch)
    }
    if (ch.status === 'executed' && ch.tool_name === 'drama_canvas_export') {
      const task = extractCanvasExportTask(ch)
      if (task) {
        const rawExportId = ch.result?.export_id
        const exportId = typeof rawExportId === 'number' && Number.isSafeInteger(rawExportId) ? rawExportId : null
        exportTasks.push({ task, exportId })
      }
    }
    if (ch.status === 'executed' && ch.tool_name === 'drama_canvas_sync_assets') {
      hasSyncAssets = true
    }
  }

  return {
    keys,
    hasStructureEdit,
    hasTimelineEdit,
    shouldFitView,
    runChanges,
    exportTasks,
    hasSyncAssets,
  }
}

export class CanvasExportController {
  private deps: CanvasExportControllerDeps
  private state: CanvasExportState = {
    activeTask: null,
    exportsList: [],
    latestReadyExport: null,
    playerExport: null,
    syncWarning: null,
  }
  private scopeGen = 0
  private exportsRequestGen = 0
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pollInFlight = false
  private disposed = false
  private autoPlayedKeys = new Set<string>()
  private terminalHandledKeys = new Set<string>()
  private expectedExportIds = new Map<string, number>()

  constructor(deps: CanvasExportControllerDeps) {
    this.deps = deps
  }

  /** 在 Effect 中更新最新回调，避免在 render 期间读取 ref。 */
  setCallbacks(callbacks: Partial<Pick<CanvasExportControllerDeps, 'isCurrent' | 'canFollow' | 'onNotify'>>): void {
    this.deps = { ...this.deps, ...callbacks }
  }

  getState(): CanvasExportState {
    return this.state
  }

  private emit(): void {
    if (this.disposed) return
    this.deps.onChange({ ...this.state })
  }

  private clearTimers(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scopeValid(gen: number): boolean {
    return !this.disposed && gen === this.scopeGen && this.deps.isCurrent()
  }

  /** 页面进入或切换画布后初始化：拉取历史成片并自动恢复本画布运行中/排队中的导出任务。 */
  async init(): Promise<void> {
    const gen = this.scopeGen
    const exportsPromise = this.loadExports()
    if (canFollowCanvasExportTask({ canEdit: this.deps.canFollow() })) {
      await this.recoverActiveTask(gen)
    }
    await exportsPromise
  }

  /** 权限变更或画布切换时更新上下文；一旦失权立即中止轮询并清理状态。 */
  syncAccess(canEdit: boolean): void {
    if (!canFollowCanvasExportTask({ canEdit })) {
      this.resetScope()
    }
  }

  async recoverActiveTask(expectedGen = this.scopeGen): Promise<void> {
    if (!this.scopeValid(expectedGen) || !canFollowCanvasExportTask({ canEdit: this.deps.canFollow() })) return
    try {
      const list = await this.deps.listTasks(this.deps.projectId)
      if (!this.scopeValid(expectedGen) || !canFollowCanvasExportTask({ canEdit: this.deps.canFollow() })) return
      const running = list
        .filter(
          (item) =>
            isOpenExportStatus(item.status) &&
            isCurrentCanvasExportTask(item, this.deps.seriesId, this.deps.canvasId),
        )
        .sort((a, b) => b.id - a.id)
      if (running[0]) {
        this.attachTask(running[0])
      }
    } catch {
      // 忽略静默恢复失败，保留当前状态
    }
  }

  /** 拉取成片历史并返回当次结果，携带请求代次守卫，自动丢弃乱序晚到的旧响应。 */
  async loadExports(): Promise<CanvasExportRecord[] | null> {
    const gen = this.scopeGen
    const reqGen = ++this.exportsRequestGen
    try {
      const list = await this.deps.listExports(this.deps.canvasId)
      if (!this.scopeValid(gen) || reqGen !== this.exportsRequestGen) return null
      this.state = { ...this.state, exportsList: list }
      this.emit()
      return list
    } catch {
      return null
    }
  }

  /** 接入手动或智能体发起的导出任务（支持去重、更新仲裁与终态直接匹配）。 */
  attachTask(task: Task, expectedExportId: number | null = null): void {
    if (this.disposed || !this.deps.isCurrent() || !canFollowCanvasExportTask({ canEdit: this.deps.canFollow() })) {
      return
    }
    if (task.kind !== 'drama.canvas_export' || task.project_id !== this.deps.projectId) return
    if (task.plugin_scope && !isCurrentCanvasExportTask(task, this.deps.seriesId, this.deps.canvasId)) return

    const incomingKey = taskIdentityKey(task)
    if (expectedExportId !== null && Number.isSafeInteger(expectedExportId)) {
      this.expectedExportIds.set(incomingKey, expectedExportId)
    }
    const current = this.state.activeTask
    const currentKey = current ? taskIdentityKey(current) : null

    if (isOpenExportStatus(task.status)) {
      if (current && isOpenExportStatus(current.status) && currentKey === incomingKey) {
        // 相同活动任务已由控制器追踪，避免重置定时器或重复通知
        return
      }
      this.clearTimers()
      this.pollInFlight = false
      this.state = {
        ...this.state,
        activeTask: task,
        syncWarning: null,
      }
      this.emit()
      this.startPolling(this.scopeGen, incomingKey)
      return
    }

    // 已终态导出任务：绝不启动轮询，直接走精确成片匹配/失败提示
    if (currentKey === incomingKey || !current || !isOpenExportStatus(current.status)) {
      this.clearTimers()
      this.pollInFlight = false
      this.state = { ...this.state, activeTask: task }
      this.emit()
    }
    void this.handleTerminalTask(task, this.scopeGen)
  }

  private startPolling(gen: number, identityKey: string): void {
    const intervalMs = this.deps.pollIntervalMs ?? 1200
    this.pollTimer = setInterval(() => {
      void this.pollOnce(gen, identityKey)
    }, intervalMs)
  }

  private async pollOnce(gen: number, identityKey: string): Promise<void> {
    if (!this.scopeValid(gen)) {
      this.clearTimers()
      return
    }
    if (!canFollowCanvasExportTask({ canEdit: this.deps.canFollow() })) {
      this.resetScope()
      return
    }
    const current = this.state.activeTask
    if (!current || taskIdentityKey(current) !== identityKey || !isOpenExportStatus(current.status)) {
      this.clearTimers()
      return
    }
    if (this.pollInFlight) return
    this.pollInFlight = true
    try {
      const next = await this.deps.getTask(current)
      if (!this.scopeValid(gen)) return
      if (!canFollowCanvasExportTask({ canEdit: this.deps.canFollow() })) {
        this.resetScope()
        return
      }
      if (!this.state.activeTask || taskIdentityKey(this.state.activeTask) !== identityKey) return
      this.state = { ...this.state, activeTask: next }
      this.emit()
      if (!isOpenExportStatus(next.status)) {
        this.clearTimers()
        await this.handleTerminalTask(next, gen)
      }
    } catch {
      // 单次网络抖动保留轮询，等待下次重试
    } finally {
      this.pollInFlight = false
    }
  }

  private async handleTerminalTask(task: Task, gen: number): Promise<void> {
    if (!this.scopeValid(gen)) return
    const identityKey = taskIdentityKey(task)
    if (this.terminalHandledKeys.has(identityKey)) return
    this.terminalHandledKeys.add(identityKey)

    if (task.status === 'succeeded') {
      const expectedExportId = this.expectedExportIds.get(identityKey) ?? null
      const list = await this.loadExports()
      if (!this.scopeValid(gen)) return
      const matched = list ? findMatchedReadyExport(list, this.deps.canvasId, task, expectedExportId) : null
      if (matched) {
        this.markExportReady(matched, identityKey)
        return
      }
      // 首次查询可能存在短暂读写滞后：仅重试一次，绝不回退到列表首条历史成片
      const delayMs = this.deps.retryMatchDelayMs ?? 800
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        void this.retryMatchReadyExport(task, gen, identityKey, expectedExportId)
      }, delayMs)
      return
    }

    if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'interrupted') {
      void this.loadExports()
      const fallback = task.status === 'cancelled' ? '画布成片导出已取消' : '画布成片导出失败'
      this.deps.onNotify?.('error', task.error || fallback)
    }
  }

  private async retryMatchReadyExport(
    task: Task,
    gen: number,
    identityKey: string,
    expectedExportId: number | null,
  ): Promise<void> {
    if (!this.scopeValid(gen)) return
    const list = await this.loadExports()
    if (!this.scopeValid(gen)) return
    const matched = list ? findMatchedReadyExport(list, this.deps.canvasId, task, expectedExportId) : null
    if (matched) {
      this.markExportReady(matched, identityKey)
      return
    }
    const warning = '成片已生成，请在成片历史中查看'
    this.state = { ...this.state, syncWarning: warning }
    this.emit()
    this.deps.onNotify?.('info', warning)
  }

  private markExportReady(record: CanvasExportRecord, identityKey: string): void {
    const firstAutoPlay = !this.autoPlayedKeys.has(identityKey)
    if (firstAutoPlay) {
      this.autoPlayedKeys.add(identityKey)
    }
    this.state = {
      ...this.state,
      latestReadyExport: record,
      playerExport: firstAutoPlay ? record : this.state.playerExport,
      syncWarning: null,
    }
    this.emit()
    this.deps.onNotify?.('success', '画布成片 MP4 导出成功！')
  }

  openPlayer(record: CanvasExportRecord): void {
    if (this.disposed) return
    this.state = { ...this.state, playerExport: record }
    this.emit()
  }

  closePlayer(): void {
    if (this.disposed) return
    this.state = { ...this.state, playerExport: null }
    this.emit()
  }

  dismissReadyBanner(): void {
    if (this.disposed) return
    this.state = { ...this.state, latestReadyExport: null, syncWarning: null }
    this.emit()
  }

  /** 切画布或失权时清理全部定时器和状态，作废在途异步响应。 */
  resetScope(): void {
    this.scopeGen += 1
    this.exportsRequestGen += 1
    this.clearTimers()
    this.pollInFlight = false
    this.state = {
      ...this.state,
      activeTask: null,
      latestReadyExport: null,
      playerExport: null,
      syncWarning: null,
    }
    this.emit()
  }

  dispose(): void {
    this.scopeGen += 1
    this.exportsRequestGen += 1
    this.clearTimers()
    this.pollInFlight = false
    this.disposed = true
  }
}

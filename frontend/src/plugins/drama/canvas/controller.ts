/**
 * 画布操作队列与防抖同步控制器（框架无关，可直接单测）：
 * - 本地操作进入队列并合并，防抖后整批提交；
 * - 提交在途期间产生的新操作不丢，待返回后继续重放并提交；
 * - 撤销栈仅覆盖尚未提交的本地操作；
 * - 收到 409 stale_revision 时保留本地状态，按规则重放可安全合并的操作，无法确定的交给用户选择。
 */

import { errorMessage } from '../../../api/client'
import { isAbortError } from '../../../api/sse'
import { isStaleRevisionError } from './api'
import { CanvasUndoRedoHistory, filterExecutableHistoryOps } from './history'
import {
  applyOpsLocally,
  buildForceOverwriteOps,
  cloneCanvasOp,
  coalesceOpList,
  coalesceOps,
  replayOpsOnServer,
  MAX_NODES_PER_CANVAS,
  MAX_GROUPS_PER_CANVAS,
  type CanvasLimits,
} from './model'
import { sanitizeCanvasOp } from './resize'
import type { CanvasConflictState, CanvasDetail, CanvasOp, CanvasSources } from './types'

export type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict'

export interface CanvasControllerSnapshot {
  serverCanvas: CanvasDetail
  localCanvas: CanvasDetail
  pendingOps: CanvasOp[]
  inFlightOps: CanvasOp[]
  canUndo: boolean
  canRedo: boolean
  undoLabel: string
  redoLabel: string
  saveStatus: SaveStatus
  error: string
  notice: string
  conflict: CanvasConflictState | null
}

export interface CanvasControllerOptions {
  initial: CanvasDetail
  sources?: CanvasSources | null
  debounceMs?: number
  limits?: CanvasLimits
  submitOps: (revision: number, ops: CanvasOp[]) => Promise<CanvasDetail>
  onChange?: (snapshot: CanvasControllerSnapshot) => void
}

export class CanvasSyncController {
  private serverCanvas: CanvasDetail
  private localCanvas: CanvasDetail
  private pendingOps: CanvasOp[] = []
  private inFlightOps: CanvasOp[] = []
  /** 会话级撤销/重做历史栈（跨越防抖提交，通过逆向 CanvasOp 撤回/重做）。 */
  private readonly history = new CanvasUndoRedoHistory()
  private saveStatus: SaveStatus = 'idle'
  private error = ''
  private notice = ''
  private conflict: CanvasConflictState | null = null
  private sources: CanvasSources | null
  private limits: CanvasLimits
  private readonly debounceMs: number
  private submitOps: (revision: number, ops: CanvasOp[]) => Promise<CanvasDetail>
  private readonly onChange?: (snapshot: CanvasControllerSnapshot) => void
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: CanvasControllerOptions) {
    this.serverCanvas = options.initial
    this.localCanvas = options.initial
    this.sources = options.sources ?? null
    this.limits = options.limits ?? {}
    this.debounceMs = options.debounceMs ?? 450
    this.submitOps = options.submitOps
    this.onChange = options.onChange
  }

  setSources(sources: CanvasSources | null): void {
    this.sources = sources
  }

  setLimits(limits: CanvasLimits): void {
    const next = {
      max_nodes_per_canvas: limits.max_nodes_per_canvas ?? MAX_NODES_PER_CANVAS,
      max_groups_per_canvas: limits.max_groups_per_canvas ?? MAX_GROUPS_PER_CANVAS,
    }
    if ((this.limits.max_nodes_per_canvas ?? MAX_NODES_PER_CANVAS) === next.max_nodes_per_canvas
      && (this.limits.max_groups_per_canvas ?? MAX_GROUPS_PER_CANVAS) === next.max_groups_per_canvas) return
    this.limits = next
    if (this.conflict) {
      const replay = replayOpsOnServer(this.conflict.serverCanvas, this.conflict.pendingOps, this.serverCanvas, this.sources, this.limits)
      this.conflict = { ...this.conflict, replay }
      this.emit()
    }
  }

  setSubmitOps(submitOps: (revision: number, ops: CanvasOp[]) => Promise<CanvasDetail>): void {
    this.submitOps = submitOps
  }

  getSnapshot(): CanvasControllerSnapshot {
    return {
      serverCanvas: this.serverCanvas,
      localCanvas: this.localCanvas,
      pendingOps: this.pendingOps,
      inFlightOps: this.inFlightOps,
      canUndo: this.history.canUndo && this.conflict === null,
      canRedo: this.history.canRedo && this.conflict === null,
      undoLabel: this.history.undoLabel,
      redoLabel: this.history.redoLabel,
      saveStatus: this.saveStatus,
      error: this.error,
      notice: this.notice,
      conflict: this.conflict,
    }
  }

  private emit(): void {
    if (this.disposed) return
    this.onChange?.(this.getSnapshot())
  }

  private recomputeLocal(): void {
    const allOps = coalesceOpList(this.inFlightOps, this.pendingOps)
    this.localCanvas = applyOpsLocally(this.serverCanvas, allOps, this.sources)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private scheduleFlush(): void {
    this.clearTimer()
    if (this.disposed || this.conflict !== null) return
    if (this.inFlightOps.length > 0 || this.pendingOps.length === 0) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.debounceMs)
  }

  /** 入队一组本地操作并立即更新乐观视图。 */
  enqueue(
    ops: CanvasOp | readonly CanvasOp[],
    {
      recordUndo = true,
      immediate = false,
      label,
      mergeKey,
    }: { recordUndo?: boolean; immediate?: boolean; label?: string; mergeKey?: string } = {},
  ): void {
    const list = (Array.isArray(ops) ? ops : [ops])
      .map((op) => sanitizeCanvasOp(cloneCanvasOp(op)))
      .filter((op): op is CanvasOp => op !== null)
    if (list.length === 0) return
    if (this.conflict !== null) {
      // 处于冲突态时仍然允许继续编辑本地副本，不丢内容，但暂停自动提交直至用户确认冲突处理方式
      const merged = coalesceOpList(this.conflict.pendingOps, list)
      const localCanvas = applyOpsLocally(this.conflict.localCanvas, list, this.sources)
      const replay = replayOpsOnServer(this.conflict.serverCanvas, merged, this.serverCanvas, this.sources, this.limits)
      this.conflict = { ...this.conflict, localCanvas, pendingOps: merged, replay }
      this.localCanvas = localCanvas
      this.pendingOps = merged
      this.emit()
      return
    }
    const beforeCanvas = this.localCanvas
    if (recordUndo) {
      this.history.record(beforeCanvas, list, { label, mergeKey, sources: this.sources })
    }
    for (const op of list) {
      this.pendingOps = coalesceOps(this.pendingOps, op)
    }
    this.recomputeLocal()
    this.error = ''
    this.notice = ''
    if (this.inFlightOps.length === 0) {
      this.saveStatus = this.pendingOps.length > 0 ? 'dirty' : 'idle'
    }
    this.emit()
    if (immediate) {
      this.clearTimer()
      void this.flush()
    } else if (this.pendingOps.length > 0) {
      this.scheduleFlush()
    } else {
      this.clearTimer()
    }
  }

  /** 撤销最近一次会话级编辑（即使已自动提交至服务端，也会生成逆向操作回退并同步）。 */
  undo(busyNodeIds?: ReadonlySet<string>): { ok: boolean; label: string; blockedRunning: boolean } {
    if (this.conflict !== null) return { ok: false, label: '', blockedRunning: false }
    const entry = this.history.popUndo()
    if (!entry) return { ok: false, label: '', blockedRunning: false }
    const { ops, blockedRunning } = filterExecutableHistoryOps(
      this.localCanvas,
      entry.undoOps,
      busyNodeIds,
      this.sources,
    )
    if (ops.length === 0) {
      this.emit()
      return { ok: false, label: entry.label, blockedRunning }
    }
    this.enqueue(ops, { recordUndo: false })
    return { ok: true, label: entry.label, blockedRunning }
  }

  /** 重做最近一次撤销的编辑。 */
  redo(busyNodeIds?: ReadonlySet<string>): { ok: boolean; label: string; blockedRunning: boolean } {
    if (this.conflict !== null) return { ok: false, label: '', blockedRunning: false }
    const entry = this.history.popRedo()
    if (!entry) return { ok: false, label: '', blockedRunning: false }
    const { ops, blockedRunning } = filterExecutableHistoryOps(
      this.localCanvas,
      entry.redoOps,
      busyNodeIds,
      this.sources,
    )
    if (ops.length === 0) {
      this.emit()
      return { ok: false, label: entry.label, blockedRunning }
    }
    this.enqueue(ops, { recordUndo: false })
    return { ok: true, label: entry.label, blockedRunning }
  }

  /** 立即提交当前队列；若已有请求在途则等在途结束后自动继续提交。 */
  async flush(): Promise<boolean> {
    this.clearTimer()
    if (this.disposed || this.conflict !== null) return false
    if (this.inFlightOps.length > 0) return false
    if (this.pendingOps.length === 0) return true

    const batch = this.pendingOps
      .map((op) => sanitizeCanvasOp(op))
      .filter((op): op is CanvasOp => op !== null)
    this.pendingOps = []
    if (batch.length === 0) {
      this.recomputeLocal()
      this.saveStatus = 'idle'
      this.error = ''
      this.emit()
      return true
    }
    this.inFlightOps = batch
    this.saveStatus = 'saving'
    this.error = ''
    this.notice = ''
    this.emit()

    const baseBeforeFlush = this.serverCanvas
    try {
      const updated = await this.submitOps(baseBeforeFlush.revision, batch)
      if (this.disposed) return false
      this.serverCanvas = updated
      this.inFlightOps = []
      this.recomputeLocal()
      if (this.pendingOps.length > 0) {
        this.saveStatus = 'dirty'
        this.emit()
        this.scheduleFlush()
      } else {
        this.saveStatus = 'saved'
        this.emit()
      }
      return true
    } catch (err) {
      if (this.disposed || isAbortError(err)) return false
      const combined = coalesceOpList(batch, this.pendingOps)
      this.inFlightOps = []
      if (isStaleRevisionError(err)) {
        const latestServer = err.body.canvas
        const replay = replayOpsOnServer(latestServer, combined, baseBeforeFlush, this.sources, this.limits)
        if (replay.canAutoReplay) {
          this.serverCanvas = latestServer
          this.pendingOps = replay.validOps
          this.recomputeLocal()
          if (this.pendingOps.length === 0) {
            this.saveStatus = 'saved'
            this.notice = '已自动同步服务端最新画布'
            this.emit()
            return true
          }
          this.notice = '检测到其他改动，已自动合并并继续保存'
          this.saveStatus = 'dirty'
          this.emit()
          return this.flush()
        }
        // 无法自动安全合并：完整保留本地副本与操作，交给用户选择
        const preservedLocal = applyOpsLocally(baseBeforeFlush, combined, this.sources)
        this.pendingOps = combined
        this.localCanvas = preservedLocal
        this.conflict = {
          serverCanvas: latestServer,
          localCanvas: preservedLocal,
          pendingOps: combined,
          replay,
        }
        this.saveStatus = 'conflict'
        this.error = '画布已在其他位置被修改，部分本地改动无法自动合并，请选择处理方式。'
        this.emit()
        return false
      }
      // 其他错误（网络波动等）：保留队列供重试，绝不丢内容
      this.pendingOps = combined
      this.recomputeLocal()
      this.saveStatus = 'error'
      this.error = errorMessage(err)
      this.emit()
      return false
    }
  }

  /** 冲突选择 1：采用服务端最新画布，重放仍然有效的本地操作。 */
  async resolveReplayValid(): Promise<boolean> {
    if (!this.conflict) return true
    const { serverCanvas, replay } = this.conflict
    this.conflict = null
    this.serverCanvas = serverCanvas
    this.pendingOps = replay.validOps
    this.history.clear()
    this.recomputeLocal()
    this.error = ''
    if (this.pendingOps.length === 0) {
      this.saveStatus = 'saved'
      this.notice = '已采用服务端最新版本'
      this.emit()
      return true
    }
    this.notice = '正在重放可合并的本地改动…'
    this.saveStatus = 'dirty'
    this.emit()
    return this.flush()
  }

  /** 冲突选择 2：放弃本地未提交改动，重新载入服务端最新画布。 */
  resolveReloadServer(): void {
    if (!this.conflict) return
    const latest = this.conflict.serverCanvas
    this.clearTimer()
    this.conflict = null
    this.serverCanvas = latest
    this.localCanvas = latest
    this.pendingOps = []
    this.inFlightOps = []
    this.history.clear()
    this.error = ''
    this.notice = '已重新载入服务端最新画布'
    this.saveStatus = 'idle'
    this.emit()
  }

  /** 冲突选择 3：保留我的本地完整版本，基于最新服务端版本计算差量并覆盖提交。 */
  async resolveOverwriteWithLocal(): Promise<boolean> {
    if (!this.conflict) return true
    const { serverCanvas, localCanvas } = this.conflict
    const overwriteOps = buildForceOverwriteOps(serverCanvas, localCanvas)
    this.conflict = null
    this.serverCanvas = serverCanvas
    this.pendingOps = overwriteOps
    this.history.clear()
    this.recomputeLocal()
    this.error = ''
    if (overwriteOps.length === 0) {
      this.saveStatus = 'saved'
      this.notice = '当前内容已与服务端一致'
      this.emit()
      return true
    }
    this.notice = '正在以本地版本覆盖保存…'
    this.saveStatus = 'dirty'
    this.emit()
    return this.flush()
  }

  /**
   * 后台任务完成或手动刷新服务端快照时调用：
   * - 忽略早于当前 serverCanvas.revision 的过期响应；
   * - 不破坏未提交的本地编辑（若节点结果更新，在 fresh 上重放未提交 ops）。
   */
  mergeServerSnapshot(fresh: CanvasDetail): void {
    if (this.disposed) return
    if (fresh.revision < this.serverCanvas.revision) return
    if (this.conflict !== null) {
      const replay = replayOpsOnServer(fresh, this.conflict.pendingOps, this.serverCanvas, this.sources, this.limits)
      this.conflict = { ...this.conflict, serverCanvas: fresh, replay }
      this.emit()
      return
    }
    this.serverCanvas = fresh
    this.recomputeLocal()
    this.emit()
  }

  /** 直接替换为明确服务端结果（如 duplicateNode 返回的新画布）。 */
  acceptServerCanvas(fresh: CanvasDetail): void {
    if (this.disposed || fresh.revision < this.serverCanvas.revision) return
    this.serverCanvas = fresh
    this.recomputeLocal()
    this.emit()
  }

  /**
   * 带请求基线的三方快照合并（用于 edit-image / character-sheet 等会变更服务端 revision 的外带接口）：
   * - 无未提交/在途本地编辑时直接接受 fresh；
   * - 有未提交/在途编辑时，以 baseBeforeRequest 为共同祖先执行 replayOpsOnServer，
   *   检测到参数或结构冲突立即转入 CanvasConflictState，绝不静默覆盖布光/画幅参数。
   */
  reconcileServerCanvas(fresh: CanvasDetail, baseBeforeRequest: CanvasDetail): void {
    if (this.disposed || fresh.revision < this.serverCanvas.revision) return
    if (this.conflict !== null) {
      const replay = replayOpsOnServer(fresh, this.conflict.pendingOps, baseBeforeRequest, this.sources, this.limits)
      this.conflict = { ...this.conflict, serverCanvas: fresh, replay }
      this.emit()
      return
    }
    const combined = coalesceOpList(this.inFlightOps, this.pendingOps)
    if (combined.length === 0) {
      this.serverCanvas = fresh
      this.localCanvas = fresh
      this.emit()
      return
    }
    const replay = replayOpsOnServer(fresh, combined, baseBeforeRequest, this.sources, this.limits)
    if (replay.canAutoReplay) {
      this.serverCanvas = fresh
      if (this.inFlightOps.length === 0) {
        this.pendingOps = replay.validOps
      }
      this.recomputeLocal()
      this.emit()
      return
    }
    this.clearTimer()
    const preservedLocal = applyOpsLocally(baseBeforeRequest, combined, this.sources)
    this.inFlightOps = []
    this.pendingOps = combined
    this.localCanvas = preservedLocal
    this.conflict = {
      serverCanvas: fresh,
      localCanvas: preservedLocal,
      pendingOps: combined,
      replay,
    }
    this.saveStatus = 'conflict'
    this.error = '画布在请求期间发生了参数或结构改动，部分本地未保存编辑无法自动合并，请选择处理方式。'
    this.emit()
  }

  clearNotice(): void {
    if (!this.notice) return
    this.notice = ''
    this.emit()
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
  }
}

/** 画布会话级撤销/重做历史栈（跨越 450ms 自动防抖提交，通过逆向 CanvasOp 实现完整可逆编辑）。 */

import { applyOpLocally, coalesceOpList, edgeKey, validateConnection, validateEdgeRole } from './model'
import type { CanvasDetail, CanvasOp, CanvasSources } from './types'

export interface HistoryEntry {
  label: string
  undoOps: CanvasOp[]
  redoOps: CanvasOp[]
  timestamp: number
  mergeKey?: string
}

const MAX_HISTORY_ENTRIES = 50
const DEFAULT_MERGE_WINDOW_MS = 800

/** 根据执行前的画布快照，为一组正向操作推导可安全执行的逆向操作批次。 */
export function buildInverseOps(
  beforeCanvas: CanvasDetail,
  forwardOps: readonly CanvasOp[],
  sources: CanvasSources | null = null,
): CanvasOp[] {
  const undoDeleteEdges: CanvasOp[] = []
  const undoDeleteNodes: CanvasOp[] = []
  const undoDeleteGroups: CanvasOp[] = []
  const undoAddGroups: CanvasOp[] = []
  const undoAddNodes: CanvasOp[] = []
  const undoUpdates: CanvasOp[] = []
  const undoAddEdges: CanvasOp[] = []
  const addedEdgeKeys = new Set<string>()

  // 逐条在滚动快照上模拟执行，准确记录每步变更前的真实状态
  let cursor = beforeCanvas
  const steps: Array<{ before: CanvasDetail; op: CanvasOp }> = []
  for (const op of forwardOps) {
    if (op.op === 'set_viewport') continue
    steps.push({ before: cursor, op })
    cursor = applyOpLocally(cursor, op, sources)
  }

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const { before, op } = steps[i]
    switch (op.op) {
      case 'add_group': {
        if (!(before.groups ?? []).some((g) => g.id === op.id)) {
          undoDeleteGroups.push({ op: 'delete_group', id: op.id })
        }
        break
      }
      case 'update_group': {
        const prev = (before.groups ?? []).find((g) => g.id === op.id)
        if (!prev) break
        const patch: Extract<CanvasOp, { op: 'update_group' }> = { op: 'update_group', id: op.id }
        let dirty = false
        if (op.title !== undefined && op.title !== prev.title) { patch.title = prev.title; dirty = true }
        if (op.color !== undefined && op.color !== prev.color) { patch.color = prev.color; dirty = true }
        if (op.x !== undefined && op.x !== prev.x) { patch.x = prev.x; dirty = true }
        if (op.y !== undefined && op.y !== prev.y) { patch.y = prev.y; dirty = true }
        if (op.width !== undefined && op.width !== prev.width) { patch.width = prev.width; dirty = true }
        if (op.height !== undefined && op.height !== prev.height) { patch.height = prev.height; dirty = true }
        if (dirty) undoUpdates.push(patch)
        break
      }
      case 'delete_group': {
        const prev = (before.groups ?? []).find((g) => g.id === op.id)
        if (!prev) break
        undoAddGroups.push({
          op: 'add_group',
          id: prev.id,
          title: prev.title,
          color: prev.color,
          x: prev.x,
          y: prev.y,
          width: prev.width,
          height: prev.height,
        })
        for (const node of before.nodes) {
          if (node.group_id === prev.id) {
            undoUpdates.push({ op: 'update_node', id: node.id, group_id: prev.id })
          }
        }
        break
      }
      case 'add_node': {
        if (!before.nodes.some((n) => n.id === op.id)) {
          undoDeleteNodes.push({ op: 'delete_node', id: op.id })
        }
        break
      }
      case 'update_node': {
        const prev = before.nodes.find((n) => n.id === op.id)
        if (!prev) break
        const patch: Extract<CanvasOp, { op: 'update_node' }> = { op: 'update_node', id: op.id }
        let dirty = false
        if (op.x !== undefined && op.x !== prev.x) { patch.x = prev.x; dirty = true }
        if (op.y !== undefined && op.y !== prev.y) { patch.y = prev.y; dirty = true }
        if (op.width !== undefined && op.width !== prev.width) { patch.width = prev.width; dirty = true }
        if (op.height !== undefined && op.height !== prev.height) { patch.height = prev.height; dirty = true }
        if (op.group_id !== undefined && (op.group_id ?? null) !== (prev.group_id ?? null)) {
          patch.group_id = prev.group_id ?? null
          dirty = true
        }
        if (op.text !== undefined && prev.ref_type == null && op.text !== prev.text) {
          patch.text = prev.text
          dirty = true
        }
        if (op.settings !== undefined && prev.ref_type == null) {
          patch.settings = { ...prev.settings }
          dirty = true
        }
        if (dirty) undoUpdates.push(patch)
        break
      }
      case 'delete_node': {
        const prev = before.nodes.find((n) => n.id === op.id)
        if (!prev) break
        undoAddNodes.push({
          op: 'add_node',
          id: prev.id,
          type: prev.type,
          x: prev.x,
          y: prev.y,
          ...(prev.width != null ? { width: prev.width } : {}),
          ...(prev.height != null ? { height: prev.height } : {}),
          ...(prev.group_id != null ? { group_id: prev.group_id } : {}),
          ...(prev.ref_type != null && prev.ref_id != null
            ? { ref_type: prev.ref_type, ref_id: prev.ref_id }
            : { text: prev.text, settings: { ...prev.settings } }),
        })
        for (const edge of before.edges) {
          if (edge.source_id === prev.id || edge.target_id === prev.id) {
            const k = edgeKey(edge.source_id, edge.target_id)
            if (!addedEdgeKeys.has(k)) {
              addedEdgeKeys.add(k)
              undoAddEdges.push({
                op: 'add_edge',
                source_id: edge.source_id,
                target_id: edge.target_id,
                ...(edge.role && edge.role !== 'default' ? { role: edge.role } : {}),
              })
            }
          }
        }
        break
      }
      case 'add_edge': {
        if (!before.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
          undoDeleteEdges.push({ op: 'delete_edge', source_id: op.source_id, target_id: op.target_id })
        }
        break
      }
      case 'update_edge': {
        const prevEdge = before.edges.find((e) => e.source_id === op.source_id && e.target_id === op.target_id)
        if (prevEdge && (prevEdge.role ?? 'default') !== op.role) {
          undoUpdates.push({
            op: 'update_edge',
            source_id: op.source_id,
            target_id: op.target_id,
            role: prevEdge.role ?? 'default',
          })
        }
        break
      }
      case 'delete_edge': {
        const prevEdge = before.edges.find((e) => e.source_id === op.source_id && e.target_id === op.target_id)
        if (prevEdge) {
          const k = edgeKey(op.source_id, op.target_id)
          if (!addedEdgeKeys.has(k)) {
            addedEdgeKeys.add(k)
            undoAddEdges.push({
              op: 'add_edge',
              source_id: op.source_id,
              target_id: op.target_id,
              ...(prevEdge.role && prevEdge.role !== 'default' ? { role: prevEdge.role } : {}),
            })
          }
        }
        break
      }
      case 'set_timeline': {
        undoUpdates.push({
          op: 'set_timeline',
          timeline: before.timeline
            ? {
                clips: (before.timeline.clips ?? []).map((c) => ({ ...c })),
                audio_tracks: (before.timeline.audio_tracks ?? []).map((a) => ({ ...a })),
              }
            : { clips: [], audio_tracks: [] },
        })
        break
      }
      case 'set_current_result': {
        const prev = before.nodes.find((n) => n.id === op.node_id)
        if (prev && prev.current_result_id !== op.result_id) {
          undoUpdates.push({ op: 'set_current_result', node_id: prev.id, result_id: prev.current_result_id })
        }
        break
      }
    }
  }

  // 拓扑安全序：先删边/节点/分组 → 再补分组 → 再补节点 → 再更新属性 → 最后补边
  return [
    ...undoDeleteEdges,
    ...undoDeleteNodes,
    ...undoDeleteGroups,
    ...undoAddGroups,
    ...undoAddNodes,
    ...undoUpdates,
    ...undoAddEdges,
  ]
}

/** 在当前画布上过滤历史批次中不可执行项（例如节点已被外部删除或正在生成中）。 */
export function filterExecutableHistoryOps(
  canvas: CanvasDetail,
  ops: readonly CanvasOp[],
  busyNodeIds: ReadonlySet<string> = new Set(),
  sources: CanvasSources | null = null,
): { ops: CanvasOp[]; blockedRunning: boolean } {
  let working = canvas
  const safe: CanvasOp[] = []
  let blockedRunning = false

  for (const op of ops) {
    switch (op.op) {
      case 'add_group': {
        if ((working.groups ?? []).some((g) => g.id === op.id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'update_group': {
        if (!(working.groups ?? []).some((g) => g.id === op.id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'delete_group': {
        if (!(working.groups ?? []).some((g) => g.id === op.id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'add_node': {
        if (working.nodes.some((n) => n.id === op.id)) continue
        const normalized: CanvasOp =
          op.group_id && !(working.groups ?? []).some((g) => g.id === op.group_id)
            ? { ...op, group_id: null }
            : op
        working = applyOpLocally(working, normalized, sources)
        safe.push(normalized)
        break
      }
      case 'update_node': {
        if (!working.nodes.some((n) => n.id === op.id)) continue
        if (op.group_id && !(working.groups ?? []).some((g) => g.id === op.group_id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'delete_node': {
        if (busyNodeIds.has(op.id)) {
          blockedRunning = true
          continue
        }
        if (!working.nodes.some((n) => n.id === op.id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'add_edge': {
        if (!validateConnection(working.nodes, working.edges, op.source_id, op.target_id, op.role ?? 'default').ok) {
          continue
        }
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'update_edge': {
        if (!working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) continue
        const src = working.nodes.find((n) => n.id === op.source_id)
        const dst = working.nodes.find((n) => n.id === op.target_id)
        if (
          !src ||
          !dst ||
          !validateEdgeRole(src, dst, op.role, working.edges, {
            sourceId: op.source_id,
            targetId: op.target_id,
          }).ok
        ) {
          continue
        }
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'delete_edge': {
        if (!working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'set_timeline': {
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'set_current_result': {
        if (!working.nodes.some((n) => n.id === op.node_id)) continue
        working = applyOpLocally(working, op, sources)
        safe.push(op)
        break
      }
      case 'set_viewport':
        break
    }
  }
  return { ops: safe, blockedRunning }
}

export class CanvasUndoRedoHistory {
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  private readonly maxEntries: number
  private readonly mergeWindowMs: number

  constructor(maxEntries = MAX_HISTORY_ENTRIES, mergeWindowMs = DEFAULT_MERGE_WINDOW_MS) {
    this.maxEntries = maxEntries
    this.mergeWindowMs = mergeWindowMs
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0
  }

  get undoLabel(): string {
    return this.undoStack.length > 0 ? this.undoStack[this.undoStack.length - 1].label : ''
  }

  get redoLabel(): string {
    return this.redoStack.length > 0 ? this.redoStack[this.redoStack.length - 1].label : ''
  }

  record(
    beforeCanvas: CanvasDetail,
    forwardOps: readonly CanvasOp[],
    options: { label?: string; mergeKey?: string; now?: number; sources?: CanvasSources | null } = {},
  ): void {
    const meaningful = forwardOps.filter((op) => op.op !== 'set_viewport')
    if (meaningful.length === 0) return
    const undoOps = buildInverseOps(beforeCanvas, meaningful, options.sources ?? null)
    if (undoOps.length === 0) return
    const now = options.now ?? Date.now()
    const label = options.label ?? '编辑画布'
    const top = this.undoStack[this.undoStack.length - 1]
    if (
      options.mergeKey &&
      top &&
      top.mergeKey === options.mergeKey &&
      now - top.timestamp <= this.mergeWindowMs
    ) {
      top.redoOps = coalesceOpList(top.redoOps, meaningful)
      top.timestamp = now
      top.label = label
      this.redoStack = []
      return
    }
    this.undoStack.push({
      label,
      undoOps,
      redoOps: meaningful.map((op) => ({ ...op })),
      timestamp: now,
      mergeKey: options.mergeKey,
    })
    if (this.undoStack.length > this.maxEntries) {
      this.undoStack.shift()
    }
    this.redoStack = []
  }

  popUndo(): HistoryEntry | null {
    const entry = this.undoStack.pop() ?? null
    if (entry) {
      this.redoStack.push(entry)
    }
    return entry
  }

  popRedo(): HistoryEntry | null {
    const entry = this.redoStack.pop() ?? null
    if (entry) {
      this.undoStack.push(entry)
    }
    return entry
  }

  clear(): void {
    this.undoStack = []
    this.redoStack = []
  }
}

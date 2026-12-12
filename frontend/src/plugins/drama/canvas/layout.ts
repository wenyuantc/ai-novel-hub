/** 画布空间排布与子图/工作流纯逻辑（零外部图库依赖，可直接单测）。 */

import { cloneLightingSettings } from './lighting'
import { cloneMotionBrushSettings } from './motionBrush'
import {
  MAX_GROUPS_PER_CANVAS,
  MAX_NODES_PER_CANVAS,
  canAcceptIncoming,
  cloneCameraControlSettings,
  cloneLipSyncSettings,
  cloneNodeSettings,
  createNodeId,
  isStage3DRenderedDerived,
  outputKind,
  type CanvasLimits,
} from './model'
import { stripStage3DCharacterBindings } from './stage3d/schema'
import type {
  CanvasEdge,
  CanvasGroup,
  CanvasNode,
  CanvasOp,
  CanvasWorkflowGraph,
  EdgeRole,
  NodeType,
  RefType,
} from './types'

export const DEFAULT_NODE_WIDTH = 280
export const GROUP_PADDING_X = 28
export const GROUP_PADDING_TOP = 54
export const GROUP_PADDING_BOTTOM = 28
export const MIN_GROUP_WIDTH = 320
export const MIN_GROUP_HEIGHT = 220

export type MeasuredSizeMap = Readonly<Record<string, { width: number; height: number }>>

export type AlignMode =
  | 'left'
  | 'center-x'
  | 'right'
  | 'top'
  | 'center-y'
  | 'bottom'
  | 'distribute-x'
  | 'distribute-y'

export interface NodeBox {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export interface SubgraphClipboard {
  nodes: Array<{
    key: string
    type: NodeType
    x: number
    y: number
    width: number | null
    height: number | null
    ref_type: RefType | null
    ref_id: number | null
    text: string
    settings: CanvasNode['settings']
    group_key: string | null
  }>
  edges: Array<{ source_key: string; target_key: string; role?: EdgeRole }>
  groups: Array<{
    key: string
    title: string
    color: CanvasGroup['color']
    x: number
    y: number
    width: number
    height: number
  }>
}

/** 估算节点在画布上的实际渲染尺寸（优先实测尺寸 → 持久化尺寸 → 类型默认值）。 */
export function estimateNodeSize(
  node: Pick<CanvasNode, 'id' | 'type' | 'width' | 'height'>,
  measured?: MeasuredSizeMap,
): { width: number; height: number } {
  const m = measured?.[node.id]
  const fallbackWidth =
    node.type === 'note'
      ? 260
      : node.type === 'stage3d'
        ? 310
        : node.type === 'script'
          ? 340
          : node.type === 'audio'
            ? 300
            : DEFAULT_NODE_WIDTH
  const width = m?.width && m.width > 0 ? m.width : (node.width ?? fallbackWidth)
  const fallbackHeight =
    node.type === 'note'
      ? 200
      : node.type === 'stage3d'
        ? 290
        : node.type === 'text'
          ? 196
          : node.type === 'script'
            ? 320
            : node.type === 'audio'
              ? 248
              : node.type === 'image'
                ? 250
                : 260
  const height = m?.height && m.height > 0 ? m.height : (node.height ?? fallbackHeight)
  return { width, height }
}

/** 根据画布 DAG 规则计算从指定端口拖出/点加号时允许创建的节点类型列表。 */
export function allowedTypesForPort(
  node: Pick<CanvasNode, 'type' | 'ref_type'>,
  handleType: 'source' | 'target',
): NodeType[] {
  if (node.type === 'note') return []
  if (handleType === 'source') {
    const out = outputKind(node)
    if (out === 'text') return ['image', 'video', 'text', 'script', 'audio']
    if (out === 'image') return ['video', 'image']
    if (out === 'audio') return ['video']
    if (out === 'video') return ['video']
    return []
  }
  if (!canAcceptIncoming(node)) return []
  if (node.type === 'text' || node.type === 'script' || node.type === 'audio') return ['text', 'script']
  if (node.type === 'video') return ['text', 'image', 'stage3d', 'script', 'audio', 'video']
  return ['text', 'image', 'stage3d', 'script']
}

/** 计算点击端口「+」衍生新节点时的防重叠坐标。 */
export function computeDerivedNodePosition(
  anchor: Pick<CanvasNode, 'id' | 'type' | 'x' | 'y' | 'width' | 'height'>,
  direction: 'downstream' | 'upstream',
  existingNodes: readonly Pick<CanvasNode, 'id' | 'type' | 'x' | 'y' | 'width' | 'height'>[],
  measured?: MeasuredSizeMap,
): { x: number; y: number } {
  const size = estimateNodeSize(anchor, measured)
  const horizontalGap = 96
  const baseX =
    direction === 'downstream'
      ? Math.round(anchor.x + size.width + horizontalGap)
      : Math.round(anchor.x - DEFAULT_NODE_WIDTH - horizontalGap)
  let candidateY = Math.round(anchor.y)

  const overlaps = (x: number, y: number) =>
    existingNodes.some((other) => {
      const otherSize = estimateNodeSize(other, measured)
      return (
        Math.abs(other.x - x) < Math.min(size.width, otherSize.width) * 0.72 &&
        Math.abs(other.y - y) < Math.min(size.height, otherSize.height) * 0.72
      )
    })

  let guard = 0
  while (overlaps(baseX, candidateY) && guard < 16) {
    candidateY += 120
    guard += 1
  }
  return { x: baseX, y: candidateY }
}

/** 根据一组节点计算外接分组框包围盒（带标题栏顶距与四周留白）。 */
export function computeGroupBounds(
  memberNodes: readonly Pick<CanvasNode, 'id' | 'type' | 'x' | 'y' | 'width' | 'height'>[],
  measured?: MeasuredSizeMap,
): { x: number; y: number; width: number; height: number } {
  if (memberNodes.length === 0) {
    return { x: 0, y: 0, width: MIN_GROUP_WIDTH, height: MIN_GROUP_HEIGHT }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of memberNodes) {
    const { width, height } = estimateNodeSize(node, measured)
    minX = Math.min(minX, node.x)
    minY = Math.min(minY, node.y)
    maxX = Math.max(maxX, node.x + width)
    maxY = Math.max(maxY, node.y + height)
  }
  const x = Math.round(minX - GROUP_PADDING_X)
  const y = Math.round(minY - GROUP_PADDING_TOP)
  const width = Math.max(MIN_GROUP_WIDTH, Math.round(maxX - minX + GROUP_PADDING_X * 2))
  const height = Math.max(MIN_GROUP_HEIGHT, Math.round(maxY - minY + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM))
  return { x, y, width, height }
}

/**
 * 纯函数 DAG 自动分层排版（从左到右）：
 * - 有连线的节点按 Kahn 拓扑层级从左到右列排，同层按上游重心 + 原纵坐标排序减少交叉；
 * - 无连线的孤立节点整齐排在主图下方；
 * - 若存在分组，排版后自动重算分组外接包围盒紧贴成员。
 */
export function computeAutoLayout(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  groups: readonly CanvasGroup[] = [],
  measured?: MeasuredSizeMap,
  options: { rankGap?: number; nodeGap?: number; originX?: number; originY?: number } = {},
): {
  nodeMoves: Array<{ id: string; x: number; y: number }>
  groupMoves: Array<{ id: string; x: number; y: number; width: number; height: number }>
} {
  const layoutNodes = nodes.filter((node) => node.type !== 'note')
  const groupedNotes = nodes.filter((node) => node.type === 'note' && node.group_id !== null)
  if (layoutNodes.length === 0 && groupedNotes.length === 0) return { nodeMoves: [], groupMoves: [] }
  const rankGap = options.rankGap ?? 108
  const nodeGap = options.nodeGap ?? 36
  const nodeMap = new Map(layoutNodes.map((n) => [n.id, n]))
  const sizes = new Map(nodes.map((n) => [n.id, estimateNodeSize(n, measured)]))

  // 起点锚定当前画布的左上角，减少整图跳动感
  const originX = options.originX ?? (layoutNodes.length ? Math.round(Math.min(...layoutNodes.map((n) => n.x))) : 0)
  const originY = options.originY ?? (layoutNodes.length ? Math.round(Math.min(...layoutNodes.map((n) => n.y))) : 0)

  const inDegree = new Map<string, number>()
  const parents = new Map<string, string[]>()
  const children = new Map<string, string[]>()
  const connected = new Set<string>()
  for (const n of layoutNodes) {
    inDegree.set(n.id, 0)
    parents.set(n.id, [])
    children.set(n.id, [])
  }
  for (const e of edges) {
    if (!nodeMap.has(e.source_id) || !nodeMap.has(e.target_id)) continue
    connected.add(e.source_id)
    connected.add(e.target_id)
    children.get(e.source_id)!.push(e.target_id)
    parents.get(e.target_id)!.push(e.source_id)
    inDegree.set(e.target_id, (inDegree.get(e.target_id) ?? 0) + 1)
  }

  const connectedNodes = layoutNodes.filter((n) => connected.has(n.id))
  const isolatedNodes = layoutNodes.filter((n) => !connected.has(n.id))

  // Kahn 拓扑分层（最长路径层级）
  const rank = new Map<string, number>()
  const queue: string[] = []
  for (const n of connectedNodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      rank.set(n.id, 0)
      queue.push(n.id)
    }
  }
  const remaining = new Map(inDegree)
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    const curRank = rank.get(cur) ?? 0
    for (const nxt of children.get(cur) ?? []) {
      rank.set(nxt, Math.max(rank.get(nxt) ?? 0, curRank + 1))
      const deg = (remaining.get(nxt) ?? 1) - 1
      remaining.set(nxt, deg)
      if (deg === 0) queue.push(nxt)
    }
  }
  for (const n of connectedNodes) {
    if (!rank.has(n.id)) rank.set(n.id, 0)
  }

  const layers = new Map<number, CanvasNode[]>()
  for (const n of connectedNodes) {
    const r = rank.get(n.id) ?? 0
    const list = layers.get(r)
    if (list) list.push(n)
    else layers.set(r, [n])
  }

  const sortedRanks = [...layers.keys()].sort((a, b) => a - b)
  const placedPos = new Map<string, { x: number; y: number }>()

  let cursorX = originX
  let maxBottomY = originY

  for (const r of sortedRanks) {
    const list = layers.get(r)!
    list.sort((a, b) => {
      const bary = (node: CanvasNode) => {
        const ps = parents.get(node.id) ?? []
        const ys = ps
          .map((pid) => placedPos.get(pid)?.y)
          .filter((v): v is number => v !== undefined)
        if (ys.length === 0) return node.y
        return ys.reduce((sum, v) => sum + v, 0) / ys.length
      }
      const diff = bary(a) - bary(b)
      if (Math.abs(diff) > 1) return diff
      return a.y - b.y || a.id.localeCompare(b.id)
    })

    let colWidth = DEFAULT_NODE_WIDTH
    let cursorY = originY
    for (const node of list) {
      const sz = sizes.get(node.id)!
      colWidth = Math.max(colWidth, sz.width)
      placedPos.set(node.id, { x: Math.round(cursorX), y: Math.round(cursorY) })
      cursorY += sz.height + nodeGap
      maxBottomY = Math.max(maxBottomY, cursorY)
    }
    cursorX += colWidth + rankGap
  }

  // 孤立节点排在底部，每行最多 4 个
  if (isolatedNodes.length > 0) {
    const sortedIso = [...isolatedNodes].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
    const startY = connectedNodes.length > 0 ? Math.round(maxBottomY + 48) : originY
    const cols = 4
    let rowY = startY
    for (let i = 0; i < sortedIso.length; i += cols) {
      const row = sortedIso.slice(i, i + cols)
      let rowX = originX
      let rowMaxH = 0
      for (const node of row) {
        const sz = sizes.get(node.id)!
        placedPos.set(node.id, { x: Math.round(rowX), y: Math.round(rowY) })
        rowX += sz.width + 48
        rowMaxH = Math.max(rowMaxH, sz.height)
      }
      rowY += rowMaxH + nodeGap
    }
  }

  // 组内便签紧跟本组内容排布；自由便签不进入 DAG、不参与原点或位置计算。
  const noteGroupIds = new Set(groupedNotes.map((note) => note.group_id))
  for (const groupId of noteGroupIds) {
    const group = groups.find((item) => item.id === groupId)
    const businessMembers = layoutNodes.filter((node) => node.group_id === groupId)
    const memberBoxes = businessMembers.map((node) => ({
      ...(placedPos.get(node.id) ?? node),
      ...sizes.get(node.id)!,
    }))
    const left = memberBoxes.length ? Math.min(...memberBoxes.map((box) => box.x)) : (group?.x ?? originX) + GROUP_PADDING_X
    const availableWidth = memberBoxes.length
      ? Math.max(...memberBoxes.map((box) => box.x + box.width)) - left
      : Math.max(260, (group?.width ?? MIN_GROUP_WIDTH) - GROUP_PADDING_X * 2)
    let rowY = memberBoxes.length
      ? Math.max(...memberBoxes.map((box) => box.y + box.height)) + nodeGap
      : (group?.y ?? originY) + GROUP_PADDING_TOP
    let rowX = left
    let rowHeight = 0
    const notes = groupedNotes.filter((note) => note.group_id === groupId)
      .sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
    for (const note of notes) {
      const size = sizes.get(note.id)!
      if (rowX > left && rowX + size.width > left + availableWidth) {
        rowY += rowHeight + nodeGap
        rowX = left
        rowHeight = 0
      }
      placedPos.set(note.id, { x: Math.round(rowX), y: Math.round(rowY) })
      rowX += size.width + nodeGap
      rowHeight = Math.max(rowHeight, size.height)
    }
  }

  if (groupedNotes.length > 0) {
    // 便签扩展组高后，将重叠的后续组与自由业务节点下移，保持组内紧致且不遮住其他卡片。
    const occupied: NodeBox[] = []
    const reserve = (box: NodeBox): NodeBox => {
      let next = { ...box }
      let collision = occupied.find((other) => next.x < other.x + other.width && next.x + next.width > other.x &&
        next.y < other.y + other.height && next.y + next.height > other.y)
      while (collision) {
        next = { ...next, y: collision.y + collision.height + nodeGap }
        collision = occupied.find((other) => next.x < other.x + other.width && next.x + next.width > other.x &&
          next.y < other.y + other.height && next.y + next.height > other.y)
      }
      occupied.push(next)
      return next
    }
    for (const group of groups) {
      const members = nodes.filter((node) => node.group_id === group.id && placedPos.has(node.id))
      if (members.length === 0) continue
      const bounds = computeGroupBounds(members.map((node) => ({ ...node, ...placedPos.get(node.id)! })), measured)
      const reserved = reserve({ id: group.id, ...bounds })
      const deltaY = reserved.y - bounds.y
      if (deltaY) for (const node of members) {
        const position = placedPos.get(node.id)!
        placedPos.set(node.id, { x: position.x, y: position.y + deltaY })
      }
    }
    for (const node of layoutNodes.filter((item) => item.group_id === null)) {
      const position = placedPos.get(node.id)!
      const reserved = reserve({ id: node.id, ...position, ...sizes.get(node.id)! })
      placedPos.set(node.id, { x: reserved.x, y: reserved.y })
    }
  }

  const nodeMoves: Array<{ id: string; x: number; y: number }> = []
  const movedNodes: CanvasNode[] = nodes.map((node) => {
    const pos = placedPos.get(node.id)
    if (pos && (Math.abs(pos.x - node.x) > 0.5 || Math.abs(pos.y - node.y) > 0.5)) {
      nodeMoves.push({ id: node.id, x: pos.x, y: pos.y })
      return { ...node, x: pos.x, y: pos.y }
    }
    return node
  })

  const groupMoves: Array<{ id: string; x: number; y: number; width: number; height: number }> = []
  for (const group of groups) {
    const members = movedNodes.filter((n) => n.group_id === group.id)
    if (members.length === 0) continue
    const bounds = computeGroupBounds(members, measured)
    if (
      Math.abs(bounds.x - group.x) > 0.5 ||
      Math.abs(bounds.y - group.y) > 0.5 ||
      Math.abs(bounds.width - group.width) > 0.5 ||
      Math.abs(bounds.height - group.height) > 0.5
    ) {
      groupMoves.push({ id: group.id, ...bounds })
    }
  }

  return { nodeMoves, groupMoves }
}

/** 计算多选节点的 6 向对齐与水平/垂直等距分布坐标。 */
export function computeAlignment(
  nodes: readonly CanvasNode[],
  selectedIds: ReadonlySet<string>,
  mode: AlignMode,
  measured?: MeasuredSizeMap,
): Array<{ id: string; x: number; y: number }> {
  const targets = nodes
    .filter((n) => selectedIds.has(n.id))
    .map<NodeBox>((n) => {
      const sz = estimateNodeSize(n, measured)
      return { id: n.id, x: n.x, y: n.y, width: sz.width, height: sz.height }
    })
  if (targets.length < 2) return []

  const results = new Map<string, { x: number; y: number }>()
  if (mode === 'left') {
    const minX = Math.min(...targets.map((b) => b.x))
    for (const b of targets) results.set(b.id, { x: Math.round(minX), y: b.y })
  } else if (mode === 'right') {
    const maxR = Math.max(...targets.map((b) => b.x + b.width))
    for (const b of targets) results.set(b.id, { x: Math.round(maxR - b.width), y: b.y })
  } else if (mode === 'center-x') {
    const minX = Math.min(...targets.map((b) => b.x))
    const maxR = Math.max(...targets.map((b) => b.x + b.width))
    const cx = (minX + maxR) / 2
    for (const b of targets) results.set(b.id, { x: Math.round(cx - b.width / 2), y: b.y })
  } else if (mode === 'top') {
    const minY = Math.min(...targets.map((b) => b.y))
    for (const b of targets) results.set(b.id, { x: b.x, y: Math.round(minY) })
  } else if (mode === 'bottom') {
    const maxB = Math.max(...targets.map((b) => b.y + b.height))
    for (const b of targets) results.set(b.id, { x: b.x, y: Math.round(maxB - b.height) })
  } else if (mode === 'center-y') {
    const minY = Math.min(...targets.map((b) => b.y))
    const maxB = Math.max(...targets.map((b) => b.y + b.height))
    const cy = (minY + maxB) / 2
    for (const b of targets) results.set(b.id, { x: b.x, y: Math.round(cy - b.height / 2) })
  } else if (mode === 'distribute-x') {
    if (targets.length < 3) return []
    const sorted = [...targets].sort((a, b) => a.x - b.x || a.id.localeCompare(b.id))
    const totalW = sorted.reduce((sum, b) => sum + b.width, 0)
    const span = sorted[sorted.length - 1].x + sorted[sorted.length - 1].width - sorted[0].x
    const gap = Math.max(24, (span - totalW) / (sorted.length - 1))
    let curX = sorted[0].x
    for (const b of sorted) {
      results.set(b.id, { x: Math.round(curX), y: b.y })
      curX += b.width + gap
    }
  } else if (mode === 'distribute-y') {
    if (targets.length < 3) return []
    const sorted = [...targets].sort((a, b) => a.y - b.y || a.id.localeCompare(b.id))
    const totalH = sorted.reduce((sum, b) => sum + b.height, 0)
    const span = sorted[sorted.length - 1].y + sorted[sorted.length - 1].height - sorted[0].y
    const gap = Math.max(24, (span - totalH) / (sorted.length - 1))
    let curY = sorted[0].y
    for (const b of sorted) {
      results.set(b.id, { x: b.x, y: Math.round(curY) })
      curY += b.height + gap
    }
  }

  const moves: Array<{ id: string; x: number; y: number }> = []
  for (const b of targets) {
    const next = results.get(b.id)
    if (next && (Math.abs(next.x - b.x) > 0.5 || Math.abs(next.y - b.y) > 0.5)) {
      moves.push({ id: b.id, x: next.x, y: next.y })
    }
  }
  return moves
}

/** 构造同画布复制粘贴剪贴板（保留内部连线、分组及剧内引用关系）。 */
export function buildSubgraphClipboard(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  groups: readonly CanvasGroup[],
  selectedNodeIds: ReadonlySet<string>,
  selectedGroupIds: ReadonlySet<string> = new Set(),
): SubgraphClipboard | null {
  const includedGroupIds = new Set(selectedGroupIds)
  const includedNodeIds = new Set(selectedNodeIds)
  // 若选中了分组，自动带入该分组内所有成员节点
  for (const n of nodes) {
    if (n.group_id && includedGroupIds.has(n.group_id)) {
      includedNodeIds.add(n.id)
    }
  }
  const pickedNodes = nodes.filter((n) => includedNodeIds.has(n.id))
  const pickedGroups = groups.filter((g) => includedGroupIds.has(g.id))
  if (pickedNodes.length === 0) return null

  const minX = Math.min(...pickedNodes.map((n) => n.x), ...pickedGroups.map((g) => g.x))
  const minY = Math.min(...pickedNodes.map((n) => n.y), ...pickedGroups.map((g) => g.y))

  const groupKeyMap = new Map<string, string>()
  const clipGroups = pickedGroups.map((g, idx) => {
    const key = `g${idx + 1}`
    groupKeyMap.set(g.id, key)
    return {
      key,
      title: g.title,
      color: g.color,
      x: Math.round(g.x - minX),
      y: Math.round(g.y - minY),
      width: g.width,
      height: g.height,
    }
  })

  const nodeKeyMap = new Map<string, string>()
  const clipNodes = pickedNodes.map((n, idx) => {
    const key = `n${idx + 1}`
    nodeKeyMap.set(n.id, key)
    return {
      key,
      type: n.type,
      x: Math.round(n.x - minX),
      y: Math.round(n.y - minY),
      width: n.width,
      height: n.height,
      ref_type: n.ref_type,
      ref_id: n.ref_id,
      text: n.text,
      settings: cloneNodeSettings(n.settings),
      group_key: n.group_id ? (groupKeyMap.get(n.group_id) ?? null) : null,
    }
  })

  const clipEdges = edges
    .filter((e) => nodeKeyMap.has(e.source_id) && nodeKeyMap.has(e.target_id))
    .map((e) => ({
      source_key: nodeKeyMap.get(e.source_id)!,
      target_key: nodeKeyMap.get(e.target_id)!,
      ...(e.role && e.role !== 'default' ? { role: e.role } : {}),
    }))

  return { nodes: clipNodes, edges: clipEdges, groups: clipGroups }
}

/** 将剪贴板子图粘贴到指定画布坐标，重生成全部 UUID 并返回原子操作批次。 */
export function buildPasteClipboardOps(
  clipboard: SubgraphClipboard,
  anchorPos: { x: number; y: number },
  existingNodeCount: number,
  existingGroupCount: number,
  idGen: () => string = createNodeId,
  limits: CanvasLimits = {},
): {
  ops: CanvasOp[]
  createdNodeIds: string[]
  createdGroupIds: string[]
  truncatedNodes: number
} {
  const ops: CanvasOp[] = []
  const groupIdMap = new Map<string, string>()
  const createdGroupIds: string[] = []
  const remainingGroups = Math.max(0, (limits.max_groups_per_canvas ?? MAX_GROUPS_PER_CANVAS) - existingGroupCount)

  for (const g of clipboard.groups.slice(0, remainingGroups)) {
    const gid = idGen()
    groupIdMap.set(g.key, gid)
    createdGroupIds.push(gid)
    ops.push({
      op: 'add_group',
      id: gid,
      title: g.title,
      color: g.color,
      x: Math.round(anchorPos.x + g.x),
      y: Math.round(anchorPos.y + g.y),
      width: g.width,
      height: g.height,
    })
  }

  const remainingNodes = Math.max(0, (limits.max_nodes_per_canvas ?? MAX_NODES_PER_CANVAS) - existingNodeCount)
  const keptNodes = clipboard.nodes.slice(0, remainingNodes)
  const truncatedNodes = clipboard.nodes.length - keptNodes.length
  const nodeIdMap = new Map<string, string>()
  const createdNodeIds: string[] = []

  for (const n of keptNodes) {
    const nid = idGen()
    nodeIdMap.set(n.key, nid)
    createdNodeIds.push(nid)
    const mappedGroup = n.group_key ? (groupIdMap.get(n.group_key) ?? null) : null
    ops.push({
      op: 'add_node',
      id: nid,
      type: n.type,
      x: Math.round(anchorPos.x + n.x),
      y: Math.round(anchorPos.y + n.y),
      ...(n.width != null ? { width: n.width } : {}),
      ...(n.height != null ? { height: n.height } : {}),
      ...(mappedGroup != null ? { group_id: mappedGroup } : {}),
      ...(n.ref_type != null && n.ref_id != null
        ? { ref_type: n.ref_type, ref_id: n.ref_id }
        : { text: n.text, settings: cloneNodeSettings(n.settings) }),
    })
  }

  for (const e of clipboard.edges) {
    const src = nodeIdMap.get(e.source_key)
    const dst = nodeIdMap.get(e.target_key)
    if (src && dst) {
      ops.push({
        op: 'add_edge',
        source_id: src,
        target_id: dst,
        ...(e.role && e.role !== 'default' ? { role: e.role } : {}),
      })
    }
  }

  return { ops, createdNodeIds, createdGroupIds, truncatedNodes }
}

/**
 * 抽取选中节点/分组为跨剧可复用的工作流模板图：
 * - 自动剥离个人 `ai_config_id`；
 * - 造型/场景/道具引用节点转为普通图片占位节点，分镜引用转为普通文本占位节点，保持下游连线完整。
 */
export function extractWorkflowGraph(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  groups: readonly CanvasGroup[],
  selectedNodeIds: ReadonlySet<string>,
  selectedGroupIds: ReadonlySet<string> = new Set(),
): { graph: CanvasWorkflowGraph; convertedRefCount: number } | null {
  const includedGroupIds = new Set(selectedGroupIds)
  const includedNodeIds = new Set(selectedNodeIds)
  for (const n of nodes) {
    if (n.group_id && includedGroupIds.has(n.group_id)) {
      includedNodeIds.add(n.id)
    }
  }
  const pickedNodes = nodes.filter((n) => includedNodeIds.has(n.id))
  const pickedGroups = groups.filter((g) => includedGroupIds.has(g.id))
  if (pickedNodes.length === 0) return null

  const minX = Math.min(...pickedNodes.map((n) => n.x), ...pickedGroups.map((g) => g.x))
  const minY = Math.min(...pickedNodes.map((n) => n.y), ...pickedGroups.map((g) => g.y))

  const groupKeyMap = new Map<string, string>()
  const wfGroups = pickedGroups.map((g, idx) => {
    const key = `g${idx + 1}`
    groupKeyMap.set(g.id, key)
    return {
      key,
      title: g.title,
      color: g.color,
      x: Math.round(g.x - minX),
      y: Math.round(g.y - minY),
      width: g.width,
      height: g.height,
    }
  })

  let convertedRefCount = 0
  const nodeKeyMap = new Map<string, string>()
  const wfNodes = pickedNodes.map((n, idx) => {
    const key = `n${idx + 1}`
    nodeKeyMap.set(n.id, key)
    const isRef = n.ref_type != null
    if (isRef) convertedRefCount += 1
    // 分镜引用对外输出文本提示词，转为 text 占位节点以保持全部连线规则合法
    const normalizedType: NodeType = n.ref_type === 'shot' ? 'text' : n.type
    const placeholderText = isRef
      ? (n.reference?.prompt?.trim() ||
        `【参考占位】${n.reference?.title ?? '剧内素材'}`)
      : n.text
    const cleanedSettings: CanvasNode['settings'] = {}
    if (!isRef) {
      if (normalizedType === 'note') {
        if (n.settings.title !== undefined) cleanedSettings.title = n.settings.title
        cleanedSettings.color = n.settings.color ?? 'amber'
      }
      if (normalizedType === 'stage3d' && n.settings.stage3d) {
        cleanedSettings.stage3d = stripStage3DCharacterBindings(n.settings.stage3d)
      }
      if (normalizedType !== 'text' && normalizedType !== 'note' && normalizedType !== 'stage3d' && n.settings.aspect_ratio) {
        cleanedSettings.aspect_ratio = n.settings.aspect_ratio
      }
      if (normalizedType === 'image') {
        if (n.settings.grid_cols !== undefined) cleanedSettings.grid_cols = n.settings.grid_cols
        if (n.settings.grid_rows !== undefined) cleanedSettings.grid_rows = n.settings.grid_rows
        if (n.settings.sheet_mode !== undefined) cleanedSettings.sheet_mode = n.settings.sheet_mode
        if (n.settings.lighting) cleanedSettings.lighting = cloneLightingSettings(n.settings.lighting)
        if (n.settings.inject_spatial_prompt !== undefined) {
          cleanedSettings.inject_spatial_prompt = n.settings.inject_spatial_prompt
        }
      }
      if (normalizedType === 'video') {
        if (n.settings.duration_seconds !== undefined) {
          cleanedSettings.duration_seconds = n.settings.duration_seconds
        }
        if (n.settings.resolution) {
          cleanedSettings.resolution = n.settings.resolution
        }
        if (n.settings.generate_audio !== undefined) {
          cleanedSettings.generate_audio = n.settings.generate_audio
        }
        if (n.settings.video_mode) {
          cleanedSettings.video_mode = n.settings.video_mode
        }
        if (n.settings.lip_sync) {
          cleanedSettings.lip_sync = cloneLipSyncSettings(n.settings.lip_sync)
        }
        if (n.settings.camera_control) {
          cleanedSettings.camera_control = cloneCameraControlSettings(n.settings.camera_control)
        }
        if (n.settings.motion_strength !== undefined) {
          cleanedSettings.motion_strength = n.settings.motion_strength
        }
        if (n.settings.video_quality_mode) {
          cleanedSettings.video_quality_mode = n.settings.video_quality_mode
        }
        if (n.settings.negative_prompt) {
          cleanedSettings.negative_prompt = n.settings.negative_prompt
        }
        if (n.settings.character_orientation) {
          cleanedSettings.character_orientation = n.settings.character_orientation
        }
        if (n.settings.subject_binding !== undefined) {
          cleanedSettings.subject_binding = n.settings.subject_binding
        }
        if (n.settings.motion_brush) {
          cleanedSettings.motion_brush = cloneMotionBrushSettings(n.settings.motion_brush)
        }
      }
      if (normalizedType === 'audio') {
        if (n.settings.audio_mode !== undefined) cleanedSettings.audio_mode = n.settings.audio_mode
        if (n.settings.voice !== undefined) cleanedSettings.voice = n.settings.voice
        if (n.settings.speed !== undefined) cleanedSettings.speed = n.settings.speed
        if (n.settings.emotion !== undefined) cleanedSettings.emotion = n.settings.emotion
        if (n.settings.duration_seconds !== undefined) {
          cleanedSettings.duration_seconds = n.settings.duration_seconds
        }
        if (n.settings.instrumental !== undefined) cleanedSettings.instrumental = n.settings.instrumental
        if (Array.isArray(n.settings.style_tags)) {
          cleanedSettings.style_tags = [...n.settings.style_tags]
        }
        if (n.settings.prompt_influence !== undefined) {
          cleanedSettings.prompt_influence = n.settings.prompt_influence
        }
        if (n.settings.loop !== undefined) cleanedSettings.loop = n.settings.loop
      }
    }
    return {
      key,
      type: normalizedType,
      x: Math.round(n.x - minX),
      y: Math.round(n.y - minY),
      width: n.width,
      height: n.height,
      text: placeholderText,
      settings: cleanedSettings,
      group_key: n.group_id ? (groupKeyMap.get(n.group_id) ?? null) : null,
    }
  })

  const wfEdges = edges
    .filter((e) => nodeKeyMap.has(e.source_id) && nodeKeyMap.has(e.target_id))
    .map((e) => ({
      source_key: nodeKeyMap.get(e.source_id)!,
      target_key: nodeKeyMap.get(e.target_id)!,
      ...(e.role && e.role !== 'default' ? { role: e.role } : {}),
    }))

  return {
    graph: { nodes: wfNodes, edges: wfEdges, groups: wfGroups },
    convertedRefCount,
  }
}

/** 将工作流模板图实例化为画布原子操作批次。 */
export function buildWorkflowInsertOps(
  graph: CanvasWorkflowGraph,
  anchorPos: { x: number; y: number },
  existingNodeCount: number,
  existingGroupCount: number,
  idGen: () => string = createNodeId,
  limits: CanvasLimits = {},
): {
  ops: CanvasOp[]
  createdNodeIds: string[]
  createdGroupIds: string[]
  truncatedNodes: number
} {
  const clipboard: SubgraphClipboard = {
    groups: graph.groups.map((g) => ({ ...g })),
    nodes: graph.nodes.map((n) => ({
      key: n.key,
      type: n.type,
      x: n.x,
      y: n.y,
      width: n.width ?? null,
      height: n.height ?? null,
      ref_type: null,
      ref_id: null,
      text: n.text,
      settings: cloneNodeSettings(n.settings),
      group_key: n.group_key,
    })),
    edges: graph.edges.map((e) => ({ ...e })),
  }
  return buildPasteClipboardOps(clipboard, anchorPos, existingNodeCount, existingGroupCount, idGen, limits)
}

/**
 * 为「整组运行 / 批量链路运行」计算拓扑分层执行波次：
 * - 仅纳入非引用节点；
 * - 同层之间无直接依赖，可并发发起；下一层需等待上一层节点就绪后再启动。
 */
export function computeTopologicalLevels(
  targetNodeIds: ReadonlySet<string>,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
): string[][] {
  const runnable = nodes.filter(
    (n) =>
      targetNodeIds.has(n.id) &&
      n.ref_type == null &&
      n.type !== 'note' &&
      n.type !== 'stage3d' &&
      !isStage3DRenderedDerived(n),
  )
  if (runnable.length === 0) return []
  const runnableSet = new Set(runnable.map((n) => n.id))
  const inDegree = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const n of runnable) {
    inDegree.set(n.id, 0)
    children.set(n.id, [])
  }
  for (const e of edges) {
    if (!runnableSet.has(e.source_id) || !runnableSet.has(e.target_id)) continue
    children.get(e.source_id)!.push(e.target_id)
    inDegree.set(e.target_id, (inDegree.get(e.target_id) ?? 0) + 1)
  }

  const levels: string[][] = []
  let frontier = runnable
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
    .map((n) => n.id)
  const visited = new Set<string>()

  while (frontier.length > 0) {
    levels.push(frontier)
    const nextFrontier: string[] = []
    for (const id of frontier) {
      visited.add(id)
      for (const nxt of children.get(id) ?? []) {
        const deg = (inDegree.get(nxt) ?? 1) - 1
        inDegree.set(nxt, deg)
        if (deg === 0) nextFrontier.push(nxt)
      }
    }
    nextFrontier.sort((a, b) => {
      const na = runnable.find((n) => n.id === a)!
      const nb = runnable.find((n) => n.id === b)!
      return na.y - nb.y || na.x - nb.x || a.localeCompare(b)
    })
    frontier = nextFrontier
  }

  // 防御性兜底：若存在孤立异常未入队节点，补齐到末尾波次
  const leftovers = runnable.filter((n) => !visited.has(n.id)).map((n) => n.id)
  if (leftovers.length > 0) levels.push(leftovers)
  return levels
}

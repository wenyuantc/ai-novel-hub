/** 画布纯逻辑：连线校验、本地应用、操作合并、409 重放与整图覆盖差量计算。 */

import type {
  CanvasDetail,
  CanvasEdge,
  CanvasGroup,
  CanvasNode,
  CanvasNodeSettings,
  CanvasOp,
  CanvasOpIssue,
  CanvasRef,
  CanvasReplayResult,
  CanvasSources,
  NodeType,
  RefType,
} from './types'

export const MAX_CANVASES_PER_SERIES = 10
export const MAX_NODES_PER_CANVAS = 300
export const MAX_GROUPS_PER_CANVAS = 50
export const MAX_RESULTS_PER_NODE = 10

export type MinimalNode = Pick<CanvasNode, 'id' | 'type' | 'ref_type'>

export function outputKind(node: Pick<MinimalNode, 'type' | 'ref_type'>): 'text' | 'image' | null {
  if (node.ref_type === 'shot') return 'text'
  if (node.type === 'text') return 'text'
  if (node.type === 'image') return 'image'
  return null
}

export function canAcceptIncoming(node: Pick<MinimalNode, 'ref_type'>): boolean {
  return node.ref_type == null
}

export function edgeKey(sourceId: string, targetId: string): string {
  return `${sourceId}->${targetId}`
}

/** 校验在当前图上新增 sourceId -> targetId 是否合法，与后端 canvas.validate_connection 保持一致。 */
export function validateConnection(
  nodes: readonly MinimalNode[],
  edges: readonly CanvasEdge[],
  sourceId: string,
  targetId: string,
): { ok: true } | { ok: false; reason: string } {
  const byId = new Map<string, MinimalNode>()
  for (const n of nodes) byId.set(n.id, n)
  const source = byId.get(sourceId)
  const target = byId.get(targetId)
  if (!source || !target) return { ok: false, reason: '连线端点节点不存在' }
  if (sourceId === targetId) return { ok: false, reason: '节点不能连接到自身' }
  if (target.ref_type != null) return { ok: false, reason: '不能连入引用节点' }
  if (edges.some((e) => e.source_id === sourceId && e.target_id === targetId)) {
    return { ok: false, reason: '该连线已存在' }
  }
  const kind = outputKind(source)
  if (kind === null) return { ok: false, reason: '普通视频节点不能连出到其他节点' }
  if (kind === 'image' && target.type === 'text') {
    return { ok: false, reason: '图片节点不能连入文本节点' }
  }
  // 成环检查：若 target 可达 source，则增加 source -> target 将成环
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    const list = adj.get(e.source_id)
    if (list) list.push(e.target_id)
    else adj.set(e.source_id, [e.target_id])
  }
  const visited = new Set<string>([targetId])
  const queue = [targetId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const nexts = adj.get(cur)
    if (!nexts) continue
    for (const nxt of nexts) {
      if (nxt === sourceId) return { ok: false, reason: '连线会形成循环，画布只允许无环连接' }
      if (!visited.has(nxt)) {
        visited.add(nxt)
        queue.push(nxt)
      }
    }
  }
  return { ok: true }
}

export function nodeTypeLabel(type: NodeType): string {
  if (type === 'text') return '文本'
  if (type === 'image') return '图片'
  return '视频'
}

export function refTypeLabel(refType: RefType): string {
  if (refType === 'look') return '造型'
  if (refType === 'scene') return '场景'
  if (refType === 'prop') return '道具'
  return '分镜'
}

export function nodeDisplayTitle(node: Pick<CanvasNode, 'id' | 'type' | 'ref_type' | 'text' | 'reference'>): string {
  if (node.ref_type) {
    if (node.reference?.deleted) return `${refTypeLabel(node.ref_type)} · 来源已删除`
    return node.reference?.title ? `${refTypeLabel(node.ref_type)} · ${node.reference.title}` : `${refTypeLabel(node.ref_type)}引用`
  }
  const snippet = node.text.trim().replace(/\s+/g, ' ')
  if (snippet) return snippet.length > 18 ? `${snippet.slice(0, 18)}…` : snippet
  return `${nodeTypeLabel(node.type)}节点 #${node.id.slice(0, 6)}`
}

export function opSummary(op: CanvasOp, nodeMap?: ReadonlyMap<string, CanvasNode>): string {
  const nameOf = (id: string) => {
    const node = nodeMap?.get(id)
    return node ? nodeDisplayTitle(node) : `节点 #${id.slice(0, 6)}`
  }
  switch (op.op) {
    case 'add_group':
      return `新增分组「${op.title || '新建分组'}」`
    case 'update_group':
      return `更新分组 #${op.id.slice(0, 6)}`
    case 'delete_group':
      return `删除分组 #${op.id.slice(0, 6)}`
    case 'add_node':
      return `新增${op.ref_type ? `${refTypeLabel(op.ref_type)}引用` : nodeTypeLabel(op.type)}节点`
    case 'update_node': {
      const parts: string[] = []
      if (op.x !== undefined || op.y !== undefined) parts.push('移动位置')
      if (op.width !== undefined || op.height !== undefined) parts.push('调整尺寸')
      if (op.group_id !== undefined) parts.push(op.group_id ? '加入分组' : '移出分组')
      if (op.text !== undefined) parts.push('修改文本')
      if (op.settings !== undefined) parts.push('修改参数')
      return `${nameOf(op.id)}：${parts.join('、') || '更新'}`
    }
    case 'delete_node':
      return `删除 ${nameOf(op.id)}`
    case 'add_edge':
      return `连线 ${nameOf(op.source_id)} → ${nameOf(op.target_id)}`
    case 'delete_edge':
      return `断开 ${nameOf(op.source_id)} → ${nameOf(op.target_id)}`
    case 'set_viewport':
      return '调整画布视角'
    case 'set_current_result':
      return `${nameOf(op.node_id)}：切换展示结果`
  }
}

export function buildRefPreview(sources: CanvasSources | null, refType: RefType, refId: number): CanvasRef | null {
  if (!sources) return null
  if (refType === 'look') {
    const row = sources.looks.find((item) => item.id === refId)
    if (!row) return null
    return {
      ref_type: 'look',
      ref_id: refId,
      deleted: false,
      title: `${row.character_name} · ${row.name}`,
      subtitle: row.is_default ? '默认造型' : '造型',
      prompt: row.image_prompt,
      media_object_id: row.media_object_id,
      poster_object_id: null,
      duration_ms: null,
      episode_id: null,
    }
  }
  if (refType === 'scene') {
    const row = sources.scenes.find((item) => item.id === refId)
    if (!row) return null
    return {
      ref_type: 'scene',
      ref_id: refId,
      deleted: false,
      title: row.location,
      subtitle: row.time_of_day || '场景',
      prompt: row.image_prompt,
      media_object_id: row.media_object_id,
      poster_object_id: null,
      duration_ms: null,
      episode_id: null,
    }
  }
  if (refType === 'prop') {
    const row = sources.props.find((item) => item.id === refId)
    if (!row) return null
    return {
      ref_type: 'prop',
      ref_id: refId,
      deleted: false,
      title: row.name,
      subtitle: row.category || '道具',
      prompt: row.image_prompt,
      media_object_id: row.media_object_id,
      poster_object_id: null,
      duration_ms: null,
      episode_id: null,
    }
  }
  const row = sources.shots.find((item) => item.id === refId)
  if (!row) return null
  return {
    ref_type: 'shot',
    ref_id: refId,
    deleted: false,
    title: row.title || `第 ${row.episode_number} 集 · 镜头 ${row.position}`,
    subtitle: `第 ${row.episode_number} 集 ${row.episode_title} · 镜头 ${row.position}`,
    prompt: row.video_prompt,
    media_object_id: row.media_object_id,
    poster_object_id: row.poster_object_id,
    duration_ms: row.duration_ms,
    episode_id: row.episode_id,
  }
}

export function cloneCanvas(canvas: CanvasDetail): CanvasDetail {
  return {
    ...canvas,
    viewport: { ...canvas.viewport },
    groups: (canvas.groups ?? []).map((group) => ({ ...group })),
    nodes: canvas.nodes.map((node) => ({
      ...node,
      settings: { ...node.settings },
      current_result: node.current_result ? { ...node.current_result, params: { ...node.current_result.params } } : null,
      latest_result: node.latest_result ? { ...node.latest_result, params: { ...node.latest_result.params } } : null,
      reference: node.reference ? { ...node.reference } : null,
    })),
    edges: canvas.edges.map((edge) => ({ ...edge })),
  }
}

function sameSettings(a: CanvasNodeSettings, b: CanvasNodeSettings): boolean {
  const norm = (s: CanvasNodeSettings) =>
    JSON.stringify(
      Object.entries(s)
        .filter(([, v]) => v !== undefined && v !== null)
        .sort(([k1], [k2]) => k1.localeCompare(k2)),
    )
  return norm(a) === norm(b)
}

/** 将单个操作乐观应用到本地画布副本。 */
export function applyOpLocally(
  canvas: CanvasDetail,
  op: CanvasOp,
  sources: CanvasSources | null = null,
): CanvasDetail {
  const now = new Date().toISOString()
  const existingGroups = canvas.groups ?? []
  switch (op.op) {
    case 'add_group': {
      if (existingGroups.some((g) => g.id === op.id)) return canvas
      const group: CanvasGroup = {
        id: op.id,
        canvas_id: canvas.id,
        title: op.title?.trim() || '新建分组',
        color: op.color ?? 'default',
        x: op.x,
        y: op.y,
        width: op.width,
        height: op.height,
        created_at: now,
        updated_at: now,
      }
      return { ...canvas, groups: [...existingGroups, group] }
    }
    case 'update_group': {
      let changed = false
      const groups = existingGroups.map((group) => {
        if (group.id !== op.id) return group
        changed = true
        return {
          ...group,
          title: op.title !== undefined ? op.title : group.title,
          color: op.color !== undefined ? op.color : group.color,
          x: op.x !== undefined ? op.x : group.x,
          y: op.y !== undefined ? op.y : group.y,
          width: op.width !== undefined ? op.width : group.width,
          height: op.height !== undefined ? op.height : group.height,
          updated_at: now,
        }
      })
      return changed ? { ...canvas, groups } : canvas
    }
    case 'delete_group': {
      const groups = existingGroups.filter((g) => g.id !== op.id)
      const nodes = canvas.nodes.map((node) => (node.group_id === op.id ? { ...node, group_id: null } : node))
      return { ...canvas, groups, nodes }
    }
    case 'add_node': {
      if (canvas.nodes.some((n) => n.id === op.id)) return canvas
      const refType = op.ref_type ?? null
      const refId = op.ref_id ?? null
      const node: CanvasNode = {
        id: op.id,
        canvas_id: canvas.id,
        group_id: op.group_id ?? null,
        type: op.type,
        x: op.x,
        y: op.y,
        width: op.width ?? null,
        height: op.height ?? null,
        ref_type: refType,
        ref_id: refId,
        text: refType ? '' : (op.text ?? ''),
        settings: refType ? {} : { ...(op.settings ?? {}) },
        current_result_id: null,
        current_result: null,
        latest_result: null,
        result_count: 0,
        reference: refType && refId ? buildRefPreview(sources, refType, refId) : null,
        created_at: now,
        updated_at: now,
      }
      return { ...canvas, nodes: [...canvas.nodes, node] }
    }
    case 'update_node': {
      let changed = false
      const nodes = canvas.nodes.map((node) => {
        if (node.id !== op.id) return node
        changed = true
        return {
          ...node,
          x: op.x !== undefined ? op.x : node.x,
          y: op.y !== undefined ? op.y : node.y,
          width: op.width !== undefined ? op.width : node.width,
          height: op.height !== undefined ? op.height : node.height,
          group_id: op.group_id !== undefined ? op.group_id : node.group_id,
          text: op.text !== undefined && node.ref_type == null ? op.text : node.text,
          settings: op.settings !== undefined && node.ref_type == null ? { ...op.settings } : node.settings,
          updated_at: now,
        }
      })
      return changed ? { ...canvas, nodes } : canvas
    }
    case 'delete_node': {
      const nodes = canvas.nodes.filter((n) => n.id !== op.id)
      const edges = canvas.edges.filter((e) => e.source_id !== op.id && e.target_id !== op.id)
      return { ...canvas, nodes, edges }
    }
    case 'add_edge': {
      if (canvas.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
        return canvas
      }
      return {
        ...canvas,
        edges: [...canvas.edges, { source_id: op.source_id, target_id: op.target_id }],
      }
    }
    case 'delete_edge': {
      return {
        ...canvas,
        edges: canvas.edges.filter((e) => !(e.source_id === op.source_id && e.target_id === op.target_id)),
      }
    }
    case 'set_viewport': {
      return {
        ...canvas,
        viewport: { x: op.x, y: op.y, zoom: op.zoom },
      }
    }
    case 'set_current_result': {
      const nodes = canvas.nodes.map((node) => {
        if (node.id !== op.node_id) return node
        const current =
          op.result_id === null
            ? null
            : node.current_result?.id === op.result_id
              ? node.current_result
              : node.latest_result?.id === op.result_id
                ? node.latest_result
                : node.current_result
        return { ...node, current_result_id: op.result_id, current_result: current }
      })
      return { ...canvas, nodes }
    }
  }
}

export function applyOpsLocally(
  canvas: CanvasDetail,
  ops: readonly CanvasOp[],
  sources: CanvasSources | null = null,
): CanvasDetail {
  let cur = canvas
  for (const op of ops) cur = applyOpLocally(cur, op, sources)
  return cur
}

/**
 * 把新操作合并进待提交队列：
 * - 连续移动 / 编辑同一节点只保留最终值（若节点是本批次新建的，直接合入 add_node）；
 * - 连续 set_viewport 只保留最后一次；
 * - 新建后未提交就删除的节点直接抵消；
 * - 同一条边的加与删互相抵消。
 */
export function coalesceOps(existing: readonly CanvasOp[], incoming: CanvasOp): CanvasOp[] {
  const next = existing.map((item) => ({ ...item }))

  if (incoming.op === 'set_viewport') {
    const filtered: CanvasOp[] = next.filter((item) => item.op !== 'set_viewport')
    filtered.push({ ...incoming })
    return filtered
  }

  if (incoming.op === 'update_group') {
    const addIdx = next.findIndex((item) => item.op === 'add_group' && item.id === incoming.id)
    if (addIdx >= 0) {
      const target = next[addIdx] as Extract<CanvasOp, { op: 'add_group' }>
      next[addIdx] = {
        ...target,
        ...(incoming.title !== undefined ? { title: incoming.title } : {}),
        ...(incoming.color !== undefined ? { color: incoming.color } : {}),
        x: incoming.x !== undefined ? incoming.x : target.x,
        y: incoming.y !== undefined ? incoming.y : target.y,
        width: incoming.width !== undefined ? incoming.width : target.width,
        height: incoming.height !== undefined ? incoming.height : target.height,
      }
      return next
    }
    const updIdx = next.findIndex((item) => item.op === 'update_group' && item.id === incoming.id)
    if (updIdx >= 0) {
      const prev = next[updIdx] as Extract<CanvasOp, { op: 'update_group' }>
      next[updIdx] = {
        ...prev,
        ...(incoming.title !== undefined ? { title: incoming.title } : {}),
        ...(incoming.color !== undefined ? { color: incoming.color } : {}),
        ...(incoming.x !== undefined ? { x: incoming.x } : {}),
        ...(incoming.y !== undefined ? { y: incoming.y } : {}),
        ...(incoming.width !== undefined ? { width: incoming.width } : {}),
        ...(incoming.height !== undefined ? { height: incoming.height } : {}),
      }
      return next
    }
    next.push({ ...incoming })
    return next
  }

  if (incoming.op === 'delete_group') {
    const addedLocally = next.some((item) => item.op === 'add_group' && item.id === incoming.id)
    const stripped: CanvasOp[] = []
    for (const item of next) {
      if ((item.op === 'add_group' || item.op === 'update_group') && item.id === incoming.id) continue
      if (item.op === 'add_node' && item.group_id === incoming.id) {
        stripped.push({ ...item, group_id: null })
        continue
      }
      if (item.op === 'update_node' && item.group_id === incoming.id) {
        const rest = { ...item }
        delete rest.group_id
        if (Object.keys(rest).length > 2) stripped.push(rest)
        continue
      }
      stripped.push(item)
    }
    if (!addedLocally) stripped.push({ ...incoming })
    return stripped
  }

  if (incoming.op === 'update_node') {
    const addIdx = next.findIndex((item) => item.op === 'add_node' && item.id === incoming.id)
    if (addIdx >= 0) {
      const target = next[addIdx] as Extract<CanvasOp, { op: 'add_node' }>
      next[addIdx] = {
        ...target,
        x: incoming.x !== undefined ? incoming.x : target.x,
        y: incoming.y !== undefined ? incoming.y : target.y,
        width: incoming.width !== undefined ? incoming.width : target.width,
        height: incoming.height !== undefined ? incoming.height : target.height,
        ...(incoming.group_id !== undefined ? { group_id: incoming.group_id } : {}),
        ...(target.ref_type == null && incoming.text !== undefined ? { text: incoming.text } : {}),
        ...(target.ref_type == null && incoming.settings !== undefined
          ? { settings: { ...incoming.settings } }
          : {}),
      }
      return next
    }
    const updIdx = next.findIndex((item) => item.op === 'update_node' && item.id === incoming.id)
    if (updIdx >= 0) {
      const prev = next[updIdx] as Extract<CanvasOp, { op: 'update_node' }>
      next[updIdx] = {
        ...prev,
        ...(incoming.x !== undefined ? { x: incoming.x } : {}),
        ...(incoming.y !== undefined ? { y: incoming.y } : {}),
        ...(incoming.width !== undefined ? { width: incoming.width } : {}),
        ...(incoming.height !== undefined ? { height: incoming.height } : {}),
        ...(incoming.group_id !== undefined ? { group_id: incoming.group_id } : {}),
        ...(incoming.text !== undefined ? { text: incoming.text } : {}),
        ...(incoming.settings !== undefined ? { settings: { ...incoming.settings } } : {}),
      }
      return next
    }
    next.push({ ...incoming })
    return next
  }

  if (incoming.op === 'delete_node') {
    const addedLocally = next.some((item) => item.op === 'add_node' && item.id === incoming.id)
    const stripped = next.filter((item) => {
      if ((item.op === 'add_node' || item.op === 'update_node') && item.id === incoming.id) return false
      if (item.op === 'set_current_result' && item.node_id === incoming.id) return false
      if (
        (item.op === 'add_edge' || item.op === 'delete_edge') &&
        (item.source_id === incoming.id || item.target_id === incoming.id)
      ) {
        return false
      }
      return true
    })
    if (!addedLocally) stripped.push({ ...incoming })
    return stripped
  }

  if (incoming.op === 'add_edge') {
    const delIdx = next.findIndex(
      (item) =>
        item.op === 'delete_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (delIdx >= 0) {
      next.splice(delIdx, 1)
      return next
    }
    const dup = next.some(
      (item) =>
        item.op === 'add_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (!dup) next.push({ ...incoming })
    return next
  }

  if (incoming.op === 'delete_edge') {
    const addIdx = next.findIndex(
      (item) =>
        item.op === 'add_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (addIdx >= 0) {
      next.splice(addIdx, 1)
      return next
    }
    const dup = next.some(
      (item) =>
        item.op === 'delete_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (!dup) next.push({ ...incoming })
    return next
  }

  if (incoming.op === 'set_current_result') {
    const filtered = next.filter(
      (item) => !(item.op === 'set_current_result' && item.node_id === incoming.node_id),
    )
    filtered.push({ ...incoming })
    return filtered
  }

  next.push({ ...incoming })
  return next
}

export function coalesceOpList(existing: readonly CanvasOp[], incomingList: readonly CanvasOp[]): CanvasOp[] {
  let acc = [...existing]
  for (const op of incomingList) acc = coalesceOps(acc, op)
  return acc
}

/**
 * 409 冲突重放（纯函数）：
 * - 在服务端最新状态上逐条验证 pendingOps；
 * - 仍有效且无内容冲突的操作进入 validOps 并应用到 replayedCanvas；
 * - 失效的操作（目标节点已被删、连线成环等）挑出到 droppedOps；
 * - 若提供了 baseCanvas，且同一节点的文本/参数在服务端也被改动过，挑出到 conflicts 交给用户决定。
 */
export function replayOpsOnServer(
  serverCanvas: CanvasDetail,
  pendingOps: readonly CanvasOp[],
  baseCanvas: CanvasDetail | null = null,
  sources: CanvasSources | null = null,
): CanvasReplayResult {
  let working = cloneCanvas(serverCanvas)
  const validOps: CanvasOp[] = []
  const droppedOps: CanvasOpIssue[] = []
  const conflicts: CanvasOpIssue[] = []
  let redundantCount = 0

  const baseNodes = new Map<string, CanvasNode>()
  if (baseCanvas) {
    for (const n of baseCanvas.nodes) baseNodes.set(n.id, n)
  }

  for (const op of pendingOps) {
    switch (op.op) {
      case 'add_group': {
        if ((working.groups ?? []).some((g) => g.id === op.id)) {
          droppedOps.push({ op, reason: '画布上已存在同 ID 分组', kind: 'dropped' })
          continue
        }
        if ((working.groups ?? []).length >= MAX_GROUPS_PER_CANVAS) {
          droppedOps.push({ op, reason: `画布分组数已达上限（${MAX_GROUPS_PER_CANVAS}）`, kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'update_group': {
        const cur = (working.groups ?? []).find((g) => g.id === op.id)
        if (!cur) {
          droppedOps.push({ op, reason: '目标分组已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'delete_group': {
        if (!(working.groups ?? []).some((g) => g.id === op.id)) {
          redundantCount += 1
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'add_node': {
        if (working.nodes.some((n) => n.id === op.id)) {
          droppedOps.push({ op, reason: '画布上已存在同 ID 节点', kind: 'dropped' })
          continue
        }
        if (working.nodes.length >= MAX_NODES_PER_CANVAS) {
          droppedOps.push({ op, reason: `画布节点数已达上限（${MAX_NODES_PER_CANVAS}）`, kind: 'dropped' })
          continue
        }
        const safeOp: CanvasOp =
          op.group_id && !(working.groups ?? []).some((g) => g.id === op.group_id)
            ? { ...op, group_id: null }
            : op
        working = applyOpLocally(working, safeOp, sources)
        validOps.push(safeOp)
        break
      }
      case 'update_node': {
        const cur = working.nodes.find((n) => n.id === op.id)
        if (!cur) {
          droppedOps.push({ op, reason: '目标节点已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        if (cur.ref_type != null && (op.text !== undefined || op.settings !== undefined)) {
          droppedOps.push({ op, reason: '引用节点只读，无法修改文本或参数', kind: 'dropped' })
          continue
        }
        if (op.group_id && !(working.groups ?? []).some((g) => g.id === op.group_id)) {
          droppedOps.push({ op, reason: '目标分组已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        const base = baseNodes.get(op.id)
        const textConflict =
          op.text !== undefined && base !== undefined && base.text !== cur.text && op.text !== cur.text
        const settingsConflict =
          op.settings !== undefined &&
          base !== undefined &&
          !sameSettings(base.settings, cur.settings) &&
          !sameSettings(op.settings, cur.settings)
        if (textConflict || settingsConflict) {
          const reasons: string[] = []
          if (textConflict) reasons.push('节点文本已被另一窗口修改')
          if (settingsConflict) reasons.push('节点生成参数已被另一窗口修改')
          conflicts.push({ op, reason: reasons.join('，'), kind: 'conflict' })
          // 如果此 op 还同时包含位移，把位移剥离保留，避免用户白拖
          if (op.x !== undefined || op.y !== undefined || op.width !== undefined || op.height !== undefined) {
            const geomOp: CanvasOp = {
              op: 'update_node',
              id: op.id,
              ...(op.x !== undefined ? { x: op.x } : {}),
              ...(op.y !== undefined ? { y: op.y } : {}),
              ...(op.width !== undefined ? { width: op.width } : {}),
              ...(op.height !== undefined ? { height: op.height } : {}),
            }
            working = applyOpLocally(working, geomOp, sources)
            validOps.push(geomOp)
          }
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'delete_node': {
        const exists = working.nodes.some((n) => n.id === op.id)
        if (!exists) {
          redundantCount += 1
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'add_edge': {
        if (working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
          redundantCount += 1
          continue
        }
        const check = validateConnection(working.nodes, working.edges, op.source_id, op.target_id)
        if (!check.ok) {
          droppedOps.push({ op, reason: check.reason, kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'delete_edge': {
        if (!working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
          redundantCount += 1
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'set_viewport': {
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'set_current_result': {
        const cur = working.nodes.find((n) => n.id === op.node_id)
        if (!cur) {
          droppedOps.push({ op, reason: '目标节点已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        if (cur.ref_type != null) {
          droppedOps.push({ op, reason: '引用节点不能切换历史结果', kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
    }
  }

  return {
    replayedCanvas: working,
    validOps,
    droppedOps,
    conflicts,
    redundantCount,
    canAutoReplay: droppedOps.length === 0 && conflicts.length === 0,
  }
}

/** 计算把 serverCanvas 强制覆盖为 localCanvas 所需的合法操作批次（用于冲突兜底「保留我的版本并覆盖」）。 */
export function buildForceOverwriteOps(serverCanvas: CanvasDetail, localCanvas: CanvasDetail): CanvasOp[] {
  const ops: CanvasOp[] = []
  const serverGroups = new Map((serverCanvas.groups ?? []).map((g) => [g.id, g]))
  const localGroups = new Map((localCanvas.groups ?? []).map((g) => [g.id, g]))
  const serverNodes = new Map(serverCanvas.nodes.map((n) => [n.id, n]))
  const localNodes = new Map(localCanvas.nodes.map((n) => [n.id, n]))

  const deletedNodeIds = new Set<string>()
  for (const sNode of serverCanvas.nodes) {
    if (!localNodes.has(sNode.id)) deletedNodeIds.add(sNode.id)
  }

  const localEdgeKeys = new Set(localCanvas.edges.map((e) => edgeKey(e.source_id, e.target_id)))
  const serverEdgeKeys = new Set(serverCanvas.edges.map((e) => edgeKey(e.source_id, e.target_id)))

  // 1. 先删不需要的旧边（端点会被删的边由 delete_node 级联清理，避免冗余）
  for (const sEdge of serverCanvas.edges) {
    if (deletedNodeIds.has(sEdge.source_id) || deletedNodeIds.has(sEdge.target_id)) continue
    if (!localEdgeKeys.has(edgeKey(sEdge.source_id, sEdge.target_id))) {
      ops.push({ op: 'delete_edge', source_id: sEdge.source_id, target_id: sEdge.target_id })
    }
  }

  // 2. 删除本地不存在的服务端节点与分组
  for (const id of deletedNodeIds) {
    ops.push({ op: 'delete_node', id })
  }
  for (const sGroup of serverCanvas.groups ?? []) {
    if (!localGroups.has(sGroup.id)) {
      ops.push({ op: 'delete_group', id: sGroup.id })
    }
  }

  // 3. 新增与更新分组（先于节点创建，确保节点 group_id 有效）
  for (const lGroup of localCanvas.groups ?? []) {
    const sGroup = serverGroups.get(lGroup.id)
    if (!sGroup) {
      ops.push({
        op: 'add_group',
        id: lGroup.id,
        title: lGroup.title,
        color: lGroup.color,
        x: lGroup.x,
        y: lGroup.y,
        width: lGroup.width,
        height: lGroup.height,
      })
      continue
    }
    const patch: Extract<CanvasOp, { op: 'update_group' }> = { op: 'update_group', id: lGroup.id }
    let dirty = false
    if (lGroup.title !== sGroup.title) { patch.title = lGroup.title; dirty = true }
    if (lGroup.color !== sGroup.color) { patch.color = lGroup.color; dirty = true }
    if (lGroup.x !== sGroup.x) { patch.x = lGroup.x; dirty = true }
    if (lGroup.y !== sGroup.y) { patch.y = lGroup.y; dirty = true }
    if (lGroup.width !== sGroup.width) { patch.width = lGroup.width; dirty = true }
    if (lGroup.height !== sGroup.height) { patch.height = lGroup.height; dirty = true }
    if (dirty) ops.push(patch)
  }

  // 4. 新增本地存在但服务端没有的节点
  for (const lNode of localCanvas.nodes) {
    if (serverNodes.has(lNode.id)) continue
    ops.push({
      op: 'add_node',
      id: lNode.id,
      type: lNode.type,
      x: lNode.x,
      y: lNode.y,
      ...(lNode.width != null ? { width: lNode.width } : {}),
      ...(lNode.height != null ? { height: lNode.height } : {}),
      ...(lNode.group_id != null ? { group_id: lNode.group_id } : {}),
      ...(lNode.ref_type != null && lNode.ref_id != null
        ? { ref_type: lNode.ref_type, ref_id: lNode.ref_id }
        : { text: lNode.text, settings: { ...lNode.settings } }),
    })
  }

  // 5. 更新两边都存在的节点差异
  for (const lNode of localCanvas.nodes) {
    const sNode = serverNodes.get(lNode.id)
    if (!sNode) continue
    const patch: Extract<CanvasOp, { op: 'update_node' }> = { op: 'update_node', id: lNode.id }
    let dirty = false
    if (lNode.x !== sNode.x) {
      patch.x = lNode.x
      dirty = true
    }
    if (lNode.y !== sNode.y) {
      patch.y = lNode.y
      dirty = true
    }
    if (lNode.width !== sNode.width) {
      patch.width = lNode.width
      dirty = true
    }
    if (lNode.height !== sNode.height) {
      patch.height = lNode.height
      dirty = true
    }
    if ((lNode.group_id ?? null) !== (sNode.group_id ?? null)) {
      patch.group_id = lNode.group_id ?? null
      dirty = true
    }
    if (lNode.ref_type == null && sNode.ref_type == null) {
      if (lNode.text !== sNode.text) {
        patch.text = lNode.text
        dirty = true
      }
      if (!sameSettings(lNode.settings, sNode.settings)) {
        patch.settings = { ...lNode.settings }
        dirty = true
      }
    }
    if (dirty) ops.push(patch)
    if (lNode.ref_type == null && lNode.current_result_id !== sNode.current_result_id) {
      ops.push({ op: 'set_current_result', node_id: lNode.id, result_id: lNode.current_result_id })
    }
  }

  // 5. 补加本地有但服务端没有的边
  for (const lEdge of localCanvas.edges) {
    if (!serverEdgeKeys.has(edgeKey(lEdge.source_id, lEdge.target_id))) {
      ops.push({ op: 'add_edge', source_id: lEdge.source_id, target_id: lEdge.target_id })
    }
  }

  // 6. 视角
  const sv = serverCanvas.viewport
  const lv = localCanvas.viewport
  if (sv.x !== lv.x || sv.y !== lv.y || sv.zoom !== lv.zoom) {
    ops.push({ op: 'set_viewport', x: lv.x, y: lv.y, zoom: lv.zoom })
  }

  return ops
}

export function createNodeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase()
  }
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${((Math.floor(Math.random() * 4) + 8).toString(16))}${hex(3)}-${hex(12)}`
}

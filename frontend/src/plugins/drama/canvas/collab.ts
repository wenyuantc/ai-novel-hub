/**
 * 短剧无限画布 WebSocket 实时协同客户端（框架无关，纯 TypeScript，可直接 Node Vitest 单测）：
 * - 统一经 buildUrl 构造同源 ws/wss 端点，禁止硬编码 /api/v1；
 * - 瞬态光标与拖拽预览采用 50ms leading+trailing 节流，离开/清空立即发送；
 * - 提示性节点软锁即时去重上报，并在断线重连后自动续报；
 * - 只读查看者（canEdit=false）客户端侧直接拦截上行状态帧，仅保留心跳与下行接收；
 * - 遇到 4401 / 4403 / 4404 / 1008 终止重连并按语义通知上层刷新权限或登出。
 */

import { buildUrl } from '../../../api/client'
import type {
  CanvasChangedEvent,
  CanvasCollabConnectionStatus,
  CanvasCollabMember,
  CanvasCollabRole,
  CanvasDragPreviewItem,
  CanvasOpsCommittedEvent,
  CanvasRemoteCursor,
  CanvasRemoteDragPreview,
  CanvasSoftLockItem,
} from './types'

export const WS_READY_OPEN = 1
export const EPHEMERAL_THROTTLE_MS = 50
export const PING_INTERVAL_MS = 15_000
export const SWEEP_INTERVAL_MS = 1000
export const DRAG_PREVIEW_TTL_MS = 3500
export const CURSOR_TTL_MS = 30_000
export const RECONNECT_BACKOFF_MS = [500, 1000, 2000, 4000, 5000] as const

const TERMINAL_CLOSE_CODES = new Set([1008, 4401, 4403, 4404])

export interface MinimalWebSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number; reason?: string }) => void) | null
  onerror: (() => void) | null
}

export interface CanvasCollabSnapshot {
  scopeKey: string
  status: CanvasCollabConnectionStatus
  connectionId: string | null
  clientId: string
  role: CanvasCollabRole | null
  canEdit: boolean
  colorIndex: number | null
  members: CanvasCollabMember[]
  locks: Record<string, CanvasSoftLockItem[]>
  cursors: CanvasRemoteCursor[]
  dragPreviews: CanvasRemoteDragPreview[]
}

export function emptyCollabSnapshot(scopeKey: string, clientId: string): CanvasCollabSnapshot {
  return {
    scopeKey,
    status: 'idle',
    connectionId: null,
    clientId,
    role: null,
    canEdit: false,
    colorIndex: null,
    members: [],
    locks: {},
    cursors: [],
    dragPreviews: [],
  }
}

export interface CanvasCollabClientOptions {
  scopeKey: string
  canvasId: number
  clientId: string
  enabled: boolean
  isCurrent: () => boolean
  onChange: (snapshot: CanvasCollabSnapshot) => void
  onWelcome?: (revision: number) => void
  onOpsCommitted?: (event: CanvasOpsCommittedEvent) => void
  onCanvasChanged?: (event: CanvasChangedEvent) => void
  onRoleDowngraded?: () => void
  onPluginDisabled?: () => void
  onAccessRevoked?: () => void
  onUnauthorized?: () => void
  createSocket?: (url: string) => MinimalWebSocket
  resolveWsUrl?: (httpPath: string) => string
  now?: () => number
}

function defaultResolveWsUrl(httpPath: string): string {
  const loc = (globalThis as { location?: { protocol?: string; host?: string } }).location
  if (loc?.host) {
    const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${scheme}//${loc.host}${httpPath}`
  }
  return `ws://localhost${httpPath}`
}

function defaultCreateSocket(url: string): MinimalWebSocket {
  return new WebSocket(url) as unknown as MinimalWebSocket
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeMembers(raw: unknown): CanvasCollabMember[] {
  if (!Array.isArray(raw)) return []
  const result: CanvasCollabMember[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.user_id !== 'number' || typeof item.username !== 'string') continue
    const role = item.role === 'owner' || item.role === 'editor' || item.role === 'viewer' ? item.role : 'viewer'
    result.push({
      user_id: item.user_id,
      username: item.username,
      role,
      can_edit: Boolean(item.can_edit),
      color_index: typeof item.color_index === 'number' ? item.color_index : 0,
      focus_node_id: typeof item.focus_node_id === 'string' ? item.focus_node_id : null,
      connection_count: typeof item.connection_count === 'number' ? item.connection_count : 1,
    })
  }
  return result
}

function normalizeLocks(raw: unknown): Record<string, CanvasSoftLockItem[]> {
  if (!isRecord(raw)) return {}
  const out: Record<string, CanvasSoftLockItem[]> = {}
  for (const [nodeId, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue
    const items: CanvasSoftLockItem[] = []
    for (const item of list) {
      if (!isRecord(item)) continue
      if (
        typeof item.connection_id !== 'string' ||
        typeof item.user_id !== 'number' ||
        typeof item.username !== 'string'
      ) {
        continue
      }
      items.push({
        connection_id: item.connection_id,
        user_id: item.user_id,
        username: item.username,
        color_index: typeof item.color_index === 'number' ? item.color_index : 0,
        field: typeof item.field === 'string' ? item.field : null,
      })
    }
    if (items.length > 0) out[nodeId] = items
  }
  return out
}

function normalizeDragItems(raw: unknown): CanvasDragPreviewItem[] {
  if (!Array.isArray(raw)) return []
  const items: CanvasDragPreviewItem[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.id !== 'string' || typeof item.x !== 'number' || typeof item.y !== 'number') continue
    const next: CanvasDragPreviewItem = { id: item.id, x: item.x, y: item.y }
    if (typeof item.width === 'number') next.width = item.width
    if (typeof item.height === 'number') next.height = item.height
    items.push(next)
  }
  return items
}

export class CanvasCollabClient {
  private readonly opts: CanvasCollabClientOptions
  private readonly createSocket: (url: string) => MinimalWebSocket
  private readonly resolveWsUrl: (httpPath: string) => string
  private readonly now: () => number

  private socket: MinimalWebSocket | null = null
  private stopped = true
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private downgradedNotified = false

  private status: CanvasCollabConnectionStatus = 'idle'
  private connectionId: string | null = null
  private role: CanvasCollabRole | null = null
  private canEdit = false
  private colorIndex: number | null = null
  private members: CanvasCollabMember[] = []
  private locks: Record<string, CanvasSoftLockItem[]> = {}
  private readonly cursorMap = new Map<string, CanvasRemoteCursor>()
  private readonly dragPreviewMap = new Map<string, CanvasRemoteDragPreview>()

  // 上行节流与焦点记忆
  private lastCursorSentAt = 0
  private cursorTimer: ReturnType<typeof setTimeout> | null = null
  private queuedCursor: { x: number; y: number } | null = null

  private lastDragSentAt = 0
  private dragTimer: ReturnType<typeof setTimeout> | null = null
  private queuedDrag: { nodes: CanvasDragPreviewItem[]; groups: CanvasDragPreviewItem[] } | null = null

  private desiredFocus: { nodeId: string | null; field: string | null } = { nodeId: null, field: null }
  private sentFocus: { nodeId: string | null; field: string | null } = { nodeId: null, field: null }

  constructor(options: CanvasCollabClientOptions) {
    this.opts = { ...options }
    this.createSocket = options.createSocket ?? defaultCreateSocket
    this.resolveWsUrl = options.resolveWsUrl ?? defaultResolveWsUrl
    this.now = options.now ?? (() => Date.now())
  }

  setCallbacks(
    callbacks: Pick<
      CanvasCollabClientOptions,
      | 'onWelcome'
      | 'onOpsCommitted'
      | 'onCanvasChanged'
      | 'onRoleDowngraded'
      | 'onPluginDisabled'
      | 'onAccessRevoked'
      | 'onUnauthorized'
    >,
  ): void {
    Object.assign(this.opts, callbacks)
  }

  getSnapshot(): CanvasCollabSnapshot {
    return {
      scopeKey: this.opts.scopeKey,
      status: this.status,
      connectionId: this.connectionId,
      clientId: this.opts.clientId,
      role: this.role,
      canEdit: this.canEdit,
      colorIndex: this.colorIndex,
      members: this.members,
      locks: this.locks,
      cursors: [...this.cursorMap.values()],
      dragPreviews: [...this.dragPreviewMap.values()],
    }
  }

  private emit(): void {
    this.opts.onChange(this.getSnapshot())
  }

  start(): void {
    if (!this.opts.enabled || !this.opts.isCurrent()) {
      this.status = 'idle'
      this.emit()
      return
    }
    this.stopped = false
    this.downgradedNotified = false
    this.reconnectAttempt = 0
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearAllTimers()
    const sock = this.socket
    this.socket = null
    if (sock) {
      sock.onopen = null
      sock.onmessage = null
      sock.onclose = null
      sock.onerror = null
      try {
        sock.close(1000, 'client_stop')
      } catch {
        // 忽略重复关闭异常
      }
    }
    this.status = 'idle'
    this.connectionId = null
    this.members = []
    this.locks = {}
    this.cursorMap.clear()
    this.dragPreviewMap.clear()
    this.sentFocus = { nodeId: null, field: null }
  }

  private clearAllTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.cursorTimer !== null) {
      clearTimeout(this.cursorTimer)
      this.cursorTimer = null
    }
    if (this.dragTimer !== null) {
      clearTimeout(this.dragTimer)
      this.dragTimer = null
    }
    this.queuedCursor = null
    this.queuedDrag = null
  }

  private clearConnectionTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.cursorTimer !== null) {
      clearTimeout(this.cursorTimer)
      this.cursorTimer = null
    }
    if (this.dragTimer !== null) {
      clearTimeout(this.dragTimer)
      this.dragTimer = null
    }
    this.queuedCursor = null
    this.queuedDrag = null
  }

  private connect(): void {
    if (this.stopped || !this.opts.enabled || !this.opts.isCurrent()) return
    this.clearConnectionTimers()
    this.status = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting'
    this.emit()

    const path = buildUrl(`/plugins/drama/canvases/${this.opts.canvasId}/ws`, {
      client_id: this.opts.clientId,
    })
    const url = this.resolveWsUrl(path)
    let sock: MinimalWebSocket
    try {
      sock = this.createSocket(url)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.socket = sock

    sock.onopen = () => {
      if (this.stopped || this.socket !== sock || !this.opts.isCurrent()) {
        sock.close(1000, 'stale')
        return
      }
      this.startHeartbeatAndSweep()
    }

    sock.onmessage = (ev) => {
      if (this.stopped || this.socket !== sock || !this.opts.isCurrent()) return
      if (typeof ev.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(ev.data)
      } catch {
        return
      }
      if (!isRecord(parsed) || typeof parsed.type !== 'string') return
      this.handleMessage(parsed)
    }

    sock.onerror = () => {
      // 交由 onclose 统一调度重连或终态处理
    }

    sock.onclose = (ev) => {
      if (this.socket !== sock) return
      this.socket = null
      this.clearConnectionTimers()
      this.sentFocus = { nodeId: null, field: null }
      if (this.stopped) return
      this.handleClose(ev.code, ev.reason ?? '')
    }
  }

  private startHeartbeatAndSweep(): void {
    if (this.pingTimer === null) {
      this.pingTimer = setInterval(() => {
        if (!this.stopped && this.opts.isCurrent()) {
          this.sendRaw({ type: 'ping' })
        }
      }, PING_INTERVAL_MS)
    }
    if (this.sweepTimer === null) {
      this.sweepTimer = setInterval(() => {
        this.sweepExpiredEphemeral()
      }, SWEEP_INTERVAL_MS)
    }
  }

  private sweepExpiredEphemeral(): void {
    const ts = this.now()
    let changed = false
    for (const [cid, item] of this.dragPreviewMap) {
      if (ts - item.updated_at > DRAG_PREVIEW_TTL_MS) {
        this.dragPreviewMap.delete(cid)
        changed = true
      }
    }
    for (const [cid, item] of this.cursorMap) {
      if (ts - item.updated_at > CURSOR_TTL_MS) {
        this.cursorMap.delete(cid)
        changed = true
      }
    }
    if (changed) this.emit()
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = msg.type
    if (type === 'pong') return

    if (type === 'welcome') {
      this.reconnectAttempt = 0
      this.status = 'connected'
      this.connectionId = typeof msg.connection_id === 'string' ? msg.connection_id : null
      this.role = msg.role === 'owner' || msg.role === 'editor' || msg.role === 'viewer' ? msg.role : 'viewer'
      this.canEdit = Boolean(msg.can_edit)
      this.colorIndex = typeof msg.color_index === 'number' ? msg.color_index : null
      this.members = normalizeMembers(msg.members)
      this.locks = normalizeLocks(msg.locks)
      this.cursorMap.clear()
      this.dragPreviewMap.clear()
      this.sentFocus = { nodeId: null, field: null }
      this.emit()
      if (this.canEdit && this.desiredFocus.nodeId !== null) {
        this.flushNodeFocus()
      }
      if (typeof msg.revision === 'number') {
        this.opts.onWelcome?.(msg.revision)
      }
      return
    }

    if (type === 'presence_sync') {
      this.members = normalizeMembers(msg.members)
      this.locks = normalizeLocks(msg.locks)
      const editableUsers = new Set(this.members.filter((m) => m.can_edit).map((m) => m.user_id))
      for (const [cid, cursor] of this.cursorMap) {
        if (!editableUsers.has(cursor.user_id)) this.cursorMap.delete(cid)
      }
      for (const [cid, preview] of this.dragPreviewMap) {
        if (!editableUsers.has(preview.user_id)) this.dragPreviewMap.delete(cid)
      }
      this.emit()
      return
    }

    if (type === 'cursor_moved') {
      const cid = typeof msg.connection_id === 'string' ? msg.connection_id : null
      if (!cid || cid === this.connectionId) return
      const x = msg.x
      const y = msg.y
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
        if (this.cursorMap.delete(cid)) this.emit()
        return
      }
      this.cursorMap.set(cid, {
        connection_id: cid,
        user_id: typeof msg.user_id === 'number' ? msg.user_id : 0,
        username: typeof msg.username === 'string' ? msg.username : '协作者',
        color_index: typeof msg.color_index === 'number' ? msg.color_index : 0,
        x,
        y,
        updated_at: this.now(),
      })
      this.emit()
      return
    }

    if (type === 'drag_preview') {
      const cid = typeof msg.connection_id === 'string' ? msg.connection_id : null
      if (!cid || cid === this.connectionId) return
      const nodes = normalizeDragItems(msg.nodes)
      const groups = normalizeDragItems(msg.groups)
      if (nodes.length === 0 && groups.length === 0) {
        if (this.dragPreviewMap.delete(cid)) this.emit()
        return
      }
      this.dragPreviewMap.set(cid, {
        connection_id: cid,
        user_id: typeof msg.user_id === 'number' ? msg.user_id : 0,
        username: typeof msg.username === 'string' ? msg.username : '协作者',
        color_index: typeof msg.color_index === 'number' ? msg.color_index : 0,
        nodes,
        groups,
        updated_at: this.now(),
      })
      this.emit()
      return
    }

    if (type === 'ops_committed') {
      if (
        typeof msg.canvas_id === 'number' &&
        typeof msg.from_revision === 'number' &&
        typeof msg.revision === 'number' &&
        Array.isArray(msg.ops)
      ) {
        // 清理已落库节点的远端拖拽预览，避免视觉回弹
        const touchedIds = new Set<string>()
        for (const op of msg.ops) {
          if (isRecord(op) && typeof op.id === 'string') touchedIds.add(op.id)
        }
        if (touchedIds.size > 0 && this.pruneDragPreviews(touchedIds)) {
          this.emit()
        }
        this.opts.onOpsCommitted?.(msg as unknown as CanvasOpsCommittedEvent)
      }
      return
    }

    if (type === 'canvas_changed') {
      if (typeof msg.canvas_id === 'number' && typeof msg.reason === 'string') {
        this.opts.onCanvasChanged?.(msg as unknown as CanvasChangedEvent)
      }
      return
    }

    if (type === 'permission_changed') {
      if (msg.reason === 'role_downgraded') {
        this.role = 'viewer'
        this.canEdit = false
        this.desiredFocus = { nodeId: null, field: null }
        this.downgradedNotified = true
        this.emit()
        this.opts.onRoleDowngraded?.()
      }
    }
  }

  private pruneDragPreviews(touchedIds: ReadonlySet<string>): boolean {
    let changed = false
    for (const [cid, preview] of this.dragPreviewMap) {
      const nextNodes = preview.nodes.filter((item) => !touchedIds.has(item.id))
      const nextGroups = preview.groups.filter((item) => !touchedIds.has(item.id))
      if (nextNodes.length !== preview.nodes.length || nextGroups.length !== preview.groups.length) {
        changed = true
        if (nextNodes.length === 0 && nextGroups.length === 0) {
          this.dragPreviewMap.delete(cid)
        } else {
          this.dragPreviewMap.set(cid, { ...preview, nodes: nextNodes, groups: nextGroups })
        }
      }
    }
    return changed
  }

  private handleClose(code: number, reason: string): void {
    this.connectionId = null
    this.cursorMap.clear()
    this.dragPreviewMap.clear()

    if (!this.opts.isCurrent()) {
      this.status = 'idle'
      this.members = []
      this.locks = {}
      this.emit()
      return
    }

    if (TERMINAL_CLOSE_CODES.has(code)) {
      this.status = 'offline'
      if (code === 4401) {
        this.members = []
        this.locks = {}
        this.emit()
        this.opts.onUnauthorized?.()
        return
      }
      if (code === 4403 && reason === 'role_downgraded') {
        this.role = 'viewer'
        this.canEdit = false
        this.emit()
        if (!this.downgradedNotified) {
          this.downgradedNotified = true
          this.opts.onRoleDowngraded?.()
        }
        return
      }
      if (code === 4403 && reason === 'plugin_disabled') {
        this.members = []
        this.locks = {}
        this.emit()
        this.opts.onPluginDisabled?.()
        return
      }
      if (code === 4404 || code === 4403) {
        this.members = []
        this.locks = {}
        this.emit()
        this.opts.onAccessRevoked?.()
        return
      }
      this.emit()
      return
    }

    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.opts.enabled || !this.opts.isCurrent()) return
    this.status = 'reconnecting'
    this.emit()
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)]
    this.reconnectAttempt += 1
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (this.stopped || !this.socket || this.socket.readyState !== WS_READY_OPEN) return false
    try {
      this.socket.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  sendCursor(x: number | null, y: number | null): void {
    if (this.stopped || !this.canEdit || this.status !== 'connected') return
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) {
      if (this.cursorTimer !== null) {
        clearTimeout(this.cursorTimer)
        this.cursorTimer = null
      }
      this.queuedCursor = null
      this.lastCursorSentAt = this.now()
      this.sendRaw({ type: 'cursor', x: null, y: null })
      return
    }
    const ts = this.now()
    const elapsed = ts - this.lastCursorSentAt
    if (elapsed >= EPHEMERAL_THROTTLE_MS && this.cursorTimer === null) {
      this.lastCursorSentAt = ts
      this.sendRaw({ type: 'cursor', x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 })
      return
    }
    this.queuedCursor = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }
    if (this.cursorTimer === null) {
      const wait = Math.max(1, EPHEMERAL_THROTTLE_MS - elapsed)
      this.cursorTimer = setTimeout(() => {
        this.cursorTimer = null
        const pending = this.queuedCursor
        this.queuedCursor = null
        if (pending && this.canEdit && this.status === 'connected') {
          this.lastCursorSentAt = this.now()
          this.sendRaw({ type: 'cursor', x: pending.x, y: pending.y })
        }
      }, wait)
    }
  }

  sendDragPreview(nodes: CanvasDragPreviewItem[], groups: CanvasDragPreviewItem[]): void {
    if (this.stopped || !this.canEdit || this.status !== 'connected') return
    if (nodes.length === 0 && groups.length === 0) {
      if (this.dragTimer !== null) {
        clearTimeout(this.dragTimer)
        this.dragTimer = null
      }
      this.queuedDrag = null
      this.lastDragSentAt = this.now()
      this.sendRaw({ type: 'drag_preview', nodes: [], groups: [] })
      return
    }
    const ts = this.now()
    const elapsed = ts - this.lastDragSentAt
    if (elapsed >= EPHEMERAL_THROTTLE_MS && this.dragTimer === null) {
      this.lastDragSentAt = ts
      this.sendRaw({ type: 'drag_preview', nodes, groups })
      return
    }
    this.queuedDrag = { nodes, groups }
    if (this.dragTimer === null) {
      const wait = Math.max(1, EPHEMERAL_THROTTLE_MS - elapsed)
      this.dragTimer = setTimeout(() => {
        this.dragTimer = null
        const pending = this.queuedDrag
        this.queuedDrag = null
        if (pending && this.canEdit && this.status === 'connected') {
          this.lastDragSentAt = this.now()
          this.sendRaw({ type: 'drag_preview', nodes: pending.nodes, groups: pending.groups })
        }
      }, wait)
    }
  }

  sendNodeFocus(nodeId: string | null, field: string | null = null): void {
    const normalizedField = nodeId ? (field ?? null) : null
    this.desiredFocus = { nodeId, field: normalizedField }
    if (this.stopped || !this.canEdit || this.status !== 'connected') return
    this.flushNodeFocus()
  }

  private flushNodeFocus(): void {
    if (
      this.desiredFocus.nodeId === this.sentFocus.nodeId &&
      this.desiredFocus.field === this.sentFocus.field
    ) {
      return
    }
    if (
      this.sendRaw({
        type: 'node_focus',
        node_id: this.desiredFocus.nodeId,
        field: this.desiredFocus.field,
      })
    ) {
      this.sentFocus = { ...this.desiredFocus }
    }
  }
}

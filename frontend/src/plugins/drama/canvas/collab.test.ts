import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CanvasCollabClient,
  DRAG_PREVIEW_TTL_MS,
  EPHEMERAL_THROTTLE_MS,
  PING_INTERVAL_MS,
  RECONNECT_BACKOFF_MS,
  SWEEP_INTERVAL_MS,
  WS_READY_OPEN,
  type CanvasCollabSnapshot,
  type MinimalWebSocket,
} from './collab'

class FakeWebSocket implements MinimalWebSocket {
  readyState = 0
  readonly sent: Array<Record<string, unknown>> = []
  closedWith: { code?: number; reason?: string } | null = null
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(public readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { code, reason }
  }

  open(): void {
    this.readyState = WS_READY_OPEN
    this.onopen?.()
  }

  receive(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  triggerClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('CanvasCollabClient 实时协同客户端', () => {
  it('握手 welcome 更新成员与软锁，按 50ms 节流光标/拖拽并支持立即清除与 TTL 过期', async () => {
    vi.useFakeTimers()
    const sockets: FakeWebSocket[] = []
    let latest!: CanvasCollabSnapshot
    const onWelcome = vi.fn()
    const onOpsCommitted = vi.fn()

    const client = new CanvasCollabClient({
      scopeKey: 's1',
      canvasId: 42,
      clientId: 'cli-1',
      enabled: true,
      isCurrent: () => true,
      onChange: (snap) => { latest = snap },
      onWelcome,
      onOpsCommitted,
      createSocket: (url) => {
        const sock = new FakeWebSocket(url)
        sockets.push(sock)
        return sock
      },
      resolveWsUrl: (path) => `ws://test.local${path}`,
    })

    client.start()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toBe('ws://test.local/api/v1/plugins/drama/canvases/42/ws?client_id=cli-1')

    sockets[0].open()
    sockets[0].receive({
      type: 'welcome',
      connection_id: 'conn-1',
      canvas_id: 42,
      revision: 7,
      role: 'editor',
      can_edit: true,
      color_index: 2,
      members: [
        { user_id: 1, username: '作者A', role: 'owner', can_edit: true, color_index: 0, focus_node_id: 'n1', connection_count: 1 },
        { user_id: 2, username: '协作者B', role: 'editor', can_edit: true, color_index: 2, focus_node_id: null, connection_count: 1 },
      ],
      locks: {
        n1: [{ connection_id: 'conn-owner', user_id: 1, username: '作者A', color_index: 0, field: 'textarea' }],
      },
    })

    expect(onWelcome).toHaveBeenCalledWith(7)
    expect(latest.status).toBe('connected')
    expect(latest.members).toHaveLength(2)
    expect(latest.locks.n1).toHaveLength(1)

    // 光标 50ms leading + trailing 节流
    client.sendCursor(10, 20)
    client.sendCursor(30, 40)
    client.sendCursor(50, 60)
    expect(sockets[0].sent).toEqual([{ type: 'cursor', x: 10, y: 20 }])
    await vi.advanceTimersByTimeAsync(EPHEMERAL_THROTTLE_MS)
    expect(sockets[0].sent).toEqual([
      { type: 'cursor', x: 10, y: 20 },
      { type: 'cursor', x: 50, y: 60 },
    ])

    // 鼠标离开立即清除
    client.sendCursor(null, null)
    expect(sockets[0].sent.at(-1)).toEqual({ type: 'cursor', x: null, y: null })

    // 拖拽预览节流 + 空数组立即清除
    client.sendDragPreview([{ id: 'n2', x: 100, y: 200 }], [])
    client.sendDragPreview([{ id: 'n2', x: 150, y: 220 }], [])
    expect(sockets[0].sent.at(-1)).toEqual({ type: 'drag_preview', nodes: [{ id: 'n2', x: 100, y: 200 }], groups: [] })
    client.sendDragPreview([], [])
    expect(sockets[0].sent.at(-1)).toEqual({ type: 'drag_preview', nodes: [], groups: [] })

    // 接收远端拖拽预览并在 TTL 后自动过期清理
    sockets[0].receive({
      type: 'drag_preview',
      connection_id: 'conn-owner',
      user_id: 1,
      username: '作者A',
      color_index: 0,
      nodes: [{ id: 'n1', x: 300, y: 400 }],
      groups: [],
    })
    expect(latest.dragPreviews).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(DRAG_PREVIEW_TTL_MS + SWEEP_INTERVAL_MS)
    expect(latest.dragPreviews).toHaveLength(0)

    // 心跳 ping 按 15s 发送
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS)
    expect(sockets[0].sent.some((frame) => frame.type === 'ping')).toBe(true)

    // 远端 ops_committed 透传并清理已落库节点预览
    sockets[0].receive({
      type: 'drag_preview',
      connection_id: 'conn-owner',
      user_id: 1,
      username: '作者A',
      color_index: 0,
      nodes: [{ id: 'n1', x: 320, y: 420 }],
      groups: [],
    })
    expect(latest.dragPreviews).toHaveLength(1)
    sockets[0].receive({
      type: 'ops_committed',
      canvas_id: 42,
      from_revision: 7,
      revision: 8,
      actor_id: 1,
      actor_name: '作者A',
      client_id: 'other',
      ops: [{ op: 'update_node', id: 'n1', x: 320, y: 420 }],
      stale_map: null,
    })
    expect(onOpsCommitted).toHaveBeenCalledOnce()
    expect(latest.dragPreviews).toHaveLength(0)
    client.stop()
  })

  it('只读查看者在客户端侧禁止发送 cursor / drag_preview / node_focus', () => {
    const sockets: FakeWebSocket[] = []
    const client = new CanvasCollabClient({
      scopeKey: 's-viewer',
      canvasId: 42,
      clientId: 'cli-v',
      enabled: true,
      isCurrent: () => true,
      onChange: () => {},
      createSocket: (url) => {
        const sock = new FakeWebSocket(url)
        sockets.push(sock)
        return sock
      },
      resolveWsUrl: (path) => `ws://test.local${path}`,
    })

    client.start()
    sockets[0].open()
    sockets[0].receive({
      type: 'welcome',
      connection_id: 'conn-v',
      canvas_id: 42,
      revision: 1,
      role: 'viewer',
      can_edit: false,
      color_index: 3,
      members: [],
      locks: {},
    })

    client.sendCursor(10, 20)
    client.sendDragPreview([{ id: 'n1', x: 10, y: 20 }], [])
    client.sendNodeFocus('n1', 'textarea')
    expect(sockets[0].sent).toEqual([])
    client.stop()
  })

  it('网络断线按指数退避重连并自动续报节点焦点；遇到 4401/4403/4404 终止重连', async () => {
    vi.useFakeTimers()
    const sockets: FakeWebSocket[] = []
    let latest!: CanvasCollabSnapshot
    const onRoleDowngraded = vi.fn()
    const onAccessRevoked = vi.fn()
    const onUnauthorized = vi.fn()

    const client = new CanvasCollabClient({
      scopeKey: 's-reconn',
      canvasId: 9,
      clientId: 'cli-r',
      enabled: true,
      isCurrent: () => true,
      onChange: (snap) => { latest = snap },
      onRoleDowngraded,
      onAccessRevoked,
      onUnauthorized,
      createSocket: (url) => {
        const sock = new FakeWebSocket(url)
        sockets.push(sock)
        return sock
      },
      resolveWsUrl: (path) => `ws://test.local${path}`,
    })

    client.start()
    sockets[0].open()
    sockets[0].receive({
      type: 'welcome',
      connection_id: 'conn-1',
      canvas_id: 9,
      revision: 1,
      role: 'editor',
      can_edit: true,
      color_index: 1,
      members: [],
      locks: {},
    })
    client.sendNodeFocus('n-focus', 'textarea')
    // 相同焦点去重不重复发
    client.sendNodeFocus('n-focus', 'textarea')
    expect(sockets[0].sent).toEqual([{ type: 'node_focus', node_id: 'n-focus', field: 'textarea' }])

    // 异常断线 -> 500ms 后自动重连
    sockets[0].triggerClose(1006, '')
    expect(latest.status).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0])
    expect(sockets).toHaveLength(2)
    sockets[1].open()
    sockets[1].receive({
      type: 'welcome',
      connection_id: 'conn-2',
      canvas_id: 9,
      revision: 2,
      role: 'editor',
      can_edit: true,
      color_index: 1,
      members: [],
      locks: {},
    })
    // 重连后自动续报焦点软锁
    expect(sockets[1].sent).toEqual([{ type: 'node_focus', node_id: 'n-focus', field: 'textarea' }])

    // 服务端降级：先发 permission_changed 再 close(4403, role_downgraded)，只回调一次且不再重连
    sockets[1].receive({ type: 'permission_changed', reason: 'role_downgraded', role: 'viewer', can_edit: false })
    sockets[1].triggerClose(4403, 'role_downgraded')
    expect(onRoleDowngraded).toHaveBeenCalledOnce()
    expect(onAccessRevoked).not.toHaveBeenCalled()
    expect(latest.status).toBe('offline')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(2)

    // 4404 撤权与 4401 未登录均不重连并立即清空成员
    const revokedClient = new CanvasCollabClient({
      scopeKey: 's-revoked',
      canvasId: 9,
      clientId: 'cli-rev',
      enabled: true,
      isCurrent: () => true,
      onChange: (snap) => { latest = snap },
      onAccessRevoked,
      onUnauthorized,
      createSocket: (url) => {
        const sock = new FakeWebSocket(url)
        sockets.push(sock)
        return sock
      },
      resolveWsUrl: (path) => `ws://test.local${path}`,
    })
    revokedClient.start()
    sockets[2].open()
    sockets[2].triggerClose(4404, 'access_revoked')
    expect(onAccessRevoked).toHaveBeenCalledOnce()
    expect(latest.members).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(3)

    const unauthClient = new CanvasCollabClient({
      scopeKey: 's-unauth',
      canvasId: 9,
      clientId: 'cli-unauth',
      enabled: true,
      isCurrent: () => true,
      onChange: () => {},
      onUnauthorized,
      createSocket: (url) => {
        const sock = new FakeWebSocket(url)
        sockets.push(sock)
        return sock
      },
      resolveWsUrl: (path) => `ws://test.local${path}`,
    })
    unauthClient.start()
    sockets[3].open()
    sockets[3].triggerClose(4401, 'unauthorized')
    expect(onUnauthorized).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets).toHaveLength(4)

    client.stop()
    revokedClient.stop()
    unauthClient.stop()
  })
})

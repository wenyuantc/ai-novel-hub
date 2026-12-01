import { ApiError } from '../../../api/client'
import type { canvasApi } from './api'
import type { CanvasCommentCreateRequest, CanvasCommentReply, CanvasCommentThread } from './types'

type Transport = Pick<typeof canvasApi,
  'listComments' | 'createComment' | 'createCommentReply' | 'patchComment' | 'deleteComment'>

export interface CanvasCommentsSnapshot {
  scopeKey: string
  items: CanvasCommentThread[]
  unresolvedCount: number
  totalCount: number
  loading: boolean
  busy: boolean
  blocked: boolean
}

export function emptyCommentsSnapshot(scopeKey: string): CanvasCommentsSnapshot {
  return { scopeKey, items: [], unresolvedCount: 0, totalCount: 0, loading: false, busy: false, blocked: false }
}

interface ControllerOptions {
  scopeKey: string
  canvasId: number
  enabled: boolean
  canResolve: boolean
  canDelete: (comment: CanvasCommentReply) => boolean
  isCurrent: () => boolean
  transport: Transport
  createId: () => string
  onChange: (state: CanvasCommentsSnapshot) => void
  onError: (error: unknown) => void
  onRevoked: () => void
}

/** 批注只维护自己的快照，不向画布结构控制器写 revision 或撤销历史。 */
export class CanvasCommentsController {
  private state: CanvasCommentsSnapshot
  private active = false
  private epoch = 0
  private readSeq = 0
  private readAbort: AbortController | null = null
  private operations = new Map<string, string>()

  constructor(private readonly options: ControllerOptions) {
    this.state = emptyCommentsSnapshot(options.scopeKey)
  }

  getSnapshot(): CanvasCommentsSnapshot { return this.state }

  private current(epoch = this.epoch): boolean {
    return this.active && epoch === this.epoch && this.options.isCurrent()
  }

  private publish(patch: Partial<CanvasCommentsSnapshot>): void {
    this.state = { ...this.state, ...patch }
    this.options.onChange(this.state)
  }

  start(): void {
    this.active = true
    this.epoch += 1
    if (this.options.enabled) void this.refresh()
  }

  stop(): void {
    this.active = false
    this.epoch += 1
    this.readSeq += 1
    this.readAbort?.abort()
    this.readAbort = null
    this.operations.clear()
  }

  private failure(error: unknown): void {
    if (error instanceof DOMException && error.name === 'AbortError') return
    if (error instanceof ApiError && error.status === 404) {
      this.readSeq += 1
      this.readAbort?.abort()
      this.publish({ ...emptyCommentsSnapshot(this.options.scopeKey), blocked: true })
      this.options.onRevoked()
    } else {
      this.options.onError(error)
    }
  }

  async refresh(): Promise<void> {
    if (!this.current() || !this.options.enabled || this.state.blocked) return
    const epoch = this.epoch
    const seq = ++this.readSeq
    this.readAbort?.abort()
    const abort = new AbortController()
    this.readAbort = abort
    const isCurrent = () => this.current(epoch) && seq === this.readSeq && !abort.signal.aborted
    this.publish({ loading: true })
    try {
      const data = await this.options.transport.listComments(this.options.canvasId, {}, {
        signal: abort.signal, isCurrent,
      })
      if (isCurrent()) this.publish({
        items: data.items, unresolvedCount: data.unresolved_count, totalCount: data.total_count,
      })
    } catch (error) {
      if (isCurrent()) this.failure(error)
    } finally {
      if (isCurrent()) this.publish({ loading: false })
    }
  }

  private operationId(key: string, provided?: string | null): string {
    if (provided) return provided
    const saved = this.operations.get(key)
    if (saved) return saved
    const id = this.options.createId()
    if (this.operations.size >= 64) this.operations.delete(this.operations.keys().next().value ?? '')
    this.operations.set(key, id)
    return id
  }

  private publishItems(items: CanvasCommentThread[]): void {
    this.publish({ items, totalCount: items.length, unresolvedCount: items.filter((root) => !root.resolved).length })
  }

  private acceptThread(thread: CanvasCommentThread): void {
    const previous = this.state.items.find((row) => row.id === thread.id)
    const items = previous ? this.state.items.map((row) => row.id === thread.id ? thread : row)
      : [...this.state.items, thread].sort((a, b) => a.id - b.id)
    this.publishItems(items)
  }

  private acceptReply(reply: CanvasCommentReply): void {
    this.publishItems(this.state.items.map((root) => root.id !== reply.parent_id ? root : {
      ...root, replies: [...root.replies.filter((row) => row.id !== reply.id), reply].sort((a, b) => a.id - b.id),
    }))
  }

  private async mutate<T>(
    run: (current: () => boolean) => Promise<T>, accepted: (value: T) => void, key?: string,
  ): Promise<void> {
    if (!this.current() || !this.options.enabled || this.state.blocked) {
      throw new DOMException('审片权限已变化', 'AbortError')
    }
    if (this.state.busy) throw new ApiError(409, '批注正在提交，请稍候')
    const epoch = this.epoch
    const current = () => this.current(epoch) && !this.state.blocked
    this.publish({ busy: true })
    try {
      const result = await run(current)
      if (!current()) throw new DOMException('已离开审片页面', 'AbortError')
      accepted(result)
      if (key) this.operations.delete(key)
      // 写入已成功即清理受理意图；刷新失败已提示，不能让用户误重发另一条批注。
      await this.refresh()
    } catch (error) {
      if (this.current(epoch)) this.failure(error)
      throw error
    } finally {
      if (this.current(epoch)) this.publish({ busy: false })
    }
  }

  create(body: CanvasCommentCreateRequest): Promise<void> {
    const key = JSON.stringify(['create', body.target_type, body.node_id ?? null, body.result_id ?? null,
      body.anchor_x ?? null, body.anchor_y ?? null, body.timecode_ms ?? null, body.body])
    const operation_id = this.operationId(key, body.operation_id)
    return this.mutate((current) => this.options.transport.createComment(
      this.options.canvasId, { ...body, operation_id }, current,
    ), (thread) => this.acceptThread(thread), key)
  }

  reply(id: number, body: string): Promise<void> {
    const key = JSON.stringify(['reply', id, body])
    const operation_id = this.operationId(key)
    return this.mutate((current) => this.options.transport.createCommentReply(
      this.options.canvasId, id, { body, operation_id }, current,
    ), (reply) => this.acceptReply(reply), key)
  }

  resolve(id: number, resolved: boolean): Promise<void> {
    if (!this.options.canResolve) return Promise.reject(new ApiError(403, '当前成员不能解决审片批注'))
    return this.mutate((current) => this.options.transport.patchComment(
      this.options.canvasId, id, { resolved }, current,
    ), (thread) => this.acceptThread(thread))
  }

  delete(id: number): Promise<void> {
    const comment = this.state.items.flatMap((root) => [root, ...root.replies]).find((row) => row.id === id)
    if (!comment || !this.options.canDelete(comment)) {
      return Promise.reject(new ApiError(403, '当前成员不能删除这条批注'))
    }
    return this.mutate((current) => this.options.transport.deleteComment(this.options.canvasId, id, current), () => {
      this.publishItems(this.state.items.filter((root) => root.id !== id).map((root) => ({
        ...root, replies: root.replies.filter((reply) => reply.id !== id),
      })))
    })
  }
}

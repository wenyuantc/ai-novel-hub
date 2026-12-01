import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../api/client'
import type { canvasApi } from './api'
import { CanvasCommentsController } from './commentController'
import type { CanvasCommentList, CanvasCommentReply, CanvasCommentThread } from './types'

const root: CanvasCommentThread = {
  id: 1, canvas_id: 7, node_id: null, result_id: null, parent_id: null, target_type: 'canvas',
  anchor_x: 10, anchor_y: 20, timecode_ms: null, body: '导演意见', author_id: 3, author_name: '导演',
  operation_id: null, resolved: false, resolved_by_id: null, resolved_by_name: null, resolved_at: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  replies: [], result_outdated: false,
}
const payload = { target_type: 'canvas' as const, anchor_x: 10, anchor_y: 20, body: root.body }
const list = (items: CanvasCommentThread[] = []): CanvasCommentList => ({
  items, total_count: items.length, unresolved_count: items.filter((item) => !item.resolved).length,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const settle = async () => { await Promise.resolve(); await Promise.resolve() }

function setup(options: { enabled?: boolean; canResolve?: boolean; canDelete?: boolean } = {}) {
  const transport = {
    listComments: vi.fn<typeof canvasApi.listComments>().mockResolvedValue(list()),
    createComment: vi.fn<typeof canvasApi.createComment>().mockResolvedValue(root),
    createCommentReply: vi.fn<typeof canvasApi.createCommentReply>().mockResolvedValue({
      ...root, id: 2, parent_id: root.id, anchor_x: null, anchor_y: null, body: '回复',
    }),
    patchComment: vi.fn<typeof canvasApi.patchComment>().mockResolvedValue({ ...root, resolved: true }),
    deleteComment: vi.fn<typeof canvasApi.deleteComment>().mockResolvedValue(undefined),
  }
  const current = { value: true }
  const changed = vi.fn()
  const errors = vi.fn()
  const revoked = vi.fn()
  let seq = 0
  const controller = new CanvasCommentsController({
    scopeKey: 'actor-created/generation/project/canvas/invitation', canvasId: 7,
    enabled: options.enabled ?? true, canResolve: options.canResolve ?? true,
    canDelete: () => options.canDelete ?? true, isCurrent: () => current.value,
    transport, createId: () => `operation-${++seq}`, onChange: changed, onError: errors, onRevoked: revoked,
  })
  return { controller, transport, current, changed, errors, revoked }
}

describe('画布审片请求与身份生命周期', () => {
  it('非成员管理员的 disabled scope 不读取或提交批注', async () => {
    const { controller, transport } = setup({ enabled: false })
    controller.start()
    await controller.refresh()
    await expect(controller.create(payload)).rejects.toMatchObject({ name: 'AbortError' })
    expect(transport.listComments).not.toHaveBeenCalled()
    expect(transport.createComment).not.toHaveBeenCalled()
    controller.stop()
  })

  it('账号/邀请轮次失效后，迟到的批注响应不能重新填回私有内容', async () => {
    const { controller, transport, current } = setup()
    const pending = deferred<CanvasCommentList>()
    transport.listComments.mockReturnValueOnce(pending.promise)
    controller.start()
    const guard = transport.listComments.mock.calls[0][2]?.isCurrent
    current.value = false
    expect(guard?.()).toBe(false)
    pending.resolve(list([{ ...root, body: '上个账号的私密内容' }]))
    await settle()
    expect(controller.getSnapshot().items).toEqual([])
    controller.stop()
  })

  it('404 立即清空历史、徽标及忙碌状态，较早的在途 GET 不能复活数据', async () => {
    const { controller, transport, revoked } = setup()
    transport.listComments.mockResolvedValueOnce(list([root]))
    controller.start()
    await settle()
    const pending = deferred<CanvasCommentList>()
    transport.listComments.mockReturnValueOnce(pending.promise)
    const staleRead = controller.refresh()
    transport.listComments.mockRejectedValueOnce(new ApiError(404, '画布不存在'))
    await controller.refresh()
    expect(controller.getSnapshot()).toMatchObject({
      items: [], totalCount: 0, unresolvedCount: 0, loading: false, busy: false, blocked: true,
    })
    expect(revoked).toHaveBeenCalledOnce()
    pending.resolve(list([root]))
    await staleRead
    expect(controller.getSnapshot().items).toEqual([])
    controller.stop()
  })

  it('弱网重试复用 operation_id，写成功但刷新失败仍立即显示回执且不会保留受理意图', async () => {
    const { controller, transport, errors } = setup()
    controller.start()
    await settle()
    transport.createComment.mockRejectedValueOnce(new ApiError(0, '网络中断'))
    await expect(controller.create(payload)).rejects.toBeInstanceOf(ApiError)
    transport.listComments.mockRejectedValue(new ApiError(0, '刷新暂时失败'))
    await controller.create(payload)
    expect(transport.createComment.mock.calls[1][1].operation_id)
      .toBe(transport.createComment.mock.calls[0][1].operation_id)
    expect(controller.getSnapshot()).toMatchObject({ items: [root], unresolvedCount: 1, totalCount: 1 })
    await controller.create(payload)
    expect(transport.createComment.mock.calls[2][1].operation_id)
      .not.toBe(transport.createComment.mock.calls[1][1].operation_id)
    // 即使服务端回放同一记录，也不能重复增加线程或徽标。
    expect(controller.getSnapshot()).toMatchObject({ items: [root], unresolvedCount: 1, totalCount: 1 })
    expect(errors).toHaveBeenCalledTimes(3)
    controller.stop()
  })

  it('跨账号的在途 POST 结束后不写快照、不刷新，也不向新账号显示旧错误', async () => {
    const { controller, transport, current, errors } = setup()
    controller.start()
    await settle()
    const pending = deferred<CanvasCommentThread>()
    transport.createComment.mockReturnValueOnce(pending.promise)
    const writing = controller.create(payload)
    current.value = false
    expect(transport.createComment.mock.calls[0][2]?.()).toBe(false)
    pending.resolve(root)
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' })
    expect(controller.getSnapshot().items).toEqual([])
    expect(transport.listComments).toHaveBeenCalledOnce()
    expect(errors).not.toHaveBeenCalled()
    controller.stop()
  })

  it('查看者能评论和回复，但解决/删除不会发出请求', async () => {
    const { controller, transport } = setup({ canResolve: false, canDelete: false })
    transport.listComments.mockResolvedValue(list([root]))
    controller.start()
    await settle()
    await controller.create(payload)
    await controller.reply(root.id, '回复')
    await expect(controller.resolve(root.id, true)).rejects.toMatchObject({ status: 403 })
    await expect(controller.delete(root.id)).rejects.toMatchObject({ status: 403 })
    expect(transport.createComment).toHaveBeenCalledOnce()
    expect(transport.createCommentReply).toHaveBeenCalledOnce()
    expect(transport.patchComment).not.toHaveBeenCalled()
    expect(transport.deleteComment).not.toHaveBeenCalled()
    controller.stop()
  })

  it('确认的回复、解决和删除在刷新失败时仍有正确的本地线程与根计数', async () => {
    const { controller, transport } = setup()
    transport.listComments.mockResolvedValueOnce(list([root]))
    controller.start()
    await settle()
    transport.listComments.mockRejectedValue(new ApiError(0, '断网'))
    const reply: CanvasCommentReply = { ...root, id: 2, parent_id: root.id, anchor_x: null, anchor_y: null, body: '回复' }
    transport.createCommentReply.mockResolvedValue(reply)
    await controller.reply(root.id, reply.body)
    expect(controller.getSnapshot()).toMatchObject({ totalCount: 1, unresolvedCount: 1 })
    expect(controller.getSnapshot().items[0].replies).toEqual([reply])
    transport.patchComment.mockResolvedValue({ ...root, resolved: true, replies: [reply] })
    await controller.resolve(root.id, true)
    expect(controller.getSnapshot().unresolvedCount).toBe(0)
    await controller.delete(reply.id)
    expect(controller.getSnapshot().items[0].replies).toEqual([])
    await controller.delete(root.id)
    expect(controller.getSnapshot()).toMatchObject({ items: [], totalCount: 0, unresolvedCount: 0 })
    controller.stop()
  })

  it('StrictMode 启停与二次读取不会让旧 mount 的响应覆盖新快照', async () => {
    const { controller, transport } = setup()
    const pending = deferred<CanvasCommentList>()
    transport.listComments.mockReturnValueOnce(pending.promise)
    controller.start()
    controller.stop()
    transport.listComments.mockResolvedValueOnce(list([{ ...root, id: 3, body: '新的快照' }]))
    controller.start()
    await settle()
    pending.resolve(list([root]))
    await settle()
    expect(controller.getSnapshot().items.map((item) => item.id)).toEqual([3])
    controller.stop()
  })
})

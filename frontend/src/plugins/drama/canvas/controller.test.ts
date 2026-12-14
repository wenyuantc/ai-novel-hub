import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../api/client'
import { CanvasSyncController } from './controller'
import { applyOpsLocally } from './model'
import type { CanvasDetail, CanvasNode, CanvasOp, CanvasOpsCommittedEvent } from './types'

function makeNode(id: string, text = '', x = 0, y = 0): CanvasNode {
  return {
    id,
    canvas_id: 1,
    group_id: null,
    type: 'text',
    x,
    y,
    width: null,
    height: null,
    ref_type: null,
    ref_id: null,
    text,
    settings: {},
    current_result_id: null,
    current_result: null,
    latest_result: null,
    result_count: 0,
    reference: null,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z',
  }
}

function makeCanvas(nodes: CanvasNode[], revision = 1): CanvasDetail {
  return {
    id: 1,
    series_id: 1,
    project_id: 1,
    name: '队列测试画布',
    viewport: { x: 0, y: 0, zoom: 1 },
    revision,
    groups: [],
    nodes,
    edges: [],
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z',
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('CanvasSyncController 队列、防抖与 409 恢复', () => {
  it('防抖合并批量提交，且跨越自动保存后仍支持会话级撤销与重做', async () => {
    vi.useFakeTimers()
    let server = makeCanvas([makeNode('n1', '初始')], 1)
    const calls: Array<{ revision: number; ops: CanvasOp[] }> = []
    const ctrl = new CanvasSyncController({
      initial: server,
      debounceMs: 200,
      submitOps: async (revision, ops) => {
        calls.push({ revision, ops })
        server = { ...applyOpsLocally(server, ops), revision: revision + 1 }
        return server
      },
    })

    ctrl.enqueue({ op: 'update_node', id: 'n1', x: 50, y: 60 }, { label: '移动节点' })
    ctrl.enqueue({ op: 'update_node', id: 'n1', x: 120, y: 80 }, { label: '移动节点' })
    expect(ctrl.getSnapshot().canUndo).toBe(true)
    expect(ctrl.getSnapshot().localCanvas.nodes[0].x).toBe(120)

    // 撤销最后一次移动，回到 (50, 60)
    expect(ctrl.undo().ok).toBe(true)
    expect(ctrl.getSnapshot().localCanvas.nodes[0].x).toBe(50)
    expect(ctrl.getSnapshot().canRedo).toBe(true)

    await vi.advanceTimersByTimeAsync(250)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({ revision: 1, ops: [{ op: 'update_node', id: 'n1', x: 50, y: 60 }] })
    expect(ctrl.getSnapshot().saveStatus).toBe('saved')

    // 跨自动保存后，会话级撤销与重做仍有效
    expect(ctrl.getSnapshot().canUndo).toBe(true)
    expect(ctrl.undo().ok).toBe(true)
    expect(ctrl.getSnapshot().localCanvas.nodes[0].x).toBe(0)
    await vi.advanceTimersByTimeAsync(250)
    expect(calls).toHaveLength(2)
    expect(ctrl.getSnapshot().serverCanvas.nodes[0].x).toBe(0)

    expect(ctrl.redo().ok).toBe(true)
    expect(ctrl.getSnapshot().localCanvas.nodes[0].x).toBe(50)
    ctrl.dispose()
  })

  it('在途请求期间产生的新操作不会丢失，会在返回后继续提交', async () => {
    vi.useFakeTimers()
    let server = makeCanvas([makeNode('n1', '初始')], 1)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const calls: CanvasOp[][] = []
    const ctrl = new CanvasSyncController({
      initial: server,
      debounceMs: 100,
      submitOps: async (revision, ops) => {
        calls.push(ops)
        if (calls.length === 1) await firstGate
        server = { ...applyOpsLocally(server, ops), revision: revision + 1 }
        return server
      },
    })

    ctrl.enqueue({ op: 'update_node', id: 'n1', text: '第一段' }, { immediate: true })
    // 在第一批请求未返回前继续编辑
    ctrl.enqueue({ op: 'update_node', id: 'n1', text: '第二段' })
    expect(ctrl.getSnapshot().localCanvas.nodes[0].text).toBe('第二段')

    releaseFirst()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(150)

    expect(calls).toHaveLength(2)
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(3)
    expect(ctrl.getSnapshot().localCanvas.nodes[0].text).toBe('第二段')
    ctrl.dispose()
  })

  it('409 可自动合并时自动重放提交；无法自动合并时保留本地内容并支持三种兜底选择', async () => {
    const base = makeCanvas([makeNode('n1', '原文', 0, 0), makeNode('n2', '节点2', 200, 0)], 1)
    // 场景 A：自动重放（不同节点）
    const serverMovedN1 = makeCanvas([makeNode('n1', '原文', 99, 99), makeNode('n2', '节点2', 200, 0)], 2)
    let attempt = 0
    const ctrlAuto = new CanvasSyncController({
      initial: base,
      debounceMs: 50,
      submitOps: async (revision, ops) => {
        attempt += 1
        if (attempt === 1) {
          throw new ApiError(409, '画布已更新', { code: 'stale_revision', canvas: serverMovedN1 })
        }
        expect(revision).toBe(2)
        return { ...applyOpsLocally(serverMovedN1, ops), revision: 3 }
      },
    })
    ctrlAuto.enqueue({ op: 'update_node', id: 'n2', x: 400, y: 50 })
    expect(await ctrlAuto.flush()).toBe(true)
    expect(ctrlAuto.getSnapshot().serverCanvas.revision).toBe(3)
    expect(ctrlAuto.getSnapshot().localCanvas.nodes.find((n) => n.id === 'n1')?.x).toBe(99)
    expect(ctrlAuto.getSnapshot().localCanvas.nodes.find((n) => n.id === 'n2')?.x).toBe(400)
    ctrlAuto.dispose()

    // 场景 B：双端改同一节点文本 -> 进入冲突态，保留本地修改并可选择覆盖提交
    const serverEditedN1 = makeCanvas([makeNode('n1', '别人改的文本', 0, 0), makeNode('n2', '节点2', 200, 0)], 2)
    let overwriteCalls = 0
    const ctrlConflict = new CanvasSyncController({
      initial: base,
      debounceMs: 50,
      submitOps: async (revision, ops) => {
        if (revision === 1) {
          throw new ApiError(409, '画布已更新', { code: 'stale_revision', canvas: serverEditedN1 })
        }
        overwriteCalls += 1
        return { ...applyOpsLocally(serverEditedN1, ops), revision: revision + 1 }
      },
    })
    ctrlConflict.enqueue({ op: 'update_node', id: 'n1', text: '我精心写的提示词' })
    expect(await ctrlConflict.flush()).toBe(false)
    expect(ctrlConflict.getSnapshot().saveStatus).toBe('conflict')
    // 本地内容未丢失
    expect(ctrlConflict.getSnapshot().localCanvas.nodes[0].text).toBe('我精心写的提示词')
    expect(ctrlConflict.getSnapshot().conflict?.replay.conflicts).toHaveLength(1)

    // 用户选择「保留我的版本并覆盖」
    expect(await ctrlConflict.resolveOverwriteWithLocal()).toBe(true)
    expect(overwriteCalls).toBe(1)
    expect(ctrlConflict.getSnapshot().serverCanvas.revision).toBe(3)
    expect(ctrlConflict.getSnapshot().serverCanvas.nodes[0].text).toBe('我精心写的提示词')
    ctrlConflict.dispose()
  })

  it('过期快照不会覆盖已确认的更高修订号画布', () => {
    const rev3 = makeCanvas([makeNode('n1', '新版')], 3)
    const staleRev2 = makeCanvas([makeNode('n1', '旧版')], 2)
    const ctrl = new CanvasSyncController({
      initial: rev3,
      submitOps: async () => rev3,
    })
    ctrl.mergeServerSnapshot(staleRev2)
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(3)
    expect(ctrl.getSnapshot().localCanvas.nodes[0].text).toBe('新版')
    ctrl.dispose()
  })
})


describe('CanvasSyncController 动态容量透传', () => {
  it('409 自动重放使用调大的限额，不再被旧默认300拦截', async () => {
    const base = makeCanvas(Array.from({ length: 299 }, (_, i) => makeNode(`n${i}`)))
    const fresh = makeCanvas([...base.nodes, makeNode('other')], 2)
    const submitOps = vi.fn(async (revision: number, ops: CanvasOp[]) => {
      if (revision === 1) throw new ApiError(409, '画布已更新', { code: 'stale_revision', canvas: fresh })
      return { ...applyOpsLocally(fresh, ops), revision: revision + 1 }
    })
    const controller = new CanvasSyncController({ initial: base, limits: { max_nodes_per_canvas: 310 }, submitOps })
    controller.enqueue({ op: 'add_node', id: 'mine', type: 'text', x: 0, y: 0 })
    expect(await controller.flush()).toBe(true)
    expect(submitOps).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().localCanvas.nodes).toHaveLength(301)
    controller.dispose()
  })

  it('设置改变后重算冲突重放，不裁剪服务端已有超额节点', async () => {
    const base = makeCanvas(Array.from({ length: 10 }, (_, i) => makeNode(`n${i}`)))
    const fresh = makeCanvas([...base.nodes, makeNode('other')], 2)
    const onChange = vi.fn()
    const controller = new CanvasSyncController({ initial: base, limits: { max_nodes_per_canvas: 10 }, onChange,
      submitOps: async () => { throw new ApiError(409, '画布已更新', { code: 'stale_revision', canvas: fresh }) } })
    controller.enqueue({ op: 'add_node', id: 'mine', type: 'text', x: 0, y: 0 })
    expect(await controller.flush()).toBe(false)
    expect(controller.getSnapshot().conflict?.replay.droppedOps).toHaveLength(1)
    expect(controller.getSnapshot().conflict?.serverCanvas.nodes).toHaveLength(11)
    onChange.mockClear()
    controller.setLimits({ max_nodes_per_canvas: 10 })
    expect(onChange).not.toHaveBeenCalled()
    controller.setLimits({ max_nodes_per_canvas: 12 })
    expect(onChange).toHaveBeenCalledOnce()
    controller.setLimits({ max_nodes_per_canvas: 12 })
    expect(onChange).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().conflict?.replay.validOps).toHaveLength(1)
    expect(controller.getSnapshot().conflict?.replay.replayedCanvas.nodes).toHaveLength(12)
    controller.dispose()
  })
})

describe('CanvasSyncController 非法几何参数防护', () => {
  it('直接忽略 0/负数/超界尺寸的 update_node，不污染 pendingOps 也不触发提交', async () => {
    const base = makeCanvas([makeNode('n1', '原文')], 1)
    const submitOps = vi.fn(async (revision: number, ops: CanvasOp[]) => ({
      ...applyOpsLocally(base, ops),
      revision: revision + 1,
    }))
    const ctrl = new CanvasSyncController({ initial: base, debounceMs: 50, submitOps })

    ctrl.enqueue({ op: 'update_node', id: 'n1', width: 0, height: -220 }, { label: '调整节点尺寸' })
    ctrl.enqueue({ op: 'update_node', id: 'n1', width: 10001, height: Number.NaN }, { label: '调整节点尺寸' })

    expect(ctrl.getSnapshot().pendingOps).toHaveLength(0)
    expect(ctrl.getSnapshot().canUndo).toBe(false)
    expect(ctrl.getSnapshot().saveStatus).toBe('idle')
    expect(await ctrl.flush()).toBe(true)
    expect(submitOps).not.toHaveBeenCalled()

    // 混合包含非法尺寸与合法文本时，剥离非法尺寸但保留文本提交
    ctrl.enqueue({ op: 'update_node', id: 'n1', width: -10, text: '合法正文' })
    expect(await ctrl.flush()).toBe(true)
    expect(submitOps).toHaveBeenCalledTimes(1)
    expect(submitOps).toHaveBeenCalledWith(1, [{ op: 'update_node', id: 'n1', text: '合法正文' }])
    ctrl.dispose()
  })
})

function makeRemoteEvent(
  partial: Partial<CanvasOpsCommittedEvent> & Pick<CanvasOpsCommittedEvent, 'from_revision' | 'revision' | 'ops'>,
): CanvasOpsCommittedEvent {
  return {
    type: 'ops_committed',
    canvas_id: 1,
    actor_id: 2,
    actor_name: '协作者B',
    client_id: 'remote-client',
    stale_map: null,
    ...partial,
  }
}

describe('CanvasSyncController 实时协同增量同步（applyRemoteOps）', () => {
  it('忽略本端自回声与过期修订号，连续增量自动前推并忽略远端 set_viewport', () => {
    const base = makeCanvas([makeNode('n1', '初始', 10, 20), makeNode('n2', '下游', 100, 20)], 1)
    const ctrl = new CanvasSyncController({ initial: base, submitOps: async () => base })

    // 自回声忽略
    expect(
      ctrl.applyRemoteOps(
        makeRemoteEvent({
          from_revision: 1,
          revision: 2,
          client_id: 'my-client',
          ops: [{ op: 'update_node', id: 'n1', text: '自回声' }],
        }),
        'my-client',
      ),
    ).toBe('ignored')
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(1)

    // 过期版本忽略
    expect(
      ctrl.applyRemoteOps(
        makeRemoteEvent({
          from_revision: 0,
          revision: 1,
          ops: [{ op: 'update_node', id: 'n1', text: '旧版本' }],
        }),
        'my-client',
      ),
    ).toBe('ignored')

    // 连续增量前推 + stale_map 同步 + 忽略远端 set_viewport
    expect(
      ctrl.applyRemoteOps(
        makeRemoteEvent({
          from_revision: 1,
          revision: 2,
          ops: [
            { op: 'update_node', id: 'n1', x: 240, y: 180, text: '远端更新' },
            { op: 'set_viewport', x: 999, y: 888, zoom: 2 },
          ],
          stale_map: { n2: [true, '上游节点已更新'] },
        }),
        'my-client',
      ),
    ).toBe('applied')

    const snap = ctrl.getSnapshot()
    expect(snap.serverCanvas.revision).toBe(2)
    expect(snap.localCanvas.revision).toBe(2)
    expect(snap.localCanvas.viewport).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(snap.localCanvas.nodes.find((n) => n.id === 'n1')).toMatchObject({ x: 240, y: 180, text: '远端更新' })
    expect(snap.localCanvas.nodes.find((n) => n.id === 'n2')).toMatchObject({ is_stale: true, stale_reason: '上游节点已更新' })
    ctrl.dispose()
  })

  it('本地编辑节点 B 同时远端修改节点 A 时无感前推并在最新修订号上自动重放', async () => {
    const base = makeCanvas([makeNode('n1', 'A原文', 0, 0), makeNode('n2', 'B原文', 200, 0)], 1)
    const calls: Array<{ revision: number; ops: CanvasOp[] }> = []
    const ctrl: CanvasSyncController = new CanvasSyncController({
      initial: base,
      debounceMs: 500,
      submitOps: async (revision, ops): Promise<CanvasDetail> => {
        calls.push({ revision, ops })
        const cur = ctrl.getSnapshot().serverCanvas
        return { ...applyOpsLocally(cur, ops), revision: revision + 1 }
      },
    })

    ctrl.enqueue({ op: 'update_node', id: 'n2', text: '我改了B' })
    const outcome = ctrl.applyRemoteOps(
      makeRemoteEvent({
        from_revision: 1,
        revision: 2,
        ops: [{ op: 'update_node', id: 'n1', text: '同事改了A' }],
      }),
      'local-a',
    )
    expect(outcome).toBe('applied')
    expect(ctrl.getSnapshot().conflict).toBeNull()
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(2)
    expect(ctrl.getSnapshot().localCanvas.nodes.find((n) => n.id === 'n1')?.text).toBe('同事改了A')
    expect(ctrl.getSnapshot().localCanvas.nodes.find((n) => n.id === 'n2')?.text).toBe('我改了B')

    expect(await ctrl.flush()).toBe(true)
    expect(calls).toEqual([{ revision: 2, ops: [{ op: 'update_node', id: 'n2', text: '我改了B' }] }])
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(3)
    ctrl.dispose()
  })

  it('双端同时改同一节点文本时转入冲突态并完整保留本地草稿', () => {
    const base = makeCanvas([makeNode('n1', '原文')], 1)
    const ctrl = new CanvasSyncController({ initial: base, debounceMs: 500, submitOps: async () => base })

    ctrl.enqueue({ op: 'update_node', id: 'n1', text: '我的本地版本' })
    const outcome = ctrl.applyRemoteOps(
      makeRemoteEvent({
        from_revision: 1,
        revision: 2,
        ops: [{ op: 'update_node', id: 'n1', text: '同事的远端版本' }],
      }),
      'local-a',
    )
    expect(outcome).toBe('conflict')
    const snap = ctrl.getSnapshot()
    expect(snap.saveStatus).toBe('conflict')
    expect(snap.localCanvas.nodes[0].text).toBe('我的本地版本')
    expect(snap.conflict?.serverCanvas.revision).toBe(2)
    expect(snap.conflict?.serverCanvas.nodes[0].text).toBe('同事的远端版本')
    expect(snap.conflict?.replay.conflicts).toHaveLength(1)
    ctrl.dispose()
  })

  it('HTTP flush 在途期间收到的远端提交先暂存，待在途返回后按序排空应用', async () => {
    const base = makeCanvas([makeNode('n1', '初始A'), makeNode('n2', '初始B')], 1)
    let releaseFlush!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFlush = resolve
    })
    const ctrl = new CanvasSyncController({
      initial: base,
      submitOps: async (revision, ops) => {
        await gate
        return { ...applyOpsLocally(base, ops), revision: revision + 1 }
      },
    })

    ctrl.enqueue({ op: 'update_node', id: 'n1', text: '我的提交' })
    const flushPromise = ctrl.flush()
    expect(ctrl.getSnapshot().inFlightOps).toHaveLength(1)

    // 在途期间收到一条后续远端提交（2 -> 3）
    const outcome = ctrl.applyRemoteOps(
      makeRemoteEvent({
        from_revision: 2,
        revision: 3,
        ops: [{ op: 'update_node', id: 'n2', text: '远端紧随提交' }],
      }),
      'local-a',
    )
    expect(outcome).toBe('buffered')
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(1)

    releaseFlush()
    expect(await flushPromise).toBe(true)
    const snap = ctrl.getSnapshot()
    expect(snap.serverCanvas.revision).toBe(3)
    expect(snap.localCanvas.nodes.find((n) => n.id === 'n1')?.text).toBe('我的提交')
    expect(snap.localCanvas.nodes.find((n) => n.id === 'n2')?.text).toBe('远端紧随提交')
    ctrl.dispose()
  })

  it('存在版本缺口时回调 onRevisionGap 拉取完整快照', () => {
    const base = makeCanvas([makeNode('n1', '初始')], 1)
    const onRevisionGap = vi.fn()
    const ctrl = new CanvasSyncController({
      initial: base,
      submitOps: async () => base,
      onRevisionGap,
    })

    const outcome = ctrl.applyRemoteOps(
      makeRemoteEvent({
        from_revision: 3,
        revision: 4,
        ops: [{ op: 'update_node', id: 'n1', text: '跳号版本' }],
      }),
      'local-a',
    )
    expect(outcome).toBe('gap')
    expect(onRevisionGap).toHaveBeenCalledOnce()
    expect(ctrl.getSnapshot().serverCanvas.revision).toBe(1)
    ctrl.dispose()
  })
})

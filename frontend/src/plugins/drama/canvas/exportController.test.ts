import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentChange, Task } from '../../../api/types'
import {
  CanvasExportController,
  coalesceCanvasAgentChanges,
  type CanvasExportNotifyKind,
  type CanvasExportState,
} from './exportController'
import type { CanvasExportRecord } from './types'

const TASK_KEY_1 = '11111111-1111-4111-8111-111111111111'
const TASK_KEY_2 = '22222222-2222-4222-8222-222222222222'
const CHANGE_KEY_1 = '33333333-3333-4333-8333-333333333333'
const VIEW_VERSION = 'a'.repeat(64)

function makeExportTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 501,
    task_key: TASK_KEY_1,
    kind: 'drama.canvas_export',
    status: 'running',
    title: '画布时间线成片 · 主画布',
    project_id: 10,
    chapter_id: null,
    character_id: null,
    analysis_id: null,
    outline_id: null,
    plugin_scope: { series_id: 20, canvas_id: 30 },
    progress: 35,
    stage: '正在渲染转场与混音合成成片',
    error: '',
    retry_of_id: null,
    checkpoint: null,
    step_cursor: 0,
    created_at: '2026-12-02T00:00:00Z',
    started_at: '2026-12-02T00:00:01Z',
    finished_at: null,
    ...overrides,
  } as Task
}

function makeExportRecord(overrides: Partial<CanvasExportRecord> = {}): CanvasExportRecord {
  return {
    id: 88,
    canvas_id: 30,
    task_id: 501,
    status: 'ready',
    media_object_id: 'obj-export-88',
    duration_ms: 4200,
    params: { resolution: '720p', aspect_ratio: '16:9' },
    error_message: '',
    created_at: '2026-12-02T00:00:05Z',
    updated_at: '2026-12-02T00:00:06Z',
    ...overrides,
  }
}

function makeAgentChange(overrides: Partial<AgentChange> = {}): AgentChange {
  return {
    id: 1,
    change_key: CHANGE_KEY_1,
    view_version: VIEW_VERSION,
    project_id: 10,
    conversation_id: 7,
    turn_task_id: 90,
    turn_task_key: TASK_KEY_1,
    tool_call_id: 'call_1',
    tool_name: 'drama_canvas_set_timeline',
    kind: 'small',
    seq: 1,
    status: 'executed',
    arguments: { canvas_id: 30 },
    preview: { title: '测试', target: '画布', diff: [], warnings: [] },
    result: { ok: true, canvas_id: 30 },
    error: '',
    created_at: '2026-12-02T00:00:00Z',
    executed_at: '2026-12-02T00:00:01Z',
    undone_at: null,
    ...overrides,
  } as AgentChange
}

describe('CanvasExportController 无头导出生命周期', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('页面加载自动恢复活动导出任务，1200ms 轮询至成功并精确匹配成片、仅自动弹窗一次', async () => {
    const runningTask = makeExportTask({ id: 501, status: 'running', progress: 40 })
    const doneTask = makeExportTask({ id: 501, status: 'succeeded', progress: 100 })
    const oldHistory = makeExportRecord({ id: 10, task_id: 100, media_object_id: 'obj-old-10' })
    const freshRecord = makeExportRecord({ id: 88, task_id: 501, media_object_id: 'obj-new-88' })

    const listTasks = vi.fn().mockResolvedValue([
      makeExportTask({ id: 499, plugin_scope: { series_id: 20, canvas_id: 999 } }),
      runningTask,
    ])
    const getTask = vi
      .fn()
      .mockResolvedValueOnce({ ...runningTask, progress: 70 })
      .mockResolvedValueOnce(doneTask)
    const listExports = vi
      .fn()
      .mockResolvedValueOnce([oldHistory])
      .mockResolvedValueOnce([oldHistory, freshRecord])
    const notifications: Array<{ kind: CanvasExportNotifyKind; text: string }> = []
    const states: CanvasExportState[] = []

    const ctrl = new CanvasExportController({
      projectId: 10,
      seriesId: 20,
      canvasId: 30,
      isCurrent: () => true,
      canFollow: () => true,
      listTasks,
      getTask,
      listExports,
      onNotify: (kind, text) => notifications.push({ kind, text }),
      onChange: (next) => {
        states.push(next)
      },
    })

    await ctrl.init()
    expect(ctrl.getState().activeTask?.id).toBe(501)
    expect(ctrl.getState().exportsList).toEqual([oldHistory])

    // 模拟用户收起/重开 Dock：控制器不销毁，持续推进轮询
    await vi.advanceTimersByTimeAsync(1200)
    expect(ctrl.getState().activeTask?.progress).toBe(70)
    expect(ctrl.getState().latestReadyExport).toBeNull()

    await vi.advanceTimersByTimeAsync(1200)
    expect(ctrl.getState().activeTask?.status).toBe('succeeded')
    expect(ctrl.getState().latestReadyExport?.id).toBe(88)
    expect(ctrl.getState().playerExport?.id).toBe(88)
    expect(notifications.some((n) => n.kind === 'success')).toBe(true)

    // 关闭弹窗后，再次收到同一已终态任务不应二次自动弹窗
    ctrl.closePlayer()
    expect(ctrl.getState().playerExport).toBeNull()
    ctrl.attachTask(doneTask)
    await vi.advanceTimersByTimeAsync(200)
    expect(ctrl.getState().playerExport).toBeNull()
    expect(states.at(-1)?.latestReadyExport?.id).toBe(88)
    ctrl.dispose()
  })

  it('精确匹配防错播：首次未命中不回退旧历史，800ms 重试一次；命中则就绪，仍缺失则给提示', async () => {
    const oldHistory = makeExportRecord({ id: 10, task_id: 100, media_object_id: 'obj-old-10' })
    const delayedRecord = makeExportRecord({ id: 89, task_id: 502, media_object_id: 'obj-new-89' })
    const doneTask = makeExportTask({ id: 502, task_key: TASK_KEY_2, status: 'succeeded' })

    const listExports = vi
      .fn()
      .mockResolvedValueOnce([oldHistory])
      .mockResolvedValueOnce([oldHistory, delayedRecord])

    const ctrl = new CanvasExportController({
      projectId: 10,
      seriesId: 20,
      canvasId: 30,
      isCurrent: () => true,
      canFollow: () => true,
      listTasks: vi.fn().mockResolvedValue([]),
      getTask: vi.fn(),
      listExports,
      onChange: () => {},
    })

    // 注入终态任务：不启动轮询，直接尝试匹配
    ctrl.attachTask(doneTask, 89)
    await vi.advanceTimersByTimeAsync(0)
    // 绝不回退到 oldHistory
    expect(ctrl.getState().latestReadyExport).toBeNull()
    expect(ctrl.getState().playerExport).toBeNull()

    // 800ms 单次重试命中新成片
    await vi.advanceTimersByTimeAsync(800)
    expect(ctrl.getState().latestReadyExport?.id).toBe(89)
    expect(ctrl.getState().playerExport?.id).toBe(89)
    ctrl.dispose()

    // 仍未命中场景：展示提示且 latestReadyExport 保持 null
    const listExportsMissing = vi.fn().mockResolvedValue([oldHistory])
    const warnings: string[] = []
    const ctrl2 = new CanvasExportController({
      projectId: 10,
      seriesId: 20,
      canvasId: 30,
      isCurrent: () => true,
      canFollow: () => true,
      listTasks: vi.fn().mockResolvedValue([]),
      getTask: vi.fn(),
      listExports: listExportsMissing,
      onNotify: (_kind, text) => warnings.push(text),
      onChange: () => {},
    })
    ctrl2.attachTask(doneTask, 999)
    await vi.advanceTimersByTimeAsync(900)
    expect(ctrl2.getState().latestReadyExport).toBeNull()
    expect(ctrl2.getState().syncWarning).toContain('成片历史')
    expect(warnings.some((t) => t.includes('成片历史'))).toBe(true)
    ctrl2.dispose()
  })

  it('乱序 listExports 响应被请求代次丢弃，切画布或失权立即中止轮询并清空状态', async () => {
    let resolveFirst!: (val: CanvasExportRecord[]) => void
    let resolveSecond!: (val: CanvasExportRecord[]) => void
    const first = new Promise<CanvasExportRecord[]>((r) => {
      resolveFirst = r
    })
    const second = new Promise<CanvasExportRecord[]>((r) => {
      resolveSecond = r
    })
    const listExports = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second)
    const getTask = vi.fn().mockResolvedValue(makeExportTask({ id: 501, status: 'running', progress: 50 }))
    let canEdit = true

    const ctrl = new CanvasExportController({
      projectId: 10,
      seriesId: 20,
      canvasId: 30,
      isCurrent: () => true,
      canFollow: () => canEdit,
      listTasks: vi.fn().mockResolvedValue([]),
      getTask,
      listExports,
      onChange: () => {},
    })

    const p1 = ctrl.loadExports()
    const p2 = ctrl.loadExports()
    const newerList = [makeExportRecord({ id: 91 })]
    const olderList = [makeExportRecord({ id: 1 })]
    resolveSecond(newerList)
    expect(await p2).toEqual(newerList)
    resolveFirst(olderList)
    expect(await p1).toBeNull()
    expect(ctrl.getState().exportsList).toEqual(newerList)

    // 挂载导出任务后模拟撤权：立即清空并停止后续轮询
    ctrl.attachTask(makeExportTask({ id: 501, status: 'running' }))
    expect(ctrl.getState().activeTask?.id).toBe(501)
    canEdit = false
    ctrl.syncAccess(false)
    expect(ctrl.getState().activeTask).toBeNull()
    await vi.advanceTimersByTimeAsync(3600)
    expect(getTask).not.toHaveBeenCalled()
    ctrl.dispose()
  })

  it('重复接入相同活动任务不重置轮询；导出失败给出错误通知', async () => {
    const running = makeExportTask({ id: 501, status: 'running' })
    const failed = makeExportTask({ id: 501, status: 'failed', error: '素材文件不完整，请重新生成后导出' })
    const getTask = vi.fn().mockResolvedValueOnce(failed)
    const errors: string[] = []

    const ctrl = new CanvasExportController({
      projectId: 10,
      seriesId: 20,
      canvasId: 30,
      isCurrent: () => true,
      canFollow: () => true,
      listTasks: vi.fn().mockResolvedValue([]),
      getTask,
      listExports: vi.fn().mockResolvedValue([]),
      onNotify: (kind, text) => {
        if (kind === 'error') errors.push(text)
      },
      onChange: () => {},
    })

    ctrl.attachTask(running)
    ctrl.attachTask(running)
    await vi.advanceTimersByTimeAsync(1200)
    expect(getTask).toHaveBeenCalledTimes(1)
    expect(ctrl.getState().activeTask?.status).toBe('failed')
    expect(errors).toEqual(['素材文件不完整，请重新生成后导出'])
    ctrl.dispose()
  })
})

describe('coalesceCanvasAgentChanges 同批事件归并', () => {
  it('归并结构/时间线/导出/资产入库/运行，过滤其他画布与已 ACK 项且不提前篡改 handledKeys', () => {
    const exportTask = makeExportTask({ id: 601, task_key: TASK_KEY_2, status: 'queued' })
    const handled = new Set<string>([`1:${CHANGE_KEY_1}:executed`])
    const changes: AgentChange[] = [
      makeAgentChange({ id: 1, tool_name: 'drama_canvas_build_graph' }), // 已 ACK，应跳过
      makeAgentChange({ id: 2, tool_name: 'drama_canvas_build_graph', result: { canvas_id: 999 } }), // 其他画布，跳过
      makeAgentChange({ id: 3, tool_name: 'drama_canvas_set_timeline', result: { canvas_id: 30 } }),
      makeAgentChange({
        id: 4,
        tool_name: 'drama_canvas_export',
        kind: 'task',
        result: { canvas_id: 30, export_id: 77, task_id: 601, task_key: TASK_KEY_2, task: exportTask },
      }),
      makeAgentChange({ id: 5, tool_name: 'drama_canvas_sync_assets', result: { canvas_id: 30, synced_count: 2 } }),
      makeAgentChange({ id: 6, tool_name: 'drama_canvas_run_nodes', kind: 'task', result: { canvas_id: 30, node_ids: ['n1'] } }),
    ]

    const batch = coalesceCanvasAgentChanges(changes, 30, handled)
    expect(batch.keys).toHaveLength(4)
    expect(batch.hasStructureEdit).toBe(false)
    expect(batch.hasTimelineEdit).toBe(true)
    expect(batch.hasSyncAssets).toBe(true)
    expect(batch.exportTasks).toEqual([{ task: exportTask, exportId: 77 }])
    expect(batch.runChanges.map((c) => c.id)).toEqual([6])
    // 刷新失败时 handled 不应被提前写入，允许下次重放
    expect(handled.size).toBe(1)

    // drama_canvas_design_stage3d 触发 hasStructureEdit 以同步刷新画布
    const stageBatch = coalesceCanvasAgentChanges(
      [makeAgentChange({ id: 7, tool_name: 'drama_canvas_design_stage3d', result: { canvas_id: 30, node_id: 'n3d' } })],
      30,
      new Set(),
    )
    expect(stageBatch.hasStructureEdit).toBe(true)
  })
})

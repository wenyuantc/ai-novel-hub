import { describe, expect, it } from 'vitest'
import type { Task } from '../../../api/types'
import {
  applyTaskEventToNodeState,
  applyTaskEventToNodeStates,
  bindTaskToNodeStates,
  clearTaskNodeStates,
  canvasCapabilities,
  canFollowCanvasExportTask,
  canFollowCanvasTask,
  findPromoteTarget,
  isCurrentCanvasExportTask,
  isCurrentCanvasTask,
  matchTaskToNodeId,
  matchTaskToNodeIds,
  promoteTargetsForNode,
} from './taskState'
import type { CanvasNode, CanvasResult, CanvasSources } from './types'

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 42,
    task_key: '11111111-1111-4111-8111-111111111111',
    kind: 'drama.canvas',
    status: 'running',
    title: '画布节点生成',
    project_id: 1,
    chapter_id: null,
    character_id: null,
    plugin_scope: { series_id: 5, canvas_id: 9 },
    progress: 10,
    stage: '准备输入',
    error: '',
    retry_of_id: null,
    created_at: '2026-11-29T00:00:00Z',
    started_at: '2026-11-29T00:00:01Z',
    finished_at: null,
    ...overrides,
  } as Task
}

const sampleSources: CanvasSources = {
  looks: [
    {
      id: 11,
      character_id: 1,
      character_name: '林雾',
      name: '雨夜风衣',
      is_default: true,
      image_prompt: '',
      media_object_id: null,
    },
  ],
  scenes: [
    {
      id: 21,
      location: '废弃钟楼',
      time_of_day: '夜',
      image_prompt: '',
      media_object_id: null,
    },
  ],
  props: [
    {
      id: 31,
      name: '怀表',
      category: '随身物',
      image_prompt: '',
      media_object_id: null,
    },
  ],
  shots: [
    {
      id: 41,
      episode_id: 2,
      episode_number: 1,
      episode_title: '开场',
      position: 3,
      title: '推镜特写',
      video_prompt: '慢推镜头',
      media_object_id: null,
      poster_object_id: null,
      duration_ms: null,
    },
  ],
}

describe('画布节点任务状态更新', () => {
  it('按 plugin_scope 精准识别当前画布任务，并随流式与进度事件更新节点状态', () => {
    expect(isCurrentCanvasTask({ kind: 'drama.canvas', plugin_scope: { series_id: 5, canvas_id: 9 } }, 5, 9)).toBe(true)
    expect(isCurrentCanvasTask({ kind: 'drama.canvas', plugin_scope: { series_id: 5, canvas_id: 8 } }, 5, 9)).toBe(false)
    expect(isCurrentCanvasTask({ kind: 'drama.image', plugin_scope: { series_id: 5, canvas_id: 9 } }, 5, 9)).toBe(false)

    const t = makeTask()
    let state = applyTaskEventToNodeState(undefined, 'n1', { type: 'start', task: t })
    expect(state?.task.id).toBe(42)

    state = applyTaskEventToNodeState(state, 'n1', { type: 'snapshot', task: t, text: '细雨' })
    state = applyTaskEventToNodeState(state, 'n1', { type: 'delta', text: '斜织青石巷' })
    state = applyTaskEventToNodeState(state, 'n1', {
      type: 'progress',
      progress: { status: 'running', progress: 65, stage: '生成中' },
    })
    state = applyTaskEventToNodeState(state, 'n1', { type: 'reconnect' })
    expect(state?.streamText).toBe('细雨斜织青石巷')
    expect(state?.task.progress).toBe(65)
    expect(state?.task.stage).toBe('生成中')
    expect(state?.reconnecting).toBe(true)

    state = applyTaskEventToNodeState(state, 'n1', { type: 'reset' })
    expect(state?.streamText).toBe('')
  })

  it('擦除任务按画布作用域恢复，无AI编辑者可以追踪，查看者不可追踪', () => {
    const erase = makeTask({ kind: 'drama.canvas_video_erase' })
    expect(isCurrentCanvasTask(erase, 5, 9)).toBe(true)
    expect(isCurrentCanvasTask(erase, 5, 8)).toBe(false)
    expect(isCurrentCanvasTask(erase, 6, 9)).toBe(false)
    expect(isCurrentCanvasTask({ ...erase, plugin_scope: null }, 5, 9)).toBe(false)
    expect(canFollowCanvasTask(erase, { canEdit: true, canUseAI: false })).toBe(true)
    expect(canFollowCanvasTask(erase, { canEdit: false, canUseAI: true })).toBe(false)
    expect(canFollowCanvasTask(makeTask(), { canEdit: true, canUseAI: false })).toBe(false)
    expect(canFollowCanvasTask(makeTask(), { canEdit: true, canUseAI: true })).toBe(true)
    expect(canFollowCanvasTask(makeTask({ kind: 'drama.image' }), { canEdit: true, canUseAI: true })).toBe(false)

    // 视频画质增强任务含本地 FFmpeg 免费插帧模式：无 AI 权限的编辑者仍可追踪，查看者不可追踪
    const enhance = makeTask({ kind: 'drama.canvas_video_enhance' })
    expect(isCurrentCanvasTask(enhance, 5, 9)).toBe(true)
    expect(isCurrentCanvasTask(enhance, 5, 8)).toBe(false)
    expect(canFollowCanvasTask(enhance, { canEdit: true, canUseAI: false })).toBe(true)
    expect(canFollowCanvasTask(enhance, { canEdit: false, canUseAI: true })).toBe(false)
  })

  it('通过 latest_result.task_id 把后台活动任务匹配回对应节点', () => {
    const nodes = [
      { id: 'n1', latest_result: { task_id: 10 }, current_result: null },
      { id: 'n2', latest_result: { task_id: 42 }, current_result: null },
    ] as unknown as CanvasNode[]
    expect(matchTaskToNodeId(42, nodes)).toBe('n2')
    expect(matchTaskToNodeId(99, nodes)).toBeNull()
  })
})

describe('查看者权限隔离与存回目标筛选', () => {
  it('查看者隐藏所有编辑、生成、上传、存回控件且禁止拖动连线', () => {
    const viewer = canvasCapabilities({ canEdit: false, canUseAI: false })
    expect(viewer).toEqual({
      canEdit: false,
      canUseAI: false,
      canDragNodes: false,
      canConnectNodes: false,
      canAddNodes: false,
      canMutateNode: false,
      canGenerate: false,
      canUpload: false,
      canPromote: false,
    })

    const editorNoAI = canvasCapabilities({ canEdit: true, canUseAI: false })
    expect(editorNoAI.canDragNodes).toBe(true)
    expect(editorNoAI.canUpload).toBe(true)
    expect(editorNoAI.canGenerate).toBe(false)

    const editorWithAI = canvasCapabilities({ canEdit: true, canUseAI: true })
    expect(editorWithAI.canGenerate).toBe(true)
    expect(editorWithAI.canPromote).toBe(true)
  })

  it('存回目标对话框按图片与视频节点类型提供正确目标列表', () => {
    const imgGroups = promoteTargetsForNode('image', sampleSources)
    expect(imgGroups.map((g) => g.label)).toEqual(['角色造型', '场景', '道具'])
    expect(findPromoteTarget(imgGroups, 'look:11')).toMatchObject({
      target_type: 'look',
      target_id: 11,
    })
    expect(findPromoteTarget(imgGroups, 'shot:41')).toBeNull()

    const vidGroups = promoteTargetsForNode('video', sampleSources)
    expect(vidGroups.map((g) => g.label)).toEqual(['分镜'])
    expect(findPromoteTarget(vidGroups, 'shot:41')).toMatchObject({
      target_type: 'shot',
      target_id: 41,
    })

    expect(promoteTargetsForNode('text', sampleSources)).toEqual([])
  })
})


describe('派生视频擦除的双节点恢复与清理', () => {
  function videoNode(id: string, result: CanvasResult | null = null): CanvasNode {
    return {
      id, canvas_id: 9, group_id: null, type: 'video', x: 0, y: 0, width: null, height: null,
      ref_type: null, ref_id: null, text: '', settings: {}, current_result_id: null,
      current_result: null, latest_result: result, result_count: result ? 1 : 0, reference: null,
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    }
  }
  function eraseResult(fromNode: unknown): CanvasResult {
    return {
      id: 3, node_id: 'target', kind: 'video', text: '', media_object_id: null,
      poster_object_id: null, duration_ms: null, job_id: null, task_id: 42, status: 'generating',
      params: { from_node_id: fromNode }, error_message: '', source: 'edited',
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    }
  }

  it('从目标待完成结果恢复来源和目标，普通生成不读取擦除来源', () => {
    const nodes = [videoNode('source'), videoNode('target', eraseResult('source'))]
    expect(matchTaskToNodeIds(makeTask({ kind: 'drama.canvas_video_erase' }), nodes)).toEqual(['target', 'source'])
    expect(matchTaskToNodeIds(makeTask({ kind: 'drama.canvas_video_enhance' }), nodes)).toEqual(['target', 'source'])
    expect(matchTaskToNodeIds(makeTask(), nodes)).toEqual(['target'])
    expect(matchTaskToNodeIds(makeTask({ id: 99, kind: 'drama.canvas_video_erase' }), nodes)).toEqual([])
    expect(matchTaskToNodeIds(makeTask({ kind: 'drama.canvas_video_erase' }), [videoNode('target', eraseResult('target'))]))
      .toEqual(['target'])
    expect(matchTaskToNodeIds(makeTask({ kind: 'drama.canvas_video_erase' }), [videoNode('target', eraseResult('missing'))]))
      .toEqual(['target'])
    expect(matchTaskToNodeIds(makeTask({ kind: 'drama.canvas_video_erase' }), [videoNode('target', eraseResult(8))]))
      .toEqual(['target'])
  })

  it('一个任务的状态和事件同步到两端，终态或撤权同时清理且不影响其他任务', () => {
    const task = makeTask({ kind: 'drama.canvas_video_erase' })
    let states = bindTaskToNodeStates({}, task, ['source'])
    states = applyTaskEventToNodeStates(states, task, ['source'], { type: 'delta', text: '擦除处理中' })
    states = applyTaskEventToNodeStates(states, task, ['source'], {
      type: 'progress', progress: { status: 'running', stage: '保存视频', progress: 90 },
    })
    const nodeIds = matchTaskToNodeIds(task, [videoNode('source'), videoNode('target', eraseResult('source'))])
    states = bindTaskToNodeStates(states, task, nodeIds)
    expect(Object.keys(states).sort()).toEqual(['source', 'target'])
    for (const nodeId of nodeIds) {
      expect(states[nodeId]).toMatchObject({ nodeId, task: { id: task.id, progress: 90 }, streamText: '擦除处理中' })
    }
    states = applyTaskEventToNodeStates(states, task, nodeIds, { type: 'reconnect' })
    expect(states.source.reconnecting && states.target.reconnecting).toBe(true)
    const otherTask = makeTask({ id: 100 })
    states = bindTaskToNodeStates(states, otherTask, ['unrelated'])
    expect(clearTaskNodeStates(states, task)).toEqual({ unrelated: states.unrelated })
  })

  it('旧任务的迟到事件与清理不能污染或移除同整数ID的新实例', () => {
    const oldTask = makeTask({ kind: 'drama.canvas_video_erase' })
    const newTask = makeTask({ task_key: '22222222-2222-4222-8222-222222222222' })
    let states = bindTaskToNodeStates({}, oldTask, ['source', 'target'])
    states = bindTaskToNodeStates(states, newTask, ['source'])
    const changed = applyTaskEventToNodeStates(states, oldTask, ['source', 'target'], { type: 'stage', stage: '旧事件' })
    expect(changed.source.task).toEqual(newTask)
    expect(changed.target.task.stage).toBe('旧事件')
    expect(clearTaskNodeStates(changed, oldTask)).toEqual({ source: changed.source })
  })

  it('画布成片导出任务按 plugin_scope 精准匹配，且仅编辑者可恢复与追踪', () => {
    const exp = makeTask({ kind: 'drama.canvas_export', plugin_scope: { series_id: 5, canvas_id: 9 } })
    expect(isCurrentCanvasExportTask(exp, 5, 9)).toBe(true)
    expect(isCurrentCanvasExportTask(exp, 5, 8)).toBe(false)
    expect(isCurrentCanvasExportTask(exp, 6, 9)).toBe(false)
    expect(isCurrentCanvasExportTask(makeTask({ kind: 'drama.canvas' }), 5, 9)).toBe(false)
    expect(isCurrentCanvasExportTask({ kind: 'drama.canvas_export', plugin_scope: null }, 5, 9)).toBe(false)
    expect(canFollowCanvasExportTask({ canEdit: true })).toBe(true)
    expect(canFollowCanvasExportTask({ canEdit: false })).toBe(false)
  })
})

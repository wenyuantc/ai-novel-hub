import { describe, expect, it } from 'vitest'
import type { Task } from '../../../api/types'
import {
  applyTaskEventToNodeState,
  canvasCapabilities,
  findPromoteTarget,
  isCurrentCanvasTask,
  matchTaskToNodeId,
  promoteTargetsForNode,
} from './taskState'
import type { CanvasNode, CanvasSources } from './types'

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

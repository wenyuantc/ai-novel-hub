/** 画布任务状态与 UI 能力纯逻辑（供 Hook 与组件复用，便于直接单测）。 */

import type { Task, TaskProgress } from '../../../api/types'
import type { CanvasNode, CanvasSources, NodeType, RefType } from './types'

export interface NodeTaskState {
  nodeId: string
  task: Task
  streamText: string
  reconnecting: boolean
}

export interface CanvasCapabilities {
  canEdit: boolean
  canUseAI: boolean
  canDragNodes: boolean
  canConnectNodes: boolean
  canAddNodes: boolean
  canMutateNode: boolean
  canGenerate: boolean
  canUpload: boolean
  canPromote: boolean
}

export interface PromoteTargetOption {
  value: string
  label: string
  target_type: RefType
  target_id: number
}

export interface PromoteTargetGroup {
  label: string
  options: PromoteTargetOption[]
}

/** 仅认服务端 plugin_scope 投影匹配的画布任务。 */
export function isCurrentCanvasTask(
  task: Pick<Task, 'kind' | 'plugin_scope'>,
  seriesId: number,
  canvasId: number,
): boolean {
  const scope = task.plugin_scope
  return task.kind === 'drama.canvas' && scope?.series_id === seriesId && scope?.canvas_id === canvasId
}

/** 通过节点的 latest_result.task_id 把后端活动任务精确匹配回节点。 */
export function matchTaskToNodeId(taskId: number, nodes: readonly CanvasNode[]): string | null {
  for (const node of nodes) {
    if (node.latest_result?.task_id === taskId) return node.id
    if (node.current_result?.task_id === taskId) return node.id
  }
  return null
}

/** 根据任务实时事件更新单节点的任务状态（纯函数）。 */
export function applyTaskEventToNodeState(
  prev: NodeTaskState | undefined,
  nodeId: string,
  event:
    | { type: 'start'; task: Task }
    | { type: 'snapshot'; task: Task | null; text: string }
    | { type: 'delta'; text: string }
    | { type: 'reset' }
    | { type: 'stage'; stage: string }
    | { type: 'progress'; progress: TaskProgress }
    | { type: 'reconnect' },
): NodeTaskState | undefined {
  if (event.type === 'start') {
    return { nodeId, task: event.task, streamText: '', reconnecting: false }
  }
  if (!prev) return undefined
  switch (event.type) {
    case 'snapshot':
      return {
        ...prev,
        task: event.task ?? prev.task,
        streamText: event.text,
        reconnecting: false,
      }
    case 'delta':
      return {
        ...prev,
        streamText: prev.streamText + event.text,
      }
    case 'reset':
      return { ...prev, streamText: '' }
    case 'stage':
      return { ...prev, task: { ...prev.task, stage: event.stage } }
    case 'progress':
      return {
        ...prev,
        task: {
          ...prev.task,
          status: event.progress.status,
          progress: event.progress.progress,
          stage: event.progress.stage,
          queue_position:
            event.progress.queue_position !== undefined
              ? event.progress.queue_position
              : event.progress.status === 'queued'
                ? prev.task.queue_position
                : null,
        },
      }
    case 'reconnect':
      return { ...prev, reconnecting: true }
  }
}

/** 统一计算画布查看者 / 编辑者的交互能力开关。 */
export function canvasCapabilities(access: { canEdit: boolean; canUseAI: boolean }): CanvasCapabilities {
  const canEdit = Boolean(access.canEdit)
  const canUseAI = Boolean(access.canEdit && access.canUseAI)
  return {
    canEdit,
    canUseAI,
    canDragNodes: canEdit,
    canConnectNodes: canEdit,
    canAddNodes: canEdit,
    canMutateNode: canEdit,
    canGenerate: canUseAI,
    canUpload: canEdit,
    canPromote: canEdit,
  }
}

/** 按节点类型筛选合法的存回目标：图片→造型/场景/道具，视频→分镜，其他节点不可直接存回。 */
export function promoteTargetsForNode(
  nodeType: NodeType,
  sources: CanvasSources | null,
): PromoteTargetGroup[] {
  if (!sources || (nodeType !== 'image' && nodeType !== 'video')) return []
  if (nodeType === 'image') {
    const groups: PromoteTargetGroup[] = [
      {
        label: '角色造型',
        options: sources.looks.map((look) => ({
          value: `look:${look.id}`,
          label: `${look.character_name} · ${look.name}${look.is_default ? '（默认）' : ''}`,
          target_type: 'look',
          target_id: look.id,
        })),
      },
      {
        label: '场景',
        options: sources.scenes.map((scene) => ({
          value: `scene:${scene.id}`,
          label: scene.time_of_day ? `${scene.location}（${scene.time_of_day}）` : scene.location,
          target_type: 'scene',
          target_id: scene.id,
        })),
      },
      {
        label: '道具',
        options: sources.props.map((prop) => ({
          value: `prop:${prop.id}`,
          label: prop.category ? `${prop.name}（${prop.category}）` : prop.name,
          target_type: 'prop',
          target_id: prop.id,
        })),
      },
    ]
    return groups.filter((group) => group.options.length > 0)
  }
  const perEpisodeCount = new Map<number, number>()
  const shotOptions: PromoteTargetOption[] = sources.shots.map((shot) => {
    const seq = (perEpisodeCount.get(shot.episode_id) ?? 0) + 1
    perEpisodeCount.set(shot.episode_id, seq)
    return {
      value: `shot:${shot.id}`,
      label: `第 ${shot.episode_number} 集 · 第 ${seq} 镜${shot.title ? `：${shot.title}` : ''}`,
      target_type: 'shot',
      target_id: shot.id,
    }
  })
  return shotOptions.length > 0 ? [{ label: '分镜', options: shotOptions }] : []
}

export function findPromoteTarget(
  groups: readonly PromoteTargetGroup[],
  value: string,
): PromoteTargetOption | null {
  for (const group of groups) {
    const hit = group.options.find((item) => item.value === value)
    if (hit) return hit
  }
  return null
}

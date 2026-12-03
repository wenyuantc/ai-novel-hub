/**
 * 3D 导演台内嵌悬浮 AI 对话搭景面板纯状态机（零 three / React 依赖，支持 Vitest 单测）：
 * - 用户隔离会话存储键；
 * - 严格一次性、版本绑定的自动确认门禁（6 重守卫，防止 409 循环重试、旧会话误确认或覆盖手工草稿）；
 * - 严格区分「场景已应用」与「轮次已结束」两阶段状态投影；
 * - 可验证单步撤回守卫（比对 afterHash，防止盲目覆盖后续协作者或手工修改）。
 */

import type { AgentChange, AgentConversationDetail, Task } from '../../../../api/types'
import { isOpenTask } from '../../../../api/tasks'
import { canonicalJsonForHash, sanitizeStage3DSettings } from './schema'
import type { Stage3DSettings } from './types'

export const STAGE3D_AGENT_QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: '双人雨夜拔剑对峙',
    prompt: '帮我把当前 3D 舞台搭建为雨夜古街双人拔剑对峙场景，左前红衣侠客与右后蓝衣剑客相向持剑，加几根石柱与低角度过肩机位，并编排 3.6 秒冲刺挥砍格挡打斗动画。',
  },
  {
    label: '三人茶馆围桌谈判',
    prompt: '帮我重新搭建室内三人围桌谈判场景：中央一张方桌与三把椅子，三名角色围坐不同方位，增加一扇背景窗和两台过肩反打中景机位。',
  },
  {
    label: '走廊高速追逐闪避',
    prompt: '帮我把舞台搭成狭窄走廊追逐战：两侧墙体与立柱，前方角色奔跑回头、后方角色持匕首冲刺追击，配跟拍推轨运镜与 3.2 秒追逐闪避动画。',
  },
  {
    label: '角色持续跑动循环',
    prompt: '保留当前角色和道具，让第一个角色沿走廊持续快速跑动 4 秒，并给当前机位加上跟拍运镜。',
  },
]

export interface ActiveAutoApplyTurn {
  conversationId: number
  turnTaskId: number
  turnTaskKey: string
  sentDraftEpoch: number
  consumed: boolean
}

export type AutoConfirmDecision =
  | { action: 'confirm'; change: AgentChange }
  | { action: 'manual'; reason: string }
  | { action: 'wait' }

export interface Stage3DAppliedUndoRecord {
  changeId: number
  changeKey: string
  before: Stage3DSettings
  after: Stage3DSettings
  afterHash: string
  appliedRevision: number
}

export interface DockTurnStatus {
  phase: 'idle' | 'running' | 'applied_finishing' | 'paused_manual' | 'completed' | 'failed'
  inputBlocked: boolean
  label: string
}

export interface DockHistoryEntry {
  key: string
  kind: 'user' | 'status' | 'assistant'
  text: string
  statusTone?: 'success' | 'error' | 'processing' | 'pending'
  turnTaskId?: number | null
  turnTaskKey?: string | null
  change?: AgentChange
  summaryLine?: string
}

export function stage3dAgentStorageKey(
  userId: number | string | null | undefined,
  projectId: number,
  canvasId: number,
  nodeId: string,
): string {
  const uid = userId != null && String(userId).trim() ? String(userId).trim() : 'anon'
  return `stage3d_agent_conv:${uid}:${projectId}:${canvasId}:${nodeId}`
}

export function isMatchingStage3DDesignChange(
  change: AgentChange,
  canvasId: number,
  nodeId: string,
): boolean {
  if (change.tool_name !== 'drama_canvas_design_stage3d') return false
  const argCanvas = Number(change.arguments?.canvas_id ?? change.result?.canvas_id)
  const argNode = String(change.arguments?.node_id ?? change.result?.node_id ?? '')
  return argCanvas === canvasId && argNode === nodeId
}

export function extractStage3DPreviewDraft(
  change: AgentChange,
  canvasId: number,
  nodeId: string,
): Stage3DSettings | null {
  if (!isMatchingStage3DDesignChange(change, canvasId, nodeId)) return null
  const rawPreview = change.preview as unknown as Record<string, unknown> | null | undefined
  if (!rawPreview || typeof rawPreview !== 'object') return null
  const rawDraft = rawPreview.stage3d_draft
  if (!rawDraft || typeof rawDraft !== 'object') return null
  return sanitizeStage3DSettings(rawDraft)
}

export function extractStage3DSummaryLine(change: AgentChange): string | undefined {
  const rawResult = change.result as Record<string, unknown> | null | undefined
  if (rawResult && typeof rawResult.summary_line === 'string' && rawResult.summary_line.trim()) {
    return rawResult.summary_line.trim()
  }
  const rawPreview = change.preview as unknown as Record<string, unknown> | null | undefined
  if (rawPreview && typeof rawPreview.stage3d_summary_line === 'string' && rawPreview.stage3d_summary_line.trim()) {
    return rawPreview.stage3d_summary_line.trim()
  }
  return undefined
}

/**
 * 一次性版本绑定自动确认 6 重门禁：
 * 1. 仅限本轮主动发起的 activeTurn（绝不对重开弹窗恢复的历史提案自动确认）；
 * 2. 仍具写权限、未失权且期间无手工改动（currentDraftEpoch === sentDraftEpoch）；
 * 3. 本轮待确认提案数 === 1；
 * 4. tool_name === 'drama_canvas_design_stage3d'；
 * 5. 目标严格匹配当前 (canvasId, nodeId)；
 * 6. 尚未消费（consumed === false 且未进入 consumedChangeKeys），任何 409 / 失败后强制转为人工确认。
 */
export function evaluateAutoConfirmStage3DChange(params: {
  autoApplyEnabled: boolean
  writable: boolean
  lost: boolean
  conversationId: number | null
  canvasId: number
  nodeId: string
  activeTask: Task | null | undefined
  changes: readonly AgentChange[]
  activeTurn: ActiveAutoApplyTurn | null
  currentDraftEpoch: number
  consumedChangeKeys: ReadonlySet<string>
}): AutoConfirmDecision {
  const {
    autoApplyEnabled,
    writable,
    lost,
    conversationId,
    canvasId,
    nodeId,
    activeTask,
    changes,
    activeTurn,
    currentDraftEpoch,
    consumedChangeKeys,
  } = params

  if (!activeTask || activeTask.status !== 'paused') {
    return { action: 'wait' }
  }

  const proposed = changes.filter(
    (c) =>
      c.status === 'proposed' &&
      c.turn_task_id === activeTask.id &&
      c.turn_task_key === activeTask.task_key,
  )
  if (proposed.length === 0) {
    return { action: 'wait' }
  }

  if (!autoApplyEnabled || !writable || lost) {
    return { action: 'manual', reason: '请核对提案后点击应用到 3D 舞台' }
  }

  if (
    !activeTurn ||
    activeTurn.consumed ||
    conversationId === null ||
    activeTurn.conversationId !== conversationId ||
    activeTurn.turnTaskId !== activeTask.id ||
    activeTurn.turnTaskKey !== activeTask.task_key
  ) {
    return { action: 'manual', reason: '检测到历史或续跑阶段的新增提案，请人工确认后应用' }
  }

  if (currentDraftEpoch !== activeTurn.sentDraftEpoch) {
    return {
      action: 'manual',
      reason: 'AI 生成期间你已手动修改了 3D 舞台，已自动切换为人工确认，防止覆盖当前草稿',
    }
  }

  if (proposed.length !== 1) {
    return {
      action: 'manual',
      reason: `本轮包含 ${proposed.length} 条待确认提案，为安全起见已切换为人工确认`,
    }
  }

  const target = proposed[0]
  if (!isMatchingStage3DDesignChange(target, canvasId, nodeId)) {
    return {
      action: 'manual',
      reason: '提案涉及当前 3D 导演台之外的画布操作，请人工核对后再确认',
    }
  }

  if (
    !target.change_key ||
    !target.view_version ||
    consumedChangeKeys.has(target.change_key)
  ) {
    return {
      action: 'manual',
      reason: '该提案已尝试过自动应用或版本已变更，请重新核对后手动确认',
    }
  }

  return { action: 'confirm', change: target }
}

export function canVerifySingleStepUndo(
  record: Stage3DAppliedUndoRecord | null,
  currentStage3d: Stage3DSettings,
): { ok: boolean; reason?: string } {
  if (!record) {
    return { ok: false, reason: '暂无可撤回的 AI 搭景步骤' }
  }
  const currentHash = canonicalJsonForHash(sanitizeStage3DSettings(currentStage3d))
  if (currentHash !== record.afterHash) {
    return { ok: false, reason: '舞台已有后续变更，请使用画布撤销或手动调整' }
  }
  return { ok: true }
}

/**
 * 严格区分「3D 场景已应用」与「Agent 轮次已结束」两阶段状态投影：
 * confirm 成功后后端会恢复 paused 的 agent.turn 任务进入 running，此时必须保持 inputBlocked=true 直到终态。
 */
export function resolveDockTurnStatus(params: {
  activeTask: Task | null | undefined
  lastTask: Task | null | undefined
  changes: readonly AgentChange[]
  canvasId: number
  nodeId: string
  submitting: boolean
  confirming: boolean
  activeToolLabel?: string | null
}): DockTurnStatus {
  const { activeTask, lastTask, changes, canvasId, nodeId, submitting, confirming, activeToolLabel } = params

  if (submitting) {
    return { phase: 'running', inputBlocked: true, label: '正在发送搭景指令…' }
  }
  if (confirming) {
    return { phase: 'applied_finishing', inputBlocked: true, label: '正在应用 3D 场景方案…' }
  }

  if (activeTask && isOpenTask(activeTask.status)) {
    const turnChanges = changes.filter(
      (c) => c.turn_task_id === activeTask.id && c.turn_task_key === activeTask.task_key,
    )
    const hasAppliedStage = turnChanges.some(
      (c) => c.status === 'executed' && isMatchingStage3DDesignChange(c, canvasId, nodeId),
    )
    const hasProposed = turnChanges.some((c) => c.status === 'proposed')

    if (activeTask.status === 'paused' && hasProposed) {
      return { phase: 'paused_manual', inputBlocked: true, label: '等待确认 3D 场景方案' }
    }
    if (hasAppliedStage) {
      return {
        phase: 'applied_finishing',
        inputBlocked: true,
        label: '3D场景已应用，AI 正在收尾总结…',
      }
    }
    return {
      phase: 'running',
      inputBlocked: true,
      label: activeToolLabel ? `正在执行：${activeToolLabel}…` : 'AI 正在构思并搭建 3D 场景…',
    }
  }

  if (lastTask) {
    const turnChanges = changes.filter(
      (c) => c.turn_task_id === lastTask.id && c.turn_task_key === lastTask.task_key,
    )
    const hasAppliedStage = turnChanges.some(
      (c) => c.status === 'executed' && isMatchingStage3DDesignChange(c, canvasId, nodeId),
    )
    if (lastTask.status === 'failed' || lastTask.status === 'cancelled') {
      return {
        phase: 'failed',
        inputBlocked: false,
        label: hasAppliedStage ? '3D场景已应用（AI 总结被中断）' : '3D场景搭建失败',
      }
    }
    if (lastTask.status === 'succeeded' && hasAppliedStage) {
      return { phase: 'completed', inputBlocked: false, label: '3D场景搭建完成' }
    }
  }

  return { phase: 'idle', inputBlocked: false, label: '' }
}

/**
 * 将后端会话详情投影为 LibTV 风格的极简历史对话条目：
 * - 用户消息作为气泡；
 * - 每轮 3D 搭景变更按状态呈现「3D场景搭建完成 / 3D场景搭建失败 / 待确认」并附带简短说明。
 */
export function buildDockHistoryEntries(
  detail: AgentConversationDetail | null,
  canvasId: number,
  nodeId: string,
): DockHistoryEntry[] {
  if (!detail) return []
  const entries: DockHistoryEntry[] = []
  const changesByTurn = new Map<string, AgentChange[]>()
  for (const ch of detail.changes) {
    const k = `${ch.turn_task_id ?? 0}:${ch.turn_task_key ?? ''}`
    const list = changesByTurn.get(k) ?? []
    list.push(ch)
    changesByTurn.set(k, list)
  }

  const emittedChangeIds = new Set<number>()

  for (const msg of detail.messages) {
    if (msg.role === 'user' && msg.content.trim()) {
      entries.push({
        key: `msg-${msg.id}`,
        kind: 'user',
        text: msg.content.trim(),
        turnTaskId: msg.turn_task_id,
        turnTaskKey: msg.turn_task_key,
      })
      const turnKey = `${msg.turn_task_id ?? 0}:${msg.turn_task_key ?? ''}`
      const turnChanges = changesByTurn.get(turnKey) ?? []
      for (const ch of turnChanges) {
        if (emittedChangeIds.has(ch.id)) continue
        emittedChangeIds.add(ch.id)
        const isStage3d = isMatchingStage3DDesignChange(ch, canvasId, nodeId)
        const summaryLine = extractStage3DSummaryLine(ch)
        if (ch.status === 'executed') {
          entries.push({
            key: `ch-${ch.id}`,
            kind: 'status',
            text: isStage3d ? '3D场景搭建完成' : `已应用画布修改（${ch.tool_name}）`,
            statusTone: 'success',
            turnTaskId: ch.turn_task_id,
            turnTaskKey: ch.turn_task_key,
            change: ch,
            summaryLine,
          })
        } else if (ch.status === 'proposed') {
          entries.push({
            key: `ch-${ch.id}`,
            kind: 'status',
            text: isStage3d ? '待确认 3D 场景方案' : `待确认画布提案（${ch.tool_name}）`,
            statusTone: 'pending',
            turnTaskId: ch.turn_task_id,
            turnTaskKey: ch.turn_task_key,
            change: ch,
            summaryLine,
          })
        } else if (ch.status === 'failed' || ch.status === 'rejected') {
          entries.push({
            key: `ch-${ch.id}`,
            kind: 'status',
            text: '3D场景搭建失败',
            statusTone: 'error',
            turnTaskId: ch.turn_task_id,
            turnTaskKey: ch.turn_task_key,
            change: ch,
            summaryLine: ch.error || (ch.status === 'rejected' ? '已拒绝应用该方案' : undefined),
          })
        } else if (ch.status === 'undone') {
          entries.push({
            key: `ch-${ch.id}`,
            kind: 'status',
            text: '3D场景方案已撤回',
            statusTone: 'error',
            turnTaskId: ch.turn_task_id,
            turnTaskKey: ch.turn_task_key,
            change: ch,
          })
        }
      }
    } else if (msg.role === 'assistant' && msg.content.trim()) {
      entries.push({
        key: `msg-${msg.id}`,
        kind: 'assistant',
        text: msg.content.trim(),
        turnTaskId: msg.turn_task_id,
        turnTaskKey: msg.turn_task_key,
      })
    }
  }

  // 兜底：若存在尚未挂载到用户消息轮次的独立提案，追加展示
  for (const ch of detail.changes) {
    if (emittedChangeIds.has(ch.id)) continue
    emittedChangeIds.add(ch.id)
    const isStage3d = isMatchingStage3DDesignChange(ch, canvasId, nodeId)
    entries.push({
      key: `ch-orphan-${ch.id}`,
      kind: 'status',
      text:
        ch.status === 'executed'
          ? (isStage3d ? '3D场景搭建完成' : `已应用画布修改（${ch.tool_name}）`)
          : ch.status === 'proposed'
            ? (isStage3d ? '待确认 3D 场景方案' : `待确认提案（${ch.tool_name}）`)
            : '3D场景搭建失败',
      statusTone:
        ch.status === 'executed' ? 'success' : ch.status === 'proposed' ? 'pending' : 'error',
      turnTaskId: ch.turn_task_id,
      turnTaskKey: ch.turn_task_key,
      change: ch,
      summaryLine: extractStage3DSummaryLine(ch) ?? ch.error ?? undefined,
    })
  }

  return entries
}

// 后台任务：CRUD + 订阅（GET /tasks/{id}/stream，断线自动重连，snapshot 覆盖本地文本）

import { pluginTaskInfo } from '../plugins/catalog'
import { isAgentToolStart, isAgentToolEnd, readAgentChange } from './agentEvents'
import { ApiError, request, type CapturedProjectFailure, type QueryValue, type RequestOptions } from './client'
import { getSSE, isAbortError, readDetail, readText, StreamError } from './sse'
import type {
  AgentToolStart,
  AgentToolEnd,
  AgentChange,
  BatchChapterEnd,
  BookBatchEnd,
  BatchChapterStart,
  ContinueEvent,
  Task,
  TaskClearResult,
  TaskKind,
  CoreTaskKind,
  TaskListQuery,
  TaskOutput,
  TaskProgress,
  TaskStatus,
  WizardKind,
} from './types'

export interface TaskReviewIdentity { task_key: string; run_key: string; token: string }
export type TaskIdentity = Pick<Task, 'id' | 'task_key'>
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export function isTaskKey(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}
export function hasTaskIdentity(task: TaskIdentity | null | undefined): task is TaskIdentity & { task_key: string } {
  return !!task && Number.isSafeInteger(task.id) && task.id > 0 && isTaskKey(task.task_key)
}
function requireTaskIdentity(task: TaskIdentity): TaskIdentity & { task_key: string } {
  if (!hasTaskIdentity(task)) throw new Error('任务身份不可确认，请刷新列表后重新操作。')
  return { id: task.id, task_key: task.task_key }
}
function sameTask(result: Task, expected: TaskIdentity & { task_key: string }): Task {
  if (!result || result.id !== expected.id || result.task_key !== expected.task_key) throw new ApiError(409, '任务身份已变化，请刷新后重新确认。')
  return result
}
function reviewQuery(task: TaskIdentity & { task_key: string }, review?: TaskReviewIdentity) {
  if (review && review.task_key !== task.task_key) throw new Error('任务与提案身份不一致，请刷新后重新操作。')
  return { task_key: task.task_key }
}
export function taskReviewIdentity(task: Task, includeFinished = false): TaskReviewIdentity | undefined {
  const review = task.rich_review
  return review && (review.phase === 'awaiting_review' || includeFinished)
    ? { task_key: review.task_key, run_key: review.run_key, token: review.token } : undefined
}

export const taskApi = {
  list: (query: TaskListQuery = {}, options: Pick<RequestOptions, 'signal' | 'isCurrent' | 'editorActor'> = {}) =>
    request<Task[]>('/tasks', { ...options, query: { ...query } as Record<string, QueryValue> }),
  get: async (task: TaskIdentity, signal?: AbortSignal) => {
    const identity = requireTaskIdentity(task)
    return sameTask(await request<Task>(`/tasks/${identity.id}`, { query: reviewQuery(identity), signal }), identity)
  },
  output: async (task: TaskIdentity) => {
    const identity = requireTaskIdentity(task)
    return request<TaskOutput>(`/tasks/${identity.id}/output`, { query: reviewQuery(identity) })
  },
  cancel: async (task: TaskIdentity, review?: TaskReviewIdentity) => {
    const identity = requireTaskIdentity(task)
    return sameTask(await request<Task>(`/tasks/${identity.id}/cancel`, { method: 'POST', query: reviewQuery(identity, review), body: review }), identity)
  },
  retry: async (task: TaskIdentity) => {
    const identity = requireTaskIdentity(task)
    const result = await request<Task>(`/tasks/${identity.id}/retry`, { method: 'POST', query: reviewQuery(identity) })
    if (!hasTaskIdentity(result) || result.task_key === identity.task_key) throw new ApiError(409, '重试结果缺少新的任务身份，请刷新列表。')
    return result
  },
  /** 待审核 → 排队（同一任务从断点继续，202） */
  resume: async (task: TaskIdentity) => {
    const identity = requireTaskIdentity(task)
    return sameTask(await request<Task>(`/tasks/${identity.id}/resume`, { method: 'POST', query: reviewQuery(identity) }), identity)
  },
  /** 待审核 → 已完成（result.ended_early = true） */
  finish: async (task: TaskIdentity, review?: TaskReviewIdentity) => {
    const identity = requireTaskIdentity(task)
    return sameTask(await request<Task>(`/tasks/${identity.id}/finish`, { method: 'POST', query: reviewQuery(identity, review), body: review }), identity)
  },
  remove: async (task: TaskIdentity, review?: TaskReviewIdentity) => {
    const identity = requireTaskIdentity(task)
    return request<void>(`/tasks/${identity.id}`, { method: 'DELETE', query: { ...reviewQuery(identity, review),
      ...(review ? { run_key: review.run_key, token: review.token } : {}) } })
  },
  /**
   * 拆书反推（book.import）因失败暂停时跳过当前步骤并继续（202，同一任务）：通读批次不写摘要、汇总改用代码合并结果。
   * 路径在 /book-imports 下；放在这里是因为任务面板在入口 chunk 中，不能引用拆书页的 api/bookImport.ts
   */
  skipBookImport: async (task: TaskIdentity) => {
    const identity = requireTaskIdentity(task)
    return sameTask(await request<Task>(`/book-imports/tasks/${identity.id}/skip`, { method: 'POST', query: reviewQuery(identity) }), identity)
  },
  /** 清理已结束任务（DELETE 带查询参数，api.del 不支持 query） */
  clearFinished: (projectId?: number) =>
    request<TaskClearResult>('/tasks', { method: 'DELETE', query: { finished: true, project_id: projectId } }),
}

/** 活动 = 排队 + 运行中（被调度、占并发名额、可实时订阅） */
export function isActiveTask(status: TaskStatus): boolean {
  return status === 'queued' || status === 'running'
}

/** 未结束 = 活动 + 待审核（任务面板「进行中」、批量唯一性；与后端 OPEN_TASK_STATUSES 一致） */
export function isOpenTask(status: TaskStatus): boolean {
  return isActiveTask(status) || status === 'paused'
}

/** 会改写章节正文、创建即抢占 generating 的任务（章节编辑器按同一方式接上并只读） */
export const CHAPTER_WRITE_KINDS: readonly TaskKind[] = ['chapter.generate', 'chapter.polish', 'chapter.revise']

export function isChapterWriteKind(kind: TaskKind): boolean {
  return CHAPTER_WRITE_KINDS.includes(kind)
}

/**
 * 协作者可实时订阅的任务类型（与后端 stream_evidence 白名单一致）：单章、分析、批量、向导、大纲、实体、
 * 一致性检查、修改影响评估与项目智能体。
 * 知识库索引、拆书等对协作者订阅返回 404，只展示状态与详情，不发起订阅。
 */
export const COLLABORATOR_STREAM_KINDS: readonly TaskKind[] = [
  'chapter.generate', 'chapter.polish', 'chapter.revise', 'chapter.analyze', 'chapter.batch', 'scene.restructure',
  'wizard.outline', 'wizard.characters', 'wizard.world', 'wizard.careers',
  'outline.continue', 'outline.expand',
  'character.generate', 'organization.generate', 'career.generate', 'relations.parse', 'relations.generate',
  'consistency.check', 'consistency.impact',
  'agent.turn',
  'reader.tts_synthesize', 'reader.audiobook_export',
]

/** 作者（及个人任务）可订阅全部类型；协作者只订阅白名单内类型。 */
export function canStreamTask(kind: TaskKind, isCollaborator: boolean): boolean {
  return !isCollaborator || COLLABORATOR_STREAM_KINDS.includes(kind) || pluginTaskInfo(kind)?.collaboratorStream === true
}

/** 只有失败、已取消、已中断的任务可以重试（与后端一致） */
export function canRetryTask(status: TaskStatus): boolean {
  return status === 'failed' || status === 'cancelled' || status === 'interrupted'
}

export const TASK_STATUS: Record<TaskStatus, { label: string; color: string }> = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '运行中', color: 'processing' },
  paused: { label: '待审核', color: 'gold' },
  succeeded: { label: '已完成', color: 'success' },
  failed: { label: '失败', color: 'error' },
  cancelled: { label: '已取消', color: 'warning' },
  interrupted: { label: '已中断', color: 'magenta' },
}

export const TASK_KIND_LABELS: Record<CoreTaskKind, string> = {
  'ai.video_probe': '视频测试生成',
  'chapter.generate': 'AI 生成',
  'chapter.polish': 'AI 润色',
  'wizard.outline': '大纲向导',
  'wizard.characters': '角色向导',
  'wizard.world': '世界观向导',
  'character.generate': 'AI 生成角色',
  'organization.generate': 'AI 生成组织',
  'relations.parse': '解析旧关系',
  'relations.generate': 'AI 生成关系',
  'career.generate': 'AI 生成职业',
  'wizard.careers': '职业体系向导',
  'chapter.analyze': '章节分析',
  'chapter.revise': '按建议重写',
  'scene.restructure': 'AI 场景拆并建议',
  'outline.continue': 'AI 续写大纲',
  'outline.expand': 'AI 展开细纲',
  'chapter.batch': '批量生成',
  'kb.index': '建索引',
  'book.import': '拆书反推',
  'agent.turn': '项目智能体',
  'consistency.check': '一致性检查',
  'consistency.impact': '修改影响评估',
  'reader.tts_synthesize': '阅读器语音合成',
  'reader.audiobook_export': '有声书导出',
}

export function isCoreTaskKind(kind: string): kind is CoreTaskKind {
  return Object.hasOwn(TASK_KIND_LABELS, kind)
}

export function taskKindLabel(kind: string): string {
  return isCoreTaskKind(kind) ? TASK_KIND_LABELS[kind] : (pluginTaskInfo(kind)?.label ?? '其他任务')
}

/** 「排队中，前面还有 N 个」 */
export function queueLabel(task: Pick<Task, 'status' | 'queue_position'>): string {
  if (task.status !== 'queued') return ''
  if (task.queue_position === null || task.queue_position === undefined) return '排队中'
  return task.queue_position === 0 ? '排队中，下一个执行' : `排队中，前面还有 ${task.queue_position} 个任务`
}

/** 章节编辑器打开分析面板的查询串 */
export const ANALYSIS_PANEL_QUERY = 'panel=analysis'
export const SCENE_RESTRUCTURE_TASK_QUERY = 'restructure_task'

/**
 * 任务面板「跳转」目标：无实例证明的章节任务 → 章节列表；向导任务 → 向导页对应步骤；
 * 角色生成 / 旧关系解析 → 角色页；组织生成 → 组织页；职业生成 → 职业页；大纲续写 / 展开 → 大纲页；批量生成 → 章节页；
 * 建索引（文档 / 重建 / 记忆向量）→ 知识库页；拆书反推 → 项目概览；一致性检查 → 一致性检查页；
 * 修改影响评估 → 一致性检查页的「修改影响」页签：评估任务本身不带章节（后端 Task.chapter_id 恒为空），带上任务 id，
 * 由页面在「修改影响」概览里按进行中的评估或最近一次评估的任务找到对应章节。无法定位时为 null。
 */
export function taskLink(task: Pick<Task, 'kind' | 'project_id' | 'chapter_id'> & Partial<Pick<Task, 'scene_id' | 'id' | 'task_key'>>): string | null {
  if (task.project_id === null) return null
  const base = `/projects/${task.project_id}`
  switch (task.kind) {
    case 'chapter.generate':
    case 'chapter.polish':
    case 'chapter.analyze':
    case 'chapter.revise':
      // 当前 TaskOut 的章节 / 场景整数 ID 未绑定实例证明，只能导航到章节列表。
      return task.chapter_id === null ? null : `${base}/chapters`
    case 'scene.restructure':
      // 打开提案须按不可复用的任务身份向服务端核对章节与场景范围。
      return task.chapter_id !== null && isTaskKey(task.task_key)
        ? `${base}/chapters/${task.chapter_id}?${SCENE_RESTRUCTURE_TASK_QUERY}=${task.task_key}` : null
    case 'character.generate':
    case 'relations.parse':
      return `${base}/characters`
    case 'relations.generate':
      return `${base}/relationships`
    case 'organization.generate':
      return `${base}/organizations`
    case 'career.generate':
      return `${base}/careers`
    case 'outline.continue':
    case 'outline.expand':
      return `${base}/outlines`
    case 'chapter.batch':
      return `${base}/chapters`
    case 'kb.index':
      return `${base}/knowledge`
    case 'agent.turn':
      return `${base}/overview?agent=open`
    case 'book.import':
      return `${base}/overview`
    case 'consistency.check':
      return `${base}/consistency`
    case 'consistency.impact':
      if (task.chapter_id !== null) return `${base}/consistency?tab=impact&chapter=${task.chapter_id}`
      return `${base}/consistency?tab=impact${task.id === undefined ? '' : `&task=${task.id}`}`
    case 'reader.tts_synthesize':
    case 'reader.audiobook_export':
      return `${base}/read${task.chapter_id !== null ? `/${task.chapter_id}` : ''}`
    case 'wizard.outline':
    case 'wizard.characters':
    case 'wizard.world':
    case 'wizard.careers':
      return `${base}/wizard?kind=${task.kind.slice('wizard.'.length)}`
    default:
      return null
  }
}

/** 向导类型 → 任务 kind */
export function wizardTaskKind(kind: WizardKind): TaskKind {
  return `wizard.${kind}`
}

// ---------------- 订阅 ----------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readTask(data: unknown): Task | null {
  if (!isRecord(data) || !isRecord(data.task)) return null
  const t = data.task
  return typeof t.id === 'number' && typeof t.status === 'string' ? (t as unknown as Task) : null
}

export function isContinueEvent(data: unknown): data is ContinueEvent {
  if (!isRecord(data)) return false
  return typeof data.round === 'number' && typeof data.words === 'number' && typeof data.target === 'number'
}

function isProgress(data: unknown): data is TaskProgress {
  return isRecord(data) && typeof data.status === 'string' && typeof data.progress === 'number'
}

export function isBatchChapterStart(data: unknown): data is BatchChapterStart {
  return isRecord(data) && typeof data.index === 'number' && typeof data.chapter_id === 'number'
}

export function isBatchChapterEnd(data: unknown): data is BatchChapterEnd {
  return (
    isRecord(data) &&
    typeof data.index === 'number' &&
    isRecord(data.item) &&
    typeof data.item.chapter_id === 'number' &&
    typeof data.item.state === 'string'
  )
}

export function isBookBatchEnd(data: unknown): data is BookBatchEnd {
  return isRecord(data) && typeof data.index === 'number' && typeof data.total === 'number' && typeof data.state === 'string'
}

/**
 * 订阅终止结果：成功带 result（章节 {chapter, warning?}；向导 {kind, items}）；待审核（多步任务到达审核点）带 paused 载荷；
 * 否则带中文 detail。
 * 收据受限收尾（E5-d）：内容已保存但执行授权或设置已变化，结果未发布——仍是成功终态，result 为 null，
 * unpublished=true 并带固定说明 detail（如「正文已保存，请刷新后查看」），调用方应重新读取而不是使用 result。
 */
export type TaskEnd =
  | { status: 'succeeded'; task: Task | null; result: unknown; unpublished?: false }
  | { status: 'succeeded'; task: Task | null; result: null; unpublished: true; detail: string }
  | { status: 'paused'; task: Task | null; result: unknown }
  | { status: 'failed' | 'cancelled' | 'interrupted'; task: Task | null; detail: string }

export interface TaskStreamHandlers {
  /** 每次（重）连接后的第一帧：用 text 覆盖本地已累积文本；task 极少数情况下为 null */
  onSnapshot?: (task: Task | null, text: string) => void
  onDelta?: (text: string) => void
  onContinue?: (e: ContinueEvent) => void
  onProgress?: (p: TaskProgress) => void
  /** 多步任务开始新的一步：清空本地已累积文本 */
  onReset?: () => void
  /** 阶段文案（引擎目前经 progress 推送；直接收到 stage 事件时也处理） */
  onStage?: (stage: string) => void
  /** 批量生成：某章开始 / 结束 */
  onChapterStart?: (e: BatchChapterStart) => void
  onChapterEnd?: (e: BatchChapterEnd) => void
  /** 拆书反推：通读某批结束 */
  onBatchEnd?: (e: BookBatchEnd) => void
  /** 项目智能体工具步骤与提案（不可信载荷先收窄） */
  onToolStart?: (e: AgentToolStart) => void
  onToolEnd?: (e: AgentToolEnd) => void
  onProposal?: (change: AgentChange) => void
  onExecuted?: (change: AgentChange) => void
  /** 连接断开、即将第 attempt 次重连 */
  onReconnect?: (attempt: number, delayMs: number) => void
  /** 仅作用域仍有效时：作品任务的访问失败，调用方应丢弃已缓存的输出。 */
  onProjectAccessDenied?: () => void
}

export interface SubscribeOptions {
  /** 连续失败的最大重连次数，默认 8（收到 snapshot 且连接存活满 stableMs 才清零） */
  maxRetries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  /** 连接收到 snapshot 后至少存活多久才算「稳定」并清零失败计数，默认 5000 ms；防止「连上即断」时无限 ~1s 重连 */
  stableMs?: number
  /** 测试注入 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  /** 由已验证的初始任务及当前作品作用域捕获，跨重连保持不变。 */
  projectFailure?: CapturedProjectFailure | null
}

/** 第 attempt（从 1 起）次重连前的等待：指数退避，封顶 maxDelayMs */
export function reconnectDelay(attempt: number, baseDelayMs = 1000, maxDelayMs = 15000): number {
  return Math.min(baseDelayMs * 2 ** Math.max(0, attempt - 1), maxDelayMs)
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 网络错误、5xx、非流式响应、流意外结束可以重连；4xx（401/404 等）不重连 */
function isRetryable(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0 || err.status >= 500 || err.status < 400
  return err instanceof StreamError || err instanceof TypeError
}

/**
 * 订阅任务直到结束（done / error）或待审核（paused）。断线按指数退避自动重连，重连后的 snapshot 覆盖本地文本。
 * 中止（signal）抛 AbortError，只断开订阅，不影响任务；4xx 抛 ApiError；重连耗尽抛最后一次错误。
 */
export async function subscribeTask(
  task: TaskIdentity,
  handlers: TaskStreamHandlers,
  signal?: AbortSignal,
  options: SubscribeOptions = {},
): Promise<TaskEnd> {
  // 捕获最初可证明的任务身份：重连和消息处理都不得从当前整数 ID 推测新身份。
  const identity = requireTaskIdentity(task)
  const {
    maxRetries = 8,
    baseDelayMs = 1000,
    maxDelayMs = 15000,
    stableMs = 5000,
    sleep = abortableSleep,
    now = Date.now,
    projectFailure = null,
  } = options
  const handshakeScope = projectFailure && {
    isCurrent: projectFailure.isCurrent,
    refresh: () => {
      if (!projectFailure.isCurrent()) return
      handlers.onProjectAccessDenied?.()
      if (projectFailure.isCurrent()) projectFailure.refresh()
    },
  }
  // 协作者受控流的 permission_denied 可能来自已知窗口（领取瞬间等待超时、单帧租约超时、收据收尾后的在途帧），
  // 先核对详情再重订阅一次；第二次拒绝或详情不可读时按原错误处理。作者流不会收到该帧，行为不变。
  let deniedRetried = false
  const denied = (data: Record<string, unknown>): TaskEnd => {
    if (projectFailure) {
      handlers.onProjectAccessDenied?.()
      if (projectFailure.isCurrent()) projectFailure.refresh()
      throw new ApiError(403, readDetail(data), data)
    }
    return { status: 'failed', task: null, detail: readDetail(data) }
  }
  let failures = 0
  for (;;) {
    const holder: { end: TaskEnd | null; denied: Record<string, unknown> | null } = { end: null, denied: null }
    // 降级后的同一条连接可持续推送快照；连接的稳定时长从首帧快照起算。
    let firstSnapshotAt: number | null = null
    try {
      if (projectFailure && !projectFailure.isCurrent()) throw new DOMException('aborted', 'AbortError')
      await getSSE(
        `/tasks/${identity.id}/stream?task_key=${encodeURIComponent(identity.task_key)}`,
        {
          onMessage: (msg) => {
            if (holder.end || holder.denied) return
            if (projectFailure && !projectFailure.isCurrent()) throw new DOMException('aborted', 'AbortError')
            let data: unknown
            try {
              data = JSON.parse(msg.data)
            } catch {
              return
            }
            if (isRecord(data) && data.task != null) {
              const received = readTask(data)
              if (!received || received.id !== identity.id || received.task_key !== identity.task_key) {
                throw new ApiError(409, '任务身份已变化，请刷新后重新打开。')
              }
            }
            switch (msg.event) {
              case 'snapshot':
                firstSnapshotAt ??= now()
                handlers.onSnapshot?.(readTask(data), readText(data))
                break
              case 'delta': {
                const text = readText(data)
                if (text) handlers.onDelta?.(text)
                break
              }
              case 'continue':
                if (isContinueEvent(data)) handlers.onContinue?.(data)
                break
              case 'progress':
                if (isProgress(data)) handlers.onProgress?.(data)
                break
              case 'reset':
                handlers.onReset?.()
                break
              case 'stage':
                if (isRecord(data) && typeof data.stage === 'string') handlers.onStage?.(data.stage)
                break
              case 'chapter_start':
                if (isBatchChapterStart(data)) handlers.onChapterStart?.(data)
                break
              case 'chapter_end':
                if (isBatchChapterEnd(data)) handlers.onChapterEnd?.(data)
                break
              case 'batch_end':
                if (isBookBatchEnd(data)) handlers.onBatchEnd?.(data)
                break
              case 'tool_start':
                if (isAgentToolStart(data)) handlers.onToolStart?.(data)
                break
              case 'tool_end':
                if (isAgentToolEnd(data)) handlers.onToolEnd?.(data)
                break
              case 'proposal':
              case 'executed': {
                const change = readAgentChange(data)
                if (change) {
                  if (change.turn_task_id !== identity.id || change.turn_task_key !== identity.task_key) {
                    throw new ApiError(409, '提案所属任务已变化，请刷新后重新确认。')
                  }
                  if (msg.event === 'proposal') handlers.onProposal?.(change)
                  else handlers.onExecuted?.(change)
                }
                break
              }
              case 'paused':
                holder.end = { status: 'paused', task: readTask(data), result: isRecord(data) ? data.result : null }
                break
              case 'done':
                holder.end = isRecord(data) && data.unpublished === true
                  ? { status: 'succeeded', task: readTask(data), result: null, unpublished: true, detail: typeof data.detail === 'string' && data.detail ? data.detail : '结果已保存，请刷新后查看' }
                  : { status: 'succeeded', task: readTask(data), result: isRecord(data) ? data.result : null }
                break
              case 'error': {
                if (isRecord(data) && data.code === 'permission_denied') {
                  if (!deniedRetried) {
                    holder.denied = data
                    return false
                  }
                  holder.end = denied(data)
                  return false
                }
                const task = readTask(data)
                const st = task?.status
                const status = st === 'cancelled' || st === 'interrupted' ? st : 'failed'
                holder.end = { status, task, detail: readDetail(data) }
                break
              }
            }
            // 终态已经齐备，无需等待 HTTP 连接关闭（部分浏览器 / 代理可能保持连接）。
            if (holder.end) return false
          },
        },
        signal,
        handshakeScope,
      )
      if (holder.end) return holder.end
      if (holder.denied) {
        const data = holder.denied
        deniedRetried = true
        let fresh: Task | null = null
        try {
          fresh = await taskApi.get(identity, signal)
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err
        }
        if (projectFailure && !projectFailure.isCurrent()) throw new DOMException('aborted', 'AbortError')
        // 详情 403/404/身份变化或读取失败：不重订阅，按原 permission_denied 处理。
        if (!fresh) return denied(data)
        const delay = reconnectDelay(1, baseDelayMs, maxDelayMs)
        handlers.onReconnect?.(1, delay)
        await sleep(delay, signal)
        continue
      }
      throw new StreamError('连接意外中断')
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err
      if (!isRetryable(err)) throw err
      // 稳定连接（snapshot 后存活满 stableMs）之后的断开视为新一轮故障，计数清零；否则继续累计并退避
      if (firstSnapshotAt !== null && now() - firstSnapshotAt >= stableMs) failures = 0
      if (failures >= maxRetries) throw err
      failures += 1
      const delay = reconnectDelay(failures, baseDelayMs, maxDelayMs)
      handlers.onReconnect?.(failures, delay)
      await sleep(delay, signal)
    }
  }
}

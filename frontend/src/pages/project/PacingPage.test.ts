import { createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { analysisApi } from '../../api/analysis'
import { ApiError, setUnauthorizedHandler } from '../../api/client'
import type { AnalysisTrendItem, ProjectAnalysisTrends } from '../../api/types'
import { studioNavigation } from '../../components/StudioNavigation'
import AnalysisPreviewDrawer from '../../components/pacing/AnalysisPreviewDrawer'
import { ChapterTip } from '../../components/pacing/PacingViewport'
import { isPacingAccessDenied, submitPendingAnalysis, usePacingTrends } from '../../components/pacing/usePacingTrends'
import { useAIModelSource } from '../../hooks/useAIModelSource'
import ChaptersPanel from './ChaptersPanel'
import PacingPage from './PacingPage'

const access = vi.hoisted(() => ({
  ready: true, role: 'owner', isCollaborator: false, canRead: true, canUseAI: true, canEdit: true,
  canUseAINow: () => true, canReadNow: () => true,
}))
vi.mock('../../hooks/useProjectAccess', () => ({ useProjectAccess: () => access }))
vi.mock('../../hooks/useProjectId', () => ({ useProjectId: () => 42 }))
vi.mock('../../hooks/useAIModelSource', () => ({ useAIModelSource: vi.fn() }))
vi.mock('../../components/pacing/usePacingTrends', async (original) => ({
  ...await original<typeof import('../../components/pacing/usePacingTrends')>(), usePacingTrends: vi.fn(),
}))
// Node 下不挂载 Portal，仍渲染真实页头、详情与底部操作。
vi.mock('antd', async (original) => {
  const actual = await original<typeof import('antd')>()
  return {
    ...actual,
    Drawer: ({ open, title, children, footer }: { open: boolean; title: ReactNode; children: ReactNode; footer: ReactNode }) =>
      open ? createElement('section', null, title, children, footer) : null,
  }
})

const item: AnalysisTrendItem = {
  chapter_id: 10, chapter_no: 2, title: '孤舟问渡', chapter_status: 'draft', word_count: 900,
  volume_no: null, volume_title: '', is_empty: false, status: 'none', latest_analysis_id: null,
  analyzed_at: null, active_task_id: null, scores: null, metrics_source: 'live',
  metrics: { dialogue_ratio: 0.08, words: 900, avg_paragraph_chars: 45, paragraphs: 20 },
  hooks: [], hook_count: 0, strongest_hook: null, conflict_level: null, conflict_types: [], emotion: null,
  summary: '', suggestion_count: 0,
}
const data: ProjectAnalysisTrends = {
  volumes: [], unassigned_chapter_count: 1, items: [item],
  summary: { total_chapters: 1, empty_chapters: 0, analyzed_chapters: 0, stale_chapters: 0,
    unanalyzed_chapters: 1, analyzing_chapters: 0, pending_analyze_chapters: 1 },
}

function load(trends: ProjectAnalysisTrends | undefined, error?: unknown) {
  vi.mocked(usePacingTrends).mockReturnValue({
    data: trends, error, denied: isPacingAccessDenied(error), volumes: trends?.volumes ?? [],
    unassigned: trends?.unassigned_chapter_count ?? 0, refreshing: false, refresh: vi.fn(),
  })
}
function render(child: ReactNode, search = '') {
  return renderToStaticMarkup(createElement(StaticRouter, { location: '/projects/42/pacing' + search }, child))
}
function page(search = '') {
  return render(createElement(PacingPage), search)
}
function drawer(changes: Partial<AnalysisTrendItem>, props: Partial<ComponentProps<typeof AnalysisPreviewDrawer>> = {}) {
  return render(createElement(AnalysisPreviewDrawer, {
    item: { ...item, ...changes }, pid: 42, onClose: vi.fn(), canReadNow: () => true,
    canUseAI: access.canUseAI, onAnalyze: vi.fn(), disabled: false, submittingId: null, ...props,
  }))
}
function role(name: 'admin' | 'viewer' | 'editor' | 'owner') {
  Object.assign(access, {
    ready: true, canRead: true, role: name, isCollaborator: name === 'editor' || name === 'viewer',
    canUseAI: name === 'owner' || name === 'editor', canEdit: name !== 'viewer',
  })
}

beforeEach(() => {
  role('owner')
  load(data)
  vi.mocked(useAIModelSource).mockReturnValue('own')
})
afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  setUnauthorizedHandler(null)
})

describe('趋势请求', () => {
  it('统一客户端 GET 传递筛选、会话和取消信号，空参数不产生尾问号', async () => {
    const fetcher = vi.fn(async () => Response.json(data))
    vi.stubGlobal('fetch', fetcher)
    const controller = new AbortController()
    expect(await analysisApi.trends(42, { volume_no: 3, from_chapter_no: 2, to_chapter_no: 12 }, controller.signal))
      .toEqual(data)
    expect(fetcher).toHaveBeenCalledWith('/api/v1/projects/42/analysis/trends?volume_no=3&from_chapter_no=2&to_chapter_no=12',
      expect.objectContaining({ credentials: 'include', method: 'GET', signal: controller.signal }))
    await analysisApi.trends(42, { unassigned: true })
    await analysisApi.trends(42)
    expect(fetcher).toHaveBeenCalledWith('/api/v1/projects/42/analysis/trends?unassigned=true', expect.anything())
    expect(fetcher).toHaveBeenCalledWith('/api/v1/projects/42/analysis/trends', expect.anything())
  })
  it('已失效的请求仍返回 ApiError，但迟到的 401 不影响新会话', async () => {
    const logout = vi.fn()
    setUnauthorizedHandler(logout)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ detail: '会话过期' }, { status: 401 })))
    await expect(analysisApi.trends(42, undefined, undefined, () => false)).rejects.toMatchObject({ status: 401, detail: '会话过期' })
    expect(logout).not.toHaveBeenCalled()
  })
})

describe('双入口与只读边界', () => {
  it.each(['owner', 'editor', 'viewer', 'admin'] as const)('%s 导航与章节快捷按钮使用相同权限', (name) => {
    role(name)
    const allowed = access.canRead && (access.role === 'owner' || access.isCollaborator)
    const groups = studioNavigation(42, true, access.canUseAI, allowed)
    const group = groups.find((g) => g.title === '写作与校验')
    const html = render(createElement(ChaptersPanel))
    if (name === 'admin') {
      expect(groups.flatMap((g) => g.items).map((nav) => nav.label)).not.toContain('节奏看板')
      expect(html).not.toContain('节奏看板')
    } else {
      const pos = group?.items.findIndex((nav) => nav.label === '章节') ?? -1
      expect(pos).toBeGreaterThanOrEqual(0)
      expect(group?.items[pos + 1]).toMatchObject({ label: '节奏看板', to: '/projects/42/pacing' })
      expect(html).toContain('节奏看板')
    }
  })
  it('权限加载时、纯代管管理员以及已失读权限都不会挂载趋势请求', () => {
    access.ready = false
    expect(page()).toContain('ant-skeleton')
    role('admin')
    expect(page()).toContain('当前管理模式不展示作品分析记录')
    role('viewer')
    access.canRead = false
    expect(page()).toContain('仅作品作者与协作者可查看 AI 分析趋势。')
    expect(usePacingTrends).not.toHaveBeenCalled()
  })
  it('在途 404 撤下已显示的章节，网络错误保留重试入口', () => {
    load(data, new ApiError(404, '分析结果不存在'))
    const denied = page()
    expect(denied).toContain('返回作品概览')
    expect(denied).not.toContain(item.title)
    load(undefined, new ApiError(0, '网络错误'))
    expect(page()).toContain('网络错误')
    expect(page()).not.toContain('还没有章节可分析')
  })
  it('查看者可看实时文风、异常和只读抽屉，两处均无分析操作', () => {
    role('viewer')
    const html = page()
    expect(html).toContain('尚无 AI 评分数据，当前已显示基于正文的客观文风指标。')
    expect(html).toContain('aria-label="对白占比"')
    expect(html).toContain('本地实时测算')
    expect(html).toContain('对白偏少')
    expect(html).toContain('章末钩子索引色带')
    expect(html).not.toContain('补跑待分析')
    expect(html).not.toContain('当前为查看者')
    const preview = drawer({})
    expect(preview).toContain('阅读本章')
    expect(preview).toContain('打开编辑器')
    expect(preview).not.toContain('立即分析')
    expect(drawer({ status: 'stale' })).not.toContain('重新分析')
  })
  it('作者可补跑，筛选后明确补跑针对全书，深链只传合法字段', () => {
    expect(page()).toContain('补跑待分析 (1)')
    expect(page('?volume=3&unassigned=true&to=5')).toContain('补跑待分析（全书）')
    expect(usePacingTrends).toHaveBeenLastCalledWith(42, { volume_no: 3, to_chapter_no: 5 }, expect.any(Function))
    vi.mocked(useAIModelSource).mockReturnValue('none')
    expect(page()).toContain('尚未配置对话模型')
    expect(page()).toContain('href="/settings/ai"')
    role('editor')
    expect(page()).toContain('作者未授权使用共享模型，暂不可发起分析。')
  })
  it('区分作品没有章节与筛选没有匹配', () => {
    load({ ...data, items: [], summary: { ...data.summary, total_chapters: 0 } })
    expect(page()).toContain('前往章节')
    expect(page('?from=30')).toContain('当前筛选范围内没有章节')
  })
  it('评分轨默认三条主线，缺失数据不串接，只有一个键盘入口', () => {
    const items = [1, 2, 3].map((n): AnalysisTrendItem => ({
      ...item, chapter_id: n, chapter_no: n, status: 'analyzed', latest_analysis_id: n,
      scores: { overall: 7, pacing: 8, engagement: 5, coherence: 7 }, conflict_level: 4, metrics_source: 'analysis',
    }))
    load({ ...data, items, summary: { ...data.summary, total_chapters: 3, analyzed_chapters: 3 } })
    const html = page()
    expect(html.match(/<polyline/g)).toHaveLength(3)
    expect(html.match(/role="region"/g)).toHaveLength(1)
    expect(html).toContain('低谷线 6.0')
    expect(html).toContain('吸引力低谷')
    expect(html).toContain('钩子乏力')
    expect(html).toContain('第 1–3 章')
  })
})

describe('单章分析速览', () => {
  it('空章禁用阅读与发起分析，运行中禁用重跑', () => {
    const empty = drawer({ is_empty: true, metrics: null, metrics_source: null, word_count: 0 })
    const disabled = (html: string) => html.match(/<button[^>]*disabled[^>]*>.*?<\/button>/g)?.join('')
    expect(disabled(empty)).toContain('阅读本章')
    expect(disabled(empty)).toContain('立即分析')
    expect(disabled(empty)).not.toContain('打开编辑器')
    expect(disabled(drawer({ status: 'analyzing' }))).toContain('分析中')
  })
  it('旧稿首帧展示摘要、情绪、钩子和冲突，修改建议独立加载', () => {
    const hook = { type: '悬念', text: '湖边只剩一艘空船。', strength: 8 }
    const html = drawer({
      status: 'stale', metrics_source: 'analysis', latest_analysis_id: 3, scores: { overall: 7.2 },
      emotion: { tone: '紧张', start: '疑惑', middle: '惊惧', end: '释然' },
      hooks: [hook], strongest_hook: hook, hook_count: 1, conflict_types: ['追逐'], conflict_level: 8,
      summary: '渡船离岸', suggestion_count: 2,
    })
    for (const label of ['旧正文', '正文已修改，当前评分来自旧版本', '重新分析', '渡船离岸', '紧张', '释然', '追逐', hook.text, '7.2', 'ant-skeleton']) {
      expect(html).toContain(label)
    }
    expect(html).not.toContain('本地实时测算')
  })
  it('已分析章节清空正文后，明细行、浮层与速览统一按空章呈现而不泄露旧稿评分和字数', () => {
    const oldHook = { type: '悬念', text: '旧稿遗留悬念。', strength: 9 }
    const cleared: AnalysisTrendItem = {
      ...item, chapter_id: 19, chapter_no: 6, title: '已清空章', word_count: 0, is_empty: true, status: 'stale',
      latest_analysis_id: 88, analyzed_at: '2026-12-30T01:00:00Z',
      scores: { overall: 8.6, pacing: 8.4, engagement: 8.9, coherence: 8.5 },
      metrics: { words: 2345, paragraphs: 18, avg_paragraph_chars: 130.3, dialogue_ratio: 0.42 },
      metrics_source: 'analysis', hooks: [oldHook], hook_count: 1, strongest_hook: oldHook,
      conflict_level: 8, conflict_types: ['追杀'], emotion: { tone: '紧绷', start: '寒', middle: '险', end: '静' },
      summary: '旧稿摘要内容', suggestion_count: 3,
    }
    load({
      ...data, items: [cleared],
      summary: { total_chapters: 1, empty_chapters: 1, analyzed_chapters: 0, stale_chapters: 1,
        analyzing_chapters: 0, unanalyzed_chapters: 0, pending_analyze_chapters: 0 },
    })
    const board = page()
    const table = board.slice(board.indexOf('class="pacing-rows"'))
    expect(table).toContain('已清空章')
    expect(table).toContain('空章')
    expect(table).toContain('<small>综合 </small>—')
    expect(table).toContain('<small>吸引 </small>—')
    expect(table).toContain('<small>钩子 </small>—')
    for (const leaked of ['8.6', '8.9', '悬念 9']) expect(table).not.toContain(leaked)

    const tip = render(createElement(ChapterTip, { item: cleared, x: 100, width: 500 }))
    expect(tip).toContain('0 字')
    expect(tip).toContain('正文已清空，不适用旧稿评分与文风指标')
    for (const leaked of ['2345', '8.6', '旧稿遗留悬念', '42%', '紧绷']) expect(tip).not.toContain(leaked)

    const preview = drawer(cleared)
    expect(preview).toContain('正文已清空，不适用旧稿评分、文风与钩子指标。')
    expect(preview).toContain('<dt>字数</dt><dd>0</dd>')
    expect(preview).toContain('正文为空，暂无修改建议')
    for (const leaked of ['2345', '8.6', '旧稿遗留悬念', '旧稿摘要内容', '追杀', '紧绷', 'ant-skeleton']) {
      expect(preview).not.toContain(leaked)
    }
  })
})

describe('一键补跑刷新时序', () => {
  it('排队成功后必须等待活动任务快照收敛再刷新趋势，防快速终态任务卡在分析中', async () => {
    const events: string[] = []
    let releaseTasks!: () => void
    const tasksDone = new Promise<void>((resolve) => { releaseTasks = resolve })
    const refreshTrends = vi.fn(() => { events.push('trends') })
    const onQueued = vi.fn((n: number) => { events.push(`queued:${n}`) })
    const onEmpty = vi.fn()

    const pending = submitPendingAnalysis({
      analyzePending: async () => {
        events.push('submit')
        return { queued: 2 }
      },
      refreshTasks: async () => {
        events.push('tasks:start')
        await tasksDone
        events.push('tasks:done')
      },
      refreshTrends,
      isCurrent: () => true,
      onQueued,
      onEmpty,
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['submit', 'queued:2', 'tasks:start'])
    expect(refreshTrends).not.toHaveBeenCalled()

    releaseTasks()
    await pending
    expect(events).toEqual(['submit', 'queued:2', 'tasks:start', 'tasks:done', 'trends'])
    expect(refreshTrends).toHaveBeenCalledTimes(1)
    expect(onEmpty).not.toHaveBeenCalled()
  })
  it('等待任务刷新期间离页或失权后不再触发旧趋势刷新，无可补跑时跳过任务轮询', async () => {
    let alive = true
    const refreshTrends = vi.fn()
    await submitPendingAnalysis({
      analyzePending: async () => ({ queued: 1 }),
      refreshTasks: async () => { alive = false },
      refreshTrends,
      isCurrent: () => alive,
      onQueued: vi.fn(),
      onEmpty: vi.fn(),
    })
    expect(refreshTrends).not.toHaveBeenCalled()

    const refreshTasks = vi.fn(async () => {})
    const onEmpty = vi.fn()
    await submitPendingAnalysis({
      analyzePending: async () => ({ queued: 0 }),
      refreshTasks,
      refreshTrends,
      isCurrent: () => true,
      onQueued: vi.fn(),
      onEmpty,
    })
    expect(onEmpty).toHaveBeenCalledTimes(1)
    expect(refreshTasks).not.toHaveBeenCalled()
    expect(refreshTrends).toHaveBeenCalledTimes(1)
  })
})

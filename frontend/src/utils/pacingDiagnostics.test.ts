import { describe, expect, it } from 'vitest'
import type { AnalysisTrendItem, AnalysisTrendSummary } from '../api/types'
import {
  computePacingOverview, DEFAULT_THRESHOLDS, detectPacingAlerts, hookBand, isPending, niceTickStep,
  pacingLayout, pacingSegments, parsePacingQuery, projectY, serializePacingQuery, volumeBoundaries,
} from './pacingDiagnostics'

function chapter(n: number, changes: Partial<AnalysisTrendItem> = {}): AnalysisTrendItem {
  return {
    chapter_id: 100 + n, chapter_no: n, title: '夜雨', chapter_status: 'done', word_count: 400,
    volume_no: 1, volume_title: '初遇', is_empty: false, status: 'analyzed', latest_analysis_id: n,
    analyzed_at: null, active_task_id: null, scores: { overall: 8, engagement: 5, pacing: 7 },
    metrics: { dialogue_ratio: 0.4 }, metrics_source: 'analysis', hook_count: 0, hooks: [], strongest_hook: null,
    conflict_level: null, conflict_types: [], emotion: null, summary: '', suggestion_count: 0, ...changes,
  }
}
const live = { status: 'none', latest_analysis_id: null, metrics_source: 'live', scores: null } as const
const hook = (strength: number) => ({ type: '悬念', text: '门开了', strength })
const summary: AnalysisTrendSummary = {
  total_chapters: 4, empty_chapters: 1, analyzed_chapters: 1, stale_chapters: 1, analyzing_chapters: 0,
  unanalyzed_chapters: 1, pending_analyze_chapters: 2,
}

describe('节奏看板筛选深链', () => {
  const parse = (text: string) => parsePacingQuery(new URLSearchParams(text))
  it('分卷与未归卷互斥，逆向章号按正序传给接口', () => {
    const query = parse('volume=2&unassigned=true&from=48&to=7')
    expect(query).toEqual({ volume_no: 2, from_chapter_no: 7, to_chapter_no: 48 })
    expect(serializePacingQuery({ ...query, unassigned: true }).toString()).toBe('volume=2&from=7&to=48')
    expect(parse('unassigned=true&to=8')).toEqual({ unassigned: true, to_chapter_no: 8 })
    expect(serializePacingQuery(parse('volume=0&unassigned=true&from=3')).toString()).toBe('unassigned=true&from=3')
  })
  it('拒绝空白、小数、非正数、指数和越界输入，保留合法单边范围', () => {
    for (const value of ['', '0', '-1', '2.5', '1e2', 'NaN', ' 4', '9007199254740992']) {
      expect(parse(`volume=${value}&unassigned=false&from=${value}&to=9`)).toEqual({ to_chapter_no: 9 })
    }
    expect(serializePacingQuery({ volume_no: -1, from_chapter_no: Infinity, to_chapter_no: 0 }).toString()).toBe('')
  })
})

describe('指标账栏', () => {
  it('非空覆盖含旧稿，缺失分项独立剔除，实时对白参与均值，强钩子以有分析的章节为分母', () => {
    const items = [
      chapter(1, { strongest_hook: hook(7) }),
      chapter(2, { status: 'stale', scores: { overall: null, engagement: 7 }, metrics: {} }),
      chapter(3, { ...live, metrics: { dialogue_ratio: 0 } }),
      chapter(4, { is_empty: true }),
    ]
    expect(computePacingOverview(items, summary)).toEqual({
      covered: 2, stale: 1, nonEmpty: 3, coverage: 2 / 3, overall: 8, overallCount: 1,
      pacing: 7, engagement: 6, dialogue: 0.2, dialogueCount: 2, strong: 1, hookCount: 2, strongRatio: 0.5,
    })
    expect(computePacingOverview(items, summary, { ...DEFAULT_THRESHOLDS, strongHookMin: 8 }).strongRatio).toBe(0)
    expect(items.map(isPending)).toEqual([false, true, true, false])
  })
  it('全空时不显示虚构的评分、覆盖率或钩子比例', () => {
    const overview = computePacingOverview([], { ...summary, total_chapters: 0, empty_chapters: 0, analyzed_chapters: 0, stale_chapters: 0 })
    expect([overview.coverage, overview.overall, overview.dialogue, overview.strongRatio]).toEqual(Array(4).fill(undefined))
  })
  it('清空后的旧稿不计入非空覆盖，重跑分析中的旧分仍保持覆盖', () => {
    const items = [
      chapter(1, { is_empty: true, status: 'stale' }),
      chapter(2, { status: 'analyzing', latest_analysis_id: 2, scores: { overall: 7.5, pacing: 7, engagement: 8 } }),
    ]
    const overview = computePacingOverview(items, {
      total_chapters: 2, empty_chapters: 1, analyzed_chapters: 0, stale_chapters: 1,
      analyzing_chapters: 1, unanalyzed_chapters: 0, pending_analyze_chapters: 0,
    })
    expect(overview).toMatchObject({ covered: 1, nonEmpty: 1, stale: 0, coverage: 1, overall: 7.5, overallCount: 1 })
  })
})

describe('异常区间按原始章序合并', () => {
  it('两类连续段遇到未分析、空章和首次分析中都必须切断', () => {
    for (const gap of [live, { is_empty: true }, { ...live, status: 'analyzing' } as const]) {
      const items = [chapter(1), chapter(2), chapter(3, gap), chapter(4), chapter(5)]
      expect(detectPacingAlerts(items)).toEqual([])
    }
  })
  it('恰达阈值不算异常，旧正文保留分值，按真实章号和 ID 记录完整段与统计', () => {
    const items = [
      chapter(3, { scores: { engagement: 6 }, strongest_hook: hook(7) }),
      chapter(7), chapter(8, { status: 'stale', scores: { engagement: 4 }, strongest_hook: hook(6) }),
      chapter(9, { status: 'analyzing' }), chapter(10, { scores: { engagement: null } }),
    ]
    const alerts = detectPacingAlerts(items)
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toMatchObject({
      kind: 'low_engagement_streak', from: 7, to: 9, chapterIds: [107, 108, 109],
      startIndex: 1, endIndex: 3, lowest: 4, average: 14 / 3, hasStale: true, staleCount: 1,
    })
    expect(alerts[1]).toMatchObject({
      kind: 'weak_hook_streak', from: 7, to: 10, strongest: 6, hasStale: true, chapterIds: [107, 108, 109, 110],
    })
    expect(detectPacingAlerts(items, { ...DEFAULT_THRESHOLDS, minEngagement: 5, strongHookMin: 6 })).toEqual([])
  })
  it('缺失或非数值的吸引力打断低谷，无钩子仍计算为连续弱钩子', () => {
    const items = [chapter(1), chapter(2, { scores: { engagement: NaN } }), chapter(3)]
    expect(detectPacingAlerts(items)).toMatchObject([{ kind: 'weak_hook_streak', strongest: 0, hasStale: false }])
    expect(detectPacingAlerts(items.slice(0, 2), { ...DEFAULT_THRESHOLDS, minStreak: 2 })).toHaveLength(1)
  })
  it('对白含实时值，字数优先取指标，方向变化、短稿、空章、正常或缺失值均断开', () => {
    const items = [0, 0.09, 0.8, 1, 0.99, 0.9, 0.75, 0.1, 0, undefined, 0.05, 0.03, 0.04]
      .map((ratio, i) => chapter(i + 1, {
        ...live, metrics: { dialogue_ratio: ratio, words: i === 3 ? 199 : i === 0 ? 200 : undefined },
        word_count: i === 0 || i === 5 ? 30 : 400, is_empty: i === 11,
      }))
    const alerts = detectPacingAlerts(items)
    expect(alerts.map((a) => a.kind === 'dialogue_ratio_outlier' && [a.direction, a.from, a.to])).toEqual([
      ['low', 1, 2], ['high', 3, 3], ['high', 5, 5], ['low', 9, 9], ['low', 11, 11], ['low', 13, 13],
    ])
    expect(detectPacingAlerts(items, { ...DEFAULT_THRESHOLDS, lowDialogueRatio: 0, highDialogueRatio: 1 })).toEqual([])
  })
})

describe('画卷折线和横轴', () => {
  it('实线与旧稿、分析中旧分相接处虚线共享端点，空章和缺值不跨接', () => {
    const items = [
      chapter(1), chapter(2), chapter(3, { status: 'stale' }), chapter(4), chapter(5),
      chapter(6, live), chapter(7), chapter(8, { is_empty: true }), chapter(9),
      chapter(10, { status: 'analyzing' }), chapter(11), chapter(12, { scores: {} }), chapter(13),
    ]
    const { points, segments } = pacingSegments(items, 'overall')
    expect(points.map((p) => p.index)).toEqual([0, 1, 2, 3, 4, 6, 8, 9, 10, 12])
    expect(segments.map((s) => [s.dashed, s.points.map((p) => p.index)])).toEqual([
      [false, [0, 1]], [true, [1, 2, 3]], [false, [3, 4]], [true, [8, 9, 10]],
    ])
    expect(pacingSegments(items, 'conflict_level').points).toHaveLength(0)
  })
  it('实时文风与分析值用浅虚线连接，首次分析中的评分保持缺口', () => {
    const items = [chapter(1), chapter(2, live), chapter(3, { ...live, status: 'analyzing' }), chapter(4)]
    expect(pacingSegments(items, 'dialogue_ratio').segments).toMatchObject([{ dashed: true, stale: false }])
    expect(pacingSegments(items, 'overall').segments).toEqual([])
    expect(projectY(10, 1, 10, 30, 210)).toBe(30)
    expect(projectY(0, 1, 10, 30, 210)).toBe(210)
  })
  it('50 章适配桌面，300 章适中横滚，全览压缩，点击与刷选落到最近章', () => {
    expect(pacingLayout(960, 50, 'compact')).toMatchObject({ step: 19.2, scrollable: false })
    expect(pacingLayout(960, 300, 'compact')).toMatchObject({ step: 18, plotWidth: 5400, scrollable: true })
    expect(pacingLayout(300, 50, 'expanded').step).toBe(32)
    expect(pacingLayout(960, 1, 'expanded').step).toBe(64)
    expect(pacingLayout(960, 1, 'compact').x(0)).toBe(480)
    const full = pacingLayout(960, 300, 'overview')
    expect(full).toMatchObject({ step: 3.2, plotWidth: 960, scrollable: false, dense: true, tickStep: 20 })
    expect([full.indexAt(-1), full.indexAt(full.x(127)), full.indexAt(961)]).toEqual([0, 127, 299])
    expect([niceTickStep(44), niceTickStep(5), niceTickStep(1)]).toEqual([1, 10, 50])
  })
  it('卷界落在两章中点，空间不足省略文字，含未归卷', () => {
    const items = [chapter(1), chapter(2), chapter(3, { volume_no: 2 }), chapter(4, { volume_no: null })]
    const boundaries = volumeBoundaries(items, pacingLayout(128, 4, 'expanded'))
    expect(boundaries).toEqual([
      { index: 0, x: 0, label: '第1卷…' }, { index: 2, x: 64, label: '' }, { index: 3, x: 96, label: '' },
    ])
    expect(volumeBoundaries(items.slice(0, 2), pacingLayout(900, 2, 'compact'))).toEqual([])
    expect(volumeBoundaries(items, pacingLayout(256, 4, 'expanded')).at(-1)?.label).toBe('未归卷')
  })
  it('强钩子的高度、墨度和圆点联动，未命中有短签，全览密集时宽度不低于两像素', () => {
    const layout = pacingLayout(800, 5, 'compact')
    const tag = (strength: number) => hookBand(chapter(1, { strongest_hook: hook(strength) }), layout, 7)
    expect(tag(10)).toEqual({ height: 44, width: 22, strong: true, opacity: 1 })
    expect(tag(7).strong).toBe(true)
    expect(tag(6).opacity).toBe(0.68)
    expect(tag(3).opacity).toBe(0.42)
    expect(hookBand(chapter(1), pacingLayout(300, 1000, 'overview'), 7)).toMatchObject({ width: 2, height: 6, strong: false })
  })
})

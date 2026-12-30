import type { AnalysisTrendItem, AnalysisTrendSummary, AnalysisTrendsQuery, ScoreKey } from '../api/types'
import { volumeLabel } from './outline'

export const DEFAULT_THRESHOLDS = {
  minStreak: 3,
  minEngagement: 6,
  strongHookMin: 7,
  lowDialogueRatio: 0.10,
  highDialogueRatio: 0.75,
  minWordsForDialogue: 200,
}
export type PacingThresholds = typeof DEFAULT_THRESHOLDS

function positive(value: number | string | null | undefined) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** 有效卷号优先；反向选择的起止章按阅读顺序归一化。 */
function normalizeQuery(query: AnalysisTrendsQuery): AnalysisTrendsQuery {
  const volume = positive(query.volume_no)
  let from = positive(query.from_chapter_no)
  let to = positive(query.to_chapter_no)
  if (from && to && from > to) [from, to] = [to, from]
  return {
    ...(volume ? { volume_no: volume } : query.unassigned ? { unassigned: true } : {}),
    ...(from && { from_chapter_no: from }),
    ...(to && { to_chapter_no: to }),
  }
}

export function parsePacingQuery(params: URLSearchParams): AnalysisTrendsQuery {
  return normalizeQuery({
    volume_no: positive(params.get('volume')),
    unassigned: params.get('unassigned') === 'true',
    from_chapter_no: positive(params.get('from')),
    to_chapter_no: positive(params.get('to')),
  })
}

export function serializePacingQuery(query: AnalysisTrendsQuery): URLSearchParams {
  const q = normalizeQuery(query)
  const params = new URLSearchParams()
  if (q.volume_no) params.set('volume', String(q.volume_no))
  if (q.unassigned) params.set('unassigned', 'true')
  if (q.from_chapter_no) params.set('from', String(q.from_chapter_no))
  if (q.to_chapter_no) params.set('to', String(q.to_chapter_no))
  return params
}

export function hasAnalysis(item: AnalysisTrendItem) {
  return !item.is_empty && item.status !== 'none'
    && (item.latest_analysis_id !== null || item.status === 'analyzed' || item.status === 'stale')
}

export function isPending(item: AnalysisTrendItem) {
  return !item.is_empty && (item.status === 'none' || item.status === 'stale')
}

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : undefined
}

/** 各项独立剔除缺值，尤其不能把缺失的评分或对白比例计为零。 */
export function computePacingOverview(items: AnalysisTrendItem[], summary: AnalysisTrendSummary, thresholds = DEFAULT_THRESHOLDS) {
  const analyzed = items.filter(hasAnalysis)
  const scores = (key: ScoreKey) => analyzed.map((item) => item.scores?.[key]).filter(finite)
  const overall = scores('overall')
  const dialogue = items.filter((item) => !item.is_empty && item.metrics_source !== null)
    .map((item) => item.metrics?.dialogue_ratio).filter(finite)
  const strong = analyzed.filter((item) => (item.strongest_hook?.strength ?? 0) >= thresholds.strongHookMin).length
  const nonEmpty = summary.total_chapters - summary.empty_chapters
  const covered = analyzed.length
  const stale = analyzed.filter((item) => item.status === 'stale').length
  return {
    covered, nonEmpty, stale,
    coverage: nonEmpty ? covered / nonEmpty : undefined,
    overall: mean(overall), overallCount: overall.length,
    pacing: mean(scores('pacing')), engagement: mean(scores('engagement')),
    dialogue: mean(dialogue), dialogueCount: dialogue.length,
    strong, hookCount: analyzed.length, strongRatio: analyzed.length ? strong / analyzed.length : undefined,
  }
}

interface AlertRange {
  id: string
  startIndex: number
  endIndex: number
  from: number
  to: number
  chapterIds: number[]
  hasStale: boolean
  staleCount: number
}

type AlertDetails =
  | { kind: 'low_engagement_streak'; lowest: number; average: number }
  | { kind: 'weak_hook_streak'; strongest: number }
  | { kind: 'dialogue_ratio_outlier'; direction: 'low' | 'high'; average: number }

export type PacingAlert = AlertRange & AlertDetails

export function dialogueDirection(item: AnalysisTrendItem, thresholds: PacingThresholds) {
  const words = item.metrics?.words ?? item.word_count
  const ratio = item.metrics?.dialogue_ratio
  if (item.is_empty || !finite(words) || words < thresholds.minWordsForDialogue || !finite(ratio)) return null
  if (ratio < thresholds.lowDialogueRatio) return 'low'
  if (ratio > thresholds.highDialogueRatio) return 'high'
  return null
}

/** 在原始章序上找连续段。先过滤再分组会把空章、短稿或未分析章两侧的风险误拼起来。 */
export function detectPacingAlerts(items: AnalysisTrendItem[], thresholds = DEFAULT_THRESHOLDS): PacingAlert[] {
  const alerts: PacingAlert[] = []
  function scan(
    minimum: number,
    classify: (item: AnalysisTrendItem) => 'low' | 'high' | null,
    describe: (group: AnalysisTrendItem[], direction: 'low' | 'high') => AlertDetails,
  ) {
    let start = 0
    while (start < items.length) {
      const direction = classify(items[start])
      let end = start + 1
      if (direction) {
        while (end < items.length && classify(items[end]) === direction) end++
        if (end - start >= minimum) {
          const group = items.slice(start, end)
          const details = describe(group, direction)
          const staleCount = group.filter((item) => item.status === 'stale').length
          alerts.push({
            ...details, id: `${details.kind}:${direction}:${items[start].chapter_id}:${items[end - 1].chapter_id}`,
            startIndex: start, endIndex: end - 1, from: items[start].chapter_no, to: items[end - 1].chapter_no,
            chapterIds: group.map((item) => item.chapter_id), staleCount, hasStale: staleCount > 0,
          })
        }
      }
      start = end
    }
  }

  scan(thresholds.minStreak, (item) => {
    const score = item.scores?.engagement
    return hasAnalysis(item) && finite(score) && score < thresholds.minEngagement ? 'low' : null
  }, (group) => {
    const values = group.map((item) => item.scores?.engagement).filter(finite)
    return { kind: 'low_engagement_streak', lowest: Math.min(...values), average: mean(values) ?? 0 }
  })
  const strength = (item: AnalysisTrendItem) => item.strongest_hook?.strength ?? 0
  scan(thresholds.minStreak, (item) => hasAnalysis(item) && strength(item) < thresholds.strongHookMin ? 'low' : null,
    (group) => ({ kind: 'weak_hook_streak', strongest: Math.max(...group.map(strength)) }))
  scan(1, (item) => dialogueDirection(item, thresholds), (group, direction) => ({
    kind: 'dialogue_ratio_outlier', direction,
    average: mean(group.map((item) => item.metrics?.dialogue_ratio).filter(finite)) ?? 0,
  }))
  return alerts.sort((a, b) => a.startIndex - b.startIndex)
}

export type PacingDensity = 'compact' | 'expanded' | 'overview'
export type PacingSeries = ScoreKey | 'conflict_level' | 'dialogue_ratio' | 'avg_paragraph_chars'

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n))
}

/** 按 1、2、5 的十进制倍数抽稀，留足章号宽度。 */
export function niceTickStep(step: number, labelWidth = 42) {
  const target = Math.max(1, labelWidth / step)
  const base = 10 ** Math.floor(Math.log10(target))
  return (target <= base ? 1 : target <= 2 * base ? 2 : target <= 5 * base ? 5 : 10) * base
}

export function pacingLayout(width: number, count: number, density: PacingDensity) {
  const viewport = Math.max(1, width)
  const ideal = viewport / Math.max(1, count)
  const step = density === 'overview' ? ideal : density === 'expanded' ? clamp(ideal, 32, 64) : clamp(ideal, 18, 56)
  const scrollable = step > ideal
  const plotWidth = scrollable ? step * count : viewport
  const offset = Math.max(0, (plotWidth - step * count) / 2)
  return {
    step, plotWidth, viewport, offset, scrollable, tickStep: niceTickStep(step),
    dense: density === 'overview' && step < 10,
    x: (index: number) => offset + (index + 0.5) * step,
    indexAt: (x: number) => clamp(Math.floor((x - offset) / step), 0, count - 1),
  }
}

export type PacingLayout = ReturnType<typeof pacingLayout>

export function trendVolumeLabel(item: Pick<AnalysisTrendItem, 'volume_no' | 'volume_title'>) {
  return item.volume_no === null ? '未归卷' : volumeLabel({ volumeNo: item.volume_no, volumeTitle: item.volume_title })
}

export function volumeBoundaries(items: AnalysisTrendItem[], layout: PacingLayout) {
  const starts = items.flatMap((item, i) => i === 0 || items[i - 1].volume_no !== item.volume_no ? [i] : [])
  if (starts.length < 2) return []
  return starts.map((index, i) => {
    const x = layout.offset + index * layout.step
    const space = (starts[i + 1] ?? items.length) - index
    const capacity = Math.floor((space * layout.step - 12) / 12)
    const title = Array.from(trendVolumeLabel(items[index]))
    const label = capacity < 3 ? '' : title.length <= capacity ? title.join('') : title.slice(0, capacity - 1).join('') + '…'
    return { index, x, label }
  })
}

export function hookBand(item: AnalysisTrendItem, layout: PacingLayout, strongHookMin: number) {
  const strength = clamp(item.strongest_hook?.strength ?? 0, 0, 10)
  const strong = strength >= strongHookMin
  return {
    width: layout.dense ? Math.max(2, layout.step) : clamp(layout.step * 0.68, 6, 22),
    height: strength ? 10 + strength / 10 * 34 : 6,
    opacity: strong || !strength ? 1 : strength >= 4 ? 0.68 : 0.42,
    strong,
  }
}

export function projectY(value: number, min: number, max: number, top: number, bottom: number) {
  return bottom - (clamp(value, min, max) - min) / (max - min) * (bottom - top)
}

export interface PacingPoint {
  index: number
  value: number
  stale: boolean
  live: boolean
}

interface Segment {
  dashed: boolean
  stale: boolean
  points: PacingPoint[]
}

/** 线段的两端只要有一端是旧分或实时值，就改变整条边的线型。独立节点也保留。 */
export function pacingSegments(items: AnalysisTrendItem[], key: PacingSeries) {
  const points: PacingPoint[] = []
  const segments: Segment[] = []
  const metric = key === 'dialogue_ratio' || key === 'avg_paragraph_chars'
  items.forEach((item, index) => {
    if (item.is_empty || (!metric && item.status === 'none')) return
    const value = metric ? item.metrics?.[key] : key === 'conflict_level' ? item.conflict_level : item.scores?.[key]
    if (!finite(value)) return
    const live = metric && item.metrics_source === 'live'
    const stale = !live && (item.status === 'stale' || item.status === 'analyzing')
    const point = { index, value, live, stale }
    const prev = points.at(-1)
    if (prev && prev.index === index - 1) {
      const old = prev.stale || stale
      const dashed = old || prev.live || live
      const last = segments.at(-1)
      if (last && last.points.at(-1) === prev && last.dashed === dashed && last.stale === old) last.points.push(point)
      else segments.push({ dashed, stale: old, points: [prev, point] })
    }
    points.push(point)
  })
  return { points, segments }
}

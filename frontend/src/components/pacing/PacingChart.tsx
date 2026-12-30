import { useState, type ReactNode } from 'react'
import type { AnalysisTrendItem } from '../../api/types'
import { useElementWidth } from '../../hooks/useElementWidth'
import type { PacingBoardPalette } from '../../theme/palette'
import { usePalette } from '../../theme/usePalette'
import {
  dialogueDirection, hookBand, pacingLayout, pacingSegments, projectY, volumeBoundaries,
  type PacingAlert, type PacingDensity, type PacingLayout, type PacingPoint, type PacingSeries, type PacingThresholds,
} from '../../utils/pacingDiagnostics'
import { alertStyle, chapterRange, HOOK_TYPES, hookType } from './presentation'
import PacingViewport from './PacingViewport'

type View = 'scores' | 'metrics' | 'both'
type SeriesKey = PacingSeries | 'words'
interface Series {
  key: SeriesKey
  label: string
  color: string
  width: number
  dash?: string
  shape: 'circle' | 'diamond' | 'triangle' | 'square' | 'bar'
  radius: number
}

interface Props {
  items: AnalysisTrendItem[]
  alerts: PacingAlert[]
  selected?: PacingAlert
  density: PacingDensity
  thresholds: PacingThresholds
  noScores: boolean
  pendingButton?: ReactNode
  onClear: () => void
  onOpen: (item: AnalysisTrendItem) => void
  onBrush: (from: number, to: number) => void
}

function seriesStyles({ series, metrics }: PacingBoardPalette): { scores: Series[]; metrics: Series[] } {
  return {
    scores: [
      { key: 'overall', label: '整体', color: series.overall, width: 2.4, shape: 'circle', radius: 3.5 },
      { key: 'engagement', label: '吸引力', color: series.engagement, width: 2, shape: 'diamond', radius: 4 },
      { key: 'conflict_level', label: '冲突', color: series.conflict, width: 1.6, dash: '5 3', shape: 'triangle', radius: 3.5 },
      { key: 'pacing', label: '节奏', color: series.pacing, width: 1.5, dash: '2 3', shape: 'circle', radius: 2.8 },
      { key: 'coherence', label: '连贯性', color: series.coherence, width: 1.5, dash: '8 3 2 3', shape: 'square', radius: 2.8 },
    ],
    metrics: [
      { key: 'dialogue_ratio', label: '对白占比', color: metrics.dialogue, width: 2, shape: 'circle', radius: 3.5 },
      { key: 'avg_paragraph_chars', label: '平均段长', color: metrics.paragraph, width: 1.5, dash: '5 3', shape: 'square', radius: 2.8 },
      { key: 'words', label: '章字数', color: metrics.words, width: 0, shape: 'bar', radius: 3 },
    ],
  }
}

function symbol({ shape, radius: r, color }: Series, hollowFill?: string) {
  if (hollowFill || shape === 'diamond') {
    return <polygon points={`0,${-r} ${r},0 0,${r} ${-r},0`} fill={hollowFill ?? color} stroke={color} />
  }
  if (shape === 'triangle') return <polygon points={`0,${-r} ${r},${r} ${-r},${r}`} fill={color} />
  if (shape === 'square' || shape === 'bar') {
    return <rect x={-r} y={shape === 'bar' ? -6 : -r} width={2 * r} height={shape === 'bar' ? 12 : 2 * r} fill={color} />
  }
  return <circle r={r} fill={color} />
}

function analyzingRing(color: string) {
  return <g stroke={color} fill="none">
    <circle r={5} /><circle r={7.5} className="pacing-pulse" strokeWidth={1.5} />
  </g>
}

function marker(series: Series, item: AnalysisTrendItem, point: PacingPoint, colors: PacingBoardPalette, thresholds: PacingThresholds) {
  const r = series.radius + 3
  return <>
    {series.key === 'dialogue_ratio' && dialogueDirection(item, thresholds) &&
      <circle r={r + 1} stroke={colors.alerts.dialogueOutlier} strokeWidth={2} fill="none" />}
    {item.status === 'stale' && <circle r={r} strokeDasharray="3 2" stroke={colors.states.staleStroke} fill="none" />}
    {item.status === 'analyzing' && analyzingRing(colors.states.analyzingRing)}
    {symbol(series, point.live ? colors.chrome.tooltipBg : undefined)}
  </>
}

function baselineMark(item: AnalysisTrendItem, states: PacingBoardPalette['states'], dense: boolean) {
  if (item.is_empty) return <rect x={dense ? -1 : -5} y={-2.5} width={dense ? 2 : 10} height={5}
    fill={states.emptyFill} stroke={states.emptyStroke} />
  if (item.status === 'none') return dense
    ? <line y1={-1.5} y2={1.5} stroke={states.noneStroke} />
    : <circle r={3.5} fill="none" stroke={states.noneStroke} />
  if (item.status === 'analyzing') return analyzingRing(states.analyzingRing)
  return null
}

function HookStrip({ items, layout, colors, strongHookMin, top }: {
  items: AnalysisTrendItem[]
  layout: PacingLayout
  colors: PacingBoardPalette
  strongHookMin: number
  top: number
}) {
  const { states, hooks, chrome } = colors
  const baseline = top + 46
  return <g aria-label="章末钩子索引色带">
    <line y1={top} y2={top} x2={layout.plotWidth} stroke={chrome.gridMajor} />
    {items.map((item, i) => {
      const x = layout.x(i)
      const id = item.chapter_id
      if (item.is_empty) return null
      if (item.status === 'none') return <circle key={id} cx={x} cy={baseline} r={1.2} fill={states.noneStroke} />
      const { width, height, opacity, strong } = hookBand(item, layout, strongHookMin)
      const pending = item.status === 'analyzing'
      const stale = item.status === 'stale'
      const type = item.strongest_hook ? hookType(item.strongest_hook.type) : null
      const color = pending ? states.analyzingRing : type ? hooks[type.key] : hooks.none
      const h = pending ? 18 : height
      const radius = Math.min(2, width / 2)
      return <g key={id} transform={`translate(${x} ${baseline})`}>
        <path className={pending ? 'pacing-pulse' : undefined}
          d={`M${-width / 2} 0 V${radius - h} q0 ${-radius} ${radius} ${-radius} h${width - 2 * radius} q${radius} 0 ${radius} ${radius} V0Z`}
          fill={color} fillOpacity={pending ? 0.42 : opacity} stroke={stale ? states.staleStroke : 'none'} strokeDasharray="3 2" />
        {!pending && strong && <circle cy={4} r={1.5} fill={color} />}
        {(layout.step >= 22 || (stale && !layout.dense)) && <text textAnchor="middle" y={17} fill={stale ? states.staleStroke : chrome.axisText}>
          {layout.step < 22 ? '旧' : pending ? '…' : `${type?.short ?? '无'}${stale ? '旧' : ''}`}
        </text>}
      </g>
    })}
  </g>
}

const VIEWS = [
  ['scores', '评分与冲突', '评分'], ['metrics', '客观文风', '文风'], ['both', '上下双轨联动', '双轨'],
] as const

/** 评分、文风与钩子共用同一章序和滚动视口。 */
export default function PacingChart({
  items, alerts, selected, density, thresholds, noScores, pendingButton, onClear, onOpen, onBrush,
}: Props) {
  const colors = usePalette().pacingBoard
  const { chrome, states } = colors
  const [frame, measured] = useElementWidth<HTMLDivElement>()
  const width = measured || 960
  const narrow = width < 768
  const axisWidth = narrow ? 32 : 46
  const layout = pacingLayout(width - axisWidth, items.length, density)
  const [view, setView] = useState<View>('scores')
  const [visible, setVisible] = useState<SeriesKey[]>(['overall', 'engagement', 'conflict_level', 'dialogue_ratio', 'avg_paragraph_chars'])
  const showScores = !noScores && view !== 'metrics'
  const showMetrics = noScores || view !== 'scores'
  const scoreHeight = showScores ? narrow ? 220 : 260 : 0
  const metricHeight = showMetrics ? showScores ? 164 : 260 : 0
  const hookTop = scoreHeight + metricHeight
  const height = hookTop + 68 + 24
  const baseline = (scoreHeight || metricHeight) - 9
  const scoreY = (v: number) => projectY(v, 1, 10, 32, scoreHeight - 24)
  const metricY = (v: number) => projectY(v, 0, 1, scoreHeight + (showScores ? 16 : 32), hookTop - 24)
  const paragraphMax = Math.max(1, ...items.map((item) => item.is_empty ? 0 : item.metrics?.avg_paragraph_chars ?? 0))
  const wordsMax = Math.max(1, ...items.map((item) => item.is_empty ? 0 : item.metrics?.words ?? item.word_count))
  const styles = seriesStyles(colors)
  const series = [...(showScores ? styles.scores : []), ...(showMetrics ? styles.metrics : [])]
  const lines = series.flatMap((line) => {
    if (line.key === 'words' || !visible.includes(line.key)) return []
    const y = line.key === 'dialogue_ratio' ? metricY
      : line.key === 'avg_paragraph_chars' ? (v: number) => metricY(v / paragraphMax) : scoreY
    return [{ line, y, ...pacingSegments(items, line.key) }]
  })
  const ticks = [
    ...(showScores ? [10, 8, 6, 4, 2].map((v) => ({ label: String(v), y: scoreY(v) })) : []),
    ...(showMetrics ? [100, 75, 50, 25, 0].map((v) => ({ label: `${v}%`, y: metricY(v / 100) })) : []),
  ]
  const scoreLine = scoreY(thresholds.minEngagement)
  const stripWidth = Math.min(layout.step * 0.6, 18)
  const toggle = (key: SeriesKey) => setVisible((prev) => prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key])
  const axis = <>
    {ticks.map(({ label, y }) => <text key={label} x={axisWidth - 2} y={y + 4} textAnchor="end">{label}</text>)}
    <text x={axisWidth / 2} y={hookTop + 27} textAnchor="middle">钩</text>
    <text x={axisWidth / 2} y={hookTop + 43} textAnchor="middle">子</text>
    <text x={axisWidth / 2} y={height - 6} textAnchor="middle">章</text>
  </>

  function drawPoint(line: Series, p: PacingPoint, y: (v: number) => number) {
    return <g key={`${line.key}-${p.index}`} transform={`translate(${layout.x(p.index)} ${y(p.value)})`}>
      {marker(line, items[p.index], p, colors, thresholds)}
    </g>
  }

  return <section className="pacing-paper pacing-chart">
    <div className="pacing-heading">
      <h2>节奏与冲突画卷</h2>
      {!noScores && <div className="pacing-switch" role="group" aria-label="画卷视图">
        {VIEWS.map(([value, label, short]) => <button key={value} type="button" aria-pressed={value === view}
          onClick={() => setView(value)}>{narrow ? short : label}</button>)}
      </div>}
      {selected && <button type="button" onClick={onClear} className="pacing-range" aria-label="清除区间高亮">
        已选区间&emsp;{chapterRange(selected)} ×
      </button>}
    </div>
    {noScores && <div className="pacing-note">
      {items.some((item) => !item.is_empty)
        ? '尚无 AI 评分数据，当前已显示基于正文的客观文风指标。'
        : '当前章节均为空章，写入正文后即可查看客观文风指标。'}
      {pendingButton}
    </div>}
    <div className="pacing-legend" role="group" aria-label="曲线开关">
      {series.map((line) => <button type="button" key={line.key} aria-pressed={visible.includes(line.key)}
        onClick={() => toggle(line.key)}>
        <svg width={28} height={16} aria-hidden>
          <line x1={1} x2={27} y1={8} y2={8} stroke={line.color} strokeWidth={line.width} strokeDasharray={line.dash} />
          <g transform="translate(14 8)">{symbol(line)}</g>
        </svg>{line.label}
        {line.key === 'avg_paragraph_chars' && <small>0–{paragraphMax} 字/段</small>}
        {line.key === 'words' && visible.includes('words') && <small>0–{wordsMax} 字</small>}
      </button>)}
    </div>
    <div className="pacing-key">
      <span>● 已分析</span><span style={{ color: states.staleStroke }}>◎ 旧正文</span>
      <span style={{ color: states.analyzingRing }}>◌ 分析中</span><span>○ 未分析</span><span>▭ 空章</span>
      {showMetrics && <span>◇ 本地实时测算</span>}
      {density === 'overview' && <span>拖动选择起止章</span>}
      {narrow && layout.scrollable && <span aria-hidden>左右滑动浏览全部章节</span>}
    </div>
    <div ref={frame}>
      <PacingViewport items={items} layout={layout} height={height} axisWidth={axisWidth} axis={axis}
        selected={selected} overview={density === 'overview'} onOpen={onOpen} onClear={onClear} onBrush={onBrush}
        focusPoints={(i) => <>
          <g transform={`translate(${layout.x(i)} ${baseline})`}>{baselineMark(items[i], states, false)}</g>
          {lines.map(({ line, y, points }) => {
            const p = points.find((point) => point.index === i)
            return p && drawPoint(line, p, y)
          })}
        </>}>
        {alerts.map((alert) => <rect key={alert.id} x={layout.offset + alert.startIndex * layout.step} y={22}
          height={hookTop + 46} width={alert.chapterIds.length * layout.step} fill={alertStyle(alert, colors.alerts).fill} />)}
        {selected && <rect key={selected.id} className="pacing-selected" x={layout.offset + selected.startIndex * layout.step}
          y={22} width={selected.chapterIds.length * layout.step} height={hookTop + 46}
          fill={colors.alerts.rangeHighlightBg} stroke={colors.alerts.rangeHighlightStroke} />}
        {ticks.map(({ label, y }) => <line key={label} x2={layout.plotWidth} y1={y} y2={y}
          stroke={label === '10' || label === '100%' ? chrome.gridMajor : chrome.gridMinor} />)}
        {volumeBoundaries(items, layout).map(({ index, x, label }) => <g key={index}>
          {index > 0 && <line stroke={chrome.gridMajor} x1={x} x2={x} y2={hookTop + 68} strokeDasharray="4 4" />}
          {label && <text x={x + 6} y={15} fill={chrome.axisText}>{label}</text>}
        </g>)}
        {showScores && <g>
          <line stroke={chrome.thresholdLine} y1={scoreLine} y2={scoreLine} x2={layout.plotWidth} strokeDasharray="4 5" />
          <text x={layout.plotWidth - 6} y={scoreLine - 5} textAnchor="end" fill={chrome.thresholdLine}>
            低谷线 {thresholds.minEngagement.toFixed(1)}
          </text>
        </g>}
        {showMetrics && visible.includes('dialogue_ratio') && <g>
          <rect y={metricY(thresholds.highDialogueRatio)} width={layout.plotWidth}
            height={metricY(thresholds.lowDialogueRatio) - metricY(thresholds.highDialogueRatio)}
            fill={colors.metrics.dialogue} fillOpacity={0.05} />
          {[thresholds.lowDialogueRatio, thresholds.highDialogueRatio].map((v) =>
            <line key={v} y1={metricY(v)} y2={metricY(v)} x2={layout.plotWidth} stroke={colors.metrics.dialogue}
              strokeOpacity={0.5} strokeDasharray="3 4" />)}
        </g>}
        {showMetrics && visible.includes('words') && items.map((item, i) => {
          const h = (item.metrics?.words ?? item.word_count) / wordsMax * metricHeight * 0.55
          return !item.is_empty && <rect key={item.chapter_id} x={layout.x(i) - stripWidth / 2}
            y={metricY(0) - h} height={h} width={stripWidth} fill={colors.metrics.wordsBarFill} />
        })}
        {lines.map(({ line, y, points, segments }) => <g key={line.key} aria-label={line.label}>
          {segments.map((segment) => <polyline key={segment.points[0].index}
            points={segment.points.map((p) => `${layout.x(p.index)},${y(p.value)}`).join(' ')}
            stroke={segment.stale ? states.staleStroke : line.color} fill="none" strokeWidth={line.width}
            strokeLinejoin="round" strokeDasharray={segment.dashed ? '4 3' : line.dash} />)}
          {points.map((p) => (!layout.dense || p.stale || (selected && p.index >= selected.startIndex && p.index <= selected.endIndex))
            && drawPoint(line, p, y))}
        </g>)}
        {items.map((item, i) => {
          const cx = layout.x(i)
          const tick = i % layout.tickStep === 0
          const mark = baselineMark(item, states, layout.dense)
          if (!mark && !tick) return null
          return <g key={item.chapter_id}>
            {mark && <g transform={`translate(${cx} ${baseline})`}>{mark}</g>}
            {tick && <text x={Math.max(10, Math.min(layout.plotWidth - 14, cx))} y={height - 6}
              textAnchor="middle" fill={chrome.axisText}>{item.chapter_no}</text>}
          </g>
        })}
        <HookStrip items={items} layout={layout} colors={colors} top={hookTop} strongHookMin={thresholds.strongHookMin} />
      </PacingViewport>
    </div>
    <div className="pacing-key pacing-hook-key">
      {HOOK_TYPES.map((hook) => <span key={hook.key}><i style={{ background: colors.hooks[hook.key] }} />{hook.type}</span>)}
      <span><i style={{ background: colors.hooks.none }} />无钩子</span>
      <span>签越高，钩子越强。圆点表示强度 ≥ {thresholds.strongHookMin}</span>
    </div>
  </section>
}

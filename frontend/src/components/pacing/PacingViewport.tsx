import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { formatRatio, formatScore, SCORE_KEYS, SCORE_LABELS } from '../../api/analysis'
import type { AnalysisTrendItem } from '../../api/types'
import { usePalette } from '../../theme/usePalette'
import { trendVolumeLabel, type PacingAlert, type PacingLayout } from '../../utils/pacingDiagnostics'
import { chapterRange, statusLabel } from './presentation'

interface Props {
  items: AnalysisTrendItem[]
  layout: PacingLayout
  height: number
  axisWidth: number
  axis: ReactNode
  children: ReactNode
  focusPoints: (index: number) => ReactNode
  overview: boolean
  selected?: PacingAlert
  onClear: () => void
  onOpen: (item: AnalysisTrendItem) => void
  onBrush: (from: number, to: number) => void
}

export function ChapterTip({ item, x, width }: { item: AnalysisTrendItem; x: number; width: number }) {
  const { chrome } = usePalette().pacingBoard
  const empty = item.is_empty
  const hook = empty ? null : item.strongest_hook
  const text = Array.from(hook?.text ?? '')
  const box = Math.min(286, width)
  const left = Math.max(0, Math.min(width - box, x + box + 12 <= width ? x + 12 : x - box - 12))
  return <div className="pacing-tip" role="status" style={{
    left, width: box, background: chrome.tooltipBg, borderColor: chrome.tooltipBorder,
    boxShadow: `0 4px 18px ${chrome.tooltipShadow}`,
  }}>
    <strong>第 {item.chapter_no} 章 {item.title}</strong>
    <div>{trendVolumeLabel(item)}&emsp;{statusLabel(item)}</div>
    {empty ? <>
      <div>0 字</div>
      <div>{item.latest_analysis_id !== null ? '正文已清空，不适用旧稿评分与文风指标' : '本章正文为空，暂不参与节奏分析'}</div>
    </> : <>
      {item.status === 'stale' && <div>正文已修改，当前评分来自旧版本</div>}
      {item.status === 'analyzing' && item.scores && <div>分析中，暂显示上次评分</div>}
      <div className="pacing-score-grid">
        {SCORE_KEYS.map((key) => <span key={key}>{SCORE_LABELS[key]} {formatScore(item.scores, key)}</span>)}
      </div>
      <div>冲突 {item.conflict_level ?? '—'}&emsp;情绪 {item.emotion?.tone || '—'}</div>
      <div>对白 {formatRatio(item.metrics?.dialogue_ratio)}&emsp;段长 {item.metrics?.avg_paragraph_chars ?? '—'}&emsp;{item.metrics?.words ?? item.word_count} 字</div>
      {item.metrics_source === 'live' && <div>本地实时测算</div>}
      {hook && <div>最强钩子&emsp;{hook.type} {hook.strength}/10&emsp;{text.slice(0, 60).join('')}{text.length > 60 && '…'}</div>}
    </>}
  </div>
}

/** 静态轨道作为 children 传入，指针移动只更新准星、选区和一份浮层。 */
export default function PacingViewport({
  items, layout, height, axisWidth, axis, children, focusPoints, overview, selected, onClear, onOpen, onBrush,
}: Props) {
  const { chrome, alerts } = usePalette().pacingBoard
  const scroller = useRef<HTMLDivElement>(null)
  const plot = useRef<SVGSVGElement>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const [left, setLeft] = useState(0)
  const [anchor, setAnchor] = useState<number | null>(null)
  const index = cursor !== null && items[cursor] ? cursor : null
  const x = index === null ? 0 : layout.x(index)
  const brushing = overview && anchor !== null && index !== null && anchor !== index && !!items[anchor]
  const start = brushing ? Math.min(anchor, index) : 0
  const end = brushing ? Math.max(anchor, index) : 0
  const center = selected ? layout.x((selected.startIndex + selected.endIndex) / 2) : null

  useEffect(() => {
    const el = scroller.current
    if (center === null || !el) return
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
    plot.current?.focus({ preventScroll: true })
    el.scrollIntoView({ block: 'center', behavior })
    el.scrollTo({ left: center - layout.viewport / 2, behavior })
  }, [center, selected?.id, layout.viewport])

  function keyDown(event: KeyboardEvent<SVGSVGElement>) {
    const el = scroller.current
    if (!el) return
    const current = index ?? selected?.startIndex ?? layout.indexAt(el.scrollLeft + 1)
    if (event.key === 'Escape') {
      setCursor(null)
      setAnchor(null)
      onClear()
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen(items[current])
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const next = Math.max(0, Math.min(items.length - 1, current + (event.key === 'ArrowRight' ? 1 : -1)))
      const target = layout.x(next)
      if (target < el.scrollLeft + 8 || target > el.scrollLeft + layout.viewport - 8) {
        el.scrollLeft = target - layout.viewport / 2
      }
      setCursor(next)
    }
  }

  function column(event: PointerEvent<SVGRectElement>) {
    return layout.indexAt(event.clientX - event.currentTarget.getBoundingClientRect().left + layout.offset)
  }

  function release(event: PointerEvent<SVGRectElement>) {
    if (anchor === null || !items[anchor] || event.button !== 0) return
    const target = column(event)
    setCursor(null)
    setAnchor(null)
    if (overview && anchor !== target) {
      onBrush(items[Math.min(anchor, target)].chapter_no, items[Math.max(anchor, target)].chapter_no)
    } else if (anchor === target) onOpen(items[target])
  }

  return <div className="pacing-viewport">
    <div ref={scroller} className="pacing-scroll" onScroll={(event) => setLeft(event.currentTarget.scrollLeft)}>
      <svg className="pacing-axis" aria-hidden width={axisWidth} height={height} fill={chrome.axisText}>
        {axis}
      </svg>
      <svg ref={plot} className="pacing-plot" role="region" tabIndex={0} width={layout.plotWidth} height={height}
        aria-label={`节奏与冲突走势图，共 ${items.length} 章。方向键切换章节，回车查看详情，退出键清除高亮`}
        onKeyDown={keyDown} onFocus={(event) => {
          if (!selected && event.currentTarget.matches(':focus-visible')) setCursor(layout.indexAt(left + 1))
        }}
        onBlur={() => setCursor(null)}>
        {children}
        {brushing && <rect x={layout.x(start) - layout.step / 2} y={0} width={(end - start + 1) * layout.step}
          height={height} fill={chrome.minimapBand} stroke={alerts.rangeHighlightStroke} />}
        {index !== null && <g>
          <line x1={x} x2={x} y1={0} y2={height} stroke={chrome.crosshair} />
          {focusPoints(index)}
        </g>}
        <rect x={layout.offset} width={layout.step * items.length} height={height} fill={chrome.crosshair}
          fillOpacity={0} pointerEvents="all" style={{ cursor: overview ? 'crosshair' : 'pointer', touchAction: overview ? 'pan-y' : 'auto' }}
          onPointerMove={(event) => setCursor(column(event))}
          onPointerLeave={() => { if (anchor === null) setCursor(null) }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return
            event.currentTarget.setPointerCapture(event.pointerId)
            const target = column(event)
            setAnchor(target)
            setCursor(target)
          }}
          onPointerCancel={() => { setAnchor(null); setCursor(null) }}
          onPointerUp={release} />
      </svg>
    </div>
    {brushing && <span className="pacing-brush-label">
      {chapterRange({ from: items[start].chapter_no, to: items[end].chapter_no })}
    </span>}
    {!brushing && index !== null && x >= left && x <= left + layout.viewport &&
      <ChapterTip item={items[index]} x={axisWidth + x - left} width={axisWidth + layout.viewport} />}
  </div>
}

import { useState } from 'react'
import { formatRatio, formatScore } from '../../api/analysis'
import type { AnalysisTrendItem } from '../../api/types'
import { usePalette } from '../../theme/usePalette'
import { hasAnalysis, isPending, trendVolumeLabel, type PacingAlert } from '../../utils/pacingDiagnostics'
import { alertStyle, chapterRange, statusLabel } from './presentation'

interface Props {
  items: AnalysisTrendItem[]
  alerts: PacingAlert[]
  selected?: PacingAlert
  onSelect: (alert: PacingAlert) => void
  onOpen: (item: AnalysisTrendItem) => void
  onAdjust: () => void
}

function alertSummary(alert: PacingAlert) {
  switch (alert.kind) {
    case 'low_engagement_streak':
      return `均分 ${alert.average.toFixed(1)}，最低 ${alert.lowest.toFixed(1)}`
    case 'weak_hook_streak':
      return alert.strongest ? `最强钩子 ${alert.strongest}/10` : '未发现章末钩子'
    case 'dialogue_ratio_outlier':
      return `${alert.direction === 'low' ? '描写或叙述过密' : '对白偏多'}，平均占比 ${formatRatio(alert.average)}`
  }
}

const FILTERS = [['all', '全部'], ['pending', '待补跑'], ['alert', '异常']] as const

/** 风险和明细均指向同一批章节，过滤明细不会影响图上的章序。 */
export default function PacingAlertsPanel({ items, alerts, selected, onSelect, onOpen, onAdjust }: Props) {
  const colors = usePalette().pacingBoard
  const [filter, setFilter] = useState<typeof FILTERS[number][0]>('all')
  const flagged = new Set(alerts.flatMap((alert) => alert.chapterIds))
  const selectedIds = new Set(selected?.chapterIds)
  const rows = items.filter((item) => filter === 'all' || (filter === 'pending' ? isPending(item) : flagged.has(item.chapter_id)))

  return <div className="pacing-lists">
    <section className="pacing-paper">
      <div className="pacing-heading"><h2>异常区间 <small>({alerts.length})</small></h2></div>
      {!alerts.length ? <div className="pacing-empty">
        当前阈值下未检出低谷、缺钩或对白偏离区间。
        <button type="button" className="pacing-link" onClick={onAdjust}>调整阈值</button>
      </div> : <div className="pacing-rows">
        {alerts.map((alert) => {
          const { label, color, fill } = alertStyle(alert, colors.alerts)
          const active = selected?.id === alert.id
          return <button type="button" key={alert.id} aria-pressed={active}
            className="pacing-alert" style={{ borderInlineStartColor: color, background: active ? fill : undefined }}
            onClick={() => onSelect(alert)}>
            <span className="pacing-heading"><strong style={{ color }}>{label}</strong>{chapterRange(alert)}</span>
            <span>{alertSummary(alert)}</span>
            <span className="pacing-heading">
              <small>{alert.hasStale ? `含 ${alert.staleCount} 章旧正文` : `共 ${alert.chapterIds.length} 章`}</small>
              <span>{active ? '已定位' : '定位'}</span>
            </span>
          </button>
        })}
      </div>}
    </section>
    <section className="pacing-paper">
      <div className="pacing-heading">
        <h2>章节明细 <small>({rows.length})</small></h2>
        <div className="pacing-switch" role="group" aria-label="筛选章节明细">
          {FILTERS.map(([key, label]) => <button type="button" key={key} aria-pressed={key === filter}
            onClick={() => setFilter(key)}>{label}</button>)}
        </div>
      </div>
      <div className="pacing-rows">
        <div className="pacing-chapter pacing-column-head" aria-hidden>
          <span>章号</span><span>标题</span><span>卷</span><span>状态</span>
          <span>综合</span><span>吸引力</span><span>冲突</span><span>钩子</span>
        </div>
        {rows.map((item) => {
          const empty = item.is_empty
          const hook = empty ? null : item.strongest_hook
          const label = trendVolumeLabel(item)
          return <button type="button" className="pacing-chapter" key={item.chapter_id}
            data-highlight={selectedIds.has(item.chapter_id)} onClick={() => onOpen(item)}>
            <span>{item.chapter_no}</span>
            <span title={item.title}>{item.title || '未命名章节'}</span>
            <span title={label} className="pacing-volume">{label}</span>
            <span className="pacing-status" data-status={empty ? 'empty' : item.status}>{statusLabel(item)}</span>
            <span><small>综合 </small>{empty ? '—' : formatScore(item.scores)}</span>
            <span><small>吸引 </small>{empty ? '—' : formatScore(item.scores, 'engagement')}</span>
            <span className="pacing-conflict">{empty ? '—' : item.conflict_level ?? '—'}</span>
            <span><small>钩子 </small>{empty ? '—' : hook ? `${hook.type} ${hook.strength}` : hasAnalysis(item) ? '无' : '—'}</span>
          </button>
        })}
        {!rows.length && <p className="pacing-empty">没有符合条件的章节。</p>}
      </div>
    </section>
  </div>
}

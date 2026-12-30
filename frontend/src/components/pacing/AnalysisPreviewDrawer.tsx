import { Button, Drawer, Skeleton, Tag } from 'antd'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { analysisApi, formatRatio, formatScore, priorityLabel, SCORE_KEYS, SCORE_LABELS } from '../../api/analysis'
import { errorMessage } from '../../api/client'
import type { AnalysisTrendItem, Suggestion } from '../../api/types'
import { useIsMobile } from '../../hooks/useIsMobile'
import { usePalette } from '../../theme/usePalette'
import { trendVolumeLabel } from '../../utils/pacingDiagnostics'
import { formatTime } from '../../utils/time'
import { hookType, statusLabel } from './presentation'

interface Props {
  pid: number
  item?: AnalysisTrendItem
  onClose: () => void
  canReadNow: () => boolean
  canUseAI: boolean
  modelNotice?: ReactNode
  disabled: boolean
  submittingId: number | null
  onAnalyze: (item: AnalysisTrendItem) => void
}

const PRIORITY = { high: 0, medium: 1, low: 2 }

function Suggestions({ analysisId, canReadNow }: { analysisId: number; canReadNow: () => boolean }) {
  const [list, setList] = useState<Suggestion[]>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const generation = useRef(0)
  useEffect(() => {
    if (!canReadNow()) return
    const controller = new AbortController()
    const ticket = ++generation.current
    const current = () => ticket === generation.current && !controller.signal.aborted && canReadNow()
    void analysisApi.get(analysisId, controller.signal, current).then((analysis) => {
      if (current()) setList([...analysis.suggestions].sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority]))
    }, (err: unknown) => {
      if (current()) setError(errorMessage(err))
    })
    return () => controller.abort()
  }, [analysisId, retry, canReadNow])

  if (error) return <div role="alert">{error} <Button onClick={() => {
    setError('')
    setRetry((n) => n + 1)
  }}>重试加载建议</Button></div>
  if (!list) return <Skeleton active title={false} paragraph={{ rows: 2 }} />
  return <ul>{list.map((s) => <li key={s.id}>
    <strong>{priorityLabel(s.priority).label}优先级&emsp;{s.category}</strong>
    <p>{s.text}</p>
  </li>)}</ul>
}

/** 直接使用图表快照，只有修改建议才另外请求单章详情。 */
export default function AnalysisPreviewDrawer({
  pid, item, onClose, canReadNow, canUseAI, modelNotice, disabled, submittingId, onAnalyze,
}: Props) {
  const mobile = useIsMobile()
  const { hooks, states } = usePalette().pacingBoard
  const navigate = useNavigate()
  const location = useLocation()
  const empty = !!item?.is_empty
  const metrics = empty ? null : item?.metrics
  const emotion = empty ? null : item?.emotion
  const hooksList = empty ? [] : item?.hooks ?? []
  const hookCount = empty ? 0 : item?.hook_count ?? 0
  const suggestionCount = empty ? 0 : item?.suggestion_count ?? 0
  const busy = item?.status === 'analyzing'
  const title = item && <div className="pacing-drawer-title">
    第 {item.chapter_no} 章 {item.title}
    <div><Tag>{statusLabel(item)}</Tag>{trendVolumeLabel(item)}</div>
  </div>
  const footer = item && <>
    {empty && <p>{canUseAI ? '空章没有正文，暂不能阅读或分析。' : '空章没有正文，暂不能阅读。'}</p>}
    {canUseAI && modelNotice}
    <div className="pacing-drawer-actions">
      <Button onClick={() => navigate(`/projects/${pid}/chapters/${item.chapter_id}`)}>打开编辑器</Button>
      <Button disabled={empty} onClick={() => navigate(`/projects/${pid}/read/${item.chapter_id}`, {
        state: { from: location.pathname + location.search },
      })}>阅读本章</Button>
      {canUseAI && <Button type="primary" loading={submittingId === item.chapter_id}
        disabled={disabled || empty || busy} onClick={() => onAnalyze(item)}>
        {busy ? '分析中' : item.status === 'none' || empty ? '立即分析' : '重新分析'}
      </Button>}
    </div>
  </>

  return <Drawer rootClassName="pacing-drawer" width={mobile ? '100%' : 460} destroyOnHidden
    open={!!item} onClose={onClose} title={title} footer={footer}>
    {item && <div className="pacing-preview">
      <dl className="pacing-scores">
        {SCORE_KEYS.map((key) => <div key={key}>
          <dt>{key === 'overall' ? '综合' : SCORE_LABELS[key]}</dt><dd>{empty ? '—' : formatScore(item.scores, key)}</dd>
        </div>)}
        <div><dt>冲突等级</dt><dd>{empty ? '—' : item.conflict_level ?? '—'}</dd></div>
      </dl>
      {empty && <p>{item.latest_analysis_id !== null ? '正文已清空，不适用旧稿评分、文风与钩子指标。' : '本章正文为空，写入正文后可查看文风并触发分析。'}</p>}
      {!empty && item.status === 'stale' && <p style={{ color: states.staleStroke }}>正文已修改，当前评分来自旧版本</p>}
      {!empty && busy && item.scores && <p>分析中，暂显示上次评分。</p>}
      {!empty && item.analyzed_at && <small>上次分析&emsp;{formatTime(item.analyzed_at)}</small>}
      {!empty && item.conflict_types.length > 0 && <p>冲突类型&emsp;{item.conflict_types.join('、')}</p>}
      <h3>客观文风</h3>
      {!empty && item.metrics_source === 'live' && <small>本地实时测算</small>}
      <dl className="pacing-metrics">
        <div><dt>字数</dt><dd>{empty ? 0 : metrics?.words ?? item.word_count}</dd></div>
        <div><dt>段落</dt><dd>{metrics?.paragraphs ?? '—'}</dd></div>
        <div><dt>平均段长</dt><dd>{metrics?.avg_paragraph_chars ?? '—'}</dd></div>
        <div><dt>对白占比</dt><dd>{formatRatio(metrics?.dialogue_ratio)}</dd></div>
      </dl>
      <h3>情绪走向</h3>
      <p>基调&emsp;{emotion?.tone || '—'}</p>
      <p>起&emsp;{emotion?.start || '—'}&emsp;中&emsp;{emotion?.middle || '—'}&emsp;尾&emsp;{emotion?.end || '—'}</p>
      <h3>章末钩子 ({hookCount})</h3>
      {hooksList.length ? <ul>{hooksList.map((hook, i) => <li key={i}>
        <strong style={{ color: hooks[hookType(hook.type).key] }}>{hook.type}&emsp;强度 {hook.strength}/10</strong>
        <p>{hook.text}</p>
      </li>)}</ul> : <p>{empty ? '正文为空，暂无钩子数据' : item.latest_analysis_id === null ? '暂无分析记录' : '未发现章末钩子'}</p>}
      <h3>摘要</h3>
      <p>{empty ? '正文为空，暂无摘要' : item.summary || '暂无摘要'}</p>
      <h3>修改建议 ({suggestionCount})</h3>
      {!empty && item.latest_analysis_id !== null && suggestionCount > 0
        ? <Suggestions key={`${item.chapter_id}:${item.latest_analysis_id}`}
            analysisId={item.latest_analysis_id} canReadNow={canReadNow} />
        : <p>{empty ? '正文为空，暂无修改建议' : '暂无修改建议'}</p>}
    </div>}
  </Drawer>
}

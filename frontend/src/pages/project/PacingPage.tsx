import { ReloadOutlined } from '@ant-design/icons'
import { Alert, App, Button, InputNumber, Result, Select, Skeleton } from 'antd'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { analysisApi, formatRatio } from '../../api/analysis'
import { errorMessage } from '../../api/client'
import type { AnalysisTrendItem, AnalysisTrendsQuery, ProjectAnalysisTrends } from '../../api/types'
import { StudioPage } from '../../components/StudioUI'
import AnalysisPreviewDrawer from '../../components/pacing/AnalysisPreviewDrawer'
import PacingAlertsPanel from '../../components/pacing/PacingAlertsPanel'
import PacingChart from '../../components/pacing/PacingChart'
import ThresholdPanel from '../../components/pacing/ThresholdPanel'
import { submitPendingAnalysis, usePacingTrends } from '../../components/pacing/usePacingTrends'
import { useAIModelSource } from '../../hooks/useAIModelSource'
import { useElementWidth } from '../../hooks/useElementWidth'
import { useProjectAccess } from '../../hooks/useProjectAccess'
import { useProjectId } from '../../hooks/useProjectId'
import { useAIConfigStore } from '../../stores/aiConfigs'
import { useAuthStore } from '../../stores/auth'
import { useProjectStore } from '../../stores/project'
import { useTasksStore } from '../../stores/tasks'
import {
  computePacingOverview, DEFAULT_THRESHOLDS, detectPacingAlerts, parsePacingQuery, serializePacingQuery,
  trendVolumeLabel, type PacingDensity, type PacingThresholds,
} from '../../utils/pacingDiagnostics'
import { authorizationKey } from '../../utils/permissions'
import './PacingPage.css'

function Unavailable({ pid }: { pid: number }) {
  const navigate = useNavigate()
  return <Result status="info" title="当前管理模式不展示作品分析记录"
    subTitle="仅作品作者与协作者可查看 AI 分析趋势。"
    extra={<Button type="primary" onClick={() => navigate(`/projects/${pid}/overview`)}>返回作品概览</Button>} />
}

/** 成员身份或作品授权发生变化时，连同速览、请求和局部诊断状态一起重建。 */
export default function PacingPage() {
  const pid = useProjectId()
  const access = useProjectAccess(pid)
  const identity = useAuthStore((s) => `${s.status}:${s.user?.id ?? ''}:${authorizationKey(s.user)}`)
  const scopeVersion = useProjectStore((s) => s.scopeVersion)
  if (!access.ready) return <Skeleton active />
  if (!access.canRead || (access.role !== 'owner' && !access.isCollaborator)) return <Unavailable pid={pid} />
  return <PacingSession key={`${pid}:${identity}:${scopeVersion}`} pid={pid} access={access} />
}

interface SessionProps {
  pid: number
  access: ReturnType<typeof useProjectAccess>
}

function PacingSession({ pid, access }: SessionProps) {
  const [params, setParams] = useSearchParams()
  const query = useMemo(() => parsePacingQuery(params), [params])
  const result = usePacingTrends(pid, query, access.canReadNow)
  if (result.denied) return <Unavailable pid={pid} />
  return <Board pid={pid} access={access} result={result} query={query}
    onQuery={(next) => setParams(serializePacingQuery(next), { replace: true })} />
}

const DENSITIES = [['compact', '适中'], ['expanded', '展开'], ['overview', '全览']] as const
type UpdateQuery = (query: AnalysisTrendsQuery) => void

function ChapterRange({ query, onQuery }: { query: AnalysisTrendsQuery; onQuery: UpdateQuery }) {
  const [from, setFrom] = useState(query.from_chapter_no ?? null)
  const [to, setTo] = useState(query.to_chapter_no ?? null)
  function apply() {
    if (from === (query.from_chapter_no ?? null) && to === (query.to_chapter_no ?? null)) return
    onQuery({ ...query, from_chapter_no: from ?? undefined, to_chapter_no: to ?? undefined })
  }
  return <div className="pacing-range-fields" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) apply()
  }}>
    <label>起 <InputNumber aria-label="起始章号" min={1} precision={0} placeholder="首章" value={from}
      onChange={setFrom} onPressEnter={apply} /></label>
    <label>止 <InputNumber aria-label="截止章号" min={1} precision={0} placeholder="末章" value={to}
      onChange={setTo} onPressEnter={apply} /></label>
  </div>
}

function Board({ pid, access, result, query, onQuery }: SessionProps & {
  result: ReturnType<typeof usePacingTrends>
  query: AnalysisTrendsQuery
  onQuery: UpdateQuery
}) {
  const { canUseAI, isCollaborator, canUseAINow, canReadNow } = access
  const { data, refresh, refreshing, volumes, unassigned } = result
  const { message } = App.useApp()
  const [thresholds, setThresholds] = useState(DEFAULT_THRESHOLDS)
  const [adjusting, setAdjusting] = useState(false)
  const [heading, width] = useElementWidth<HTMLDivElement>()
  const [density, setDensity] = useState<PacingDensity>('compact')
  const [submitting, setSubmitting] = useState<'pending' | number | null>(null)
  const busy = useRef(false)
  const mounted = useRef(false)
  const source = useAIModelSource('text')
  const scope = serializePacingQuery(query).toString()
  const pending = data?.summary.pending_analyze_chapters ?? 0
  const disabled = submitting !== null || source === 'none'
  const modelNotice = canUseAI && source === 'none' ? <div className="pacing-note">
    {isCollaborator ? '作者未授权使用共享模型，暂不可发起分析。'
      : <>尚未配置对话模型 <Link to="/settings/ai">前往模型配置</Link></>}
  </div> : canUseAI && source === 'owner' ? <div className="pacing-note">将使用作者授权的默认对话模型，费用由作者承担。</div> : null

  useEffect(() => {
    mounted.current = true
    if (canUseAI && canUseAINow()) {
      void useAIConfigStore.getState().load().catch((error: unknown) => {
        if (mounted.current && canUseAINow()) message.error(errorMessage(error))
      })
    }
    return () => { mounted.current = false }
  }, [canUseAI, canUseAINow, message])

  async function analyze(item?: AnalysisTrendItem) {
    if (busy.current || disabled || !canUseAI || !canUseAINow() || item?.is_empty || item?.status === 'analyzing') return
    busy.current = true
    setSubmitting(item?.chapter_id ?? 'pending')
    try {
      if (item) {
        const task = await analysisApi.analyze(item.chapter_id)
        if (!mounted.current || !canUseAINow()) return
        useTasksStore.getState().track(task)
        message.success('本章分析已排队')
      } else {
        await submitPendingAnalysis({
          analyzePending: () => analysisApi.analyzePending(pid),
          refreshTasks: () => useTasksStore.getState().refresh(),
          refreshTrends: refresh,
          isCurrent: () => mounted.current && canUseAINow(),
          onQueued: (queued) => message.success(`已排队 ${queued} 章分析`),
          onEmpty: () => message.info('当前没有需要补跑的章节'),
        })
      }
    } catch (error) {
      if (mounted.current && canUseAINow()) message.error(errorMessage(error))
    } finally {
      busy.current = false
      if (mounted.current) setSubmitting(null)
    }
  }

  const pendingButton = canUseAI && <Button type="primary" loading={submitting === 'pending'}
    disabled={disabled || !data || (!scope && pending === 0)} onClick={() => void analyze()}>
    {scope ? '补跑待分析（全书）' : `补跑待分析 (${pending})`}
  </Button>
  const clear = () => onQuery({})
  const options = [
    { label: '全书', value: 'all' },
    ...volumes.map((v) => ({ label: `${trendVolumeLabel(v)} (${v.chapter_count})`, value: String(v.volume_no) })),
    { label: `未归卷 (${unassigned})`, value: 'unassigned' },
  ]
  const actions = <>
    <Button aria-expanded={adjusting} onClick={() => setAdjusting(!adjusting)}>诊断阈值</Button>
    <Button icon={<ReloadOutlined />} loading={refreshing} onClick={refresh}>刷新</Button>
    {pendingButton}
  </>

  return <div className="pacing-board" ref={heading}>
    <StudioPage title="节奏看板" hint="基于各章已有分析生成，不额外消耗模型额度。" action={actions}>
      {modelNotice}
      <div className="pacing-filters">
        <label className="pacing-scope">范围
          <Select aria-label="章节范围" options={options} value={query.unassigned ? 'unassigned' : String(query.volume_no ?? 'all')}
            onChange={(value) => onQuery({ ...query, unassigned: value === 'unassigned',
              volume_no: value === 'all' || value === 'unassigned' ? undefined : Number(value) })} />
        </label>
        <ChapterRange key={scope} query={query} onQuery={onQuery} />
        <Button type="text" onClick={clear}>清除筛选</Button>
        <div className="pacing-density">密度
          <div className="pacing-switch" role="group" aria-label="章节密度">
            {DENSITIES.map(([key, label]) => <button key={key} type="button"
              aria-pressed={density === key} onClick={() => setDensity(key)}>{label}</button>)}
          </div>
        </div>
      </div>
      <ThresholdPanel open={adjusting} narrow={width > 0 && width < 768}
        onClose={() => setAdjusting(false)} value={thresholds} onChange={setThresholds} />
      {canUseAI && scope && data && <small>本范围有 {pending} 章待补跑。补跑会处理全书未分析或正文已修改的章节。</small>}
      {result.error !== undefined && <Alert type="error" showIcon message={errorMessage(result.error)}
        action={<Button onClick={refresh}>重试</Button>} />}
      {!data && refreshing && <Skeleton active />}
      {data && (data.items.length > 0 ? <Report key={scope} data={data} thresholds={thresholds} density={density}
        pendingButton={pendingButton} onBrush={(from, to) => {
          setDensity('compact')
          onQuery({ ...query, from_chapter_no: from, to_chapter_no: to })
        }} onAdjust={() => {
          setAdjusting(true)
          heading.current?.scrollIntoView({ block: 'start' })
        }} drawer={{
          pid, canReadNow, canUseAI, disabled, modelNotice, submittingId: typeof submitting === 'number' ? submitting : null,
          onAnalyze: (item) => void analyze(item),
        }} /> : <div className="pacing-paper pacing-note">
          {scope ? <>当前筛选范围内没有章节。<Button onClick={clear}>清除筛选</Button></>
            : <>还没有章节可分析。先去创建章节或从大纲导入后，这里会展示节奏与钩子走势。<Link to={`/projects/${pid}/chapters`}>前往章节</Link></>}
        </div>)}
    </StudioPage>
  </div>
}

interface ReportProps {
  data: ProjectAnalysisTrends
  thresholds: PacingThresholds
  density: PacingDensity
  pendingButton: ReactNode
  onBrush: (from: number, to: number) => void
  onAdjust: () => void
  drawer: Omit<React.ComponentProps<typeof AnalysisPreviewDrawer>, 'item' | 'onClose'>
}

/** 只记选中的 ID。任务完成后在新快照里取回当前章，建议随最新分析 ID 一起切换。 */
function Report({ data, thresholds, density, pendingButton, onBrush, onAdjust, drawer }: ReportProps) {
  const { items, summary } = data
  const alerts = useMemo(() => detectPacingAlerts(items, thresholds), [items, thresholds])
  const overview = useMemo(() => computePacingOverview(items, summary, thresholds), [items, summary, thresholds])
  const [selectedId, setSelectedId] = useState<string>()
  const [chapterId, setChapterId] = useState<number>()
  const selected = alerts.find((alert) => alert.id === selectedId)
  const item = items.find((chapter) => chapter.chapter_id === chapterId)
  const open = (chapter: AnalysisTrendItem) => setChapterId(chapter.chapter_id)
  const score = (n?: number) => n?.toFixed(1) ?? '—'
  const valleys = alerts.filter((alert) => alert.kind === 'low_engagement_streak').length
  return <>
    <dl className="pacing-ledger">
      <div><dt>已分析覆盖</dt><dd><strong>{overview.covered} / {overview.nonEmpty}</strong> 章</dd>
        <dd>{formatRatio(overview.coverage)}&emsp;含 {overview.stale} 章旧正文</dd></div>
      <div><dt>平均综合分</dt><dd><strong>{score(overview.overall)}</strong> 分</dd>
        <dd>有效 {overview.overallCount} 章</dd></div>
      <div><dt>节奏 / 吸引力</dt><dd><strong>{score(overview.pacing)} / {score(overview.engagement)}</strong></dd>
        <dd>低谷段 {valleys} 处</dd></div>
      <div><dt>平均对白占比</dt><dd><strong>{formatRatio(overview.dialogue)}</strong></dd>
        <dd>非空 {overview.dialogueCount} 章</dd></div>
      <div><dt>强钩子覆盖</dt><dd><strong>{formatRatio(overview.strongRatio)}</strong></dd>
        <dd>{overview.strong} / {overview.hookCount} 章</dd></div>
    </dl>
    <PacingChart items={items} alerts={alerts} selected={selected} thresholds={thresholds} density={density}
      noScores={overview.covered === 0} pendingButton={pendingButton} onClear={() => setSelectedId(undefined)}
      onOpen={open} onBrush={onBrush} />
    <PacingAlertsPanel items={items} alerts={alerts} selected={selected}
      onSelect={(alert) => setSelectedId(alert.id)} onOpen={open} onAdjust={onAdjust} />
    <AnalysisPreviewDrawer {...drawer} item={item} onClose={() => setChapterId(undefined)} />
  </>
}

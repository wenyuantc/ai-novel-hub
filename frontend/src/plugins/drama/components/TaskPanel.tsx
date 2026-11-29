import { Alert, Button, Card, Popconfirm, Progress, Space, Typography } from 'antd'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import type { Task } from '../../../api/types'
import { taskApi } from '../../../api/tasks'
import { useMergeTask } from '../useMergeTask'
import { isCurrentDramaTask } from '../mediaState'
import { useTasksStore } from '../../../stores/tasks'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import type { AIModelSource } from '../../../utils/projectAccess'
import { useHasAIConfig } from '../../../hooks/useHasAIConfig'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { useTaskStream } from '../../../hooks/useTaskStream'
import { dramaApi, type DramaTaskKind } from '../api'
import type { EpisodeModelBinding } from '../useEpisodeModelSettings'
import type { Access } from './PageScope'

export type RunDramaTask = (kind: Exclude<DramaTaskKind, 'drama.image' | 'drama.video' | 'drama.merge'>, params?: Record<string, unknown>) => void

export interface LookImageAction {
  model: AIModelSource
  pendingLookId: number | null
  generate?: (lookId: number) => void
  generateTargets?: (targets: {type: 'look' | 'scene' | 'prop'; id: number}[]) => void
}
export interface MediaTaskAction {
  pending: boolean
  generate?: (shotIds: number[]) => void
  merge?: (shotIds: number[]) => void
}

export default function TaskPanel({
  pid,
  sid,
  eid,
  access,
  refresh,
  modelBinding,
  children,
}: {
  pid?: number
  sid: number
  eid?: number
  access: Access
  refresh: () => void
  modelBinding?: EpisodeModelBinding
  children: (run?: RunDramaTask, image?: LookImageAction, media?: MediaTaskAction) => ReactNode
}) {
  const config = useHasAIConfig()
  const imageModel = useAIModelSource('image')
  const videoModel = useAIModelSource('video')
  const catalog = useAIConfigStore((store) => store.configs)
  const imageAvailable = imageModel === 'own' || imageModel === 'owner'
  const [pendingLookId, setPendingLookId] = useState<number | null>(null)
  const loadConfigs = useAIConfigStore((store) => store.load)
  const stream = useTaskStream()
  const merge = useMergeTask()
  const refreshing = useRef(refresh)
  useEffect(() => { refreshing.current = refresh }, [refresh])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [imageSaved, setImageSaved] = useState(false)
  const [draft, setDraft] = useState<{ task: Task; value: unknown } | null>(null)
  useEffect(() => {
    if (!access.canUseAI) return
    let current = true
    void loadConfigs().catch((e) => {
      if (current) setError(errorMessage(e))
    })
    return () => {
      current = false
    }
  }, [access.canUseAI, loadConfigs])
  const start = async (kind: DramaTaskKind, params: Record<string, unknown> = {}, lookId?: number) => {
    const isImage = kind === 'drama.image'
    const isVideo = kind === 'drama.video'
    const isMerge = kind === 'drama.merge'
    const modelType = isImage ? 'image' : isVideo ? 'video' : 'text'
    const availableModel = isMerge || (isImage ? imageAvailable : isVideo ? videoModel === 'own' || videoModel === 'owner' : config)
    if (pending || !availableModel || !access.canEditNow() || (!isMerge && !access.canUseAINow())) return
    const configId = isMerge ? undefined : modelBinding?.configFor(modelType)
    if (!isMerge && modelBinding && configId === undefined) return
    const seenConfig = catalog.find((item) => item.id === configId || (configId == null && item.model_type === modelType && item.is_default))
    const instance = modelBinding?.instanceFor?.(modelType) ?? seenConfig?.instance_key
    const taskParams = isMerge ? params : { ...params, ...(modelBinding ? { ai_config_id: configId ?? undefined } : {}), ...(instance ? { expected_config_instance_key: instance } : {}) }
    setPending(true)
    setPendingLookId(lookId ?? null)
    setImageSaved(false)
    setError('')
    stream.reset()
    try {
      const task = await dramaApi.task(sid, eid, kind, taskParams)
      if (!access.canEditNow() || (!isMerge && !access.canUseAINow())) return
      useTasksStore.getState().track(task)
      if (isImage || isVideo || isMerge) refresh()
      const end = isMerge ? await merge.follow(task) : await stream.follow(task)
      if (!access.canEditNow() || (!isMerge && !access.canUseAINow())) return
      if (isVideo || isMerge) { refresh(); return }
      if (isImage) {
        setImageSaved(end.status === 'succeeded' && !('unpublished' in end && end.unpublished))
        refresh()
        return
      }
      if (end.status !== 'succeeded') return
      if ('result' in end && end.result && typeof end.result === 'object' && 'applied' in end.result && end.result.applied === false) {
        setDraft({ task, value: 'draft' in end.result ? end.result.draft : end.result })
      }
      refresh()
    } catch (e) {
      if (access.canEditNow() && (isMerge || access.canUseAINow())) {
        setError(errorMessage(e))
        if (configId != null) modelBinding?.reload?.()
      }
    } finally {
      setPendingLookId(null)
      setPending(false)
    }
  }
  const apply = async () => {
    if (!draft || pending || !access.canEditNow() || !access.canUseAINow()) return
    setPending(true)
    try {
      await dramaApi.apply(sid, eid, draft.task)
      if (access.canUseAINow()) {
        setDraft(null)
        refresh()
      }
    } catch (e) {
      if (access.canUseAINow()) setError(errorMessage(e))
    } finally {
      setPending(false)
    }
  }
  const {follow} = stream
  const mergeFollow = merge.follow
  const {canUseAINow, canEditNow} = access
  useEffect(() => {
    if (!pid || pending || !canEditNow()) return
    let current = true
    void taskApi.list({ project_id: pid, active: true, limit: 100 }).then(async (tasks) => {
      if (!current || pending || !canEditNow()) return
      const active = tasks.find((task) => isCurrentDramaTask(task, sid, eid) &&
        (task.kind === 'drama.merge' || canUseAINow()))
      if (!active) return
      setPending(true)
      try {
        await (active.kind === 'drama.merge' ? mergeFollow(active) : follow(active))
        if (canEditNow()) refreshing.current()
      } finally { if (canEditNow()) setPending(false) }
    }).catch((e) => { if (current && canEditNow()) setError(errorMessage(e)) })
    return () => { current = false }
  }, [pid, sid, eid, pending, canEditNow, canUseAINow, follow, mergeFollow])
  const activeTask = merge.running ? merge.task : stream.task
  const running = merge.running || stream.running
  const allowed = access.canEdit && access.canUseAI
  const available = allowed && !pending && (!modelBinding || modelBinding.ready)
  const textAvailable = available && !draft
  const imageAction: LookImageAction | undefined = allowed
    ? {
        model: imageModel,
        pendingLookId,
        generate:
          available && imageAvailable && !modelBinding?.unavailable?.includes('image')
            ? (id) => start('drama.image', { targets: [{ type: 'look', id }] }, id)
            : undefined,
        generateTargets: available && imageAvailable && !modelBinding?.unavailable?.includes('image')
          ? (targets) => start('drama.image', { targets }) : undefined,
      }
    : undefined
  return (
    <>
      {!modelBinding && access.canUseAI && config === false && (
        <Alert showIcon type="info" message="改写剧本、提取资产和生成提示词需要文本模型" action={<Link to="/settings/ai">配置模型</Link>} />
      )}
      {children(textAvailable && config && !modelBinding?.unavailable?.includes('text') ? start : undefined, imageAction, {
        pending,
        generate: available && (videoModel === 'own' || videoModel === 'owner') && !modelBinding?.unavailable?.includes('video') ? (shot_ids) => start('drama.video', { shot_ids }) : undefined,
        merge: access.canEdit && !pending ? (shot_ids) => start('drama.merge', { shot_ids }) : undefined,
      })}
      {imageSaved && <Alert type="success" showIcon message="图片已保存，可在图片历史中查看和选用。" closable onClose={() => setImageSaved(false)} />}
      {(error || stream.error || merge.error) && <Alert type="error" showIcon message={error || stream.error || merge.error} />}
      {running && access.canEdit && (
        <Card
          size="small"
          title={activeTask?.title ?? '后台任务'}
          extra={<Button onClick={() => void (merge.running ? merge.cancel() : stream.cancel()).catch((e) => setError(errorMessage(e)))}>取消任务</Button>}
        >
          <div role="status">{stream.reconnecting ? '正在重新连接…' : activeTask?.stage}</div>
          <Progress percent={activeTask?.progress ?? 0} />
          {stream.text && <pre className="drama-output">{stream.text}</pre>}
        </Card>
      )}
      {draft && access.canUseAI && (
        <Alert
          type="warning"
          message="内容已被修改，AI 结果已保留为草稿"
          description={
            <>
              <details>
                <summary>查看 AI 草稿</summary>
                <Typography.Paragraph>
                  <pre className="drama-output">
                    {typeof draft.value === 'string' ? draft.value : JSON.stringify(draft.value, null, 2)}
                  </pre>
                </Typography.Paragraph>
              </details>
              <Space>
                <Button onClick={() => setDraft(null)}>保留当前内容</Button>
                <Popconfirm title="采用 AI 草稿并更新当前内容？" onConfirm={apply}>
                  <Button disabled={pending}>采用 AI 结果</Button>
                </Popconfirm>
              </Space>
            </>
          }
        />
      )}
    </>
  )
}

import { Alert, Button, Card, Popconfirm, Progress, Space, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import type { Task } from '../../../api/types'
import { taskApi } from '../../../api/tasks'
import { useMergeTask } from '../useMergeTask'
import { useImageTasks } from '../useImageTasks'
import { isCurrentDramaTask } from '../mediaState'
import { assetTargetKey, extractTargets } from '../assetBatch'
import type { ImageTarget } from '../assetTypes'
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

export interface TextTaskAction {
  pending: boolean
  pendingPromptTargets: ReadonlySet<string>
  promptMode: 'single' | 'batch' | null
  run?: RunDramaTask
  runBatchPrompts?: (targets: ImageTarget[]) => void
}

export interface LookImageAction {
  model: AIModelSource
  pendingLookId: number | null
  pendingTargets?: ReadonlySet<string>
  batchPending?: boolean
  generate?: (lookId: number) => void
  generateTargets?: (targets: ImageTarget[]) => void
  generateBatch?: (targets: ImageTarget[]) => void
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
  children: (run?: RunDramaTask, image?: LookImageAction, media?: MediaTaskAction, text?: TextTaskAction) => ReactNode
}) {
  const config = useHasAIConfig()
  const imageModel = useAIModelSource('image')
  const videoModel = useAIModelSource('video')
  const catalog = useAIConfigStore((store) => store.configs)
  const imageAvailable = imageModel === 'own' || imageModel === 'owner'
  const videoAvailable = videoModel === 'own' || videoModel === 'owner'
  const loadConfigs = useAIConfigStore((store) => store.load)
  const stream = useTaskStream()
  const merge = useMergeTask()
  const refreshing = useRef(refresh)
  useEffect(() => { refreshing.current = refresh }, [refresh])

  const { canUseAINow, canEditNow } = access
  const canRunImageNow = useCallback(() => canEditNow() && canUseAINow(), [canEditNow, canUseAINow])
  const notifyRefresh = useCallback(() => refreshing.current(), [])
  const imageTasks = useImageTasks({ canRunNow: canRunImageNow, onRefresh: notifyRefresh })

  const [streamPending, setStreamPending] = useState(false)
  const [mergePending, setMergePending] = useState(false)
  const [promptTargets, setPromptTargets] = useState<ReadonlySet<string>>(() => new Set())
  const [promptMode, setPromptMode] = useState<'single' | 'batch' | null>(null)
  const [error, setError] = useState('')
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

  const resolveTaskParams = (modelType: 'text' | 'image' | 'video', params: Record<string, unknown>) => {
    const configId = modelBinding?.configFor(modelType)
    if (modelBinding && configId === undefined) return null
    const seenConfig = catalog.find((item) => item.id === configId || (configId == null && item.model_type === modelType && item.is_default))
    const instance = modelBinding?.instanceFor?.(modelType) ?? seenConfig?.instance_key
    return {
      configId,
      taskParams: {
        ...params,
        ...(modelBinding ? { ai_config_id: configId ?? undefined } : {}),
        ...(instance ? { expected_config_instance_key: instance } : {}),
      },
    }
  }

  const startStream = async (
    kind: Exclude<DramaTaskKind, 'drama.image' | 'drama.merge'>,
    params: Record<string, unknown> = {},
    explicitPromptMode?: 'single' | 'batch',
  ) => {
    const isVideo = kind === 'drama.video'
    const modelType = isVideo ? 'video' : 'text'
    const availableModel = isVideo ? videoAvailable : config
    if (streamPending || !availableModel || !access.canEditNow() || !access.canUseAINow()) return
    const resolved = resolveTaskParams(modelType, params)
    if (!resolved) return
    const { configId, taskParams } = resolved

    setStreamPending(true)
    if (kind === 'drama.prompts') {
      const targets = extractTargets(params)
      setPromptTargets(new Set(targets.map((target) => assetTargetKey(target.type, target.id))))
      setPromptMode(explicitPromptMode ?? (targets.length > 1 ? 'batch' : 'single'))
    } else {
      setPromptTargets(new Set())
      setPromptMode(null)
    }
    setError('')
    stream.reset()
    try {
      const task = await dramaApi.task(sid, eid, kind, taskParams)
      if (!access.canEditNow() || !access.canUseAINow()) return
      useTasksStore.getState().track(task)
      if (isVideo) refresh()
      const end = await stream.follow(task)
      if (!access.canEditNow() || !access.canUseAINow()) return
      if (isVideo) { refresh(); return }
      if (end.status !== 'succeeded') return
      if ('result' in end && end.result && typeof end.result === 'object' && 'applied' in end.result && end.result.applied === false) {
        setDraft({ task, value: 'draft' in end.result ? end.result.draft : end.result })
      }
      refresh()
    } catch (e) {
      if (access.canEditNow() && access.canUseAINow()) {
        setError(errorMessage(e))
        if (configId != null) modelBinding?.reload?.()
      }
    } finally {
      setStreamPending(false)
      setPromptTargets(new Set())
      setPromptMode(null)
    }
  }

  const startMerge = async (shot_ids: number[]) => {
    if (mergePending || !access.canEditNow()) return
    setMergePending(true)
    setError('')
    try {
      const task = await dramaApi.task(sid, eid, 'drama.merge', { shot_ids })
      if (!access.canEditNow()) return
      useTasksStore.getState().track(task)
      refresh()
      await merge.follow(task)
      if (access.canEditNow()) refresh()
    } catch (e) {
      if (access.canEditNow()) setError(errorMessage(e))
    } finally {
      setMergePending(false)
    }
  }

  const startImage = async (targets: ImageTarget[], mode: 'single' | 'batch') => {
    if (!targets.length || !imageAvailable || !access.canEditNow() || !access.canUseAINow()) return
    const resolved = resolveTaskParams('image', { targets })
    if (!resolved) return
    const { configId, taskParams } = resolved
    await imageTasks.start(
      targets,
      mode,
      () => dramaApi.task(sid, eid, 'drama.image', taskParams),
      () => { if (configId != null) modelBinding?.reload?.() },
    )
  }

  const apply = async () => {
    if (!draft || streamPending || !access.canEditNow() || !access.canUseAINow()) return
    setStreamPending(true)
    try {
      await dramaApi.apply(sid, eid, draft.task)
      if (access.canUseAINow()) {
        setDraft(null)
        refresh()
      }
    } catch (e) {
      if (access.canUseAINow()) setError(errorMessage(e))
    } finally {
      setStreamPending(false)
    }
  }

  const { follow } = stream
  const mergeFollow = merge.follow
  const attachImage = imageTasks.attach

  useEffect(() => {
    if (!pid || !canEditNow()) return
    let current = true
    void taskApi.list({ project_id: pid, active: true, limit: 100 }).then((tasks) => {
      if (!current || !canEditNow()) return
      const matching = tasks.filter((task) => isCurrentDramaTask(task, sid, eid) &&
        (task.kind === 'drama.merge' || canUseAINow()))
      let attachedStream = false
      let attachedMerge = false
      for (const task of matching) {
        if (task.kind === 'drama.image') {
          attachImage(task)
        } else if (task.kind === 'drama.merge' && !attachedMerge) {
          attachedMerge = true
          setMergePending(true)
          void mergeFollow(task).then(() => {
            if (canEditNow()) refreshing.current()
          }).finally(() => {
            if (canEditNow()) setMergePending(false)
          })
        } else if (task.kind !== 'drama.merge' && !attachedStream) {
          attachedStream = true
          setStreamPending(true)
          void follow(task).then(() => {
            if (canEditNow()) refreshing.current()
          }).finally(() => {
            if (canEditNow()) setStreamPending(false)
          })
        }
      }
    }).catch((e) => { if (current && canEditNow()) setError(errorMessage(e)) })
    return () => { current = false }
  }, [pid, sid, eid, canEditNow, canUseAINow, follow, mergeFollow, attachImage])

  const allowed = access.canEdit && access.canUseAI
  const modelReady = !modelBinding || modelBinding.ready
  const textPermitted = allowed && config === true && !modelBinding?.unavailable?.includes('text')
  const textCanRun = textPermitted && !streamPending && !draft && modelReady
  const runText: RunDramaTask | undefined = textCanRun ? (kind, params) => startStream(kind, params) : undefined
  const textAction: TextTaskAction | undefined = textPermitted
    ? {
        pending: streamPending,
        pendingPromptTargets: promptTargets,
        promptMode,
        run: runText,
        runBatchPrompts: textCanRun ? (targets) => startStream('drama.prompts', { targets }, 'batch') : undefined,
      }
    : undefined

  const imageCanRun = allowed && imageAvailable && modelReady && !modelBinding?.unavailable?.includes('image')
  const imageAction: LookImageAction | undefined = allowed
    ? {
        model: imageModel,
        pendingLookId: null,
        pendingTargets: imageTasks.pendingTargets,
        batchPending: imageTasks.batchPending,
        generate: imageCanRun ? (id) => startImage([{ type: 'look', id }], 'single') : undefined,
        generateTargets: imageCanRun
          ? (targets) => startImage(targets, targets.length > 1 ? 'batch' : 'single')
          : undefined,
        generateBatch: imageCanRun && !imageTasks.batchPending
          ? (targets) => startImage(targets, 'batch')
          : undefined,
      }
    : undefined

  const mediaAction: MediaTaskAction = {
    pending: streamPending || mergePending,
    generate: allowed && !streamPending && modelReady && videoAvailable && !modelBinding?.unavailable?.includes('video')
      ? (shot_ids) => startStream('drama.video', { shot_ids })
      : undefined,
    merge: access.canEdit && !mergePending ? (shot_ids) => startMerge(shot_ids) : undefined,
  }

  const displayError = error || stream.error || merge.error || imageTasks.error

  const hasDockContent = Boolean(
    imageTasks.saved ||
      displayError ||
      (stream.running && access.canEdit) ||
      (merge.running && access.canEdit) ||
      (access.canEdit && imageTasks.activeTasks.length > 0) ||
      (draft && access.canUseAI),
  )

  return (
    <>
      {!modelBinding && access.canUseAI && config === false && (
        <Alert
          showIcon
          type="info"
          className="drama-alert-gap"
          message="改写剧本、提取资产和生成提示词需要文本模型"
          action={<Link to="/settings/ai">配置模型</Link>}
        />
      )}
      {children(runText, imageAction, mediaAction, textAction)}
      {hasDockContent && (
        <div className="drama-task-dock">
          {imageTasks.saved && (
            <Alert
              type="success"
              showIcon
              message="图片已保存，可在图片历史中查看和选用。"
              closable
              onClose={imageTasks.clearSaved}
            />
          )}
          {displayError && <Alert type="error" showIcon message={displayError} />}
          {stream.running && access.canEdit && (
            <Card
              className="drama-task-card"
              size="small"
              title={stream.task?.title ?? '后台任务'}
              extra={
                <Button size="small" onClick={() => void stream.cancel().catch((e) => setError(errorMessage(e)))}>
                  取消任务
                </Button>
              }
            >
              <div className="drama-task-stage" role="status">
                {stream.reconnecting ? '正在重新连接…' : stream.task?.stage}
              </div>
              <Progress percent={stream.task?.progress ?? 0} size="small" />
              {stream.text && <pre className="drama-output">{stream.text}</pre>}
            </Card>
          )}
          {merge.running && access.canEdit && (
            <Card
              className="drama-task-card"
              size="small"
              title={merge.task?.title ?? '合成成片'}
              extra={
                <Button size="small" onClick={() => void merge.cancel().catch((e) => setError(errorMessage(e)))}>
                  取消任务
                </Button>
              }
            >
              <div className="drama-task-stage" role="status">
                {merge.task?.stage}
              </div>
              <Progress percent={merge.task?.progress ?? 0} size="small" />
            </Card>
          )}
          {access.canEdit &&
            imageTasks.activeTasks.map((item) => (
              <Card
                key={item.key}
                className="drama-task-card"
                size="small"
                title={item.task.title || '生成素材图片'}
                extra={
                  <Button size="small" onClick={() => void imageTasks.cancel(item.task)}>
                    取消任务
                  </Button>
                }
              >
                <div className="drama-task-stage" role="status">
                  {item.reconnecting ? '正在重新连接…' : item.task.stage}
                </div>
                <Progress percent={item.task.progress ?? 0} size="small" />
              </Card>
            ))}
          {draft && access.canUseAI && (
            <Alert
              type="warning"
              showIcon
              message="内容已被修改，AI 结果已保留为草稿"
              description={
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <details className="drama-prompt-disclosure">
                    <summary>查看 AI 草稿</summary>
                    <div className="drama-prompt-disclosure-body">
                      <Typography.Paragraph style={{ marginBottom: 0 }}>
                        <pre className="drama-output" style={{ margin: 0 }}>
                          {typeof draft.value === 'string' ? draft.value : JSON.stringify(draft.value, null, 2)}
                        </pre>
                      </Typography.Paragraph>
                    </div>
                  </details>
                  <Space>
                    <Button onClick={() => setDraft(null)}>保留当前内容</Button>
                    <Popconfirm
                      title="采用 AI 草稿并更新当前内容？"
                      okText="采用"
                      cancelText="取消"
                      onConfirm={apply}
                    >
                      <Button type="primary" disabled={streamPending}>
                        采用 AI 结果
                      </Button>
                    </Popconfirm>
                  </Space>
                </Space>
              }
            />
          )}
        </div>
      )}
    </>
  )
}

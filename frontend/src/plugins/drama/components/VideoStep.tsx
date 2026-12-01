import { CheckSquareOutlined, ReloadOutlined, VideoCameraAddOutlined } from '@ant-design/icons'
import { Alert, Button, Checkbox, Empty, Flex, Select, Space, Spin, Tag, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { useLoader } from '../../../hooks/useLoader'
import { dramaAssetApi } from '../assetApi'
import { dramaMediaApi, type ShotVideo } from '../mediaApi'
import { VIDEO_LABEL, videoState } from '../mediaState'
import { shotApi, type Shot } from '../shots'
import type { EpisodeModelBinding } from '../useEpisodeModelSettings'
import type { Access } from './PageScope'
import type { MediaTaskAction } from './TaskPanel'
import ReferencePreview from './ReferencePreview'
import ShotInspector from './ShotInspector'
import VideoConfirm from './VideoConfirm'
import VideoVersions from './VideoVersions'
import { useDramaSettings } from '../settings'

/** 分镜选择、服务端参考预览与持久视频版本分栏展示，状态刷新不覆盖本地编辑。 */
export default function VideoStep({
  eid,
  access,
  action,
  binding,
  reloadKey,
  onDirty,
}: {
  eid: number
  access: Access
  action?: MediaTaskAction
  binding: EpisodeModelBinding
  reloadKey: number
  onDirty: (value: boolean) => void
}) {
  const { max_videos_per_shot: maxVideos, max_batch_video_shots: maxBatchVideos } = useDramaSettings()
  const source = useAIModelSource('video')
  const content = useLoader(
    useCallback(async () => {
      const [shots, assets] = await Promise.all([shotApi.list(eid), dramaAssetApi.episode(eid)])
      return { shots, assets }
    }, [eid]),
  )
  const versions = useLoader(useCallback(() => dramaMediaApi.videos(eid), [eid]))
  const reloadVersions = versions.reload
  const previousReload = useRef(reloadKey)
  const [focused, setFocused] = useState<number | null>(null)
  const [checked, setChecked] = useState<number[]>([])
  const [filter, setFilter] = useState('all')
  const [dirty, setDirty] = useState(false)
  const reloadContent = content.reload
  useEffect(() => {
    if (previousReload.current === reloadKey) return
    reloadVersions()
    if (!dirty) {
      reloadContent()
      previousReload.current = reloadKey
    }
  }, [reloadKey, dirty, reloadVersions, reloadContent])
  const [confirm, setConfirm] = useState<Shot[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const active = versions.data?.some((row) => row.status === 'pending' || row.status === 'generating')
  useEffect(() => {
    if ((!active && !action?.pending) || versions.loading || versions.error) return
    const timer = window.setTimeout(reloadVersions, 2000)
    return () => window.clearTimeout(timer)
  }, [active, action?.pending, versions.loading, versions.error, reloadVersions])
  const update = async (row: ShotVideo, remove: boolean) => {
    if (saving || !access.canEditNow()) return
    setSaving(true)
    setFailure('')
    try {
      if (remove) await dramaMediaApi.deleteVideo(row.id)
      else await dramaMediaApi.selectVideo(row.id)
      if (access.canEditNow()) versions.reload()
    } catch (e) {
      if (access.canEditNow()) setFailure(errorMessage(e))
    } finally {
      if (access.canEditNow()) setSaving(false)
    }
  }
  if (!content.data || !versions.data)
    return content.error || versions.error ? (
      <Alert
        type="error"
        showIcon
        message={content.error || versions.error}
        action={
          <Button
            onClick={() => {
              content.reload()
              versions.reload()
            }}
          >
            重试
          </Button>
        }
      />
    ) : (
      <div className="drama-loading-box">
        <Spin aria-label="读取视频制作" />
      </div>
    )
  const { shots, assets } = content.data
  if (!shots.length) return <Empty description="先到分镜页创建或拆解分镜，再生成视频。" />
  const shot = shots.find((item) => item.id === focused) ?? shots[0]
  const allVersions = versions.data
  const ownVersions = allVersions.filter((row) => row.shot_id === shot.id)
  const readyFor = (item: Shot) =>
    item.video_prompt.trim() &&
    allVersions.filter((row) => row.shot_id === item.id).length < maxVideos &&
    !allVersions.some((row) => row.shot_id === item.id && (row.status === 'pending' || row.status === 'generating'))
  const numberFor = (id: number) => shots.findIndex((item) => item.id === id) + 1
  const selected = shots.filter((item) => checked.includes(item.id))
  const canGenerate = !!action?.generate && !dirty && binding.ready
  const visible = shots.filter(
    (item) => filter === 'all' || videoState(allVersions.filter((row) => row.shot_id === item.id)) === filter,
  )
  return (
    <Flex vertical gap={16}>
      {(failure || content.error || versions.error) && (
        <Alert type="error" showIcon message={failure || content.error || versions.error} />
      )}
      {source === 'none' && access.canUseAI && (
        <Alert
          type="info"
          showIcon
          message="生成分镜视频需要视频模型"
          action={<Link to="/settings/ai">配置视频模型</Link>}
        />
      )}
      <div className="drama-video-toolbar">
        <Space wrap size={8}>
          <Button icon={<ReloadOutlined />} onClick={versions.reload}>
            刷新视频状态
          </Button>
          {access.canUseAI && access.canEdit && (
            <>
              <Button
                icon={<CheckSquareOutlined />}
                onClick={() => setChecked(shots.filter(readyFor).slice(0, maxBatchVideos).map((item) => item.id))}
                disabled={dirty || action?.pending}
              >
                勾选可生成分镜
              </Button>
              <Button
                type="primary"
                icon={<VideoCameraAddOutlined />}
                disabled={!canGenerate || !selected.length || selected.length > maxBatchVideos || selected.some((item) => !readyFor(item))}
                onClick={() => setConfirm(selected)}
              >
                生成所选（{selected.length}）
              </Button>
            </>
          )}
        </Space>
        <span className="drama-video-stats" role="status">
          {allVersions.filter((row) => row.status === 'ready').length} 个已完成版本；
          {allVersions.filter((row) => row.status === 'failed').length} 个失败版本；单次最多 {maxBatchVideos} 条分镜
        </span>
      </div>
      <div className="drama-video-layout">
        <div className="drama-shot-picker drama-video-panel">
          <Typography.Title level={2} className="drama-panel-heading">
            分镜
          </Typography.Title>
          <Select
            aria-label="按视频状态筛选"
            value={filter}
            onChange={setFilter}
            style={{ width: '100%' }}
            options={[
              { value: 'all', label: '全部状态' },
              ...Object.entries(VIDEO_LABEL).map(([value, label]) => ({ value, label })),
            ]}
          />
          {visible.map((item) => {
            const state = videoState(allVersions.filter((row) => row.shot_id === item.id))
            const isCurrent = shot.id === item.id
            return (
              <div
                key={item.id}
                className={`drama-shot-choice${isCurrent ? ' drama-shot-choice-active' : ''}`}
              >
                {access.canEdit && access.canUseAI && (
                  <Checkbox
                    aria-label={'勾选第 ' + numberFor(item.id) + ' 条分镜'}
                    checked={checked.includes(item.id)}
                    disabled={!readyFor(item) || dirty || action?.pending || (!checked.includes(item.id) && checked.length >= maxBatchVideos)}
                    onChange={(event) =>
                      setChecked((old) =>
                        event.target.checked ? [...old, item.id] : old.filter((id) => id !== item.id),
                      )
                    }
                  />
                )}
                <Button
                  type={isCurrent ? 'primary' : 'text'}
                  disabled={dirty && !isCurrent}
                  onClick={() => setFocused(item.id)}
                >
                  {numberFor(item.id)} · {item.title || '未命名'} · {item.duration_seconds} 秒
                </Button>
                <Tag color={state === 'ready' ? 'green' : state === 'failed' ? 'error' : state === 'generating' ? 'processing' : undefined}>
                  {VIDEO_LABEL[state]}
                </Tag>
              </div>
            )
          })}
          {!visible.length && <Empty description="没有符合筛选的分镜" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
        </div>
        <div className="drama-shot-detail drama-video-panel">
          <Typography.Title level={2} className="drama-panel-heading">
            第 {numberFor(shot.id)} 条 · {shot.title || '分镜详情'}
          </Typography.Title>
          <ShotInspector
            key={shot.id}
            shot={shot}
            assets={assets}
            canEdit={access.canEdit && !action?.pending}
            canEditNow={access.canEditNow}
            onDirty={(value) => {
              setDirty(value)
              onDirty(value)
            }}
            onSaved={() => content.reload()}
          />
          {!dirty && (
            <ReferencePreview
              key={[shot.id, shot.revision, binding.configFor('video'), reloadKey].join('/')}
              shotId={shot.id}
              configId={binding.configFor('video')}
              current={access.canReadNow}
            />
          )}
        </div>
        <div className="drama-shot-results drama-video-panel">
          <Flex justify="space-between" align="center" wrap gap={8}>
            <Typography.Title level={2} className="drama-panel-heading">
              视频版本
            </Typography.Title>
            {access.canEdit && access.canUseAI && (
              <Button
                type="primary"
                size="small"
                icon={<VideoCameraAddOutlined />}
                disabled={!canGenerate || !readyFor(shot)}
                onClick={() => setConfirm([shot])}
              >
                {ownVersions.length ? '重新生成 / 重试' : '生成视频'}
              </Button>
            )}
          </Flex>
          <VideoVersions
            versions={ownVersions}
            canEdit={access.canEdit}
            pending={saving || !!action?.pending}
            update={update}
          />
        </div>
      </div>
      {confirm && (
        <VideoConfirm
          shots={confirm}
          binding={binding}
          access={access}
          onConfirm={(ids) => {
            if (ids.length <= maxBatchVideos && shots.filter((item) => ids.includes(item.id)).every(readyFor)) action?.generate?.(ids)
          }}
          onClose={() => setConfirm(null)}
        />
      )}
    </Flex>
  )
}

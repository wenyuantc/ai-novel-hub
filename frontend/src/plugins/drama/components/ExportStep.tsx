import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  CheckCircleOutlined,
  CheckSquareOutlined,
  ClearOutlined,
  DeleteOutlined,
  DownloadOutlined,
  MergeCellsOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { Alert, Button, Checkbox, Empty, Flex, Popconfirm, Select, Space, Spin, Tag, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../../api/client'
import MediaVideo from '../../../components/media/MediaVideo'
import { useLoader } from '../../../hooks/useLoader'
import { formatTime } from '../../../utils/time'
import { dramaApi, type Episode } from '../api'
import { dramaMediaApi } from '../mediaApi'
import { orderedSelectedShots, selectedVideos } from '../mediaState'
import { moveShot, shotApi } from '../shots'
import type { Access } from './PageScope'
import type { MediaTaskAction } from './TaskPanel'

const EXPORT_STATUS_COLOR = {
  pending: 'default',
  processing: 'processing',
  ready: 'green',
  failed: 'error',
} as const

/** 成片按勾选顺序取各分镜的选定版本，导出记录和文件由服务器持久保存。 */
export default function ExportStep({
  episode,
  access,
  action,
  reloadKey,
  updated,
}: {
  episode: Episode
  access: Access
  action?: MediaTaskAction
  reloadKey: number
  updated: (value: Episode) => void
}) {
  const eid = episode.id
  const loaded = useLoader(
    useCallback(async () => {
      const [shots, videos, exports] = await Promise.all([
        shotApi.list(eid),
        dramaMediaApi.videos(eid),
        dramaMediaApi.exports(eid),
      ])
      return { shots, videos, exports }
    }, [eid]),
  )
  const reload = loaded.reload
  const previousReload = useRef(reloadKey)
  useEffect(() => {
    if (previousReload.current !== reloadKey) reload()
    previousReload.current = reloadKey
  }, [reloadKey, reload])
  const [order, setOrder] = useState<number[]>([])
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const active = loaded.data?.exports.some((row) => row.status === 'pending' || row.status === 'processing')
  useEffect(() => {
    if ((!active && !action?.pending) || loaded.loading || loaded.error) return
    const timer = window.setTimeout(reload, 2000)
    return () => window.clearTimeout(timer)
  }, [active, action?.pending, loaded.loading, loaded.error, reload])
  const mutate = async (job: () => Promise<unknown>) => {
    if (saving || !access.canEditNow()) return
    setSaving(true)
    setFailure('')
    try {
      await job()
      if (access.canEditNow()) reload()
    } catch (e) {
      if (access.canEditNow()) setFailure(errorMessage(e))
    } finally {
      if (access.canEditNow()) setSaving(false)
    }
  }
  const download = async (id: string) => {
    if (!access.canExportNow()) return
    try {
      await dramaMediaApi.download(id, access.canExportNow)
    } catch (e) {
      if (access.canExportNow()) setFailure(errorMessage(e))
    }
  }
  if (!loaded.data)
    return loaded.error ? (
      <Alert type="error" showIcon message={loaded.error} action={<Button onClick={reload}>重试</Button>} />
    ) : (
      <div className="drama-loading-box">
        <Spin aria-label="读取成片与分镜" />
      </div>
    )
  const { shots, videos, exports } = loaded.data
  const numberFor = (id: number) => shots.findIndex((item) => item.id === id) + 1
  const selected = selectedVideos(videos)
  const chosen = orderedSelectedShots(shots, order)
  const missing = chosen.filter((shot) => !selected.has(shot.id))
  const total = chosen.reduce(
    (sum, shot) => sum + (selected.get(shot.id)?.duration_ms ?? shot.duration_seconds * 1000),
    0,
  )
  const busy = saving || !!action?.pending
  const shift = (id: number, offset: number) => {
    const ids = chosen.map((shot) => shot.id)
    const at = ids.indexOf(id)
    const target = ids[at + offset]
    if (target !== undefined) setOrder(moveShot(ids, id, target))
  }
  return (
    <Flex vertical gap={20}>
      {(failure || loaded.error) && <Alert type="error" showIcon message={failure || loaded.error} />}
      <section className="drama-export-section">
        <div className="drama-section-bar" style={{ marginBottom: 0 }}>
          <div className="drama-section-bar-main">
            <h2 className="drama-section-bar-title">
              成片记录
              <span className="drama-count-badge">{exports.length}</span>
            </h2>
          </div>
          <Space wrap size={8}>
            <Button icon={<ReloadOutlined />} onClick={reload}>
              刷新
            </Button>
            {access.canEdit && (
              <Button
                icon={<CheckCircleOutlined />}
                disabled={busy || episode.status === 'completed'}
                onClick={() =>
                  void mutate(async () => {
                    const value = await dramaApi.updateEpisode(eid, { revision: episode.revision, status: 'completed' })
                    if (access.canEditNow()) updated(value)
                  })
                }
              >
                {episode.status === 'completed' ? '本集已完成' : '标记本集完成'}
              </Button>
            )}
          </Space>
        </div>
        {!exports.length ? (
          <Empty
            description="尚无成片。勾选下方已有视频的分镜，确认顺序后导出。"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          <div className="drama-export-grid">
            {exports.map((row) => (
              <article key={row.id}>
                <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
                  <Typography.Title level={3} className="drama-export-card-title">
                    成片 {row.id}
                  </Typography.Title>
                  <Tag color={EXPORT_STATUS_COLOR[row.status]}>
                    {{ pending: '等待拼接', processing: '拼接中', ready: '已完成', failed: '失败' }[row.status]}
                  </Tag>
                </Space>
                <p className="drama-export-card-meta">
                  {formatTime(row.created_at)} · {row.shot_video_ids.length} 段
                  {row.duration_ms != null && ` · ${(row.duration_ms / 1000).toFixed(1)} 秒`}
                </p>
                {row.status === 'ready' && row.media_object_id && (
                  <div className="drama-player">
                    <MediaVideo objectId={row.media_object_id} posterObjectId={null} label={'成片 ' + row.id} />
                  </div>
                )}
                {row.error_message && <Alert type="error" showIcon message={row.error_message} />}
                <div className="drama-export-card-actions">
                  {row.status === 'ready' && row.media_object_id && access.canExport && (
                    <Button type="primary" size="small" icon={<DownloadOutlined />} onClick={() => void download(row.media_object_id!)}>
                      下载成片
                    </Button>
                  )}
                  {access.canEdit && row.status !== 'pending' && row.status !== 'processing' && (
                    <Popconfirm
                      title="删除这个成片及其视频文件？"
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => mutate(() => dramaMediaApi.deleteExport(row.id))}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} disabled={busy}>
                        删除成片
                      </Button>
                    </Popconfirm>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="drama-export-section">
        <div className="drama-section-bar" style={{ marginBottom: 0 }}>
          <div className="drama-section-bar-main">
            <h2 className="drama-section-bar-title">
              选择成片分镜
              <span className="drama-count-badge">
                已选 {chosen.length} / {shots.length}
              </span>
            </h2>
            <p className="drama-section-bar-hint">
              按勾选顺序拼接，可用上移和下移调整。每条分镜使用标记为「用于成片」的视频版本。
            </p>
          </div>
          {access.canEdit && (
            <Space wrap size={8}>
              <Button
                icon={<CheckSquareOutlined />}
                disabled={busy}
                onClick={() => setOrder(shots.filter((shot) => selected.has(shot.id)).map((shot) => shot.id))}
              >
                按分镜顺序全选可用视频
              </Button>
              <Button icon={<ClearOutlined />} disabled={busy || !chosen.length} onClick={() => setOrder([])}>
                清空选择
              </Button>
              <Popconfirm
                title={`导出 ${chosen.length} 条分镜，共约 ${(total / 1000).toFixed(1)} 秒？`}
                description="按当前排列顺序拼接，已选定的视频版本会保存为本次快照。"
                okText="开始导出"
                cancelText="取消"
                onConfirm={() => {
                  if (access.canEditNow() && !missing.length) action?.merge?.(chosen.map((shot) => shot.id))
                }}
              >
                <Button
                  type="primary"
                  icon={<MergeCellsOutlined />}
                  disabled={busy || !action?.merge || !chosen.length || !!missing.length}
                >
                  拼接导出（{chosen.length}）
                </Button>
              </Popconfirm>
            </Space>
          )}
        </div>
        {missing.length > 0 && (
          <Alert
            type="warning"
            showIcon
            message={'尚无可用选定视频：' + missing.map((shot) => shot.title || `分镜 ${numberFor(shot.id)}`).join('、')}
          />
        )}
        <div className="drama-export-selection">
          {shots.map((shot) => {
            const row = selected.get(shot.id)
            const at = chosen.findIndex((item) => item.id === shot.id)
            const ready = videos.filter((version) => version.shot_id === shot.id && version.status === 'ready')
            const sortedShotVideos = videos.filter((item) => item.shot_id === shot.id).sort((a, b) => a.id - b.id)
            return (
              <div key={shot.id} className={`drama-export-shot${at >= 0 ? ' drama-export-shot-chosen' : ''}`}>
                {access.canEdit && (
                  <Checkbox
                    checked={at >= 0}
                    disabled={busy || !row}
                    onChange={(event) =>
                      setOrder((ids) => (event.target.checked ? [...ids, shot.id] : ids.filter((id) => id !== shot.id)))
                    }
                    aria-label={'加入成片：分镜 ' + numberFor(shot.id)}
                  />
                )}
                <span className="drama-export-shot-info">
                  分镜 {numberFor(shot.id)} · {shot.title || '未命名'}
                  {row
                    ? ` · ${((row.duration_ms ?? shot.duration_seconds * 1000) / 1000).toFixed(1)} 秒`
                    : ' · 尚未生成视频'}
                </span>
                <div className="drama-export-shot-controls">
                  {row && <Tag color="green">已选版本 {sortedShotVideos.findIndex((item) => item.id === row.id) + 1}</Tag>}
                  {access.canEdit && ready.length > 0 && (
                    <Select
                      size="small"
                      aria-label={'分镜 ' + numberFor(shot.id) + ' 的成片版本'}
                      value={row?.id}
                      disabled={busy}
                      style={{ minWidth: 112 }}
                      options={ready.map((version) => ({
                        value: version.id,
                        label: `版本 ${sortedShotVideos.findIndex((item) => item.id === version.id) + 1}`,
                      }))}
                      onChange={(id) => void mutate(() => dramaMediaApi.selectVideo(id))}
                    />
                  )}
                  {at >= 0 && (
                    <Space wrap size={4}>
                      <Tag color="blue">成片第 {at + 1} 段</Tag>
                      {access.canEdit && (
                        <>
                          <Button
                            size="small"
                            icon={<ArrowUpOutlined />}
                            disabled={busy || at === 0}
                            onClick={() => shift(shot.id, -1)}
                            aria-label={'上移分镜 ' + numberFor(shot.id)}
                          >
                            上移
                          </Button>
                          <Button
                            size="small"
                            icon={<ArrowDownOutlined />}
                            disabled={busy || at === chosen.length - 1}
                            onClick={() => shift(shot.id, 1)}
                            aria-label={'下移分镜 ' + numberFor(shot.id)}
                          >
                            下移
                          </Button>
                        </>
                      )}
                    </Space>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </section>
    </Flex>
  )
}

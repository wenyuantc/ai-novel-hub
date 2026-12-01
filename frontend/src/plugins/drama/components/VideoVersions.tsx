import { Alert, Button, Empty, Popconfirm, Space, Tag, Typography } from 'antd'
import MediaVideo from '../../../components/media/MediaVideo'
import { formatTime } from '../../../utils/time'
import type { ShotVideo } from '../mediaApi'
import { VIDEO_LABEL } from '../mediaState'
import { useDramaSettings } from '../settings'

export default function VideoVersions({
  versions,
  canEdit,
  pending,
  update,
}: {
  versions: ShotVideo[]
  canEdit: boolean
  pending: boolean
  update: (row: ShotVideo, remove: boolean) => Promise<void>
}) {
  const { max_videos_per_shot: maxVideos } = useDramaSettings()
  if (!versions.length) return <Empty description="尚未生成视频" image={Empty.PRESENTED_IMAGE_SIMPLE} />
  return (
    <div className="drama-video-versions">
      <Typography.Text type="secondary">已保留 {versions.length} / {maxVideos} 个版本</Typography.Text>
      {versions.length >= maxVideos && <Alert type="info" showIcon message={`已达 ${maxVideos} 个版本上限，请先删除旧版本。`} />}
      {[...versions]
        .sort((a, b) => b.id - a.id)
        .map((row, index, all) => (
          <article key={row.id} className={row.is_selected ? 'drama-version-selected' : undefined}>
            <Space wrap>
              <Typography.Text strong>版本 {all.length - index}</Typography.Text>
              <Tag color={row.status === 'ready' ? 'green' : row.status === 'failed' ? 'error' : 'processing'}>
                {VIDEO_LABEL[row.status]}
              </Tag>
              {row.is_selected && <Tag color="green">成片选用</Tag>}
            </Space>
            <p className="drama-version-meta">
              {formatTime(row.created_at)}
              {row.duration_ms != null && ` · ${(row.duration_ms / 1000).toFixed(1)} 秒`}
            </p>
            {row.status === 'ready' && row.media_object_id && (
              <div className="drama-player">
                <MediaVideo
                  objectId={row.media_object_id}
                  posterObjectId={row.poster_object_id}
                  label={'分镜视频版本 ' + (all.length - index)}
                />
              </div>
            )}
            {row.error_message && <Alert type="error" showIcon message={row.error_message} />}
            <details className="drama-prompt-disclosure">
              <summary>生成参数</summary>
              <div className="drama-prompt-disclosure-body">
                <pre className="drama-output" style={{ margin: 0 }}>
                  {JSON.stringify(row.params, null, 2)}
                </pre>
              </div>
            </details>
            {canEdit && row.status !== 'pending' && row.status !== 'generating' && (
              <Space wrap>
                {row.status === 'ready' && !row.is_selected && (
                  <Button size="small" type="primary" ghost disabled={pending} onClick={() => void update(row, false)}>
                    用于成片
                  </Button>
                )}
                <Popconfirm
                  title="删除这个视频版本？"
                  description="对应的视频文件也会删除。"
                  okText="删除"
                  cancelText="取消"
                  onConfirm={() => update(row, true)}
                >
                  <Button size="small" danger disabled={pending}>
                    删除版本
                  </Button>
                </Popconfirm>
              </Space>
            )}
          </article>
        ))}
    </div>
  )
}

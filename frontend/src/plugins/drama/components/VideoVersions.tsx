import { Alert, Button, Empty, Popconfirm, Space, Tag, Typography } from 'antd'
import MediaVideo from '../../../components/media/MediaVideo'
import { formatTime } from '../../../utils/time'
import type { ShotVideo } from '../mediaApi'
import { VIDEO_LABEL } from '../mediaState'

export default function VideoVersions({ versions, canEdit, pending, update }: {
  versions: ShotVideo[]; canEdit: boolean; pending: boolean; update: (row: ShotVideo, remove: boolean) => Promise<void>
}) {
  if (!versions.length) return <Empty description="尚未生成视频" image={Empty.PRESENTED_IMAGE_SIMPLE} />
  return <div className="drama-video-versions">
    {[...versions].sort((a,b) => b.id-a.id).map((row, index, all) => <article key={row.id}>
      <Space wrap><Typography.Text strong>版本 {all.length-index}</Typography.Text><Tag>{VIDEO_LABEL[row.status]}</Tag>{row.is_selected && <Tag color="green">成片选用</Tag>}</Space>
      <p>{formatTime(row.created_at)}{row.duration_ms != null && ` · ${(row.duration_ms / 1000).toFixed(1)} 秒`}</p>
      {row.status === 'ready' && row.media_object_id && <div className="drama-player"><MediaVideo objectId={row.media_object_id} posterObjectId={row.poster_object_id} label={'分镜视频版本 ' + (all.length-index)} /></div>}
      {row.error_message && <Alert type="error" message={row.error_message} />}
      <details><summary>生成参数</summary><pre className="drama-output">{JSON.stringify(row.params, null, 2)}</pre></details>
      {canEdit && row.status !== 'pending' && row.status !== 'generating' && <Space wrap>
        {row.status === 'ready' && !row.is_selected && <Button disabled={pending} onClick={() => void update(row, false)}>用于成片</Button>}
        <Popconfirm title="删除这个视频版本？" description="对应的视频文件也会删除。" okText="删除" cancelText="取消" onConfirm={() => update(row, true)}>
          <Button danger disabled={pending}>删除版本</Button>
        </Popconfirm>
      </Space>}
    </article>)}
  </div>
}

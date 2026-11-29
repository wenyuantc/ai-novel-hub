import { Alert, Button, Drawer, Empty, Flex, List, Popconfirm, Space, Spin, Tag, Typography } from 'antd'
import { useCallback, useRef, useState } from 'react'
import { buildUrl, errorMessage } from '../../../api/client'
import MediaImage from '../../../components/media/MediaImage'
import { useLoader } from '../../../hooks/useLoader'
import { dramaAssetApi } from '../assetApi'
import { assetTargetKey } from '../assetBatch'
import type { ImageOwner, ImageSummary, LookImage } from '../assetTypes'
import type { LookImageAction } from './TaskPanel'

export function Preview({ objectId, label }: { objectId: string; label: string }) {
  return (
    <a
      href={buildUrl('/media/' + encodeURIComponent(objectId))}
      target="_blank"
      rel="noreferrer"
      aria-label={'查看原图：' + label}
    >
      <MediaImage objectId={objectId} variant="thumb" alt={label} loading="lazy" />
    </a>
  )
}

export function PictureHistory({
  lookId,
  ownerType = 'look',
  label,
  canEdit,
  canEditNow,
  onChange,
}: {
  lookId: number
  ownerType?: ImageOwner
  label: string
  canEdit: boolean
  canEditNow: () => boolean
  onChange: () => void
}) {
  const { data, error, reload } = useLoader(useCallback(() => ownerType === 'look' ? dramaAssetApi.lookImages(lookId) : dramaAssetApi.images(ownerType, lookId), [lookId, ownerType]))
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const update = async (row: LookImage, remove: boolean) => {
    if (pending || !canEditNow()) return
    setPending(true)
    setFailure('')
    try {
      if (remove) await dramaAssetApi.deleteImage(row.id)
      else await dramaAssetApi.selectImage(row.id)
    } catch (e) {
      if (canEditNow()) setFailure(errorMessage(e))
    } finally {
      if (canEditNow()) {
        setPending(false)
        reload()
        onChange()
      }
    }
  }
  return (
    <>
      {(failure || error) && (
        <Alert showIcon type="error" message={failure || error} action={<Button onClick={reload}>刷新</Button>} />
      )}
      {!data ? (
        !error && <Spin aria-label="读取图片历史" />
      ) : (
        <List
          dataSource={data}
          locale={{ emptyText: <Empty description="还没有生成记录" /> }}
          renderItem={(image, index) => (
            <List.Item key={image.id}>
              <Flex vertical gap={8} style={{ width: '100%' }}>
                <Space wrap>
                  <strong>第 {data.length - index} 张</strong>
                  {image.is_selected && <Tag color="green">当前选用</Tag>}
                  {image.status === 'pending' && <Tag color="processing">生成中</Tag>}
                </Space>
                {image.status === 'ready' && image.media_object_id && (
                  <Preview objectId={image.media_object_id} label={label + ' · 第 ' + (data.length - index) + ' 张'} />
                )}
                {image.status === 'failed' && (
                  <Alert showIcon type="error" message={image.error_message || '生成失败'} />
                )}
                {image.prompt && (
                  <details>
                    <summary>本次生成提示词</summary>
                    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{image.prompt}</p>
                  </details>
                )}
                {canEdit && image.status !== 'pending' && (
                  <Space>
                    {image.status === 'ready' && !image.is_selected && (
                      <Button size="small" disabled={pending} onClick={() => void update(image, false)}>
                        选用
                      </Button>
                    )}
                    <Popconfirm
                      title="删除这张图片？"
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => update(image, true)}
                    >
                      <Button size="small" danger disabled={pending}>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                )}
              </Flex>
            </List.Item>
          )}
        />
      )}
    </>
  )
}

export default function AssetPictures({
  ownerType, asset, label, linkedNovel = false, canEdit, canEditNow, action, onChange,
}: {
  ownerType: ImageOwner
  asset: Partial<ImageSummary> & {id: number}
  label: string
  linkedNovel?: boolean
  canEdit: boolean
  canEditNow: () => boolean
  action?: LookImageAction
  onChange: () => void
}) {
  const [open, setOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [failure, setFailure] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const selected = asset.selected_image?.media_object_id
  const pending = (asset.pending_image_count ?? 0) > 0
    || Boolean(action?.pendingTargets?.has(assetTargetKey(ownerType, asset.id)))
    || (ownerType === 'look' && action?.pendingLookId === asset.id)
  const full = (asset.image_count ?? 0) >= 10
  const generate = ownerType === 'look' ? action?.generate : action?.generateTargets
  const importImage = async (file?: File) => {
    if (uploading || pending || full || !canEditNow()) return
    setFailure('')
    if (file && (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024)) {
      setFailure('请选择不超过 10MB 的 JPG、PNG 或 WebP 图片')
      return
    }
    setUploading(true)
    try {
      if (file) await dramaAssetApi.uploadImage(ownerType, asset.id, file, canEditNow)
      else await dramaAssetApi.fromNovel(ownerType, asset.id, canEditNow)
      if (canEditNow()) onChange()
    } catch (e) { if (canEditNow()) setFailure(errorMessage(e)) }
    finally { if (canEditNow()) setUploading(false) }
  }
  return (
    <Flex vertical gap={6} className="drama-asset-pictures">
      {selected && <Preview objectId={selected} label={label} />}
      {pending && <Typography.Text type="secondary">正在生成图片…</Typography.Text>}
      {!pending && asset.latest_image_error && <Alert type="error" message={asset.latest_image_error} />}
      {failure && <Alert showIcon type="error" message={failure} />}
      <Space wrap>
        {canEdit && action && (
          <Button
            type="primary"
            size="small"
            loading={pending}
            disabled={!generate || full || uploading}
            aria-label={(selected ? '重新生成图片：' : '生成图片：') + label}
            onClick={() => {
              if (pending || !canEditNow()) return
              if (ownerType === 'look') action.generate?.(asset.id)
              else action.generateTargets?.([{ type: ownerType, id: asset.id }])
            }}
          >
            {selected ? '重新生成图片' : '生成图片'}
          </Button>
        )}
        {canEdit && <>
          <input type="file" hidden ref={fileInput} accept="image/jpeg,image/png,image/webp"
            onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void importImage(file) }} />
          <Button size="small" loading={uploading} disabled={pending || full} onClick={() => fileInput.current?.click()} aria-label={'上传图片：' + label}>上传图片</Button>
          {linkedNovel && <Button size="small" disabled={pending || full || uploading} onClick={() => void importImage()}>从小说设定带入</Button>}
        </>}
        {(asset.image_count ?? 0) > 0 && <Button size="small" onClick={() => setOpen(true)}>图片历史（{asset.image_count}）</Button>}
      </Space>
      {canEdit && full && <span>已达 10 张上限，删除历史图片后可继续生成或上传。</span>}
      {open && <Drawer title={label + ' · 图片历史'} open onClose={() => setOpen(false)}>
        <PictureHistory key={[asset.id, asset.image_count, asset.pending_image_count, selected].join('/')}
          lookId={asset.id} ownerType={ownerType} label={label} canEdit={canEdit} canEditNow={canEditNow} onChange={onChange} />
      </Drawer>}
    </Flex>
  )
}

import {
  ExpandOutlined,
  HistoryOutlined,
  LinkOutlined,
  PictureOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { Alert, Button, Drawer, Empty, Popconfirm, Space, Spin, Tag } from 'antd'
import { useCallback, useRef, useState } from 'react'
import { buildUrl, errorMessage } from '../../../api/client'
import MediaImage from '../../../components/media/MediaImage'
import { useLoader } from '../../../hooks/useLoader'
import { dramaAssetApi } from '../assetApi'
import { assetTargetKey } from '../assetBatch'
import { useDramaSettings } from '../settings'
import type { ImageOwner, ImageSummary, LookImage } from '../assetTypes'
import type { LookImageAction } from './TaskPanel'

export function Preview({ objectId, label }: { objectId: string; label: string }) {
  return (
    <a
      className="drama-media-frame-link"
      href={buildUrl('/media/' + encodeURIComponent(objectId))}
      target="_blank"
      rel="noreferrer"
      aria-label={'查看原图：' + label}
    >
      <MediaImage objectId={objectId} variant="thumb" alt={label} loading="lazy" />
      <span className="drama-media-frame-zoom" aria-hidden="true">
        <ExpandOutlined />
        原图
      </span>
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
  const { data, error, reload } = useLoader(
    useCallback(
      () => (ownerType === 'look' ? dramaAssetApi.lookImages(lookId) : dramaAssetApi.images(ownerType, lookId)),
      [lookId, ownerType],
    ),
  )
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
    <div className="drama-history-list">
      {(failure || error) && (
        <Alert showIcon type="error" message={failure || error} action={<Button onClick={reload}>刷新</Button>} />
      )}
      {!data ? (
        !error && (
          <div className="drama-loading-box">
            <Spin aria-label="读取图片历史" />
          </div>
        )
      ) : data.length === 0 ? (
        <Empty description="还没有生成记录" />
      ) : (
        data.map((image, index) => (
          <article
            key={image.id}
            className={`drama-history-card${image.is_selected ? ' drama-history-card-selected' : ''}`}
          >
            <div className="drama-history-card-head">
              <Space wrap size={6}>
                <strong>第 {data.length - index} 张</strong>
                {image.is_selected && <Tag color="green">当前选用</Tag>}
                {image.status === 'pending' && <Tag color="processing">生成中</Tag>}
              </Space>
              {canEdit && image.status !== 'pending' && (
                <Space size={6}>
                  {image.status === 'ready' && !image.is_selected && (
                    <Button size="small" type="primary" ghost disabled={pending} onClick={() => void update(image, false)}>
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
            </div>
            {image.status === 'ready' && image.media_object_id && (
              <div className="drama-history-card-frame">
                <Preview objectId={image.media_object_id} label={label + ' · 第 ' + (data.length - index) + ' 张'} />
              </div>
            )}
            {image.status === 'failed' && (
              <Alert showIcon type="error" message={image.error_message || '生成失败'} />
            )}
            {image.prompt && (
              <details className="drama-prompt-disclosure">
                <summary>
                  <span className="drama-prompt-summary-label">本次生成提示词</span>
                  <span className="drama-prompt-summary-preview">{image.prompt}</span>
                </summary>
                <div className="drama-prompt-disclosure-body">{image.prompt}</div>
              </details>
            )}
          </article>
        ))
      )}
    </div>
  )
}

export default function AssetPictures({
  ownerType,
  asset,
  label,
  linkedNovel = false,
  canEdit,
  canEditNow,
  action,
  onChange,
}: {
  ownerType: ImageOwner
  asset: Partial<ImageSummary> & { id: number }
  label: string
  linkedNovel?: boolean
  canEdit: boolean
  canEditNow: () => boolean
  action?: LookImageAction
  onChange: () => void
}) {
  const [open, setOpen] = useState(false)
  const { max_images_per_asset: maxImages } = useDramaSettings()
  const [uploading, setUploading] = useState(false)
  const [failure, setFailure] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const selected = asset.selected_image?.media_object_id
  const pending =
    (asset.pending_image_count ?? 0) > 0 ||
    Boolean(action?.pendingTargets?.has(assetTargetKey(ownerType, asset.id))) ||
    (ownerType === 'look' && action?.pendingLookId === asset.id)
  const full = (asset.image_count ?? 0) >= maxImages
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
    } catch (e) {
      if (canEditNow()) setFailure(errorMessage(e))
    } finally {
      if (canEditNow()) setUploading(false)
    }
  }
  const hasButtons = canEdit || (asset.image_count ?? 0) > 0
  return (
    <div className="drama-asset-pictures">
      <div className="drama-media-frame">
        {selected ? (
          <Preview objectId={selected} label={label} />
        ) : (
          <div className="drama-media-placeholder">
            <PictureOutlined role="img" aria-label="暂无素材图" />
            <span>暂无素材图</span>
          </div>
        )}
        {pending && (
          <span className="drama-media-pending-tag" role="status">
            <Spin size="small" />
            正在生成图片…
          </span>
        )}
      </div>
      {!pending && asset.latest_image_error && (
        <div className="drama-media-notice">
          <Alert type="error" showIcon message={asset.latest_image_error} />
        </div>
      )}
      {failure && (
        <div className="drama-media-notice">
          <Alert showIcon type="error" message={failure} />
        </div>
      )}
      {hasButtons && (
        <div className="drama-media-bar">
          {canEdit && action && (
            <Button
              type="primary"
              size="small"
              icon={<PictureOutlined />}
              loading={pending}
              disabled={!generate || full || uploading}
              aria-label={(selected ? '重新生成图片：' : '生成图片：') + label}
              onClick={() => {
                if (pending || full || !canEditNow()) return
                if (ownerType === 'look') action.generate?.(asset.id)
                else action.generateTargets?.([{ type: ownerType, id: asset.id }])
              }}
            >
              {selected ? '重新生成图片' : '生成图片'}
            </Button>
          )}
          {canEdit && (
            <>
              <input
                type="file"
                hidden
                ref={fileInput}
                accept="image/jpeg,image/png,image/webp"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void importImage(file)
                }}
              />
              <Button
                size="small"
                icon={<UploadOutlined />}
                loading={uploading}
                disabled={pending || full}
                onClick={() => fileInput.current?.click()}
                aria-label={'上传图片：' + label}
              >
                上传图片
              </Button>
              {linkedNovel && (
                <Button
                  size="small"
                  icon={<LinkOutlined />}
                  disabled={pending || full || uploading}
                  onClick={() => void importImage()}
                >
                  从小说设定带入
                </Button>
              )}
            </>
          )}
          {(asset.image_count ?? 0) > 0 && (
            <Button size="small" icon={<HistoryOutlined />} onClick={() => setOpen(true)}>
              图片历史（{asset.image_count}）
            </Button>
          )}
        </div>
      )}
      {canEdit && full && (
        <span className="drama-media-notice">已达 {maxImages} 张上限，删除历史图片后可继续生成或上传。</span>
      )}
      {open && (
        <Drawer title={label + ' · 图片历史'} width={440} open onClose={() => setOpen(false)}>
          <PictureHistory
            key={[asset.id, asset.image_count, asset.pending_image_count, selected].join('/')}
            lookId={asset.id}
            ownerType={ownerType}
            label={label}
            canEdit={canEdit}
            canEditNow={canEditNow}
            onChange={onChange}
          />
        </Drawer>
      )}
    </div>
  )
}

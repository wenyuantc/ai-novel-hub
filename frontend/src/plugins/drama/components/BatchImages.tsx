import { AppstoreAddOutlined } from '@ant-design/icons'
import { Button, Modal, Select, Space, Typography } from 'antd'
import { useState } from 'react'
import { assetTargetKey } from '../assetBatch'
import { useDramaSettings } from '../settings'
import { assetName, type DramaAssets, type ImageTarget } from '../assetTypes'
import type { LookImageAction } from './TaskPanel'

/** 生成前明确选择目标；已有结果与失败记录仍计入各项当前图片上限。 */
export default function BatchImages({
  assets,
  action,
  current,
}: {
  assets: DramaAssets
  action: LookImageAction
  current: () => boolean
}) {
  const { max_images_per_asset: maxImages, max_batch_image_targets: maxBatchImages } = useDramaSettings()
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const pendingKeys = action.pendingTargets
  const trigger = action.generateBatch ?? action.generateTargets
  const options = [
    ...assets.characters.flatMap((person) =>
      person.looks.map((look) => ({
        type: 'look' as const,
        id: look.id,
        label: person.name + ' · ' + look.name,
        disabled:
          look.image_count >= maxImages ||
          look.pending_image_count > 0 ||
          Boolean(pendingKeys?.has(assetTargetKey('look', look.id))),
      })),
    ),
    ...assets.scenes.map((scene) => ({
      type: 'scene' as const,
      id: scene.id,
      label: assetName(scene),
      disabled:
        (scene.image_count ?? 0) >= maxImages ||
        (scene.pending_image_count ?? 0) > 0 ||
        Boolean(pendingKeys?.has(assetTargetKey('scene', scene.id))),
    })),
    ...assets.props.map((prop) => ({
      type: 'prop' as const,
      id: prop.id,
      label: prop.name,
      disabled:
        (prop.image_count ?? 0) >= maxImages ||
        (prop.pending_image_count ?? 0) > 0 ||
        Boolean(pendingKeys?.has(assetTargetKey('prop', prop.id))),
    })),
  ].map((option) => ({ ...option, value: option.type + '/' + option.id }))
  return (
    <>
      <Button
        icon={<AppstoreAddOutlined />}
        disabled={!trigger || Boolean(action.batchPending) || !options.some((option) => !option.disabled)}
        onClick={() => {
          setSelected([])
          setOpen(true)
        }}
      >
        批量生成素材图
      </Button>
      {open && (
        <Modal
          open
          width={520}
          title="批量生成素材图"
          okText={`生成 ${selected.length} 张`}
          cancelText="取消"
          onCancel={() => setOpen(false)}
          okButtonProps={{ disabled: !selected.length || selected.length > maxBatchImages || !trigger || Boolean(action.batchPending) }}
          onOk={() => {
            if (!current() || !trigger || selected.length > maxBatchImages) return
            const targets: ImageTarget[] = options
              .filter((option) => selected.includes(option.value) && !option.disabled)
              .map(({ type, id }) => ({ type, id }))
            if (targets.length) trigger(targets)
            setOpen(false)
          }}
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
              每次最多 {maxBatchImages} 项。各项独立生成，单项失败可从其卡片重新生成。
            </Typography.Paragraph>
            <Select
              mode="multiple"
              maxCount={maxBatchImages}
              style={{ width: '100%' }}
              placeholder="搜索并勾选需要生图的角色造型、场景或道具"
              aria-label="选择要生成图片的素材"
              value={selected}
              options={options}
              onChange={setSelected}
              optionFilterProp="label"
            />
            <Typography.Text type="secondary">
              已选 <strong>{selected.length}</strong> 项，将计入图片用量。
            </Typography.Text>
          </Space>
        </Modal>
      )}
    </>
  )
}

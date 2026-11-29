import { Button, Modal, Select, Space, Typography } from 'antd'
import { useState } from 'react'
import { assetName, type DramaAssets, type ImageTarget } from '../assetTypes'
import type { LookImageAction } from './TaskPanel'

/** 生成前明确选择目标；已有结果与失败记录仍计入每项十张上限。 */
export default function BatchImages({ assets, action, current }: { assets: DramaAssets; action: LookImageAction; current: () => boolean }) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const options = [
    ...assets.characters.flatMap((person) => person.looks.map((look) => ({ type: 'look' as const, id: look.id, label: person.name + ' · ' + look.name, disabled: look.image_count >= 10 || look.pending_image_count > 0 }))),
    ...assets.scenes.map((scene) => ({ type: 'scene' as const, id: scene.id, label: assetName(scene), disabled: (scene.image_count ?? 0) >= 10 || (scene.pending_image_count ?? 0) > 0 })),
    ...assets.props.map((prop) => ({ type: 'prop' as const, id: prop.id, label: prop.name, disabled: (prop.image_count ?? 0) >= 10 || (prop.pending_image_count ?? 0) > 0 })),
  ].map((option) => ({ ...option, value: option.type + '/' + option.id }))
  return <>
    <Button disabled={!action.generateTargets || !options.some((option) => !option.disabled)} onClick={() => { setSelected([]); setOpen(true) }}>批量生成素材图</Button>
    {open && <Modal open title="批量生成素材图" okText={`生成 ${selected.length} 张`} cancelText="取消"
      onCancel={() => setOpen(false)} okButtonProps={{ disabled: !selected.length || !action.generateTargets }}
      onOk={() => {
        if (!current()) return
        const targets: ImageTarget[] = options.filter((option) => selected.includes(option.value) && !option.disabled).map(({ type, id }) => ({ type, id }))
        if (targets.length) action.generateTargets?.(targets)
        setOpen(false)
      }}>
      <Space direction="vertical" style={{width:'100%'}}>
        <Typography.Paragraph>每次最多 30 项。各项独立生成，单项失败可从其卡片重新生成。</Typography.Paragraph>
        <Select mode="multiple" maxCount={30} style={{width:'100%'}} aria-label="选择要生成图片的素材" value={selected} options={options} onChange={setSelected} optionFilterProp="label" />
        <Typography.Text>已选 {selected.length} 项，将计入图片用量。</Typography.Text>
      </Space>
    </Modal>}
  </>
}

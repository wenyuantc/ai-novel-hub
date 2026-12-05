import { Button, Modal, Space, Tag } from 'antd'
import { useModalWidth } from '../../../hooks/useIsMobile'
import ImageCompareSlider from './ImageCompareSlider'
import type { HistoryEditInfo } from './imageStudio'

export interface CanvasImageCompareModalProps {
  open: boolean
  info: HistoryEditInfo
  onClose: () => void
}

/** 节点详情历史结果「对比源图」：只读查看精修前后的分屏对比，查看者也可使用。 */
export default function CanvasImageCompareModal({ open, info, onClose }: CanvasImageCompareModalProps) {
  const width = useModalWidth(880)
  return (
    <Modal
      open={open}
      title="对比源图"
      width={width}
      onCancel={onClose}
      destroyOnHidden
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Space size={4} wrap>
          <Tag color="blue">{info.modeLabel}</Tag>
          {info.scaleLabel && <Tag>{info.scaleLabel}</Tag>}
          {info.toolEngine && <Tag color="geekblue">专有引擎</Tag>}
          {info.inputDownscaled && <Tag color="warning">输入已先缩小</Tag>}
          {info.featherSkipped && <Tag color="warning">未羽化</Tag>}
        </Space>
        {info.beforeObjectId && info.afterObjectId && (
          <ImageCompareSlider
            beforeObjectId={info.beforeObjectId}
            afterObjectId={info.afterObjectId}
            transparent={info.transparent}
          />
        )}
      </Space>
    </Modal>
  )
}

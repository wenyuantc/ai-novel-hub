import { Input, Modal, Typography } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { useEffect, useRef } from 'react'

interface Props {
  open: boolean
  title?: string
  text: string
  onClose: () => void
}

/** 剪贴板写入受限时的降级手动复制弹窗，打开后自动全选便于 Ctrl/⌘ + C。 */
export default function ManualCopyModal({ open, title = '手动复制', text, onClose }: Props) {
  const areaRef = useRef<TextAreaRef>(null)

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      const el = areaRef.current?.resizableTextArea?.textArea
      if (!el) return
      el.focus()
      el.select()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [open, text])

  return (
    <Modal
      open={open}
      title={title}
      onCancel={onClose}
      onOk={onClose}
      okText="关闭"
      cancelButtonProps={{ style: { display: 'none' } }}
      destroyOnHidden
    >
      <Typography.Paragraph type="secondary" style={{ marginBottom: 10 }}>
        浏览器限制了自动剪贴板写入，请按 Ctrl/⌘ + C 手动复制。
      </Typography.Paragraph>
      <Input.TextArea
        ref={areaRef}
        aria-label={title}
        value={text}
        readOnly
        autoSize={{ minRows: 6, maxRows: 16 }}
      />
    </Modal>
  )
}

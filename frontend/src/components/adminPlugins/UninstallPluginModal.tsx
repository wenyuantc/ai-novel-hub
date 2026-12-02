import { Alert, Button, Checkbox, Modal, Space, Typography } from 'antd'
import { useRef, useState } from 'react'
import type { CommunityPlugin } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'

export interface UninstallPluginModalProps {
  item: CommunityPlugin
  writable: boolean
  busy: boolean
  blocked?: boolean
  error?: string | null
  notice?: string | null
  onCancel: () => void
  onSubmit: (purgeData: boolean) => Promise<boolean>
}

export function UninstallPluginModal({ item, writable, busy, blocked = false, error, notice, onCancel, onSubmit }: UninstallPluginModalProps) {
  const width = useModalWidth(540)
  const [purgeData, setPurgeData] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const disabled = !writable || busy || blocked
  return <Modal open title={`卸载「${item.name}」？`} width={width} onCancel={onCancel} closable={!busy} maskClosable={!busy} keyboard={!busy} destroyOnHidden afterOpenChange={(open) => { if (open) cancelRef.current?.focus() }} footer={<Space wrap>
    <Button ref={cancelRef} autoFocus disabled={busy} onClick={onCancel}>取消</Button>
    <Button danger type="primary" loading={busy} disabled={disabled} onClick={async () => { if (!disabled && await onSubmit(purgeData)) onCancel() }}>确认卸载</Button>
  </Space>}>
    <Space direction="vertical" style={{ width: '100%', minWidth: 0 }}>
      {error && <Alert type="error" showIcon message={error} />}
      {notice && <Alert type="warning" showIcon message={notice} />}
      <Typography.Paragraph>卸载后，入口将对所有作者关闭，插件与静态文件会被移除。</Typography.Paragraph>
      <Checkbox checked={purgeData} disabled={disabled} onChange={(event) => setPurgeData(event.target.checked)}>同时彻底清除该插件的全部 KV 数据与设置</Checkbox>
      <Alert type={purgeData ? 'error' : 'info'} showIcon message={purgeData ? '永久删除全部 KV 数据与设置，无法恢复' : '保留全部 KV 数据与设置'} description={purgeData ? '勾选后，所有作品和用户在该插件中保存的数据及插件设置将被永久删除，重装也无法恢复。' : '默认仅卸载插件，保留全部已存数据与设置；重装同一插件后可继续使用。'} />
    </Space>
  </Modal>
}

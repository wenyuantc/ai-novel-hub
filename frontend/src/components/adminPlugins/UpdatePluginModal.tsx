import { Alert, Form, Input, Modal, Space, Typography } from 'antd'
import { useState } from 'react'
import type { CommunityPlugin, CommunityPluginUpdate } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'
import { PluginConnections, PluginPermissions } from './CommunityPluginInfo'
import { tokenPatch, type MarketEntry, type TokenAction } from './communityAdminUtils'
import { TokenFields } from './TokenFields'

interface UpdateValues { github_ref?: string; token?: string }
export interface UpdatePluginModalProps {
  item: CommunityPlugin
  entry?: MarketEntry
  writable: boolean
  busy: boolean
  blocked?: boolean
  error?: string | null
  notice?: string | null
  onCancel: () => void
  onSubmit: (body: CommunityPluginUpdate) => Promise<boolean>
}

export function UpdatePluginModal({ item, entry, writable, busy, blocked = false, error, notice, onCancel, onSubmit }: UpdatePluginModalProps) {
  const width = useModalWidth(580)
  const [form] = Form.useForm<UpdateValues>()
  const [action, setAction] = useState<TokenAction>('keep')
  const disabled = !writable || busy || blocked
  async function submit(values: UpdateValues) {
    if (disabled) return
    if (await onSubmit({ revision: item.revision, ...(values.github_ref?.trim() ? { github_ref: values.github_ref.trim() } : {}), ...tokenPatch(action, values.token ?? '') })) { form.resetFields(); onCancel() }
  }
  return <Modal open title={`更新「${item.name}」`} width={width} onCancel={onCancel} onOk={() => form.submit()} okText="确认更新" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled }} cancelButtonProps={{ disabled: busy }} closable={!busy} maskClosable={!busy} keyboard={!busy} destroyOnHidden>
    <Space direction="vertical" style={{ width: '100%', minWidth: 0 }}>
      {error && <Alert type="error" showIcon message={error} />}
      {notice && <Alert type="warning" showIcon message={notice} />}
      <Typography.Paragraph style={{ overflowWrap: 'anywhere' }}>当前版本 {item.version} · {item.github_repo} / {item.github_ref}{entry && ` · 源中版本 ${entry.version}`}</Typography.Paragraph>
      <Alert type="warning" showIcon message="更新可能改变插件权限与外连域名" description="请确认仓库可信；更新后请重新核对插件清单。" />
      <PluginPermissions permissions={entry?.permissions ?? item.permissions} />
      <PluginConnections domains={item.csp_connect_src} />
      <Form form={form} layout="vertical" preserve={false} disabled={disabled} onFinish={(values) => void submit(values)} style={{ width: '100%', minWidth: 0 }}>
        <Form.Item name="github_ref" label="新的 Release Tag / 分支（可选）" extra="留空时按绑定源中的最新条目更新；直装插件按仓库的最新 Release / 默认分支更新。"><Input maxLength={120} autoComplete="off" placeholder="留空使用源 / 默认更新" /></Form.Item>
        <TokenFields action={action} disabled={disabled} hasToken={item.has_token} onChange={(value) => { form.resetFields(['token']); setAction(value) }} />
      </Form>
    </Space>
  </Modal>
}

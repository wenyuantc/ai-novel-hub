import { Alert, Checkbox, Form, Input, Modal, Space, Typography } from 'antd'
import type { CommunityPluginInstall } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'
import { PluginPermissions } from './CommunityPluginInfo'
import { normalizeGithubRepo, type MarketEntry } from './communityAdminUtils'

interface InstallValues { github_repo: string; github_ref?: string; token?: string; enable_after_install: boolean }

export interface InstallRepoModalProps {
  writable: boolean
  busy: boolean
  blocked?: boolean
  entry?: MarketEntry
  error?: string | null
  notice?: string | null
  onCancel: () => void
  onSubmit: (body: CommunityPluginInstall) => Promise<boolean>
}

export function InstallRepoModal({ writable, busy, blocked = false, entry, error, notice, onCancel, onSubmit }: InstallRepoModalProps) {
  const width = useModalWidth(580)
  const [form] = Form.useForm<InstallValues>()
  const disabled = !writable || busy || blocked
  async function submit(values: InstallValues) {
    if (disabled) return
    const body: CommunityPluginInstall = entry
      ? { source_id: entry.source.id, entry_id: entry.id, enable_after_install: values.enable_after_install === true }
      : { github_repo: normalizeGithubRepo(values.github_repo), ...(values.github_ref?.trim() ? { github_ref: values.github_ref.trim() } : {}), ...(values.token?.trim() ? { token: values.token.trim() } : {}), enable_after_install: values.enable_after_install === true }
    if (await onSubmit(body)) { form.resetFields(); onCancel() }
  }
  return <Modal open title={entry ? `安装「${entry.name}」` : '从 GitHub 仓库安装'} width={width} onCancel={onCancel} onOk={() => form.submit()} okText="确认安装" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled }} cancelButtonProps={{ disabled: busy }} closable={!busy} maskClosable={!busy} keyboard={!busy} destroyOnHidden>
    <Space direction="vertical" style={{ width: '100%', minWidth: 0 }}>
      {error && <Alert type="error" showIcon message={error} />}
      {notice && <Alert type="warning" showIcon message={notice} />}
      {entry ? <>
        <Typography.Paragraph style={{ overflowWrap: 'anywhere' }}>{entry.description} · 版本 {entry.version} · 来源：{entry.source.name}</Typography.Paragraph>
        <Typography.Text strong>请确认该插件声明的权限</Typography.Text>
        <PluginPermissions permissions={entry.permissions} />
      </> : <Alert type="info" showIcon message="请仅安装可信仓库的插件" description="直装按仓库中的插件清单申请权限。建议先保持停用，安装后在列表核对完整权限与外连域名。" />}
      <Form form={form} layout="vertical" preserve={false} initialValues={{ enable_after_install: false }} onFinish={(values) => void submit(values)} disabled={disabled} style={{ width: '100%', minWidth: 0 }}>
        {!entry && <>
          <Form.Item name="github_repo" label="GitHub 仓库" rules={[{ required: true, message: '请输入 GitHub 仓库' }, { validator: (_, value: unknown) => typeof value === 'string' && normalizeGithubRepo(value) ? Promise.resolve() : Promise.reject(new Error('请输入 owner/repo 或 https://github.com/owner/repo')) }]}>
            <Input placeholder="owner/repo 或 https://github.com/owner/repo" autoComplete="off" />
          </Form.Item>
          <Form.Item name="github_ref" label="Release Tag / 分支（可选）" extra="留空时优先使用最新 Release，找不到时使用默认分支。"><Input maxLength={120} placeholder="例如 v1.0.0 或 main" autoComplete="off" /></Form.Item>
          <Form.Item name="token" label="GitHub Token（可选）" extra="访问私有仓库时填写，加密保存且不回显。"><Input.Password autoComplete="new-password" /></Form.Item>
        </>}
        <Form.Item name="enable_after_install" valuePropName="checked"><Checkbox>安装后立即启用</Checkbox></Form.Item>
      </Form>
    </Space>
  </Modal>
}

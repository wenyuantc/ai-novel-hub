import { Alert, Form, Input, Modal, Space, Switch } from 'antd'
import { useState } from 'react'
import type { CommunitySource, CommunitySourceCreate, CommunitySourceUpdate } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'
import { normalizeGithubRepo, tokenPatch, type TokenAction } from './communityAdminUtils'
import { TokenFields } from './TokenFields'

interface SourceValues { name: string; repo: string; branch: string; index_path: string; enabled: boolean; token?: string }
export interface SourceFormModalProps {
  source?: CommunitySource
  writable: boolean
  busy: boolean
  blocked?: boolean
  error?: string | null
  notice?: string | null
  onCancel: () => void
  onSubmit: (body: CommunitySourceCreate | CommunitySourceUpdate) => Promise<boolean>
}

export function SourceFormModal({ source, writable, busy, blocked = false, error, notice, onCancel, onSubmit }: SourceFormModalProps) {
  const width = useModalWidth(600)
  const [form] = Form.useForm<SourceValues>()
  const [action, setAction] = useState<TokenAction>('keep')
  const disabled = !writable || busy || blocked
  async function submit(values: SourceValues) {
    if (disabled) return
    const body = { ...(source ? { revision: source.revision } : {}), name: values.name.trim(), repo: normalizeGithubRepo(values.repo) ?? values.repo.trim(), branch: values.branch.trim(), index_path: values.index_path.trim(), enabled: values.enabled, ...(source ? tokenPatch(action, values.token ?? '') : values.token?.trim() ? { token: values.token.trim() } : {}) }
    if (await onSubmit(body)) { form.resetFields(); onCancel() }
  }
  return <Modal open title={source ? '编辑 GitHub 市场源' : '新增 GitHub 市场源'} width={width} onCancel={onCancel} onOk={() => form.submit()} okText="保存源" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled }} cancelButtonProps={{ disabled: busy }} closable={!busy} maskClosable={!busy} keyboard={!busy} destroyOnHidden>
    <Space direction="vertical" style={{ width: '100%', minWidth: 0 }}>
      {error && <Alert type="error" showIcon message={error} />}
      {notice && <Alert type="warning" showIcon message={notice} />}
      <Form form={form} layout="vertical" preserve={false} disabled={disabled} initialValues={source ? { name: source.name, repo: source.repo, branch: source.branch, index_path: source.index_path, enabled: source.enabled } : { branch: 'main', index_path: 'registry.json', enabled: true }} onFinish={(values) => void submit(values)} style={{ width: '100%', minWidth: 0 }}>
        <Form.Item name="name" label="源名称" rules={[{ required: true, whitespace: true, message: '请输入源名称' }]}><Input maxLength={80} /></Form.Item>
        <Form.Item name="repo" label="GitHub 仓库" rules={[{ required: true, message: '请输入 GitHub 仓库' }, { validator: (_, value: unknown) => typeof value === 'string' && normalizeGithubRepo(value) ? Promise.resolve() : Promise.reject(new Error('请输入 owner/repo 或 GitHub 仓库地址')) }]}><Input placeholder="owner/repo" autoComplete="off" /></Form.Item>
        <Form.Item name="branch" label="分支 / Tag" rules={[{ required: true, whitespace: true, message: '请输入分支或 Tag' }]}><Input maxLength={100} /></Form.Item>
        <Form.Item name="index_path" label="索引文件路径" rules={[{ required: true, whitespace: true, message: '请输入索引文件路径' }]}><Input maxLength={200} placeholder="registry.json" /></Form.Item>
        <Form.Item name="enabled" label="参与市场目录聚合" valuePropName="checked"><Switch checkedChildren="启用" unCheckedChildren="停用" /></Form.Item>
        {source ? <TokenFields action={action} disabled={disabled} hasToken={source.has_token} onChange={(value) => { form.resetFields(['token']); setAction(value) }} /> : <Form.Item name="token" label="GitHub Token（可选）" extra="加密保存，仅展示是否已配置，绝不回显原值。"><Input.Password autoComplete="new-password" /></Form.Item>}
      </Form>
    </Space>
  </Modal>
}

import { Form, Input, Radio, Space, Typography } from 'antd'
import type { TokenAction } from './communityAdminUtils'

export function TokenFields({ action, onChange, disabled, hasToken }: { action: TokenAction; onChange: (value: TokenAction) => void; disabled: boolean; hasToken: boolean }) {
  return <>
    <Form.Item label="GitHub Token 处理方式" extra={hasToken ? '已保存加密 Token，原值不会回显。' : '当前未保存 Token。'}>
      <Radio.Group value={action} disabled={disabled} onChange={(event) => {
        const value: unknown = event.target.value
        if (value === 'keep' || value === 'replace' || value === 'clear') onChange(value)
      }}>
        <Space wrap><Radio value="keep">保持原值</Radio><Radio value="replace">替换新 Token</Radio><Radio value="clear">清空 Token</Radio></Space>
      </Radio.Group>
    </Form.Item>
    {action === 'replace' && <Form.Item name="token" label="新 GitHub Token" rules={[{ required: true, whitespace: true, message: '请输入新 Token，或选择保持原值 / 清空 Token' }]}>
      <Input.Password autoComplete="new-password" placeholder="仅输入新 Token，保存后不回显" disabled={disabled} />
    </Form.Item>}
    {action === 'clear' && <Typography.Paragraph type="warning">保存后将删除原 Token，私有仓库可能无法继续访问。</Typography.Paragraph>}
  </>
}

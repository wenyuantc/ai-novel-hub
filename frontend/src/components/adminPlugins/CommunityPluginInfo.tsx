import { Alert, Space, Tag } from 'antd'
import { PERMISSION_LABELS } from './communityAdminUtils'

export function PluginPermissions({ permissions }: { permissions: string[] }) {
  return <Space wrap size={[4, 6]} style={{ maxWidth: '100%' }}>
    {permissions.length ? permissions.map((permission) => <Tag key={permission} style={{ whiteSpace: 'normal', overflowWrap: 'anywhere', marginInlineEnd: 0 }}>{PERMISSION_LABELS[permission] ?? permission}</Tag>) : <Tag>未声明额外权限</Tag>}
  </Space>
}

export function PluginConnections({ domains }: { domains: string[] }) {
  return domains.length ? <Alert showIcon type="warning" message="该插件允许连接外部域名" description={<div style={{ overflowWrap: 'anywhere' }}>{domains.join('、')}</div>} /> : null
}

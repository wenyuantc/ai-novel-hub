import { ReloadOutlined, SettingOutlined } from '@ant-design/icons'
import { Alert, App, Button, Empty, List, Skeleton, Space, Switch, Tabs, Typography } from 'antd'
import { useRef, useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { adminPluginsApi, type AdminPlugin } from '../api/adminPlugins'
import { ApiError, currentRequestGeneration, errorMessage, watchRequestGeneration } from '../api/client'
import { StudioPage, StudioPanel } from '../components/StudioUI'
import { CommunityPluginsTab } from '../components/adminPlugins/CommunityPluginsTab'
import { CommunitySourcesTab } from '../components/adminPlugins/CommunitySourcesTab'
import { useSettingsConfirmation } from '../components/systemSettings/useSettingsConfirmation'
import { useAuthorizationScope } from '../hooks/useAuthorizationScope'
import { useLoader } from '../hooks/useLoader'
import { useAuthStore } from '../stores/auth'
import { authorizationKey, can } from '../utils/permissions'
import { formatTime } from '../utils/time'

const subscribeSession = (notify: () => void) => watchRequestGeneration(notify).dispose

function PluginList({ writable }: { writable: boolean }) {
  const navigate = useNavigate()
  const { modal } = App.useApp()
  const confirm = useSettingsConfirmation(modal, !writable)
  const { data, loading, error, reload, setData } = useLoader(adminPluginsApi.list)
  const [notice, setNotice] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const [saving, setSaving] = useState<string | null>(null)
  const pending = useRef(false)
  const access = useAuthorizationScope('plugins.update')
  function refresh() {
    setUncertain(false)
    setNotice('')
    reload()
  }
  async function save(item: AdminPlugin) {
    if (!data || !access.allowed() || pending.current || uncertain || loading || error) return
    pending.current = true
    const generation = currentRequestGeneration()
    const ticket = access.begin()
    const isCurrent = () => generation === currentRequestGeneration() && access.current(ticket)
    setSaving(item.id)
    setNotice('')
    try {
      const updated = await adminPluginsApi.setEnabled(item, !item.enabled, { isCurrent })
      if (!isCurrent()) return
      setData(() => ({ items: data.items.map((row) => row.id === updated.id ? updated : row) }), { invalidatePending: true })
      const auth = useAuthStore.getState()
      const enabled = new Set(auth.enabledPlugins)
      if (updated.enabled) enabled.add(updated.id)
      else enabled.delete(updated.id)
      auth.applyConfig({ registration_enabled: auth.registrationEnabled, mcp_enabled: auth.mcpEnabled, enabled_plugins: [...enabled], community_plugins: auth.communityPlugins })
      void auth.refreshConfig()
    } catch (err) {
      if (!isCurrent()) return
      if (err instanceof ApiError && err.status === 409) {
        setNotice('状态已被其他管理员修改，请核对最新状态。')
        reload()
      } else {
        setUncertain(true)
        setNotice(errorMessage(err) + '。请刷新列表核实状态后再操作。')
      }
    } finally {
      pending.current = false
      if (isCurrent()) setSaving(null)
    }
  }
  function toggle(item: AdminPlugin) {
    if (!item.enabled) { void save(item); return }
    confirm({
      title: '停用「' + item.name + '」？',
      content: '入口将对所有作者关闭，运行中和排队的插件任务会被取消，已有数据保留。',
      okText: '停用插件', cancelText: '保持启用', okButtonProps: { danger: true }, autoFocusButton: 'cancel',
      onOk: () => save(item),
    })
  }
  return <Space direction="vertical" size={16} style={{ width: '100%', minWidth: 0 }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Typography.Text type="secondary">随应用版本内置发布，支持全站启停与动态参数设置。</Typography.Text>
      <Button icon={<ReloadOutlined />} loading={loading} disabled={!!saving} onClick={refresh}>刷新列表</Button>
    </div>
    {notice && <Alert showIcon type="warning" message={notice} />}
    {error && <Alert showIcon type="error" message={error} />}
    {loading && !data ? <Skeleton active /> : data && !error && <StudioPanel>
      <List dataSource={data.items} locale={{ emptyText: <Empty description="暂无已登记的功能插件" /> }}
        renderItem={(item) => <List.Item style={{ flexWrap: 'wrap', gap: 16 }}>
          <div style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere' }}>
            <Typography.Title level={4}>{item.name}</Typography.Title>
            <Typography.Paragraph>{item.description}</Typography.Paragraph>
            <Typography.Text type="secondary">版本 {item.version} · {item.updated_at ? '最近变更 ' + formatTime(item.updated_at) : '尚无变更记录'}</Typography.Text>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 12 }}>
            <Switch aria-label={item.name + '启用状态'} checked={item.enabled} checkedChildren="已启用" unCheckedChildren="已停用"
              loading={saving === item.id} disabled={!writable || !!saving || loading || !!error || uncertain}
              onChange={() => toggle(item)} />
            {item.has_settings && <Button size="small" icon={<SettingOutlined />} onClick={() => navigate(`/admin/plugins/${encodeURIComponent(item.id)}/settings`)}>设置</Button>}
          </div>
        </List.Item>} />
    </StudioPanel>}
  </Space>
}

export default function AdminPluginsPage() {
  const generation = useSyncExternalStore(subscribeSession, currentRequestGeneration, currentRequestGeneration)
  const actor = useAuthStore((state) => state.user)
  if (!actor || !can(actor, 'plugins.read')) return null
  return <PluginTabs key={[generation, actor.id, actor.created_at, authorizationKey(actor)].join('/')} writable={can(actor, 'plugins.update')} />
}

function PluginTabs({ writable }: { writable: boolean }) {
  return <StudioPage title="功能插件" hint="管理内置功能插件、运行时社区插件与 GitHub 插件源。">
    <div style={{ minWidth: 0, maxWidth: '100%' }}>
      <Tabs defaultActiveKey="builtin" destroyOnHidden items={[
        { key: 'builtin', label: '内置插件', children: <PluginList writable={writable} /> },
        { key: 'community', label: '社区插件', children: <CommunityPluginsTab writable={writable} /> },
        { key: 'sources', label: 'GitHub 源与市场', children: <CommunitySourcesTab writable={writable} /> },
      ]} />
    </div>
  </StudioPage>
}

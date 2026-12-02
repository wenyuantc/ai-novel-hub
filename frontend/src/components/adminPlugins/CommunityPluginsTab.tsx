import { DownloadOutlined, ReloadOutlined, SettingOutlined } from '@ant-design/icons'
import { Alert, App, Button, Empty, List, Skeleton, Space, Switch, Typography } from 'antd'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { CommunityPlugin } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'
import { formatTime } from '../../utils/time'
import { StudioPanel } from '../StudioUI'
import { useSettingsConfirmation } from '../systemSettings/useSettingsConfirmation'
import { PluginConnections, PluginPermissions } from './CommunityPluginInfo'
import { InstallRepoModal } from './InstallRepoModal'
import { UninstallPluginModal } from './UninstallPluginModal'
import { UpdatePluginModal } from './UpdatePluginModal'
import { useCommunityAdmin } from './useCommunityAdmin'

export function CommunityPluginsTab({ writable }: { writable: boolean }) {
  const { state, controller } = useCommunityAdmin()
  const navigate = useNavigate()
  const { modal } = App.useApp()
  const width = useModalWidth(480)
  const confirm = useSettingsConfirmation(modal, !writable || state.writeDenied)
  const [installing, setInstalling] = useState(false)
  const [updateId, setUpdateId] = useState<string | null>(null)
  const [uninstallId, setUninstallId] = useState<string | null>(null)
  const updating = state.installed.find((item) => item.id === updateId)
  const uninstalling = state.installed.find((item) => item.id === uninstallId)
  const blocked = !writable || state.writeDenied || !state.loaded || state.loading || state.busy || !!state.error || state.uncertain
  const modalProps = { writable, busy: state.busy, blocked, error: state.error, notice: state.notice }
  function toggle(item: CommunityPlugin) {
    if (blocked) return
    if (!item.enabled) { void controller.setEnabled(item, true); return }
    confirm({ title: `停用「${item.name}」？`, width,
      content: '入口将对所有作者关闭，保留该插件已存的全部 KV 数据与设置。',
      okText: '停用插件', cancelText: '保持启用', okButtonProps: { danger: true }, autoFocusButton: 'cancel',
      onOk: () => controller.setEnabled(item, false),
    })
  }
  return <Space direction="vertical" size={16} style={{ width: '100%', minWidth: 0 }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Typography.Text type="secondary">运行时安装与管理，全站统一启停。</Typography.Text>
      <Space wrap>
        <Button type="primary" icon={<DownloadOutlined />} disabled={blocked} onClick={() => setInstalling(true)}>从 GitHub 仓库安装</Button>
        <Button icon={<ReloadOutlined />} loading={state.loading} disabled={state.busy} onClick={() => void controller.refresh()}>刷新列表</Button>
      </Space>
    </div>
    {!writable && <Alert type="info" showIcon message="当前为只读视图，可以查看插件资料与设置；修改需要插件更新权限。" />}
    {state.notice && <Alert type="warning" showIcon message={state.notice} />}
    {state.error && <Alert type="error" showIcon message={state.error} action={<Button size="small" disabled={state.busy || state.loading} onClick={() => void controller.refresh()}>刷新核实</Button>} />}
    {!state.loaded && state.loading ? <Skeleton active /> : <StudioPanel>
      <List dataSource={state.installed} locale={{ emptyText: <Empty description="暂无已安装的社区插件" /> }} renderItem={(item) => <List.Item style={{ flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
        <Space direction="vertical" size={12} style={{ flex: '1 1 260px', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
          <Typography.Title level={4} style={{ margin: 0 }}>{item.name}</Typography.Title>
          <Typography.Text type="secondary">版本 {item.version} · 作者 {item.author || '未注明'}</Typography.Text>
          <Typography.Paragraph style={{ margin: 0 }}>{item.description}</Typography.Paragraph>
          <Typography.Text>GitHub：<Typography.Link href={`https://github.com/${item.github_repo}`} target="_blank" rel="noopener noreferrer">{item.github_repo}</Typography.Link> / Ref：{item.github_ref}</Typography.Text>
          {item.homepage && <Typography.Link href={item.homepage} target="_blank" rel="noopener noreferrer">插件主页</Typography.Link>}
          <PluginPermissions permissions={item.permissions} />
          <PluginConnections domains={item.csp_connect_src} />
          <Typography.Text type="secondary">最近变更 {formatTime(item.updated_at)}</Typography.Text>
        </Space>
        <Space direction="vertical" align="end" style={{ maxWidth: '100%' }}>
          <Switch aria-label={`${item.name}启用状态`} checked={item.enabled} checkedChildren="已启用" unCheckedChildren="已停用" disabled={blocked} loading={state.busy} onChange={() => toggle(item)} />
          <Space wrap>
            {item.has_settings && <Button size="small" icon={<SettingOutlined />} onClick={() => navigate(`/admin/plugins/${encodeURIComponent(item.id)}/settings`)}>设置</Button>}
            <Button size="small" disabled={blocked} onClick={() => setUpdateId(item.id)}>更新</Button>
            <Button size="small" danger disabled={blocked} onClick={() => setUninstallId(item.id)}>卸载</Button>
          </Space>
        </Space>
      </List.Item>} />
    </StudioPanel>}
    {writable && !state.writeDenied && <>
      {installing && <InstallRepoModal {...modalProps} onCancel={() => setInstalling(false)} onSubmit={controller.install} />}
      {updating && <UpdatePluginModal key={`${updating.id}/${updating.revision}`} {...modalProps} item={updating} onCancel={() => setUpdateId(null)} onSubmit={(body) => controller.update(updating.id, body)} />}
      {uninstalling && <UninstallPluginModal key={`${uninstalling.id}/${uninstalling.revision}`} {...modalProps} item={uninstalling} onCancel={() => setUninstallId(null)} onSubmit={(purgeData) => controller.uninstall(uninstalling, purgeData)} />}
    </>}
  </Space>
}

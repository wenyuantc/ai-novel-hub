import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { Alert, App, Button, Empty, Input, List, Select, Skeleton, Space, Tag, Typography } from 'antd'
import { useState } from 'react'
import type { CommunitySource } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'
import { formatTime } from '../../utils/time'
import { StudioPanel } from '../StudioUI'
import { useSettingsConfirmation } from '../systemSettings/useSettingsConfirmation'
import { PluginPermissions } from './CommunityPluginInfo'
import { filterMarketEntries, marketEntries, marketStatus, type MarketEntry } from './communityAdminUtils'
import { InstallRepoModal } from './InstallRepoModal'
import { SourceFormModal } from './SourceFormModal'
import { UpdatePluginModal } from './UpdatePluginModal'
import { useCommunityAdmin } from './useCommunityAdmin'

export function CommunitySourcesTab({ writable }: { writable: boolean }) {
  const { state, controller } = useCommunityAdmin(true)
  const { modal } = App.useApp()
  const confirm = useSettingsConfirmation(modal, !writable || state.writeDenied)
  const width = useModalWidth(480)
  const [sourceId, setSourceId] = useState<number | null>(null)
  const [installEntry, setInstallEntry] = useState<MarketEntry | null>(null)
  const [updateEntry, setUpdateEntry] = useState<MarketEntry | null>(null)
  const [keyword, setKeyword] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const entries = marketEntries(state.sources)
  const filtered = filterMarketEntries(entries, keyword, tags)
  const source = state.sources.find((item) => item.id === sourceId)
  const updating = state.installed.find((item) => item.id === updateEntry?.id && item.source_id === updateEntry.source.id)
  const blocked = !writable || state.writeDenied || !state.loaded || state.loading || state.busy || !!state.error || state.uncertain
  const modalProps = { writable, busy: state.busy, blocked, error: state.error, notice: state.notice }
  function removeSource(item: CommunitySource) {
    if (blocked) return
    confirm({ title: `删除源「${item.name}」？`, width, content: '删除后不再展示该源的市场目录；已安装插件及其数据保留。', okText: '删除源', cancelText: '取消', okButtonProps: { danger: true }, autoFocusButton: 'cancel', onOk: () => controller.deleteSource(item) })
  }
  return <Space direction="vertical" size={16} style={{ width: '100%', minWidth: 0 }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Typography.Text type="secondary">添加可信 GitHub 源，手动同步后浏览社区插件目录。</Typography.Text>
      <Button icon={<ReloadOutlined />} loading={state.loading} disabled={state.busy} onClick={() => void controller.refresh()}>刷新列表</Button>
    </div>
    {!writable && <Alert type="info" showIcon message="当前为只读视图，可以浏览 GitHub 源与市场目录。" />}
    {state.notice && <Alert type="warning" showIcon message={state.notice} />}
    {state.error && <Alert type="error" showIcon message={state.error} action={<Button size="small" disabled={state.busy || state.loading} onClick={() => void controller.refresh()}>刷新核实</Button>} />}
    {!state.loaded && state.loading ? <Skeleton active /> : <Space direction="vertical" size={24} style={{ width: '100%', minWidth: 0 }}>
      <StudioPanel>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'space-between', alignItems: 'center' }}>
          <Typography.Title level={3}>GitHub 源配置</Typography.Title>
          <Button icon={<PlusOutlined />} disabled={blocked} onClick={() => setSourceId(-1)}>新增源</Button>
        </div>
        <List dataSource={state.sources} locale={{ emptyText: <Empty description="暂无 GitHub 源，请先新增并同步源" /> }} renderItem={(item) => <List.Item style={{ flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
          <Space direction="vertical" style={{ flex: '1 1 260px', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
            <Typography.Title level={4} style={{ margin: 0 }}>{item.name}</Typography.Title>
            <Typography.Text>仓库：{item.repo} · 分支：{item.branch}</Typography.Text>
            <Typography.Text>索引：{item.index_path}</Typography.Text>
            <Space wrap><Tag color={item.enabled ? 'success' : 'default'}>{item.enabled ? '已启用' : '已停用'}</Tag><Tag>{item.has_token ? '已配置 Token' : '未配置 Token'}</Tag></Space>
            <Typography.Text type="secondary">最近同步：{item.last_synced_at ? formatTime(item.last_synced_at) : '尚未同步'}</Typography.Text>
            {item.last_error && <Alert type="error" showIcon message="最近同步失败" description={item.last_error} style={{ maxWidth: '100%', overflowWrap: 'anywhere' }} />}
          </Space>
          <Space wrap style={{ maxWidth: '100%' }}>
            <Button size="small" disabled={blocked} onClick={() => setSourceId(item.id)}>编辑源</Button>
            <Button size="small" disabled={blocked} onClick={() => void controller.syncSource(item)}>立即同步</Button>
            <Button size="small" danger disabled={blocked} onClick={() => removeSource(item)}>删除源</Button>
          </Space>
        </List.Item>} />
      </StudioPanel>
      <StudioPanel>
        <Typography.Title level={3}>社区插件市场目录</Typography.Title>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, minWidth: 0 }}>
          <Input allowClear aria-label="搜索市场插件" placeholder="搜索名称、作者、简介或仓库" value={keyword} onChange={(event) => setKeyword(event.target.value)} style={{ flex: '1 1 220px', minWidth: 0 }} />
          <Select mode="multiple" allowClear aria-label="筛选插件标签" placeholder="筛选标签" value={tags} onChange={setTags} options={[...new Set(entries.flatMap((item) => item.tags))].sort().map((tag) => ({ value: tag, label: tag }))} style={{ flex: '1 1 180px', minWidth: 0 }} maxTagCount="responsive" />
        </div>
        <List dataSource={filtered} rowKey={(item) => `${item.source.id}/${item.id}`} locale={{ emptyText: <Empty description={entries.length ? '没有匹配的社区插件' : '暂无目录，请启用并同步 GitHub 源'} /> }} renderItem={(entry) => {
          const installed = state.installed.find((item) => item.id === entry.id)
          const status = marketStatus(entry, installed)
          const bound = installed?.source_id === entry.source.id
          return <List.Item style={{ flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
            <Space direction="vertical" style={{ flex: '1 1 260px', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
              <Typography.Title level={4} style={{ margin: 0 }}>{entry.name}</Typography.Title>
              <Typography.Text type="secondary">版本 {entry.version} · 作者 {entry.author || '未注明'} · 来源：{entry.source.name}</Typography.Text>
              <Typography.Paragraph style={{ margin: 0 }}>{entry.description}</Typography.Paragraph>
              <Typography.Text>{entry.repo}{entry.ref && ` / ${entry.ref}`}</Typography.Text>
              <PluginPermissions permissions={entry.permissions} />
              <Space wrap>{entry.tags.map((tag) => <Tag key={tag} style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{tag}</Tag>)}</Space>
              <Tag color={status === 'missing' ? 'default' : status === 'update' || status === 'different' ? 'warning' : 'success'} style={{ whiteSpace: 'normal', overflowWrap: 'anywhere', alignSelf: 'flex-start' }}>{status === 'missing' ? '未安装' : status === 'update' ? `可更新至 ${entry.version}` : status === 'different' ? `源版本不同（${entry.version}），请核对后切换` : status === 'newer' ? '已安装较新版本' : '已安装当前版本'}</Tag>
              {installed && !bound && <Typography.Text type="secondary">已安装插件绑定其他来源，请到社区插件页管理更新。</Typography.Text>}
            </Space>
            {status === 'missing' ? <Button type="primary" disabled={blocked} onClick={() => setInstallEntry(entry)}>安装</Button>
              : (status === 'update' || status === 'different') && bound ? <Button disabled={blocked} style={{ maxWidth: '100%', whiteSpace: 'normal', height: 'auto', overflowWrap: 'anywhere' }} onClick={() => setUpdateEntry(entry)}>{status === 'different' ? '切换至源版本' : `更新至 ${entry.version}`}</Button> : null}
          </List.Item>
        }} />
      </StudioPanel>
    </Space>}
    {writable && !state.writeDenied && <>
      {(sourceId === -1 || source) && <SourceFormModal key={source ? `${source.id}/${source.revision}` : 'new'} {...modalProps} source={source} onCancel={() => setSourceId(null)} onSubmit={(body) => 'revision' in body ? source ? controller.updateSource(source.id, body) : Promise.resolve(false) : controller.createSource(body)} />}
      {installEntry && <InstallRepoModal key={`${installEntry.source.id}/${installEntry.id}`} {...modalProps} entry={installEntry} onCancel={() => setInstallEntry(null)} onSubmit={controller.install} />}
      {updateEntry && updating && <UpdatePluginModal key={`${updating.id}/${updating.revision}`} {...modalProps} item={updating} entry={updateEntry} onCancel={() => setUpdateEntry(null)} onSubmit={(body) => controller.update(updating.id, body)} />}
    </>}
  </Space>
}

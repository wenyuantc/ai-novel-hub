import { ArrowLeftOutlined, ReloadOutlined, SaveOutlined, UndoOutlined } from '@ant-design/icons'
import { Alert, App, Button, Input, InputNumber, Result, Select, Skeleton, Space, Switch, Tag, Typography } from 'antd'
import { lazy, Suspense, useSyncExternalStore } from 'react'
import { Link, useParams } from 'react-router-dom'
import type { PluginSettingItem, PluginSettingsChanges, PluginSettingValue } from '../api/adminPlugins'
import { currentRequestGeneration, watchRequestGeneration } from '../api/client'
import { pluginSettingDraft, pluginSettingsDirty } from '../components/adminPlugins/pluginSettingsController'
import { usePluginSettingsEditor } from '../components/adminPlugins/usePluginSettingsEditor'
import { StudioPage } from '../components/StudioUI'
import { useSettingsConfirmation } from '../components/systemSettings/useSettingsConfirmation'
import { PLUGINS } from '../plugins/registry'
import { useAuthStore } from '../stores/auth'
import { can } from '../utils/permissions'
import { formatTime } from '../utils/time'
import './AdminPluginSettingsPage.css'

const subscribeSession = (notify: () => void) => watchRequestGeneration(notify).dispose
// 清单随构建固定，提前建立懒组件身份，避免表单刷新时重新挂载自定义视图。
const SETTINGS_COMPONENTS = Object.fromEntries(PLUGINS.flatMap((plugin) => plugin.settingsComponent ? [[plugin.id, lazy(plugin.settingsComponent)] as const] : []))
const displayValue = (value: PluginSettingValue) => typeof value === 'boolean' ? value ? '开启' : '关闭' : value === '' ? '（空文本）' : String(value)

interface SettingRowProps {
  item: PluginSettingItem
  changes: PluginSettingsChanges
  invalid?: string
  disabled: boolean
  onEdit: (value: PluginSettingValue | null) => void
  onRestore: () => void
}

export function PluginSettingRow({ item, changes, invalid, disabled, onEdit, onRestore }: SettingRowProps) {
  const changed = Object.hasOwn(changes, item.key)
  const resetting = changed && changes[item.key] === null
  const value = pluginSettingDraft(item, changes)
  const labelId = `plugin-setting-label-${item.key}`
  const hintId = `plugin-setting-hint-${item.key}`
  const inputProps = { disabled, 'aria-labelledby': labelId, 'aria-describedby': hintId, 'aria-invalid': !!invalid }
  return <section className="plugin-setting-row" aria-labelledby={labelId}>
    <div className="plugin-setting-description">
      <h3><span id={labelId}>{item.label}</span> <Tag>{item.overridden ? '已自定义' : '代码默认'}</Tag>{changed && <Tag color={resetting ? 'warning' : 'processing'}>{resetting ? '待恢复，尚未保存' : '待保存'}</Tag>}</h3>
      <Typography.Paragraph id={hintId} type="secondary">{item.description}</Typography.Paragraph>
      <p className="plugin-setting-baseline">当前有效值：{displayValue(item.value)}{item.unit} · 代码默认值：{displayValue(item.default_value)}{item.unit}</p>
    </div>
    <div className="plugin-setting-editor">
      {item.value_type === 'integer' ? <InputNumber {...inputProps} min={item.min_value ?? undefined} max={item.max_value ?? undefined} precision={0} suffix={item.unit || undefined} value={invalid ? null : typeof value === 'number' ? value : null} status={invalid ? 'error' : undefined} onChange={(next) => onEdit(next)} />
        : item.value_type === 'boolean' ? <Switch {...inputProps} checked={value === true} checkedChildren="开启" unCheckedChildren="关闭" onChange={onEdit} />
          : item.value_type === 'select' ? <Select {...inputProps} value={typeof value === 'string' ? value : undefined} options={item.options} status={invalid ? 'error' : undefined} onChange={onEdit} />
            : <Input {...inputProps} value={typeof value === 'string' ? value : ''} maxLength={item.max_length ?? undefined} showCount={item.max_length !== null} status={invalid ? 'error' : undefined} onChange={(event) => onEdit(event.target.value)} />}
      {item.value_type === 'integer' && <Typography.Text type="secondary" className="plugin-setting-constraint">允许范围：{item.min_value}–{item.max_value}{item.unit}</Typography.Text>}
      {invalid && <Typography.Text type="danger" role="alert">{invalid}</Typography.Text>}
      <Button size="small" type="link" icon={<UndoOutlined />} disabled={disabled || resetting || (!item.overridden && !changed && !invalid)} onClick={onRestore}>恢复默认</Button>
    </div>
  </section>
}

function Settings({ pluginId, actorId, createdAt }: { pluginId: string; actorId: number; createdAt: string }) {
  const actor = useAuthStore((state) => state.user)
  const { state, controller } = usePluginSettingsEditor(pluginId, actorId, createdAt)
  const { modal } = App.useApp()
  const writable = can(actor, 'plugins.update') && !state.writeDenied
  const blocked = !writable || state.saving || state.loading || state.denied || state.reviewRequired
  const confirm = useSettingsConfirmation(modal, state.denied || !writable, pluginId)
  const dirty = pluginSettingsDirty(state)
  const CustomSettings = Object.hasOwn(SETTINGS_COMPONENTS, pluginId) ? SETTINGS_COMPONENTS[pluginId] : undefined
  const reload = () => {
    if (!dirty) { void controller.reload(); return }
    confirm({ title: '放弃未保存修改并重新载入？', content: '当前草稿将被丢弃，并读取最新有效配置。', okText: '放弃修改并重新载入', cancelText: '保留草稿', onOk: controller.reload })
  }
  const restore = (item: PluginSettingItem) => confirm({ title: `恢复「${item.label}」的代码默认值？`, content: `保存后将采用「${displayValue(item.default_value)}${item.unit}」。此操作先加入待保存修改。`, okText: '加入待恢复修改', cancelText: '取消', onOk: () => controller.restore(item.key) })
  return <div className="admin-plugin-settings"><StudioPage title={state.data ? `${state.data.plugin_name}设置` : '插件设置'} hint="全站统一生效，保存后无需重启。" beforeHeading={<Link className="plugin-settings-back" to="/admin/plugins"><ArrowLeftOutlined /> 返回功能插件</Link>} action={<Button icon={<ReloadOutlined />} loading={state.loading} disabled={state.saving || state.denied} onClick={() => void controller.refresh()}>刷新设置</Button>}>
    {state.denied ? <Alert type="error" showIcon message="插件设置访问已停止" description="当前会话或管理员权限已失效，管理数据与未保存修改已清空。" action={<Link to="/admin/plugins">返回功能插件</Link>} />
      : state.notFound ? <Result status="404" title="插件不存在或不支持设置" subTitle="请返回功能插件列表查看已登记的插件。" extra={<Link to="/admin/plugins">返回功能插件</Link>} />
        : <Space direction="vertical" size={20} style={{ width: '100%', minWidth: 0 }}>
          {!writable && <Alert type="info" showIcon message="当前为只读视图，可以查看全部设置；修改需要插件更新权限。" />}
          {state.error && <Alert showIcon type="error" message={state.error} action={<Button size="small" disabled={state.loading || state.saving} onClick={() => void controller.refresh()}>刷新核实</Button>} />}
          {state.notice && <Alert showIcon type={state.reviewRequired ? 'warning' : state.writeDenied ? 'info' : 'success'} message={state.notice} />}
          {state.reviewRequired && <Alert showIcon type="warning" message="保存已暂停，请先核实当前有效配置" description="刷新会保留草稿。若配置已有变化，请放弃草稿重新载入并核对后编辑。" action={<Button size="small" disabled={state.loading || state.saving} onClick={reload}>重新载入</Button>} />}
          {!state.data ? state.loading ? <Skeleton active paragraph={{ rows: 8 }} /> : <Typography.Text type="secondary">尚未加载有效设置，请刷新重试。</Typography.Text> : <>
            <Typography.Text type="secondary">插件版本 {state.data.plugin_version} · 配置版本 #{state.data.revision} · {state.data.updated_at ? `最近保存：${formatTime(state.data.updated_at)}` : '尚未保存自定义设置'}</Typography.Text>
            {CustomSettings ? <Suspense fallback={<Skeleton active />}><CustomSettings pluginId={pluginId} writable={!blocked} data={state.data} state={state} controller={controller} /></Suspense>
              : state.data.groups.map((group) => <section key={group.key} className="plugin-setting-group" aria-label={group.label}>
                <header><h2>{group.label}</h2>{group.description && <p>{group.description}</p>}</header>
                {state.data!.items.filter((item) => item.group === group.key).map((item) => <PluginSettingRow key={item.key} item={item} changes={state.changes} invalid={state.invalid[item.key]} disabled={blocked} onEdit={(value) => controller.edit(item.key, value)} onRestore={() => restore(item)} />)}
              </section>)}
            <div className="plugin-settings-savebar">
              <Space wrap>
                <Button type="primary" icon={<SaveOutlined />} loading={state.saving} disabled={blocked || !Object.keys(state.changes).length || !!Object.keys(state.invalid).length} onClick={() => void controller.save()}>保存设置</Button>
                <Button disabled={!dirty || state.saving || state.loading} onClick={reload}>放弃修改</Button>
                <Button icon={<UndoOutlined />} disabled={blocked || (!dirty && !state.data.items.some((item) => item.overridden))} onClick={() => confirm({ title: '全部恢复代码默认值？', content: '全部自定义覆盖将加入待恢复修改，点击保存设置后才会生效。', okText: '全部加入待恢复修改', cancelText: '取消', onOk: controller.restoreAll })}>全部恢复默认</Button>
                <Typography.Text type="secondary">{dirty ? '有未保存修改；关闭页面会丢弃草稿。' : '当前没有未保存修改。'}</Typography.Text>
              </Space>
              {can(actor, 'audit.read') && <Link to="/admin/audit-logs">查看操作日志</Link>}
            </div>
          </>}
        </Space>}
  </StudioPage></div>
}

export default function AdminPluginSettingsPage() {
  const { pluginId = '' } = useParams()
  const actor = useAuthStore((state) => state.user)
  const session = useSyncExternalStore(subscribeSession, currentRequestGeneration, currentRequestGeneration)
  return actor && can(actor, 'plugins.read') ? <Settings key={`${session}/${actor.id}/${actor.created_at}/${pluginId}`} pluginId={pluginId} actorId={actor.id} createdAt={actor.created_at} /> : <Result status="403" title="需要插件查看权限" />
}

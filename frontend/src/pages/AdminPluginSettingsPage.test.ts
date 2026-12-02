import { App } from 'antd'
import { createElement, type ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adminPluginsApi } from '../api/adminPlugins'
import type { PluginSettingItem, PluginSettingsResponse } from '../api/adminPlugins'
import { ApiError, invalidateRequestGeneration } from '../api/client'
import type { User } from '../api/types'
import { pluginSettingError, PluginSettingsController } from '../components/adminPlugins/pluginSettingsController'
import type { usePluginSettingsEditor } from '../components/adminPlugins/usePluginSettingsEditor'
import { invalidatePluginSettingsCache } from '../plugins/settings'
import type { FeaturePlugin, PluginSettingsViewProps } from '../plugins/types'
import { useAuthStore } from '../stores/auth'
import AdminPluginSettingsPage, { PluginSettingRow } from './AdminPluginSettingsPage'
import routerSource from '../router.tsx?raw'
import AppLayout from '../components/AppLayout'

const { route, registry, loadCustom, customProps } = vi.hoisted(() => {
  const customProps: PluginSettingsViewProps[] = []
  const loadCustom = vi.fn(async () => ({ default: (props: PluginSettingsViewProps) => {
    customProps.push(props)
    return createElement('div', null, `自定义设置 ${props.pluginId} ${props.data.plugin_version} ${props.writable}`)
  } }))
  return { route: { pluginId: 'sample' }, registry: [{ id: 'custom', settingsComponent: loadCustom }] as FeaturePlugin[], loadCustom, customProps }
})
vi.mock('../plugins/registry', async (original) => ({ ...await original<typeof import('../plugins/registry')>(), PLUGINS: registry }))
vi.mock('react-router-dom', async (original) => ({ ...await original<typeof import('react-router-dom')>(), useParams: () => route }))
vi.mock('../components/adminPlugins/usePluginSettingsEditor', () => ({ usePluginSettingsEditor: () => view }))
vi.mock('../plugins/settings', async (original) => ({ ...await original<typeof import('../plugins/settings')>(), invalidatePluginSettingsCache: vi.fn() }))
vi.mock('../stores/auth', async (original) => {
  const actual = await original<typeof import('../stores/auth')>()
  const hook = (selector: (state: ReturnType<typeof actual.useAuthStore.getState>) => unknown) => selector(actual.useAuthStore.getState())
  return { ...actual, useAuthStore: Object.assign(hook, actual.useAuthStore) }
})

const admin: User = { id: 1, username: '管理员', is_admin: false, is_super_admin: false, effective_permissions: ['plugins.read', 'plugins.update', 'audit.read'], authorization_revision: 1, roles: [], created_at: '2026-12-01' }
const item = (key: string, value_type: PluginSettingItem['value_type'], value: PluginSettingItem['value'], default_value = value): PluginSettingItem => ({
  key, value_type, value, default_value, overridden: value !== default_value, group: key === 'limit' ? 'capacity' : 'display', label: { limit: '容量上限', enabled: '启用示例', title: '标题', mode: '展示方式' }[key] ?? key, description: `${key}业务说明`, unit: key === 'limit' ? '项' : '', min_value: value_type === 'integer' ? 1 : null, max_value: value_type === 'integer' ? 100 : null, max_length: value_type === 'string' ? 20 : null, options: value_type === 'select' ? [{ label: '紧凑', value: 'compact' }, { label: '完整', value: 'full' }] : [], public: true,
})
function settings(revision = 0): PluginSettingsResponse {
  return { plugin_id: 'sample', plugin_name: '示例插件', plugin_version: '1.2', revision, updated_at: null, groups: [{ key: 'capacity', label: '容量设置', description: '可用容量' }, { key: 'display', label: '显示设置', description: '展示偏好' }], items: [item('limit', 'integer', 15, 10), item('enabled', 'boolean', false), item('title', 'string', '示例'), item('mode', 'select', 'compact')] }
}
function initialView(): ReturnType<typeof usePluginSettingsEditor> {
  const controller = new PluginSettingsController('sample')
  return { controller, state: { ...controller.getSnapshot(), data: settings() } }
}
let view = initialView()
function render(element: ReactElement = createElement(AdminPluginSettingsPage), location = '/admin/plugins/sample/settings') {
  return renderToString(createElement(App, null, createElement(StaticRouter, { location }, element))).replaceAll('<!-- -->', '')
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
function editor(options: { allowed?: () => boolean; writable?: () => boolean } = {}) {
  const getSettings = vi.fn(async () => settings())
  const updateSettings = vi.fn(async () => settings(1))
  const controller = new PluginSettingsController('sample', { getSettings, updateSettings }, options.allowed, options.writable)
  controller.activate()
  return { controller, getSettings, updateSettings }
}
beforeEach(() => {
  view = initialView()
  route.pluginId = 'sample'
  customProps.length = 0
  useAuthStore.setState({ status: 'authenticated', user: admin })
})
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); useAuthStore.setState({ status: 'anonymous', user: null }) })

describe('插件设置界面', () => {
  it('默认按分组显示四类控件、范围、说明、来源、版本与保存栏', () => {
    const html = render()
    for (const text of ['示例插件设置', '返回功能插件', '刷新设置', '插件版本 1.2', '配置版本 #0', '容量设置', '显示设置', '容量上限', 'limit业务说明', '当前有效值：15项', '代码默认值：10项', '已自定义', '代码默认', '保存设置', '放弃修改', '全部恢复默认', '查看操作日志']) expect(html).toContain(text)
    expect(html.match(/class="plugin-setting-row"/g)).toHaveLength(4)
    expect(html).toContain('role="spinbutton"')
    expect(html).toContain('role="switch"')
    expect(html).toContain('role="combobox"')
    expect(html).toContain('maxLength="20"')
    expect(html).toContain('aria-valuemin="1"')
    expect(html).toContain('aria-valuemax="100"')
    expect(html).toContain('href="/admin/plugins"')
  })
  it('待保存和待恢复显示草稿但当前有效值保留', () => {
    view.state.changes = { limit: null, title: '新标题' }
    const html = render()
    expect(html).toContain('待恢复，尚未保存')
    expect(html).toContain('待保存')
    expect(html).toContain('当前有效值：15项')
    expect(html).toContain('value="10"')
    expect(html).toContain('value="新标题"')
    expect(html).toContain('有未保存修改')
  })
  it('只读权限禁用全部编辑和保存且隐藏无权限日志链接', () => {
    useAuthStore.setState({ user: { ...admin, effective_permissions: ['plugins.read'] } })
    const html = render()
    expect(html).toContain('当前为只读视图')
    expect(html).not.toContain('href="/admin/audit-logs"')
    expect(html).toMatch(/<input(?=[^>]*role="spinbutton")(?=[^>]*disabled="")[^>]*>/)
    expect(html).toMatch(/<button(?=[^>]*role="switch")(?=[^>]*disabled="")[^>]*>/)
    expect(html).toMatch(/<button(?=[^>]*disabled="")[^>]*>[\s\S]*?保存设置/)
  })
  it('未登记在内置清单的社区插件直接使用后端 Schema，且只读管理员可查看', () => {
    route.pluginId = 'rhythm_analyzer'
    view.state.data = { ...settings(3), plugin_id: 'rhythm_analyzer', plugin_name: '社区节奏分析', plugin_version: '2.1.0' }
    const html = render(undefined, '/admin/plugins/rhythm_analyzer/settings')
    expect(registry.some((plugin) => plugin.id === route.pluginId)).toBe(false)
    expect(html).toContain('社区节奏分析设置')
    expect(html).toContain('插件版本 2.1.0')
    expect(html.match(/class="plugin-setting-row"/g)).toHaveLength(4)
    expect(loadCustom).not.toHaveBeenCalled()
    useAuthStore.setState({ user: { ...admin, effective_permissions: ['plugins.read'] } })
    expect(render()).toContain('当前为只读视图')
    expect(render()).toContain('容量上限')
  })
  it('不支持设置的404和撤权均撤下表单并提供返回入口', () => {
    view.state.notFound = true
    expect(render()).toContain('插件不存在或不支持设置')
    expect(render()).not.toContain('plugin-setting-row')
    view.state.notFound = false
    view.state.denied = true
    expect(render()).toContain('插件设置访问已停止')
    expect(render()).not.toContain('plugin-setting-row')
    useAuthStore.setState({ user: { ...admin, effective_permissions: [] } })
    expect(render()).toContain('需要插件查看权限')
  })
  it('注册的自定义设置组件优先懒加载并接收标准props', async () => {
    route.pluginId = 'custom'
    render()
    await vi.waitFor(() => expect(loadCustom).toHaveBeenCalledOnce())
    await Promise.resolve()
    const html = render()
    expect(html).toContain('自定义设置 custom 1.2 true')
    expect(html).not.toContain('plugin-setting-row')
    expect(customProps[0].controller).toBe(view.controller)
    expect(customProps[0].state).toBe(view.state)
    useAuthStore.setState({ user: { ...admin, effective_permissions: ['plugins.read'] } })
    expect(render()).toContain('自定义设置 custom 1.2 false')
  })
  it('错误、保存暂停、校验提示和未加载状态明确展示', () => {
    view.state.error = '其他管理员更新'
    view.state.reviewRequired = true
    view.state.invalid = { limit: '不能大于 100项' }
    const html = render()
    for (const text of ['保存已暂停', '刷新核实', '重新载入', '不能大于 100项']) expect(html).toContain(text)
    view.state.data = null
    expect(render()).toContain('尚未加载有效设置')
  })
  it('子路由懒加载且导航保持功能插件高亮和三级面包屑', () => {
    const html = render(createElement(AppLayout))
    expect(html).toMatch(/<a(?=[^>]*href="\/admin\/plugins")(?=[^>]*aria-current="page")[^>]*>/)
    expect(html).toContain('管理后台')
    expect(html).toContain('插件设置')
    expect(routerSource).toContain("path: ':pluginId/settings'")
    expect(routerSource).toContain("import('./pages/AdminPluginSettingsPage')")
  })
  it('单条恢复按钮、控件及业务说明关联可访问标签', () => {
    const html = render(createElement(PluginSettingRow, { item: settings().items[0], changes: {}, disabled: false, onEdit: vi.fn(), onRestore: vi.fn() }))
    expect(html).toContain('aria-labelledby="plugin-setting-label-limit"')
    expect(html).toContain('aria-describedby="plugin-setting-hint-limit"')
    expect(html).toContain('恢复默认')
  })
})

describe('插件设置草稿与请求状态机', () => {
  it('社区插件通过通用管理设置接口读取并保存，不依赖内置 PLUGINS', async () => {
    const data = { ...settings(2), plugin_id: 'rhythm_analyzer', plugin_name: '社区节奏分析' }
    const get = vi.spyOn(adminPluginsApi, 'getSettings').mockResolvedValue(data)
    const update = vi.spyOn(adminPluginsApi, 'updateSettings').mockResolvedValue({ ...data, revision: 3 })
    const controller = new PluginSettingsController('rhythm_analyzer')
    controller.activate()
    try {
      await controller.refresh()
      controller.edit('limit', 25)
      await controller.save()
      expect(get).toHaveBeenCalledWith('rhythm_analyzer', expect.objectContaining({ signal: expect.any(AbortSignal), isCurrent: expect.any(Function) }))
      expect(update).toHaveBeenCalledWith('rhythm_analyzer', 2, { limit: 25 }, expect.anything())
      expect(controller.getSnapshot().data?.revision).toBe(3)
      expect(invalidatePluginSettingsCache).toHaveBeenCalledWith('rhythm_analyzer')
    } finally { controller.deactivate() }
  })
  it('四种控件遵守类型、整数范围、Unicode文本长度和select选项约束', () => {
    const data = settings()
    expect(pluginSettingError(data.items[0], 1.5)).toBe('请输入整数')
    expect(pluginSettingError(data.items[0], 0)).toContain('不能小于')
    expect(pluginSettingError(data.items[0], 101)).toContain('不能大于')
    expect(pluginSettingError(data.items[1], 'true')).toContain('开启或关闭')
    expect(pluginSettingError(data.items[2], '甲'.repeat(21))).toContain('最多 20')
    expect(pluginSettingError(data.items[2], '😀'.repeat(20))).toBeNull()
    expect(pluginSettingError(data.items[3], 'unknown')).toContain('有效选项')
  })
  it('编辑、无效输入、单条恢复和全部恢复只改变草稿，保存时精确发送null', async () => {
    const { controller, updateSettings } = editor()
    await controller.refresh()
    controller.edit('title', '改名')
    controller.edit('limit', null)
    await controller.save()
    expect(updateSettings).not.toHaveBeenCalled()
    expect(controller.getSnapshot().invalid.limit).toBeTruthy()
    controller.restore('limit')
    expect(controller.getSnapshot().changes).toEqual({ title: '改名', limit: null })
    controller.restoreAll()
    expect(controller.getSnapshot().changes).toEqual({ limit: null })
    expect(controller.getSnapshot().invalid).toEqual({})
    await controller.save()
    expect(updateSettings).toHaveBeenCalledWith('sample', 0, { limit: null }, expect.objectContaining({ signal: expect.any(AbortSignal), isCurrent: expect.any(Function) }))
    expect(invalidatePluginSettingsCache).toHaveBeenCalledWith('sample')
    expect(controller.getSnapshot()).toMatchObject({ changes: {}, saving: false, data: { revision: 1 }, notice: expect.stringContaining('已保存') })
  })
  it('编辑回有效值和恢复默认值时不制造多余草稿；放弃清理无效值', async () => {
    const { controller } = editor()
    await controller.refresh()
    controller.edit('enabled', true)
    controller.edit('enabled', false)
    expect(controller.getSnapshot().changes).toEqual({})
    controller.edit('title', '改名')
    controller.restore('title')
    expect(controller.getSnapshot().changes).toEqual({})
    controller.edit('limit', 101)
    controller.discard()
    expect(controller.getSnapshot().invalid).toEqual({})
  })
  it('409保留草稿并暂停重试；核实时仍冲突则需显式重载后再编辑', async () => {
    const { controller, getSettings, updateSettings } = editor()
    await controller.refresh()
    controller.edit('limit', 25)
    updateSettings.mockRejectedValueOnce(new ApiError(409, '过期', { code: 'stale_revision' }))
    await controller.save()
    expect(controller.getSnapshot()).toMatchObject({ changes: { limit: 25 }, reviewRequired: true })
    await controller.save()
    expect(updateSettings).toHaveBeenCalledOnce()
    getSettings.mockResolvedValue(settings(2))
    await controller.refresh()
    expect(controller.getSnapshot()).toMatchObject({ changes: { limit: 25 }, reviewRequired: true, data: { revision: 0 } })
    await controller.reload()
    expect(controller.getSnapshot()).toMatchObject({ changes: {}, reviewRequired: false, data: { revision: 2 } })
  })
  it('网络结果不明暂停保存；同版本刷新确认后保留草稿并允许显式保存', async () => {
    const { controller, updateSettings } = editor()
    await controller.refresh()
    controller.edit('limit', 25)
    updateSettings.mockRejectedValueOnce(new ApiError(0, '网络中断'))
    await controller.save()
    expect(controller.getSnapshot()).toMatchObject({ changes: { limit: 25 }, reviewRequired: true, error: expect.stringContaining('尚不能确认') })
    await controller.save()
    expect(updateSettings).toHaveBeenCalledOnce()
    await controller.refresh()
    expect(controller.getSnapshot()).toMatchObject({ changes: { limit: 25 }, reviewRequired: false })
    await controller.save()
    expect(updateSettings).toHaveBeenCalledTimes(2)
  })
  it('只读控制器拒绝编辑、恢复和保存；404不支持设置无草稿', async () => {
    const { controller, getSettings, updateSettings } = editor({ writable: () => false })
    await controller.refresh()
    controller.edit('limit', 25); controller.restore('limit'); controller.restoreAll(); await controller.save()
    expect(controller.getSnapshot().changes).toEqual({})
    expect(updateSettings).not.toHaveBeenCalled()
    getSettings.mockRejectedValueOnce(new ApiError(404, '不支持', { code: 'plugin_settings_not_supported' }))
    await controller.refresh()
    expect(controller.getSnapshot()).toMatchObject({ data: null, notFound: true, loading: false })
  })
  it('离页后迟到保存不得反写、提示成功或失效缓存', async () => {
    const { controller, updateSettings } = editor()
    await controller.refresh()
    const pending = deferred<PluginSettingsResponse>()
    updateSettings.mockReturnValue(pending.promise)
    controller.edit('limit', 25)
    const saving = controller.save()
    controller.deactivate()
    pending.resolve(settings(4)); await saving
    expect(controller.getSnapshot().data?.revision).toBe(0)
    expect(controller.getSnapshot().notice).toBeNull()
    expect(invalidatePluginSettingsCache).not.toHaveBeenCalled()
  })
  it('会话代次变化即使同账号也拒绝旧响应，并清空管理数据和草稿', async () => {
    const { controller, updateSettings } = editor()
    await controller.refresh()
    const pending = deferred<PluginSettingsResponse>()
    updateSettings.mockReturnValue(pending.promise)
    controller.edit('limit', 25)
    const saving = controller.save()
    invalidateRequestGeneration()
    pending.resolve(settings(4)); await saving
    expect(controller.getSnapshot()).toMatchObject({ data: null, denied: true, changes: {} })
    expect(invalidatePluginSettingsCache).not.toHaveBeenCalled()
  })
  it('授权变动立即清除旧草稿并丢弃在途写响应；换账号后撤下管理数据', async () => {
    const { watchPluginSettingsAuthorization } = await vi.importActual<typeof import('../components/adminPlugins/usePluginSettingsEditor')>('../components/adminPlugins/usePluginSettingsEditor')
    const { controller, updateSettings } = editor()
    await controller.refresh()
    const stop = watchPluginSettingsAuthorization(admin.id, admin.created_at, controller)
    const pending = deferred<PluginSettingsResponse>()
    updateSettings.mockReturnValue(pending.promise)
    controller.edit('limit', 25)
    const saving = controller.save()
    useAuthStore.setState({ user: { ...admin, authorization_revision: 2, effective_permissions: ['plugins.read'] } })
    pending.resolve(settings(4)); await saving
    expect(controller.getSnapshot()).toMatchObject({ changes: {}, writeDenied: true })
    expect(invalidatePluginSettingsCache).not.toHaveBeenCalled()
    useAuthStore.setState({ user: { ...admin, id: 2 } })
    expect(controller.getSnapshot()).toMatchObject({ data: null, denied: true })
    stop()
  })
  it('读取401/403撤销管理数据，普通校验失败保持可编辑', async () => {
    const { controller, getSettings, updateSettings } = editor()
    await controller.refresh()
    controller.edit('limit', 25)
    updateSettings.mockRejectedValueOnce(new ApiError(400, '跨字段约束不满足'))
    await controller.save()
    expect(controller.getSnapshot()).toMatchObject({ changes: { limit: 25 }, reviewRequired: false, error: '跨字段约束不满足' })
    getSettings.mockRejectedValueOnce(new ApiError(403, '无权'))
    await controller.refresh()
    expect(controller.getSnapshot()).toMatchObject({ data: null, denied: true, changes: {} })
  })
  it('403保存写权限失效后不能继续编辑，即使旧本地权限仍宣称可写', async () => {
    const { controller, updateSettings } = editor()
    await controller.refresh()
    controller.edit('limit', 25)
    updateSettings.mockRejectedValueOnce(new ApiError(403, '无权'))
    await controller.save()
    controller.edit('limit', 30)
    await controller.save()
    expect(controller.getSnapshot()).toMatchObject({ writeDenied: true, changes: {} })
    expect(updateSettings).toHaveBeenCalledOnce()
  })
  it('保存时插件已卸载或不再提供设置，404撤下旧表单', async () => {
    const { controller, updateSettings } = editor()
    await controller.refresh()
    controller.edit('limit', 25)
    updateSettings.mockRejectedValueOnce(new ApiError(404, '不支持设置'))
    await controller.save()
    expect(controller.getSnapshot()).toMatchObject({ data: null, notFound: true, saving: false, changes: {} })
  })
})

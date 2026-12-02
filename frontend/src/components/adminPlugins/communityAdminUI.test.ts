import { App, type ButtonProps, type ModalProps } from 'antd'
import { createElement, type ReactElement, type ReactNode, type MouseEvent } from 'react'
import { renderToString } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommunityPlugin, CommunitySource, User } from '../../api/types'
import { useAuthStore } from '../../stores/auth'
import { CommunityAdminController } from './communityAdminController'
import { CommunityPluginsTab } from './CommunityPluginsTab'
import { CommunitySourcesTab } from './CommunitySourcesTab'
import { InstallRepoModal } from './InstallRepoModal'
import { SourceFormModal } from './SourceFormModal'
import { UpdatePluginModal } from './UpdatePluginModal'
import { UninstallPluginModal } from './UninstallPluginModal'
import { marketEntries } from './communityAdminUtils'

interface FormCapture {
  children?: ReactNode
  disabled?: boolean
  preserve?: boolean
  initialValues?: Record<string, unknown>
  onFinish?: (values: Record<string, unknown>) => void
}
interface CheckboxCapture { children?: ReactNode; checked?: boolean; disabled?: boolean; onChange?: (event: { target: { checked: boolean } }) => void }
const { captures, stateHarness, navigate, confirm, resetFields } = vi.hoisted(() => ({
  captures: { buttons: [] as ButtonProps[], modals: [] as ModalProps[], forms: [] as FormCapture[], checks: [] as CheckboxCapture[], toggles: [] as { disabled?: boolean; onChange?: () => void }[], inputs: [] as { 'aria-label'?: string; onChange?: (event: { target: { value: string } }) => void }[], radios: [] as { onChange?: (event: { target: { value: string } }) => void }[] },
  stateHarness: { active: false, consumed: false, skip: 0, seen: 0, initial: undefined as unknown, value: undefined as unknown },
  navigate: vi.fn(), confirm: vi.fn(), resetFields: vi.fn(),
}))

// node 环境保留真实 SSR；只为受测组件的一项本地状态保存事件后的值。
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>()
  return { ...actual, useState: (initial: unknown) => {
    const matched = stateHarness.active && !stateHarness.consumed && Object.is(initial, stateHarness.initial) && stateHarness.seen++ === stateHarness.skip
    if (!matched) return actual.useState(initial)
    stateHarness.consumed = true
    const [value, setValue] = actual.useState(stateHarness.value)
    return [value, (next: unknown) => {
      stateHarness.value = typeof next === 'function' ? (next as (previous: unknown) => unknown)(stateHarness.value) : next
      setValue(stateHarness.value)
    }]
  } }
})
vi.mock('../../hooks/useIsMobile', () => ({ useModalWidth: () => 'calc(100vw - 24px)' }))
vi.mock('react-router-dom', async (original) => ({ ...await original<typeof import('react-router-dom')>(), useNavigate: () => navigate }))
vi.mock('../systemSettings/useSettingsConfirmation', () => ({ useSettingsConfirmation: () => confirm }))
vi.mock('./useCommunityAdmin', () => ({ useCommunityAdmin: () => view }))
vi.mock('../../stores/auth', async (original) => {
  const actual = await original<typeof import('../../stores/auth')>()
  const hook = (selector: (state: ReturnType<typeof actual.useAuthStore.getState>) => unknown) => selector(actual.useAuthStore.getState())
  return { ...actual, useAuthStore: Object.assign(hook, actual.useAuthStore) }
})
vi.mock('antd', async (original) => {
  const actual = await original<typeof import('antd')>()
  const react = await import('react')
  const Form = Object.assign((props: FormCapture) => {
    captures.forms.push(props)
    return createElement('form', null, props.children)
  }, {
    Item: (props: { children?: ReactNode; label?: ReactNode; extra?: ReactNode }) => createElement('div', null, props.label, props.children, props.extra),
    useForm: () => [{ resetFields, submit: vi.fn() }],
  })
  return { ...actual, Form,
    Button: react.forwardRef<HTMLAnchorElement | HTMLButtonElement, ButtonProps>((props, ref) => {
      captures.buttons.push(props)
      return createElement(actual.Button, { ...props, ref })
    }),
    Modal: (props: ModalProps) => {
      captures.modals.push(props)
      return createElement('section', null, props.title, props.children, typeof props.footer === 'function' ? null : props.footer)
    },
    Checkbox: (props: CheckboxCapture) => {
      captures.checks.push(props)
      return createElement('label', null, createElement('input', { type: 'checkbox', checked: props.checked, disabled: props.disabled, readOnly: true }), props.children)
    },
    Switch: (props: { disabled?: boolean; onChange?: () => void; 'aria-label'?: string }) => {
      captures.toggles.push(props)
      return createElement('button', { role: 'switch', disabled: props.disabled, 'aria-label': props['aria-label'] })
    },
    Input: Object.assign((props: { 'aria-label'?: string; onChange?: (event: { target: { value: string } }) => void }) => {
      captures.inputs.push(props)
      return createElement(actual.Input, props)
    }, { Password: actual.Input.Password }),
    Radio: Object.assign((props: { children?: ReactNode; value?: string }) => createElement(actual.Radio, props), {
      Group: (props: { children?: ReactNode; onChange?: (event: { target: { value: string } }) => void }) => {
        captures.radios.push(props)
        return createElement('div', null, props.children)
      },
    }),
  }
})

const plugin: CommunityPlugin = {
  id: 'rhythm_analyzer', name: '社区节奏分析', description: '统计章节字数', version: '1.0.0', author: '社区作者',
  homepage: 'https://example.com/plugin', github_repo: 'owner/rhythm', github_ref: 'v1.0.0', source_id: 1,
  resolved_sha: null, package_sha256: '', enabled: true, revision: 2, has_token: true, has_settings: true,
  permissions: ['chapters:read', 'kv:write'], csp_connect_src: ['https://api.example.com', 'https://metrics.example.com'],
  manifest_json: {}, installed_at: '2026-12-01T08:00:00Z', updated_at: '2026-12-01T08:00:00Z',
}
const source: CommunitySource = {
  id: 1, name: '可信市场', repo: 'owner/registry', branch: 'main', index_path: 'registry.json', enabled: true, has_token: true,
  revision: 4, created_at: '', updated_at: '', last_synced_at: null, last_error: 'GitHub 访问失败，请检查源配置',
  cached_index: [{ id: plugin.id, name: plugin.name, description: plugin.description, version: '1.1.0', author: plugin.author, repo: plugin.github_repo, ref: 'v1.1.0', permissions: plugin.permissions, tags: ['分析'] },
    { id: 'word_counter', name: '字数统计助手', description: '快速统计', version: '2.0.0', author: '另一位作者', repo: 'owner/counter', ref: 'v2', permissions: ['project:read'], tags: ['统计'] }],
}
const user: User = { id: 1, username: '管理员', created_at: '', is_super_admin: false, is_admin: false, roles: [], authorization_revision: 1, effective_permissions: ['plugins.read', 'plugins.update'] }
function makeView() {
  const controller = new CommunityAdminController({ canRead: () => true, canWrite: () => true })
  return { controller, state: { ...controller.getSnapshot(), loaded: true, installed: [plugin], sources: [source] } }
}
let view = makeView()
function render(element: ReactElement) {
  for (const array of Object.values(captures)) array.length = 0
  stateHarness.consumed = false
  stateHarness.seen = 0
  return renderToString(createElement(App, null, createElement(StaticRouter, { location: '/admin/plugins' }, element))).replaceAll('<!-- -->', '')
}
const button = (name: string) => {
  const found = captures.buttons.find((props) => props.children === name)
  expect(found, `缺少按钮 ${name}`).toBeDefined()
  return found!
}
const click = (name: string) => button(name).onClick?.({} as MouseEvent<HTMLElement>)
const modalBase = () => ({ writable: true, busy: false, onCancel: vi.fn(), onSubmit: vi.fn(async () => true) })
beforeEach(() => {
  view = makeView()
  stateHarness.active = false
  stateHarness.skip = 0
  stateHarness.value = undefined
  useAuthStore.setState({ status: 'authenticated', user })
})
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks() })

describe('社区插件管理只读视图与危险操作', () => {
  it('只读管理员禁用安装、启停、更新和卸载，设置仍可跳转且标识编码', () => {
    view.state.installed = [{ ...plugin, id: 'demo/plugin' }]
    const html = render(createElement(CommunityPluginsTab, { writable: false }))
    expect(html).toContain('当前为只读视图')
    for (const name of ['从 GitHub 仓库安装', '更新', '卸载']) expect(button(name).disabled).toBe(true)
    expect(captures.toggles[0].disabled).toBe(true)
    expect(button('设置').disabled).not.toBe(true)
    click('设置')
    expect(navigate).toHaveBeenCalledWith('/admin/plugins/demo%2Fplugin/settings')
    view.state.installed = [{ ...plugin, has_settings: false }]
    render(createElement(CommunityPluginsTab, { writable: false }))
    expect(captures.buttons.some((props) => props.children === '设置')).toBe(false)
  })
  it('已安装插件显示中文权限、域名警示、仓库/Ref、作者和安全主页外链', () => {
    const html = render(createElement(CommunityPluginsTab, { writable: true }))
    for (const text of ['社区节奏分析', '社区作者', '统计章节字数', '版本 1.0.0', 'owner/rhythm', 'v1.0.0', '读取章节', '保存插件数据', '最近变更', '该插件允许连接外部域名', ...plugin.csp_connect_src]) expect(html).toContain(text)
    expect(html).toContain('ant-alert-warning')
    expect(html).toMatch(/<a(?=[^>]*href="https:\/\/example.com\/plugin")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>/)
    view.state.installed = [{ ...plugin, csp_connect_src: [] }]
    expect(render(createElement(CommunityPluginsTab, { writable: true }))).not.toContain('该插件允许连接外部域名')
  })
  it('停用先确认关闭所有作者入口且保留数据，启用直接提交', async () => {
    const save = vi.spyOn(view.controller, 'setEnabled').mockResolvedValue(true)
    render(createElement(CommunityPluginsTab, { writable: true }))
    captures.toggles[0].onChange?.()
    expect(save).not.toHaveBeenCalled()
    const options = confirm.mock.calls[0][0]
    expect(options).toMatchObject({ width: 'calc(100vw - 24px)', autoFocusButton: 'cancel', content: expect.stringMatching(/所有作者.*保留.*KV 数据与设置/) })
    await options.onOk()
    expect(save).toHaveBeenCalledWith(plugin, false)
    view.state.installed = [{ ...plugin, enabled: false }]
    render(createElement(CommunityPluginsTab, { writable: true }))
    captures.toggles[0].onChange?.()
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }), true)
  })
  it('只读源页禁用全部写入口，保留失败信息、Token状态和市场资料', () => {
    const html = render(createElement(CommunitySourcesTab, { writable: false }))
    for (const name of ['新增源', '编辑源', '立即同步', '删除源', '安装', '更新至 1.1.0']) expect(button(name).disabled).toBe(true)
    for (const text of ['可信市场', 'owner/registry', 'main', 'registry.json', '已配置 Token', '尚未同步', source.last_error!, '可更新至 1.1.0', '未安装', '字数统计助手', '另一位作者']) expect(html).toContain(text)
  })
  it('源同步与确认删除调用真实目标；其他来源已安装插件不能从此源更新', async () => {
    const sync = vi.spyOn(view.controller, 'syncSource').mockResolvedValue(true)
    const remove = vi.spyOn(view.controller, 'deleteSource').mockResolvedValue(true)
    render(createElement(CommunitySourcesTab, { writable: true }))
    click('立即同步')
    expect(sync).toHaveBeenCalledWith(source)
    click('删除源')
    expect(remove).not.toHaveBeenCalled()
    await confirm.mock.calls[0][0].onOk()
    expect(remove).toHaveBeenCalledWith(source)
    view.state.installed = [{ ...plugin, source_id: 99 }]
    expect(render(createElement(CommunitySourcesTab, { writable: true }))).toContain('绑定其他来源')
    expect(captures.buttons.some((props) => props.children === '更新至 1.1.0')).toBe(false)
  })
  it('搜索框的事件实际筛选市场结果', () => {
    stateHarness.active = true
    stateHarness.initial = ''
    stateHarness.value = ''
    render(createElement(CommunitySourcesTab, { writable: false }))
    captures.inputs.find((props) => props['aria-label'] === '搜索市场插件')?.onChange?.({ target: { value: '字数统计' } })
    const html = render(createElement(CommunitySourcesTab, { writable: false }))
    expect(html).toContain('字数统计助手')
    expect(html).not.toContain('社区节奏分析')
  })
  it('直装入口打开真实表单，撤写权限时卸载弹窗并保留只读资料', () => {
    stateHarness.active = true
    stateHarness.initial = false
    stateHarness.value = false
    render(createElement(CommunityPluginsTab, { writable: true }))
    click('从 GitHub 仓库安装')
    render(createElement(CommunityPluginsTab, { writable: true }))
    expect(captures.modals[0].title).toBe('从 GitHub 仓库安装')
    view.state.writeDenied = true
    const html = render(createElement(CommunityPluginsTab, { writable: true }))
    expect(captures.modals).toHaveLength(0)
    expect(html).toContain('社区节奏分析')
    expect(button('设置').disabled).not.toBe(true)
    expect(button('从 GitHub 仓库安装').disabled).toBe(true)
  })
  it('市场一键安装入口打开权限确认表单并调用安装接口', async () => {
    const install = vi.spyOn(view.controller, 'install').mockResolvedValue(true)
    stateHarness.active = true
    stateHarness.initial = null
    stateHarness.value = null
    stateHarness.skip = 1
    render(createElement(CommunitySourcesTab, { writable: true }))
    click('安装')
    const html = render(createElement(CommunitySourcesTab, { writable: true }))
    expect(captures.modals[0].title).toBe('安装「字数统计助手」')
    expect(html).toContain('请确认该插件声明的权限')
    captures.forms[0].onFinish?.({ enable_after_install: true })
    await vi.waitFor(() => expect(install).toHaveBeenCalledWith({ source_id: 1, entry_id: 'word_counter', enable_after_install: true }))
  })
  it('绑定源市场更新入口按当前插件修订号提交默认更新', async () => {
    const update = vi.spyOn(view.controller, 'update').mockResolvedValue(true)
    stateHarness.active = true
    stateHarness.initial = null
    stateHarness.value = null
    stateHarness.skip = 2
    render(createElement(CommunitySourcesTab, { writable: true }))
    click('更新至 1.1.0')
    render(createElement(CommunitySourcesTab, { writable: true }))
    expect(captures.modals[0].title).toBe('更新「社区节奏分析」')
    captures.forms[0].onFinish?.({ github_ref: '' })
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith(plugin.id, { revision: 2 }))
    view.state.writeDenied = true
    render(createElement(CommunitySourcesTab, { writable: true }))
    expect(captures.modals).toHaveLength(0)
  })
})

describe('社区插件独立表单与卸载弹窗', () => {
  it('直装默认不启用，并把输入的仓库地址、版本和Token规范化后提交', async () => {
    const props = modalBase()
    render(createElement(InstallRepoModal, props))
    expect(captures.forms[0]).toMatchObject({ preserve: false, initialValues: { enable_after_install: false } })
    expect(captures.modals[0]).toMatchObject({ width: 'calc(100vw - 24px)', destroyOnHidden: true })
    captures.forms[0].onFinish?.({ github_repo: ' https://github.com/owner/repo ', github_ref: ' v2 ', token: ' new-token ', enable_after_install: true })
    await vi.waitFor(() => expect(props.onSubmit).toHaveBeenCalledWith({ github_repo: 'owner/repo', github_ref: 'v2', token: 'new-token', enable_after_install: true }))
    expect(props.onCancel).toHaveBeenCalledOnce()
    expect(resetFields).toHaveBeenCalledOnce()
  })
  it('市场安装显示权限确认与来源，省略仓库与Token，默认保持停用', async () => {
    const props = modalBase()
    const [entry] = marketEntries([source])
    const html = render(createElement(InstallRepoModal, { ...props, entry }))
    expect(html).toContain('请确认该插件声明的权限')
    expect(html).toContain('读取章节')
    expect(html).toContain('可信市场')
    expect(html).not.toContain('GitHub Token（可选）')
    captures.forms[0].onFinish?.({ enable_after_install: false })
    await vi.waitFor(() => expect(props.onSubmit).toHaveBeenCalledWith({ source_id: 1, entry_id: plugin.id, enable_after_install: false }))
  })
  it.each(['keep', 'replace', 'clear'] as const)('源编辑 %s Token：绝不把现有Token作为表单初始值', async (action) => {
    const props = modalBase()
    stateHarness.active = true
    stateHarness.initial = 'keep'
    stateHarness.value = 'keep'
    render(createElement(SourceFormModal, { ...props, source }))
    captures.radios[0].onChange?.({ target: { value: action } })
    const html = render(createElement(SourceFormModal, { ...props, source }))
    expect(html).toContain('保持原值')
    expect(html).toContain('替换新 Token')
    expect(html).toContain('清空 Token')
    expect(captures.forms[0].initialValues).not.toHaveProperty('token')
    if (action === 'replace') expect(html).toContain('type="password"')
    captures.forms[0].onFinish?.({ name: ' 新目录 ', repo: 'https://github.com/owner/market', branch: ' stable ', index_path: ' registry.json ', enabled: false, token: ' replacement ' })
    const body = { revision: 4, name: '新目录', repo: 'owner/market', branch: 'stable', index_path: 'registry.json', enabled: false, ...(action === 'keep' ? {} : { token: action === 'clear' ? '' : 'replacement' }) }
    await vi.waitFor(() => expect(props.onSubmit).toHaveBeenCalledWith(body))
  })
  it('新增源提供默认分支与索引路径，提交不携带 revision', async () => {
    const props = modalBase()
    render(createElement(SourceFormModal, props))
    expect(captures.forms[0].initialValues).toEqual({ branch: 'main', index_path: 'registry.json', enabled: true })
    captures.forms[0].onFinish?.({ name: '新源', repo: 'owner/market', branch: 'main', index_path: 'registry.json', enabled: true, token: '' })
    await vi.waitFor(() => expect(props.onSubmit).toHaveBeenCalledWith({ name: '新源', repo: 'owner/market', branch: 'main', index_path: 'registry.json', enabled: true }))
  })
  it.each(['keep', 'replace', 'clear'] as const)('更新表单 %s Token 并允许留空采用源/默认更新', async (action) => {
    const props = modalBase()
    stateHarness.active = true
    stateHarness.initial = 'keep'
    stateHarness.value = 'keep'
    render(createElement(UpdatePluginModal, { ...props, item: plugin }))
    captures.radios[0].onChange?.({ target: { value: action } })
    render(createElement(UpdatePluginModal, { ...props, item: plugin }))
    captures.forms[0].onFinish?.({ github_ref: action === 'replace' ? ' v3 ' : ' ', token: ' replacement ' })
    await vi.waitFor(() => expect(props.onSubmit).toHaveBeenCalledWith({ revision: 2, ...(action === 'replace' ? { github_ref: 'v3', token: 'replacement' } : action === 'clear' ? { token: '' } : {}) }))
  })
  it('卸载默认保留数据并聚焦取消，勾选后明确永久删除，分别提交 false / true', async () => {
    const props = modalBase()
    stateHarness.active = true
    stateHarness.initial = false
    stateHarness.value = false
    let html = render(createElement(UninstallPluginModal, { ...props, item: plugin }))
    expect(captures.checks[0].checked).toBe(false)
    expect(button('取消').autoFocus).toBe(true)
    expect(html).toContain('保留全部 KV 数据与设置')
    await click('确认卸载')
    expect(props.onSubmit).toHaveBeenLastCalledWith(false)
    captures.checks[0].onChange?.({ target: { checked: true } })
    html = render(createElement(UninstallPluginModal, { ...props, item: plugin }))
    expect(captures.checks[0].checked).toBe(true)
    expect(html).toContain('永久删除全部 KV 数据与设置，无法恢复')
    await click('确认卸载')
    expect(props.onSubmit).toHaveBeenLastCalledWith(true)
  })
  it('只读或不确定状态时，弹窗即使收到旧提交事件也不发起写操作', async () => {
    for (const writable of [false, true]) {
      const props = { ...modalBase(), writable, blocked: writable }
      render(createElement(InstallRepoModal, props))
      expect(captures.modals[0].okButtonProps?.disabled).toBe(true)
      captures.forms[0].onFinish?.({ github_repo: 'owner/repo', enable_after_install: true })
      await Promise.resolve()
      expect(props.onSubmit).not.toHaveBeenCalled()
      render(createElement(UninstallPluginModal, { ...props, item: plugin }))
      await click('确认卸载')
      expect(props.onSubmit).not.toHaveBeenCalled()
    }
  })
})

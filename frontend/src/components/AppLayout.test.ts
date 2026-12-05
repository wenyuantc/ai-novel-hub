import { App, type DropdownProps, type MenuProps } from 'antd'
import { createElement, type ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { authApi } from '../api/auth'
import type { User } from '../api/types'
import { useAuthStore } from '../stores/auth'
import { deferred } from './systemSettings/systemSettingsTestFixtures'
import AppLayout from './AppLayout'

const screen = vi.hoisted(() => ({
  menus: [] as MenuProps[],
  navigate: vi.fn(),
  location: { pathname: '/admin/tasks', key: 'new-account-page' },
}))
vi.mock('antd', async (original) => {
  const actual = await original<typeof import('antd')>()
  return { ...actual, Dropdown: (props: DropdownProps) => {
    if (props.menu) screen.menus.push(props.menu)
    return createElement(actual.Dropdown, props)
  } }
})
vi.mock('../stores/auth', async (original) => {
  const actual = await original<typeof import('../stores/auth')>()
  const hook = (selector: (state: ReturnType<typeof actual.useAuthStore.getState>) => unknown) => selector(actual.useAuthStore.getState())
  return { ...actual, useAuthStore: Object.assign(hook, actual.useAuthStore) }
})
vi.mock('react-router-dom', () => ({
  Link: ({ children, to, 'aria-current': ariaCurrent }: { children: ReactNode; to: string; 'aria-current'?: 'page' }) =>
    createElement('a', { href: to, 'aria-current': ariaCurrent }, children),
  Outlet: () => null,
  useLocation: () => screen.location,
  useNavigate: () => screen.navigate,
}))
vi.mock('./TaskPanel', () => ({default: () => null}))
vi.mock('./ChangePasswordModal', () => ({default: () => null}))
vi.mock('../theme/ThemeSwitch', () => ({default: () => null}))
vi.mock('../hooks/useIsMobile', () => ({useIsMobile: () => false}))

const user = (id: number): User => ({ id, username: `账号${id}`, is_admin: false, is_super_admin: false, effective_permissions: ['tasks.read'], authorization_revision: 1, roles: [], created_at: '' })
afterEach(() => {
  useAuthStore.getState().clear()
  screen.menus = []
  screen.navigate.mockClear()
  screen.location = { pathname: '/admin/tasks', key: 'new-account-page' }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('外壳账号菜单的迟到退出回调', () => {
  it.each([false, true])('旧logout等待期间新登录=%s：只为仍匿名会话导航', async (newLogin) => {
    const slow = deferred<void>()
    vi.spyOn(authApi, 'logout').mockReturnValue(slow.promise)
    vi.spyOn(authApi, 'login').mockResolvedValue(user(2))
    useAuthStore.setState({status: 'authenticated', user: user(1)})
    renderToString(createElement(App, null, createElement(AppLayout)))
    const menu = screen.menus.find((item) => item.items?.some((entry) => entry && 'key' in entry && entry.key === 'logout'))
    expect(menu).toBeDefined()
    const pending = Reflect.apply(menu!.onClick!, undefined, [{key: 'logout'}])
    if (newLogin) await useAuthStore.getState().login({username: '账号2', password: 'secret123'})
    slow.resolve()
    await pending
    if (newLogin) {
      expect(useAuthStore.getState().user?.id).toBe(2)
      expect(screen.navigate).not.toHaveBeenCalled()
    } else {
      expect(useAuthStore.getState().status).toBe('anonymous')
      expect(screen.navigate).toHaveBeenCalledExactlyOnceWith('/login', {replace: true})
    }
  })
})

it.each([true, false])('账号菜单按本地密码可用状态显示改密入口 %s', hasPassword => {
  useAuthStore.setState({ status: 'authenticated', user: { ...user(1), has_local_password: hasPassword } })
  renderToString(createElement(App, null, createElement(AppLayout)))
  const keys = screen.menus.flatMap(menu => menu.items?.map(item => item && 'key' in item ? item.key : null) ?? [])
  expect(keys.includes('password')).toBe(hasPassword)
  expect(keys).toContain('security')
})

describe('侧栏管理后台菜单隐藏按钮', () => {
  it('普通用户与作品内导航不显示管理后台与隐藏按钮', () => {
    screen.location = { pathname: '/projects', key: 'projects-1' }
    useAuthStore.setState({ status: 'authenticated', user: { ...user(1), effective_permissions: [] } })
    const regularHtml = renderToString(createElement(App, null, createElement(AppLayout))).replaceAll('<!-- -->', '')
    expect(regularHtml).not.toContain('管理后台')
    expect(regularHtml).not.toContain('隐藏菜单')
    expect(regularHtml).not.toContain('显示菜单')

    screen.location = { pathname: '/projects/42/overview', key: 'project-42' }
    useAuthStore.setState({ status: 'authenticated', user: { ...user(2), is_super_admin: true } })
    const projectHtml = renderToString(createElement(App, null, createElement(AppLayout))).replaceAll('<!-- -->', '')
    expect(projectHtml).not.toContain('管理后台')
    expect(projectHtml).not.toContain('隐藏菜单')
    expect(projectHtml).not.toContain('显示菜单')
  })

  it('有管理权限时默认展开并提供隐藏菜单按钮；隐藏后保留后台任务，进入管理页自动展开高亮', () => {
    screen.location = { pathname: '/projects', key: 'projects-1' }
    useAuthStore.setState({ status: 'authenticated', user: { ...user(1), is_super_admin: true } })
    const expandedHtml = renderToString(createElement(App, null, createElement(AppLayout))).replaceAll('<!-- -->', '')
    expect(expandedHtml).toContain('管理后台')
    expect(expandedHtml).toContain('隐藏菜单')
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain('href="/admin/dashboard"')
    expect(expandedHtml).toContain('href="/admin/roles"')

    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'ainovel.adminMenuHidden' ? '1' : null),
      setItem: vi.fn(),
    })
    const hiddenHtml = renderToString(createElement(App, null, createElement(AppLayout))).replaceAll('<!-- -->', '')
    expect(hiddenHtml).toContain('管理后台')
    expect(hiddenHtml).toContain('显示菜单')
    expect(hiddenHtml).toContain('aria-expanded="false"')
    expect(hiddenHtml).toContain('后台任务')
    expect(hiddenHtml).not.toContain('href="/admin/dashboard"')
    expect(hiddenHtml).not.toContain('href="/admin/roles"')

    screen.location = { pathname: '/admin/roles', key: 'admin-roles-1' }
    const adminPageHtml = renderToString(createElement(App, null, createElement(AppLayout))).replaceAll('<!-- -->', '')
    expect(adminPageHtml).toContain('隐藏菜单')
    expect(adminPageHtml).toContain('aria-expanded="true"')
    expect(adminPageHtml).toMatch(/<a(?=[^>]*href="\/admin\/roles")(?=[^>]*aria-current="page")[^>]*>/)
  })
})

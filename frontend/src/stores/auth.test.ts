import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from './auth'
import { deferred } from '../components/systemSettings/systemSettingsTestFixtures'
import type { CommunityPluginPublic, User } from '../api/types'

const actor = (overrides: Partial<User> = {}): User => ({ id: 1, username: '作者', is_admin: false, is_super_admin: false, effective_permissions: ['users.read'], authorization_revision: 1, roles: [], created_at: '', ...overrides })
const response = (user: User) => new Response(JSON.stringify(user))
const community: CommunityPluginPublic = {
  id: 'community_sample', name: '社区示例', description: '', version: '1.0.0', permissions: [], has_settings: false,
  pages: { global: [{ path: 'community_sample/dashboard', entry: 'index.html', nav: { group: '社区扩展', label: '社区入口', icon: 'appstore' } }], project: [] },
}

beforeEach(() => {
  useAuthStore.getState().cancelConfig()
  useAuthStore.getState().cancelAuthorization()
  useAuthStore.setState({ status: 'unknown', user: null, registrationEnabled: true, mcpEnabled: true, enabledPlugins: [], communityPlugins: [], pluginConfigReady: false })
})
afterEach(() => { useAuthStore.getState().cancelConfig(); useAuthStore.getState().cancelAuthorization(); vi.unstubAllGlobals() })

describe('私有授权同步的会话与异步隔离', () => {
  it('同时进入管理路由/StrictMode/focus只发一个me；网络失败不登出', async () => {
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    const slow = deferred<Response>()
    const fetcher = vi.fn(() => slow.promise)
    vi.stubGlobal('fetch', fetcher)
    const first = useAuthStore.getState().refreshAuthorization()
    const second = useAuthStore.getState().refreshAuthorization()
    expect(first).toBe(second)
    expect(fetcher).toHaveBeenCalledOnce()
    slow.reject(new TypeError('offline'))
    await first
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', user: actor() })
  })
  it.each([403, 500, 401])('%s仅401清理会话，不修改公开配置', async (status) => {
    useAuthStore.setState({ status: 'authenticated', user: actor(), mcpEnabled: false })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"detail":"失败"}', { status })))
    await useAuthStore.getState().refreshAuthorization()
    expect(useAuthStore.getState().status).toBe(status === 401 ? 'anonymous' : 'authenticated')
    expect(useAuthStore.getState().mcpEnabled).toBe(false)
  })
  it('同actor同步撤权，revision不倒退，公开配置刷新不请求me', async () => {
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    const fetcher = vi.fn().mockResolvedValueOnce(response(actor({ authorization_revision: 2, effective_permissions: [] }))).mockResolvedValueOnce(response(actor())).mockResolvedValueOnce(new Response('{"registration_enabled":false}'))
    vi.stubGlobal('fetch', fetcher)
    await useAuthStore.getState().refreshAuthorization()
    expect(useAuthStore.getState().user?.effective_permissions).toEqual([])
    await useAuthStore.getState().refreshAuthorization()
    expect(useAuthStore.getState().user?.authorization_revision).toBe(2)
    await useAuthStore.getState().refreshConfig()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/v1/auth/me', '/api/v1/auth/me', '/api/v1/auth/config'])
  })
  it('忽略中止信号的旧me在切账号后迟到也不覆盖新会话', async () => {
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    const slow = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValueOnce(response(actor({ id: 2, username: '新账号' }))))
    const old = useAuthStore.getState().refreshAuthorization()
    await useAuthStore.getState().login({ username: '新账号', password: 'password' })
    slow.resolve(response(actor({ is_super_admin: true })))
    await old
    expect(useAuthStore.getState().user?.id).toBe(2)
    expect(useAuthStore.getState().user?.is_super_admin).toBe(false)
  })
  it('重新登录时须先确认服务端已退出，失败可留在账号安全页重试', async () => {
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    const logout = () => useAuthStore.getState().logout({ requireServerConfirmation: true })
    await expect(logout()).rejects.toThrow()
    expect(useAuthStore.getState().status).toBe('authenticated')
    await logout()
    expect(useAuthStore.getState()).toMatchObject({ status: 'anonymous', user: null })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/v1/auth/logout', '/api/v1/auth/logout'])
  })
  it.each(['login', 'register'] as const)('旧logout在新%s成功后迟到，不能清掉新会话', async (method) => {
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    const slow = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValueOnce(response(actor({ id: 2 }))))
    const old = useAuthStore.getState().logout()
    await useAuthStore.getState()[method]({ username: 'new', password: 'password' })
    slow.resolve(new Response(null, { status: 204 }))
    await old
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', user: { id: 2 } })
  })
})

describe('认证与公开配置独立同步', () => {
  it('轮询只读公开配置，不重复me、不改变登录态；失败不重开入口', async () => {
    const user = { id: 1, username: '作者', is_admin: false, is_super_admin: false, effective_permissions: [], authorization_revision: 1, roles: [], created_at: '' }
    let offline = false
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url)
      if (url.endsWith('/auth/me')) return new Response(JSON.stringify(user))
      if (offline) throw new TypeError('offline')
      return new Response(JSON.stringify({ registration_enabled: false, mcp_enabled: false }))
    })
    await useAuthStore.getState().init()
    await useAuthStore.getState().refreshConfig()
    offline = true
    await useAuthStore.getState().refreshConfig()
    expect(calls.filter((url) => url.endsWith('/auth/me'))).toHaveLength(1)
    expect(calls.filter((url) => url.endsWith('/auth/config'))).toHaveLength(3)
    expect(useAuthStore.getState()).toMatchObject({ status: 'authenticated', user, registrationEnabled: false, mcpEnabled: false })
  })
  it('管理员保存应用公开新值后，迟到的init配置不能倒退', async () => {
    const old = deferred<Response>()
    vi.stubGlobal('fetch', async (url: string) => url.endsWith('/auth/me') ? new Response('{}', { status: 401 }) : old.promise)
    const init = useAuthStore.getState().init()
    useAuthStore.getState().applyConfig({ registration_enabled: false, mcp_enabled: false })
    old.resolve(new Response(JSON.stringify({ registration_enabled: true, mcp_enabled: true })))
    await init
    expect(useAuthStore.getState()).toMatchObject({ status: 'anonymous', registrationEnabled: false, mcpEnabled: false })
  })
  it('旧后端缺少MCP字段仍兼容；公开配置不携带管理数据', async () => {
    useAuthStore.getState().applyConfig({ registration_enabled: false })
    expect(useAuthStore.getState()).toMatchObject({ registrationEnabled: false, mcpEnabled: true, status: 'unknown' })
    expect(useAuthStore.getState()).not.toHaveProperty('revision')
    expect(useAuthStore.getState()).not.toHaveProperty('items')
  })
})

describe('两步验证登录', () => {
  it('第一步通过仍是匿名，验证码无效可重试，恢复码验证成功才建立本地登录状态', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ two_step_required: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: '验证码无效' }), { status: 401 }))
      .mockResolvedValueOnce(response(actor()))
    vi.stubGlobal('fetch', fetcher)
    await expect(useAuthStore.getState().login({ username: '作者', password: 'password' })).resolves.toBe('challenge')
    expect(useAuthStore.getState()).toMatchObject({ user: null, status: 'anonymous' })
    await expect(useAuthStore.getState().verify('000000')).rejects.toThrow('验证码无效')
    expect(useAuthStore.getState().user).toBeNull()
    await useAuthStore.getState().verify('TEST-RECOVERY')
    expect(useAuthStore.getState()).toMatchObject({ user: actor(), status: 'authenticated' })
    expect(fetcher.mock.calls[2][0]).toBe('/api/v1/auth/two-step/verify')
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ code: 'TEST-RECOVERY' })
  })

  it('旧挑战完成时不得覆盖已切换的账号', async () => {
    const old = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(response(actor({ id: 2 }))))
    const pending = useAuthStore.getState().verify('012345')
    await useAuthStore.getState().login({ username: '新账号', password: 'password' })
    old.resolve(response(actor()))
    await pending
    expect(useAuthStore.getState().user?.id).toBe(2)
  })
})

describe('功能插件开关', () => {
  it('旧后端缺少清单按空数组处理；清理会话后忽略迟到配置', async () => {
    const state = useAuthStore.getState()
    state.applyConfig({ registration_enabled: true, enabled_plugins: ['sample'] })
    expect(useAuthStore.getState().enabledPlugins).toEqual(['sample'])
    state.applyConfig({ registration_enabled: true })
    expect(useAuthStore.getState()).toMatchObject({ enabledPlugins: [], pluginConfigReady: true })
    const delayed = deferred<Response>()
    vi.stubGlobal('fetch', () => delayed.promise)
    const pending = state.refreshConfig()
    state.clear()
    delayed.resolve(new Response('{"registration_enabled":true,"enabled_plugins":["sample"]}'))
    await pending
    expect(useAuthStore.getState()).toMatchObject({ enabledPlugins: [], pluginConfigReady: false })
  })
  it('公开配置刷新替换社区插件列表，网络失败保留最近成功值，旧后端缺省为空', async () => {
    const state = useAuthStore.getState()
    expect(state.communityPlugins).toEqual([])
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ registration_enabled: true, community_plugins: [community] })))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ registration_enabled: true, community_plugins: [{ ...community, version: '2.0.0' }] })))
      .mockResolvedValueOnce(new Response('{"registration_enabled":true}')))
    await state.refreshConfig()
    expect(useAuthStore.getState()).toMatchObject({ communityPlugins: [community], pluginConfigReady: true })
    await state.refreshConfig()
    expect(useAuthStore.getState().communityPlugins).toEqual([community])
    await state.refreshConfig()
    expect(useAuthStore.getState().communityPlugins[0].version).toBe('2.0.0')
    await state.refreshConfig()
    expect(useAuthStore.getState().communityPlugins).toEqual([])
  })
  it('clear清空社区插件且旧配置迟到不能重新开放入口', async () => {
    const state = useAuthStore.getState()
    state.applyConfig({ registration_enabled: true, community_plugins: [community] })
    const delayed = deferred<Response>()
    vi.stubGlobal('fetch', () => delayed.promise)
    const pending = state.refreshConfig()
    state.clear()
    expect(useAuthStore.getState()).toMatchObject({ communityPlugins: [], pluginConfigReady: false })
    delayed.resolve(new Response(JSON.stringify({ registration_enabled: true, community_plugins: [community] })))
    await pending
    expect(useAuthStore.getState()).toMatchObject({ communityPlugins: [], pluginConfigReady: false })
  })
  it('logout成功后清空两类插件及配置就绪标识', async () => {
    const state = useAuthStore.getState()
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    state.applyConfig({ registration_enabled: true, enabled_plugins: ['sample'], community_plugins: [community] })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    await state.logout()
    expect(useAuthStore.getState()).toMatchObject({ status: 'anonymous', communityPlugins: [], enabledPlugins: [], pluginConfigReady: false })
  })
  it('切账号立即清空旧社区入口；旧请求迟到不能覆盖新账号刷新', async () => {
    const state = useAuthStore.getState()
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    state.applyConfig({ registration_enabled: false, mcp_enabled: false, community_plugins: [community] })
    const old = deferred<Response>()
    const next = deferred<Response>()
    const fetcher = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(response(actor({ id: 2 }))).mockReturnValueOnce(next.promise)
    vi.stubGlobal('fetch', fetcher)
    const pending = state.refreshConfig()
    await state.login({ username: '新账号', password: 'password' })
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 2 }, communityPlugins: [], pluginConfigReady: false, registrationEnabled: false, mcpEnabled: false })
    old.resolve(new Response(JSON.stringify({ registration_enabled: true, community_plugins: [community] })))
    await pending
    expect(useAuthStore.getState().communityPlugins).toEqual([])
    next.resolve(new Response(JSON.stringify({ registration_enabled: true, community_plugins: [{ ...community, version: '2.0.0' }] })))
    await state.refreshConfig()
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 2 }, communityPlugins: [{ ...community, version: '2.0.0' }], pluginConfigReady: true })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/v1/auth/config', '/api/v1/auth/login', '/api/v1/auth/config'])
  })
  it('init刷新身份期间不展示旧账号的社区入口', async () => {
    const state = useAuthStore.getState()
    useAuthStore.setState({ status: 'authenticated', user: actor() })
    state.applyConfig({ registration_enabled: true, community_plugins: [community] })
    const me = deferred<Response>()
    const config = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(me.promise).mockReturnValueOnce(config.promise))
    const pending = state.init()
    expect(useAuthStore.getState()).toMatchObject({ communityPlugins: [], pluginConfigReady: false })
    me.resolve(response(actor({ id: 2 })))
    config.resolve(new Response('{"registration_enabled":true,"community_plugins":[]}'))
    await pending
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 2 }, communityPlugins: [], pluginConfigReady: true })
  })
})

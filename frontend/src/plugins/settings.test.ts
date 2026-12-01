import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateRequestGeneration } from '../api/client'
import { fetchPluginSettings, invalidatePluginSettingsCache, usePluginSettings } from './settings'

const hooks = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  cleanups: [] as (() => void)[],
  notified: vi.fn(),
  memo: null as { deps: readonly unknown[]; value: unknown } | null,
  auth: { status: 'authenticated', user: { id: 1 } } as { status: string; user: { id: number } | null },
  authListeners: new Set<(state: { status: string; user: { id: number } | null }, previous: { status: string; user: { id: number } | null }) => void>(),
}))

vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useCallback: <T>(callback: T) => callback,
  useMemo: <T>(compute: () => T, deps: readonly unknown[]) => {
    if (!hooks.memo || deps.length !== hooks.memo.deps.length || deps.some((value, index) => !Object.is(value, hooks.memo!.deps[index]))) {
      hooks.memo = { deps, value: compute() }
    }
    return hooks.memo.value as T
  },
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) },
  useSyncExternalStore: (subscribe: (notify: () => void) => () => void, snapshot: () => unknown) => {
    hooks.cleanups.push(subscribe(hooks.notified))
    return snapshot()
  },
}))
vi.mock('../stores/auth', () => ({
  useAuthStore: Object.assign(
    (selector: (state: typeof hooks.auth) => unknown) => selector(hooks.auth),
    { getState: () => hooks.auth, subscribe: (listener: (state: typeof hooks.auth, previous: typeof hooks.auth) => void) => {
      hooks.authListeners.add(listener)
      return () => hooks.authListeners.delete(listener)
    } },
  ),
}))

const defaults = { count: 10, enabled: true, title: '默认', mode: 'plain' }
const result = (values: Record<string, unknown>, pluginId = 'sample') => new Response(JSON.stringify({ plugin_id: pluginId, revision: 2, values }))
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
function SettingsHarness() {
  return usePluginSettings('sample', defaults)
}
function renderHook() {
  const value = SettingsHarness()
  for (const effect of hooks.effects.splice(0)) {
    const cleanup = effect()
    if (cleanup) hooks.cleanups.push(cleanup)
  }
  return value
}

beforeEach(() => {
  hooks.auth = { status: 'authenticated', user: { id: 1 } }
  hooks.notified.mockClear()
  hooks.memo = null
})
afterEach(() => {
  for (const cleanup of hooks.cleanups.splice(0)) cleanup()
  hooks.effects = []
  invalidatePluginSettingsCache()
  vi.unstubAllGlobals()
})

describe('运行时插件设置', () => {
  it('合并公开值与默认值、保留同类型字段，缓存结果并编码插件标识', async () => {
    const fetch = vi.fn().mockResolvedValue(result({ count: 25, enabled: false, title: '新标题', mode: 'advanced', extra: '忽略' }, 'a/b'))
    vi.stubGlobal('fetch', fetch)
    expect(await fetchPluginSettings('a/b', defaults)).toEqual({ count: 25, enabled: false, title: '新标题', mode: 'advanced' })
    expect(fetch).toHaveBeenCalledWith('/api/v1/plugins/a%2Fb/settings', expect.objectContaining({ credentials: 'include', method: 'GET' }))
    expect(await fetchPluginSettings('a/b', defaults)).toEqual({ count: 25, enabled: false, title: '新标题', mode: 'advanced' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('缺失、类型错误与非整数值使用默认值，并合并同插件并发请求', async () => {
    const pending = deferred<Response>()
    const fetch = vi.fn().mockReturnValue(pending.promise)
    vi.stubGlobal('fetch', fetch)
    const first = fetchPluginSettings('sample', defaults)
    const second = fetchPluginSettings('sample', { ...defaults, title: '另一默认' })
    pending.resolve(result({ count: 1.5, enabled: 'true', title: 9, mode: 'advanced' }))
    expect(await first).toEqual({ ...defaults, mode: 'advanced' })
    expect(await second).toEqual({ ...defaults, title: '另一默认', mode: 'advanced' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('失效会中止旧请求，迟到响应不能覆盖新读取', async () => {
    const old = deferred<Response>()
    const fetch = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(result({ count: 30 }))
    vi.stubGlobal('fetch', fetch)
    const first = fetchPluginSettings('sample', defaults)
    const signal = fetch.mock.calls[0][1].signal as AbortSignal
    invalidatePluginSettingsCache('sample')
    expect(signal.aborted).toBe(true)
    expect(await fetchPluginSettings('sample', defaults)).toEqual({ ...defaults, count: 30 })
    old.resolve(result({ count: 99 }))
    expect(await first).toEqual(defaults)
    expect(await fetchPluginSettings('sample', defaults)).toEqual({ ...defaults, count: 30 })
  })

  it('会话代次切换自动清理缓存、旧响应回退且新会话重新读取', async () => {
    const old = deferred<Response>()
    const fetch = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(result({ count: 3 }))
    vi.stubGlobal('fetch', fetch)
    const first = fetchPluginSettings('sample', defaults)
    invalidateRequestGeneration()
    expect(await fetchPluginSettings('sample', defaults)).toEqual({ ...defaults, count: 3 })
    old.resolve(result({ count: 88 }))
    expect(await first).toEqual(defaults)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('可只清一个插件或清除全部插件缓存', async () => {
    const fetch = vi.fn(async (url: string) => result({ count: 17 }, url.includes('/other/') ? 'other' : 'sample'))
    vi.stubGlobal('fetch', fetch)
    await fetchPluginSettings('sample', defaults)
    await fetchPluginSettings('other', defaults)
    invalidatePluginSettingsCache('sample')
    await fetchPluginSettings('other', defaults)
    await fetchPluginSettings('sample', defaults)
    expect(fetch).toHaveBeenCalledTimes(3)
    invalidatePluginSettingsCache()
    await fetchPluginSettings('sample', defaults)
    await fetchPluginSettings('other', defaults)
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('失败安全回退，显式刷新可恢复；取消与失效调用者不会接收结果', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(result({ count: 18 }))
    vi.stubGlobal('fetch', fetch)
    expect(await fetchPluginSettings('sample', defaults)).toEqual(defaults)
    expect(await fetchPluginSettings('sample', defaults, { force: true })).toEqual({ ...defaults, count: 18 })
    const controller = new AbortController()
    controller.abort()
    expect(await fetchPluginSettings('sample', defaults, { signal: controller.signal })).toEqual(defaults)
    expect(await fetchPluginSettings('sample', defaults, { isCurrent: () => false })).toEqual(defaults)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('hook 立即给出默认值，加载和主动失效均通知已挂载页面', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(result({ count: 16 })).mockResolvedValueOnce(result({ count: 19 }))
    vi.stubGlobal('fetch', fetch)
    const initial = renderHook()
    expect(initial).toEqual(defaults)
    expect(renderHook()).toBe(initial)
    await vi.waitFor(() => expect(hooks.notified).toHaveBeenCalled())
    const loaded = renderHook()
    expect(loaded.count).toBe(16)
    expect(renderHook()).toBe(loaded)
    invalidatePluginSettingsCache('sample')
    expect(renderHook()).toEqual(defaults)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(renderHook().count).toBe(19))
  })

  it('切回前台静默刷新，隐藏时不拉取，失败后回退默认值', async () => {
    const visibility = new EventTarget()
    Object.assign(visibility, { visibilityState: 'hidden' })
    vi.stubGlobal('document', visibility)
    const fetch = vi.fn().mockResolvedValueOnce(result({ count: 16 })).mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetch)
    renderHook()
    await vi.waitFor(() => expect(renderHook().count).toBe(16))
    visibility.dispatchEvent(new Event('visibilitychange'))
    expect(fetch).toHaveBeenCalledOnce()
    Object.assign(visibility, { visibilityState: 'visible' })
    visibility.dispatchEvent(new Event('visibilitychange'))
    expect(renderHook().count).toBe(16)
    await vi.waitFor(() => expect(renderHook()).toEqual(defaults))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('身份变化清理旧数据，退出后 hook 不继续发请求', async () => {
    const fetch = vi.fn().mockResolvedValue(result({ count: 12 }))
    vi.stubGlobal('fetch', fetch)
    renderHook()
    await vi.waitFor(() => expect(renderHook().count).toBe(12))
    const previous = hooks.auth
    hooks.auth = { status: 'anonymous', user: null }
    for (const listener of hooks.authListeners) listener(hooks.auth, previous)
    expect(renderHook()).toEqual(defaults)
    expect(fetch).toHaveBeenCalledOnce()
  })
})

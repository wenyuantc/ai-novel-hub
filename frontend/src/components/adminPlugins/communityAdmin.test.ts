import { afterEach, describe, expect, it, vi } from 'vitest'
import { communityPluginsApi } from '../../api/communityPlugins'
import { ApiError, invalidateRequestGeneration, setPermissionDeniedHandler, setUnauthorizedHandler } from '../../api/client'
import type { CommunityPlugin, CommunitySource, User } from '../../api/types'
import { useAuthStore } from '../../stores/auth'
import { CommunityAdminController, type CommunityAdminOptions } from './communityAdminController'
import { filterMarketEntries, marketEntries, marketStatus, normalizeGithubRepo, tokenPatch } from './communityAdminUtils'
import { watchCommunityAdminAuthorization } from './useCommunityAdmin'

const plugin: CommunityPlugin = {
  id: 'rhythm_analyzer', name: '章节节奏分析', description: '分析章节节奏', version: '1.0.0', author: '社区作者',
  homepage: 'https://github.com/community/rhythm', source_id: 7, github_repo: 'community/rhythm', github_ref: 'v1.0.0',
  resolved_sha: null, package_sha256: 'a'.repeat(64), enabled: true, revision: 3, has_token: true, has_settings: true,
  permissions: ['chapters:read', 'kv:write'], csp_connect_src: ['https://api.example.com'], manifest_json: {},
  installed_at: '2026-12-01T08:00:00Z', updated_at: '2026-12-01T10:00:00Z',
}
const source: CommunitySource = {
  id: 7, name: '官方社区目录', repo: 'community/market', branch: 'main', index_path: 'registry.json', enabled: true,
  has_token: true, cached_index: [{ id: plugin.id, name: plugin.name, description: plugin.description,
    author: plugin.author, version: '1.1.0', repo: plugin.github_repo, ref: 'v1.1.0', permissions: plugin.permissions, tags: ['分析', '统计'] }],
  last_synced_at: '2026-12-01T10:00:00Z', last_error: null, revision: 4, created_at: '2026-12-01T08:00:00Z', updated_at: '2026-12-01T10:00:00Z',
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
async function setup(options: Partial<CommunityAdminOptions> = {}) {
  const list = vi.spyOn(communityPluginsApi, 'listInstalled').mockResolvedValue({ items: [plugin] })
  const sources = vi.spyOn(communityPluginsApi, 'listSources').mockResolvedValue({ items: [source] })
  const install = vi.spyOn(communityPluginsApi, 'install').mockResolvedValue(plugin)
  const update = vi.spyOn(communityPluginsApi, 'update').mockResolvedValue(plugin)
  const enable = vi.spyOn(communityPluginsApi, 'setEnabled').mockResolvedValue(plugin)
  const uninstall = vi.spyOn(communityPluginsApi, 'uninstall').mockResolvedValue(undefined)
  const create = vi.spyOn(communityPluginsApi, 'createSource').mockResolvedValue(source)
  const edit = vi.spyOn(communityPluginsApi, 'updateSource').mockResolvedValue(source)
  const sync = vi.spyOn(communityPluginsApi, 'syncSource').mockResolvedValue(source)
  const remove = vi.spyOn(communityPluginsApi, 'deleteSource').mockResolvedValue(undefined)
  const refreshConfig = vi.fn(async () => undefined)
  const controller = new CommunityAdminController({ includeSources: true, canRead: () => true, canWrite: () => true, refreshConfig, ...options })
  controller.activate()
  await controller.refresh()
  return { controller, list, sources, install, update, enable, uninstall, create, edit, sync, remove, refreshConfig }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); setUnauthorizedHandler(null); setPermissionDeniedHandler(null) })

describe('社区插件管理请求与权限', () => {
  it('只读管理员保留列表读取，拒绝全部插件和源写操作', async () => {
    const { controller, install, update, enable, uninstall, create, edit, sync, remove } = await setup({ canWrite: () => false })
    expect(controller.getSnapshot()).toMatchObject({ loaded: true, installed: [plugin], sources: [source] })
    await controller.install({ github_repo: plugin.github_repo })
    await controller.update(plugin.id, { revision: 3 })
    await controller.setEnabled(plugin, false)
    await controller.uninstall(plugin)
    await controller.createSource({ name: source.name, repo: source.repo })
    await controller.updateSource(source.id, { revision: 4, enabled: false })
    await controller.syncSource(source)
    await controller.deleteSource(source)
    for (const write of [install, update, enable, uninstall, create, edit, sync, remove]) expect(write).not.toHaveBeenCalled()
  })
  it('GitHub 直装精确传递 Ref、Token 和立即启用，成功后刷新列表及公开配置', async () => {
    const { controller, install, list, refreshConfig } = await setup()
    const body = { github_repo: 'community/rhythm', github_ref: 'v1.1.0', token: 'new-token', enable_after_install: true }
    expect(await controller.install(body)).toBe(true)
    expect(install).toHaveBeenCalledWith(body, expect.any(AbortSignal))
    expect(list).toHaveBeenCalledTimes(2)
    expect(refreshConfig).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().notice).toContain('操作成功')
  })
  it('安装和更新成功后重读；默认更新省略 Ref，指定版本和 Token 三态原样提交', async () => {
    const { controller, install, update, refreshConfig } = await setup()
    await controller.install({ source_id: source.id, entry_id: plugin.id, enable_after_install: false })
    expect(install).toHaveBeenCalledWith({ source_id: 7, entry_id: plugin.id, enable_after_install: false }, expect.any(AbortSignal))
    await controller.update(plugin.id, { revision: 3, ...tokenPatch('keep', 'ignored') })
    await controller.update(plugin.id, { revision: 3, github_ref: 'v2.0.0', ...tokenPatch('replace', 'replacement') })
    await controller.update(plugin.id, { revision: 3, ...tokenPatch('clear', 'ignored') })
    expect(update.mock.calls.map((call) => call[1])).toEqual([
      { revision: 3 }, { revision: 3, github_ref: 'v2.0.0', token: 'replacement' }, { revision: 3, token: '' },
    ])
    expect(refreshConfig).toHaveBeenCalledTimes(4)
  })
  it('启停携带当前修订号，卸载默认保留数据，仅明确勾选时清除', async () => {
    const { controller, enable, uninstall, refreshConfig } = await setup()
    await controller.setEnabled(plugin, false)
    await controller.setEnabled({ ...plugin, enabled: false, revision: 4 }, true)
    expect(enable.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [plugin.id, { revision: 3, enabled: false }], [plugin.id, { revision: 4, enabled: true }],
    ])
    await controller.uninstall(plugin)
    await controller.uninstall(plugin, true)
    expect(uninstall).toHaveBeenNthCalledWith(1, plugin.id, 3, false, expect.any(AbortSignal))
    expect(uninstall).toHaveBeenNthCalledWith(2, plugin.id, 3, true, expect.any(AbortSignal))
    expect(refreshConfig).toHaveBeenCalledTimes(4)
  })
  it('源新增、编辑 Token 保持/替换/清空、同步和删除均刷新目录并精确传 revision', async () => {
    const { controller, create, edit, sync, remove, sources, refreshConfig } = await setup()
    await controller.createSource({ name: '新源', repo: 'owner/catalog', branch: 'stable', index_path: 'plugins/index.json', enabled: true, token: 'private-token' })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: '新源', token: 'private-token', index_path: 'plugins/index.json' }), expect.any(AbortSignal))
    for (const action of ['keep', 'replace', 'clear'] as const)
      await controller.updateSource(source.id, { revision: source.revision, branch: 'stable', ...tokenPatch(action, 'replacement') })
    expect(edit.mock.calls.map((call) => call[1])).toEqual([
      { revision: 4, branch: 'stable' }, { revision: 4, branch: 'stable', token: 'replacement' }, { revision: 4, branch: 'stable', token: '' },
    ])
    await controller.syncSource(source)
    await controller.deleteSource(source)
    expect(sync).toHaveBeenCalledWith(7, { revision: 4 }, expect.any(AbortSignal))
    expect(remove).toHaveBeenCalledWith(7, 4, expect.any(AbortSignal))
    expect(sources).toHaveBeenCalledTimes(7)
    expect(refreshConfig).not.toHaveBeenCalled()
  })
  it('409 stale_revision 提示并重读新版本，绝不重发旧修改或刷新公开配置', async () => {
    const { controller, enable, list, refreshConfig } = await setup()
    enable.mockRejectedValueOnce(new ApiError(409, '配置已变化', { code: 'stale_revision' }))
    list.mockResolvedValueOnce({ items: [{ ...plugin, enabled: false, revision: 9 }] })
    expect(await controller.setEnabled(plugin, false)).toBe(false)
    expect(controller.getSnapshot()).toMatchObject({ notice: expect.stringContaining('stale_revision'), installed: [expect.objectContaining({ revision: 9, enabled: false })] })
    expect(enable).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledTimes(2)
    expect(refreshConfig).not.toHaveBeenCalled()
  })
  it('源同步冲突重新读取 last_error 和修订号', async () => {
    const { controller, sources, sync } = await setup()
    sync.mockRejectedValueOnce(new ApiError(409, '冲突', { code: 'stale_revision' }))
    sources.mockResolvedValueOnce({ items: [{ ...source, revision: 6, last_error: '同步失败' }] })
    await controller.syncSource(source)
    expect(controller.getSnapshot().sources[0]).toMatchObject({ revision: 6, last_error: '同步失败' })
    expect(sync).toHaveBeenCalledOnce()
  })
  it('同步失败也会提交失败原因和修订号，确定失败后立即重读', async () => {
    const { controller, sources, sync } = await setup()
    sync.mockRejectedValueOnce(new ApiError(400, 'GitHub 源同步失败'))
    sources.mockResolvedValueOnce({ items: [{ ...source, revision: 5, last_error: 'GitHub 源同步失败' }] })
    expect(await controller.syncSource(source)).toBe(false)
    expect(controller.getSnapshot()).toMatchObject({ uncertain: false, notice: 'GitHub 源同步失败', sources: [expect.objectContaining({ revision: 5, last_error: 'GitHub 源同步失败' })] })
  })
  it('源地址重复等普通409保留真实冲突说明', async () => {
    const { controller, create, sources } = await setup()
    create.mockRejectedValueOnce(new ApiError(409, '相同仓库、分支与索引路径的插件源已存在'))
    await controller.createSource({ name: source.name, repo: source.repo })
    expect(controller.getSnapshot().notice).toContain('插件源已存在')
    expect(controller.getSnapshot().notice).not.toContain('stale_revision')
    expect(sources).toHaveBeenCalledTimes(2)
  })
  it('写入403立即锁定写操作，普通列表刷新不能恢复已失效的写权限', async () => {
    const { controller, enable } = await setup()
    enable.mockRejectedValueOnce(new ApiError(403, '无写权限'))
    await controller.setEnabled(plugin, false)
    await controller.refresh()
    await controller.setEnabled(plugin, false)
    expect(controller.getSnapshot().writeDenied).toBe(true)
    expect(enable).toHaveBeenCalledOnce()
  })
  it.each([401, 403])('权威读取返回%s时立即撤下旧列表并禁止写入', async (status) => {
    const { controller, list, install } = await setup()
    list.mockRejectedValueOnce(new ApiError(status, '无查看权限'))
    await controller.refresh()
    expect(controller.getSnapshot()).toMatchObject({ installed: [], sources: [], loaded: false, writeDenied: true, error: '无查看权限' })
    await controller.install({ github_repo: plugin.github_repo })
    expect(install).not.toHaveBeenCalled()
  })
  it('网络不确定暂停全部写入，刷新成功核实前不允许重试', async () => {
    const { controller, install, list } = await setup()
    install.mockRejectedValueOnce(new ApiError(0, '网络中断'))
    await controller.install({ github_repo: plugin.github_repo })
    expect(controller.getSnapshot()).toMatchObject({ uncertain: true, error: expect.stringContaining('尚不能确认') })
    await controller.install({ github_repo: plugin.github_repo })
    expect(install).toHaveBeenCalledOnce()
    list.mockRejectedValueOnce(new Error('读取失败'))
    await controller.refresh()
    expect(controller.getSnapshot().uncertain).toBe(true)
    await controller.refresh()
    expect(controller.getSnapshot().uncertain).toBe(false)
    expect(await controller.install({ github_repo: plugin.github_repo })).toBe(true)
  })
  it('同步防重入：重复点击写操作或刷新不会并发提交', async () => {
    const { controller, install, list } = await setup()
    const pending = deferred<CommunityPlugin>()
    install.mockReturnValueOnce(pending.promise)
    const first = controller.install({ github_repo: plugin.github_repo })
    expect(await controller.install({ github_repo: plugin.github_repo })).toBe(false)
    await controller.refresh()
    expect(list).toHaveBeenCalledOnce()
    pending.resolve(plugin)
    await first
    expect(install).toHaveBeenCalledOnce()
  })
  it('离页后丢弃迟到写结果并停止配置刷新', async () => {
    const { controller, install, list, refreshConfig } = await setup()
    const pending = deferred<CommunityPlugin>()
    install.mockReturnValueOnce(pending.promise)
    const result = controller.install({ github_repo: plugin.github_repo })
    const signal = install.mock.calls[0][1]
    controller.deactivate()
    expect(signal?.aborted).toBe(true)
    pending.resolve(plugin)
    expect(await result).toBe(false)
    expect(controller.getSnapshot()).toMatchObject({ installed: [], sources: [], loaded: false, notice: null })
    expect(list).toHaveBeenCalledOnce()
    expect(refreshConfig).not.toHaveBeenCalled()
  })
  it.each(['切换账号', '同账号撤权', '会话代次变化'] as const)('%s 的真实监听器立即清空列表并中止在途请求', async (change) => {
    const actor: User = { id: 1, username: '管理员', created_at: '2026-12-01', is_admin: false, is_super_admin: false, roles: [], authorization_revision: 1, effective_permissions: ['plugins.read', 'plugins.update'] }
    useAuthStore.setState({ user: actor, status: 'authenticated' })
    const { controller, install, refreshConfig } = await setup()
    const dispose = watchCommunityAdminAuthorization(controller)
    const pending = deferred<CommunityPlugin>()
    install.mockReturnValueOnce(pending.promise)
    const writing = controller.install({ github_repo: plugin.github_repo })
    try {
      if (change === '切换账号') useAuthStore.setState({ user: { ...actor, id: 2 } })
      else if (change === '同账号撤权') useAuthStore.setState({ user: { ...actor, effective_permissions: ['plugins.read'], authorization_revision: 2 } })
      else invalidateRequestGeneration()
      expect(install.mock.calls[0][1]?.aborted).toBe(true)
      expect(controller.getSnapshot()).toMatchObject({ installed: [], sources: [], loaded: false, notice: null })
      pending.resolve(plugin)
      expect(await writing).toBe(false)
      expect(refreshConfig).not.toHaveBeenCalled()
    } finally { dispose() }
  })
  it('会话代次和授权 ticket 独立阻止迟到副作用，即使网络未响应中止', async () => {
    let generation = 1, ticketCurrent = true
    const { controller, install, refreshConfig } = await setup({ generation: () => generation, beginWrite: () => () => ticketCurrent })
    const pending = deferred<CommunityPlugin>()
    install.mockReturnValueOnce(pending.promise)
    const result = controller.install({ github_repo: plugin.github_repo })
    generation += 1
    ticketCurrent = false
    pending.resolve(plugin)
    expect(await result).toBe(false)
    expect(refreshConfig).not.toHaveBeenCalled()
    expect(controller.getSnapshot().notice).toBeNull()
  })
  it('离页、重挂和旧读取并发时，旧读取不得覆盖新列表', async () => {
    const { controller, list } = await setup()
    const pending = deferred<{ items: CommunityPlugin[] }>()
    list.mockReturnValueOnce(pending.promise)
    const old = controller.refresh()
    const signal = list.mock.calls[1][0]
    controller.deactivate()
    controller.activate()
    list.mockResolvedValueOnce({ items: [{ ...plugin, version: '2.0.0' }] })
    await controller.refresh()
    pending.resolve({ items: [{ ...plugin, version: 'old' }] })
    await old
    expect(signal?.aborted).toBe(true)
    expect(controller.getSnapshot().installed[0].version).toBe('2.0.0')
  })
  it('真实 API 的迟到401/403在离页后不能触发全局登出或撤权刷新', async () => {
    const unauthorized = vi.fn(), denied = vi.fn()
    setUnauthorizedHandler(unauthorized)
    setPermissionDeniedHandler(denied)
    for (const status of [401, 403]) {
      const pending = deferred<Response>()
      vi.stubGlobal('fetch', vi.fn(() => pending.promise))
      const controller = new CommunityAdminController({ canRead: () => true, canWrite: () => true })
      controller.activate()
      const reading = controller.refresh()
      controller.deactivate()
      pending.resolve(new Response(JSON.stringify({ detail: '旧会话失败', code: 'permission_denied' }), { status, headers: { 'Content-Type': 'application/json' } }))
      await reading
      expect(controller.getSnapshot().installed).toEqual([])
    }
    expect(unauthorized).not.toHaveBeenCalled()
    expect(denied).not.toHaveBeenCalled()
    invalidateRequestGeneration()
  })
})

describe('GitHub 源目录与更新检测', () => {
  it('只聚合启用源，忽略畸形条目，支持关键词和标签组合筛选', () => {
    const entries = marketEntries([source, { ...source, id: 8, enabled: false }, { ...source, id: 9, cached_index: [{ id: 1 }, { id: 'bad', name: '错误', version: '1', repo: 'https://evil.example/repo', permissions: [], tags: [] }] }])
    expect(entries).toHaveLength(1)
    expect(filterMarketEntries(entries, '社区作者', ['分析'])).toEqual(entries)
    expect(filterMarketEntries(entries, 'COMMUNITY/RHYTHM', ['分析', '统计'])).toEqual(entries)
    expect(filterMarketEntries(entries, '无关', [])).toEqual([])
    expect(filterMarketEntries(entries, '', ['写作'])).toEqual([])
    expect(filterMarketEntries(entries, '官方社区目录', [])).toEqual(entries)
  })
  it('区分未安装、当前版本、新版和已安装更高版本，避免按字符串比较数字版本', () => {
    const [entry] = marketEntries([source])
    expect(marketStatus(entry)).toBe('missing')
    expect(marketStatus(entry, { ...plugin, version: entry.version })).toBe('current')
    expect(marketStatus({ ...entry, version: '1.10.0' }, { ...plugin, version: '1.9.0' })).toBe('update')
    expect(marketStatus({ ...entry, version: '1.0.0' }, { ...plugin, version: '2.0.0' })).toBe('newer')
    expect(marketStatus({ ...entry, version: '1.0.0' }, { ...plugin, version: '1.0.0-beta.2' })).toBe('update')
    expect(marketStatus({ ...entry, version: '1.0.0-beta.2' }, { ...plugin, version: '1.0.0-beta.11' })).toBe('newer')
    expect(marketStatus({ ...entry, version: 'stable' }, { ...plugin, version: 'release-2026' })).toBe('different')
  })
  it('仅接受 GitHub 仓库形式且 Token 三态不回显保持值', () => {
    expect(normalizeGithubRepo(' https://github.com/owner/repo.git/ ')).toBe('owner/repo')
    expect(normalizeGithubRepo('owner/repo')).toBe('owner/repo')
    for (const repo of ['https://evil.example/owner/repo', 'https://github.com/owner/repo/tree/main', 'owner/repo?token=secret', '../repo', 'owner/..']) expect(normalizeGithubRepo(repo)).toBeNull()
    expect(tokenPatch('keep', 'old-secret')).toEqual({})
    expect(tokenPatch('replace', ' new-secret ')).toEqual({ token: 'new-secret' })
    expect(tokenPatch('clear', 'old-secret')).toEqual({ token: '' })
  })
})

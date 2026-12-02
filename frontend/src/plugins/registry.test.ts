import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../stores/auth'
import type { CommunityPluginPublic } from '../api/types'
import { navigationItem, studioNavigation } from '../components/StudioNavigation'
import { communityPluginIcon, pluginRoutes, withPluginNav } from './registry'
import type { FeaturePlugin } from './types'

vi.mock('../stores/auth', async (original) => {
  const actual = await original<typeof import('../stores/auth')>()
  const hook = (selector: (state: ReturnType<typeof actual.useAuthStore.getState>) => unknown) => selector(actual.useAuthStore.getState())
  return { useAuthStore: Object.assign(hook, actual.useAuthStore) }
})
const load = vi.fn(async () => ({ default: () => '作者页面' }))
const sample: FeaturePlugin = {
  id: 'sample',
  project: [{ path: 'sample/editor', load, nav: { group: '作品', label: '编辑', icon: null } }],
  global: [{ path: 'sample', load, nav: { group: '工作', label: '工作台', icon: null } }],
}
const community: CommunityPluginPublic = {
  id: 'community_sample', name: '社区示例', description: '作用域测试', version: '1.0.0', permissions: ['chapters:read'], has_settings: false,
  pages: {
    global: [{ path: 'community_sample/dashboard', entry: 'index.html', nav: { group: '工作', label: '社区工作台', icon: 'chart' } }],
    project: [
      { path: 'community_sample/editor', entry: 'editor.html', nav: { group: '作品', label: '社区编辑', icon: 'edit' } },
      { path: 'community_sample/hidden', entry: 'index.html', nav: null },
    ],
  },
}
describe('插件入口', () => {
  it('按作用域合并已启用的导航，保留原分组', () => {
    const groups = [{ title: '作品', items: [] }]
    expect(withPluginNav(groups, [sample], [], 42)).toEqual(groups)
    expect(withPluginNav(groups, [sample], ['sample'], 42)[0].items[0].to).toBe('/projects/42/features/sample/editor')
    expect(withPluginNav([], [sample], ['sample'], null)[0].items[0].to).toBe('/features/sample')
    expect(groups[0].items).toEqual([])
    expect(pluginRoutes([], 'project')).toEqual([])
  })
  it('重复或非法标识在登记阶段报错，即使没有提供同一作用域的页面', () => {
    expect(() => pluginRoutes([sample, { id: sample.id }], 'global')).toThrow(/重复.*sample/)
    expect(() => pluginRoutes([{ id: '../sample' }], 'project')).toThrow(/无效/)
    expect(() => pluginRoutes([{ id: 'sample', global: [{ path: 'sample/../settings', load }] }], 'global')).toThrow(/路径无效/)
  })
  it('插件标识与核心路径同名时仍使用独立地址', () => {
    expect(pluginRoutes([{ id: 'projects', global: [{ path: 'projects', load }] }], 'global')[0].path).toBe('features/projects')
    expect(pluginRoutes([{ id: 'overview', project: [{ path: 'overview', load }] }], 'project')[0].path).toBe('features/overview')
  })
  it('配置加载中与停用时，直接访问不下载页面', () => {
    const [route] = pluginRoutes([sample], 'project')
    useAuthStore.setState({ pluginConfigReady: false, enabledPlugins: [] })
    expect(renderToStaticMarkup(route.element)).toContain('正在读取功能插件状态')
    useAuthStore.setState({ pluginConfigReady: true })
    expect(renderToStaticMarkup(route.element)).toContain('功能插件未启用')
    expect(load).not.toHaveBeenCalled()
    useAuthStore.setState({ enabledPlugins: ['sample'] })
    renderToStaticMarkup(route.element)
    expect(load).toHaveBeenCalledOnce()
  })
  it('全局社区导航和内置插件合并，使用ext前缀并保留分组与输入', () => {
    const groups = [{ title: '工作', items: [{ to: '/core', label: '核心入口', icon: null }] }]
    const navigation = withPluginNav(groups, [sample], ['sample'], null, [community])
    expect(navigation).toHaveLength(1)
    expect(navigation[0].items.map(({ to }) => to)).toEqual(['/core', '/features/sample', '/features/ext/community_sample/dashboard'])
    expect(navigation[0].items[2].label).toBe('社区工作台')
    expect(groups[0].items).toEqual([{ to: '/core', label: '核心入口', icon: null }])
  })
  it('作品内社区导航只合并作品页，省略无nav页面且不依赖内置enabled列表', () => {
    const navigation = withPluginNav([], [sample], [], 42, [community])
    expect(navigation.map(({ title }) => title)).toEqual(['作品'])
    expect(navigation[0].items.map(({ to }) => to)).toEqual(['/projects/42/features/ext/community_sample/editor'])
    expect(withPluginNav([], [sample], [], 42, [])).toEqual([])
  })
  it('桌面与移动共用studioNavigation接收社区列表，深层页面能保持正确导航', () => {
    const global = studioNavigation(null, false, true, true, [], [community])
    expect(navigationItem(global, '/features/ext/community_sample/dashboard/detail')?.label).toBe('社区工作台')
    expect(global.flatMap(({ items }) => items).some(({ to }) => to === '/mcp-plugins')).toBe(false)
    const project = studioNavigation(7, false, false, false, [], [community])
    expect(navigationItem(project, '/projects/7/features/ext/community_sample/editor')?.label).toBe('社区编辑')
    expect(studioNavigation(7, false, false, false, []).flatMap(({ items }) => items).some(({ to }) => to.includes('/features/ext/'))).toBe(false)
  })
  it('插件父子页面同时展示导航时，深层路由匹配最长的页面路径', () => {
    const plugin: CommunityPluginPublic = {
      ...community,
      pages: {
        global: [
          { path: community.id, entry: 'index.html', nav: { group: '社区扩展', label: '插件首页', icon: 'appstore' } },
          ...community.pages.global,
        ],
        project: [
          { path: community.id, entry: 'index.html', nav: { group: '社区扩展', label: '作品插件首页', icon: 'appstore' } },
          ...community.pages.project,
        ],
      },
    }
    const global = studioNavigation(null, true, true, true, [], [plugin])
    expect(navigationItem(global, `/features/ext/${community.id}/dashboard/detail`)?.label).toBe('社区工作台')
    expect(navigationItem(global, `/features/ext/${community.id}`)?.label).toBe('插件首页')
    const project = studioNavigation(42, true, true, true, [], [plugin])
    expect(navigationItem(project, `/projects/42/features/ext/${community.id}/editor/detail`)?.label).toBe('社区编辑')
  })
  it('图标白名单全部映射为AntD图标，未知图标安全回退', () => {
    const icons = ['appstore', 'chart', 'book', 'bulb', 'tool', 'edit', 'cluster', 'compass', 'file', 'robot']
    for (const icon of icons) expect(renderToStaticMarkup(communityPluginIcon(icon))).toContain('anticon')
    expect(communityPluginIcon('unknown')).toBe(communityPluginIcon('appstore'))
    expect(communityPluginIcon('__proto__')).toBe(communityPluginIcon('appstore'))
  })
})

import {
  ApartmentOutlined, ApiOutlined, AreaChartOutlined, BgColorsOutlined, BlockOutlined, BookOutlined, BulbOutlined, CalendarOutlined, ClusterOutlined,
  DashboardOutlined, DatabaseOutlined, FileTextOutlined, GlobalOutlined, HistoryOutlined, LineChartOutlined,
  ImportOutlined, KeyOutlined, OrderedListOutlined, RocketOutlined, SafetyCertificateOutlined, SearchOutlined, SettingOutlined, ShopOutlined, TeamOutlined, TrophyOutlined,
} from '@ant-design/icons'
import { PLUGINS, withPluginNav } from '../plugins/registry'
import type { ReactNode } from 'react'
import type { CommunityPluginPublic } from '../api/types'

interface NavItem { to: string; label: string; icon: ReactNode }
export interface NavGroup { title: string; items: NavItem[] }

const GLOBAL_GROUPS: NavGroup[] = [
  { title: '创作空间', items: [
    { to: '/projects', label: '我的作品', icon: <BookOutlined /> },
    { to: '/series', label: '作品系列', icon: <ApartmentOutlined /> },
    { to: '/inspiration', label: '灵感立项', icon: <BulbOutlined /> },
    { to: '/book-import', label: '拆书导入', icon: <ImportOutlined /> },
  ] },
  { title: '创作资源', items: [
    { to: '/novel-templates', label: '小说模板', icon: <BookOutlined /> },
    { to: '/settings/ai', label: '模型配置', icon: <SettingOutlined /> },
    { to: '/settings/ai-usage', label: 'AI 用量与费用', icon: <LineChartOutlined aria-hidden /> },
    { to: '/settings/publication-terms', label: '个人发布词表', icon: <SafetyCertificateOutlined /> },
    { to: '/settings/api-keys', label: 'API 密钥', icon: <KeyOutlined /> },
    { to: '/prompt-templates', label: '提示词模板', icon: <FileTextOutlined /> },
    { to: '/prompt-components', label: '提示词组件', icon: <BlockOutlined /> },
    { to: '/styles', label: '写作风格', icon: <BgColorsOutlined /> },
    { to: '/workshop', label: '提示词工坊', icon: <ShopOutlined /> },
    { to: '/skills', label: '写作技能', icon: <BulbOutlined /> },
    { to: '/mcp-plugins', label: 'MCP 插件', icon: <ApiOutlined /> },
  ] },
]

const PROJECT_GROUPS = [
  { title: '作品', items: [
    { key: 'overview', label: '作品概览', icon: <DashboardOutlined /> },
    { key: 'wizard', label: '创作向导', icon: <RocketOutlined /> },
    { key: 'ai-usage', label: 'AI 用量与费用', icon: <LineChartOutlined aria-hidden /> },
  ] },
  { title: '故事档案', items: [
    { key: 'world', label: '世界观', icon: <GlobalOutlined /> },
    { key: 'characters', label: '角色', icon: <TeamOutlined /> },
    { key: 'organizations', label: '组织', icon: <ClusterOutlined /> },
    { key: 'relationships', label: '关系', icon: <ApartmentOutlined /> },
    { key: 'careers', label: '职业', icon: <TrophyOutlined /> },
    { key: 'setting-fields', label: '设定字段', icon: <SettingOutlined /> },
    { key: 'setting-categories', label: '设定分类', icon: <ApartmentOutlined /> },
  ] },
  { title: '写作与校验', items: [
    { key: 'outlines', label: '大纲', icon: <OrderedListOutlined /> },
    { key: 'planning', label: '规划矩阵', icon: <DashboardOutlined /> },
    { key: 'chapters', label: '章节', icon: <BookOutlined /> },
    { key: 'pacing', label: '节奏看板', icon: <AreaChartOutlined /> },
    { key: 'story-timeline', label: '故事时间线', icon: <HistoryOutlined /> },
    { key: 'serialization', label: '连载与存稿', icon: <CalendarOutlined /> },
    { key: 'foreshadows', label: '伏笔', icon: <BulbOutlined /> },
    { key: 'book-search', label: '全书搜索', icon: <SearchOutlined /> },
    { key: 'mentions', label: '提及追踪', icon: <DashboardOutlined /> },
    { key: 'consistency', label: '一致性检查', icon: <SafetyCertificateOutlined /> },
    { key: 'notes', label: '笔记', icon: <FileTextOutlined /> },
    { key: 'knowledge', label: '知识库', icon: <DatabaseOutlined /> },
    { key: 'memories', label: '剧情记忆', icon: <HistoryOutlined /> },
  ] },
]

/** 桌面与移动导航共用定义；只映射项目已经存在的路由。 */
export function studioNavigation(projectId: number | null, mcpEnabled: boolean, canUseAI = true, canViewUsage = true, enabledPlugins: readonly string[] = [], communityPlugins: readonly CommunityPluginPublic[] = []): NavGroup[] {
  const groups = projectId !== null ? PROJECT_GROUPS.map((group) => ({ title: group.title, items: group.items
    .filter(({ key }) => (canUseAI || key !== 'wizard') && (canViewUsage || (key !== 'ai-usage' && key !== 'pacing')))
    .map(({ key, ...item }) => ({ ...item, to: `/projects/${projectId}/${key}` })) }))
    : GLOBAL_GROUPS.map((group) => ({ ...group, items: group.items.filter((item) => mcpEnabled || item.to !== '/mcp-plugins') }))
  return withPluginNav(groups, PLUGINS, enabledPlugins, projectId, communityPlugins)
}

export function navigationItem(groups: NavGroup[], path: string) {
  return groups.flatMap((group) => group.items)
    .filter((item) => path === item.to || path.startsWith(`${item.to}/`))
    .sort((left, right) => right.to.length - left.to.length)[0]
}

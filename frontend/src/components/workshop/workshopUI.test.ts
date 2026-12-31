import { App, type ModalProps } from 'antd'
import { createElement, type ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { promptApi } from '../../api/prompts'
import type { PromptTemplateDetail, SkillBrief, WorkshopImportConflict, WorkshopItem } from '../../api/types'
import { WorkshopKindRail } from '../../pages/WorkshopPage'
import { buildOfficialPublishMenu } from './workshopMeta'
import SkillCard from '../skills/SkillCard'
import WorkshopContent from './WorkshopContent'
import WorkshopImportConflictModal from './WorkshopImportConflictModal'
import WorkshopItemCard from './WorkshopItemCard'
import { WorkshopItemDetail } from './WorkshopItemDrawer'

const viewer = vi.hoisted(() => ({ isAdmin: false, enabledPlugins: ['drama'] as string[] }))
const controls = vi.hoisted(() => ({ onImport: null as (() => void) | null, mounted: true }))
vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>()
  return {
    ...actual,
    Modal: (props: ModalProps) => (
      props.open
        ? createElement('section', { 'data-modal-title': typeof props.title === 'string' ? props.title : undefined },
            props.title,
            props.children,
            typeof props.footer === 'function' ? null : props.footer,
          )
        : null
    ),
  }
})
// SSR不执行effect；这里显式模拟已挂载的动作scope，保留真实点击后的API链。
vi.mock('../../hooks/useAuthorizationScope', () => ({ useAuthorizationScope: () => { let generation = 0; return { allowed: () => controls.mounted, begin: () => ++generation, current: (ticket: number) => controls.mounted && ticket === generation } } }))
vi.mock('./WorkshopItemControls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./WorkshopItemControls')>()
  return { default: (props: Parameters<typeof actual.default>[0]) => {
    controls.onImport = props.onImport
    return createElement(actual.default, props)
  } }
})
vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: { user: import('../../api/types').User; enabledPlugins: string[] }) => unknown) => select({
    user: { id: 1, username: '作者', created_at: '', is_admin: viewer.isAdmin, is_super_admin: viewer.isAdmin, effective_permissions: [], authorization_revision: 1, roles: [] },
    enabledPlugins: viewer.enabledPlugins,
  }),
}))
vi.mock('react-router-dom', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => createElement('a', { href: to }, children),
}))

const noop = () => {}
const item = (overrides: Partial<WorkshopItem> = {}): WorkshopItem => ({
  id: 1, kind: 'style', prompt_key: null, name: '雨夜风格', description: '短句叙事', category: 'suspense', tags: ['雨夜'], content: { pov: '第一人称' },
  author_name: 'alice', author_username: null, is_mine: false, is_anonymous: false, is_official: false,
  status: 'active', hidden_by: null, like_count: 3, download_count: 2, liked: false, imported: false,
  published_at: '2026-10-28T08:00:00', created_at: '2026-10-28T08:00:00', updated_at: '2026-10-28T08:00:00', ...overrides,
})
const renderDetail = (overrides: Partial<WorkshopItem> = {}) => renderToString(createElement(App, null,
  createElement(WorkshopItemDetail, { item: item(overrides), onItem: noop, onDeleted: noop, onUpdate: noop }),
)).replaceAll('<!-- -->', '')
const renderNode = (node: ReactNode) => renderToString(createElement(App, null, node)).replaceAll('<!-- -->', '')

describe('工坊详情渲染与权限', () => {
  it('上架详情可完整渲染，普通访客只有点赞与导入操作', () => {
    viewer.isAdmin = false
    const html = renderDetail()
    expect(html).toContain('雨夜风格')
    expect(html).toContain('点赞')
    expect(html).toContain('导入到我的风格库')
    expect(html).not.toContain('作者下架')
    expect(html).not.toContain('管理员下架')
    expect(html).not.toContain('提交更新')
    expect(html).not.toContain('管理分类和标签')
  })
  it('本人下架详情正确展示下架来源，管理员下架时禁用作者恢复', () => {
    viewer.isAdmin = false
    expect(renderDetail({ status: 'hidden', hidden_by: 'author', is_mine: true })).toContain('作者下架')
    const html = renderDetail({ status: 'hidden', hidden_by: 'admin', is_mine: true })
    expect(html).toContain('管理员下架')
    expect(html).toContain('请联系管理员处理')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><span>重新上架<\/span><\/button>/)
  })
  it('管理员详情提供管理入口，匿名普通详情不补真实作者', () => {
    viewer.isAdmin = true
    expect(renderDetail()).toContain('管理分类和标签')
    viewer.isAdmin = false
    const html = renderDetail({ is_anonymous: true, author_name: null })
    expect(html).toContain('作者：匿名')
    expect(html).not.toContain('alice')
  })
  it('同一详情每次导入预览都重新读取当前模板，避免继续比较导入或恢复前的快照', async () => {
    const template: PromptTemplateDetail = {
      key: 'chapter.generate', name: '章节生成', category: 'chapter', category_label: '章节', description: '',
      overridden: false, enabled: false, outdated: false, updated_at: null,
      default_system: '默认系统', default_user: '默认用户', default_fingerprint: 'fp', variables: [], locked: [], override: null, components: [],
    }
    const get = vi.spyOn(promptApi, 'get').mockResolvedValue(template)
    try {
      renderDetail({ kind: 'prompt', prompt_key: template.key, content: { system: '工坊系统', user: '工坊用户' } })
      controls.onImport?.()
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1))
      controls.onImport?.()
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2))
      expect(get).toHaveBeenNthCalledWith(1, template.key)
      expect(get).toHaveBeenNthCalledWith(2, template.key)
    } finally { get.mockRestore() }
  })
  it('短剧插件停用时禁用画布工作流导入按钮并显示警告文案', () => {
    viewer.isAdmin = false
    viewer.enabledPlugins = []
    const disabledHtml = renderDetail({
      kind: 'drama_workflow',
      name: '三镜定妆工作流',
      content: { graph: { nodes: [{ key: 'n1', type: 'text', text: '分镜', settings: {} }], edges: [], groups: [] } },
    })
    expect(disabledHtml).toContain('短剧功能插件当前未启用')
    expect(disabledHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*导入到我的画布工作流.*<\/button>/)

    viewer.enabledPlugins = ['drama']
    const enabledHtml = renderDetail({
      kind: 'drama_workflow',
      name: '三镜定妆工作流',
      content: { graph: { nodes: [{ key: 'n1', type: 'text', text: '分镜', settings: {} }], edges: [], groups: [] } },
    })
    expect(enabledHtml).not.toContain('短剧功能插件当前未启用')
    expect(enabledHtml).toContain('导入到我的画布工作流')
    expect(enabledHtml).toContain('href="/projects"')
  })
})

describe('创作工坊 6 类分类轨、卡片与官方发布菜单', () => {
  it('渲染 6 类横向分类轨，且官方发布下拉菜单按 3 组收束并在短剧停用时置灰画布工作流', () => {
    const railHtml = renderNode(createElement(WorkshopKindRail, { value: 'skill', onChange: noop }))
    for (const label of ['全部', '写作风格', '提示词模板', '写作技能', '提示词组件', '小说模板与设定卡', '画布工作流']) {
      expect(railHtml).toContain(label)
    }
    expect(railHtml).toContain('aria-selected="true"')

    const menuDisabled = buildOfficialPublishMenu(false, noop)
    const groups = menuDisabled.items as Array<{ label: string; children: Array<{ key: string; disabled?: boolean; title?: string }> }>
    expect(groups.map((g) => g.label)).toEqual(['文风与指令', '可复用构件', '结构蓝图'])
    const wfDisabled = groups[2].children.find((c) => c.key === 'drama_workflow')
    expect(wfDisabled?.disabled).toBe(true)
    expect(wfDisabled?.title).toBe('短剧插件未启用')

    const menuEnabled = buildOfficialPublishMenu(true, noop)
    const groupsEnabled = menuEnabled.items as Array<{ children: Array<{ key: string; disabled?: boolean }> }>
    expect(groupsEnabled[2].children.find((c) => c.key === 'drama_workflow')?.disabled).toBe(false)
  })

  it('卡片 Specimen 带按资产类型渲染紧凑微样本', () => {
    const cardHtml = renderNode(createElement(WorkshopItemCard, {
      item: item({
        kind: 'novel_template',
        name: '东方仙侠宗门卡包',
        content: {},
        summary: {
          include_config: false,
          counts: { characters: 0, world_settings: 6, organizations: 3, careers: 2, outlines: 0, images: 0 },
        },
      }),
      onOpen: noop,
    }))
    expect(cardHtml).toContain('纯设定卡包')
    expect(cardHtml).toContain('世界')
    expect(cardHtml).toContain('查看详情')
  })
})

describe('WorkshopContent 四类新资产结构化预览（零裸 JSON & ref 解析）', () => {
  it('skill 展示标识、触发词、输入项表、正文与折叠参考资料', () => {
    const html = renderNode(createElement(WorkshopContent, {
      kind: 'skill',
      content: {
        slug: 'rhythm-check',
        skill_category: '节奏校验',
        triggers: ['节奏', '校准'],
        body: '第一步：核查本章冲突密度。',
        inputs: [{ name: 'tone', label: '叙事基调', help: '控制松紧', kind: 'select', required: true, default: '紧凑', options: ['紧凑', '舒缓'] }],
        references: [{ title: '长篇三幕法笔记', content: '参考细则正文' }],
      },
    }))
    expect(html).toContain('rhythm-check')
    expect(html).toContain('/节奏')
    expect(html).toContain('{{ tone }}')
    expect(html).toContain('叙事基调')
    expect(html).toContain('下拉选择')
    expect(html).toContain('第一步：核查本章冲突密度。')
    expect(html).toContain('参考资料（1 篇）')
    expect(html).toContain('长篇三幕法笔记')
  })

  it('prompt_component 展示可复制引用语法与正文', () => {
    const html = renderNode(createElement(WorkshopContent, {
      kind: 'prompt_component',
      content: { slug: 'banned-words', content: '避免重复使用「然而」「于是」。' },
    }))
    expect(html).toContain('{{&gt; banned-words }}')
    expect(html).toContain('复制引用')
    expect(html).toContain('避免重复使用「然而」「于是」。')
  })

  it('novel_template 展示纯设定卡包提示、默认选中首个非空分组并将包内 ref 解析为中文名且无裸 JSON', () => {
    const html = renderNode(createElement(WorkshopContent, {
      kind: 'novel_template',
      content: {
        include_config: false,
        counts: { characters: 0, world_settings: 0, organizations: 2, careers: 1, outlines: 1, images: 0 },
        snapshot: {
          format: 'ainovel.novel-template',
          version: 1,
          config: null,
          characters: [],
          world_settings: [],
          organizations: [
            { ref: 'organization.1', name: '太玄道宗', org_type: '宗门', location: '青云山', power_level: 95, purpose: '护道', description: '正道魁首', parent_ref: null, fields: [], custom_text_fields: [] },
            { ref: 'organization.2', name: '外门剑堂', org_type: '分堂', location: '剑峰', power_level: 60, purpose: '练剑', description: '剑修聚集地', parent_ref: 'organization.1', fields: [], custom_text_fields: [] },
          ],
          careers: [
            { ref: 'career.1', name: '剑修', kind: 'main', description: '以剑入道', requirements: '', abilities: '', rules: '', stages: [{ ref: 'stage.1', name: '炼气', description: '初入剑门', position: 1 }] },
          ],
          outlines: [],
          field_definitions: [],
          categories: [],
          relationship_types: [],
          relationships: [],
          memberships: [],
          assignments: [],
        },
      },
    }))
    expect(html).toContain('纯设定卡包')
    expect(html).toContain('组织（2）')
    expect(html).toContain('太玄道宗')
    expect(html).toContain('上级组织：太玄道宗')
    expect(html).not.toContain('organization.1')
    expect(html).not.toContain('organization.2')
    expect(html).not.toContain('ainovel.novel-template')
  })

  it('drama_workflow 展示节点分布、分组清单、有向连线拓扑，过滤 ai_config_id 与原始 stage3d 对象', () => {
    const html = renderNode(createElement(WorkshopContent, {
      kind: 'drama_workflow',
      content: {
        node_count: 2,
        edge_count: 1,
        group_count: 1,
        graph: {
          groups: [{ key: 'g1', title: '定妆分镜组' }],
          nodes: [
            {
              key: 'n1',
              type: 'stage3d',
              group_key: 'g1',
              text: '雨夜走廊机位',
              settings: { title: '导演台机位', ai_config_id: 9999, stage3d: { camera: { fov: 45, matrix: [1, 0, 0, 1] } } },
            },
            {
              key: 'n2',
              type: 'video',
              group_key: 'g1',
              text: '推进特写',
              settings: { title: '成片镜头', aspect_ratio: '9:16', duration_seconds: 5, resolution: '720p', camera_control: { preset: 'forward_up' } },
            },
          ],
          edges: [{ source_key: 'n1', target_key: 'n2', role: 'first_frame' }],
        },
      },
    }))
    expect(html).toContain('定妆分镜组')
    expect(html).toContain('3D 导演台 1')
    expect(html).toContain('视频 1')
    expect(html).toContain('包含 3D 导演台机位与站位参数，导入后不含单剧角色绑定')
    expect(html).toContain('画幅 9:16')
    expect(html).toContain('5 秒')
    expect(html).toContain('推进上摇')
    expect(html).toContain('导演台机位 → 成片镜头')
    expect(html).toContain('首帧')
    expect(html).not.toContain('9999')
    expect(html).not.toContain('ai_config_id')
    expect(html).not.toContain('"fov"')
  })
})

describe('WorkshopImportConflictModal 与 SkillCard 分享入口', () => {
  it('冲突弹窗预填建议名称与 slug，novel_template 不显示 slug 输入框', () => {
    const skillConflict: WorkshopImportConflict = {
      code: 'workshop_import_conflict',
      detail: '名称与标识均冲突',
      kind: 'skill',
      conflict_name: true,
      conflict_slug: true,
      suggested_name: '长篇节奏校准（工坊 2）',
      suggested_slug: 'rhythm-check-2',
    }
    const skillHtml = renderNode(createElement(WorkshopImportConflictModal, {
      open: true, conflict: skillConflict, busy: false, onSubmit: noop, onCancel: noop,
    }))
    expect(skillHtml).toContain('发现同名或同标识资产')
    expect(skillHtml).toContain('长篇节奏校准（工坊 2）')
    expect(skillHtml).toContain('rhythm-check-2')
    expect(skillHtml).toContain('新标识 slug')
    expect(skillHtml).toContain('另存导入')
    expect(skillHtml).toContain('跳过取消')

    const tplConflict: WorkshopImportConflict = {
      code: 'workshop_import_conflict',
      detail: '名称冲突',
      kind: 'novel_template',
      conflict_name: true,
      conflict_slug: false,
      suggested_name: '东方仙侠宗门卡包（工坊 2）',
      suggested_slug: null,
    }
    const tplHtml = renderNode(createElement(WorkshopImportConflictModal, {
      open: true, conflict: tplConflict, busy: false, onSubmit: noop, onCancel: noop,
    }))
    expect(tplHtml).toContain('东方仙侠宗门卡包（工坊 2）')
    expect(tplHtml).not.toContain('新标识 slug')
  })

  it('SkillCard 仅对个人可写 Skill 显示分享按钮，全局/只读 Skill 不显示', () => {
    const baseSkill: SkillBrief = {
      id: 10, scope: 'mine', slug: 'my-skill', name: '我的写作技能', description: '说明', category: '剧情',
      triggers: ['节奏'], builtin_key: null, source_skill_id: null, editable: true, body_chars: 120,
      reference_titles: [], inputs: [], created_at: '', updated_at: '',
    }
    const mineHtml = renderNode(createElement(SkillCard, { skill: baseSkill, authorization: null, onAction: noop }))
    expect(mineHtml).toContain('分享')

    const globalHtml = renderNode(createElement(SkillCard, {
      skill: { ...baseSkill, scope: 'global', editable: true, builtin_key: 'builtin.pace' },
      authorization: null,
      onAction: noop,
    }))
    expect(globalHtml).not.toContain('分享')

    const readonlyMineHtml = renderNode(createElement(SkillCard, {
      skill: { ...baseSkill, scope: 'mine', editable: false },
      authorization: null,
      onAction: noop,
    }))
    expect(readonlyMineHtml).not.toContain('分享')
  })
})

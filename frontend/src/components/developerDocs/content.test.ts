import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DeveloperDocsPage from '../../pages/DeveloperDocsPage'
import { DOC_GROUPS, DOC_SECTIONS } from './content'
import {
  COMMUNITY_MANIFEST_FIELDS, COMMUNITY_READ_ACTIONS, COMMUNITY_RPC_METHODS, COMMUNITY_WRITE_ACTIONS,
} from './communityPluginContent'

import {
  BACKEND_MANIFEST_FIELDS,
  DRAMA_WALKTHROUGH_FILES,
  EXTENSION_POINTS,
  FRONTEND_FEATURE_PLUGIN_FIELDS,
  FRONTEND_PLUGIN_PAGE_FIELDS,
} from './pluginContent'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('开发文档目录结构与开放接口兼容性', () => {
  it('保持原有开放接口 8 个章节的 id、顺序与标题不变', () => {
    const expectedOpenApi = [
      { id: 'quick-start', title: '快速开始' },
      { id: 'authentication', title: '密钥与鉴权' },
      { id: 'endpoints', title: '接口目录' },
      { id: 'pagination', title: '分页与筛选' },
      { id: 'responses', title: '响应与时间' },
      { id: 'errors', title: '错误与限流' },
      { id: 'downloads', title: '封面与全文导出' },
      { id: 'resources', title: '相关入口' },
    ]
    expect(DOC_GROUPS[0].id).toBe('open-api')
    expect(DOC_GROUPS[0].sections).toEqual(expectedOpenApi)
    expect(DOC_SECTIONS.slice(0, 8)).toEqual(expectedOpenApi)
  })

  it('功能插件开发章节全部使用 plugin- 前缀且无重复 id', () => {
    expect(DOC_GROUPS).toHaveLength(2)
    expect(DOC_GROUPS[1].id).toBe('feature-plugins')
    expect(DOC_GROUPS[1].sections.length).toBeGreaterThan(0)
    for (const section of DOC_GROUPS[1].sections) {
      expect(section.id.startsWith('plugin-')).toBe(true)
    }
    const allIds = DOC_SECTIONS.map((s) => s.id)
    expect(new Set(allIds).size).toBe(allIds.length)
  })

  it('页面渲染包含分组目录、全部章节锚点且保留开放接口内容', () => {
    vi.stubGlobal('window', { location: { origin: 'https://novel.example' } })
    const html = renderToStaticMarkup(
      createElement(StaticRouter, { location: '/developers' }, createElement(DeveloperDocsPage)),
    )
    expect(html).toContain('开放接口')
    expect(html).toContain('功能插件开发')
    expect(html).toContain('功能插件开发指南')
    for (const section of DOC_SECTIONS) {
      expect(html).toContain(`href="#${section.id}"`)
      expect(html).toContain(`id="${section.id}"`)
    }
    for (const field of [
      ...Object.keys(BACKEND_MANIFEST_FIELDS),
      ...Object.keys(FRONTEND_FEATURE_PLUGIN_FIELDS),
      ...Object.keys(FRONTEND_PLUGIN_PAGE_FIELDS),
      ...Object.keys(COMMUNITY_MANIFEST_FIELDS),
    ]) {
      expect(html).toContain(`<code>${field}</code>`)
    }
    for (const row of EXTENSION_POINTS) {
      expect(html).toContain(row.capability)
    }
    for (const item of DRAMA_WALKTHROUGH_FILES) {
      expect(html).toContain(item.path)
    }
    expect(html).toContain('社区插件开发与 GitHub 源发布指南')
    expect(html).toContain('docs/examples/community-plugin-sample/')
    expect(html).toContain('expected_content_revision')
    for (const rows of [COMMUNITY_RPC_METHODS, COMMUNITY_READ_ACTIONS, COMMUNITY_WRITE_ACTIONS]) {
      for (const [method, row] of Object.entries(rows)) {
        expect(html).toContain(`<code>${method}</code>`)
        expect(html).toContain(`<code>${row.permission}</code>`)
      }
    }
  })
})

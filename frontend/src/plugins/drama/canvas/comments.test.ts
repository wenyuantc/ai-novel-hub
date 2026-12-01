import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  clampUnitCoord,
  cleanCommentBody,
  countUnresolvedComments,
  countCommentsWithReplies,
  filterCanvasComments,
  formatTimecodeMs,
  parseInlineMarkdown,
  parseNoteMarkdownBlocks,
  parseTimecodeToMs,
  resolveCommentJumpAction,
  type NoteInlineNode,
} from './comments'
import NoteMarkdown from './NoteMarkdown'
import type { CanvasCommentThread, CanvasDetail, CanvasNode, CanvasResult, NodeType } from './types'

function comment(overrides: Partial<CanvasCommentThread> = {}): CanvasCommentThread {
  return {
    id: 1, canvas_id: 1, node_id: null, result_id: null, parent_id: null, target_type: 'canvas',
    anchor_x: -12.5, anchor_y: 55, timecode_ms: null, body: '审片意见', author_id: 7, author_name: '审片人',
    operation_id: null, resolved: false, resolved_by_id: null, resolved_by_name: null, resolved_at: null,
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', replies: [], result_outdated: false,
    ...overrides,
  }
}

function node(type: NodeType, overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id: type, canvas_id: 1, group_id: null, type, x: 0, y: 0, width: null, height: null,
    ref_type: null, ref_id: null, text: '', settings: {}, current_result_id: null,
    current_result: null, latest_result: null, result_count: 0, reference: null,
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', ...overrides,
  }
}

function mediaNode(type: 'image' | 'video' | 'audio'): CanvasNode {
  const current: CanvasResult = {
    id: 8, node_id: type, kind: type, text: '', media_object_id: `${type}-current`, poster_object_id: null,
    duration_ms: 8000, job_id: null, task_id: null, status: 'ready', params: {}, error_message: '',
    source: 'uploaded', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  }
  return node(type, { current_result: current, current_result_id: current.id })
}

function canvas(nodes: CanvasNode[] = []): CanvasDetail {
  return {
    id: 1, project_id: 1, series_id: 1, name: '审片画布', revision: 2, viewport: { x: 0, y: 0, zoom: 1 },
    groups: [], nodes, edges: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  }
}

describe('批注正文与后端清洗一致', () => {
  it('保留换行、统一回车与制表符并去控制字符及首尾空白', () => {
    expect(cleanCommentBody(' \u0000导演\t意见\r\n第二行\r第三行\u007f ')).toBe('导演 意见\n第二行\n第三行')
    expect(cleanCommentBody(' \u0000\u007f\n ')).toBe('')
  })

  it('不截断补充平面文字，2000 个 Unicode 码点可以完整提交', () => {
    const body = '😀'.repeat(2000)
    expect(cleanCommentBody(body)).toBe(body)
    expect(Array.from(cleanCommentBody(body))).toHaveLength(2000)
  })
})

describe('审片毫秒时间码与局部锚点', () => {
  it.each([
    [0, '00:00.0'], [2400, '00:02.4'], [2499, '00:02.4'], [65_300, '01:05.3'],
    [3_600_000, '60:00.0'], [4_000_000, '60:00.0'], [-1, '00:00.0'],
    [99.99, '00:00.0'], [Number.NaN, '00:00.0'], [Number.POSITIVE_INFINITY, '00:00.0'],
  ])('格式化 %s 毫秒为 %s', (value, expected) => {
    expect(formatTimecodeMs(value)).toBe(expected)
  })

  it.each([
    ['00:02.4', 2400], [' 01:05.3 ', 65_300], ['00:02.04', 2040], ['00:02.004', 2004],
    ['1:02', 62_000], ['60:00.0', 3_600_000], ['01:00:00.0', 3_600_000], ['00:59:59.999', 3_599_999],
  ])('解析 %s 为精确整数毫秒', (value, expected) => {
    expect(parseTimecodeToMs(value)).toBe(expected)
  })

  it.each(['', '2400', '00:2.4', '-01:00', '00:60', '60:00.1', '01:60:00', 'NaN', '00:01.1234', '00:01x', '1e2:00'])('拒绝非法时间码 %s', (value) => {
    expect(parseTimecodeToMs(value)).toBeNull()
  })

  it('坐标钳制、精度与非有限输入均有稳定结果', () => {
    expect(clampUnitCoord(-2)).toBe(0)
    expect(clampUnitCoord(2)).toBe(1)
    expect(clampUnitCoord(0.123456)).toBe(0.1235)
    expect(clampUnitCoord(Number.NaN)).toBe(0)
    expect(clampUnitCoord(Number.POSITIVE_INFINITY)).toBe(1)
    expect(clampUnitCoord(Number.NEGATIVE_INFINITY)).toBe(0)
    expect(Object.is(clampUnitCoord(-0), -0)).toBe(false)
  })
})

describe('批注筛选与待处理计数', () => {
  const roots = [
    comment({ id: 1, replies: [comment({ id: 9, parent_id: 1 })] }),
    comment({ id: 2, target_type: 'video', node_id: 'video', resolved: true }),
    comment({ id: 3, target_type: 'image', node_id: 'image' }),
  ]

  it('按状态、目标类型和节点组合筛选，不改变回复或原数组', () => {
    expect(filterCanvasComments(roots).map((item) => item.id)).toEqual([1, 2, 3])
    expect(filterCanvasComments(roots, { status: 'unresolved' }).map((item) => item.id)).toEqual([1, 3])
    expect(filterCanvasComments(roots, { status: 'resolved', targetType: 'video', nodeId: 'video' })).toEqual([roots[1]])
    expect(filterCanvasComments(roots, { targetType: 'all', nodeId: null })).toEqual(roots)
    expect(filterCanvasComments(roots, { nodeId: 'missing' })).toEqual([])
    expect(filterCanvasComments(roots)[0]).toBe(roots[0])
    expect(roots[0].replies).toHaveLength(1)
  })

  it('顶层未解决徽标不计回复及已解决线程', () => {
    expect(countUnresolvedComments(roots)).toBe(2)
    expect(countUnresolvedComments([comment({ parent_id: 1 }), comment({ resolved: true })])).toBe(0)
    expect(countUnresolvedComments([])).toBe(0)
  })
})

describe('批注定位动作', () => {
  it('画布打点使用流坐标，节点批注聚焦普通或便签节点', () => {
    expect(resolveCommentJumpAction(comment(), canvas())).toEqual({ kind: 'canvas_point', x: -12.5, y: 55 })
    expect(resolveCommentJumpAction(comment({ target_type: 'node', node_id: 'note' }), canvas([node('note')]))).toEqual({ kind: 'node_focus', nodeId: 'note' })
  })

  it('图片批注打开当前版本并携带归一化锚点', () => {
    expect(resolveCommentJumpAction(comment({ target_type: 'image', node_id: 'image', result_id: 3, anchor_x: .2, anchor_y: .8 }), canvas([mediaNode('image')]))).toEqual({
      kind: 'image_lightbox', nodeId: 'image', objectId: 'image-current', resultId: 8, anchorX: .2, anchorY: .8,
    })
  })

  it('视频批注精确携带毫秒、可选画面锚点并使用当前版本', () => {
    expect(resolveCommentJumpAction(comment({ target_type: 'video', node_id: 'video', timecode_ms: 2400, anchor_x: null, anchor_y: null }), canvas([mediaNode('video')]))).toEqual({
      kind: 'video_review', nodeId: 'video', objectId: 'video-current', resultId: 8, anchorX: null, anchorY: null, timecodeMs: 2400,
    })
  })

  it('音频批注产生试听动作，时间码保留为整数', () => {
    expect(resolveCommentJumpAction(comment({ target_type: 'audio', node_id: 'audio', timecode_ms: 2440 }), canvas([mediaNode('audio')]))).toEqual({
      kind: 'audio_focus', nodeId: 'audio', objectId: 'audio-current', resultId: 8, timecodeMs: 2440,
    })
  })

  it('分镜引用视频可审片，已经删除的引用或缺媒体则只聚焦节点', () => {
    const reference = {
      ref_type: 'shot' as const, ref_id: 9, deleted: false, title: '分镜', subtitle: '', prompt: '',
      media_object_id: 'shot-video', poster_object_id: null, duration_ms: 8000, episode_id: 1,
    }
    const shot = node('video', { ref_type: 'shot', ref_id: 9, reference })
    const request = comment({ target_type: 'video', node_id: 'video', timecode_ms: 20 })
    expect(resolveCommentJumpAction(request, canvas([shot]))).toMatchObject({ kind: 'video_review', objectId: 'shot-video', resultId: null, timecodeMs: 20 })
    expect(resolveCommentJumpAction(request, canvas([{ ...shot, reference: { ...reference, deleted: true } }]))).toEqual({ kind: 'node_focus', nodeId: 'video' })
    expect(resolveCommentJumpAction(request, canvas([node('video')]))).toEqual({ kind: 'node_focus', nodeId: 'video' })
  })

  it('目标节点已删除、类型不一致或画布坐标损坏时安全回落', () => {
    expect(resolveCommentJumpAction(comment({ target_type: 'image', node_id: 'gone' }), canvas())).toEqual({ kind: 'missing_node', nodeId: 'gone' })
    expect(resolveCommentJumpAction(comment({ target_type: 'video', node_id: 'image' }), canvas([mediaNode('image')]))).toEqual({ kind: 'node_focus', nodeId: 'image' })
    expect(resolveCommentJumpAction(comment({ anchor_x: Number.NaN }), canvas())).toEqual({ kind: 'missing_node', nodeId: null })
  })
})

function inlineText(nodes: readonly NoteInlineNode[]): string {
  return nodes.map((item) => 'text' in item ? item.text : inlineText(item.children)).join('')
}

describe('便签安全 Markdown AST 与 React 渲染', () => {
  it('支持标题、代码、引用、分割线及三类列表', () => {
    const blocks = parseNoteMarkdownBlocks('# 标题\n\n正文第一行\n第二行\n\n```js\n<script>alert(1)</script>\n```\n\n> 引用\n> **重点**\n\n---\n\n- 无序\n- [ ] 待完成\n- [x] 已完成\n\n3. 有序\n4. 下一项')
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'paragraph', 'code', 'blockquote', 'hr', 'list', 'list'])
    expect(blocks[0]).toMatchObject({ level: 1, children: [{ type: 'text', text: '标题' }] })
    expect(blocks[2]).toEqual({ type: 'code', text: '<script>alert(1)</script>', language: 'js' })
    expect(blocks[5]).toMatchObject({ ordered: false, items: [{}, { checked: false }, { checked: true }] })
    expect(blocks[6]).toMatchObject({ ordered: true, start: 3 })
  })

  it('支持粗体、斜体、删除线、行内代码、组合强调与安全链接', () => {
    const ast = parseInlineMarkdown('**粗体** *斜体* ~~删除~~ `代码` ***组合*** [文档](https://example.test/doc)')
    expect(ast.filter((item) => item.type !== 'text').map((item) => item.type)).toEqual(['strong', 'emphasis', 'strikethrough', 'code', 'strong', 'link'])
    expect(ast.at(-1)).toMatchObject({ type: 'link', href: 'https://example.test/doc' })
    expect(inlineText(ast)).toBe('粗体 斜体 删除 代码 组合 文档')
    expect(parseInlineMarkdown('snake_case_name')).toEqual([{ type: 'text', text: 'snake_case_name' }])
    expect(parseInlineMarkdown('\\*原样\\*')).toEqual([{ type: 'text', text: '*原样*' }])
  })

  it('未闭合代码块与标记保留文字，不丢正文或执行 HTML', () => {
    expect(parseNoteMarkdownBlocks('~~~html\n<img onerror="evil()">')).toEqual([
      { type: 'code', language: 'html', text: '<img onerror="evil()">' },
    ])
    expect(parseInlineMarkdown('**未闭合 `代码')).toEqual([{ type: 'text', text: '**未闭合 `代码' }])
    expect(parseNoteMarkdownBlocks('')).toEqual([])
    expect(parseNoteMarkdownBlocks('行一\r\n行二')[0]).toMatchObject({ children: [{ type: 'text', text: '行一\n行二' }] })
  })

  it.each([
    '[运行](javascript:alert(1))', '[运行](JaVaScRiPt:evil)', '[运行](data:text/html,evil)',
    '[运行](java&#115;cript:evil)', '[运行](//evil.test)', '[运行](https://)',
    '[运行](https://example.test/\u0000evil)', '![图片](https://example.test/image)',
  ])('危险或非白名单链接仅保留原文：%s', (source) => {
    const ast = parseInlineMarkdown(source)
    expect(ast.every((item) => item.type === 'text')).toBe(true)
    expect(inlineText(ast)).toBe(source)
    const rendered = renderToStaticMarkup(createElement(NoteMarkdown, { text: source }))
    expect(rendered).not.toContain('<a ')
    expect(rendered).not.toContain('<img')
  })

  it('script、img onerror、HTML属性注入经React转义，合法链接附安全属性', () => {
    const rendered = renderToStaticMarkup(createElement(NoteMarkdown, {
      text: '<script>alert(1)</script>\n<img src="x" onerror="alert(1)">\n[a](https://example.test/doc)\n`<svg onload="evil">`',
    }))
    expect(rendered).not.toMatch(/<(?:script|img|svg)(?:\s|>)/)
    expect(rendered).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(rendered).toContain('&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;')
    expect(rendered).toContain('href="https://example.test/doc"')
    expect(rendered).toContain('rel="noopener noreferrer"')
    expect(rendered).toContain('target="_blank"')
  })

  it('深层引用、未闭合符号和20k便签可有界解析，原始内容不截断', () => {
    const plain = '<'.repeat(20_000)
    expect(inlineText(parseInlineMarkdown(plain))).toBe(plain)
    const quote = '> '.repeat(50) + '深层内容'
    const rendered = renderToStaticMarkup(createElement(NoteMarkdown, { text: quote }))
    expect(rendered).toContain('深层内容')
    expect((rendered.match(/<blockquote/g) ?? [])).toHaveLength(8)
    const emoji = '🌙'.repeat(20_000)
    expect(inlineText(parseInlineMarkdown(emoji))).toBe(emoji)
  })
})


it('批注容量包含回复且不把已解决线程排除，徽标仍只统计待处理根线程', () => {
  const items = [comment({ replies: [comment({ id: 2, parent_id: 1 }), comment({ id: 3, parent_id: 1 })] }),
    comment({ id: 4, resolved: true })]
  expect(countCommentsWithReplies(items)).toBe(4)
  expect(countUnresolvedComments(items)).toBe(1)
  expect(countCommentsWithReplies([])).toBe(0)
})

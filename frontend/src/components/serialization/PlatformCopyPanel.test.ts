import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { serializationApi, type EditionPreflightOut, type SerializationEdition } from '../../api/serialization'
import { copyTextToClipboard } from '../../utils/clipboardCopy'
import { authorNotesDirty } from '../chapter/authorNotesState'
import PlatformCopyPanel from './PlatformCopyPanel'
import {
  PREFLIGHT_FIELD_LABELS,
  copyPreflightCacheKey,
  evaluateFinalizeLock,
  formatChapterTitleForCopy,
  nextAuthorNotesBaseline,
  onlyAuthorNotesChanged,
  shouldAutoPassCopyPreflight,
} from './preflightLabels'
import SerializationManuscript from './SerializationManuscript'
import SerializationPreflightReview from './SerializationPreflightReview'

describe('连载四字段预检、修订号放行缓存与作话差异判定', () => {
  it('四字段标签完整覆盖章名、前置作话、正文与后置作话', () => {
    expect(PREFLIGHT_FIELD_LABELS).toEqual({
      title: '章名',
      author_note_before: '前置作话',
      content: '正文',
      author_note_after: '后置作话',
    })
  })

  it('词表修订号变更后必须重新拦住核对，未变更时同稿次已核对可放行', () => {
    const approved = new Set<string>()
    const hitV1: EditionPreflightOut = {
      edition_id: 12,
      fingerprint: 'fp-abc',
      global_revision: 3,
      personal_revision: 5,
      passed: false,
      total: 1,
      offset: 0,
      limit: 20,
      hits: [{ field: 'author_note_after', term: '禁词', start: 0, end: 2, context: '禁词测试' }],
    }
    expect(shouldAutoPassCopyPreflight(hitV1, approved)).toBe(false)

    approved.add(copyPreflightCacheKey(hitV1.edition_id, hitV1.fingerprint, hitV1.global_revision, hitV1.personal_revision, 101))
    expect(shouldAutoPassCopyPreflight(hitV1, approved, 101)).toBe(true)
    // 切换账号后不能复用原账号的放行缓存
    expect(shouldAutoPassCopyPreflight(hitV1, approved, 202)).toBe(false)

    // 全站或个人敏感词表更新后，即使稿次与指纹相同也必须重新拦截
    expect(shouldAutoPassCopyPreflight({ ...hitV1, global_revision: 4 }, approved, 101)).toBe(false)
    expect(shouldAutoPassCopyPreflight({ ...hitV1, personal_revision: 6 }, approved, 101)).toBe(false)
    const passedResult: EditionPreflightOut = { ...hitV1, passed: true, total: 0, hits: [] }
    expect(shouldAutoPassCopyPreflight(passedResult, new Set(), 101)).toBe(true)
  })

  it('准确区分仅作话修改与正文/排版修改，并规范化复制章名', () => {
    const base = { chapter_no: 8, title: '惊变', content: '正文', blocks: null as unknown, author_note_before: '', author_note_after: '' }
    expect(onlyAuthorNotesChanged(base, { ...base, author_note_after: '求月票' })).toBe(true)
    expect(onlyAuthorNotesChanged(base, { ...base, content: '新正文', author_note_after: '求月票' })).toBe(false)
    expect(onlyAuthorNotesChanged(base, { ...base, blocks: [{ kind: 'paragraph', start: 0, end: 2, runs: [] }], author_note_after: '求月票' })).toBe(false)
    expect(onlyAuthorNotesChanged(base, base)).toBe(false)

    expect(formatChapterTitleForCopy(8, '惊变')).toBe('第8章 惊变')
    expect(formatChapterTitleForCopy(8, '第8章 惊变')).toBe('第8章 惊变')
    expect(formatChapterTitleForCopy(8, '   ')).toBe('第8章')
  })

  it('内联作话保存后基线即时同步，滞后旧草稿不得倒退覆盖，重拉窗口期定稿保持锁定', () => {
    // 模拟保存返回 revision=2 后本地基线立即切到 2，dirty 立刻变 false
    const savedV2 = { before: '新前置', after: '新后置', revision: 2 }
    expect(authorNotesDirty({ before: '新前置', after: '新后置' }, savedV2)).toBe(false)

    // 滞后旧草稿（revision=1）不得倒退覆盖已保存基线（revision=2）
    const staleDraftV1 = { before: '旧前置', after: '旧后置', revision: 1 }
    expect(nextAuthorNotesBaseline(savedV2, staleDraftV1, { dirty: false, saving: false, hasConflict: false })).toBe(savedV2)

    // 本地仍有未保存改动或冲突时也不覆盖
    const newerDraftV3 = { before: '远端前置', after: '远端后置', revision: 3 }
    expect(nextAuthorNotesBaseline(savedV2, newerDraftV3, { dirty: true, saving: false, hasConflict: false })).toBe(savedV2)
    expect(nextAuthorNotesBaseline(savedV2, newerDraftV3, { dirty: false, saving: false, hasConflict: true })).toBe(savedV2)
    // 本地干净且外部修订号更高时正常推进基线
    expect(nextAuthorNotesBaseline(savedV2, newerDraftV3, { dirty: false, saving: false, hasConflict: false })).toEqual(newerDraftV3)

    // 定稿锁：未保存作话 -> unsaved_notes；等待新 revision 同步 -> syncing_notes；重载中 -> loading；对齐后解锁
    expect(evaluateFinalizeLock({
      hasBodyContent: true, inlineNotesDirty: true, queryLoading: false, draftNoteRevision: 1, pendingNoteRevision: null,
    })).toEqual({ locked: true, reason: 'unsaved_notes' })
    expect(evaluateFinalizeLock({
      hasBodyContent: true, inlineNotesDirty: false, queryLoading: false, draftNoteRevision: 1, pendingNoteRevision: 2,
    })).toEqual({ locked: true, reason: 'syncing_notes' })
    expect(evaluateFinalizeLock({
      hasBodyContent: true, inlineNotesDirty: false, queryLoading: true, draftNoteRevision: 2, pendingNoteRevision: 2,
    })).toEqual({ locked: true, reason: 'loading' })
    expect(evaluateFinalizeLock({
      hasBodyContent: true, inlineNotesDirty: false, queryLoading: false, draftNoteRevision: 2, pendingNoteRevision: 2,
    })).toEqual({ locked: false, reason: null })
    expect(evaluateFinalizeLock({
      hasBodyContent: false, inlineNotesDirty: false, queryLoading: false, draftNoteRevision: 2, pendingNoteRevision: 2,
    })).toEqual({ locked: true, reason: 'empty' })
  })
})

describe('剪贴板写入降级链（绝不伪报成功）', () => {
  const originalNavigator = globalThis.navigator
  const originalDocument = globalThis.document

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true })
  })

  it('优先使用 navigator.clipboard.writeText，失败回退 execCommand，均失败返回 manual', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText } }, configurable: true, writable: true })
    expect(await copyTextToClipboard('测试正文')).toEqual({ ok: true, method: 'clipboard' })
    expect(writeText).toHaveBeenCalledWith('测试正文')

    // clipboard 拒绝后，node 无 DOM 时返回 manual（绝不伪报成功）
    const denyWrite = vi.fn().mockRejectedValue(new Error('NotAllowedError'))
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: denyWrite } }, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: undefined, configurable: true, writable: true })
    expect(await copyTextToClipboard('测试正文')).toEqual({ ok: false, method: 'manual' })

    // 存在 DOM 时回退 execCommand('copy')
    const fakeTextarea = {
      value: '',
      style: {} as Record<string, string>,
      parentNode: { removeChild: vi.fn() },
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    }
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(globalThis, 'document', {
      value: {
        body: { appendChild: vi.fn() },
        createElement: vi.fn().mockReturnValue(fakeTextarea),
        execCommand,
      },
      configurable: true,
      writable: true,
    })
    expect(await copyTextToClipboard('降级正文')).toEqual({ ok: true, method: 'execCommand' })
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(fakeTextarea.parentNode.removeChild).toHaveBeenCalledWith(fakeTextarea)
  })
})

describe('只读预检接口路径与抽屉组件渲染', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('preflightEdition 与 preflightPublication 命中精确只读 GET 路径', async () => {
    const mockResp = {
      edition_id: 42,
      fingerprint: 'fp',
      global_revision: 1,
      personal_revision: 2,
      passed: true,
      total: 0,
      offset: 0,
      limit: 20,
      hits: [],
    }
    const mockFetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(mockResp), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))
    globalThis.fetch = mockFetch as unknown as typeof fetch

    await serializationApi.preflightEdition(5, 9, 42, 20)
    await serializationApi.preflightPublication(5, 88, 0)

    expect(mockFetch.mock.calls[0]?.[0]).toBe('/api/v1/projects/5/serialization/chapters/9/editions/42/preflight?offset=20')
    expect(mockFetch.mock.calls[1]?.[0]).toBe('/api/v1/projects/5/serialization/publications/88/preflight?offset=0')
  })

  it('SerializationManuscript 区分渲染前置/后置作话并高亮命中片段', () => {
    const html = renderToStaticMarkup(createElement(SerializationManuscript, {
      projectId: 5,
      snapshotBadge: true,
      manuscript: {
        chapter_no: 3,
        title: '夜雨',
        content: '正文第一段',
        blocks: null,
        author_note_before: '前置作话含禁词',
        author_note_after: '后置作话求推荐',
      },
      hit: { field: 'author_note_before', term: '禁词', start: 5, end: 7, context: '前置作话含禁词' },
    }))
    expect(html).toContain('前置作话')
    expect(html).toContain('后置作话')
    expect(html).toContain('定稿快照')
    expect(html).toContain('data-mention-focus')
    expect(html).toContain('>禁词</mark>')
  })

  it('SerializationPreflightReview 展示四字段标签，源章已删时隐藏返回修改草稿链接', () => {
    const html = renderToStaticMarkup(createElement(StaticRouter, { location: '/' }, createElement(SerializationPreflightReview, {
      projectId: 5,
      chapterId: null,
      manuscript: { chapter_no: 3, title: '夜雨', content: '正文', blocks: null, author_note_after: '后置词' },
      target: '定稿 v1',
      actionLabel: '登记发布',
      page: {
        confirmation_token: 'tok',
        total: 1,
        offset: 0,
        limit: 20,
        hits: [{ field: 'author_note_after', term: '后置词', start: 0, end: 3, context: '后置词' }],
      },
      stale: false,
      busy: false,
      onPage: () => {},
      onConfirm: () => {},
      onCancel: () => {},
    })))
    expect(html).toContain('后置作话')
    expect(html).not.toContain('返回修改草稿')
  })

  it('PlatformCopyPanel 渲染 6 预设、仅在有作话时渲染作话复制按钮、双空时静默提示无作话', () => {
    const baseEdition: SerializationEdition = {
      id: 10,
      seq: 1,
      chapter_no: 2,
      title: '风起',
      content: '正文第一段。\n正文第二段。',
      blocks: null,
      created_at: '2026-12-30T06:00:00Z',
      author_note_before: '',
      author_note_after: '',
    }
    const emptyNotesHtml = renderToStaticMarkup(createElement(StaticRouter, { location: '/' }, createElement(PlatformCopyPanel, {
      projectId: 5,
      chapterId: 2,
      edition: baseEdition,
      canExportNow: () => true,
      onPreflight: vi.fn(),
    })))
    for (const label of ['起点', '番茄', '晋江', '刺猬猫', 'Webnovel', '自定义', '本章无作话', '复制排版正文', '复制章名', '预览排版结果']) {
      expect(emptyNotesHtml).toContain(label)
    }
    expect(emptyNotesHtml).not.toContain('复制前置作话')
    expect(emptyNotesHtml).not.toContain('复制后置作话')

    const withNotesHtml = renderToStaticMarkup(createElement(StaticRouter, { location: '/' }, createElement(PlatformCopyPanel, {
      projectId: 5,
      chapterId: 2,
      edition: { ...baseEdition, author_note_before: '加更预告', author_note_after: '求月票' },
      canExportNow: () => true,
      onPreflight: vi.fn(),
    })))
    expect(withNotesHtml).toContain('复制前置作话')
    expect(withNotesHtml).toContain('复制后置作话')
    expect(withNotesHtml).not.toContain('本章无作话')
  })
})

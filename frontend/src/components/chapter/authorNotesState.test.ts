import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chapterApi } from '../../api/chapters'
import { ApiError } from '../../api/client'
import AuthorNotesBar from './AuthorNotesBar'
import {
  MAX_AUTHOR_NOTE_LENGTH,
  authorNoteLength,
  authorNotesDirty,
  authorNotesTooLong,
  extractAuthorNotesConflict,
  formatAuthorNotesAnchorLabel,
  formatAuthorNotesSummary,
  formatLocalAuthorNotesBackup,
  isStaleChapterIdentityError,
  planChapterSave,
} from './authorNotesState'

describe('authorNotesState 章节作话纯逻辑与 409 冲突解析', () => {
  it('按 Unicode 码点计字并准确校验 5000 字上限', () => {
    expect(authorNoteLength('🎉你好\r\n世界')).toBe(6)
    expect(authorNotesTooLong({ before: '字'.repeat(MAX_AUTHOR_NOTE_LENGTH), after: '' })).toBe(false)
    expect(authorNotesTooLong({ before: '字'.repeat(MAX_AUTHOR_NOTE_LENGTH + 1), after: '' })).toBe(true)
    expect(authorNotesTooLong({ before: '', after: '🔥'.repeat(MAX_AUTHOR_NOTE_LENGTH + 1) })).toBe(true)
  })

  it('统一换行符后准确判定脏态', () => {
    expect(authorNotesDirty({ before: 'a\r\nb', after: '' }, { before: 'a\nb', after: '' })).toBe(false)
    expect(authorNotesDirty({ before: 'a\nb ', after: '' }, { before: 'a\nb', after: '' })).toBe(true)
  })

  it('摘要与锚点文案自然简洁、区分只读空态', () => {
    expect(formatAuthorNotesSummary('', '', false)).toBe('未填写')
    expect(formatAuthorNotesSummary('', '', true)).toBe('暂无作者的话')
    expect(formatAuthorNotesSummary('前置内容', '', false)).toBe('前置 4 字，未填后置')
    expect(formatAuthorNotesSummary('', '后置内容', false)).toBe('未填前置，后置 4 字')
    expect(formatAuthorNotesSummary('前置', '后置内容', false)).toBe('前置 2 字，后置 4 字')
    expect(formatAuthorNotesAnchorLabel('', '')).toBe('作者的话')
    expect(formatAuthorNotesAnchorLabel('前置', '后置内容')).toBe('作者的话（前 2 / 后 4 字）')
  })

  it('准确解析 409 stale_author_note_revision 与 stale_chapter_identity', () => {
    const conflictErr = new ApiError(409, '作者的话已在别处更新，请核对后重试', {
      code: 'stale_author_note_revision',
      current_author_note_revision: 3,
      author_note_before: '服务端前置',
      author_note_after: '服务端后置',
    })
    expect(extractAuthorNotesConflict(conflictErr)).toEqual({
      currentRevision: 3,
      remoteBefore: '服务端前置',
      remoteAfter: '服务端后置',
    })
    expect(isStaleChapterIdentityError(conflictErr)).toBe(false)

    const identityErr = new ApiError(409, '章节已变更', { code: 'stale_chapter_identity' })
    expect(extractAuthorNotesConflict(identityErr)).toBeNull()
    expect(isStaleChapterIdentityError(identityErr)).toBe(true)
    expect(formatLocalAuthorNotesBackup('前', '后')).toBe('【前置作话】\n前\n\n【后置作话】\n后')
  })

  it('planChapterSave 完整覆盖 6 种保存组合（含 generating 锁定下仅作话脏）', () => {
    const base = {
      canEdit: true,
      editorLocked: false,
      actionLocked: false,
      stuck: false,
      batchLocked: false,
      bodyDirty: false,
      bodyComposing: false,
      bodyReviewNeeded: false,
      authorNotesDirty: false,
    }
    // 1. 仅正文脏
    expect(planChapterSave({ ...base, bodyDirty: true })).toEqual({ kind: 'save', saveBody: true, saveNotes: false })
    expect(planChapterSave({ ...base, bodyDirty: true, bodyComposing: true })).toEqual({ kind: 'composing' })
    expect(planChapterSave({ ...base, bodyDirty: true, bodyReviewNeeded: true })).toEqual({ kind: 'review' })
    // 2. 仅作话脏
    expect(planChapterSave({ ...base, authorNotesDirty: true })).toEqual({ kind: 'save', saveBody: false, saveNotes: true })
    // 3. 双脏
    expect(planChapterSave({ ...base, bodyDirty: true, authorNotesDirty: true })).toEqual({ kind: 'save', saveBody: true, saveNotes: true })
    // 4. generating / stuck / batchLocked 锁定下仅作话脏仍允许保存作话
    expect(planChapterSave({ ...base, editorLocked: true, bodyDirty: true, authorNotesDirty: true }))
      .toEqual({ kind: 'save', saveBody: false, saveNotes: true })
    expect(planChapterSave({ ...base, stuck: true, authorNotesDirty: true }))
      .toEqual({ kind: 'save', saveBody: false, saveNotes: true })
    expect(planChapterSave({ ...base, batchLocked: true, authorNotesDirty: true }))
      .toEqual({ kind: 'save', saveBody: false, saveNotes: true })
    // 5. 双干净：正文未锁定时提示 clean，正文锁定时静默 noop
    expect(planChapterSave(base)).toEqual({ kind: 'clean' })
    expect(planChapterSave({ ...base, editorLocked: true })).toEqual({ kind: 'noop' })
    // 6. 只读无权
    expect(planChapterSave({ ...base, canEdit: false, bodyDirty: true, authorNotesDirty: true })).toEqual({ kind: 'noop' })
  })
})

describe('chapterApi.saveAuthorNotes 契约与 AuthorNotesBar 渲染', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('向 PUT /api/v1/projects/{pid}/chapters/{cid}/author-notes 发送乐观锁载荷与操作者身份头', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      chapter_id: 9,
      author_note_before: '前',
      author_note_after: '后',
      author_note_revision: 2,
      updated_at: '2026-12-30T06:00:00Z',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    globalThis.fetch = mockFetch as unknown as typeof fetch

    const res = await chapterApi.saveAuthorNotes(5, 9, {
      author_note_before: '前',
      author_note_after: '后',
      expected_author_note_revision: 1,
      expected_scene_id: 77,
    }, { editorActor: { id: 18, createdAt: '2026-01-01T00:00:00Z' } })

    expect(res.author_note_revision).toBe(2)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v1/projects/5/chapters/9/author-notes')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(String(init.body))).toEqual({
      author_note_before: '前',
      author_note_after: '后',
      expected_author_note_revision: 1,
      expected_scene_id: 77,
    })
    const headers = init.headers as Record<string, string>
    expect(headers['X-Editor-Actor-Id']).toBe('18')
    expect(headers['X-Editor-Actor-Created-At']).toBe('2026-01-01T00:00:00Z')
  })

  it('默认折叠、只读隐藏保存按钮、正文生成期仍保持可编辑并给出说明', () => {
    const collapsedHtml = renderToStaticMarkup(createElement(AuthorNotesBar, {
      projectId: 5,
      chapterId: 9,
      sceneId: 77,
      initialBefore: '',
      initialAfter: '',
      initialRevision: 0,
      canEdit: false,
      canEditNow: () => false,
      generating: false,
      open: false,
      onOpenChange: () => {},
      focusSignal: 0,
      onSaved: () => {},
      onDirtyChange: () => {},
    }))
    expect(collapsedHtml).toContain('aria-expanded="false"')
    expect(collapsedHtml).toContain('暂无作者的话')
    expect(collapsedHtml).not.toContain('保存作者的话')

    const generatingOpenHtml = renderToStaticMarkup(createElement(AuthorNotesBar, {
      projectId: 5,
      chapterId: 9,
      sceneId: 77,
      initialBefore: '开篇说明',
      initialAfter: '',
      initialRevision: 1,
      canEdit: true,
      canEditNow: () => true,
      generating: true,
      open: true,
      onOpenChange: () => {},
      focusSignal: 0,
      onSaved: () => {},
      onDirtyChange: () => {},
    }))
    expect(generatingOpenHtml).toContain('aria-expanded="true"')
    expect(generatingOpenHtml).toContain('正文生成期间，仍可独立编辑与保存作者的话。')
    expect(generatingOpenHtml).toContain('保存作者的话')
    expect(generatingOpenHtml).toContain('不计入正文字数与 AI 上下文')
  })
})

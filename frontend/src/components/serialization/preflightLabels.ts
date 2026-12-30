// 连载四字段敏感词预检标签、复制前修订号放行判定与作话差异判定纯函数。
import type { EditionPreflightOut, PreflightField } from '../../api/serialization'

export const PREFLIGHT_FIELD_LABELS: Record<PreflightField, string> = {
  title: '章名',
  author_note_before: '前置作话',
  content: '正文',
  author_note_after: '后置作话',
}

/** 结合账号、稿次、内容指纹与两级词表修订号生成放行缓存键；切换账号或任一词表升级后自动失效重检。 */
export function copyPreflightCacheKey(
  editionId: number,
  fingerprint: string,
  globalRevision: number,
  personalRevision: number,
  userId?: number | null,
): string {
  return `${userId ?? 'anon'}:${editionId}:${fingerprint}:${globalRevision}:${personalRevision}`
}

/** 判定复制前只读预检是否可直接放行（零命中，或当前账号在当前词表修订号下已确认放行）。 */
export function shouldAutoPassCopyPreflight(
  preflight: Pick<EditionPreflightOut, 'edition_id' | 'fingerprint' | 'global_revision' | 'personal_revision' | 'passed'>,
  approvedKeys: ReadonlySet<string>,
  userId?: number | null,
): boolean {
  if (preflight.passed) return true
  return approvedKeys.has(
    copyPreflightCacheKey(
      preflight.edition_id,
      preflight.fingerprint,
      preflight.global_revision,
      preflight.personal_revision,
      userId,
    ),
  )
}

interface ManuscriptComparable {
  chapter_no: number
  title: string
  content: string
  blocks?: unknown
  author_note_before?: string
  author_note_after?: string
}

/** 判定两份稿件的阅读排版块结构是否存在差异。 */
export function hasBlocksChanged(edition: Pick<ManuscriptComparable, 'blocks'>, draft: Pick<ManuscriptComparable, 'blocks'>): boolean {
  return JSON.stringify(edition.blocks ?? null) !== JSON.stringify(draft.blocks ?? null)
}

/** 判定草稿相对定稿是否正文、标题与阅读排版完全一致、仅作者的话存在修改。 */
export function onlyAuthorNotesChanged(edition: ManuscriptComparable, draft: ManuscriptComparable): boolean {
  if (edition.chapter_no !== draft.chapter_no || edition.title !== draft.title || edition.content !== draft.content) {
    return false
  }
  if (hasBlocksChanged(edition, draft)) return false
  return (edition.author_note_before ?? '') !== (draft.author_note_before ?? '')
    || (edition.author_note_after ?? '') !== (draft.author_note_after ?? '')
}

/** 格式化一键复制的章名，避免重复拼接「第 X 章」。 */
export function formatChapterTitleForCopy(chapterNo: number, title: string): string {
  const trimmed = title.trim()
  if (!trimmed) return `第${chapterNo}章`
  if (/^第\s*\d+\s*章/.test(trimmed)) return trimmed
  return `第${chapterNo}章 ${trimmed}`
}

export interface AuthorNotesBaseline {
  before: string
  after: string
  revision: number
}

/** 根据外部草稿同步内联作话已保存基线：本地有未保存改动/在途保存/冲突，或外部草稿修订号滞后时，绝不倒退覆盖。 */
export function nextAuthorNotesBaseline(
  current: AuthorNotesBaseline,
  incoming: AuthorNotesBaseline,
  opts: { dirty: boolean; saving: boolean; hasConflict: boolean },
): AuthorNotesBaseline {
  if (opts.dirty || opts.saving || opts.hasConflict) return current
  if (incoming.revision < current.revision) return current
  if (
    incoming.revision === current.revision
    && incoming.before === current.before
    && incoming.after === current.after
  ) {
    return current
  }
  return incoming
}

export interface FinalizeLockState {
  locked: boolean
  reason: 'unsaved_notes' | 'syncing_notes' | 'loading' | 'empty' | null
}

/** 判定连载抽屉「确认当前草稿为定稿」按钮的锁定状态与原因，防止提交旧草稿指纹。 */
export function evaluateFinalizeLock(input: {
  hasBodyContent: boolean
  inlineNotesDirty: boolean
  queryLoading: boolean
  draftNoteRevision: number | null | undefined
  pendingNoteRevision: number | null
}): FinalizeLockState {
  if (input.inlineNotesDirty) return { locked: true, reason: 'unsaved_notes' }
  if (input.pendingNoteRevision !== null && (input.draftNoteRevision ?? -1) < input.pendingNoteRevision) {
    return { locked: true, reason: 'syncing_notes' }
  }
  if (input.queryLoading) return { locked: true, reason: 'loading' }
  if (!input.hasBodyContent) return { locked: true, reason: 'empty' }
  return { locked: false, reason: null }
}

// 章节「作者的话」编辑状态、字数上限与 409 冲突解析纯函数。
import { ApiError } from '../../api/client'
import { codePointLength } from '../../utils/textOffset'

export const MAX_AUTHOR_NOTE_LENGTH = 5000
export const AUTHOR_NOTE_WARN_LENGTH = 4800

export interface AuthorNotesPair {
  before: string
  after: string
}

export interface AuthorNotesConflict {
  currentRevision: number
  remoteBefore: string
  remoteAfter: string
}

/** 与后端存储一致：统一换行符为 \n，不额外删改用户有意保留的空白。 */
export function normalizeAuthorNoteLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n')
}

/** 按 Unicode 码点计算作话字符数（与后端 len(str) 一致）。 */
export function authorNoteLength(value: string): number {
  return codePointLength(normalizeAuthorNoteLineEndings(value))
}

export function authorNotesTooLong(pair: AuthorNotesPair): boolean {
  return authorNoteLength(pair.before) > MAX_AUTHOR_NOTE_LENGTH
    || authorNoteLength(pair.after) > MAX_AUTHOR_NOTE_LENGTH
}

export function authorNotesDirty(draft: AuthorNotesPair, saved: AuthorNotesPair): boolean {
  return normalizeAuthorNoteLineEndings(draft.before) !== normalizeAuthorNoteLineEndings(saved.before)
    || normalizeAuthorNoteLineEndings(draft.after) !== normalizeAuthorNoteLineEndings(saved.after)
}

/** 附笺折叠条的摘要文案（避免无意义中点堆砌）。 */
export function formatAuthorNotesSummary(before: string, after: string, readOnly: boolean): string {
  const beforeLen = authorNoteLength(before)
  const afterLen = authorNoteLength(after)
  if (beforeLen === 0 && afterLen === 0) return readOnly ? '暂无作者的话' : '未填写'
  if (beforeLen > 0 && afterLen > 0) return `前置 ${beforeLen} 字，后置 ${afterLen} 字`
  if (beforeLen > 0) return `前置 ${beforeLen} 字，未填后置`
  return `未填前置，后置 ${afterLen} 字`
}

/** 章节标题下方辅助行的纯文字锚点文案。 */
export function formatAuthorNotesAnchorLabel(before: string, after: string): string {
  const beforeLen = authorNoteLength(before)
  const afterLen = authorNoteLength(after)
  if (beforeLen === 0 && afterLen === 0) return '作者的话'
  return `作者的话（前 ${beforeLen} / 后 ${afterLen} 字）`
}

/** 解析 409 stale_author_note_revision 冲突载荷。 */
export function extractAuthorNotesConflict(error: unknown): AuthorNotesConflict | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const body = error.body
  if (!body || body.code !== 'stale_author_note_revision') return null
  const rev = body.current_author_note_revision
  const remoteBefore = body.author_note_before
  const remoteAfter = body.author_note_after
  if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) return null
  if (typeof remoteBefore !== 'string' || typeof remoteAfter !== 'string') return null
  return { currentRevision: rev, remoteBefore, remoteAfter }
}

/** 解析 409 stale_chapter_identity 冲突载荷。 */
export function isStaleChapterIdentityError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.body?.code === 'stale_chapter_identity'
}

/** 格式化本地双侧作话草稿，供冲突时一键复制到剪贴板。 */
export function formatLocalAuthorNotesBackup(before: string, after: string): string {
  const parts: string[] = []
  if (before) parts.push(`【前置作话】\n${before}`)
  if (after) parts.push(`【后置作话】\n${after}`)
  return parts.join('\n\n') || '（当前本地作话为空）'
}

export interface ChapterSavePlanInput {
  canEdit: boolean
  editorLocked: boolean
  actionLocked: boolean
  stuck: boolean
  batchLocked: boolean
  bodyDirty: boolean
  bodyComposing: boolean
  bodyReviewNeeded: boolean
  authorNotesDirty: boolean
}

export type ChapterSavePlan =
  | { kind: 'noop' }
  | { kind: 'composing' }
  | { kind: 'review' }
  | { kind: 'clean' }
  | { kind: 'save'; saveBody: boolean; saveNotes: boolean }

/** 规划章节编辑页保存动作（顶栏按钮与 Ctrl/⌘ + S 共用）：正文锁定期间仍允许独立保存未保存的作者的话。 */
export function planChapterSave(input: ChapterSavePlanInput): ChapterSavePlan {
  if (!input.canEdit) return { kind: 'noop' }
  const bodyCanSave = !input.editorLocked && !input.actionLocked && !input.stuck && !input.batchLocked
  const shouldSaveBody = bodyCanSave && input.bodyDirty
  const shouldSaveNotes = input.authorNotesDirty

  if (shouldSaveBody) {
    if (input.bodyComposing) return { kind: 'composing' }
    if (input.bodyReviewNeeded) return { kind: 'review' }
  }

  if (!shouldSaveBody && !shouldSaveNotes) {
    if (!bodyCanSave) return { kind: 'noop' }
    if (input.bodyComposing) return { kind: 'composing' }
    if (input.bodyReviewNeeded) return { kind: 'review' }
    return { kind: 'clean' }
  }

  return { kind: 'save', saveBody: shouldSaveBody, saveNotes: shouldSaveNotes }
}

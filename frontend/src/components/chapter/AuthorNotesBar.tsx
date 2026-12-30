import { DownOutlined, RightOutlined } from '@ant-design/icons'
import { Alert, App, Button, Input, Space, Typography } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { chapterApi } from '../../api/chapters'
import { errorMessage } from '../../api/client'
import type { ChapterAuthorNotesOut } from '../../api/types'
import { useAuthStore } from '../../stores/auth'
import { copyTextToClipboard } from '../../utils/clipboardCopy'
import EditorSaveStatus from '../editorDrafts/EditorSaveStatus'
import ManualCopyModal from '../ManualCopyModal'
import {
  AUTHOR_NOTE_WARN_LENGTH,
  MAX_AUTHOR_NOTE_LENGTH,
  authorNoteLength,
  authorNotesDirty,
  authorNotesTooLong,
  extractAuthorNotesConflict,
  formatAuthorNotesSummary,
  formatLocalAuthorNotesBackup,
  isStaleChapterIdentityError,
  normalizeAuthorNoteLineEndings,
  type AuthorNotesConflict,
} from './authorNotesState'

interface Props {
  projectId: number
  chapterId: number
  sceneId: number | undefined
  initialBefore: string
  initialAfter: string
  initialRevision: number
  canEdit: boolean
  canEditNow: () => boolean
  generating: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  focusSignal: number
  onSaved: (out: ChapterAuthorNotesOut) => void
  onDraftPreviewChange?: (before: string, after: string) => void
  onDirtyChange: (dirty: boolean) => void
  onSavingChange?: (saving: boolean) => void
  saveRef?: MutableRefObject<((opts?: { silent?: boolean }) => Promise<boolean>) | null>
  onReloadChapter?: () => void
}

const AUTOSAVE_DELAY_MS = 1000

/** 章节编辑页底部低干扰「作者附笺」：独立乐观锁保存、409 双版本对照、正文生成期仍可编辑。 */
export default function AuthorNotesBar({
  projectId,
  chapterId,
  sceneId,
  initialBefore,
  initialAfter,
  initialRevision,
  canEdit,
  canEditNow,
  generating,
  open,
  onOpenChange,
  focusSignal,
  onSaved,
  onDraftPreviewChange,
  onDirtyChange,
  onSavingChange,
  saveRef,
  onReloadChapter,
}: Props) {
  const { message } = App.useApp()
  const [before, setBefore] = useState(initialBefore)
  const [after, setAfter] = useState(initialAfter)
  const [saved, setSaved] = useState({ before: initialBefore, after: initialAfter, revision: initialRevision })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<AuthorNotesConflict | null>(null)
  const [staleIdentity, setStaleIdentity] = useState(false)
  const [manualCopyText, setManualCopyText] = useState<string | null>(null)

  const rootRef = useRef<HTMLElement>(null)
  const beforeInputRef = useRef<TextAreaRef>(null)
  const afterInputRef = useRef<TextAreaRef>(null)
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)
  const inFlightRef = useRef(false)
  const draftRef = useRef({ before, after })
  const savedRef = useRef(saved)

  useEffect(() => {
    draftRef.current = { before, after }
  }, [before, after])

  useEffect(() => {
    savedRef.current = saved
  }, [saved])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  const dirty = canEdit && authorNotesDirty({ before, after }, saved)
  const beforeLen = authorNoteLength(before)
  const afterLen = authorNoteLength(after)
  const tooLong = authorNotesTooLong({ before, after })

  // 服务端刷新章节时，仅在本地无未保存改动且无冲突/在途保存时同步最新基线。
  useEffect(() => {
    if (inFlightRef.current || conflict) return
    const currentDirty = authorNotesDirty(draftRef.current, savedRef.current)
    if (currentDirty) return
    if (initialRevision !== savedRef.current.revision || initialBefore !== savedRef.current.before || initialAfter !== savedRef.current.after) {
      setBefore(initialBefore)
      setAfter(initialAfter)
      setSaved({ before: initialBefore, after: initialAfter, revision: initialRevision })
    }
  }, [initialBefore, initialAfter, initialRevision, conflict])

  useEffect(() => {
    onDraftPreviewChange?.(before, after)
  }, [before, after, onDraftPreviewChange])

  useEffect(() => {
    onDirtyChange(canEdit && (dirty || conflict !== null || saving))
  }, [canEdit, dirty, conflict, saving, onDirtyChange])

  useEffect(() => {
    onSavingChange?.(saving)
    return () => { onSavingChange?.(false) }
  }, [saving, onSavingChange])

  useEffect(() => {
    if (focusSignal === 0) return
    rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    const timer = window.setTimeout(() => {
      const targetRef = !draftRef.current.before && draftRef.current.after ? afterInputRef : beforeInputRef
      targetRef.current?.focus()
    }, 60)
    return () => window.clearTimeout(timer)
  }, [focusSignal])

  const saveNotes = useCallback(async (explicit: boolean, overrideRevision?: number, silentSuccess = false): Promise<boolean> => {
    if (!canEdit || !canEditNow()) return false
    if (sceneId === undefined) {
      if (explicit) message.warning('正在读取场景信息，请稍后再保存作者的话。')
      return false
    }
    if (inFlightRef.current) return false
    const currentDraft = draftRef.current
    if (authorNotesTooLong(currentDraft)) {
      if (explicit) message.warning(`单侧作者的话最多 ${MAX_AUTHOR_NOTE_LENGTH} 字，请精简后再保存。`)
      return false
    }
    if (overrideRevision === undefined && !authorNotesDirty(currentDraft, savedRef.current)) {
      return true
    }

    const seq = ++requestSeqRef.current
    const controller = new AbortController()
    abortRef.current?.abort()
    abortRef.current = controller
    inFlightRef.current = true
    setSaving(true)
    setSaveError(null)

    const user = useAuthStore.getState().user
    const editorActor = user ? { id: user.id, createdAt: user.created_at } : undefined
    const isCurrent = () => mountedRef.current && !controller.signal.aborted && requestSeqRef.current === seq && canEditNow()
    const payload = {
      author_note_before: normalizeAuthorNoteLineEndings(currentDraft.before),
      author_note_after: normalizeAuthorNoteLineEndings(currentDraft.after),
      expected_author_note_revision: overrideRevision ?? savedRef.current.revision,
      expected_scene_id: sceneId,
    }

    try {
      const out = await chapterApi.saveAuthorNotes(projectId, chapterId, payload, {
        signal: controller.signal,
        isCurrent,
        editorActor,
      })
      if (!isCurrent()) return false
      const nextSaved = {
        before: out.author_note_before,
        after: out.author_note_after,
        revision: out.author_note_revision,
      }
      savedRef.current = nextSaved
      setSaved(nextSaved)
      setConflict(null)
      setStaleIdentity(false)
      setSaveError(null)
      onSaved(out)
      if (explicit && !silentSuccess) {
        message.success(overrideRevision !== undefined ? '已保留本地版本并覆盖保存' : '作者的话已保存')
      }
      return true
    } catch (err) {
      if (!isCurrent()) return false
      const parsedConflict = extractAuthorNotesConflict(err)
      if (parsedConflict) {
        setConflict(parsedConflict)
        setSaveError(null)
        onOpenChange(true)
        return false
      }
      if (isStaleChapterIdentityError(err)) {
        setStaleIdentity(true)
        setSaveError(errorMessage(err))
        onOpenChange(true)
        return false
      }
      const msg = errorMessage(err)
      setSaveError(msg)
      if (explicit) message.error(msg)
      return false
    } finally {
      if (requestSeqRef.current === seq) {
        inFlightRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    }
  }, [canEdit, canEditNow, sceneId, projectId, chapterId, onSaved, onOpenChange, message])

  useEffect(() => {
    if (!saveRef) return
    saveRef.current = async (opts) => {
      if (!canEdit) return true
      if (conflict || staleIdentity || tooLong) {
        onOpenChange(true)
        rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        return false
      }
      if (!authorNotesDirty(draftRef.current, savedRef.current)) return true
      return saveNotes(true, undefined, opts?.silent === true)
    }
    return () => { saveRef.current = null }
  }, [saveRef, canEdit, conflict, staleIdentity, tooLong, onOpenChange, saveNotes])

  // 1000ms 防抖自动保存（失败或存在冲突时暂停，等待用户编辑或显式重试）
  useEffect(() => {
    if (!canEdit || !dirty || tooLong || saving || conflict || staleIdentity || saveError || sceneId === undefined) return
    const timer = window.setTimeout(() => {
      void saveNotes(false)
    }, AUTOSAVE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [canEdit, dirty, tooLong, saving, conflict, staleIdentity, saveError, sceneId, before, after, saveNotes])

  const handleUseRemote = () => {
    if (!conflict) return
    const nextSaved = {
      before: conflict.remoteBefore,
      after: conflict.remoteAfter,
      revision: conflict.currentRevision,
    }
    setBefore(conflict.remoteBefore)
    setAfter(conflict.remoteAfter)
    savedRef.current = nextSaved
    setSaved(nextSaved)
    setConflict(null)
    setSaveError(null)
    onSaved({
      chapter_id: chapterId,
      author_note_before: conflict.remoteBefore,
      author_note_after: conflict.remoteAfter,
      author_note_revision: conflict.currentRevision,
      updated_at: new Date().toISOString(),
    })
    message.success('已采用服务端版本')
  }

  const handleCopyLocalDraft = async () => {
    const text = formatLocalAuthorNotesBackup(before, after)
    const result = await copyTextToClipboard(text)
    if (result.ok) message.success('已复制本地作话草稿')
    else setManualCopyText(text)
  }

  const syncState = !canEdit
    ? 'restricted'
    : saving
      ? 'saving'
      : conflict || staleIdentity
        ? 'review'
        : saveError
          ? 'error'
          : dirty
            ? 'pending'
            : 'saved'

  const summaryText = formatAuthorNotesSummary(before, after, !canEdit)
  const countClass = (len: number) => len > MAX_AUTHOR_NOTE_LENGTH
    ? 'author-notes-slip__count author-notes-slip__count--error'
    : len >= AUTHOR_NOTE_WARN_LENGTH
      ? 'author-notes-slip__count author-notes-slip__count--warn'
      : 'author-notes-slip__count'

  return (
    <section
      ref={rootRef}
      aria-label="作者的话"
      className={`author-notes-slip${conflict ? ' author-notes-slip--conflict' : ''}`}
    >
      <button
        type="button"
        className="author-notes-slip__toggle"
        aria-expanded={open}
        aria-controls="author-notes-panel"
        onClick={() => onOpenChange(!open)}
      >
        <span className="author-notes-slip__toggle-main">
          {open ? <DownOutlined className="author-notes-slip__caret" /> : <RightOutlined className="author-notes-slip__caret" />}
          <span className="author-notes-slip__title">作者的话</span>
          <span className="author-notes-slip__summary">{summaryText}</span>
        </span>
        <span className="author-notes-slip__toggle-side">
          <span className="author-notes-slip__scope">不计入正文字数与 AI 上下文</span>
          <span className="author-notes-slip__action">{open ? '收起' : '展开'}</span>
        </span>
      </button>

      {open && (
        <div id="author-notes-panel" className="author-notes-slip__body">
          {conflict && (
            <Alert
              type="warning"
              showIcon
              message="作者的话已在别处更新，请核对后重试"
              description={
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <div className="author-notes-slip__conflict-grid">
                    <div className="author-notes-slip__conflict-box">
                      <Typography.Text strong>服务端版本（第 {conflict.currentRevision} 版）</Typography.Text>
                      <div className="author-notes-slip__conflict-item">
                        <span className="author-notes-slip__conflict-label">前置作话：</span>
                        <span>{conflict.remoteBefore || '（空）'}</span>
                      </div>
                      <div className="author-notes-slip__conflict-item">
                        <span className="author-notes-slip__conflict-label">后置作话：</span>
                        <span>{conflict.remoteAfter || '（空）'}</span>
                      </div>
                    </div>
                    <div className="author-notes-slip__conflict-box">
                      <Typography.Text strong>本地版本</Typography.Text>
                      <div className="author-notes-slip__conflict-item">
                        <span className="author-notes-slip__conflict-label">前置作话：</span>
                        <span>{before || '（空）'}</span>
                      </div>
                      <div className="author-notes-slip__conflict-item">
                        <span className="author-notes-slip__conflict-label">后置作话：</span>
                        <span>{after || '（空）'}</span>
                      </div>
                    </div>
                  </div>
                  <Space wrap>
                    <Button
                      size="small"
                      type="primary"
                      loading={saving}
                      disabled={tooLong || !canEdit || sceneId === undefined}
                      onClick={() => void saveNotes(true, conflict.currentRevision)}
                    >
                      保留本地并覆盖
                    </Button>
                    <Button size="small" disabled={saving} onClick={handleUseRemote}>
                      采用服务端版本
                    </Button>
                    <Button size="small" disabled={saving} onClick={() => void handleCopyLocalDraft()}>
                      复制本地草稿
                    </Button>
                  </Space>
                </Space>
              }
            />
          )}

          {staleIdentity && (
            <Alert
              type="warning"
              showIcon
              message="当前章节身份已变更，请刷新章节后再保存作者的话。"
              action={
                <Button size="small" onClick={() => (onReloadChapter ? onReloadChapter() : window.location.reload())}>
                  刷新章节
                </Button>
              }
            />
          )}

          <div className="author-notes-slip__grid">
            <div className="author-notes-slip__field">
              <label htmlFor="author-note-before" className="author-notes-slip__label">
                前置作话（发书时置于正文前）
              </label>
              <Input.TextArea
                id="author-note-before"
                ref={beforeInputRef}
                className="author-notes-slip__textarea"
                value={before}
                readOnly={!canEdit}
                placeholder={canEdit ? '给读者的开篇说明、加更通知或防剧透提示…' : '暂无前置作话'}
                autoSize={{ minRows: 3, maxRows: 8 }}
                onChange={(e) => {
                  if (!canEdit) return
                  setBefore(e.target.value)
                  if (saveError) setSaveError(null)
                }}
              />
              <div className={countClass(beforeLen)}>
                {beforeLen} / {MAX_AUTHOR_NOTE_LENGTH} 字
                {beforeLen > MAX_AUTHOR_NOTE_LENGTH ? '（已超出上限，请精简后再保存）' : ''}
              </div>
            </div>

            <div className="author-notes-slip__field">
              <label htmlFor="author-note-after" className="author-notes-slip__label">
                后置作话（发书时置于正文后）
              </label>
              <Input.TextArea
                id="author-note-after"
                ref={afterInputRef}
                className="author-notes-slip__textarea"
                value={after}
                readOnly={!canEdit}
                placeholder={canEdit ? '求月票、下章预告、设定彩蛋或互动留言…' : '暂无后置作话'}
                autoSize={{ minRows: 3, maxRows: 8 }}
                onChange={(e) => {
                  if (!canEdit) return
                  setAfter(e.target.value)
                  if (saveError) setSaveError(null)
                }}
              />
              <div className={countClass(afterLen)}>
                {afterLen} / {MAX_AUTHOR_NOTE_LENGTH} 字
                {afterLen > MAX_AUTHOR_NOTE_LENGTH ? '（已超出上限，请精简后再保存）' : ''}
              </div>
            </div>
          </div>

          <div className="author-notes-slip__footer">
            <div className="author-notes-slip__status">
              <EditorSaveStatus
                sync={syncState}
                notice={saveError ?? (canEdit && generating ? '正文生成期间，仍可独立编辑与保存作者的话。' : undefined)}
                onRetry={canEdit && saveError && !staleIdentity && !tooLong ? () => void saveNotes(true) : undefined}
                disabled={saving || sceneId === undefined}
              />
            </div>
            {canEdit && (
              <Button
                size="small"
                type="primary"
                className="author-notes-slip__save-btn"
                loading={saving}
                disabled={!dirty || tooLong || !!conflict || staleIdentity || sceneId === undefined}
                onClick={() => void saveNotes(true)}
              >
                保存作者的话
              </Button>
            )}
          </div>
        </div>
      )}

      <ManualCopyModal
        open={manualCopyText !== null}
        title="手动复制本地作话草稿"
        text={manualCopyText ?? ''}
        onClose={() => setManualCopyText(null)}
      />
    </section>
  )
}

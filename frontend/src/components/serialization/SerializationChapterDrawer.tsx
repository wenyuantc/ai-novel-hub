import { DownOutlined, RightOutlined } from '@ant-design/icons'
import { Alert, App, Button, Drawer, Form, Input, Popconfirm, Select, Space, Spin, Tabs, Tag, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { chapterApi } from '../../api/chapters'
import { currentRequestGeneration, errorMessage } from '../../api/client'
import type { ChapterAuthorNotesOut } from '../../api/types'
import {
  serializationApi,
  type PreflightHit,
  type PreflightPage,
  type SerializationChapter,
  type SerializationDraft,
  type SerializationEntryUpdate,
  type SerializationFinalizeRequest,
  type SerializationPublishRequest,
  type SerializationRequestOptions,
} from '../../api/serialization'
import { useMentionQuery } from '../../hooks/useMentionQuery'
import { useProjectAccess } from '../../hooks/useProjectAccess'
import { useAuthStore } from '../../stores/auth'
import {
  AUTHOR_NOTE_WARN_LENGTH,
  MAX_AUTHOR_NOTE_LENGTH,
  authorNoteLength,
  authorNotesDirty,
  authorNotesTooLong,
  extractAuthorNotesConflict,
  formatAuthorNotesSummary,
  isStaleChapterIdentityError,
  normalizeAuthorNoteLineEndings,
  type AuthorNotesConflict,
} from '../chapter/authorNotesState'
import { EDITORIAL_LABEL } from './calendarModel'
import PlatformCopyPanel from './PlatformCopyPanel'
import {
  evaluateFinalizeLock,
  nextAuthorNotesBaseline,
  onlyAuthorNotesChanged,
  type AuthorNotesBaseline,
} from './preflightLabels'
import { beijingMinute, manuscriptTitle, publicationRequest } from './serializationForm'
import SerializationManuscript, { type Manuscript } from './SerializationManuscript'
import SerializationPreflightReview from './SerializationPreflightReview'
import { useSerializationAction } from './useSerializationAction'

type Submission = { kind: 'finalize'; body: SerializationFinalizeRequest } | { kind: 'publish'; body: SerializationPublishRequest }
interface Review { submission: Submission; page: PreflightPage; stale: boolean }

interface Props {
  projectId: number; chapterId: number; canEdit: boolean; canExport: boolean
  onChanged: () => void; onClose: () => void; onPublication?: (id: number) => void
}

function ScheduleForm({ chapter, sceneId, busy, submit }: {
  chapter: SerializationChapter; sceneId: number; busy: boolean; submit: (body: SerializationEntryUpdate) => void
}) {
  const [stage, setStage] = useState(chapter.stage)
  const [date, setDate] = useState(chapter.planned_date ?? '')
  const changed = stage !== chapter.stage || (date || null) !== chapter.planned_date
  const save = () => {
    const body: SerializationEntryUpdate = { expected_revision: chapter.revision, expected_scene_id: sceneId }
    if (stage !== chapter.stage && stage !== 'final') body.stage = stage
    if ((date || null) !== chapter.planned_date) body.planned_date = date || null
    if (changed) submit(body)
  }
  const button = <Button type="primary" loading={busy} disabled={!changed} onClick={chapter.stage === 'final' && stage !== 'final' ? undefined : save}>保存编辑状态与排期</Button>
  return <Form layout="vertical">
    <Form.Item label="编辑状态" htmlFor="serial-stage">
      <Select id="serial-stage" value={stage} disabled={busy} onChange={setStage} options={[
        { value: 'revision', label: '待修订' }, { value: 'proofreading', label: '待校对' },
        ...(chapter.stage === 'final' ? [{ value: 'final', label: '定稿' }] : []),
      ]} />
    </Form.Item>
    <Form.Item label="计划发布日期（北京时间）" htmlFor="serial-plan">
      <Space.Compact style={{ maxWidth: '100%' }}>
        <Input type="date" id="serial-plan" value={date} onChange={(event) => setDate(event.target.value)} disabled={busy} />
        <Button disabled={busy || !date} onClick={() => setDate('')}>清除</Button>
      </Space.Compact>
    </Form.Item>
    {chapter.stage === 'final' && stage !== 'final'
      ? <Popconfirm title="撤下这章的待发定稿？" description="已发布的记录仍保留。重新定稿后可再次作为待发稿。"
        okText="撤下并保存" cancelText="取消" onConfirm={save}>{button}</Popconfirm> : button}
  </Form>
}

interface InlineAuthorNotesProps {
  projectId: number
  chapterId: number
  sceneId: number
  draft: SerializationDraft
  disabled: boolean
  canEditNow: () => boolean
  onSaved: (out: ChapterAuthorNotesOut) => void
  onReload: () => void
  onDirtyChange: (dirty: boolean) => void
}

/** 确认定稿页签内联作话维护区：默认折叠，独立调用作话接口保存并即时同步本地基线。 */
function InlineDraftAuthorNotes({
  projectId,
  chapterId,
  sceneId,
  draft,
  disabled,
  canEditNow,
  onSaved,
  onReload,
  onDirtyChange,
}: InlineAuthorNotesProps) {
  const { message } = App.useApp()
  const incomingBefore = draft.author_note_before ?? ''
  const incomingAfter = draft.author_note_after ?? ''
  const incomingRevision = draft.author_note_revision ?? 0

  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState<AuthorNotesBaseline>(() => ({
    before: incomingBefore,
    after: incomingAfter,
    revision: incomingRevision,
  }))
  const [before, setBefore] = useState(incomingBefore)
  const [after, setAfter] = useState(incomingAfter)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<AuthorNotesConflict | null>(null)
  const [staleIdentity, setStaleIdentity] = useState(false)

  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)
  const seqRef = useRef(0)
  const savingRef = useRef(false)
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
      onDirtyChange(false)
    }
  }, [onDirtyChange])

  // 仅当外部草稿不滞后于本地已保存基线、且本地无未保存改动/冲突/在途保存时同步外部基线。
  useEffect(() => {
    const currentSaved = savedRef.current
    const currentDirty = authorNotesDirty(draftRef.current, currentSaved)
    const next = nextAuthorNotesBaseline(
      currentSaved,
      { before: incomingBefore, after: incomingAfter, revision: incomingRevision },
      { dirty: currentDirty, saving: savingRef.current, hasConflict: conflict !== null },
    )
    if (next !== currentSaved) {
      savedRef.current = next
      setSaved(next)
      setBefore(next.before)
      setAfter(next.after)
    }
  }, [incomingBefore, incomingAfter, incomingRevision, conflict])

  const dirty = authorNotesDirty({ before, after }, saved)
  const beforeLen = authorNoteLength(before)
  const afterLen = authorNoteLength(after)
  const tooLong = authorNotesTooLong({ before, after })

  useEffect(() => {
    onDirtyChange(dirty || conflict !== null || saving)
  }, [dirty, conflict, saving, onDirtyChange])

  const save = async (overrideRevision?: number) => {
    if (!canEditNow() || savingRef.current || tooLong) return
    const seq = ++seqRef.current
    const controller = new AbortController()
    abortRef.current?.abort()
    abortRef.current = controller
    const generation = currentRequestGeneration()
    const actor = useAuthStore.getState().user
    const isCurrent = () => mountedRef.current
      && !controller.signal.aborted
      && seqRef.current === seq
      && canEditNow()
      && generation === currentRequestGeneration()

    savingRef.current = true
    setSaving(true)
    setError('')
    try {
      const out = await chapterApi.saveAuthorNotes(
        projectId,
        chapterId,
        {
          author_note_before: normalizeAuthorNoteLineEndings(draftRef.current.before),
          author_note_after: normalizeAuthorNoteLineEndings(draftRef.current.after),
          expected_author_note_revision: overrideRevision ?? savedRef.current.revision,
          expected_scene_id: sceneId,
        },
        {
          signal: controller.signal,
          isCurrent,
          editorActor: actor ? { id: actor.id, createdAt: actor.created_at } : undefined,
        },
      )
      if (!isCurrent()) return
      const nextSaved: AuthorNotesBaseline = {
        before: out.author_note_before,
        after: out.author_note_after,
        revision: out.author_note_revision,
      }
      savedRef.current = nextSaved
      setSaved(nextSaved)
      setConflict(null)
      setStaleIdentity(false)
      message.success('作者的话已保存')
      onSaved(out)
    } catch (err) {
      if (!isCurrent()) return
      const parsedConflict = extractAuthorNotesConflict(err)
      if (parsedConflict) {
        setConflict(parsedConflict)
        setError('')
        return
      }
      if (isStaleChapterIdentityError(err)) {
        setStaleIdentity(true)
      }
      setError(errorMessage(err))
    } finally {
      if (seqRef.current === seq) {
        savingRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    }
  }

  const countClass = (len: number) => len > MAX_AUTHOR_NOTE_LENGTH
    ? 'serialization-inline-notes__count serialization-inline-notes__count--error'
    : len >= AUTHOR_NOTE_WARN_LENGTH
      ? 'serialization-inline-notes__count serialization-inline-notes__count--warn'
      : 'serialization-inline-notes__count'

  return (
    <section className="serialization-inline-notes" aria-label="编辑本章作者的话">
      <button
        type="button"
        className="serialization-inline-notes__toggle"
        aria-expanded={open}
        aria-controls="serialization-inline-notes-body"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="serialization-inline-notes__toggle-main">
          {open ? <DownOutlined /> : <RightOutlined />}
          <strong>编辑本章作者的话</strong>
          <span className="serialization-inline-notes__summary">{formatAuthorNotesSummary(before, after, false)}</span>
        </span>
        <span className="serialization-inline-notes__action">{open ? '收起' : '展开'}</span>
      </button>

      {open && (
        <div id="serialization-inline-notes-body" className="serialization-inline-notes__body">
          {conflict && (
            <Alert
              type="warning"
              showIcon
              message="作者的话已在别处更新，请核对后重试"
              description={
                <Space direction="vertical" size={6} style={{ width: '100%' }}>
                  <Typography.Text>服务端前置：{conflict.remoteBefore || '（空）'}</Typography.Text>
                  <Typography.Text>服务端后置：{conflict.remoteAfter || '（空）'}</Typography.Text>
                  <Space wrap>
                    <Button size="small" type="primary" loading={saving} disabled={tooLong || disabled} onClick={() => void save(conflict.currentRevision)}>
                      保留本地并覆盖
                    </Button>
                    <Button size="small" disabled={saving} onClick={onReload}>
                      刷新最新草稿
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
              message="章节身份已变更，请刷新草稿后重试。"
              action={<Button size="small" onClick={onReload}>刷新草稿</Button>}
            />
          )}
          {error && !conflict && !staleIdentity && <Alert type="error" showIcon message={error} />}

          <div className="serialization-inline-notes__field">
            <label htmlFor="serial-note-before">前置作话（置于正文前）</label>
            <Input.TextArea
              id="serial-note-before"
              value={before}
              disabled={disabled || saving}
              autoSize={{ minRows: 2, maxRows: 6 }}
              placeholder="留空表示无前置作话"
              onChange={(e) => { setBefore(e.target.value); if (error) setError('') }}
            />
            <span className={countClass(beforeLen)}>{beforeLen} / {MAX_AUTHOR_NOTE_LENGTH} 字</span>
          </div>

          <div className="serialization-inline-notes__field">
            <label htmlFor="serial-note-after">后置作话（置于正文后）</label>
            <Input.TextArea
              id="serial-note-after"
              value={after}
              disabled={disabled || saving}
              autoSize={{ minRows: 2, maxRows: 6 }}
              placeholder="留空表示无后置作话"
              onChange={(e) => { setAfter(e.target.value); if (error) setError('') }}
            />
            <span className={countClass(afterLen)}>{afterLen} / {MAX_AUTHOR_NOTE_LENGTH} 字</span>
          </div>

          <Space wrap>
            <Button
              size="small"
              type="primary"
              loading={saving}
              disabled={disabled || !dirty || tooLong || !!conflict || staleIdentity}
              onClick={() => void save()}
            >
              保存作者的话
            </Button>
            {dirty && (
              <Button
                size="small"
                disabled={saving}
                onClick={() => {
                  setBefore(saved.before)
                  setAfter(saved.after)
                  setConflict(null)
                  setError('')
                }}
              >
                撤销未保存修改
              </Button>
            )}
          </Space>
        </div>
      )}
    </section>
  )
}

export default function SerializationChapterDrawer({ projectId, chapterId, canEdit, canExport, onClose, onChanged, onPublication }: Props) {
  const { message } = App.useApp()
  const { canRead, canReadNow, canEditNow, canExportNow } = useProjectAccess(projectId)
  const [tab, setTab] = useState('schedule')
  const [editionId, setEditionId] = useState<number>()
  const [channel, setChannel] = useState('')
  const [publishTime, setPublishTime] = useState(() => beijingMinute())
  const [lastPublication, setLastPublication] = useState<number>()
  const intent = useRef<SerializationPublishRequest | null>(null)
  const [review, setReview] = useState<Review>()
  const [copyHit, setCopyHit] = useState<PreflightHit>()
  const [inlineNotesDirty, setInlineNotesDirty] = useState(false)
  const [pendingNoteRevision, setPendingNoteRevision] = useState<number | null>(null)
  const [formError, setFormError] = useState('')
  const load = useCallback((signal: AbortSignal) => serializationApi.chapter(projectId, chapterId, editionId,
    { signal, isCurrent: canReadNow }), [projectId, chapterId, editionId, canReadNow])
  const query = useMentionQuery(projectId, `serialization-chapter:${chapterId}:${editionId ?? 'latest'}`, load, canRead)
  const write = useSerializationAction(canEditNow)
  const download = useSerializationAction(canExportNow)
  const busy = write.busy || download.busy
  const data = query.data
  const chapter = data?.chapter
  const draft = data?.draft
  const edition = data?.edition
  const refresh = () => { setReview(undefined); setCopyHit(undefined); query.reload() }
  const changed = () => { setEditionId(undefined); refresh(); onChanged() }
  const submit = (submission: Submission, token?: string, offset?: number) => {
    const send = (opts: SerializationRequestOptions, pageOffset?: number) => {
      const confirmation = token ? { confirmation_token: token } : {}
      if (submission.kind === 'finalize') {
        return serializationApi.finalize(projectId, chapterId, { ...submission.body, ...confirmation }, opts, pageOffset)
      }
      return serializationApi.publish(projectId, chapterId, { ...submission.body, ...confirmation }, opts, pageOffset)
    }
    void write.run(async (opts) => {
      let result = await send(opts, offset)
      const replaced = result.kind === 'review' && !!review && review.page.confirmation_token !== result.page.confirmation_token
      if (replaced && offset && opts.isCurrent()) result = await send(opts, 0)
      return { result, replaced }
    }, ({ result, replaced }) => {
      if (result.kind === 'review') {
        setReview({ submission, page: result.page, stale: result.stale || replaced })
        return
      }
      if ('seq' in result.result) {
        message.success(`已确认定稿 v${result.result.seq}`)
        setTab('publish')
      } else {
        intent.current = null
        setChannel('')
        setLastPublication(result.result.id)
        message.success('已登记发布')
      }
      changed()
    }, refresh)
  }
  const finalizeLock = evaluateFinalizeLock({
    hasBodyContent: Boolean(draft?.content.trim()),
    inlineNotesDirty,
    queryLoading: query.loading,
    draftNoteRevision: draft?.author_note_revision,
    pendingNoteRevision,
  })
  const finalize = () => {
    if (!data || !chapter || !draft) return
    if (finalizeLock.locked) {
      if (finalizeLock.reason === 'unsaved_notes') message.warning('请先保存作者的话再定稿')
      else if (finalizeLock.reason === 'syncing_notes' || finalizeLock.reason === 'loading') message.info('正在同步最新草稿指纹，请稍候…')
      return
    }
    submit({ kind: 'finalize', body: {
      expected_revision: chapter.revision, expected_scene_id: data.scene_id,
      expected_content_revision: draft.content_revision, expected_fingerprint: draft.fingerprint,
    } })
  }
  const publish = () => {
    if (!chapter || !edition || review || busy) return
    let request: SerializationPublishRequest
    try {
      request = publicationRequest(intent.current, chapter.revision, edition.id, channel, publishTime)
    } catch (err) {
      setFormError(errorMessage(err))
      return
    }
    intent.current = request
    setFormError('')
    submit({ kind: 'publish', body: request })
  }
  const manuscriptPreview = (kind: Submission['kind'], manuscript: Manuscript, hit?: PreflightHit, snapshotBadge = false) =>
    canEdit && review?.submission.kind === kind
      ? <SerializationPreflightReview key={`${review.page.confirmation_token}:${review.page.offset}`}
        projectId={projectId} chapterId={chapterId} manuscript={manuscript} page={review.page} stale={review.stale}
        busy={busy} actionLabel={kind === 'finalize' ? '定稿' : '登记发布'}
        target={review.submission.kind === 'publish' ? `定稿 v${edition?.seq} · ${review.submission.body.channel}` : '当前已保存草稿'}
        onPage={(offset) => submit(review.submission, undefined, offset)}
        onConfirm={() => submit(review.submission, review.page.confirmation_token)} onCancel={() => setReview(undefined)} />
      : <SerializationManuscript projectId={projectId} manuscript={manuscript} hit={hit} snapshotBadge={snapshotBadge} />

  const schedule = data && chapter && (canEdit
    ? <ScheduleForm key={`${data.scene_id}:${chapter.revision}`} chapter={chapter} sceneId={data.scene_id} busy={write.busy} submit={(body) => {
      void write.run((opts) => serializationApi.updateEntry(projectId, chapterId, body, opts), () => {
        message.success('编辑状态与排期已保存'); changed()
      }, refresh)
    }} /> : <Typography.Text>计划发布日期：{chapter.planned_date || '未排期'}</Typography.Text>)

  const finalizePanel = <Space direction="vertical" size="middle" style={{ width: '100%' }}>
    {draft ? manuscriptPreview('finalize', draft)
      : <Alert
        type="info"
        showIcon
        message="当前正文仍在生成，完成后可以预览并定稿。"
        description="正文生成期间可前往章节编辑页维护作者的话。"
      />}
    {canEdit && data && draft && !review && (
      <InlineDraftAuthorNotes
        key={`${chapterId}:${data.scene_id}`}
        projectId={projectId}
        chapterId={chapterId}
        sceneId={data.scene_id}
        draft={draft}
        disabled={busy}
        canEditNow={canEditNow}
        onSaved={(out) => {
          setPendingNoteRevision((prev) => (prev === null || out.author_note_revision > prev ? out.author_note_revision : prev))
          refresh()
          onChanged()
        }}
        onReload={refresh}
        onDirtyChange={setInlineNotesDirty}
      />
    )}
    {canEdit && draft && !review && finalizeLock.reason === 'unsaved_notes' && (
      <Alert type="warning" showIcon message="请先保存作者的话再定稿" />
    )}
    {canEdit && draft && !review && finalizeLock.reason === 'syncing_notes' && (
      <Alert type="info" showIcon message="正在同步最新草稿指纹，请稍候…" />
    )}
    {canEdit && draft && !review && <Button type="primary" loading={write.busy} disabled={finalizeLock.locked} onClick={finalize}>
      {chapter?.stage === 'final' ? '将当前草稿重新定稿' : '确认当前草稿为定稿'}
    </Button>}
  </Space>

  const draftChangedMessage = edition && chapter && data?.draft_changed
    ? edition.id === chapter.latest_edition_id
      ? (draft && onlyAuthorNotesChanged(edition, draft)
        ? '当前草稿的作者的话有修改，本次登记使用下方定稿快照。'
        : '当前草稿有修改，本次登记使用下方定稿原文。')
      : '所选稿次与当前草稿有差异，本次登记使用下方原文。'
    : ''

  const publishPanel = data && <Space direction="vertical" size="middle" style={{ width: '100%' }}>
    {data.editions.length > 0 && <Form.Item label="发布稿次" htmlFor="serial-edition" layout="vertical" style={{ marginBottom: 0 }}>
      <Select id="serial-edition" disabled={busy} value={edition?.id} placeholder="选择已确认的稿次"
        options={data.editions.map((item) => ({ value: item.id, label: `定稿 v${item.seq} · ${manuscriptTitle(item)}` }))}
        onChange={(id) => { setEditionId(id); setReview(undefined); setCopyHit(undefined); setFormError(''); write.clearError(); download.clearError() }} />
    </Form.Item>}
    {edition ? <>
      {draftChangedMessage && <Alert type="warning" showIcon message={draftChangedMessage} />}
      {manuscriptPreview('publish', edition, copyHit, true)}
      {canExport && !review && (
        <>
          <PlatformCopyPanel
            key={edition.id}
            projectId={projectId}
            chapterId={chapterId}
            edition={edition}
            canExportNow={canExportNow}
            onPreflight={(offset, opts) => serializationApi.preflightEdition(projectId, chapterId, edition.id, offset, opts)}
            onFocusHit={setCopyHit}
            extraActions={
              <Button size="small" loading={download.busy} disabled={write.busy} onClick={() => {
                void download.run((opts) => serializationApi.downloadEdition(projectId, chapterId, edition.id, opts),
                  (file) => { if (file) message.success(`已下载 ${file.filename}`) })
              }}>
                导出定稿 v{edition.seq}（TXT）
              </Button>
            }
          />
          {download.error && <Alert type="error" showIcon message={download.error} />}
        </>
      )}
      {canEdit && <Form layout="vertical" onFinish={publish} disabled={busy}>
        <Form.Item label="发布平台" htmlFor="serial-channel">
          <Input id="serial-channel" value={channel} placeholder="例如：起点中文网" onChange={(e) => { setChannel(e.target.value); setReview(undefined) }} />
        </Form.Item>
        <Form.Item label="实际发布时间（北京时间）" htmlFor="serial-time">
          <Input id="serial-time" type="datetime-local" value={publishTime} onChange={(e) => { setPublishTime(e.target.value); setReview(undefined) }} />
        </Form.Item>
        {formError && <Alert type="error" showIcon message={formError} style={{ marginBottom: 12 }} />}
        {!review && <Button type="primary" htmlType="submit" loading={write.busy} disabled={!channel.trim() || !publishTime}>
          登记发布 v{edition.seq}
        </Button>}
      </Form>}
    </> : <Alert type="info" showIcon message={canEdit ? '请先在“确认定稿”中核对正文并定稿。' : '暂无可查看的定稿。'} />}
    {lastPublication && onPublication && <Button onClick={() => onPublication(lastPublication)}>查看刚登记的发布原稿</Button>}
  </Space>
  return <Drawer open title={chapter ? manuscriptTitle(chapter) : '章节连载详情'} onClose={onClose} width={740}>
    {write.error && <Alert type="error" showIcon message={write.error} style={{ marginBottom: 12 }} />}
    {query.loading && <Spin aria-label="正在读取章节" />}
    {query.error && <Alert type="error" showIcon message={query.error} action={<Button onClick={refresh}>重新读取</Button>} />}
    {chapter && <>
      <Space wrap><Tag>{EDITORIAL_LABEL[chapter.stage]}</Tag>{chapter.is_published && <Tag color="green">已发布</Tag>}</Space>
      <Tabs activeKey={tab} onChange={(key) => { if (!busy) { setTab(key); setReview(undefined); setCopyHit(undefined); write.clearError() } }} items={[
        { key: 'schedule', label: '编辑与排期', children: schedule },
        { key: 'finalize', label: canEdit ? '确认定稿' : '当前草稿', children: finalizePanel },
        { key: 'publish', label: canEdit ? '登记发布' : '已确认稿件', children: publishPanel },
      ]} />
    </>}
  </Drawer>
}

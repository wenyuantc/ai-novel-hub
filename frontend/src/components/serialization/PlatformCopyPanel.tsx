import { CopyOutlined, DownOutlined, RightOutlined } from '@ant-design/icons'
import { Alert, App, Button, Checkbox, Pagination, Select, Space, Tag } from 'antd'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { countWords } from '../../api/chapters'
import { currentRequestGeneration } from '../../api/client'
import type {
  EditionPreflightOut,
  PreflightHit,
  SerializationEdition,
  SerializationRequestOptions,
} from '../../api/serialization'
import { useAuthStore } from '../../stores/auth'
import { copyTextToClipboard } from '../../utils/clipboardCopy'
import {
  PLATFORM_PRESETS,
  PLATFORM_PRESET_LIST,
  QUOTE_STYLE_OPTIONS,
  defaultTypesettingRule,
  describeTypesettingRule,
  formatAuthorNote,
  formatManuscriptForPlatform,
  readTypesettingPrefs,
  renderWhitespaceMarkers,
  resolveTypesettingRule,
  saveTypesettingPrefs,
  type PlatformPresetKey,
  type QuoteStyle,
  type TypesettingPrefs,
  type TypesettingRule,
} from '../../utils/platformTypesetting'
import ManualCopyModal from '../ManualCopyModal'
import {
  PREFLIGHT_FIELD_LABELS,
  copyPreflightCacheKey,
  formatChapterTitleForCopy,
  shouldAutoPassCopyPreflight,
} from './preflightLabels'

export type CopyTarget = 'body' | 'title' | 'note_before' | 'note_after'

interface Props {
  projectId: number
  chapterId: number | null
  edition: SerializationEdition
  canExportNow: () => boolean
  onPreflight: (offset: number, opts: SerializationRequestOptions) => Promise<EditionPreflightOut>
  onFocusHit?: (hit: PreflightHit | undefined) => void
  extraActions?: ReactNode
}

interface PendingReview {
  editionId: number
  target: CopyTarget
  preflight: EditionPreflightOut
}

const COPY_TARGET_TITLES: Record<CopyTarget, string> = {
  body: '手动复制排版正文',
  title: '手动复制章名',
  note_before: '手动复制前置作话',
  note_after: '手动复制后置作话',
}

/** 连载抽屉复用的多平台无损排版与一键复制台：支持 6 预设、本地记忆、复制前只读敏感词预检与剪贴板降级。 */
export default function PlatformCopyPanel({
  projectId,
  chapterId,
  edition,
  canExportNow,
  onPreflight,
  onFocusHit,
  extraActions,
}: Props) {
  const { message } = App.useApp()
  const userId = useAuthStore((s) => s.user?.id)
  const prefsScopeKey = `${userId ?? 'anon'}:${projectId}`
  const [prefsState, setPrefsState] = useState<{ scopeKey: string; prefs: TypesettingPrefs }>(() => ({
    scopeKey: prefsScopeKey,
    prefs: readTypesettingPrefs(userId, projectId),
  }))
  const prefs = prefsState.scopeKey === prefsScopeKey ? prefsState.prefs : readTypesettingPrefs(userId, projectId)

  const [previewOpen, setPreviewOpen] = useState(false)
  const [showMarkers, setShowMarkers] = useState(false)
  const [checkingTarget, setCheckingTarget] = useState<CopyTarget | null>(null)
  const [pagingReview, setPagingReview] = useState(false)
  const [preflightErrorState, setPreflightErrorState] = useState<{ editionId: number; text: string } | null>(null)
  const [pendingReviewState, setPendingReviewState] = useState<PendingReview | null>(null)
  const [statusNoticeState, setStatusNoticeState] = useState<{ editionId: number; text: string } | null>(null)
  const [manualCopy, setManualCopy] = useState<{ title: string; text: string } | null>(null)
  const preflightError = preflightErrorState?.editionId === edition.id ? preflightErrorState.text : ''
  const pendingReview = pendingReviewState?.editionId === edition.id ? pendingReviewState : null
  const statusNotice = statusNoticeState?.editionId === edition.id ? statusNoticeState.text : ''

  const approvedKeysRef = useRef<Set<string>>(new Set())
  const abortRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  // 切换账号时清空本会话放行记忆，防止不同账号的个人词表互相影响。
  useEffect(() => {
    approvedKeysRef.current.clear()
  }, [userId])

  // 切换稿次时中止上一稿次的在途预检请求并清理原文定位高亮。
  useEffect(() => {
    const onFocus = onFocusHit
    return () => {
      abortRef.current?.abort()
      requestSeqRef.current += 1
      onFocus?.(undefined)
    }
  }, [edition.id, onFocusHit])

  const updatePrefs = (next: TypesettingPrefs) => {
    setPrefsState({ scopeKey: prefsScopeKey, prefs: next })
    saveTypesettingPrefs(userId, projectId, next)
  }

  const setPreset = (preset: PlatformPresetKey) => {
    updatePrefs({ ...prefs, preset })
  }

  const updateCustomRule = (patch: Partial<TypesettingRule>) => {
    updatePrefs({ ...prefs, preset: 'custom', customRule: { ...prefs.customRule, ...patch } })
  }

  const rule = useMemo(() => resolveTypesettingRule(prefs), [prefs])
  const presetLabel = PLATFORM_PRESETS[prefs.preset].label
  const formattedBody = useMemo(
    () => formatManuscriptForPlatform(edition.content, rule, edition.blocks),
    [edition.content, edition.blocks, rule],
  )
  const formattedWordCount = useMemo(() => countWords(formattedBody), [formattedBody])
  const titleText = useMemo(
    () => formatChapterTitleForCopy(edition.chapter_no, edition.title),
    [edition.chapter_no, edition.title],
  )
  const beforeNote = useMemo(() => formatAuthorNote(edition.author_note_before ?? ''), [edition.author_note_before])
  const afterNote = useMemo(() => formatAuthorNote(edition.author_note_after ?? ''), [edition.author_note_after])
  const hasAnyNote = beforeNote.length > 0 || afterNote.length > 0
  const previewDisplay = useMemo(
    () => (showMarkers ? renderWhitespaceMarkers(formattedBody) : formattedBody),
    [showMarkers, formattedBody],
  )

  const performCopy = async (target: CopyTarget) => {
    let text: string
    let successText: string
    if (target === 'body') {
      text = formattedBody
      successText = `已按${presetLabel}排版复制 ${formattedWordCount.toLocaleString()} 字`
    } else if (target === 'title') {
      text = titleText
      successText = '已复制章名'
    } else if (target === 'note_before') {
      text = beforeNote
      successText = '已复制前置作话'
    } else {
      text = afterNote
      successText = '已复制后置作话'
    }
    const result = await copyTextToClipboard(text)
    if (!mountedRef.current) return
    if (result.ok) {
      setStatusNoticeState({ editionId: edition.id, text: successText })
      message.success(successText)
    } else {
      setManualCopy({ title: COPY_TARGET_TITLES[target], text })
    }
  }

  const runPreflight = async (target: CopyTarget, offset: number, forPaging: boolean) => {
    if (!canExportNow()) return
    if (checkingTarget !== null || pagingReview) return

    const seq = ++requestSeqRef.current
    const controller = new AbortController()
    abortRef.current?.abort()
    abortRef.current = controller
    const generation = currentRequestGeneration()
    const actor = useAuthStore.getState().user
    const isCurrent = () => mountedRef.current
      && !controller.signal.aborted
      && requestSeqRef.current === seq
      && canExportNow()
      && generation === currentRequestGeneration()
    const opts: SerializationRequestOptions = {
      signal: controller.signal,
      isCurrent,
      editorActor: actor ? { id: actor.id, createdAt: actor.created_at } : undefined,
    }

    setPreflightErrorState(null)
    if (forPaging) setPagingReview(true)
    else setCheckingTarget(target)

    try {
      const preflight = await onPreflight(offset, opts)
      if (!isCurrent()) return
      if (!forPaging && shouldAutoPassCopyPreflight(preflight, approvedKeysRef.current, userId)) {
        setPendingReviewState(null)
        onFocusHit?.(undefined)
        await performCopy(target)
      } else if (preflight.passed) {
        setPendingReviewState(null)
        onFocusHit?.(undefined)
        await performCopy(target)
      } else {
        setPendingReviewState({ editionId: edition.id, target, preflight })
      }
    } catch {
      if (!isCurrent()) return
      const errText = '敏感词核对失败，未执行复制。请重试。'
      setPreflightErrorState({ editionId: edition.id, text: errText })
      message.error(errText)
    } finally {
      if (requestSeqRef.current === seq && mountedRef.current) {
        setCheckingTarget(null)
        setPagingReview(false)
      }
    }
  }

  const confirmReviewAndCopy = async () => {
    if (!pendingReview || !canExportNow()) return
    const { target, preflight } = pendingReview
    approvedKeysRef.current.add(
      copyPreflightCacheKey(
        preflight.edition_id,
        preflight.fingerprint,
        preflight.global_revision,
        preflight.personal_revision,
        userId,
      ),
    )
    setPendingReviewState(null)
    onFocusHit?.(undefined)
    await performCopy(target)
  }

  const cancelReview = () => {
    setPendingReviewState(null)
    onFocusHit?.(undefined)
  }

  const busy = checkingTarget !== null || pagingReview

  return (
    <section aria-label="发书排版与复制" className="platform-copy-panel">
      <div className="platform-copy-panel__head">
        <div className="platform-copy-panel__head-main">
          <h4 className="platform-copy-panel__title">发书排版与复制</h4>
          {!hasAnyNote && <span className="platform-copy-panel__note-empty">本章无作话</span>}
        </div>
        <span className="platform-copy-panel__hint">仅转换复制，不改原稿</span>
      </div>

      <div className="platform-copy-panel__presets-bar" role="group" aria-label="网文平台排版预设">
        {PLATFORM_PRESET_LIST.map((item) => (
          <button
            key={item.key}
            type="button"
            className="platform-copy-panel__preset-btn"
            aria-pressed={prefs.preset === item.key}
            onClick={() => setPreset(item.key)}
          >
            {item.shortLabel}
          </button>
        ))}
      </div>

      <div className="platform-copy-panel__presets-select">
        <Select<PlatformPresetKey>
          aria-label="网文平台排版预设"
          style={{ width: '100%' }}
          value={prefs.preset}
          onChange={setPreset}
          options={PLATFORM_PRESET_LIST.map((item) => ({ value: item.key, label: item.label }))}
        />
      </div>

      <p className="platform-copy-panel__rule-summary">
        当前规则：{describeTypesettingRule(rule)}
      </p>

      {prefs.preset === 'custom' && (
        <div className="platform-copy-panel__custom-grid" aria-label="自定义排版规则">
          <Checkbox
            checked={prefs.customRule.indentTwoFullWidthSpaces}
            onChange={(e) => updateCustomRule({ indentTwoFullWidthSpaces: e.target.checked })}
          >
            段首两全角空格
          </Checkbox>
          <Checkbox
            checked={prefs.customRule.blankLineBetweenParagraphs}
            onChange={(e) => updateCustomRule({ blankLineBetweenParagraphs: e.target.checked })}
          >
            段间空一行
          </Checkbox>
          <label className="platform-copy-panel__quote-field">
            <span>引号风格</span>
            <Select<QuoteStyle>
              size="small"
              aria-label="引号风格"
              value={prefs.customRule.quoteStyle}
              onChange={(quoteStyle) => updateCustomRule({ quoteStyle })}
              options={QUOTE_STYLE_OPTIONS}
            />
          </label>
          <div className="platform-copy-panel__custom-tail">
            <Checkbox
              checked={prefs.customRule.normalizePunctuation}
              onChange={(e) => updateCustomRule({ normalizePunctuation: e.target.checked })}
            >
              标准化省略号与破折号
            </Checkbox>
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto' }}
              onClick={() => updateCustomRule(defaultTypesettingRule())}
            >
              恢复起点规则
            </Button>
          </div>
        </div>
      )}

      <div className="platform-copy-panel__actions">
        <Button
          type="primary"
          icon={<CopyOutlined />}
          className="platform-copy-panel__primary-btn"
          loading={checkingTarget === 'body'}
          disabled={busy || !formattedBody}
          onClick={() => void runPreflight('body', 0, false)}
        >
          复制排版正文（{formattedWordCount.toLocaleString()} 字）
        </Button>
        <Button
          className="platform-copy-panel__action-btn"
          loading={checkingTarget === 'title'}
          disabled={busy}
          onClick={() => void runPreflight('title', 0, false)}
        >
          复制章名
        </Button>
        {beforeNote && (
          <Button
            className="platform-copy-panel__action-btn"
            loading={checkingTarget === 'note_before'}
            disabled={busy}
            onClick={() => void runPreflight('note_before', 0, false)}
          >
            复制前置作话
          </Button>
        )}
        {afterNote && (
          <Button
            className="platform-copy-panel__action-btn"
            loading={checkingTarget === 'note_after'}
            disabled={busy}
            onClick={() => void runPreflight('note_after', 0, false)}
          >
            复制后置作话
          </Button>
        )}
      </div>

      {preflightError && <Alert type="error" showIcon message={preflightError} />}

      {pendingReview && (
        <div className="platform-copy-panel__review" role="region" aria-label="复制前敏感词核对">
          <Alert
            type="warning"
            showIcon
            role="status"
            message={`复制前核对：命中 ${pendingReview.preflight.total} 处敏感词，请确认后再复制`}
          />
          {pendingReview.preflight.hits.length > 0 && (
            <ol className="serialization-preflight-hits" start={pendingReview.preflight.offset + 1}>
              {pendingReview.preflight.hits.map((item, index) => (
                <li key={`${item.field}:${item.start}:${index}`}>
                  <button
                    type="button"
                    className="serialization-row"
                    onClick={() => onFocusHit?.({ ...item })}
                  >
                    <span className="serialization-item-main">
                      <span className="serialization-preflight-hit-head">
                        <Tag className="serialization-field-tag">{PREFLIGHT_FIELD_LABELS[item.field]}</Tag>
                        <strong>{item.term}</strong>
                      </span>
                      <small>{item.context}</small>
                    </span>
                    <span>定位原文</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
          {pendingReview.preflight.total > pendingReview.preflight.limit && (
            <Pagination
              size="small"
              simple
              showSizeChanger={false}
              disabled={busy}
              current={Math.floor(pendingReview.preflight.offset / pendingReview.preflight.limit) + 1}
              total={pendingReview.preflight.total}
              pageSize={pendingReview.preflight.limit}
              onChange={(pageNo) => {
                void runPreflight(pendingReview.target, (pageNo - 1) * pendingReview.preflight.limit, true)
              }}
            />
          )}
          <Space wrap>
            <Button type="primary" size="small" disabled={busy} onClick={() => void confirmReviewAndCopy()}>
              已核对，仍复制
            </Button>
            <Button size="small" disabled={busy} onClick={cancelReview}>
              取消
            </Button>
            {chapterId !== null && (
              <Link to={`/projects/${projectId}/chapters/${chapterId}`}>去编辑器修改</Link>
            )}
          </Space>
        </div>
      )}

      <div className="platform-copy-panel__preview-bar">
        <button
          type="button"
          className="platform-copy-panel__preview-toggle"
          aria-expanded={previewOpen}
          aria-controls={`typesetting-preview-${edition.id}`}
          onClick={() => setPreviewOpen((v) => !v)}
        >
          {previewOpen ? <DownOutlined /> : <RightOutlined />}
          <span>{previewOpen ? '收起排版预览' : '预览排版结果'}</span>
        </button>
        {extraActions}
      </div>

      {previewOpen && (
        <div id={`typesetting-preview-${edition.id}`} className="platform-copy-panel__preview-box">
          <div className="platform-copy-panel__preview-tools">
            <Checkbox checked={showMarkers} onChange={(e) => setShowMarkers(e.target.checked)}>
              显示缩进与空行标记
            </Checkbox>
            <span className="platform-copy-panel__preview-meta">仅用于核对，不影响复制结果</span>
          </div>
          <pre className="platform-copy-panel__preview-code">{previewDisplay || '正文为空'}</pre>
        </div>
      )}

      <div className="platform-copy-panel__foot">
        <span className="platform-copy-panel__foot-tip">在平台作者后台粘贴发布，实际发布后再登记。</span>
        {statusNotice && <span role="status" className="platform-copy-panel__status">{statusNotice}</span>}
      </div>

      <ManualCopyModal
        open={manualCopy !== null}
        title={manualCopy?.title}
        text={manualCopy?.text ?? ''}
        onClose={() => setManualCopy(null)}
      />
    </section>
  )
}

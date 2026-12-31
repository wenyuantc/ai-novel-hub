import { Alert, App, Button, Collapse, Form, Input, Modal, Select, Space, Spin, Switch, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../api/client'
import { novelTemplatesApi } from '../../api/novelTemplates'
import { promptComponentApi } from '../../api/promptComponents'
import { promptApi } from '../../api/prompts'
import { SKILL_LIMITS, skillApi } from '../../api/skills'
import { STYLE_LIMITS } from '../../api/styles'
import { workshopApi } from '../../api/workshop'
import type {
  WorkshopKind,
  WorkshopPrepareKind,
  WorkshopPrepareResult,
  WorkshopSubmit,
} from '../../api/types'
import { useAuthorizationScope } from '../../hooks/useAuthorizationScope'
import { useModalWidth } from '../../hooks/useIsMobile'
import { useLoader } from '../../hooks/useLoader'
import { useAuthStore } from '../../stores/auth'
import { can } from '../../utils/permissions'
import { formatIssue, issuesFromError } from '../../utils/prompts'
import { normalizeTriggers } from '../../utils/skills'
import { STYLE_DIMENSIONS, STYLE_FIELD_KEYS } from '../../utils/styles'
import {
  WORKSHOP_KINDS,
  WORKSHOP_SLUG_RE,
  emptyWorkshopShare,
  formatWorkshopKB,
  isWorkshopPrepareKind,
} from '../../utils/workshop'
import WorkshopContent from './WorkshopContent'
import WorkshopMetadataFields from './WorkshopMetadataFields'

interface Props {
  initial?: WorkshopSubmit
  prepareSource?: { kind: WorkshopPrepareKind; sourceId: number }
  direct?: boolean
  onClose: () => void
  onSaved?: () => void
}

const EMPTY_PLUGINS: readonly string[] = []
const WARN_BYTE_SIZE = 700 * 1024

const styleLabels: Record<string, string> = {
  description: '风格描述',
  ...Object.fromEntries(STYLE_DIMENSIONS.map((d) => [d.key, d.label])),
  taboos: '禁用表达',
  sample: '示例段落',
  extra: '自由补充',
}
const styleLimit = (key: string) => (
  key === 'description' ? STYLE_LIMITS.description
    : key === 'taboos' ? STYLE_LIMITS.taboos
      : key === 'sample' ? STYLE_LIMITS.sample
        : key === 'extra' ? STYLE_LIMITS.extra : STYLE_LIMITS.dimension
)

interface SourceOption {
  value: number
  label: string
}

function hasSnapshotContent(kind: WorkshopKind, content: Record<string, unknown>): boolean {
  if (kind === 'novel_template') return Boolean(content.snapshot && typeof content.snapshot === 'object')
  if (kind === 'drama_workflow') return Boolean(content.graph && typeof content.graph === 'object')
  return true
}

function estimateBytes(content: Record<string, unknown>): number {
  try {
    return new TextEncoder().encode(JSON.stringify(content)).length
  } catch {
    return 0
  }
}

type ShareFormValues = Omit<WorkshopSubmit, 'content'> & {
  content?: Record<string, string | string[] | undefined>
}

function editableFormContent(kind: WorkshopKind, content: Record<string, unknown>): Record<string, string | string[] | undefined> {
  if (kind === 'skill') {
    return {
      slug: typeof content.slug === 'string' ? content.slug : '',
      skill_category: typeof content.skill_category === 'string' ? content.skill_category : '',
      triggers: Array.isArray(content.triggers) ? content.triggers.filter((t): t is string => typeof t === 'string') : [],
      body: typeof content.body === 'string' ? content.body : '',
    }
  }
  if (kind === 'prompt_component') {
    return {
      slug: typeof content.slug === 'string' ? content.slug : '',
      content: typeof content.content === 'string' ? content.content : '',
    }
  }
  if (kind === 'prompt') {
    return {
      system: typeof content.system === 'string' ? content.system : '',
      user: typeof content.user === 'string' ? content.user : '',
    }
  }
  if (kind === 'style') {
    return Object.fromEntries(STYLE_FIELD_KEYS.map((k) => [k, typeof content[k] === 'string' ? content[k] : '']))
  }
  return {}
}

/** 分享到创作工坊弹窗：支持模式 A（个人资产 prepare 脱敏核对）与模式 B（更新/驳回重提/官方直发）。 */
export default function ShareToWorkshopModal({
  initial,
  prepareSource,
  direct = false,
  onClose,
  onSaved,
}: Props) {
  const { message } = App.useApp()
  const isAdmin = useAuthStore((s) => can(s.user, 'workshop.publish'))
  const enabledPlugins = useAuthStore((s) => s.enabledPlugins ?? EMPTY_PLUGINS)
  const dramaEnabled = enabledPlugins.includes('drama')
  const scope = useAuthorizationScope(direct ? 'workshop.publish' : undefined, false, direct)
  const [form] = Form.useForm<ShareFormValues>()
  const width = useModalWidth(800)

  const baseInitial: WorkshopSubmit = initial ?? emptyWorkshopShare(prepareSource?.kind ?? 'style')
  const kind = prepareSource?.kind ?? baseInitial.kind
  const initialFormValues: ShareFormValues = {
    ...baseInitial,
    content: editableFormContent(kind, baseInitial.content),
  }
  const isPrepareMode = Boolean(prepareSource)
  const isSnapshotKind = kind === 'novel_template' || kind === 'drama_workflow'
  const isSlugKind = kind === 'skill' || kind === 'prompt_component'

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [prepareSeq, setPrepareSeq] = useState(0)
  const [preparing, setPreparing] = useState(isPrepareMode)
  const [prepareError, setPrepareError] = useState<string | null>(null)
  const [prepared, setPrepared] = useState<WorkshopPrepareResult | null>(null)
  const [snapshotContent, setSnapshotContent] = useState<Record<string, unknown>>(baseInitial.content)
  const [notices, setNotices] = useState<string[]>([])
  const [byteSize, setByteSize] = useState<number>(() => estimateBytes(baseInitial.content))
  const [selectedSourceId, setSelectedSourceId] = useState<number | null>(null)
  const [loadingSource, setLoadingSource] = useState(false)
  const prepareVersion = useRef(0)

  const formInitialValues: ShareFormValues = isPrepareMode && prepared
    ? {
        ...emptyWorkshopShare(prepared.kind),
        name: prepared.name,
        description: prepared.description,
        content: editableFormContent(prepared.kind, prepared.content),
      }
    : initialFormValues

  // 模式 A：挂载或点击重试后调用 prepare
  useEffect(() => {
    if (!prepareSource) return
    const seq = ++prepareVersion.current
    void workshopApi.prepare({ kind: prepareSource.kind, source_id: prepareSource.sourceId }).then(
      (res) => {
        if (seq !== prepareVersion.current) return
        setPrepared(res)
        setSnapshotContent(res.content)
        setNotices(res.notices)
        setByteSize(res.byte_size)
      },
      (err: unknown) => {
        if (seq !== prepareVersion.current) return
        const issues = issuesFromError(err)
        setPrepareError([errorMessage(err), ...issues.map(formatIssue)].join('\n'))
      },
    ).finally(() => {
      if (seq === prepareVersion.current) setPreparing(false)
    })
  }, [prepareSource, prepareSeq])

  // 模式 A 表单在 preparing 变为 false 后才挂载，此时再同步一次避免空白初值
  useEffect(() => {
    if (!isPrepareMode || preparing || !prepared) return
    form.setFieldsValue({
      ...emptyWorkshopShare(prepared.kind),
      name: prepared.name,
      description: prepared.description,
      content: editableFormContent(prepared.kind, prepared.content),
    })
  }, [isPrepareMode, preparing, prepared, form])

  // 模式 B：加载个人源资产下拉（prompt 模板、或 4 类新资产的个人库）
  const promptLoader = useCallback(() => (
    !isPrepareMode && kind === 'prompt' ? promptApi.list() : Promise.resolve([])
  ), [isPrepareMode, kind])
  const { data: templates = [], error: templateLoadError } = useLoader(promptLoader)

  const sourceLoader = useCallback(async (): Promise<SourceOption[]> => {
    if (isPrepareMode || !isWorkshopPrepareKind(kind)) return []
    if (kind === 'skill') {
      const list = await skillApi.list('mine')
      return list.filter((s) => s.scope === 'mine' && s.editable).map((s) => ({ value: s.id, label: `${s.name}（${s.slug}）` }))
    }
    if (kind === 'prompt_component') {
      const list = await promptComponentApi.list()
      return list.map((c) => ({ value: c.id, label: `${c.name}（${c.slug}）` }))
    }
    if (kind === 'novel_template') {
      const items: SourceOption[] = []
      const pageSize = 50
      for (let page = 1; page <= 4; page += 1) {
        const res = await novelTemplatesApi.list({ page, page_size: pageSize })
        items.push(...res.items.map((t) => ({ value: t.id, label: `${t.name}（版本 ${t.revision}）` })))
        if (items.length >= res.total || res.items.length < pageSize) break
      }
      return items
    }
    if (kind === 'drama_workflow' && dramaEnabled) {
      const list = await workshopApi.listDramaWorkflows()
      return list.map((wf) => ({ value: wf.id, label: `${wf.name}（${wf.node_count} 节点）` }))
    }
    return []
  }, [isPrepareMode, kind, dramaEnabled])
  const { data: sourceOptions = [], loading: sourceOptionsLoading, error: sourceLoadError } = useLoader(sourceLoader)

  const handleLoadFromSource = async () => {
    if (!selectedSourceId || !isWorkshopPrepareKind(kind) || loadingSource) return
    setLoadingSource(true)
    setError(null)
    try {
      const res = await workshopApi.prepare({ kind, source_id: selectedSourceId })
      setPrepared(res)
      setSnapshotContent(res.content)
      setNotices(res.notices)
      setByteSize(res.byte_size)
      const currentName = String(form.getFieldValue('name') ?? '').trim()
      const currentDesc = String(form.getFieldValue('description') ?? '').trim()
      form.setFieldsValue({
        ...(currentName ? {} : { name: res.name }),
        ...(currentDesc ? {} : { description: res.description }),
        content: editableFormContent(kind, res.content),
      })
      message.success('已载入并完成校验')
    } catch (err) {
      const issues = issuesFromError(err)
      setError([errorMessage(err), ...issues.map(formatIssue)].join('\n'))
    } finally {
      setLoadingSource(false)
    }
  }

  const watchedContent = Form.useWatch('content', form) as Record<string, unknown> | undefined
  const effectiveContent: Record<string, unknown> = isSnapshotKind
    ? snapshotContent
    : { ...snapshotContent, ...(watchedContent ?? {}) }

  const readyToSubmit = !preparing && !prepareError && (!isPrepareMode || prepared !== null)
    && (!isSnapshotKind || hasSnapshotContent(kind, snapshotContent))

  const save = async () => {
    if (!scope.allowed() || !readyToSubmit) return
    const ticket = scope.begin()
    let values: ShareFormValues
    try {
      values = await form.validateFields()
    } catch {
      return
    }
    if (!scope.current(ticket)) return

    let finalContent: Record<string, unknown>
    if (isSnapshotKind) {
      finalContent = snapshotContent
    } else if (kind === 'skill') {
      const formContent = (values.content ?? {}) as Record<string, unknown>
      finalContent = {
        ...snapshotContent,
        ...formContent,
        slug: String(formContent.slug ?? snapshotContent.slug ?? '').trim(),
        skill_category: String(formContent.skill_category ?? snapshotContent.skill_category ?? '').trim(),
        triggers: normalizeTriggers(
          Array.isArray(formContent.triggers)
            ? formContent.triggers.map(String)
            : Array.isArray(snapshotContent.triggers)
              ? snapshotContent.triggers.map(String)
              : [],
        ),
        body: String(formContent.body ?? snapshotContent.body ?? ''),
        inputs: Array.isArray(snapshotContent.inputs) ? snapshotContent.inputs : [],
        references: Array.isArray(snapshotContent.references) ? snapshotContent.references : [],
      }
    } else if (kind === 'prompt_component') {
      const formContent = (values.content ?? {}) as Record<string, unknown>
      finalContent = {
        ...snapshotContent,
        ...formContent,
        slug: String(formContent.slug ?? snapshotContent.slug ?? '').trim(),
        content: String(formContent.content ?? snapshotContent.content ?? ''),
      }
    } else {
      finalContent = { ...baseInitial.content, ...(values.content ?? {}) }
    }

    setSaving(true)
    setError(null)
    try {
      const body: WorkshopSubmit = {
        ...baseInitial,
        ...values,
        kind,
        name: values.name.trim(),
        description: (values.description ?? '').trim(),
        content: finalContent,
      }
      const result = direct ? await workshopApi.publish(body) : await workshopApi.submit(body)
      if (!scope.current(ticket)) return
      message.success(result.status === 'active' || result.status === 'approved' ? '已发布到工坊，标记为官方' : '已提交，等待管理员审核')
      onSaved?.()
      onClose()
    } catch (err) {
      if (!scope.current(ticket)) return
      const issues = issuesFromError(err)
      setError([errorMessage(err), ...issues.map(formatIssue)].join('\n'))
    } finally {
      if (scope.current(ticket)) setSaving(false)
    }
  }

  const title = direct
    ? `发布官方${WORKSHOP_KINDS[kind]}`
    : baseInitial.item_id
      ? '提交更新'
      : `分享${WORKSHOP_KINDS[kind]}到创作工坊`

  const sourceSelectorLabel = kind === 'novel_template'
    ? '从我的小说模板库载入版本'
    : kind === 'drama_workflow'
      ? '从我的画布工作流载入版本'
      : kind === 'skill'
        ? '从我的技能库载入（可选）'
        : '从我的组件库载入（可选）'

  return (
    <Modal
      open
      title={title}
      width={width}
      onCancel={() => { if (!saving) onClose() }}
      onOk={() => void save()}
      confirmLoading={saving}
      okButtonProps={{ disabled: !readyToSubmit || loadingSource }}
      cancelButtonProps={{ disabled: saving }}
      okText={direct || isAdmin ? '发布' : '提交审核'}
      cancelText={prepareError ? '关闭' : '取消'}
      maskClosable={false}
      destroyOnHidden
      footer={(_, { OkBtn, CancelBtn }) => (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div>
            {byteSize > WARN_BYTE_SIZE && (
              <Typography.Text type="warning" style={{ fontSize: 12 }}>
                当前体积 {formatWorkshopKB(byteSize)} / 1,024 KB
              </Typography.Text>
            )}
          </div>
          <Space>
            <CancelBtn />
            <OkBtn />
          </Space>
        </div>
      )}
    >
      {preparing ? (
        <div style={{ padding: '40px 0', textAlign: 'center' }}>
          <Spin tip="正在准备并校验公开内容…">
            <div style={{ height: 48 }} />
          </Spin>
        </div>
      ) : prepareError ? (
        <Alert
          type="error"
          showIcon
          message="无法准备分享内容"
          description={
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <div style={{ whiteSpace: 'pre-wrap' }}>{prepareError}</div>
              {kind === 'novel_template' && /1\s*MiB|体积|过大|上限/.test(prepareError) && (
                <Typography.Text type="secondary">可在小说模板库中减少所选设定条目后重试。</Typography.Text>
              )}
              <div>
                <Button size="small" onClick={() => { setPreparing(true); setPrepareError(null); setPrepareSeq((v) => v + 1) }}>重试</Button>
              </div>
            </Space>
          }
        />
      ) : (
        <>
          <Alert
            showIcon
            type="info"
            message={
              direct || isAdmin
                ? '管理员提交直接发布，并标记为官方。'
                : baseInitial.item_id
                  ? '更新需要重新审核，通过前保留已发布内容和计数。'
                  : '审核通过后，本实例的其他用户可以浏览和导入。'
            }
            style={{ marginBottom: 14 }}
          />

          {notices.length > 0 ? (
            <Alert
              showIcon
              type="info"
              message="已为本次分享完成自动处理"
              description={
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {notices.map((n, i) => <li key={i}>{n}</li>)}
                </ul>
              }
              style={{ marginBottom: 14 }}
            />
          ) : kind === 'novel_template' && hasSnapshotContent(kind, snapshotContent) ? (
            <Alert
              showIcon
              type="info"
              message={`纯文本快照已校验通过（体积 ${formatWorkshopKB(byteSize)} / 1,024 KB），不包含任何图片附件。`}
              style={{ marginBottom: 14 }}
            />
          ) : null}

          {(error || templateLoadError || sourceLoadError) && (
            <Alert
              type="error"
              showIcon
              message={error ?? templateLoadError ?? sourceLoadError}
              style={{ whiteSpace: 'pre-wrap', marginBottom: 14 }}
            />
          )}

          {!isPrepareMode && isWorkshopPrepareKind(kind) && (
            <div className="workshop-panel-bar" style={{ marginBottom: 16 }}>
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Typography.Text strong style={{ fontSize: 13 }}>{sourceSelectorLabel}</Typography.Text>
                <Space.Compact style={{ width: '100%' }}>
                  <Select<number>
                    aria-label={sourceSelectorLabel}
                    style={{ width: '100%' }}
                    showSearch
                    optionFilterProp="label"
                    allowClear
                    loading={sourceOptionsLoading}
                    disabled={saving || loadingSource}
                    placeholder={sourceOptions.length ? '选择个人库中的资产' : '个人库暂无可载入条目'}
                    value={selectedSourceId ?? undefined}
                    onChange={(val) => setSelectedSourceId(val ?? null)}
                    options={sourceOptions}
                  />
                  <Button
                    loading={loadingSource}
                    disabled={!selectedSourceId || saving}
                    onClick={() => void handleLoadFromSource()}
                  >
                    {isSnapshotKind ? '载入并脱敏' : '载入'}
                  </Button>
                </Space.Compact>
                {isSnapshotKind && !hasSnapshotContent(kind, snapshotContent) && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    请先从个人库选择并载入快照后再{direct || isAdmin ? '发布' : '提交'}。
                  </Typography.Text>
                )}
              </Space>
            </div>
          )}

          <Form
            key={isPrepareMode && prepared ? `prepared:${prepared.kind}:${prepareSource?.sourceId ?? 0}` : 'form'}
            form={form}
            layout="vertical"
            initialValues={formInitialValues}
            disabled={saving}
          >
            <Form.Item
              name="name"
              label="分享名称"
              rules={[{ required: true, whitespace: true, message: '请输入分享名称' }, { max: 100 }]}
            >
              <Input maxLength={100} showCount />
            </Form.Item>
            <Form.Item name="description" label="分享说明" rules={[{ max: 500 }]}>
              <Input.TextArea maxLength={500} showCount autoSize={{ minRows: 2, maxRows: 5 }} />
            </Form.Item>
            <WorkshopMetadataFields disabled={saving} />
            <Form.Item
              name="is_anonymous"
              label="匿名分享"
              valuePropName="checked"
              extra="其他用户看到匿名署名，管理员仍可看到真实作者。"
            >
              <Switch />
            </Form.Item>

            {isSlugKind && (
              <Form.Item
                name={['content', 'slug']}
                label="推荐标识 slug"
                extra="仅含小写字母、数字和连字符（1–48 位），导入时作为默认标识，可按需微调。"
                rules={[
                  { required: true, whitespace: true, message: '请输入推荐标识 slug' },
                  { pattern: WORKSHOP_SLUG_RE, message: '须以小写字母或数字开头，仅含小写字母、数字和连字符，1–48 位' },
                ]}
              >
                <Input maxLength={48} style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }} />
              </Form.Item>
            )}

            {kind === 'prompt' && (
              <>
                <Form.Item name="prompt_key" label="模板" rules={[{ required: true, message: '请选择模板' }]}>
                  <Select
                    showSearch
                    optionFilterProp="label"
                    disabled={!!baseInitial.prompt_key || saving}
                    options={templates.map((t) => ({ value: t.key, label: `${t.name}（${t.key}）` }))}
                  />
                </Form.Item>
                <Alert
                  type="info"
                  message="保留当前模板所需的变量与锁定变量；发布和导入时都会按系统模板校验。"
                  style={{ marginBottom: 12 }}
                />
                {(['system', 'user'] as const).map((part) => (
                  <Form.Item key={part} name={['content', part]} label={part === 'system' ? '系统段' : '用户段'} rules={[{ max: 20000 }]}>
                    <Input.TextArea autoSize={{ minRows: 4, maxRows: 14 }} style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }} maxLength={20000} />
                  </Form.Item>
                ))}
              </>
            )}

            {kind === 'style' && STYLE_FIELD_KEYS.map((key) => (
              <Form.Item key={key} name={['content', key]} label={styleLabels[key]} rules={[{ max: styleLimit(key) }]}>
                <Input.TextArea autoSize={{ minRows: 2, maxRows: 8 }} maxLength={styleLimit(key)} />
              </Form.Item>
            ))}

            {!isPrepareMode && kind === 'skill' && (
              <>
                <Form.Item name={['content', 'skill_category']} label="技能分类" rules={[{ max: SKILL_LIMITS.category }]}>
                  <Input maxLength={SKILL_LIMITS.category} placeholder="如：剧情节奏、人物塑造" />
                </Form.Item>
                <Form.Item
                  name={['content', 'triggers']}
                  label="触发词"
                  normalize={(v: string[] = []) => normalizeTriggers(v)}
                  extra="最多 10 个，无需输入 /"
                >
                  <Select mode="tags" open={false} tokenSeparators={[',', '，', ' ']} placeholder="输入后按回车添加" />
                </Form.Item>
                <Form.Item
                  name={['content', 'body']}
                  label="工作流正文"
                  rules={[{ required: true, whitespace: true, message: '请输入工作流正文' }, { max: SKILL_LIMITS.body }]}
                >
                  <Input.TextArea autoSize={{ minRows: 6, maxRows: 16 }} maxLength={SKILL_LIMITS.body} />
                </Form.Item>
              </>
            )}

            {!isPrepareMode && kind === 'prompt_component' && (
              <Form.Item
                name={['content', 'content']}
                label="组件正文"
                rules={[{ required: true, whitespace: true, message: '请输入组件正文' }, { max: 20000 }]}
              >
                <Input.TextArea
                  autoSize={{ minRows: 5, maxRows: 14 }}
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                  maxLength={20000}
                />
              </Form.Item>
            )}
          </Form>

          {isWorkshopPrepareKind(kind) && hasSnapshotContent(kind, effectiveContent) && (
            <Collapse
              size="small"
              defaultActiveKey={[]}
              items={[
                {
                  key: 'preview',
                  label: `核对将公开的内容（${formatWorkshopKB(byteSize || estimateBytes(effectiveContent))}）`,
                  children: <WorkshopContent kind={kind} content={effectiveContent} />,
                },
              ]}
            />
          )}
        </>
      )}
    </Modal>
  )
}

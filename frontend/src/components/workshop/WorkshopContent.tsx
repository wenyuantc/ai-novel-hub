import { CopyOutlined } from '@ant-design/icons'
import { App, Button, Collapse, Empty, Space, Table, Tabs, Tag, Typography, theme } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import type { SkillInputDef, WorkshopKind } from '../../api/types'
import { STYLE_DIMENSIONS } from '../../utils/styles'
import { WORKSHOP_EDGE_ROLE_LABELS, WORKSHOP_NODE_TYPE_LABELS } from '../../utils/workshop'
import './workshop.css'

const styleLabels: Record<string, string> = {
  description: '风格描述',
  ...Object.fromEntries(STYLE_DIMENSIONS.map((d) => [d.key, d.label])),
  taboos: '禁用表达',
  sample: '示例段落',
  extra: '自由补充',
}

const INPUT_KIND_LABELS: Record<string, string> = {
  text: '单行文本',
  textarea: '多行文本',
  select: '下拉选择',
}

const LIFE_STATUS_LABELS: Record<string, string> = {
  alive: '存活',
  dead: '已故',
  missing: '失踪',
  other: '其他',
}

const WORLD_CATEGORY_LABELS: Record<string, string> = {
  place: '地点',
  faction: '势力',
  item: '物品',
  rule: '规则',
  history: '历史',
  other: '其他',
}

const FIELD_TYPE_LABELS: Record<string, string> = {
  text: '多行文本',
  line: '单行文本',
  dropdown: '下拉选择',
  reference: '设定引用',
}

const RELATION_STATUS_LABELS: Record<string, string> = {
  normal: '正常',
  broken: '破裂',
  past: '过去',
  complicated: '复杂',
}

const MEMBERSHIP_STATUS_LABELS: Record<string, string> = {
  active: '在籍',
  left: '已离开',
  expelled: '已逐出',
  dead: '已故',
}

const AUDIO_MODE_LABELS: Record<string, string> = {
  tts: '配音',
  bgm: '配乐',
  sfx: '音效',
}

const SHEET_MODE_LABELS: Record<string, string> = {
  turnaround_3view: '角色三视图',
  expression_2x2: '四宫格表情',
}

const LIGHTING_PRESET_LABELS: Record<string, string> = {
  custom: '自定义布光',
  rembrandt: '伦勃朗光',
  butterfly: '蝴蝶光',
  cyber_neon: '赛博霓虹',
  golden_hour: '黄金时刻',
  low_key: '低调暗影',
}

const CAMERA_PRESET_LABELS: Record<string, string> = {
  simple: '基础运镜',
  down_back: '下移拉远',
  forward_up: '推进上摇',
  right_turn_forward: '右转推进',
  left_turn_forward: '左转推进',
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function asNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function formatTargetWords(n: number | null): string {
  if (n === null) return ''
  if (n >= 10000) {
    const wan = n / 10000
    const wanText = Number.isInteger(wan) ? String(wan) : wan.toFixed(1)
    return `约 ${wanText} 万字（${n.toLocaleString('zh-CN')} 字）`
  }
  return `${n.toLocaleString('zh-CN')} 字`
}

/** 统一结构化预览组件（详情抽屉与审核面板共用）；纯文本渲染、零裸 JSON、不引入重型画布依赖。 */
export default function WorkshopContent({ kind, content }: { kind: WorkshopKind; content: Record<string, unknown> }) {
  if (kind === 'style' || kind === 'prompt') return <LegacyContent kind={kind} content={content} />
  if (kind === 'skill') return <SkillContent content={content} />
  if (kind === 'prompt_component') return <PromptComponentContent content={content} />
  if (kind === 'novel_template') return <NovelTemplateContent content={content} />
  return <DramaWorkflowContent content={content} />
}

function LegacyContent({ kind, content }: { kind: 'style' | 'prompt'; content: Record<string, unknown> }) {
  const { token } = theme.useToken()
  const fields = kind === 'prompt' ? [['system', '系统段'], ['user', '用户段']] : Object.entries(styleLabels)
  const visible = fields.filter(([key]) => asStr(content[key]).length > 0)
  if (!visible.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无展示内容" />
  return (
    <Collapse
      defaultActiveKey={visible.map(([key]) => key)}
      items={visible.map(([key, label]) => ({
        key,
        label,
        children: (
          <Typography.Paragraph
            style={{
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              maxHeight: 440,
              overflow: 'auto',
              fontFamily: kind === 'prompt' ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : undefined,
              color: token.colorText,
              marginBottom: 0,
            }}
          >
            {asStr(content[key])}
          </Typography.Paragraph>
        ),
      }))}
    />
  )
}

function SkillContent({ content }: { content: Record<string, unknown> }) {
  const slug = asStr(content.slug)
  const category = asStr(content.skill_category)
  const triggers = asArray(content.triggers).filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
  const body = asStr(content.body)
  const inputs: SkillInputDef[] = asArray(content.inputs)
    .map(asRecord)
    .filter((r): r is Record<string, unknown> => r !== null && asStr(r.name).length > 0)
    .map((r) => ({
      name: asStr(r.name),
      label: asStr(r.label) || asStr(r.name),
      help: asStr(r.help),
      kind: (r.kind === 'textarea' || r.kind === 'select' ? r.kind : 'text'),
      required: Boolean(r.required),
      default: asStr(r.default),
      options: asArray(r.options).filter((o): o is string => typeof o === 'string'),
    }))
  const references = asArray(content.references)
    .map(asRecord)
    .filter((r): r is Record<string, unknown> => r !== null && asStr(r.title).length > 0)
    .map((r) => ({ title: asStr(r.title), content: asStr(r.content) }))

  const columns: ColumnsType<SkillInputDef> = [
    {
      title: '占位语法',
      dataIndex: 'name',
      key: 'name',
      render: (name: string) => <span className="workshop-mono">{`{{ ${name} }}`}</span>,
    },
    { title: '显示名', dataIndex: 'label', key: 'label' },
    {
      title: '类型',
      dataIndex: 'kind',
      key: 'kind',
      render: (k: string) => INPUT_KIND_LABELS[k] ?? k,
    },
    {
      title: '必填',
      dataIndex: 'required',
      key: 'required',
      render: (req: boolean) => (req ? '是' : '否'),
    },
    {
      title: '默认值 / 选项',
      key: 'default',
      render: (_, row) => {
        const parts: string[] = []
        if (row.default) parts.push(`默认：${row.default}`)
        if (row.kind === 'select' && row.options.length > 0) parts.push(`选项：${row.options.join('、')}`)
        return parts.length ? parts.join('；') : '—'
      },
    },
    {
      title: '说明',
      dataIndex: 'help',
      key: 'help',
      render: (help: string) => help || '—',
    },
  ]

  return (
    <div className="workshop-preview">
      <div className="workshop-panel-bar">
        <Space wrap size={[8, 6]}>
          {slug && (
            <span>
              <Typography.Text type="secondary">推荐标识：</Typography.Text>
              <span className="workshop-mono">{slug}</span>
            </span>
          )}
          {category && <Tag>{category}</Tag>}
        </Space>
        <Space wrap size={[6, 6]}>
          {triggers.length > 0 ? (
            triggers.map((t) => <span key={t} className="workshop-specimen-chip">/{t}</span>)
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              未设触发词，由智能体按需加载
            </Typography.Text>
          )}
        </Space>
      </div>

      {inputs.length > 0 && (
        <div className="workshop-section-box">
          <div className="workshop-section-header">
            <span>自定义输入项（{inputs.length}）</span>
          </div>
          <Table<SkillInputDef>
            size="small"
            rowKey="name"
            pagination={false}
            scroll={{ x: 'max-content' }}
            columns={columns}
            dataSource={inputs}
          />
        </div>
      )}

      <div className="workshop-section-box">
        <div className="workshop-section-header">
          <span>工作流正文</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {Array.from(body).length.toLocaleString('zh-CN')} 字
          </Typography.Text>
        </div>
        <div className="workshop-code-box">{body || '（暂无正文）'}</div>
      </div>

      {references.length > 0 && (
        <div className="workshop-section-box">
          <div className="workshop-section-header">
            <span>参考资料（{references.length} 篇）</span>
          </div>
          <Collapse
            size="small"
            defaultActiveKey={[]}
            items={references.map((ref, idx) => ({
              key: `${idx}:${ref.title}`,
              label: (
                <Space wrap size={8}>
                  <span>{ref.title}</span>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {Array.from(ref.content).length.toLocaleString('zh-CN')} 字
                  </Typography.Text>
                </Space>
              ),
              children: <div className="workshop-ref-box">{ref.content}</div>,
            }))}
          />
        </div>
      )}
    </div>
  )
}

function PromptComponentContent({ content }: { content: Record<string, unknown> }) {
  const { message } = App.useApp()
  const slug = asStr(content.slug)
  const text = asStr(content.content)
  const refSyntax = `{{> ${slug || 'slug'} }}`

  const copyRef = async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        message.warning('当前浏览器不支持自动复制，请手动选择复制')
        return
      }
      await navigator.clipboard.writeText(refSyntax)
      message.success('已复制引用写法')
    } catch {
      message.warning('复制失败，请手动选择复制')
    }
  }

  return (
    <div className="workshop-preview">
      <div className="workshop-panel-bar">
        <Space direction="vertical" size={2}>
          <span className="workshop-mono" style={{ fontSize: 14, fontWeight: 600 }}>{refSyntax}</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            在自己的 Skill 正文或提示词模板覆盖中写入即可引用
          </Typography.Text>
        </Space>
        <Button size="small" icon={<CopyOutlined />} aria-label="复制引用写法" onClick={() => void copyRef()}>
          复制引用
        </Button>
      </div>

      <div className="workshop-section-box">
        <div className="workshop-section-header">
          <span>组件正文</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {Array.from(text).length.toLocaleString('zh-CN')} 字
          </Typography.Text>
        </div>
        <div className="workshop-code-box workshop-mono">{text || '（暂无正文）'}</div>
      </div>
    </div>
  )
}

interface ParsedFieldDef {
  ref: string
  label: string
  field_type: string
  options: Map<string, string>
  optionLabels: string[]
}

function NovelTemplateContent({ content }: { content: Record<string, unknown> }) {
  const snapshot = asRecord(content.snapshot)
  if (!snapshot) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无模板快照内容" />
  }

  const config = asRecord(snapshot.config)
  const characters = asArray(snapshot.characters).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const worlds = asArray(snapshot.world_settings).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const organizations = asArray(snapshot.organizations).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const careers = asArray(snapshot.careers).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const outlines = asArray(snapshot.outlines).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const fieldDefsRaw = asArray(snapshot.field_definitions).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const categories = asArray(snapshot.categories).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const relTypesRaw = asArray(snapshot.relationship_types).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const relationships = asArray(snapshot.relationships).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const memberships = asArray(snapshot.memberships).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const assignments = asArray(snapshot.assignments).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)

  // 包内 ref -> 人类可读中文名映射，绝不向界面暴露内部 ref 字符串。
  const entryNameMap = new Map<string, string>()
  const orgNameMap = new Map<string, string>()
  const charNameMap = new Map<string, string>()
  const careerNameMap = new Map<string, string>()
  const stageNameMap = new Map<string, string>()

  for (const c of characters) {
    const ref = asStr(c.ref)
    const name = asStr(c.name)
    if (ref && name) { entryNameMap.set(ref, name); charNameMap.set(ref, name) }
  }
  for (const w of worlds) {
    const ref = asStr(w.ref)
    const title = asStr(w.title)
    if (ref && title) entryNameMap.set(ref, title)
  }
  for (const o of organizations) {
    const ref = asStr(o.ref)
    const name = asStr(o.name)
    if (ref && name) { entryNameMap.set(ref, name); orgNameMap.set(ref, name) }
  }
  for (const career of careers) {
    const ref = asStr(career.ref)
    const name = asStr(career.name)
    if (ref && name) { entryNameMap.set(ref, name); careerNameMap.set(ref, name) }
    for (const st of asArray(career.stages).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)) {
      const sRef = asStr(st.ref)
      const sName = asStr(st.name)
      if (sRef && sName) stageNameMap.set(sRef, sName)
    }
  }

  const fieldDefMap = new Map<string, ParsedFieldDef>()
  for (const def of fieldDefsRaw) {
    const ref = asStr(def.ref)
    const label = asStr(def.label)
    if (!ref || !label) continue
    const options = new Map<string, string>()
    const optionLabels: string[] = []
    for (const opt of asArray(def.options).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)) {
      const optRef = asStr(opt.ref)
      const optLabel = asStr(opt.label)
      if (optRef && optLabel) { options.set(optRef, optLabel); optionLabels.push(optLabel) }
    }
    fieldDefMap.set(ref, { ref, label, field_type: asStr(def.field_type), options, optionLabels })
  }

  const relTypeMap = new Map<string, { roleA: string; roleB: string }>()
  for (const rt of relTypesRaw) {
    const ref = asStr(rt.ref)
    if (ref) relTypeMap.set(ref, { roleA: asStr(rt.role_a), roleB: asStr(rt.role_b) })
  }

  const formatEntryFields = (entry: Record<string, unknown>): { label: string; value: string }[] => {
    const rows: { label: string; value: string }[] = []
    for (const f of asArray(entry.fields).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)) {
      const def = fieldDefMap.get(asStr(f.definition_ref))
      if (!def) continue
      const rawVal = f.value
      let text = ''
      if (typeof rawVal === 'string') {
        text = rawVal.trim()
      } else {
        const obj = asRecord(rawVal)
        if (obj && typeof obj.option_ref === 'string') text = def.options.get(obj.option_ref) ?? ''
        else if (obj && typeof obj.entry_ref === 'string') text = entryNameMap.get(obj.entry_ref) ?? ''
      }
      if (text) rows.push({ label: def.label, value: text })
    }
    for (const legacy of asArray(entry.custom_text_fields).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)) {
      const name = asStr(legacy.name).trim()
      const value = asStr(legacy.value).trim()
      if (name && value) rows.push({ label: name, value })
    }
    return rows
  }

  // 默认选中首个数量 > 0 的分组（利好纯世界观/职业设定卡包）
  const groupKeys: { key: string; count: number }[] = [
    { key: 'characters', count: characters.length },
    { key: 'world_settings', count: worlds.length },
    { key: 'organizations', count: organizations.length },
    { key: 'careers', count: careers.length },
    { key: 'outlines', count: outlines.length },
  ]
  const defaultTab = groupKeys.find((g) => g.count > 0)?.key ?? 'characters'

  // 章纲按卷分组
  const outlinesByVolume = new Map<string, { volumeNo: number; volumeTitle: string; items: Record<string, unknown>[] }>()
  for (const ol of [...outlines].sort((a, b) => (asNum(a.volume_no) ?? 1) - (asNum(b.volume_no) ?? 1) || (asNum(a.sort) ?? 0) - (asNum(b.sort) ?? 0))) {
    const volumeNo = asNum(ol.volume_no) ?? 1
    const volumeTitle = asStr(ol.volume_title)
    const key = `${volumeNo}:${volumeTitle}`
    const existing = outlinesByVolume.get(key)
    if (existing) existing.items.push(ol)
    else outlinesByVolume.set(key, { volumeNo, volumeTitle, items: [ol] })
  }

  const extraCounts = [
    fieldDefsRaw.length > 0 ? `字段 ${fieldDefsRaw.length}` : null,
    categories.length > 0 ? `分类 ${categories.length}` : null,
    relationships.length > 0 ? `关系 ${relationships.length}` : null,
    memberships.length > 0 ? `成员 ${memberships.length}` : null,
    assignments.length > 0 ? `职业挂接 ${assignments.length}` : null,
  ].filter((v): v is string => v !== null)

  const configStyle = config ? asRecord(config.style) : null
  const configTags = config ? asArray(config.tags).filter((t): t is string => typeof t === 'string' && t.trim().length > 0) : []

  return (
    <div className="workshop-preview">
      {config ? (
        <div className="workshop-section-box">
          <div className="workshop-section-header">
            <span>立项配置概览</span>
          </div>
          <div className="workshop-config-grid">
            {asStr(config.genre) && (
              <div className="workshop-config-item">
                <span className="workshop-config-label">题材</span>
                <span>{asStr(config.genre)}</span>
              </div>
            )}
            {asNum(config.target_words) !== null && (
              <div className="workshop-config-item">
                <span className="workshop-config-label">目标字数</span>
                <span>{formatTargetWords(asNum(config.target_words))}</span>
              </div>
            )}
            {asStr(config.audience) && (
              <div className="workshop-config-item">
                <span className="workshop-config-label">受众</span>
                <span>{asStr(config.audience)}</span>
              </div>
            )}
            {asStr(config.theme) && (
              <div className="workshop-config-item">
                <span className="workshop-config-label">主题</span>
                <span>{asStr(config.theme)}</span>
              </div>
            )}
            {configStyle && asStr(configStyle.name) && (
              <div className="workshop-config-item">
                <span className="workshop-config-label">默认写作风格</span>
                <span>{asStr(configStyle.name)}{asStr(configStyle.description) ? ` — ${asStr(configStyle.description)}` : ''}</span>
              </div>
            )}
          </div>
          {asStr(config.premise) && (
            <div style={{ marginTop: 10 }}>
              <div className="workshop-config-label">核心前提</div>
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{asStr(config.premise)}</div>
            </div>
          )}
          {asStr(config.synopsis) && (
            <div style={{ marginTop: 8 }}>
              <div className="workshop-config-label">简介</div>
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{asStr(config.synopsis)}</div>
            </div>
          )}
          {asStr(config.selling_points) && (
            <div style={{ marginTop: 8 }}>
              <div className="workshop-config-label">核心卖点</div>
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{asStr(config.selling_points)}</div>
            </div>
          )}
          {configTags.length > 0 && (
            <Space wrap size={[4, 6]} style={{ marginTop: 8 }}>
              {configTags.map((tag) => <Tag key={tag}>{tag}</Tag>)}
            </Space>
          )}
        </div>
      ) : (
        <div className="workshop-panel-bar">
          <span>
            <strong>纯设定卡包</strong>：不包含立项配置；导入个人模板库后，可在创建新书时直接作为世界观与设定起点。
          </span>
        </div>
      )}

      <Tabs
        size="small"
        defaultActiveKey={defaultTab}
        items={[
          {
            key: 'characters',
            label: `角色（${characters.length}）`,
            children: characters.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该模板不含角色条目" />
            ) : (
              <div className="workshop-entry-list">
                {characters.map((c, idx) => {
                  const aliases = asArray(c.aliases).filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
                  const lifeLabel = LIFE_STATUS_LABELS[asStr(c.life_status)] ?? ''
                  const detailRows = [
                    ['性格', asStr(c.personality)],
                    ['外貌', asStr(c.appearance)],
                    ['背景', asStr(c.background)],
                    ['人物档案', asStr(c.profile)],
                    ['当前状态', asStr(c.current_state)],
                    ...formatEntryFields(c).map((row) => [row.label, row.value]),
                  ].filter(([, val]) => val.trim().length > 0)
                  return (
                    <div key={asStr(c.ref) || idx} className="workshop-entry-card">
                      <Space wrap size={[6, 4]}>
                        <Typography.Text strong>{asStr(c.name)}</Typography.Text>
                        {asStr(c.role_type) && <Tag>{asStr(c.role_type)}</Tag>}
                        {lifeLabel && <Tag>{lifeLabel}</Tag>}
                        {(asStr(c.gender) || asStr(c.age)) && (
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {[asStr(c.gender), asStr(c.age)].filter(Boolean).join(' / ')}
                          </Typography.Text>
                        )}
                        {aliases.map((a) => <Tag key={a}>别名：{a}</Tag>)}
                      </Space>
                      {detailRows.length > 0 && (
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          {detailRows.map(([label, val]) => (
                            <div key={label} style={{ fontSize: 13 }}>
                              <Typography.Text type="secondary">{label}：</Typography.Text>
                              <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{val}</span>
                            </div>
                          ))}
                        </Space>
                      )}
                    </div>
                  )
                })}
              </div>
            ),
          },
          {
            key: 'world_settings',
            label: `世界观（${worlds.length}）`,
            children: worlds.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该模板不含世界观条目" />
            ) : (
              <div className="workshop-entry-list">
                {worlds.map((w, idx) => {
                  const aliases = asArray(w.aliases).filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
                  const fields = formatEntryFields(w)
                  return (
                    <div key={asStr(w.ref) || idx} className="workshop-entry-card">
                      <Space wrap size={[6, 4]}>
                        <Typography.Text strong>{asStr(w.title)}</Typography.Text>
                        <Tag>{WORLD_CATEGORY_LABELS[asStr(w.category)] ?? '其他'}</Tag>
                        {aliases.map((a) => <Tag key={a}>{a}</Tag>)}
                      </Space>
                      {asStr(w.content) && (
                        <Typography.Paragraph
                          ellipsis={{ rows: 3, expandable: true, symbol: '展开' }}
                          style={{ marginBottom: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                        >
                          {asStr(w.content)}
                        </Typography.Paragraph>
                      )}
                      {fields.map((row) => (
                        <div key={row.label} style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">{row.label}：</Typography.Text>
                          <span>{row.value}</span>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            ),
          },
          {
            key: 'organizations',
            label: `组织（${organizations.length}）`,
            children: organizations.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该模板不含组织条目" />
            ) : (
              <div className="workshop-entry-list">
                {organizations.map((o, idx) => {
                  const parentRef = asStr(o.parent_ref)
                  const parentName = parentRef ? orgNameMap.get(parentRef) : undefined
                  const powerLevel = asNum(o.power_level)
                  const fields = formatEntryFields(o)
                  return (
                    <div key={asStr(o.ref) || idx} className="workshop-entry-card">
                      <Space wrap size={[6, 4]}>
                        <Typography.Text strong>{asStr(o.name)}</Typography.Text>
                        {asStr(o.org_type) && <Tag>{asStr(o.org_type)}</Tag>}
                        {powerLevel !== null && <Tag>实力 {powerLevel}/100</Tag>}
                        {parentName && <Tag>上级组织：{parentName}</Tag>}
                        {asStr(o.location) && (
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            地点：{asStr(o.location)}
                          </Typography.Text>
                        )}
                      </Space>
                      {asStr(o.purpose) && (
                        <div style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">宗旨：</Typography.Text>
                          <span style={{ whiteSpace: 'pre-wrap' }}>{asStr(o.purpose)}</span>
                        </div>
                      )}
                      {asStr(o.description) && (
                        <div style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">说明：</Typography.Text>
                          <span style={{ whiteSpace: 'pre-wrap' }}>{asStr(o.description)}</span>
                        </div>
                      )}
                      {fields.map((row) => (
                        <div key={row.label} style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">{row.label}：</Typography.Text>
                          <span>{row.value}</span>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            ),
          },
          {
            key: 'careers',
            label: `职业（${careers.length}）`,
            children: careers.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该模板不含职业体系" />
            ) : (
              <div className="workshop-entry-list">
                {careers.map((career, idx) => {
                  const stages = asArray(career.stages)
                    .map(asRecord)
                    .filter((v): v is Record<string, unknown> => v !== null)
                    .sort((a, b) => (asNum(a.position) ?? 0) - (asNum(b.position) ?? 0))
                  return (
                    <div key={asStr(career.ref) || idx} className="workshop-entry-card">
                      <Space wrap size={[6, 4]}>
                        <Typography.Text strong>{asStr(career.name)}</Typography.Text>
                        <Tag>{asStr(career.kind) === 'sub' ? '副职' : '主职'}</Tag>
                      </Space>
                      {asStr(career.description) && <div style={{ fontSize: 13 }}>{asStr(career.description)}</div>}
                      {asStr(career.requirements) && (
                        <div style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">要求：</Typography.Text>
                          <span>{asStr(career.requirements)}</span>
                        </div>
                      )}
                      {asStr(career.abilities) && (
                        <div style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">能力：</Typography.Text>
                          <span>{asStr(career.abilities)}</span>
                        </div>
                      )}
                      {asStr(career.rules) && (
                        <div style={{ fontSize: 13 }}>
                          <Typography.Text type="secondary">规则：</Typography.Text>
                          <span>{asStr(career.rules)}</span>
                        </div>
                      )}
                      {stages.length > 0 && (
                        <div className="workshop-stage-ladder">
                          {stages.map((st, sIdx) => (
                            <div key={asStr(st.ref) || sIdx} style={{ fontSize: 13 }}>
                              <Typography.Text strong>{asStr(st.name)}</Typography.Text>
                              {asStr(st.description) && (
                                <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
                                  {asStr(st.description)}
                                </Typography.Text>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ),
          },
          {
            key: 'outlines',
            label: `章纲（${outlines.length}）`,
            children: outlines.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该模板不含章纲内容" />
            ) : (
              <div className="workshop-entry-list">
                {[...outlinesByVolume.values()].map((vol) => (
                  <div key={`${vol.volumeNo}:${vol.volumeTitle}`} className="workshop-section-box">
                    <div className="workshop-section-header">
                      <span>第 {vol.volumeNo} 卷{vol.volumeTitle ? `：${vol.volumeTitle}` : ''}</span>
                    </div>
                    <div className="workshop-entry-list">
                      {vol.items.map((ol, oIdx) => {
                        const plans = asArray(ol.plans)
                          .map(asRecord)
                          .filter((v): v is Record<string, unknown> => v !== null)
                          .sort((a, b) => (asNum(a.seq) ?? 0) - (asNum(b.seq) ?? 0))
                        return (
                          <div key={asStr(ol.ref) || oIdx} className="workshop-entry-card">
                            <Typography.Text strong>{asStr(ol.title)}</Typography.Text>
                            {asStr(ol.summary) && (
                              <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{asStr(ol.summary)}</div>
                            )}
                            {plans.map((plan, pIdx) => {
                              const charNames = asArray(plan.character_refs)
                                .map((r) => charNameMap.get(asStr(r)))
                                .filter((name): name is string => Boolean(name))
                              const keyEvents = asArray(plan.key_events).filter((e): e is string => typeof e === 'string' && e.length > 0)
                              return (
                                <div key={`${asNum(plan.seq) ?? pIdx}:${asStr(plan.title)}`} className="workshop-wf-node">
                                  <Space wrap size={[6, 4]}>
                                    <Typography.Text strong>
                                      第 {asNum(plan.seq) ?? pIdx + 1} 章 {asStr(plan.title)}
                                    </Typography.Text>
                                    {asNum(plan.est_words) !== null && (
                                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                        预计 {asNum(plan.est_words)!.toLocaleString('zh-CN')} 字
                                      </Typography.Text>
                                    )}
                                    {asStr(plan.emotion) && <Tag>{asStr(plan.emotion)}</Tag>}
                                  </Space>
                                  {asStr(plan.goal) && (
                                    <div style={{ fontSize: 12 }}>
                                      <Typography.Text type="secondary">目标：</Typography.Text>
                                      <span>{asStr(plan.goal)}</span>
                                    </div>
                                  )}
                                  {asStr(plan.summary) && (
                                    <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{asStr(plan.summary)}</div>
                                  )}
                                  {keyEvents.length > 0 && (
                                    <Space wrap size={[4, 4]}>
                                      {keyEvents.map((ev) => <Tag key={ev}>{ev}</Tag>)}
                                    </Space>
                                  )}
                                  {charNames.length > 0 && (
                                    <div style={{ fontSize: 12 }}>
                                      <Typography.Text type="secondary">关联角色：</Typography.Text>
                                      <span>{charNames.join('、')}</span>
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ),
          },
        ]}
      />

      {extraCounts.length > 0 && (
        <Collapse
          size="small"
          defaultActiveKey={[]}
          items={[
            {
              key: 'extras',
              label: `配套定义与关联（${extraCounts.join(' / ')}）`,
              children: (
                <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                  {fieldDefsRaw.length > 0 && (
                    <div>
                      <Typography.Text strong>自定义字段</Typography.Text>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {[...fieldDefMap.values()].map((def) => (
                          <li key={def.ref}>
                            {def.label}（{FIELD_TYPE_LABELS[def.field_type] ?? def.field_type}
                            {def.optionLabels.length > 0 ? `：${def.optionLabels.join('、')}` : ''}）
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {categories.length > 0 && (
                    <div>
                      <Typography.Text strong>自动分类</Typography.Text>
                      <Space wrap size={[6, 6]} style={{ display: 'flex', marginTop: 6 }}>
                        {categories.map((cat, idx) => (
                          <Tag key={asStr(cat.ref) || idx}>
                            {asStr(cat.name)}（{asStr(cat.match_mode) === 'any' ? '满足任一' : '满足全部'}）
                          </Tag>
                        ))}
                      </Space>
                    </div>
                  )}
                  {relationships.length > 0 && (
                    <div>
                      <Typography.Text strong>人物关系</Typography.Text>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {relationships.map((rel, idx) => {
                          const nameA = charNameMap.get(asStr(rel.a_ref)) ?? '角色甲'
                          const nameB = charNameMap.get(asStr(rel.b_ref)) ?? '角色乙'
                          const rt = relTypeMap.get(asStr(rel.type_ref))
                          const roleText = rt
                            ? (rt.roleA === rt.roleB ? rt.roleA : `${rt.roleA} / ${rt.roleB}`)
                            : '关联'
                          const statusText = RELATION_STATUS_LABELS[asStr(rel.status)]
                          return (
                            <li key={idx}>
                              {nameA} — {nameB} [{roleText}，亲密度 {asNum(rel.intimacy) ?? 0}
                              {statusText ? `，${statusText}` : ''}]
                              {asStr(rel.description) ? `：${asStr(rel.description)}` : ''}
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}
                  {memberships.length > 0 && (
                    <div>
                      <Typography.Text strong>组织成员</Typography.Text>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {memberships.map((m, idx) => {
                          const charName = charNameMap.get(asStr(m.character_ref)) ?? '成员'
                          const orgName = orgNameMap.get(asStr(m.organization_ref)) ?? '组织'
                          const pos = asStr(m.position) || '成员'
                          const statusText = MEMBERSHIP_STATUS_LABELS[asStr(m.status)]
                          return (
                            <li key={idx}>
                              {charName} / {orgName} / {pos}
                              {statusText ? `（${statusText}）` : ''}
                              {asStr(m.note) ? ` — ${asStr(m.note)}` : ''}
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}
                  {assignments.length > 0 && (
                    <div>
                      <Typography.Text strong>职业挂接</Typography.Text>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {assignments.map((a, idx) => {
                          const charName = charNameMap.get(asStr(a.character_ref)) ?? '角色'
                          const careerName = careerNameMap.get(asStr(a.career_ref)) ?? '职业'
                          const stageName = stageNameMap.get(asStr(a.stage_ref)) ?? '初始阶段'
                          const roleLabel = asStr(a.role) === 'sub' ? '副职' : '主职'
                          return (
                            <li key={idx}>
                              {charName} / {careerName} / {stageName}（{roleLabel}）
                              {asStr(a.note) ? ` — ${asStr(a.note)}` : ''}
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}
                </Space>
              ),
            },
          ]}
        />
      )}
    </div>
  )
}

interface ParsedWorkflowNode {
  key: string
  type: string
  typeLabel: string
  displayName: string
  groupKey: string | null
  text: string
  tags: string[]
  hasStage3d: boolean
}

function extractWorkflowParamTags(settings: Record<string, unknown> | null): string[] {
  if (!settings) return []
  const tags: string[] = []
  if (asStr(settings.aspect_ratio)) tags.push(`画幅 ${asStr(settings.aspect_ratio)}`)
  if (asNum(settings.duration_seconds) !== null) tags.push(`${asNum(settings.duration_seconds)} 秒`)
  if (asStr(settings.resolution)) tags.push(asStr(settings.resolution))
  if (asNum(settings.candidate_count) !== null && asNum(settings.candidate_count)! > 1) {
    tags.push(`${asNum(settings.candidate_count)} 张候选`)
  }
  const audioMode = asStr(settings.audio_mode)
  if (audioMode && AUDIO_MODE_LABELS[audioMode]) tags.push(AUDIO_MODE_LABELS[audioMode])
  const sheetMode = asStr(settings.sheet_mode)
  if (sheetMode && SHEET_MODE_LABELS[sheetMode]) tags.push(SHEET_MODE_LABELS[sheetMode])
  const lighting = asRecord(settings.lighting)
  if (lighting && asStr(lighting.preset) && LIGHTING_PRESET_LABELS[asStr(lighting.preset)]) {
    tags.push(LIGHTING_PRESET_LABELS[asStr(lighting.preset)])
  }
  const camera = asRecord(settings.camera_control)
  const cameraPreset = camera ? asStr(camera.preset) : ''
  if (cameraPreset && cameraPreset !== 'none' && CAMERA_PRESET_LABELS[cameraPreset]) {
    tags.push(CAMERA_PRESET_LABELS[cameraPreset])
  }
  if (asStr(settings.video_mode) === 'lip_sync') tags.push('口型同步')
  return tags
}

function DramaWorkflowContent({ content }: { content: Record<string, unknown> }) {
  const graph = asRecord(content.graph)
  if (!graph) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无画布工作流拓扑内容" />
  }

  const rawNodes = asArray(graph.nodes).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const rawEdges = asArray(graph.edges).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)
  const rawGroups = asArray(graph.groups).map(asRecord).filter((v): v is Record<string, unknown> => v !== null)

  const typeCounts: Record<string, number> = {}
  const nodes: ParsedWorkflowNode[] = []
  const displayNameByKey = new Map<string, string>()

  for (const raw of rawNodes) {
    const key = asStr(raw.key)
    const type = asStr(raw.type) || 'text'
    const seq = (typeCounts[type] ?? 0) + 1
    typeCounts[type] = seq
    const typeLabel = WORKSHOP_NODE_TYPE_LABELS[type] ?? type
    const settings = asRecord(raw.settings)
    const customTitle = asStr(settings?.title).trim()
    const displayName = customTitle || `${typeLabel} #${seq}`
    if (key) displayNameByKey.set(key, displayName)
    nodes.push({
      key: key || `${type}:${seq}`,
      type,
      typeLabel,
      displayName,
      groupKey: asStr(raw.group_key) || null,
      text: asStr(raw.text),
      tags: extractWorkflowParamTags(settings),
      hasStage3d: Boolean(asRecord(settings?.stage3d)),
    })
  }

  const groupKeys = new Set(rawGroups.map((g) => asStr(g.key)).filter(Boolean))
  const groupedSections: { key: string; title: string; nodes: ParsedWorkflowNode[] }[] = rawGroups.map((g, idx) => {
    const key = asStr(g.key) || `group:${idx}`
    return {
      key,
      title: asStr(g.title) || `分组 ${idx + 1}`,
      nodes: nodes.filter((n) => n.groupKey === key),
    }
  })
  const standaloneNodes = nodes.filter((n) => !n.groupKey || !groupKeys.has(n.groupKey))
  if (standaloneNodes.length > 0) {
    groupedSections.push({ key: '__standalone__', title: '独立节点', nodes: standaloneNodes })
  }

  return (
    <div className="workshop-preview">
      <div className="workshop-panel-bar">
        <Space wrap size={[12, 4]}>
          <span><strong>{nodes.length}</strong> 个节点</span>
          <span><strong>{rawEdges.length}</strong> 条连线</span>
          <span><strong>{rawGroups.length}</strong> 个分组</span>
        </Space>
        <Space wrap size={[6, 4]}>
          {Object.entries(typeCounts).map(([type, count]) => (
            <span key={type} className="workshop-specimen-chip">
              {WORKSHOP_NODE_TYPE_LABELS[type] ?? type} {count}
            </span>
          ))}
        </Space>
      </div>

      <div className="workshop-entry-list">
        {groupedSections.map((section) => (
          <div key={section.key} className="workshop-wf-group">
            <div className="workshop-section-header" style={{ marginBottom: 2 }}>
              <span>{section.title}</span>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {section.nodes.length} 个节点
              </Typography.Text>
            </div>
            {section.nodes.length === 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>该分组内暂无节点</Typography.Text>
            ) : (
              section.nodes.map((node) => (
                <div key={node.key} className="workshop-wf-node">
                  <Space wrap size={[6, 4]}>
                    <Tag>{node.typeLabel}</Tag>
                    <Typography.Text strong>{node.displayName}</Typography.Text>
                    {node.tags.map((t) => <span key={t} className="workshop-specimen-chip">{t}</span>)}
                  </Space>
                  {node.hasStage3d && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      包含 3D 导演台机位与站位参数，导入后不含单剧角色绑定
                    </Typography.Text>
                  )}
                  {node.text && (
                    <Typography.Paragraph
                      ellipsis={{ rows: 4, expandable: true, symbol: '展开' }}
                      style={{ marginBottom: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13 }}
                    >
                      {node.text}
                    </Typography.Paragraph>
                  )}
                </div>
              ))
            )}
          </div>
        ))}
      </div>

      <div className="workshop-section-box">
        <div className="workshop-section-header">
          <span>有向连线拓扑</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {rawEdges.length} 条
          </Typography.Text>
        </div>
        {rawEdges.length === 0 ? (
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>该工作流未配置节点连线</Typography.Text>
        ) : (
          <div className="workshop-wf-edge-list">
            {rawEdges.map((edge, idx) => {
              const sourceName = displayNameByKey.get(asStr(edge.source_key)) ?? '上游节点'
              const targetName = displayNameByKey.get(asStr(edge.target_key)) ?? '下游节点'
              const role = asStr(edge.role) || 'default'
              return (
                <div key={idx} className="workshop-wf-edge">
                  <span>{sourceName} → {targetName}</span>
                  <Tag style={{ marginInlineEnd: 0 }}>{WORKSHOP_EDGE_ROLE_LABELS[role] ?? role}</Tag>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

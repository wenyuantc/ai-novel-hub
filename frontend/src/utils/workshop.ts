import { ApiError } from '../api/client'
import type {
  PromptTemplateDetail, WorkshopCategory, WorkshopContentSummary,
  WorkshopImportConflict, WorkshopItem, WorkshopKind, WorkshopPrepareKind,
  WorkshopSubmission, WorkshopSubmissionStatus, WorkshopSubmit, WritingStyle,
} from '../api/types'
import { STYLE_FIELD_KEYS } from './styles'

export const WORKSHOP_CATEGORIES: Record<WorkshopCategory, string> = {
  general: '通用', xuanhuan: '玄幻仙侠', wuxia: '武侠', romance: '言情', scifi: '科幻',
  suspense: '悬疑', history: '历史', urban: '都市', other: '其他',
}

export const WORKSHOP_KIND_ORDER: readonly WorkshopKind[] = [
  'style', 'prompt', 'skill', 'prompt_component', 'novel_template', 'drama_workflow',
]

export const WORKSHOP_KINDS: Record<WorkshopKind, string> = {
  style: '写作风格',
  prompt: '提示词模板',
  skill: '写作技能',
  prompt_component: '提示词组件',
  novel_template: '小说模板与设定卡',
  drama_workflow: '画布工作流',
}

export const WORKSHOP_KIND_FAMILY: Record<WorkshopKind, 'craft' | 'component' | 'template' | 'workflow'> = {
  style: 'craft',
  prompt: 'craft',
  skill: 'component',
  prompt_component: 'component',
  novel_template: 'template',
  drama_workflow: 'workflow',
}

export const WORKSHOP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

export const WORKSHOP_NODE_TYPE_LABELS: Record<string, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
  script: '剧本',
  note: '便签',
  stage3d: '3D 导演台',
  ref: '引用',
}

export const WORKSHOP_EDGE_ROLE_LABELS: Record<string, string> = {
  default: '默认连接',
  first_frame: '首帧',
  last_frame: '尾帧',
  reference: '参考图',
  audio: '音频',
  motion_ref: '运动参考',
  style_ref: '风格参考',
}

export const SUBMISSION_STATUS: Record<WorkshopSubmissionStatus, { label: string; color: string }> = {
  pending: { label: '待审核', color: 'gold' }, approved: { label: '已通过', color: 'green' },
  rejected: { label: '已驳回', color: 'red' }, cancelled: { label: '已撤回', color: 'default' },
}
export const workshopCategoryOptions = Object.entries(WORKSHOP_CATEGORIES).map(([value, label]) => ({ value, label }))

/** 查询串只决定已授权的页签，不能授予普通用户审核入口。 */
export function workshopTab(value: string | null, isAdmin: boolean): 'browse' | 'mine' | 'review' {
  if (value === 'mine') return 'mine'
  if (value === 'review' && isAdmin) return 'review'
  return 'browse'
}

export function normalizeWorkshopTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))]
}
export function workshopTagsError(tags: string[]): string | null {
  if (tags.length > 5) return '最多填写 5 个标签'
  if (tags.some((t) => !t.trim() || Array.from(t).length > 12 || /["\\\n\r]/.test(t))) return '标签须为 1–12 字，不能包含引号、反斜线或换行'
  return null
}
export function styleShare(style: WritingStyle): WorkshopSubmit {
  return {
    kind: 'style', name: style.name, description: style.description, category: 'general', tags: [], is_anonymous: false,
    content: Object.fromEntries(STYLE_FIELD_KEYS.map((key) => [key, style[key]])),
  }
}
export function promptShare(detail: PromptTemplateDetail): WorkshopSubmit | null {
  if (!detail.override) return null
  return {
    kind: 'prompt', prompt_key: detail.key, name: detail.name, description: detail.description,
    category: 'general', tags: [], is_anonymous: false,
    content: { system: detail.override.system, user: detail.override.user },
  }
}
export function updateShare(item: WorkshopItem | WorkshopSubmission): WorkshopSubmit {
  return {
    kind: item.kind, item_id: 'is_mine' in item ? item.id : item.item_id, prompt_key: item.prompt_key,
    name: item.name, description: item.description, category: item.category, tags: item.tags,
    is_anonymous: item.is_anonymous, content: { ...item.content },
  }
}
export function canRestoreWorkshopItem(item: WorkshopItem, isAdmin: boolean): boolean {
  return item.status === 'hidden' && (isAdmin || (item.is_mine && item.hidden_by === 'author'))
}
/** 首次审核通过也会回写 item_id，通过后不能再靠该字段区分首次或更新。 */
export function workshopSubmissionKindLabel(submission: Pick<WorkshopSubmission, 'item_id' | 'status'>): string {
  return submission.status === 'approved' ? '已发布' : submission.item_id ? '条目更新' : '首次提交'
}
/** 停用的覆盖不生效：导入对比应使用当前系统默认。 */
export function workshopImportPairs(detail: PromptTemplateDetail, content: Record<string, unknown>) {
  const current = detail.override?.enabled ? detail.override : { system: detail.default_system, user: detail.default_user }
  return [
    { label: '系统段', a: current.system, b: typeof content.system === 'string' ? content.system : '' },
    { label: '用户段', a: current.user, b: typeof content.user === 'string' ? content.user : '' },
  ]
}

export function emptyWorkshopShare(kind: WorkshopKind): WorkshopSubmit {
  const base = { kind, name: '', description: '', category: 'general' as const, tags: [] as string[], is_anonymous: false }
  if (kind === 'prompt') return { ...base, prompt_key: '', content: { system: '', user: '' } }
  if (kind === 'style') return { ...base, content: Object.fromEntries(STYLE_FIELD_KEYS.map((k) => [k, ''])) }
  if (kind === 'skill') {
    return { ...base, content: { slug: '', skill_category: '', triggers: [], body: '', inputs: [], references: [] } }
  }
  if (kind === 'prompt_component') return { ...base, content: { slug: '', content: '' } }
  return { ...base, content: {} }
}

const PREPARE_KINDS = new Set<WorkshopPrepareKind>(['skill', 'prompt_component', 'novel_template', 'drama_workflow'])

export function isWorkshopPrepareKind(kind: unknown): kind is WorkshopPrepareKind {
  return typeof kind === 'string' && PREPARE_KINDS.has(kind as WorkshopPrepareKind)
}

/** 解析后端 409 workshop_import_conflict 冲突载荷；不是该冲突时返回 null。 */
export function parseWorkshopImportConflict(err: unknown): WorkshopImportConflict | null {
  if (!(err instanceof ApiError) || err.status !== 409 || !err.body) return null
  if (err.body.code !== 'workshop_import_conflict') return null
  const kind = err.body.kind
  if (!isWorkshopPrepareKind(kind)) return null
  const suggestedName = typeof err.body.suggested_name === 'string' ? err.body.suggested_name : ''
  if (!suggestedName) return null
  return {
    code: 'workshop_import_conflict',
    detail: err.detail || '个人资产库中已存在同名或同标识资产',
    kind,
    conflict_name: Boolean(err.body.conflict_name),
    conflict_slug: Boolean(err.body.conflict_slug),
    suggested_name: suggestedName,
    suggested_slug: typeof err.body.suggested_slug === 'string' ? err.body.suggested_slug : null,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 安全派生卡片摘要：优先使用后端返回的 item.summary，缺省字段从 item.content 兜底计算。 */
export function deriveWorkshopSummary(
  item: Pick<WorkshopItem, 'kind' | 'prompt_key' | 'content' | 'summary'>,
): WorkshopContentSummary {
  const s = item.summary ?? {}
  const content = asRecord(item.content) ?? {}

  if (item.kind === 'style') {
    const filled = asNumber(s.filled_fields) ?? STYLE_FIELD_KEYS.filter((k) => asString(content[k]).trim().length > 0).length
    const hasSample = typeof s.has_sample === 'boolean' ? s.has_sample : asString(content.sample).trim().length > 0
    return { ...s, filled_fields: filled, has_sample: hasSample }
  }

  if (item.kind === 'prompt') {
    return { ...s, prompt_key: s.prompt_key ?? item.prompt_key ?? null }
  }

  if (item.kind === 'skill') {
    const body = asString(content.body)
    const triggers = Array.isArray(s.triggers)
      ? s.triggers.filter((t): t is string => typeof t === 'string')
      : asArray(content.triggers).filter((t): t is string => typeof t === 'string')
    return {
      ...s,
      slug: s.slug ?? (asString(content.slug) || null),
      skill_category: s.skill_category ?? (asString(content.skill_category) || null),
      triggers,
      input_count: asNumber(s.input_count) ?? asArray(content.inputs).length,
      reference_count: asNumber(s.reference_count) ?? asArray(content.references).length,
      char_count: asNumber(s.char_count) ?? Array.from(body).length,
    }
  }

  if (item.kind === 'prompt_component') {
    const body = asString(content.content)
    return {
      ...s,
      slug: s.slug ?? (asString(content.slug) || null),
      char_count: asNumber(s.char_count) ?? Array.from(body).length,
    }
  }

  if (item.kind === 'novel_template') {
    const snapshot = asRecord(content.snapshot)
    const rawCounts = asRecord(s.counts) ?? asRecord(content.counts)
    const counts = {
      characters: asNumber(rawCounts?.characters) ?? asArray(snapshot?.characters).length,
      world_settings: asNumber(rawCounts?.world_settings) ?? asArray(snapshot?.world_settings).length,
      organizations: asNumber(rawCounts?.organizations) ?? asArray(snapshot?.organizations).length,
      careers: asNumber(rawCounts?.careers) ?? asArray(snapshot?.careers).length,
      outlines: asNumber(rawCounts?.outlines) ?? asArray(snapshot?.outlines).length,
      images: 0,
    }
    const includeConfig = typeof s.include_config === 'boolean'
      ? s.include_config
      : typeof content.include_config === 'boolean'
        ? content.include_config
        : Boolean(snapshot?.config)
    return { ...s, include_config: includeConfig, counts }
  }

  // drama_workflow
  const graph = asRecord(content.graph)
  const nodes = asArray(graph?.nodes)
  const edges = asArray(graph?.edges)
  const groups = asArray(graph?.groups)
  let nodeTypeCounts = s.node_type_counts ?? null
  if (!nodeTypeCounts && nodes.length > 0) {
    const map: Record<string, number> = {}
    for (const raw of nodes) {
      const node = asRecord(raw)
      const type = asString(node?.type)
      if (!type) continue
      map[type] = (map[type] ?? 0) + 1
    }
    nodeTypeCounts = map
  }
  return {
    ...s,
    node_count: asNumber(s.node_count) ?? asNumber(content.node_count) ?? nodes.length,
    edge_count: asNumber(s.edge_count) ?? asNumber(content.edge_count) ?? edges.length,
    group_count: asNumber(s.group_count) ?? asNumber(content.group_count) ?? groups.length,
    node_type_counts: nodeTypeCounts,
  }
}

export interface WorkshopImportMeta {
  importLabel: string
  reimportLabel: string
  successToast: (name?: string | null) => string
  renamedToast: (name: string) => string
  libraryTo: string
  libraryLabel: string
  libraryHint?: string
  cleanupHint: string
}

/** 六类资产的导入按钮文案、成功提示与个人库直达链接（对齐 ui-design.md §5.1）。 */
export function workshopImportMeta(kind: WorkshopKind, promptKey?: string | null): WorkshopImportMeta {
  switch (kind) {
    case 'style':
      return {
        importLabel: '导入到我的风格库',
        reimportLabel: '再次导入',
        successToast: () => '已导入到我的风格库',
        renamedToast: (name) => `已另存为「${name}」并导入`,
        libraryTo: '/styles',
        libraryLabel: '打开风格库',
        cleanupHint: '前往写作风格库清理旧条目后再试',
      }
    case 'prompt':
      return {
        importLabel: '覆盖并启用模板',
        reimportLabel: '再次导入',
        successToast: () => '已覆盖并启用模板；导入前内容可从历史版本恢复',
        renamedToast: (name) => `已另存为「${name}」并导入`,
        libraryTo: `/prompt-templates?key=${encodeURIComponent(promptKey ?? '')}`,
        libraryLabel: '打开模板与历史版本',
        cleanupHint: '前往提示词模板页查看后再试',
      }
    case 'skill':
      return {
        importLabel: '导入到我的技能库',
        reimportLabel: '再次导入',
        successToast: (name) => (name ? `已导入「${name}」到我的技能库` : '已导入到我的技能库'),
        renamedToast: (name) => `已另存为「${name}」并导入`,
        libraryTo: '/skills',
        libraryLabel: '打开写作技能库',
        cleanupHint: '前往写作技能库清理旧条目后再试',
      }
    case 'prompt_component':
      return {
        importLabel: '导入到我的组件库',
        reimportLabel: '再次导入',
        successToast: (name) => (name ? `已导入「${name}」到我的组件库` : '已导入到我的组件库'),
        renamedToast: (name) => `已另存为「${name}」并导入`,
        libraryTo: '/prompt-components',
        libraryLabel: '打开提示词组件库',
        cleanupHint: '前往提示词组件库清理旧条目后再试',
      }
    case 'novel_template':
      return {
        importLabel: '导入到我的模板库',
        reimportLabel: '再次导入',
        successToast: (name) => (name ? `已导入「${name}」到我的模板库，可用于创建新书` : '已导入到我的模板库，可用于创建新书'),
        renamedToast: (name) => `已另存为「${name}」并导入`,
        libraryTo: '/novel-templates',
        libraryLabel: '打开小说模板库',
        cleanupHint: '前往小说模板库清理旧条目后再试',
      }
    case 'drama_workflow':
      return {
        importLabel: '导入到我的画布工作流',
        reimportLabel: '再次导入',
        successToast: (name) => (name ? `已导入「${name}」到我的画布工作流` : '已导入到我的画布工作流'),
        renamedToast: (name) => `已另存为「${name}」并导入`,
        libraryTo: '/projects',
        libraryLabel: '返回作品书库',
        libraryHint: '前往任意短剧项目的无限画布 → 工作流面板使用',
        cleanupHint: '前往任意短剧项目的画布工作流面板清理旧模板后再试',
      }
  }
}

export function formatWorkshopKB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024) return '< 1 KB'
  return `${Math.round(bytes / 1024).toLocaleString('zh-CN')} KB`
}

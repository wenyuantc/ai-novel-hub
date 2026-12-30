// 网文多平台无损排版纯函数引擎与按账号+作品隔离的本地偏好记忆。
import type { ReaderBlock } from '../api/reader'

export type PlatformPresetKey = 'qidian' | 'fanqie' | 'jinjiang' | 'ciweimao' | 'webnovel' | 'custom'
export type QuoteStyle = 'preserve' | 'curly_cn' | 'corner_cn' | 'straight_en'

export interface TypesettingRule {
  indentTwoFullWidthSpaces: boolean
  blankLineBetweenParagraphs: boolean
  quoteStyle: QuoteStyle
  normalizePunctuation: boolean
}

export interface PlatformPresetDefinition {
  key: PlatformPresetKey
  label: string
  shortLabel: string
  rule: TypesettingRule
}

export interface TypesettingPrefs {
  preset: PlatformPresetKey
  customRule: TypesettingRule
}

const QIDIAN_RULE: TypesettingRule = {
  indentTwoFullWidthSpaces: true,
  blankLineBetweenParagraphs: false,
  quoteStyle: 'curly_cn',
  normalizePunctuation: true,
}

export const PLATFORM_PRESETS: Record<PlatformPresetKey, PlatformPresetDefinition> = {
  qidian: {
    key: 'qidian',
    label: '起点 / 阅文',
    shortLabel: '起点',
    rule: { ...QIDIAN_RULE },
  },
  fanqie: {
    key: 'fanqie',
    label: '番茄小说',
    shortLabel: '番茄',
    rule: {
      indentTwoFullWidthSpaces: true,
      blankLineBetweenParagraphs: true,
      quoteStyle: 'curly_cn',
      normalizePunctuation: true,
    },
  },
  jinjiang: {
    key: 'jinjiang',
    label: '晋江文学城',
    shortLabel: '晋江',
    rule: {
      indentTwoFullWidthSpaces: true,
      blankLineBetweenParagraphs: false,
      quoteStyle: 'curly_cn',
      normalizePunctuation: true,
    },
  },
  ciweimao: {
    key: 'ciweimao',
    label: '刺猬猫 / 轻小说',
    shortLabel: '刺猬猫',
    rule: {
      indentTwoFullWidthSpaces: true,
      blankLineBetweenParagraphs: true,
      quoteStyle: 'corner_cn',
      normalizePunctuation: true,
    },
  },
  webnovel: {
    key: 'webnovel',
    label: '海外 Webnovel',
    shortLabel: 'Webnovel',
    rule: {
      indentTwoFullWidthSpaces: false,
      blankLineBetweenParagraphs: true,
      quoteStyle: 'straight_en',
      normalizePunctuation: false,
    },
  },
  custom: {
    key: 'custom',
    label: '自定义规则',
    shortLabel: '自定义',
    rule: { ...QIDIAN_RULE },
  },
}

export const PLATFORM_PRESET_LIST: PlatformPresetDefinition[] = [
  PLATFORM_PRESETS.qidian,
  PLATFORM_PRESETS.fanqie,
  PLATFORM_PRESETS.jinjiang,
  PLATFORM_PRESETS.ciweimao,
  PLATFORM_PRESETS.webnovel,
  PLATFORM_PRESETS.custom,
]

export const QUOTE_STYLE_OPTIONS: { value: QuoteStyle; label: string }[] = [
  { value: 'preserve', label: '保持原样' },
  { value: 'curly_cn', label: '中文弯引号 “”‘’' },
  { value: 'corner_cn', label: '直角引号 「」『』' },
  { value: 'straight_en', label: '英文直引号 ""\'\'' },
]

export function defaultTypesettingRule(): TypesettingRule {
  return { ...QIDIAN_RULE }
}

export function defaultTypesettingPrefs(): TypesettingPrefs {
  return { preset: 'qidian', customRule: defaultTypesettingRule() }
}

export function resolveTypesettingRule(prefs: TypesettingPrefs): TypesettingRule {
  return prefs.preset === 'custom' ? prefs.customRule : PLATFORM_PRESETS[prefs.preset].rule
}

/** 去除段首尾半角空格、全角空格、制表符与 BOM，杜绝二次叠加缩进。 */
function trimParagraphWhitespace(line: string): string {
  return line.replace(/^[\s\u3000\uFEFF]+|[\s\u3000\uFEFF]+$/g, '')
}

/** 判定纯场景分隔行（如 ***、---、———、===、* * * 等）；此类行不加段首缩进也不做破折号归一。 */
export function isSceneDivider(paragraph: string): boolean {
  const compact = paragraph.replace(/[\s\u3000]+/g, '')
  return compact.length >= 3 && /^[*=\-_—~◆◇★☆]+$/.test(compact)
}

/** 按 ReaderBlock（码点区间）或纯文本换行提取干净的自然段列表。 */
export function extractParagraphs(content: string, blocks?: ReaderBlock[] | null): string[] {
  if (blocks && blocks.length > 0) {
    const points = Array.from(content)
    const result: string[] = []
    for (const block of blocks) {
      const start = Math.max(0, Math.min(block.start, points.length))
      const end = Math.max(start, Math.min(block.end, points.length))
      const slice = points.slice(start, end).join('')
      for (const rawLine of slice.split(/\r?\n|\r/)) {
        const cleaned = trimParagraphWhitespace(rawLine)
        if (cleaned) result.push(cleaned)
      }
    }
    return result
  }
  const result: string[] = []
  for (const rawLine of content.split(/\r?\n|\r/)) {
    const cleaned = trimParagraphWhitespace(rawLine)
    if (cleaned) result.push(cleaned)
  }
  return result
}

/** 标点标准化：省略号统一为 ……，破折号统一为 ——（不误伤英文单词内单连字符）。 */
export function normalizeChinesePunctuation(text: string): string {
  return text
    .replace(/\.{3,}|·{3,}|…+/g, '……')
    .replace(/-{2,}|—+/g, '——')
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch)
}

/** 判断单引号/右弯单引号是否位于 ASCII 字母或数字之间（如 don't、It's、rock'n'roll、90's）。 */
function isEnglishApostrophe(chars: string[], index: number): boolean {
  return isAsciiWordChar(chars[index - 1]) && isAsciiWordChar(chars[index + 1])
}

/** 双层嵌套引号无损状态机：保护英文撇号，支持弯引号、直角引号与直引号互转。 */
export function normalizeQuotes(text: string, style: QuoteStyle): string {
  if (style === 'preserve') return text
  const chars = Array.from(text)

  if (style === 'straight_en') {
    return chars.map((ch) => {
      if (ch === '“' || ch === '”' || ch === '「' || ch === '」') return '"'
      if (ch === '‘' || ch === '’' || ch === '『' || ch === '』') return "'"
      return ch
    }).join('')
  }

  const outerOpen = style === 'curly_cn' ? '“' : '「'
  const outerClose = style === 'curly_cn' ? '”' : '」'
  const innerOpen = style === 'curly_cn' ? '‘' : '『'
  const innerClose = style === 'curly_cn' ? '’' : '』'

  // 预先配对成对出现的直双引号与非撇号直单引号，避免孤立的尺寸符号（如 5'10"）或所有格（boys'）被误改。
  const doublePositions: number[] = []
  const singlePositions: number[] = []
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]
    if (ch === '"') doublePositions.push(i)
    else if (ch === "'" && !isEnglishApostrophe(chars, i)) singlePositions.push(i)
  }

  const straightDoubleRole = new Map<number, 'open' | 'close'>()
  const pairedDoubles = doublePositions.length - (doublePositions.length % 2)
  for (let i = 0; i < pairedDoubles; i += 2) {
    straightDoubleRole.set(doublePositions[i], 'open')
    straightDoubleRole.set(doublePositions[i + 1], 'close')
  }

  const straightSingleRole = new Map<number, 'open' | 'close'>()
  const pairedSingles = singlePositions.length - (singlePositions.length % 2)
  for (let i = 0; i < pairedSingles; i += 2) {
    straightSingleRole.set(singlePositions[i], 'open')
    straightSingleRole.set(singlePositions[i + 1], 'close')
  }

  // 栈记录外层/内层嵌套关系：当外层尚未闭合又出现外层开引号时，自动降级为内层引号。
  const stack: Array<'outer' | 'inner'> = []
  const out: string[] = []

  const pushOuter = () => {
    if (stack.includes('outer')) {
      stack.push('inner')
      out.push(innerOpen)
    } else {
      stack.push('outer')
      out.push(outerOpen)
    }
  }

  const popOuter = () => {
    const top = stack[stack.length - 1]
    if (top === 'inner') {
      stack.pop()
      out.push(innerClose)
    } else if (top === 'outer') {
      stack.pop()
      out.push(outerClose)
    } else {
      out.push(outerClose)
    }
  }

  const pushInner = () => {
    stack.push('inner')
    out.push(innerOpen)
  }

  const popInner = () => {
    if (stack[stack.length - 1] === 'inner') stack.pop()
    out.push(innerClose)
  }

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]
    if (ch === '“' || ch === '「') {
      pushOuter()
    } else if (ch === '”' || ch === '」') {
      popOuter()
    } else if (ch === '‘' || ch === '『') {
      pushInner()
    } else if (ch === '’' || ch === '』') {
      if (ch === '’' && isEnglishApostrophe(chars, i)) out.push(ch)
      else popInner()
    } else if (ch === '"') {
      const role = straightDoubleRole.get(i)
      if (role === 'open') pushOuter()
      else if (role === 'close') popOuter()
      else out.push(ch)
    } else if (ch === "'") {
      const role = straightSingleRole.get(i)
      if (role === 'open') pushInner()
      else if (role === 'close') popInner()
      else out.push(ch)
    } else {
      out.push(ch)
    }
  }

  return out.join('')
}

/** 按指定排版规则无损转换正文（不修改原稿）。 */
export function formatManuscriptForPlatform(
  content: string,
  rule: TypesettingRule,
  blocks?: ReaderBlock[] | null,
): string {
  const paragraphs = extractParagraphs(content, blocks)
  if (paragraphs.length === 0) return ''
  const indent = rule.indentTwoFullWidthSpaces ? '\u3000\u3000' : ''
  const separator = rule.blankLineBetweenParagraphs ? '\n\n' : '\n'
  return paragraphs.map((paragraph) => {
    if (isSceneDivider(paragraph)) return paragraph
    let line = paragraph
    if (rule.normalizePunctuation) line = normalizeChinesePunctuation(line)
    line = normalizeQuotes(line, rule.quoteStyle)
    return `${indent}${line}`
  }).join(separator)
}

/** 格式化单侧作者的话：统一换行并清理每行行尾空白，不强加段首两全角空格缩进。 */
export function formatAuthorNote(note: string): string {
  const normalized = note.replace(/\r\n?/g, '\n')
  const cleaned = normalized
    .split('\n')
    .map((line) => line.replace(/[ \t\u3000]+$/g, ''))
    .join('\n')
    .replace(/^\n+|\n+$/g, '')
  return cleaned
}

/** 合并格式化前置与后置作者的话，供需要一次复制时复用。 */
export function formatCombinedAuthorNotes(before: string, after: string): string {
  const b = formatAuthorNote(before)
  const a = formatAuthorNote(after)
  if (b && a) return `前置作话：\n${b}\n\n后置作话：\n${a}`
  return b || a
}

/** 仅用于只读排版预览的可视化缩进与空行标记，不影响真实剪贴板内容。 */
export function renderWhitespaceMarkers(formatted: string): string {
  if (!formatted) return ''
  return formatted.split('\n').map((line) => {
    if (line === '') return '↵（空行）'
    return line.replace(/^\u3000+/, (spaces) => '␣'.repeat(spaces.length))
  }).join('\n')
}

const QUOTE_STYLE_SUMMARY: Record<QuoteStyle, string> = {
  preserve: '保留原引号',
  curly_cn: '中文弯引号',
  corner_cn: '直角引号',
  straight_en: '英文直引号',
}

/** 生成当前排版规则的自然语言摘要。 */
export function describeTypesettingRule(rule: TypesettingRule): string {
  const parts = [
    rule.indentTwoFullWidthSpaces ? '段首两全角空格' : '无段首缩进',
    rule.blankLineBetweenParagraphs ? '段间空一行' : '段间无空行',
    QUOTE_STYLE_SUMMARY[rule.quoteStyle],
    rule.normalizePunctuation ? '标准化省略号与破折号' : '保留原标点',
  ]
  return parts.join('，')
}

const VALID_PRESETS = new Set<string>(PLATFORM_PRESET_LIST.map((item) => item.key))
const VALID_QUOTES = new Set<string>(QUOTE_STYLE_OPTIONS.map((item) => item.value))

export function typesettingPrefsKey(userId: number, projectId: number): string {
  return `ainovel:typesetting-prefs:v1:${userId}:${projectId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRule(raw: unknown): TypesettingRule {
  const fallback = defaultTypesettingRule()
  if (!isRecord(raw)) return fallback
  return {
    indentTwoFullWidthSpaces: typeof raw.indentTwoFullWidthSpaces === 'boolean'
      ? raw.indentTwoFullWidthSpaces : fallback.indentTwoFullWidthSpaces,
    blankLineBetweenParagraphs: typeof raw.blankLineBetweenParagraphs === 'boolean'
      ? raw.blankLineBetweenParagraphs : fallback.blankLineBetweenParagraphs,
    quoteStyle: typeof raw.quoteStyle === 'string' && VALID_QUOTES.has(raw.quoteStyle)
      ? raw.quoteStyle as QuoteStyle : fallback.quoteStyle,
    normalizePunctuation: typeof raw.normalizePunctuation === 'boolean'
      ? raw.normalizePunctuation : fallback.normalizePunctuation,
  }
}

/** 按 userId + projectId 读取排版偏好；userId 缺失或数据损坏时安全回落默认（qidian），绝不跨账号混用。 */
export function readTypesettingPrefs(userId: number | null | undefined, projectId: number): TypesettingPrefs {
  const fallback = defaultTypesettingPrefs()
  if (userId == null || !Number.isFinite(userId) || !Number.isFinite(projectId)) return fallback
  try {
    if (typeof globalThis.localStorage === 'undefined') return fallback
    const raw = globalThis.localStorage.getItem(typesettingPrefsKey(userId, projectId))
    if (!raw) return fallback
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return fallback
    const preset = typeof parsed.preset === 'string' && VALID_PRESETS.has(parsed.preset)
      ? parsed.preset as PlatformPresetKey : fallback.preset
    return { preset, customRule: parseRule(parsed.customRule) }
  } catch {
    return fallback
  }
}

/** 按 userId + projectId 持久化排版偏好；userId 缺失时不写 localStorage。 */
export function saveTypesettingPrefs(
  userId: number | null | undefined,
  projectId: number,
  prefs: TypesettingPrefs,
): void {
  if (userId == null || !Number.isFinite(userId) || !Number.isFinite(projectId)) return
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    globalThis.localStorage.setItem(typesettingPrefsKey(userId, projectId), JSON.stringify(prefs))
  } catch {
    // 浏览器配额或隐私模式限制时静默降级为内存态
  }
}

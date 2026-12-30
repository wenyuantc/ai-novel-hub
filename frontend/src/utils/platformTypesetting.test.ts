import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ReaderBlock } from '../api/reader'
import {
  PLATFORM_PRESETS,
  defaultTypesettingPrefs,
  describeTypesettingRule,
  extractParagraphs,
  formatAuthorNote,
  formatCombinedAuthorNotes,
  formatManuscriptForPlatform,
  isSceneDivider,
  normalizeChinesePunctuation,
  normalizeQuotes,
  readTypesettingPrefs,
  renderWhitespaceMarkers,
  resolveTypesettingRule,
  saveTypesettingPrefs,
  typesettingPrefsKey,
} from './platformTypesetting'

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    get length() { return store.size },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => { store.delete(key) },
    setItem: (key: string, value: string) => { store.set(key, value) },
  } satisfies Storage
}

describe('platformTypesetting 无损多平台排版引擎', () => {
  const sample = '  \u3000\u3000第一段："他说：\'It\'s well-known...\'"  \n\n\u3000\u3000第二段--「别回头」···\n***\n第三段：『好的』—结束了。'

  it('起点 / 阅文预设：两全角缩进、无段间空行、中文弯引号与标点标准化', () => {
    const out = formatManuscriptForPlatform(sample, PLATFORM_PRESETS.qidian.rule)
    expect(out).toBe([
      '\u3000\u3000第一段：“他说：‘It\'s well-known……’”',
      '\u3000\u3000第二段——“别回头”……',
      '***',
      '\u3000\u3000第三段：‘好的’——结束了。',
    ].join('\n'))
  })

  it('番茄小说预设：两全角缩进、段间空一行、中文弯引号与标点标准化', () => {
    const out = formatManuscriptForPlatform(sample, PLATFORM_PRESETS.fanqie.rule)
    expect(out).toBe([
      '\u3000\u3000第一段：“他说：‘It\'s well-known……’”',
      '\u3000\u3000第二段——“别回头”……',
      '***',
      '\u3000\u3000第三段：‘好的’——结束了。',
    ].join('\n\n'))
  })

  it('晋江文学城预设：两全角缩进、无段间空行、中文弯引号', () => {
    const out = formatManuscriptForPlatform('第一段。\n\n第二段。', PLATFORM_PRESETS.jinjiang.rule)
    expect(out).toBe('\u3000\u3000第一段。\n\u3000\u3000第二段。')
  })

  it('刺猬猫 / 轻小说预设：两全角缩进、段间空一行、直角引号', () => {
    const out = formatManuscriptForPlatform('“他说：‘don\'t move...’”\n下一段。', PLATFORM_PRESETS.ciweimao.rule)
    expect(out).toBe('\u3000\u3000「他说：『don\'t move……』」\n\n\u3000\u3000下一段。')
  })

  it('海外 Webnovel 预设：无段首缩进、段间空一行、英文直引号、保留原标点', () => {
    const out = formatManuscriptForPlatform('  \u3000\u3000“He said: ‘wait...’”  \n\n「OK--go」', PLATFORM_PRESETS.webnovel.rule)
    expect(out).toBe('"He said: \'wait...\'"\n\n"OK--go"')
  })

  it('自定义规则支持独立开关与保留原引号', () => {
    const out = formatManuscriptForPlatform('「原文」\n第二段...', {
      indentTwoFullWidthSpaces: false,
      blankLineBetweenParagraphs: false,
      quoteStyle: 'preserve',
      normalizePunctuation: true,
    })
    expect(out).toBe('「原文」\n第二段……')
  })

  it('杜绝二次缩进成 4 个全角空格，并过滤纯空行', () => {
    const alreadyIndented = '\u3000\u3000第一段  \n   \u3000 \n\u3000\u3000\u3000\u3000第二段'
    const out = formatManuscriptForPlatform(alreadyIndented, PLATFORM_PRESETS.qidian.rule)
    expect(out).toBe('\u3000\u3000第一段\n\u3000\u3000第二段')
  })

  it('纯场景分隔行不加段首缩进，也不破坏 --- 或 ——— 分隔线', () => {
    for (const divider of ['***', '---', '———', '===', '* * *', '— — —']) {
      expect(isSceneDivider(divider)).toBe(true)
    }
    expect(isSceneDivider('...')).toBe(false)
    expect(isSceneDivider('——')).toBe(false)
    const out = formatManuscriptForPlatform('前文\n---\n———\n* * *\n后文', PLATFORM_PRESETS.qidian.rule)
    expect(out).toBe('\u3000\u3000前文\n---\n———\n* * *\n\u3000\u3000后文')
  })

  it('引号状态机严格保护英文撇号与孤立符号，并支持双层嵌套互转', () => {
    expect(normalizeQuotes("don't touch It's rock'n'roll in 90's", 'curly_cn')).toBe("don't touch It's rock'n'roll in 90's")
    expect(normalizeQuotes("don't touch It's rock'n'roll in 90's", 'corner_cn')).toBe("don't touch It's rock'n'roll in 90's")
    expect(normalizeQuotes("He's saying 'don't go' now", 'curly_cn')).toBe("He's saying ‘don't go’ now")
    expect(normalizeQuotes("He's saying 'don't go' now", 'corner_cn')).toBe("He's saying 『don't go』 now")
    expect(normalizeQuotes('“他说：“别动””', 'curly_cn')).toBe('“他说：‘别动’”')
    expect(normalizeQuotes('“他说：“别动””', 'corner_cn')).toBe('「他说：『别动』」')
    expect(normalizeQuotes("don’t stop", 'corner_cn')).toBe("don’t stop")
    expect(normalizeQuotes("boys' room 5'10\"", 'curly_cn')).toBe("boys' room 5'10\"")
  })

  it('省略号与破折号标准化不误伤英文单词连字符和小数点', () => {
    expect(normalizeChinesePunctuation('well-known 3.14 ... ··· … …… -- — ———')).toBe('well-known 3.14 …… …… …… …… —— —— ——')
  })

  it('支持 ReaderBlock 码点切片提取段落（含 emoji 代理对）', () => {
    const text = '🔥第一段\n\n  第二段  '
    // Array.from('🔥第一段') 长度 4；'\n\n' 占 2 个码点；'  第二段  ' 从码点 6 到 13
    const blocks: ReaderBlock[] = [
      { kind: 'paragraph', start: 0, end: 4, level: null, runs: [] },
      { kind: 'paragraph', start: 6, end: 13, level: null, runs: [] },
    ]
    expect(extractParagraphs(text, blocks)).toEqual(['🔥第一段', '第二段'])
    expect(formatManuscriptForPlatform(text, PLATFORM_PRESETS.fanqie.rule, blocks)).toBe('\u3000\u3000🔥第一段\n\n\u3000\u3000第二段')
  })

  it('作话格式化统一换行、清理行尾空白，不强加段首缩进', () => {
    expect(formatAuthorNote('\r\n第一行  \u3000\r\n\r\n第二行\t\r\n\n')).toBe('第一行\n\n第二行')
    expect(formatAuthorNote('   \n\u3000  ')).toBe('')
    expect(formatCombinedAuthorNotes('前置内容  ', '后置内容\r\n')).toBe('前置作话：\n前置内容\n\n后置作话：\n后置内容')
    expect(formatCombinedAuthorNotes('', '仅后置')).toBe('仅后置')
  })

  it('缩进与空行可视标记仅用于预览，规则摘要清晰准确', () => {
    const formatted = formatManuscriptForPlatform('第一段\n第二段', PLATFORM_PRESETS.fanqie.rule)
    expect(renderWhitespaceMarkers(formatted)).toBe('␣␣第一段\n↵（空行）\n␣␣第二段')
    expect(describeTypesettingRule(PLATFORM_PRESETS.fanqie.rule)).toBe('段首两全角空格，段间空一行，中文弯引号，标准化省略号与破折号')
    expect(describeTypesettingRule(PLATFORM_PRESETS.webnovel.rule)).toBe('无段首缩进，段间空一行，英文直引号，保留原标点')
  })
})

describe('platformTypesetting 本地偏好隔离记忆', () => {
  const originalStorage = globalThis.localStorage

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalStorage,
      configurable: true,
      writable: true,
    })
  })

  it('按 userId + projectId 严格隔离，不跨账号或跨作品串读', () => {
    const prefsA = {
      preset: 'ciweimao' as const,
      customRule: { ...PLATFORM_PRESETS.qidian.rule, blankLineBetweenParagraphs: true },
    }
    saveTypesettingPrefs(101, 7, prefsA)
    expect(readTypesettingPrefs(101, 7)).toEqual(prefsA)
    expect(readTypesettingPrefs(102, 7)).toEqual(defaultTypesettingPrefs())
    expect(readTypesettingPrefs(101, 8)).toEqual(defaultTypesettingPrefs())
    expect(resolveTypesettingRule(prefsA)).toEqual(PLATFORM_PRESETS.ciweimao.rule)
  })

  it('userId 缺失时不读写 localStorage，损坏 JSON 安全回落默认', () => {
    saveTypesettingPrefs(null, 7, { preset: 'fanqie', customRule: PLATFORM_PRESETS.fanqie.rule })
    expect(globalThis.localStorage.length).toBe(0)
    expect(readTypesettingPrefs(undefined, 7)).toEqual(defaultTypesettingPrefs())

    globalThis.localStorage.setItem(typesettingPrefsKey(101, 7), '{broken-json')
    expect(readTypesettingPrefs(101, 7)).toEqual(defaultTypesettingPrefs())

    globalThis.localStorage.setItem(typesettingPrefsKey(101, 7), JSON.stringify({ preset: 'unknown', customRule: { quoteStyle: 'bad' } }))
    expect(readTypesettingPrefs(101, 7)).toEqual(defaultTypesettingPrefs())
  })
})

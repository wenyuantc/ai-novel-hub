import type { CanvasCommentReply, CanvasCommentThread, CanvasCommentStatus, CanvasCommentTargetType, CanvasDetail, CanvasNode } from './types'

const MAX_TIMECODE_MS = 3_600_000
const MAX_MARKDOWN_DEPTH = 8

/** 与批注后端一致地清理正文；长度校验按清理后的 Unicode 码点计算。 */
export function cleanCommentBody(body: string): string {
  return body.replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(/\p{Cc}/gu, (character) => character === '\n' ? character : '').trim()
}

function boundedTimecode(ms: number): number {
  return Number.isFinite(ms) ? Math.max(0, Math.min(MAX_TIMECODE_MS, Math.round(ms))) : 0
}

/** 审片时间码显示至十分之一秒，向下取整，避免显示尚未到达的帧。 */
export function formatTimecodeMs(ms: number): string {
  const tenths = Math.floor((Number.isFinite(ms) ? Math.max(0, Math.min(MAX_TIMECODE_MS, ms)) : 0) / 100)
  const minutes = Math.floor(tenths / 600)
  const seconds = Math.floor(tenths / 10) % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths % 10}`
}

/** 接受 [HH:]MM:SS[.mmm]；超过一小时或不规范的时间不猜测。 */
export function parseTimecodeToMs(text: string): number | null {
  const match = text.trim().match(/^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?:\.(\d{1,3}))?$/)
  if (!match) return null
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2])
  if (match[1] !== undefined && minutes > 59) return null
  const ms = ((hours * 60 + minutes) * 60 + Number(match[3])) * 1000
    + Number((match[4] ?? '').padEnd(3, '0'))
  return ms <= MAX_TIMECODE_MS ? ms : null
}

/** 局部锚点钳制为 [0,1] 并保留四位小数；NaN 回落至起点。 */
export function clampUnitCoord(value: number): number {
  if (Number.isNaN(value)) return 0
  return Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000
}

export interface CanvasCommentFilter {
  status?: CanvasCommentStatus
  targetType?: CanvasCommentTargetType | 'all'
  nodeId?: string | null
}

/** 筛选顶层线程，保留原顺序、回复和服务端对象。 */
export function filterCanvasComments<T extends CanvasCommentThread>(
  items: readonly T[], filter: CanvasCommentFilter = {},
): T[] {
  return items.filter((item) => (
    (!filter.status || filter.status === 'all' || item.resolved === (filter.status === 'resolved'))
    && (!filter.targetType || filter.targetType === 'all' || item.target_type === filter.targetType)
    && (!filter.nodeId || item.node_id === filter.nodeId)
  ))
}

/** 业务容量包含根批注与所有回复，与后端新增限额一致。 */
export function countCommentsWithReplies(items: readonly CanvasCommentThread[]): number {
  return items.reduce((total, thread) => total + 1 + thread.replies.length, 0)
}

/** 徽标仅统计未解决的顶层线程，回复不增加待处理数量。 */
export function countUnresolvedComments(items: readonly CanvasCommentThread[]): number {
  return items.filter((item) => item.parent_id === null && !item.resolved).length
}

interface MediaJumpTarget {
  nodeId: string
  objectId: string
  resultId: number | null
}

interface VisualJumpAnchor {
  anchorX: number | null
  anchorY: number | null
}

export type CanvasCommentJumpAction =
  | { kind: 'canvas_point'; x: number; y: number }
  | ({ kind: 'image_lightbox' } & MediaJumpTarget & VisualJumpAnchor)
  | ({ kind: 'video_review'; timecodeMs: number } & MediaJumpTarget & VisualJumpAnchor)
  | ({ kind: 'audio_focus'; timecodeMs: number } & MediaJumpTarget)
  | { kind: 'node_focus'; nodeId: string }
  | { kind: 'missing_node'; nodeId: string | null }

function currentMedia(node: CanvasNode): MediaJumpTarget | null {
  if (node.ref_type !== null) {
    const reference = node.reference
    return reference && !reference.deleted && reference.media_object_id
      ? { nodeId: node.id, objectId: reference.media_object_id, resultId: null }
      : null
  }
  const result = node.current_result
  return result?.status === 'ready' && result.media_object_id
    ? { nodeId: node.id, objectId: result.media_object_id, resultId: result.id }
    : null
}

function jumpCoordinate(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? clampUnitCoord(value) : null
}

/** 批注定位始终使用当前媒体；历史版本已替换也能定位当前节点与时间码。 */
export function resolveCommentJumpAction(comment: CanvasCommentReply, canvas: CanvasDetail): CanvasCommentJumpAction {
  if (comment.target_type === 'canvas') {
    return comment.anchor_x !== null && comment.anchor_y !== null
      && Number.isFinite(comment.anchor_x) && Number.isFinite(comment.anchor_y)
      ? { kind: 'canvas_point', x: comment.anchor_x, y: comment.anchor_y }
      : { kind: 'missing_node', nodeId: null }
  }
  const node = canvas.nodes.find((candidate) => candidate.id === comment.node_id)
  if (!node) return { kind: 'missing_node', nodeId: comment.node_id }
  const fallback: CanvasCommentJumpAction = { kind: 'node_focus', nodeId: node.id }
  if (comment.target_type === 'node' || node.type !== comment.target_type) return fallback
  const media = currentMedia(node)
  if (!media) return fallback
  const anchor = { anchorX: jumpCoordinate(comment.anchor_x), anchorY: jumpCoordinate(comment.anchor_y) }
  if (comment.target_type === 'image') return { kind: 'image_lightbox', ...media, ...anchor }
  const timecodeMs = boundedTimecode(comment.timecode_ms ?? 0)
  if (comment.target_type === 'video') return { kind: 'video_review', ...media, ...anchor, timecodeMs }
  return { kind: 'audio_focus', ...media, timecodeMs }
}

export type NoteInlineNode =
  | { type: 'text' | 'code'; text: string }
  | { type: 'strong' | 'emphasis' | 'strikethrough'; children: NoteInlineNode[] }
  | { type: 'link'; href: string; children: NoteInlineNode[] }

export interface NoteMarkdownListItem {
  children: NoteInlineNode[]
  checked?: boolean
}

export type NoteMarkdownBlock =
  | { type: 'paragraph'; children: NoteInlineNode[] }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: NoteInlineNode[] }
  | { type: 'code'; text: string; language: string }
  | { type: 'blockquote'; children: NoteMarkdownBlock[] }
  | { type: 'hr' }
  | { type: 'list'; ordered: boolean; start: number; items: NoteMarkdownListItem[] }

function appendText(nodes: NoteInlineNode[], text: string): void {
  if (!text) return
  const last = nodes.at(-1)
  if (last?.type === 'text') last.text += text
  else nodes.push({ type: 'text', text })
}

function safeLink(href: string): boolean {
  if (!/^https?:\/\/[^\s<>\p{Cc}]+$/iu.test(href)) return false
  try {
    const url = new URL(href)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname.length > 0
  } catch {
    return false
  }
}

function escapedAt(text: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1
  return slashes % 2 === 1
}

function inlineNodes(text: string, depth: number): NoteInlineNode[] {
  if (depth >= MAX_MARKDOWN_DEPTH) return [{ type: 'text', text }]
  const nodes: NoteInlineNode[] = []
  const missingClosers = new Set<string>()
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === '\\' && /[\\`*_[\]{}()#+.!>~-]/.test(text[index + 1] ?? '')) {
      appendText(nodes, text[index + 1])
      index += 2
      continue
    }
    // 原始标签整个保留为文本，不解析标签属性中看起来像 Markdown 的内容。
    if (char === '<' && !missingClosers.has('html')) {
      const end = text.indexOf('>', index + 1)
      if (end >= 0) {
        appendText(nodes, text.slice(index, end + 1))
        index = end + 1
        continue
      }
      missingClosers.add('html')
    }
    if ((char === '[' || (char === '!' && text[index + 1] === '[')) && !missingClosers.has('link')) {
      const labelStart = index + (char === '!' ? 2 : 1)
      const separator = text.indexOf('](', labelStart)
      const end = separator < 0 ? -1 : text.indexOf(')', separator + 2)
      if (end >= 0) {
        const raw = text.slice(index, end + 1)
        const href = text.slice(separator + 2, end)
        const label = text.slice(labelStart, separator)
        if (char !== '!' && label && safeLink(href)) {
          // 链接标签只支持文字格式，避免生成嵌套 <a>。
          const children = inlineNodes(label, depth + 1).map((node): NoteInlineNode => (
            node.type === 'link' ? { type: 'text', text: label } : node
          ))
          nodes.push({ type: 'link', href, children })
        } else appendText(nodes, raw)
        index = end + 1
        continue
      }
      missingClosers.add('link')
    }
    if (char === '`') {
      let length = 1
      while (text[index + length] === '`') length += 1
      const marker = '`'.repeat(length)
      const end = missingClosers.has(marker) ? -1 : text.indexOf(marker, index + length)
      if (end >= 0) {
        nodes.push({ type: 'code', text: text.slice(index + length, end) })
        index = end + length
        continue
      }
      missingClosers.add(marker)
      appendText(nodes, marker)
      index += length
      continue
    }
    const marker = ['***', '___', '**', '__', '~~', '*', '_'].find((item) => text.startsWith(item, index))
    if (marker && !missingClosers.has(marker) && !/\s/.test(text[index + marker.length] ?? ' ')
      && !(marker.startsWith('_') && /[\p{L}\p{N}]/u.test(text[index - 1] ?? ''))) {
      let end = text.indexOf(marker, index + marker.length)
      while (end >= 0 && (end === index + marker.length || escapedAt(text, end)
        || /\s/.test(text[end - 1])
        || (marker.startsWith('_') && /[\p{L}\p{N}]/u.test(text[end + marker.length] ?? '')))) {
        end = text.indexOf(marker, end + marker.length)
      }
      if (end >= 0) {
        let children = inlineNodes(text.slice(index + marker.length, end), depth + 1)
        if (marker.length === 3) children = [{ type: 'emphasis', children }]
        nodes.push({
          type: marker.length >= 2 && marker !== '~~' ? 'strong' : marker === '~~' ? 'strikethrough' : 'emphasis',
          children,
        })
        index = end + marker.length
        continue
      }
      missingClosers.add(marker)
    }
    appendText(nodes, char)
    index += 1
  }
  return nodes
}

/** 行内 Markdown 只生成文字、格式与经白名单校验的链接 AST。 */
export function parseInlineMarkdown(text: string): NoteInlineNode[] {
  return inlineNodes(text, 0)
}

function fenceStart(line: string): RegExpMatchArray | null {
  return line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
}

function isDivider(line: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)
}

function listItem(line: string): { ordered: boolean; start: number; text: string } | null {
  const bullet = line.match(/^ {0,3}[-+*][ \t]+(.*)$/)
  if (bullet) return { ordered: false, start: 1, text: bullet[1] }
  const ordered = line.match(/^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/)
  return ordered ? { ordered: true, start: Number(ordered[1]), text: ordered[2] } : null
}

function startsBlock(line: string): boolean {
  return Boolean(fenceStart(line) || /^ {0,3}#{1,6}[ \t]+/.test(line)
    || /^ {0,3}>[ \t]?/.test(line) || isDivider(line) || listItem(line))
}

function markdownBlocks(markdown: string, depth: number): NoteMarkdownBlock[] {
  if (depth >= MAX_MARKDOWN_DEPTH) return [{ type: 'paragraph', children: parseInlineMarkdown(markdown) }]
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: NoteMarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) { index += 1; continue }
    const fence = fenceStart(line)
    if (fence) {
      const content: string[] = []
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`)
      index += 1
      while (index < lines.length && !close.test(lines[index])) content.push(lines[index++])
      if (index < lines.length) index += 1
      blocks.push({ type: 'code', text: content.join('\n'), language: fence[2].trim() })
      continue
    }
    const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+[ \t]*)?$/)
    if (heading) {
      const level = heading[1].length
      if (level >= 1 && level <= 6) blocks.push({
        type: 'heading', level: level as 1 | 2 | 3 | 4 | 5 | 6, children: parseInlineMarkdown(heading[2]),
      })
      index += 1
      continue
    }
    if (isDivider(line)) { blocks.push({ type: 'hr' }); index += 1; continue }
    if (/^ {0,3}>[ \t]?/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && /^ {0,3}>[ \t]?/.test(lines[index])) {
        quoted.push(lines[index++].replace(/^ {0,3}>[ \t]?/, ''))
      }
      blocks.push({ type: 'blockquote', children: markdownBlocks(quoted.join('\n'), depth + 1) })
      continue
    }
    const firstItem = listItem(line)
    if (firstItem) {
      const items: NoteMarkdownListItem[] = []
      while (index < lines.length) {
        const item = listItem(lines[index])
        if (!item || item.ordered !== firstItem.ordered || isDivider(lines[index])) break
        const task = item.text.match(/^\[([ xX])\][ \t]+(.*)$/)
        const itemLines = [task ? task[2] : item.text]
        index += 1
        while (index < lines.length && /^ {2,}\S/.test(lines[index]) && !startsBlock(lines[index])) {
          itemLines.push(lines[index++].trimStart())
        }
        items.push({
          children: parseInlineMarkdown(itemLines.join('\n')),
          ...(task ? { checked: task[1].toLowerCase() === 'x' } : {}),
        })
      }
      blocks.push({ type: 'list', ordered: firstItem.ordered, start: firstItem.start, items })
      continue
    }
    const paragraph = [line]
    index += 1
    while (index < lines.length && lines[index].trim() && !startsBlock(lines[index])) paragraph.push(lines[index++])
    blocks.push({ type: 'paragraph', children: parseInlineMarkdown(paragraph.join('\n')) })
  }
  return blocks
}

/** 安全块级 AST：原始 HTML 从不成为 DOM 节点，代码块也不会再次解析。 */
export function parseNoteMarkdownBlocks(markdown: string): NoteMarkdownBlock[] {
  return markdownBlocks(markdown, 0)
}

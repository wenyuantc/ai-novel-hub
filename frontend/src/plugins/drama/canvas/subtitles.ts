/** 时间线字幕的时间坐标、上游台词和 SubRip 读写；不依赖浏览器或组件状态。 */

import { SUBTITLE_STYLE_DEFAULTS } from '../../../theme/palette'
import { codePointLength } from '../../../utils/textOffset'
import { resolveAudioNodeMode, resolveAudioResultMode } from './model'
import type {
  CanvasEdge,
  CanvasNode,
  CanvasTimelineClip,
  CanvasTimelineSubtitle,
} from './types'

const MAX_SUBTITLES = 500
const MAX_TIME_MS = 3_600_000

export interface ClipTimeRange {
  clip: CanvasTimelineClip
  index: number
  start_ms: number
  end_ms: number
  duration_ms: number
  source_start_ms: number
  source_end_ms: number
  transition_ms: number
}

export interface UpstreamDialogue {
  text: string
  speaker: string
}

function integerTime(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_TIME_MS) {
    throw new Error(`${label}须为 0 至 3600000 的整数毫秒`)
  }
  return value
}

/** 与 render_timeline 的裁剪、归一化及混合 cut/xfade 偏移规则相同。 */
export function computeClipTimeRanges(
  clips: readonly CanvasTimelineClip[],
  nodes: readonly CanvasNode[],
  fps = 30,
): ClipTimeRange[] {
  if (clips.length > 200) throw new Error('时间线最多允许 200 段视频')
  if (!Number.isInteger(fps) || fps < 1 || fps > 120) throw new Error('预览帧率无效')
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const useXfade = clips.some((clip, index) => index > 0
    && (clip.transition === 'fade' || clip.transition === 'dissolve') && (clip.transition_ms ?? 400) > 0)
  let accumulated = 0
  return clips.map((clip, index) => {
    const node = byId.get(clip.node_id)
    const result = node?.current_result
    const reference = node?.reference
    const rawDuration = node?.ref_type === 'shot'
      ? reference && !reference.deleted && reference.media_object_id ? reference.duration_ms : null
      : result?.status === 'ready' && result.media_object_id ? result.duration_ms : null
    if (node?.type !== 'video' || rawDuration == null || !Number.isFinite(rawDuration) || rawDuration <= 0) {
      throw new Error(`第 ${index + 1} 段视频尚未就绪或缺少真实时长，请重新读取画布`)
    }
    let sourceStart = integerTime(clip.trim_start_ms ?? 0, '裁剪起点')
    if (sourceStart >= rawDuration - 50) sourceStart = Math.max(0, rawDuration - 100)
    const sourceEnd = clip.trim_end_ms != null && clip.trim_end_ms > 0
      ? Math.min(rawDuration, integerTime(clip.trim_end_ms, '裁剪终点')) : rawDuration
    const trimmed = Math.max(100, sourceEnd - sourceStart)
    // 输出容器时长取裁剪音轨与量化后视频帧的较大值；源 PTS 的亚毫秒精度不在节点元数据内。
    const duration = Math.max(trimmed, Math.ceil(Math.round(trimmed * fps / 1000) * 1000 / fps))
    let transition = 0
    if (useXfade && index > 0) {
      const requested = clip.transition === 'fade' || clip.transition === 'dissolve'
        ? integerTime(clip.transition_ms ?? 400, '转场时长') : 40
      transition = Math.max(40, Math.min(requested, accumulated * 0.4, duration * 0.4))
    }
    const start = Math.max(0, accumulated - transition)
    accumulated = Math.max(100, accumulated + duration - transition)
    return {
      clip, index,
      start_ms: Math.round(start), end_ms: Math.round(accumulated), duration_ms: duration,
      source_start_ms: sourceStart, source_end_ms: Math.min(rawDuration, sourceStart + trimmed),
      transition_ms: Math.round(transition),
    }
  })
}

function cleanedText(text: string): string {
  return Array.from(text.replace(/\r\n?/g, '\n'))
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0
      return char === '\n'
        || (code >= 32 && !(code >= 127 && code <= 159) && !(code >= 0xd800 && code <= 0xdfff))
    }).join('').trim()
}

function dialogue(text: string): UpstreamDialogue | null {
  const normalized = cleanedText(text)
  if (!normalized) return null
  const match = /^([\p{L}\p{M}][\p{L}\p{M}\p{N} ·・_-]{0,11})[：:]\s*(\S[\s\S]*)$/u.exec(normalized)
  if (!match || /^https?$/i.test(match[1])) return { text: normalized, speaker: '' }
  return { text: match[2].trim(), speaker: match[1].trim() }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function orderedNodes(nodes: CanvasNode[]): CanvasNode[] {
  return nodes.sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
}

function upstreamNodes(id: string, nodes: readonly CanvasNode[], edges: readonly CanvasEdge[]): CanvasNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const visited = new Set([id])
  const result: CanvasNode[] = []
  let frontier = [id]
  while (frontier.length) {
    const next = orderedNodes(edges.filter((edge) => frontier.includes(edge.target_id))
      .flatMap((edge) => {
        const node = byId.get(edge.source_id)
        return node && !visited.has(node.id) ? [node] : []
      }))
    frontier = []
    for (const node of next) {
      if (visited.has(node.id)) continue
      visited.add(node.id)
      result.push(node)
      frontier.push(node.id)
    }
  }
  return result
}

function scriptShots(node: CanvasNode): Record<string, unknown>[] {
  const result = node.current_result
  if (node.type !== 'script' || result?.status !== 'ready') return []
  const shots = result.params.shots
  return Array.isArray(shots) ? shots.filter(record) : []
}

function scriptDialogue(
  script: CanvasNode, video: CanvasNode, clipIndex: number, upstream: readonly CanvasNode[],
): { content: UpstreamDialogue | null; rank: number } | undefined {
  const shots = scriptShots(script)
  if (!shots.length) return undefined
  const prompts = [video.text, video.current_result?.params.prompt]
    .filter((value): value is string => typeof value === 'string' && !!value.trim()).map((value) => value.trim())
  const promptFor = (shot: Record<string, unknown>) => typeof shot.video_prompt === 'string' ? shot.video_prompt.trim() : ''
  let selected = shots.find((shot) => prompts.includes(promptFor(shot)))
  let rank = selected ? 3 : 0
  selected ??= shots.find((shot) => {
    const prompt = promptFor(shot)
    return prompt.length >= 8 && prompts.some((value) => value.length >= 8
      && (value.includes(prompt) || prompt.includes(value)))
  })
  if (selected && rank === 0) rank = 2
  const related = [video, ...upstream]
  let shotIndex: number | undefined
  for (const node of related) {
    const panel = node.current_result?.params.panel_index
    if (typeof panel === 'number' && Number.isInteger(panel) && panel > 0) {
      shotIndex = panel
      break
    }
    const marker = /【镜\s*(\d+)/u.exec(node.text)
    if (marker) {
      shotIndex = Number(marker[1])
      break
    }
  }
  if (!selected && shotIndex != null) {
    selected = shots.find((shot) => shot.index === shotIndex) ?? shots[shotIndex - 1]
    if (selected) rank = 1
  }
  selected ??= shots[clipIndex]
  return selected ? { content: dialogue(typeof selected.dialogue === 'string' ? selected.dialogue : ''), rank } : undefined
}

/** 先用直接相连的音频台词，再找上游或画布脚本中对应的镜头。 */
export function extractUpstreamDialogueForClip(
  clip: CanvasTimelineClip,
  clipIndex: number,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
): UpstreamDialogue | null {
  const video = nodes.find((node) => node.id === clip.node_id)
  if (!video) return null
  const incoming = new Set(edges.filter((edge) => edge.target_id === video.id).map((edge) => edge.source_id))
  const directAudio = orderedNodes(nodes.filter((node) => node.type === 'audio' && incoming.has(node.id)))
  const upstream = upstreamNodes(video.id, nodes, edges)
  for (const audio of directAudio) {
    const audioMode = audio.current_result
      ? resolveAudioResultMode(audio.current_result)
      : resolveAudioNodeMode(audio)
    if (audioMode !== 'tts') continue
    const prompt = audio.current_result?.params.prompt
    const own = dialogue(audio.text) ?? (typeof prompt === 'string' ? dialogue(prompt) : null)
    if (own) return own
    for (const source of upstreamNodes(audio.id, nodes, edges)) {
      if (source.type === 'text') {
        const value = dialogue(source.text) ?? dialogue(source.current_result?.text ?? '')
        if (value) return value
      }
      if (source.type === 'script') {
        const value = scriptDialogue(source, video, clipIndex, upstream)
        if (value !== undefined) return value.content
      }
    }
  }
  const upstreamIds = new Set(upstream.map((node) => node.id))
  const scripts = [...upstream.filter((node) => node.type === 'script'),
    ...orderedNodes(nodes.filter((node) => node.type === 'script' && !upstreamIds.has(node.id)))]
  const matches = scripts.flatMap((script) => {
    const value = scriptDialogue(script, video, clipIndex, upstream)
    return value === undefined ? [] : [value]
  }).sort((a, b) => b.rank - a.rank)
  return matches[0]?.content ?? null
}

function checkedSubtitle(subtitle: CanvasTimelineSubtitle, label = '字幕'): CanvasTimelineSubtitle {
  const text = cleanedText(subtitle.text)
  if (!text || codePointLength(text) > 1000) throw new Error(`${label}正文须为 1 至 1000 个字符`)
  const start = integerTime(subtitle.start_ms, `${label}起点`)
  const end = integerTime(subtitle.end_ms, `${label}终点`)
  if (end <= start) throw new Error(`${label}终点必须晚于起点`)
  return {
    ...subtitle, text, start_ms: start, end_ms: end, speaker: cleanedText(subtitle.speaker ?? ''),
    font_size: subtitle.font_size ?? SUBTITLE_STYLE_DEFAULTS.font_size,
    color: subtitle.color ?? SUBTITLE_STYLE_DEFAULTS.color,
    outline_color: subtitle.outline_color ?? SUBTITLE_STYLE_DEFAULTS.outline_color,
    position: subtitle.position ?? SUBTITLE_STYLE_DEFAULTS.position,
    margin_v: subtitle.margin_v ?? SUBTITLE_STYLE_DEFAULTS.margin_v,
    bg_opacity: subtitle.bg_opacity ?? SUBTITLE_STYLE_DEFAULTS.bg_opacity,
  }
}

/** 相邻镜头在重叠处以后一镜起点为界，不让自动台词互相盖住。 */
export function generateSubtitlesFromUpstream(
  clips: readonly CanvasTimelineClip[], nodes: readonly CanvasNode[], edges: readonly CanvasEdge[],
): CanvasTimelineSubtitle[] {
  const ranges = computeClipTimeRanges(clips, nodes)
  const subtitles: CanvasTimelineSubtitle[] = []
  for (const range of ranges) {
    const content = extractUpstreamDialogueForClip(range.clip, range.index, nodes, edges)
    if (!content) continue
    const end = Math.min(range.end_ms, ranges[range.index + 1]?.start_ms ?? range.end_ms)
    if (end <= range.start_ms) continue
    subtitles.push(checkedSubtitle({
      ...SUBTITLE_STYLE_DEFAULTS, ...content, id: `subtitle-${range.index + 1}-${range.clip.id}`.slice(0, 64),
      start_ms: range.start_ms, end_ms: end,
    }, `第 ${range.index + 1} 段台词`))
  }
  if (subtitles.length > MAX_SUBTITLES) throw new Error('字幕最多允许 500 条')
  return subtitles
}

function srtTimestamp(ms: number): string {
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor(ms / 60_000) % 60
  const seconds = Math.floor(ms / 1000) % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:`
    + `${String(seconds).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`
}

export function serializeSrt(subtitles: readonly CanvasTimelineSubtitle[]): string {
  if (subtitles.length > MAX_SUBTITLES) throw new Error('字幕最多允许 500 条')
  return subtitles.map((subtitle, index) => {
    const checked = checkedSubtitle(subtitle, `第 ${index + 1} 条字幕`)
    if (checked.text.split('\n').some((line) => !line.trim())) {
      throw new Error(`第 ${index + 1} 条字幕含空白段，标准 SRT 无法保留，请先移除空白段后导出`)
    }
    return checked
  })
    .sort((a, b) => a.start_ms - b.start_ms)
    .map((subtitle, index) => `${index + 1}\n${srtTimestamp(subtitle.start_ms)} --> ${srtTimestamp(subtitle.end_ms)}\n${subtitle.text}\n`)
    .join('\n')
}

function parseSrtTimestamp(value: string, cue: number): number {
  const match = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/.exec(value)
  if (!match || Number(match[2]) > 59 || Number(match[3]) > 59) {
    throw new Error(`第 ${cue} 条字幕时间格式无效，应为 HH:MM:SS,mmm`)
  }
  return integerTime(Number(match[1]) * 3_600_000 + Number(match[2]) * 60_000
    + Number(match[3]) * 1000 + Number(match[4]), `第 ${cue} 条字幕时间`)
}

export function parseSrt(rawText: string): CanvasTimelineSubtitle[] {
  const raw = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!raw) throw new Error('字幕文件为空')
  const cues = raw.split(/\n(?:[\t ]*\n)+/)
  if (cues.length > MAX_SUBTITLES) throw new Error('字幕最多允许 500 条')
  return cues.map((cue, index) => {
    const lines = cue.split('\n')
    if (!/^\d+$/.test(lines[0].trim()) || !Number.isSafeInteger(Number(lines[0])) || Number(lines[0]) <= 0) {
      throw new Error(`第 ${index + 1} 条字幕缺少有效序号`)
    }
    const times = /^\s*(\S+?)\s*-->\s*(\S+)\s*$/.exec(lines[1] ?? '')
    if (!times) throw new Error(`第 ${index + 1} 条字幕缺少有效起止时间`)
    return checkedSubtitle({
      ...SUBTITLE_STYLE_DEFAULTS, id: `srt-${index + 1}`, speaker: '', text: lines.slice(2).join('\n'),
      start_ms: parseSrtTimestamp(times[1], index + 1), end_ms: parseSrtTimestamp(times[2], index + 1),
    }, `第 ${index + 1} 条字幕`)
  })
}

export function splitSubtitle(subtitle: CanvasTimelineSubtitle): [CanvasTimelineSubtitle, CanvasTimelineSubtitle] {
  const source = checkedSubtitle(subtitle)
  const chars = Array.from(source.text)
  if (chars.length < 2 || source.end_ms - source.start_ms < 2) throw new Error('字幕文字或时长过短，无法拆分')
  const middle = Math.floor((source.start_ms + source.end_ms) / 2)
  const textMiddle = Math.ceil(chars.length / 2)
  let boundary = textMiddle
  for (let offset = 0; offset <= Math.floor(chars.length / 4); offset++) {
    const candidate = [textMiddle - offset, textMiddle + offset]
      .find((point) => point > 0 && point < chars.length && /[\s，。！？、,.!?]/u.test(chars[point - 1])
        && chars.slice(0, point).join('').trim() && chars.slice(point).join('').trim())
    if (candidate !== undefined) { boundary = candidate; break }
  }
  return [
    { ...source, end_ms: middle, text: chars.slice(0, boundary).join('').trim() },
    { ...source, id: `${source.id.slice(0, 43)}-split-${middle}`, start_ms: middle,
      text: chars.slice(boundary).join('').trim() },
  ]
}

export function mergeSubtitles(a: CanvasTimelineSubtitle, b: CanvasTimelineSubtitle): CanvasTimelineSubtitle {
  const first = checkedSubtitle(a)
  const second = checkedSubtitle(b)
  return checkedSubtitle({
    ...first, start_ms: Math.min(first.start_ms, second.start_ms), end_ms: Math.max(first.end_ms, second.end_ms),
    text: `${first.text}\n${second.text}`,
    speaker: first.speaker === second.speaker ? first.speaker : '',
  })
}

/** 左闭右开，避免精确切换点同时显示前后两条台词。 */
export function findActiveSubtitles(
  subtitles: readonly CanvasTimelineSubtitle[], globalMs: number,
): CanvasTimelineSubtitle[] {
  return subtitles.filter((subtitle) => subtitle.start_ms <= globalMs && globalMs < subtitle.end_ms)
}

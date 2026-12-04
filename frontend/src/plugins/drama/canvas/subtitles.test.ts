import { describe, expect, it } from 'vitest'
import { SUBTITLE_STYLE_DEFAULTS } from '../../../theme/palette'
import {
  computeClipTimeRanges,
  extractUpstreamDialogueForClip,
  findActiveSubtitles,
  generateSubtitlesFromUpstream,
  mergeSubtitles,
  parseSrt,
  serializeSrt,
  splitSubtitle,
} from './subtitles'
import type { CanvasNode, CanvasResult, CanvasTimelineClip, CanvasTimelineSubtitle, NodeType } from './types'

function result(nodeId: string, overrides: Partial<CanvasResult> = {}): CanvasResult {
  return {
    id: 1, node_id: nodeId, kind: 'video', text: '', media_object_id: `media-${nodeId}`,
    poster_object_id: null, duration_ms: 2000, job_id: null, task_id: null, status: 'ready', params: {},
    error_message: '', source: 'uploaded', created_at: '', updated_at: '', ...overrides,
  }
}

function node(id: string, type: NodeType = 'video', overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id, canvas_id: 1, group_id: null, type, x: 0, y: 0, width: null, height: null, ref_type: null,
    ref_id: null, text: '', settings: {}, current_result_id: 1, current_result: result(id),
    latest_result: null, result_count: 1, reference: null, created_at: '', updated_at: '', ...overrides,
  }
}

function subtitle(overrides: Partial<CanvasTimelineSubtitle> = {}): CanvasTimelineSubtitle {
  return {
    ...SUBTITLE_STYLE_DEFAULTS, id: 'sub-1', text: '你看，星星亮了。', speaker: '小林', start_ms: 0, end_ms: 2000,
    ...overrides,
  }
}

describe('与后端相同的片段时间坐标', () => {
  it('纯硬切无重叠，裁剪映射到真实视频时间', () => {
    const ranges = computeClipTimeRanges([
      { id: 'c1', node_id: 'v1', trim_start_ms: 400, trim_end_ms: 1400 },
      { id: 'c2', node_id: 'v2' },
    ], [node('v1'), node('v2')])
    expect(ranges.map((range) => [range.start_ms, range.end_ms])).toEqual([[0, 1000], [1000, 3000]])
    expect(ranges[0]).toMatchObject({ source_start_ms: 400, source_end_ms: 1400, duration_ms: 1000, transition_ms: 0 })
  })

  it('转场先受当前片段40%限制，混合链中的cut也遵循最少40ms重叠', () => {
    const clips: CanvasTimelineClip[] = [
      { id: 'c1', node_id: 'v1', trim_end_ms: 1000 },
      { id: 'c2', node_id: 'v2', trim_end_ms: 500, transition: 'dissolve', transition_ms: 2000 },
      { id: 'c3', node_id: 'v3', transition: 'cut' },
    ]
    const ranges = computeClipTimeRanges(clips, [node('v1'), node('v2'), node('v3')])
    expect(ranges.map((range) => [range.start_ms, range.end_ms, range.transition_ms]))
      .toEqual([[0, 1000, 0], [800, 1300, 200], [1260, 3260, 40]])
  })

  it('短前段、超出结尾的seek和倒置裁剪沿用后端100ms钳制', () => {
    const ranges = computeClipTimeRanges([
      { id: 'c1', node_id: 'v1', trim_start_ms: 9000 },
      { id: 'c2', node_id: 'v2', trim_start_ms: 700, trim_end_ms: 500, transition: 'fade', transition_ms: 400 },
    ], [node('v1'), node('v2')])
    expect(ranges[0]).toMatchObject({ source_start_ms: 1900, source_end_ms: 2000, duration_ms: 100 })
    expect(ranges[1]).toMatchObject({ start_ms: 60, end_ms: 160, duration_ms: 100, transition_ms: 40 })
  })

  it('非整帧裁剪计入视频帧量化后的容器时长', () => {
    const ranges = computeClipTimeRanges([{ id: 'c', node_id: 'v', trim_end_ms: 125 }], [node('v')])
    expect(ranges[0]).toMatchObject({ source_end_ms: 125, duration_ms: 134, end_ms: 134 })
    expect(computeClipTimeRanges([{ id: 'c', node_id: 'v', trim_end_ms: 110 }], [node('v')])[0].duration_ms)
      .toBe(110)
  })

  it('支持分镜引用的真实时长，缺元数据明确报错而不猜5秒', () => {
    const referenced = node('ref', 'video', {
      ref_type: 'shot', ref_id: 1, current_result: null,
      reference: { ref_type: 'shot', ref_id: 1, title: '', subtitle: '', prompt: '', deleted: false,
        media_object_id: 'source', poster_object_id: null, episode_id: 1, duration_ms: 1000 },
    })
    expect(computeClipTimeRanges([{ id: 'c', node_id: 'ref' }], [referenced])[0].end_ms).toBe(1000)
    expect(() => computeClipTimeRanges([{ id: 'c', node_id: 'v' }], [node('v', 'video', {
      current_result: result('v', { duration_ms: null }),
    })])).toThrow('缺少真实时长')
  })
})

describe('按上游资料自动生成字幕', () => {
  it('音频台词优先于脚本，缺音频正文时用冻结prompt和上游文字', () => {
    const clips = [{ id: 'c', node_id: 'v' }]
    const nodes = [node('v'), node('a', 'audio', { text: '小林：你好，𠮷野🌙！' }),
      node('s', 'script', { current_result: result('s', { params: { shots: [{ dialogue: '错误的脚本台词' }] } }) })]
    const edges = [{ source_id: 'a', target_id: 'v', role: 'audio' as const }, { source_id: 's', target_id: 'v' }]
    expect(extractUpstreamDialogueForClip(clips[0], 0, nodes, edges))
      .toEqual({ speaker: '小林', text: '你好，𠮷野🌙！' })
    nodes[1] = node('a', 'audio', { current_result: result('a', { params: { prompt: '旁白:风停了。' } }) })
    expect(extractUpstreamDialogueForClip(clips[0], 0, nodes, edges)).toEqual({ speaker: '旁白', text: '风停了。' })
    nodes[1] = node('a', 'audio')
    nodes.push(node('t', 'text', { text: '别怕，有我在。' }))
    expect(extractUpstreamDialogueForClip(clips[0], 0, nodes, [...edges, { source_id: 't', target_id: 'a' }]))
      .toEqual({ speaker: '', text: '别怕，有我在。' })
  })

  it('跳过冻结模式为 BGM 或 SFX 的音频节点，即使节点配置事后改回 TTS 也不把配乐提示词当字幕', () => {
    const clips = [{ id: 'c', node_id: 'v' }]
    const bgmAudio = node('a-bgm', 'audio', {
      text: '古风悬疑弦乐，渐强',
      settings: { audio_mode: 'tts' },
      current_result: result('a-bgm', { kind: 'audio', params: { audio_mode: 'bgm', prompt: '古风悬疑弦乐' } }),
    })
    const sfxAudio = node('a-sfx', 'audio', {
      text: '雨夜脚步声',
      settings: { audio_mode: 'sfx' },
      current_result: result('a-sfx', { kind: 'audio', params: { audio_mode: 'sfx' } }),
    })
    const script = node('s', 'script', {
      current_result: result('s', { params: { shots: [{ dialogue: '苏棠：别出声。' }] } }),
    })
    const edges = [
      { source_id: 'a-bgm', target_id: 'v', role: 'audio' as const },
      { source_id: 'a-sfx', target_id: 'v', role: 'audio' as const },
      { source_id: 's', target_id: 'v' as const },
    ]
    expect(extractUpstreamDialogueForClip(clips[0], 0, [node('v'), bgmAudio, sfxAudio, script], edges))
      .toEqual({ speaker: '苏棠', text: '别出声。' })
  })

  it('展开后的节点可从同画布脚本精确匹配视频提示词或【镜N】标记', () => {
    const script = node('s', 'script', { current_result: result('s', { params: { shots: [
      { index: 1, video_prompt: 'first prompt', dialogue: '阿甲：第一句' },
      { index: 2, video_prompt: 'second prompt', dialogue: '阿乙：第二句' },
    ] } }) })
    const video = node('v', 'video', { text: 'second prompt' })
    const clip = { id: 'c', node_id: 'v' }
    expect(extractUpstreamDialogueForClip(clip, 0, [video, script], []))
      .toEqual({ speaker: '阿乙', text: '第二句' })
    video.text = ''
    const text = node('t', 'text', { text: '【镜2 · 夜色】' })
    const image = node('i', 'image')
    expect(extractUpstreamDialogueForClip(clip, 0, [video, script, text, image], [
      { source_id: 't', target_id: 'i' }, { source_id: 'i', target_id: 'v' },
    ])).toEqual({ speaker: '阿乙', text: '第二句' })
  })

  it('多个画布脚本优先选择提示词对应者，不被无关脚本的同序号条目抢占', () => {
    const unrelated = node('s1', 'script', { current_result: result('s1', { params: {
      shots: [{ video_prompt: '另一部剧的第一镜', dialogue: '不应被选中' }],
    } }) })
    const matching = node('s2', 'script', { current_result: result('s2', { params: {
      shots: [{ video_prompt: '当前视频的精确提示词', dialogue: '阿乙：正确台词' }],
    } }) })
    expect(extractUpstreamDialogueForClip({ id: 'c', node_id: 'v' }, 0,
      [node('v', 'video', { text: '当前视频的精确提示词' }), unrelated, matching], []))
      .toEqual({ speaker: '阿乙', text: '正确台词' })
  })

  it('三段台词跟随裁剪转场定位且互不覆盖，生成时完整附带默认样式', () => {
    const nodes = [1, 2, 3].flatMap((index) => [node(`v${index}`), node(`a${index}`, 'audio', { text: `角色：台词${index}` })])
    const clips: CanvasTimelineClip[] = [
      { id: 'c1', node_id: 'v1', trim_start_ms: 500, trim_end_ms: 1500 },
      { id: 'c2', node_id: 'v2', trim_end_ms: 1000, transition: 'fade', transition_ms: 200 },
      { id: 'c3', node_id: 'v3', trim_end_ms: 1000, transition: 'dissolve', transition_ms: 300 },
    ]
    const subtitles = generateSubtitlesFromUpstream(clips, nodes,
      [1, 2, 3].map((index) => ({ source_id: `a${index}`, target_id: `v${index}` })))
    expect(subtitles.map((sub) => [sub.start_ms, sub.end_ms, sub.text]))
      .toEqual([[0, 800, '台词1'], [800, 1500, '台词2'], [1500, 2500, '台词3']])
    expect(subtitles[0]).toMatchObject(SUBTITLE_STYLE_DEFAULTS)
    expect(new Set(subtitles.map((sub) => sub.id)).size).toBe(3)
  })

  it('没有台词保持空字幕，不把URL前缀猜成角色', () => {
    expect(generateSubtitlesFromUpstream([{ id: 'c', node_id: 'v' }], [node('v')], [])).toEqual([])
    expect(extractUpstreamDialogueForClip({ id: 'c', node_id: 'v' }, 0,
      [node('v'), node('a', 'audio', { text: 'https://example.test' })], [{ source_id: 'a', target_id: 'v' }]))
      .toEqual({ text: 'https://example.test', speaker: '' })
  })
})

describe('SubRip 导入导出', () => {
  it('按开始时间排序并往返Unicode多行正文与毫秒，不改原数组', () => {
    const original = [subtitle({ id: 'later', text: '𠮷野🌙\n第二行{\\N}', start_ms: 1234, end_ms: 5678 }),
      subtitle({ id: 'first', text: '开头', start_ms: 0, end_ms: 1000 })]
    const encoded = serializeSrt(original)
    expect(encoded).toContain('1\n00:00:00,000 --> 00:00:01,000\n开头')
    expect(encoded).toContain('2\n00:00:01,234 --> 00:00:05,678\n𠮷野🌙\n第二行{\\N}')
    expect(parseSrt(encoded).map((sub) => [sub.text, sub.start_ms, sub.end_ms]))
      .toEqual([['开头', 0, 1000], ['𠮷野🌙\n第二行{\\N}', 1234, 5678]])
    expect(original[0].id).toBe('later')
  })

  it('接受BOM、CRLF、小数点毫秒和非连续源序号', () => {
    expect(parseSrt('\uFEFF7\r\n00:00:00.125 --> 00:00:01.200\r\n第一行\r\n第二行\r\n')[0])
      .toMatchObject({ text: '第一行\n第二行', start_ms: 125, end_ms: 1200, speaker: '' })
    expect(parseSrt('001\n00:00:00,125-->00:00:01,200\n正文')[0]).toMatchObject({ start_ms: 125, end_ms: 1200 })
  })

  it.each(['𠮷野🌙\n\n第三行', '第一行\n \n𠮷野🌙'])('明确拒绝导出正文空白段：%s', (text) => {
    const original = subtitle({ text })
    expect(() => serializeSrt([original])).toThrow('请先移除空白段后导出')
    expect(original.text).toBe(text)
  })

  it('合法cue之间允许多个空白分隔行，普通Unicode多行继续无损', () => {
    const parsed = parseSrt('1\n00:00:00,000 --> 00:00:01,000\n𠮷野🌙\n第二行\n \n\n \n'
      + '2\n00:00:01,000 --> 00:00:02,000\n第三行')
    expect(parsed.map((sub) => sub.text)).toEqual(['𠮷野🌙\n第二行', '第三行'])
    expect(parseSrt(serializeSrt(parsed)).map((sub) => sub.text)).toEqual(['𠮷野🌙\n第二行', '第三行'])
  })

  it('与后端一致清除非换行控制字符，保留正文真实换行', () => {
    expect(parseSrt('1\n00:00:00,000 --> 00:00:01,000\n甲\u0000\t乙\n丙\u0085')[0].text).toBe('甲乙\n丙')
  })

  it.each([
    ['', '为空'],
    ['00:00:00,000 --> 00:00:01,000\n正文', '序号'],
    ['1\n00:00:00,0 --> 00:00:01,000\n正文', '时间格式'],
    ['1\n00:60:00,000 --> 01:00:00,000\n正文', '时间格式'],
    ['1\n00:00:60,000 --> 00:01:01,000\n正文', '时间格式'],
    ['1\n00:00:02,000 --> 00:00:01,000\n正文', '终点必须晚于'],
    ['1\n00:00:01,000 --> 00:00:01,000\n正文', '终点必须晚于'],
    ['1\n01:00:00,000 --> 01:00:00,001\n正文', '整数毫秒'],
    ['1\n00:00:00,000 --> 00:00:01,000\n', '正文'],
  ])('拒绝不合法SRT：%s', (raw, error) => {
    expect(() => parseSrt(raw)).toThrow(error)
  })

  it('按Unicode码点验证1000字限制，拒绝501条或超长字幕', () => {
    expect(parseSrt(`1\n00:00:00,000 --> 00:00:01,000\n${'🌙'.repeat(1000)}`)).toHaveLength(1)
    expect(() => parseSrt(`1\n00:00:00,000 --> 00:00:01,000\n${'🌙'.repeat(1001)}`)).toThrow('1000')
    expect(() => parseSrt(Array.from({ length: 501 }, (_, index) =>
      `${index + 1}\n00:00:00,000 --> 00:00:01,000\n正文`).join('\n\n'))).toThrow('500')
    expect(() => serializeSrt(Array.from({ length: 501 }, () => subtitle()))).toThrow('500')
  })
})

describe('字幕拆分、合并与预览匹配', () => {
  it('按中点拆分并保留样式，不截断Unicode代理对', () => {
    const source = subtitle({ text: '𠮷🌙甲乙', start_ms: 101, end_ms: 1000, font_size: 48, position: 'top' })
    const [left, right] = splitSubtitle(source)
    expect([left.start_ms, left.end_ms, right.start_ms, right.end_ms]).toEqual([101, 550, 550, 1000])
    expect(left.text + right.text).toBe(source.text)
    expect(right.id).not.toBe(left.id)
    expect(right).toMatchObject({ font_size: 48, position: 'top', speaker: '小林' })
    expect(source.end_ms).toBe(1000)
    expect(() => splitSubtitle(subtitle({ text: '字' }))).toThrow('过短')
    expect(() => splitSubtitle(subtitle({ end_ms: 1 }))).toThrow('过短')
  })

  it('合并保留前条样式，覆盖两条时间，不隐藏超长结果', () => {
    const merged = mergeSubtitles(subtitle({ text: '第一句', font_size: 48 }),
      subtitle({ id: 'b', text: '第二句', start_ms: 1500, end_ms: 4000, speaker: '阿乙' }))
    expect(merged).toMatchObject({ text: '第一句\n第二句', start_ms: 0, end_ms: 4000, font_size: 48, speaker: '' })
    expect(() => mergeSubtitles(subtitle({ text: '甲'.repeat(600) }), subtitle({ text: '乙'.repeat(600) })))
      .toThrow('1000')
  })

  it('以左闭右开匹配所有活跃条目，切换边界不叠出上一句', () => {
    const subs = [subtitle({ id: 'a', end_ms: 1000 }), subtitle({ id: 'b', start_ms: 1000 })]
    expect(findActiveSubtitles(subs, -1)).toEqual([])
    expect(findActiveSubtitles(subs, 999).map((sub) => sub.id)).toEqual(['a'])
    expect(findActiveSubtitles(subs, 1000).map((sub) => sub.id)).toEqual(['b'])
    expect(findActiveSubtitles(subs, 2000)).toEqual([])
  })
})

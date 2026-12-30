import { describe, expect, it, vi } from 'vitest'
import type { ChapterCloudTtsPlan, ChapterCloudTtsSegment } from '../api/types'
import { createCloudReadAloud, type CloudAudioElement, type CloudPlaybackState } from './useCloudReadAloud'

function makeSegment(index: number, overrides: Partial<ChapterCloudTtsSegment> = {}): ChapterCloudTtsSegment {
  return {
    index,
    paragraph_start: index * 10,
    start: index * 10,
    end: index * 10 + 8,
    text: `第 ${index + 1} 句正文。`,
    kind: index === 1 ? 'dialogue' : 'narration',
    speaker: index === 1 ? '林夏' : null,
    role: index === 1 ? '林夏' : '@narrator',
    emotion: index === 1 ? 'whisper' : 'neutral',
    voice_id: 'voice-a',
    speed: 1.0,
    segment_hash: `hash-${index}`,
    cached: true,
    media_object_id: `media-${index}`,
    duration_ms: 2000,
    ...overrides,
  }
}

function makePlan(segments: ChapterCloudTtsSegment[]): ChapterCloudTtsPlan {
  const cached = segments.filter((s) => s.cached && s.media_object_id).length
  return {
    chapter_id: 101,
    content_hash: 'h'.repeat(64),
    cues_stale: false,
    cues_revision: 1,
    cues: [],
    roles: ['@narrator', '林夏'],
    total_segments: segments.length,
    cached_segments: cached,
    missing_segments: segments.length - cached,
    estimated_missing_chars: (segments.length - cached) * 20,
    total_cached_duration_ms: cached * 2000,
    segments,
    active_task: null,
  }
}

class FakeAudio implements CloudAudioElement {
  src = ''
  preload = ''
  playbackRate = 1
  currentTime = 0
  paused = true
  onplay: (() => void) | null = null
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  onloadedmetadata: (() => void) | null = null
  ontimeupdate: (() => void) | null = null
  playCalls = 0
  pauseCalls = 0
  loadCalls = 0

  play() {
    this.playCalls += 1
    this.paused = false
    this.onplay?.()
    return Promise.resolve()
  }

  pause() {
    this.pauseCalls += 1
    this.paused = true
  }

  load() {
    this.loadCalls += 1
  }
}

function fixture(plan: ChapterCloudTtsPlan, options: { synthesizing?: boolean; rate?: number } = {}) {
  const audios: FakeAudio[] = []
  let current = true
  const states: CloudPlaybackState[] = []
  const controller = createCloudReadAloud(
    plan,
    () => current,
    options.rate ?? 1,
    (s) => states.push(s),
    {
      synthesizing: options.synthesizing ?? false,
      createAudio: () => {
        const audio = new FakeAudio()
        audios.push(audio)
        return audio
      },
      resolveUrl: (id) => `/api/v1/media/${id}`,
    },
  )
  return {
    audios,
    states,
    controller,
    last: () => states[states.length - 1],
    revoke: () => { current = false },
  }
}

describe('useCloudReadAloud 双 <audio> 预加载与生命周期', () => {
  it('双 <audio> 顺序播放、预加载下一句并驱动段落高亮与说话人情绪', () => {
    const plan = makePlan([makeSegment(0), makeSegment(1), makeSegment(2)])
    const f = fixture(plan)

    f.controller.start()
    expect(f.audios).toHaveLength(2)
    const [first, second] = f.audios
    expect(first.src).toBe('/api/v1/media/media-0')
    expect(first.playCalls).toBe(1)
    // 同步预加载第 2 句
    expect(second.src).toBe('/api/v1/media/media-1')
    expect(second.loadCalls).toBe(1)
    expect(f.last()).toMatchObject({
      status: 'playing',
      activeIndex: 0,
      activeStart: 0,
      activeRole: '@narrator',
      activeEmotion: 'neutral',
      totalCount: 3,
      elapsedMs: 0,
    })

    // 第 1 句播完：复用已预加载的 second，并用 first 预加载第 3 句
    first.onended?.()
    expect(second.playCalls).toBe(1)
    expect(first.src).toBe('/api/v1/media/media-2')
    expect(f.last()).toMatchObject({
      status: 'playing',
      activeIndex: 1,
      activeStart: 10,
      activeRole: '林夏',
      activeEmotion: 'whisper',
      elapsedMs: 2000,
    })

    // 第 2、3 句播完后归零到 idle
    second.onended?.()
    expect(f.last()).toMatchObject({ status: 'playing', activeIndex: 2, activeStart: 20, elapsedMs: 4000 })
    first.onended?.()
    expect(f.last()).toMatchObject({ status: 'idle', activeIndex: null, activeStart: null, activeRole: null })
  })

  it('客户端 playbackRate 实时更新且无需重建音频实例', () => {
    const f = fixture(makePlan([makeSegment(0), makeSegment(1)]), { rate: 1.0 })
    f.controller.start()
    expect(f.audios[0].playbackRate).toBe(1.0)
    f.controller.setRate(1.5)
    expect(f.audios[0].playbackRate).toBe(1.5)
    expect(f.audios[1].playbackRate).toBe(1.5)
    expect(f.audios).toHaveLength(2)
  })

  it('边合成边听：遇到未缓存句切入 waiting，plan 刷新就绪后自动接续播放', () => {
    const initial = makePlan([
      makeSegment(0),
      makeSegment(1, { cached: false, media_object_id: null, duration_ms: null }),
    ])
    const f = fixture(initial, { synthesizing: true })
    f.controller.start()
    expect(f.last().status).toBe('playing')

    // 第 1 句结束，第 2 句尚未合成 -> 进入 waiting
    f.audios[0].onended?.()
    expect(f.last()).toMatchObject({
      status: 'waiting',
      activeIndex: 1,
      activeStart: 10,
      activeRole: '林夏',
    })
    expect(f.last().message).toContain('正在等待第 2 句合成')

    // 后台刷新后第 2 句就绪 -> 自动接续播放
    const updated = makePlan([makeSegment(0), makeSegment(1)])
    f.controller.syncPlan(updated, true)
    expect(f.last()).toMatchObject({
      status: 'playing',
      activeIndex: 1,
      activeStart: 10,
      message: null,
    })
    expect(f.audios.some((a) => a.src === '/api/v1/media/media-1' && !a.paused)).toBe(true)
  })

  it('边合成边听首拍竞态：synthesizing 尚未同步时传 expectSynthesizing 立即切入 waiting 并接续播放', () => {
    const initial = makePlan([
      makeSegment(0, { cached: false, media_object_id: null, duration_ms: null }),
      makeSegment(1, { cached: false, media_object_id: null, duration_ms: null }),
    ])
    const f = fixture(initial, { synthesizing: false })
    f.controller.start(0, { expectSynthesizing: true })
    expect(f.last()).toMatchObject({
      status: 'waiting',
      activeIndex: 0,
      activeStart: 0,
    })
    expect(f.last().message).toContain('正在等待第 1 句合成')

    const updated = makePlan([
      makeSegment(0),
      makeSegment(1, { cached: false, media_object_id: null, duration_ms: null }),
    ])
    f.controller.syncPlan(updated, true)
    expect(f.last()).toMatchObject({
      status: 'playing',
      activeIndex: 0,
      activeStart: 0,
      message: null,
    })
  })

  it('支持暂停/继续与上一句/下一句跳转', () => {
    const f = fixture(makePlan([makeSegment(0), makeSegment(1), makeSegment(2)]))
    f.controller.start()
    f.controller.next()
    expect(f.last().activeIndex).toBe(1)
    f.controller.pause()
    expect(f.last().status).toBe('paused')
    f.controller.resume()
    expect(f.last().status).toBe('playing')
    f.controller.prev()
    expect(f.last().activeIndex).toBe(0)
  })

  it('失权、停止或卸载时立即清空 src 并使旧 onended / onerror 回调失效', () => {
    const f = fixture(makePlan([makeSegment(0), makeSegment(1)]))
    f.controller.start()
    const [first, second] = f.audios
    const staleOnEnded = first.onended

    // 失权后触发旧回调不得推进播放
    f.revoke()
    staleOnEnded?.()
    expect(f.last().status).toBe('idle')
    expect(first.src).toBe('')
    expect(second.src).toBe('')

    // 再次调用 start 被失权守卫拦截
    f.controller.start()
    expect(f.last().status).toBe('idle')

    // dispose 后旧回调与新播放均无效
    const f2 = fixture(makePlan([makeSegment(0), makeSegment(1)]))
    f2.controller.start()
    const capturedEnded = f2.audios[0].onended
    const publishCountBefore = f2.states.length
    f2.controller.dispose()
    expect(f2.audios[0].src).toBe('')
    expect(f2.audios[1].src).toBe('')
    capturedEnded?.()
    f2.controller.start()
    expect(f2.states.length).toBe(publishCountBefore)
  })

  it('单句试听与整章播放互斥并在结束后回到 idle', () => {
    const f = fixture(makePlan([makeSegment(0), makeSegment(1)]))
    f.controller.start()
    f.controller.playPreviewUrl('/api/v1/media/preview-9')
    expect(f.last()).toMatchObject({ status: 'idle', previewing: true })
    const previewAudio = f.audios[2]
    expect(previewAudio.src).toBe('/api/v1/media/preview-9')
    previewAudio.onended?.()
    expect(f.last()).toMatchObject({ status: 'idle', previewing: false })
  })

  it('sessionCurrent 返回 false 时试听不发声', () => {
    const createAudio = vi.fn(() => new FakeAudio())
    const states: CloudPlaybackState[] = []
    const controller = createCloudReadAloud(
      makePlan([makeSegment(0)]),
      () => false,
      1,
      (s) => states.push(s),
      { createAudio },
    )
    controller.playPreviewUrl('/api/v1/media/p1')
    expect(createAudio).not.toHaveBeenCalled()
    expect(states[states.length - 1].previewing).toBe(false)
  })
})

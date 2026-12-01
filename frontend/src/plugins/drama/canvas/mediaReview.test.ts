import { describe, expect, it, vi } from 'vitest'
import { applyPendingReviewSeek, createReviewSeekState, queueReviewSeek } from './mediaReview'

function player() {
  let position = 0
  const positions: number[] = []
  return {
    readyState: 0,
    duration: Number.NaN,
    pause: vi.fn(),
    play: vi.fn<() => Promise<void>>(),
    positions,
    get currentTime() { return position },
    set currentTime(value: number) { position = value; positions.push(value) },
  }
}

describe('审片媒体定位协议', () => {
  it('播放器和元数据迟到时保留最新意图，随后精确暂停在 2400ms', () => {
    const state = createReviewSeekState()
    const media = player()
    queueReviewSeek(state, { nonce: 1, timecodeMs: 1200 })
    expect(applyPendingReviewSeek(null, state)).toBeNull()
    expect(applyPendingReviewSeek(media, state)).toBeNull()
    queueReviewSeek(state, { nonce: 2, timecodeMs: 2400 })
    media.readyState = 1
    media.duration = 8
    expect(applyPendingReviewSeek(media, state)).toBe(2400)
    expect(media.positions).toEqual([2.4])
    expect(media.pause).toHaveBeenCalledTimes(2)
    expect(state).toEqual({ pending: null, appliedNonce: 2 })
    // 同一次元数据通知不重复 seek；已打开的同一节点由新 nonce 再次精确跳转。
    expect(applyPendingReviewSeek(media, state)).toBeNull()
    queueReviewSeek(state, { nonce: 3, timecodeMs: 4200 })
    expect(applyPendingReviewSeek(media, state)).toBe(4200)
    queueReviewSeek(state, { nonce: 4, timecodeMs: 2400 })
    expect(applyPendingReviewSeek(media, state)).toBe(2400)
    expect(media.positions).toEqual([2.4, 4.2, 2.4])
  })

  it('重复的已消费音频 nonce 不会因媒体切换重新定位或试听', () => {
    const state = createReviewSeekState()
    const media = player()
    media.readyState = 1
    media.duration = 10
    queueReviewSeek(state, { nonce: 5, timecodeMs: 2400 })
    expect(applyPendingReviewSeek(media, state)).toBe(2400)
    media.currentTime = 0
    expect(queueReviewSeek(state, { nonce: 5, timecodeMs: 2400 })).toBe(false)
    expect(applyPendingReviewSeek(media, state)).toBeNull()
    expect(media.currentTime).toBe(0)
    expect(media.pause).toHaveBeenCalledTimes(1)
  })

  it('音频 autoplay 被拒绝时仍保留已定位位置，供用户点击播放试听', async () => {
    const state = createReviewSeekState()
    const media = player()
    media.readyState = 1
    media.duration = 10
    media.play.mockRejectedValueOnce(new Error('NotAllowedError')).mockResolvedValueOnce(undefined)
    queueReviewSeek(state, { nonce: 7, timecodeMs: 2400 })
    expect(applyPendingReviewSeek(media, state)).toBe(2400)
    await expect(media.play()).rejects.toThrow('NotAllowedError')
    expect(media.currentTime).toBe(2.4)
    await media.play()
    expect(media.currentTime).toBe(2.4)
    expect(state.appliedNonce).toBe(7)
  })

  it('未知与无穷时长不会提前消费意图，结束边界定位至最后一个毫秒', () => {
    const state = createReviewSeekState()
    const media = player()
    queueReviewSeek(state, { nonce: 9, timecodeMs: 60_000 })
    media.readyState = 1
    for (const duration of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      media.duration = duration
      expect(applyPendingReviewSeek(media, state)).toBeNull()
      expect(state.pending?.nonce).toBe(9)
    }
    media.duration = 2.5
    expect(applyPendingReviewSeek(media, state)).toBe(2499)
    expect(media.currentTime).toBe(2.499)
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -200])(
    '非法时间码 %s 安全定位至开头', (timecodeMs) => {
      const state = createReviewSeekState()
      const media = player()
      media.readyState = 1
      media.duration = 5
      queueReviewSeek(state, { nonce: 10, timecodeMs })
      expect(applyPendingReviewSeek(media, state)).toBe(0)
      expect(media.currentTime).toBe(0)
    },
  )
})

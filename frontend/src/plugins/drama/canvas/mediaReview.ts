/** 播放器仅依赖这组原生媒体属性，便于在无 DOM 的测试中重放元数据迟到流程。 */
export interface ReviewSeekMedia {
  readonly readyState: number
  readonly duration: number
  currentTime: number
  pause: () => void
}

export interface ReviewSeekRequest {
  nonce: number
  timecodeMs: number
}

export interface ReviewSeekState {
  pending: ReviewSeekRequest | null
  appliedNonce: number | null
}

export function createReviewSeekState(): ReviewSeekState {
  return { pending: null, appliedNonce: null }
}

/** 新意图覆盖仍在等待的意图；已消费的 nonce 不会因切换媒体而重新自动播放。 */
export function queueReviewSeek(state: ReviewSeekState, request: ReviewSeekRequest): boolean {
  if (request.nonce === state.appliedNonce) return false
  state.pending = { nonce: request.nonce,
    timecodeMs: Number.isFinite(request.timecodeMs)
      ? Math.max(0, Math.min(3_600_000, Math.round(request.timecodeMs))) : 0 }
  return true
}

/** 暂停后定位；元数据不可用时保留意图，实际赋值成功后才消费 nonce。 */
export function applyPendingReviewSeek(media: ReviewSeekMedia | null, state: ReviewSeekState): number | null {
  if (!media || !state.pending) return null
  media.pause()
  if (media.readyState < 1 || !Number.isFinite(media.duration) || media.duration <= 0) return null
  const seconds = Math.min(state.pending.timecodeMs / 1000, Math.max(0, media.duration - 0.001))
  media.currentTime = seconds
  state.appliedNonce = state.pending.nonce
  state.pending = null
  return Math.round(seconds * 1000)
}

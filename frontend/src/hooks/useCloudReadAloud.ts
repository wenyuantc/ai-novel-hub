// 云端多角色神经 TTS 双 <audio> 预加载跟读播放器（支持客户端零扣费倍速与边合成边听）
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { mediaUrl } from '../api/reader'
import type { ChapterCloudTtsPlan, ChapterCloudTtsSegment } from '../api/types'
import type { ReaderEmotion } from '../utils/readerDialogue'

export interface CloudAudioElement {
  src: string
  preload: string
  playbackRate: number
  currentTime: number
  paused: boolean
  onplay: (() => void) | null
  onended: (() => void) | null
  onerror: (() => void) | null
  onloadedmetadata: (() => void) | null
  ontimeupdate: (() => void) | null
  play: () => Promise<void> | void
  pause: () => void
  load?: () => void
}

export interface CloudPlaybackState {
  status: 'idle' | 'waiting' | 'playing' | 'paused'
  activeStart: number | null
  activeRole: string | null
  activeEmotion: ReaderEmotion | null
  activePassageStart: number | null
  activeIndex: number | null
  totalCount: number
  elapsedMs: number
  previewing: boolean
  message: string | null
}

const IDLE_STATE: CloudPlaybackState = {
  status: 'idle',
  activeStart: null,
  activeRole: null,
  activeEmotion: null,
  activePassageStart: null,
  activeIndex: null,
  totalCount: 0,
  elapsedMs: 0,
  previewing: false,
  message: null,
}

function defaultCreateAudio(): CloudAudioElement {
  return new Audio() as unknown as CloudAudioElement
}

function clearAudio(audio: CloudAudioElement | null): void {
  if (!audio) return
  audio.onplay = null
  audio.onended = null
  audio.onerror = null
  audio.onloadedmetadata = null
  audio.ontimeupdate = null
  try {
    audio.pause()
  } catch {
    // 忽略停止异常
  }
  audio.src = ''
}

function cumulativeDurationBefore(segments: readonly ChapterCloudTtsSegment[], index: number): number {
  let sum = 0
  const end = Math.min(index, segments.length)
  for (let i = 0; i < end; i++) {
    sum += segments[i].duration_ms ?? 0
  }
  return sum
}

/**
 * 可测试的云端跟读控制器：
 * - 维护 primary / preload 双 <audio> 实例，顺序播放并预加载下一句；
 * - 播放第 i 句时把 activeStart 置为 segment.paragraph_start 驱动正文书签高亮；
 * - 客户端 playbackRate 实时更新，零模型调用；
 * - 边合成边听：遇到未缓存句且后台正在合成时进入 waiting，plan 刷新出新句后自动接续；
 * - 失权、切章、切引擎、离页或 dispose 时立即停播、清空 src 并失效旧回调。
 */
export function createCloudReadAloud(
  initialPlan: ChapterCloudTtsPlan | null,
  sessionCurrent: () => boolean,
  initialRate: number,
  publish: (state: CloudPlaybackState) => void,
  options: {
    synthesizing?: boolean
    createAudio?: () => CloudAudioElement
    resolveUrl?: (mediaObjectId: string) => string
  } = {},
) {
  const createAudio = options.createAudio ?? defaultCreateAudio
  const resolveUrl = options.resolveUrl ?? ((id: string) => mediaUrl(id))

  let plan: ChapterCloudTtsPlan | null = initialPlan
  let synthesizing = options.synthesizing === true
  let rate = initialRate
  let disposed = false
  let token = 0
  let state: CloudPlaybackState = { ...IDLE_STATE, totalCount: initialPlan?.segments.length ?? 0 }

  let primary: CloudAudioElement | null = null
  let preload: CloudAudioElement | null = null
  let preloadedIndex: number | null = null
  let preloadedObjectId: string | null = null
  let previewAudio: CloudAudioElement | null = null

  function emit(next: CloudPlaybackState) {
    state = next
    if (!disposed) publish(next)
  }

  function segments(): readonly ChapterCloudTtsSegment[] {
    return plan?.segments ?? []
  }

  function ensurePair() {
    if (!primary) primary = createAudio()
    if (!preload) preload = createAudio()
  }

  function resetAllAudio() {
    token += 1
    clearAudio(primary)
    clearAudio(preload)
    clearAudio(previewAudio)
    preloadedIndex = null
    preloadedObjectId = null
  }

  function stop(message: string | null = null) {
    resetAllAudio()
    emit({
      ...IDLE_STATE,
      totalCount: segments().length,
      message,
    })
  }

  function preloadSegment(index: number) {
    if (disposed || !sessionCurrent()) return
    const list = segments()
    const seg = list[index]
    if (!seg || !seg.cached || !seg.media_object_id) {
      if (preload) {
        clearAudio(preload)
      }
      preloadedIndex = null
      preloadedObjectId = null
      return
    }
    if (preloadedIndex === index && preloadedObjectId === seg.media_object_id && preload?.src) {
      return
    }
    ensurePair()
    if (!preload) return
    clearAudio(preload)
    preload.preload = 'auto'
    preload.playbackRate = rate
    preload.src = resolveUrl(seg.media_object_id)
    preload.load?.()
    preloadedIndex = index
    preloadedObjectId = seg.media_object_id
  }

  function waitingMessage(index: number): string {
    const cached = plan?.cached_segments ?? 0
    const total = plan?.total_segments ?? segments().length
    return `正在等待第 ${index + 1} 句合成（后台已完成 ${cached}/${total} 句）`
  }

  function playIndex(index: number) {
    if (disposed || !sessionCurrent()) {
      stop()
      return
    }
    const list = segments()
    if (!list.length) {
      stop('本章暂无可朗读句段。')
      return
    }
    if (index < 0) index = 0
    if (index >= list.length) {
      stop()
      return
    }

    const seg = list[index]
    const baseElapsed = cumulativeDurationBefore(list, index)

    if (!seg.cached || !seg.media_object_id) {
      clearAudio(primary)
      clearAudio(preload)
      preloadedIndex = null
      preloadedObjectId = null
      token += 1
      if (synthesizing) {
        emit({
          status: 'waiting',
          activeStart: seg.paragraph_start,
          activeRole: seg.role,
          activeEmotion: seg.emotion,
          activePassageStart: seg.start,
          activeIndex: index,
          totalCount: list.length,
          elapsedMs: baseElapsed,
          previewing: false,
          message: waitingMessage(index),
        })
      } else {
        stop(index === 0 ? '本章尚未合成云端语音，请先点击合成。' : '后续句段尚未合成，请补齐剩余句段后再继续收听。')
      }
      return
    }

    // 停掉任何试听音频
    clearAudio(previewAudio)
    ensurePair()

    // 若 preload 已预加载目标句，直接交换双 <audio> 实例复用缓冲
    const canSwap = preload && preloadedIndex === index && preloadedObjectId === seg.media_object_id && preload.src
    if (canSwap && primary) {
      clearAudio(primary)
      const oldPrimary = primary
      primary = preload
      preload = oldPrimary
      preloadedIndex = null
      preloadedObjectId = null
    } else if (primary) {
      clearAudio(primary)
      primary.preload = 'auto'
      primary.src = resolveUrl(seg.media_object_id)
    }

    const activeAudio = primary!
    const currentToken = ++token
    const valid = () => {
      if (disposed || token !== currentToken || primary !== activeAudio) return false
      if (!sessionCurrent()) {
        stop()
        return false
      }
      return true
    }

    activeAudio.playbackRate = rate
    activeAudio.onloadedmetadata = () => {
      if (!valid()) return
      activeAudio.playbackRate = rate
    }
    activeAudio.onplay = () => {
      if (!valid()) return
      activeAudio.playbackRate = rate
      emit({
        status: 'playing',
        activeStart: seg.paragraph_start,
        activeRole: seg.role,
        activeEmotion: seg.emotion,
        activePassageStart: seg.start,
        activeIndex: index,
        totalCount: segments().length,
        elapsedMs: baseElapsed + Math.round((activeAudio.currentTime || 0) * 1000),
        previewing: false,
        message: null,
      })
    }
    activeAudio.ontimeupdate = () => {
      if (!valid() || state.status !== 'playing') return
      const nextElapsed = baseElapsed + Math.round((activeAudio.currentTime || 0) * 1000)
      if (Math.abs(nextElapsed - state.elapsedMs) >= 250) {
        emit({ ...state, elapsedMs: nextElapsed })
      }
    }
    activeAudio.onended = () => {
      if (!valid()) return
      if (state.status === 'paused') return
      playIndex(index + 1)
    }
    activeAudio.onerror = () => {
      if (!valid()) return
      stop('音频播放中断，请检查网络或重新点击播放。')
    }

    // 先发布播放/高亮状态，再发起 play()，同时预加载下一句
    emit({
      status: 'playing',
      activeStart: seg.paragraph_start,
      activeRole: seg.role,
      activeEmotion: seg.emotion,
      activePassageStart: seg.start,
      activeIndex: index,
      totalCount: list.length,
      elapsedMs: baseElapsed,
      previewing: false,
      message: null,
    })

    preloadSegment(index + 1)

    try {
      const result = activeAudio.play()
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {
          if (valid()) stop('浏览器阻止了自动播放或音频加载失败，请重试。')
        })
      }
    } catch {
      if (valid()) stop('音频播放失败，请重试。')
    }
  }

  publish(state)

  return {
    start(fromIndex?: number, startOptions?: { expectSynthesizing?: boolean }) {
      if (disposed || !sessionCurrent()) {
        stop()
        return
      }
      if (startOptions?.expectSynthesizing) {
        synthesizing = true
      }
      const list = segments()
      if (!list.length) {
        stop('本章暂无可朗读句段。')
        return
      }
      const startAt = fromIndex ?? 0
      playIndex(startAt)
    },

    pause() {
      if (disposed) return
      if (state.status === 'playing') {
        try {
          primary?.pause()
        } catch {
          // 忽略
        }
        emit({ ...state, status: 'paused' })
      } else if (state.status === 'waiting') {
        emit({ ...state, status: 'paused', message: null })
      }
    },

    resume() {
      if (disposed || state.status !== 'paused') return
      if (!sessionCurrent()) {
        stop()
        return
      }
      const idx = state.activeIndex
      if (idx === null) {
        stop()
        return
      }
      if (primary && primary.src) {
        const activeAudio = primary
        const currentToken = token
        activeAudio.playbackRate = rate
        emit({ ...state, status: 'playing', message: null })
        try {
          const result = activeAudio.play()
          if (result && typeof (result as Promise<void>).catch === 'function') {
            void (result as Promise<void>).catch(() => {
              if (!disposed && token === currentToken && sessionCurrent()) {
                stop('音频继续播放失败，请重试。')
              }
            })
          }
        } catch {
          stop('音频继续播放失败，请重试。')
        }
      } else {
        playIndex(idx)
      }
    },

    prev() {
      if (disposed || !sessionCurrent()) {
        stop()
        return
      }
      const current = state.activeIndex ?? 0
      playIndex(Math.max(0, current - 1))
    },

    next() {
      if (disposed || !sessionCurrent()) {
        stop()
        return
      }
      const current = state.activeIndex ?? -1
      playIndex(current + 1)
    },

    playPreviewUrl(url: string) {
      if (disposed || !sessionCurrent()) {
        stop()
        return
      }
      resetAllAudio()
      if (!previewAudio) previewAudio = createAudio()
      const audio = previewAudio
      const currentToken = ++token
      const valid = () => {
        if (disposed || token !== currentToken || previewAudio !== audio) return false
        if (!sessionCurrent()) {
          stop()
          return false
        }
        return true
      }

      audio.preload = 'auto'
      audio.playbackRate = rate
      audio.src = url
      audio.onloadedmetadata = () => {
        if (valid()) audio.playbackRate = rate
      }
      audio.onended = () => {
        if (!valid()) return
        clearAudio(audio)
        emit({ ...IDLE_STATE, totalCount: segments().length })
      }
      audio.onerror = () => {
        if (!valid()) return
        stop('试听音频加载失败，请重试。')
      }
      emit({ ...IDLE_STATE, totalCount: segments().length, previewing: true })
      try {
        const result = audio.play()
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {
            if (valid()) stop('试听音频播放失败，请重试。')
          })
        }
      } catch {
        if (valid()) stop('试听音频播放失败，请重试。')
      }
    },

    setRate(nextRate: number) {
      rate = nextRate
      if (primary) primary.playbackRate = nextRate
      if (preload) preload.playbackRate = nextRate
      if (previewAudio) previewAudio.playbackRate = nextRate
    },

    syncPlan(nextPlan: ChapterCloudTtsPlan | null, nextSynthesizing: boolean) {
      if (disposed) return
      plan = nextPlan
      synthesizing = nextSynthesizing
      const list = segments()
      if (state.status === 'waiting' && state.activeIndex !== null) {
        if (!sessionCurrent()) {
          stop()
          return
        }
        const target = list[state.activeIndex]
        if (target && target.cached && target.media_object_id) {
          playIndex(state.activeIndex)
          return
        }
        if (!synthesizing) {
          stop('语音合成已结束，后续句段尚未就绪。')
          return
        }
        emit({
          ...state,
          totalCount: list.length,
          message: waitingMessage(state.activeIndex),
        })
        return
      }
      if (state.status === 'playing' && state.activeIndex !== null) {
        preloadSegment(state.activeIndex + 1)
      }
      if (state.totalCount !== list.length) {
        emit({ ...state, totalCount: list.length })
      }
    },

    stop,

    dispose() {
      disposed = true
      resetAllAudio()
    },
  }
}

export function useCloudReadAloud(
  plan: ChapterCloudTtsPlan | null,
  snapshotKey: string,
  rate: number,
  synthesizing: boolean,
  sessionCurrent: () => boolean,
) {
  const [state, setState] = useState<CloudPlaybackState>(() => ({
    ...IDLE_STATE,
    totalCount: plan?.segments.length ?? 0,
  }))
  const latestRef = useRef({ plan, rate, synthesizing, sessionCurrent })
  const controllerRef = useRef<ReturnType<typeof createCloudReadAloud> | null>(null)

  useLayoutEffect(() => {
    latestRef.current = { plan, rate, synthesizing, sessionCurrent }
  }, [plan, rate, synthesizing, sessionCurrent])

  useLayoutEffect(() => {
    const controller = createCloudReadAloud(
      latestRef.current.plan,
      () => latestRef.current.sessionCurrent(),
      latestRef.current.rate,
      setState,
      { synthesizing: latestRef.current.synthesizing },
    )
    controllerRef.current = controller
    const onPageHide = () => controller.stop()
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      controllerRef.current = null
      controller.dispose()
    }
  }, [snapshotKey])

  // 客户端倍速实时生效，零扣费、不重创播放器
  useLayoutEffect(() => {
    controllerRef.current?.setRate(rate)
  }, [rate])

  // 同步最新的合成进度与缓存句段，驱动边合成边听自动接续
  useEffect(() => {
    controllerRef.current?.syncPlan(plan, synthesizing)
  }, [plan, synthesizing])

  return {
    ...state,
    start: (fromIndex?: number, startOptions?: { expectSynthesizing?: boolean }) =>
      controllerRef.current?.start(fromIndex, startOptions),
    pause: () => controllerRef.current?.pause(),
    resume: () => controllerRef.current?.resume(),
    stop: () => controllerRef.current?.stop(),
    prev: () => controllerRef.current?.prev(),
    next: () => controllerRef.current?.next(),
    playPreviewUrl: (url: string) => controllerRef.current?.playPreviewUrl(url),
  }
}

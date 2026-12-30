import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './client'
import { isAbortError } from './sse'
import {
  canRetryTask,
  isActiveTask,
  isOpenTask,
  queueLabel,
  TASK_STATUS,
  reconnectDelay,
  subscribeTask,
  TASK_KIND_LABELS,
  taskApi,
  isChapterWriteKind,
  taskLink,
  wizardTaskKind,
  type TaskEnd,
  type TaskStreamHandlers,
} from './tasks'
import type { Task } from './types'

function task(over: Partial<Task> = {}): Task {
  return {
    id: 1,
    task_key: '00000000-0000-4000-8000-000000000001',
    kind: 'chapter.generate',
    status: 'running',
    title: '第 1 章 · AI 生成',
    project_id: 2,
    chapter_id: 3,
    progress: 10,
    stage: '生成中',
    error: '',
    retry_of_id: null,
    character_id: null,
    outline_id: null,
    analysis_id: null,
    checkpoint: null,
    step_cursor: 0,
    queue_position: null,
    created_at: '2026-10-23T08:00:00',
    started_at: null,
    finished_at: null,
    ...over,
  }
}

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function openSSEResponse(frames: string[] = []) {
  const encoder = new TextEncoder()
  let source: ReadableStreamDefaultController<Uint8Array>
  let closed = false
  const cancelled = vi.fn(() => { closed = true })
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
      for (const f of frames) controller.enqueue(encoder.encode(f))
    },
    cancel: cancelled,
  })
  return {
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    push: (text: string) => source.enqueue(encoder.encode(text)),
    close: () => { if (!closed) { closed = true; source.close() } },
    cancelled,
  }
}

/** 记录所有回调，模拟 useTaskStream 的文本累积（snapshot 覆盖、delta 追加） */
function recorder() {
  const log: string[] = []
  let text = ''
  const handlers: TaskStreamHandlers = {
    onSnapshot: (t, s) => {
      text = s
      log.push(`snapshot:${t?.status ?? 'null'}`)
    },
    onDelta: (d) => {
      text += d
    },
    onContinue: (e) => log.push(`continue:${e.round}`),
    onProgress: (p) => log.push(`progress:${p.status}:${p.progress}:${p.queue_position ?? '-'}`),
    onReconnect: (n, ms) => log.push(`reconnect:${n}:${ms}`),
  }
  return { handlers, log, text: () => text }
}

const noSleep = async () => {}

describe('subscribeTask', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each(['done', 'error', 'paused'])('收到 %s 后立即结束订阅，不等待服务器关闭连接', async (event) => {
    vi.useFakeTimers()
    const status = event === 'done' ? 'succeeded' : event === 'paused' ? 'paused' : 'failed'
    const stream = openSSEResponse([
      frame('snapshot', { task: task(), text: '生成内容' }),
      frame(event, { task: task({ status }), result: { kind: 'careers', items: [] }, detail: '模型调用失败' }),
    ])
    vi.stubGlobal('fetch', async () => stream.response)
    let end: TaskEnd | undefined
    const pending = subscribeTask(task(), {}).then((outcome) => { end = outcome })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(end?.status).toBe(status)
      expect(stream.cancelled).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stream.close()
      await pending
    }
  })

  it('收据收尾的未发布 done：成功终态、忽略 result 并保留「请刷新后查看」说明', async () => {
    const note = '正文已保存；执行授权或设置已变化，结果未发布，也未派生后续任务'
    vi.stubGlobal('fetch', async () => sseResponse([
      frame('snapshot', { task: task(), text: '生成内容' }),
      frame('done', {
        task: task({ status: 'succeeded', error: note }), result: { chapter: { id: 3 } },
        unpublished: true, detail: '正文已保存，请刷新后查看',
      }),
    ]))
    const end = await subscribeTask(task(), {})
    expect(end).toMatchObject({ status: 'succeeded', result: null, unpublished: true, detail: '正文已保存，请刷新后查看' })
    expect(end.task?.status).toBe('succeeded')
    expect(end.task?.error).toBe(note)
  })

  it('未发布 done 缺少说明时使用固定提示，普通 done 不带 unpublished', async () => {
    vi.stubGlobal('fetch', async () => sseResponse([
      frame('snapshot', { task: task(), text: '' }),
      frame('done', { task: task({ status: 'succeeded' }), result: null, unpublished: true }),
    ]))
    expect(await subscribeTask(task(), {})).toMatchObject({ unpublished: true, detail: '结果已保存，请刷新后查看' })
    vi.stubGlobal('fetch', async () => sseResponse([
      frame('snapshot', { task: task(), text: '' }),
      frame('done', { task: task({ status: 'succeeded' }), result: { chapter: { id: 3 } } }),
    ]))
    const normal = await subscribeTask(task(), {})
    expect(normal).toMatchObject({ status: 'succeeded', result: { chapter: { id: 3 } } })
    expect('unpublished' in normal).toBe(false)
  })

  it('请求响应头一直挂起时自动断开重连，取回已完成任务', async () => {
    vi.useFakeTimers()
    const stalled: { signal: AbortSignal | null } = { signal: null }
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        stalled.signal = init.signal ?? null
        return new Promise<Response>(() => {})
      }
      return Promise.resolve(sseResponse([frame('done', { task: task({ status: 'succeeded' }), result: {} })]))
    })
    vi.stubGlobal('fetch', fetchMock)
    const reconnect = vi.fn()
    let end: TaskEnd | undefined
    void subscribeTask(task(), { onReconnect: reconnect }, undefined, { sleep: noSleep })
      .then((outcome) => { end = outcome })
    await vi.advanceTimersByTimeAsync(45_000)
    expect(stalled.signal?.aborted).toBe(true)
    expect(reconnect).toHaveBeenCalledOnce()
    expect(end?.status).toBe('succeeded')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('流读取挂起时重连，完成快照覆盖部分输出且释放旧连接', async () => {
    vi.useFakeTimers()
    const stream = openSSEResponse([frame('snapshot', { task: task(), text: '部分' })])
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(stream.response)
      .mockResolvedValueOnce(sseResponse([
        frame('snapshot', { task: task({ status: 'succeeded' }), text: '部分及后续内容' }),
        frame('done', { task: task({ status: 'succeeded' }), result: { items: [] } }),
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const r = recorder()
    let end: TaskEnd | undefined
    void subscribeTask(task(), r.handlers, undefined, { sleep: noSleep }).then((outcome) => { end = outcome })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(r.text()).toBe('部分')
      await vi.advanceTimersByTimeAsync(45_000)
      expect(end?.status).toBe('succeeded')
      expect(r.text()).toBe('部分及后续内容')
      expect(stream.cancelled).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stream.close()
    }
  })

  it('仅收到心跳也保持连接，长时间等待模型不会触发空闲超时', async () => {
    vi.useFakeTimers()
    const stream = openSSEResponse([frame('snapshot', { task: task(), text: '' })])
    const fetchMock = vi.fn(async () => stream.response)
    vi.stubGlobal('fetch', fetchMock)
    const reconnect = vi.fn()
    const pending = subscribeTask(task(), { onReconnect: reconnect })
    try {
      await vi.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(15_000)
        stream.push(': ping\n\n')
        await vi.advanceTimersByTimeAsync(0)
      }
      stream.push(frame('done', { task: task({ status: 'succeeded' }), result: {} }))
      await vi.advanceTimersByTimeAsync(0)
      expect(reconnect).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      stream.close()
      await pending
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('本地中止挂起请求立即退出，不重连且清理超时定时器', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', () => new Promise<Response>(() => {}))
    const controller = new AbortController()
    const reconnect = vi.fn()
    let error: unknown
    void subscribeTask(task(), { onReconnect: reconnect }, controller.signal).catch((err: unknown) => { error = err })
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(isAbortError(error)).toBe(true)
    expect(reconnect).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('GET 订阅：snapshot + delta + continue + progress，done 返回 result', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        ': stream-start\n\n',
        frame('snapshot', { task: task({ status: 'queued', queue_position: 1 }), text: '' }),
        frame('progress', { status: 'queued', progress: 0, stage: '排队中', queue_position: 0 }),
        frame('progress', { status: 'running', progress: 5, stage: '生成中' }),
        frame('delta', { text: '首轮' }),
        frame('continue', { round: 1, words: 2, target: 3000 }),
        ': ping\n\n',
        frame('delta', { text: '\n\n续写' }),
        frame('done', { task: task({ status: 'succeeded', progress: 100 }), result: { chapter: { id: 3 } } }),
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const r = recorder()
    const end = await subscribeTask(task(), r.handlers)
    expect(end).toEqual({
      status: 'succeeded',
      task: task({ status: 'succeeded', progress: 100 }),
      result: { chapter: { id: 3 } },
    })
    expect(r.text()).toBe('首轮\n\n续写')
    expect(r.log).toEqual(['snapshot:queued', 'progress:queued:0:0', 'progress:running:5:-', 'continue:1'])
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/tasks/1/stream?task_key=00000000-0000-4000-8000-000000000001')
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('include')
  })

  it('断线后退避重连，重连 snapshot 覆盖本地文本（不重复）', async () => {
    const responses = [
      () => sseResponse([frame('snapshot', { task: task(), text: '' }), frame('delta', { text: 'ab' })]),
      () => {
        throw new TypeError('network down')
      },
      () =>
        sseResponse([
          frame('snapshot', { task: task(), text: 'abcd' }),
          frame('delta', { text: 'e' }),
          frame('done', { task: task({ status: 'succeeded' }), result: {} }),
        ]),
    ]
    let i = 0
    vi.stubGlobal('fetch', async () => responses[i++]())
    const r = recorder()
    const sleeps: number[] = []
    const end = await subscribeTask(task(), r.handlers, undefined, {
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    expect(end.status).toBe('succeeded')
    expect(r.text()).toBe('abcde')
    expect(i).toBe(3)
    // 第一次断开（流结束无终止事件）→ 1s；随后网络错误 → 2s
    expect(sleeps).toEqual([1000, 2000])
    expect(r.log.filter((l) => l.startsWith('reconnect'))).toEqual(['reconnect:1:1000', 'reconnect:2:2000'])
  })

  it('error 事件按 task.status 区分 failed / cancelled / interrupted；task 为 null 时容忍', async () => {
    const cases: Array<[Task | null, string]> = [
      [task({ status: 'failed' }), 'failed'],
      [task({ status: 'cancelled' }), 'cancelled'],
      [task({ status: 'interrupted' }), 'interrupted'],
      [null, 'failed'],
    ]
    for (const [t, expected] of cases) {
      vi.stubGlobal('fetch', async () =>
        sseResponse([frame('snapshot', { task: t, text: '部分' }), frame('error', { task: t, detail: '模型调用失败：额度不足' })]),
      )
      const end = await subscribeTask(task(), {}, undefined, { sleep: noSleep })
      expect(end).toEqual({ status: expected, task: t, detail: '模型调用失败：额度不足' })
    }
  })

  it('批量事件：reset 清空文本、chapter_start / chapter_end / stage 回调，paused 作为终止事件返回 result', async () => {
    const item = {
      chapter_id: 11,
      chapter_no: 5,
      title: '风起',
      state: 'done',
      target_words: 3000,
      words_source: 'plan',
      words: 3100,
      analysis: 'ok',
      warning: '',
      error: '',
    }
    const summary = { total: 2, done: 1, skipped_written: 0, skipped_missing: 0, failed: [], analysis_failed: [], remaining: 1, warnings: [] }
    vi.stubGlobal('fetch', async () =>
      sseResponse([
        frame('snapshot', { task: task({ kind: 'chapter.batch', chapter_id: null }), text: '上一章残留' }),
        frame('reset', {}),
        frame('chapter_start', { index: 0, total: 2, chapter_id: 11, chapter_no: 5, title: '风起', target_words: 3000 }),
        frame('stage', { stage: '第 1/2 章 · 生成中' }),
        frame('delta', { text: '正文' }),
        frame('chapter_end', { index: 0, item }),
        frame('chapter_end', { index: 1 }),
        frame('paused', { task: task({ kind: 'chapter.batch', status: 'paused', chapter_id: null }), result: summary }),
        frame('delta', { text: '不应出现' }),
      ]),
    )
    const r = recorder()
    const log: string[] = []
    let resets = 0
    const end = await subscribeTask(task(), {
      ...r.handlers,
      onReset: () => {
        resets += 1
        r.handlers.onSnapshot?.(null, '')
      },
      onStage: (st) => log.push(`stage:${st}`),
      onChapterStart: (e) => log.push(`start:${e.index}:${e.chapter_no}`),
      onChapterEnd: (e) => log.push(`end:${e.index}:${e.item.state}`),
    })
    expect(resets).toBe(1)
    expect(r.text()).toBe('正文')
    expect(log).toEqual(['start:0:5', 'stage:第 1/2 章 · 生成中', 'end:0:done'])
    expect(end).toEqual({
      status: 'paused',
      task: task({ kind: 'chapter.batch', status: 'paused', chapter_id: null }),
      result: summary,
    })
  })

  it('拆书事件：batch_end 回调（结构不符的忽略），stage 照常分派', async () => {
    vi.stubGlobal('fetch', async () =>
      sseResponse([
        frame('snapshot', { task: task({ kind: 'book.import', chapter_id: null }), text: '' }),
        frame('stage', { stage: '通读 1/3' }),
        frame('batch_end', { index: 0, total: 3, state: 'done' }),
        frame('batch_end', { index: 'x' }),
        frame('done', { task: task({ kind: 'book.import', status: 'succeeded', chapter_id: null }), result: { phase: 'done' } }),
      ]),
    )
    const log: string[] = []
    const end = await subscribeTask(task(), {
      onStage: (st) => log.push(`stage:${st}`),
      onBatchEnd: (e) => log.push(`batch:${e.index}/${e.total}:${e.state}`),
    })
    expect(log).toEqual(['stage:通读 1/3', 'batch:0/3:done'])
    expect(end.status).toBe('succeeded')
  })

  it('404 不重连，直接抛 ApiError', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: '任务不存在' }), { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const err = await subscribeTask(task({ id: 9 }), {}, undefined, { sleep: noSleep }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).detail).toBe('任务不存在')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('连续失败超过上限后抛出最后一次错误', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 502 }))
    vi.stubGlobal('fetch', fetchMock)
    const err = await subscribeTask(task(), {}, undefined, { maxRetries: 2, sleep: noSleep }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(502)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('「连上即断」反复循环：snapshot 不清零失败计数，继续退避并最终放弃', async () => {
    const fetchMock = vi.fn(async () => sseResponse([frame('snapshot', { task: task(), text: '' })]))
    vi.stubGlobal('fetch', fetchMock)
    const sleeps: number[] = []
    const err = await subscribeTask(task(), {}, undefined, {
      maxRetries: 3,
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('连接意外中断')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(sleeps).toEqual([1000, 2000, 4000])
  })

  it('连接稳定存活满 stableMs 后断开：失败计数清零', async () => {
    let i = 0
    vi.stubGlobal('fetch', async () => {
      i += 1
      return i < 4
        ? sseResponse([frame('snapshot', { task: task(), text: '' })])
        : sseResponse([frame('snapshot', { task: task(), text: '' }), frame('done', { task: task(), result: {} })])
    })
    let clock = 0
    const sleeps: number[] = []
    const end = await subscribeTask(task(), {}, undefined, {
      maxRetries: 1,
      stableMs: 5000,
      // 每次读取时间前进 6 秒：snapshot 与断开之间相隔 6 秒，视为稳定连接
      now: () => (clock += 6000),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    expect(end.status).toBe('succeeded')
    expect(sleeps).toEqual([1000, 1000, 1000])
  })

  it('稳定连接在转发途中改发持久快照，之后断线仍能重新订阅', async () => {
    const live = task()
    const saved = task({ status: 'succeeded' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(sseResponse([
        frame('snapshot', { task: live, text: '开头' }),
        frame('delta', { text: '临时输出' }),
        frame('snapshot', { task: live, text: '开头' }),
      ]))
      .mockResolvedValueOnce(sseResponse([
        frame('snapshot', { task: saved, text: '最终正文' }),
        frame('done', { task: saved, result: {} }),
      ]))
    vi.stubGlobal('fetch', fetchMock)
    let clock = 0
    const reconnect = vi.fn()
    const snapshots: string[] = []
    const end = await subscribeTask(live, {
      onSnapshot: (_, text) => snapshots.push(text),
      onDelta: () => { clock += 6000 },
      onReconnect: reconnect,
    }, undefined, { maxRetries: 1, stableMs: 5000, now: () => clock, sleep: noSleep })
    expect(end.status).toBe('succeeded')
    expect(snapshots).toEqual(['开头', '开头', '最终正文'])
    expect(reconnect.mock.calls).toEqual([[1, 1000], [1, 1000]])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('中止 signal 抛 AbortError（等待重连期间中止也一样）', async () => {
    vi.stubGlobal('fetch', async () => sseResponse([frame('snapshot', { task: task(), text: '' })]))
    const controller = new AbortController()
    const p = subscribeTask(task(), { onReconnect: () => controller.abort() }, controller.signal, { baseDelayMs: 10_000 })
    const err = await p.catch((e: unknown) => e)
    expect(isAbortError(err)).toBe(true)
  })
})

describe('subscribeTask：受控流 permission_denied 重订阅一次', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  const denied = frame('error', { task: null, detail: '任务访问权限已失效', code: 'permission_denied' })

  it('详情仍可读时只重订阅一次，新订阅回放终态', async () => {
    const detail = vi.spyOn(taskApi, 'get').mockResolvedValue(task())
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseResponse([frame('snapshot', { task: task(), text: '旧' }), denied, frame('delta', { text: '不得交付' })]))
      .mockResolvedValueOnce(sseResponse([frame('snapshot', { task: task(), text: '完整输出' }), frame('done', { task: task({ status: 'succeeded' }), result: { ok: 1 } })]))
    vi.stubGlobal('fetch', fetchMock)
    const rec = recorder()
    const sleep = vi.fn(async () => {})
    const end = await subscribeTask(task(), rec.handlers, undefined, { sleep, baseDelayMs: 300, maxDelayMs: 200 })
    expect(end).toMatchObject({ status: 'succeeded', result: { ok: 1 } })
    expect(rec.text()).toBe('完整输出')
    expect(detail).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 退避有上限：取 min(base, max)
    expect(sleep).toHaveBeenCalledExactlyOnceWith(200, undefined)
    expect(rec.log).toContain('reconnect:1:200')
  })

  it('重订阅后再次 permission_denied 按原错误处理，不再循环', async () => {
    const detail = vi.spyOn(taskApi, 'get').mockResolvedValue(task())
    const fetchMock = vi.fn(async () => sseResponse([frame('snapshot', { task: task(), text: '旧' }), denied]))
    vi.stubGlobal('fetch', fetchMock)
    const end = await subscribeTask(task(), {}, undefined, { sleep: noSleep })
    expect(end).toEqual({ status: 'failed', task: null, detail: '任务访问权限已失效' })
    expect(detail).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('作品作用域下二次拒绝：清理输出、复查作品并抛 403', async () => {
    vi.spyOn(taskApi, 'get').mockResolvedValue(task())
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([denied])))
    const cleared = vi.fn()
    const refresh = vi.fn()
    await expect(subscribeTask(task(), { onProjectAccessDenied: cleared }, undefined,
      { sleep: noSleep, projectFailure: { isCurrent: () => true, refresh } })).rejects.toMatchObject({ status: 403 })
    expect(cleared).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it.each([404, 403])('详情 %s 时不重订阅，按原错误处理', async (status) => {
    const detail = vi.spyOn(taskApi, 'get').mockRejectedValue(new ApiError(status, '任务不存在'))
    const fetchMock = vi.fn(async () => sseResponse([denied]))
    vi.stubGlobal('fetch', fetchMock)
    const sleep = vi.fn(async () => {})
    const cleared = vi.fn()
    const refresh = vi.fn()
    await expect(subscribeTask(task(), { onProjectAccessDenied: cleared }, undefined,
      { sleep, projectFailure: { isCurrent: () => true, refresh } })).rejects.toMatchObject({ status: 403 })
    expect(detail).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()
    expect(cleared).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('作者路径：普通 error 终态不查详情、不重订阅', async () => {
    const detail = vi.spyOn(taskApi, 'get')
    const fetchMock = vi.fn(async () => sseResponse([frame('error', { task: task({ status: 'failed' }), detail: '模型调用失败' })]))
    vi.stubGlobal('fetch', fetchMock)
    expect(await subscribeTask(task(), {}, undefined, { sleep: noSleep })).toMatchObject({ status: 'failed', detail: '模型调用失败' })
    expect(detail).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('等待重订阅期间中止：抛 AbortError，不再发起订阅', async () => {
    vi.spyOn(taskApi, 'get').mockResolvedValue(task())
    const fetchMock = vi.fn(async () => sseResponse([denied]))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const sleep = async () => { controller.abort(); throw new DOMException('aborted', 'AbortError') }
    const err = await subscribeTask(task(), {}, controller.signal, { sleep }).catch((e: unknown) => e)
    expect(isAbortError(err)).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

describe('task helpers', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reconnectDelay 指数退避并封顶', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => reconnectDelay(n))).toEqual([1000, 2000, 4000, 8000, 15000, 15000])
  })

  it('queueLabel', () => {
    expect(queueLabel({ status: 'queued', queue_position: 2 })).toBe('排队中，前面还有 2 个任务')
    expect(queueLabel({ status: 'queued', queue_position: 0 })).toBe('排队中，下一个执行')
    expect(queueLabel({ status: 'queued', queue_position: null })).toBe('排队中')
    expect(queueLabel({ status: 'running', queue_position: null })).toBe('')
  })

  it('taskLink：章节任务到编辑器，向导任务到向导页对应步骤', () => {
    expect(taskLink(task())).toBe('/projects/2/chapters')
    expect(taskLink(task({ chapter_id: null }))).toBeNull()
    expect(taskLink(task({ kind: 'sample.run' }))).toBeNull()
    expect(taskLink(task({ kind: 'wizard.characters', chapter_id: null }))).toBe('/projects/2/wizard?kind=characters')
    expect(taskLink(task({ project_id: null }))).toBeNull()
  })

  it('taskLink / 标签：拆书反推到项目概览；跳过接口路径', async () => {
    expect(taskLink(task({ kind: 'book.import', chapter_id: null }))).toBe('/projects/2/overview')
    expect(TASK_KIND_LABELS['book.import']).toBe('拆书反推')
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`)
      return new Response(JSON.stringify(task({ id: 7, kind: 'book.import', status: 'queued' })), { status: 202 })
    })
    const t = await taskApi.skipBookImport(task({ id: 7 }))
    expect(t.status).toBe('queued')
    expect(calls).toEqual(['POST /api/v1/book-imports/tasks/7/skip?task_key=00000000-0000-4000-8000-000000000001'])
  })

  it('taskLink：建索引到知识库页', () => {
    expect(taskLink(task({ kind: 'kb.index', chapter_id: null }))).toBe('/projects/2/knowledge')
  })

  it('taskLink：大纲续写 / 展开到大纲页', () => {
    expect(taskLink(task({ kind: 'outline.continue', chapter_id: null }))).toBe('/projects/2/outlines')
    expect(taskLink(task({ kind: 'outline.expand', chapter_id: null, outline_id: 5 }))).toBe('/projects/2/outlines')
    expect(TASK_KIND_LABELS['outline.expand']).toBe('AI 展开细纲')
  })

  it('taskLink：设定类任务到角色 / 组织页', () => {
    expect(taskLink(task({ kind: 'character.generate', chapter_id: null }))).toBe('/projects/2/characters')
    expect(taskLink(task({ kind: 'relations.parse', chapter_id: null }))).toBe('/projects/2/characters')
    expect(taskLink(task({ kind: 'organization.generate', chapter_id: null }))).toBe('/projects/2/organizations')
    expect(taskLink(task({ kind: 'relations.generate', chapter_id: null }))).toBe('/projects/2/relationships')
    expect(TASK_KIND_LABELS['relations.generate']).toBe('AI 生成关系')
  })

  it('taskLink / 标签：职业生成到职业页，职业体系向导到向导页对应步骤', () => {
    expect(taskLink(task({ kind: 'career.generate', chapter_id: null }))).toBe('/projects/2/careers')
    expect(taskLink(task({ kind: 'wizard.careers', chapter_id: null }))).toBe('/projects/2/wizard?kind=careers')
    expect(TASK_KIND_LABELS['career.generate']).toBe('AI 生成职业')
    expect(TASK_KIND_LABELS['wizard.careers']).toBe('职业体系向导')
    expect(wizardTaskKind('careers')).toBe('wizard.careers')
  })

  it('taskLink / 标签：章节实例无证明时只跳章节列表', () => {
    expect(taskLink(task({ kind: 'chapter.analyze' }))).toBe('/projects/2/chapters')
    expect(taskLink(task({ kind: 'chapter.revise' }))).toBe('/projects/2/chapters')
    expect(taskLink(task({ kind: 'chapter.analyze', chapter_id: null }))).toBeNull()
    expect(TASK_KIND_LABELS['chapter.analyze']).toBe('章节分析')
    expect(TASK_KIND_LABELS['chapter.revise']).toBe('按建议重写')
    expect(isChapterWriteKind('chapter.revise')).toBe(true)
    expect(isChapterWriteKind('chapter.polish')).toBe(true)
    expect(isChapterWriteKind('chapter.analyze')).toBe(false)
  })

  it('待审核：未结束但不活动，不能重试；批量生成跳到章节页', () => {
    expect(isActiveTask('paused')).toBe(false)
    expect(isOpenTask('paused')).toBe(true)
    expect(isOpenTask('running')).toBe(true)
    expect(isOpenTask('succeeded')).toBe(false)
    expect(canRetryTask('paused')).toBe(false)
    expect(TASK_STATUS.paused.label).toBe('待审核')
    expect(TASK_KIND_LABELS['chapter.batch']).toBe('批量生成')
    expect(taskLink(task({ kind: 'chapter.batch', chapter_id: null }))).toBe('/projects/2/chapters')
  })

  it('resume / finish 接口路径', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(task({ id: 4 })), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await taskApi.resume(task({ id: 4 }))
    await taskApi.finish(task({ id: 4 }))
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(calls.map((c) => [c[0], c[1].method])).toEqual([
      ['/api/v1/tasks/4/resume?task_key=00000000-0000-4000-8000-000000000001', 'POST'],
      ['/api/v1/tasks/4/finish?task_key=00000000-0000-4000-8000-000000000001', 'POST'],
    ])
  })

  it('taskLink / 标签：阅读器语音合成与有声书导出跳到阅读页并允许协作者订阅', () => {
    expect(TASK_KIND_LABELS['reader.tts_synthesize']).toBe('阅读器语音合成')
    expect(TASK_KIND_LABELS['reader.audiobook_export']).toBe('有声书导出')
    expect(taskLink(task({ kind: 'reader.tts_synthesize', chapter_id: 12 }))).toBe('/projects/2/read/12')
    expect(taskLink(task({ kind: 'reader.audiobook_export', chapter_id: null }))).toBe('/projects/2/read')
  })

  it('list / clearFinished 的查询参数', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await taskApi.list({ chapter_id: 3, active: true, limit: 5 })
    await taskApi.clearFinished(7)
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(calls[0][0]).toBe('/api/v1/tasks?chapter_id=3&active=true&limit=5')
    expect(calls[1][0]).toBe('/api/v1/tasks?finished=true&project_id=7')
    expect(calls[1][1].method).toBe('DELETE')
  })
})

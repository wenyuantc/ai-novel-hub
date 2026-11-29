import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TaskPanel, { type LookImageAction, type MediaTaskAction, type RunDramaTask, type TextTaskAction } from './TaskPanel'
import type { Access } from './PageScope'
import { dramaApi } from '../api'
import type { EpisodeModelBinding } from '../useEpisodeModelSettings'
import type { Task } from '../../../api/types'

const TASK_UUID_1 = '00000000-0000-4000-8000-000000000011'
const TASK_UUID_2 = '00000000-0000-4000-8000-000000000012'
const TASK_UUID_3 = '00000000-0000-4000-8000-000000000003'

const state = vi.hoisted(() => ({
  config: true,
  imageSource: 'own',
  running: false,
  text: '',
  follow: vi.fn(),
  cancel: vi.fn(),
  refresh: vi.fn(),
  subscribeTask: vi.fn(),
}))
vi.mock('../../../hooks/useAIModelSource', () => ({ useAIModelSource: () => state.imageSource }))
vi.mock('../../../hooks/useHasAIConfig', () => ({ useHasAIConfig: () => state.config }))
vi.mock('../../../api/tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/tasks')>()
  return {
    ...actual,
    subscribeTask: (...args: Parameters<typeof actual.subscribeTask>) => state.subscribeTask(...args),
  }
})
vi.mock('../../../hooks/useTaskStream', () => ({
  useTaskStream: () => ({
    task: { title: '改写剧本', progress: 42 },
    running: state.running,
    text: state.text,
    follow: state.follow,
    cancel: state.cancel,
    reset: () => {},
  }),
}))

function panel(edit = true, allowed = true, modelBinding?: EpisodeModelBinding) {
  let media: MediaTaskAction | undefined
  let run: RunDramaTask | undefined
  let image: LookImageAction | undefined
  let text: TextTaskAction | undefined
  const access = { canEdit: edit, canUseAI: allowed, canEditNow: () => edit, canUseAINow: () => allowed } as Access
  const html = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(TaskPanel, {
        sid: 4,
        modelBinding,
        eid: 7,
        access,
        refresh: state.refresh,
        children: (start, img, actions, txt) => {
          media = actions
          image = img
          run = start
          text = txt
          return start ? createElement('button', null, '改写') : null
        },
      }),
    ),
  )
  return { html, run, generate: image?.generate, image, media, text }
}

beforeEach(() => {
  vi.resetAllMocks()
  state.config = true
  state.imageSource = 'own'
  state.running = false
  state.text = ''
  state.subscribeTask.mockResolvedValue({ status: 'succeeded', task: null, result: {} })
})
afterEach(() => vi.restoreAllMocks())

describe('集工作台 AI 任务', () => {
  it('只读和无模型状态隐藏生成入口，缺模型时提供配置链接', () => {
    expect(panel(false, false).run).toBeUndefined()
    state.config = false
    const { html, run, text } = panel()
    expect(run).toBeUndefined()
    expect(text).toBeUndefined()
    expect(html).toContain('/settings/ai')
  })

  it('只有图片模型也可提交造型任务，明确把任务发给当前集并走独立图片订阅', async () => {
    state.config = false
    const task = { id: 21, task_key: TASK_UUID_1, kind: 'drama.image', status: 'queued' } as unknown as Task
    const start = vi.spyOn(dramaApi, 'task').mockResolvedValue(task)
    const { run, generate } = panel()
    expect(run).toBeUndefined()
    expect(generate).toBeDefined()
    await generate!(9)
    expect(start).toHaveBeenCalledWith(4, 7, 'drama.image', { targets: [{ type: 'look', id: 9 }] })
    expect(state.subscribeTask).toHaveBeenCalledWith(
      { id: 21, task_key: TASK_UUID_1 },
      expect.any(Object),
      expect.any(AbortSignal),
      expect.any(Object),
    )
    expect(state.follow).not.toHaveBeenCalled()
    state.imageSource = 'none'
    expect(panel().generate).toBeUndefined()
    expect(panel(false, false).generate).toBeUndefined()
  })

  it('不同素材单次生图可并发发起且与提示词任务互不阻塞，同一素材去重防连点', async () => {
    let finishFirst!: (value: { status: 'succeeded'; task: null; result: Record<string, unknown> }) => void
    let finishSecond!: (value: { status: 'succeeded'; task: null; result: Record<string, unknown> }) => void
    state.subscribeTask
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishSecond = resolve }))
    state.follow.mockResolvedValue({ status: 'succeeded', result: { applied: true } })

    const post = vi.spyOn(dramaApi, 'task')
      .mockResolvedValueOnce({ id: 31, task_key: TASK_UUID_1, kind: 'drama.image', status: 'queued' } as unknown as Task)
      .mockResolvedValueOnce({ id: 32, task_key: TASK_UUID_2, kind: 'drama.image', status: 'queued' } as unknown as Task)
      .mockResolvedValueOnce({ id: 33, task_key: TASK_UUID_3, kind: 'drama.prompts', status: 'queued' } as unknown as Task)

    const { image, run } = panel()
    const first = image!.generateTargets!([{ type: 'scene', id: 3 }])
    const duplicate = image!.generateTargets!([{ type: 'scene', id: 3 }])
    const second = image!.generateTargets!([{ type: 'prop', id: 4 }])
    const prompt = run!('drama.prompts', { targets: [{ type: 'prop', id: 4 }] })

    await duplicate
    await prompt
    expect(post).toHaveBeenCalledTimes(3)
    expect(post).toHaveBeenNthCalledWith(1, 4, 7, 'drama.image', { targets: [{ type: 'scene', id: 3 }] })
    expect(post).toHaveBeenNthCalledWith(2, 4, 7, 'drama.image', { targets: [{ type: 'prop', id: 4 }] })
    expect(post).toHaveBeenNthCalledWith(3, 4, 7, 'drama.prompts', { targets: [{ type: 'prop', id: 4 }] })

    finishFirst({ status: 'succeeded', task: null, result: {} })
    finishSecond({ status: 'succeeded', task: null, result: {} })
    await Promise.all([first, second])
    expect(state.subscribeTask).toHaveBeenCalledTimes(2)
  })

  it('剧集顶部文本选择用于全部文字任务，生图使用图片选择', async () => {
    const post = vi.spyOn(dramaApi, 'task').mockResolvedValue({ id: 3, task_key: TASK_UUID_3 } as Task)
    state.follow.mockResolvedValue({ status: 'succeeded', result: {} })
    const settings: EpisodeModelBinding = {
      ready: true,
      configFor: (type) => ({ text: 11, image: 22, video: 33 })[type],
    }
    const { run, generate, text } = panel(true, true, settings)
    for (const kind of ['drama.rewrite', 'drama.extract', 'drama.storyboard', 'drama.prompts'] as const) {
      await run!(kind)
      expect(post).toHaveBeenLastCalledWith(4, 7, kind, { ai_config_id: 11 })
    }
    await run!('drama.prompts', { targets: [{ type: 'shot', id: 9 }] })
    expect(post).toHaveBeenLastCalledWith(4, 7, 'drama.prompts', {
      targets: [{ type: 'shot', id: 9 }],
      ai_config_id: 11,
    })
    await text!.runBatchPrompts!([{ type: 'scene', id: 3 }, { type: 'prop', id: 4 }])
    expect(post).toHaveBeenLastCalledWith(4, 7, 'drama.prompts', {
      targets: [{ type: 'scene', id: 3 }, { type: 'prop', id: 4 }],
      ai_config_id: 11,
    })
    await generate!(9)
    expect(post).toHaveBeenLastCalledWith(4, 7, 'drama.image', { targets: [{ type: 'look', id: 9 }], ai_config_id: 22 })
  })

  it('清空选择保留默认；读取、保存开始和授权失效后不提交任务', async () => {
    const post = vi.spyOn(dramaApi, 'task').mockResolvedValue({ id: 3, task_key: TASK_UUID_3 } as Task)
    state.follow.mockResolvedValue({ status: 'succeeded', result: {} })
    expect(panel(true, true, { ready: false, configFor: () => undefined }).run).toBeUndefined()
    await panel(true, true, { ready: true, configFor: () => undefined }).run!('drama.rewrite')
    expect(post).not.toHaveBeenCalled()
    await panel(true, true, { ready: true, configFor: () => null }).run!('drama.rewrite')
    expect(JSON.parse(JSON.stringify(post.mock.calls[0][3]))).toEqual({})
  })

  it('订阅创建返回的任务身份；订阅完成后重读已保存的业务数据', async () => {
    const task = { id: 15, task_key: TASK_UUID_1 } as Task
    const start = vi.spyOn(dramaApi, 'task').mockResolvedValue(task)
    state.follow.mockResolvedValue({ status: 'succeeded', result: { applied: true } })
    await panel().run!('drama.rewrite')
    expect(start).toHaveBeenCalledWith(4, 7, 'drama.rewrite', {})
    expect(state.follow).toHaveBeenCalledWith(task)
    expect(state.refresh).toHaveBeenCalledOnce()
  })

  it('展示实时剧本与取消入口，取消终态不刷新作品内容', async () => {
    state.running = true
    state.text = '## S1 | 渡口'
    const { html, run } = panel()
    expect(html).toContain('## S1 | 渡口')
    expect(html).toContain('取消任务')
    vi.spyOn(dramaApi, 'task').mockResolvedValue({ id: 1, task_key: TASK_UUID_1 } as Task)
    state.follow.mockResolvedValue({ status: 'cancelled' })
    await run!('drama.rewrite')
    expect(state.refresh).not.toHaveBeenCalled()
  })
})

it('视频使用视频模型实例，合成无需AI模型且不订阅AI输出流', async () => {
  const post = vi.spyOn(dramaApi, 'task').mockResolvedValue({ id: 3, task_key: TASK_UUID_3, status: 'succeeded' } as Task)
  state.follow.mockResolvedValue({ status: 'succeeded', result: {} })
  const settings: EpisodeModelBinding = {
    ready: true,
    configFor: (type) => ({ text: 11, image: 22, video: 33 })[type],
    instanceFor: (type) => type + '-instance',
  }
  await panel(true, true, settings).media?.generate?.([5, 4])
  expect(post).toHaveBeenLastCalledWith(4, 7, 'drama.video', {
    shot_ids: [5, 4],
    ai_config_id: 33,
    expected_config_instance_key: 'video-instance',
  })
  state.follow.mockClear()
  state.config = false
  state.imageSource = 'none'
  const local = panel(true, false)
  expect(local.media?.generate).toBeUndefined()
  await local.media?.merge?.([4, 5])
  expect(post).toHaveBeenLastCalledWith(4, 7, 'drama.merge', { shot_ids: [4, 5] })
  expect(state.follow).not.toHaveBeenCalled()
})

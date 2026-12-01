import { Alert, Button, Input } from 'antd'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../api/client'
import { dramaApi, type Episode } from '../api'
import EpisodeText from './EpisodeText'
import type { Access } from './PageScope'

vi.mock('../settings', async (original) => {
  const actual = await original<typeof import('../settings')>()
  return { ...actual, useDramaSettings: () => ({ ...actual.DEFAULT_DRAMA_SETTINGS, max_episode_source_chars: 1000 }) }
})

// 仅驱动失焦、409 和用户选择，不依赖浏览器的 Ant Design 输入法行为。
const state = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0 }))
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>()
  return {
    ...actual,
    useState: <T>(initial: T) => {
      const index = state.cursor++
      if (!(index in state.slots)) state.slots[index] = initial
      return [
        state.slots[index] as T,
        (value: T) => {
          state.slots[index] = value
        },
      ]
    },
    useRef: <T>(initial: T) => {
      const index = state.cursor++
      return (state.slots[index] ??= { current: initial })
    },
  }
})
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<Record<string, unknown>>(node)) return []
  return [node, ...elements(node.props.children as ReactNode), ...elements(node.props.description as ReactNode)]
}
afterEach(() => {
  vi.restoreAllMocks()
  state.slots = []
})
describe('剧本文本保存冲突', () => {
  it('保留本地草稿和编辑时修订号，明确覆盖时再用最新修订号保存', async () => {
    const episode: Episode = {
      id: 2,
      series_id: 1,
      number: 1,
      title: '试播',
      source_text: '雨夜',
      script: '旧剧本',
      script_skipped: false,
      revision: 4,
      sources: [],
    }
    const access = { canEdit: true, canEditNow: () => true } as Access
    const props = { episode, field: 'script' as const, label: '剧本', access, updated: vi.fn(), onDirty: vi.fn() }
    const page = () => {
      state.cursor = 0
      const nodes = elements(EpisodeText(props))
      const input = nodes.find((n) => n.type === Input.TextArea)!
      return { nodes, input: input.props }
    }
    const patch = vi.spyOn(dramaApi, 'updateEpisode').mockRejectedValueOnce(new ApiError(409, '修订号过期'))
    const local = '工作台本地修改'
    const change = page().input.onChange as (e: { target: { value: string } }) => void
    change({ target: { value: local } })
    const blur = page().input.onBlur as () => void
    blur()
    await vi.waitFor(() => expect(page().nodes.some((n) => n.type === Alert)).toBe(true))
    expect(page().input.value).toBe(local)
    expect(patch).toHaveBeenCalledWith(2, { script: local, revision: 4 })
    expect(props.updated).not.toHaveBeenCalled()
    vi.spyOn(dramaApi, 'episode').mockResolvedValue({ ...episode, revision: 7, script: '另一位编辑刚保存的内容' })
    patch.mockResolvedValue({ ...episode, revision: 8, script: local })
    const confirm = page().nodes.find((n) => n.type === Button && n.props.children === '覆盖保存')!.props
      .onClick as () => void
    confirm()
    await vi.waitFor(() => expect(props.updated).toHaveBeenCalledOnce())
    expect(patch).toHaveBeenLastCalledWith(2, { script: local, revision: 7 })
  })

  it('调小原文字数后保留超限全文，允许缩减，拒绝继续增加', async () => {
    const episode = { id: 2, revision: 4, source_text: '原'.repeat(1200) } as Episode
    const props = { episode, field: 'source_text' as const, label: '原文', access: { canEdit: true, canEditNow: () => true } as Access, updated: vi.fn(), onDirty: vi.fn() }
    const input = () => {
      state.cursor = 0
      return elements(EpisodeText(props)).find((node) => node.type === Input.TextArea)!.props
    }
    expect(input().maxLength).toBe(1200)
    expect(input().value).toHaveLength(1200)
    const patch = vi.spyOn(dramaApi, 'updateEpisode').mockResolvedValue({ ...episode, source_text: '缩'.repeat(1100) })
    const change = input().onChange as (event: { target: { value: string } }) => void
    change({ target: { value: '缩'.repeat(1100) } })
    ;(input().onBlur as () => void)()
    await vi.waitFor(() => expect(props.updated).toHaveBeenCalledOnce())
    expect(patch).toHaveBeenCalledWith(2, { source_text: '缩'.repeat(1100), revision: 4 })
    patch.mockClear()
    change({ target: { value: '长'.repeat(1300) } })
    ;(input().onBlur as () => void)()
    expect(patch).not.toHaveBeenCalled()
  })
})

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxPage } from '../../api/notifications'

const state = vi.hoisted(() => ({
  count: { count: 0 } as { count: number } | null,
  countStale: false,
  list: { items: [], next_before: null } as InboxPage | null,
  listLoading: false,
  listBusy: false,
  listStale: false,
  listNotice: null as string | null,
  mutate: vi.fn(async (action: (signal: AbortSignal) => Promise<unknown>, success: string) => {
    void success
    await action(new AbortController().signal)
    return true
  }),
  readAll: vi.fn(async (signal: AbortSignal) => {
    void signal
  }),
  buttons: [] as Array<{ label: string; disabled?: boolean; onClick?: () => void }>,
}))

vi.mock('antd', async (original) => {
  const actual = await original<typeof import('antd')>()
  return {
    ...actual,
    Drawer: ({ open, width, title, extra, children }: {
      open: boolean
      width?: string | number
      title?: ReactNode
      extra?: ReactNode
      children?: ReactNode
    }) => createElement(
      'section',
      { 'data-drawer-open': String(open), 'data-drawer-width': String(width ?? '') },
      createElement('header', { 'data-drawer-title': true }, title),
      createElement('div', { 'data-drawer-extra': true }, extra),
      children,
    ),
    Button: (props: import('antd').ButtonProps) => {
      const label = typeof props.children === 'string' ? props.children : ''
      state.buttons.push({ label, disabled: props.disabled, onClick: props.onClick as (() => void) | undefined })
      return createElement(actual.Button, props)
    },
  }
})

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))

vi.mock('../../api/notifications', async (original) => {
  const actual = await original<typeof import('../../api/notifications')>()
  return {
    ...actual,
    notificationsForActor: () => ({
      list: vi.fn(),
      unread: vi.fn(),
      read: vi.fn(),
      readAll: (signal: AbortSignal) => state.readAll(signal),
      open: vi.fn(),
      preferences: vi.fn(),
      setPreference: vi.fn(),
    }),
  }
})

vi.mock('../collaboration/useCollaborationFacts', () => ({
  useCollaborationFacts: (resourceKey: string) => {
    if (resourceKey.startsWith('notification-count')) {
      return {
        data: state.count,
        loading: false,
        busy: false,
        stale: state.countStale,
        accessEpoch: 0,
        error: null,
        notice: null,
        identityKey: resourceKey,
        refresh: vi.fn(),
        mutate: vi.fn(),
        isCurrent: () => true,
      }
    }
    return {
      data: state.list,
      loading: state.listLoading,
      busy: state.listBusy,
      stale: state.listStale,
      accessEpoch: 0,
      error: null,
      notice: state.listNotice,
      identityKey: resourceKey,
      refresh: vi.fn(),
      mutate: state.mutate,
      isCurrent: () => true,
    }
  },
}))

const { default: NotificationInbox, NotificationInboxTitle } = await import('./NotificationInbox')

const readItem = { id: 'id-read', kind: 'task' as const, title: '后台任务已完成', created_at: '2026-12-02T06:00:00Z', read_at: '2026-12-02T06:01:00Z' }
const unreadItem = { id: 'id-unread', kind: 'task' as const, title: '后台任务失败', created_at: '2026-12-02T06:15:00Z', read_at: null }

const renderInbox = (initialView: 'list' | 'settings' | null = 'list') =>
  renderToStaticMarkup(createElement(NotificationInbox, { actorId: 7, createdAt: '2026-11-25T10:00:00Z', initialView }))

beforeEach(() => {
  state.count = { count: 0 }
  state.countStale = false
  state.list = { items: [], next_before: null }
  state.listLoading = false
  state.listBusy = false
  state.listStale = false
  state.listNotice = null
  state.mutate.mockClear()
  state.readAll.mockClear()
  state.buttons = []
})

describe('NotificationInbox 全部标记已读按钮', () => {
  it('列表视图在标题「站内通知」旁展示按钮，偏好视图不展示', () => {
    state.count = { count: 1 }
    state.list = { items: [unreadItem], next_before: null }
    const listHtml = renderInbox('list')
    expect(listHtml).toContain('data-drawer-width="min(440px, 100vw)"')
    expect(listHtml).toContain('notification-drawer-title')
    expect(listHtml).toContain('站内通知')
    expect(listHtml).toContain('全部标记已读')
    expect(listHtml).toContain('通知偏好')
    expect(state.buttons.find(btn => btn.label === '全部标记已读')?.disabled).toBe(false)

    state.buttons = []
    const settingsHtml = renderInbox('settings')
    expect(settingsHtml).toContain('通知偏好')
    expect(settingsHtml).toContain('返回收件箱')
    expect(settingsHtml).not.toContain('全部标记已读')
  })

  it('无未读、加载中、忙碌或待刷新时置灰禁用；未读在下一页或计数失败本页有未读时保持可用', () => {
    state.count = { count: 0 }
    state.list = { items: [readItem], next_before: null }
    renderInbox('list')
    expect(state.buttons.find(btn => btn.label === '全部标记已读')?.disabled).toBe(true)

    state.buttons = []
    state.count = { count: 3 }
    state.list = { items: [readItem], next_before: 'cursor-1' }
    renderInbox('list')
    expect(state.buttons.find(btn => btn.label === '全部标记已读')?.disabled).toBe(false)

    state.buttons = []
    state.countStale = true
    state.list = { items: [unreadItem], next_before: null }
    renderInbox('list')
    expect(state.buttons.find(btn => btn.label === '全部标记已读')?.disabled).toBe(false)

    state.buttons = []
    state.countStale = false
    state.count = { count: 1 }
    state.listBusy = true
    renderInbox('list')
    expect(state.buttons.find(btn => btn.label === '全部标记已读')?.disabled).toBe(true)
  })

  it('点击全部标记已读直接触发 api.readAll 并传递成功反馈与取消信号', async () => {
    state.count = { count: 2 }
    state.list = { items: [unreadItem], next_before: null }
    renderInbox('list')
    const markAllButton = state.buttons.find(btn => btn.label === '全部标记已读')
    expect(markAllButton?.disabled).toBe(false)
    await markAllButton?.onClick?.()
    expect(state.mutate).toHaveBeenCalledWith(expect.any(Function), '已全部标为已读')
    expect(state.readAll).toHaveBeenCalledWith(expect.any(AbortSignal))
  })

  it('账号变更冻结时不展示全部标记已读按钮', () => {
    const html = renderToStaticMarkup(createElement(NotificationInboxTitle, {
      view: 'list',
      actorChanged: true,
      markingAll: false,
      markAllDisabled: true,
      onMarkAll: vi.fn(),
    }))
    expect(html).toContain('站内通知')
    expect(html).not.toContain('全部标记已读')
  })
})

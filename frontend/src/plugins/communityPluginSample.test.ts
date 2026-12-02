import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommunityHostWriteIn } from '../api/types'
import { createCommunityHostBridge, type CommunityHostContext, type CommunityHostTheme } from './communityHostSdk'

interface SampleSdk {
  ready: Promise<CommunityHostContext>
  rpc<T = unknown>(method: string, params?: unknown): Promise<T>
  onTheme(listener: (theme: CommunityHostTheme) => void): () => void
  dispose(): void
  readonly context: CommunityHostContext | null
}

const source = readFileSync(new URL('../../../docs/examples/community-plugin-sample/ainovel-sdk.js', import.meta.url), 'utf8')
const cleanups: (() => void)[] = []
const fetcher = vi.fn<typeof fetch>()
const context: CommunityHostContext = {
  protocolVersion: 1, pluginId: 'community_sample', version: '1.0.0', scope: 'project', projectId: 42,
  pagePath: 'community_sample/project',
  permissions: ['project:read', 'chapters:read', 'chapters:write', 'kv:read', 'kv:write', 'ai:invoke', 'settings:read'],
  capabilities: { can_read: true, can_edit_content: true, can_use_ai: true },
  theme: { mode: 'light', token: { colorText: '宿主文字色', borderRadius: 8 } },
}

function json(value: unknown) { return new Response(JSON.stringify(value), { status: 200 }) }

function harness(autoInit = true) {
  const listeners = new Map<string, (event: unknown) => void>()
  const parent = { postMessage: vi.fn((data: unknown) => {
    // 模拟浏览器 window.postMessage 的结构化克隆，不能把 VM 的跨 realm 原型直接交给宿主。
    if (autoInit) bridge.handleWindowMessage({ source: iframeWindow, data: structuredClone(data), origin: 'null' })
  }) }
  const frame = {
    parent, aiNovel: undefined as SampleSdk | undefined,
    addEventListener: vi.fn((name: string, callback: (event: unknown) => void) => { listeners.set(name, callback) }),
    removeEventListener: vi.fn((name: string) => { listeners.delete(name) }),
  }
  const iframeWindow = { postMessage: vi.fn((data: unknown, _options?: string | WindowPostMessageOptions, ports: Transferable[] = []) => {
    listeners.get('message')?.({ source: parent, data, ports })
  }) }
  const confirmWrite = vi.fn<(request: CommunityHostWriteIn) => Promise<boolean>>().mockResolvedValue(true)
  const bridge = createCommunityHostBridge({
    iframeWindow, context, confirmWrite, onPluginDisabled: vi.fn(),
    messageTarget: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
  })
  runInNewContext(source, { window: frame, setTimeout, clearTimeout, structuredClone })
  const sdk = frame.aiNovel
  if (!sdk) throw new Error('真实示例没有安装客户端 SDK')
  void sdk.ready.catch(() => {})
  cleanups.push(() => { sdk.dispose(); bridge.dispose() })
  return { sdk, bridge, parent, iframeWindow, confirmWrite, listeners }
}

beforeEach(() => {
  fetcher.mockReset().mockResolvedValue(json({ text: '调用成功' }))
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('真实社区示例 SDK 与生产 Host Bridge 的协议', () => {
  it('ready/init 与真实专属端口的 context.get 一致', async () => {
    const { sdk, parent, iframeWindow } = harness()
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'ainovel:ready' }, '*')
    expect(iframeWindow.postMessage).toHaveBeenCalledWith(
      { type: 'ainovel:init', context }, '*', [expect.any(MessagePort)],
    )
    expect(await sdk.ready).toEqual(context)
    expect(await sdk.rpc('context.get')).toEqual(context)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('只接受父窗口 init，忽略其他窗口和 window 上伪造的响应', async () => {
    const { sdk, bridge, listeners, iframeWindow } = harness(false)
    listeners.get('message')?.({ source: {}, data: { type: 'ainovel:init', context }, ports: [] })
    expect(sdk.context).toBeNull()
    listeners.get('message')?.({ source: {}, data: { type: 'ainovel:rpc_result', id: 1, ok: true, result: '伪造' } })
    expect(sdk.context).toBeNull()
    bridge.handleWindowMessage({ source: iframeWindow, data: { type: 'ainovel:ready' } })
    expect(await sdk.ready).toEqual(context)
    expect(await sdk.rpc('context.get')).toEqual(context)
  })

  it('初始与实时主题使用同一 token 结构，退订后不再通知', async () => {
    const { sdk, bridge } = harness()
    await sdk.ready
    const listener = vi.fn()
    const stop = sdk.onTheme(listener)
    expect(listener).toHaveBeenCalledWith(context.theme)
    const dark: CommunityHostTheme = { mode: 'dark', token: { colorText: '深色主题文本', fontSize: 16 } }
    bridge.pushTheme(dark)
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith(dark))
    expect(sdk.context?.theme).toEqual(dark)
    stop()
    bridge.pushTheme(context.theme)
    await vi.waitFor(() => expect(sdk.context?.theme).toEqual(context.theme))
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['host.read', { action: 'project.get' }, '/api/v1/community-plugins/community_sample/host/read'],
    ['host.read', { action: 'chapters.get', params: { chapter_id: 9 } }, '/api/v1/community-plugins/community_sample/host/read'],
    ['kv.set', { key: 'sample.note', value: { text: '便笺' } }, '/api/v1/community-plugins/community_sample/kv/sample.note?scope=project&project_id=42'],
    ['kv.get', { scope: 'user', key: 'sample.note' }, '/api/v1/community-plugins/community_sample/kv/sample.note?scope=user'],
    ['settings.get', {}, '/api/v1/plugins/community_sample/settings'],
    ['ai.complete', { messages: [{ role: 'user', content: '给出建议' }], max_tokens: 512 }, '/api/v1/community-plugins/community_sample/host/ai/complete'],
  ])('%s 从真实客户端经生产宿主转换为对应 API', async (method, params, path) => {
    const { sdk } = harness()
    expect(await sdk.rpc(String(method), params)).toEqual({ text: '调用成功' })
    expect(fetcher).toHaveBeenCalledWith(path, expect.objectContaining({ credentials: 'include' }))
  })

  it('章节更新必须等待宿主确认，并保留 CAS 字段', async () => {
    const { sdk, confirmWrite } = harness()
    let confirm: (value: boolean) => void = () => {}
    confirmWrite.mockReturnValueOnce(new Promise((resolve) => { confirm = resolve }))
    const params = { chapter_id: 9, content: '修改的正文', expected_content_revision: 3 }
    const result = sdk.rpc('host.write', { action: 'chapters.update', params })
    await vi.waitFor(() => expect(confirmWrite).toHaveBeenCalledWith({ action: 'chapters.update', project_id: 42, params }))
    expect(fetcher).not.toHaveBeenCalled()
    confirm(true)
    await result
    expect(fetcher).toHaveBeenCalledWith('/api/v1/community-plugins/community_sample/host/write', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'chapters.update', project_id: 42, params }),
    }))
  })

  it('拒绝确认与未知方法将 code/message 传播给插件，且不发 HTTP', async () => {
    const { sdk, confirmWrite } = harness()
    confirmWrite.mockResolvedValueOnce(false)
    await expect(sdk.rpc('host.write', { action: 'chapters.update', params: { chapter_id: 9 } })).rejects.toMatchObject({
      code: 'user_rejected', message: '用户拒绝了写入操作',
    })
    await expect(sdk.rpc('unknown')).rejects.toMatchObject({ code: 'method_not_found' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('离页时客户端清理端口并拒绝在途请求', async () => {
    const { sdk, listeners } = harness()
    fetcher.mockReturnValueOnce(new Promise(() => {}))
    const result = sdk.rpc('settings.get')
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const rejected = expect(result).rejects.toMatchObject({ code: 'client_disposed' })
    listeners.get('pagehide')?.({})
    await rejected
    expect(listeners.has('pagehide')).toBe(false)
    await expect(sdk.rpc('context.get')).rejects.toMatchObject({ code: 'client_disposed' })
  })
})

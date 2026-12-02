import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateRequestGeneration, setPluginDisabledHandler, setUnauthorizedHandler } from '../api/client'
import type { CommunityHostWriteIn } from '../api/types'
import {
  COMMUNITY_READ_PERMISSIONS, COMMUNITY_WRITE_PERMISSIONS, createCommunityHostBridge,
  type CommunityHostContext, type CommunityHostTheme, type CommunityMessageTarget,
} from './communityHostSdk'

const theme: CommunityHostTheme = { mode: 'light', token: { colorText: '宿主文本色', borderRadius: 8 } }
const permissions = [
  'settings:read', 'kv:read', 'kv:write', 'ai:invoke',
  ...Object.values(COMMUNITY_READ_PERMISSIONS), ...Object.values(COMMUNITY_WRITE_PERMISSIONS),
]
const fetcher = vi.fn<typeof fetch>()
const cleanups: (() => void)[] = []
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status }) }
function turn() { return new Promise<void>((resolve) => setTimeout(resolve, 20)) }
function deferred<T>() {
  let complete: (value: T) => void = () => { throw new Error('尚未初始化') }
  const promise = new Promise<T>((resolve) => { complete = resolve })
  return { promise, complete }
}

function harness(overrides: Partial<CommunityHostContext> = {}, ready = true) {
  const context: CommunityHostContext = {
    protocolVersion: 1, pluginId: 'sample', version: '1.0.0', scope: 'project', projectId: 42,
    pagePath: 'sample/editor', permissions, theme,
    capabilities: { can_read: true, can_edit_content: true, can_use_ai: true },
    ...overrides,
  }
  const iframeWindow = { postMessage: vi.fn() }
  const confirmWrite = vi.fn<(request: CommunityHostWriteIn) => Promise<boolean>>().mockResolvedValue(true)
  const onPluginDisabled = vi.fn()
  const getAIConfigId = vi.fn<() => number | null | undefined>(() => 17)
  let listener: ((event: MessageEvent<unknown>) => void) | null = null
  const target: CommunityMessageTarget = {
    addEventListener: vi.fn((_type, handler) => { listener = handler }),
    removeEventListener: vi.fn((_type, handler) => { if (listener === handler) listener = null }),
  }
  let channel: MessageChannel | null = null
  const createMessageChannel = vi.fn(() => {
    const created = new MessageChannel()
    channel = created
    return created
  })
  const bridge = createCommunityHostBridge({
    iframeWindow, context, confirmWrite, onPluginDisabled, getAIConfigId,
    messageTarget: target, createMessageChannel,
  })
  cleanups.push(bridge.dispose)
  function greet(source: unknown = iframeWindow, data: unknown = { type: 'ainovel:ready' }, origin = 'null') {
    bridge.handleWindowMessage({ source, data, origin })
  }
  if (ready) greet()
  let nextId = 0
  function getChannel(): MessageChannel {
    if (!channel) throw new Error('握手尚未建立消息通道')
    return channel
  }
  function once(): Promise<unknown> {
    const peer = getChannel().port2
    return new Promise((resolve) => {
      peer.addEventListener('message', (event: MessageEvent<unknown>) => resolve(event.data), { once: true })
      peer.start()
    })
  }
  function rpc(method: string, params?: unknown) {
    const reply = once()
    getChannel().port2.postMessage({ type: 'ainovel:rpc', id: ++nextId, method, params })
    return reply
  }
  return {
    context, iframeWindow, bridge, greet, rpc, once, getChannel, confirmWrite, onPluginDisabled,
    getAIConfigId, target, createMessageChannel, hasListener: () => listener !== null,
  }
}

beforeEach(() => {
  fetcher.mockReset().mockResolvedValue(json({ result: 'ok' }))
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  setPluginDisabledHandler(null)
  setUnauthorizedHandler(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('社区插件安全握手和私有端口', () => {
  it('忽略同源其他窗口、伪造窗口、错误类型和原始 window RPC', () => {
    const host = harness({}, false)
    host.greet({}, { type: 'ainovel:ready' }, 'https://host.example')
    host.greet(null)
    host.greet(host.iframeWindow, { type: 'other:ready' })
    host.greet(host.iframeWindow, { type: 'ainovel:rpc', id: 1, method: 'host.write' })
    host.greet(host.iframeWindow, null)
    expect(host.createMessageChannel).not.toHaveBeenCalled()
    expect(host.iframeWindow.postMessage).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(['null', 'https://sandbox.example'])('只按可信窗口校验，接受匿名或不同源 origin=%s', (origin) => {
    const host = harness({}, false)
    host.greet(host.iframeWindow, { type: 'ainovel:ready' }, origin)
    expect(host.iframeWindow.postMessage).toHaveBeenCalledWith(
      { type: 'ainovel:init', context: host.context }, '*', [host.getChannel().port2],
    )
    host.greet()
    expect(host.createMessageChannel).toHaveBeenCalledOnce()
  })

  it('context.get 通过真实 MessageChannel 返回初始化上下文且不发 HTTP', async () => {
    const host = harness()
    expect(await host.rpc('context.get')).toEqual({
      type: 'ainovel:rpc_result', id: 1, ok: true, result: host.context,
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('未知方法与错误参数返回协议错误', async () => {
    const host = harness()
    expect(await host.rpc('unknown')).toMatchObject({ ok: false, error: { code: 'method_not_found' } })
    expect(await host.rpc('context.get', [])).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('无效信封不会触发 HTTP', async () => {
    const host = harness()
    host.getChannel().port2.postMessage({ type: 'other', id: 1, method: 'kv.list' })
    host.getChannel().port2.postMessage({ type: 'ainovel:rpc', id: {}, method: 'kv.list' })
    await turn()
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('社区插件 HTTP 代理与权限预检', () => {
  it('settings.get 读取当前插件的公开设置', async () => {
    const host = harness()
    const settings = { plugin_id: 'sample', revision: 2, values: { target_words: 3000 } }
    fetcher.mockResolvedValueOnce(json(settings))
    expect(await host.rpc('settings.get')).toMatchObject({ ok: true, result: settings })
    expect(fetcher).toHaveBeenCalledWith('/api/v1/plugins/sample/settings', expect.objectContaining({
      credentials: 'include', method: 'GET', signal: expect.any(AbortSignal),
    }))
  })

  it.each([
    ['kv.list', {}, '/api/v1/community-plugins/sample/kv?scope=project&project_id=42', 'GET'],
    ['kv.get', { key: 'chapter:1' }, '/api/v1/community-plugins/sample/kv/chapter%3A1?scope=project&project_id=42', 'GET'],
    ['kv.set', { key: 'draft', value: null }, '/api/v1/community-plugins/sample/kv/draft?scope=project&project_id=42', 'PUT'],
    ['kv.delete', { key: 'draft' }, '/api/v1/community-plugins/sample/kv/draft?scope=project&project_id=42', 'DELETE'],
  ])('%s 默认使用当前作品作用域', async (method, params, path, verb) => {
    const host = harness()
    if (method === 'kv.delete') fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect(await host.rpc(String(method), params)).toMatchObject({ ok: true })
    expect(fetcher).toHaveBeenCalledWith(path, expect.objectContaining({ method: verb }))
    if (method === 'kv.set') expect(fetcher.mock.calls[0][1]?.body).toBe(JSON.stringify({ value: null }))
  })

  it('作品页可以显式切换用户作用域，HTTP 不携带 project_id', async () => {
    const host = harness()
    await host.rpc('kv.get', { key: 'preferences', scope: 'user' })
    expect(fetcher.mock.calls[0][0]).toBe('/api/v1/community-plugins/sample/kv/preferences?scope=user')
  })

  it('全局页面默认使用用户 KV 作用域', async () => {
    const host = harness({ scope: 'global', projectId: null, capabilities: null })
    await host.rpc('kv.list')
    expect(fetcher.mock.calls[0][0]).toBe('/api/v1/community-plugins/sample/kv?scope=user')
  })

  it.each(Object.keys(COMMUNITY_READ_PERMISSIONS))('host.read 支持白名单动作 %s', async (action) => {
    const host = harness()
    const params = action === 'chapters.get' ? { chapter_id: 9 } : {}
    expect(await host.rpc('host.read', { action, params })).toMatchObject({ ok: true })
    expect(fetcher).toHaveBeenCalledWith('/api/v1/community-plugins/sample/host/read', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action, project_id: 42, params }),
    }))
  })

  it.each([
    ['settings.get', {}], ['kv.list', {}], ['kv.get', { key: 'draft' }],
    ['kv.set', { key: 'draft', value: 1 }], ['kv.delete', { key: 'draft' }],
    ['host.read', { action: 'project.get' }], ['host.write', { action: 'chapters.create' }],
    ['ai.complete', { messages: [{ role: 'user', content: '写一段' }] }],
  ])('%s 未声明权限时不发 HTTP，也不弹写确认', async (method, params) => {
    const host = harness({ permissions: [] })
    expect(await host.rpc(String(method), params)).toMatchObject({ ok: false, error: { code: 'plugin_permission_denied' } })
    expect(fetcher).not.toHaveBeenCalled()
    expect(host.confirmWrite).not.toHaveBeenCalled()
  })

  it.each([
    ['host.read', { action: 'project.delete' }], ['host.write', { action: 'outlines.create' }],
    ['kv.get', { key: '../private' }], ['kv.set', { key: 'draft' }],
    ['kv.list', { scope: 'other' }], ['kv.set', { key: 'draft', value: new Map() }],
  ])('%s 拒绝动作或参数白名单之外的值', async (method, params) => {
    const host = harness()
    expect(await host.rpc(String(method), params)).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('项目边界强制锁定', () => {
  it.each([
    ['kv.list', { project_id: 999 }], ['kv.get', { key: 'draft', projectId: 999 }],
    ['kv.set', { key: 'draft', value: 'x', scope: 'user', project_id: 999 }],
    ['kv.delete', { key: 'draft', scope: 'project', project_id: 999 }],
    ['host.read', { action: 'chapters.list', project_id: 999 }],
    ['host.read', { action: 'chapters.get', params: { chapter_id: 9, projectId: 999 } }],
    ['host.write', { action: 'chapters.create', projectId: 999 }],
    ['host.write', { action: 'world.create', params: { project_id: 999 } }],
    ['ai.complete', { messages: [{ role: 'user', content: '写一段' }], project_id: 999 }],
  ])('%s 不允许顶层或领域参数指定其他作品', async (method, params) => {
    const host = harness()
    expect(await host.rpc(String(method), params)).toMatchObject({ ok: false, error: { code: 'plugin_permission_denied' } })
    expect(fetcher).not.toHaveBeenCalled()
    expect(host.confirmWrite).not.toHaveBeenCalled()
  })

  it.each([
    ['host.read', { action: 'project.get' }], ['host.write', { action: 'characters.create' }],
    ['kv.list', { scope: 'project', project_id: 42 }],
    ['ai.complete', { messages: [{ role: 'user', content: '写一段' }], project_id: 42 }],
  ])('全局页面不能通过 %s 指定作品', async (method, params) => {
    const host = harness({ scope: 'global', projectId: null, capabilities: null })
    expect(await host.rpc(String(method), params)).toMatchObject({ ok: false, error: { code: 'plugin_permission_denied' } })
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('写保护确认', () => {
  it.each(Object.keys(COMMUNITY_WRITE_PERMISSIONS))('host.write %s 只在确认通过后发送', async (action) => {
    const host = harness()
    const decision = deferred<boolean>()
    host.confirmWrite.mockReturnValueOnce(decision.promise)
    const params = { title: '第一章', content: '正文' }
    const response = host.rpc('host.write', { action, params })
    await vi.waitFor(() => expect(host.confirmWrite).toHaveBeenCalledOnce())
    expect(host.confirmWrite).toHaveBeenCalledWith({ action, project_id: 42, params })
    expect(fetcher).not.toHaveBeenCalled()
    decision.complete(true)
    expect(await response).toMatchObject({ ok: true })
    expect(fetcher).toHaveBeenCalledWith('/api/v1/community-plugins/sample/host/write', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action, project_id: 42, params }),
    }))
  })

  it('拒绝写操作返回准确错误，且绝不发 HTTP', async () => {
    const host = harness()
    host.confirmWrite.mockResolvedValueOnce(false)
    expect(await host.rpc('host.write', { action: 'chapters.update', params: { chapter_id: 9, content: '正文' } })).toMatchObject({
      ok: false, error: { code: 'user_rejected', message: '用户拒绝了写入操作' },
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('确认回调拿到独立快照，修改预览参数不能改变实际写入内容或作品', async () => {
    const host = harness()
    host.confirmWrite.mockImplementationOnce(async (preview) => {
      preview.project_id = 999
      if (preview.params) preview.params.content = '被篡改'
      return true
    })
    await host.rpc('host.write', { action: 'chapters.create', params: { content: '已审核正文' } })
    expect(fetcher.mock.calls[0][1]?.body).toBe(JSON.stringify({
      action: 'chapters.create', project_id: 42, params: { content: '已审核正文' },
    }))
  })

  it('同一个进行中的 RPC id 不会重复弹窗或写入', async () => {
    const host = harness()
    const decision = deferred<boolean>()
    host.confirmWrite.mockReturnValueOnce(decision.promise)
    const reply = host.once()
    const value = { type: 'ainovel:rpc', id: 'same', method: 'host.write', params: { action: 'chapters.create' } }
    host.getChannel().port2.postMessage(value)
    host.getChannel().port2.postMessage(value)
    await vi.waitFor(() => expect(host.confirmWrite).toHaveBeenCalledOnce())
    decision.complete(true)
    await reply
    expect(fetcher).toHaveBeenCalledOnce()
  })
})

describe('AI 文本代调用', () => {
  it('省略模型时使用宿主当前选项，并强制绑定当前作品', async () => {
    const host = harness()
    const completion = { text: '生成正文', usage: { input_tokens: 10, output_tokens: 20, cached_input_tokens: null } }
    fetcher.mockResolvedValueOnce(json(completion))
    const messages = [{ role: 'user', content: '写一段' }]
    expect(await host.rpc('ai.complete', { messages, temperature: 0.7, max_tokens: 500 })).toMatchObject({ ok: true, result: completion })
    expect(fetcher.mock.calls[0][0]).toBe('/api/v1/community-plugins/sample/host/ai/complete')
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
      messages, ai_config_id: 17, temperature: 0.7, max_tokens: 500, project_id: 42,
    })
  })

  it('显式模型优先于宿主默认，全局请求不携带作品 ID', async () => {
    const host = harness({ scope: 'global', projectId: null, capabilities: null })
    const messages = [{ role: 'system', content: '你是助手' }, { role: 'user', content: '你好' }]
    await host.rpc('ai.complete', { messages, ai_config_id: 25 })
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ messages, ai_config_id: 25 })
  })

  it('宿主未选择模型时保留后端默认解析语义', async () => {
    const host = harness()
    host.getAIConfigId.mockReturnValueOnce(undefined)
    await host.rpc('ai.complete', { messages: [{ role: 'user', content: '你好' }] })
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).not.toHaveProperty('ai_config_id')
  })

  it.each([
    { messages: [] }, { messages: [{ role: 'tool', content: '无效角色' }] },
    { messages: [{ role: 'user', content: 'x'.repeat(48_001) }] },
    { messages: [{ role: 'user', content: '你好' }], temperature: 3 },
    { messages: [{ role: 'user', content: '你好' }], max_tokens: 0 },
    { messages: [{ role: 'user', content: '你好' }], ai_config_id: -1 },
  ])('非法 AI 请求在宿主被拦截', async (params) => {
    const host = harness()
    expect(await host.rpc('ai.complete', params)).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('主题推送与生命周期隔离', () => {
  it('握手前主题进入 init，握手后通过端口推送并更新 context.get', async () => {
    const host = harness({}, false)
    const dark: CommunityHostTheme = { mode: 'dark', token: { colorText: '宿主深色文本色' } }
    host.bridge.pushTheme(dark)
    host.greet()
    expect(host.iframeWindow.postMessage).toHaveBeenCalledWith(
      { type: 'ainovel:init', context: { ...host.context, theme: dark } }, '*', [host.getChannel().port2],
    )
    const update = host.once()
    host.bridge.pushTheme(theme)
    expect(await update).toEqual({ type: 'ainovel:theme', theme })
    expect(await host.rpc('context.get')).toMatchObject({ ok: true, result: { theme } })
  })

  it('403 plugin_disabled 触发一次刷新回调，并中止请求、移除监听和关闭端口', async () => {
    const host = harness()
    const channel = host.getChannel()
    const firstClose = vi.spyOn(channel.port1, 'close')
    const secondClose = vi.spyOn(channel.port2, 'close')
    fetcher.mockResolvedValueOnce(json({ detail: '插件已停用', code: 'plugin_disabled' }, 403))
    channel.port2.postMessage({ type: 'ainovel:rpc', id: 1, method: 'settings.get' })
    await vi.waitFor(() => expect(host.onPluginDisabled).toHaveBeenCalledOnce())
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(host.hasListener()).toBe(false)
    expect(firstClose).toHaveBeenCalledOnce()
    expect(secondClose).toHaveBeenCalledOnce()
    host.greet()
    expect(host.createMessageChannel).toHaveBeenCalledOnce()
  })

  it('普通 403 返回后端错误且不触发插件停用回调', async () => {
    const host = harness()
    fetcher.mockResolvedValueOnce(json({ detail: '没有读取权限', code: 'permission_denied' }, 403))
    expect(await host.rpc('host.read', { action: 'project.get' })).toMatchObject({
      ok: false, error: { code: 'permission_denied', message: '没有读取权限' },
    })
    expect(host.onPluginDisabled).not.toHaveBeenCalled()
    expect(host.hasListener()).toBe(true)
  })

  it('端口无法反序列化消息时清理通道与监听', () => {
    const host = harness()
    const channel = host.getChannel()
    const close = vi.spyOn(channel.port1, 'close')
    channel.port1.dispatchEvent(new MessageEvent('messageerror'))
    expect(close).toHaveBeenCalledOnce()
    expect(host.hasListener()).toBe(false)
  })

  it('dispose 中止 HTTP，并丢弃迟到响应与后续主题', async () => {
    const host = harness()
    const response = deferred<Response>()
    fetcher.mockReturnValueOnce(response.promise)
    const port = host.getChannel().port1
    const send = vi.spyOn(port, 'postMessage')
    host.getChannel().port2.postMessage({ type: 'ainovel:rpc', id: 1, method: 'settings.get' })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    host.bridge.dispose()
    host.bridge.dispose()
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(host.hasListener()).toBe(false)
    response.complete(json({ values: { private: '旧账号' } }))
    host.bridge.pushTheme(theme)
    await turn()
    expect(send).not.toHaveBeenCalled()
    expect(host.onPluginDisabled).not.toHaveBeenCalled()
  })

  it('账号代次切换立即 dispose，等待中的写确认即使通过也不能发 HTTP', async () => {
    const host = harness()
    const decision = deferred<boolean>()
    host.confirmWrite.mockReturnValueOnce(decision.promise)
    const send = vi.spyOn(host.getChannel().port1, 'postMessage')
    host.getChannel().port2.postMessage({ type: 'ainovel:rpc', id: 1, method: 'host.write', params: { action: 'world.create' } })
    await vi.waitFor(() => expect(host.confirmWrite).toHaveBeenCalledOnce())
    invalidateRequestGeneration()
    expect(host.hasListener()).toBe(false)
    decision.complete(true)
    await turn()
    expect(fetcher).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('会话切换后迟到 plugin_disabled 不触发新账号的回调', async () => {
    const host = harness()
    const response = deferred<Response>()
    fetcher.mockReturnValueOnce(response.promise)
    host.getChannel().port2.postMessage({ type: 'ainovel:rpc', id: 1, method: 'kv.list' })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    invalidateRequestGeneration()
    response.complete(json({ detail: '插件已停用', code: 'plugin_disabled' }, 403))
    await turn()
    expect(host.onPluginDisabled).not.toHaveBeenCalled()
  })

  it.each([401, 403])('离页后迟到的 HTTP %s 错误体不触发全局会话或配置副作用', async (status) => {
    const host = harness()
    const unauthorized = vi.fn()
    const pluginDisabled = vi.fn()
    setUnauthorizedHandler(unauthorized)
    setPluginDisabledHandler(pluginDisabled)
    const body = deferred<string>()
    const response = json({}, status)
    const read = vi.spyOn(response, 'text').mockReturnValueOnce(body.promise)
    fetcher.mockResolvedValueOnce(response)
    const send = vi.spyOn(host.getChannel().port1, 'postMessage')
    host.getChannel().port2.postMessage({ type: 'ainovel:rpc', id: 1, method: 'kv.list' })
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    host.bridge.dispose()
    body.complete(JSON.stringify({ detail: '旧页面错误', code: 'plugin_disabled' }))
    await turn()
    expect(unauthorized).not.toHaveBeenCalled()
    expect(pluginDisabled).not.toHaveBeenCalled()
    expect(host.onPluginDisabled).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})

import { ApiError, currentRequestGeneration, request, watchRequestGeneration } from '../api/client'
import { communityPluginsApi } from '../api/communityPlugins'
import type {
  CommunityAICompleteIn, CommunityAIMessage, CommunityHostReadAction, CommunityHostReadIn,
  CommunityHostWriteAction, CommunityHostWriteIn, CommunityKvScope, CommunityProjectCapabilities,
} from '../api/types'

export interface CommunityHostTheme {
  mode: 'light' | 'dark'
  token: Record<string, string | number>
}

export interface CommunityHostContext {
  protocolVersion: 1
  pluginId: string
  version: string
  scope: 'global' | 'project'
  projectId: number | null
  pagePath: string
  permissions: string[]
  capabilities: CommunityProjectCapabilities | null
  theme: CommunityHostTheme
}

export interface CommunityRpcError { code: string; message: string }
export type CommunityRpcResult =
  | { type: 'ainovel:rpc_result'; id: string | number; ok: true; result: unknown }
  | { type: 'ainovel:rpc_result'; id: string | number; ok: false; error: CommunityRpcError }

export interface CommunityReadyEvent { source: unknown; data: unknown; origin?: string }
export interface CommunityMessageTarget {
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void
}

export interface CommunityHostBridgeOptions {
  iframeWindow: Pick<Window, 'postMessage'>
  context: CommunityHostContext
  confirmWrite: (request: CommunityHostWriteIn) => Promise<boolean>
  getAIConfigId?: () => number | null | undefined
  onPluginDisabled: () => void
  /** 测试时注入消息源与通道，默认使用浏览器 window / MessageChannel。 */
  messageTarget?: CommunityMessageTarget
  createMessageChannel?: () => MessageChannel
}

export interface CommunityHostBridge {
  handleWindowMessage(event: CommunityReadyEvent): void
  pushTheme(theme: CommunityHostTheme): void
  dispose(): void
}

export const COMMUNITY_READ_PERMISSIONS = {
  'project.get': 'project:read',
  'chapters.list': 'chapters:read',
  'chapters.get': 'chapters:read',
  'characters.list': 'characters:read',
  'world.list': 'world:read',
  'outlines.list': 'outlines:read',
  'organizations.list': 'organizations:read',
  'relationships.list': 'relationships:read',
} as const satisfies Record<CommunityHostReadAction, string>

export const COMMUNITY_WRITE_PERMISSIONS = {
  'chapters.create': 'chapters:write',
  'chapters.update': 'chapters:write',
  'characters.create': 'characters:write',
  'characters.update': 'characters:write',
  'world.create': 'world:write',
  'world.update': 'world:write',
} as const satisfies Record<CommunityHostWriteAction, string>

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function fail(code: string, message: string): never { throw new RpcFailure({ code, message }) }
class RpcFailure extends Error {
  constructor(readonly error: CommunityRpcError) { super(error.message) }
}

/** MessageChannel 也可传递 Map、循环结构等；HTTP 参数只接收纯 JSON。 */
function isJson(value: unknown, parents = new Set<object>(), depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (depth > 64 || typeof value !== 'object' || value === null || parents.has(value)) return false
  if (!Array.isArray(value) && !isRecord(value)) return false
  parents.add(value)
  const valid = Object.values(value).every((entry) => isJson(entry, parents, depth + 1))
  parents.delete(value)
  return valid
}

function paramsRecord(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isRecord(value) || !isJson(value)) fail('invalid_params', '请求参数必须为 JSON 对象')
  return value
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
}

function rpcError(error: unknown): CommunityRpcError {
  if (error instanceof RpcFailure) return error.error
  if (error instanceof ApiError) {
    return { code: typeof error.body?.code === 'string' ? error.body.code : 'host_request_failed', message: error.detail }
  }
  return { code: 'host_request_failed', message: '宿主请求失败，请稍后重试' }
}

/** 固定作品边界，既检查 RPC 顶层，也检查领域 params，且从不采用插件提供的作品 ID。 */
export function lockCommunityProjectId(context: CommunityHostContext, ...values: Record<string, unknown>[]): number {
  if (context.scope !== 'project' || !isId(context.projectId)) {
    fail('plugin_permission_denied', '该操作只能在当前作品页面中使用')
  }
  for (const value of values) {
    for (const key of ['project_id', 'projectId']) {
      if (value[key] !== undefined && value[key] !== null && value[key] !== context.projectId) {
        fail('plugin_permission_denied', '插件只能访问当前作品')
      }
    }
  }
  return context.projectId
}

export function resolveCommunityKvScope(context: CommunityHostContext, params: Record<string, unknown>): CommunityKvScope {
  const scope = params.scope ?? (context.scope === 'project' ? 'project' : 'user')
  if (scope !== 'project' && scope !== 'user') fail('invalid_params', 'KV 作用域必须为 project 或 user')
  if (scope === 'project') return { scope, project_id: lockCommunityProjectId(context, params) }
  // 用户级 KV 绑定登录账号，不允许借其携带其他作品 ID。
  if (params.project_id != null || params.projectId != null) lockCommunityProjectId(context, params)
  return { scope }
}

function parseAiRequest(context: CommunityHostContext, params: Record<string, unknown>, defaultId: number | null | undefined): CommunityAICompleteIn {
  if (!Array.isArray(params.messages) || params.messages.length < 1 || params.messages.length > 20) {
    fail('invalid_params', 'AI 消息数量必须为 1 至 20 条')
  }
  let characters = 0
  const messages: CommunityAIMessage[] = params.messages.map((message: unknown) => {
    if (!isRecord(message) || !['system', 'user', 'assistant'].includes(String(message.role)) || typeof message.content !== 'string') {
      fail('invalid_params', 'AI 消息必须包含合法角色和文本内容')
    }
    characters += Array.from(message.content).length
    const role = message.role
    if (role !== 'system' && role !== 'user' && role !== 'assistant') fail('invalid_params', 'AI 消息角色无效')
    return { role, content: message.content }
  })
  if (characters > 48_000) fail('invalid_params', 'AI 消息总字符数不能超过 48000')
  const body: CommunityAICompleteIn = { messages }
  const id = params.ai_config_id === undefined ? defaultId : params.ai_config_id
  if (id !== undefined && id !== null && !isId(id)) fail('invalid_params', 'AI 模型配置 ID 无效')
  if (id !== undefined) body.ai_config_id = id
  if (params.temperature !== undefined) {
    const temperature = params.temperature
    if (temperature !== null && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
      fail('invalid_params', 'temperature 必须在 0 至 2 之间')
    }
    body.temperature = temperature
  }
  if (params.max_tokens !== undefined) {
    const maxTokens = params.max_tokens
    if (maxTokens !== null && (!isId(maxTokens) || maxTokens > 8192)) fail('invalid_params', 'max_tokens 必须为 1 至 8192 的整数')
    body.max_tokens = maxTokens
  }
  if (context.scope === 'project') body.project_id = lockCommunityProjectId(context, params)
  else if (params.project_id != null || params.projectId != null) fail('plugin_permission_denied', '全局页面不能指定作品')
  return body
}

/** 沙箱只能通过其专属端口调用宿主；会话失效立即断开并取消所有在途 HTTP。 */
export function createCommunityHostBridge(options: CommunityHostBridgeOptions): CommunityHostBridge {
  const context = structuredClone(options.context)
  const permissions = new Set(context.permissions)
  const generation = currentRequestGeneration()
  const controller = new AbortController()
  const target: CommunityMessageTarget | undefined = options.messageTarget ?? (typeof window === 'undefined' ? undefined : window)
  let channel: MessageChannel | null = null
  let disposed = false
  const activeIds = new Set<string | number>()
  const current = () => !disposed && currentRequestGeneration() === generation

  function dispose() {
    if (disposed) return
    disposed = true
    controller.abort()
    target?.removeEventListener('message', handleWindowMessage)
    generationWatch.dispose()
    if (channel) {
      channel.port1.onmessage = null
      channel.port1.onmessageerror = null
      channel.port1.close()
      channel.port2.close()
      channel = null
    }
    activeIds.clear()
  }
  const generationWatch = watchRequestGeneration(dispose)

  function permission(required: string) {
    if (!permissions.has(required)) fail('plugin_permission_denied', `插件未声明 ${required} 权限`)
  }

  async function dispatch(method: string, value: unknown): Promise<unknown> {
    const params = paramsRecord(value)
    switch (method) {
      case 'context.get': return structuredClone(context)
      case 'settings.get':
        permission('settings:read')
        return request<unknown>(`/plugins/${encodeURIComponent(context.pluginId)}/settings`, {
          signal: controller.signal, isCurrent: current,
        })
      case 'kv.list':
      case 'kv.get':
      case 'kv.set':
      case 'kv.delete': {
        permission(method === 'kv.list' || method === 'kv.get' ? 'kv:read' : 'kv:write')
        const scope = resolveCommunityKvScope(context, params)
        if (method === 'kv.list') return communityPluginsApi.kvList(context.pluginId, scope, controller.signal)
        if (typeof params.key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(params.key)) {
          fail('invalid_params', 'KV 键名无效')
        }
        if (method === 'kv.get') return communityPluginsApi.kvGet(context.pluginId, params.key, scope, controller.signal)
        if (method === 'kv.delete') return communityPluginsApi.kvDelete(context.pluginId, params.key, scope, controller.signal)
        if (!Object.hasOwn(params, 'value')) fail('invalid_params', 'KV 写入必须提供 value')
        return communityPluginsApi.kvPut(context.pluginId, params.key, { value: params.value }, scope, controller.signal)
      }
      case 'host.read': {
        if (typeof params.action !== 'string' || !Object.hasOwn(COMMUNITY_READ_PERMISSIONS, params.action)) {
          fail('invalid_params', '不支持的读取操作')
        }
        const action = params.action as CommunityHostReadAction
        permission(COMMUNITY_READ_PERMISSIONS[action])
        const fields = paramsRecord(params.params)
        const body: CommunityHostReadIn = { action, project_id: lockCommunityProjectId(context, params, fields), params: fields }
        return communityPluginsApi.hostRead(context.pluginId, body, controller.signal)
      }
      case 'host.write': {
        if (typeof params.action !== 'string' || !Object.hasOwn(COMMUNITY_WRITE_PERMISSIONS, params.action)) {
          fail('invalid_params', '不支持的写入操作')
        }
        const action = params.action as CommunityHostWriteAction
        permission(COMMUNITY_WRITE_PERMISSIONS[action])
        const fields = paramsRecord(params.params)
        const body: CommunityHostWriteIn = { action, project_id: lockCommunityProjectId(context, params, fields), params: fields }
        // 弹窗与 HTTP 各用独立快照，弹窗不能修改已审核的实际请求。
        const allowed = await options.confirmWrite(structuredClone(body))
        if (!current()) return undefined
        if (!allowed) fail('user_rejected', '用户拒绝了写入操作')
        return communityPluginsApi.hostWrite(context.pluginId, body, controller.signal)
      }
      case 'ai.complete': {
        permission('ai:invoke')
        const body = parseAiRequest(context, params, options.getAIConfigId?.())
        return communityPluginsApi.hostAiComplete(context.pluginId, body, controller.signal)
      }
      default: fail('method_not_found', '不支持的宿主方法')
    }
  }

  function post(data: unknown) {
    if (!current()) return
    try { channel?.port1.postMessage(data) } catch { dispose() }
  }

  function send(result: CommunityRpcResult) { post(result) }

  async function handleRpc(value: unknown) {
    if (!current() || !isRecord(value) || value.type !== 'ainovel:rpc') return
    const { id, method } = value
    if ((typeof id !== 'string' && typeof id !== 'number') || (typeof id === 'number' && !Number.isSafeInteger(id))) return
    if (activeIds.has(id)) return
    activeIds.add(id)
    try {
      if (typeof method !== 'string') fail('method_not_found', '不支持的宿主方法')
      const result = await dispatch(method, value.params)
      send({ type: 'ainovel:rpc_result', id, ok: true, result })
    } catch (error: unknown) {
      if (!current()) return
      send({ type: 'ainovel:rpc_result', id, ok: false, error: rpcError(error) })
      if (error instanceof ApiError && error.status === 403 && error.body?.code === 'plugin_disabled') {
        dispose()
        options.onPluginDisabled()
      }
    } finally {
      activeIds.delete(id)
    }
  }

  function handleWindowMessage(event: CommunityReadyEvent) {
    if (!current() || channel || event.source !== options.iframeWindow || !isRecord(event.data) || event.data.type !== 'ainovel:ready') return
    channel = options.createMessageChannel?.() ?? new MessageChannel()
    channel.port1.onmessage = (message: MessageEvent<unknown>) => { void handleRpc(message.data) }
    channel.port1.onmessageerror = dispose
    channel.port1.start()
    // sandbox 的 origin 为 null；唯一信任锚点是已持有的 iframe 窗口及转交的专属端口。
    try {
      options.iframeWindow.postMessage({ type: 'ainovel:init', context: structuredClone(context) }, '*', [channel.port2])
    } catch { dispose() }
  }

  function pushTheme(theme: CommunityHostTheme) {
    if (!current()) return
    context.theme = structuredClone(theme)
    post({ type: 'ainovel:theme', theme: structuredClone(theme) })
  }

  target?.addEventListener('message', handleWindowMessage)
  return { handleWindowMessage, pushTheme, dispose }
}

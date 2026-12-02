/* 零依赖浏览器客户端；协议来源：frontend/src/plugins/communityHostSdk.ts。 */
(() => {
  'use strict'

  let port = null
  let context = null
  let disposed = false
  let nextId = 0
  let resolveReady
  let rejectReady
  const pending = new Map()
  const themeListeners = new Set()
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const failure = (code, message) => Object.assign(new Error(message), { code })
  const handshakeTimer = setTimeout(() => dispose('host_unavailable', '宿主未完成连接，请从 aiNovel 插件入口重新打开。'), 10000)

  function dispose(code = 'client_disposed', message = '插件连接已关闭，请重新打开插件。') {
    if (disposed) return
    disposed = true
    clearTimeout(handshakeTimer)
    window.removeEventListener('message', initialize)
    window.removeEventListener('pagehide', onPageHide)
    if (port) {
      port.onmessage = null
      port.onmessageerror = null
      port.close()
    }
    rejectReady(failure(code, message))
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(failure(code, message))
    }
    pending.clear()
    themeListeners.clear()
  }

  function isTheme(value) {
    return value && (value.mode === 'light' || value.mode === 'dark') &&
      value.token && typeof value.token === 'object' && !Array.isArray(value.token)
  }

  function receive(event) {
    const data = event.data
    if (disposed || !data || typeof data !== 'object') return
    if (data.type === 'ainovel:theme' && isTheme(data.theme)) {
      context.theme = structuredClone(data.theme)
      for (const listener of themeListeners) listener(structuredClone(context.theme))
      return
    }
    if (data.type !== 'ainovel:rpc_result') return
    const request = pending.get(data.id)
    if (!request || (data.ok !== true && data.ok !== false)) return
    pending.delete(data.id)
    clearTimeout(request.timer)
    if (data.ok) request.resolve(data.result)
    else request.reject(failure(data.error?.code ?? 'host_request_failed', data.error?.message ?? '宿主请求失败'))
  }

  function initialize(event) {
    // 沙箱 origin 为 null；只接受真正的父窗口及其转交的独享端口。
    if (disposed || port || event.source !== window.parent || event.data?.type !== 'ainovel:init') return
    const initial = event.data.context
    if (!event.ports?.[0] || initial?.protocolVersion !== 1 || !isTheme(initial.theme)) {
      dispose('protocol_mismatch', '宿主协议不兼容，请更新插件或 aiNovel。')
      return
    }
    context = structuredClone(initial)
    port = event.ports[0]
    port.onmessage = receive
    port.onmessageerror = () => dispose('message_error', '宿主消息无法读取，请重新打开插件。')
    port.start()
    clearTimeout(handshakeTimer)
    window.removeEventListener('message', initialize)
    resolveReady(structuredClone(context))
  }

  async function rpc(method, params = {}) {
    await ready
    if (disposed) throw failure('client_disposed', '插件连接已关闭，请重新打开插件。')
    const id = ++nextId
    return new Promise((resolve, reject) => {
      // 写确认和 AI 可能需要等待；超时不代表宿主操作失败，禁止自动重试写入。
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(failure('request_timeout', '请求超时；请先重新读取状态，再决定是否重试。'))
      }, 180000)
      pending.set(id, { resolve, reject, timer })
      try {
        port.postMessage({ type: 'ainovel:rpc', id, method, params })
      } catch {
        clearTimeout(timer)
        pending.delete(id)
        reject(failure('invalid_params', '请求参数必须能够通过消息通道传输。'))
      }
    })
  }

  function onTheme(listener) {
    themeListeners.add(listener)
    if (context) listener(structuredClone(context.theme))
    return () => themeListeners.delete(listener)
  }

  function onPageHide() { dispose() }
  window.aiNovel = { ready, rpc, onTheme, dispose, get context() { return context ? structuredClone(context) : null } }
  window.addEventListener('message', initialize)
  window.addEventListener('pagehide', onPageHide, { once: true })
  window.parent.postMessage({ type: 'ainovel:ready' }, '*')
})()

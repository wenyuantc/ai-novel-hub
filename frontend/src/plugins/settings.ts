import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { currentRequestGeneration, request, watchRequestGeneration, type RequestOptions } from '../api/client'
import { useAuthStore } from '../stores/auth'

interface PublicPluginSettings {
  plugin_id: string
  revision: number
  values: Record<string, unknown>
}

interface CacheEntry {
  generation: number
  values: Record<string, unknown> | null
  controller: AbortController
  pending: Promise<Record<string, unknown> | null> | null
}

export interface PluginSettingsOptions extends Pick<RequestOptions, 'signal' | 'isCurrent'> {
  force?: boolean
}

const cache = new Map<string, CacheEntry>()
const listeners = new Map<string, Set<() => void>>()
const versions = new Map<string, number>()
let visibilityDocument: Document | null = null

function notify(pluginId: string) {
  versions.set(pluginId, (versions.get(pluginId) ?? 0) + 1)
  for (const listener of [...(listeners.get(pluginId) ?? [])]) listener()
}

/** 清除缓存与在途旧请求，并通知已打开的插件页面重新读取。 */
export function invalidatePluginSettingsCache(pluginId?: string): void {
  const ids = pluginId === undefined ? new Set([...cache.keys(), ...listeners.keys()]) : new Set([pluginId])
  for (const id of ids) {
    cache.get(id)?.controller.abort()
    cache.delete(id)
    notify(id)
  }
}

watchRequestGeneration(() => invalidatePluginSettingsCache())
useAuthStore.subscribe((state, previous) => {
  if (state.status !== previous.status || state.user?.id !== previous.user?.id) invalidatePluginSettingsCache()
})

function loadSettings(pluginId: string, force = false): Promise<Record<string, unknown> | null> {
  const generation = currentRequestGeneration()
  const previous = cache.get(pluginId)
  if (previous?.generation === generation) {
    if (previous.pending) return previous.pending
    if (!force) return Promise.resolve(previous.values)
  }
  const entry: CacheEntry = {
    generation,
    values: previous?.generation === generation ? previous.values : null,
    controller: new AbortController(),
    pending: null,
  }
  cache.set(pluginId, entry)
  const current = () => currentRequestGeneration() === generation && cache.get(pluginId) === entry && !entry.controller.signal.aborted
  entry.pending = (async () => {
    try {
      const data = await request<PublicPluginSettings>('/plugins/' + encodeURIComponent(pluginId) + '/settings', {
        signal: entry.controller.signal,
        isCurrent: current,
      })
      if (!current()) return null
      entry.values = data.plugin_id === pluginId && data.values && typeof data.values === 'object' && !Array.isArray(data.values)
        ? data.values : null
    } catch {
      if (!current()) return null
      // 设置读取失败不会阻塞创作；服务端仍会按实际配置校验业务操作。
      entry.values = null
    } finally {
      if (current()) {
        entry.pending = null
        notify(pluginId)
      }
    }
    return entry.values
  })()
  return entry.pending
}

function mergeSettings<T extends object>(defaults: T, values: Record<string, unknown> | null): T {
  const merged = { ...defaults }
  if (!values) return merged
  for (const key of Object.keys(defaults) as (keyof T & string)[]) {
    const value = values[key]
    if (typeof value === typeof defaults[key] && (typeof value !== 'number' || Number.isSafeInteger(value))) {
      // 仅合并默认值声明的同类型键；接口中的额外字段不会流入插件配置。
      merged[key] = value as T[typeof key]
    }
  }
  return merged
}

/** 同会话请求合并并发读取；失效、取消或失败时安全返回默认值。 */
export async function fetchPluginSettings<T extends object>(pluginId: string, defaults: T, opts: PluginSettingsOptions = {}): Promise<T> {
  if (opts.signal?.aborted || opts.isCurrent?.() === false) return { ...defaults }
  const generation = currentRequestGeneration()
  const values = await loadSettings(pluginId, opts.force)
  if (generation !== currentRequestGeneration() || opts.signal?.aborted || opts.isCurrent?.() === false) return { ...defaults }
  return mergeSettings(defaults, values)
}

function refreshVisibleSettings() {
  if (visibilityDocument?.visibilityState !== 'visible' || useAuthStore.getState().status !== 'authenticated') return
  for (const pluginId of listeners.keys()) void loadSettings(pluginId, true)
}

function subscribe(pluginId: string, listener: () => void) {
  let subscribers = listeners.get(pluginId)
  if (!subscribers) {
    subscribers = new Set()
    listeners.set(pluginId, subscribers)
  }
  subscribers.add(listener)
  if (!visibilityDocument && typeof document !== 'undefined') {
    visibilityDocument = document
    visibilityDocument.addEventListener('visibilitychange', refreshVisibleSettings)
  }
  return () => {
    subscribers.delete(listener)
    if (!subscribers.size) listeners.delete(pluginId)
    if (!listeners.size && visibilityDocument) {
      visibilityDocument.removeEventListener('visibilitychange', refreshVisibleSettings)
      visibilityDocument = null
    }
  }
}

/** 立即返回可用默认值，配置在后台加载；账号切换和前台切回自动刷新。 */
export function usePluginSettings<T extends object>(pluginId: string, defaults: T): T {
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const actorId = useAuthStore((state) => state.user?.id)
  const version = useSyncExternalStore(
    useCallback((listener) => subscribe(pluginId, listener), [pluginId]),
    useCallback(() => versions.get(pluginId) ?? 0, [pluginId]),
    () => 0,
  )
  useEffect(() => {
    if (authenticated && !cache.has(pluginId)) void loadSettings(pluginId)
  }, [pluginId, authenticated, actorId, version])
  const entry = cache.get(pluginId)
  const values = authenticated && entry?.generation === currentRequestGeneration() ? entry.values : null
  return useMemo(() => mergeSettings(defaults, values), [defaults, values])
}

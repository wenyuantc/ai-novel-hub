import { request } from './client'
import type {
  CommunityAIComplete, CommunityAICompleteIn, CommunityHostReadIn, CommunityHostWriteIn,
  CommunityKv, CommunityKvList, CommunityKvPutIn, CommunityKvScope, CommunityLaunch, CommunityLaunchIn,
  CommunityPlugin, CommunityPluginEnabled, CommunityPluginInstall, CommunityPluginList, CommunityPluginUpdate,
  CommunityRevision, CommunitySource, CommunitySourceCreate, CommunitySourceList, CommunitySourceUpdate,
} from './types'

const runtimePath = (id: string) => `/community-plugins/${encodeURIComponent(id)}`
const adminPath = (id: string) => `/admin/community-plugins/${encodeURIComponent(id)}`
const sourcesPath = '/admin/community-plugins/sources'

/** 离页中止后，迟到的错误体不能触发全局登出或配置刷新。 */
const lifetime = (signal?: AbortSignal) => ({ signal, isCurrent: () => !signal?.aborted })

/** 社区插件运行时与管理接口；网络、认证和错误处理统一沿用 client。 */
export const communityPluginsApi = {
  launch: (id: string, body: CommunityLaunchIn, signal?: AbortSignal) =>
    request<CommunityLaunch>(`${runtimePath(id)}/launch`, { method: 'POST', body, ...lifetime(signal) }),
  kvList: (id: string, scope: CommunityKvScope, signal?: AbortSignal) =>
    request<CommunityKvList>(`${runtimePath(id)}/kv`, { query: { ...scope }, ...lifetime(signal) }),
  kvGet: (id: string, key: string, scope: CommunityKvScope, signal?: AbortSignal) =>
    request<CommunityKv>(`${runtimePath(id)}/kv/${encodeURIComponent(key)}`, { query: { ...scope }, ...lifetime(signal) }),
  kvPut: (id: string, key: string, body: CommunityKvPutIn, scope: CommunityKvScope, signal?: AbortSignal) =>
    request<CommunityKv>(`${runtimePath(id)}/kv/${encodeURIComponent(key)}`, { method: 'PUT', body, query: { ...scope }, ...lifetime(signal) }),
  kvDelete: (id: string, key: string, scope: CommunityKvScope, signal?: AbortSignal) =>
    request<void>(`${runtimePath(id)}/kv/${encodeURIComponent(key)}`, { method: 'DELETE', query: { ...scope }, ...lifetime(signal) }),
  hostRead: (id: string, body: CommunityHostReadIn, signal?: AbortSignal) =>
    request<unknown>(`${runtimePath(id)}/host/read`, { method: 'POST', body, ...lifetime(signal) }),
  hostWrite: (id: string, body: CommunityHostWriteIn, signal?: AbortSignal) =>
    request<unknown>(`${runtimePath(id)}/host/write`, { method: 'POST', body, ...lifetime(signal) }),
  hostAiComplete: (id: string, body: CommunityAICompleteIn, signal?: AbortSignal) =>
    request<CommunityAIComplete>(`${runtimePath(id)}/host/ai/complete`, { method: 'POST', body, ...lifetime(signal) }),
  listSources: (signal?: AbortSignal) => request<CommunitySourceList>(sourcesPath, lifetime(signal)),
  createSource: (body: CommunitySourceCreate, signal?: AbortSignal) =>
    request<CommunitySource>(sourcesPath, { method: 'POST', body, ...lifetime(signal) }),
  updateSource: (id: number, body: CommunitySourceUpdate, signal?: AbortSignal) =>
    request<CommunitySource>(`${sourcesPath}/${id}`, { method: 'PATCH', body, ...lifetime(signal) }),
  deleteSource: (id: number, revision: number, signal?: AbortSignal) =>
    request<void>(`${sourcesPath}/${id}`, { method: 'DELETE', query: { revision }, ...lifetime(signal) }),
  syncSource: (id: number, body: CommunityRevision, signal?: AbortSignal) =>
    request<CommunitySource>(`${sourcesPath}/${id}/sync`, { method: 'POST', body, ...lifetime(signal) }),
  listInstalled: (signal?: AbortSignal) => request<CommunityPluginList>('/admin/community-plugins', lifetime(signal)),
  install: (body: CommunityPluginInstall, signal?: AbortSignal) =>
    request<CommunityPlugin>('/admin/community-plugins/install', { method: 'POST', body, ...lifetime(signal) }),
  update: (id: string, body: CommunityPluginUpdate, signal?: AbortSignal) =>
    request<CommunityPlugin>(`${adminPath(id)}/update`, { method: 'POST', body, ...lifetime(signal) }),
  setEnabled: (id: string, body: CommunityPluginEnabled, signal?: AbortSignal) =>
    request<CommunityPlugin>(adminPath(id), { method: 'PATCH', body, ...lifetime(signal) }),
  uninstall: (id: string, revision: number, purgeData = false, signal?: AbortSignal) =>
    request<void>(adminPath(id), { method: 'DELETE', query: { revision, purge_data: purgeData }, ...lifetime(signal) }),
}

import { request, type RequestOptions } from './client'

export interface AdminPlugin {
  id: string
  name: string
  description: string
  version: string
  enabled: boolean
  revision: number
  updated_at: string | null
  has_settings: boolean
}

export type PluginSettingValue = number | boolean | string
export interface PluginSettingOption { value: string; label: string }
export interface PluginSettingGroup { key: string; label: string; description: string }
export interface PluginSettingItem {
  key: string
  group: string
  label: string
  description: string
  value_type: 'integer' | 'boolean' | 'string' | 'select'
  unit: string
  min_value: number | null
  max_value: number | null
  max_length: number | null
  options: PluginSettingOption[]
  public: boolean
  default_value: PluginSettingValue
  value: PluginSettingValue
  overridden: boolean
}
export interface PluginSettingsResponse {
  plugin_id: string
  plugin_name: string
  plugin_version: string
  revision: number
  updated_at: string | null
  groups: PluginSettingGroup[]
  items: PluginSettingItem[]
}
export type PluginSettingsChanges = Record<string, PluginSettingValue | null>
type SettingsRequestOptions = Pick<RequestOptions, 'isCurrent' | 'signal'>

export const adminPluginsApi = {
  list: () => request<{ items: AdminPlugin[] }>('/admin/plugins'),
  setEnabled: (plugin: AdminPlugin, enabled: boolean, options: Pick<RequestOptions, 'isCurrent'>) =>
    request<AdminPlugin>('/admin/plugins/' + encodeURIComponent(plugin.id), {
      ...options, method: 'PATCH', body: { revision: plugin.revision, enabled },
    }),
  getSettings: (pluginId: string, options: SettingsRequestOptions = {}) =>
    request<PluginSettingsResponse>('/admin/plugins/' + encodeURIComponent(pluginId) + '/settings', options),
  updateSettings: (pluginId: string, revision: number, changes: PluginSettingsChanges, options: SettingsRequestOptions = {}) =>
    request<PluginSettingsResponse>('/admin/plugins/' + encodeURIComponent(pluginId) + '/settings', {
      ...options, method: 'PATCH', body: { revision, changes },
    }),
}

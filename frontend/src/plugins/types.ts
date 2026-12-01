import type { ComponentType, ReactNode } from 'react'
import type { PluginSettingsResponse } from '../api/adminPlugins'
import type { PluginSettingsController, PluginSettingsEditorState } from '../components/adminPlugins/pluginSettingsController'

export interface PluginSettingsViewProps {
  pluginId: string
  writable: boolean
  data: PluginSettingsResponse
  state: PluginSettingsEditorState
  controller: PluginSettingsController
}

export interface PluginPage {
  /** 相对于作品或全站根路径，首段为插件标识。 */
  path: string
  load: () => Promise<{ default: ComponentType }>
  nav?: { group: string; label: string; icon: ReactNode }
}

export interface FeaturePlugin {
  id: string
  tasks?: Readonly<Record<string, { label: string; collaboratorStream: boolean }>>
  project?: readonly PluginPage[]
  global?: readonly PluginPage[]
  settingsComponent?: () => Promise<{ default: ComponentType<PluginSettingsViewProps> }>
}

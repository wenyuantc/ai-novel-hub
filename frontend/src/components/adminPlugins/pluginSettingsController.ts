import { adminPluginsApi, type PluginSettingItem, type PluginSettingsChanges, type PluginSettingsResponse, type PluginSettingValue } from '../../api/adminPlugins'
import { ApiError, currentRequestGeneration, errorMessage } from '../../api/client'
import { invalidatePluginSettingsCache } from '../../plugins/settings'

export interface PluginSettingsEditorState {
  data: PluginSettingsResponse | null
  changes: PluginSettingsChanges
  invalid: Record<string, string>
  loading: boolean
  saving: boolean
  denied: boolean
  writeDenied: boolean
  notFound: boolean
  reviewRequired: boolean
  error: string | null
  notice: string | null
}

/** 仅验证声明中的通用约束；插件跨字段业务约束由服务端统一核验。 */
export function pluginSettingError(item: PluginSettingItem, value: PluginSettingValue | null): string | null {
  if (item.value_type === 'integer') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return '请输入整数'
    if (item.min_value !== null && value < item.min_value) return `不能小于 ${item.min_value}${item.unit}`
    if (item.max_value !== null && value > item.max_value) return `不能大于 ${item.max_value}${item.unit}`
  } else if (item.value_type === 'boolean') {
    if (typeof value !== 'boolean') return '请选择开启或关闭'
  } else {
    if (typeof value !== 'string') return '请输入文本'
    if (item.value_type === 'string' && item.max_length !== null && Array.from(value).length > item.max_length) return `最多 ${item.max_length} 个字符`
    if (item.value_type === 'select' && !item.options.some((option) => option.value === value)) return '请选择有效选项'
  }
  return null
}

export function pluginSettingDraft(item: PluginSettingItem, changes: PluginSettingsChanges): PluginSettingValue {
  return Object.hasOwn(changes, item.key) ? changes[item.key] ?? item.default_value : item.value
}

export function pluginSettingsDirty(state: PluginSettingsEditorState): boolean {
  return Object.keys(state.changes).length > 0 || Object.keys(state.invalid).length > 0
}

type SettingsLoaders = Pick<typeof adminPluginsApi, 'getSettings' | 'updateSettings'>

/** 本页独占的请求和草稿；保存从不自动重放，迟到响应必须同时通过生命周期与会话检查。 */
export class PluginSettingsController {
  private state: PluginSettingsEditorState = { data: null, changes: {}, invalid: {}, loading: false, saving: false, denied: false, writeDenied: false, notFound: false, reviewRequired: false, error: null, notice: null }
  private listeners = new Set<() => void>()
  private active = false
  private epoch = 0
  private request: AbortController | null = null
  private readonly session = currentRequestGeneration()

  constructor(readonly pluginId: string, private readonly loaders: SettingsLoaders = adminPluginsApi, private readonly allowed: () => boolean = () => true, private readonly writable: () => boolean = () => true) {}

  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  activate() { this.active = true }
  deactivate() {
    const saving = this.state.saving
    this.active = false
    this.cancel()
    this.update({ loading: false, saving: false, ...(saving ? { reviewRequired: true, error: '保存结果尚不能确认，请刷新核实后再操作。' } : {}) })
  }
  revoke = () => {
    this.active = false
    this.cancel()
    this.update({ data: null, changes: {}, invalid: {}, loading: false, saving: false, denied: true, error: null, notice: null })
  }
  revokeWrites = (writable = false) => {
    this.cancel()
    this.update({ changes: {}, invalid: {}, loading: false, saving: false, writeDenied: !writable, reviewRequired: false, error: null, notice: writable ? null : '修改权限已撤销，当前为只读视图。' })
  }

  private update(patch: Partial<PluginSettingsEditorState>) { this.state = { ...this.state, ...patch }; this.listeners.forEach((listener) => listener()) }
  private cancel() { this.epoch += 1; this.request?.abort(); this.request = null }
  private canUse() {
    if (currentRequestGeneration() !== this.session || !this.allowed()) { this.revoke(); return false }
    return this.active && !this.state.denied
  }
  private current(epoch: number, request: AbortController) { return this.canUse() && epoch === this.epoch && !request.signal.aborted }
  private canEdit() { return this.canUse() && this.writable() && !this.state.writeDenied && !this.state.saving && !this.state.loading && !this.state.reviewRequired && !!this.state.data }

  refresh = async () => {
    if (!this.canUse() || this.state.loading || this.state.saving) return
    const request = new AbortController()
    const epoch = ++this.epoch
    this.request = request
    this.update({ loading: true, error: null })
    try {
      const data = await this.loaders.getSettings(this.pluginId, { signal: request.signal, isCurrent: () => this.current(epoch, request) })
      if (!this.current(epoch, request)) return
      if (pluginSettingsDirty(this.state) && this.state.data && data.revision !== this.state.data.revision) {
        this.update({ loading: false, reviewRequired: true, notice: '有效配置已有变化，未保存修改已保留。请放弃草稿并重新载入后核对编辑。' })
      } else {
        this.update({ data, loading: false, notFound: false, reviewRequired: false, notice: pluginSettingsDirty(this.state) ? '已核实当前有效配置，未保存修改仍保留。' : null })
      }
    } catch (error) {
      if (!this.current(epoch, request)) return
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) this.revoke()
      else if (error instanceof ApiError && error.status === 404) this.update({ data: null, changes: {}, invalid: {}, loading: false, notFound: true, error: null })
      else this.update({ loading: false, error: errorMessage(error) })
    } finally { if (this.request === request) this.request = null }
  }

  edit(key: string, value: PluginSettingValue | null) {
    if (!this.canEdit()) return
    const item = this.state.data!.items.find((entry) => entry.key === key)
    if (!item) return
    const invalid = { ...this.state.invalid }
    const issue = pluginSettingError(item, value)
    if (issue) {
      invalid[key] = issue
      this.update({ invalid, notice: null })
      return
    }
    delete invalid[key]
    const changes = { ...this.state.changes }
    if (value === item.value) delete changes[key]
    else changes[key] = value
    this.update({ changes, invalid, error: null, notice: null })
  }

  restore(key: string) {
    if (!this.canEdit()) return
    const item = this.state.data!.items.find((entry) => entry.key === key)
    if (!item) return
    const changes = { ...this.state.changes }
    if (item.overridden) changes[key] = null
    else delete changes[key]
    const invalid = { ...this.state.invalid }
    delete invalid[key]
    this.update({ changes, invalid, error: null, notice: null })
  }

  restoreAll = () => {
    if (!this.canEdit()) return
    const changes: PluginSettingsChanges = {}
    this.state.data!.items.forEach((item) => { if (item.overridden) changes[item.key] = null })
    this.update({ changes, invalid: {}, error: null, notice: null })
  }

  discard = () => {
    if (!this.canUse() || this.state.saving || this.state.loading) return
    // 冲突与未知结果仍需重新读取，不能仅丢草稿解除保存暂停。
    this.update({ changes: {}, invalid: {}, notice: null })
  }

  reload = async () => {
    if (!this.canUse() || this.state.saving) return
    this.cancel()
    this.update({ data: null, changes: {}, invalid: {}, loading: false, reviewRequired: false, error: null, notice: null })
    await this.refresh()
  }

  save = async () => {
    if (!this.canEdit() || Object.keys(this.state.invalid).length || !Object.keys(this.state.changes).length) return
    this.cancel()
    const request = new AbortController()
    const epoch = ++this.epoch
    this.request = request
    const revision = this.state.data!.revision
    const changes = { ...this.state.changes }
    this.update({ saving: true, error: null, notice: null })
    try {
      const data = await this.loaders.updateSettings(this.pluginId, revision, changes, { signal: request.signal, isCurrent: () => this.current(epoch, request) && this.writable() && !this.state.writeDenied })
      if (!this.current(epoch, request) || !this.writable() || this.state.writeDenied) return
      invalidatePluginSettingsCache(this.pluginId)
      this.update({ data, changes: {}, invalid: {}, saving: false, reviewRequired: false, notice: '设置已保存并立即生效，无需重启。' })
    } catch (error) {
      if (!this.current(epoch, request)) return
      if (error instanceof ApiError && error.status === 401) this.revoke()
      else if (error instanceof ApiError && error.status === 403) this.revokeWrites()
      else if (error instanceof ApiError && error.status === 404) this.update({ data: null, changes: {}, invalid: {}, saving: false, notFound: true, error: null })
      else {
        const conflict = error instanceof ApiError && error.status === 409
        const uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500
        this.update({ saving: false, reviewRequired: conflict || uncertain, error: conflict ? '配置已被其他管理员更新。未保存修改已保留，请刷新核实。' : uncertain ? '保存结果尚不能确认，未保存修改已保留。请先刷新核实，不要重复提交。' : errorMessage(error) })
      }
    } finally { if (this.request === request) this.request = null }
  }
}

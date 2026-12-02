import { communityPluginsApi } from '../../api/communityPlugins'
import { ApiError, currentRequestGeneration, errorMessage } from '../../api/client'
import type { CommunityPlugin, CommunityPluginInstall, CommunityPluginUpdate, CommunitySource, CommunitySourceCreate, CommunitySourceUpdate } from '../../api/types'

export interface CommunityAdminState {
  installed: CommunityPlugin[]
  sources: CommunitySource[]
  loaded: boolean
  loading: boolean
  busy: boolean
  error: string | null
  notice: string | null
  uncertain: boolean
  writeDenied: boolean
}

export interface CommunityAdminOptions {
  includeSources?: boolean
  canRead: () => boolean
  canWrite: () => boolean
  beginWrite?: () => (() => boolean)
  generation?: () => number
  refreshConfig?: () => Promise<void> | void
}

/** 管理页独占的加载与写操作；冲突只重读，未知结果须人工刷新核实。 */
export class CommunityAdminController {
  private state: CommunityAdminState = { installed: [], sources: [], loaded: false, loading: false, busy: false, error: null, notice: null, uncertain: false, writeDenied: false }
  private listeners = new Set<() => void>()
  private active = false
  private epoch = 0
  private request: AbortController | null = null
  private readonly generation: () => number
  private readonly session: number

  constructor(private readonly options: CommunityAdminOptions, private readonly api = communityPluginsApi) {
    this.generation = options.generation ?? currentRequestGeneration
    this.session = this.generation()
  }

  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  activate = () => { this.active = true }
  deactivate = () => {
    this.active = false
    this.epoch += 1
    this.request?.abort()
    this.request = null
    this.patch({ installed: [], sources: [], loaded: false, loading: false, busy: false, error: null, notice: null, uncertain: false })
  }
  private patch(patch: Partial<CommunityAdminState>) { this.state = { ...this.state, ...patch }; this.listeners.forEach((listener) => listener()) }
  private usable() { return this.active && this.session === this.generation() && this.options.canRead() }
  private current(epoch: number, request: AbortController) { return this.usable() && epoch === this.epoch && !request.signal.aborted }

  refresh = async () => {
    if (!this.usable() || this.state.busy || this.state.loading) return
    const request = new AbortController(), epoch = ++this.epoch
    this.request = request
    this.patch({ loading: true, error: null })
    try {
      const [installed, sources] = await Promise.all([
        this.api.listInstalled(request.signal),
        this.options.includeSources ? this.api.listSources(request.signal) : Promise.resolve({ items: [] }),
      ])
      if (!this.current(epoch, request)) return
      this.patch({ installed: installed.items, sources: sources.items, loading: false, loaded: true, uncertain: false })
    } catch (error) {
      if (!this.current(epoch, request)) return
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        // 权威读取已拒绝访问，不能等全局授权刷新才撤下旧管理数据。
        request.abort()
        this.patch({ installed: [], sources: [], loaded: false, loading: false, writeDenied: true, error: errorMessage(error) })
      } else this.patch({ loading: false, error: errorMessage(error) })
    } finally { if (this.request === request) this.request = null }
  }

  private async mutate(action: (signal: AbortSignal) => Promise<unknown>, changesPlugins: boolean, refreshOnFailure = false): Promise<boolean> {
    if (!this.usable() || !this.options.canWrite() || this.state.writeDenied || !this.state.loaded || this.state.loading || this.state.busy || this.state.uncertain || this.state.error) return false
    const request = new AbortController(), epoch = ++this.epoch
    const authorized = this.options.beginWrite?.() ?? this.options.canWrite
    const current = () => this.current(epoch, request) && this.options.canWrite() && authorized()
    this.request = request
    this.patch({ busy: true, error: null, notice: null })
    try {
      await action(request.signal)
      if (!current()) return false
      if (changesPlugins) void Promise.resolve(this.options.refreshConfig?.()).catch(() => undefined)
      this.patch({ busy: false, notice: '操作成功，已重新读取最新状态。' })
      await this.refresh()
      return this.usable() && this.options.canWrite() && authorized()
    } catch (error) {
      if (!current()) return false
      if (error instanceof ApiError && error.status === 409) {
        this.patch({ busy: false, notice: error.body?.code === 'stale_revision' ? '状态已被其他管理员修改（stale_revision），请核对最新状态后重新操作。' : `${errorMessage(error)}。已重新读取，请核对最新状态。` })
        await this.refresh()
      } else if (error instanceof ApiError && error.status === 403) {
        this.patch({ busy: false, writeDenied: true, notice: '写入权限已失效，当前仅可查看。请等待授权刷新后重新进入。' })
        await this.refresh()
      } else {
        const uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500
        this.patch({ busy: false, uncertain, error: uncertain ? '操作结果尚不能确认，请刷新列表核实后再操作，不要重复提交。' : errorMessage(error) })
        // 同步失败也会提交 last_error 和新 revision，必须读取失败后的源状态。
        if (refreshOnFailure && !uncertain) { this.patch({ error: null, notice: errorMessage(error) }); await this.refresh() }
      }
      return false
    } finally { if (this.request === request) this.request = null }
  }

  install = (body: CommunityPluginInstall) => this.mutate((signal) => this.api.install(body, signal), true)
  update = (id: string, body: CommunityPluginUpdate) => this.mutate((signal) => this.api.update(id, body, signal), true)
  setEnabled = (item: CommunityPlugin, enabled: boolean) => this.mutate((signal) => this.api.setEnabled(item.id, { revision: item.revision, enabled }, signal), true)
  uninstall = (item: CommunityPlugin, purgeData = false) => this.mutate((signal) => this.api.uninstall(item.id, item.revision, purgeData, signal), true)
  createSource = (body: CommunitySourceCreate) => this.mutate((signal) => this.api.createSource(body, signal), false)
  updateSource = (id: number, body: CommunitySourceUpdate) => this.mutate((signal) => this.api.updateSource(id, body, signal), false)
  syncSource = (item: CommunitySource) => this.mutate((signal) => this.api.syncSource(item.id, { revision: item.revision }, signal), false, true)
  deleteSource = (item: CommunitySource) => this.mutate((signal) => this.api.deleteSource(item.id, item.revision, signal), false)
}

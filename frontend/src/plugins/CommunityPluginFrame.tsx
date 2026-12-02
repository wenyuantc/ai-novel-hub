import { App, Alert, Button, Descriptions, Result, Select, Spin, Tag, Typography, theme } from 'antd'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useParams } from 'react-router-dom'
import { ApiError, currentRequestGeneration, errorMessage, watchRequestGeneration } from '../api/client'
import { communityPluginsApi } from '../api/communityPlugins'
import { countWords } from '../api/chapters'
import type { CommunityHostWriteIn, CommunityLaunch, CommunityPluginPublic } from '../api/types'
import { useModalWidth } from '../hooks/useIsMobile'
import { useAIConfigStore } from '../stores/aiConfigs'
import { useAuthStore } from '../stores/auth'
import { useResolvedTheme } from '../theme/themeStore'
import { createCommunityHostBridge } from './communityHostSdk'
import type { CommunityHostTheme } from './communityHostSdk'

type Scope = 'global' | 'project'
type HostBridge = ReturnType<typeof createCommunityHostBridge>

const WRITE_LABELS: Record<CommunityHostWriteIn['action'], string> = {
  'chapters.create': '新建章节', 'chapters.update': '更新章节',
  'characters.create': '新建角色', 'characters.update': '更新角色',
  'world.create': '新建世界观', 'world.update': '更新世界观',
}

const PERMISSION_LABELS: Record<string, string> = {
  'project:read': '读取作品', 'chapters:read': '读取章节', 'chapters:write': '写入章节',
  'characters:read': '读取角色', 'characters:write': '写入角色', 'world:read': '读取世界观',
  'world:write': '写入世界观', 'outlines:read': '读取大纲', 'organizations:read': '读取组织',
  'relationships:read': '读取关系', 'settings:read': '读取插件设置',
  'kv:read': '读取插件数据', 'kv:write': '保存插件数据', 'ai:invoke': '调用 AI',
}

function subscribeGeneration(update: () => void): () => void {
  return watchRequestGeneration(update).dispose
}

function previewText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '（空）'
  const chars = Array.from(text)
  return chars.length > 800 ? `${chars.slice(0, 800).join('')}…（预览已截断）` : text || '（空）'
}

function WritePreview({ pluginName, request }: {
  pluginName: string
  request: CommunityHostWriteIn
}) {
  const { token } = theme.useToken()
  const params = request.params ?? {}
  const targetId = params.chapter_id ?? params.id
  const title = params.title ?? params.name
  const content = typeof params.content === 'string' ? params.content : null
  const fields = Object.entries(params).filter(([key]) => !['chapter_id', 'id', 'content'].includes(key))
  const textStyle = { whiteSpace: 'pre-wrap' as const, overflowWrap: 'anywhere' as const, margin: 0 }
  return <div style={{ maxHeight: '60dvh', overflowY: 'auto', overflowWrap: 'anywhere' }}>
    <Descriptions size="small" column={1} items={[
      { key: 'plugin', label: '插件', children: pluginName },
      { key: 'action', label: '操作', children: WRITE_LABELS[request.action] },
      { key: 'project', label: '作品 ID', children: request.project_id },
      { key: 'title', label: '目标标题 / 名称', children: typeof title === 'string' ? title : '未提供' },
      { key: 'id', label: '目标 ID', children: typeof targetId === 'number' || typeof targetId === 'string' ? targetId : '新建后分配' },
    ]} />
    {content !== null && <>
      <Typography.Paragraph>写入正文：{countWords(content)} 字</Typography.Paragraph>
      <Typography.Text strong>拟写入正文预览</Typography.Text>
      <pre style={{ ...textStyle, background: token.colorFillQuaternary, padding: token.paddingSM }}>{previewText(content)}</pre>
    </>}
    {fields.length > 0 && <>
      <Typography.Text strong>拟写入字段</Typography.Text>
      {fields.map(([key, value]) => <div key={key} style={{ marginTop: token.marginXS }}>
        <Typography.Text code>{key}</Typography.Text>
        <pre style={textStyle}>{previewText(value)}</pre>
      </div>)}
    </>}
    <Typography.Paragraph type="secondary" style={{ marginTop: token.marginSM, marginBottom: 0 }}>
      仅本次操作获得确认；后续写入仍需再次确认。章节正文修改前会保存历史版本。
    </Typography.Paragraph>
  </div>
}

function UnavailablePlugin() {
  return <Result status="404" title="插件未启用或不存在" />
}

/** 通用沙箱入口，只接受公开配置中当前作用域已声明的页面。 */
export default function CommunityPluginFrame({ scope }: { scope: Scope }) {
  const { pluginId, pid, '*': subPath } = useParams()
  const plugins = useAuthStore((state) => state.communityPlugins)
  const ready = useAuthStore((state) => state.pluginConfigReady)
  const refreshConfig = useAuthStore((state) => state.refreshConfig)
  const generation = useSyncExternalStore(subscribeGeneration, currentRequestGeneration, currentRequestGeneration)
  const projectId = scope === 'project' ? Number(pid) : null
  const plugin = plugins.find((item) => item.id === pluginId)
  const pagePath = `${pluginId ?? ''}${subPath ? `/${subPath}` : ''}`
  useEffect(() => { if (!ready) void refreshConfig() }, [ready, refreshConfig, generation])
  const content = !ready
    ? <Alert role="status" icon={<Spin size="small" />} showIcon message="正在读取插件配置"
      action={<Button onClick={() => void refreshConfig()}>重新读取</Button>} />
    : !plugin || (scope === 'project' && (!Number.isSafeInteger(projectId) || projectId === null || projectId <= 0 || projectId > 2_147_483_647))
      || !plugin.pages[scope].some((page) => page.path === pagePath)
      ? <UnavailablePlugin />
      : <CommunityPluginSession key={`${generation}:${scope}:${projectId}:${pagePath}:${plugin.version}:${plugin.permissions.join(',')}`}
        plugin={plugin} scope={scope} projectId={projectId} pagePath={pagePath} generation={generation} />
  return scope === 'global' ? <main className="studio-page">{content}</main> : content
}

function CommunityPluginSession({ plugin, scope, projectId, pagePath, generation }: {
  plugin: CommunityPluginPublic
  scope: Scope
  projectId: number | null
  pagePath: string
  generation: number
}) {
  const { modal, message } = App.useApp()
  const { token } = theme.useToken()
  const mode = useResolvedTheme()
  const modalWidth = useModalWidth(680)
  const configs = useAIConfigStore((state) => state.configs)
  const modelsLoading = useAIConfigStore((state) => state.loading)
  const loadModels = useAIConfigStore((state) => state.load)
  const [aiConfigId, setAIConfigId] = useState<number | null>(null)
  const [launch, setLaunch] = useState<CommunityLaunch | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [disabled, setDisabled] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const bridgeRef = useRef<HostBridge | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const activeRef = useRef(false)
  const selectionRef = useRef<number | null>(null)
  const closeConfirmRef = useRef<(() => void) | null>(null)
  const writeQueue = useRef<Promise<void>>(Promise.resolve())
  const hostTheme = useMemo<CommunityHostTheme>(() => ({
    mode,
    token: {
      colorPrimary: token.colorPrimary, colorBgContainer: token.colorBgContainer,
      colorBgLayout: token.colorBgLayout, colorText: token.colorText,
      colorTextSecondary: token.colorTextSecondary, colorBorder: token.colorBorder,
      colorError: token.colorError, colorWarning: token.colorWarning, colorSuccess: token.colorSuccess,
      borderRadius: token.borderRadius, fontSize: token.fontSize, fontFamily: token.fontFamily,
    },
  }), [mode, token])
  const themeRef = useRef(hostTheme)
  const hasAI = plugin.permissions.includes('ai:invoke')
  const permissionKey = plugin.permissions.join(',')
  const textConfigs = configs.filter((config) => config.model_type === 'text')
  const selectedConfig = textConfigs.find((config) => config.id === aiConfigId)
  const defaultConfig = textConfigs.find((config) => config.is_default)

  const isCurrent = useCallback(() => {
    const auth = useAuthStore.getState()
    return activeRef.current && generation === currentRequestGeneration() && auth.status === 'authenticated'
      && auth.communityPlugins.some((item) => item.id === plugin.id && item.version === plugin.version && item.permissions.join(',') === permissionKey)
  }, [generation, permissionKey, plugin.id, plugin.version])

  const stop = useCallback(() => {
    activeRef.current = false
    abortRef.current?.abort()
    bridgeRef.current?.dispose()
    bridgeRef.current = null
    closeConfirmRef.current?.()
    closeConfirmRef.current = null
  }, [])

  const onPluginDisabled = useCallback(() => {
    if (!isCurrent()) return
    stop()
    setDisabled(true)
    void useAuthStore.getState().refreshConfig()
  }, [isCurrent, stop])

  useEffect(() => {
    const controller = new AbortController()
    activeRef.current = true
    abortRef.current = controller
    const watcher = watchRequestGeneration(stop)
    const unsubscribe = useAuthStore.subscribe(() => { if (!isCurrent()) stop() })
    if (watcher.generation !== generation) stop()
    if (isCurrent()) void communityPluginsApi.launch(plugin.id, {
      page_path: pagePath, ...(projectId === null ? {} : { project_id: projectId }),
    }, controller.signal).then((value) => {
      if (controller.signal.aborted || !isCurrent()) return
      if (value.plugin_id !== plugin.id || value.version !== plugin.version || value.permissions.join(',') !== permissionKey) {
        setError('插件配置已更新，请刷新后重试')
        void useAuthStore.getState().refreshConfig()
        return
      }
      setLaunch(value)
    }).catch((cause: unknown) => {
      if (controller.signal.aborted || !isCurrent()) return
      if (cause instanceof ApiError && (cause.status === 404 || (cause.status === 403 && cause.body?.code === 'plugin_disabled'))) onPluginDisabled()
      else setError(errorMessage(cause))
    })
    return () => { watcher.dispose(); unsubscribe(); stop() }
  }, [generation, isCurrent, onPluginDisabled, pagePath, permissionKey, plugin.id, plugin.version, projectId, stop])

  useEffect(() => {
    if (hasAI) void loadModels().catch((cause: unknown) => { if (isCurrent()) message.error(errorMessage(cause)) })
  }, [hasAI, isCurrent, loadModels, message])

  const confirmWrite = useCallback((request: CommunityHostWriteIn): Promise<boolean> => {
    const confirmation = writeQueue.current.then(() => {
      if (!isCurrent()) return false
      return new Promise<boolean>((resolve) => {
        let finished = false
        const settle = (allowed: boolean) => {
          if (finished) return
          finished = true
          closeConfirmRef.current = null
          resolve(allowed && isCurrent())
        }
        const dialog = modal.confirm({
          title: '确认插件写入', icon: null, width: modalWidth, autoFocusButton: 'cancel',
          okText: '确认写入', cancelText: '取消', maskClosable: false,
          content: <WritePreview pluginName={plugin.name} request={request} />,
          onOk: () => settle(true), onCancel: () => settle(false),
        })
        closeConfirmRef.current = () => { dialog.destroy(); settle(false) }
      })
    })
    writeQueue.current = confirmation.then(() => undefined, () => undefined)
    return confirmation
  }, [isCurrent, modal, modalWidth, plugin.name])

  const confirmWriteRef = useRef(confirmWrite)
  useLayoutEffect(() => { confirmWriteRef.current = confirmWrite }, [confirmWrite])

  useLayoutEffect(() => {
    themeRef.current = hostTheme
    bridgeRef.current?.pushTheme(hostTheme)
  }, [hostTheme])

  useLayoutEffect(() => {
    const iframeWindow = iframeRef.current?.contentWindow
    if (!launch || !iframeWindow || !isCurrent()) return
    const bridge = createCommunityHostBridge({
      iframeWindow,
      context: {
        protocolVersion: 1, pluginId: plugin.id, version: launch.version, scope, projectId, pagePath,
        permissions: launch.permissions, capabilities: launch.project_capabilities, theme: themeRef.current,
      },
      confirmWrite: (request) => confirmWriteRef.current(request),
      getAIConfigId: () => {
        const current = useAIConfigStore.getState().configs.filter((config) => config.model_type === 'text')
        return current.find((config) => config.id === selectionRef.current)?.id ?? current.find((config) => config.is_default)?.id
      },
      onPluginDisabled,
    })
    bridgeRef.current = bridge
    return () => { bridge.dispose(); if (bridgeRef.current === bridge) bridgeRef.current = null; closeConfirmRef.current?.() }
  }, [isCurrent, launch, onPluginDisabled, pagePath, plugin.id, projectId, scope])

  if (disabled) return <UnavailablePlugin />
  if (error) return <Result status="warning" title="无法加载插件" subTitle={error}
    extra={<Button onClick={() => window.location.reload()}>重新加载</Button>} />
  if (!launch) return <div role="status" style={{ padding: token.paddingLG, textAlign: 'center' }}><Spin tip="正在启动插件"><div style={{ height: 48 }} /></Spin></div>

  return <section aria-label={`${plugin.name}插件`} style={{ minWidth: 0, width: '100%' }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: token.marginSM, alignItems: 'center', padding: token.paddingSM,
      background: token.colorBgContainer, border: `1px solid ${token.colorBorderSecondary}`, borderRadius: token.borderRadiusLG, marginBottom: token.marginSM, minWidth: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: token.marginXS, alignItems: 'center', minWidth: 0, maxWidth: '100%' }}>
        <Typography.Text strong style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>{plugin.name}</Typography.Text>
        <Tag style={{ maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{launch.version}</Tag>
      </div>
      <Typography.Text type="secondary" style={{ flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' }}>
        权限：{plugin.permissions.map((permission) => PERMISSION_LABELS[permission] ?? permission).join('、') || '无'}
      </Typography.Text>
      {hasAI && <div style={{ flex: '0 1 280px', minWidth: 0, maxWidth: '100%', width: '100%' }}>
        <Select<number> aria-label="插件使用的文本模型" allowClear loading={modelsLoading}
          value={selectedConfig?.id} style={{ width: '100%' }}
          placeholder={defaultConfig ? `默认：${defaultConfig.name}` : '使用默认文本模型'}
          options={textConfigs.map((config) => ({ value: config.id, label: `${config.name} · ${config.model}` }))}
          onChange={(value) => { selectionRef.current = value ?? null; setAIConfigId(value ?? null) }} />
      </div>}
    </div>
    <iframe ref={iframeRef} title={`${plugin.name}插件内容`} src={launch.launch_url}
      sandbox="allow-scripts allow-forms allow-downloads" referrerPolicy="no-referrer"
      style={{ display: 'block', width: '100%', minWidth: 0, boxSizing: 'border-box', height: 'max(420px, calc(100dvh - 220px))',
        border: `1px solid ${token.colorBorderSecondary}`, borderRadius: token.borderRadiusLG, background: token.colorBgContainer }} />
  </section>
}

import {
  AudioOutlined,
  ExclamationCircleOutlined,
  FileTextOutlined,
  PictureOutlined,
  ReloadOutlined,
  SettingOutlined,
  SoundOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { Alert, Button, Select, Space, Spin, Tooltip, Typography } from 'antd'
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { MODEL_TYPE_LABELS, PROVIDER_LABELS } from '../../../api/aiConfigs'
import type { AIConfig } from '../../../api/types'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { CANVAS_MODEL_TYPES, type CanvasModelType } from './canvasModels'
import type { CanvasModelSettingsState } from './useCanvasModelSettings'

const TYPE_ICONS: Record<CanvasModelType, ReactNode> = {
  text: <FileTextOutlined aria-hidden="true" />,
  image: <PictureOutlined aria-hidden="true" />,
  video: <VideoCameraOutlined aria-hidden="true" />,
  audio: <SoundOutlined aria-hidden="true" />,
  lip_sync: <AudioOutlined aria-hidden="true" />,
}

function formatConfigDisplay(cfg: AIConfig): string {
  const name = cfg.name.trim()
  const model = cfg.model.trim()
  if (!model || name.toLowerCase().includes(model.toLowerCase())) {
    return name || model
  }
  return `${name} · ${model}`
}

function formatConfigTooltip(prefix: string, cfg: AIConfig): string {
  const provider = PROVIDER_LABELS[cfg.provider] ?? cfg.provider
  return `${prefix}：${cfg.name}（${provider} · ${cfg.model}）`
}

function CanvasModelSlot({
  type,
  configs,
  loaded,
  loadingCatalog,
  settings,
}: {
  type: CanvasModelType
  configs: readonly AIConfig[]
  loaded: boolean
  loadingCatalog: boolean
  settings: CanvasModelSettingsState
}) {
  const source = useAIModelSource(type)
  const typeLabel = MODEL_TYPE_LABELS[type]
  const isUnavailable = settings.unavailable.includes(type)
  const defaultConfig = configs.find((cfg) => cfg.is_default) ?? null
  const selectedId = settings.values?.[type] ?? null
  const selectedConfig = selectedId != null ? (configs.find((cfg) => cfg.id === selectedId) ?? null) : null
  const inputId = `drama-canvas-model-${type}`

  if (isUnavailable) {
    return (
      <div className="drama-canvas-model-field is-unavailable" data-model-type={type}>
        <label className="drama-canvas-model-label" htmlFor={inputId}>
          {TYPE_ICONS[type]}
          <span>{typeLabel}</span>
        </label>
        <div id={inputId} className="drama-canvas-model-mismatch" role="status">
          <Tooltip title="该槽位原保存的模型已删除、改类或实例变化，请重新读取或清除以回退默认">
            <span className="drama-canvas-model-mismatch-text">
              <ExclamationCircleOutlined aria-hidden="true" />
              配置待确认
            </span>
          </Tooltip>
          <Button size="small" type="link" onClick={settings.reload}>
            重读
          </Button>
          <Button
            size="small"
            type="link"
            disabled={!settings.ready}
            onClick={() => void settings.change(type, null)}
          >
            清除
          </Button>
        </div>
      </div>
    )
  }

  const isOwnerFallback = source === 'owner' && configs.length === 0
  const isEmptyOwn = loaded && configs.length === 0 && !isOwnerFallback
  const placeholder = defaultConfig
    ? `默认：${formatConfigDisplay(defaultConfig)}`
    : isOwnerFallback
      ? '作者授权默认'
      : isEmptyOwn
        ? `未配置${typeLabel}`
        : '跟随默认'

  const tooltipTitle = isOwnerFallback
    ? `未配置本人${typeLabel}，留空将使用作者授权默认${typeLabel}并产生作者费用；如需自定义请点击右侧「模型配置」添加。`
    : isEmptyOwn
      ? `尚未配置${typeLabel}，点击右侧「模型配置」添加后点击刷新即可选用。`
      : selectedConfig
        ? formatConfigTooltip(`当前画布${typeLabel}`, selectedConfig)
        : defaultConfig
          ? formatConfigTooltip(`当前跟随默认${typeLabel}`, defaultConfig)
          : undefined

  const selectNode = (
    <Select<number>
      id={inputId}
      size="small"
      className="drama-canvas-model-select"
      allowClear
      showSearch
      popupMatchSelectWidth={false}
      optionFilterProp="searchText"
      loading={loadingCatalog}
      disabled={!settings.ready || (configs.length === 0 && selectedId === null)}
      placeholder={placeholder}
      value={selectedId ?? undefined}
      onChange={(next) => void settings.change(type, next ?? null)}
      options={configs.map((cfg) => ({
        value: cfg.id,
        label: formatConfigDisplay(cfg),
        searchText: `${cfg.name} ${cfg.model} ${PROVIDER_LABELS[cfg.provider] ?? cfg.provider}`,
        config: cfg,
      }))}
      optionRender={(option) => {
        const cfg = option.data.config as AIConfig
        return (
          <Space size={4}>
            <span>{cfg.name}</span>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {PROVIDER_LABELS[cfg.provider] ?? cfg.provider} · {cfg.model}
              {cfg.is_default ? ' · 默认' : ''}
            </Typography.Text>
          </Space>
        )
      }}
    />
  )

  return (
    <div className="drama-canvas-model-field" data-model-type={type}>
      <label className="drama-canvas-model-label" htmlFor={inputId}>
        {TYPE_ICONS[type]}
        <span>{typeLabel}</span>
      </label>
      {tooltipTitle ? (
        <Tooltip title={tooltipTitle}>
          <div className="drama-canvas-model-select-wrap">{selectNode}</div>
        </Tooltip>
      ) : (
        <div className="drama-canvas-model-select-wrap">{selectNode}</div>
      )}
    </div>
  )
}

export interface CanvasModelBarProps {
  settings: CanvasModelSettingsState
  aiConfigs: readonly AIConfig[]
  onRefresh?: () => Promise<void> | void
}

/** 画布顶部四类模型动态切换条：文本、图片、视频、音频/配音。 */
export default function CanvasModelBar({ settings, aiConfigs, onRefresh }: CanvasModelBarProps) {
  const loaded = useAIConfigStore((s) => s.loaded)
  const loadingCatalog = useAIConfigStore((s) => s.loading)

  const handleRefresh = () => {
    if (onRefresh) {
      void onRefresh()
    } else {
      settings.reload()
    }
  }

  return (
    <section className="drama-canvas-model-bar" aria-label="画布模型切换" aria-busy={settings.saving}>
      <div className="drama-canvas-model-bar-grid">
        <div className="drama-canvas-model-fields">
          {CANVAS_MODEL_TYPES.map((type) => (
            <CanvasModelSlot
              key={type}
              type={type}
              configs={aiConfigs.filter((cfg) => cfg.model_type === type)}
              loaded={loaded}
              loadingCatalog={loadingCatalog}
              settings={settings}
            />
          ))}
        </div>
        <div className="drama-canvas-model-bar-actions">
          {settings.saving && (
            <span className="drama-canvas-model-saving" role="status">
              <Spin size="small" />
              <span>保存中</span>
            </span>
          )}
          <Tooltip title="刷新模型列表与画布模型选择">
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={loadingCatalog}
              aria-label="刷新画布模型列表"
              onClick={handleRefresh}
            />
          </Tooltip>
          <Tooltip title="在新标签页管理模型配置">
            <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
              <Button size="small" icon={<SettingOutlined />} aria-label="管理模型配置">
                模型配置
              </Button>
            </Link>
          </Tooltip>
        </div>
      </div>
      {settings.error && (
        <Alert
          type="warning"
          showIcon
          className="drama-canvas-model-bar-error"
          message={settings.error}
          action={
            <Button size="small" onClick={settings.reload}>
              重新读取
            </Button>
          }
        />
      )}
    </section>
  )
}

import {
  AudioOutlined,
  ControlOutlined,
  ExclamationCircleOutlined,
  FileTextOutlined,
  PictureOutlined,
  ReloadOutlined,
  ScissorOutlined,
  SettingOutlined,
  SoundOutlined,
  ThunderboltOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { Alert, Badge, Button, Popover, Select, Space, Spin, Tooltip, Typography } from 'antd'
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { MODEL_TYPE_LABELS, PROVIDER_LABELS } from '../../../api/aiConfigs'
import type { AIConfig } from '../../../api/types'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import {
  CANVAS_MODEL_TYPES,
  type CanvasModelSlot as CanvasModelSlotKey,
  type CanvasModelType,
  type ImageToolSlot,
  type VideoToolSlot,
} from './canvasModels'
import type { CanvasModelSettingsState } from './useCanvasModelSettings'

const TYPE_ICONS: Record<CanvasModelType, ReactNode> = {
  text: <FileTextOutlined aria-hidden="true" />,
  image: <PictureOutlined aria-hidden="true" />,
  video: <VideoCameraOutlined aria-hidden="true" />,
  audio: <SoundOutlined aria-hidden="true" />,
  lip_sync: <AudioOutlined aria-hidden="true" />,
}

type SubSlotItem<S extends CanvasModelSlotKey> = { slot: S; label: string; hint: string }

const AUDIO_SUB_SLOTS: ReadonlyArray<SubSlotItem<'audio_bgm' | 'audio_sfx'>> = [
  {
    slot: 'audio_bgm',
    label: '配乐模型（BGM）',
    hint: '用于「BGM 配乐」模式；留空则自动跟随主「音频 / 配音」槽位。',
  },
  {
    slot: 'audio_sfx',
    label: '音效模型（SFX）',
    hint: '用于「SFX 音效」模式；留空则自动跟随主「音频 / 配音」槽位。',
  },
]

/** 图片槽位旁的专有后处理细分槽位（类型 image_tool），供图像工坊「专有后处理模型」引擎使用。 */
const IMAGE_TOOL_SUB_SLOTS: ReadonlyArray<SubSlotItem<ImageToolSlot>> = [
  {
    slot: 'image_remove_bg',
    label: '抠图模型',
    hint: '用于图像工坊「透明抠图」的专有引擎；留空时使用默认图像后处理模型，不回退图片主槽位。',
  },
  {
    slot: 'image_upscale',
    label: '超分模型',
    hint: '用于图像工坊「AI 超分」的专有引擎；留空时使用默认图像后处理模型，不回退图片主槽位。',
  },
]

/** 视频槽位旁的专有后处理细分槽位（类型 video_tool），供视频「画质增强」AI 超分与云端插帧使用。 */
const VIDEO_TOOL_SUB_SLOTS: ReadonlyArray<SubSlotItem<VideoToolSlot>> = [
  {
    slot: 'video_upscale',
    label: '超分模型（1080p / 4K）',
    hint: '用于视频「AI 超分」；留空时使用默认视频后处理模型，绝不回退视频生成主槽位。',
  },
  {
    slot: 'video_interpolate',
    label: '插帧模型（云端 60fps）',
    hint: '用于视频「云端专有插帧」；留空时使用默认视频后处理模型（本地 FFmpeg 插帧无需模型）。',
  },
]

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

function SubSlotSelector({
  slot,
  label,
  hint,
  configs,
  loadingCatalog,
  settings,
  placeholder,
}: {
  slot: CanvasModelSlotKey
  label: string
  hint: string
  configs: readonly AIConfig[]
  loadingCatalog: boolean
  settings: CanvasModelSettingsState
  placeholder: string
}) {
  const isUnavailable = settings.unavailable.includes(slot)
  const selectedId = settings.values?.[slot] ?? null
  const inputId = `drama-canvas-model-${slot}`

  return (
    <div className={`drama-canvas-audio-subslot${isUnavailable ? ' is-unavailable' : ''}`} data-model-slot={slot}>
      <label className="drama-canvas-audio-subslot-label" htmlFor={inputId}>
        {label}
      </label>
      {isUnavailable ? (
        <div id={inputId} className="drama-canvas-model-mismatch" role="status">
          <span className="drama-canvas-model-mismatch-text">
            <ExclamationCircleOutlined aria-hidden="true" />
            配置待确认
          </span>
          <Button size="small" type="link" onClick={settings.reload}>
            重读
          </Button>
          <Button
            size="small"
            type="link"
            disabled={!settings.ready}
            onClick={() => void settings.change(slot, null)}
          >
            清除
          </Button>
        </div>
      ) : (
        <Select<number>
          id={inputId}
          size="small"
          style={{ width: '100%' }}
          allowClear
          showSearch
          popupMatchSelectWidth={false}
          optionFilterProp="searchText"
          loading={loadingCatalog}
          disabled={!settings.ready || (configs.length === 0 && selectedId === null)}
          placeholder={placeholder}
          value={selectedId ?? undefined}
          onChange={(next) => void settings.change(slot, next ?? null)}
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
      )}
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
        {hint}
      </Typography.Text>
    </div>
  )
}

function ImageToolSubTrigger({
  toolConfigs,
  loadingCatalog,
  settings,
}: {
  toolConfigs: readonly AIConfig[]
  loadingCatalog: boolean
  settings: CanvasModelSettingsState
}) {
  const setCount = IMAGE_TOOL_SUB_SLOTS.filter((item) => settings.values?.[item.slot] != null).length
  const unavailable = IMAGE_TOOL_SUB_SLOTS.some((item) => settings.unavailable.includes(item.slot))
  const defaultTool = toolConfigs.find((cfg) => cfg.is_default) ?? null
  const ownerFallback = useAIModelSource('image_tool') === 'owner' && toolConfigs.length === 0
  const placeholder = defaultTool
    ? `默认：${formatConfigDisplay(defaultTool)}`
    : toolConfigs.length > 0
      ? '未指定（工坊内手动选择）'
      : ownerFallback
        ? '作者授权默认'
        : '未配置图像后处理模型'
  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      title="专有抠图 / 超分模型（可选）"
      content={
        <div className="drama-canvas-audio-subslots">
          {IMAGE_TOOL_SUB_SLOTS.map((item) => (
            <SubSlotSelector
              key={item.slot}
              slot={item.slot}
              label={item.label}
              hint={item.hint}
              configs={toolConfigs}
              loadingCatalog={loadingCatalog}
              settings={settings}
              placeholder={placeholder}
            />
          ))}
          {toolConfigs.length === 0 && ownerFallback && (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              未配置本人图像后处理模型，图像工坊专有引擎将使用作者授权默认模型并产生作者费用；如需自定义可前往{' '}
              <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                模型配置
              </Link>{' '}
              添加本人配置。
            </Typography.Text>
          )}
          {toolConfigs.length === 0 && !ownerFallback && (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              尚未添加「图像后处理」模型，可前往{' '}
              <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                模型配置
              </Link>{' '}
              添加 Stability AI 或自托管服务后点击刷新。
            </Typography.Text>
          )}
        </div>
      }
    >
      <Tooltip
        title={
          unavailable
            ? '抠图/超分专用模型配置待确认，点击查看并处理'
            : setCount > 0
              ? `已指定 ${setCount} 项抠图/超分专用模型`
              : '单独设置图像工坊专有抠图与 AI 超分模型（可选）'
        }
      >
        <Badge dot={unavailable || setCount > 0} status={unavailable ? 'warning' : 'processing'} size="small">
          <Button
            size="small"
            type="text"
            className="drama-canvas-audio-subslot-btn"
            data-subslot-trigger="image_tool"
            icon={unavailable ? <ExclamationCircleOutlined /> : <ScissorOutlined />}
            aria-label="配置专有抠图与超分模型"
          >
            抠图/超分
          </Button>
        </Badge>
      </Tooltip>
    </Popover>
  )
}

function VideoToolSubTrigger({
  videoToolConfigs,
  loadingCatalog,
  settings,
}: {
  videoToolConfigs: readonly AIConfig[]
  loadingCatalog: boolean
  settings: CanvasModelSettingsState
}) {
  const setCount = VIDEO_TOOL_SUB_SLOTS.filter((item) => settings.values?.[item.slot] != null).length
  const unavailable = VIDEO_TOOL_SUB_SLOTS.some((item) => settings.unavailable.includes(item.slot))
  const defaultTool = videoToolConfigs.find((cfg) => cfg.is_default) ?? null
  const ownerFallback = useAIModelSource('video_tool') === 'owner' && videoToolConfigs.length === 0
  const placeholder = defaultTool
    ? `默认：${formatConfigDisplay(defaultTool)}`
    : videoToolConfigs.length > 0
      ? '未指定（弹窗内手动选择）'
      : ownerFallback
        ? '作者授权默认'
        : '未配置视频后处理模型'
  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      title="视频超分 / 插帧模型（可选）"
      content={
        <div className="drama-canvas-audio-subslots">
          {VIDEO_TOOL_SUB_SLOTS.map((item) => (
            <SubSlotSelector
              key={item.slot}
              slot={item.slot}
              label={item.label}
              hint={item.hint}
              configs={videoToolConfigs}
              loadingCatalog={loadingCatalog}
              settings={settings}
              placeholder={placeholder}
            />
          ))}
          {videoToolConfigs.length === 0 && ownerFallback && (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              未配置本人视频后处理模型，云端超分/插帧将使用作者授权默认模型并产生作者费用；如需自定义可前往{' '}
              <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                模型配置
              </Link>{' '}
              添加本人配置。
            </Typography.Text>
          )}
          {videoToolConfigs.length === 0 && !ownerFallback && (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              尚未添加「视频后处理」模型，可前往{' '}
              <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                模型配置
              </Link>{' '}
              添加自托管或兼容视频后处理服务后点击刷新（本地 FFmpeg 60fps 插帧无需模型）。
            </Typography.Text>
          )}
        </div>
      }
    >
      <Tooltip
        title={
          unavailable
            ? '视频超分/插帧专用模型配置待确认，点击查看并处理'
            : setCount > 0
              ? `已指定 ${setCount} 项视频超分/插帧专用模型`
              : '单独设置视频 AI 超分与云端 60fps 插帧模型（可选）'
        }
      >
        <Badge dot={unavailable || setCount > 0} status={unavailable ? 'warning' : 'processing'} size="small">
          <Button
            size="small"
            type="text"
            className="drama-canvas-audio-subslot-btn"
            data-subslot-trigger="video_tool"
            icon={unavailable ? <ExclamationCircleOutlined /> : <ThunderboltOutlined />}
            aria-label="配置视频超分与插帧模型"
          >
            超分/插帧
          </Button>
        </Badge>
      </Tooltip>
    </Popover>
  )
}

function CanvasModelSlot({
  type,
  configs,
  toolConfigs,
  videoToolConfigs,
  loaded,
  loadingCatalog,
  settings,
}: {
  type: CanvasModelType
  configs: readonly AIConfig[]
  /** 图像后处理（image_tool）配置，仅图片槽位旁的「抠图/超分」细分弹层使用 */
  toolConfigs: readonly AIConfig[]
  /** 视频后处理（video_tool）配置，仅视频槽位旁的「超分/插帧」细分弹层使用 */
  videoToolConfigs: readonly AIConfig[]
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

  const audioSubCount =
    type === 'audio'
      ? Number(settings.values?.audio_bgm != null) + Number(settings.values?.audio_sfx != null)
      : 0
  const audioSubUnavailable =
    type === 'audio' &&
    (settings.unavailable.includes('audio_bgm') || settings.unavailable.includes('audio_sfx'))

  const subSlotTrigger =
    type === 'audio' ? (
      <Popover
        trigger="click"
        placement="bottomRight"
        title="按音频模式细分模型（可选）"
        content={
          <div className="drama-canvas-audio-subslots">
            {AUDIO_SUB_SLOTS.map((item) => (
              <SubSlotSelector
                key={item.slot}
                slot={item.slot}
                label={item.label}
                hint={item.hint}
                configs={configs}
                loadingCatalog={loadingCatalog}
                settings={settings}
                placeholder="跟随音频主槽位"
              />
            ))}
          </div>
        }
      >
        <Tooltip
          title={
            audioSubUnavailable
              ? '配乐/音效细分模型配置待确认，点击查看并处理'
              : audioSubCount > 0
                ? `已独立指定 ${audioSubCount} 项配乐/音效模型`
                : '单独设置 BGM 配乐与 SFX 音效模型（可选）'
          }
        >
          <Badge
            dot={audioSubUnavailable || audioSubCount > 0}
            status={audioSubUnavailable ? 'warning' : 'processing'}
            size="small"
          >
            <Button
              size="small"
              type="text"
              className="drama-canvas-audio-subslot-btn"
              icon={audioSubUnavailable ? <ExclamationCircleOutlined /> : <ControlOutlined />}
              aria-label="配置配乐与音效专用模型"
            >
              配乐/音效
            </Button>
          </Badge>
        </Tooltip>
      </Popover>
    ) : type === 'image' ? (
      <ImageToolSubTrigger toolConfigs={toolConfigs} loadingCatalog={loadingCatalog} settings={settings} />
    ) : type === 'video' ? (
      <VideoToolSubTrigger
        videoToolConfigs={videoToolConfigs}
        loadingCatalog={loadingCatalog}
        settings={settings}
      />
    ) : null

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
        {subSlotTrigger}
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
      {subSlotTrigger}
    </div>
  )
}

export interface CanvasModelBarProps {
  settings: CanvasModelSettingsState
  aiConfigs: readonly AIConfig[]
  onRefresh?: () => Promise<void> | void
}

/** 画布顶部模型动态切换条：文本、图片（含抠图/超分细分）、视频（含超分/插帧细分）、音频/配音（含配乐/音效细分）、对口型。 */
export default function CanvasModelBar({ settings, aiConfigs, onRefresh }: CanvasModelBarProps) {
  const loaded = useAIConfigStore((s) => s.loaded)
  const loadingCatalog = useAIConfigStore((s) => s.loading)
  const toolConfigs = aiConfigs.filter((cfg) => cfg.model_type === 'image_tool')
  const videoToolConfigs = aiConfigs.filter((cfg) => cfg.model_type === 'video_tool')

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
              toolConfigs={toolConfigs}
              videoToolConfigs={videoToolConfigs}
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

import { ReloadOutlined, SettingOutlined } from '@ant-design/icons'
import { Alert, App, Button, Select, Space, Tooltip, Typography } from 'antd'
import { Link } from 'react-router-dom'
import { PROVIDER_LABELS } from '../../../api/aiConfigs'
import { errorMessage } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { useAIConfigStore } from '../../../stores/aiConfigs'

export interface CanvasImageModelPickerProps {
  value: number | null
  onChange: (nextId: number | null) => void
  imageConfigs: readonly AIConfig[]
  canvasImageConfigId?: number | null
  disabled?: boolean
  label?: string
  /**
   * image = 图片生成模型（默认）；image_tool = 图像后处理模型（本人有配置时跟随子槽位 / 本人默认，未选择须手动指定；
   * 协作者未配置本人模型且作品授权时留空使用作者授权默认图像后处理模型）
   */
  modelType?: 'image' | 'image_tool'
}

/**
 * 摄影与图像编辑弹窗共用的图片模型选择器：
 * 支持手动选择/切换任意已配置图片模型、清空跟随画布/默认模型、一键刷新配置列表，以及新标签跳转 `/settings/ai` 新增或修改模型配置。
 */
export default function CanvasImageModelPicker({
  value,
  onChange,
  imageConfigs,
  canvasImageConfigId = null,
  disabled = false,
  label = '图片模型：',
  modelType = 'image',
}: CanvasImageModelPickerProps) {
  const { message } = App.useApp()
  const loading = useAIConfigStore((s) => s.loading)
  const loadConfigs = useAIConfigStore((s) => s.load)
  const modelSource = useAIModelSource(modelType)
  const isTool = modelType === 'image_tool'
  const typeLabel = isTool ? '图像后处理模型' : '图片模型'

  const canvasConfig =
    canvasImageConfigId != null ? (imageConfigs.find((cfg) => cfg.id === canvasImageConfigId) ?? null) : null
  const defaultConfig = imageConfigs.find((cfg) => cfg.is_default) ?? null
  const isMissingSelected = value != null && !imageConfigs.some((cfg) => cfg.id === value)

  const placeholder = canvasConfig
    ? `跟随画布模型：${canvasConfig.name}（${canvasConfig.model}）`
    : defaultConfig
      ? `跟随默认：${defaultConfig.name}（${defaultConfig.model}）`
      : modelSource === 'owner'
        ? `跟随作者授权默认${typeLabel}`
        : isTool
          ? '请选择图像后处理模型'
          : '跟随默认图片模型（或手动选择）'

  const handleRefresh = async () => {
    try {
      await loadConfigs(true)
      message.success('已刷新最新模型配置')
    } catch (err) {
      message.error(errorMessage(err))
    }
  }

  return (
    <div className="drama-canvas-model-picker">
      <div className="drama-canvas-model-picker-row">
        <Typography.Text style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{label}</Typography.Text>
        <Select<number>
          size="small"
          className="drama-canvas-model-picker-select"
          allowClear
          showSearch
          optionFilterProp="searchText"
          loading={loading}
          disabled={disabled}
          placeholder={placeholder}
          value={isMissingSelected ? undefined : (value ?? undefined)}
          onChange={(next) => onChange(next ?? null)}
          options={imageConfigs.map((cfg) => ({
            value: cfg.id,
            searchText: `${cfg.name} ${cfg.model} ${PROVIDER_LABELS[cfg.provider] ?? cfg.provider}`,
            label: `${cfg.name}（${PROVIDER_LABELS[cfg.provider] ?? cfg.provider} · ${cfg.model}）${cfg.is_default ? ' · 默认' : ''}`,
          }))}
        />
        <Space size={4} className="drama-canvas-model-picker-actions">
          <Tooltip title={`从服务端重新读取最新${typeLabel}配置`}>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              disabled={disabled}
              aria-label={`刷新${typeLabel}列表`}
              onClick={() => void handleRefresh()}
            >
              刷新
            </Button>
          </Tooltip>
          <Tooltip title={`在新标签页打开模型配置页，新增或修改${typeLabel}参数`}>
            <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
              <Button size="small" icon={<SettingOutlined />} disabled={disabled}>
                修改模型
              </Button>
            </Link>
          </Tooltip>
        </Space>
      </div>

      {isMissingSelected && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 6 }}
          message={
            isTool
              ? '所选图像后处理模型已删除，请重新选择或切回默认'
              : '当前节点原绑定的图片模型已删除，请重新选择或切回默认模型'
          }
          action={
            <Button size="small" disabled={disabled} onClick={() => onChange(null)}>
              改用默认模型
            </Button>
          }
        />
      )}

      {imageConfigs.length === 0 && modelSource !== 'owner' && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 6 }}
          message={`尚未配置可用的${typeLabel}`}
          description={
            <span>
              请先点击右侧「修改模型」前往{' '}
              <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                模型配置
              </Link>{' '}
              添加{typeLabel}，完成后点击「刷新」即可选用。
            </span>
          }
        />
      )}

      {imageConfigs.length === 0 && modelSource === 'owner' && (
        <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 4 }}>
          未配置本人{typeLabel}，留空时将使用作者授权默认{typeLabel}并产生作者费用；如需自定义可点击「修改模型」添加本人配置。
        </Typography.Text>
      )}
    </div>
  )
}

import { BulbOutlined } from '@ant-design/icons'
import { Alert, Button, Input, Modal, Radio, Select, Space, Typography } from 'antd'
import { useState } from 'react'
import { errorMessage } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import CanvasImageModelPicker from './CanvasImageModelPicker'
import CanvasLightingControls from './CanvasLightingControls'
import {
  checkImageModelCapability,
  cloneLightingSettings,
  createDefaultLightingSettings,
  hasActiveLight,
  resolveSelectedImageModel,
} from './lighting'
import type { CanvasImageEditRequest, CanvasLightingSettings, CanvasNode, ImageAspectRatio } from './types'

const ASPECT_RATIO_OPTIONS: ReadonlyArray<{ value: ImageAspectRatio | 'auto'; label: string }> = [
  { value: 'auto', label: '自动继承源图画幅（推荐）' },
  { value: '16:9', label: '16:9 横屏电影' },
  { value: '9:16', label: '9:16 竖屏短剧' },
  { value: '1:1', label: '1:1 正方形' },
  { value: '4:3', label: '4:3 经典银幕' },
  { value: '3:4', label: '3:4 竖版肖像' },
]

export interface CanvasLightingModalProps {
  open: boolean
  node: CanvasNode
  hasImage: boolean
  canEdit: boolean
  canGenerate: boolean
  imageConfigs: readonly AIConfig[]
  canvasImageConfigId?: number | null
  onClose: () => void
  onSubmitRelight: (req: CanvasImageEditRequest) => Promise<void>
  onSaveNodeLighting?: (lighting: CanvasLightingSettings | null, aiConfigId?: number | null) => void
}

export default function CanvasLightingModal({
  open,
  node,
  hasImage,
  canEdit,
  canGenerate,
  imageConfigs,
  canvasImageConfigId = null,
  onClose,
  onSubmitRelight,
  onSaveNodeLighting,
}: CanvasLightingModalProps) {
  const isRef = node.ref_type != null
  const [lighting, setLighting] = useState<CanvasLightingSettings>(() =>
    node.settings.lighting
      ? cloneLightingSettings(node.settings.lighting)
      : createDefaultLightingSettings('rembrandt'),
  )
  const [selectedConfigId, setSelectedConfigId] = useState<number | null>(node.settings.ai_config_id ?? null)
  const [aspectChoice, setAspectChoice] = useState<ImageAspectRatio | 'auto'>('auto')
  const [outputMode, setOutputMode] = useState<'new_version' | 'new_node'>(isRef ? 'new_node' : 'new_version')
  const [extraPrompt, setExtraPrompt] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const activeImageModel = resolveSelectedImageModel(selectedConfigId, imageConfigs, canvasImageConfigId)
  const effectiveRatio: ImageAspectRatio | null =
    aspectChoice === 'auto'
      ? (node.settings.aspect_ratio as ImageAspectRatio | undefined) ?? null
      : aspectChoice
  const capability = checkImageModelCapability(activeImageModel, {
    hasReferences: true,
    hasMask: false,
    aspectRatio: effectiveRatio,
  })
  const canRelight = hasImage && canGenerate && hasActiveLight(lighting)

  const handleRelight = async () => {
    setError('')
    if (!canRelight) return
    setSubmitting(true)
    try {
      await onSubmitRelight({
        mode: 'lighting',
        lighting: cloneLightingSettings(lighting),
        prompt: extraPrompt.trim(),
        output_mode: isRef ? 'new_node' : outputMode,
        ai_config_id: selectedConfigId,
        ...(aspectChoice !== 'auto' ? { aspect_ratio: aspectChoice } : {}),
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSaveOnly = () => {
    if (submitting || isRef || !canEdit || !onSaveNodeLighting) return
    const modelChanged = selectedConfigId !== (node.settings.ai_config_id ?? null)
    onSaveNodeLighting(cloneLightingSettings(lighting), modelChanged ? selectedConfigId : undefined)
    onClose()
  }

  const handleClearLighting = () => {
    if (submitting || isRef || !canEdit || !onSaveNodeLighting) return
    onSaveNodeLighting(null)
    onClose()
  }

  return (
    <Modal
      open={open}
      title={
        <span>
          <BulbOutlined /> 电影灯光控制器（Relight / 布光预设）
        </span>
      }
      width={760}
      closable={!submitting}
      maskClosable={!submitting}
      keyboard={!submitting}
      onCancel={() => {
        if (!submitting) onClose()
      }}
      footer={
        <div className="drama-canvas-lighting-footer">
          <Space size={8}>
            {!isRef && canEdit && onSaveNodeLighting && (
              <>
                <Button disabled={submitting || !hasActiveLight(lighting)} onClick={handleSaveOnly}>
                  仅保存布光到节点
                </Button>
                {node.settings.lighting && (
                  <Button danger disabled={submitting} onClick={handleClearLighting}>
                    清除布光
                  </Button>
                )}
              </>
            )}
          </Space>
          <Space size={8}>
            <Button disabled={submitting} onClick={onClose}>
              取消
            </Button>
            <Button
              type="primary"
              loading={submitting}
              disabled={!canRelight}
              onClick={() => void handleRelight()}
            >
              发起电影重打光
            </Button>
          </Space>
        </div>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}

        <CanvasImageModelPicker
          value={selectedConfigId}
          onChange={setSelectedConfigId}
          imageConfigs={imageConfigs}
          canvasImageConfigId={canvasImageConfigId}
          disabled={submitting}
        />

        {!hasImage && (
          <Alert
            type="info"
            showIcon
            message="该图片节点尚无成图：您可以先点击「仅保存布光到节点」，普通生图时会自动注入电影布光指令；出图后可随时再次打开执行 Relight 重打光。"
          />
        )}

        {hasImage && !capability.ok && (
          <Alert
            type="warning"
            showIcon
            message={capability.reason}
            action={
              capability.suggestSquare ? (
                <Button size="small" onClick={() => setAspectChoice('1:1')}>
                  切换为 1:1
                </Button>
              ) : undefined
            }
          />
        )}

        <CanvasLightingControls value={lighting} onChange={setLighting} disabled={submitting} />

        <div className="drama-canvas-lighting-options-row">
          <Space size={8} wrap>
            <Typography.Text style={{ fontSize: 12 }}>重打光画幅：</Typography.Text>
            <Select<ImageAspectRatio | 'auto'>
              size="small"
              style={{ width: 200 }}
              disabled={submitting}
              value={aspectChoice}
              onChange={setAspectChoice}
              options={ASPECT_RATIO_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            />
          </Space>

          <Space size={8} wrap>
            <Typography.Text style={{ fontSize: 12 }}>输出方式：</Typography.Text>
            {isRef ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                引用节点只读，将自动派生新图片节点并建立参考连线
              </Typography.Text>
            ) : (
              <Radio.Group
                size="small"
                disabled={submitting}
                value={outputMode}
                onChange={(e) => setOutputMode(e.target.value)}
                options={[
                  { value: 'new_version', label: '本节点新版本' },
                  { value: 'new_node', label: '派生新节点' },
                ]}
              />
            )}
          </Space>
        </div>

        <Input
          disabled={submitting}
          value={extraPrompt}
          onChange={(e) => setExtraPrompt(e.target.value)}
          placeholder="可选：补充布光质感与氛围要求（例如：雨夜湿润皮肤高光、空气丁达尔光束）…"
        />
      </Space>
    </Modal>
  )
}

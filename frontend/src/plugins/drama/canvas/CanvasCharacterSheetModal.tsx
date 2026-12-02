import { IdcardOutlined } from '@ant-design/icons'
import { Alert, Button, Input, Modal, Radio, Select, Space, Typography } from 'antd'
import { useState } from 'react'
import { errorMessage } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import CanvasImageModelPicker from './CanvasImageModelPicker'
import {
  DEFAULT_EXPRESSION_LABELS,
  checkImageModelCapability,
  resolveSelectedImageModel,
} from './lighting'
import type {
  CanvasCharacterSheetRequest,
  CanvasNode,
  CharacterSheetMode,
  ImageAspectRatio,
} from './types'

const EXPRESSION_PRESETS: ReadonlyArray<{ label: string; values: readonly [string, string, string, string] }> = [
  { label: '经典四情', values: ['平静', '喜悦', '愤怒', '悲伤'] },
  { label: '悬疑微表情', values: ['警觉', '冷笑', '震惊', '凝思'] },
  { label: '甜宠情绪', values: ['温柔', '害羞', '委屈', '惊喜'] },
]

const RATIO_OPTIONS: ReadonlyArray<{ value: ImageAspectRatio; label: string }> = [
  { value: '16:9', label: '16:9 宽屏（推荐三视图）' },
  { value: '1:1', label: '1:1 正方形（推荐 2×2 表情表 / GPT Image）' },
  { value: '4:3', label: '4:3 经典横版' },
  { value: '3:4', label: '3:4 竖版' },
  { value: '9:16', label: '9:16 竖屏' },
]

export interface CanvasCharacterSheetModalProps {
  open: boolean
  node: CanvasNode
  imageConfigs: readonly AIConfig[]
  canvasImageConfigId?: number | null
  onClose: () => void
  onSubmit: (req: CanvasCharacterSheetRequest) => Promise<void>
}

export default function CanvasCharacterSheetModal({
  open,
  node,
  imageConfigs,
  canvasImageConfigId = null,
  onClose,
  onSubmit,
}: CanvasCharacterSheetModalProps) {
  const isRef = node.ref_type != null
  const [selectedConfigId, setSelectedConfigId] = useState<number | null>(node.settings.ai_config_id ?? null)
  const [sheetType, setSheetType] = useState<CharacterSheetMode>('turnaround_3view')
  const [aspectRatio, setAspectRatio] = useState<ImageAspectRatio>('16:9')
  const [expressions, setExpressions] = useState<[string, string, string, string]>([
    DEFAULT_EXPRESSION_LABELS[0],
    DEFAULT_EXPRESSION_LABELS[1],
    DEFAULT_EXPRESSION_LABELS[2],
    DEFAULT_EXPRESSION_LABELS[3],
  ])
  const [outputMode, setOutputMode] = useState<'new_node' | 'new_version'>('new_node')
  const [extraPrompt, setExtraPrompt] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const activeImageModel = resolveSelectedImageModel(selectedConfigId, imageConfigs, canvasImageConfigId)
  const capability = checkImageModelCapability(activeImageModel, {
    hasReferences: true,
    hasMask: false,
    aspectRatio,
  })

  const handleModeChange = (mode: CharacterSheetMode) => {
    setSheetType(mode)
    setAspectRatio(mode === 'turnaround_3view' ? '16:9' : '1:1')
    setError('')
  }

  const handleConfirm = async () => {
    setError('')
    let cleanedExpressions: [string, string, string, string] | undefined
    if (sheetType === 'expression_2x2') {
      const trimmed = expressions.map((item) => item.trim())
      if (trimmed.some((item) => !item)) {
        setError('请完整填写 4 个表情标签，不能为空')
        return
      }
      cleanedExpressions = [trimmed[0], trimmed[1], trimmed[2], trimmed[3]]
    }
    setSubmitting(true)
    try {
      await onSubmit({
        sheet_type: sheetType,
        aspect_ratio: aspectRatio,
        output_mode: isRef ? 'new_node' : outputMode,
        prompt: extraPrompt.trim(),
        ai_config_id: selectedConfigId,
        ...(cleanedExpressions ? { expressions: cleanedExpressions } : {}),
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      title={
        <span>
          <IdcardOutlined /> 一键角色三视图与多表情设定表
        </span>
      }
      width={620}
      okText={sheetType === 'turnaround_3view' ? '生成正/侧/背三视图' : '生成 2×2 多表情设定表'}
      cancelText="取消"
      confirmLoading={submitting}
      closable={!submitting}
      maskClosable={!submitting}
      keyboard={!submitting}
      cancelButtonProps={{ disabled: submitting }}
      onCancel={() => {
        if (!submitting) onClose()
      }}
      onOk={() => void handleConfirm()}
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}

        <CanvasImageModelPicker
          value={selectedConfigId}
          onChange={setSelectedConfigId}
          imageConfigs={imageConfigs}
          canvasImageConfigId={canvasImageConfigId}
          disabled={submitting}
        />

        {isRef && node.ref_type === 'look' && !node.reference?.media_object_id && (
          <Alert
            type="info"
            showIcon
            message="当前造型尚无专属定妆图，生成时将自动回退使用该角色的默认造型图作为一致性参考。"
          />
        )}

        {!capability.ok && (
          <Alert
            type="warning"
            showIcon
            message={capability.reason}
            action={
              capability.suggestSquare ? (
                <Button size="small" onClick={() => setAspectRatio('1:1')}>
                  切换为 1:1
                </Button>
              ) : undefined
            }
          />
        )}

        <div>
          <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
            设定表模式
          </Typography.Text>
          <Radio.Group
            disabled={submitting}
            value={sheetType}
            onChange={(e) => handleModeChange(e.target.value as CharacterSheetMode)}
            style={{ width: '100%' }}
          >
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Radio value="turnaround_3view">
                <strong>正 / 侧 / 背角色全身三视图（3×1 无边框）</strong>
                <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                  自动装配角色一致性与均匀三等分棚拍提示词；出图后可一键零串栏拆分为 3 张独立视角参考节点
                </Typography.Text>
              </Radio>
              <Radio value="expression_2x2">
                <strong>2×2 多表情特写设定表（4 格无边框）</strong>
                <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                  生成同一人物 4 种标准微表情近景特写；出图后可一键拆分为 4 张表情参考节点供分镜复用
                </Typography.Text>
              </Radio>
            </Space>
          </Radio.Group>
        </div>

        {sheetType === 'expression_2x2' && (
          <div className="drama-canvas-sheet-expr-box">
            <div className="drama-canvas-sheet-expr-header">
              <Typography.Text strong style={{ fontSize: 12 }}>
                自定义 4 格表情标签（左上 / 右上 / 左下 / 右下）
              </Typography.Text>
              <Space size={4} wrap>
                {EXPRESSION_PRESETS.map((preset) => (
                  <Button
                    key={preset.label}
                    size="small"
                    type="link"
                    disabled={submitting}
                    style={{ paddingInline: 4 }}
                    onClick={() =>
                      setExpressions([preset.values[0], preset.values[1], preset.values[2], preset.values[3]])
                    }
                  >
                    {preset.label}
                  </Button>
                ))}
              </Space>
            </div>
            <div className="drama-canvas-sheet-expr-grid">
              {expressions.map((val, idx) => (
                <Input
                  key={idx}
                  size="small"
                  maxLength={32}
                  disabled={submitting}
                  addonBefore={['左上', '右上', '左下', '右下'][idx]}
                  value={val}
                  onChange={(e) => {
                    const next: [string, string, string, string] = [...expressions] as [string, string, string, string]
                    next[idx] = e.target.value
                    setExpressions(next)
                  }}
                />
              ))}
            </div>
          </div>
        )}

        <div className="drama-canvas-lighting-options-row">
          <Space size={8} wrap>
            <Typography.Text style={{ fontSize: 12 }}>生成画幅：</Typography.Text>
            <Select<ImageAspectRatio>
              size="small"
              style={{ width: 230 }}
              disabled={submitting}
              value={aspectRatio}
              onChange={setAspectRatio}
              options={RATIO_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            />
          </Space>

          <Space size={8} wrap>
            <Typography.Text style={{ fontSize: 12 }}>输出方式：</Typography.Text>
            {isRef ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                派生新设定表图片节点
              </Typography.Text>
            ) : (
              <Radio.Group
                size="small"
                disabled={submitting}
                value={outputMode}
                onChange={(e) => setOutputMode(e.target.value)}
                options={[
                  { value: 'new_node', label: '派生新节点' },
                  { value: 'new_version', label: '本节点新版本' },
                ]}
              />
            )}
          </Space>
        </div>

        <Input.TextArea
          rows={2}
          disabled={submitting}
          value={extraPrompt}
          onChange={(e) => setExtraPrompt(e.target.value)}
          placeholder="可选：补充服饰材质、道具或姿态细节（例如：强调背后长发发簪结构、腰间玉佩）…"
        />
      </Space>
    </Modal>
  )
}

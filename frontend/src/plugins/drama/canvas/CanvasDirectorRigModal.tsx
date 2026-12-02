import { BulbOutlined, CameraOutlined } from '@ant-design/icons'
import { Alert, Button, Input, Modal, Radio, Slider, Space, Switch, Typography } from 'antd'
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { errorMessage } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import { usePalette } from '../../../theme/usePalette'
import CanvasImageModelPicker from './CanvasImageModelPicker'
import CanvasLightingControls from './CanvasLightingControls'
import {
  checkImageModelCapability,
  cloneLightingSettings,
  createDefaultLightingSettings,
  hasActiveLight,
  resolveSelectedImageModel,
} from './lighting'
import { describeCameraRig } from './model'
import type { CanvasImageEditRequest, CanvasLightingSettings, CanvasNode, FocalLengthKey, ShotSizeKey } from './types'

const SHOT_SIZE_OPTIONS: ReadonlyArray<{ value: ShotSizeKey; label: string }> = [
  { value: 'extreme_wide', label: '大远景' },
  { value: 'wide', label: '全景' },
  { value: 'medium', label: '中景' },
  { value: 'close_up', label: '近景特写' },
  { value: 'extreme_close_up', label: '大特写' },
]

const FOCAL_OPTIONS: ReadonlyArray<{ value: FocalLengthKey; label: string }> = [
  { value: '24mm', label: '24mm 广角' },
  { value: '35mm', label: '35mm 叙事' },
  { value: '50mm', label: '50mm 标准' },
  { value: '85mm', label: '85mm 长焦' },
]

const PRESETS: ReadonlyArray<{
  label: string
  yaw: number
  pitch: number
  shotSize: ShotSizeKey
  focal: FocalLengthKey
}> = [
  { label: '正面特写', yaw: 0, pitch: 0, shotSize: 'close_up', focal: '85mm' },
  { label: '左前 45°', yaw: -45, pitch: 5, shotSize: 'medium', focal: '50mm' },
  { label: '右侧 90°', yaw: 90, pitch: 0, shotSize: 'medium', focal: '50mm' },
  { label: '低机位仰拍', yaw: 15, pitch: -30, shotSize: 'wide', focal: '24mm' },
  { label: '高空鸟瞰', yaw: 0, pitch: 50, shotSize: 'extreme_wide', focal: '24mm' },
  { label: '过肩背拍', yaw: 145, pitch: 8, shotSize: 'medium', focal: '35mm' },
]

export interface CanvasDirectorRigModalProps {
  open: boolean
  node: CanvasNode
  imageConfigs: readonly AIConfig[]
  canvasImageConfigId?: number | null
  onClose: () => void
  onSubmit: (req: CanvasImageEditRequest) => Promise<void>
}

export default function CanvasDirectorRigModal({
  open,
  node,
  imageConfigs,
  canvasImageConfigId = null,
  onClose,
  onSubmit,
}: CanvasDirectorRigModalProps) {
  const palette = usePalette()
  const isRef = node.ref_type != null
  const [selectedConfigId, setSelectedConfigId] = useState<number | null>(node.settings.ai_config_id ?? null)
  const [yaw, setYaw] = useState(-35)
  const [pitch, setPitch] = useState(8)
  const [shotSize, setShotSize] = useState<ShotSizeKey>('medium')
  const [focal, setFocal] = useState<FocalLengthKey>('50mm')
  const [keepSubject, setKeepSubject] = useState(true)
  const [enableLighting, setEnableLighting] = useState(false)
  const [lighting, setLighting] = useState<CanvasLightingSettings>(() =>
    node.settings.lighting
      ? cloneLightingSettings(node.settings.lighting)
      : createDefaultLightingSettings('rembrandt'),
  )
  const [extraPrompt, setExtraPrompt] = useState('')
  const [outputMode, setOutputMode] = useState<'new_version' | 'new_node'>('new_node')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const svgRef = useRef<SVGSVGElement | null>(null)
  const draggingRef = useRef(false)

  // 220×220 极坐标轨道图：角度 = yaw（0° 在底部正前方），半径 = 俯仰映射
  const cx = 110
  const cy = 110
  const maxR = 82
  const minR = 26
  const pitchNorm = (60 - pitch) / 105 // -45° -> 外环，+60° -> 内环（越靠近头顶俯拍）
  const camR = minR + pitchNorm * (maxR - minR)
  const rad = ((90 - yaw) * Math.PI) / 180
  const camX = cx + Math.cos(rad) * camR
  const camY = cy + Math.sin(rad) * camR

  const updateFromPointer = (event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * 220 - cx
    const y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * 220 - cy
    const angleDeg = (Math.atan2(y, x) * 180) / Math.PI
    let nextYaw = Math.round(90 - angleDeg)
    if (nextYaw > 180) nextYaw -= 360
    if (nextYaw < -180) nextYaw += 360
    const dist = Math.hypot(x, y)
    const clampedR = Math.max(minR, Math.min(maxR, dist))
    const nextPitch = Math.round(60 - ((clampedR - minR) / (maxR - minR)) * 105)
    setYaw(Math.max(-180, Math.min(180, nextYaw)))
    setPitch(Math.max(-45, Math.min(60, nextPitch)))
  }

  const activeImageModel = resolveSelectedImageModel(selectedConfigId, imageConfigs, canvasImageConfigId)
  const rigCapability = checkImageModelCapability(activeImageModel, {
    hasReferences: true,
    hasMask: false,
  })

  const handleConfirm = async () => {
    setError('')
    if (enableLighting && !hasActiveLight(lighting)) {
      setError('已开启叠加电影布光，至少需要启用一盏光强大于 0% 的光源')
      return
    }
    setSubmitting(true)
    try {
      await onSubmit({
        mode: 'camera_angle',
        yaw,
        pitch,
        shot_size: shotSize,
        focal,
        keep_subject: keepSubject,
        prompt: extraPrompt.trim(),
        output_mode: isRef ? 'new_node' : outputMode,
        ai_config_id: selectedConfigId,
        ...(enableLighting ? { lighting: cloneLightingSettings(lighting) } : {}),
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
          <CameraOutlined /> 3D 导演机位台
        </span>
      }
      width={enableLighting ? 760 : 680}
      okText={enableLighting ? '按当前机位与电影布光重拍' : '按当前机位重拍'}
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
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}

        <CanvasImageModelPicker
          value={selectedConfigId}
          onChange={setSelectedConfigId}
          imageConfigs={imageConfigs}
          canvasImageConfigId={canvasImageConfigId}
          disabled={submitting}
        />

        {!rigCapability.ok && <Alert type="warning" showIcon message={rigCapability.reason} />}

        <div className="drama-canvas-rig-presets">
          {PRESETS.map((p) => (
            <Button
              key={p.label}
              size="small"
              onClick={() => {
                setYaw(p.yaw)
                setPitch(p.pitch)
                setShotSize(p.shotSize)
                setFocal(p.focal)
              }}
            >
              {p.label}
            </Button>
          ))}
        </div>

        <div className="drama-canvas-rig-grid">
          <div className="drama-canvas-rig-dial-box">
            <svg
              ref={svgRef}
              viewBox="0 0 220 220"
              className="drama-canvas-rig-svg"
              aria-label="3D 摄像机环绕轨道控制器"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                draggingRef.current = true
                updateFromPointer(e)
              }}
              onPointerMove={(e) => {
                if (draggingRef.current) updateFromPointer(e)
              }}
              onPointerUp={() => {
                draggingRef.current = false
              }}
            >
              <circle cx={cx} cy={cy} r={82} fill="none" stroke={palette.grid} strokeWidth={1.5} strokeDasharray="4 4" />
              <circle cx={cx} cy={cy} r={54} fill="none" stroke={palette.grid} strokeWidth={1} />
              <circle cx={cx} cy={cy} r={26} fill="none" stroke={palette.grid} strokeWidth={1} strokeDasharray="2 3" />
              <line x1={cx} y1={18} x2={cx} y2={202} stroke={palette.grid} strokeWidth={1} />
              <line x1={18} y1={cy} x2={202} y2={cy} stroke={palette.grid} strokeWidth={1} />
              <text x={cx} y={14} textAnchor="middle" fontSize="10" fill={palette.textSecondary}>
                背面 180°
              </text>
              <text x={cx} y={214} textAnchor="middle" fontSize="10" fill={palette.textSecondary}>
                正面 0°
              </text>
              <text x={14} y={cy + 3} textAnchor="start" fontSize="10" fill={palette.textSecondary}>
                左
              </text>
              <text x={206} y={cy + 3} textAnchor="end" fontSize="10" fill={palette.textSecondary}>
                右
              </text>

              {/* 机位视线连线 */}
              <line x1={camX} y1={camY} x2={cx} y2={cy} stroke={palette.primary} strokeWidth={2} strokeDasharray="4 3" />
              {/* 中心主体 */}
              <circle cx={cx} cy={cy} r={11} fill={palette.surface} stroke={palette.text} strokeWidth={2} />
              <polygon points={`${cx - 4},${cy + 11} ${cx + 4},${cy + 11} ${cx},${cy + 17}`} fill={palette.text} />
              {/* 可拖拽虚拟摄像机 */}
              <circle cx={camX} cy={camY} r={10} fill={palette.primary} stroke={palette.nodeBg} strokeWidth={2.5} />
            </svg>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              拖拽蓝点调整环绕方位与俯仰高度
            </Typography.Text>
          </div>

          <div className="drama-canvas-rig-controls">
            <div className="drama-canvas-rig-summary">{describeCameraRig(yaw, pitch, shotSize, focal)}</div>

            <div>
              <Typography.Text style={{ fontSize: 12 }}>环绕方位角（Yaw）：{yaw}°</Typography.Text>
              <Slider min={-180} max={180} value={yaw} onChange={setYaw} />
            </div>

            <div>
              <Typography.Text style={{ fontSize: 12 }}>俯仰高度角（Pitch）：{pitch}°</Typography.Text>
              <Slider min={-45} max={60} value={pitch} onChange={setPitch} />
            </div>

            <div>
              <Typography.Text style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>景别构图</Typography.Text>
              <Radio.Group
                size="small"
                optionType="button"
                value={shotSize}
                onChange={(e) => setShotSize(e.target.value)}
                options={SHOT_SIZE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              />
            </div>

            <div>
              <Typography.Text style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>电影焦段</Typography.Text>
              <Radio.Group
                size="small"
                optionType="button"
                value={focal}
                onChange={(e) => setFocal(e.target.value)}
                options={FOCAL_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              />
            </div>

            <Space align="center">
              <Switch size="small" checked={keepSubject} onChange={setKeepSubject} />
              <Typography.Text style={{ fontSize: 12 }}>锁定主体人物面容、服饰与光影一致</Typography.Text>
            </Space>
          </div>
        </div>

        <div className="drama-canvas-rig-lighting-toggle">
          <Space align="center">
            <Switch size="small" disabled={submitting} checked={enableLighting} onChange={setEnableLighting} />
            <Typography.Text strong style={{ fontSize: 12 }}>
              <BulbOutlined /> 叠加电影布光控制（同时重塑机位与三点光影）
            </Typography.Text>
          </Space>
          {enableLighting && (
            <div style={{ marginTop: 10 }}>
              <CanvasLightingControls
                value={lighting}
                onChange={setLighting}
                disabled={submitting}
                compact
                showKeepSubject={false}
              />
            </div>
          )}
        </div>

        <Input
          disabled={submitting}
          value={extraPrompt}
          onChange={(e) => setExtraPrompt(e.target.value)}
          placeholder="可选：导演补充说明（例如：增加逆光发丝轮廓光、微微侧头回望）…"
        />

        <div className="drama-canvas-studio-output-bar">
          <Typography.Text strong>输出方式：</Typography.Text>
          <Radio.Group
            value={isRef ? 'new_node' : outputMode}
            disabled={isRef}
            onChange={(e) => setOutputMode(e.target.value)}
            options={[
              { value: 'new_node', label: '派生为新视角图片节点并连线（推荐）' },
              { value: 'new_version', label: '存为当前节点新版本' },
            ]}
          />
        </div>
      </Space>
    </Modal>
  )
}

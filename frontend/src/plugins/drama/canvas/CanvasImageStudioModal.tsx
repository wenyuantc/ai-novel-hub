import {
  BulbOutlined,
  ClearOutlined,
  ExpandOutlined,
  HighlightOutlined,
  ScissorOutlined,
  SwapOutlined,
  UndoOutlined,
  ZoomInOutlined,
} from '@ant-design/icons'
import { Alert, Button, Input, Modal, Radio, Slider, Space, Tabs, Typography } from 'antd'
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { buildUrl, errorMessage } from '../../../api/client'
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
import type { CanvasImageEditRequest, CanvasLightingSettings, CanvasNode, ImageAspectRatio, ImageEditMode } from './types'

type StudioTab = Exclude<ImageEditMode, 'camera_angle'>

interface Stroke {
  tool: 'brush' | 'eraser'
  radius: number
  points: Array<{ x: number; y: number }>
}

export interface CanvasImageStudioModalProps {
  open: boolean
  node: CanvasNode
  mediaObjectId: string
  imageConfigs: readonly AIConfig[]
  canvasImageConfigId?: number | null
  initialMode?: StudioTab
  onClose: () => void
  onSubmit: (req: CanvasImageEditRequest) => Promise<void>
}

export default function CanvasImageStudioModal({
  open,
  node,
  mediaObjectId,
  imageConfigs,
  canvasImageConfigId = null,
  initialMode = 'inpaint',
  onClose,
  onSubmit,
}: CanvasImageStudioModalProps) {
  const palette = usePalette()
  const isRef = node.ref_type != null
  const [tab, setTab] = useState<StudioTab>(initialMode)
  const [selectedConfigId, setSelectedConfigId] = useState<number | null>(node.settings.ai_config_id ?? null)
  const [prompt, setPrompt] = useState('')
  const [outputMode, setOutputMode] = useState<'new_version' | 'new_node'>(isRef ? 'new_node' : 'new_version')
  const [brushSize, setBrushSize] = useState(28)
  const [tool, setTool] = useState<'brush' | 'eraser'>('brush')
  const [inverted, setInverted] = useState(false)
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 640, h: 360 })

  // Outpaint 边距比例（0..0.5）
  const [padLeft, setPadLeft] = useState(0.2)
  const [padRight, setPadRight] = useState(0.2)
  const [padTop, setPadTop] = useState(0.0)
  const [padBottom, setPadBottom] = useState(0.0)

  // 电影布光参数（第 5 标签页 lighting）
  const [lighting, setLighting] = useState<CanvasLightingSettings>(() =>
    node.settings.lighting
      ? cloneLightingSettings(node.settings.lighting)
      : createDefaultLightingSettings('rembrandt'),
  )

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const drawingRef = useRef(false)
  const activeStrokeRef = useRef<Stroke | null>(null)

  const imgSrc = buildUrl('/media/' + encodeURIComponent(mediaObjectId))

  const redrawMask = useCallback(
    (list: Stroke[], isInverted: boolean) => {
      const canvas = maskCanvasRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.save()
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'

      if (isInverted) {
        ctx.fillStyle = palette.danger
        ctx.globalAlpha = 0.45
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        ctx.globalAlpha = 1
      }

      for (const stroke of list) {
        if (stroke.points.length === 0) continue
        const erase = isInverted ? stroke.tool === 'brush' : stroke.tool === 'eraser'
        ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over'
        ctx.strokeStyle = palette.danger
        ctx.fillStyle = palette.danger
        ctx.globalAlpha = erase ? 1 : 0.48
        ctx.lineWidth = stroke.radius * 2
        if (stroke.points.length === 1) {
          ctx.beginPath()
          ctx.arc(stroke.points[0].x, stroke.points[0].y, stroke.radius, 0, Math.PI * 2)
          ctx.fill()
        } else {
          ctx.beginPath()
          ctx.moveTo(stroke.points[0].x, stroke.points[0].y)
          for (let i = 1; i < stroke.points.length; i += 1) {
            ctx.lineTo(stroke.points[i].x, stroke.points[i].y)
          }
          ctx.stroke()
        }
      }
      ctx.restore()
    },
    [palette.danger],
  )

  useEffect(() => {
    redrawMask(strokes, inverted)
  }, [strokes, inverted, naturalSize, tab, redrawMask])

  const canvasCoords = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = maskCanvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const rect = canvas.getBoundingClientRect()
    const scaleX = canvas.width / Math.max(1, rect.width)
    const scaleY = canvas.height / Math.max(1, rect.height)
    return {
      x: (event.clientX - rect.left) * scaleX,
      y: (event.clientY - rect.top) * scaleY,
    }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    drawingRef.current = true
    const pt = canvasCoords(event)
    const stroke: Stroke = { tool, radius: brushSize / 2, points: [pt] }
    activeStrokeRef.current = stroke
    setStrokes((prev) => [...prev, stroke])
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !activeStrokeRef.current) return
    const pt = canvasCoords(event)
    activeStrokeRef.current.points.push(pt)
    redrawMask([...strokes.slice(0, -1), activeStrokeRef.current], inverted)
  }

  const onPointerUp = () => {
    if (!drawingRef.current) return
    drawingRef.current = false
    if (activeStrokeRef.current) {
      const done = { ...activeStrokeRef.current, points: [...activeStrokeRef.current.points] }
      activeStrokeRef.current = null
      setStrokes((prev) => [...prev.slice(0, -1), done])
    }
  }

  /** 将当前可见涂抹画布导出为标准 OpenAI 编辑蒙版 PNG（涂抹区 alpha=0，保留区 alpha=255）。 */
  const exportMaskDataUrl = (): string | null => {
    const view = maskCanvasRef.current
    if (!view || strokes.length === 0) return null
    const out = document.createElement('canvas')
    out.width = view.width
    out.height = view.height
    const octx = out.getContext('2d')
    if (!octx) return null
    // 先铺满不透明保护层，再把涂抹画布的有色区挖空为 alpha=0
    octx.fillStyle = palette.nodeBg
    octx.fillRect(0, 0, out.width, out.height)
    octx.globalCompositeOperation = 'destination-out'
    octx.drawImage(view, 0, 0)
    return out.toDataURL('image/png')
  }

  const activeImageModel = resolveSelectedImageModel(selectedConfigId, imageConfigs, canvasImageConfigId)
  const studioCapability = checkImageModelCapability(activeImageModel, {
    hasReferences: true,
    hasMask: tab === 'inpaint' || tab === 'outpaint',
    aspectRatio:
      tab === 'lighting'
        ? ((node.settings.aspect_ratio as ImageAspectRatio | undefined) ?? null)
        : null,
  })

  const handleConfirm = async () => {
    setError('')
    const req: CanvasImageEditRequest = {
      mode: tab,
      prompt: prompt.trim(),
      output_mode: isRef ? 'new_node' : outputMode,
      ai_config_id: selectedConfigId,
    }
    if (tab === 'inpaint') {
      if (!req.prompt) {
        setError('局部重绘请填写重绘描述词（例如：替换为银白色长剑）')
        return
      }
      const maskUrl = exportMaskDataUrl()
      if (!maskUrl) {
        setError('请先在图片上用画笔涂抹需要重绘的区域')
        return
      }
      req.mask_data_url = maskUrl
    } else if (tab === 'outpaint') {
      if (padLeft <= 0 && padRight <= 0 && padTop <= 0 && padBottom <= 0) {
        setError('请至少设置一个方向的扩图边距')
        return
      }
      req.pad_left = padLeft
      req.pad_right = padRight
      req.pad_top = padTop
      req.pad_bottom = padBottom
    } else if (tab === 'lighting') {
      if (!hasActiveLight(lighting)) {
        setError('电影布光至少需要启用一盏光强大于 0% 的光源')
        return
      }
      req.lighting = cloneLightingSettings(lighting)
    }

    setSubmitting(true)
    try {
      await onSubmit(req)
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
      title="图像精修工坊"
      width={760}
      okText={tab === 'lighting' ? '发起电影重打光' : '发起精修任务'}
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

        {tab !== 'upscale' && !studioCapability.ok && (
          <Alert type="warning" showIcon message={studioCapability.reason} />
        )}

        <Tabs
          activeKey={tab}
          onChange={(k) => {
            setTab(k as StudioTab)
            setError('')
          }}
          items={[
            {
              key: 'inpaint',
              label: (
                <span>
                  <HighlightOutlined /> 局部涂抹重绘
                </span>
              ),
              children: (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <div className="drama-canvas-studio-tools">
                    <Radio.Group
                      size="small"
                      value={tool}
                      onChange={(e) => setTool(e.target.value)}
                      optionType="button"
                      options={[
                        { value: 'brush', label: '画笔涂抹' },
                        { value: 'eraser', label: '橡皮擦' },
                      ]}
                    />
                    <div className="drama-canvas-studio-slider">
                      <span>笔刷 {brushSize}px</span>
                      <Slider
                        min={8}
                        max={84}
                        value={brushSize}
                        onChange={setBrushSize}
                        style={{ width: 110, margin: '0 8px' }}
                      />
                    </div>
                    <Button
                      size="small"
                      icon={<UndoOutlined />}
                      disabled={strokes.length === 0}
                      onClick={() => setStrokes((prev) => prev.slice(0, -1))}
                    >
                      撤销笔触
                    </Button>
                    <Button
                      size="small"
                      icon={<SwapOutlined />}
                      type={inverted ? 'primary' : 'default'}
                      ghost={inverted}
                      onClick={() => setInverted((v) => !v)}
                    >
                      反选区域
                    </Button>
                    <Button
                      size="small"
                      icon={<ClearOutlined />}
                      disabled={strokes.length === 0 && !inverted}
                      onClick={() => {
                        setStrokes([])
                        setInverted(false)
                      }}
                    >
                      清空
                    </Button>
                  </div>

                  <div className="drama-canvas-inpaint-stage">
                    <div className="drama-canvas-inpaint-layer">
                      <img
                        src={imgSrc}
                        alt="待精修原图"
                        className="drama-canvas-inpaint-img"
                        onLoad={(e) => {
                          const el = e.currentTarget
                          if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                            const maxSide = 720
                            const scale = Math.min(1, maxSide / Math.max(el.naturalWidth, el.naturalHeight))
                            setNaturalSize({
                              w: Math.max(64, Math.round(el.naturalWidth * scale)),
                              h: Math.max(64, Math.round(el.naturalHeight * scale)),
                            })
                          }
                        }}
                      />
                      <canvas
                        ref={maskCanvasRef}
                        width={naturalSize.w}
                        height={naturalSize.h}
                        className="drama-canvas-inpaint-mask"
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerLeave={onPointerUp}
                      />
                    </div>
                  </div>
                  <Input.TextArea
                    rows={2}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="描述涂抹区域要重绘的内容（例如：把人物手中的木棍换成泛着蓝光的玄铁古剑）…"
                  />
                </Space>
              ),
            },
            {
              key: 'outpaint',
              label: (
                <span>
                  <ExpandOutlined /> 画幅扩图
                </span>
              ),
              children: (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <Space wrap>
                    <Button
                      size="small"
                      onClick={() => {
                        setPadLeft(0.25)
                        setPadRight(0.25)
                        setPadTop(0)
                        setPadBottom(0)
                      }}
                    >
                      左右各扩 25%（宽银幕）
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        setPadLeft(0)
                        setPadRight(0)
                        setPadTop(0.25)
                        setPadBottom(0.25)
                      }}
                    >
                      上下各扩 25%（竖屏）
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        setPadLeft(0.2)
                        setPadRight(0.2)
                        setPadTop(0.2)
                        setPadBottom(0.2)
                      }}
                    >
                      四周均扩 20%
                    </Button>
                  </Space>
                  <div className="drama-canvas-outpaint-preview">
                    <div
                      className="drama-canvas-outpaint-frame"
                      style={{
                        paddingLeft: `${Math.round(padLeft * 120)}px`,
                        paddingRight: `${Math.round(padRight * 120)}px`,
                        paddingTop: `${Math.round(padTop * 90)}px`,
                        paddingBottom: `${Math.round(padBottom * 90)}px`,
                      }}
                    >
                      <img src={imgSrc} alt="扩图预览" className="drama-canvas-outpaint-img" />
                    </div>
                  </div>
                  <div className="drama-canvas-outpaint-sliders">
                    <label>
                      左扩 {Math.round(padLeft * 100)}%
                      <Slider min={0} max={50} value={Math.round(padLeft * 100)} onChange={(v) => setPadLeft(v / 100)} />
                    </label>
                    <label>
                      右扩 {Math.round(padRight * 100)}%
                      <Slider min={0} max={50} value={Math.round(padRight * 100)} onChange={(v) => setPadRight(v / 100)} />
                    </label>
                    <label>
                      上扩 {Math.round(padTop * 100)}%
                      <Slider min={0} max={50} value={Math.round(padTop * 100)} onChange={(v) => setPadTop(v / 100)} />
                    </label>
                    <label>
                      下扩 {Math.round(padBottom * 100)}%
                      <Slider min={0} max={50} value={Math.round(padBottom * 100)} onChange={(v) => setPadBottom(v / 100)} />
                    </label>
                  </div>
                  <Input
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="可选：补充外扩区域的场景元素（留空则自动延续原图环境）…"
                  />
                </Space>
              ),
            },
            {
              key: 'upscale',
              label: (
                <span>
                  <ZoomInOutlined /> 2x 超清放大
                </span>
              ),
              children: (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <Alert
                    type="info"
                    showIcon
                    message="结合 AI 纹理细节重绘与 Lanczos 2× 超清分辨率保真，严格保持人物面容与原构图一致。"
                  />
                  <Input
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="可选：指定需要重点强化的材质细节（如：发丝、铠甲雕花、皮肤质感）…"
                  />
                </Space>
              ),
            },
            {
              key: 'remove_bg',
              label: (
                <span>
                  <ScissorOutlined /> 一键透明抠图
                </span>
              ),
              children: (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <Alert
                    type="info"
                    showIcon
                    message="自动提取前景主体并生成带 Alpha 透明通道的高清 PNG，可直接作为道具/角色图层复用。"
                  />
                  <Input
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="可选：指明要保留的主体（如：保留白衣剑客与佩剑，去除全部雪山背景）…"
                  />
                </Space>
              ),
            },
            {
              key: 'lighting',
              label: (
                <span>
                  <BulbOutlined /> 电影布光 Relight
                </span>
              ),
              children: (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <CanvasLightingControls value={lighting} onChange={setLighting} disabled={submitting} compact />
                  <Input
                    disabled={submitting}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="可选：补充重打光氛围要求（如：雨夜湿润发丝高光、体积丁达尔光束）…"
                  />
                </Space>
              ),
            },
          ]}
        />

        <div className="drama-canvas-studio-output-bar">
          <Typography.Text strong>输出方式：</Typography.Text>
          <Radio.Group
            value={isRef ? 'new_node' : outputMode}
            disabled={isRef}
            onChange={(e) => setOutputMode(e.target.value)}
            options={[
              { value: 'new_version', label: '存为当前节点新版本（保留历史可切换）' },
              { value: 'new_node', label: '派生为新图片节点并连线' },
            ]}
          />
        </div>
      </Space>
    </Modal>
  )
}

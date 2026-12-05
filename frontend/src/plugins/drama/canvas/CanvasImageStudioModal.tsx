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
import {
  Alert,
  Button,
  Input,
  Modal,
  Popconfirm,
  Progress,
  Radio,
  Segmented,
  Slider,
  Space,
  Spin,
  Switch,
  Tabs,
  Tag,
  Typography,
} from 'antd'
import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { Link } from 'react-router-dom'
import { buildUrl, errorMessage } from '../../../api/client'
import type { AIConfig, Task } from '../../../api/types'
import { useModalWidth } from '../../../hooks/useIsMobile'
import { usePalette } from '../../../theme/usePalette'
import { previewImageToolConfig } from './canvasModels'
import CanvasImageModelPicker from './CanvasImageModelPicker'
import CanvasLightingControls from './CanvasLightingControls'
import ImageCompareSlider from './ImageCompareSlider'
import {
  AUTHOR_DEFAULT_TOOL_CAPABILITY,
  computeUpscaleTarget,
  featherPreviewBlurPx,
  fidelityForRequest,
  formatImageSize,
  formatScale,
  IMAGE_EDIT_MODE_LABELS,
  imageToolCapabilities,
  INITIAL_STUDIO_PHASE,
  MAX_FEATHER_PX,
  MAX_UPSCALE_LONG_EDGE,
  studioEngineFields,
  studioReducer,
  studioRequestPrompt,
  supportsToolEngine,
  toolPromptAllowed,
  toolPromptNote,
  upscaleWarnings,
  type ImageEditSubmission,
  type ImageSize,
} from './imageStudio'
import {
  checkImageModelCapability,
  cloneLightingSettings,
  createDefaultLightingSettings,
  hasActiveLight,
  resolveSelectedImageModel,
} from './lighting'
import type { NodeTaskState } from './taskState'
import type {
  CanvasImageEditRequest,
  CanvasLightingSettings,
  CanvasNode,
  ImageAspectRatio,
  ImageEditEngine,
  ImageEditMode,
  UpscaleScale,
} from './types'

type StudioTab = Exclude<ImageEditMode, 'camera_angle'>
type ToolOperation = 'remove_bg' | 'upscale'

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
  /** 本人的图像后处理（image_tool）配置；为空且无作者授权回退时，抠图 / 超分只提供生成模型重绘 */
  imageToolConfigs?: readonly AIConfig[]
  /** 协作者未配置本人图像后处理模型、作品授权回退作者模型：专有引擎留空由服务端解析作者授权默认模型 */
  imageToolOwnerFallback?: boolean
  /** 画布顶部「抠图 / 超分」子槽位已核验的配置 */
  canvasRemoveBgConfigId?: number | null
  canvasUpscaleConfigId?: number | null
  /** 子槽位保存的配置已失配（待确认 / 重读 / 清除） */
  toolSlotUnavailable?: Partial<Record<ToolOperation, boolean>>
  /** 画布节点任务状态（用于运行中展示阶段与进度） */
  taskStates?: Readonly<Record<string, NodeTaskState>>
  onCancelTask?: (task: Task) => void | Promise<void>
  initialMode?: StudioTab
  onClose: () => void
  /** 返回受理结果与完成 Promise；返回空表示未能发起（未保存、权限变化等） */
  onSubmit: (req: CanvasImageEditRequest) => Promise<ImageEditSubmission | void>
}

const NO_TOOL_CONFIGS: readonly AIConfig[] = []
const NO_TASK_STATES: Readonly<Record<string, NodeTaskState>> = {}

const PHASE_TITLES = {
  editing: '图像精修工坊',
  running: '图像精修工坊 · 处理中',
  compare: '图像精修工坊 · 处理前后对比',
  failed: '图像精修工坊 · 未完成',
} as const

export default function CanvasImageStudioModal({
  open,
  node,
  mediaObjectId,
  imageConfigs,
  canvasImageConfigId = null,
  imageToolConfigs = NO_TOOL_CONFIGS,
  imageToolOwnerFallback = false,
  canvasRemoveBgConfigId = null,
  canvasUpscaleConfigId = null,
  toolSlotUnavailable,
  taskStates = NO_TASK_STATES,
  onCancelTask,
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
  // 本次工坊固定处理打开时显示的源图版本（「调整参数再来一次」不会改为处理新结果）
  const [sourceResultId] = useState<number | null>(() =>
    !isRef && node.current_result?.status === 'ready' && node.current_result.media_object_id === mediaObjectId
      ? node.current_result.id
      : null,
  )
  const [sourceSize, setSourceSize] = useState<ImageSize | null>(null)

  // 专有后处理引擎（抠图 / 超分）、超分倍率 / 保真度与 Inpaint 羽化
  const [engineChoice, setEngineChoice] = useState<ImageEditEngine | null>(null)
  const [toolConfigIds, setToolConfigIds] = useState<Record<ToolOperation, number | null>>({ remove_bg: null, upscale: null })
  const [scale, setScale] = useState<UpscaleScale>(2)
  const [fidelityEnabled, setFidelityEnabled] = useState(false)
  const [fidelityPercent, setFidelityPercent] = useState(100)
  const [featherPx, setFeatherPx] = useState(0)
  const [inpaintImg, setInpaintImg] = useState<HTMLImageElement | null>(null)
  const [inpaintDisplayWidth, setInpaintDisplayWidth] = useState(0)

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
  const [phase, dispatch] = useReducer(studioReducer, INITIAL_STUDIO_PHASE)
  const modalWidth = useModalWidth(phase.phase === 'compare' ? 880 : 760)

  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const drawingRef = useRef(false)
  const activeStrokeRef = useRef<Stroke | null>(null)
  // 弹窗卸载后忽略迟到的提交结果与完成回调（任务本身不受影响）
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const imgSrc = buildUrl('/media/' + encodeURIComponent(mediaObjectId))

  // 读取源图真实像素尺寸（用于超分目标尺寸与羽化预览换算），与当前所在标签页无关
  useEffect(() => {
    let alive = true
    const img = new Image()
    img.onload = () => {
      if (alive && img.naturalWidth > 0 && img.naturalHeight > 0) {
        setSourceSize({ width: img.naturalWidth, height: img.naturalHeight })
      }
    }
    img.src = imgSrc
    return () => {
      alive = false
      img.onload = null
    }
  }, [imgSrc])

  useEffect(() => {
    if (!inpaintImg) return
    const observer = new ResizeObserver(([entry]) => setInpaintDisplayWidth(Math.round(entry.contentRect.width)))
    observer.observe(inpaintImg)
    return () => observer.disconnect()
  }, [inpaintImg])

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

  /** 将当前可见涂抹画布导出为标准 OpenAI 编辑蒙版 PNG（涂抹区 alpha=0，保留区 alpha=255）；羽化由服务端合成，蒙版保持硬边。 */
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

  // ------------------------------------------------ 专有引擎与超分参数
  const toolOp: ToolOperation | null = supportsToolEngine(tab) ? tab : null
  const ownToolAvailable = imageToolConfigs.length > 0
  const toolAvailable = ownToolAvailable || imageToolOwnerFallback
  // 本人有图像后处理配置时默认专有引擎；仅能借用作者授权模型时默认仍为生成模型重绘（作者可能未配置，且费用归作者），需主动切换
  const defaultEngine: ImageEditEngine = ownToolAvailable ? 'tool' : 'model'
  const effectiveEngine: ImageEditEngine =
    toolOp && toolAvailable && (engineChoice ?? defaultEngine) === 'tool' ? 'tool' : 'model'
  const isToolEngine = effectiveEngine === 'tool' && toolOp !== null
  const explicitToolId = toolOp ? toolConfigIds[toolOp] : null
  const toolSlotId = toolOp === 'remove_bg' ? canvasRemoveBgConfigId : toolOp === 'upscale' ? canvasUpscaleConfigId : null
  const toolSlotMismatch = Boolean(toolOp && toolSlotUnavailable?.[toolOp]) && explicitToolId == null
  const activeTool = isToolEngine ? previewImageToolConfig(explicitToolId, toolSlotId, imageToolConfigs) : null
  // 未配置本人模型、改用作者授权默认模型：前端不知作者模型型号，按通用能力放开，由服务端受理时显式校验
  const usingAuthorTool =
    isToolEngine && !activeTool && imageToolOwnerFallback && imageToolConfigs.length === 0 && explicitToolId == null
  const toolCap = usingAuthorTool ? AUTHOR_DEFAULT_TOOL_CAPABILITY : imageToolCapabilities(activeTool)
  const availableScales: readonly UpscaleScale[] = isToolEngine ? toolCap.scales : [2, 4]
  const supportsFidelity = isToolEngine ? toolCap.supportsFidelity : true
  const fidelityValue = fidelityForRequest(fidelityEnabled, fidelityPercent, supportsFidelity)
  const upscaleTarget = sourceSize ? computeUpscaleTarget(sourceSize, scale) : null
  const toolWarnings = isToolEngine && tab === 'upscale' ? upscaleWarnings(toolCap, sourceSize, upscaleTarget) : []
  const featherBlur = featherPreviewBlurPx(featherPx, sourceSize?.width ?? 0, inpaintDisplayWidth)
  // 专有抠图与不接收描述的超分模型（Stability fast）：描述词输入禁用并显示为空，提交时不发送（服务端对非空描述显式拒收）
  const promptAllowed = toolPromptAllowed(tab, effectiveEngine, toolCap)
  const promptLockedNote = promptAllowed ? null : toolPromptNote(tab, toolCap)

  let toolBlocker: string | null = null
  if (isToolEngine) {
    if (!activeTool && !usingAuthorTool) {
      toolBlocker = toolSlotMismatch
        ? null
        : '请先选择图像后处理模型（可在画布顶部「抠图/超分」中指定，或在上方手动选择）'
    } else if (toolOp === 'remove_bg' && !toolCap.removeBg) {
      toolBlocker = '所选图像后处理模型不支持抠图'
    } else if (toolOp === 'upscale' && !toolCap.upscale) {
      toolBlocker = toolCap.upscaleNote ?? '所选图像后处理模型不支持超分'
    } else if (toolOp === 'upscale' && !toolCap.scales.includes(scale)) {
      toolBlocker = `所选图像后处理模型不支持 ${scale}× 超分`
    }
  }

  const handleConfirm = async () => {
    if (submitting || phase.phase !== 'editing') return
    setError('')
    if (toolBlocker) {
      setError(toolBlocker)
      return
    }
    const req: CanvasImageEditRequest = {
      mode: tab,
      prompt: studioRequestPrompt(prompt, tab, effectiveEngine, toolCap),
      output_mode: isRef ? 'new_node' : outputMode,
      // 专有引擎：显式选择的图像后处理配置（null = 跟随画布子槽位 / 默认，由画布页解析）；否则为图片模型
      ai_config_id: isToolEngine ? explicitToolId : selectedConfigId,
      ...(sourceResultId != null ? { result_id: sourceResultId } : {}),
      ...studioEngineFields({ mode: tab, engine: effectiveEngine, scale, fidelity: fidelityValue, featherPx }),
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

    const attempt = phase.attempt + 1
    setSubmitting(true)
    try {
      const submission = await onSubmit(req)
      if (!aliveRef.current) return
      if (!submission) {
        setError('未能发起任务：请确认画布改动已保存，且仍有编辑与 AI 使用权限后重试。')
        return
      }
      const { out } = submission
      dispatch({ type: 'submitted', nodeId: out.node_id, taskId: out.task_id, mode: tab, engine: effectiveEngine })
      void submission.completion.then(
        (outcome) => {
          if (aliveRef.current) dispatch({ type: 'completed', attempt, outcome })
        },
        (err: unknown) => {
          if (!aliveRef.current) return
          dispatch({
            type: 'completed',
            attempt,
            outcome: { status: 'failed', nodeId: out.node_id, resultId: null, mediaObjectId: null, detail: errorMessage(err) },
          })
        },
      )
    } catch (err) {
      if (aliveRef.current) setError(errorMessage(err))
    } finally {
      if (aliveRef.current) setSubmitting(false)
    }
  }

  const runningTaskState = phase.phase === 'running' ? taskStates[phase.nodeId] : undefined
  const runningTask =
    phase.phase === 'running' && runningTaskState?.task.id === phase.taskId ? runningTaskState.task : null

  const engineSection = toolOp ? (
    <div className="drama-canvas-studio-engine">
      {toolAvailable ? (
        <div className="drama-canvas-studio-engine-row">
          <Typography.Text strong style={{ fontSize: 12 }}>
            处理引擎：
          </Typography.Text>
          <Radio.Group
            size="small"
            optionType="button"
            buttonStyle="solid"
            disabled={submitting}
            value={effectiveEngine}
            onChange={(event) => {
              setEngineChoice(event.target.value as ImageEditEngine)
              setError('')
            }}
            options={[
              { value: 'tool', label: ownToolAvailable ? '专有后处理模型' : '专有后处理模型（作者授权）' },
              { value: 'model', label: '图片生成模型重绘' },
            ]}
          />
        </div>
      ) : (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          当前使用图片生成模型重绘。可前往{' '}
          <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
            模型配置
          </Link>{' '}
          添加「图像后处理」模型（Stability AI 或自托管抠图 / 超分服务），获得更干净的发丝边缘与真实 AI 超分。
        </Typography.Text>
      )}
      {toolSlotMismatch && (
        <Alert
          type="warning"
          showIcon
          message={`画布顶部的${toolOp === 'remove_bg' ? '抠图' : '超分'}模型配置待确认，请在画布顶部「抠图/超分」中重读或清除，或在上方手动选择。`}
        />
      )}
    </div>
  ) : null

  const upscaleControls = (
    <div className="drama-canvas-studio-upscale-grid">
      <div className="drama-canvas-studio-field">
        <span>放大倍率</span>
        <Segmented<UpscaleScale>
          size="small"
          value={scale}
          disabled={submitting}
          onChange={(value) => setScale(value)}
          options={[
            { value: 2, label: '2×', disabled: !availableScales.includes(2) },
            { value: 4, label: '4×', disabled: !availableScales.includes(4) },
          ]}
        />
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          {upscaleTarget
            ? `目标尺寸：${formatImageSize(sourceSize)} → ${upscaleTarget.width}×${upscaleTarget.height}${
                upscaleTarget.capped
                  ? `（长边上限 ${MAX_UPSCALE_LONG_EDGE}px，实际倍率约 ${formatScale(upscaleTarget.effectiveScale)}）`
                  : ''
              }`
            : '正在读取源图尺寸…'}
        </Typography.Text>
      </div>
      <div className="drama-canvas-studio-field">
        <Space size={6} wrap>
          <span>保真度</span>
          <Switch
            size="small"
            checked={fidelityEnabled && supportsFidelity}
            disabled={!supportsFidelity || submitting}
            onChange={setFidelityEnabled}
            aria-label="自定义保真度"
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {fidelityValue != null ? `${Math.round(fidelityValue * 100)}%` : '服务 / 模型默认'}
          </Typography.Text>
        </Space>
        <Slider
          min={0}
          max={100}
          step={5}
          value={fidelityPercent}
          disabled={!fidelityEnabled || !supportsFidelity || submitting}
          onChange={setFidelityPercent}
          tooltip={{ formatter: (value) => `${value ?? 0}%` }}
          aria-label="超分保真度"
        />
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          {!supportsFidelity
            ? (toolCap.fidelityNote ?? '所选模型不支持保真度调节')
            : '越高越忠实原图；越低越允许重绘补充纹理细节'}
        </Typography.Text>
      </div>
    </div>
  )

  const editingContent = (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {error && <Alert type="error" showIcon message={error} />}

      {isToolEngine ? (
        <CanvasImageModelPicker
          value={explicitToolId}
          onChange={(next) => {
            if (toolOp) setToolConfigIds((prev) => ({ ...prev, [toolOp]: next }))
            setError('')
          }}
          imageConfigs={imageToolConfigs}
          canvasImageConfigId={toolSlotId}
          disabled={submitting}
          label="后处理模型："
          modelType="image_tool"
        />
      ) : (
        <CanvasImageModelPicker
          value={selectedConfigId}
          onChange={setSelectedConfigId}
          imageConfigs={imageConfigs}
          canvasImageConfigId={canvasImageConfigId}
          disabled={submitting}
        />
      )}

      {tab !== 'upscale' && !isToolEngine && !studioCapability.ok && (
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
                  <div className="drama-canvas-studio-slider">
                    <span>边缘羽化 {featherPx}px</span>
                    <Slider
                      min={0}
                      max={MAX_FEATHER_PX}
                      value={featherPx}
                      onChange={setFeatherPx}
                      style={{ width: 110, margin: '0 8px' }}
                      aria-label="蒙版羽化半径"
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
                      ref={setInpaintImg}
                      src={imgSrc}
                      alt="待精修原图"
                      className="drama-canvas-inpaint-img"
                      onLoad={(e) => {
                        const el = e.currentTarget
                        if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                          const maxSide = 720
                          const ratio = Math.min(1, maxSide / Math.max(el.naturalWidth, el.naturalHeight))
                          setNaturalSize({
                            w: Math.max(64, Math.round(el.naturalWidth * ratio)),
                            h: Math.max(64, Math.round(el.naturalHeight * ratio)),
                          })
                        }
                      }}
                    />
                    <canvas
                      ref={maskCanvasRef}
                      width={naturalSize.w}
                      height={naturalSize.h}
                      className="drama-canvas-inpaint-mask"
                      style={featherBlur > 0 ? { filter: `blur(${featherBlur}px)` } : undefined}
                      onPointerDown={onPointerDown}
                      onPointerMove={onPointerMove}
                      onPointerUp={onPointerUp}
                      onPointerLeave={onPointerUp}
                    />
                  </div>
                </div>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  {featherPx > 0
                    ? `羽化 ${featherPx}px：服务端在模型返回后按蒙版边缘平滑合成，涂抹区以外的像素保持原图（预览按显示比例模糊）。`
                    : '羽化为 0 时使用硬边蒙版，与此前行为一致。'}
                </Typography.Text>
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
                <ZoomInOutlined /> AI 超分
              </span>
            ),
            children: (
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                {engineSection}
                <Alert
                  type="info"
                  showIcon
                  message={
                    isToolEngine
                      ? `专有 AI 超分：由图像后处理服务按所选倍率放大并补充细节，严格校验输出尺寸、不做插值冒充；目标长边上限 ${MAX_UPSCALE_LONG_EDGE}px。`
                      : '生成模型重绘：结合 AI 纹理细节重绘与 Lanczos 规整到目标倍率，严格保持人物面容与原构图一致。'
                  }
                />
                {upscaleControls}
                {toolWarnings.map((warning) => (
                  <Alert key={warning} type="warning" showIcon message={warning} />
                ))}
                <Input
                  value={promptAllowed ? prompt : ''}
                  disabled={submitting || !promptAllowed}
                  onChange={(e) => setPrompt(e.target.value)}
                  aria-label="超分补充描述"
                  placeholder={
                    promptLockedNote
                      ? promptLockedNote
                      : isToolEngine
                        ? '可选：补充细节描述（随请求发送给超分服务；Stability conservative / creative 附加到引导词）…'
                        : '可选：指定需要重点强化的材质细节（如：发丝、铠甲雕花、皮肤质感）…'
                  }
                />
                {promptLockedNote && prompt.trim() && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {promptLockedNote}：其他标签页填写的描述词不会随本次超分提交。
                  </Typography.Text>
                )}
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
                {engineSection}
                <Alert
                  type="info"
                  showIcon
                  message={
                    isToolEngine
                      ? '专有分割抠图：输出与源图同尺寸、带 Alpha 透明通道的 PNG；服务未返回透明通道时任务失败，不回退泛洪抠图。'
                      : '自动提取前景主体并生成带 Alpha 透明通道的高清 PNG，可直接作为道具/角色图层复用。'
                  }
                />
                <Input
                  value={promptAllowed ? prompt : ''}
                  disabled={submitting || !promptAllowed}
                  onChange={(e) => setPrompt(e.target.value)}
                  aria-label="抠图主体说明"
                  placeholder={
                    promptLockedNote
                      ? promptLockedNote
                      : '可选：指明要保留的主体（如：保留白衣剑客与佩剑，去除全部雪山背景）…'
                  }
                />
                {promptLockedNote && prompt.trim() && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {promptLockedNote}：其他标签页填写的描述词不会随本次抠图提交。
                  </Typography.Text>
                )}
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
  )

  let phaseContent: ReactNode = null
  let footer: ReactNode
  if (phase.phase === 'running') {
    phaseContent = (
      <div className="drama-canvas-studio-running" role="status" aria-live="polite">
        <img src={imgSrc} alt="本次精修源图" className="drama-canvas-studio-running-thumb" />
        <div className="drama-canvas-studio-running-body">
          <Space size={6} wrap>
            <Spin size="small" />
            <Typography.Text strong>{IMAGE_EDIT_MODE_LABELS[phase.mode]}进行中</Typography.Text>
            {phase.engine === 'tool' && <Tag color="geekblue">专有引擎</Tag>}
          </Space>
          <Typography.Text type="secondary">
            {runningTask?.stage ||
              (runningTask?.status === 'queued'
                ? runningTask.queue_position
                  ? `排队中，前面还有 ${runningTask.queue_position} 个任务`
                  : '排队中…'
                : '正在处理…')}
          </Typography.Text>
          {runningTask && <Progress percent={runningTask.progress} size="small" />}
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            可「后台运行并关闭」：任务会继续执行，完成后结果出现在节点历史中，可随时「对比源图」。
          </Typography.Text>
        </div>
      </div>
    )
    footer = (
      <Space wrap>
        {runningTask && onCancelTask && (
          <Popconfirm
            title="取消本次精修任务？"
            okText="取消任务"
            cancelText="继续运行"
            onConfirm={() => void onCancelTask(runningTask)}
          >
            <Button danger>取消任务</Button>
          </Popconfirm>
        )}
        <Button type="primary" onClick={onClose}>
          后台运行并关闭
        </Button>
      </Space>
    )
  } else if (phase.phase === 'compare') {
    phaseContent = (
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Space size={4} wrap>
          <Tag color="success">已完成</Tag>
          <Tag color="blue">{IMAGE_EDIT_MODE_LABELS[phase.mode]}</Tag>
          {phase.engine === 'tool' && <Tag color="geekblue">专有引擎</Tag>}
        </Space>
        <ImageCompareSlider
          key={phase.resultObjectId}
          beforeObjectId={mediaObjectId}
          afterObjectId={phase.resultObjectId}
          transparent={phase.mode === 'remove_bg'}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {phase.nodeId !== node.id
            ? '结果已派生为新图片节点并连线。'
            : '结果已存为当前节点的新版本，可在节点历史结果中切换。'}
          「调整参数再来一次」仍以本次源图为输入。
        </Typography.Text>
      </Space>
    )
    footer = (
      <Space wrap>
        <Button onClick={() => dispatch({ type: 'edit' })}>调整参数再来一次</Button>
        <Button type="primary" onClick={onClose}>
          关闭
        </Button>
      </Space>
    )
  } else if (phase.phase === 'failed') {
    phaseContent = <Alert type={phase.tone} showIcon message={phase.message} />
    footer = (
      <Space wrap>
        <Button onClick={() => dispatch({ type: 'edit' })}>返回编辑</Button>
        <Button type="primary" onClick={onClose}>
          关闭
        </Button>
      </Space>
    )
  } else {
    footer = (
      <Space wrap>
        <Button disabled={submitting} onClick={onClose}>
          取消
        </Button>
        <Button type="primary" loading={submitting} onClick={() => void handleConfirm()}>
          {tab === 'lighting' ? '发起电影重打光' : '发起精修任务'}
        </Button>
      </Space>
    )
  }

  return (
    <Modal
      open={open}
      title={PHASE_TITLES[phase.phase]}
      width={modalWidth}
      footer={footer}
      closable={!submitting}
      maskClosable={!submitting}
      keyboard={!submitting}
      onCancel={() => {
        // 运行中关闭即后台运行：只断开弹窗，不取消任务
        if (!submitting) onClose()
      }}
    >
      {/* 编辑区始终挂载（仅隐藏），返回编辑时保留涂抹蒙版与全部参数 */}
      <div style={phase.phase === 'editing' ? undefined : { display: 'none' }}>{editingContent}</div>
      {phaseContent}
    </Modal>
  )
}

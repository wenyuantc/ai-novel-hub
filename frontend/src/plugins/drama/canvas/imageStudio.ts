/**
 * 图像工坊专业模型升级的纯函数：超分目标尺寸与 4096 上限、专有后处理静态能力矩阵、请求字段组装、
 * 工坊状态机（editing / running / compare / failed）、分屏对比缩放 / 平移 / 分割线计算、羽化预览与历史对比入口。
 * 不依赖 React 与 DOM，便于在 node 环境下单测。
 */

import type { AIConfig } from '../../../api/types'
import type { CanvasComparePalette } from '../../../theme/palette'
import type {
  CanvasImageEditOut,
  CanvasImageEditRequest,
  CanvasResult,
  ImageEditEngine,
  ImageEditMode,
  UpscaleScale,
} from './types'

/** 超分目标长边上限（与服务端一致） */
export const MAX_UPSCALE_LONG_EDGE = 4096
/** Inpaint 羽化半径上限（px，按源图像素计） */
export const MAX_FEATHER_PX = 64
/** Stability conservative / creative 的原生输出约 4MP（按 2048×2048 估算，仅用于提交前提示） */
export const STABILITY_NATIVE_MAX_PIXELS = 2048 * 2048
/** 原生输出低于目标像素的该比例时服务端拒收（不做插值冒充 AI 放大） */
export const NATIVE_OUTPUT_MIN_RATIO = 0.9

export interface ImageSize {
  width: number
  height: number
}

export const IMAGE_EDIT_MODE_LABELS: Record<ImageEditMode, string> = {
  inpaint: '局部重绘',
  outpaint: '扩图',
  upscale: '超分',
  remove_bg: '抠图',
  camera_angle: '机位重拍',
  lighting: '重打光',
}

export function formatImageSize(size: ImageSize | null | undefined): string {
  return size && size.width > 0 && size.height > 0 ? `${size.width}×${size.height}` : '尺寸未知'
}

/** 倍率展示：整数不带小数，其他保留 1 位（如 3.2×）。 */
export function formatScale(scale: number): string {
  const rounded = Math.round(scale * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}×`
}

export interface UpscaleTarget extends ImageSize {
  /** 实际倍率（长边受限时小于所选倍率） */
  effectiveScale: number
  /** 是否因长边上限而收敛 */
  capped: boolean
}

/** 目标尺寸 = 源图 × 倍率，长边超过上限时按比例收敛到上限（与服务端 effective_scale 规则一致）。 */
export function computeUpscaleTarget(
  source: ImageSize,
  scale: UpscaleScale,
  maxLongEdge = MAX_UPSCALE_LONG_EDGE,
): UpscaleTarget | null {
  const { width, height } = source
  if (!(width > 0 && height > 0)) return null
  const longEdge = Math.max(width, height)
  if (longEdge * scale <= maxLongEdge) {
    return { width: Math.round(width * scale), height: Math.round(height * scale), effectiveScale: scale, capped: false }
  }
  const factor = maxLongEdge / longEdge
  return {
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
    effectiveScale: factor,
    capped: true,
  }
}

export type ImageToolVendor = 'generic' | 'stability' | 'author' | 'unsupported'

export interface ImageToolCapability {
  vendor: ImageToolVendor
  removeBg: boolean
  upscale: boolean
  scales: readonly UpscaleScale[]
  supportsFidelity: boolean
  /** 保真度不可用的说明 */
  fidelityNote?: string
  /**
   * 超分是否接收补充描述（与服务端 `_tool_accepts_prompt` 一致）：通用协议 prompt 为可选字段照常发送；
   * Stability 仅 conservative / creative 接收。专有抠图一律不接收描述词，见 {@link toolPromptAllowed}。
   */
  supportsPrompt: boolean
  /** 补充描述不可用的说明 */
  promptNote?: string
  /** 超分不可用的说明 */
  upscaleNote?: string
  /** 原生输出像素上限（约值；null 表示由倍率决定） */
  nativeMaxPixels: number | null
  /** 超分模型名（Stability 归一化后的端点名） */
  upscaleModel?: 'fast' | 'conservative' | 'creative'
}

const UNSUPPORTED: ImageToolCapability = {
  vendor: 'unsupported',
  removeBg: false,
  upscale: false,
  scales: [],
  supportsFidelity: false,
  supportsPrompt: false,
  upscaleNote: '该配置不是图像后处理模型',
  nativeMaxPixels: null,
}

/**
 * 协作者未配置本人图像后处理模型、改用作者授权默认模型时，前端无法得知作者模型的厂商与型号：
 * 界面按通用能力放开选项，不支持的组合由服务端受理阶段显式拒收（错误码 image_tool_capability）。
 */
export const AUTHOR_DEFAULT_TOOL_CAPABILITY: ImageToolCapability = {
  vendor: 'author',
  removeBg: true,
  upscale: true,
  scales: [2, 4],
  supportsFidelity: true,
  supportsPrompt: true,
  nativeMaxPixels: null,
}

/**
 * 前端静态能力矩阵（受理阶段仍以服务端为准）：
 * - 通用协议（openai_compat / self_hosted_image）：抠图、超分 2/4 倍、保真度均可用，服务不支持时返回 422；
 * - Stability：抠图忽略模型名；fast 固定 4 倍且不支持保真度；conservative / creative 支持保真度、原生输出约 4MP。
 */
export function imageToolCapabilities(config: Pick<AIConfig, 'provider' | 'model' | 'model_type'> | null | undefined): ImageToolCapability {
  if (!config || config.model_type !== 'image_tool') return UNSUPPORTED
  if (config.provider === 'openai_compat' || config.provider === 'self_hosted_image') {
    return {
      vendor: 'generic',
      removeBg: true,
      upscale: true,
      scales: [2, 4],
      supportsFidelity: true,
      supportsPrompt: true,
      nativeMaxPixels: null,
    }
  }
  if (config.provider === 'stability') {
    const model = config.model.trim().toLowerCase()
    if (model === 'fast') {
      return {
        vendor: 'stability',
        removeBg: true,
        upscale: true,
        scales: [2, 4],
        supportsFidelity: false,
        fidelityNote: 'Stability fast 超分不支持保真度调节，将使用服务默认效果',
        supportsPrompt: false,
        promptNote: 'Stability fast 超分不接收补充描述',
        nativeMaxPixels: null,
        upscaleModel: 'fast',
      }
    }
    if (model === 'conservative' || model === 'creative') {
      return {
        vendor: 'stability',
        removeBg: true,
        upscale: true,
        scales: [2, 4],
        supportsFidelity: true,
        supportsPrompt: true,
        nativeMaxPixels: STABILITY_NATIVE_MAX_PIXELS,
        upscaleModel: model,
      }
    }
    return {
      vendor: 'stability',
      removeBg: true,
      upscale: false,
      scales: [],
      supportsFidelity: false,
      supportsPrompt: false,
      upscaleNote: 'Stability 超分模型名须为 fast、conservative 或 creative，请在模型配置中修改',
      nativeMaxPixels: null,
    }
  }
  return UNSUPPORTED
}

/** Stability fast 的输入上限：单边 ≤1536 且 ≤1MP，超出时先等比降采样，再固定 4 倍输出。 */
function stabilityFastNativePixels(source: ImageSize): number {
  const shrink = Math.min(1, Math.sqrt(1_048_576 / (source.width * source.height)), 1536 / Math.max(source.width, source.height))
  return Math.round(source.width * shrink * 4) * Math.round(source.height * shrink * 4)
}

/** 提交前的超分提示（仅提示，最终以服务端受理为准）。 */
export function upscaleWarnings(cap: ImageToolCapability, source: ImageSize | null, target: UpscaleTarget | null): string[] {
  if (!source || !target || cap.vendor !== 'stability' || !cap.upscaleModel) return []
  const warnings: string[] = []
  const targetPixels = target.width * target.height
  if (cap.upscaleModel === 'conservative') {
    const ratio = Math.max(source.width, source.height) / Math.min(source.width, source.height)
    if (ratio > 2.5) warnings.push('conservative 仅支持宽高比不超过 2.5:1 的图片，服务端将拒收')
  }
  const nativePixels = cap.upscaleModel === 'fast' ? stabilityFastNativePixels(source) : cap.nativeMaxPixels
  if (nativePixels != null && nativePixels < targetPixels * NATIVE_OUTPUT_MIN_RATIO) {
    warnings.push(
      cap.upscaleModel === 'fast'
        ? '该超分模型的原生输出不足目标尺寸，服务端将拒收；请改用 2×'
        : '该超分模型最多输出约 4MP，目标尺寸超出时服务端将拒收；请改用 2× 或 fast',
    )
  }
  return warnings
}

/** 保真度百分比（0–100）→ 请求值（0–1）；未启用或模型不支持时为 null（服务或模型默认）。 */
export function fidelityForRequest(enabled: boolean, percent: number, supported: boolean): number | null {
  if (!enabled || !supported || !Number.isFinite(percent)) return null
  return Math.round(Math.min(100, Math.max(0, percent))) / 100
}

export function clampFeatherPx(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(Math.min(MAX_FEATHER_PX, Math.max(0, value)))
}

export interface StudioEngineOptions {
  mode: ImageEditMode
  engine: ImageEditEngine
  scale: UpscaleScale
  /** 已换算的请求值（0–1 或 null） */
  fidelity: number | null
  featherPx: number
}

/**
 * 按模式只附加适用字段（服务端对非适用模式携带非默认值返回 422）：
 * - upscale：engine（tool 时）、scale、非空 fidelity；
 * - remove_bg：engine（tool 时）；
 * - inpaint：feather_px > 0 时附加；其余模式不附加。
 */
export function studioEngineFields(options: StudioEngineOptions): Partial<CanvasImageEditRequest> {
  const fields: Partial<CanvasImageEditRequest> = {}
  if (options.mode === 'upscale') {
    if (options.engine === 'tool') fields.engine = 'tool'
    fields.scale = options.scale
    if (options.fidelity != null) fields.fidelity = options.fidelity
  } else if (options.mode === 'remove_bg') {
    if (options.engine === 'tool') fields.engine = 'tool'
  } else if (options.mode === 'inpaint') {
    const feather = clampFeatherPx(options.featherPx)
    if (feather > 0) fields.feather_px = feather
  }
  return fields
}

/** 精修模式是否允许选择专有后处理引擎。 */
export function supportsToolEngine(mode: ImageEditMode): mode is 'upscale' | 'remove_bg' {
  return mode === 'upscale' || mode === 'remove_bg'
}

/**
 * 描述词是否会随请求发送（与服务端拒收规则对齐，禁止静默丢参）：
 * - 生成模型引擎：恒为 true（行为不变）；
 * - 专有抠图：恒为 false（服务端对非空描述词返回「专有抠图不使用描述词」）；
 * - 专有超分：按能力矩阵 `supportsPrompt`（Stability fast 不接收，服务端返回「所选超分模型不支持补充描述」）。
 */
export function toolPromptAllowed(mode: ImageEditMode, engine: ImageEditEngine, cap: ImageToolCapability): boolean {
  if (engine !== 'tool' || !supportsToolEngine(mode)) return true
  if (mode === 'remove_bg') return false
  return cap.supportsPrompt
}

/** 不接收描述词时的界面说明（输入框禁用并显示为空，已填写的内容不会提交）。 */
export function toolPromptNote(mode: ImageEditMode, cap: ImageToolCapability): string {
  if (mode === 'remove_bg') return '专有抠图服务自动识别主体，不使用描述词'
  return cap.promptNote ?? '所选超分模型不接收补充描述'
}

/** 实际提交的描述词：不接收描述词的专有引擎组合提交空串，其余 trim 后原样提交。 */
export function studioRequestPrompt(
  prompt: string,
  mode: ImageEditMode,
  engine: ImageEditEngine,
  cap: ImageToolCapability,
): string {
  return toolPromptAllowed(mode, engine, cap) ? prompt.trim() : ''
}

// ---------------------------------------------------------------- 任务完成结果

export type CanvasTaskStatusOutcome = 'done' | 'failed' | 'cancelled' | 'interrupted' | 'detached'

export interface ImageEditCompletion {
  status: CanvasTaskStatusOutcome
  nodeId: string
  resultId: number | null
  mediaObjectId: string | null
  detail: string
}

/** CanvasPage.handleSubmitImageEdit 的返回：受理响应与本次任务完成（含结果图）的 Promise。 */
export interface ImageEditSubmission {
  out: CanvasImageEditOut
  completion: Promise<ImageEditCompletion>
}

/** 读取画布图片任务终态载荷 `{result_id, node_id, kind:"image", media_object_id}`。 */
export function extractImageResult(result: unknown): { resultId: number | null; nodeId: string | null; mediaObjectId: string } | null {
  if (!result || typeof result !== 'object') return null
  const data = result as Record<string, unknown>
  if (data.kind !== undefined && data.kind !== 'image') return null
  if (typeof data.media_object_id !== 'string' || !data.media_object_id) return null
  return {
    resultId: typeof data.result_id === 'number' ? data.result_id : null,
    nodeId: typeof data.node_id === 'string' ? data.node_id : null,
    mediaObjectId: data.media_object_id,
  }
}

/** 响应时任务已终态（无 SSE 载荷）时，从节点历史结果中按任务 ID 找回本次生成的图片。 */
export function findTaskImageResult(results: readonly CanvasResult[], taskId: number): CanvasResult | null {
  return (
    results.find(
      (item) => item.task_id === taskId && item.kind === 'image' && item.status === 'ready' && Boolean(item.media_object_id),
    ) ?? null
  )
}

// ---------------------------------------------------------------- 工坊状态机

export type StudioPhase =
  | { phase: 'editing'; attempt: number }
  | {
      phase: 'running'
      attempt: number
      nodeId: string
      taskId: number
      mode: ImageEditMode
      engine: ImageEditEngine
    }
  | {
      phase: 'compare'
      attempt: number
      nodeId: string
      mode: ImageEditMode
      engine: ImageEditEngine
      resultId: number | null
      resultObjectId: string
    }
  | { phase: 'failed'; attempt: number; tone: 'error' | 'warning' | 'info'; message: string }

export type StudioAction =
  | { type: 'submitted'; nodeId: string; taskId: number; mode: ImageEditMode; engine: ImageEditEngine }
  | { type: 'completed'; attempt: number; outcome: ImageEditCompletion }
  | { type: 'edit' }

export const INITIAL_STUDIO_PHASE: StudioPhase = { phase: 'editing', attempt: 0 }

/**
 * 工坊状态机：editing →（受理成功）running →（成功）compare /（失败、取消、断开）failed；
 * compare / failed 可回到 editing（保留参数）。迟到或过期轮次的完成事件一律忽略。
 */
export function studioReducer(state: StudioPhase, action: StudioAction): StudioPhase {
  switch (action.type) {
    case 'submitted':
      if (state.phase !== 'editing') return state
      return {
        phase: 'running',
        attempt: state.attempt + 1,
        nodeId: action.nodeId,
        taskId: action.taskId,
        mode: action.mode,
        engine: action.engine,
      }
    case 'completed': {
      if (state.phase !== 'running' || action.attempt !== state.attempt) return state
      const { outcome } = action
      if (outcome.status === 'done') {
        if (outcome.mediaObjectId) {
          return {
            phase: 'compare',
            attempt: state.attempt,
            nodeId: outcome.nodeId || state.nodeId,
            mode: state.mode,
            engine: state.engine,
            resultId: outcome.resultId,
            resultObjectId: outcome.mediaObjectId,
          }
        }
        return {
          phase: 'failed',
          attempt: state.attempt,
          tone: 'warning',
          message: '任务已完成，但未能读取本次结果图，请在节点历史结果中查看并对比源图。',
        }
      }
      if (outcome.status === 'cancelled') {
        return { phase: 'failed', attempt: state.attempt, tone: 'info', message: '任务已取消，原图保持不变。' }
      }
      if (outcome.status === 'detached') {
        return {
          phase: 'failed',
          attempt: state.attempt,
          tone: 'info',
          message: '已停止跟踪任务进度，任务仍在后台运行，完成后可在节点历史结果中「对比源图」。',
        }
      }
      return {
        phase: 'failed',
        attempt: state.attempt,
        tone: 'error',
        message: outcome.detail || (outcome.status === 'interrupted' ? '任务被中断，请稍后重试。' : '精修任务失败，请调整参数后重试。'),
      }
    }
    case 'edit':
      if (state.phase === 'compare' || state.phase === 'failed') return { phase: 'editing', attempt: state.attempt }
      return state
    default:
      return state
  }
}

// ---------------------------------------------------------------- 分屏对比几何

export type CompareZoom = 'fit' | 1 | 2

export interface DisplaySize extends ImageSize {
  scale: number
}

export interface Point {
  x: number
  y: number
}

/** 以结果图像素为基准计算显示尺寸：适应 = 完整可见且不放大；100% / 200% = 结果图像素的 1 / 2 倍。 */
export function compareDisplaySize(natural: ImageSize, viewport: ImageSize, zoom: CompareZoom): DisplaySize {
  if (!(natural.width > 0 && natural.height > 0)) return { width: 0, height: 0, scale: 1 }
  let scale: number
  if (zoom === 'fit') {
    scale =
      viewport.width > 0 && viewport.height > 0
        ? Math.min(1, viewport.width / natural.width, viewport.height / natural.height)
        : 1
  } else {
    scale = zoom
  }
  return { width: Math.round(natural.width * scale), height: Math.round(natural.height * scale), scale }
}

function clampAxis(offset: number, display: number, viewport: number): number {
  if (display <= viewport) return Math.round((viewport - display) / 2)
  return Math.round(Math.min(0, Math.max(viewport - display, offset)))
}

/** 平移偏移（图片左上角相对视口）：图片小于视口时居中，大于视口时限制在不露空白的范围。 */
export function clampPan(pan: Point, display: ImageSize, viewport: ImageSize): Point {
  return { x: clampAxis(pan.x, display.width, viewport.width), y: clampAxis(pan.y, display.height, viewport.height) }
}

export function centerPan(display: ImageSize, viewport: ImageSize): Point {
  return clampPan(
    { x: (viewport.width - display.width) / 2, y: (viewport.height - display.height) / 2 },
    display,
    viewport,
  )
}

/** 切换缩放时保持视口中心对应的图片位置不变。 */
export function rezoomPan(pan: Point, oldScale: number, newDisplay: DisplaySize, viewport: ImageSize): Point {
  if (!(oldScale > 0)) return centerPan(newDisplay, viewport)
  const cx = (viewport.width / 2 - pan.x) / oldScale
  const cy = (viewport.height / 2 - pan.y) / oldScale
  return clampPan(
    { x: viewport.width / 2 - cx * newDisplay.scale, y: viewport.height / 2 - cy * newDisplay.scale },
    newDisplay,
    viewport,
  )
}

export function clampSplit(value: number): number {
  if (!Number.isFinite(value)) return 0.5
  return Math.min(1, Math.max(0, value))
}

/** 指针位置换算分割线比例（0 = 全显示处理后，1 = 全显示处理前）。 */
export function splitFromPointer(clientX: number, rectLeft: number, rectWidth: number): number {
  if (!(rectWidth > 0)) return 0.5
  return clampSplit((clientX - rectLeft) / rectWidth)
}

/** 键盘调节分割线：←/→ 每次 2%（Shift 10%），Home/End 到两端；不处理的按键返回 null。 */
export function stepSplit(current: number, key: string, large = false): number | null {
  const step = large ? 0.1 : 0.02
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      return clampSplit(Math.round((current - step) * 100) / 100)
    case 'ArrowRight':
    case 'ArrowUp':
      return clampSplit(Math.round((current + step) * 100) / 100)
    case 'Home':
      return 0
    case 'End':
      return 1
    case 'PageDown':
      return clampSplit(Math.round((current - 0.1) * 100) / 100)
    case 'PageUp':
      return clampSplit(Math.round((current + 0.1) * 100) / 100)
    default:
      return null
  }
}

/** 顶层（处理前）在视口坐标下的裁切：只显示分割线左侧。 */
export function splitClipPath(ratio: number): string {
  const right = Math.round((1 - clampSplit(ratio)) * 10000) / 100
  return `inset(0 ${right}% 0 0)`
}

/** 透明图背景棋盘格（颜色取自主题调色板）。 */
export function checkerboardStyle(palette: Pick<CanvasComparePalette, 'checkerLight' | 'checkerDark'>, cell = 12) {
  const { checkerLight: a, checkerDark: b } = palette
  return {
    backgroundColor: a,
    backgroundImage: `conic-gradient(${b} 25%, ${a} 0 50%, ${b} 0 75%, ${a} 0)`,
    backgroundSize: `${cell * 2}px ${cell * 2}px`,
  }
}

// ---------------------------------------------------------------- 羽化预览

/** 羽化半径按源图像素计；预览叠加层按显示比例换算为 CSS blur 半径（保留 1 位小数）。 */
export function featherPreviewBlurPx(featherPx: number, sourceWidth: number, displayWidth: number): number {
  const feather = clampFeatherPx(featherPx)
  if (feather === 0 || !(sourceWidth > 0) || !(displayWidth > 0)) return 0
  return Math.round(((feather * displayWidth) / sourceWidth) * 10) / 10
}

// ---------------------------------------------------------------- 历史结果标签与对比入口

export interface HistoryEditInfo {
  mode: ImageEditMode
  modeLabel: string
  /** 专有后处理引擎产出 */
  toolEngine: boolean
  /** 羽化被跳过（尺寸不匹配） */
  featherSkipped: boolean
  /** 超分倍率标签（实际倍率优先） */
  scaleLabel: string | null
  /** 专有服务输入先被缩小 */
  inputDownscaled: boolean
  /** 可对比（结果就绪且记录了源图） */
  canCompare: boolean
  beforeObjectId: string | null
  afterObjectId: string | null
  /** 抠图结果需棋盘格背景 */
  transparent: boolean
}

const EDIT_MODES = new Set<string>(Object.keys(IMAGE_EDIT_MODE_LABELS))

/** 精修产生的历史结果的标签与「对比源图」入口信息；非精修结果返回 null。 */
export function historyEditInfo(item: Pick<CanvasResult, 'kind' | 'status' | 'media_object_id' | 'params'>): HistoryEditInfo | null {
  const params = item.params ?? {}
  const rawMode = params.edit_mode
  if (typeof rawMode !== 'string' || !EDIT_MODES.has(rawMode)) return null
  const mode = rawMode as ImageEditMode
  const from = typeof params.from_object_id === 'string' && params.from_object_id ? params.from_object_id : null
  const effective = typeof params.effective_scale === 'number' && params.effective_scale > 0 ? params.effective_scale : null
  const scale = params.scale === 2 || params.scale === 4 ? params.scale : null
  const canCompare = item.kind === 'image' && item.status === 'ready' && Boolean(item.media_object_id) && from !== null
  return {
    mode,
    modeLabel: IMAGE_EDIT_MODE_LABELS[mode],
    toolEngine: params.engine === 'tool',
    featherSkipped: mode === 'inpaint' && params.feather_applied === false,
    scaleLabel: mode === 'upscale' ? (effective != null ? formatScale(effective) : scale != null ? formatScale(scale) : null) : null,
    inputDownscaled: params.input_downscaled === true,
    canCompare,
    beforeObjectId: from,
    afterObjectId: canCompare ? item.media_object_id : null,
    transparent: mode === 'remove_bg',
  }
}

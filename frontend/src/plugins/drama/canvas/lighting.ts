/** 电影布光控制器与角色设定表纯逻辑（5 大电影预设、极坐标换算、中文摘要与模型能力前端提示）。 */

import type { AIConfig } from '../../../api/types'
import type {
  CanvasLightingSettings,
  CanvasLightSource,
  ImageAspectRatio,
  LightingContrastRatio,
  LightingGelColor,
  LightingPresetKey,
} from './types'

export type LightRoleKey = 'key' | 'fill' | 'rim'

export interface LightingPresetItem {
  key: Exclude<LightingPresetKey, 'custom'>
  label: string
  description: string
  config: CanvasLightingSettings
}

export const DEFAULT_TURNAROUND_LABELS: readonly [string, string, string] = ['正面视图', '侧面视图', '背面视图']
export const DEFAULT_EXPRESSION_LABELS: readonly [string, string, string, string] = ['平静', '喜悦', '愤怒', '悲伤']

export const CONTRAST_RATIO_OPTIONS: ReadonlyArray<{ value: LightingContrastRatio; label: string; hint: string }> = [
  { value: '1:1', label: '1:1 平光', hint: '几乎无硬阴影，暗部通透' },
  { value: '2:1', label: '2:1 自然', hint: '柔和自然明暗过渡' },
  { value: '4:1', label: '4:1 经典', hint: '受光面与背光面层次鲜明' },
  { value: '8:1', label: '8:1 强对比', hint: '高反差戏剧影调' },
  { value: '16:1', label: '16:1 低调', hint: '浓重阴影与边缘高光' },
]

export const GEL_OPTIONS: ReadonlyArray<{ value: LightingGelColor; label: string }> = [
  { value: 'none', label: '无色纸' },
  { value: 'warm_amber', label: '暖琥珀' },
  { value: 'cool_blue', label: '冷蓝' },
  { value: 'cyan', label: '赛博青' },
  { value: 'magenta', label: '霓虹洋红' },
  { value: 'red', label: '戏剧绯红' },
  { value: 'emerald', label: '翡翠绿' },
]

export const LIGHT_ROLE_META: Record<LightRoleKey, { short: string; label: string; hint: string }> = {
  key: { short: 'K', label: '主光 Key', hint: '主导面部受光面与主投影方向' },
  fill: { short: 'F', label: '补光 Fill', hint: '调节暗部阴影深度与柔化过渡' },
  rim: { short: 'R', label: '轮廓光 Rim', hint: '勾勒发丝与肩部边缘，分离主体与背景' },
}

export const LIGHTING_PRESETS: readonly LightingPresetItem[] = [
  {
    key: 'rembrandt',
    label: '伦勃朗光',
    description: '45° 高位暖侧光在暗面眼下形成经典三角受光区，塑造厚重电影立体感',
    config: {
      preset: 'rembrandt',
      contrast_ratio: '4:1',
      ambient_kelvin: 5000,
      key: { enabled: true, azimuth: 45, elevation: 45, intensity: 90, kelvin: 4200, gel: 'none' },
      fill: { enabled: true, azimuth: -55, elevation: 15, intensity: 25, kelvin: 5600, gel: 'none' },
      rim: { enabled: true, azimuth: -145, elevation: 40, intensity: 35, kelvin: 5200, gel: 'none' },
      keep_subject: true,
    },
  },
  {
    key: 'butterfly',
    label: '蝴蝶光',
    description: '正前上方主光配合正下柔光板补光，鼻下呈蝴蝶形柔和阴影，突出精致五官',
    config: {
      preset: 'butterfly',
      contrast_ratio: '2:1',
      ambient_kelvin: 5400,
      key: { enabled: true, azimuth: 0, elevation: 55, intensity: 90, kelvin: 5200, gel: 'none' },
      fill: { enabled: true, azimuth: 0, elevation: -15, intensity: 50, kelvin: 5400, gel: 'none' },
      rim: { enabled: true, azimuth: 180, elevation: 45, intensity: 45, kelvin: 5600, gel: 'none' },
      keep_subject: true,
    },
  },
  {
    key: 'cyber_neon',
    label: '赛博双色霓虹',
    description: '右侧洋红霓虹主光叠加左侧冷青蓝轮廓光，打造高对比赛博朋克夜景氛围',
    config: {
      preset: 'cyber_neon',
      contrast_ratio: '8:1',
      ambient_kelvin: 7200,
      key: { enabled: true, azimuth: 70, elevation: 20, intensity: 90, kelvin: 3200, gel: 'magenta' },
      fill: { enabled: true, azimuth: -45, elevation: 0, intensity: 20, kelvin: 7600, gel: 'cool_blue' },
      rim: { enabled: true, azimuth: -115, elevation: 30, intensity: 95, kelvin: 8000, gel: 'cyan' },
      keep_subject: true,
    },
  },
  {
    key: 'golden_hour',
    label: '黄金时刻逆光',
    description: '低角度暖金逆光勾勒发丝与肩部边缘光晕，温柔暖调贯穿画面',
    config: {
      preset: 'golden_hour',
      contrast_ratio: '4:1',
      ambient_kelvin: 3800,
      key: { enabled: true, azimuth: 35, elevation: 20, intensity: 75, kelvin: 3200, gel: 'none' },
      fill: { enabled: true, azimuth: -40, elevation: 10, intensity: 40, kelvin: 4800, gel: 'none' },
      rim: { enabled: true, azimuth: -150, elevation: 18, intensity: 100, kelvin: 2800, gel: 'warm_amber' },
      keep_subject: true,
    },
  },
  {
    key: 'low_key',
    label: '低调悬疑',
    description: '单侧强硬侧光关闭补光，辅以冷蓝背侧勾边，保留大面积深邃暗部与悬疑张力',
    config: {
      preset: 'low_key',
      contrast_ratio: '16:1',
      ambient_kelvin: 6800,
      key: { enabled: true, azimuth: 85, elevation: 30, intensity: 95, kelvin: 5800, gel: 'none' },
      fill: { enabled: false, azimuth: -50, elevation: 15, intensity: 0, kelvin: 5600, gel: 'none' },
      rim: { enabled: true, azimuth: -130, elevation: 50, intensity: 65, kelvin: 7800, gel: 'cool_blue' },
      keep_subject: true,
    },
  },
]

export function cloneLightSource(src: CanvasLightSource): CanvasLightSource {
  return {
    enabled: Boolean(src.enabled),
    azimuth: Number(src.azimuth),
    elevation: Number(src.elevation),
    intensity: Number(src.intensity),
    kelvin: Number(src.kelvin),
    gel: src.gel,
  }
}

export function cloneLightingSettings(cfg: CanvasLightingSettings): CanvasLightingSettings {
  return {
    preset: cfg.preset,
    contrast_ratio: cfg.contrast_ratio,
    ambient_kelvin: Number(cfg.ambient_kelvin),
    key: cloneLightSource(cfg.key),
    fill: cloneLightSource(cfg.fill),
    rim: cloneLightSource(cfg.rim),
    keep_subject: Boolean(cfg.keep_subject),
  }
}

export function createDefaultLightingSettings(
  preset: Exclude<LightingPresetKey, 'custom'> = 'rembrandt',
): CanvasLightingSettings {
  const hit = LIGHTING_PRESETS.find((item) => item.key === preset) ?? LIGHTING_PRESETS[0]
  return cloneLightingSettings(hit.config)
}

export function hasActiveLight(cfg: CanvasLightingSettings): boolean {
  return (
    (cfg.key.enabled && cfg.key.intensity > 0) ||
    (cfg.fill.enabled && cfg.fill.intensity > 0) ||
    (cfg.rim.enabled && cfg.rim.intensity > 0)
  )
}

export function normalizeAzimuth(azimuth: number): number {
  let a = ((azimuth + 180) % 360 + 360) % 360 - 180
  if (Object.is(a, -0)) a = 0
  return Math.round(a)
}

export function describeAzimuth(azimuth: number): string {
  const a = normalizeAzimuth(azimuth)
  if (Math.abs(a) <= 20) return '正面'
  if (a > 20 && a <= 115) return '右侧'
  if (a > 115 && a < 160) return '右后'
  if (a < -20 && a >= -115) return '左侧'
  if (a < -115 && a > -160) return '左后'
  return '正背'
}

export function describeKelvinTone(kelvin: number): string {
  if (kelvin <= 3800) return '暖橙'
  if (kelvin <= 4800) return '暖白'
  if (kelvin <= 6000) return '日光'
  return '冷蓝'
}

export function describeLightingPreset(preset: LightingPresetKey): string {
  if (preset === 'custom') return '自定义布光'
  return LIGHTING_PRESETS.find((item) => item.key === preset)?.label ?? '自定义布光'
}

/** 生成与后端 canvas_lighting.describe_lighting 一致的中文电影布光摘要。 */
export function describeLightingRig(cfg: CanvasLightingSettings): string {
  const active: string[] = []
  const items: ReadonlyArray<{ label: string; src: CanvasLightSource }> = [
    { label: '主光', src: cfg.key },
    { label: '补光', src: cfg.fill },
    { label: '轮廓光', src: cfg.rim },
  ]
  for (const { label, src } of items) {
    if (!src.enabled || src.intensity <= 0) continue
    active.push(`${describeAzimuth(src.azimuth)}${describeKelvinTone(src.kelvin)}${label}(${src.kelvin}K/${src.intensity}%)`)
  }
  const summary = active.length > 0 ? active.join(' + ') : '未启用光源'
  return `${describeLightingPreset(cfg.preset)} · ${summary} · 光比 ${cfg.contrast_ratio}`
}

/** 将球面方位角（-180..180）与俯仰角（-30..85）映射为 2D 极坐标舞台上的 SVG 坐标（0° 在底部正前方）。 */
export function polarToStageCoords(
  azimuth: number,
  elevation: number,
  cx: number,
  cy: number,
  minR: number,
  maxR: number,
): { x: number; y: number } {
  const clampedEl = Math.max(-30, Math.min(85, elevation))
  // 俯仰越高（+85°）越靠近中心顶光，越低（-30°）越靠近外环低位光
  const norm = (85 - clampedEl) / 115
  const r = minR + norm * (maxR - minR)
  const rad = ((90 - azimuth) * Math.PI) / 180
  return {
    x: cx + Math.cos(rad) * r,
    y: cy + Math.sin(rad) * r,
  }
}

/** 将 2D 极坐标舞台上的指针坐标反算为 (azimuth, elevation)。 */
export function stageCoordsToPolar(
  x: number,
  y: number,
  cx: number,
  cy: number,
  minR: number,
  maxR: number,
): { azimuth: number; elevation: number } {
  const dx = x - cx
  const dy = y - cy
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI
  let nextAz = Math.round(90 - angleDeg)
  if (nextAz > 180) nextAz -= 360
  if (nextAz < -180) nextAz += 360
  const dist = Math.hypot(dx, dy)
  const clampedR = Math.max(minR, Math.min(maxR, dist))
  const nextEl = Math.round(85 - ((clampedR - minR) / Math.max(1, maxR - minR)) * 115)
  return {
    azimuth: Math.max(-180, Math.min(180, nextAz)),
    elevation: Math.max(-30, Math.min(85, nextEl)),
  }
}

/** 与后端 canvas_run.validate_image_model_capability 同源的前端图片模型能力提示函数。 */
export function checkImageModelCapability(
  config: { provider?: string | null; model?: string | null } | null | undefined,
  options: {
    hasReferences?: boolean
    hasMask?: boolean
    aspectRatio?: ImageAspectRatio | null
  },
): { ok: true } | { ok: false; reason: string; suggestSquare?: boolean } {
  if (!config || !config.provider || !config.model) return { ok: true }
  const provider = config.provider.trim().toLowerCase()
  const model = config.model.trim()
  const lowered = model.toLowerCase()
  const hasReferences = Boolean(options.hasReferences)
  const hasMask = Boolean(options.hasMask)
  const ratio = options.aspectRatio ?? null

  if (provider === 'openai_compat') {
    if (hasMask && lowered === 'dall-e-3') {
      return { ok: false, reason: '当前图片模型不支持蒙版精修编辑，请换用支持参考图与蒙版编辑的模型' }
    }
    if (hasReferences && !hasMask && (lowered === 'dall-e-2' || lowered === 'dall-e-3')) {
      return { ok: false, reason: `当前图片模型（${model}）不支持参考图输入，请换用支持参考图的图片模型` }
    }
    if (ratio && ratio !== '1:1' && (lowered.startsWith('gpt-image-1') || lowered.startsWith('dall-e-'))) {
      return {
        ok: false,
        reason: `当前图片模型（${model}）仅支持 1:1 画幅，无法按 ${ratio} 生成；建议切换为 1:1 或换用支持多画幅的参考图模型（如 Gemini 原生生图）`,
        suggestSquare: true,
      }
    }
  } else if (provider === 'gemini') {
    if ((hasReferences || hasMask) && lowered.includes('imagen')) {
      return { ok: false, reason: `当前图片模型（${model}）不支持参考图或蒙版精修，请换用 Gemini 原生生图模型` }
    }
  }
  return { ok: true }
}

/** 根据弹窗内手动选择解析实际生效的图片模型（优先级：手动选择 > 画布顶部图片模型 > 本人默认图片模型）。 */
export function resolveSelectedImageModel(
  selectedId: number | null | undefined,
  imageConfigs: readonly AIConfig[],
  canvasImageConfigId?: number | null,
): AIConfig | null {
  if (selectedId != null) {
    return imageConfigs.find((cfg) => cfg.id === selectedId) ?? null
  }
  if (canvasImageConfigId != null) {
    return imageConfigs.find((cfg) => cfg.id === canvasImageConfigId) ?? null
  }
  return imageConfigs.find((cfg) => cfg.model_type === 'image' && cfg.is_default) ?? null
}

/**
 * 构造 edit-image / character-sheet 请求的模型绑定载荷：
 * - 显式传入 ai_config_id=id：按该 ID 执行并绑定到节点；
 * - 显式传入 ai_config_id=null：不固化到节点（new_version 清空旧绑定），执行回退画布图片模型或默认模型，并按实际生效模型携带 instance_key；
 * - 省略 ai_config_id：按节点原绑定 > 画布图片模型 > 默认模型解析。
 */
export function resolveImageRequestModel(
  req: { ai_config_id?: number | null },
  nodeAiConfigId: number | null | undefined,
  aiConfigs: readonly AIConfig[],
  canvasImageConfigId?: number | null,
): {
  hasExplicitModel: boolean
  ai_config_id?: number | null
  expected_config_instance_key?: string
} {
  const hasExplicitModel = Object.prototype.hasOwnProperty.call(req, 'ai_config_id')
  const explicitId = hasExplicitModel ? (req.ai_config_id ?? null) : (nodeAiConfigId ?? null)
  const effectiveId = explicitId ?? canvasImageConfigId ?? null
  const seen =
    effectiveId != null
      ? aiConfigs.find((cfg) => cfg.id === effectiveId && cfg.model_type === 'image')
      : aiConfigs.find((cfg) => cfg.model_type === 'image' && cfg.is_default)
  return {
    hasExplicitModel,
    ai_config_id: hasExplicitModel ? explicitId : (nodeAiConfigId ?? undefined),
    expected_config_instance_key: seen?.instance_key ?? undefined,
  }
}

/** 视频节点动态能力、运镜参数辅助与模型不兼容检测纯逻辑（与后端 VideoCapabilities 严格对齐）。 */

import { cloneNodeSettings } from './model'
import { describeMotionBrush, hasActiveMotionBrush } from './motionBrush'
import type {
  CanvasCameraControlSettings,
  CanvasEdge,
  CanvasNode,
  CanvasNodeSettings,
  CanvasVideoCapabilities,
  CharacterOrientation,
  EdgeRole,
  VideoCameraPreset,
  VideoQualityMode,
} from './types'

export const CAMERA_PRESET_LABELS: Record<VideoCameraPreset, string> = {
  none: '未启用',
  simple: '六轴自定义运镜',
  down_back: '下移拉远',
  forward_up: '推进上移',
  right_turn_forward: '右转推进',
  left_turn_forward: '左转推进',
}

export const CAMERA_PRESET_OPTIONS: ReadonlyArray<{ value: VideoCameraPreset; label: string }> = [
  { value: 'simple', label: CAMERA_PRESET_LABELS.simple },
  { value: 'down_back', label: CAMERA_PRESET_LABELS.down_back },
  { value: 'forward_up', label: CAMERA_PRESET_LABELS.forward_up },
  { value: 'right_turn_forward', label: CAMERA_PRESET_LABELS.right_turn_forward },
  { value: 'left_turn_forward', label: CAMERA_PRESET_LABELS.left_turn_forward },
]

export type CameraAxisKey = 'horizontal' | 'vertical' | 'pan' | 'tilt' | 'roll' | 'zoom'

export const CAMERA_AXIS_FIELDS: ReadonlyArray<{ key: CameraAxisKey; label: string; negHint: string; posHint: string }> = [
  { key: 'horizontal', label: '水平平移', negHint: '左移', posHint: '右移' },
  { key: 'vertical', label: '垂直升降', negHint: '下降', posHint: '上升' },
  { key: 'pan', label: '水平摇镜', negHint: '左摇', posHint: '右摇' },
  { key: 'tilt', label: '垂直俯仰', negHint: '下俯', posHint: '上仰' },
  { key: 'roll', label: '镜头翻滚', negHint: '逆时针', posHint: '顺时针' },
  { key: 'zoom', label: '推拉变焦', negHint: '拉远', posHint: '推近' },
]

export const QUALITY_MODE_LABELS: Record<VideoQualityMode, string> = {
  std: '标准（std）',
  pro: '高品质（pro）',
}

export const CHARACTER_ORIENTATION_LABELS: Record<CharacterOrientation, string> = {
  video: '跟随参考视频姿态',
  image: '跟随首帧角色朝向',
}

export function hasActiveCameraControl(cc: CanvasCameraControlSettings | null | undefined): boolean {
  if (!cc || cc.preset === 'none') return false
  return true
}

export interface VideoIncompatibilityIssue {
  key:
    | 'duration_seconds'
    | 'resolution'
    | 'aspect_ratio'
    | 'motion_ref'
    | 'style_ref'
    | 'last_frame'
    | 'camera_control'
    | 'camera_control_conflict'
    | 'motion_strength'
    | 'video_quality_mode'
    | 'negative_prompt'
    | 'character_orientation'
    | 'subject_binding'
    | 'motion_brush'
    | 'motion_brush_conflict'
  /** 是否可通过「一键清除不兼容参数」自动清理（连线类冲突需由用户换模型或改连线）。 */
  clearable: boolean
  message: string
}

export interface VideoIncomingSummary {
  videoRole: EdgeRole | null
  hasFirstFrame: boolean
  hasLastFrame: boolean
  imageCount: number
}

export function summarizeVideoIncoming(
  nodeId: string,
  edges: readonly CanvasEdge[],
  nodesById: ReadonlyMap<string, Pick<CanvasNode, 'id' | 'type' | 'ref_type'>>,
): VideoIncomingSummary {
  let videoRole: EdgeRole | null = null
  let hasFirstFrame = false
  let hasLastFrame = false
  let imageCount = 0
  for (const edge of edges) {
    if (edge.target_id !== nodeId) continue
    const src = nodesById.get(edge.source_id)
    if (!src) continue
    const role: EdgeRole = edge.role ?? 'default'
    if (src.type === 'video' && src.ref_type == null) {
      videoRole = role
    } else if (src.type === 'image' || src.type === 'stage3d') {
      imageCount += 1
      if (role === 'first_frame') hasFirstFrame = true
      if (role === 'last_frame') hasLastFrame = true
    }
  }
  return { videoRole, hasFirstFrame, hasLastFrame, imageCount }
}

/**
 * 按当前有效视频模型能力检测节点草稿与上游连线的硬性不兼容项。
 * 切换模型时不会静默抹除草稿，而是明确提示并支持一键清除不兼容参数。
 */
export function detectVideoIncompatibilities(
  settings: CanvasNodeSettings,
  incoming: VideoIncomingSummary,
  caps: CanvasVideoCapabilities | null | undefined,
): VideoIncompatibilityIssue[] {
  if (!caps || !caps.available) return []
  const issues: VideoIncompatibilityIssue[] = []

  if (
    settings.duration_seconds !== undefined &&
    caps.allowed_durations.length > 0 &&
    !caps.allowed_durations.includes(settings.duration_seconds)
  ) {
    issues.push({
      key: 'duration_seconds',
      clearable: true,
      message: `时长 ${settings.duration_seconds} 秒不受当前模型支持（支持：${caps.allowed_durations.join(' / ')} 秒）`,
    })
  }
  if (
    settings.resolution !== undefined &&
    caps.resolutions.length > 0 &&
    !caps.resolutions.includes(settings.resolution)
  ) {
    issues.push({
      key: 'resolution',
      clearable: true,
      message: `分辨率 ${settings.resolution} 不受当前模型支持（支持：${caps.resolutions.join(' / ')}）`,
    })
  }
  if (
    settings.aspect_ratio !== undefined &&
    caps.aspect_ratios.length > 0 &&
    !caps.aspect_ratios.includes(settings.aspect_ratio)
  ) {
    issues.push({
      key: 'aspect_ratio',
      clearable: true,
      message: `画幅 ${settings.aspect_ratio} 不受当前模型支持（支持：${caps.aspect_ratios.join(' / ')}）`,
    })
  }
  if (incoming.videoRole === 'motion_ref' && !caps.supports_motion_ref) {
    issues.push({
      key: 'motion_ref',
      clearable: false,
      message: '当前视频模型不支持「动作参考（V2V）」连线，请切换支持动作迁移的模型（如可灵、Seedance、MiniMax、万相）或断开该连线',
    })
  }
  if (incoming.videoRole === 'style_ref' && !caps.supports_style_ref) {
    issues.push({
      key: 'style_ref',
      clearable: false,
      message: '当前视频模型不支持「视频重绘」连线，请切换支持的模型或断开该连线',
    })
  }
  if (incoming.hasLastFrame && !caps.supports_last_frame) {
    issues.push({
      key: 'last_frame',
      clearable: false,
      message: '当前视频模型不支持尾帧控制，请切换模型或改用其他连线角色',
    })
  }

  const cameraActive = hasActiveCameraControl(settings.camera_control)
  if (cameraActive) {
    if (!caps.supports_camera_control) {
      issues.push({
        key: 'camera_control',
        clearable: true,
        message: '当前视频模型不支持镜头运镜控制（camera_control）',
      })
    } else if (
      settings.camera_control &&
      caps.camera_presets.length > 0 &&
      !caps.camera_presets.includes(settings.camera_control.preset)
    ) {
      issues.push({
        key: 'camera_control',
        clearable: true,
        message: `运镜预设「${CAMERA_PRESET_LABELS[settings.camera_control.preset] ?? settings.camera_control.preset}」不受当前模型支持`,
      })
    } else if (incoming.hasLastFrame) {
      issues.push({
        key: 'camera_control_conflict',
        clearable: true,
        message: '镜头运镜控制与尾帧连线互斥，请清除运镜参数或取消尾帧连线',
      })
    } else if (incoming.videoRole === 'motion_ref' || incoming.videoRole === 'style_ref') {
      issues.push({
        key: 'camera_control_conflict',
        clearable: true,
        message: '镜头运镜控制与 V2V 参考视频连线互斥，请清除运镜参数或断开参考视频',
      })
    }
  }

  if (settings.motion_strength !== undefined && !caps.supports_motion_strength) {
    issues.push({
      key: 'motion_strength',
      clearable: true,
      message: '当前视频模型不支持动作幅度 / 提示词紧贴度（motion_strength）',
    })
  }
  if (settings.video_quality_mode !== undefined && !caps.supports_quality_mode) {
    issues.push({
      key: 'video_quality_mode',
      clearable: true,
      message: '当前视频模型不支持画质档位（std / pro）切换',
    })
  }
  if (settings.negative_prompt && settings.negative_prompt.trim() && !caps.supports_negative_prompt) {
    issues.push({
      key: 'negative_prompt',
      clearable: true,
      message: '当前视频模型不支持反向提示词（negative_prompt）',
    })
  }
  if (settings.character_orientation !== undefined && !caps.supports_character_orientation) {
    issues.push({
      key: 'character_orientation',
      clearable: true,
      message: '当前视频模型不支持角色朝向控制（character_orientation）',
    })
  }
  if (settings.subject_binding && !caps.supports_subject_binding) {
    issues.push({
      key: 'subject_binding',
      clearable: true,
      message: '当前视频模型不支持主体特征强绑定（请切换至可灵等支持模型）',
    })
  }
  if (hasActiveMotionBrush(settings.motion_brush)) {
    if (!caps.supports_motion_brush) {
      issues.push({
        key: 'motion_brush',
        clearable: true,
        message: '当前视频模型不支持首帧运动轨迹笔刷（请换用支持运动笔刷的可灵模型或清除笔刷）',
      })
    } else if (!incoming.hasFirstFrame) {
      issues.push({
        key: 'motion_brush_conflict',
        clearable: false,
        message: '使用首帧运动轨迹笔刷前，请先为视频节点连接首帧图片（first_frame）',
      })
    } else if (incoming.hasLastFrame) {
      issues.push({
        key: 'motion_brush_conflict',
        clearable: true,
        message: '运动笔刷与尾帧控制互斥，请移除尾帧连线或清除运动笔刷',
      })
    } else if (incoming.videoRole === 'motion_ref' || incoming.videoRole === 'style_ref') {
      issues.push({
        key: 'motion_brush_conflict',
        clearable: true,
        message: '运动笔刷与 V2V 参考视频互斥，请断开参考视频或清除运动笔刷',
      })
    } else if (hasActiveCameraControl(settings.camera_control)) {
      issues.push({
        key: 'motion_brush_conflict',
        clearable: true,
        message: '运动笔刷与原生镜头运镜控制互斥，请二选一',
      })
    } else if (settings.subject_binding || incoming.imageCount > 1) {
      issues.push({
        key: 'motion_brush_conflict',
        clearable: true,
        message: '运动笔刷仅适用于单首帧图生视频模式，不支持同时开启主体绑定或多参考图',
      })
    }
  }
  return issues
}

/** 仅清理当前模型不兼容的节点参数，完整保留其余兼容参数与模型绑定。 */
export function clearIncompatibleVideoSettings(
  settings: CanvasNodeSettings,
  incoming: VideoIncomingSummary,
  caps: CanvasVideoCapabilities,
): CanvasNodeSettings {
  const next = cloneNodeSettings(settings)
  const issues = detectVideoIncompatibilities(settings, incoming, caps)
  for (const issue of issues) {
    if (!issue.clearable) continue
    switch (issue.key) {
      case 'duration_seconds':
        delete next.duration_seconds
        break
      case 'resolution':
        delete next.resolution
        break
      case 'aspect_ratio':
        delete next.aspect_ratio
        break
      case 'camera_control':
      case 'camera_control_conflict':
        delete next.camera_control
        break
      case 'motion_strength':
        delete next.motion_strength
        break
      case 'video_quality_mode':
        delete next.video_quality_mode
        break
      case 'negative_prompt':
        delete next.negative_prompt
        break
      case 'character_orientation':
        delete next.character_orientation
        break
      case 'subject_binding':
        delete next.subject_binding
        break
      case 'motion_brush':
      case 'motion_brush_conflict':
        delete next.motion_brush
        break
    }
  }
  return next
}

/** 生成视频节点卡片上展示的精简原生控制摘要徽章。 */
export function describeVideoNativeBadges(settings: CanvasNodeSettings): string[] {
  const badges: string[] = []
  if (hasActiveCameraControl(settings.camera_control) && settings.camera_control) {
    badges.push(
      settings.camera_control.preset === 'simple'
        ? '六轴运镜'
        : `运镜 · ${CAMERA_PRESET_LABELS[settings.camera_control.preset]}`,
    )
  }
  if (settings.video_quality_mode === 'pro') badges.push('Pro 高画质')
  if (settings.subject_binding) badges.push('主体绑定')
  if (settings.character_orientation) {
    badges.push(settings.character_orientation === 'image' ? '朝向：首帧' : '朝向：参考视频')
  }
  if (settings.motion_strength !== undefined) {
    badges.push(`强度 ${settings.motion_strength.toFixed(2)}`)
  }
  if (hasActiveMotionBrush(settings.motion_brush)) {
    badges.push(describeMotionBrush(settings.motion_brush))
  }
  return badges
}

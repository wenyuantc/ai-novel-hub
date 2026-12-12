import { describe, expect, it } from 'vitest'
import type { CanvasEdge, CanvasNodeSettings, CanvasVideoCapabilities } from './types'
import {
  clearIncompatibleVideoSettings,
  describeVideoNativeBadges,
  detectVideoIncompatibilities,
  hasActiveCameraControl,
  summarizeVideoIncoming,
} from './videoCapabilities'

const KLING_CAPS: CanvasVideoCapabilities = {
  available: true,
  provider: 'kling',
  supports_first_frame: true,
  supports_last_frame: true,
  max_images: 4,
  max_videos: 1,
  max_audios: 0,
  allowed_durations: [5, 10],
  resolutions: ['720p', '1080p'],
  aspect_ratios: ['16:9', '9:16', '1:1'],
  supports_motion_ref: true,
  supports_style_ref: true,
  supports_camera_control: true,
  camera_presets: ['simple', 'down_back', 'forward_up', 'right_turn_forward', 'left_turn_forward'],
  supports_motion_strength: true,
  supports_quality_mode: true,
  supports_negative_prompt: true,
  supports_character_orientation: true,
  supports_subject_binding: true,
  supports_motion_brush: true,
  has_public_media_url: true,
}

const OPENAI_CAPS: CanvasVideoCapabilities = {
  available: true,
  provider: 'openai_compat',
  supports_first_frame: true,
  supports_last_frame: false,
  max_images: 1,
  max_videos: 0,
  max_audios: 0,
  allowed_durations: [4, 8, 12],
  resolutions: ['720p', '1080p'],
  aspect_ratios: ['16:9', '9:16'],
  supports_motion_ref: false,
  supports_style_ref: false,
  supports_camera_control: false,
  camera_presets: [],
  supports_motion_strength: false,
  supports_quality_mode: false,
  supports_negative_prompt: false,
  supports_character_orientation: false,
  supports_subject_binding: false,
  supports_motion_brush: false,
  has_public_media_url: false,
}

describe('视频动态能力与不兼容检测', () => {
  it('切换至不兼容模型时保留原草稿并精准列出不兼容项，一键清除仅删除可清理参数', () => {
    const draft: CanvasNodeSettings = {
      ai_config_id: 9,
      aspect_ratio: '16:9',
      resolution: '1080p',
      duration_seconds: 5,
      camera_control: { preset: 'simple', zoom: 4 },
      motion_strength: 0.7,
      video_quality_mode: 'pro',
      negative_prompt: 'watermark',
      character_orientation: 'video',
      subject_binding: true,
    }
    const nodesById = new Map([
      ['v1', { id: 'v1', type: 'video' as const, ref_type: null }],
      ['v2', { id: 'v2', type: 'video' as const, ref_type: null }],
    ])
    const edges: CanvasEdge[] = [{ source_id: 'v1', target_id: 'v2', role: 'motion_ref' }]
    const incoming = summarizeVideoIncoming('v2', edges, nodesById)

    const issues = detectVideoIncompatibilities(draft, incoming, OPENAI_CAPS)
    const keys = issues.map((i) => i.key)
    expect(keys).toContain('duration_seconds')
    expect(keys).toContain('motion_ref')
    expect(keys).toContain('camera_control')
    expect(keys).toContain('motion_strength')
    expect(keys).toContain('video_quality_mode')
    expect(keys).toContain('negative_prompt')
    expect(keys).toContain('character_orientation')
    expect(keys).toContain('subject_binding')

    // motion_ref 为连线冲突不可由清理设置消除
    expect(issues.find((i) => i.key === 'motion_ref')?.clearable).toBe(false)

    const cleaned = clearIncompatibleVideoSettings(draft, incoming, OPENAI_CAPS)
    expect(cleaned.ai_config_id).toBe(9)
    expect(cleaned.aspect_ratio).toBe('16:9')
    expect(cleaned.resolution).toBe('1080p')
    expect(cleaned.duration_seconds).toBeUndefined()
    expect(cleaned.camera_control).toBeUndefined()
    expect(cleaned.motion_strength).toBeUndefined()
    expect(cleaned.video_quality_mode).toBeUndefined()
    expect(cleaned.negative_prompt).toBeUndefined()
    expect(cleaned.character_orientation).toBeUndefined()
    expect(cleaned.subject_binding).toBeUndefined()
    // 原草稿对象未被原地修改
    expect(draft.camera_control?.zoom).toBe(4)
  })

  it('可灵运镜控制与尾帧或 V2V 参考视频互斥检测', () => {
    const ccDraft: CanvasNodeSettings = {
      duration_seconds: 5,
      camera_control: { preset: 'down_back' },
    }
    const withLastFrame = { videoRole: null, hasFirstFrame: true, hasLastFrame: true, imageCount: 2 }
    const issuesLast = detectVideoIncompatibilities(ccDraft, withLastFrame, KLING_CAPS)
    expect(issuesLast.map((i) => i.key)).toEqual(['camera_control_conflict'])

    const withMotionRef = { videoRole: 'motion_ref' as const, hasFirstFrame: true, hasLastFrame: false, imageCount: 1 }
    const issuesMotion = detectVideoIncompatibilities(ccDraft, withMotionRef, KLING_CAPS)
    expect(issuesMotion.map((i) => i.key)).toEqual(['camera_control_conflict'])

    expect(hasActiveCameraControl({ preset: 'none' })).toBe(false)
    expect(hasActiveCameraControl({ preset: 'simple', zoom: 1.5 })).toBe(true)
    expect(hasActiveCameraControl({ preset: 'forward_up' })).toBe(true)
  })

  it('describeVideoNativeBadges 生成简洁视频卡片摘要', () => {
    expect(
      describeVideoNativeBadges({
        camera_control: { preset: 'forward_up' },
        video_quality_mode: 'pro',
        subject_binding: true,
        character_orientation: 'image',
        motion_strength: 0.65,
      }),
    ).toEqual(['运镜 · 推进上移', 'Pro 高画质', '主体绑定', '朝向：首帧', '强度 0.65'])
  })
})

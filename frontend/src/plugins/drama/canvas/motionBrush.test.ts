import { describe, expect, it } from 'vitest'
import { extractWorkflowGraph } from './layout'
import { cloneNodeSettings } from './model'
import {
  appendTrajectoryPointWithSmoothHandle,
  buildBezierSvgPath,
  clientToNormalized,
  cloneMotionBrushSettings,
  computeContainedImageRect,
  countMotionBrushPoints,
  describeMotionBrush,
  normalizedToLocal,
  sampleBezierNormalized,
  sampleBezierPixels,
  thinStrokePoints,
  validateMotionBrushDraft,
} from './motionBrush'
import type { CanvasMotionBrushSettings, CanvasNode, CanvasVideoCapabilities } from './types'
import { clearIncompatibleVideoSettings, detectVideoIncompatibilities } from './videoCapabilities'

const SAMPLE_BRUSH: CanvasMotionBrushSettings = {
  regions: [
    {
      id: 'r1',
      color_index: 0,
      mask_strokes: [{ radius: 0.05, points: [[0.2, 0.4], [0.3, 0.44]] }],
      trajectory: [
        { x: 0.25, y: 0.42, cp_out: [0.4, 0.25] },
        { x: 0.75, y: 0.55, cp_in: [0.6, 0.7] },
      ],
    },
  ],
  static_strokes: [{ radius: 0.06, points: [[0.85, 0.8], [0.92, 0.85]] }],
}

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

describe('首帧运动轨迹笔刷纯逻辑（与后端黄金向量锁死）', () => {
  it('直线与 S 型三次贝塞尔采样像素坐标与 Python 端 100% 一致', () => {
    // 黄金向量 1（与 backend/tests/test_video_motion_brush.py 一字不差）
    const linePx = sampleBezierPixels(
      [
        { x: 0.1, y: 0.2 },
        { x: 0.9, y: 0.8 },
      ],
      1280,
      720,
      5,
    )
    expect(linePx).toEqual([
      { x: 128, y: 144 },
      { x: 384, y: 252 },
      { x: 639, y: 359 },
      { x: 895, y: 467 },
      { x: 1151, y: 575 },
    ])

    // 黄金向量 2：对称 S 型曲线（全 9 点与 Python 端锁死一致）
    const sCurve = [
      { x: 0.1, y: 0.5, cp_out: [0.3, 0.1] as [number, number] },
      { x: 0.9, y: 0.5, cp_in: [0.7, 0.9] as [number, number] },
    ]
    const norm = sampleBezierNormalized(sCurve, 9)
    expect(norm).toHaveLength(9)
    expect(norm[4][0]).toBeCloseTo(0.5, 3)
    expect(norm[4][1]).toBeCloseTo(0.5, 3)

    const sPx = sampleBezierPixels(sCurve, 1000, 1000, 9)
    expect(sPx).toEqual([
      { x: 100, y: 500 },
      { x: 174, y: 408 },
      { x: 289, y: 389 },
      { x: 398, y: 435 },
      { x: 499, y: 500 },
      { x: 601, y: 564 },
      { x: 710, y: 610 },
      { x: 825, y: 591 },
      { x: 899, y: 500 },
    ])
  })

  it('contain 留白区坐标双向换算精确且笔画抽稀保留首尾点', () => {
    // 800x600 容器内放 16:9（1600x900）图片：宽满 800，高 450，上下各留白 75px
    const rect = computeContainedImageRect(800, 600, 1600, 900)
    expect(rect).toEqual({ left: 0, top: 75, width: 800, height: 450 })

    const norm = clientToNormalized(400, 300, rect)
    expect(norm).toEqual([0.5, 0.5])
    expect(normalizedToLocal(0.5, 0.5, rect)).toEqual([400, 300])

    const svgPath = buildBezierSvgPath(SAMPLE_BRUSH.regions[0].trajectory, rect)
    expect(svgPath.startsWith('M ')).toBe(true)
    expect(svgPath).toContain(' C ')

    const dense: Array<[number, number]> = Array.from({ length: 400 }, (_, i) => [i / 399, 0.5])
    const thinned = thinStrokePoints(dense, 0.002, 64)
    expect(thinned.length).toBeLessThanOrEqual(64)
    expect(thinned[0]).toEqual([0, 0.5])
    expect(thinned[thinned.length - 1]).toEqual([1, 0.5])

    const extended = appendTrajectoryPointWithSmoothHandle([{ x: 0.1, y: 0.2 }], 0.7, 0.5)
    expect(extended).toHaveLength(2)
    expect(extended[0].cp_out).toEqual([0.3, 0.3])
    expect(extended[1].cp_in).toEqual([0.5, 0.4])
  })

  it('深拷贝、工作流导出与草稿校验完全隔离嵌套对象引用', () => {
    const cloned = cloneMotionBrushSettings(SAMPLE_BRUSH)
    expect(cloned).toEqual(SAMPLE_BRUSH)
    cloned.regions[0].trajectory[0].x = 0.99
    cloned.regions[0].mask_strokes[0].points[0][0] = 0.99
    expect(SAMPLE_BRUSH.regions[0].trajectory[0].x).toBe(0.25)
    expect(SAMPLE_BRUSH.regions[0].mask_strokes[0].points[0][0]).toBe(0.2)

    const clonedNodeSettings = cloneNodeSettings({ ai_config_id: 7, motion_brush: SAMPLE_BRUSH })
    expect(clonedNodeSettings.motion_brush).toEqual(SAMPLE_BRUSH)
    clonedNodeSettings.motion_brush!.regions[0].id = 'mutated'
    expect(SAMPLE_BRUSH.regions[0].id).toBe('r1')

    expect(describeMotionBrush(SAMPLE_BRUSH)).toBe('运动笔刷 · 1 组轨迹（含静止区）')
    expect(countMotionBrushPoints(SAMPLE_BRUSH)).toBe(6)
    expect(validateMotionBrushDraft(SAMPLE_BRUSH)).toEqual([])
    expect(
      validateMotionBrushDraft({
        regions: [{ id: 'r1', color_index: 0, mask_strokes: [], trajectory: [{ x: 0.1, y: 0.1 }] }],
      }),
    ).toHaveLength(2)

    const vNode: CanvasNode = {
      id: 'v1',
      canvas_id: 1,
      group_id: null,
      type: 'video',
      x: 0,
      y: 0,
      width: null,
      height: null,
      ref_type: null,
      ref_id: null,
      text: '',
      settings: { ai_config_id: 5, motion_brush: SAMPLE_BRUSH },
      current_result_id: null,
      current_result: null,
      latest_result: null,
      result_count: 0,
      reference: null,
      created_at: '2026-12-12T00:00:00Z',
      updated_at: '2026-12-12T00:00:00Z',
    }
    const wf = extractWorkflowGraph([vNode], [], [], new Set(['v1']))
    expect(wf?.graph.nodes[0].settings.ai_config_id).toBeUndefined()
    expect(wf?.graph.nodes[0].settings.motion_brush).toEqual(SAMPLE_BRUSH)
  })

  it('运动笔刷不兼容模型与互斥参数检测及一键清除', () => {
    const noBrushCaps: CanvasVideoCapabilities = { ...KLING_CAPS, supports_motion_brush: false }
    const issuesUnsupported = detectVideoIncompatibilities(
      { motion_brush: SAMPLE_BRUSH },
      { videoRole: null, hasFirstFrame: true, hasLastFrame: false, imageCount: 1 },
      noBrushCaps,
    )
    expect(issuesUnsupported.map((i) => i.key)).toEqual(['motion_brush'])

    const cleaned = clearIncompatibleVideoSettings(
      { duration_seconds: 5, motion_brush: SAMPLE_BRUSH },
      { videoRole: null, hasFirstFrame: true, hasLastFrame: false, imageCount: 1 },
      noBrushCaps,
    )
    expect(cleaned.duration_seconds).toBe(5)
    expect(cleaned.motion_brush).toBeUndefined()

    const issuesNoFirst = detectVideoIncompatibilities(
      { motion_brush: SAMPLE_BRUSH },
      { videoRole: null, hasFirstFrame: false, hasLastFrame: false, imageCount: 0 },
      KLING_CAPS,
    )
    expect(issuesNoFirst[0].key).toBe('motion_brush_conflict')
    expect(issuesNoFirst[0].clearable).toBe(false)

    const issuesCamConflict = detectVideoIncompatibilities(
      { motion_brush: SAMPLE_BRUSH, camera_control: { preset: 'down_back' } },
      { videoRole: null, hasFirstFrame: true, hasLastFrame: false, imageCount: 1 },
      KLING_CAPS,
    )
    expect(issuesCamConflict.map((i) => i.key)).toContain('motion_brush_conflict')
  })
})

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STAGE3D_JOINTS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_POSE_PRESETS,
  createDefaultStage3DSettings,
  mirrorPoseJoints,
} from './presets'
import {
  aspectRatioToResolution,
  cloneStage3DSettings,
  computeStage3DCameraFingerprint,
  computeViewSpaceDepthRange,
  focalMmToVerticalFov,
  quantizeMilli,
  sanitizeStage3DSettings,
  stripStage3DCharacterBindings,
  verticalFovToFocalMm,
} from './schema'
import { computeStage3DSpatialSummary, inferCameraAngleHint, projectPointToCamera } from './spatialSummary'

describe('Stage3D 动作预设、3-DOF 肩关节镜像与参数规范化', () => {
  it('8 套内置动作预设全部处于 18 自由度关节约束合法区间内', () => {
    expect(STAGE3D_POSE_PRESETS).toHaveLength(8)
    for (const preset of STAGE3D_POSE_PRESETS) {
      for (const c of STAGE3D_JOINT_CONSTRAINTS) {
        const val = preset.joints[c.key]
        expect(val).toBeGreaterThanOrEqual(c.min)
        expect(val).toBeLessThanOrEqual(c.max)
      }
    }
  })

  it('mirrorPoseJoints 正确镜像偏航角与 3-DOF 肩关节并满足双次镜像幂等', () => {
    const sample = {
      ...DEFAULT_STAGE3D_JOINTS,
      head_yaw: 24,
      torso_yaw: -15,
      l_shoulder_pitch: -30,
      l_shoulder_roll: 25,
      l_shoulder_yaw: 18,
      l_elbow_pitch: -40,
      r_shoulder_pitch: -90,
      r_shoulder_roll: 16,
      r_shoulder_yaw: -32,
      r_elbow_pitch: -65,
      l_hip_pitch: -20,
      r_hip_pitch: 15,
    }
    const mirrored = mirrorPoseJoints(sample)
    expect(mirrored.head_yaw).toBe(-24)
    expect(mirrored.torso_yaw).toBe(15)
    expect(mirrored.l_shoulder_pitch).toBe(-90)
    expect(mirrored.r_shoulder_pitch).toBe(-30)
    expect(mirrored.l_shoulder_roll).toBe(16)
    expect(mirrored.r_shoulder_roll).toBe(25)
    expect(mirrored.l_shoulder_yaw).toBe(32)
    expect(mirrored.r_shoulder_yaw).toBe(-18)
    expect(mirrored.l_hip_pitch).toBe(15)
    expect(mirrored.r_hip_pitch).toBe(-20)
    expect(mirrorPoseJoints(mirrored)).toEqual(sample)
  })

  it('深拷贝、工作流剥离 character_id 与异常值清洗隔离可变引用', () => {
    const base = createDefaultStage3DSettings('duel_confrontation')
    base.actors[0].character_id = 88
    const cloned = cloneStage3DSettings(base)
    cloned.actors[0].joints.l_shoulder_yaw = 42
    expect(base.actors[0].joints.l_shoulder_yaw).toBe(12)

    const stripped = stripStage3DCharacterBindings(base)
    expect(stripped.actors[0].character_id).toBeNull()
    expect(stripped.actors[0].name).toBe('高个剑客')
    expect(base.actors[0].character_id).toBe(88)

    const sanitized = sanitizeStage3DSettings({
      actors: [{ id: 'a1', name: '超界测试', height_scale: 99, position: [999, -99, NaN] }],
      cameras: [{ id: 'c1', name: '重合机位', position: [1, 1, 1], target: [1, 1, 1], focal_mm: 500 }],
    })
    expect(sanitized.actors[0].height_scale).toBe(1.4)
    expect(sanitized.actors[0].position[0]).toBe(50)
    expect(sanitized.actors[0].position[1]).toBe(-5)
    expect(sanitized.cameras[0].focal_mm).toBe(200)
    const dist = Math.hypot(
      sanitized.cameras[0].position[0] - sanitized.cameras[0].target[0],
      sanitized.cameras[0].position[1] - sanitized.cameras[0].target[1],
      sanitized.cameras[0].position[2] - sanitized.cameras[0].target[2],
    )
    expect(dist).toBeGreaterThanOrEqual(0.05)
  })
})

describe('Stage3D 焦段↔FOV、视图空间线性深度边界与空间投影摘要', () => {
  it('35mm 等效焦段与垂直视场角互逆且输出固定画幅分辨率', () => {
    for (const mm of [24, 35, 50, 85, 135]) {
      const fov = focalMmToVerticalFov(mm)
      expect(verticalFovToFocalMm(fov)).toBeCloseTo(mm, 1)
    }
    expect(focalMmToVerticalFov(50)).toBeCloseTo(26.99, 1)
    expect(aspectRatioToResolution('16:9')).toEqual({ width: 1280, height: 720, ratio: 16 / 9 })
    expect(aspectRatioToResolution('9:16')).toEqual({ width: 720, height: 1280, ratio: 9 / 16 })
    expect(aspectRatioToResolution('1:1')).toEqual({ width: 1024, height: 1024, ratio: 1 })
  })

  it('computeViewSpaceDepthRange 兼容空舞台、全在镜头后方及贴脸裁切保护', () => {
    expect(computeViewSpaceDepthRange([])).toEqual({ near: 0.5, far: 25 })
    expect(computeViewSpaceDepthRange([-3, -0.5, 0.01])).toEqual({ near: 0.5, far: 25 })
    const close = computeViewSpaceDepthRange([0.08, 0.12])
    expect(close.near).toBeGreaterThanOrEqual(0.15)
    expect(close.far - close.near).toBeGreaterThanOrEqual(1.0 - 1e-9)
    const normal = computeViewSpaceDepthRange([2.0, 6.0, 10.0])
    expect(normal.near).toBeLessThan(2.0)
    expect(normal.far).toBeGreaterThan(10.0)
  })

  it('空间投影与摘要按画面从左到右准确区分机位仰俯角与前后层次', () => {
    const duel = createDefaultStage3DSettings('duel_confrontation')
    expect(inferCameraAngleHint(duel.cameras.find((c) => c.id === 'cam-low')!)).toBe('low_angle')
    const wideCam = duel.cameras.find((c) => c.id === 'cam-wide')!
    const leftProj = projectPointToCamera([-1.05, 1.2, 0.1], wideCam)
    const rightProj = projectPointToCamera([1.05, 1.0, -0.1], wideCam)
    expect(leftProj.inFrustum).toBe(true)
    expect(rightProj.inFrustum).toBe(true)
    expect(leftProj.nx).toBeLessThan(0)
    expect(rightProj.nx).toBeGreaterThan(0)

    const summary = computeStage3DSpatialSummary(duel, 'cam-wide')
    expect(summary.visible_actors.map((a) => a.name)).toEqual(['高个剑客', '矮个对手'])
    expect(summary.visible_actors[0].horizontal).toBe('left')
    expect(summary.visible_actors[1].horizontal).toBe('right')
    expect(summary.prop_count).toBe(2)
  })
})

describe('Stage3D 跨语言机位指纹字节级一致与 Three.js 零硬编码色值扫描', () => {
  it('computeStage3DCameraFingerprint 与 Python canvas_stage3d 生成完全一致的 24 位指纹', () => {
    const duel = createDefaultStage3DSettings('duel_confrontation')
    // 与后端 backend/app/plugins/drama/services/canvas_stage3d.py 实时校验得到的黄金摘要一致
    expect(computeStage3DCameraFingerprint(duel, 'cam-ots', 'clay')).toBe('be32e70c1d87d0762836aace')
    expect(computeStage3DCameraFingerprint(duel, 'cam-low', 'depth')).toBe('fbc1e76dafe4d3dfde74da55')

    // 仅修改无关编辑器偏好或另一机位，不得改变 cam-ots 的指纹
    const modified = cloneStage3DSettings(duel)
    modified.grid_snap = false
    modified.active_camera_id = 'cam-wide'
    modified.cameras.find((c) => c.id === 'cam-low')!.position[0] += 2.5
    expect(computeStage3DCameraFingerprint(modified, 'cam-ots', 'clay')).toBe('be32e70c1d87d0762836aace')

    // IEEE 四舍六入五成双与 Python round() 边界一致
    expect(quantizeMilli(0.0005)).toBe(0)
    expect(quantizeMilli(0.0015)).toBe(2)
    expect(quantizeMilli(0.0025)).toBe(2)
  })

  it('stage3d 全部源码（含 Three.js 渲染与视口）不存在 0x 十六进制颜色、命名色或硬编码 setRGB', () => {
    const files = [
      'sceneBuilder.ts',
      'offscreenRender.ts',
      'Stage3DViewport.tsx',
      'CanvasStage3DModal.tsx',
      'CanvasStage3DModal.css',
      'types.ts',
      'presets.ts',
      'spatialSummary.ts',
    ]
    const hexNumRe = /\b0x[0-9a-fA-F]{6}\b/
    const threeNamedColorRe = /new\s+THREE\.Color\(\s*['"][a-zA-Z#]/
    const setRgbRe = /\.setRGB\s*\(/
    const hits: string[] = []
    for (const file of files) {
      const content = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      content.split('\n').forEach((line, idx) => {
        if (hexNumRe.test(line) || threeNamedColorRe.test(line) || setRgbRe.test(line)) {
          hits.push(`${file}:${idx + 1} ${line.trim()}`)
        }
      })
    }
    expect(hits).toEqual([])
  })
})

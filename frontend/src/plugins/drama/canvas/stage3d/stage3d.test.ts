/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { AgentChange, Task } from '../../../../api/types'
import {
  canVerifySingleStepUndo,
  evaluateAutoConfirmStage3DChange,
  resolveDockTurnStatus,
  stage3dAgentStorageKey,
  type ActiveAutoApplyTurn,
} from './agentDockState'
import {
  STAGE3D_ACTION_CLIPS,
  STAGE3D_CAMERA_MOTIONS,
  buildStage3DKeyframeLinkOps,
  computeStage3DAnimationFingerprint,
  computeStage3DFrameFingerprint,
  createStage3DSceneByPreset,
  expectedFrameCount,
  lerpAngleDeg,
  packS3dfFrameBundle,
  safeProjectCameraPosition,
  sampleFrameTimestamps,
} from './animation'
import {
  DEFAULT_STAGE3D_JOINTS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_POSE_PRESETS,
  createDefaultStage3DSettings,
  mirrorPoseJoints,
} from './presets'
import {
  aspectRatioToResolution,
  canonicalJsonForHash,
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

describe('Stage3D 跨语言动画与指纹黄金向量、S3DF 打包及能力感知建链', () => {
  it('静态、单帧与全动画三级指纹与 Python canvas_stage3d_anim 逐位一致', () => {
    const duel = createDefaultStage3DSettings('duel_confrontation')
    expect(computeStage3DCameraFingerprint(duel, 'cam-ots', 'clay')).toBe('be32e70c1d87d0762836aace')
    expect(computeStage3DCameraFingerprint(duel, 'cam-low', 'depth')).toBe('fbc1e76dafe4d3dfde74da55')

    const clash = createStage3DSceneByPreset('sword_clash_anim')
    expect(clash.animation?.duration_ms).toBe(3600)
    expect(clash.animation?.fps).toBe(24)
    expect(computeStage3DFrameFingerprint(clash, 'cam-ots', 'clay', 0)).toBe('15a0ee3065e6fb5e8cabf14d')
    expect(computeStage3DFrameFingerprint(clash, 'cam-ots', 'clay', 1800)).toBe('c5f91e7415b003dd69b41c6a')
    expect(computeStage3DAnimationFingerprint(clash, 'cam-ots', 'clay')).toBe('dab06a37798a9f289a28eecc')

    // 仅修改无关编辑器偏好或另一机位，不得改变 cam-ots 的静态或动画指纹
    const modified = cloneStage3DSettings(duel)
    modified.grid_snap = false
    modified.active_camera_id = 'cam-wide'
    modified.cameras.find((c) => c.id === 'cam-low')!.position[0] += 2.5
    expect(computeStage3DCameraFingerprint(modified, 'cam-ots', 'clay')).toBe('be32e70c1d87d0762836aace')
  })

  it('IEEE 半偶数舍入、整数帧数、正模最短角弧与边界安全机位投影严格对齐 Python', () => {
    expect(quantizeMilli(0.0005)).toBe(0)
    expect(quantizeMilli(0.0015)).toBe(2)
    expect(quantizeMilli(0.0025)).toBe(2)
    expect(quantizeMilli(0.0005000000001)).toBe(1)

    expect(expectedFrameCount(700, 15)).toBe(11)
    const ts = sampleFrameTimestamps(700, 15)
    expect(ts).toHaveLength(11)
    expect(ts[0]).toBe(0)
    expect(ts[ts.length - 1]).toBe(700)

    expect(lerpAngleDeg(170, -170, 0.5)).toBe(180)
    expect(safeProjectCameraPosition([80, 0, 80], [80, 0, 80], [1, 0, 1])).toEqual([80, 0, 79.5])

    expect(STAGE3D_ACTION_CLIPS).toHaveLength(10)
    expect(STAGE3D_CAMERA_MOTIONS).toHaveLength(6)
    expect(createStage3DSceneByPreset('chase_dodge_anim').animation?.actor_tracks.length).toBeGreaterThan(0)
  })

  it('packS3dfFrameBundle 按大端 20B 协议头 + 4B 帧长精确打包', () => {
    const f1 = new Uint8Array([1, 2, 3])
    const f2 = new Uint8Array([4, 5, 6, 7])
    const packed = packS3dfFrameBundle([f1, f2], 1280, 720)
    expect(packed.byteLength).toBe(20 + (4 + 3) + (4 + 4))
    const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
    expect(String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3))).toBe('S3DF')
    expect(dv.getUint32(4, false)).toBe(1)
    expect(dv.getUint32(8, false)).toBe(2)
    expect(dv.getUint32(12, false)).toBe(1280)
    expect(dv.getUint32(16, false)).toBe(720)
    expect(dv.getUint32(20, false)).toBe(3)
    expect(dv.getUint32(27, false)).toBe(4)
  })

  it('buildStage3DKeyframeLinkOps 按视频模型真实能力建链，不支持尾帧时绝不静默建 last_frame 边', () => {
    let seq = 0
    const mkId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
    const snapshots = [
      { nodeId: 'snap-1', timeMs: 0, label: '起势帧', x: 400, y: 0 },
      { nodeId: 'snap-2', timeMs: 1800, label: '交锋帧', x: 400, y: 260 },
      { nodeId: 'snap-3', timeMs: 3600, label: '收势帧', x: 400, y: 520 },
    ]

    const fullPlan = buildStage3DKeyframeLinkOps({
      sourceNode: { id: 'stage-1', group_id: null },
      snapshots,
      aspectRatio: '16:9',
      videoCapabilities: {
        available: true,
        supports_first_frame: true,
        supports_last_frame: true,
        max_images: 2,
        allowed_durations: [5, 10],
        aspect_ratios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p'],
      },
      createUuid: mkId,
    })
    expect(fullPlan.mode).toBe('first_last_frame')
    expect(fullPlan.warning).toBeNull()
    const lastFrameEdges = fullPlan.ops.filter((op) => op.op === 'add_edge' && op.role === 'last_frame')
    expect(lastFrameEdges).toHaveLength(2)

    const fallbackPlan = buildStage3DKeyframeLinkOps({
      sourceNode: { id: 'stage-1', group_id: null },
      snapshots,
      aspectRatio: '16:9',
      videoCapabilities: {
        available: true,
        supports_first_frame: true,
        supports_last_frame: false,
        max_images: 1,
        allowed_durations: [4, 8],
        aspect_ratios: ['16:9'],
        resolutions: ['720p'],
      },
      createUuid: mkId,
    })
    expect(fallbackPlan.mode).toBe('first_frame_only')
    expect(fallbackPlan.warning).toContain('不支持尾帧')
    expect(fallbackPlan.ops.some((op) => op.op === 'add_edge' && op.role === 'last_frame')).toBe(false)
    expect(fallbackPlan.ops.filter((op) => op.op === 'add_edge' && op.role === 'first_frame')).toHaveLength(1)
  })
})

describe('Stage3DAgentDock 状态机：6 重自动确认门禁、两阶段输入锁定与可验证单步撤回', () => {
  const mkTask = (over: Partial<Task> = {}): Task => ({
    id: 10,
    task_key: '00000000-0000-4000-8000-000000000010',
    title: '3D 场景搭建',
    project_id: 1,
    chapter_id: null,
    kind: 'agent.turn',
    status: 'paused',
    stage: '',
    progress: 50,
    error: '',
    retry_of_id: null,
    character_id: null,
    analysis_id: null,
    outline_id: null,
    checkpoint: null,
    step_cursor: 0,
    queue_position: null,
    created_at: '',
    started_at: null,
    finished_at: null,
    ...over,
  })

  const mkChange = (over: Partial<AgentChange> = {}): AgentChange => ({
    id: 99,
    change_key: '00000000-0000-4000-8000-000000000099',
    view_version: 'a'.repeat(64),
    conversation_id: 7,
    project_id: 1,
    turn_task_id: 10,
    turn_task_key: '00000000-0000-4000-8000-000000000010',
    tool_call_id: 'call_1',
    tool_name: 'drama_canvas_design_stage3d',
    arguments: { canvas_id: 30, node_id: 'node-3d-1' },
    kind: 'small',
    preview: { title: 't', target: 'p', diff: [], warnings: [] },
    status: 'proposed',
    result: null,
    effects: [],
    error: '',
    executed_at: null,
    undone_at: null,
    seq: 1,
    created_at: '',
    updated_at: '',
    ...over,
  })

  const activeTurn: ActiveAutoApplyTurn = {
    conversationId: 7,
    turnTaskId: 10,
    turnTaskKey: '00000000-0000-4000-8000-000000000010',
    sentDraftEpoch: 3,
    consumed: false,
  }

  it('会话存储键按 userId + projectId + canvasId + nodeId 严格隔离', () => {
    expect(stage3dAgentStorageKey(42, 1, 30, 'n1')).toBe('stage3d_agent_conv:42:1:30:n1')
    expect(stage3dAgentStorageKey(99, 1, 30, 'n1')).not.toBe(stage3dAgentStorageKey(42, 1, 30, 'n1'))
  })

  it('一次性版本绑定自动确认 6 重门禁拦截重开历史、草稿漂移、多提案、错节点与 409 重试', () => {
    const base = {
      autoApplyEnabled: true,
      writable: true,
      lost: false,
      conversationId: 7,
      canvasId: 30,
      nodeId: 'node-3d-1',
      activeTask: mkTask(),
      changes: [mkChange()],
      activeTurn,
      currentDraftEpoch: 3,
      consumedChangeKeys: new Set<string>(),
    }
    expect(evaluateAutoConfirmStage3DChange(base).action).toBe('confirm')
    // 1. 重开弹窗恢复的历史提案（activeTurn=null）-> 人工确认
    expect(evaluateAutoConfirmStage3DChange({ ...base, activeTurn: null }).action).toBe('manual')
    // 2. 生成期间手工改动（draftEpoch 漂移）-> 人工确认
    expect(evaluateAutoConfirmStage3DChange({ ...base, currentDraftEpoch: 4 }).action).toBe('manual')
    // 3. 多提案 -> 人工确认
    expect(
      evaluateAutoConfirmStage3DChange({ ...base, changes: [mkChange(), mkChange({ id: 100 })] }).action,
    ).toBe('manual')
    // 4. 目标节点不匹配 -> 人工确认
    expect(
      evaluateAutoConfirmStage3DChange({
        ...base,
        changes: [mkChange({ arguments: { canvas_id: 30, node_id: 'other-node' } })],
      }).action,
    ).toBe('manual')
    // 5. 已消费（409 或续跑重提）-> 绝不自动重试
    expect(
      evaluateAutoConfirmStage3DChange({
        ...base,
        activeTurn: { ...activeTurn, consumed: true },
      }).action,
    ).toBe('manual')
    expect(
      evaluateAutoConfirmStage3DChange({
        ...base,
        consumedChangeKeys: new Set(['00000000-0000-4000-8000-000000000099']),
      }).action,
    ).toBe('manual')
  })

  it('严格区分场景已应用与轮次已结束：confirm 后后端续跑收尾期间保持禁用输入', () => {
    const executedChange = mkChange({ status: 'executed' })
    const finishing = resolveDockTurnStatus({
      activeTask: mkTask({ status: 'running' }),
      lastTask: null,
      changes: [executedChange],
      canvasId: 30,
      nodeId: 'node-3d-1',
      submitting: false,
      confirming: false,
    })
    expect(finishing.phase).toBe('applied_finishing')
    expect(finishing.inputBlocked).toBe(true)
    expect(finishing.label).toContain('已应用')

    const completed = resolveDockTurnStatus({
      activeTask: null,
      lastTask: mkTask({ status: 'succeeded' }),
      changes: [executedChange],
      canvasId: 30,
      nodeId: 'node-3d-1',
      submitting: false,
      confirming: false,
    })
    expect(completed.phase).toBe('completed')
    expect(completed.inputBlocked).toBe(false)
    expect(completed.label).toBe('3D场景搭建完成')
  })

  it('可验证单步撤回在舞台未再被修改时放行，已有后续修改时拦截不覆盖', () => {
    const before = createDefaultStage3DSettings('duel_confrontation')
    const after = createStage3DSceneByPreset('sword_clash_anim')
    const rec = {
      changeId: 99,
      changeKey: '00000000-0000-4000-8000-000000000099',
      before,
      after,
      afterHash: canonicalJsonForHash(after),
      appliedRevision: 5,
    }
    expect(canVerifySingleStepUndo(rec, after).ok).toBe(true)
    const edited = cloneStage3DSettings(after)
    edited.actors[0].name = '后续修改'
    const blocked = canVerifySingleStepUndo(rec, edited)
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toContain('后续变更')
  })
})

describe('Stage3D 目录全量文件动态零硬编码色值扫描', () => {
  it('自动发现 stage3d/ 下全部源码文件（含新增时间线与 AI 搭景面板）均无硬编码颜色', () => {
    const dir = fileURLToPath(new URL('./', import.meta.url))
    const files = readdirSync(dir).filter(
      (f) => (f.endsWith('.ts') || f.endsWith('.tsx') || f.endsWith('.css')) && !f.endsWith('.test.ts'),
    )
    expect(files.length).toBeGreaterThanOrEqual(11)
    expect(files).toContain('Stage3DTimeline.tsx')
    expect(files).toContain('Stage3DAgentDock.tsx')
    expect(files).toContain('agentDockState.ts')
    expect(files).toContain('animation.ts')

    const hexNumRe = /\b0x[0-9a-fA-F]{6}\b/
    const cssHexRe = /#[0-9a-fA-F]{3,8}\b/
    const rgbFnRe = /\b(?:rgba?|hsla?)\s*\(/i
    const threeNamedColorRe = /new\s+THREE\.Color\(\s*['"][a-zA-Z#]/
    const setRgbRe = /\.setRGB\s*\(/
    const hits: string[] = []
    for (const file of files) {
      const content = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      content.split('\n').forEach((line, idx) => {
        // 排除 TypeScript/CSS 中非颜色的合法注释或 URL hash（如 #L12）
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
        if (
          hexNumRe.test(line) ||
          cssHexRe.test(line) ||
          rgbFnRe.test(line) ||
          threeNamedColorRe.test(line) ||
          setRgbRe.test(line)
        ) {
          hits.push(`${file}:${idx + 1} ${trimmed}`)
        }
      })
    }
    expect(hits).toEqual([])
  })
})

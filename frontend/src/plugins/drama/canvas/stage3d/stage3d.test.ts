/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import type { AgentChange, Task } from '../../../../api/types'
import { chartPalette } from '../../../../theme/palette'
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
  evaluateStage3DAtTime,
  expectedFrameCount,
  lerpAngleDeg,
  packS3dfFrameBundle,
  safeProjectCameraPosition,
  sampleFrameTimestamps,
} from './animation'
import { createAnatomicalLoft } from './geometryLib'
import {
  DEFAULT_STAGE3D_JOINTS,
  STAGE3D_HAND_PROP_OPTIONS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_POSE_PRESETS,
  STAGE3D_PROP_CATALOG,
  createDefaultStage3DSettings,
  mirrorPoseJoints,
} from './presets'
import {
  buildMannequin,
  buildStageProp,
  createStage3DScene,
  disposeStage3DScene,
  syncStage3DScene,
} from './sceneBuilder'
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
  it('24 套内置电影动作预设全部处于 18 自由度关节约束合法区间且均具中文标签与分类', () => {
    expect(STAGE3D_POSE_PRESETS).toHaveLength(24)
    for (const preset of STAGE3D_POSE_PRESETS) {
      expect(preset.label.length).toBeGreaterThan(0)
      expect(['acting', 'combat', 'drama', 'stunt']).toContain(preset.category)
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
    const origYaw = base.actors[0].joints.l_shoulder_yaw
    const cloned = cloneStage3DSettings(base)
    cloned.actors[0].joints.l_shoulder_yaw = 42
    expect(base.actors[0].joints.l_shoulder_yaw).toBe(origYaw)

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
    expect(computeStage3DCameraFingerprint(duel, 'cam-ots', 'clay')).toBe('233de44f1aedb82396f95739')
    expect(computeStage3DCameraFingerprint(duel, 'cam-low', 'depth')).toBe('8118e470080b838fa6a3faec')

    const clash = createStage3DSceneByPreset('sword_clash_anim')
    expect(clash.animation?.duration_ms).toBe(3600)
    expect(clash.animation?.fps).toBe(24)
    expect(computeStage3DFrameFingerprint(clash, 'cam-ots', 'clay', 0)).toBe('c7ef0b7d069060f620c2f5d1')
    expect(computeStage3DFrameFingerprint(clash, 'cam-ots', 'clay', 1800)).toBe('621da99738be65d15ae25dd2')
    expect(computeStage3DAnimationFingerprint(clash, 'cam-ots', 'clay')).toBe('6427da3aba2890fc53fd1a2e')

    // 仅修改无关编辑器偏好或另一机位，不得改变 cam-ots 的静态或动画指纹
    const modified = cloneStage3DSettings(duel)
    modified.grid_snap = false
    modified.active_camera_id = 'cam-wide'
    modified.cameras.find((c) => c.id === 'cam-low')!.position[0] += 2.5
    expect(computeStage3DCameraFingerprint(modified, 'cam-ots', 'clay')).toBe('233de44f1aedb82396f95739')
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

describe('Stage3D 雕塑级素模几何体、道具与 3D 骨骼叠加层', () => {
  it('createAnatomicalLoft 生成无 NaN、外法线严格朝外且环周无缝的闭合曲面', () => {
    const geo = createAnatomicalLoft(
      [
        { y: -0.2, rx: 0.08, rz: 0.08 },
        { y: 0.0, rx: 0.12, rz: 0.1 },
        { y: 0.2, rx: 0.07, rz: 0.07 },
      ],
      16,
    )
    const pos = geo.getAttribute('position')
    const norm = geo.getAttribute('normal')
    expect(pos.count).toBe(3 * 16 + 2)
    let outwardCount = 0
    for (let i = 0; i < pos.count; i += 1) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      const nx = norm.getX(i)
      const ny = norm.getY(i)
      const nz = norm.getZ(i)
      expect(Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)).toBe(true)
      // 相对中心点 (0, 0, 0) 的方向与法线点积必须为正
      if (x * nx + y * ny + z * nz > 0) {
        outwardCount += 1
      }
    }
    expect(outwardCount).toBe(pos.count)
    geo.dispose()
  })

  it('雕塑人偶站姿鞋底严格贴地 y=0，且 7 种手持道具与 9 种建筑道具全部正确构建', () => {
    const palette = chartPalette('light').canvasStage3d
    const scene = createDefaultStage3DSettings()
    const baseActor = {
      ...scene.actors[0],
      position: [0, 0, 0] as [number, number, number],
      rotation_y: 0,
      height_scale: 1,
      joints: { ...DEFAULT_STAGE3D_JOINTS },
      left_hand_prop: 'none' as const,
      right_hand_prop: 'none' as const,
    }
    const standing = buildMannequin(baseActor, palette)
    standing.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(standing)
    expect(Math.abs(box.min.y)).toBeLessThan(0.005)
    expect(box.max.y).toBeGreaterThan(1.65)
    expect(box.max.y).toBeLessThan(1.85)

    for (const opt of STAGE3D_HAND_PROP_OPTIONS) {
      const armed = buildMannequin({ ...baseActor, right_hand_prop: opt.key }, palette)
      armed.updateMatrixWorld(true)
      let meshCount = 0
      armed.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) meshCount += 1
      })
      expect(meshCount).toBeGreaterThan(20)
    }

    for (const item of STAGE3D_PROP_CATALOG) {
      const propObj = buildStageProp(
        {
          id: `prop-${item.kind}`,
          name: item.label,
          kind: item.kind,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        palette,
      )
      propObj.updateMatrixWorld(true)
      const pBox = new THREE.Box3().setFromObject(propObj)
      expect(pBox.min.y).toBeGreaterThanOrEqual(-0.005)
      expect(pBox.max.y).toBeGreaterThan(0.8)
    }
  })

  it('duel_confrontation 与 sword_clash_anim 实际 3D 剑刃在空间中真实交锋相交（防隔空挥剑）', () => {
    const palette = chartPalette('light').canvasStage3d
    const segDist = (p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3) => {
      const d1 = q1.clone().sub(p1)
      const d2 = q2.clone().sub(p2)
      const r = p1.clone().sub(p2)
      const a = d1.dot(d1)
      const e = d2.dot(d2)
      const f = d2.dot(r)
      const c = d1.dot(r)
      const b = d1.dot(d2)
      const denom = a * e - b * b
      let s = Math.abs(denom) > 1e-8 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0
      let t = (b * s + f) / e
      if (t < 0) {
        t = 0
        s = Math.max(0, Math.min(1, -c / a))
      } else if (t > 1) {
        t = 1
        s = Math.max(0, Math.min(1, (b - c) / a))
      }
      return p1.clone().addScaledVector(d1, s).distanceTo(p2.clone().addScaledVector(d2, t))
    }

    const extractRightSwordSegment = (actorObj: THREE.Group): [THREE.Vector3, THREE.Vector3] => {
      actorObj.updateMatrixWorld(true)
      const rig = actorObj.userData.actorRig as { rHandAnchor: THREE.Group }
      // rHandAnchor 子节点顺序：[sculptedHand, handPropGroup]，其内第一个子节点为握持 holder
      const propGroup = rig.rHandAnchor.children[1]
      const holder = propGroup.children[0]
      const hilt = new THREE.Vector3(0, 0, 0.13).applyMatrix4(holder.matrixWorld)
      const tip = new THREE.Vector3(0, 0, 1.05).applyMatrix4(holder.matrixWorld)
      return [hilt, tip]
    }

    const duel = createDefaultStage3DSettings('duel_confrontation')
    const [aHilt, aTip] = extractRightSwordSegment(buildMannequin(duel.actors[0], palette))
    const [bHilt, bTip] = extractRightSwordSegment(buildMannequin(duel.actors[1], palette))
    expect(segDist(aHilt, aTip, bHilt, bTip)).toBeLessThan(0.03)

    const clash = createStage3DSceneByPreset('sword_clash_anim')
    let minFirstHalf = Number.POSITIVE_INFINITY
    let minSecondHalf = Number.POSITIVE_INFINITY
    for (let ms = 400; ms <= 3400; ms += 40) {
      const ev = evaluateStage3DAtTime(clash, ms)
      const [h1, t1] = extractRightSwordSegment(buildMannequin(ev.actors[0], palette))
      const [h2, t2] = extractRightSwordSegment(buildMannequin(ev.actors[1], palette))
      const d = segDist(h1, t1, h2, t2)
      if (ms <= 1800) minFirstHalf = Math.min(minFirstHalf, d)
      else minSecondHalf = Math.min(minSecondHalf, d)
    }
    expect(minFirstHalf).toBeLessThan(0.08)
    expect(minSecondHalf).toBeLessThan(0.05)
  })

  it('3D 骨骼叠加层仅在自由视角选中角色且开启时可见，并全量标记 stage3dEditorOnly 防止泄漏离屏渲染', () => {
    const palette = chartPalette('dark').canvasStage3d
    const settings = createDefaultStage3DSettings()
    const handle = createStage3DScene(palette)
    try {
      const actorSel = { kind: 'actor' as const, id: settings.actors[0].id }
      syncStage3DScene(handle, settings, actorSel, palette, true)
      expect(handle.skeletonOverlay.group.visible).toBe(true)
      expect(handle.skeletonOverlay.jointDots).toHaveLength(16)
      handle.skeletonOverlay.group.traverse((obj) => {
        expect(obj.userData.stage3dEditorOnly).toBe(true)
      })

      syncStage3DScene(handle, settings, actorSel, palette, false)
      expect(handle.skeletonOverlay.group.visible).toBe(false)

      syncStage3DScene(handle, settings, null, palette, true)
      expect(handle.skeletonOverlay.group.visible).toBe(false)
    } finally {
      disposeStage3DScene(handle)
    }
  })
})

describe('Stage3D 目录全量文件动态零硬编码色值扫描', () => {
  it('自动发现 stage3d/ 下全部源码文件（含雕塑几何库、时间线与 AI 搭景面板）均无硬编码颜色', () => {
    const dir = fileURLToPath(new URL('./', import.meta.url))
    const files = readdirSync(dir).filter(
      (f) => (f.endsWith('.ts') || f.endsWith('.tsx') || f.endsWith('.css')) && !f.endsWith('.test.ts'),
    )
    expect(files.length).toBeGreaterThanOrEqual(12)
    expect(files).toContain('geometryLib.ts')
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

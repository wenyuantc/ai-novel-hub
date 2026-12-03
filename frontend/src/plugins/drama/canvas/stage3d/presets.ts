/**
 * 3D 导演台纯数据预设：动作库（含镜像变换）、机位模板、手持物、场景白模道具、语义色与默认场景工厂。
 * 零 three 导入，可在 Vitest Node 与浏览器环境直接复用。
 */

import type {
  Stage3DActor,
  Stage3DAspectRatio,
  Stage3DCamera,
  Stage3DColor,
  Stage3DHandProp,
  Stage3DJointKey,
  Stage3DJoints,
  Stage3DPosePreset,
  Stage3DPresetKey,
  Stage3DProp,
  Stage3DPropKind,
  Stage3DSettings,
  Vec3,
} from './types'

export const DEFAULT_STAGE3D_JOINTS: Readonly<Stage3DJoints> = {
  head_pitch: 0,
  head_yaw: 0,
  torso_pitch: 0,
  torso_yaw: 0,
  l_shoulder_pitch: 0,
  l_shoulder_roll: 12,
  l_shoulder_yaw: 0,
  l_elbow_pitch: -10,
  r_shoulder_pitch: 0,
  r_shoulder_roll: 12,
  r_shoulder_yaw: 0,
  r_elbow_pitch: -10,
  l_hip_pitch: 0,
  l_hip_roll: 3,
  l_knee_pitch: 0,
  r_hip_pitch: 0,
  r_hip_roll: 3,
  r_knee_pitch: 0,
}

export interface JointConstraint {
  key: Stage3DJointKey
  label: string
  group: 'head_torso' | 'left_arm' | 'right_arm' | 'legs'
  min: number
  max: number
  defaultValue: number
}

export const STAGE3D_JOINT_CONSTRAINTS: readonly JointConstraint[] = [
  { key: 'head_pitch', label: '头部俯仰', group: 'head_torso', min: -45, max: 45, defaultValue: 0 },
  { key: 'head_yaw', label: '头部左右转', group: 'head_torso', min: -80, max: 80, defaultValue: 0 },
  { key: 'torso_pitch', label: '躯干前倾', group: 'head_torso', min: -45, max: 70, defaultValue: 0 },
  { key: 'torso_yaw', label: '躯干扭转', group: 'head_torso', min: -60, max: 60, defaultValue: 0 },
  { key: 'l_shoulder_pitch', label: '左肩前举', group: 'left_arm', min: -180, max: 90, defaultValue: 0 },
  { key: 'l_shoulder_roll', label: '左肩外展', group: 'left_arm', min: -15, max: 165, defaultValue: 12 },
  { key: 'l_shoulder_yaw', label: '左肩内旋/外旋', group: 'left_arm', min: -90, max: 90, defaultValue: 0 },
  { key: 'l_elbow_pitch', label: '左肘屈曲', group: 'left_arm', min: -150, max: 10, defaultValue: -10 },
  { key: 'r_shoulder_pitch', label: '右肩前举', group: 'right_arm', min: -180, max: 90, defaultValue: 0 },
  { key: 'r_shoulder_roll', label: '右肩外展', group: 'right_arm', min: -15, max: 165, defaultValue: 12 },
  { key: 'r_shoulder_yaw', label: '右肩内旋/外旋', group: 'right_arm', min: -90, max: 90, defaultValue: 0 },
  { key: 'r_elbow_pitch', label: '右肘屈曲', group: 'right_arm', min: -150, max: 10, defaultValue: -10 },
  { key: 'l_hip_pitch', label: '左髋抬腿', group: 'legs', min: -120, max: 45, defaultValue: 0 },
  { key: 'l_hip_roll', label: '左髋外展', group: 'legs', min: -45, max: 60, defaultValue: 3 },
  { key: 'l_knee_pitch', label: '左膝屈曲', group: 'legs', min: 0, max: 150, defaultValue: 0 },
  { key: 'r_hip_pitch', label: '右髋抬腿', group: 'legs', min: -120, max: 45, defaultValue: 0 },
  { key: 'r_hip_roll', label: '右髋外展', group: 'legs', min: -45, max: 60, defaultValue: 3 },
  { key: 'r_knee_pitch', label: '右膝屈曲', group: 'legs', min: 0, max: 150, defaultValue: 0 },
]

export const STAGE3D_JOINT_LIMITS: Readonly<Record<Stage3DJointKey, { min: number; max: number; defaultValue: number }>> =
  Object.fromEntries(
    STAGE3D_JOINT_CONSTRAINTS.map((c) => [c.key, { min: c.min, max: c.max, defaultValue: c.defaultValue }]),
  ) as Record<Stage3DJointKey, { min: number; max: number; defaultValue: number }>

export function makeJoints(overrides: Partial<Stage3DJoints> = {}): Stage3DJoints {
  return { ...DEFAULT_STAGE3D_JOINTS, ...overrides }
}

/** 8 套内置电影动作预设（配合自定义 custom 共 9 种 pose_preset）。 */
export const STAGE3D_POSE_PRESETS: ReadonlyArray<{
  key: Exclude<Stage3DPosePreset, 'custom'>
  label: string
  joints: Stage3DJoints
}> = [
  {
    key: 'idle',
    label: '自然站立',
    joints: makeJoints(),
  },
  {
    key: 'walk',
    label: '迈步行走',
    joints: makeJoints({
      torso_pitch: 6,
      torso_yaw: 8,
      l_shoulder_pitch: 24,
      l_shoulder_roll: 12,
      l_elbow_pitch: -22,
      r_shoulder_pitch: -28,
      r_shoulder_roll: 12,
      r_elbow_pitch: -28,
      l_hip_pitch: -26,
      l_knee_pitch: 14,
      r_hip_pitch: 22,
      r_knee_pitch: 28,
    }),
  },
  {
    key: 'run',
    label: '疾步奔跑',
    joints: makeJoints({
      head_pitch: -8,
      torso_pitch: 22,
      torso_yaw: 14,
      l_shoulder_pitch: 52,
      l_shoulder_roll: 14,
      l_elbow_pitch: -85,
      r_shoulder_pitch: -62,
      r_shoulder_roll: 14,
      r_elbow_pitch: -92,
      l_hip_pitch: -54,
      l_knee_pitch: 42,
      r_hip_pitch: 36,
      r_knee_pitch: 74,
    }),
  },
  {
    key: 'combat_stance',
    label: '格斗对峙',
    joints: makeJoints({
      head_yaw: -14,
      torso_pitch: 14,
      torso_yaw: 22,
      l_shoulder_pitch: -56,
      l_shoulder_roll: 24,
      l_shoulder_yaw: 26,
      l_elbow_pitch: -96,
      r_shoulder_pitch: -44,
      r_shoulder_roll: 22,
      r_shoulder_yaw: -20,
      r_elbow_pitch: -102,
      l_hip_pitch: -24,
      l_hip_roll: 12,
      l_knee_pitch: 34,
      r_hip_pitch: 20,
      r_hip_roll: 10,
      r_knee_pitch: 28,
    }),
  },
  {
    key: 'sword_slash',
    label: '挥剑劈砍',
    joints: makeJoints({
      head_yaw: 6,
      torso_pitch: 10,
      torso_yaw: -14,
      l_shoulder_pitch: -28,
      l_shoulder_roll: 24,
      l_shoulder_yaw: 12,
      l_elbow_pitch: -50,
      r_shoulder_pitch: -88,
      r_shoulder_roll: 18,
      r_shoulder_yaw: -22,
      r_elbow_pitch: -32,
      l_hip_pitch: -20,
      l_hip_roll: 6,
      l_knee_pitch: 24,
      r_hip_pitch: 18,
      r_hip_roll: 6,
      r_knee_pitch: 16,
    }),
  },
  {
    key: 'guard',
    label: '举械格挡',
    joints: makeJoints({
      head_pitch: -8,
      head_yaw: -6,
      torso_pitch: 12,
      torso_yaw: 18,
      l_shoulder_pitch: -42,
      l_shoulder_roll: 22,
      l_shoulder_yaw: 16,
      l_elbow_pitch: -76,
      r_shoulder_pitch: -56,
      r_shoulder_roll: 16,
      r_shoulder_yaw: -28,
      r_elbow_pitch: -68,
      l_hip_pitch: -18,
      l_hip_roll: 8,
      l_knee_pitch: 26,
      r_hip_pitch: 22,
      r_hip_roll: 6,
      r_knee_pitch: 20,
    }),
  },
  {
    key: 'sit_talk',
    label: '坐姿交谈',
    joints: makeJoints({
      head_yaw: 10,
      torso_pitch: 6,
      l_shoulder_pitch: -32,
      l_shoulder_roll: 14,
      l_elbow_pitch: -68,
      r_shoulder_pitch: -36,
      r_shoulder_roll: 14,
      r_elbow_pitch: -72,
      l_hip_pitch: -82,
      l_knee_pitch: 85,
      r_hip_pitch: -82,
      r_knee_pitch: 85,
    }),
  },
  {
    key: 'look_back',
    label: '回眸顾盼',
    joints: makeJoints({
      head_pitch: -4,
      head_yaw: -52,
      torso_pitch: 4,
      torso_yaw: -28,
      l_shoulder_pitch: 10,
      l_shoulder_roll: 14,
      l_elbow_pitch: -18,
      r_shoulder_pitch: -16,
      r_shoulder_roll: 16,
      r_elbow_pitch: -24,
      l_hip_pitch: -10,
      l_knee_pitch: 8,
      r_hip_pitch: 12,
      r_knee_pitch: 12,
    }),
  },
]

export const POSE_PRESET_LABELS: Readonly<Record<Stage3DPosePreset, string>> = {
  custom: '自定义动作',
  idle: '自然站立',
  walk: '迈步行走',
  run: '疾步奔跑',
  combat_stance: '格斗对峙',
  sword_slash: '挥剑劈砍',
  guard: '举械格挡',
  sit_talk: '坐姿交谈',
  look_back: '回眸顾盼',
}

export function getPosePresetJoints(preset: Stage3DPosePreset): Stage3DJoints {
  const found = STAGE3D_POSE_PRESETS.find((p) => p.key === preset)
  return { ...(found ? found.joints : DEFAULT_STAGE3D_JOINTS) }
}

/**
 * 一键左右镜像关节角：
 * - 头部与躯干偏航取反；
 * - 左右肩 pitch/roll 互换，左右肩 yaw 互换并取反（保证跨胸动作正确镜像）；
 * - 左右肘、左右髋 pitch/roll、左右膝互换。
 */
export function mirrorPoseJoints(joints: Stage3DJoints): Stage3DJoints {
  const neg = (v: number) => (v === 0 ? 0 : -v)
  return {
    head_pitch: joints.head_pitch,
    head_yaw: neg(joints.head_yaw),
    torso_pitch: joints.torso_pitch,
    torso_yaw: neg(joints.torso_yaw),
    l_shoulder_pitch: joints.r_shoulder_pitch,
    l_shoulder_roll: joints.r_shoulder_roll,
    l_shoulder_yaw: neg(joints.r_shoulder_yaw),
    l_elbow_pitch: joints.r_elbow_pitch,
    r_shoulder_pitch: joints.l_shoulder_pitch,
    r_shoulder_roll: joints.l_shoulder_roll,
    r_shoulder_yaw: neg(joints.l_shoulder_yaw),
    r_elbow_pitch: joints.l_elbow_pitch,
    l_hip_pitch: joints.r_hip_pitch,
    l_hip_roll: joints.r_hip_roll,
    l_knee_pitch: joints.r_knee_pitch,
    r_hip_pitch: joints.l_hip_pitch,
    r_hip_roll: joints.l_hip_roll,
    r_knee_pitch: joints.l_knee_pitch,
  }
}

export const STAGE3D_COLOR_OPTIONS: ReadonlyArray<{ key: Stage3DColor; label: string }> = [
  { key: 'cobalt', label: '钴蓝' },
  { key: 'vermilion', label: '朱红' },
  { key: 'emerald', label: '翠绿' },
  { key: 'amber', label: '琥珀黄' },
  { key: 'violet', label: '暮紫' },
  { key: 'teal', label: '青碧' },
  { key: 'rose', label: '绯红' },
  { key: 'slate', label: '冷灰' },
]

export const STAGE3D_HAND_PROP_OPTIONS: ReadonlyArray<{ key: Stage3DHandProp; label: string }> = [
  { key: 'none', label: '无手持物' },
  { key: 'sword', label: '长剑' },
  { key: 'spear', label: '长枪 / 法杖' },
  { key: 'dagger', label: '短刀' },
  { key: 'pistol', label: '手枪' },
  { key: 'shield', label: '盾牌' },
  { key: 'fan', label: '折扇' },
  { key: 'cup', label: '杯盏' },
]

export const STAGE3D_PROP_CATALOG: ReadonlyArray<{
  kind: Stage3DPropKind
  label: string
  defaultScale: Vec3
}> = [
  { kind: 'floor', label: '地面台板', defaultScale: [6, 0.2, 6] },
  { kind: 'wall', label: '墙体', defaultScale: [4.5, 3.2, 0.25] },
  { kind: 'pillar', label: '石柱', defaultScale: [0.7, 3.4, 0.7] },
  { kind: 'table', label: '桌子', defaultScale: [1.4, 0.78, 0.85] },
  { kind: 'chair', label: '椅子', defaultScale: [0.55, 0.95, 0.55] },
  { kind: 'doorway', label: '门框', defaultScale: [1.5, 2.4, 0.35] },
  { kind: 'window', label: '窗框', defaultScale: [1.8, 1.5, 0.25] },
  { kind: 'stairs', label: '阶梯', defaultScale: [1.8, 1.2, 1.8] },
  { kind: 'box', label: '体块', defaultScale: [1.0, 1.0, 1.0] },
]

export const STAGE3D_CAMERA_PRESETS: ReadonlyArray<{
  key: string
  label: string
  position: Vec3
  target: Vec3
  focal_mm: number
  aspect_ratio: Stage3DAspectRatio
}> = [
  { key: 'wide', label: '全景', position: [0, 2.2, 6.0], target: [0, 1.2, 0], focal_mm: 24, aspect_ratio: '16:9' },
  { key: 'medium', label: '中景', position: [0, 1.55, 3.6], target: [0, 1.25, 0], focal_mm: 50, aspect_ratio: '16:9' },
  { key: 'closeup', label: '特写', position: [0, 1.55, 2.1], target: [0, 1.48, 0], focal_mm: 85, aspect_ratio: '16:9' },
  { key: 'ots', label: '越肩', position: [-2.4, 1.65, 1.5], target: [0.9, 1.25, -0.2], focal_mm: 50, aspect_ratio: '16:9' },
  { key: 'low', label: '低仰拍', position: [0.2, 0.55, 3.4], target: [0, 1.5, 0], focal_mm: 28, aspect_ratio: '16:9' },
  { key: 'high', label: '高俯拍', position: [0, 4.4, 3.6], target: [0, 0.9, 0], focal_mm: 35, aspect_ratio: '16:9' },
  { key: 'portrait', label: '竖屏中景', position: [0, 1.5, 3.8], target: [0, 1.15, 0], focal_mm: 50, aspect_ratio: '9:16' },
]

export const STAGE3D_SCENE_PRESETS: ReadonlyArray<{
  key: Stage3DPresetKey
  label: string
  description: string
}> = [
  { key: 'duel_confrontation', label: '对峙武打双机位', description: '一高一矮剑客持械对峙，含越肩、低仰拍、全景三机位' },
  { key: 'sword_clash_anim', label: '剑戟交锋 3D 动画', description: '3.6s 双人冲刺劈砍与格挡反击动画 + 右环绕运镜，开箱即播' },
  { key: 'chase_dodge_anim', label: '追击闪避 3D 动画', description: '4.0s 疾步追击、侧身闪避与旋身反斩动画 + 低仰跟拍' },
  { key: 'dialogue_two_shot', label: '室内双人对坐', description: '桌椅对坐持杯交谈，含双人中景与正反打机位' },
  { key: 'over_shoulder', label: '越肩张力构图', description: '前景背影 + 远景回眸角色与门框景深构图' },
  { key: 'empty', label: '空白舞台', description: '清空角色道具，保留单一全景主位自由搭建' },
]

/** 与后端 canvas_stage3d.default_stage3d_settings 保持数值完全一致。 */
export function createDefaultStage3DSettings(preset: Stage3DPresetKey = 'duel_confrontation'): Stage3DSettings {
  if (preset === 'empty') {
    return {
      version: 1,
      active_camera_id: 'cam-main',
      inject_spatial_prompt: true,
      grid_snap: true,
      actors: [],
      props: [],
      cameras: [
        {
          id: 'cam-main',
          name: '全景主位',
          position: [0, 2.2, 6],
          target: [0, 1.1, 0],
          focal_mm: 35,
          aspect_ratio: '16:9',
        },
      ],
    }
  }

  if (preset === 'dialogue_two_shot') {
    const actors: Stage3DActor[] = [
      {
        id: 'actor-a',
        name: '角色甲',
        character_id: null,
        color: 'cobalt',
        position: [-0.85, 0, 0],
        rotation_y: 70,
        height_scale: 1.02,
        pose_preset: 'sit_talk',
        joints: makeJoints({
          head_yaw: 12,
          torso_pitch: 6,
          l_shoulder_pitch: -35,
          l_shoulder_roll: 14,
          l_elbow_pitch: -70,
          r_shoulder_pitch: -42,
          r_shoulder_roll: 16,
          r_elbow_pitch: -78,
          l_hip_pitch: -82,
          l_knee_pitch: 85,
          r_hip_pitch: -82,
          r_knee_pitch: 85,
        }),
        left_hand_prop: 'none',
        right_hand_prop: 'cup',
      },
      {
        id: 'actor-b',
        name: '角色乙',
        character_id: null,
        color: 'vermilion',
        position: [0.85, 0, 0],
        rotation_y: -70,
        height_scale: 0.96,
        pose_preset: 'sit_talk',
        joints: makeJoints({
          head_yaw: -10,
          torso_pitch: 4,
          l_shoulder_pitch: -30,
          l_shoulder_roll: 12,
          l_elbow_pitch: -65,
          r_shoulder_pitch: -30,
          r_shoulder_roll: 12,
          r_elbow_pitch: -65,
          l_hip_pitch: -82,
          l_knee_pitch: 85,
          r_hip_pitch: -82,
          r_knee_pitch: 85,
        }),
        left_hand_prop: 'none',
        right_hand_prop: 'none',
      },
    ]
    const props: Stage3DProp[] = [
      { id: 'prop-table', kind: 'table', name: '方桌', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1.1, 0.78, 0.85] },
      { id: 'prop-chair-1', kind: 'chair', name: '木椅左', position: [-0.85, 0, 0], rotation: [0, 90, 0], scale: [1, 1, 1] },
      { id: 'prop-chair-2', kind: 'chair', name: '木椅右', position: [0.85, 0, 0], rotation: [0, -90, 0], scale: [1, 1, 1] },
    ]
    const cameras: Stage3DCamera[] = [
      { id: 'cam-two-shot', name: '双人中景', position: [0, 1.45, 3.6], target: [0, 1.05, 0], focal_mm: 50, aspect_ratio: '16:9' },
      { id: 'cam-ots-a', name: '正反打甲', position: [-2.1, 1.4, 1.2], target: [0.85, 1.15, 0], focal_mm: 85, aspect_ratio: '16:9' },
    ]
    return {
      version: 1,
      active_camera_id: 'cam-two-shot',
      inject_spatial_prompt: true,
      grid_snap: true,
      actors,
      props,
      cameras,
    }
  }

  if (preset === 'over_shoulder') {
    return {
      version: 1,
      active_camera_id: 'cam-ots',
      inject_spatial_prompt: true,
      grid_snap: true,
      actors: [
        {
          id: 'actor-a',
          name: '前景角色',
          character_id: null,
          color: 'cobalt',
          position: [-0.8, 0, 0.6],
          rotation_y: 145,
          height_scale: 1.05,
          pose_preset: 'idle',
          joints: makeJoints(),
          left_hand_prop: 'none',
          right_hand_prop: 'none',
        },
        {
          id: 'actor-b',
          name: '对面角色',
          character_id: null,
          color: 'amber',
          position: [0.7, 0, -1.2],
          rotation_y: -25,
          height_scale: 0.95,
          pose_preset: 'look_back',
          joints: makeJoints({ head_yaw: -42, torso_yaw: -25 }),
          left_hand_prop: 'none',
          right_hand_prop: 'none',
        },
      ],
      props: [
        { id: 'prop-door', kind: 'doorway', name: '门框', position: [1.6, 0, -2.4], rotation: [0, 0, 0], scale: [1.5, 2.4, 0.4] },
      ],
      cameras: [
        { id: 'cam-ots', name: '越肩镜头', position: [-1.65, 1.58, 1.95], target: [0.65, 1.38, -1.15], focal_mm: 50, aspect_ratio: '16:9' },
      ],
    }
  }

  return {
    version: 1,
    active_camera_id: 'cam-ots',
    inject_spatial_prompt: true,
    grid_snap: true,
    actors: [
      {
        id: 'actor-tall',
        name: '高个剑客',
        character_id: null,
        color: 'cobalt',
        position: [-1.05, 0, 0.1],
        rotation_y: 86,
        height_scale: 1.12,
        pose_preset: 'sword_slash',
        joints: makeJoints({
          head_yaw: 6,
          torso_pitch: 10,
          torso_yaw: -14,
          l_shoulder_pitch: -28,
          l_shoulder_roll: 24,
          l_shoulder_yaw: 12,
          l_elbow_pitch: -50,
          r_shoulder_pitch: -88,
          r_shoulder_roll: 18,
          r_shoulder_yaw: -22,
          r_elbow_pitch: -32,
          l_hip_pitch: -20,
          l_hip_roll: 6,
          l_knee_pitch: 24,
          r_hip_pitch: 18,
          r_hip_roll: 6,
          r_knee_pitch: 16,
        }),
        left_hand_prop: 'none',
        right_hand_prop: 'sword',
      },
      {
        id: 'actor-short',
        name: '矮个对手',
        character_id: null,
        color: 'vermilion',
        position: [1.05, 0, -0.1],
        rotation_y: -94,
        height_scale: 0.88,
        pose_preset: 'guard',
        joints: makeJoints({
          head_pitch: -8,
          head_yaw: -6,
          torso_pitch: 12,
          torso_yaw: 18,
          l_shoulder_pitch: -42,
          l_shoulder_roll: 22,
          l_shoulder_yaw: 16,
          l_elbow_pitch: -76,
          r_shoulder_pitch: -56,
          r_shoulder_roll: 16,
          r_shoulder_yaw: -28,
          r_elbow_pitch: -68,
          l_hip_pitch: -18,
          l_hip_roll: 8,
          l_knee_pitch: 26,
          r_hip_pitch: 22,
          r_hip_roll: 6,
          r_knee_pitch: 20,
        }),
        left_hand_prop: 'none',
        right_hand_prop: 'sword',
      },
    ],
    props: [
      { id: 'prop-pillar', kind: 'pillar', name: '石柱', position: [0, 0, -3.2], rotation: [0, 0, 0], scale: [0.85, 3.6, 0.85] },
      { id: 'prop-stairs', kind: 'stairs', name: '石阶', position: [-2.6, 0, -2.6], rotation: [0, 0, 0], scale: [1.8, 1, 1.8] },
    ],
    cameras: [
      { id: 'cam-ots', name: '越肩机位', position: [-2.55, 1.72, 1.45], target: [1, 1.22, -0.1], focal_mm: 50, aspect_ratio: '16:9' },
      { id: 'cam-low', name: '低仰拍机位', position: [0.1, 0.55, 3.5], target: [0, 1.48, 0], focal_mm: 28, aspect_ratio: '16:9' },
      { id: 'cam-wide', name: '全景对峙', position: [0, 2.2, 5.6], target: [0, 1.25, 0], focal_mm: 35, aspect_ratio: '16:9' },
    ],
  }
}

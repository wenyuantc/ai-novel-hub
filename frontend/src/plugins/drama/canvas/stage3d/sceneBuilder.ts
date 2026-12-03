/**
 * Three.js 程序化 3D 导演台场景构建器（仅限 stage3d 懒加载分包引入）。
 * - 零外部 .glb/.gltf 模型依赖：全程序化雕塑级 16 关节（18 自由度，含 3-DOF 肩关节）BJD 解剖素模、7 种精雕手持道具与 9 种建筑布景道具；
 * - 选中角色提供 LibTV 同款半透明 3D 骨骼连线与关节圆点叠加层（支持一键显隐，离屏 Clay/Depth 渲染自动隐藏）；
 * - 零硬编码颜色：全部材质、灯光、辅助线与机位视锥色值均来自 theme/palette.ts 的 CanvasStage3DPalette；
 * - 完整递归 dispose 与 60fps 零分配原地姿态/骨骼刷新。
 */

import * as THREE from 'three'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import {
  buildSculptedForearm,
  buildSculptedHand,
  buildSculptedHandProp,
  buildSculptedHeadAssembly,
  buildSculptedPelvisAssembly,
  buildSculptedShinAndFoot,
  buildSculptedStageProp,
  buildSculptedThigh,
  buildSculptedTorsoAssembly,
  buildSculptedUpperArm,
  type MannequinMaterials,
} from './geometryLib'
import { aspectRatioToResolution, focalMmToVerticalFov } from './schema'
import type {
  Stage3DActor,
  Stage3DCamera,
  Stage3DProp,
  Stage3DSelection,
  Stage3DSettings,
} from './types'

const DEG2RAD = Math.PI / 180

export interface Stage3DPickTarget {
  kind: 'actor' | 'prop' | 'camera'
  id: string
}

export interface ActorRigRefs {
  root: THREE.Group
  pelvis: THREE.Group
  torsoPivot: THREE.Group
  chestAnchor: THREE.Object3D
  headPivot: THREE.Group
  headAnchor: THREE.Object3D
  lShoulderPivot: THREE.Group
  lElbowPivot: THREE.Group
  lHandAnchor: THREE.Object3D
  rShoulderPivot: THREE.Group
  rElbowPivot: THREE.Group
  rHandAnchor: THREE.Object3D
  lHipPivot: THREE.Group
  lKneePivot: THREE.Group
  lAnkleAnchor: THREE.Object3D
  rHipPivot: THREE.Group
  rKneePivot: THREE.Group
  rAnkleAnchor: THREE.Object3D
}

export interface CameraMarkerRefs {
  root: THREE.Group
  frustumLine: THREE.LineSegments
  aspectRatio: Stage3DCamera['aspect_ratio']
  lastFocalMm: number
}

export interface SkeletonOverlayRefs {
  group: THREE.Group
  jointDots: THREE.Mesh[]
  boneLines: THREE.LineSegments
  bonePositions: Float32Array
  dotMat: THREE.MeshBasicMaterial
  lineMat: THREE.LineBasicMaterial
}

export interface Stage3DSceneHandle {
  scene: THREE.Scene
  floorMesh: THREE.Mesh
  gridHelper: THREE.GridHelper
  selectionRing: THREE.Mesh
  skeletonOverlay: SkeletonOverlayRefs
  actorsGroup: THREE.Group
  propsGroup: THREE.Group
  camerasGroup: THREE.Group
  lights: {
    hemi: THREE.HemisphereLight
    key: THREE.DirectionalLight
    fill: THREE.DirectionalLight
    rim: THREE.DirectionalLight
  }
  actorObjects: Map<string, THREE.Group>
  actorRigs: Map<string, ActorRigRefs>
  propObjects: Map<string, THREE.Group>
  cameraObjects: Map<string, THREE.Group>
  cameraMarkers: Map<string, CameraMarkerRefs>
}

// 16 关节点与 15 条骨骼连线拓扑（含脚底地面锚点，呼应 LibTV 交互骨骼示意）
const SKELETON_JOINT_COUNT = 16
const SKELETON_BONE_PAIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],   // 地面锚点 -> 骨盆
  [1, 2],   // 骨盆 -> 胸廓中心
  [2, 3],   // 胸廓 -> 头部
  [2, 4],   // 胸廓 -> 左肩
  [4, 5],   // 左肩 -> 左肘
  [5, 6],   // 左肘 -> 左腕
  [2, 7],   // 胸廓 -> 右肩
  [7, 8],   // 右肩 -> 右肘
  [8, 9],   // 右肘 -> 右腕
  [1, 10],  // 骨盆 -> 左髋
  [10, 11], // 左髋 -> 左膝
  [11, 12], // 左膝 -> 左踝
  [1, 13],  // 骨盆 -> 右髋
  [13, 14], // 右髋 -> 右膝
  [14, 15], // 右膝 -> 右踝
]

const _tmpJointPos: THREE.Vector3[] = Array.from({ length: SKELETON_JOINT_COUNT }, () => new THREE.Vector3())

export function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (mesh.geometry) {
      mesh.geometry.dispose()
    }
    const mat = (mesh as { material?: THREE.Material | THREE.Material[] }).material
    if (Array.isArray(mat)) {
      for (const m of mat) m.dispose()
    } else if (mat) {
      mat.dispose()
    }
  })
}

function clearGroup(group: THREE.Group): void {
  while (group.children.length > 0) {
    const child = group.children[group.children.length - 1]
    group.remove(child)
    disposeObject3D(child)
  }
}

function tagPickTarget(obj: THREE.Object3D, target: Stage3DPickTarget): void {
  obj.traverse((node) => {
    node.userData.pickTarget = target
  })
}

function createClayMaterial(color: string | THREE.Color, roughness = 0.7, metalness = 0.04): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: color instanceof THREE.Color ? color.clone() : new THREE.Color(color),
    roughness,
    metalness,
  })
}

function createMannequinMaterials(actor: Stage3DActor, palette: CanvasStage3DPalette): MannequinMaterials {
  const baseHex = palette.actorColors[actor.color] ?? palette.actorColors.cobalt
  const baseColor = new THREE.Color(baseHex)

  // 同色系深浅层次（主体素模平滑缎面质感 + 深色凹槽关节 + 微妙雕塑分模线 + 统一色调鞋底）
  const socketColor = baseColor.clone().multiplyScalar(0.64)
  const seamColor = baseColor.clone().multiplyScalar(0.5)
  const soleColor = baseColor.clone().multiplyScalar(0.8)

  const body = new THREE.MeshPhysicalMaterial({
    color: baseColor,
    roughness: 0.46,
    metalness: 0.03,
    clearcoat: 0.12,
    clearcoatRoughness: 0.56,
  })
  const socket = new THREE.MeshStandardMaterial({
    color: socketColor,
    roughness: 0.62,
    metalness: 0.12,
  })
  const seam = new THREE.MeshStandardMaterial({
    color: seamColor,
    roughness: 0.7,
    metalness: 0.08,
  })
  const shoeSole = new THREE.MeshStandardMaterial({
    color: soleColor,
    roughness: 0.65,
    metalness: 0.06,
  })
  return { body, socket, seam, shoeSole }
}

function createSkeletonOverlay(palette: CanvasStage3DPalette): SkeletonOverlayRefs {
  const group = new THREE.Group()
  group.name = 'stage3d-skeleton-overlay'
  group.visible = false

  const dotMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(palette.skeletonJoint),
    transparent: true,
    opacity: 0.9,
    depthTest: false,
    depthWrite: false,
  })
  const lineMat = new THREE.LineBasicMaterial({
    color: new THREE.Color(palette.skeletonBone),
    transparent: true,
    opacity: 0.74,
    depthTest: false,
    depthWrite: false,
  })

  const dotGeo = new THREE.SphereGeometry(0.036, 12, 10)
  const jointDots: THREE.Mesh[] = []
  for (let i = 0; i < SKELETON_JOINT_COUNT; i += 1) {
    const dot = new THREE.Mesh(dotGeo, dotMat)
    // 地面锚点与主关节略大，腕踝略小
    const scale = i === 0 || i === 1 || i === 2 ? 1.1 : i === 6 || i === 9 || i === 12 || i === 15 ? 0.78 : 0.95
    dot.scale.setScalar(scale)
    dot.renderOrder = 12
    dot.userData.stage3dEditorOnly = true
    group.add(dot)
    jointDots.push(dot)
  }

  const bonePositions = new Float32Array(SKELETON_BONE_PAIRS.length * 2 * 3)
  const boneGeo = new THREE.BufferGeometry()
  boneGeo.setAttribute('position', new THREE.BufferAttribute(bonePositions, 3))
  const boneLines = new THREE.LineSegments(boneGeo, lineMat)
  boneLines.frustumCulled = false
  boneLines.renderOrder = 11
  boneLines.userData.stage3dEditorOnly = true
  group.add(boneLines)

  group.userData.stage3dEditorOnly = true
  return { group, jointDots, boneLines, bonePositions, dotMat, lineMat }
}

/**
 * 构建程序化雕塑级 16 关节（18 自由度）解剖人形素模：
 * - 保持与原 pivot 完全一致的旋转中心与 Euler('YXZ') 轴向，100% 兼容所有动作预设、打斗关键帧与指纹；
 * - 站姿球鞋底面严格贴合 y = 0，正脸朝 +Z。
 */
export function buildMannequin(actor: Stage3DActor, palette: CanvasStage3DPalette): THREE.Group {
  const root = new THREE.Group()
  root.name = `actor:${actor.id}`
  root.position.set(actor.position[0], actor.position[1], actor.position[2])
  root.rotation.set(0, actor.rotation_y * DEG2RAD, 0)
  root.scale.setScalar(actor.height_scale)

  const mats = createMannequinMaterials(actor, palette)
  const handPropPrimaryMat = createClayMaterial(palette.handPropColor, 0.34, 0.38)
  const handPropAccentMat = createClayMaterial(palette.handPropAccent, 0.52, 0.16)
  const j = actor.joints

  // 1. 骨盆中心（自然站立高度 0.90m）
  const pelvis = new THREE.Group()
  pelvis.position.set(0, 0.9, 0)
  root.add(pelvis)
  pelvis.add(buildSculptedPelvisAssembly(mats))

  // 2. 躯干枢轴（Euler 'YXZ'）
  const torsoPivot = new THREE.Group()
  torsoPivot.position.set(0, 0.06, 0)
  torsoPivot.rotation.order = 'YXZ'
  torsoPivot.rotation.set(j.torso_pitch * DEG2RAD, j.torso_yaw * DEG2RAD, 0)
  pelvis.add(torsoPivot)
  torsoPivot.add(buildSculptedTorsoAssembly(mats))

  const chestAnchor = new THREE.Object3D()
  chestAnchor.position.set(0, 0.36, 0)
  torsoPivot.add(chestAnchor)

  // 3. 颈部与头部枢轴
  const headPivot = new THREE.Group()
  headPivot.position.set(0, 0.52, 0)
  headPivot.rotation.order = 'YXZ'
  headPivot.rotation.set(j.head_pitch * DEG2RAD, j.head_yaw * DEG2RAD, 0)
  torsoPivot.add(headPivot)
  headPivot.add(buildSculptedHeadAssembly(mats))

  const headAnchor = new THREE.Object3D()
  headAnchor.position.set(0, 0.16, 0)
  headPivot.add(headAnchor)

  // 4. 双臂（左=+X，右=-X，朝前=+Z；3-DOF 肩关节 Euler 'YXZ'）
  const buildArm = (side: 'left' | 'right') => {
    const sign = side === 'left' ? 1 : -1
    const pitch = side === 'left' ? j.l_shoulder_pitch : j.r_shoulder_pitch
    const roll = side === 'left' ? j.l_shoulder_roll : j.r_shoulder_roll
    const yaw = side === 'left' ? j.l_shoulder_yaw : j.r_shoulder_yaw
    const elbowPitch = side === 'left' ? j.l_elbow_pitch : j.r_elbow_pitch
    const handProp = side === 'left' ? actor.left_hand_prop : actor.right_hand_prop

    const shoulderPivot = new THREE.Group()
    shoulderPivot.position.set(sign * 0.215, 0.44, 0)
    shoulderPivot.rotation.order = 'YXZ'
    shoulderPivot.rotation.set(pitch * DEG2RAD, yaw * DEG2RAD, sign * roll * DEG2RAD)
    torsoPivot.add(shoulderPivot)
    shoulderPivot.add(buildSculptedUpperArm(side, mats))

    const elbowPivot = new THREE.Group()
    elbowPivot.position.set(0, -0.28, 0)
    elbowPivot.rotation.order = 'YXZ'
    elbowPivot.rotation.set(elbowPitch * DEG2RAD, 0, 0)
    shoulderPivot.add(elbowPivot)
    elbowPivot.add(buildSculptedForearm(mats))

    const handMount = new THREE.Group()
    handMount.position.set(0, -0.27, 0)
    elbowPivot.add(handMount)
    handMount.add(buildSculptedHand(side, mats))

    const propGroup = buildSculptedHandProp(handProp, handPropPrimaryMat, handPropAccentMat)
    if (propGroup) {
      handMount.add(propGroup)
    }
    return { shoulderPivot, elbowPivot, handAnchor: handMount }
  }

  const leftArm = buildArm('left')
  const rightArm = buildArm('right')

  // 5. 双腿（左=+X，右=-X）
  const buildLeg = (side: 'left' | 'right') => {
    const sign = side === 'left' ? 1 : -1
    const hipPitch = side === 'left' ? j.l_hip_pitch : j.r_hip_pitch
    const hipRoll = side === 'left' ? j.l_hip_roll : j.r_hip_roll
    const kneePitch = side === 'left' ? j.l_knee_pitch : j.r_knee_pitch

    const hipPivot = new THREE.Group()
    hipPivot.position.set(sign * 0.095, -0.05, 0)
    hipPivot.rotation.order = 'YXZ'
    hipPivot.rotation.set(hipPitch * DEG2RAD, 0, sign * hipRoll * DEG2RAD)
    pelvis.add(hipPivot)
    hipPivot.add(buildSculptedThigh(mats))

    const kneePivot = new THREE.Group()
    kneePivot.position.set(0, -0.4, 0)
    kneePivot.rotation.order = 'YXZ'
    kneePivot.rotation.set(kneePitch * DEG2RAD, 0, 0)
    hipPivot.add(kneePivot)
    kneePivot.add(buildSculptedShinAndFoot(mats))

    const ankleAnchor = new THREE.Object3D()
    ankleAnchor.position.set(0, -0.376, -0.002)
    kneePivot.add(ankleAnchor)

    return { hipPivot, kneePivot, ankleAnchor }
  }

  const leftLeg = buildLeg('left')
  const rightLeg = buildLeg('right')

  const rig: ActorRigRefs = {
    root,
    pelvis,
    torsoPivot,
    chestAnchor,
    headPivot,
    headAnchor,
    lShoulderPivot: leftArm.shoulderPivot,
    lElbowPivot: leftArm.elbowPivot,
    lHandAnchor: leftArm.handAnchor,
    rShoulderPivot: rightArm.shoulderPivot,
    rElbowPivot: rightArm.elbowPivot,
    rHandAnchor: rightArm.handAnchor,
    lHipPivot: leftLeg.hipPivot,
    lKneePivot: leftLeg.kneePivot,
    lAnkleAnchor: leftLeg.ankleAnchor,
    rHipPivot: rightLeg.hipPivot,
    rKneePivot: rightLeg.kneePivot,
    rAnkleAnchor: rightLeg.ankleAnchor,
  }
  root.userData.actorRig = rig

  tagPickTarget(root, { kind: 'actor', id: actor.id })
  return root
}

/** 构建 9 种精雕 3D-BOX 空间道具（底部严格对齐 y = 0，保留所有建筑线脚与倒角层次）。 */
export function buildStageProp(prop: Stage3DProp, palette: CanvasStage3DPalette): THREE.Group {
  const root = new THREE.Group()
  root.name = `prop:${prop.id}`
  root.position.set(prop.position[0], prop.position[1], prop.position[2])
  root.rotation.order = 'YXZ'
  root.rotation.set(prop.rotation[0] * DEG2RAD, prop.rotation[1] * DEG2RAD, prop.rotation[2] * DEG2RAD)
  root.scale.set(prop.scale[0], prop.scale[1], prop.scale[2])

  const fillHex =
    prop.kind === 'floor'
      ? palette.propFloor
      : prop.kind === 'table' || prop.kind === 'chair'
        ? palette.propWood
        : palette.propFill
  const bodyColor = new THREE.Color(fillHex)
  const trimColor = bodyColor.clone().multiplyScalar(0.84)

  const bodyMat = createClayMaterial(bodyColor, 0.72, 0.03)
  const trimMat = createClayMaterial(trimColor, 0.64, 0.06)
  const edgeMat = new THREE.LineBasicMaterial({
    color: new THREE.Color(palette.propEdge),
    transparent: true,
    opacity: 0.34,
  })

  const sculpted = buildSculptedStageProp(prop.kind, bodyMat, trimMat, edgeMat)
  root.add(sculpted)
  tagPickTarget(root, { kind: 'prop', id: prop.id })
  return root
}

/** 构建自由视角下可见的虚拟摄影机机位与视锥线框（仅编辑态可见，离屏渲染隐藏）。 */
export function buildCameraMarker(
  cam: Stage3DCamera,
  isActive: boolean,
  palette: CanvasStage3DPalette,
): THREE.Group {
  const root = new THREE.Group()
  root.name = `camera:${cam.id}`
  root.position.set(cam.position[0], cam.position[1], cam.position[2])
  root.lookAt(cam.target[0], cam.target[1], cam.target[2])

  const bodyMat = createClayMaterial(isActive ? palette.cameraActiveFrustum : palette.cameraBody, 0.45, 0.2)
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.16, 0.32), bodyMat)
  root.add(body)

  // Three.js Object3D.lookAt 对非 Camera 对象使 +Z 指向目标
  const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.075, 0.14, 14), bodyMat)
  lens.rotation.x = Math.PI / 2
  lens.position.set(0, 0, 0.21)
  root.add(lens)

  const fovRad = focalMmToVerticalFov(cam.focal_mm) * DEG2RAD
  const { ratio } = aspectRatioToResolution(cam.aspect_ratio)
  const frustumDepth = 1.1
  const halfH = Math.tan(fovRad / 2) * frustumDepth
  const halfW = halfH * ratio

  const pts = [
    new THREE.Vector3(0, 0, 0), new THREE.Vector3(-halfW, halfH, frustumDepth),
    new THREE.Vector3(0, 0, 0), new THREE.Vector3(halfW, halfH, frustumDepth),
    new THREE.Vector3(0, 0, 0), new THREE.Vector3(halfW, -halfH, frustumDepth),
    new THREE.Vector3(0, 0, 0), new THREE.Vector3(-halfW, -halfH, frustumDepth),
    new THREE.Vector3(-halfW, halfH, frustumDepth), new THREE.Vector3(halfW, halfH, frustumDepth),
    new THREE.Vector3(halfW, halfH, frustumDepth), new THREE.Vector3(halfW, -halfH, frustumDepth),
    new THREE.Vector3(halfW, -halfH, frustumDepth), new THREE.Vector3(-halfW, -halfH, frustumDepth),
    new THREE.Vector3(-halfW, -halfH, frustumDepth), new THREE.Vector3(-halfW, halfH, frustumDepth),
  ]
  const frustumGeo = new THREE.BufferGeometry().setFromPoints(pts)
  const frustumMat = new THREE.LineBasicMaterial({
    color: new THREE.Color(isActive ? palette.cameraActiveFrustum : palette.cameraFrustum),
  })
  const frustum = new THREE.LineSegments(frustumGeo, frustumMat)
  root.add(frustum)

  const markerRefs: CameraMarkerRefs = {
    root,
    frustumLine: frustum,
    aspectRatio: cam.aspect_ratio,
    lastFocalMm: cam.focal_mm,
  }
  root.userData.cameraMarker = markerRefs

  root.traverse((o) => {
    o.userData.stage3dEditorOnly = true
    o.userData.pickTarget = { kind: 'camera', id: cam.id } satisfies Stage3DPickTarget
  })
  return root
}

export function createStage3DScene(palette: CanvasStage3DPalette): Stage3DSceneHandle {
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(palette.viewportBg)

  // 三点影棚布光 + 柔和半球光，突出雕塑肌肉曲面与建筑倒角立体感
  const hemi = new THREE.HemisphereLight(
    new THREE.Color(palette.hemisphereSky),
    new THREE.Color(palette.hemisphereGround),
    0.85,
  )
  scene.add(hemi)

  const key = new THREE.DirectionalLight(new THREE.Color(palette.keyLight), 1.6)
  key.position.set(5.5, 9.5, 6.2)
  key.castShadow = true
  key.shadow.mapSize.set(1024, 1024)
  key.shadow.camera.near = 1
  key.shadow.camera.far = 36
  key.shadow.camera.left = -10
  key.shadow.camera.right = 10
  key.shadow.camera.top = 10
  key.shadow.camera.bottom = -10
  key.shadow.bias = -0.0004
  scene.add(key)

  const fill = new THREE.DirectionalLight(new THREE.Color(palette.fillLight), 0.62)
  fill.position.set(-6.0, 4.5, 4.0)
  scene.add(fill)

  const rim = new THREE.DirectionalLight(new THREE.Color(palette.rimLight), 0.72)
  rim.position.set(0.5, 6.5, -7.5)
  scene.add(rim)

  const floorGeo = new THREE.PlaneGeometry(40, 40)
  const floorMat = createClayMaterial(palette.floorColor, 0.94, 0.0)
  const floorMesh = new THREE.Mesh(floorGeo, floorMat)
  floorMesh.rotation.x = -Math.PI / 2
  floorMesh.position.y = -0.002
  floorMesh.receiveShadow = true
  floorMesh.userData.stage3dFloor = true
  scene.add(floorMesh)

  const gridHelper = new THREE.GridHelper(
    24,
    24,
    new THREE.Color(palette.gridCenter),
    new THREE.Color(palette.gridLine),
  )
  gridHelper.position.y = 0.002
  gridHelper.userData.stage3dEditorOnly = true
  scene.add(gridHelper)

  const ringGeo = new THREE.RingGeometry(0.47, 0.515, 56)
  const ringMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(palette.selectionOutline),
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.92,
  })
  const selectionRing = new THREE.Mesh(ringGeo, ringMat)
  selectionRing.rotation.x = -Math.PI / 2
  selectionRing.position.y = 0.014
  selectionRing.visible = false
  selectionRing.userData.stage3dEditorOnly = true
  scene.add(selectionRing)

  const skeletonOverlay = createSkeletonOverlay(palette)
  scene.add(skeletonOverlay.group)

  const actorsGroup = new THREE.Group()
  actorsGroup.name = 'stage3d-actors'
  const propsGroup = new THREE.Group()
  propsGroup.name = 'stage3d-props'
  const camerasGroup = new THREE.Group()
  camerasGroup.name = 'stage3d-cameras'
  scene.add(actorsGroup, propsGroup, camerasGroup)

  return {
    scene,
    floorMesh,
    gridHelper,
    selectionRing,
    skeletonOverlay,
    actorsGroup,
    propsGroup,
    camerasGroup,
    lights: { hemi, key, fill, rim },
    actorObjects: new Map(),
    actorRigs: new Map(),
    propObjects: new Map(),
    cameraObjects: new Map(),
    cameraMarkers: new Map(),
  }
}

export function applyStage3DTheme(handle: Stage3DSceneHandle, palette: CanvasStage3DPalette): void {
  handle.scene.background = new THREE.Color(palette.viewportBg)
  const floorMat = handle.floorMesh.material as THREE.MeshStandardMaterial
  floorMat.color.set(palette.floorColor)
  handle.lights.hemi.color.set(palette.hemisphereSky)
  handle.lights.hemi.groundColor.set(palette.hemisphereGround)
  handle.lights.key.color.set(palette.keyLight)
  handle.lights.fill.color.set(palette.fillLight)
  handle.lights.rim.color.set(palette.rimLight)
  const ringMat = handle.selectionRing.material as THREE.MeshBasicMaterial
  ringMat.color.set(palette.selectionOutline)
  handle.skeletonOverlay.dotMat.color.set(palette.skeletonJoint)
  handle.skeletonOverlay.lineMat.color.set(palette.skeletonBone)

  // GridHelper 顶点色需重建替换
  const oldGrid = handle.gridHelper
  const newGrid = new THREE.GridHelper(
    24,
    24,
    new THREE.Color(palette.gridCenter),
    new THREE.Color(palette.gridLine),
  )
  newGrid.position.y = 0.002
  newGrid.userData.stage3dEditorOnly = true
  handle.scene.remove(oldGrid)
  disposeObject3D(oldGrid)
  handle.scene.add(newGrid)
  handle.gridHelper = newGrid
}

/**
 * 仅编码需要重建网格的结构性字段，避免在动画播放或关节拖动时触发几何体/材质重分配。
 */
export function computeSceneStructureKey(settings: Stage3DSettings): string {
  const actorsKey = settings.actors
    .map((a) => `${a.id}:${a.color}:${a.left_hand_prop}:${a.right_hand_prop}`)
    .join('|')
  const propsKey = settings.props.map((p) => `${p.id}:${p.kind}`).join('|')
  const camsKey = settings.cameras.map((c) => `${c.id}:${c.aspect_ratio}`).join('|')
  return `${settings.active_camera_id ?? ''}#${actorsKey}#${propsKey}#${camsKey}`
}

export function syncStage3DScene(
  handle: Stage3DSceneHandle,
  settings: Stage3DSettings,
  selection: Stage3DSelection,
  palette: CanvasStage3DPalette,
  showSkeleton = false,
): void {
  clearGroup(handle.actorsGroup)
  clearGroup(handle.propsGroup)
  clearGroup(handle.camerasGroup)
  handle.actorObjects.clear()
  handle.actorRigs.clear()
  handle.propObjects.clear()
  handle.cameraObjects.clear()
  handle.cameraMarkers.clear()

  for (const actor of settings.actors) {
    const obj = buildMannequin(actor, palette)
    handle.actorsGroup.add(obj)
    handle.actorObjects.set(actor.id, obj)
    const rig = obj.userData.actorRig as ActorRigRefs | undefined
    if (rig) handle.actorRigs.set(actor.id, rig)
  }

  for (const prop of settings.props) {
    const obj = buildStageProp(prop, palette)
    handle.propsGroup.add(obj)
    handle.propObjects.set(prop.id, obj)
  }

  for (const cam of settings.cameras) {
    const obj = buildCameraMarker(cam, cam.id === settings.active_camera_id, palette)
    handle.camerasGroup.add(obj)
    handle.cameraObjects.set(cam.id, obj)
    const marker = obj.userData.cameraMarker as CameraMarkerRefs | undefined
    if (marker) handle.cameraMarkers.set(cam.id, marker)
  }

  updateSelectionRing(handle, settings, selection)
  updateSkeletonOverlay(handle, selection, showSkeleton)
}

function updateCameraFrustumVerticesInPlace(marker: CameraMarkerRefs, focalMm: number): void {
  if (Math.abs(marker.lastFocalMm - focalMm) < 1e-4) return
  marker.lastFocalMm = focalMm
  const posAttr = marker.frustumLine.geometry.getAttribute('position') as THREE.BufferAttribute | undefined
  if (!posAttr || posAttr.count < 16) return
  const fovRad = focalMmToVerticalFov(focalMm) * DEG2RAD
  const { ratio } = aspectRatioToResolution(marker.aspectRatio)
  const d = 1.1
  const h = Math.tan(fovRad / 2) * d
  const w = h * ratio
  posAttr.setXYZ(0, 0, 0, 0)
  posAttr.setXYZ(1, -w, h, d)
  posAttr.setXYZ(2, 0, 0, 0)
  posAttr.setXYZ(3, w, h, d)
  posAttr.setXYZ(4, 0, 0, 0)
  posAttr.setXYZ(5, w, -h, d)
  posAttr.setXYZ(6, 0, 0, 0)
  posAttr.setXYZ(7, -w, -h, d)
  posAttr.setXYZ(8, -w, h, d)
  posAttr.setXYZ(9, w, h, d)
  posAttr.setXYZ(10, w, h, d)
  posAttr.setXYZ(11, w, -h, d)
  posAttr.setXYZ(12, w, -h, d)
  posAttr.setXYZ(13, -w, -h, d)
  posAttr.setXYZ(14, -w, -h, d)
  posAttr.setXYZ(15, -w, h, d)
  posAttr.needsUpdate = true
}

/** 60fps 原地刷新选中角色的 3D 骨骼连线与关节圆点（零新对象分配）。 */
export function updateSkeletonOverlay(
  handle: Stage3DSceneHandle,
  selection: Stage3DSelection,
  showSkeleton: boolean,
): void {
  const overlay = handle.skeletonOverlay
  if (!showSkeleton || !selection || selection.kind !== 'actor') {
    overlay.group.visible = false
    return
  }
  const rig = handle.actorRigs.get(selection.id)
  if (!rig) {
    overlay.group.visible = false
    return
  }
  rig.root.updateMatrixWorld(true)

  _tmpJointPos[0].set(rig.root.position.x, Math.max(0.02, rig.root.position.y + 0.02), rig.root.position.z)
  rig.pelvis.getWorldPosition(_tmpJointPos[1])
  rig.chestAnchor.getWorldPosition(_tmpJointPos[2])
  rig.headAnchor.getWorldPosition(_tmpJointPos[3])
  rig.lShoulderPivot.getWorldPosition(_tmpJointPos[4])
  rig.lElbowPivot.getWorldPosition(_tmpJointPos[5])
  rig.lHandAnchor.getWorldPosition(_tmpJointPos[6])
  rig.rShoulderPivot.getWorldPosition(_tmpJointPos[7])
  rig.rElbowPivot.getWorldPosition(_tmpJointPos[8])
  rig.rHandAnchor.getWorldPosition(_tmpJointPos[9])
  rig.lHipPivot.getWorldPosition(_tmpJointPos[10])
  rig.lKneePivot.getWorldPosition(_tmpJointPos[11])
  rig.lAnkleAnchor.getWorldPosition(_tmpJointPos[12])
  rig.rHipPivot.getWorldPosition(_tmpJointPos[13])
  rig.rKneePivot.getWorldPosition(_tmpJointPos[14])
  rig.rAnkleAnchor.getWorldPosition(_tmpJointPos[15])

  for (let i = 0; i < SKELETON_JOINT_COUNT; i += 1) {
    overlay.jointDots[i].position.copy(_tmpJointPos[i])
  }

  const posBuf = overlay.bonePositions
  for (let b = 0; b < SKELETON_BONE_PAIRS.length; b += 1) {
    const [aIdx, bIdx] = SKELETON_BONE_PAIRS[b]
    const pa = _tmpJointPos[aIdx]
    const pb = _tmpJointPos[bIdx]
    const off = b * 6
    posBuf[off] = pa.x
    posBuf[off + 1] = pa.y
    posBuf[off + 2] = pa.z
    posBuf[off + 3] = pb.x
    posBuf[off + 4] = pb.y
    posBuf[off + 5] = pb.z
  }
  const attr = overlay.boneLines.geometry.getAttribute('position') as THREE.BufferAttribute
  attr.needsUpdate = true
  overlay.group.visible = true
}

/**
 * 60fps 零几何体分配原地姿态更新：直接修改已缓存的骨骼枢轴、道具变换、机位视锥、选中光环与骨骼叠加层。
 */
export function applyStage3DEvaluatedPose(
  handle: Stage3DSceneHandle,
  evaluated: Stage3DSettings,
  selection: Stage3DSelection,
  showSkeleton = false,
): void {
  for (const actor of evaluated.actors) {
    const rig = handle.actorRigs.get(actor.id)
    if (!rig) continue
    rig.root.position.set(actor.position[0], actor.position[1], actor.position[2])
    rig.root.rotation.set(0, actor.rotation_y * DEG2RAD, 0)
    rig.root.scale.setScalar(actor.height_scale)

    const j = actor.joints
    rig.torsoPivot.rotation.set(j.torso_pitch * DEG2RAD, j.torso_yaw * DEG2RAD, 0)
    rig.headPivot.rotation.set(j.head_pitch * DEG2RAD, j.head_yaw * DEG2RAD, 0)
    rig.lShoulderPivot.rotation.set(
      j.l_shoulder_pitch * DEG2RAD,
      j.l_shoulder_yaw * DEG2RAD,
      j.l_shoulder_roll * DEG2RAD,
    )
    rig.lElbowPivot.rotation.set(j.l_elbow_pitch * DEG2RAD, 0, 0)
    rig.rShoulderPivot.rotation.set(
      j.r_shoulder_pitch * DEG2RAD,
      j.r_shoulder_yaw * DEG2RAD,
      -j.r_shoulder_roll * DEG2RAD,
    )
    rig.rElbowPivot.rotation.set(j.r_elbow_pitch * DEG2RAD, 0, 0)
    rig.lHipPivot.rotation.set(j.l_hip_pitch * DEG2RAD, 0, j.l_hip_roll * DEG2RAD)
    rig.lKneePivot.rotation.set(j.l_knee_pitch * DEG2RAD, 0, 0)
    rig.rHipPivot.rotation.set(j.r_hip_pitch * DEG2RAD, 0, -j.r_hip_roll * DEG2RAD)
    rig.rKneePivot.rotation.set(j.r_knee_pitch * DEG2RAD, 0, 0)
  }

  for (const prop of evaluated.props) {
    const obj = handle.propObjects.get(prop.id)
    if (!obj) continue
    obj.position.set(prop.position[0], prop.position[1], prop.position[2])
    obj.rotation.set(prop.rotation[0] * DEG2RAD, prop.rotation[1] * DEG2RAD, prop.rotation[2] * DEG2RAD)
    obj.scale.set(prop.scale[0], prop.scale[1], prop.scale[2])
  }

  for (const cam of evaluated.cameras) {
    const marker = handle.cameraMarkers.get(cam.id)
    if (!marker) continue
    marker.root.position.set(cam.position[0], cam.position[1], cam.position[2])
    marker.root.lookAt(cam.target[0], cam.target[1], cam.target[2])
    updateCameraFrustumVerticesInPlace(marker, cam.focal_mm)
  }

  updateSelectionRing(handle, evaluated, selection)
  updateSkeletonOverlay(handle, selection, showSkeleton)
}

export function updateSelectionRing(
  handle: Stage3DSceneHandle,
  settings: Stage3DSettings,
  selection: Stage3DSelection,
): void {
  if (!selection) {
    handle.selectionRing.visible = false
    return
  }
  if (selection.kind === 'actor') {
    const actor = settings.actors.find((a) => a.id === selection.id)
    if (!actor) {
      handle.selectionRing.visible = false
      return
    }
    handle.selectionRing.position.set(actor.position[0], Math.max(0.014, actor.position[1] + 0.014), actor.position[2])
    handle.selectionRing.scale.setScalar(Math.max(0.75, actor.height_scale))
    handle.selectionRing.visible = true
    return
  }
  if (selection.kind === 'prop') {
    const prop = settings.props.find((p) => p.id === selection.id)
    if (!prop) {
      handle.selectionRing.visible = false
      return
    }
    const radius = Math.max(0.6, Math.hypot(prop.scale[0], prop.scale[2]) * 0.55)
    handle.selectionRing.position.set(prop.position[0], Math.max(0.014, prop.position[1] + 0.014), prop.position[2])
    handle.selectionRing.scale.setScalar(radius)
    handle.selectionRing.visible = true
    return
  }
  handle.selectionRing.visible = false
}

export function disposeStage3DScene(handle: Stage3DSceneHandle): void {
  clearGroup(handle.actorsGroup)
  clearGroup(handle.propsGroup)
  clearGroup(handle.camerasGroup)
  handle.actorObjects.clear()
  handle.actorRigs.clear()
  handle.propObjects.clear()
  handle.cameraObjects.clear()
  handle.cameraMarkers.clear()
  disposeObject3D(handle.scene)
}

/**
 * Three.js 程序化 3D 导演台场景构建器（仅限 stage3d 懒加载分包引入）。
 * - 零外部 .glb/.gltf 模型依赖：全程序化 16 关节（18 自由度，含 3-DOF 肩关节）人形素模 + 7 种手持物 + 9 种 3D-BOX 建筑白模道具；
 * - 零硬编码颜色：全部材质、灯光、辅助线与机位视锥色值来自 theme/palette.ts 的 CanvasStage3DPalette；
 * - 完整递归 dispose，防止切换/卸载时 WebGL 显存泄漏。
 */

import * as THREE from 'three'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import { aspectRatioToResolution, focalMmToVerticalFov } from './schema'
import type {
  Stage3DActor,
  Stage3DCamera,
  Stage3DHandProp,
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
  torsoPivot: THREE.Group
  headPivot: THREE.Group
  lShoulderPivot: THREE.Group
  lElbowPivot: THREE.Group
  rShoulderPivot: THREE.Group
  rElbowPivot: THREE.Group
  lHipPivot: THREE.Group
  lKneePivot: THREE.Group
  rHipPivot: THREE.Group
  rKneePivot: THREE.Group
}

export interface CameraMarkerRefs {
  root: THREE.Group
  frustumLine: THREE.LineSegments
  aspectRatio: Stage3DCamera['aspect_ratio']
  lastFocalMm: number
}

export interface Stage3DSceneHandle {
  scene: THREE.Scene
  floorMesh: THREE.Mesh
  gridHelper: THREE.GridHelper
  selectionRing: THREE.Mesh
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

function createClayMaterial(color: string, roughness = 0.72, metalness = 0.04): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(color),
    roughness,
    metalness,
  })
}

function addBoxWithEdges(
  parent: THREE.Object3D,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  edgeMat: THREE.LineBasicMaterial,
): THREE.Mesh {
  const geo = new THREE.BoxGeometry(w, h, d)
  const mesh = new THREE.Mesh(geo, mat)
  mesh.position.set(x, y, z)
  mesh.castShadow = true
  mesh.receiveShadow = true
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), edgeMat)
  edges.userData.stage3dPropEdge = true
  mesh.add(edges)
  parent.add(mesh)
  return mesh
}

function buildHandPropMesh(prop: Stage3DHandProp, palette: CanvasStage3DPalette): THREE.Group | null {
  if (prop === 'none') return null
  const group = new THREE.Group()
  const primaryMat = createClayMaterial(palette.handPropColor, 0.48, 0.22)
  const accentMat = createClayMaterial(palette.handPropAccent, 0.55, 0.18)

  if (prop === 'sword') {
    const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.018, 0.2, 8), accentMat)
    handle.position.set(0, -0.02, 0.04)
    handle.rotation.x = Math.PI / 2
    const guard = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.024, 0.032), accentMat)
    guard.position.set(0, -0.02, 0.15)
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.012, 0.88), primaryMat)
    blade.position.set(0, -0.02, 0.59)
    group.add(handle, guard, blade)
  } else if (prop === 'spear') {
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 1.85, 8), accentMat)
    shaft.rotation.x = Math.PI / 2
    shaft.position.set(0, -0.02, 0.42)
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.042, 0.26, 6), primaryMat)
    tip.rotation.x = Math.PI / 2
    tip.position.set(0, -0.02, 1.46)
    group.add(shaft, tip)
  } else if (prop === 'dagger') {
    const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.016, 0.14, 8), accentMat)
    handle.rotation.x = Math.PI / 2
    handle.position.set(0, -0.02, 0.04)
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.01, 0.34), primaryMat)
    blade.position.set(0, -0.02, 0.26)
    group.add(handle, blade)
  } else if (prop === 'pistol') {
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.11, 0.048), accentMat)
    grip.position.set(0, -0.04, 0.02)
    grip.rotation.x = 0.22
    const barrel = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.048, 0.22), primaryMat)
    barrel.position.set(0, 0.02, 0.1)
    group.add(grip, barrel)
  } else if (prop === 'shield') {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.04, 16), primaryMat)
    body.rotation.x = Math.PI / 2
    body.position.set(0, 0, 0.09)
    const boss = new THREE.Mesh(new THREE.SphereGeometry(0.08, 12, 10), accentMat)
    boss.position.set(0, 0, 0.12)
    group.add(body, boss)
  } else if (prop === 'fan') {
    const leaf = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.02, 0.012, 10, 1, false, -0.9, 1.8), accentMat)
    leaf.rotation.x = Math.PI / 2
    leaf.position.set(0, 0.02, 0.14)
    group.add(leaf)
  } else if (prop === 'cup') {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.032, 0.11, 12), accentMat)
    body.position.set(0, 0.02, 0.05)
    group.add(body)
  }

  group.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = true
      o.receiveShadow = true
    }
  })
  return group
}

/**
 * 构建程序化 16 关节（18 自由度）人体素模：
 * - 全部关节统一按 Euler('YXZ') 施加角度，支持 3-DOF 肩关节（前举/外展/内外旋）；
 * - 头部带朝前指示面罩，脚掌朝 +Z，站姿脚底严格贴合 y = 0。
 */
export function buildMannequin(actor: Stage3DActor, palette: CanvasStage3DPalette): THREE.Group {
  const root = new THREE.Group()
  root.name = `actor:${actor.id}`
  root.position.set(actor.position[0], actor.position[1], actor.position[2])
  root.rotation.set(0, actor.rotation_y * DEG2RAD, 0)
  root.scale.setScalar(actor.height_scale)

  const bodyColor = palette.actorColors[actor.color] ?? palette.actorColors.cobalt
  const bodyMat = createClayMaterial(bodyColor, 0.64, 0.05)
  const jointMat = createClayMaterial(palette.actorJointNeutral, 0.72, 0.04)
  const visorMat = createClayMaterial(palette.actorVisor, 0.42, 0.12)

  const j = actor.joints

  // 骨盆中心（自然站立高度 0.90m）
  const pelvis = new THREE.Group()
  pelvis.position.set(0, 0.9, 0)
  root.add(pelvis)

  const pelvisMesh = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.13, 0.18), bodyMat)
  pelvisMesh.castShadow = true
  pelvisMesh.receiveShadow = true
  pelvis.add(pelvisMesh)

  // 躯干枢轴（Euler 'YXZ'）
  const torsoPivot = new THREE.Group()
  torsoPivot.position.set(0, 0.06, 0)
  torsoPivot.rotation.order = 'YXZ'
  torsoPivot.rotation.set(j.torso_pitch * DEG2RAD, j.torso_yaw * DEG2RAD, 0)
  pelvis.add(torsoPivot)

  const waist = new THREE.Mesh(new THREE.CylinderGeometry(0.115, 0.125, 0.16, 12), jointMat)
  waist.position.set(0, 0.08, 0)
  waist.castShadow = true
  torsoPivot.add(waist)

  const chest = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.32, 0.2), bodyMat)
  chest.position.set(0, 0.32, 0)
  chest.castShadow = true
  chest.receiveShadow = true
  torsoPivot.add(chest)

  // 颈部与头部枢轴（带朝前指示面罩 +Z）
  const headPivot = new THREE.Group()
  headPivot.position.set(0, 0.52, 0)
  headPivot.rotation.order = 'YXZ'
  headPivot.rotation.set(j.head_pitch * DEG2RAD, j.head_yaw * DEG2RAD, 0)
  torsoPivot.add(headPivot)

  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.058, 0.08, 10), jointMat)
  neck.position.set(0, 0.03, 0)
  headPivot.add(neck)

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.112, 16, 14), bodyMat)
  head.position.set(0, 0.16, 0)
  head.scale.set(0.92, 1.06, 0.96)
  head.castShadow = true
  head.receiveShadow = true
  headPivot.add(head)

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.125, 0.042, 0.045), visorMat)
  visor.position.set(0, 0.17, 0.095)
  headPivot.add(visor)

  // 双臂（左=+X，右=-X，朝前=+Z；3-DOF 肩关节 Euler 'YXZ'）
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

    const shoulderBall = new THREE.Mesh(new THREE.SphereGeometry(0.056, 12, 10), jointMat)
    shoulderBall.castShadow = true
    shoulderPivot.add(shoulderBall)

    const upperArm = new THREE.Mesh(new THREE.CylinderGeometry(0.046, 0.04, 0.28, 10), bodyMat)
    upperArm.position.set(0, -0.14, 0)
    upperArm.castShadow = true
    shoulderPivot.add(upperArm)

    const elbowPivot = new THREE.Group()
    elbowPivot.position.set(0, -0.28, 0)
    elbowPivot.rotation.order = 'YXZ'
    elbowPivot.rotation.set(elbowPitch * DEG2RAD, 0, 0)
    shoulderPivot.add(elbowPivot)

    const elbowBall = new THREE.Mesh(new THREE.SphereGeometry(0.043, 10, 8), jointMat)
    elbowBall.castShadow = true
    elbowPivot.add(elbowBall)

    const forearm = new THREE.Mesh(new THREE.CylinderGeometry(0.039, 0.032, 0.26, 10), bodyMat)
    forearm.position.set(0, -0.13, 0)
    forearm.castShadow = true
    elbowPivot.add(forearm)

    const handMount = new THREE.Group()
    handMount.position.set(0, -0.27, 0)
    elbowPivot.add(handMount)

    const handBall = new THREE.Mesh(new THREE.SphereGeometry(0.038, 10, 8), jointMat)
    handBall.castShadow = true
    handMount.add(handBall)

    const propGroup = buildHandPropMesh(handProp, palette)
    if (propGroup) {
      handMount.add(propGroup)
    }
    return { shoulderPivot, elbowPivot }
  }

  const leftArm = buildArm('left')
  const rightArm = buildArm('right')

  // 双腿（左=+X，右=-X）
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

    const hipBall = new THREE.Mesh(new THREE.SphereGeometry(0.058, 12, 10), jointMat)
    hipBall.castShadow = true
    hipPivot.add(hipBall)

    const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.064, 0.052, 0.4, 12), bodyMat)
    thigh.position.set(0, -0.2, 0)
    thigh.castShadow = true
    hipPivot.add(thigh)

    const kneePivot = new THREE.Group()
    kneePivot.position.set(0, -0.4, 0)
    kneePivot.rotation.order = 'YXZ'
    kneePivot.rotation.set(kneePitch * DEG2RAD, 0, 0)
    hipPivot.add(kneePivot)

    const kneeBall = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), jointMat)
    kneeBall.castShadow = true
    kneePivot.add(kneeBall)

    const shin = new THREE.Mesh(new THREE.CylinderGeometry(0.049, 0.038, 0.39, 12), bodyMat)
    shin.position.set(0, -0.195, 0)
    shin.castShadow = true
    kneePivot.add(shin)

    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.06, 0.2), jointMat)
    foot.position.set(0, -0.42, 0.045)
    foot.castShadow = true
    foot.receiveShadow = true
    kneePivot.add(foot)
    return { hipPivot, kneePivot }
  }

  const leftLeg = buildLeg('left')
  const rightLeg = buildLeg('right')

  const rig: ActorRigRefs = {
    root,
    torsoPivot,
    headPivot,
    lShoulderPivot: leftArm.shoulderPivot,
    lElbowPivot: leftArm.elbowPivot,
    rShoulderPivot: rightArm.shoulderPivot,
    rElbowPivot: rightArm.elbowPivot,
    lHipPivot: leftLeg.hipPivot,
    lKneePivot: leftLeg.kneePivot,
    rHipPivot: rightLeg.hipPivot,
    rKneePivot: rightLeg.kneePivot,
  }
  root.userData.actorRig = rig

  tagPickTarget(root, { kind: 'actor', id: actor.id })
  return root
}

/** 构建 9 种 3D-BOX 空间道具（全部本地底部对齐 y = 0，方便按地面坐标直放）。 */
export function buildStageProp(prop: Stage3DProp, palette: CanvasStage3DPalette): THREE.Group {
  const root = new THREE.Group()
  root.name = `prop:${prop.id}`
  root.position.set(prop.position[0], prop.position[1], prop.position[2])
  root.rotation.order = 'YXZ'
  root.rotation.set(prop.rotation[0] * DEG2RAD, prop.rotation[1] * DEG2RAD, prop.rotation[2] * DEG2RAD)
  root.scale.set(prop.scale[0], prop.scale[1], prop.scale[2])

  const fillColor =
    prop.kind === 'floor'
      ? palette.propFloor
      : prop.kind === 'table' || prop.kind === 'chair'
        ? palette.propWood
        : palette.propFill
  const mat = createClayMaterial(fillColor, 0.82, 0.02)
  const edgeMat = new THREE.LineBasicMaterial({
    color: new THREE.Color(palette.propEdge),
    transparent: true,
    opacity: 0.45,
  })

  switch (prop.kind) {
    case 'floor':
    case 'wall':
    case 'box': {
      addBoxWithEdges(root, 1, 1, 1, 0, 0.5, 0, mat, edgeMat)
      break
    }
    case 'pillar': {
      addBoxWithEdges(root, 1.0, 0.08, 1.0, 0, 0.04, 0, mat, edgeMat)
      const shaftGeo = new THREE.CylinderGeometry(0.38, 0.42, 0.84, 16)
      const shaft = new THREE.Mesh(shaftGeo, mat)
      shaft.position.set(0, 0.5, 0)
      shaft.castShadow = true
      shaft.receiveShadow = true
      root.add(shaft)
      addBoxWithEdges(root, 1.0, 0.08, 1.0, 0, 0.96, 0, mat, edgeMat)
      break
    }
    case 'table': {
      addBoxWithEdges(root, 1.0, 0.1, 1.0, 0, 0.95, 0, mat, edgeMat)
      const legOffX = 0.42
      const legOffZ = 0.42
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addBoxWithEdges(root, 0.08, 0.9, 0.08, sx * legOffX, 0.45, sz * legOffZ, mat, edgeMat)
        }
      }
      break
    }
    case 'chair': {
      // 座面在 y = 0.48，靠背在 -Z
      addBoxWithEdges(root, 0.92, 0.08, 0.92, 0, 0.48, 0, mat, edgeMat)
      addBoxWithEdges(root, 0.92, 0.48, 0.09, 0, 0.76, -0.415, mat, edgeMat)
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addBoxWithEdges(root, 0.09, 0.44, 0.09, sx * 0.38, 0.22, sz * 0.38, mat, edgeMat)
        }
      }
      break
    }
    case 'doorway': {
      const jambW = 0.14
      const lintelH = 0.14
      addBoxWithEdges(root, jambW, 1.0, 1.0, -0.5 + jambW / 2, 0.5, 0, mat, edgeMat)
      addBoxWithEdges(root, jambW, 1.0, 1.0, 0.5 - jambW / 2, 0.5, 0, mat, edgeMat)
      addBoxWithEdges(root, 1.0 - jambW * 2, lintelH, 1.0, 0, 1.0 - lintelH / 2, 0, mat, edgeMat)
      break
    }
    case 'window': {
      const frame = 0.1
      addBoxWithEdges(root, frame, 1.0, 1.0, -0.5 + frame / 2, 0.5, 0, mat, edgeMat)
      addBoxWithEdges(root, frame, 1.0, 1.0, 0.5 - frame / 2, 0.5, 0, mat, edgeMat)
      addBoxWithEdges(root, 1.0, frame, 1.0, 0, frame / 2, 0, mat, edgeMat)
      addBoxWithEdges(root, 1.0, frame, 1.0, 0, 1.0 - frame / 2, 0, mat, edgeMat)
      addBoxWithEdges(root, 0.05, 1.0 - frame * 2, 0.35, 0, 0.5, 0, mat, edgeMat)
      addBoxWithEdges(root, 1.0 - frame * 2, 0.05, 0.35, 0, 0.5, 0, mat, edgeMat)
      break
    }
    case 'stairs': {
      const steps = 5
      for (let i = 0; i < steps; i += 1) {
        const stepH = ((i + 1) / steps)
        const stepD = 1 / steps
        const z = -0.5 + stepD * (i + 0.5)
        addBoxWithEdges(root, 1.0, stepH, stepD, 0, stepH / 2, z, mat, edgeMat)
      }
      break
    }
  }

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

  const bodyMat = createClayMaterial(isActive ? palette.cameraActiveFrustum : palette.cameraBody, 0.5, 0.15)
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.16, 0.32), bodyMat)
  root.add(body)

  // Three.js Object3D.lookAt 对非 Camera 对象使 +Z 指向目标
  const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.075, 0.14, 12), bodyMat)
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

  const hemi = new THREE.HemisphereLight(
    new THREE.Color(palette.hemisphereSky),
    new THREE.Color(palette.hemisphereGround),
    0.95,
  )
  scene.add(hemi)

  const key = new THREE.DirectionalLight(new THREE.Color(palette.keyLight), 1.45)
  key.position.set(5.5, 9.5, 6.2)
  key.castShadow = true
  key.shadow.mapSize.set(1024, 1024)
  key.shadow.camera.near = 1
  key.shadow.camera.far = 36
  key.shadow.camera.left = -10
  key.shadow.camera.right = 10
  key.shadow.camera.top = 10
  key.shadow.camera.bottom = -10
  key.shadow.bias = -0.0005
  scene.add(key)

  const fill = new THREE.DirectionalLight(new THREE.Color(palette.fillLight), 0.55)
  fill.position.set(-6.0, 4.5, 4.0)
  scene.add(fill)

  const rim = new THREE.DirectionalLight(new THREE.Color(palette.rimLight), 0.5)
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

  const ringGeo = new THREE.RingGeometry(0.46, 0.54, 32)
  const ringMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(palette.selectionOutline),
    side: THREE.DoubleSide,
  })
  const selectionRing = new THREE.Mesh(ringGeo, ringMat)
  selectionRing.rotation.x = -Math.PI / 2
  selectionRing.position.y = 0.015
  selectionRing.visible = false
  selectionRing.userData.stage3dEditorOnly = true
  scene.add(selectionRing)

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
  // 8 条线段共 16 个顶点，顺序与 buildCameraMarker 保持严格一致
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

/**
 * 60fps 零几何体分配原地姿态更新：直接修改已缓存的骨骼枢轴、道具变换、机位视锥与选中光环。
 */
export function applyStage3DEvaluatedPose(
  handle: Stage3DSceneHandle,
  evaluated: Stage3DSettings,
  selection: Stage3DSelection,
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
    handle.selectionRing.position.set(actor.position[0], Math.max(0.015, actor.position[1] + 0.015), actor.position[2])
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
    handle.selectionRing.position.set(prop.position[0], Math.max(0.015, prop.position[1] + 0.015), prop.position[2])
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

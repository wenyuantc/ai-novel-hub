/**
 * 程序化精细 3D 素体人偶与建筑/手持道具几何构建库（仅限 stage3d 懒加载分包引入）。
 * - 零外部 .glb/.gltf 依赖，全部通过参数化截面放样（Elliptical Loft）、LatheGeometry 与 ExtrudeGeometry 实时构建；
 * - 人偶采用 BJD / Body-kun 级解剖素体比例（7.5 头身、雕塑头颌与鼻耳轮廓、胸廓/腹肌/骨盆分段、三角肌肩甲、肌肉曲线大腿/小腿肚、雕塑手掌手指与流线球鞋）；
 * - 7 种手持武器/道具与 9 种建筑布景道具全部带倒角线脚、立体结构与材质分层；
 * - 零硬编码颜色：全部材质均由调用方按 palette.canvasStage3d 传入。
 */

import * as THREE from 'three'
import type { Stage3DHandProp, Stage3DPropKind } from './types'

export interface LoftRing {
  y: number
  rx: number
  rz: number
  ox?: number
  oz?: number
  /** 可选前方（+Z）鼓起或扁平系数，默认 1 */
  frontScale?: number
  /** 可选后方（-Z）鼓起或扁平系数，默认 1 */
  backScale?: number
}

/**
 * 构建闭合平滑截面放样几何体（Elliptical Anatomical Loft），适合雕塑人体四肢、躯干、头部与曲面道具。
 * 保持拓扑轻量（约 250~500 三角面/部件）同时获得柔和连续的高光与阴影过渡。
 */
export function createAnatomicalLoft(rings: readonly LoftRing[], radialSegments = 18): THREE.BufferGeometry {
  const seg = Math.max(8, radialSegments)
  const positions: number[] = []
  const indices: number[] = []

  // 环周顶点闭合共用（0..seg-1），确保 +Z 中心线无接缝折痕；外法线严格按右手系逆时针绕序朝外
  const ringStride = seg
  for (let r = 0; r < rings.length; r += 1) {
    const ring = rings[r]
    const ox = ring.ox ?? 0
    const oz = ring.oz ?? 0
    const fScale = ring.frontScale ?? 1
    const bScale = ring.backScale ?? 1
    for (let s = 0; s < seg; s += 1) {
      const theta = (s / seg) * Math.PI * 2
      const sinT = Math.sin(theta)
      const cosT = Math.cos(theta)
      const x = ox + sinT * ring.rx
      const zRaw = cosT * ring.rz
      const z = oz + (zRaw >= 0 ? zRaw * fScale : zRaw * bScale)
      positions.push(x, ring.y, z)
    }
  }

  for (let r = 0; r < rings.length - 1; r += 1) {
    const rowA = r * ringStride
    const rowB = (r + 1) * ringStride
    for (let s = 0; s < seg; s += 1) {
      const next = (s + 1) % seg
      const a = rowA + s
      const b = rowA + next
      const c = rowB + s
      const d = rowB + next
      // theta=0 处 b-a 朝 +X、c-a 朝 +Y，叉乘 (b-a)×(c-a) 朝 +Z（外侧）
      indices.push(a, b, c)
      indices.push(b, d, c)
    }
  }

  // 底部与顶部平滑封口（外法线分别严格指向 -Y 与 +Y）
  const bottomCenterIdx = positions.length / 3
  const first = rings[0]
  positions.push(first.ox ?? 0, first.y, first.oz ?? 0)
  for (let s = 0; s < seg; s += 1) {
    const next = (s + 1) % seg
    indices.push(bottomCenterIdx, next, s)
  }

  const topCenterIdx = positions.length / 3
  const last = rings[rings.length - 1]
  const topRow = (rings.length - 1) * ringStride
  positions.push(last.ox ?? 0, last.y, last.oz ?? 0)
  for (let s = 0; s < seg; s += 1) {
    const next = (s + 1) % seg
    indices.push(topCenterIdx, topRow + s, topRow + next)
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setIndex(indices)
  geo.computeVertexNormals()
  return geo
}

function enableShadows(obj: THREE.Object3D): void {
  obj.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = true
      o.receiveShadow = true
    }
  })
}

export interface MannequinMaterials {
  body: THREE.Material
  socket: THREE.Material
  seam: THREE.Material
  shoeSole: THREE.Material
}

/** 雕塑级头颈部件（下颌、颧骨、鼻梁、双耳与关节分模线，自然朝向 +Z）。 */
export function buildSculptedHeadAssembly(mats: MannequinMaterials): THREE.Group {
  const group = new THREE.Group()

  // 颈部（带胸锁乳突肌微锥轮廓）
  const neckGeo = createAnatomicalLoft(
    [
      { y: -0.028, rx: 0.062, rz: 0.06, oz: -0.005 },
      { y: 0.015, rx: 0.052, rz: 0.052, oz: -0.002 },
      { y: 0.065, rx: 0.049, rz: 0.051, oz: 0.002 },
      { y: 0.095, rx: 0.053, rz: 0.055, oz: 0.004 },
    ],
    14,
  )
  const neck = new THREE.Mesh(neckGeo, mats.body)
  group.add(neck)

  // 颈底关节凹槽环
  const neckRing = new THREE.Mesh(new THREE.TorusGeometry(0.056, 0.007, 8, 18), mats.socket)
  neckRing.rotation.x = Math.PI / 2
  neckRing.position.set(0, -0.005, -0.003)
  group.add(neckRing)

  // 头部主体（圆润颅顶 + 颧弓 + 收尖下颌与下巴）
  const headGeo = createAnatomicalLoft(
    [
      { y: 0.072, rx: 0.03, rz: 0.036, oz: 0.022, frontScale: 1.25, backScale: 0.7 },
      { y: 0.095, rx: 0.058, rz: 0.068, oz: 0.016, frontScale: 1.18, backScale: 0.85 },
      { y: 0.132, rx: 0.076, rz: 0.088, oz: 0.009, frontScale: 1.1, backScale: 0.95 },
      { y: 0.175, rx: 0.086, rz: 0.099, oz: 0.004, frontScale: 1.04, backScale: 1.04 },
      { y: 0.218, rx: 0.09, rz: 0.104, oz: -0.002, frontScale: 0.98, backScale: 1.08 },
      { y: 0.258, rx: 0.082, rz: 0.096, oz: -0.006, frontScale: 0.95, backScale: 1.05 },
      { y: 0.285, rx: 0.054, rz: 0.064, oz: -0.008 },
      { y: 0.296, rx: 0.016, rz: 0.02, oz: -0.008 },
    ],
    20,
  )
  const head = new THREE.Mesh(headGeo, mats.body)
  group.add(head)

  // 雕塑鼻梁、眉弓与微凸唇部（侧面剪影清晰立体，无突兀黑色方块）
  const noseGeo = new THREE.ConeGeometry(0.013, 0.036, 4)
  const nose = new THREE.Mesh(noseGeo, mats.body)
  nose.rotation.set(Math.PI * 0.42, Math.PI / 4, 0)
  nose.position.set(0, 0.156, 0.104)
  group.add(nose)

  const browGeo = new THREE.CapsuleGeometry(0.0075, 0.058, 4, 8)
  const brow = new THREE.Mesh(browGeo, mats.body)
  brow.rotation.z = Math.PI / 2
  brow.position.set(0, 0.184, 0.094)
  group.add(brow)

  const lipGeo = new THREE.CapsuleGeometry(0.006, 0.022, 4, 8)
  const lip = new THREE.Mesh(lipGeo, mats.body)
  lip.rotation.z = Math.PI / 2
  lip.position.set(0, 0.121, 0.096)
  group.add(lip)

  // 贴合颅骨曲面的 BJD 面壳发际分模线（沿头雕实际截面采样，杜绝悬空）
  const faceplateCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.083, 0.165, -0.004),
    new THREE.Vector3(-0.089, 0.215, 0.02),
    new THREE.Vector3(-0.068, 0.258, 0.056),
    new THREE.Vector3(0, 0.273, 0.068),
    new THREE.Vector3(0.068, 0.258, 0.056),
    new THREE.Vector3(0.089, 0.215, 0.02),
    new THREE.Vector3(0.083, 0.165, -0.004),
  ])
  const crownSeam = new THREE.Mesh(new THREE.TubeGeometry(faceplateCurve, 28, 0.0022, 6, false), mats.seam)
  group.add(crownSeam)

  // 双耳雕塑轮廓
  for (const sign of [-1, 1]) {
    const ear = new THREE.Mesh(new THREE.CapsuleGeometry(0.011, 0.022, 4, 8), mats.body)
    ear.scale.set(0.55, 1.0, 0.85)
    ear.position.set(sign * 0.086, 0.165, -0.006)
    ear.rotation.set(-0.18, sign * 0.15, sign * 0.12)
    group.add(ear)
  }

  enableShadows(group)
  return group
}

/** 雕塑级骨盆（含髋关节凹杯）。 */
export function buildSculptedPelvisAssembly(mats: MannequinMaterials): THREE.Group {
  const group = new THREE.Group()

  const pelvisGeo = createAnatomicalLoft(
    [
      { y: -0.095, rx: 0.068, rz: 0.065, oz: -0.006, frontScale: 0.9, backScale: 1.1 },
      { y: -0.045, rx: 0.128, rz: 0.095, oz: -0.004, frontScale: 0.94, backScale: 1.12 },
      { y: 0.015, rx: 0.146, rz: 0.102, oz: -0.002, frontScale: 0.98, backScale: 1.08 },
      { y: 0.062, rx: 0.132, rz: 0.094, oz: 0.0, frontScale: 1.0, backScale: 1.02 },
    ],
    18,
  )
  const pelvis = new THREE.Mesh(pelvisGeo, mats.body)
  group.add(pelvis)

  // 骨盆两侧髋球凹座环
  for (const sign of [-1, 1]) {
    const socket = new THREE.Mesh(new THREE.SphereGeometry(0.064, 14, 12), mats.socket)
    socket.position.set(sign * 0.094, -0.048, 0.0)
    group.add(socket)
  }

  // 骨盆中缝细节线
  const waistSeam = new THREE.Mesh(new THREE.TorusGeometry(0.118, 0.003, 6, 22), mats.seam)
  waistSeam.rotation.x = Math.PI / 2
  waistSeam.scale.set(1.12, 0.78, 1)
  waistSeam.position.set(0, 0.058, 0)
  group.add(waistSeam)

  enableShadows(group)
  return group
}

/** 雕塑级胸廓与腰腹（倒梯形英雄肩背 + 胸肌曲面 + 腹部分段关节缝）。 */
export function buildSculptedTorsoAssembly(mats: MannequinMaterials): THREE.Group {
  const group = new THREE.Group()

  // 腰腹核心（顺滑衔接骨盆与胸廓）
  const abdomenGeo = createAnatomicalLoft(
    [
      { y: -0.01, rx: 0.122, rz: 0.088, oz: 0.0, frontScale: 1.02, backScale: 0.98 },
      { y: 0.075, rx: 0.116, rz: 0.086, oz: 0.004, frontScale: 1.04, backScale: 0.96 },
      { y: 0.165, rx: 0.128, rz: 0.095, oz: 0.006, frontScale: 1.06, backScale: 0.98 },
      { y: 0.215, rx: 0.138, rz: 0.102, oz: 0.005 },
    ],
    18,
  )
  const abdomen = new THREE.Mesh(abdomenGeo, mats.body)
  group.add(abdomen)

  // 胸廓与肩背主体（宽肩收腰 + 前胸微挺）
  const chestGeo = createAnatomicalLoft(
    [
      { y: 0.185, rx: 0.136, rz: 0.098, oz: 0.005, frontScale: 1.08, backScale: 0.98 },
      { y: 0.27, rx: 0.158, rz: 0.112, oz: 0.007, frontScale: 1.14, backScale: 1.02 },
      { y: 0.375, rx: 0.186, rz: 0.118, oz: 0.004, frontScale: 1.16, backScale: 1.05 },
      { y: 0.455, rx: 0.178, rz: 0.102, oz: -0.002, frontScale: 1.04, backScale: 1.04 },
      { y: 0.502, rx: 0.112, rz: 0.074, oz: -0.005 },
      { y: 0.525, rx: 0.068, rz: 0.06, oz: -0.005 },
    ],
    20,
  )
  const chest = new THREE.Mesh(chestGeo, mats.body)
  group.add(chest)

  // 胸腹交界雕塑分段环
  const ribSeam = new THREE.Mesh(new THREE.TorusGeometry(0.128, 0.0035, 6, 22), mats.seam)
  ribSeam.rotation.x = Math.PI / 2 + 0.08
  ribSeam.scale.set(1.08, 0.78, 1)
  ribSeam.position.set(0, 0.195, 0.006)
  group.add(ribSeam)

  // 左右肩窝凹环
  for (const sign of [-1, 1]) {
    const collarSocket = new THREE.Mesh(new THREE.TorusGeometry(0.056, 0.008, 8, 16), mats.socket)
    collarSocket.rotation.y = Math.PI / 2
    collarSocket.position.set(sign * 0.186, 0.435, 0.0)
    group.add(collarSocket)
  }

  enableShadows(group)
  return group
}

/** 雕塑级上臂（含三角肌圆弧肩甲 + 肱二头肌轮廓）。 */
export function buildSculptedUpperArm(side: 'left' | 'right', mats: MannequinMaterials): THREE.Group {
  const sign = side === 'left' ? 1 : -1
  const group = new THREE.Group()

  // 肩部球形内关节
  const shoulderCore = new THREE.Mesh(new THREE.SphereGeometry(0.052, 14, 12), mats.socket)
  group.add(shoulderCore)

  // 三角肌护肩曲面盖（高度呼应 LibTV 素体肩部圆润造型）
  const deltoid = new THREE.Mesh(
    new THREE.SphereGeometry(0.061, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.68),
    mats.body,
  )
  deltoid.scale.set(0.92, 1.08, 0.96)
  deltoid.rotation.z = -sign * 0.32
  deltoid.position.set(sign * 0.008, 0.008, 0)
  group.add(deltoid)

  // 上臂肌肉放样（从肩下 y=-0.025 到肘上 y=-0.27）
  const armGeo = createAnatomicalLoft(
    [
      { y: -0.272, rx: 0.036, rz: 0.039 },
      { y: -0.21, rx: 0.043, rz: 0.047, frontScale: 1.08 },
      { y: -0.13, rx: 0.049, rz: 0.053, frontScale: 1.12, backScale: 1.04 },
      { y: -0.055, rx: 0.052, rz: 0.054 },
      { y: -0.015, rx: 0.046, rz: 0.048 },
    ],
    16,
  )
  const arm = new THREE.Mesh(armGeo, mats.body)
  group.add(arm)

  enableShadows(group)
  return group
}

/** 雕塑级前臂（肘球关节 + 肱桡肌丰满起势向细手腕收窄）。 */
export function buildSculptedForearm(mats: MannequinMaterials): THREE.Group {
  const group = new THREE.Group()

  const elbowBall = new THREE.Mesh(new THREE.SphereGeometry(0.039, 12, 10), mats.socket)
  group.add(elbowBall)

  const forearmGeo = createAnatomicalLoft(
    [
      { y: -0.258, rx: 0.027, rz: 0.025 },
      { y: -0.185, rx: 0.033, rz: 0.032 },
      { y: -0.095, rx: 0.043, rz: 0.042, frontScale: 1.06 },
      { y: -0.035, rx: 0.041, rz: 0.042 },
      { y: -0.005, rx: 0.034, rz: 0.035 },
    ],
    16,
  )
  const forearm = new THREE.Mesh(forearmGeo, mats.body)
  group.add(forearm)

  enableShadows(group)
  return group
}

/** 雕塑级手掌（腕球关节 + 掌面 + 独立拇指 + 微曲并拢四指块，与手持道具自然贴合）。 */
export function buildSculptedHand(side: 'left' | 'right', mats: MannequinMaterials): THREE.Group {
  const sign = side === 'left' ? 1 : -1
  const group = new THREE.Group()

  // 腕关节球
  const wrist = new THREE.Mesh(new THREE.SphereGeometry(0.024, 10, 8), mats.socket)
  wrist.position.set(0, 0.006, 0)
  group.add(wrist)

  // 手掌主体
  const palmGeo = createAnatomicalLoft(
    [
      { y: -0.072, rx: 0.017, rz: 0.035, oz: 0.006 },
      { y: -0.038, rx: 0.021, rz: 0.04, oz: 0.004 },
      { y: -0.008, rx: 0.02, rz: 0.031, oz: 0.0 },
    ],
    12,
  )
  const palm = new THREE.Mesh(palmGeo, mats.body)
  group.add(palm)

  // 微曲四指组（清晰轮廓感）
  const fingerOffsets = [-0.022, -0.007, 0.008, 0.022]
  const fingerLengths = [0.042, 0.048, 0.045, 0.036]
  for (let i = 0; i < 4; i += 1) {
    const finger = new THREE.Mesh(new THREE.CapsuleGeometry(0.0068, fingerLengths[i], 4, 8), mats.body)
    finger.position.set(-sign * 0.007, -0.092 - (fingerLengths[i] - 0.036) * 0.35, 0.005 + fingerOffsets[i])
    finger.rotation.z = -sign * 0.24
    group.add(finger)
  }

  // 拇指（朝前内扣）
  const thumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.0082, 0.028, 4, 8), mats.body)
  thumb.position.set(-sign * 0.015, -0.052, 0.039)
  thumb.rotation.set(0.45, 0, -sign * 0.35)
  group.add(thumb)

  enableShadows(group)
  return group
}

/** 雕塑级大腿（饱满股四头肌前弧与腿筋后弧，顶部衔接髋关节球）。 */
export function buildSculptedThigh(mats: MannequinMaterials): THREE.Group {
  const group = new THREE.Group()

  const hipBall = new THREE.Mesh(new THREE.SphereGeometry(0.058, 14, 12), mats.socket)
  group.add(hipBall)

  const thighGeo = createAnatomicalLoft(
    [
      { y: -0.392, rx: 0.048, rz: 0.052, oz: 0.002 },
      { y: -0.31, rx: 0.057, rz: 0.062, oz: 0.004, frontScale: 1.08 },
      { y: -0.19, rx: 0.068, rz: 0.075, oz: 0.004, frontScale: 1.12, backScale: 1.06 },
      { y: -0.075, rx: 0.073, rz: 0.08, oz: 0.0, frontScale: 1.06, backScale: 1.1 },
      { y: -0.015, rx: 0.062, rz: 0.066 },
    ],
    18,
  )
  const thigh = new THREE.Mesh(thighGeo, mats.body)
  group.add(thigh)

  enableShadows(group)
  return group
}

/** 雕塑级小腿与球鞋（膝盖髌骨 + 明显腓肠肌小腿肚曲线 + 脚踝球关节 + 流线雕塑球鞋，鞋底严丝合缝贴合 y = -0.45）。 */
export function buildSculptedShinAndFoot(mats: MannequinMaterials): THREE.Group {
  const group = new THREE.Group()

  // 膝关节球与前侧髌骨盖
  const kneeBall = new THREE.Mesh(new THREE.SphereGeometry(0.046, 14, 12), mats.socket)
  group.add(kneeBall)

  const patella = new THREE.Mesh(new THREE.SphereGeometry(0.036, 12, 10), mats.body)
  patella.scale.set(0.95, 1.08, 0.55)
  patella.position.set(0, -0.008, 0.035)
  group.add(patella)

  // 小腿雕塑放样（经典腓肠肌上后方鼓弧向细脚踝收窄）
  const shinGeo = createAnatomicalLoft(
    [
      { y: -0.365, rx: 0.032, rz: 0.035, oz: -0.002 },
      { y: -0.285, rx: 0.038, rz: 0.042, oz: -0.005, backScale: 1.12 },
      { y: -0.175, rx: 0.052, rz: 0.058, oz: -0.01, frontScale: 0.92, backScale: 1.24 },
      { y: -0.095, rx: 0.054, rz: 0.059, oz: -0.008, frontScale: 0.96, backScale: 1.18 },
      { y: -0.025, rx: 0.046, rz: 0.049 },
    ],
    18,
  )
  const shin = new THREE.Mesh(shinGeo, mats.body)
  group.add(shin)

  // 脚踝凹杯与球关节
  const ankleBall = new THREE.Mesh(new THREE.SphereGeometry(0.031, 12, 10), mats.socket)
  ankleBall.position.set(0, -0.376, -0.002)
  group.add(ankleBall)

  // 雕塑级流线运动靴/球鞋（总高度从 y = -0.375 至鞋底精确 y = -0.450）
  const shoeGroup = new THREE.Group()

  // 鞋帮与脚背
  const shoeUpperGeo = createAnatomicalLoft(
    [
      { y: -0.432, rx: 0.05, rz: 0.118, oz: 0.044, frontScale: 1.05, backScale: 0.82 },
      { y: -0.405, rx: 0.046, rz: 0.098, oz: 0.032, frontScale: 1.06, backScale: 0.85 },
      { y: -0.382, rx: 0.04, rz: 0.056, oz: 0.004 },
      { y: -0.368, rx: 0.037, rz: 0.043, oz: -0.002 },
    ],
    16,
  )
  const shoeUpper = new THREE.Mesh(shoeUpperGeo, mats.body)
  shoeGroup.add(shoeUpper)

  // 饱满鞋头胶囊
  const toeCap = new THREE.Mesh(new THREE.SphereGeometry(0.044, 14, 10), mats.body)
  toeCap.scale.set(1.04, 0.56, 1.38)
  toeCap.position.set(0, -0.422, 0.106)
  shoeGroup.add(toeCap)

  // 立体鞋底（底面严格位于 y = -0.450，确保站姿脚底 100% 贴地）
  const soleGeo = createAnatomicalLoft(
    [
      { y: -0.45, rx: 0.052, rz: 0.125, oz: 0.048, frontScale: 1.04, backScale: 0.82 },
      { y: -0.431, rx: 0.053, rz: 0.126, oz: 0.048, frontScale: 1.04, backScale: 0.82 },
    ],
    16,
  )
  const sole = new THREE.Mesh(soleGeo, mats.shoeSole)
  shoeGroup.add(sole)

  // 贴合鞋帮曲面的运动鞋斜向装饰分缝线（呼应 LibTV 雕塑球鞋线条）
  const shoeSeamCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.049, -0.431, 0.055),
    new THREE.Vector3(-0.046, -0.408, 0.075),
    new THREE.Vector3(0, -0.396, 0.092),
    new THREE.Vector3(0.046, -0.408, 0.075),
    new THREE.Vector3(0.049, -0.431, 0.055),
  ])
  const shoeStrap = new THREE.Mesh(new THREE.TubeGeometry(shoeSeamCurve, 20, 0.0026, 6, false), mats.seam)
  shoeGroup.add(shoeStrap)

  group.add(shoeGroup)
  enableShadows(group)
  return group
}

const HAND_PROP_DEG2RAD = Math.PI / 180

/**
 * 精雕 7 种手持武器与道具（双刃剑、长枪、匕首、手枪、穹顶圆盾、多骨折扇、陶瓷茶杯）。
 * 所有握持倾角均按人体真实握拳/前臂力学标定：
 * - 长剑/匕首/长枪采用自然前探握法（顺前臂前倾 58°~70°），平伸即指向对手而非垂直朝天；
 * - 圆盾沿前臂护盾角（84°）正面向外立起格挡，而非水平托盘；
 * - 手枪与茶杯按举枪/坐姿持杯前臂角校正朝向。
 */
export function buildSculptedHandProp(
  prop: Stage3DHandProp,
  primaryMat: THREE.Material,
  accentMat: THREE.Material,
): THREE.Group | null {
  if (prop === 'none') return null
  const group = new THREE.Group()

  if (prop === 'sword') {
    const holder = new THREE.Group()
    holder.position.set(0, -0.055, 0.012)
    holder.rotation.x = 66 * HAND_PROP_DEG2RAD
    group.add(holder)

    // 缠柄（居中穿入手掌心）+ 剑首球
    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.017, 0.2, 12), accentMat)
    grip.rotation.x = Math.PI / 2
    grip.position.set(0, 0, 0.0)
    const pommel = new THREE.Mesh(new THREE.SphereGeometry(0.024, 12, 10), accentMat)
    pommel.position.set(0, 0, -0.105)
    // 弧形护手格
    const guardShape = new THREE.Shape()
    guardShape.moveTo(-0.095, -0.014)
    guardShape.quadraticCurveTo(0, 0.018, 0.095, -0.014)
    guardShape.lineTo(0.082, 0.016)
    guardShape.quadraticCurveTo(0, 0.034, -0.082, 0.016)
    guardShape.closePath()
    const guardGeo = new THREE.ExtrudeGeometry(guardShape, {
      depth: 0.024,
      bevelEnabled: true,
      bevelThickness: 0.004,
      bevelSize: 0.004,
      bevelSegments: 2,
    })
    guardGeo.center()
    const guard = new THREE.Mesh(guardGeo, accentMat)
    guard.rotation.x = Math.PI / 2
    guard.position.set(0, 0, 0.115)

    // 菱形截面收尖双刃剑身
    const bladeShape = new THREE.Shape()
    bladeShape.moveTo(0, 0)
    bladeShape.lineTo(0.023, 0.0)
    bladeShape.lineTo(0.016, 0.76)
    bladeShape.lineTo(0, 0.92)
    bladeShape.lineTo(-0.016, 0.76)
    bladeShape.lineTo(-0.023, 0.0)
    bladeShape.closePath()
    const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, {
      depth: 0.007,
      bevelEnabled: true,
      bevelThickness: 0.003,
      bevelSize: 0.003,
      bevelSegments: 1,
    })
    bladeGeo.translate(0, 0, -0.0035)
    const blade = new THREE.Mesh(bladeGeo, primaryMat)
    blade.rotation.x = Math.PI / 2
    blade.position.set(0, 0, 0.13)
    // 剑脊加强筋
    const ridge = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.015, 0.74), accentMat)
    ridge.position.set(0, 0, 0.5)
    holder.add(grip, pommel, guard, blade, ridge)
  } else if (prop === 'spear') {
    const holder = new THREE.Group()
    holder.position.set(0, -0.055, 0.012)
    holder.rotation.x = 70 * HAND_PROP_DEG2RAD
    group.add(holder)

    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.017, 1.9, 12), accentMat)
    shaft.rotation.x = Math.PI / 2
    shaft.position.set(0, 0, 0.36)
    const buttCap = new THREE.Mesh(new THREE.ConeGeometry(0.018, 0.07, 10), primaryMat)
    buttCap.rotation.x = -Math.PI / 2
    buttCap.position.set(0, 0, -0.62)
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.02, 0.08, 12), accentMat)
    collar.rotation.x = Math.PI / 2
    collar.position.set(0, 0, 1.31)
    const tasselRing = new THREE.Mesh(new THREE.TorusGeometry(0.028, 0.006, 8, 16), accentMat)
    tasselRing.position.set(0, 0, 1.29)

    // 柳叶枪尖
    const tipShape = new THREE.Shape()
    tipShape.moveTo(0, 0)
    tipShape.quadraticCurveTo(0.044, 0.08, 0, 0.32)
    tipShape.quadraticCurveTo(-0.044, 0.08, 0, 0)
    const tipGeo = new THREE.ExtrudeGeometry(tipShape, {
      depth: 0.01,
      bevelEnabled: true,
      bevelThickness: 0.004,
      bevelSize: 0.004,
      bevelSegments: 2,
    })
    tipGeo.translate(0, 0, -0.005)
    const tip = new THREE.Mesh(tipGeo, primaryMat)
    tip.rotation.x = Math.PI / 2
    tip.position.set(0, 0, 1.34)
    holder.add(shaft, buttCap, collar, tasselRing, tip)
  } else if (prop === 'dagger') {
    const holder = new THREE.Group()
    holder.position.set(0, -0.055, 0.012)
    holder.rotation.x = 58 * HAND_PROP_DEG2RAD
    group.add(holder)

    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.015, 0.13, 10), accentMat)
    grip.rotation.x = Math.PI / 2
    grip.position.set(0, 0, 0.0)
    const pommel = new THREE.Mesh(new THREE.SphereGeometry(0.019, 10, 8), accentMat)
    pommel.position.set(0, 0, -0.07)
    const guard = new THREE.Mesh(new THREE.BoxGeometry(0.095, 0.018, 0.022), accentMat)
    guard.position.set(0, 0, 0.07)

    const bladeShape = new THREE.Shape()
    bladeShape.moveTo(0, 0)
    bladeShape.lineTo(0.018, 0)
    bladeShape.quadraticCurveTo(0.016, 0.22, 0, 0.34)
    bladeShape.quadraticCurveTo(-0.016, 0.22, -0.018, 0)
    bladeShape.closePath()
    const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, {
      depth: 0.006,
      bevelEnabled: true,
      bevelThickness: 0.0025,
      bevelSize: 0.0025,
      bevelSegments: 1,
    })
    bladeGeo.translate(0, 0, -0.003)
    const blade = new THREE.Mesh(bladeGeo, primaryMat)
    blade.rotation.x = Math.PI / 2
    blade.position.set(0, 0, 0.08)
    holder.add(grip, pommel, guard, blade)
  } else if (prop === 'pistol') {
    const holder = new THREE.Group()
    holder.position.set(0, -0.055, 0.012)
    holder.rotation.x = 80 * HAND_PROP_DEG2RAD
    group.add(holder)

    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.11, 0.048), accentMat)
    grip.position.set(0, -0.035, 0.0)
    grip.rotation.x = 0.26
    const frame = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.026, 0.2), accentMat)
    frame.position.set(0, 0.014, 0.078)
    const slide = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.036, 0.22), primaryMat)
    slide.position.set(0, 0.036, 0.086)
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 0.035, 10), accentMat)
    barrel.rotation.x = Math.PI / 2
    barrel.position.set(0, 0.035, 0.203)
    const triggerGuard = new THREE.Mesh(new THREE.TorusGeometry(0.02, 0.004, 6, 12, Math.PI * 1.15), accentMat)
    triggerGuard.rotation.y = Math.PI / 2
    triggerGuard.rotation.z = Math.PI * 0.9
    triggerGuard.position.set(0, -0.006, 0.056)
    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.01, 0.012), accentMat)
    sight.position.set(0, 0.058, -0.006)
    holder.add(grip, frame, slide, barrel, triggerGuard, sight)
  } else if (prop === 'shield') {
    // 护臂格挡圆盾：立起面向前方格挡（而非水平托盘）
    const holder = new THREE.Group()
    holder.position.set(0, -0.03, 0.035)
    holder.rotation.x = 84 * HAND_PROP_DEG2RAD
    group.add(holder)

    const domePts = [
      new THREE.Vector2(0.0, 0.055),
      new THREE.Vector2(0.18, 0.032),
      new THREE.Vector2(0.285, -0.018),
      new THREE.Vector2(0.3, 0.0),
      new THREE.Vector2(0.26, 0.028),
      new THREE.Vector2(0.18, 0.06),
      new THREE.Vector2(0.08, 0.08),
      new THREE.Vector2(0.0, 0.085),
    ]
    const dome = new THREE.Mesh(new THREE.LatheGeometry(domePts, 24), primaryMat)
    dome.rotation.x = Math.PI / 2
    dome.position.set(0, 0, 0.04)
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.295, 0.016, 10, 28), accentMat)
    rim.position.set(0, 0, 0.038)
    const boss = new THREE.Mesh(new THREE.SphereGeometry(0.072, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), accentMat)
    boss.rotation.x = Math.PI / 2
    boss.position.set(0, 0, 0.115)
    holder.add(dome, rim, boss)
  } else if (prop === 'fan') {
    const holder = new THREE.Group()
    holder.position.set(0, -0.055, 0.015)
    holder.rotation.x = 40 * HAND_PROP_DEG2RAD
    group.add(holder)

    const pivot = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 0.026, 10), accentMat)
    pivot.position.set(0, 0.0, 0.0)
    holder.add(pivot)
    const ribCount = 7
    for (let i = 0; i < ribCount; i += 1) {
      const angle = -0.82 + (i / (ribCount - 1)) * 1.64
      const rib = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.005, 0.25), accentMat)
      rib.position.set(Math.sin(angle) * 0.125, 0.002 * (i % 2), 0.005 + Math.cos(angle) * 0.125)
      rib.rotation.y = angle
      holder.add(rib)
    }
    const fanLeafShape = new THREE.Shape()
    fanLeafShape.absarc(0, 0, 0.255, Math.PI / 2 - 0.85, Math.PI / 2 + 0.85, false)
    fanLeafShape.absarc(0, 0, 0.105, Math.PI / 2 + 0.85, Math.PI / 2 - 0.85, true)
    fanLeafShape.closePath()
    const leafGeo = new THREE.ExtrudeGeometry(fanLeafShape, { depth: 0.006, bevelEnabled: false })
    const leaf = new THREE.Mesh(leafGeo, primaryMat)
    leaf.rotation.x = Math.PI / 2
    leaf.position.set(0, 0.006, 0.005)
    holder.add(leaf)
  } else if (prop === 'cup') {
    // 旋转体雕塑陶瓷茶杯（按坐姿持杯前臂角直立校正）
    const holder = new THREE.Group()
    holder.position.set(0, -0.055, 0.03)
    holder.rotation.x = 96 * HAND_PROP_DEG2RAD
    group.add(holder)

    const cupPts = [
      new THREE.Vector2(0.0, 0.0),
      new THREE.Vector2(0.028, 0.0),
      new THREE.Vector2(0.032, 0.012),
      new THREE.Vector2(0.044, 0.055),
      new THREE.Vector2(0.048, 0.102),
      new THREE.Vector2(0.043, 0.104),
      new THREE.Vector2(0.037, 0.052),
      new THREE.Vector2(0.024, 0.016),
      new THREE.Vector2(0.0, 0.014),
    ]
    const cup = new THREE.Mesh(new THREE.LatheGeometry(cupPts, 18), primaryMat)
    cup.position.set(0, -0.035, 0)
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.022, 0.005, 8, 14, Math.PI * 1.25), accentMat)
    handle.rotation.y = Math.PI / 2
    handle.rotation.z = -Math.PI * 0.62
    handle.position.set(0, 0.02, 0.043)
    holder.add(cup, handle)
  }

  enableShadows(group)
  return group
}

function addBoxPart(
  parent: THREE.Object3D,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  edgeMat?: THREE.LineBasicMaterial,
): THREE.Mesh {
  const geo = new THREE.BoxGeometry(w, h, d)
  const mesh = new THREE.Mesh(geo, mat)
  mesh.position.set(x, y, z)
  mesh.castShadow = true
  mesh.receiveShadow = true
  if (edgeMat) {
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), edgeMat)
    edges.userData.stage3dPropEdge = true
    mesh.add(edges)
  }
  parent.add(mesh)
  return mesh
}

/** 精雕 9 种 3D-BOX 建筑与布景道具（全部严格底面 y=0 对齐、保留原有 1×1×1 本地包围盒比例，无需更改任何已有坐标）。 */
export function buildSculptedStageProp(
  kind: Stage3DPropKind,
  bodyMat: THREE.Material,
  trimMat: THREE.Material,
  edgeMat: THREE.LineBasicMaterial,
): THREE.Group {
  const root = new THREE.Group()

  switch (kind) {
    case 'floor': {
      // 带倒角围边的舞台地台
      addBoxPart(root, 1.0, 0.72, 1.0, 0, 0.36, 0, bodyMat, edgeMat)
      addBoxPart(root, 0.96, 0.28, 0.96, 0, 0.86, 0, trimMat, edgeMat)
      break
    }
    case 'wall': {
      // 建筑墙体（踢脚线 + 顶冠线脚 + 内凹墙板饰条）
      addBoxPart(root, 1.0, 0.08, 1.0, 0, 0.04, 0, trimMat, edgeMat)
      addBoxPart(root, 1.0, 0.84, 0.82, 0, 0.5, 0, bodyMat, edgeMat)
      addBoxPart(root, 1.0, 0.08, 1.0, 0, 0.96, 0, trimMat, edgeMat)
      // 墙面水平腰线
      addBoxPart(root, 0.99, 0.04, 0.92, 0, 0.34, 0, trimMat)
      break
    }
    case 'box': {
      // 带加强边框与内凹面板的影视置景箱/木箱
      addBoxPart(root, 0.92, 0.92, 0.92, 0, 0.5, 0, bodyMat)
      // 4 根立柱边条 + 上下围框
      for (const sx of [-0.46, 0.46]) {
        for (const sz of [-0.46, 0.46]) {
          addBoxPart(root, 0.08, 1.0, 0.08, sx, 0.5, sz, trimMat, edgeMat)
        }
      }
      for (const y of [0.04, 0.96]) {
        addBoxPart(root, 1.0, 0.08, 0.08, 0, y, 0.46, trimMat)
        addBoxPart(root, 1.0, 0.08, 0.08, 0, y, -0.46, trimMat)
        addBoxPart(root, 0.08, 0.08, 1.0, 0.46, y, 0, trimMat)
        addBoxPart(root, 0.08, 0.08, 1.0, -0.46, y, 0, trimMat)
      }
      break
    }
    case 'pillar': {
      // 古典建筑石柱（阶梯柱础 + 圆环柱基 + 凹槽柱身 + 柱头冠）
      addBoxPart(root, 1.0, 0.06, 1.0, 0, 0.03, 0, trimMat, edgeMat)
      addBoxPart(root, 0.86, 0.05, 0.86, 0, 0.085, 0, trimMat)
      const baseRing = new THREE.Mesh(new THREE.TorusGeometry(0.39, 0.038, 10, 24), trimMat)
      baseRing.rotation.x = Math.PI / 2
      baseRing.position.set(0, 0.135, 0)
      root.add(baseRing)

      // 略带收分的古典柱身（LatheGeometry + 12 道竖向棱槽肋条）
      const shaftPts = [
        new THREE.Vector2(0.39, 0.13),
        new THREE.Vector2(0.375, 0.22),
        new THREE.Vector2(0.355, 0.65),
        new THREE.Vector2(0.335, 0.85),
        new THREE.Vector2(0.38, 0.88),
      ]
      const shaft = new THREE.Mesh(new THREE.LatheGeometry(shaftPts, 24), bodyMat)
      root.add(shaft)
      for (let i = 0; i < 12; i += 1) {
        const a = (i / 12) * Math.PI * 2
        const rib = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.025, 0.7, 6), trimMat)
        rib.position.set(Math.cos(a) * 0.355, 0.5, Math.sin(a) * 0.355)
        root.add(rib)
      }

      const capRing = new THREE.Mesh(new THREE.TorusGeometry(0.37, 0.034, 10, 24), trimMat)
      capRing.rotation.x = Math.PI / 2
      capRing.position.set(0, 0.885, 0)
      root.add(capRing)
      addBoxPart(root, 0.92, 0.045, 0.92, 0, 0.925, 0, trimMat)
      addBoxPart(root, 1.0, 0.055, 1.0, 0, 0.972, 0, trimMat, edgeMat)
      break
    }
    case 'table': {
      // 精致木桌（双层倒角桌面 + 围框裙板 + 略微收细的桌腿 + 底部拉杆）
      addBoxPart(root, 1.0, 0.065, 1.0, 0, 0.968, 0, bodyMat, edgeMat)
      addBoxPart(root, 0.94, 0.045, 0.94, 0, 0.915, 0, trimMat)
      // 桌下裙框
      addBoxPart(root, 0.84, 0.08, 0.05, 0, 0.85, 0.4, trimMat)
      addBoxPart(root, 0.84, 0.08, 0.05, 0, 0.85, -0.4, trimMat)
      addBoxPart(root, 0.05, 0.08, 0.84, 0.4, 0.85, 0, trimMat)
      addBoxPart(root, 0.05, 0.08, 0.84, -0.4, 0.85, 0, trimMat)
      // 四根收细圆方过渡桌腿
      for (const sx of [-0.41, 0.41]) {
        for (const sz of [-0.41, 0.41]) {
          const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.044, 0.032, 0.89, 10), bodyMat)
          leg.position.set(sx, 0.445, sz)
          root.add(leg)
        }
      }
      // 底部横撑
      addBoxPart(root, 0.82, 0.035, 0.035, 0, 0.22, 0.41, trimMat)
      addBoxPart(root, 0.82, 0.035, 0.035, 0, 0.22, -0.41, trimMat)
      addBoxPart(root, 0.035, 0.035, 0.82, 0.41, 0.22, 0, trimMat)
      addBoxPart(root, 0.035, 0.035, 0.82, -0.41, 0.22, 0, trimMat)
      break
    }
    case 'chair': {
      // 精致靠背椅（圆角座垫 + 双侧立柱 + 三根镂空靠背板条 + 腿部横撑）
      addBoxPart(root, 0.92, 0.07, 0.9, 0, 0.485, 0.02, bodyMat, edgeMat)
      addBoxPart(root, 0.86, 0.05, 0.82, 0, 0.43, 0.02, trimMat)
      // 四根椅子腿（后腿向上延伸为靠背立柱）
      for (const sx of [-0.39, 0.39]) {
        const frontLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.03, 0.45, 10), bodyMat)
        frontLeg.position.set(sx, 0.225, 0.37)
        root.add(frontLeg)

        const backPost = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.032, 0.98, 10), bodyMat)
        backPost.position.set(sx, 0.49, -0.39)
        backPost.rotation.x = -0.05
        root.add(backPost)
      }
      // 靠背顶梁与竖向格栅
      addBoxPart(root, 0.88, 0.085, 0.07, 0, 0.955, -0.41, bodyMat, edgeMat)
      addBoxPart(root, 0.82, 0.055, 0.055, 0, 0.62, -0.39, trimMat)
      for (const sx of [-0.2, 0, 0.2]) {
        addBoxPart(root, 0.075, 0.34, 0.04, sx, 0.78, -0.4, trimMat)
      }
      // 腿部横撑
      addBoxPart(root, 0.76, 0.035, 0.035, 0, 0.18, 0.37, trimMat)
      addBoxPart(root, 0.76, 0.035, 0.035, 0, 0.18, -0.38, trimMat)
      addBoxPart(root, 0.035, 0.035, 0.74, 0.39, 0.18, 0, trimMat)
      addBoxPart(root, 0.035, 0.035, 0.74, -0.39, 0.18, 0, trimMat)
      break
    }
    case 'doorway': {
      // 建筑门廊（带底座门柱 + 内侧门套 + 阶梯顶楣檐口 + 门槛）
      const jambW = 0.13
      addBoxPart(root, 1.0, 0.03, 0.92, 0, 0.015, 0, trimMat)
      for (const sx of [-1, 1]) {
        const cx = sx * (0.5 - jambW / 2)
        addBoxPart(root, jambW + 0.04, 0.08, 1.0, cx, 0.04, 0, trimMat)
        addBoxPart(root, jambW, 0.82, 0.88, cx, 0.49, 0, bodyMat, edgeMat)
        addBoxPart(root, 0.035, 0.86, 0.96, cx - sx * (jambW / 2 + 0.01), 0.47, 0, trimMat)
      }
      addBoxPart(root, 1.0, 0.09, 0.92, 0, 0.905, 0, bodyMat, edgeMat)
      addBoxPart(root, 1.08, 0.055, 1.04, 0, 0.972, 0, trimMat, edgeMat)
      break
    }
    case 'window': {
      // 建筑窗框（突出窗台板 + 顶部窗楣 + 倒角中梃十字格）
      const frame = 0.09
      addBoxPart(root, 1.06, 0.065, 1.08, 0, 0.032, 0.02, trimMat, edgeMat)
      addBoxPart(root, 1.04, 0.065, 1.02, 0, 0.968, 0, trimMat, edgeMat)
      addBoxPart(root, frame, 0.88, 0.88, -0.5 + frame / 2, 0.5, 0, bodyMat, edgeMat)
      addBoxPart(root, frame, 0.88, 0.88, 0.5 - frame / 2, 0.5, 0, bodyMat, edgeMat)
      addBoxPart(root, 0.045, 0.88, 0.34, 0, 0.5, 0, trimMat)
      addBoxPart(root, 1.0 - frame * 2, 0.045, 0.34, 0, 0.5, 0, trimMat)
      addBoxPart(root, 1.0 - frame * 2, 0.032, 0.24, 0, 0.72, 0, trimMat)
      break
    }
    case 'stairs': {
      // 建筑阶梯（6 级踏步 + 挑出踏步沿口 + 两侧斜梁扶壁）
      const steps = 6
      const stepD = 1 / steps
      for (let i = 0; i < steps; i += 1) {
        const topY = (i + 1) / steps
        const z = -0.5 + stepD * (i + 0.5)
        addBoxPart(root, 0.92, topY - 0.025, stepD, 0, (topY - 0.025) / 2, z, bodyMat)
        // 踏步挑出防滑沿口
        addBoxPart(root, 0.94, 0.03, stepD + 0.024, 0, topY - 0.015, z - 0.012, trimMat, edgeMat)
      }
      // 两侧阶梯侧帮墙（护帮斜梁）
      for (const sx of [-0.475, 0.475]) {
        for (let i = 0; i < steps; i += 1) {
          const topY = (i + 1) / steps
          const z = -0.5 + stepD * (i + 0.5)
          addBoxPart(root, 0.05, Math.min(1, topY + 0.04), stepD, sx, Math.min(1, topY + 0.04) / 2, z, trimMat)
        }
      }
      break
    }
  }

  enableShadows(root)
  return root
}

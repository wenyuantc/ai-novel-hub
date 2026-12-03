/**
 * 3D 导演台双通道（Clay 素模图 / 线性视图空间 Depth 深度图）离屏 PNG 渲染器。
 * 仅在 stage3d 懒加载分包中运行：独立 WebGLRenderer 渲染并立刻在 finally 释放上下文，不污染实时编辑视口。
 */

import * as THREE from 'three'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import { createStage3DScene, disposeStage3DScene, syncStage3DScene } from './sceneBuilder'
import {
  aspectRatioToResolution,
  computeStage3DCameraFingerprint,
  computeViewSpaceDepthRange,
  focalMmToVerticalFov,
} from './schema'
import { computeStage3DSpatialSummary } from './spatialSummary'
import type { Stage3DChannel, Stage3DSettings, Stage3DSpatialSummary } from './types'

export interface Stage3DOffscreenRenderOutput {
  blob: Blob
  width: number
  height: number
  cameraId: string
  channel: Stage3DChannel
  fingerprint: string
  spatialSummary: Stage3DSpatialSummary
}

const DEPTH_VERTEX_SHADER = `
varying float vViewZ;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vViewZ = -mvPosition.z;
  gl_Position = projectionMatrix * mvPosition;
}
`

const DEPTH_FRAGMENT_SHADER = `
uniform float uNear;
uniform float uFar;
varying float vViewZ;
void main() {
  float norm = clamp(1.0 - (vViewZ - uNear) / max(0.001, uFar - uNear), 0.0, 1.0);
  gl_FragColor = vec4(norm, norm, norm, 1.0);
}
`

function collectSceneViewDepths(
  actorsGroup: THREE.Group,
  propsGroup: THREE.Group,
  camera: THREE.PerspectiveCamera,
): number[] {
  const depths: number[] = []
  const box = new THREE.Box3()
  const corner = new THREE.Vector3()
  const invView = camera.matrixWorldInverse

  const sampleRoot = (root: THREE.Object3D) => {
    root.updateWorldMatrix(true, true)
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh
      if (!mesh.isMesh || !mesh.visible || !mesh.geometry) return
      if (mesh.userData.stage3dEditorOnly || mesh.userData.stage3dFloor) return
      mesh.geometry.computeBoundingBox()
      if (!mesh.geometry.boundingBox) return
      box.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld)
      for (const x of [box.min.x, box.max.x]) {
        for (const y of [box.min.y, box.max.y]) {
          for (const z of [box.min.z, box.max.z]) {
            corner.set(x, y, z).applyMatrix4(invView)
            const viewDepth = -corner.z
            if (Number.isFinite(viewDepth) && viewDepth > 0.05) {
              depths.push(viewDepth)
            }
          }
        }
      }
    })
  }

  sampleRoot(actorsGroup)
  sampleRoot(propsGroup)
  return depths
}

function canvasToPngBlob(canvas: HTMLCanvasElement, signal?: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('离屏渲染已取消', 'AbortError'))
      return
    }
    const onAbort = () => reject(new DOMException('离屏渲染已取消', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    canvas.toBlob(
      (blob) => {
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted) {
          reject(new DOMException('离屏渲染已取消', 'AbortError'))
          return
        }
        if (!blob) {
          reject(new Error('浏览器无法导出 3D 离屏渲染 PNG'))
          return
        }
        resolve(blob)
      },
      'image/png',
    )
  })
}

export async function renderStage3DOffscreen(
  settings: Stage3DSettings,
  cameraId: string,
  channel: Stage3DChannel,
  palette: CanvasStage3DPalette,
  signal?: AbortSignal,
): Promise<Stage3DOffscreenRenderOutput> {
  if (signal?.aborted) {
    throw new DOMException('离屏渲染已取消', 'AbortError')
  }
  const camCfg = settings.cameras.find((c) => c.id === cameraId)
  if (!camCfg) {
    throw new Error('所选虚拟机位不存在')
  }
  const fingerprint = computeStage3DCameraFingerprint(settings, cameraId, channel)
  if (!fingerprint) {
    throw new Error('无法计算 3D 场景机位指纹')
  }

  const { width, height, ratio } = aspectRatioToResolution(camCfg.aspect_ratio)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height

  let renderer: THREE.WebGLRenderer | null = null
  const handle = createStage3DScene(palette)
  let depthMat: THREE.ShaderMaterial | null = null

  try {
    syncStage3DScene(handle, settings, null, palette)

    // 隐藏所有编辑辅助元素（网格、机位视锥、选中光环）
    handle.scene.traverse((obj) => {
      if (obj.userData.stage3dEditorOnly) {
        obj.visible = false
      }
    })

    const camera = new THREE.PerspectiveCamera(focalMmToVerticalFov(camCfg.focal_mm), ratio, 0.08, 180)
    camera.position.set(camCfg.position[0], camCfg.position[1], camCfg.position[2])
    camera.lookAt(camCfg.target[0], camCfg.target[1], camCfg.target[2])
    camera.updateMatrixWorld(true)

    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'default',
    })
    renderer.setPixelRatio(1)
    renderer.setSize(width, height, false)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.shadowMap.enabled = channel === 'clay'
    renderer.shadowMap.type = THREE.PCFSoftShadowMap

    const prevOverride = handle.scene.overrideMaterial
    const prevBg = handle.scene.background
    const prevTone = renderer.toneMapping
    const hiddenEdges: THREE.Object3D[] = []

    try {
      if (channel === 'depth') {
        handle.scene.traverse((obj) => {
          if (obj.userData.stage3dPropEdge && obj.visible) {
            obj.visible = false
            hiddenEdges.push(obj)
          }
        })
        const depths = collectSceneViewDepths(handle.actorsGroup, handle.propsGroup, camera)
        const range = computeViewSpaceDepthRange(depths)
        depthMat = new THREE.ShaderMaterial({
          vertexShader: DEPTH_VERTEX_SHADER,
          fragmentShader: DEPTH_FRAGMENT_SHADER,
          uniforms: {
            uNear: { value: range.near },
            uFar: { value: range.far },
          },
          depthWrite: true,
          depthTest: true,
        })
        renderer.toneMapping = THREE.NoToneMapping
        handle.scene.background = new THREE.Color(palette.depthRenderBg)
        handle.scene.overrideMaterial = depthMat
      } else {
        renderer.toneMapping = THREE.ACESFilmicToneMapping
        renderer.toneMappingExposure = 1.06
        handle.scene.background = new THREE.Color(palette.clayRenderBg)
      }

      renderer.render(handle.scene, camera)
    } finally {
      handle.scene.overrideMaterial = prevOverride
      handle.scene.background = prevBg
      renderer.toneMapping = prevTone
      for (const edgeObj of hiddenEdges) edgeObj.visible = true
    }

    const blob = await canvasToPngBlob(canvas, signal)
    const spatialSummary = computeStage3DSpatialSummary(settings, cameraId)

    return {
      blob,
      width,
      height,
      cameraId,
      channel,
      fingerprint,
      spatialSummary,
    }
  } finally {
    if (depthMat) depthMat.dispose()
    disposeStage3DScene(handle)
    if (renderer) {
      renderer.dispose()
      try {
        renderer.forceContextLoss()
      } catch {
        // 某些无头/老旧 WebGL 实现不支持 forceContextLoss，安全忽略
      }
    }
  }
}

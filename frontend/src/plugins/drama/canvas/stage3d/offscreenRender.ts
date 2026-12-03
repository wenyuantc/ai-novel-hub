/**
 * 3D 导演台双通道（Clay 素模图 / 线性视图空间 Depth 深度图）离屏 PNG 与 S3DF 动画序列渲染器。
 * 仅在 stage3d 懒加载分包中运行：独立 WebGLRenderer 渲染并立刻在 finally 释放上下文，不污染实时编辑视口。
 */

import * as THREE from 'three'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import {
  computeStage3DAnimationFingerprint,
  computeStage3DFrameFingerprint,
  evaluateStage3DAtTime,
  packS3dfFrameBundle,
  sampleFrameTimestamps,
} from './animation'
import {
  applyStage3DEvaluatedPose,
  createStage3DScene,
  disposeStage3DScene,
  syncStage3DScene,
} from './sceneBuilder'
import {
  aspectRatioToResolution,
  computeStage3DCameraFingerprint,
  computeViewSpaceDepthRange,
  focalMmToVerticalFov,
} from './schema'
import { computeStage3DSpatialSummary } from './spatialSummary'
import type { Stage3DAspectRatio, Stage3DChannel, Stage3DSettings, Stage3DSpatialSummary } from './types'

export type Stage3DVideoResolutionPreset = '720p' | '1080p'

export interface Stage3DOffscreenRenderOptions {
  signal?: AbortSignal
  timeMs?: number | null
}

export interface Stage3DOffscreenRenderOutput {
  blob: Blob
  width: number
  height: number
  cameraId: string
  channel: Stage3DChannel
  timeMs: number | null
  fingerprint: string
  spatialSummary: Stage3DSpatialSummary
}

export interface Stage3DAnimationRenderOptions {
  signal?: AbortSignal
  onProgress?: (current: number, total: number, phase: 'depth_scan' | 'render' | 'pack') => void
}

export interface Stage3DAnimationRenderOutput {
  bundle: Blob
  width: number
  height: number
  frameCount: number
  durationMs: number
  fps: 15 | 24
  cameraId: string
  channel: Stage3DChannel
  animationFingerprint: string
  spatialSummary: Stage3DSpatialSummary
}

const MAX_S3DF_CLIENT_BUNDLE_BYTES = 48 * 1024 * 1024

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

export function aspectRatioToVideoResolution(
  aspectRatio: Stage3DAspectRatio,
  preset: Stage3DVideoResolutionPreset,
): { width: number; height: number; ratio: number } {
  if (preset === '1080p') {
    if (aspectRatio === '9:16') return { width: 1080, height: 1920, ratio: 9 / 16 }
    if (aspectRatio === '1:1') return { width: 1080, height: 1080, ratio: 1 }
    return { width: 1920, height: 1080, ratio: 16 / 9 }
  }
  if (aspectRatio === '9:16') return { width: 720, height: 1280, ratio: 9 / 16 }
  if (aspectRatio === '1:1') return { width: 720, height: 720, ratio: 1 }
  return { width: 1280, height: 720, ratio: 16 / 9 }
}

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

function canvasToEncodedBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/png' | 'image/jpeg',
  quality?: number,
  signal?: AbortSignal,
): Promise<Blob> {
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
          reject(new Error('浏览器无法导出 3D 离屏渲染图像'))
          return
        }
        resolve(blob)
      },
      mimeType,
      quality,
    )
  })
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })
}

function syncPerspectiveCamera(
  camera: THREE.PerspectiveCamera,
  camCfg: { position: [number, number, number]; target: [number, number, number]; focal_mm: number },
): void {
  const nextFov = focalMmToVerticalFov(camCfg.focal_mm)
  if (Math.abs(camera.fov - nextFov) > 1e-4) {
    camera.fov = nextFov
    camera.updateProjectionMatrix()
  }
  camera.position.set(camCfg.position[0], camCfg.position[1], camCfg.position[2])
  camera.lookAt(camCfg.target[0], camCfg.target[1], camCfg.target[2])
  camera.updateMatrixWorld(true)
}

export async function renderStage3DOffscreen(
  settings: Stage3DSettings,
  cameraId: string,
  channel: Stage3DChannel,
  palette: CanvasStage3DPalette,
  signalOrOptions?: AbortSignal | Stage3DOffscreenRenderOptions,
): Promise<Stage3DOffscreenRenderOutput> {
  const opts: Stage3DOffscreenRenderOptions =
    signalOrOptions && 'aborted' in signalOrOptions
      ? { signal: signalOrOptions }
      : (signalOrOptions ?? {})
  const { signal } = opts
  const timeMs = opts.timeMs != null ? Math.round(opts.timeMs) : null

  if (signal?.aborted) {
    throw new DOMException('离屏渲染已取消', 'AbortError')
  }
  const evaluated = timeMs != null ? evaluateStage3DAtTime(settings, timeMs) : settings
  const camCfg = evaluated.cameras.find((c) => c.id === cameraId)
  if (!camCfg) {
    throw new Error('所选虚拟机位不存在')
  }
  const fingerprint =
    timeMs != null
      ? computeStage3DFrameFingerprint(settings, cameraId, channel, timeMs)
      : computeStage3DCameraFingerprint(settings, cameraId, channel)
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
    syncStage3DScene(handle, evaluated, null, palette)

    // 隐藏所有编辑辅助元素（网格、机位视锥、选中光环）
    handle.scene.traverse((obj) => {
      if (obj.userData.stage3dEditorOnly) {
        obj.visible = false
      }
    })

    const camera = new THREE.PerspectiveCamera(focalMmToVerticalFov(camCfg.focal_mm), ratio, 0.08, 180)
    syncPerspectiveCamera(camera, camCfg)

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

    const blob = await canvasToEncodedBlob(canvas, 'image/png', undefined, signal)
    const spatialSummary = computeStage3DSpatialSummary(evaluated, cameraId)

    return {
      blob,
      width,
      height,
      cameraId,
      channel,
      timeMs,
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

/**
 * 确定性逐帧离屏动画序列渲染（单 WebGLRenderer，全帧保守 Depth 范围预扫，打包为 S3DF 二进制帧包）。
 */
export async function renderStage3DAnimationFrames(
  settings: Stage3DSettings,
  cameraId: string,
  channel: Stage3DChannel,
  resolutionPreset: Stage3DVideoResolutionPreset,
  palette: CanvasStage3DPalette,
  options: Stage3DAnimationRenderOptions = {},
): Promise<Stage3DAnimationRenderOutput> {
  const { signal, onProgress } = options
  if (signal?.aborted) {
    throw new DOMException('3D 动画渲染已取消', 'AbortError')
  }
  const anim = settings.animation
  if (!anim) {
    throw new Error('当前舞台尚未配置关键帧动画轨道')
  }
  const baseCam = settings.cameras.find((c) => c.id === cameraId)
  if (!baseCam) {
    throw new Error('所选虚拟机位不存在')
  }
  const animationFingerprint = computeStage3DAnimationFingerprint(settings, cameraId, channel)
  if (!animationFingerprint) {
    throw new Error('无法计算 3D 动画指纹')
  }

  const timestamps = sampleFrameTimestamps(anim.duration_ms, anim.fps)
  const frameCount = timestamps.length
  const { width, height, ratio } = aspectRatioToVideoResolution(baseCam.aspect_ratio, resolutionPreset)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height

  let renderer: THREE.WebGLRenderer | null = null
  const handle = createStage3DScene(palette)
  let depthMat: THREE.ShaderMaterial | null = null

  try {
    const firstEval = evaluateStage3DAtTime(settings, timestamps[0])
    const firstCam = firstEval.cameras.find((c) => c.id === cameraId) ?? baseCam
    syncStage3DScene(handle, firstEval, null, palette)

    handle.scene.traverse((obj) => {
      if (obj.userData.stage3dEditorOnly) {
        obj.visible = false
      }
    })

    const camera = new THREE.PerspectiveCamera(focalMmToVerticalFov(firstCam.focal_mm), ratio, 0.08, 180)
    syncPerspectiveCamera(camera, firstCam)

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

    const frames: Uint8Array[] = []
    let totalFrameBytes = 0
    const jpegQuality = channel === 'depth' ? 0.9 : 0.86

    try {
      if (channel === 'depth') {
        handle.scene.traverse((obj) => {
          if (obj.userData.stage3dPropEdge && obj.visible) {
            obj.visible = false
            hiddenEdges.push(obj)
          }
        })
        // 第一遍：全帧保守视图深度预扫，求出全局稳定 [uNear, uFar]，避免突冲向镜头时亮度闪烁或裁成纯白
        let globalMin = Number.POSITIVE_INFINITY
        let globalMax = Number.NEGATIVE_INFINITY
        for (let i = 0; i < frameCount; i += 1) {
          if (signal?.aborted) throw new DOMException('3D 动画渲染已取消', 'AbortError')
          const ev = evaluateStage3DAtTime(settings, timestamps[i])
          const evCam = ev.cameras.find((c) => c.id === cameraId) ?? baseCam
          applyStage3DEvaluatedPose(handle, ev, null)
          syncPerspectiveCamera(camera, evCam)
          const frameDepths = collectSceneViewDepths(handle.actorsGroup, handle.propsGroup, camera)
          for (const d of frameDepths) {
            if (d < globalMin) globalMin = d
            if (d > globalMax) globalMax = d
          }
          if (i % 16 === 0) {
            onProgress?.(i + 1, frameCount, 'depth_scan')
            await yieldToMainThread()
          }
        }
        const range = computeViewSpaceDepthRange(
          Number.isFinite(globalMin) && Number.isFinite(globalMax) ? [globalMin, globalMax] : [],
        )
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

      // 第二遍：确定性逐帧抓取并编码为统一 JPEG 字节流
      for (let i = 0; i < frameCount; i += 1) {
        if (signal?.aborted) throw new DOMException('3D 动画渲染已取消', 'AbortError')
        const ev = evaluateStage3DAtTime(settings, timestamps[i])
        const evCam = ev.cameras.find((c) => c.id === cameraId) ?? baseCam
        applyStage3DEvaluatedPose(handle, ev, null)
        syncPerspectiveCamera(camera, evCam)
        renderer.render(handle.scene, camera)

        const blob = await canvasToEncodedBlob(canvas, 'image/jpeg', jpegQuality, signal)
        const bytes = new Uint8Array(await blob.arrayBuffer())
        totalFrameBytes += bytes.byteLength + 4
        if (totalFrameBytes > MAX_S3DF_CLIENT_BUNDLE_BYTES) {
          throw new Error('导出的帧包接近 50MB 上限，请尝试切换为 720p 或 15fps 后重试')
        }
        frames.push(bytes)
        onProgress?.(i + 1, frameCount, 'render')

        if (i % 4 === 3) {
          await yieldToMainThread()
        }
      }
    } finally {
      handle.scene.overrideMaterial = prevOverride
      handle.scene.background = prevBg
      renderer.toneMapping = prevTone
      for (const edgeObj of hiddenEdges) edgeObj.visible = true
    }

    onProgress?.(frameCount, frameCount, 'pack')
    const bundleBytes = packS3dfFrameBundle(frames, width, height)
    const bundle = new Blob([bundleBytes.slice().buffer], { type: 'application/octet-stream' })
    const midTime = timestamps[Math.floor(timestamps.length / 2)] ?? 0
    const midEval = evaluateStage3DAtTime(settings, midTime)
    const spatialSummary = computeStage3DSpatialSummary(midEval, cameraId)

    return {
      bundle,
      width,
      height,
      frameCount,
      durationMs: anim.duration_ms,
      fps: anim.fps,
      cameraId,
      channel,
      animationFingerprint,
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

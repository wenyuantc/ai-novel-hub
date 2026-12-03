/**
 * 3D 导演台实时 WebGL 交互视口（仅限懒加载的 CanvasStage3DModal 引入）。
 * - React 18 StrictMode 安全：单 effect 完整管理 renderer / OrbitControls / TransformControls / ResizeObserver / RAF 与幂等销毁；
 * - 结构重建与动画播放严格解耦：仅在 sceneStructureKey / palette 变更时重建网格，播放与拖拽时间轴时在 RAF 同帧原地更新骨骼/机位（零几何体分配）；
 * - 播放态自动 detach TransformControls 防止 Gizmo 竞态，暂停后立即重挂；
 * - 零硬编码颜色，所有视觉色值均来自 CanvasStage3DPalette。
 */

import { ReloadOutlined } from '@ant-design/icons'
import { Alert, Button } from 'antd'
import { type MutableRefObject, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import { evaluateStage3DAtTime } from './animation'
import {
  applyStage3DEvaluatedPose,
  applyStage3DTheme,
  computeSceneStructureKey,
  createStage3DScene,
  disposeStage3DScene,
  syncStage3DScene,
  updateSkeletonOverlay,
  type Stage3DPickTarget,
  type Stage3DSceneHandle,
} from './sceneBuilder'
import { aspectRatioToResolution, focalMmToVerticalFov, round3 } from './schema'
import type {
  Stage3DGizmoMode,
  Stage3DSelection,
  Stage3DSettings,
  Stage3DViewMode,
  Vec3,
} from './types'

const DEG2RAD = Math.PI / 180
const RAD2DEG = 180 / Math.PI

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo))
}

export interface Stage3DViewportProps {
  settings: Stage3DSettings
  selection: Stage3DSelection
  viewMode: Stage3DViewMode
  gizmoMode: Stage3DGizmoMode
  showSkeleton?: boolean
  readOnly: boolean
  palette: CanvasStage3DPalette
  isPlaying: boolean
  loopPlayback: boolean
  playheadMs: number
  playheadRef: MutableRefObject<number>
  onPlayheadUiSync?: (timeMs: number) => void
  onPlaybackEnded?: () => void
  onSelect: (sel: Stage3DSelection) => void
  onCommitTransform: (
    target: Exclude<Stage3DSelection, null>,
    patch: { position?: Vec3; rotation?: Vec3; rotationY?: number; scale?: Vec3 },
  ) => void
  onCommitCameraOrbit: (cameraId: string, position: Vec3, target: Vec3) => void
}

export default function Stage3DViewport({
  settings,
  selection,
  viewMode,
  gizmoMode,
  showSkeleton = true,
  readOnly,
  palette,
  isPlaying,
  loopPlayback,
  playheadMs,
  playheadRef,
  onPlayheadUiSync,
  onPlaybackEnded,
  onSelect,
  onCommitTransform,
  onCommitCameraOrbit,
}: Stage3DViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 640, height: 420 })
  const [webglError, setWebglError] = useState<string | null>(null)
  const [contextLost, setContextLost] = useState(false)
  const [mountNonce, setMountNonce] = useState(0)

  const sceneStructureKey = useMemo(() => computeSceneStructureKey(settings), [settings])

  const evaluatedSettings = useMemo(
    () => (settings.animation ? evaluateStage3DAtTime(settings, playheadMs) : settings),
    [settings, playheadMs],
  )

  const activeCamera = useMemo(
    () => evaluatedSettings.cameras.find((c) => c.id === evaluatedSettings.active_camera_id)
      ?? evaluatedSettings.cameras[0]
      ?? null,
    [evaluatedSettings.cameras, evaluatedSettings.active_camera_id],
  )

  // 计算机位取景框在视口内的居中裁切矩形（16:9 / 9:16 / 1:1）
  const cropRect = useMemo(() => {
    if (viewMode !== 'camera' || !activeCamera) return null
    const { ratio } = aspectRatioToResolution(activeCamera.aspect_ratio)
    const pad = 28
    const availW = Math.max(120, viewportSize.width - pad * 2)
    const availH = Math.max(120, viewportSize.height - pad * 2)
    let frameW = availW
    let frameH = frameW / ratio
    if (frameH > availH) {
      frameH = availH
      frameW = frameH * ratio
    }
    return {
      width: Math.round(frameW),
      height: Math.round(frameH),
      left: Math.round((viewportSize.width - frameW) / 2),
      top: Math.round((viewportSize.height - frameH) / 2),
    }
  }, [viewMode, activeCamera, viewportSize.width, viewportSize.height])

  // 将最新 React props 注入 ref，避免事件回调与 RAF 闭包陈旧且避免重建 WebGLRenderer
  const latestRef = useRef({
    settings,
    evaluatedSettings,
    selection,
    viewMode,
    gizmoMode,
    showSkeleton,
    readOnly,
    palette,
    isPlaying,
    loopPlayback,
    playheadRef,
    cropRect,
    viewportHeight: viewportSize.height,
    onPlayheadUiSync,
    onPlaybackEnded,
    onSelect,
    onCommitTransform,
    onCommitCameraOrbit,
  })

  useEffect(() => {
    latestRef.current = {
      settings,
      evaluatedSettings,
      selection,
      viewMode,
      gizmoMode,
      showSkeleton,
      readOnly,
      palette,
      isPlaying,
      loopPlayback,
      playheadRef,
      cropRect,
      viewportHeight: viewportSize.height,
      onPlayheadUiSync,
      onPlaybackEnded,
      onSelect,
      onCommitTransform,
      onCommitCameraOrbit,
    }
  })

  const runtimeRef = useRef<{
    renderer: THREE.WebGLRenderer
    camera: THREE.PerspectiveCamera
    orbit: OrbitControls
    transform: TransformControls
    handle: Stage3DSceneHandle
    draggingGizmo: boolean
    draggingOrbit: boolean
  } | null>(null)

  // 单一 effect 完整管理 WebGL 生命周期（StrictMode 幂等挂载/卸载）
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    let disposed = false
    let rafId = 0
    let lastRafTs = 0
    let lastUiSyncTs = 0
    let renderer: THREE.WebGLRenderer | null = null
    let orbit: OrbitControls | null = null
    let transform: TransformControls | null = null
    let handle: Stage3DSceneHandle | null = null
    let ro: ResizeObserver | null = null

    const {
      palette: initPalette,
      evaluatedSettings: initEval,
      selection: initSelection,
      viewMode: initViewMode,
      showSkeleton: initShowSkeleton,
    } = latestRef.current

    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'default',
      })
    } catch {
      queueMicrotask(() => {
        if (!disposed) {
          setWebglError('当前浏览器环境无法初始化 WebGL 渲染上下文，请检查硬件加速设置。')
        }
      })
      return
    }

    const initW = Math.max(240, container.clientWidth || 640)
    const initH = Math.max(200, container.clientHeight || 420)
    queueMicrotask(() => {
      if (!disposed) {
        setWebglError(null)
        setContextLost(false)
        setViewportSize({ width: initW, height: initH })
      }
    })

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(initW, initH)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.06
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap

    const dom = renderer.domElement
    dom.className = 'drama-stage3d-canvas'
    container.appendChild(dom)

    handle = createStage3DScene(initPalette)
    const camera = new THREE.PerspectiveCamera(42, initW / initH, 0.08, 220)
    camera.position.set(4.2, 3.2, 5.6)
    camera.lookAt(0, 1.1, 0)

    orbit = new OrbitControls(camera, dom)
    orbit.enableDamping = true
    orbit.dampingFactor = 0.08
    orbit.target.set(0, 1.1, 0)
    orbit.maxDistance = 45
    orbit.minDistance = 0.4
    orbit.update()

    transform = new TransformControls(camera, dom)
    transform.setColors(initPalette.gizmoX, initPalette.gizmoY, initPalette.gizmoZ, initPalette.gizmoActive)
    transform.setSize(0.85)
    const gizmoHelper = transform.getHelper()
    gizmoHelper.userData.stage3dEditorOnly = true
    handle.scene.add(gizmoHelper)

    const rt = {
      renderer,
      camera,
      orbit,
      transform,
      handle,
      draggingGizmo: false,
      draggingOrbit: false,
    }
    runtimeRef.current = rt

    syncStage3DScene(handle, initEval, initSelection, initPalette, initViewMode === 'free' && initShowSkeleton)

    const onDraggingChanged = (event: { value: unknown }) => {
      const dragging = Boolean(event.value)
      rt.draggingGizmo = dragging
      if (orbit) orbit.enabled = !dragging
      if (!dragging) {
        const cur = latestRef.current
        const sel = cur.selection
        const obj = transform?.object
        if (!sel || !obj || cur.readOnly || cur.isPlaying) return
        if (sel.kind === 'actor') {
          const nextPos: Vec3 = [
            round3(clamp(obj.position.x, -50, 50)),
            round3(clamp(obj.position.y, -5, 20)),
            round3(clamp(obj.position.z, -50, 50)),
          ]
          const nextRotY = round3(clamp(obj.rotation.y * RAD2DEG, -360, 360))
          cur.onCommitTransform(sel, { position: nextPos, rotationY: nextRotY })
        } else if (sel.kind === 'prop') {
          const nextPos: Vec3 = [
            round3(clamp(obj.position.x, -50, 50)),
            round3(clamp(obj.position.y, -50, 50)),
            round3(clamp(obj.position.z, -50, 50)),
          ]
          const nextRot: Vec3 = [
            round3(clamp(obj.rotation.x * RAD2DEG, -360, 360)),
            round3(clamp(obj.rotation.y * RAD2DEG, -360, 360)),
            round3(clamp(obj.rotation.z * RAD2DEG, -360, 360)),
          ]
          const nextScale: Vec3 = [
            round3(clamp(obj.scale.x, 0.1, 30)),
            round3(clamp(obj.scale.y, 0.1, 30)),
            round3(clamp(obj.scale.z, 0.1, 30)),
          ]
          cur.onCommitTransform(sel, { position: nextPos, rotation: nextRot, scale: nextScale })
        } else if (sel.kind === 'camera') {
          const camCfg = cur.evaluatedSettings.cameras.find((c) => c.id === sel.id)
          if (!camCfg) return
          const nextPos: Vec3 = [
            round3(clamp(obj.position.x, -80, 80)),
            round3(clamp(obj.position.y, -80, 80)),
            round3(clamp(obj.position.z, -80, 80)),
          ]
          const dist = Math.hypot(
            nextPos[0] - camCfg.target[0],
            nextPos[1] - camCfg.target[1],
            nextPos[2] - camCfg.target[2],
          )
          if (dist >= 0.15) {
            cur.onCommitTransform(sel, { position: nextPos })
          }
        }
      }
    }
    transform.addEventListener('dragging-changed', onDraggingChanged)

    const onOrbitStart = () => {
      rt.draggingOrbit = true
    }
    const onOrbitEnd = () => {
      rt.draggingOrbit = false
      const cur = latestRef.current
      if (cur.viewMode === 'camera' && !cur.readOnly && !cur.isPlaying) {
        const activeId = cur.settings.active_camera_id ?? cur.settings.cameras[0]?.id
        if (!activeId || !orbit) return
        const pos: Vec3 = [
          round3(clamp(camera.position.x, -80, 80)),
          round3(clamp(camera.position.y, -80, 80)),
          round3(clamp(camera.position.z, -80, 80)),
        ]
        const tgt: Vec3 = [
          round3(clamp(orbit.target.x, -80, 80)),
          round3(clamp(orbit.target.y, -80, 80)),
          round3(clamp(orbit.target.z, -80, 80)),
        ]
        const dist = Math.hypot(pos[0] - tgt[0], pos[1] - tgt[1], pos[2] - tgt[2])
        if (dist >= 0.15) {
          cur.onCommitCameraOrbit(activeId, pos, tgt)
        }
      }
    }
    orbit.addEventListener('start', onOrbitStart)
    orbit.addEventListener('end', onOrbitEnd)

    // 射线拾取（区分点击与拖拽）
    const raycaster = new THREE.Raycaster()
    const ndc = new THREE.Vector2()
    let downX = 0
    let downY = 0
    let pointerDownActive = false

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      downX = e.clientX
      downY = e.clientY
      pointerDownActive = true
    }

    const onPointerUp = (e: PointerEvent) => {
      if (!pointerDownActive || e.button !== 0) return
      pointerDownActive = false
      if (rt.draggingGizmo) return
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return
      const rect = dom.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1
      ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1
      raycaster.setFromCamera(ndc, camera)
      const pickables: THREE.Object3D[] = [handle!.actorsGroup, handle!.propsGroup]
      if (latestRef.current.viewMode === 'free') {
        pickables.push(handle!.camerasGroup)
      }
      const hits = raycaster.intersectObjects(pickables, true)
      const hitTarget = hits
        .map((h) => h.object.userData.pickTarget as Stage3DPickTarget | undefined)
        .find((t): t is Stage3DPickTarget => Boolean(t))
      latestRef.current.onSelect(hitTarget ?? null)
    }

    dom.addEventListener('pointerdown', onPointerDown)
    dom.addEventListener('pointerup', onPointerUp)

    const onContextLost = (e: Event) => {
      e.preventDefault()
      setContextLost(true)
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }
    const onContextRestored = () => {
      if (disposed) return
      setContextLost(false)
      const cur = latestRef.current
      if (handle) {
        applyStage3DTheme(handle, cur.palette)
        syncStage3DScene(
          handle,
          cur.evaluatedSettings,
          cur.selection,
          cur.palette,
          cur.viewMode === 'free' && cur.showSkeleton,
        )
      }
      lastRafTs = 0
      if (!rafId) rafId = requestAnimationFrame(renderLoop)
    }
    dom.addEventListener('webglcontextlost', onContextLost, false)
    dom.addEventListener('webglcontextrestored', onContextRestored, false)

    ro = new ResizeObserver((entries) => {
      if (disposed || !renderer) return
      for (const entry of entries) {
        const w = Math.max(200, Math.round(entry.contentRect.width))
        const h = Math.max(180, Math.round(entry.contentRect.height))
        renderer.setSize(w, h)
        camera.aspect = w / h
        camera.updateProjectionMatrix()
        setViewportSize({ width: w, height: h })
      }
    })
    ro.observe(container)

    const renderLoop = (now: number) => {
      if (disposed || !renderer || !handle || !orbit) return
      const cur = latestRef.current

      if (cur.isPlaying && cur.settings.animation) {
        const anim = cur.settings.animation
        const dtMs = lastRafTs > 0 ? Math.min(100, Math.max(0, now - lastRafTs)) : 0
        lastRafTs = now
        let nextMs = cur.playheadRef.current + dtMs
        let ended = false
        if (nextMs >= anim.duration_ms) {
          if (cur.loopPlayback) {
            nextMs = anim.duration_ms > 0 ? nextMs % anim.duration_ms : 0
          } else {
            nextMs = anim.duration_ms
            ended = true
          }
        }
        cur.playheadRef.current = nextMs

        // 零几何体分配：直接在 RAF 同帧更新骨骼与机位视锥矩阵
        const evaluated = evaluateStage3DAtTime(cur.settings, nextMs)
        applyStage3DEvaluatedPose(
          handle,
          evaluated,
          cur.selection,
          cur.viewMode === 'free' && cur.showSkeleton,
        )

        if (cur.viewMode === 'camera' && !rt.draggingOrbit) {
          const evCam =
            evaluated.cameras.find((c) => c.id === evaluated.active_camera_id) ?? evaluated.cameras[0]
          if (evCam) {
            const baseFov = focalMmToVerticalFov(evCam.focal_mm)
            const cropScale =
              cur.cropRect && cur.cropRect.height > 0 ? cur.viewportHeight / cur.cropRect.height : 1
            const adjustedFov =
              2 * Math.atan(Math.tan((baseFov * DEG2RAD) / 2) * cropScale) * RAD2DEG
            camera.fov = clamp(adjustedFov, 6, 130)
            camera.position.set(evCam.position[0], evCam.position[1], evCam.position[2])
            orbit.target.set(evCam.target[0], evCam.target[1], evCam.target[2])
            camera.updateProjectionMatrix()
          }
        }

        if (ended) {
          lastUiSyncTs = now
          cur.onPlayheadUiSync?.(Math.round(nextMs))
          cur.onPlaybackEnded?.()
        } else if (now - lastUiSyncTs >= 45) {
          lastUiSyncTs = now
          cur.onPlayheadUiSync?.(Math.round(nextMs))
        }
      } else {
        lastRafTs = 0
        if (rt.draggingGizmo) {
          updateSkeletonOverlay(handle, cur.selection, cur.viewMode === 'free' && cur.showSkeleton)
        }
      }

      orbit.update()
      renderer.render(handle.scene, camera)
      rafId = requestAnimationFrame(renderLoop)
    }
    rafId = requestAnimationFrame(renderLoop)

    return () => {
      disposed = true
      runtimeRef.current = null
      if (rafId) cancelAnimationFrame(rafId)
      ro?.disconnect()
      dom.removeEventListener('pointerdown', onPointerDown)
      dom.removeEventListener('pointerup', onPointerUp)
      dom.removeEventListener('webglcontextlost', onContextLost)
      dom.removeEventListener('webglcontextrestored', onContextRestored)
      transform?.removeEventListener('dragging-changed', onDraggingChanged)
      orbit?.removeEventListener('start', onOrbitStart)
      orbit?.removeEventListener('end', onOrbitEnd)
      transform?.detach()
      transform?.dispose()
      orbit?.dispose()
      if (handle) disposeStage3DScene(handle)
      if (renderer) {
        renderer.dispose()
        try {
          renderer.forceContextLoss()
        } catch {
          // 忽略不支持强制释放上下文的环境
        }
      }
      if (dom.parentNode === container) {
        container.removeChild(dom)
      }
    }
  }, [mountNonce])

  // 热更新主题（不重建 WebGLRenderer）
  useEffect(() => {
    const rt = runtimeRef.current
    if (!rt) return
    applyStage3DTheme(rt.handle, palette)
    rt.transform.setColors(palette.gizmoX, palette.gizmoY, palette.gizmoZ, palette.gizmoActive)
  }, [palette])

  // 仅当结构性成员或色板变化时重建网格（增删角色/道具/机位、换色、换手持物、换道具类型/画幅）
  useEffect(() => {
    const rt = runtimeRef.current
    if (!rt) return
    const cur = latestRef.current
    rt.transform.detach()
    syncStage3DScene(
      rt.handle,
      cur.evaluatedSettings,
      cur.selection,
      palette,
      cur.viewMode === 'free' && cur.showSkeleton,
    )
  }, [sceneStructureKey, palette])

  // 姿态/时间轴采样、选区与 TransformControls 绑定（零网格重建，播放态自动解绑 Gizmo）
  useEffect(() => {
    const rt = runtimeRef.current
    if (!rt) return
    rt.handle.camerasGroup.visible = viewMode === 'free'
    const skeletonVisible = viewMode === 'free' && showSkeleton

    if (isPlaying) {
      rt.transform.detach()
      updateSkeletonOverlay(rt.handle, selection, skeletonVisible)
      return
    }

    if (!rt.draggingGizmo) {
      applyStage3DEvaluatedPose(rt.handle, evaluatedSettings, selection, skeletonVisible)
    } else {
      updateSkeletonOverlay(rt.handle, selection, skeletonVisible)
    }

    if (readOnly || !selection || viewMode !== 'free') {
      rt.transform.detach()
      return
    }

    if (rt.draggingGizmo) return

    let targetObj: THREE.Object3D | undefined
    let effectiveMode: Stage3DGizmoMode = gizmoMode
    if (selection.kind === 'actor') {
      targetObj = rt.handle.actorObjects.get(selection.id)
      if (effectiveMode === 'scale') effectiveMode = 'translate'
    } else if (selection.kind === 'prop') {
      targetObj = rt.handle.propObjects.get(selection.id)
    } else if (selection.kind === 'camera') {
      targetObj = rt.handle.cameraObjects.get(selection.id)
      effectiveMode = 'translate'
    }

    if (targetObj) {
      rt.transform.setMode(effectiveMode)
      rt.transform.showX = effectiveMode !== 'rotate' || selection.kind === 'prop'
      rt.transform.showY = true
      rt.transform.showZ = effectiveMode !== 'rotate' || selection.kind === 'prop'
      rt.transform.setTranslationSnap(settings.grid_snap ? 0.25 : null)
      rt.transform.setRotationSnap(settings.grid_snap ? 15 * DEG2RAD : null)
      rt.transform.setScaleSnap(settings.grid_snap ? 0.1 : null)
      if (rt.transform.object !== targetObj) {
        rt.transform.attach(targetObj)
      }
    } else {
      rt.transform.detach()
    }
  }, [
    evaluatedSettings,
    settings.grid_snap,
    selection,
    gizmoMode,
    viewMode,
    showSkeleton,
    readOnly,
    isPlaying,
    sceneStructureKey,
    palette,
  ])

  // 同步机位取景模式相机参数（暂停态）
  useEffect(() => {
    const rt = runtimeRef.current
    if (!rt || rt.draggingOrbit || isPlaying) return
    if (viewMode === 'camera' && activeCamera) {
      const baseFov = focalMmToVerticalFov(activeCamera.focal_mm)
      const cropScale = cropRect && cropRect.height > 0 ? viewportSize.height / cropRect.height : 1
      const adjustedFov =
        2 * Math.atan(Math.tan((baseFov * DEG2RAD) / 2) * cropScale) * RAD2DEG
      rt.camera.fov = clamp(adjustedFov, 6, 130)
      rt.camera.position.set(activeCamera.position[0], activeCamera.position[1], activeCamera.position[2])
      rt.orbit.target.set(activeCamera.target[0], activeCamera.target[1], activeCamera.target[2])
      rt.camera.updateProjectionMatrix()
      rt.orbit.update()
    } else if (viewMode === 'free') {
      rt.camera.fov = 42
      rt.camera.updateProjectionMatrix()
    }
  }, [viewMode, activeCamera, cropRect, viewportSize.height, isPlaying])

  if (webglError) {
    return (
      <div className="drama-stage3d-viewport-fallback">
        <Alert
          type="warning"
          showIcon
          message="WebGL 3D 视口暂不可用"
          description={webglError}
        />
      </div>
    )
  }

  return (
    <div className="drama-stage3d-viewport-wrap" ref={containerRef}>
      {cropRect && activeCamera && (
        <div className="drama-stage3d-crop-layer" aria-hidden="true">
          {/* 四周半透明遮罩 */}
          <div
            className="drama-stage3d-crop-mask"
            style={{ top: 0, left: 0, right: 0, height: cropRect.top, background: palette.cropMask }}
          />
          <div
            className="drama-stage3d-crop-mask"
            style={{
              top: cropRect.top + cropRect.height,
              left: 0,
              right: 0,
              bottom: 0,
              background: palette.cropMask,
            }}
          />
          <div
            className="drama-stage3d-crop-mask"
            style={{
              top: cropRect.top,
              left: 0,
              width: cropRect.left,
              height: cropRect.height,
              background: palette.cropMask,
            }}
          />
          <div
            className="drama-stage3d-crop-mask"
            style={{
              top: cropRect.top,
              left: cropRect.left + cropRect.width,
              right: 0,
              height: cropRect.height,
              background: palette.cropMask,
            }}
          />
          {/* 取景框线与三分构图辅助线 */}
          <div
            className="drama-stage3d-crop-frame"
            style={{
              left: cropRect.left,
              top: cropRect.top,
              width: cropRect.width,
              height: cropRect.height,
              borderColor: palette.cropBorder,
            }}
          >
            <span className="drama-stage3d-rule-h is-1" style={{ background: palette.ruleOfThirds }} />
            <span className="drama-stage3d-rule-h is-2" style={{ background: palette.ruleOfThirds }} />
            <span className="drama-stage3d-rule-v is-1" style={{ background: palette.ruleOfThirds }} />
            <span className="drama-stage3d-rule-v is-2" style={{ background: palette.ruleOfThirds }} />
            <span
              className="drama-stage3d-crop-hud"
              style={{
                background: palette.cropMask,
                color: palette.cropBorder,
                borderColor: palette.ruleOfThirds,
              }}
            >
              {activeCamera.name} · {Math.round(activeCamera.focal_mm)}mm · {activeCamera.aspect_ratio}
              {settings.animation ? ` · ${(playheadMs / 1000).toFixed(2)}s` : ''}
            </span>
          </div>
        </div>
      )}

      {contextLost && (
        <div className="drama-stage3d-context-lost">
          <Alert
            type="warning"
            showIcon
            message="3D WebGL 渲染上下文已断开"
            description="可能是系统休眠或显存回收导致，点击下方按钮可立即重建视口，当前编辑草稿不会丢失。"
            action={
              <Button size="small" icon={<ReloadOutlined />} onClick={() => setMountNonce((n) => n + 1)}>
                重建 3D 视口
              </Button>
            }
          />
        </div>
      )}
    </div>
  )
}

/**
 * 轻量 WebGL 3D 导演台全功能编辑弹窗（由 CanvasPage 条件懒加载挂载，不进入主包）。
 * - 角色人偶绑定与 16 关节摆姿、9 种 3D-BOX 道具、多机位焦段景别控制；
 * - 关键帧动画时间轴（60fps 零几何体分配播放、10 套武打动作片段、6 套运镜曲线与 2 套动画打斗舞台预设）；
 * - 双轨渲染闭环：本地 FFmpeg 合成 3D 预演 MP4 节点（S3DF 帧包 + 断连取消 + 幂等）+ 多时刻关键帧采样与能力感知自动建链；
 * - LibTV 风格悬浮 AI 搭景对话面板（内置模型选择、draftEpoch 三态草稿隔离、一次性版本绑定自动确认与可验证单步撤回）。
 */

import {
  CameraOutlined,
  CloseOutlined,
  CompressOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  ExpandOutlined,
  EyeOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  NodeIndexOutlined,
  PictureOutlined,
  PlusOutlined,
  ReloadOutlined,
  SaveOutlined,
  SwapOutlined,
  TableOutlined,
  ThunderboltOutlined,
  UserOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Checkbox,
  Collapse,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Segmented,
  Select,
  Slider,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
  type MenuProps,
} from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorMessage } from '../../../../api/client'
import type { AgentChange } from '../../../../api/types'
import { usePalette } from '../../../../theme/usePalette'
import { canvasApi, isStaleRevisionError } from '../api'
import type { CanvasDetail, CanvasNode, CanvasSources } from '../types'
import './CanvasStage3DModal.css'
import type { Stage3DAppliedUndoRecord } from './agentDockState'
import {
  STAGE3D_ACTION_CLIPS,
  applyCameraMotionToTrack,
  buildStage3DKeyframeLinkOps,
  createStage3DSceneByPreset,
  ensureStage3DAnimation,
  evaluateStage3DAtTime,
  insertActionClipIntoTrack,
  pruneOrphanAnimationTracks,
  removeActorKeyframe,
  removeCameraKeyframe,
  retimeKeyframe,
  setAnimationDurationAndFps,
  upsertActorKeyframe,
  upsertCameraKeyframe,
  type SampledKeyframeNodeRef,
} from './animation'
import {
  renderStage3DAnimationFrames,
  renderStage3DOffscreen,
  type Stage3DVideoResolutionPreset,
} from './offscreenRender'
import {
  DEFAULT_STAGE3D_JOINTS,
  POSE_PRESET_LABELS,
  STAGE3D_CAMERA_PRESETS,
  STAGE3D_COLOR_OPTIONS,
  STAGE3D_HAND_PROP_OPTIONS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_POSE_CATEGORIES,
  STAGE3D_POSE_PRESETS,
  STAGE3D_PROP_CATALOG,
  STAGE3D_SCENE_PRESETS,
  getPosePresetJoints,
  mirrorPoseJoints,
} from './presets'
import {
  canonicalJsonForHash,
  cloneStage3DSettings,
  focalMmToVerticalFov,
  sanitizeStage3DSettings,
} from './schema'
import { computeStage3DSpatialSummary } from './spatialSummary'
import Stage3DAgentDock from './Stage3DAgentDock'
import Stage3DTimeline, { type SelectedStage3DKeyframe } from './Stage3DTimeline'
import Stage3DViewport from './Stage3DViewport'
import {
  STAGE3D_MAX_ACTORS,
  STAGE3D_MAX_CAMERAS,
  STAGE3D_MAX_PROPS,
  type Stage3DActionClipKey,
  type Stage3DActor,
  type Stage3DAspectRatio,
  type Stage3DCamera,
  type Stage3DCameraMotionKey,
  type Stage3DChannel,
  type Stage3DEasing,
  type Stage3DGizmoMode,
  type Stage3DJointKey,
  type Stage3DPoseCategory,
  type Stage3DPresetKey,
  type Stage3DProp,
  type Stage3DPropKind,
  type Stage3DSelection,
  type Stage3DSettings,
  type Stage3DVideoCapabilities,
  type Stage3DViewMode,
  type Vec3,
} from './types'

const FOCAL_QUICK_STOPS = [24, 35, 50, 85, 135]
const ANGLE_LABELS = { eye_level: '平视', low_angle: '低机位仰拍', high_angle: '高机位俯拍' } as const
const HORIZ_LABELS = { left: '左', center: '中', right: '右' } as const
const DEPTH_LABELS = { foreground: '前景', midground: '中景', background: '后景' } as const

interface FullscreenDoc extends Document {
  webkitFullscreenElement?: Element | null
  webkitExitFullscreen?: () => Promise<void> | void
}

interface FullscreenEl extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void
}

function getActiveFullscreenElement(): Element | null {
  const doc = document as FullscreenDoc
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null
}

async function enterDisplayFullscreen(): Promise<boolean> {
  const el = document.documentElement as FullscreenEl
  if (typeof el.requestFullscreen === 'function') {
    await el.requestFullscreen()
    return true
  }
  if (typeof el.webkitRequestFullscreen === 'function') {
    await el.webkitRequestFullscreen()
    return true
  }
  return false
}

async function leaveDisplayFullscreen(): Promise<void> {
  const doc = document as FullscreenDoc
  if (!getActiveFullscreenElement()) return
  if (typeof doc.exitFullscreen === 'function') {
    await doc.exitFullscreen()
  } else if (typeof doc.webkitExitFullscreen === 'function') {
    await doc.webkitExitFullscreen()
  }
}

function makeUniqueId(prefix: string, existingIds: readonly string[]): string {
  const used = new Set(existingIds)
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${prefix}-${i}`
    if (!used.has(candidate)) return candidate
  }
  return `${prefix}-${Date.now().toString(36)}`
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const rand = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')
  return `${rand()}${rand()}-${rand()}-4${rand().slice(1)}-8${rand().slice(1)}-${rand()}${rand()}${rand()}`
}

function generateClientRequestId(): string {
  return generateUuid().replace(/-/g, '')
}

function buildKeyframeSamplePlan(durationMs: number, count: 2 | 3 | 4): Array<{ timeMs: number; label: string }> {
  const safeDur = Math.max(500, Math.round(durationMs))
  if (count === 2) {
    return [
      { timeMs: 0, label: '起势帧' },
      { timeMs: safeDur, label: '收势帧' },
    ]
  }
  if (count === 3) {
    return [
      { timeMs: 0, label: '起势帧' },
      { timeMs: Math.round(safeDur / 2), label: '交锋帧' },
      { timeMs: safeDur, label: '收势帧' },
    ]
  }
  return [
    { timeMs: 0, label: '起势帧' },
    { timeMs: Math.round(safeDur / 3), label: '推进帧' },
    { timeMs: Math.round((safeDur * 2) / 3), label: '交锋帧' },
    { timeMs: safeDur, label: '收势帧' },
  ]
}

export interface CanvasStage3DModalProps {
  projectId: number
  seriesId: number
  canvasId: number
  canvas: CanvasDetail
  node: CanvasNode
  initialCameraId?: string | null
  sources: CanvasSources | null
  readOnly: boolean
  canUseAI: boolean
  maxNodesPerCanvas: number
  canvasVideoConfigId?: number | null
  onSaveScene: (
    nodeId: string,
    nextStage3d: Stage3DSettings,
    options?: { forceOverwrite?: boolean },
  ) => Promise<{ ok: boolean; canvas?: CanvasDetail; conflict?: boolean; error?: string }>
  onReconcileCanvas: (fresh: CanvasDetail, baseBeforeRequest: CanvasDetail) => void
  onClose: () => void
}

export default function CanvasStage3DModal({
  projectId,
  seriesId,
  canvasId,
  canvas,
  node,
  initialCameraId,
  sources,
  readOnly,
  canUseAI,
  maxNodesPerCanvas,
  onSaveScene,
  onReconcileCanvas,
  onClose,
}: CanvasStage3DModalProps) {
  const { message, modal } = App.useApp()
  const palette = usePalette()
  const stagePalette = palette.canvasStage3d

  const [initialScene] = useState<Stage3DSettings>(() => {
    const parsed = sanitizeStage3DSettings(node.settings.stage3d)
    if (initialCameraId && parsed.cameras.some((c) => c.id === initialCameraId)) {
      parsed.active_camera_id = initialCameraId
    }
    return parsed
  })

  // 三态草稿隔离：draft（可编辑 + draftEpoch）、savedBaseline（已落库基线）、previewProposal（AI 只读预览）
  const [draft, setDraft] = useState<Stage3DSettings>(() => cloneStage3DSettings(initialScene))
  const [draftEpoch, setDraftEpoch] = useState(0)
  const [savedBaseline, setSavedBaseline] = useState<Stage3DSettings>(() => cloneStage3DSettings(initialScene))
  const [savedHash, setSavedHash] = useState<string>(() => canonicalJsonForHash(initialScene))
  const [previewProposal, setPreviewProposal] = useState<{ changeId: number; draft: Stage3DSettings } | null>(null)

  const [selection, setSelection] = useState<Stage3DSelection>(() =>
    initialScene.actors[0]
      ? { kind: 'actor', id: initialScene.actors[0].id }
      : initialScene.cameras[0]
        ? { kind: 'camera', id: initialScene.cameras[0].id }
        : null,
  )
  const [viewMode, setViewMode] = useState<Stage3DViewMode>(initialCameraId ? 'camera' : 'free')
  const [gizmoMode, setGizmoMode] = useState<Stage3DGizmoMode>('translate')
  const [showSkeleton, setShowSkeleton] = useState(true)
  const [poseCategory, setPoseCategory] = useState<'all' | Stage3DPoseCategory>('all')
  const [channel, setChannel] = useState<Stage3DChannel>('clay')
  const [saving, setSaving] = useState(false)
  const [renderingText, setRenderingText] = useState<string | null>(null)
  const [renderProgress, setRenderProgress] = useState<number | null>(null)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)

  // 双模式全屏状态：当前浏览器内全屏（viewportFullscreen）与显示器原生全屏（displayFullscreen）
  const [viewportFullscreen, setViewportFullscreen] = useState(false)
  const [displayFullscreen, setDisplayFullscreen] = useState(() => Boolean(getActiveFullscreenElement()))
  const ownedDisplayFullscreenRef = useRef(false)
  const isAnyFullscreen = viewportFullscreen || displayFullscreen

  // 动画播放与时间轴状态
  const [isPlaying, setIsPlaying] = useState(false)
  const [loopPlayback, setLoopPlayback] = useState(true)
  const [autoKey, setAutoKey] = useState(true)
  const [playheadMs, setPlayheadMs] = useState(0)
  const [timelineCollapsed, setTimelineCollapsed] = useState(() => !initialScene.animation)
  const [selectedKeyframe, setSelectedKeyframe] = useState<SelectedStage3DKeyframe | null>(null)
  const [defaultEasing, setDefaultEasing] = useState<Stage3DEasing>('ease_in_out')

  // 导出 MP4 与关键帧采样子弹窗状态
  const [videoExportModalOpen, setVideoExportModalOpen] = useState(false)
  const [videoResPreset, setVideoResPreset] = useState<Stage3DVideoResolutionPreset>('720p')
  const [sampleModalOpen, setSampleModalOpen] = useState(false)
  const [sampleCount, setSampleCount] = useState<2 | 3 | 4>(2)
  const [autoLinkDownstream, setAutoLinkDownstream] = useState(true)
  const [forceFirstFrameFallback, setForceFirstFrameFallback] = useState(false)
  const [videoCaps, setVideoCaps] = useState<Stage3DVideoCapabilities | null>(null)
  const [videoCapsLoading, setVideoCapsLoading] = useState(false)

  const playheadRef = useRef(0)
  const draftEpochRef = useRef(0)
  const baseRevisionRef = useRef<number>(canvas.revision)
  const baseCanvasRef = useRef<CanvasDetail>(canvas)
  const renderAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const sampledNodeLedgerRef = useRef<{ signature: string; map: Map<number, string> }>({
    signature: '',
    map: new Map(),
  })

  useEffect(() => {
    mountedRef.current = true
    const syncFullscreen = () => {
      const active = Boolean(getActiveFullscreenElement())
      setDisplayFullscreen(active)
      if (!active) {
        ownedDisplayFullscreenRef.current = false
      }
    }
    document.addEventListener('fullscreenchange', syncFullscreen)
    document.addEventListener('webkitfullscreenchange', syncFullscreen)
    return () => {
      mountedRef.current = false
      renderAbortRef.current?.abort()
      document.removeEventListener('fullscreenchange', syncFullscreen)
      document.removeEventListener('webkitfullscreenchange', syncFullscreen)
      if (ownedDisplayFullscreenRef.current) {
        ownedDisplayFullscreenRef.current = false
        void leaveDisplayFullscreen().catch(() => {})
      }
    }
  }, [])

  const handleToggleViewportFullscreen = useCallback(() => {
    if (displayFullscreen) {
      ownedDisplayFullscreenRef.current = false
      void leaveDisplayFullscreen().catch(() => {})
      setDisplayFullscreen(false)
      setViewportFullscreen(true)
      return
    }
    setViewportFullscreen((prev) => !prev)
  }, [displayFullscreen])

  const handleToggleDisplayFullscreen = useCallback(async () => {
    if (displayFullscreen) {
      ownedDisplayFullscreenRef.current = false
      try {
        await leaveDisplayFullscreen()
      } catch {
        // 忽略退出异常并恢复状态
      }
      setDisplayFullscreen(false)
      return
    }
    try {
      const ok = await enterDisplayFullscreen()
      if (ok) {
        ownedDisplayFullscreenRef.current = true
        setDisplayFullscreen(true)
      } else {
        setViewportFullscreen(true)
        message.info('当前浏览器不支持原生显示器全屏，已切换为浏览器内全屏')
      }
    } catch {
      setViewportFullscreen(true)
      message.warning('浏览器拦截了显示器全屏请求，已切换为浏览器内全屏')
    }
  }, [displayFullscreen, message])

  // 同步最新服务端画布基准与草稿代次 ref（不在渲染期读取或修改 ref）
  useEffect(() => {
    baseRevisionRef.current = canvas.revision
    baseCanvasRef.current = canvas
  }, [canvas])

  useEffect(() => {
    draftEpochRef.current = draftEpoch
  }, [draftEpoch])

  const effectiveScene = previewProposal?.draft ?? draft
  const effectiveReadOnly = readOnly || Boolean(previewProposal)

  const externalDiverged = useMemo(() => {
    const serverHash = canonicalJsonForHash(sanitizeStage3DSettings(node.settings.stage3d))
    return serverHash !== savedHash
  }, [node.settings.stage3d, savedHash])

  const activeConflictNotice =
    conflictNotice ??
    (externalDiverged
      ? '检测到该 3D 导演台节点在外部已被更新；保存或渲染前请决定保留当前草稿或拉取最新舞台。'
      : null)

  const draftHash = useMemo(() => canonicalJsonForHash(draft), [draft])
  const isDirty = draftHash !== savedHash

  // 当前播放头时刻的插值舞台快照（供右侧检查器与空间构图预览显示）
  const evaluatedScene = useMemo(
    () => (effectiveScene.animation ? evaluateStage3DAtTime(effectiveScene, playheadMs) : effectiveScene),
    [effectiveScene, playheadMs],
  )

  const activeCamera = useMemo(
    () =>
      evaluatedScene.cameras.find((c) => c.id === evaluatedScene.active_camera_id) ??
      evaluatedScene.cameras[0],
    [evaluatedScene.cameras, evaluatedScene.active_camera_id],
  )

  const selectedActor = useMemo(
    () => (selection?.kind === 'actor' ? evaluatedScene.actors.find((a) => a.id === selection.id) ?? null : null),
    [evaluatedScene.actors, selection],
  )
  const selectedProp = useMemo(
    () => (selection?.kind === 'prop' ? evaluatedScene.props.find((p) => p.id === selection.id) ?? null : null),
    [evaluatedScene.props, selection],
  )
  const selectedCamera = useMemo(
    () =>
      selection?.kind === 'camera' ? evaluatedScene.cameras.find((c) => c.id === selection.id) ?? null : null,
    [evaluatedScene.cameras, selection],
  )

  const spatialPreview = useMemo(
    () => computeStage3DSpatialSummary(evaluatedScene, activeCamera?.id ?? ''),
    [evaluatedScene, activeCamera?.id],
  )

  const updateDraft = useCallback(
    (updater: (prev: Stage3DSettings) => Stage3DSettings) => {
      if (effectiveReadOnly) return
      setDraftEpoch((e) => e + 1)
      setDraft((prev) => updater(prev))
    },
    [effectiveReadOnly],
  )

  // 更新角色基础属性（名称/绑定/颜色/身高/手持物）
  const updateActorBase = useCallback(
    (actorId: string, updater: (actor: Stage3DActor) => Stage3DActor) => {
      updateDraft((prev) => ({
        ...prev,
        actors: prev.actors.map((a) => (a.id === actorId ? updater(a) : a)),
      }))
    },
    [updateDraft],
  )

  // 更新角色可动画属性（位置/朝向/动作预设/骨骼关节）：开启自动打帧且存在动画时写入当前播放头关键帧
  const updateActorPose = useCallback(
    (actorId: string, updater: (actor: Stage3DActor) => Stage3DActor) => {
      updateDraft((prev) => {
        if (prev.animation && autoKey) {
          const curTime = Math.round(playheadMs)
          const evalNow = evaluateStage3DAtTime(prev, curTime)
          const curActor = evalNow.actors.find((a) => a.id === actorId)
          if (!curActor) return prev
          const updated = updater(curActor)
          const next =
            curTime === 0
              ? {
                  ...prev,
                  actors: prev.actors.map((a) => (a.id === actorId ? { ...a, ...updated } : a)),
                }
              : {
                  ...prev,
                  actors: prev.actors.map((a) =>
                    a.id === actorId ? { ...a, pose_preset: updated.pose_preset } : a,
                  ),
                }
          return upsertActorKeyframe(next, actorId, {
            time_ms: curTime,
            position: [...updated.position] as Vec3,
            rotation_y: updated.rotation_y,
            pose_preset: updated.pose_preset,
            joints: { ...updated.joints },
            easing: defaultEasing,
          })
        }
        return {
          ...prev,
          actors: prev.actors.map((a) => (a.id === actorId ? updater(a) : a)),
        }
      })
    },
    [updateDraft, autoKey, playheadMs, defaultEasing],
  )

  const updateProp = useCallback(
    (propId: string, updater: (prop: Stage3DProp) => Stage3DProp) => {
      updateDraft((prev) => ({
        ...prev,
        props: prev.props.map((p) => (p.id === propId ? updater(p) : p)),
      }))
    },
    [updateDraft],
  )

  const updateCameraBase = useCallback(
    (cameraId: string, updater: (cam: Stage3DCamera) => Stage3DCamera) => {
      updateDraft((prev) => ({
        ...prev,
        cameras: prev.cameras.map((c) => (c.id === cameraId ? updater(c) : c)),
      }))
    },
    [updateDraft],
  )

  const updateCameraPose = useCallback(
    (cameraId: string, updater: (cam: Stage3DCamera) => Stage3DCamera) => {
      updateDraft((prev) => {
        if (prev.animation && autoKey) {
          const curTime = Math.round(playheadMs)
          const evalNow = evaluateStage3DAtTime(prev, curTime)
          const curCam = evalNow.cameras.find((c) => c.id === cameraId)
          if (!curCam) return prev
          const updated = updater(curCam)
          const next =
            curTime === 0
              ? {
                  ...prev,
                  cameras: prev.cameras.map((c) => (c.id === cameraId ? { ...c, ...updated } : c)),
                }
              : prev
          return upsertCameraKeyframe(next, cameraId, {
            time_ms: curTime,
            position: [...updated.position] as Vec3,
            target: [...updated.target] as Vec3,
            focal_mm: updated.focal_mm,
            easing: defaultEasing,
          })
        }
        return {
          ...prev,
          cameras: prev.cameras.map((c) => (c.id === cameraId ? updater(c) : c)),
        }
      })
    },
    [updateDraft, autoKey, playheadMs, defaultEasing],
  )

  const handleScrub = useCallback((ms: number) => {
    setIsPlaying(false)
    const clamped = Math.max(0, Math.round(ms))
    playheadRef.current = clamped
    setPlayheadMs(clamped)
  }, [])

  const handleTogglePlay = useCallback(() => {
    const anim = effectiveScene.animation
    if (!anim) return
    setIsPlaying((prev) => {
      if (!prev && playheadRef.current >= anim.duration_ms) {
        playheadRef.current = 0
        setPlayheadMs(0)
      }
      return !prev
    })
  }, [effectiveScene.animation])

  const handleUpsertCurrentKeyframe = useCallback(() => {
    if (effectiveReadOnly || isPlaying || !draft.animation || !selection) return
    const curTime = Math.round(playheadMs)
    const evalNow = evaluateStage3DAtTime(draft, curTime)
    if (selection.kind === 'actor') {
      const act = evalNow.actors.find((a) => a.id === selection.id)
      if (!act) return
      updateDraft((prev) =>
        upsertActorKeyframe(prev, act.id, {
          time_ms: curTime,
          position: [...act.position] as Vec3,
          rotation_y: act.rotation_y,
          pose_preset: act.pose_preset,
          joints: { ...act.joints },
          easing: defaultEasing,
        }),
      )
      setSelectedKeyframe({ kind: 'actor', targetId: act.id, timeMs: curTime })
      message.success(`已在 ${(curTime / 1000).toFixed(2)}s 为「${act.name}」写入动作关键帧`)
    } else if (selection.kind === 'camera') {
      const cam = evalNow.cameras.find((c) => c.id === selection.id)
      if (!cam) return
      updateDraft((prev) =>
        upsertCameraKeyframe(prev, cam.id, {
          time_ms: curTime,
          position: [...cam.position] as Vec3,
          target: [...cam.target] as Vec3,
          focal_mm: cam.focal_mm,
          easing: defaultEasing,
        }),
      )
      setSelectedKeyframe({ kind: 'camera', targetId: cam.id, timeMs: curTime })
      message.success(`已在 ${(curTime / 1000).toFixed(2)}s 为机位「${cam.name}」写入关键帧`)
    }
  }, [effectiveReadOnly, isPlaying, draft, selection, playheadMs, updateDraft, defaultEasing, message])

  const handleDeleteSelection = useCallback(() => {
    if (effectiveReadOnly || !selection) return
    setIsPlaying(false)
    if (selection.kind === 'actor') {
      updateDraft((prev) =>
        pruneOrphanAnimationTracks({ ...prev, actors: prev.actors.filter((a) => a.id !== selection.id) }),
      )
      setSelection(null)
      setSelectedKeyframe(null)
    } else if (selection.kind === 'prop') {
      updateDraft((prev) => ({ ...prev, props: prev.props.filter((p) => p.id !== selection.id) }))
      setSelection(null)
    } else if (selection.kind === 'camera') {
      if (draft.cameras.length <= 1) {
        message.warning('至少保留一个虚拟机位')
        return
      }
      updateDraft((prev) => {
        const nextCams = prev.cameras.filter((c) => c.id !== selection.id)
        return pruneOrphanAnimationTracks({
          ...prev,
          cameras: nextCams,
          active_camera_id:
            prev.active_camera_id === selection.id ? (nextCams[0]?.id ?? null) : prev.active_camera_id,
        })
      })
      setSelection(null)
      setSelectedKeyframe(null)
    }
  }, [effectiveReadOnly, selection, draft.cameras.length, updateDraft, message])

  // 视口快捷键：Space 播放/暂停、K 打关键帧、W/E/R 变换、G 网格吸附、C 切换机位视图、Delete 删除
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Escape' && viewportFullscreen && !displayFullscreen && !videoExportModalOpen && !sampleModalOpen) {
        e.preventDefault()
        setViewportFullscreen(false)
        return
      }
      if (e.code === 'Space' && effectiveScene.animation) {
        e.preventDefault()
        handleTogglePlay()
        return
      }
      const key = e.key.toLowerCase()
      if (key === 'k' && !effectiveReadOnly && draft.animation && !isPlaying) {
        e.preventDefault()
        handleUpsertCurrentKeyframe()
      } else if (key === 'w') {
        setGizmoMode('translate')
      } else if (key === 'e') {
        setGizmoMode('rotate')
      } else if (key === 'r') {
        setGizmoMode('scale')
      } else if (key === 'g' && !effectiveReadOnly) {
        updateDraft((prev) => ({ ...prev, grid_snap: !prev.grid_snap }))
      } else if (key === 'c') {
        setViewMode((prev) => (prev === 'free' ? 'camera' : 'free'))
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection && !effectiveReadOnly) {
        e.preventDefault()
        handleDeleteSelection()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    effectiveScene.animation,
    effectiveReadOnly,
    draft.animation,
    isPlaying,
    selection,
    handleTogglePlay,
    handleUpsertCurrentKeyframe,
    updateDraft,
    handleDeleteSelection,
    viewportFullscreen,
    displayFullscreen,
    videoExportModalOpen,
    sampleModalOpen,
  ])

  const handleAddActor = () => {
    if (effectiveReadOnly) return
    if (draft.actors.length >= STAGE3D_MAX_ACTORS) {
      message.warning(`单舞台最多放置 ${STAGE3D_MAX_ACTORS} 名角色人偶`)
      return
    }
    const id = makeUniqueId('actor', draft.actors.map((a) => a.id))
    const usedColors = new Set(draft.actors.map((a) => a.color))
    const nextColor = STAGE3D_COLOR_OPTIONS.find((c) => !usedColors.has(c.key))?.key ?? 'cobalt'
    const idx = draft.actors.length
    const offsetX = ((idx % 4) - 1.5) * 1.1
    const offsetZ = Math.floor(idx / 4) * -1.2
    const nextActor: Stage3DActor = {
      id,
      name: `角色 ${idx + 1}`,
      character_id: null,
      color: nextColor,
      position: [Math.round(offsetX * 100) / 100, 0, Math.round(offsetZ * 100) / 100],
      rotation_y: 0,
      height_scale: 1,
      pose_preset: 'idle',
      joints: { ...DEFAULT_STAGE3D_JOINTS },
      left_hand_prop: 'none',
      right_hand_prop: 'none',
    }
    updateDraft((prev) => ({ ...prev, actors: [...prev.actors, nextActor] }))
    setSelection({ kind: 'actor', id })
  }

  const handleAddProp = (kind: Stage3DPropKind) => {
    if (effectiveReadOnly) return
    if (draft.props.length >= STAGE3D_MAX_PROPS) {
      message.warning(`单舞台最多放置 ${STAGE3D_MAX_PROPS} 件场景道具`)
      return
    }
    const meta = STAGE3D_PROP_CATALOG.find((p) => p.kind === kind) ?? STAGE3D_PROP_CATALOG[8]
    const id = makeUniqueId(`prop-${kind}`, draft.props.map((p) => p.id))
    const offset = (draft.props.length % 5) * 0.45
    const nextProp: Stage3DProp = {
      id,
      kind,
      name: `${meta.label} ${draft.props.length + 1}`,
      position: [Math.round(offset * 100) / 100, 0, -1.6],
      rotation: [0, 0, 0],
      scale: [...meta.defaultScale] as Vec3,
    }
    updateDraft((prev) => ({ ...prev, props: [...prev.props, nextProp] }))
    setSelection({ kind: 'prop', id })
  }

  const handleAddCameraPreset = (presetKey: string) => {
    if (effectiveReadOnly) return
    if (draft.cameras.length >= STAGE3D_MAX_CAMERAS) {
      message.warning(`单舞台最多配置 ${STAGE3D_MAX_CAMERAS} 个虚拟机位`)
      return
    }
    const preset = STAGE3D_CAMERA_PRESETS.find((c) => c.key === presetKey) ?? STAGE3D_CAMERA_PRESETS[1]
    const id = makeUniqueId(`cam-${preset.key}`, draft.cameras.map((c) => c.id))
    const nextCam: Stage3DCamera = {
      id,
      name: `${preset.label} ${draft.cameras.length + 1}`,
      position: [...preset.position] as Vec3,
      target: [...preset.target] as Vec3,
      focal_mm: preset.focal_mm,
      aspect_ratio: preset.aspect_ratio,
    }
    updateDraft((prev) => ({
      ...prev,
      active_camera_id: id,
      cameras: [...prev.cameras, nextCam],
    }))
    setSelection({ kind: 'camera', id })
  }

  const handleApplyScenePreset = (presetKey: Stage3DPresetKey) => {
    if (effectiveReadOnly) return
    const apply = () => {
      setIsPlaying(false)
      playheadRef.current = 0
      setPlayheadMs(0)
      setSelectedKeyframe(null)
      const next = createStage3DSceneByPreset(presetKey)
      updateDraft(() => next)
      setSelection(
        next.actors[0] ? { kind: 'actor', id: next.actors[0].id } : { kind: 'camera', id: next.cameras[0].id },
      )
      setViewMode('free')
      if (next.animation) setTimelineCollapsed(false)
    }
    if (draft.actors.length > 0 || draft.props.length > 0) {
      modal.confirm({
        title: '切换舞台预设？',
        content: '将替换当前舞台中的角色人偶、道具、机位与动画轨道配置（保存前不会写入服务端）。',
        okText: '确认替换',
        cancelText: '取消',
        onOk: apply,
      })
    } else {
      apply()
    }
  }

  // 严格按 draftEpoch 隔离保存基线，绝不回写覆盖保存期间的新手工修改
  const handleSave = useCallback(
    async (forceOverwrite = false): Promise<{ ok: boolean; canvas?: CanvasDetail }> => {
      if (readOnly) return { ok: false }
      const saveEpoch = draftEpoch
      const sanitized = sanitizeStage3DSettings(draft)
      setSaving(true)
      try {
        const res = await onSaveScene(node.id, sanitized, { forceOverwrite })
        if (!mountedRef.current) return { ok: false }
        if (!res.ok) {
          if (res.conflict) {
            setConflictNotice(res.error || '服务端画布已被并发修改，请选择覆盖或拉取最新舞台。')
          } else {
            message.error(res.error || '保存 3D 舞台失败')
          }
          return { ok: false }
        }
        setSavedBaseline(cloneStage3DSettings(sanitized))
        setSavedHash(canonicalJsonForHash(sanitized))
        if (draftEpochRef.current === saveEpoch) {
          setDraft(sanitized)
        }
        setConflictNotice(null)
        if (res.canvas) {
          baseRevisionRef.current = res.canvas.revision
          baseCanvasRef.current = res.canvas
        }
        return { ok: true, canvas: res.canvas ?? baseCanvasRef.current }
      } finally {
        if (mountedRef.current) setSaving(false)
      }
    },
    [readOnly, draftEpoch, draft, onSaveScene, node.id, message],
  )

  const handlePullLatest = () => {
    setIsPlaying(false)
    playheadRef.current = 0
    setPlayheadMs(0)
    setSelectedKeyframe(null)
    setPreviewProposal(null)
    const latestStage = sanitizeStage3DSettings(node.settings.stage3d)
    setDraftEpoch((e) => e + 1)
    setDraft(cloneStage3DSettings(latestStage))
    setSavedBaseline(cloneStage3DSettings(latestStage))
    setSavedHash(canonicalJsonForHash(latestStage))
    setConflictNotice(null)
    if (latestStage.animation) setTimelineCollapsed(false)
    message.success('已同步服务端最新 3D 舞台配置')
  }

  // 智能体确认 3D 搭景提案后的权威画布同步与单步撤回凭据登记
  const handleStage3DAppliedFromAgent = useCallback(
    (
      freshCanvas: CanvasDetail,
      beforeScene: Stage3DSettings,
      change: AgentChange,
      sentDraftEpoch: number | null,
    ): Stage3DAppliedUndoRecord | null => {
      const baseBefore = baseCanvasRef.current
      baseRevisionRef.current = freshCanvas.revision
      baseCanvasRef.current = freshCanvas
      onReconcileCanvas(freshCanvas, baseBefore)

      const updatedNode = freshCanvas.nodes.find((n) => n.id === node.id)
      if (!updatedNode || updatedNode.type !== 'stage3d') return null
      const freshStage = sanitizeStage3DSettings(updatedNode.settings.stage3d)
      const freshHash = canonicalJsonForHash(freshStage)
      setSavedBaseline(cloneStage3DSettings(freshStage))
      setSavedHash(freshHash)
      setConflictNotice(null)
      setPreviewProposal(null)

      if (sentDraftEpoch === null || draftEpochRef.current === sentDraftEpoch) {
        setIsPlaying(false)
        playheadRef.current = 0
        setPlayheadMs(0)
        setSelectedKeyframe(null)
        setDraft(cloneStage3DSettings(freshStage))
        if (freshStage.animation) setTimelineCollapsed(false)
        setSelection((prev) => {
          if (prev?.kind === 'actor' && freshStage.actors.some((a) => a.id === prev.id)) return prev
          if (prev?.kind === 'prop' && freshStage.props.some((p) => p.id === prev.id)) return prev
          if (prev?.kind === 'camera' && freshStage.cameras.some((c) => c.id === prev.id)) return prev
          return freshStage.actors[0]
            ? { kind: 'actor', id: freshStage.actors[0].id }
            : freshStage.cameras[0]
              ? { kind: 'camera', id: freshStage.cameras[0].id }
              : null
        })
      }

      return {
        changeId: change.id,
        changeKey: change.change_key ?? '',
        before: cloneStage3DSettings(beforeScene),
        after: cloneStage3DSettings(freshStage),
        afterHash: freshHash,
        appliedRevision: freshCanvas.revision,
      }
    },
    [node.id, onReconcileCanvas],
  )

  const handleUndoAgentStage3D = useCallback(
    async (beforeScene: Stage3DSettings): Promise<boolean> => {
      if (readOnly) return false
      setIsPlaying(false)
      const sanitized = sanitizeStage3DSettings(beforeScene)
      setSaving(true)
      try {
        const res = await onSaveScene(node.id, sanitized, { forceOverwrite: false })
        if (!mountedRef.current || !res.ok) {
          message.error(res.error || '撤回此步 AI 搭景修改失败')
          return false
        }
        setDraftEpoch((e) => e + 1)
        setDraft(cloneStage3DSettings(sanitized))
        setSavedBaseline(cloneStage3DSettings(sanitized))
        setSavedHash(canonicalJsonForHash(sanitized))
        setConflictNotice(null)
        playheadRef.current = 0
        setPlayheadMs(0)
        setSelectedKeyframe(null)
        if (res.canvas) {
          baseRevisionRef.current = res.canvas.revision
          baseCanvasRef.current = res.canvas
        }
        return true
      } finally {
        if (mountedRef.current) setSaving(false)
      }
    },
    [readOnly, node.id, onSaveScene, message],
  )

  // 单帧 / 多机位离屏 PNG 渲染
  const runOffscreenRenderBatch = async (
    camerasToRender: Stage3DCamera[],
    outputMode: 'current_node' | 'new_node',
    options?: { timeMs?: number | null; frameLabel?: string | null },
  ) => {
    if (effectiveReadOnly || renderingText || saving) return
    if (camerasToRender.length === 0) return
    setIsPlaying(false)

    let workingCanvas = baseCanvasRef.current
    const sanitized = sanitizeStage3DSettings(draft)
    if (isDirty || activeConflictNotice) {
      const saved = await handleSave(Boolean(activeConflictNotice))
      if (!saved.ok) return
      if (saved.canvas) workingCanvas = saved.canvas
    }

    const abort = new AbortController()
    renderAbortRef.current = abort
    let successCount = 0

    try {
      for (let i = 0; i < camerasToRender.length; i += 1) {
        if (abort.signal.aborted || !mountedRef.current) break
        const cam = camerasToRender[i]
        setRenderingText(
          camerasToRender.length > 1
            ? `正在离屏渲染机位 ${i + 1}/${camerasToRender.length}（${cam.name}）…`
            : `正在离屏渲染「${cam.name}」…`,
        )
        setRenderProgress(Math.round(((i + 0.5) / camerasToRender.length) * 100))

        const rendered = await renderStage3DOffscreen(sanitized, cam.id, channel, stagePalette, {
          signal: abort.signal,
          timeMs: options?.timeMs ?? null,
        })
        if (abort.signal.aborted || !mountedRef.current) break

        const baseBeforeRequest = workingCanvas
        const targetX = outputMode === 'new_node' ? Math.round(node.x + (node.width ?? 310) + 96) : undefined
        const targetY = outputMode === 'new_node' ? Math.round(node.y + i * 280) : undefined

        const out = await canvasApi.uploadStage3DRender(
          canvasId,
          node.id,
          rendered.blob,
          {
            camera_id: cam.id,
            channel,
            output_mode: outputMode,
            rendered_scene_fingerprint: rendered.fingerprint,
            expected_revision: baseBeforeRequest.revision,
            spatial_summary: rendered.spatialSummary,
            ...(options?.timeMs != null ? { time_ms: Math.round(options.timeMs) } : {}),
            ...(options?.frameLabel ? { frame_label: options.frameLabel } : {}),
            ...(targetX !== undefined ? { target_x: targetX, target_y: targetY } : {}),
          },
          () => mountedRef.current && !abort.signal.aborted,
          abort.signal,
        )

        workingCanvas = out.canvas
        baseRevisionRef.current = out.canvas.revision
        baseCanvasRef.current = out.canvas
        onReconcileCanvas(out.canvas, baseBeforeRequest)
        successCount += 1
      }

      if (mountedRef.current && successCount > 0) {
        if (outputMode === 'current_node') {
          message.success(`已渲染「${camerasToRender[0].name}」并保存到当前 3D 节点结果历史`)
        } else {
          message.success(
            camerasToRender.length > 1
              ? `已批量派生 ${successCount} 张机位参考图片节点到画布`
              : `已将「${camerasToRender[0].name}」派生为独立图片节点并连线`,
          )
        }
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        message.info('已取消 3D 离屏渲染')
      } else if (isStaleRevisionError(err)) {
        const fresh = err.body.canvas
        onReconcileCanvas(fresh, workingCanvas)
        baseRevisionRef.current = fresh.revision
        baseCanvasRef.current = fresh
        setConflictNotice('画布版本已更新，请重新保存舞台后再出图。')
      } else if (err instanceof ApiError && err.status === 409) {
        setConflictNotice(errorMessage(err))
      } else {
        message.error(errorMessage(err))
      }
    } finally {
      renderAbortRef.current = null
      if (mountedRef.current) {
        setRenderingText(null)
        setRenderProgress(null)
      }
    }
  }

  // 轨 1：确定性逐帧 WebGL 抓取 → S3DF 帧包 → 后端 FFmpeg 合成 MP4 预演视频节点
  const runAnimationVideoExport = async () => {
    if (effectiveReadOnly || renderingText || saving) return
    if (!draft.animation || !activeCamera) {
      message.warning('请先启用并编排关键帧动画后再导出 3D 动画视频')
      return
    }
    setVideoExportModalOpen(false)
    setIsPlaying(false)

    let workingCanvas = baseCanvasRef.current
    const sanitized = sanitizeStage3DSettings(draft)
    if (isDirty || activeConflictNotice) {
      const saved = await handleSave(Boolean(activeConflictNotice))
      if (!saved.ok) return
      if (saved.canvas) workingCanvas = saved.canvas
    }

    if (workingCanvas.nodes.length + 1 > maxNodesPerCanvas) {
      message.warning(`画布节点数已达上限（${maxNodesPerCanvas} 个），请先清理节点后再导出 3D 视频`)
      return
    }

    const abort = new AbortController()
    renderAbortRef.current = abort
    const clientRequestId = generateClientRequestId()

    try {
      setRenderingText(`正在准备 3D 动画渲染（${videoResPreset} · ${sanitized.animation!.fps}fps）…`)
      setRenderProgress(5)

      const rendered = await renderStage3DAnimationFrames(
        sanitized,
        activeCamera.id,
        channel,
        videoResPreset,
        stagePalette,
        {
          signal: abort.signal,
          onProgress: (cur, total, phase) => {
            if (!mountedRef.current) return
            if (phase === 'depth_scan') {
              setRenderingText(`阶段 1/3：预扫全局深度范围 (${cur}/${total})…`)
              setRenderProgress(Math.round((cur / Math.max(1, total)) * 20))
            } else if (phase === 'render') {
              setRenderingText(`阶段 2/3：逐帧渲染 3D 画面 (${cur}/${total})…`)
              setRenderProgress(20 + Math.round((cur / Math.max(1, total)) * 55))
            } else {
              setRenderingText('阶段 3/3：打包帧序列并调用 FFmpeg 合成 H.264 MP4…')
              setRenderProgress(80)
            }
          },
        },
      )
      if (abort.signal.aborted || !mountedRef.current) return

      setRenderingText('阶段 3/3：正在上传 S3DF 帧包并由后端 FFmpeg 合成 MP4…')
      setRenderProgress(88)

      const baseBeforeRequest = workingCanvas
      const out = await canvasApi.uploadStage3DVideoRender(
        canvasId,
        node.id,
        rendered.bundle,
        {
          camera_id: activeCamera.id,
          channel,
          duration_ms: rendered.durationMs,
          fps: rendered.fps,
          rendered_animation_fingerprint: rendered.animationFingerprint,
          expected_revision: baseBeforeRequest.revision,
          client_request_id: clientRequestId,
          target_x: Math.round(node.x + (node.width ?? 310) + 96),
          target_y: Math.round(node.y),
        },
        () => mountedRef.current && !abort.signal.aborted,
        abort.signal,
      )

      workingCanvas = out.canvas
      baseRevisionRef.current = out.canvas.revision
      baseCanvasRef.current = out.canvas
      onReconcileCanvas(out.canvas, baseBeforeRequest)
      setRenderProgress(100)
      message.success(`已合成 3D 动画 MP4 视频节点（${(rendered.durationMs / 1000).toFixed(1)}s · ${rendered.fps}fps），可直接拖入多轨时间线`)
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        message.info('已取消 3D 动画 MP4 渲染')
        // 温和核对服务端最新画布，避免断连边界已落盘的节点产生版本漂移
        void canvasApi
          .get(canvasId)
          .then((fresh) => {
            if (!mountedRef.current) return
            baseRevisionRef.current = fresh.revision
            baseCanvasRef.current = fresh
            onReconcileCanvas(fresh, workingCanvas)
          })
          .catch(() => {})
      } else if (isStaleRevisionError(err)) {
        const fresh = err.body.canvas
        onReconcileCanvas(fresh, workingCanvas)
        baseRevisionRef.current = fresh.revision
        baseCanvasRef.current = fresh
        setConflictNotice('画布版本已更新，请重新保存舞台后再导出动画视频。')
      } else if (err instanceof ApiError && err.status === 409) {
        setConflictNotice(errorMessage(err))
      } else {
        message.error(errorMessage(err))
      }
    } finally {
      renderAbortRef.current = null
      if (mountedRef.current) {
        setRenderingText(null)
        setRenderProgress(null)
      }
    }
  }

  // 打开关键帧采样子弹窗时拉取当前画布视频模型真实能力
  const openSampleModal = () => {
    if (!draft.animation || !activeCamera) {
      message.warning('请先启用并编排关键帧动画后再执行多时刻采样')
      return
    }
    setSampleModalOpen(true)
    setVideoCapsLoading(true)
    void canvasApi
      .stage3dVideoCapabilities(canvasId)
      .then((caps) => {
        if (!mountedRef.current) return
        setVideoCaps(caps)
        setForceFirstFrameFallback(caps.available && !caps.supports_last_frame)
      })
      .catch(() => {
        if (mountedRef.current) setVideoCaps(null)
      })
      .finally(() => {
        if (mountedRef.current) setVideoCapsLoading(false)
      })
  }

  // 轨 2：多时刻关键帧采样 + 能力感知下游精绘图片/首尾帧视频自动建链
  const runKeyframeSamplingBatch = async () => {
    if (effectiveReadOnly || renderingText || saving) return
    if (!draft.animation || !activeCamera) return
    setSampleModalOpen(false)
    setIsPlaying(false)

    let workingCanvas = baseCanvasRef.current
    const sanitized = sanitizeStage3DSettings(draft)
    if (isDirty || activeConflictNotice) {
      const saved = await handleSave(Boolean(activeConflictNotice))
      if (!saved.ok) return
      if (saved.canvas) workingCanvas = saved.canvas
    }

    const planPoints = buildKeyframeSamplePlan(sanitized.animation!.duration_ms, sampleCount)
    const k = planPoints.length
    const useFirstFrameOnly =
      forceFirstFrameFallback || Boolean(videoCaps?.available && !videoCaps.supports_last_frame)
    const extraDownstreamNodes = autoLinkDownstream ? (useFirstFrameOnly ? k + 1 : 2 * k - 1) : 0

    // 同一采样批次签名下复用已创建快照节点（防中断重试重复建节点）
    const ledgerSig = `${node.id}:${activeCamera.id}:${channel}:${sanitized.animation!.duration_ms}:${sampleCount}`
    if (sampledNodeLedgerRef.current.signature !== ledgerSig) {
      sampledNodeLedgerRef.current = { signature: ledgerSig, map: new Map() }
    }
    const existingReusableCount = planPoints.filter((pt) => {
      const existingId = sampledNodeLedgerRef.current.map.get(pt.timeMs)
      return Boolean(existingId && workingCanvas.nodes.some((n) => n.id === existingId))
    }).length
    const neededNewNodes = Math.max(0, k - existingReusableCount) + extraDownstreamNodes

    if (workingCanvas.nodes.length + neededNewNodes > maxNodesPerCanvas) {
      message.warning(
        `本次采样与建链预计新增 ${neededNewNodes} 个节点，将超出画布上限（${workingCanvas.nodes.length}/${maxNodesPerCanvas}），请先减少采样帧数或清理画布节点`,
      )
      return
    }

    const abort = new AbortController()
    renderAbortRef.current = abort
    const sampledRefs: SampledKeyframeNodeRef[] = []

    try {
      for (let i = 0; i < planPoints.length; i += 1) {
        if (abort.signal.aborted || !mountedRef.current) break
        const pt = planPoints[i]
        setRenderingText(`正在采样关键帧 ${i + 1}/${k}：${pt.label} (${(pt.timeMs / 1000).toFixed(2)}s)…`)
        setRenderProgress(Math.round(((i + 0.5) / (k + (autoLinkDownstream ? 1 : 0))) * 100))

        const rendered = await renderStage3DOffscreen(sanitized, activeCamera.id, channel, stagePalette, {
          signal: abort.signal,
          timeMs: pt.timeMs,
        })
        if (abort.signal.aborted || !mountedRef.current) break

        const baseBeforeRequest = workingCanvas
        const targetX = Math.round(node.x + (node.width ?? 310) + 96)
        const targetY = Math.round(node.y + i * 270)
        const reuseId = sampledNodeLedgerRef.current.map.get(pt.timeMs)
        const validReuseId =
          reuseId && workingCanvas.nodes.some((n) => n.id === reuseId) ? reuseId : undefined

        const out = await canvasApi.uploadStage3DRender(
          canvasId,
          node.id,
          rendered.blob,
          {
            camera_id: activeCamera.id,
            channel,
            output_mode: 'new_node',
            rendered_scene_fingerprint: rendered.fingerprint,
            expected_revision: baseBeforeRequest.revision,
            spatial_summary: rendered.spatialSummary,
            time_ms: pt.timeMs,
            frame_label: pt.label,
            ...(validReuseId ? { target_node_id: validReuseId } : { target_x: targetX, target_y: targetY }),
          },
          () => mountedRef.current && !abort.signal.aborted,
          abort.signal,
        )

        workingCanvas = out.canvas
        baseRevisionRef.current = out.canvas.revision
        baseCanvasRef.current = out.canvas
        onReconcileCanvas(out.canvas, baseBeforeRequest)

        sampledNodeLedgerRef.current.map.set(pt.timeMs, out.node.id)
        const createdNode = out.canvas.nodes.find((n) => n.id === out.node.id) ?? out.node
        sampledRefs.push({
          nodeId: out.node.id,
          timeMs: pt.timeMs,
          label: pt.label,
          x: createdNode?.x ?? targetX,
          y: createdNode?.y ?? targetY,
        })
      }

      if (abort.signal.aborted || !mountedRef.current) return

      if (autoLinkDownstream && sampledRefs.length === planPoints.length) {
        setRenderingText('正在按视频模型能力自动串联下游精绘图片与视频节点…')
        setRenderProgress(92)
        const linkPlan = buildStage3DKeyframeLinkOps({
          sourceNode: node,
          snapshots: sampledRefs,
          aspectRatio: activeCamera.aspect_ratio,
          videoCapabilities: videoCaps,
          createUuid: generateUuid,
          forceFirstFrameOnly: forceFirstFrameFallback,
        })
        if (linkPlan.ops.length > 0) {
          const baseBeforeOps = workingCanvas
          const linked = await canvasApi.applyOps(
            canvasId,
            baseBeforeOps.revision,
            linkPlan.ops,
            () => mountedRef.current && !abort.signal.aborted,
          )
          workingCanvas = linked
          baseRevisionRef.current = linked.revision
          baseCanvasRef.current = linked
          onReconcileCanvas(linked, baseBeforeOps)
        }
        sampledNodeLedgerRef.current = { signature: '', map: new Map() }
        if (linkPlan.warning) {
          message.warning(linkPlan.warning)
        } else {
          message.success(
            `已采样 ${sampledRefs.length} 个关键帧并自动串联下游精绘图片与首尾帧视频节点`,
          )
        }
      } else if (sampledRefs.length > 0) {
        sampledNodeLedgerRef.current = { signature: '', map: new Map() }
        message.success(`已采样并派生 ${sampledRefs.length} 张动作关键帧快照到画布`)
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        message.info('已取消关键帧采样（已完成的快照将在重试时自动复用）')
      } else if (isStaleRevisionError(err)) {
        const fresh = err.body.canvas
        onReconcileCanvas(fresh, workingCanvas)
        baseRevisionRef.current = fresh.revision
        baseCanvasRef.current = fresh
        setConflictNotice('画布版本已更新，请重新保存舞台后继续采样（已建帧将自动复用）。')
      } else if (err instanceof ApiError && err.status === 409) {
        setConflictNotice(errorMessage(err))
      } else {
        message.error(errorMessage(err))
      }
    } finally {
      renderAbortRef.current = null
      if (mountedRef.current) {
        setRenderingText(null)
        setRenderProgress(null)
      }
    }
  }

  const handleRequestClose = () => {
    if (renderingText) {
      renderAbortRef.current?.abort()
    }
    setIsPlaying(false)
    const finishClose = () => {
      if (ownedDisplayFullscreenRef.current) {
        ownedDisplayFullscreenRef.current = false
        void leaveDisplayFullscreen().catch(() => {})
      }
      onClose()
    }
    if (isDirty && !readOnly) {
      modal.confirm({
        title: '有未保存的 3D 舞台修改',
        content: '直接关闭将丢弃未保存的摆姿、机位与动画轨道调整，确定关闭吗？',
        okText: '放弃修改并关闭',
        okType: 'danger',
        cancelText: '继续编辑',
        onOk: finishClose,
      })
      return
    }
    finishClose()
  }

  const propAddMenu: MenuProps['items'] = STAGE3D_PROP_CATALOG.map((item) => ({
    key: item.kind,
    label: item.label,
    onClick: () => handleAddProp(item.kind),
  }))

  const camAddMenu: MenuProps['items'] = STAGE3D_CAMERA_PRESETS.map((item) => ({
    key: item.key,
    label: `${item.label}（${item.focal_mm}mm · ${item.aspect_ratio}）`,
    onClick: () => handleAddCameraPreset(item.key),
  }))

  const scenePresetMenu: MenuProps['items'] = STAGE3D_SCENE_PRESETS.map((p) => ({
    key: p.key,
    label: (
      <div>
        <div style={{ fontWeight: 500 }}>
          {p.label}
          {p.key.endsWith('_anim') && (
            <Tag color="processing" style={{ marginInlineStart: 6, fontSize: 10 }}>
              含动画
            </Tag>
          )}
        </div>
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>{p.description}</Typography.Text>
      </div>
    ),
    onClick: () => handleApplyScenePreset(p.key),
  }))

  const deriveMenu: MenuProps['items'] = [
    {
      key: 'single',
      label: `派生当前机位（${activeCamera?.name ?? '主位'}）`,
      disabled: !activeCamera,
      onClick: () =>
        activeCamera &&
        void runOffscreenRenderBatch([activeCamera], 'new_node', {
          timeMs: draft.animation ? Math.round(playheadRef.current) : null,
          frameLabel: draft.animation ? `${(playheadRef.current / 1000).toFixed(1)}s帧` : null,
        }),
    },
    {
      key: 'batch',
      label: `批量派生全部机位（${draft.cameras.length} 个）`,
      disabled: draft.cameras.length === 0,
      onClick: () =>
        void runOffscreenRenderBatch(draft.cameras, 'new_node', {
          timeMs: draft.animation ? Math.round(playheadRef.current) : null,
        }),
    },
    { type: 'divider' },
    {
      key: 'sample-keyframes',
      icon: <PictureOutlined />,
      label: '采样 2~4 动作关键帧（可自动串联精绘+视频）',
      disabled: !draft.animation || !activeCamera,
      onClick: openSampleModal,
    },
    {
      key: 'render-video',
      icon: <VideoCameraOutlined />,
      label: '渲染 3D 动画预演视频 (MP4)',
      disabled: !draft.animation || !activeCamera,
      onClick: () => setVideoExportModalOpen(true),
    },
  ]

  const characterOptions = useMemo(
    () => [
      { value: 0, label: '未绑定剧内角色（自定义）' },
      ...(sources?.characters ?? []).map((c) => ({ value: c.id, label: c.name })),
    ],
    [sources?.characters],
  )

  const activeInspectorCamera = selectedCamera ?? (!selectedActor && !selectedProp ? activeCamera : null)
  const samplePreviewPoints = useMemo(
    () => buildKeyframeSamplePlan(draft.animation?.duration_ms ?? 3600, sampleCount),
    [draft.animation?.duration_ms, sampleCount],
  )

  return (
    <Modal
      open
      centered={!isAnyFullscreen}
      width={isAnyFullscreen ? '100vw' : 'min(1380px, 97vw)'}
      className={`drama-stage3d-modal${isAnyFullscreen ? ' is-fullscreen' : ''}`}
      styles={isAnyFullscreen ? { wrapper: { padding: 0, overflow: 'hidden' } } : undefined}
      footer={null}
      closable={false}
      destroyOnClose
      keyboard={!isAnyFullscreen}
      maskClosable={false}
      onCancel={handleRequestClose}
      title={
        <div className="drama-stage3d-modal-title-row">
          <Space size={8} wrap>
            <span>3D 空间导演台</span>
            <Tag
              style={{
                background: stagePalette.badgeBg,
                color: stagePalette.badgeText,
                borderColor: stagePalette.badgeBorder,
                marginInlineEnd: 0,
              }}
            >
              3D-BOX · 关键帧骨骼 · AI 搭景
            </Tag>
            {effectiveScene.animation && (
              <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                {(effectiveScene.animation.duration_ms / 1000).toFixed(1)}s · {effectiveScene.animation.fps}fps
              </Tag>
            )}
            {readOnly && <Tag color="default">只读预览</Tag>}
            {previewProposal && <Tag color="purple">AI 提案预览中</Tag>}
            {isDirty && !readOnly && !previewProposal && <Tag color="warning">未保存修改</Tag>}
          </Space>
          <div className="drama-stage3d-modal-title-actions">
            <Tooltip title={viewportFullscreen && !displayFullscreen ? '退出浏览器内全屏 (Esc)' : '当前浏览器内全屏'}>
              <Button
                size="small"
                type={viewportFullscreen && !displayFullscreen ? 'primary' : 'text'}
                ghost={viewportFullscreen && !displayFullscreen}
                className="drama-stage3d-title-icon-btn"
                icon={viewportFullscreen && !displayFullscreen ? <CompressOutlined /> : <ExpandOutlined />}
                aria-label={viewportFullscreen && !displayFullscreen ? '退出浏览器内全屏' : '当前浏览器内全屏'}
                onClick={handleToggleViewportFullscreen}
              />
            </Tooltip>
            <Tooltip title={displayFullscreen ? '退出显示器全屏 (Esc)' : '显示器全屏'}>
              <Button
                size="small"
                type={displayFullscreen ? 'primary' : 'text'}
                ghost={displayFullscreen}
                className="drama-stage3d-title-icon-btn"
                icon={displayFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                aria-label={displayFullscreen ? '退出显示器全屏' : '显示器全屏'}
                onClick={() => void handleToggleDisplayFullscreen()}
              />
            </Tooltip>
            <Tooltip title="关闭 3D 空间导演台">
              <Button
                size="small"
                type="text"
                className="drama-stage3d-title-icon-btn"
                icon={<CloseOutlined />}
                aria-label="关闭 3D 空间导演台"
                onClick={handleRequestClose}
              />
            </Tooltip>
          </div>
        </div>
      }
    >
      <div className="drama-stage3d-shell">
        {/* 顶部工具栏 */}
        <div className="drama-stage3d-toolbar">
          <div className="drama-stage3d-toolbar-group">
            {!effectiveReadOnly && (
              <Dropdown menu={{ items: scenePresetMenu }} trigger={['click']}>
                <Button size="small" disabled={isPlaying}>
                  舞台预设 <DownOutlined />
                </Button>
              </Dropdown>
            )}
            <Segmented
              size="small"
              value={viewMode}
              options={[
                { label: '自由导演视角', value: 'free' },
                { label: '机位取景视图', value: 'camera' },
              ]}
              onChange={(v) => setViewMode(v as Stage3DViewMode)}
            />
            {!effectiveReadOnly && viewMode === 'free' && (
              <>
                <Segmented
                  size="small"
                  disabled={isPlaying}
                  value={gizmoMode}
                  options={[
                    { label: '移动 W', value: 'translate' },
                    { label: '旋转 E', value: 'rotate' },
                    { label: '缩放 R', value: 'scale' },
                  ]}
                  onChange={(v) => setGizmoMode(v as Stage3DGizmoMode)}
                />
                <Tooltip title="开启后位移按 0.25m、旋转按 15° 吸附（快捷键 G）">
                  <Button
                    size="small"
                    type={draft.grid_snap ? 'primary' : 'default'}
                    ghost={draft.grid_snap}
                    icon={<TableOutlined />}
                    onClick={() => updateDraft((p) => ({ ...p, grid_snap: !p.grid_snap }))}
                  >
                    吸附
                  </Button>
                </Tooltip>
              </>
            )}
            {viewMode === 'free' && (
              <Tooltip title="在自由视角中为当前选中角色叠加显示 3D 关节点与骨骼连线（离屏渲染与导出 MP4 自动隐藏）">
                <Button
                  size="small"
                  type={showSkeleton ? 'primary' : 'default'}
                  ghost={showSkeleton}
                  icon={<NodeIndexOutlined />}
                  onClick={() => setShowSkeleton((v) => !v)}
                >
                  骨骼
                </Button>
              </Tooltip>
            )}
          </div>

          <div className="drama-stage3d-toolbar-group">
            <Segmented
              size="small"
              value={channel}
              options={[
                { label: '素模 Clay', value: 'clay' },
                { label: '深度 Depth', value: 'depth' },
              ]}
              onChange={(v) => setChannel(v as Stage3DChannel)}
            />
            <Tooltip title="开启后，下游图片/视频节点自动注入当前机位的空间构图、角色左右前后层次与手持物描述">
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>空间词</Typography.Text>
                <Switch
                  size="small"
                  disabled={effectiveReadOnly}
                  checked={effectiveScene.inject_spatial_prompt}
                  onChange={(checked) => updateDraft((p) => ({ ...p, inject_spatial_prompt: checked }))}
                />
              </Space>
            </Tooltip>
            {!effectiveReadOnly && (
              <>
                <Button
                  size="small"
                  icon={<SaveOutlined />}
                  loading={saving}
                  disabled={Boolean(renderingText) || (!isDirty && !activeConflictNotice)}
                  onClick={() => void handleSave(Boolean(activeConflictNotice))}
                >
                  保存舞台
                </Button>
                <Button
                  size="small"
                  type="primary"
                  icon={<ThunderboltOutlined />}
                  disabled={Boolean(renderingText) || saving || !activeCamera}
                  onClick={() =>
                    activeCamera &&
                    void runOffscreenRenderBatch([activeCamera], 'current_node', {
                      timeMs: draft.animation ? Math.round(playheadRef.current) : null,
                    })
                  }
                >
                  渲染到本节点
                </Button>
                {draft.animation && (
                  <Tooltip title="逐帧离屏渲染并通过后端 FFmpeg 合成 3D 预演 MP4 视频节点">
                    <Button
                      size="small"
                      icon={<VideoCameraOutlined />}
                      disabled={Boolean(renderingText) || saving || !activeCamera}
                      onClick={() => setVideoExportModalOpen(true)}
                    >
                      导出 MP4
                    </Button>
                  </Tooltip>
                )}
                <Dropdown menu={{ items: deriveMenu }} trigger={['click']} disabled={Boolean(renderingText) || saving}>
                  <Button size="small">
                    派生/采样 <DownOutlined />
                  </Button>
                </Dropdown>
              </>
            )}
          </div>
        </div>

        {previewProposal && (
          <Alert
            type="info"
            showIcon
            banner
            message="正在只读预览 AI 生成的 3D 场景提案（可自由旋转视口与播放动画预览，不会覆盖当前草稿或触发保存）。"
            action={
              <Button size="small" onClick={() => setPreviewProposal(null)}>
                退出预览
              </Button>
            }
          />
        )}

        {activeConflictNotice && !previewProposal && (
          <Alert
            type="warning"
            showIcon
            banner
            message={activeConflictNotice}
            action={
              <Space size={6}>
                <Button size="small" onClick={handlePullLatest}>拉取最新舞台</Button>
                {!readOnly && (
                  <Button size="small" type="primary" onClick={() => void handleSave(true)}>
                    覆盖保存
                  </Button>
                )}
              </Space>
            }
          />
        )}

        {/* 三栏主体 */}
        <div className="drama-stage3d-workspace">
          {/* 左栏：场景层级与添加 */}
          <div className="drama-stage3d-sidebar">
            <div>
              <div className="drama-stage3d-section-head">
                <span>
                  <UserOutlined /> 角色人偶 ({effectiveScene.actors.length}/{STAGE3D_MAX_ACTORS})
                </span>
                {!effectiveReadOnly && (
                  <Button
                    size="small"
                    type="text"
                    icon={<PlusOutlined />}
                    disabled={draft.actors.length >= STAGE3D_MAX_ACTORS || isPlaying}
                    onClick={handleAddActor}
                  >
                    添加
                  </Button>
                )}
              </div>
              <div className="drama-stage3d-list">
                {effectiveScene.actors.map((actor) => {
                  const selected = selection?.kind === 'actor' && selection.id === actor.id
                  return (
                    <div
                      key={actor.id}
                      className={`drama-stage3d-list-item${selected ? ' is-selected' : ''}`}
                      onClick={() => setSelection({ kind: 'actor', id: actor.id })}
                    >
                      <div className="drama-stage3d-list-item-main">
                        <span
                          className="drama-stage3d-color-dot"
                          style={{ background: stagePalette.actorColors[actor.color] }}
                        />
                        <span className="drama-stage3d-list-item-name">{actor.name}</span>
                      </div>
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        {POSE_PRESET_LABELS[actor.pose_preset]}
                      </Typography.Text>
                    </div>
                  )
                })}
                {effectiveScene.actors.length === 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>暂无角色，点击右上角添加</Typography.Text>
                )}
              </div>
            </div>

            <div>
              <div className="drama-stage3d-section-head">
                <span>3D-BOX 道具 ({effectiveScene.props.length}/{STAGE3D_MAX_PROPS})</span>
                {!effectiveReadOnly && (
                  <Dropdown
                    menu={{ items: propAddMenu }}
                    trigger={['click']}
                    disabled={draft.props.length >= STAGE3D_MAX_PROPS || isPlaying}
                  >
                    <Button size="small" type="text" icon={<PlusOutlined />}>添加</Button>
                  </Dropdown>
                )}
              </div>
              <div className="drama-stage3d-list">
                {effectiveScene.props.map((prop) => {
                  const selected = selection?.kind === 'prop' && selection.id === prop.id
                  return (
                    <div
                      key={prop.id}
                      className={`drama-stage3d-list-item${selected ? ' is-selected' : ''}`}
                      onClick={() => setSelection({ kind: 'prop', id: prop.id })}
                    >
                      <div className="drama-stage3d-list-item-main">
                        <span className="drama-stage3d-list-item-name">{prop.name}</span>
                      </div>
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        {STAGE3D_PROP_CATALOG.find((c) => c.kind === prop.kind)?.label ?? prop.kind}
                      </Typography.Text>
                    </div>
                  )
                })}
                {effectiveScene.props.length === 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>暂无建筑道具</Typography.Text>
                )}
              </div>
            </div>

            <div>
              <div className="drama-stage3d-section-head">
                <span>
                  <CameraOutlined /> 虚拟机位 ({effectiveScene.cameras.length}/{STAGE3D_MAX_CAMERAS})
                </span>
                {!effectiveReadOnly && (
                  <Dropdown
                    menu={{ items: camAddMenu }}
                    trigger={['click']}
                    disabled={draft.cameras.length >= STAGE3D_MAX_CAMERAS || isPlaying}
                  >
                    <Button size="small" type="text" icon={<PlusOutlined />}>添加</Button>
                  </Dropdown>
                )}
              </div>
              <div className="drama-stage3d-list">
                {effectiveScene.cameras.map((cam) => {
                  const isActive = cam.id === effectiveScene.active_camera_id
                  const selected = selection?.kind === 'camera' && selection.id === cam.id
                  return (
                    <div
                      key={cam.id}
                      className={`drama-stage3d-list-item${selected || isActive ? ' is-selected' : ''}`}
                      onClick={() => {
                        if (!effectiveReadOnly) {
                          updateDraft((p) => ({ ...p, active_camera_id: cam.id }))
                        } else if (previewProposal) {
                          setPreviewProposal((prev) =>
                            prev ? { ...prev, draft: { ...prev.draft, active_camera_id: cam.id } } : prev,
                          )
                        } else {
                          setDraft((p) => ({ ...p, active_camera_id: cam.id }))
                        }
                        setSelection({ kind: 'camera', id: cam.id })
                      }}
                    >
                      <div className="drama-stage3d-list-item-main">
                        <span className="drama-stage3d-list-item-name">{cam.name}</span>
                      </div>
                      <Space size={2}>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          {Math.round(cam.focal_mm)}mm
                        </Typography.Text>
                        <Tooltip title="切入该机位取景视图">
                          <Button
                            size="small"
                            type="text"
                            icon={<EyeOutlined />}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (!effectiveReadOnly) {
                                updateDraft((p) => ({ ...p, active_camera_id: cam.id }))
                              }
                              setSelection({ kind: 'camera', id: cam.id })
                              setViewMode('camera')
                            }}
                          />
                        </Tooltip>
                      </Space>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          {/* 中央区域：3D WebGL 视口 + 悬浮 AI 搭景面板 + 底部关键帧时间轴 */}
          <div className="drama-stage3d-center">
            <div className="drama-stage3d-viewport-stage">
              <Stage3DViewport
                settings={effectiveScene}
                selection={selection}
                viewMode={viewMode}
                gizmoMode={gizmoMode}
                showSkeleton={showSkeleton}
                readOnly={effectiveReadOnly}
                palette={stagePalette}
                isPlaying={isPlaying}
                loopPlayback={loopPlayback}
                playheadMs={playheadMs}
                playheadRef={playheadRef}
                onPlayheadUiSync={setPlayheadMs}
                onPlaybackEnded={() => setIsPlaying(false)}
                onSelect={setSelection}
                onCommitTransform={(target, patch) => {
                  if (target.kind === 'actor') {
                    updateActorPose(target.id, (a) => ({
                      ...a,
                      ...(patch.position ? { position: patch.position } : {}),
                      ...(patch.rotationY !== undefined ? { rotation_y: patch.rotationY } : {}),
                    }))
                  } else if (target.kind === 'prop') {
                    updateProp(target.id, (p) => ({
                      ...p,
                      ...(patch.position ? { position: patch.position } : {}),
                      ...(patch.rotation ? { rotation: patch.rotation } : {}),
                      ...(patch.scale ? { scale: patch.scale } : {}),
                    }))
                  } else if (target.kind === 'camera' && patch.position) {
                    updateCameraPose(target.id, (c) => ({ ...c, position: patch.position! }))
                  }
                }}
                onCommitCameraOrbit={(camId, position, target) => {
                  updateCameraPose(camId, (c) => ({ ...c, position, target }))
                }}
              />
              <div className="drama-stage3d-viewport-hint">
                {viewMode === 'camera'
                  ? '机位取景：拖拽旋转/右键平移/滚轮微调 · Space 播停 · C 自由视角'
                  : '自由视角：左键拾取 · W/E/R 变换 · G 吸附 · K 打帧 · Space 播停 · C 机位视图'}
              </div>

              {/* LibTV 风格内嵌悬浮 AI 对话搭景面板（位于视口正下方、时间轴正上方） */}
              <Stage3DAgentDock
                projectId={projectId}
                seriesId={seriesId}
                canvasId={canvasId}
                nodeId={node.id}
                palette={stagePalette}
                readOnly={readOnly}
                canUseAI={canUseAI}
                draftEpoch={draftEpoch}
                isDirty={isDirty}
                savedBaseline={savedBaseline}
                previewingChangeId={previewProposal?.changeId ?? null}
                onFlushBeforeAgentSend={async () => {
                  const res = await handleSave(false)
                  return res.ok
                }}
                onStage3DAppliedFromAgent={handleStage3DAppliedFromAgent}
                onUndoAgentStage3D={handleUndoAgentStage3D}
                onTogglePreviewProposal={(changeId, previewDraft) => {
                  setIsPlaying(false)
                  if (changeId !== null && previewDraft) {
                    playheadRef.current = 0
                    setPlayheadMs(0)
                    setPreviewProposal({ changeId, draft: previewDraft })
                    if (previewDraft.animation) setTimelineCollapsed(false)
                  } else {
                    setPreviewProposal(null)
                  }
                }}
              />
            </div>

            {/* 底部可折叠关键帧动作时间轴 */}
            <Stage3DTimeline
              settings={effectiveScene}
              selection={selection}
              palette={stagePalette}
              readOnly={effectiveReadOnly}
              collapsed={timelineCollapsed}
              onToggleCollapse={() => setTimelineCollapsed((v) => !v)}
              isPlaying={isPlaying}
              loopPlayback={loopPlayback}
              autoKey={autoKey}
              playheadMs={playheadMs}
              selectedKeyframe={selectedKeyframe}
              defaultEasing={defaultEasing}
              onTogglePlay={handleTogglePlay}
              onStopToStart={() => handleScrub(0)}
              onToggleLoop={() => setLoopPlayback((v) => !v)}
              onToggleAutoKey={setAutoKey}
              onScrub={handleScrub}
              onSelectTarget={setSelection}
              onSelectKeyframe={setSelectedKeyframe}
              onChangeEasing={(easing) => {
                setDefaultEasing(easing)
                if (!effectiveReadOnly && selectedKeyframe && draft.animation) {
                  updateDraft((prev) => {
                    if (!prev.animation) return prev
                    if (selectedKeyframe.kind === 'actor') {
                      return {
                        ...prev,
                        animation: {
                          ...prev.animation,
                          actor_tracks: prev.animation.actor_tracks.map((tr) =>
                            tr.actor_id === selectedKeyframe.targetId
                              ? {
                                  ...tr,
                                  keyframes: tr.keyframes.map((k) =>
                                    k.time_ms === selectedKeyframe.timeMs ? { ...k, easing } : k,
                                  ),
                                }
                              : tr,
                          ),
                        },
                      }
                    }
                    return {
                      ...prev,
                      animation: {
                        ...prev.animation,
                        camera_tracks: prev.animation.camera_tracks.map((tr) =>
                          tr.camera_id === selectedKeyframe.targetId
                            ? {
                                ...tr,
                                keyframes: tr.keyframes.map((k) =>
                                  k.time_ms === selectedKeyframe.timeMs ? { ...k, easing } : k,
                                ),
                              }
                            : tr,
                        ),
                      },
                    }
                  })
                }
              }}
              onEnableAnimation={() => {
                updateDraft((prev) => ensureStage3DAnimation(prev, 3600, 24))
                setTimelineCollapsed(false)
              }}
              onClearAnimation={() => {
                setIsPlaying(false)
                playheadRef.current = 0
                setPlayheadMs(0)
                setSelectedKeyframe(null)
                updateDraft((prev) => {
                  const next = { ...prev }
                  delete next.animation
                  return next
                })
              }}
              onChangeDurationFps={(durMs, fps) => {
                updateDraft((prev) => setAnimationDurationAndFps(prev, durMs, fps))
                if (playheadRef.current > durMs) {
                  playheadRef.current = durMs
                  setPlayheadMs(durMs)
                }
              }}
              onUpsertKeyframe={handleUpsertCurrentKeyframe}
              onDeleteKeyframe={(kf) => {
                updateDraft((prev) =>
                  kf.kind === 'actor'
                    ? removeActorKeyframe(prev, kf.targetId, kf.timeMs)
                    : removeCameraKeyframe(prev, kf.targetId, kf.timeMs),
                )
                setSelectedKeyframe(null)
              }}
              onRetimeKeyframe={(kind, targetId, oldMs, newMs) => {
                updateDraft((prev) => retimeKeyframe(prev, kind, targetId, oldMs, newMs))
              }}
              onInsertActionClip={(actorId: string, clipKey: Stage3DActionClipKey) => {
                const clipMeta = STAGE3D_ACTION_CLIPS.find((c) => c.key === clipKey) ?? STAGE3D_ACTION_CLIPS[0]
                updateDraft((prev) =>
                  insertActionClipIntoTrack(
                    prev,
                    actorId,
                    clipKey,
                    Math.round(playheadMs),
                    clipMeta.defaultDurationMs,
                    clipMeta.defaultMoveForward,
                  ),
                )
                setTimelineCollapsed(false)
                message.success(`已插入「${clipMeta.label}」动作关键帧片段`)
              }}
              onApplyCameraMotion={(cameraId: string, motionKey: Stage3DCameraMotionKey) => {
                updateDraft((prev) => applyCameraMotionToTrack(prev, cameraId, motionKey, 1))
                setTimelineCollapsed(false)
                message.success('已为当前机位套用运镜曲线')
              }}
            />
          </div>

          {/* 右栏：属性与骨骼摆姿检查器 */}
          <div className="drama-stage3d-inspector">
            {selectedActor && (
              <>
                <div className="drama-stage3d-section-head">
                  <span>
                    角色人偶属性
                    {effectiveScene.animation && (
                      <Typography.Text type="secondary" style={{ fontSize: 11, marginInlineStart: 6 }}>
                        @ {(playheadMs / 1000).toFixed(2)}s
                      </Typography.Text>
                    )}
                  </span>
                  {!effectiveReadOnly && (
                    <Popconfirm title="删除该角色人偶及其动画轨？" onConfirm={handleDeleteSelection}>
                      <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={isPlaying} />
                    </Popconfirm>
                  )}
                </div>

                <div>
                  <span className="drama-stage3d-field-label">人偶名称</span>
                  <Input
                    size="small"
                    disabled={effectiveReadOnly}
                    maxLength={40}
                    value={selectedActor.name}
                    onChange={(e) => {
                      const val = e.target.value
                      updateActorBase(selectedActor.id, (a) => ({ ...a, name: val }))
                    }}
                    onBlur={() => {
                      if (!selectedActor.name.trim()) {
                        updateActorBase(selectedActor.id, (a) => ({ ...a, name: '未命名角色' }))
                      }
                    }}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">绑定剧内角色</span>
                  <Select
                    size="small"
                    style={{ width: '100%' }}
                    disabled={effectiveReadOnly}
                    value={selectedActor.character_id ?? 0}
                    options={characterOptions}
                    onChange={(val) => {
                      const charId = val > 0 ? val : null
                      const matched = sources?.characters?.find((c) => c.id === charId)
                      updateActorBase(selectedActor.id, (a) => ({
                        ...a,
                        character_id: charId,
                        name: matched && (a.name.startsWith('角色') || a.name === '未命名角色') ? matched.name : a.name,
                      }))
                    }}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">语义识别色（便于下游模型区分主体）</span>
                  <div className="drama-stage3d-swatch-row">
                    {STAGE3D_COLOR_OPTIONS.map((c) => (
                      <Tooltip key={c.key} title={c.label}>
                        <button
                          type="button"
                          disabled={effectiveReadOnly}
                          aria-label={c.label}
                          className={`drama-stage3d-swatch${selectedActor.color === c.key ? ' is-active' : ''}`}
                          style={{ background: stagePalette.actorColors[c.key] }}
                          onClick={() => updateActorBase(selectedActor.id, (a) => ({ ...a, color: c.key }))}
                        />
                      </Tooltip>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="drama-stage3d-joint-label">
                    <span>身高比例</span>
                    <span>
                      {selectedActor.height_scale.toFixed(2)}×（约 {Math.round(172 * selectedActor.height_scale)}cm）
                    </span>
                  </div>
                  <Slider
                    min={0.6}
                    max={1.4}
                    step={0.02}
                    disabled={effectiveReadOnly}
                    value={selectedActor.height_scale}
                    onChange={(v) => updateActorBase(selectedActor.id, (a) => ({ ...a, height_scale: v }))}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">位置 X / Y / Z 与朝向角 (°)</span>
                  <div className="drama-stage3d-vec3-grid">
                    {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                      <InputNumber
                        key={axis}
                        size="small"
                        disabled={effectiveReadOnly || isPlaying}
                        step={0.25}
                        min={idx === 1 ? -5 : -50}
                        max={idx === 1 ? 20 : 50}
                        prefix={axis}
                        value={selectedActor.position[idx]}
                        onChange={(val) => {
                          if (typeof val !== 'number') return
                          updateActorPose(selectedActor.id, (a) => {
                            const next: Vec3 = [...a.position]
                            next[idx] = val
                            return { ...a, position: next }
                          })
                        }}
                      />
                    ))}
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <div className="drama-stage3d-joint-label">
                      <span>朝向角 Y</span>
                      <span>{Math.round(selectedActor.rotation_y)}°</span>
                    </div>
                    <Slider
                      min={-180}
                      max={180}
                      step={5}
                      disabled={effectiveReadOnly || isPlaying}
                      value={selectedActor.rotation_y}
                      onChange={(v) => updateActorPose(selectedActor.id, (a) => ({ ...a, rotation_y: v }))}
                    />
                  </div>
                </div>

                <div className="drama-stage3d-pose-grid">
                  <div>
                    <span className="drama-stage3d-field-label">左手道具</span>
                    <Select
                      size="small"
                      style={{ width: '100%' }}
                      disabled={effectiveReadOnly}
                      value={selectedActor.left_hand_prop}
                      options={STAGE3D_HAND_PROP_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
                      onChange={(v) => updateActorBase(selectedActor.id, (a) => ({ ...a, left_hand_prop: v }))}
                    />
                  </div>
                  <div>
                    <span className="drama-stage3d-field-label">右手道具</span>
                    <Select
                      size="small"
                      style={{ width: '100%' }}
                      disabled={effectiveReadOnly}
                      value={selectedActor.right_hand_prop}
                      options={STAGE3D_HAND_PROP_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
                      onChange={(v) => updateActorBase(selectedActor.id, (a) => ({ ...a, right_hand_prop: v }))}
                    />
                  </div>
                </div>

                <div>
                  <div className="drama-stage3d-section-head" style={{ marginBottom: 6 }}>
                    <span>电影动作预设 ({STAGE3D_POSE_PRESETS.length})</span>
                    {!effectiveReadOnly && (
                      <Space size={2}>
                        <Tooltip title="左右镜像当前姿态（同步互换左右手持物）">
                          <Button
                            size="small"
                            type="text"
                            disabled={isPlaying}
                            icon={<SwapOutlined />}
                            onClick={() => {
                              updateActorBase(selectedActor.id, (a) => ({
                                ...a,
                                left_hand_prop: a.right_hand_prop,
                                right_hand_prop: a.left_hand_prop,
                              }))
                              updateActorPose(selectedActor.id, (a) => ({
                                ...a,
                                pose_preset: 'custom',
                                joints: mirrorPoseJoints(a.joints),
                              }))
                            }}
                          >
                            镜像
                          </Button>
                        </Tooltip>
                        <Tooltip title="重置为自然站立">
                          <Button
                            size="small"
                            type="text"
                            disabled={isPlaying}
                            icon={<ReloadOutlined />}
                            onClick={() =>
                              updateActorPose(selectedActor.id, (a) => ({
                                ...a,
                                pose_preset: 'idle',
                                joints: getPosePresetJoints('idle'),
                              }))
                            }
                          />
                        </Tooltip>
                      </Space>
                    )}
                  </div>
                  <div className="drama-stage3d-pose-tabs" role="tablist" aria-label="动作预设分类">
                    {STAGE3D_POSE_CATEGORIES.map((cat) => (
                      <button
                        key={cat.key}
                        type="button"
                        role="tab"
                        aria-selected={poseCategory === cat.key}
                        className={`drama-stage3d-pose-tab${poseCategory === cat.key ? ' is-active' : ''}`}
                        onClick={() => setPoseCategory(cat.key)}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>
                  <div className="drama-stage3d-pose-grid">
                    {STAGE3D_POSE_PRESETS.filter((p) => poseCategory === 'all' || p.category === poseCategory).map(
                      (preset) => (
                        <Button
                          key={preset.key}
                          size="small"
                          disabled={effectiveReadOnly || isPlaying}
                          type={selectedActor.pose_preset === preset.key ? 'primary' : 'default'}
                          onClick={() =>
                            updateActorPose(selectedActor.id, (a) => ({
                              ...a,
                              pose_preset: preset.key,
                              joints: { ...preset.joints },
                            }))
                          }
                        >
                          {preset.label}
                        </Button>
                      ),
                    )}
                  </div>
                </div>

                <Collapse
                  size="small"
                  defaultActiveKey={['right_arm']}
                  items={(
                    [
                      { key: 'head_torso', label: '头部与躯干 (4)' },
                      { key: 'left_arm', label: '左臂 · 含 3 轴肩 (4)' },
                      { key: 'right_arm', label: '右臂 · 含 3 轴肩 (4)' },
                      { key: 'legs', label: '双腿髋膝 (6)' },
                    ] as const
                  ).map((grp) => ({
                    key: grp.key,
                    label: grp.label,
                    children: STAGE3D_JOINT_CONSTRAINTS.filter((c) => c.group === grp.key).map((c) => (
                      <div key={c.key} className="drama-stage3d-joint-row">
                        <div className="drama-stage3d-joint-label">
                          <span>{c.label}</span>
                          <span>{Math.round(selectedActor.joints[c.key])}°</span>
                        </div>
                        <Slider
                          min={c.min}
                          max={c.max}
                          step={1}
                          disabled={effectiveReadOnly || isPlaying}
                          value={selectedActor.joints[c.key]}
                          onChange={(val) =>
                            updateActorPose(selectedActor.id, (a) => ({
                              ...a,
                              pose_preset: 'custom',
                              joints: { ...a.joints, [c.key as Stage3DJointKey]: val },
                            }))
                          }
                        />
                      </div>
                    )),
                  }))}
                />
              </>
            )}

            {selectedProp && (
              <>
                <div className="drama-stage3d-section-head">
                  <span>3D-BOX 道具属性</span>
                  {!effectiveReadOnly && (
                    <Space size={2}>
                      <Tooltip title="复制道具">
                        <Button
                          size="small"
                          type="text"
                          icon={<CopyOutlined />}
                          disabled={draft.props.length >= STAGE3D_MAX_PROPS || isPlaying}
                          onClick={() => {
                            const id = makeUniqueId(`prop-${selectedProp.kind}`, draft.props.map((p) => p.id))
                            const copy: Stage3DProp = {
                              ...selectedProp,
                              id,
                              name: `${selectedProp.name} 副本`.slice(0, 40),
                              position: [selectedProp.position[0] + 0.6, selectedProp.position[1], selectedProp.position[2]],
                              rotation: [...selectedProp.rotation] as Vec3,
                              scale: [...selectedProp.scale] as Vec3,
                            }
                            updateDraft((p) => ({ ...p, props: [...p.props, copy] }))
                            setSelection({ kind: 'prop', id })
                          }}
                        />
                      </Tooltip>
                      <Popconfirm title="删除该道具？" onConfirm={handleDeleteSelection}>
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={isPlaying} />
                      </Popconfirm>
                    </Space>
                  )}
                </div>

                <div>
                  <span className="drama-stage3d-field-label">名称</span>
                  <Input
                    size="small"
                    disabled={effectiveReadOnly}
                    maxLength={40}
                    value={selectedProp.name}
                    onChange={(e) => updateProp(selectedProp.id, (p) => ({ ...p, name: e.target.value }))}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">几何类型</span>
                  <Select
                    size="small"
                    style={{ width: '100%' }}
                    disabled={effectiveReadOnly}
                    value={selectedProp.kind}
                    options={STAGE3D_PROP_CATALOG.map((c) => ({ value: c.kind, label: c.label }))}
                    onChange={(kind) => updateProp(selectedProp.id, (p) => ({ ...p, kind }))}
                  />
                </div>

                {(
                  [
                    { field: 'position', label: '位置 X / Y / Z (m)', min: -50, max: 50, step: 0.25 },
                    { field: 'rotation', label: '旋转 X / Y / Z (°)', min: -360, max: 360, step: 15 },
                    { field: 'scale', label: '尺寸缩放 X / Y / Z', min: 0.1, max: 30, step: 0.1 },
                  ] as const
                ).map((row) => (
                  <div key={row.field}>
                    <span className="drama-stage3d-field-label">{row.label}</span>
                    <div className="drama-stage3d-vec3-grid">
                      {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                        <InputNumber
                          key={axis}
                          size="small"
                          disabled={effectiveReadOnly || isPlaying}
                          min={row.min}
                          max={row.max}
                          step={row.step}
                          prefix={axis}
                          value={selectedProp[row.field][idx]}
                          onChange={(val) => {
                            if (typeof val !== 'number') return
                            updateProp(selectedProp.id, (p) => {
                              const next: Vec3 = [...p[row.field]]
                              next[idx] = val
                              return { ...p, [row.field]: next }
                            })
                          }}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </>
            )}

            {activeInspectorCamera && (
              <>
                <div className="drama-stage3d-section-head">
                  <span>
                    虚拟机位参数
                    {effectiveScene.animation && (
                      <Typography.Text type="secondary" style={{ fontSize: 11, marginInlineStart: 6 }}>
                        @ {(playheadMs / 1000).toFixed(2)}s
                      </Typography.Text>
                    )}
                  </span>
                  {!effectiveReadOnly && draft.cameras.length > 1 && (
                    <Popconfirm title="删除该虚拟机位及其运镜轨？" onConfirm={handleDeleteSelection}>
                      <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={isPlaying} />
                    </Popconfirm>
                  )}
                </div>

                <div>
                  <span className="drama-stage3d-field-label">机位名称</span>
                  <Input
                    size="small"
                    disabled={effectiveReadOnly}
                    maxLength={40}
                    value={activeInspectorCamera.name}
                    onChange={(e) =>
                      updateCameraBase(activeInspectorCamera.id, (c) => ({ ...c, name: e.target.value }))
                    }
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">输出画幅比例</span>
                  <Segmented
                    size="small"
                    block
                    disabled={effectiveReadOnly}
                    value={activeInspectorCamera.aspect_ratio}
                    options={[
                      { label: '16:9 横屏', value: '16:9' },
                      { label: '9:16 竖屏', value: '9:16' },
                      { label: '1:1 方图', value: '1:1' },
                    ]}
                    onChange={(v) =>
                      updateCameraBase(activeInspectorCamera.id, (c) => ({
                        ...c,
                        aspect_ratio: v as Stage3DAspectRatio,
                      }))
                    }
                  />
                </div>

                <div>
                  <div className="drama-stage3d-joint-label">
                    <span>等效焦段（35mm 全画幅）</span>
                    <span>
                      {Math.round(activeInspectorCamera.focal_mm)}mm · FOV{' '}
                      {Math.round(focalMmToVerticalFov(activeInspectorCamera.focal_mm))}°
                    </span>
                  </div>
                  <Slider
                    min={16}
                    max={200}
                    step={1}
                    disabled={effectiveReadOnly || isPlaying}
                    value={activeInspectorCamera.focal_mm}
                    onChange={(v) =>
                      updateCameraPose(activeInspectorCamera.id, (c) => ({ ...c, focal_mm: v }))
                    }
                  />
                  <Space size={4} wrap>
                    {FOCAL_QUICK_STOPS.map((mm) => (
                      <Button
                        key={mm}
                        size="small"
                        disabled={effectiveReadOnly || isPlaying}
                        type={Math.round(activeInspectorCamera.focal_mm) === mm ? 'primary' : 'default'}
                        onClick={() =>
                          updateCameraPose(activeInspectorCamera.id, (c) => ({ ...c, focal_mm: mm }))
                        }
                      >
                        {mm}mm
                      </Button>
                    ))}
                  </Space>
                </div>

                <div>
                  <span className="drama-stage3d-field-label">套用景别机位模板</span>
                  <Select
                    size="small"
                    style={{ width: '100%' }}
                    disabled={effectiveReadOnly || isPlaying}
                    placeholder="一键套用常用机位角度"
                    value={undefined}
                    options={STAGE3D_CAMERA_PRESETS.map((p) => ({
                      value: p.key,
                      label: `${p.label}（${p.focal_mm}mm · ${p.aspect_ratio}）`,
                    }))}
                    onChange={(presetKey) => {
                      const preset = STAGE3D_CAMERA_PRESETS.find((p) => p.key === presetKey)
                      if (!preset) return
                      updateCameraBase(activeInspectorCamera.id, (c) => ({
                        ...c,
                        aspect_ratio: preset.aspect_ratio,
                      }))
                      updateCameraPose(activeInspectorCamera.id, (c) => ({
                        ...c,
                        position: [...preset.position] as Vec3,
                        target: [...preset.target] as Vec3,
                        focal_mm: preset.focal_mm,
                      }))
                    }}
                  />
                </div>

                {(
                  [
                    { field: 'position', label: '机位坐标 X / Y / Z (m)' },
                    { field: 'target', label: '注视目标 X / Y / Z (m)' },
                  ] as const
                ).map((row) => (
                  <div key={row.field}>
                    <span className="drama-stage3d-field-label">{row.label}</span>
                    <div className="drama-stage3d-vec3-grid">
                      {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                        <InputNumber
                          key={axis}
                          size="small"
                          disabled={effectiveReadOnly || isPlaying}
                          min={-80}
                          max={80}
                          step={0.25}
                          prefix={axis}
                          value={activeInspectorCamera[row.field][idx]}
                          onChange={(val) => {
                            if (typeof val !== 'number') return
                            updateCameraPose(activeInspectorCamera.id, (c) => {
                              const next: Vec3 = [...c[row.field]]
                              next[idx] = val
                              return { ...c, [row.field]: next }
                            })
                          }}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </>
            )}

            {/* 实时空间构图提示词摘要预览 */}
            <div style={{ marginTop: 'auto' }}>
              <div className="drama-stage3d-section-head" style={{ marginBottom: 4 }}>
                <span>下游空间构图预览</span>
                <Tag style={{ marginInlineEnd: 0 }}>
                  {effectiveScene.inject_spatial_prompt ? '已开启注入' : '已关闭注入'}
                </Tag>
              </div>
              <div className="drama-stage3d-summary-card">
                <div>
                  机位：{activeCamera?.name ?? '-'} · {ANGLE_LABELS[spatialPreview.camera_angle_hint]} ·{' '}
                  {Math.round(activeCamera?.focal_mm ?? 50)}mm · {activeCamera?.aspect_ratio ?? '16:9'}
                </div>
                {spatialPreview.visible_actors.length > 0 ? (
                  spatialPreview.visible_actors.map((a, i) => (
                    <div key={`${a.name}-${i}`}>
                      · {a.name}（{HORIZ_LABELS[a.horizontal]} / {DEPTH_LABELS[a.depth_layer]} /{' '}
                      {POSE_PRESET_LABELS[a.pose_preset]}）
                    </div>
                  ))
                ) : (
                  <div>· 当前机位取景框内暂无可见角色人偶</div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 底部状态条 */}
        <div className="drama-stage3d-status-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
            <Typography.Text type="secondary" ellipsis style={{ fontSize: 12 }}>
              {renderingText
                ? renderingText
                : `当前激活机位：${activeCamera?.name ?? '-'}（${Math.round(activeCamera?.focal_mm ?? 50)}mm · ${activeCamera?.aspect_ratio ?? '16:9'}） · 输出通道：${channel === 'depth' ? '线性深度图 Depth' : '柔和素模 Clay'}`}
            </Typography.Text>
            {renderProgress !== null && (
              <Progress percent={renderProgress} size="small" style={{ width: 140, margin: 0 }} />
            )}
          </div>
          <Space size={8}>
            {renderingText && (
              <Button size="small" danger onClick={() => renderAbortRef.current?.abort()}>
                取消渲染
              </Button>
            )}
            <Button size="small" onClick={handleRequestClose}>
              关闭
            </Button>
          </Space>
        </div>
      </div>

      {/* 子弹窗 1：3D 动画 MP4 渲染配置 */}
      <Modal
        open={videoExportModalOpen}
        title="渲染 3D 动画预演视频 (MP4)"
        okText="开始渲染 MP4"
        cancelText="取消"
        onCancel={() => setVideoExportModalOpen(false)}
        onOk={() => void runAnimationVideoExport()}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Alert
            type="info"
            showIcon
            message="本地 WebGL 确定性逐帧抓取并由后端 FFmpeg 合成为标准 H.264 MP4，零 AI 视频生图费用；派生视频节点可直接拖入多轨时间线。"
          />
          <div>
            <span className="drama-stage3d-field-label">当前渲染参数</span>
            <Typography.Text>
              机位：{activeCamera?.name ?? '-'}（{activeCamera?.aspect_ratio ?? '16:9'}） · 时长：
              {((draft.animation?.duration_ms ?? 3600) / 1000).toFixed(1)}s · 帧率：
              {draft.animation?.fps ?? 24}fps · 通道：{channel === 'depth' ? 'Depth 深度图' : 'Clay 素模图'}
            </Typography.Text>
          </div>
          <div>
            <span className="drama-stage3d-field-label">视频分辨率</span>
            <Segmented
              block
              value={videoResPreset}
              options={[
                { label: '720p（推荐 · 体积轻快）', value: '720p' },
                { label: '1080p（高清 · 体积较大）', value: '1080p' },
              ]}
              onChange={(v) => setVideoResPreset(v as Stage3DVideoResolutionPreset)}
            />
          </div>
        </Space>
      </Modal>

      {/* 子弹窗 2：多时刻关键帧采样 + 能力感知下游自动建链 */}
      <Modal
        open={sampleModalOpen}
        title="采样动作关键帧并联动下游精绘/视频"
        okText="开始采样"
        cancelText="取消"
        confirmLoading={videoCapsLoading}
        onCancel={() => setSampleModalOpen(false)}
        onOk={() => void runKeyframeSamplingBatch()}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <div>
            <span className="drama-stage3d-field-label">采样关键帧数量</span>
            <Segmented
              block
              value={sampleCount}
              options={[
                { label: '2 帧（起势 + 收势）', value: 2 },
                { label: '3 帧（起势 + 交锋 + 收势）', value: 3 },
                { label: '4 帧（起势 + 推进 + 交锋 + 收势）', value: 4 },
              ]}
              onChange={(v) => setSampleCount(v as 2 | 3 | 4)}
            />
            <div style={{ marginTop: 6, fontSize: 12 }}>
              采样时刻：
              {samplePreviewPoints
                .map((p) => `${p.label}(${(p.timeMs / 1000).toFixed(2)}s)`)
                .join(' → ')}
            </div>
          </div>

          <Checkbox
            checked={autoLinkDownstream}
            onChange={(e) => setAutoLinkDownstream(e.target.checked)}
          >
            自动串联下游「精绘图片」与「视频」节点（按画布当前视频模型能力适配）
          </Checkbox>

          {autoLinkDownstream && videoCaps && (
            videoCaps.available && !videoCaps.supports_last_frame ? (
              <Alert
                type="warning"
                showIcon
                message="当前画布视频模型不支持尾帧约束"
                description={
                  <Space direction="vertical" size={4}>
                    <span>
                      为避免静默丢弃尾帧或建出不可运行连线，本次将按「首帧起势链路」串联（仅首帧连入视频节点，其余采样帧与精绘节点保留供参考）；你也可以先在画布顶部切换支持首尾帧的视频模型。
                    </span>
                    <Checkbox
                      checked={forceFirstFrameFallback}
                      onChange={(e) => setForceFirstFrameFallback(e.target.checked)}
                    >
                      确认按首帧起势链路建链
                    </Checkbox>
                  </Space>
                }
              />
            ) : (
              <Alert
                type="info"
                showIcon
                message={
                  videoCaps.available
                    ? `当前画布视频模型支持首尾帧约束（合法时长：${videoCaps.allowed_durations.join('/')}s），将自动串联 ${sampleCount - 1} 段首尾衔接视频节点。`
                    : '画布尚未绑定视频模型，将按标准首尾帧结构建链（运行前请在画布顶部选择支持首尾帧的视频模型）。'
                }
              />
            )
          )}
        </Space>
      </Modal>
    </Modal>
  )
}

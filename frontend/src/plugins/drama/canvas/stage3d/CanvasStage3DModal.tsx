/**
 * 轻量 WebGL 3D 导演台全功能编辑弹窗（由 CanvasPage 条件懒加载挂载，不进入主包）。
 * 支持角色人偶绑定与 16 关节摆姿、9 种 3D-BOX 道具、多机位焦段景别控制、
 * Clay/Depth 双通道离屏渲染、单机位与批量多机位派生图片节点及并发版本冲突保护。
 */

import {
  CameraOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  EyeOutlined,
  PlusOutlined,
  ReloadOutlined,
  SaveOutlined,
  SwapOutlined,
  TableOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Collapse,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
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
import { usePalette } from '../../../../theme/usePalette'
import { canvasApi, isStaleRevisionError } from '../api'
import type { CanvasDetail, CanvasNode, CanvasSources } from '../types'
import './CanvasStage3DModal.css'
import { renderStage3DOffscreen } from './offscreenRender'
import {
  DEFAULT_STAGE3D_JOINTS,
  POSE_PRESET_LABELS,
  STAGE3D_CAMERA_PRESETS,
  STAGE3D_COLOR_OPTIONS,
  STAGE3D_HAND_PROP_OPTIONS,
  STAGE3D_JOINT_CONSTRAINTS,
  STAGE3D_POSE_PRESETS,
  STAGE3D_PROP_CATALOG,
  STAGE3D_SCENE_PRESETS,
  createDefaultStage3DSettings,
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
import Stage3DViewport from './Stage3DViewport'
import {
  STAGE3D_MAX_ACTORS,
  STAGE3D_MAX_CAMERAS,
  STAGE3D_MAX_PROPS,
  type Stage3DActor,
  type Stage3DAspectRatio,
  type Stage3DCamera,
  type Stage3DChannel,
  type Stage3DGizmoMode,
  type Stage3DJointKey,
  type Stage3DPresetKey,
  type Stage3DProp,
  type Stage3DPropKind,
  type Stage3DSelection,
  type Stage3DSettings,
  type Stage3DViewMode,
  type Vec3,
} from './types'

const FOCAL_QUICK_STOPS = [24, 35, 50, 85, 135]
const ANGLE_LABELS = { eye_level: '平视', low_angle: '低机位仰拍', high_angle: '高机位俯拍' } as const
const HORIZ_LABELS = { left: '左', center: '中', right: '右' } as const
const DEPTH_LABELS = { foreground: '前景', midground: '中景', background: '后景' } as const

function makeUniqueId(prefix: string, existingIds: readonly string[]): string {
  const used = new Set(existingIds)
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${prefix}-${i}`
    if (!used.has(candidate)) return candidate
  }
  return `${prefix}-${Date.now().toString(36)}`
}

export interface CanvasStage3DModalProps {
  canvasId: number
  canvas: CanvasDetail
  node: CanvasNode
  initialCameraId?: string | null
  sources: CanvasSources | null
  readOnly: boolean
  onSaveScene: (
    nodeId: string,
    nextStage3d: Stage3DSettings,
    options?: { forceOverwrite?: boolean },
  ) => Promise<{ ok: boolean; canvas?: CanvasDetail; conflict?: boolean; error?: string }>
  onReconcileCanvas: (fresh: CanvasDetail, baseBeforeRequest: CanvasDetail) => void
  onClose: () => void
}

export default function CanvasStage3DModal({
  canvasId,
  canvas,
  node,
  initialCameraId,
  sources,
  readOnly,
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

  const [draft, setDraft] = useState<Stage3DSettings>(() => cloneStage3DSettings(initialScene))
  const [savedHash, setSavedHash] = useState<string>(() => canonicalJsonForHash(initialScene))
  const [selection, setSelection] = useState<Stage3DSelection>(() =>
    initialScene.actors[0]
      ? { kind: 'actor', id: initialScene.actors[0].id }
      : initialScene.cameras[0]
        ? { kind: 'camera', id: initialScene.cameras[0].id }
        : null,
  )
  const [viewMode, setViewMode] = useState<Stage3DViewMode>(initialCameraId ? 'camera' : 'free')
  const [gizmoMode, setGizmoMode] = useState<Stage3DGizmoMode>('translate')
  const [channel, setChannel] = useState<Stage3DChannel>('clay')
  const [saving, setSaving] = useState(false)
  const [renderingText, setRenderingText] = useState<string | null>(null)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)

  const baseRevisionRef = useRef<number>(canvas.revision)
  const baseCanvasRef = useRef<CanvasDetail>(canvas)
  const renderAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      renderAbortRef.current?.abort()
    }
  }, [])

  // 同步最新服务端画布基准，并用纯派生值感知外部并发修改（不在 effect 中 setState）
  useEffect(() => {
    baseRevisionRef.current = canvas.revision
    baseCanvasRef.current = canvas
  }, [canvas])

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

  const activeCamera = useMemo(
    () => draft.cameras.find((c) => c.id === draft.active_camera_id) ?? draft.cameras[0],
    [draft.cameras, draft.active_camera_id],
  )

  const selectedActor = useMemo(
    () => (selection?.kind === 'actor' ? draft.actors.find((a) => a.id === selection.id) ?? null : null),
    [draft.actors, selection],
  )
  const selectedProp = useMemo(
    () => (selection?.kind === 'prop' ? draft.props.find((p) => p.id === selection.id) ?? null : null),
    [draft.props, selection],
  )
  const selectedCamera = useMemo(
    () => (selection?.kind === 'camera' ? draft.cameras.find((c) => c.id === selection.id) ?? null : null),
    [draft.cameras, selection],
  )

  const spatialPreview = useMemo(
    () => computeStage3DSpatialSummary(draft, activeCamera?.id ?? ''),
    [draft, activeCamera?.id],
  )

  const updateDraft = useCallback(
    (updater: (prev: Stage3DSettings) => Stage3DSettings) => {
      if (readOnly) return
      setDraft((prev) => updater(prev))
    },
    [readOnly],
  )

  const updateActor = useCallback(
    (actorId: string, updater: (actor: Stage3DActor) => Stage3DActor) => {
      updateDraft((prev) => ({
        ...prev,
        actors: prev.actors.map((a) => (a.id === actorId ? updater(a) : a)),
      }))
    },
    [updateDraft],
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

  const updateCamera = useCallback(
    (cameraId: string, updater: (cam: Stage3DCamera) => Stage3DCamera) => {
      updateDraft((prev) => ({
        ...prev,
        cameras: prev.cameras.map((c) => (c.id === cameraId ? updater(c) : c)),
      }))
    },
    [updateDraft],
  )

  const handleDeleteSelection = useCallback(() => {
    if (readOnly || !selection) return
    if (selection.kind === 'actor') {
      updateDraft((prev) => ({ ...prev, actors: prev.actors.filter((a) => a.id !== selection.id) }))
      setSelection(null)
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
        return {
          ...prev,
          cameras: nextCams,
          active_camera_id:
            prev.active_camera_id === selection.id ? (nextCams[0]?.id ?? null) : prev.active_camera_id,
        }
      })
      setSelection(null)
    }
  }, [readOnly, selection, draft.cameras.length, updateDraft, message])

  // 视口快捷键：W/E/R 变换、G 网格吸附、C 切换机位视图、Delete 删除选中对象
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'w') {
        setGizmoMode('translate')
      } else if (key === 'e') {
        setGizmoMode('rotate')
      } else if (key === 'r') {
        setGizmoMode('scale')
      } else if (key === 'g' && !readOnly) {
        updateDraft((prev) => ({ ...prev, grid_snap: !prev.grid_snap }))
      } else if (key === 'c') {
        setViewMode((prev) => (prev === 'free' ? 'camera' : 'free'))
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection && !readOnly) {
        e.preventDefault()
        handleDeleteSelection()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [readOnly, selection, updateDraft, handleDeleteSelection])

  const handleAddActor = () => {
    if (readOnly) return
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
    if (readOnly) return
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
    if (readOnly) return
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
    if (readOnly) return
    const apply = () => {
      const next = createDefaultStage3DSettings(presetKey)
      setDraft(next)
      setSelection(next.actors[0] ? { kind: 'actor', id: next.actors[0].id } : { kind: 'camera', id: next.cameras[0].id })
      setViewMode('free')
    }
    if (draft.actors.length > 0 || draft.props.length > 0) {
      modal.confirm({
        title: '切换舞台预设？',
        content: '将替换当前舞台中的角色人偶、道具与机位配置（保存前不会写入服务端）。',
        okText: '确认替换',
        cancelText: '取消',
        onOk: apply,
      })
    } else {
      apply()
    }
  }

  const handleSave = useCallback(
    async (forceOverwrite = false): Promise<{ ok: boolean; canvas?: CanvasDetail }> => {
      if (readOnly) return { ok: false }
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
        setDraft(sanitized)
        setSavedHash(canonicalJsonForHash(sanitized))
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
    [readOnly, draft, onSaveScene, node.id, message],
  )

  const handlePullLatest = () => {
    const latestStage = sanitizeStage3DSettings(node.settings.stage3d)
    setDraft(cloneStage3DSettings(latestStage))
    setSavedHash(canonicalJsonForHash(latestStage))
    setConflictNotice(null)
    message.success('已同步服务端最新 3D 舞台配置')
  }

  const runOffscreenRenderBatch = async (
    camerasToRender: Stage3DCamera[],
    outputMode: 'current_node' | 'new_node',
  ) => {
    if (readOnly || renderingText || saving) return
    if (camerasToRender.length === 0) return

    // 先确保最新舞台草稿已权威落库，保证后端指纹校验 100% 命中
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

        const rendered = await renderStage3DOffscreen(sanitized, cam.id, channel, stagePalette, abort.signal)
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
            ...(targetX !== undefined ? { target_x: targetX, target_y: targetY } : {}),
          },
          () => mountedRef.current && !abort.signal.aborted,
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
      if (mountedRef.current) setRenderingText(null)
    }
  }

  const handleRequestClose = () => {
    if (renderingText) {
      renderAbortRef.current?.abort()
    }
    if (isDirty && !readOnly) {
      modal.confirm({
        title: '有未保存的 3D 舞台修改',
        content: '直接关闭将丢弃未保存的摆姿与机位调整，确定关闭吗？',
        okText: '放弃修改并关闭',
        okType: 'danger',
        cancelText: '继续编辑',
        onOk: onClose,
      })
      return
    }
    onClose()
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
        <div style={{ fontWeight: 500 }}>{p.label}</div>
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
      onClick: () => activeCamera && void runOffscreenRenderBatch([activeCamera], 'new_node'),
    },
    {
      key: 'batch',
      label: `批量派生全部机位（${draft.cameras.length} 个）`,
      disabled: draft.cameras.length === 0,
      onClick: () => void runOffscreenRenderBatch(draft.cameras, 'new_node'),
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

  return (
    <Modal
      open
      centered
      width="min(1320px, 96vw)"
      className="drama-stage3d-modal"
      footer={null}
      destroyOnClose
      maskClosable={false}
      onCancel={handleRequestClose}
      title={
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
            3D-BOX · 程序化骨骼
          </Tag>
          {readOnly && <Tag color="default">只读预览</Tag>}
          {isDirty && !readOnly && <Tag color="warning">未保存修改</Tag>}
        </Space>
      }
    >
      <div className="drama-stage3d-shell">
        {/* 顶部工具栏 */}
        <div className="drama-stage3d-toolbar">
          <div className="drama-stage3d-toolbar-group">
            {!readOnly && (
              <Dropdown menu={{ items: scenePresetMenu }} trigger={['click']}>
                <Button size="small">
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
            {!readOnly && viewMode === 'free' && (
              <>
                <Segmented
                  size="small"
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
                  disabled={readOnly}
                  checked={draft.inject_spatial_prompt}
                  onChange={(checked) => updateDraft((p) => ({ ...p, inject_spatial_prompt: checked }))}
                />
              </Space>
            </Tooltip>
            {!readOnly && (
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
                  onClick={() => activeCamera && void runOffscreenRenderBatch([activeCamera], 'current_node')}
                >
                  渲染到本节点
                </Button>
                <Dropdown menu={{ items: deriveMenu }} trigger={['click']} disabled={Boolean(renderingText) || saving}>
                  <Button size="small">
                    派生图片节点 <DownOutlined />
                  </Button>
                </Dropdown>
              </>
            )}
          </div>
        </div>

        {activeConflictNotice && (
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
                  <UserOutlined /> 角色人偶 ({draft.actors.length}/{STAGE3D_MAX_ACTORS})
                </span>
                {!readOnly && (
                  <Button
                    size="small"
                    type="text"
                    icon={<PlusOutlined />}
                    disabled={draft.actors.length >= STAGE3D_MAX_ACTORS}
                    onClick={handleAddActor}
                  >
                    添加
                  </Button>
                )}
              </div>
              <div className="drama-stage3d-list">
                {draft.actors.map((actor) => {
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
                {draft.actors.length === 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>暂无角色，点击右上角添加</Typography.Text>
                )}
              </div>
            </div>

            <div>
              <div className="drama-stage3d-section-head">
                <span>3D-BOX 道具 ({draft.props.length}/{STAGE3D_MAX_PROPS})</span>
                {!readOnly && (
                  <Dropdown menu={{ items: propAddMenu }} trigger={['click']} disabled={draft.props.length >= STAGE3D_MAX_PROPS}>
                    <Button size="small" type="text" icon={<PlusOutlined />}>添加</Button>
                  </Dropdown>
                )}
              </div>
              <div className="drama-stage3d-list">
                {draft.props.map((prop) => {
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
                {draft.props.length === 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>暂无建筑道具</Typography.Text>
                )}
              </div>
            </div>

            <div>
              <div className="drama-stage3d-section-head">
                <span>
                  <CameraOutlined /> 虚拟机位 ({draft.cameras.length}/{STAGE3D_MAX_CAMERAS})
                </span>
                {!readOnly && (
                  <Dropdown menu={{ items: camAddMenu }} trigger={['click']} disabled={draft.cameras.length >= STAGE3D_MAX_CAMERAS}>
                    <Button size="small" type="text" icon={<PlusOutlined />}>添加</Button>
                  </Dropdown>
                )}
              </div>
              <div className="drama-stage3d-list">
                {draft.cameras.map((cam) => {
                  const isActive = cam.id === draft.active_camera_id
                  const selected = selection?.kind === 'camera' && selection.id === cam.id
                  return (
                    <div
                      key={cam.id}
                      className={`drama-stage3d-list-item${selected || isActive ? ' is-selected' : ''}`}
                      onClick={() => {
                        if (!readOnly) {
                          updateDraft((p) => ({ ...p, active_camera_id: cam.id }))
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
                              setDraft((p) => ({ ...p, active_camera_id: cam.id }))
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

          {/* 中央实时 WebGL 3D 视口 */}
          <div className="drama-stage3d-center">
            <Stage3DViewport
              settings={draft}
              selection={selection}
              viewMode={viewMode}
              gizmoMode={gizmoMode}
              readOnly={readOnly}
              palette={stagePalette}
              onSelect={setSelection}
              onCommitTransform={(target, patch) => {
                if (target.kind === 'actor') {
                  updateActor(target.id, (a) => ({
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
                  updateCamera(target.id, (c) => ({ ...c, position: patch.position! }))
                }
              }}
              onCommitCameraOrbit={(camId, position, target) => {
                updateCamera(camId, (c) => ({ ...c, position, target }))
              }}
            />
            <div className="drama-stage3d-viewport-hint">
              {viewMode === 'camera'
                ? '机位取景模式：拖拽旋转/右键平移/滚轮推进直接微调当前机位 · 按 C 返回自由视角'
                : '自由视角：左键拾取 · 拖拽旋转 · 右键平移 · W/E/R 变换 · G 吸附 · C 机位取景'}
            </div>
          </div>

          {/* 右栏：属性与骨骼摆姿检查器 */}
          <div className="drama-stage3d-inspector">
            {selectedActor && (
              <>
                <div className="drama-stage3d-section-head">
                  <span>角色人偶属性</span>
                  {!readOnly && (
                    <Popconfirm title="删除该角色人偶？" onConfirm={handleDeleteSelection}>
                      <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  )}
                </div>

                <div>
                  <span className="drama-stage3d-field-label">人偶名称</span>
                  <Input
                    size="small"
                    disabled={readOnly}
                    maxLength={40}
                    value={selectedActor.name}
                    onChange={(e) => {
                      const val = e.target.value
                      updateActor(selectedActor.id, (a) => ({ ...a, name: val }))
                    }}
                    onBlur={() => {
                      if (!selectedActor.name.trim()) {
                        updateActor(selectedActor.id, (a) => ({ ...a, name: '未命名角色' }))
                      }
                    }}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">绑定剧内角色</span>
                  <Select
                    size="small"
                    style={{ width: '100%' }}
                    disabled={readOnly}
                    value={selectedActor.character_id ?? 0}
                    options={characterOptions}
                    onChange={(val) => {
                      const charId = val > 0 ? val : null
                      const matched = sources?.characters?.find((c) => c.id === charId)
                      updateActor(selectedActor.id, (a) => ({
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
                          disabled={readOnly}
                          aria-label={c.label}
                          className={`drama-stage3d-swatch${selectedActor.color === c.key ? ' is-active' : ''}`}
                          style={{ background: stagePalette.actorColors[c.key] }}
                          onClick={() => updateActor(selectedActor.id, (a) => ({ ...a, color: c.key }))}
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
                    disabled={readOnly}
                    value={selectedActor.height_scale}
                    onChange={(v) => updateActor(selectedActor.id, (a) => ({ ...a, height_scale: v }))}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">位置 X / Y / Z 与朝向角 (°)</span>
                  <div className="drama-stage3d-vec3-grid">
                    {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                      <InputNumber
                        key={axis}
                        size="small"
                        disabled={readOnly}
                        step={0.25}
                        min={idx === 1 ? -5 : -50}
                        max={idx === 1 ? 20 : 50}
                        prefix={axis}
                        value={selectedActor.position[idx]}
                        onChange={(val) => {
                          if (typeof val !== 'number') return
                          updateActor(selectedActor.id, (a) => {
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
                      disabled={readOnly}
                      value={selectedActor.rotation_y}
                      onChange={(v) => updateActor(selectedActor.id, (a) => ({ ...a, rotation_y: v }))}
                    />
                  </div>
                </div>

                <div className="drama-stage3d-pose-grid">
                  <div>
                    <span className="drama-stage3d-field-label">左手道具</span>
                    <Select
                      size="small"
                      style={{ width: '100%' }}
                      disabled={readOnly}
                      value={selectedActor.left_hand_prop}
                      options={STAGE3D_HAND_PROP_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
                      onChange={(v) => updateActor(selectedActor.id, (a) => ({ ...a, left_hand_prop: v }))}
                    />
                  </div>
                  <div>
                    <span className="drama-stage3d-field-label">右手道具</span>
                    <Select
                      size="small"
                      style={{ width: '100%' }}
                      disabled={readOnly}
                      value={selectedActor.right_hand_prop}
                      options={STAGE3D_HAND_PROP_OPTIONS.map((o) => ({ value: o.key, label: o.label }))}
                      onChange={(v) => updateActor(selectedActor.id, (a) => ({ ...a, right_hand_prop: v }))}
                    />
                  </div>
                </div>

                <div>
                  <div className="drama-stage3d-section-head" style={{ marginBottom: 6 }}>
                    <span>电影动作预设</span>
                    {!readOnly && (
                      <Space size={2}>
                        <Tooltip title="左右镜像当前姿态（同步互换左右手持物）">
                          <Button
                            size="small"
                            type="text"
                            icon={<SwapOutlined />}
                            onClick={() =>
                              updateActor(selectedActor.id, (a) => ({
                                ...a,
                                pose_preset: 'custom',
                                joints: mirrorPoseJoints(a.joints),
                                left_hand_prop: a.right_hand_prop,
                                right_hand_prop: a.left_hand_prop,
                              }))
                            }
                          >
                            镜像
                          </Button>
                        </Tooltip>
                        <Tooltip title="重置为自然站立">
                          <Button
                            size="small"
                            type="text"
                            icon={<ReloadOutlined />}
                            onClick={() =>
                              updateActor(selectedActor.id, (a) => ({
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
                  <div className="drama-stage3d-pose-grid">
                    {STAGE3D_POSE_PRESETS.map((preset) => (
                      <Button
                        key={preset.key}
                        size="small"
                        disabled={readOnly}
                        type={selectedActor.pose_preset === preset.key ? 'primary' : 'default'}
                        onClick={() =>
                          updateActor(selectedActor.id, (a) => ({
                            ...a,
                            pose_preset: preset.key,
                            joints: { ...preset.joints },
                          }))
                        }
                      >
                        {preset.label}
                      </Button>
                    ))}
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
                          disabled={readOnly}
                          value={selectedActor.joints[c.key]}
                          onChange={(val) =>
                            updateActor(selectedActor.id, (a) => ({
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
                  {!readOnly && (
                    <Space size={2}>
                      <Tooltip title="复制道具">
                        <Button
                          size="small"
                          type="text"
                          icon={<CopyOutlined />}
                          disabled={draft.props.length >= STAGE3D_MAX_PROPS}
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
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    </Space>
                  )}
                </div>

                <div>
                  <span className="drama-stage3d-field-label">名称</span>
                  <Input
                    size="small"
                    disabled={readOnly}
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
                    disabled={readOnly}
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
                          disabled={readOnly}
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
                  <span>虚拟机位参数</span>
                  {!readOnly && draft.cameras.length > 1 && (
                    <Popconfirm title="删除该虚拟机位？" onConfirm={handleDeleteSelection}>
                      <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  )}
                </div>

                <div>
                  <span className="drama-stage3d-field-label">机位名称</span>
                  <Input
                    size="small"
                    disabled={readOnly}
                    maxLength={40}
                    value={activeInspectorCamera.name}
                    onChange={(e) => updateCamera(activeInspectorCamera.id, (c) => ({ ...c, name: e.target.value }))}
                  />
                </div>

                <div>
                  <span className="drama-stage3d-field-label">输出画幅比例</span>
                  <Segmented
                    size="small"
                    block
                    disabled={readOnly}
                    value={activeInspectorCamera.aspect_ratio}
                    options={[
                      { label: '16:9 横屏', value: '16:9' },
                      { label: '9:16 竖屏', value: '9:16' },
                      { label: '1:1 方图', value: '1:1' },
                    ]}
                    onChange={(v) =>
                      updateCamera(activeInspectorCamera.id, (c) => ({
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
                    disabled={readOnly}
                    value={activeInspectorCamera.focal_mm}
                    onChange={(v) => updateCamera(activeInspectorCamera.id, (c) => ({ ...c, focal_mm: v }))}
                  />
                  <Space size={4} wrap>
                    {FOCAL_QUICK_STOPS.map((mm) => (
                      <Button
                        key={mm}
                        size="small"
                        disabled={readOnly}
                        type={Math.round(activeInspectorCamera.focal_mm) === mm ? 'primary' : 'default'}
                        onClick={() => updateCamera(activeInspectorCamera.id, (c) => ({ ...c, focal_mm: mm }))}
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
                    disabled={readOnly}
                    placeholder="一键套用常用机位角度"
                    value={undefined}
                    options={STAGE3D_CAMERA_PRESETS.map((p) => ({
                      value: p.key,
                      label: `${p.label}（${p.focal_mm}mm · ${p.aspect_ratio}）`,
                    }))}
                    onChange={(presetKey) => {
                      const preset = STAGE3D_CAMERA_PRESETS.find((p) => p.key === presetKey)
                      if (!preset) return
                      updateCamera(activeInspectorCamera.id, (c) => ({
                        ...c,
                        position: [...preset.position] as Vec3,
                        target: [...preset.target] as Vec3,
                        focal_mm: preset.focal_mm,
                        aspect_ratio: preset.aspect_ratio,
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
                          disabled={readOnly}
                          min={-80}
                          max={80}
                          step={0.25}
                          prefix={axis}
                          value={activeInspectorCamera[row.field][idx]}
                          onChange={(val) => {
                            if (typeof val !== 'number') return
                            updateCamera(activeInspectorCamera.id, (c) => {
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
                  {draft.inject_spatial_prompt ? '已开启注入' : '已关闭注入'}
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
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {renderingText
              ? renderingText
              : `当前激活机位：${activeCamera?.name ?? '-'}（${Math.round(activeCamera?.focal_mm ?? 50)}mm · ${activeCamera?.aspect_ratio ?? '16:9'}） · 输出通道：${channel === 'depth' ? '线性深度图 Depth' : '柔和素模 Clay'}`}
          </Typography.Text>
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
    </Modal>
  )
}

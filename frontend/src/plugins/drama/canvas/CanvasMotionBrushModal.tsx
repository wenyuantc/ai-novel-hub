/** 首帧运动轨迹笔刷弹窗（独立 React.lazy 分包）：1–6 组运动主体涂抹选区 + 三次贝塞尔轨迹 + 静止锁区 + 光点预览。 */

import {
  ClearOutlined,
  DeleteOutlined,
  EditOutlined,
  LockOutlined,
  NodeIndexOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RedoOutlined,
  UndoOutlined,
} from '@ant-design/icons'
import { Alert, Button, Modal, Radio, Slider, Space, Tag, Tooltip, Typography } from 'antd'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { buildUrl } from '../../../api/client'
import { usePalette } from '../../../theme/usePalette'
import {
  MOTION_BRUSH_MAX_RADIUS,
  MOTION_BRUSH_MAX_REGIONS,
  MOTION_BRUSH_MAX_STROKES,
  MOTION_BRUSH_MAX_TOTAL_POINTS,
  MOTION_BRUSH_MAX_TRAJECTORY_POINTS,
  MOTION_BRUSH_MIN_RADIUS,
  appendTrajectoryPointWithSmoothHandle,
  buildBezierSvgPath,
  clientToNormalized,
  cloneMotionBrushSettings,
  computeContainedImageRect,
  countMotionBrushPoints,
  normalizedToLocal,
  sampleBezierNormalized,
  thinStrokePoints,
  validateMotionBrushDraft,
  type ContainedImageRect,
} from './motionBrush'
import type {
  CanvasMotionBrushRegion,
  CanvasMotionBrushSettings,
  CanvasMotionBrushStroke,
} from './types'
import './CanvasMotionBrushModal.css'

type ToolMode = 'brush' | 'trajectory' | 'static'

type DragHandleState =
  | { kind: 'anchor'; regionId: string; pointIdx: number }
  | { kind: 'cp_in'; regionId: string; pointIdx: number }
  | { kind: 'cp_out'; regionId: string; pointIdx: number }

export interface CanvasMotionBrushModalProps {
  open: boolean
  firstFrameObjectId: string | null
  initialValue?: CanvasMotionBrushSettings | null
  canEdit: boolean
  onCancel: () => void
  onSave: (value: CanvasMotionBrushSettings | undefined) => void
}

const MAX_LOCAL_HISTORY = 40

function makeInitialDraft(initialValue?: CanvasMotionBrushSettings | null): CanvasMotionBrushSettings {
  if (initialValue && initialValue.regions.length > 0) {
    return cloneMotionBrushSettings(initialValue)
  }
  return {
    regions: [
      {
        id: 'r1',
        color_index: 0,
        mask_strokes: [],
        trajectory: [],
      },
    ],
    static_strokes: [],
  }
}

function nextRegionMeta(regions: readonly CanvasMotionBrushRegion[]): { id: string; color_index: number } {
  const usedIds = new Set(regions.map((r) => r.id))
  let num = 1
  while (usedIds.has(`r${num}`)) num += 1
  const usedColors = new Set(regions.map((r) => r.color_index))
  let colorIndex = 0
  for (let i = 0; i < MOTION_BRUSH_MAX_REGIONS; i += 1) {
    if (!usedColors.has(i)) {
      colorIndex = i
      break
    }
  }
  return { id: `r${num}`, color_index: colorIndex }
}

export default function CanvasMotionBrushModal({
  open,
  firstFrameObjectId,
  initialValue,
  canEdit,
  onCancel,
  onSave,
}: CanvasMotionBrushModalProps) {
  const palette = usePalette()
  const brushPalette = palette.canvasMotionBrush

  const [draft, setDraft] = useState<CanvasMotionBrushSettings>(() => makeInitialDraft(initialValue))
  const [undoStack, setUndoStack] = useState<CanvasMotionBrushSettings[]>([])
  const [redoStack, setRedoStack] = useState<CanvasMotionBrushSettings[]>([])
  const [activeRegionId, setActiveRegionId] = useState<string>(
    () => makeInitialDraft(initialValue).regions[0]?.id ?? 'r1',
  )
  const [tool, setTool] = useState<ToolMode>('brush')
  const [brushRadius, setBrushRadius] = useState<number>(0.045)
  const [playing, setPlaying] = useState<boolean>(false)
  const [playProgress, setPlayProgress] = useState<number>(0)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 640, height: 460 })
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number }>({ width: 1280, height: 720 })

  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const liveStrokeRef = useRef<{ mode: 'brush' | 'static'; points: Array<[number, number]> } | null>(null)
  const dragHandleRef = useRef<DragHandleState | null>(null)
  const dragSnapshotRef = useRef<CanvasMotionBrushSettings | null>(null)
  const [liveStrokeTick, setLiveStrokeTick] = useState(0)

  const mediaUrl = useMemo(
    () => (firstFrameObjectId ? buildUrl(`/media/${encodeURIComponent(firstFrameObjectId)}`) : null),
    [firstFrameObjectId],
  )

  const imageRect: ContainedImageRect = useMemo(
    () => computeContainedImageRect(stageSize.width, stageSize.height, naturalSize.width, naturalSize.height),
    [stageSize.width, stageSize.height, naturalSize.width, naturalSize.height],
  )

  const commitDraft = useCallback((next: CanvasMotionBrushSettings) => {
    setDraft((prev) => {
      setUndoStack((stack) => [...stack.slice(-(MAX_LOCAL_HISTORY - 1)), cloneMotionBrushSettings(prev)])
      setRedoStack([])
      return next
    })
  }, [])

  const handleUndo = useCallback(() => {
    if (!canEdit) return
    setUndoStack((stack) => {
      if (stack.length === 0) return stack
      const previous = stack[stack.length - 1]
      setDraft((cur) => {
        setRedoStack((r) => [...r.slice(-(MAX_LOCAL_HISTORY - 1)), cloneMotionBrushSettings(cur)])
        return cloneMotionBrushSettings(previous)
      })
      return stack.slice(0, -1)
    })
  }, [canEdit])

  const handleRedo = useCallback(() => {
    if (!canEdit) return
    setRedoStack((stack) => {
      if (stack.length === 0) return stack
      const restored = stack[stack.length - 1]
      setDraft((cur) => {
        setUndoStack((u) => [...u.slice(-(MAX_LOCAL_HISTORY - 1)), cloneMotionBrushSettings(cur)])
        return cloneMotionBrushSettings(restored)
      })
      return stack.slice(0, -1)
    })
  }, [canEdit])

  // 弹窗局部快捷键（Ctrl/Cmd+Z 撤销、Shift+Z/Y 重做）
  useEffect(() => {
    if (!open || !canEdit) return
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey
      if (!mod) return
      const k = event.key.toLowerCase()
      if (k === 'z' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        handleUndo()
      } else if ((k === 'z' && event.shiftKey) || k === 'y') {
        event.preventDefault()
        event.stopPropagation()
        handleRedo()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, canEdit, handleUndo, handleRedo])

  // 监测舞台尺寸变化以精准对齐蒙版与 SVG 轨迹
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height })
      }
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [open])

  // 轨迹光点播放预览动画
  useEffect(() => {
    if (!playing) return
    let rafId = 0
    let startTs = 0
    const durationMs = 2400
    const step = (ts: number) => {
      if (!startTs) startTs = ts
      const p = ((ts - startTs) % durationMs) / durationMs
      setPlayProgress(p)
      rafId = window.requestAnimationFrame(step)
    }
    rafId = window.requestAnimationFrame(step)
    return () => window.cancelAnimationFrame(rafId)
  }, [playing])

  // 渲染 2D Canvas 蒙版层（高 DPI 缩放）
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.round(stageSize.width))
    const h = Math.max(1, Math.round(stageSize.height))
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    const minDim = Math.min(imageRect.width, imageRect.height)
    const drawStrokes = (strokes: readonly CanvasMotionBrushStroke[], strokeColor: string, alpha: number) => {
      if (strokes.length === 0 || minDim <= 0) return
      ctx.save()
      ctx.globalAlpha = alpha
      ctx.strokeStyle = strokeColor
      ctx.fillStyle = strokeColor
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      for (const stroke of strokes) {
        const radiusPx = Math.max(2, stroke.radius * minDim)
        if (stroke.points.length === 1) {
          const [px, py] = normalizedToLocal(stroke.points[0][0], stroke.points[0][1], imageRect)
          ctx.beginPath()
          ctx.arc(px, py, radiusPx, 0, Math.PI * 2)
          ctx.fill()
        } else if (stroke.points.length > 1) {
          ctx.lineWidth = radiusPx * 2
          ctx.beginPath()
          const [sx, sy] = normalizedToLocal(stroke.points[0][0], stroke.points[0][1], imageRect)
          ctx.moveTo(sx, sy)
          for (let i = 1; i < stroke.points.length; i += 1) {
            const [px, py] = normalizedToLocal(stroke.points[i][0], stroke.points[i][1], imageRect)
            ctx.lineTo(px, py)
          }
          ctx.stroke()
        }
      }
      ctx.restore()
    }

    // 1) 静止锁定区
    const staticStrokes: CanvasMotionBrushStroke[] = [...(draft.static_strokes ?? [])]
    if (liveStrokeRef.current?.mode === 'static' && liveStrokeRef.current.points.length > 0) {
      staticStrokes.push({ radius: brushRadius, points: liveStrokeRef.current.points })
    }
    drawStrokes(staticStrokes, brushPalette.staticStroke, 0.42)

    // 2) 各运动主体选区
    for (const region of draft.regions) {
      const color = brushPalette.regions[region.color_index % brushPalette.regions.length]
      const isSelected = region.id === activeRegionId
      const regionStrokes: CanvasMotionBrushStroke[] = [...region.mask_strokes]
      if (
        isSelected &&
        liveStrokeRef.current?.mode === 'brush' &&
        liveStrokeRef.current.points.length > 0
      ) {
        regionStrokes.push({ radius: brushRadius, points: liveStrokeRef.current.points })
      }
      drawStrokes(regionStrokes, color, isSelected ? 0.42 : 0.24)
    }
  }, [draft, activeRegionId, brushPalette, brushRadius, imageRect, stageSize, liveStrokeTick])

  const activeRegion = useMemo(
    () => draft.regions.find((r) => r.id === activeRegionId) ?? draft.regions[0] ?? null,
    [draft.regions, activeRegionId],
  )

  const localPointFromEvent = (event: ReactPointerEvent<SVGSVGElement>): [number, number] | null => {
    const el = stageRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const lx = event.clientX - rect.left
    const ly = event.clientY - rect.top
    if (
      lx < imageRect.left ||
      lx > imageRect.left + imageRect.width ||
      ly < imageRect.top ||
      ly > imageRect.top + imageRect.height
    ) {
      return null
    }
    return clientToNormalized(lx, ly, imageRect)
  }

  const handleStagePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!canEdit || event.button !== 0) return
    const norm = localPointFromEvent(event)
    if (!norm) return
    if (tool === 'trajectory') {
      if (!activeRegion) return
      if (activeRegion.trajectory.length >= MOTION_BRUSH_MAX_TRAJECTORY_POINTS) return
      const next = cloneMotionBrushSettings(draft)
      const target = next.regions.find((r) => r.id === activeRegion.id)
      if (!target) return
      target.trajectory = appendTrajectoryPointWithSmoothHandle(target.trajectory, norm[0], norm[1])
      commitDraft(next)
      return
    }
    if (tool === 'brush' && !activeRegion) return
    event.currentTarget.setPointerCapture(event.pointerId)
    liveStrokeRef.current = { mode: tool === 'static' ? 'static' : 'brush', points: [norm] }
    setLiveStrokeTick((t) => t + 1)
  }

  const handleStagePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!canEdit) return
    if (dragHandleRef.current) {
      const el = stageRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const norm = clientToNormalized(event.clientX - rect.left, event.clientY - rect.top, imageRect)
      const drag = dragHandleRef.current
      setDraft((prev) => {
        const next = cloneMotionBrushSettings(prev)
        const region = next.regions.find((r) => r.id === drag.regionId)
        const pt = region?.trajectory[drag.pointIdx]
        if (!pt) return prev
        if (drag.kind === 'anchor') {
          const dx = norm[0] - pt.x
          const dy = norm[1] - pt.y
          pt.x = norm[0]
          pt.y = norm[1]
          if (pt.cp_in) {
            pt.cp_in = [
              Math.max(0, Math.min(1, Math.round((pt.cp_in[0] + dx) * 10000) / 10000)),
              Math.max(0, Math.min(1, Math.round((pt.cp_in[1] + dy) * 10000) / 10000)),
            ]
          }
          if (pt.cp_out) {
            pt.cp_out = [
              Math.max(0, Math.min(1, Math.round((pt.cp_out[0] + dx) * 10000) / 10000)),
              Math.max(0, Math.min(1, Math.round((pt.cp_out[1] + dy) * 10000) / 10000)),
            ]
          }
        } else if (drag.kind === 'cp_in') {
          pt.cp_in = norm
        } else {
          pt.cp_out = norm
        }
        return next
      })
      return
    }
    if (!liveStrokeRef.current) return
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const norm = clientToNormalized(event.clientX - rect.left, event.clientY - rect.top, imageRect)
    const pts = liveStrokeRef.current.points
    const prev = pts[pts.length - 1]
    if (!prev || Math.hypot(norm[0] - prev[0], norm[1] - prev[1]) >= 0.006) {
      pts.push(norm)
      setLiveStrokeTick((t) => t + 1)
    }
  }

  const finishPointerInteraction = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (dragHandleRef.current) {
      if (dragSnapshotRef.current) {
        const snap = dragSnapshotRef.current
        setUndoStack((u) => [...u.slice(-(MAX_LOCAL_HISTORY - 1)), snap])
        setRedoStack([])
        dragSnapshotRef.current = null
      }
      dragHandleRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      return
    }
    const live = liveStrokeRef.current
    liveStrokeRef.current = null
    if (!live || live.points.length === 0) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const thinned = thinStrokePoints(live.points)
    if (thinned.length === 0) return
    const stroke: CanvasMotionBrushStroke = {
      radius: Math.round(brushRadius * 1000) / 1000,
      points: thinned,
    }
    const next = cloneMotionBrushSettings(draft)
    if (live.mode === 'static') {
      const list = next.static_strokes ?? []
      if (list.length < MOTION_BRUSH_MAX_STROKES) {
        next.static_strokes = [...list, stroke]
        commitDraft(next)
      }
    } else if (activeRegion) {
      const target = next.regions.find((r) => r.id === activeRegion.id)
      if (target && target.mask_strokes.length < MOTION_BRUSH_MAX_STROKES) {
        target.mask_strokes.push(stroke)
        commitDraft(next)
      }
    }
    setLiveStrokeTick((t) => t + 1)
  }

  const startHandleDrag = (
    event: ReactPointerEvent<SVGCircleElement>,
    drag: DragHandleState,
  ) => {
    if (!canEdit) return
    event.stopPropagation()
    dragSnapshotRef.current = cloneMotionBrushSettings(draft)
    dragHandleRef.current = drag
    const svg = event.currentTarget.ownerSVGElement
    if (svg) svg.setPointerCapture(event.pointerId)
  }

  const handleAddRegion = () => {
    if (!canEdit || draft.regions.length >= MOTION_BRUSH_MAX_REGIONS) return
    const meta = nextRegionMeta(draft.regions)
    const next = cloneMotionBrushSettings(draft)
    next.regions.push({
      id: meta.id,
      color_index: meta.color_index,
      mask_strokes: [],
      trajectory: [],
    })
    commitDraft(next)
    setActiveRegionId(meta.id)
    setTool('brush')
  }

  const handleDeleteRegion = (id: string) => {
    if (!canEdit) return
    const next = cloneMotionBrushSettings(draft)
    next.regions = next.regions.filter((r) => r.id !== id)
    commitDraft(next)
    if (activeRegionId === id) {
      setActiveRegionId(next.regions[0]?.id ?? '')
    }
  }

  const handleClearRegionStrokes = (id: string) => {
    if (!canEdit) return
    const next = cloneMotionBrushSettings(draft)
    const target = next.regions.find((r) => r.id === id)
    if (!target) return
    target.mask_strokes = []
    commitDraft(next)
  }

  const handleClearRegionTrajectory = (id: string) => {
    if (!canEdit) return
    const next = cloneMotionBrushSettings(draft)
    const target = next.regions.find((r) => r.id === id)
    if (!target) return
    target.trajectory = []
    commitDraft(next)
  }

  const handleClearStatic = () => {
    if (!canEdit) return
    const next = cloneMotionBrushSettings(draft)
    next.static_strokes = []
    commitDraft(next)
  }

  const handleClearAll = () => {
    if (!canEdit) return
    commitDraft({
      regions: [{ id: 'r1', color_index: 0, mask_strokes: [], trajectory: [] }],
      static_strokes: [],
    })
    setActiveRegionId('r1')
  }

  // 过滤掉完全空白的占位组后校验可保存性
  const cleanedForSave = useMemo<CanvasMotionBrushSettings>(() => {
    const nonEmptyRegions = draft.regions.filter(
      (r) => r.mask_strokes.length > 0 || r.trajectory.length > 0,
    )
    return {
      regions: nonEmptyRegions,
      static_strokes: draft.static_strokes ?? [],
    }
  }, [draft])

  const validationErrors = useMemo(() => validateMotionBrushDraft(cleanedForSave), [cleanedForSave])
  const totalPoints = useMemo(() => countMotionBrushPoints(cleanedForSave), [cleanedForSave])

  // 计算每条完整轨迹的预览采样点（用于播放光点动画）
  const previewSamples = useMemo(() => {
    const map = new Map<string, Array<[number, number]>>()
    for (const region of draft.regions) {
      if (region.trajectory.length >= 2) {
        map.set(region.id, sampleBezierNormalized(region.trajectory, 48))
      }
    }
    return map
  }, [draft.regions])

  const handleConfirm = () => {
    if (!canEdit) {
      onCancel()
      return
    }
    if (cleanedForSave.regions.length === 0) {
      onSave(undefined)
      return
    }
    if (validationErrors.length > 0) return
    onSave(cloneMotionBrushSettings(cleanedForSave))
  }

  return (
    <Modal
      open={open}
      title="首帧运动轨迹笔刷（Motion Brush）"
      width={1060}
      destroyOnHidden
      onCancel={onCancel}
      footer={
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已记录坐标点：{totalPoints} / {MOTION_BRUSH_MAX_TOTAL_POINTS} · 归一化坐标自适应首帧分辨率
          </Typography.Text>
          <Space>
            <Button onClick={onCancel}>{canEdit ? '取消' : '关闭'}</Button>
            {canEdit && (
              <Button
                type="primary"
                disabled={validationErrors.length > 0}
                onClick={handleConfirm}
              >
                {cleanedForSave.regions.length === 0 ? '清除节点笔刷' : '应用到视频节点'}
              </Button>
            )}
          </Space>
        </Space>
      }
    >
      {!mediaUrl && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="当前视频节点尚未连接就绪的首帧图片（first_frame），当前仅可在空白参考框中预览或清除已有轨迹。"
        />
      )}

      {validationErrors.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="保存前请补齐以下内容"
          description={validationErrors.join('；')}
        />
      )}

      <div className="canvas-motion-brush-layout">
        <div className="canvas-motion-brush-stage-col">
          <div className="canvas-motion-brush-toolbar">
            <Radio.Group
              size="small"
              optionType="button"
              buttonStyle="solid"
              disabled={!canEdit}
              value={tool}
              onChange={(e) => setTool(e.target.value as ToolMode)}
            >
              <Radio.Button value="brush">
                <EditOutlined /> 涂抹主体区域
              </Radio.Button>
              <Radio.Button value="trajectory">
                <NodeIndexOutlined /> 绘制贝塞尔轨迹
              </Radio.Button>
              <Radio.Button value="static">
                <LockOutlined /> 静止锁定区
              </Radio.Button>
            </Radio.Group>

            <Space size={6}>
              <Tooltip title={playing ? '停止轨迹光点预览' : '沿贝塞尔路径预览运动节奏'}>
                <Button
                  size="small"
                  icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
                  disabled={previewSamples.size === 0}
                  onClick={() => setPlaying((p) => !p)}
                >
                  {playing ? '停止预览' : '预览轨迹'}
                </Button>
              </Tooltip>
              {canEdit && (
                <>
                  <Tooltip title="撤销（Ctrl/Cmd+Z）">
                    <Button
                      size="small"
                      icon={<UndoOutlined />}
                      disabled={undoStack.length === 0}
                      onClick={handleUndo}
                    />
                  </Tooltip>
                  <Tooltip title="重做（Ctrl/Cmd+Shift+Z）">
                    <Button
                      size="small"
                      icon={<RedoOutlined />}
                      disabled={redoStack.length === 0}
                      onClick={handleRedo}
                    />
                  </Tooltip>
                  <Tooltip title="清空全部选区与轨迹">
                    <Button size="small" danger icon={<ClearOutlined />} onClick={handleClearAll}>
                      清空
                    </Button>
                  </Tooltip>
                </>
              )}
            </Space>
          </div>

          <div
            ref={stageRef}
            className={`canvas-motion-brush-stage${tool === 'trajectory' ? ' is-trajectory' : ' is-brush'}`}
            style={{
              background: brushPalette.stageBg,
              borderColor: brushPalette.stageBorder,
            }}
          >
            {mediaUrl && (
              <img
                src={mediaUrl}
                alt="视频首帧底图"
                className="canvas-motion-brush-img"
                draggable={false}
                onLoad={(event) => {
                  const img = event.currentTarget
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
                  }
                }}
              />
            )}
            <canvas ref={canvasRef} className="canvas-motion-brush-canvas" />
            <svg
              className="canvas-motion-brush-svg"
              viewBox={`0 0 ${Math.max(1, stageSize.width)} ${Math.max(1, stageSize.height)}`}
              onPointerDown={handleStagePointerDown}
              onPointerMove={handleStagePointerMove}
              onPointerUp={finishPointerInteraction}
              onPointerCancel={finishPointerInteraction}
            >
              <defs>
                {brushPalette.regions.map((color, idx) => (
                  <marker
                    key={idx}
                    id={`mb-arrow-${idx}`}
                    viewBox="0 0 10 10"
                    refX="7"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill={color} />
                  </marker>
                ))}
              </defs>

              {draft.regions.map((region) => {
                const colorIdx = region.color_index % brushPalette.regions.length
                const color = brushPalette.regions[colorIdx]
                const isActive = region.id === activeRegion?.id
                const pathD = buildBezierSvgPath(region.trajectory, imageRect)
                const samples = previewSamples.get(region.id)
                const playPt =
                  playing && samples && samples.length > 0
                    ? samples[Math.min(samples.length - 1, Math.floor(playProgress * samples.length))]
                    : null

                return (
                  <g key={region.id} opacity={isActive ? 1 : 0.65}>
                    {pathD && (
                      <>
                        <path
                          d={pathD}
                          fill="none"
                          stroke={brushPalette.curveOutline}
                          strokeWidth={isActive ? 6 : 4}
                          strokeLinecap="round"
                        />
                        <path
                          d={pathD}
                          fill="none"
                          stroke={color}
                          strokeWidth={isActive ? 3.2 : 2.2}
                          strokeLinecap="round"
                          markerEnd={`url(#mb-arrow-${colorIdx})`}
                        />
                      </>
                    )}

                    {/* 控制柄连线与拖拽点（仅激活组显示控制柄细节，避免多组重叠杂乱） */}
                    {isActive &&
                      region.trajectory.map((pt, idx) => {
                        const [ax, ay] = normalizedToLocal(pt.x, pt.y, imageRect)
                        const cpInLocal = pt.cp_in ? normalizedToLocal(pt.cp_in[0], pt.cp_in[1], imageRect) : null
                        const cpOutLocal = pt.cp_out ? normalizedToLocal(pt.cp_out[0], pt.cp_out[1], imageRect) : null
                        return (
                          <g key={`${region.id}-pt-${idx}`}>
                            {cpInLocal && (
                              <>
                                <line
                                  x1={ax}
                                  y1={ay}
                                  x2={cpInLocal[0]}
                                  y2={cpInLocal[1]}
                                  stroke={color}
                                  strokeWidth={1.2}
                                  strokeDasharray="3 3"
                                />
                                <circle
                                  cx={cpInLocal[0]}
                                  cy={cpInLocal[1]}
                                  r={4.5}
                                  fill={brushPalette.handleFill}
                                  stroke={color}
                                  strokeWidth={1.8}
                                  className="canvas-motion-brush-handle"
                                  onPointerDown={(e) =>
                                    startHandleDrag(e, { kind: 'cp_in', regionId: region.id, pointIdx: idx })
                                  }
                                />
                              </>
                            )}
                            {cpOutLocal && (
                              <>
                                <line
                                  x1={ax}
                                  y1={ay}
                                  x2={cpOutLocal[0]}
                                  y2={cpOutLocal[1]}
                                  stroke={color}
                                  strokeWidth={1.2}
                                  strokeDasharray="3 3"
                                />
                                <circle
                                  cx={cpOutLocal[0]}
                                  cy={cpOutLocal[1]}
                                  r={4.5}
                                  fill={brushPalette.handleFill}
                                  stroke={color}
                                  strokeWidth={1.8}
                                  className="canvas-motion-brush-handle"
                                  onPointerDown={(e) =>
                                    startHandleDrag(e, { kind: 'cp_out', regionId: region.id, pointIdx: idx })
                                  }
                                />
                              </>
                            )}
                            <circle
                              cx={ax}
                              cy={ay}
                              r={6.5}
                              fill={idx === 0 ? color : brushPalette.handleFill}
                              stroke={idx === 0 ? brushPalette.handleFill : color}
                              strokeWidth={2.2}
                              className="canvas-motion-brush-handle"
                              onPointerDown={(e) =>
                                startHandleDrag(e, { kind: 'anchor', regionId: region.id, pointIdx: idx })
                              }
                            />
                          </g>
                        )
                      })}

                    {/* 动态预览光点 */}
                    {playPt && (() => {
                      const [lx, ly] = normalizedToLocal(playPt[0], playPt[1], imageRect)
                      return (
                        <g>
                          <circle cx={lx} cy={ly} r={10} fill={brushPalette.playheadHalo} />
                          <circle cx={lx} cy={ly} r={5.5} fill={brushPalette.playheadDot} stroke={color} strokeWidth={2.5} />
                        </g>
                      )
                    })()}
                  </g>
                )
              })}
            </svg>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            操作提示：先用「涂抹主体区域」画出需要移动的物体，再切到「绘制贝塞尔轨迹」依次点击添加路径锚点，可拖动空心控制柄调整弧度；可用「静止锁定区」固定背景。
          </Typography.Text>
        </div>

        <div className="canvas-motion-brush-sidebar">
          <div className="canvas-motion-brush-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                画笔半径
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {(brushRadius * 100).toFixed(1)}%
              </Typography.Text>
            </div>
            <Slider
              min={MOTION_BRUSH_MIN_RADIUS}
              max={MOTION_BRUSH_MAX_RADIUS}
              step={0.005}
              disabled={!canEdit || tool === 'trajectory'}
              value={brushRadius}
              onChange={(val) => setBrushRadius(val)}
            />
          </div>

          <div className="canvas-motion-brush-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                运动主体组（{draft.regions.length}/{MOTION_BRUSH_MAX_REGIONS}）
              </Typography.Text>
              {canEdit && (
                <Button
                  size="small"
                  type="link"
                  icon={<PlusOutlined />}
                  disabled={draft.regions.length >= MOTION_BRUSH_MAX_REGIONS}
                  onClick={handleAddRegion}
                >
                  新增主体
                </Button>
              )}
            </div>
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              {draft.regions.map((region, idx) => {
                const color = brushPalette.regions[region.color_index % brushPalette.regions.length]
                const isActive = region.id === activeRegion?.id
                return (
                  <div
                    key={region.id}
                    className={`canvas-motion-brush-region-item${isActive ? ' is-active' : ''}`}
                    onClick={() => setActiveRegionId(region.id)}
                  >
                    <Space size={8} align="center" style={{ minWidth: 0 }}>
                      <span className="canvas-motion-brush-swatch" style={{ background: color }} />
                      <div style={{ minWidth: 0 }}>
                        <Typography.Text strong style={{ fontSize: 12, display: 'block' }}>
                          主体 #{idx + 1}
                        </Typography.Text>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          选区 {region.mask_strokes.length} 笔 · 轨迹 {region.trajectory.length} 点
                        </Typography.Text>
                      </div>
                    </Space>
                    {canEdit && (
                      <Space size={2} onClick={(e) => e.stopPropagation()}>
                        <Tooltip title="清除本组选区">
                          <Button
                            size="small"
                            type="text"
                            disabled={region.mask_strokes.length === 0}
                            onClick={() => handleClearRegionStrokes(region.id)}
                          >
                            清区
                          </Button>
                        </Tooltip>
                        <Tooltip title="清除本组轨迹">
                          <Button
                            size="small"
                            type="text"
                            disabled={region.trajectory.length === 0}
                            onClick={() => handleClearRegionTrajectory(region.id)}
                          >
                            清轨
                          </Button>
                        </Tooltip>
                        {draft.regions.length > 1 && (
                          <Button
                            size="small"
                            type="text"
                            danger
                            icon={<DeleteOutlined />}
                            aria-label={`删除主体 #${idx + 1}`}
                            onClick={() => handleDeleteRegion(region.id)}
                          />
                        )}
                      </Space>
                    )}
                  </div>
                )
              })}
            </Space>
          </div>

          <div className="canvas-motion-brush-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Space size={6}>
                <Typography.Text strong style={{ fontSize: 13 }}>
                  静止锁定区
                </Typography.Text>
                <Tag bordered={false} style={{ marginInlineEnd: 0 }}>
                  {draft.static_strokes?.length ?? 0} 笔
                </Tag>
              </Space>
              {canEdit && (draft.static_strokes?.length ?? 0) > 0 && (
                <Button size="small" type="link" danger onClick={handleClearStatic}>
                  清除静止区
                </Button>
              )}
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              涂抹希望画面中保持静止不动的背景或物体（提交为可灵 static_mask），可选配置。
            </Typography.Text>
          </div>
        </div>
      </div>
    </Modal>
  )
}

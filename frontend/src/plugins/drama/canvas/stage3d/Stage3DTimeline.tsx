/**
 * 3D 导演台底部可折叠关键帧动画时间线面板（仅限 stage3d 懒加载分包引入）。
 * - 支持播放/暂停、归零、循环、0.5~10s 时长与 15/24fps 帧率、AutoKey、增删/拖拽改时关键帧与 5 种缓动；
 * - 内置 10 套武打/动作片段一键插入与 6 套机位运镜一键套用；
 * - 只读/协作者视图也可完整播放与拖动预览；严禁硬编码颜色值，全部色值来自 palette.canvasStage3d 与 CSS 变量。
 */

import {
  CameraOutlined,
  CaretRightOutlined,
  DeleteOutlined,
  DownOutlined,
  FieldTimeOutlined,
  KeyOutlined,
  PauseOutlined,
  PlusOutlined,
  RetweetOutlined,
  StepBackwardOutlined,
  ThunderboltOutlined,
  UpOutlined,
  UserOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  Button,
  Dropdown,
  InputNumber,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Tooltip,
  Typography,
  type MenuProps,
} from 'antd'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import {
  STAGE3D_ACTION_CLIPS,
  STAGE3D_CAMERA_MOTIONS,
  STAGE3D_EASING_OPTIONS,
} from './animation'
import {
  STAGE3D_ANIM_MAX_DURATION_MS,
  STAGE3D_ANIM_MIN_DURATION_MS,
  type Stage3DActionClipKey,
  type Stage3DCameraMotionKey,
  type Stage3DEasing,
  type Stage3DSelection,
  type Stage3DSettings,
} from './types'

export interface SelectedStage3DKeyframe {
  kind: 'actor' | 'camera'
  targetId: string
  timeMs: number
}

export interface Stage3DTimelineProps {
  settings: Stage3DSettings
  selection: Stage3DSelection
  palette: CanvasStage3DPalette
  readOnly: boolean
  collapsed: boolean
  onToggleCollapse: () => void
  isPlaying: boolean
  loopPlayback: boolean
  autoKey: boolean
  playheadMs: number
  selectedKeyframe: SelectedStage3DKeyframe | null
  defaultEasing: Stage3DEasing
  onTogglePlay: () => void
  onStopToStart: () => void
  onToggleLoop: () => void
  onToggleAutoKey: (checked: boolean) => void
  onScrub: (timeMs: number) => void
  onSelectTarget: (sel: Stage3DSelection) => void
  onSelectKeyframe: (kf: SelectedStage3DKeyframe | null) => void
  onChangeEasing: (easing: Stage3DEasing) => void
  onEnableAnimation: () => void
  onClearAnimation: () => void
  onChangeDurationFps: (durationMs: number, fps: 15 | 24) => void
  onUpsertKeyframe: () => void
  onDeleteKeyframe: (kf: SelectedStage3DKeyframe) => void
  onRetimeKeyframe: (kind: 'actor' | 'camera', targetId: string, oldTimeMs: number, newTimeMs: number) => void
  onInsertActionClip: (actorId: string, clipKey: Stage3DActionClipKey) => void
  onApplyCameraMotion: (cameraId: string, motionKey: Stage3DCameraMotionKey) => void
}

function clampMs(ms: number, durationMs: number): number {
  return Math.max(0, Math.min(durationMs, Math.round(ms)))
}

function snapToStep(ms: number, stepMs = 50): number {
  return Math.round(ms / stepMs) * stepMs
}

export default function Stage3DTimeline({
  settings,
  selection,
  palette,
  readOnly,
  collapsed,
  onToggleCollapse,
  isPlaying,
  loopPlayback,
  autoKey,
  playheadMs,
  selectedKeyframe,
  defaultEasing,
  onTogglePlay,
  onStopToStart,
  onToggleLoop,
  onToggleAutoKey,
  onScrub,
  onSelectTarget,
  onSelectKeyframe,
  onChangeEasing,
  onEnableAnimation,
  onClearAnimation,
  onChangeDurationFps,
  onUpsertKeyframe,
  onDeleteKeyframe,
  onRetimeKeyframe,
  onInsertActionClip,
  onApplyCameraMotion,
}: Stage3DTimelineProps) {
  const anim = settings.animation
  const durationMs = anim?.duration_ms ?? 3600
  const laneTrackRef = useRef<HTMLDivElement | null>(null)
  const [draggingKf, setDraggingKf] = useState<{
    kind: 'actor' | 'camera'
    targetId: string
    originTimeMs: number
    previewTimeMs: number
  } | null>(null)

  const targetActorId = useMemo(() => {
    if (selection?.kind === 'actor') return selection.id
    return settings.actors[0]?.id ?? null
  }, [selection, settings.actors])

  const targetCameraId = useMemo(() => {
    if (selection?.kind === 'camera') return selection.id
    return settings.active_camera_id ?? settings.cameras[0]?.id ?? null
  }, [selection, settings.active_camera_id, settings.cameras])

  // 当前选中关键帧的缓动值（无选中时回退 defaultEasing）
  const activeEasing = useMemo<Stage3DEasing>(() => {
    if (!anim || !selectedKeyframe) return defaultEasing
    if (selectedKeyframe.kind === 'actor') {
      const tr = anim.actor_tracks.find((t) => t.actor_id === selectedKeyframe.targetId)
      const kf = tr?.keyframes.find((k) => k.time_ms === selectedKeyframe.timeMs)
      return kf?.easing ?? defaultEasing
    }
    const tr = anim.camera_tracks.find((t) => t.camera_id === selectedKeyframe.targetId)
    const kf = tr?.keyframes.find((k) => k.time_ms === selectedKeyframe.timeMs)
    return kf?.easing ?? defaultEasing
  }, [anim, selectedKeyframe, defaultEasing])

  // 计算标尺刻度（按秒主刻度 + 半秒次刻度）
  const rulerTicks = useMemo(() => {
    const totalSec = durationMs / 1000
    const majorStep = totalSec <= 2 ? 0.5 : totalSec <= 6 ? 1 : 2
    const ticks: Array<{ timeMs: number; pct: number; label: string | null }> = []
    const minorStep = majorStep / 5
    const steps = Math.round(totalSec / minorStep)
    for (let i = 0; i <= steps; i += 1) {
      const tSec = Math.min(totalSec, i * minorStep)
      const ms = Math.round(tSec * 1000)
      const pct = durationMs > 0 ? (ms / durationMs) * 100 : 0
      const isMajor = i % 5 === 0
      ticks.push({
        timeMs: ms,
        pct,
        label: isMajor ? `${Number(tSec.toFixed(1))}s` : null,
      })
    }
    return ticks
  }, [durationMs])

  const clientXToTimeMs = useCallback(
    (clientX: number, rect: DOMRect): number => {
      if (rect.width <= 0) return 0
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
      return clampMs(snapToStep(ratio * durationMs, 20), durationMs)
    },
    [durationMs],
  )

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    const targetEl = e.currentTarget
    targetEl.setPointerCapture(e.pointerId)
    const rect = targetEl.getBoundingClientRect()
    onScrub(clientXToTimeMs(e.clientX, rect))

    const onMove = (ev: PointerEvent) => {
      onScrub(clientXToTimeMs(ev.clientX, rect))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const handleDiamondPointerDown = (
    e: React.PointerEvent<HTMLButtonElement>,
    kind: 'actor' | 'camera',
    targetId: string,
    timeMs: number,
  ) => {
    e.stopPropagation()
    if (e.button !== 0) return
    onSelectTarget(kind === 'actor' ? { kind: 'actor', id: targetId } : { kind: 'camera', id: targetId })
    onSelectKeyframe({ kind, targetId, timeMs })
    onScrub(timeMs)
    if (readOnly) return

    const laneEl = laneTrackRef.current
    if (!laneEl) return
    const rect = laneEl.getBoundingClientRect()
    const startX = e.clientX
    let moved = false
    let latestMs = timeMs

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 4) return
      moved = true
      latestMs = clampMs(snapToStep(clientXToTimeMs(ev.clientX, rect), 50), durationMs)
      setDraggingKf({ kind, targetId, originTimeMs: timeMs, previewTimeMs: latestMs })
      onScrub(latestMs)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setDraggingKf(null)
      if (moved && latestMs !== timeMs) {
        onRetimeKeyframe(kind, targetId, timeMs, latestMs)
        onSelectKeyframe({ kind, targetId, timeMs: latestMs })
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const actionClipMenu: MenuProps['items'] = STAGE3D_ACTION_CLIPS.map((clip) => ({
    key: clip.key,
    label: (
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <span>{clip.label}</span>
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          {(clip.defaultDurationMs / 1000).toFixed(1)}s
        </Typography.Text>
      </div>
    ),
    onClick: () => {
      if (targetActorId) onInsertActionClip(targetActorId, clip.key)
    },
  }))

  const cameraMotionMenu: MenuProps['items'] = STAGE3D_CAMERA_MOTIONS.map((m) => ({
    key: m.key,
    label: m.label,
    onClick: () => {
      if (targetCameraId) onApplyCameraMotion(targetCameraId, m.key)
    },
  }))

  const playheadPct = durationMs > 0 ? Math.max(0, Math.min(100, (playheadMs / durationMs) * 100)) : 0

  if (!anim) {
    return (
      <div
        className="drama-stage3d-timeline is-empty"
        style={{
          background: palette.timelineBg,
          borderColor: palette.timelineBorder,
        }}
      >
        <Space size={8} wrap>
          <FieldTimeOutlined />
          <Typography.Text style={{ fontSize: 12 }}>关键帧动作时间轴（未启用）</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            启用后可编排角色打斗关键帧、运镜曲线并渲染 3D 预演 MP4 或多时刻关键帧
          </Typography.Text>
        </Space>
        {!readOnly && (
          <Button size="small" type="primary" ghost icon={<PlusOutlined />} onClick={onEnableAnimation}>
            启用关键帧动画
          </Button>
        )}
      </div>
    )
  }

  const actorTrackMap = new Map(anim.actor_tracks.map((t) => [t.actor_id, t]))
  const cameraTrackMap = new Map(anim.camera_tracks.map((t) => [t.camera_id, t]))

  const canKeyCurrentSelection = selection?.kind === 'actor' || selection?.kind === 'camera'

  return (
    <div
      className={`drama-stage3d-timeline${collapsed ? ' is-collapsed' : ''}`}
      style={{
        background: palette.timelineBg,
        borderColor: palette.timelineBorder,
      }}
    >
      {/* 顶部播放控制条 */}
      <div
        className="drama-stage3d-timeline-bar"
        style={{ borderColor: palette.timelineBorder }}
      >
        <div className="drama-stage3d-timeline-controls">
          <Tooltip title={collapsed ? '展开关键帧时间轴' : '收起关键帧时间轴'}>
            <Button
              size="small"
              type="text"
              icon={collapsed ? <UpOutlined /> : <DownOutlined />}
              aria-label={collapsed ? '展开时间轴' : '收起时间轴'}
              onClick={onToggleCollapse}
            />
          </Tooltip>
          <Tooltip title={isPlaying ? '暂停 (Space)' : '播放 (Space)'}>
            <Button
              size="small"
              type={isPlaying ? 'primary' : 'default'}
              icon={isPlaying ? <PauseOutlined /> : <CaretRightOutlined />}
              aria-label={isPlaying ? '暂停动画' : '播放动画'}
              onClick={onTogglePlay}
            />
          </Tooltip>
          <Tooltip title="回到起始帧 0.00s">
            <Button
              size="small"
              icon={<StepBackwardOutlined />}
              aria-label="回到开头"
              onClick={onStopToStart}
            />
          </Tooltip>
          <Tooltip title={loopPlayback ? '循环播放：已开启' : '循环播放：已关闭'}>
            <Button
              size="small"
              type={loopPlayback ? 'primary' : 'default'}
              ghost={loopPlayback}
              icon={<RetweetOutlined />}
              aria-label="切换循环播放"
              onClick={onToggleLoop}
            />
          </Tooltip>
          <span className="drama-stage3d-timeline-timecode">
            {(playheadMs / 1000).toFixed(2)}s / {(durationMs / 1000).toFixed(1)}s
          </span>

          {!readOnly && (
            <>
              <Tooltip title="动画总时长（0.5 ~ 10 秒）">
                <InputNumber
                  size="small"
                  style={{ width: 72 }}
                  min={STAGE3D_ANIM_MIN_DURATION_MS / 1000}
                  max={STAGE3D_ANIM_MAX_DURATION_MS / 1000}
                  step={0.2}
                  precision={1}
                  suffix="s"
                  disabled={isPlaying}
                  value={Number((durationMs / 1000).toFixed(1))}
                  onChange={(val) => {
                    if (typeof val !== 'number' || !Number.isFinite(val)) return
                    onChangeDurationFps(Math.round(val * 1000), anim.fps)
                  }}
                />
              </Tooltip>
              <Segmented
                size="small"
                disabled={isPlaying}
                value={anim.fps}
                options={[
                  { label: '15fps', value: 15 },
                  { label: '24fps', value: 24 },
                ]}
                onChange={(v) => onChangeDurationFps(durationMs, v as 15 | 24)}
              />
            </>
          )}
        </div>

        <div className="drama-stage3d-timeline-controls">
          {!readOnly && (
            <>
              <Tooltip title="开启后，暂停态移动角色/调整骨骼或机位将自动写入当前时刻关键帧">
                <Space size={4}>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>自动打帧</Typography.Text>
                  <Switch size="small" checked={autoKey} onChange={onToggleAutoKey} />
                </Space>
              </Tooltip>
              <Tooltip title="为当前选中的角色或机位在播放头位置打关键帧（快捷键 K）">
                <Button
                  size="small"
                  icon={<KeyOutlined />}
                  disabled={isPlaying || !canKeyCurrentSelection}
                  onClick={onUpsertKeyframe}
                >
                  打关键帧
                </Button>
              </Tooltip>
              <Select
                size="small"
                style={{ width: 108 }}
                disabled={isPlaying}
                value={activeEasing}
                options={STAGE3D_EASING_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                onChange={(v) => onChangeEasing(v as Stage3DEasing)}
              />
              {selectedKeyframe && (
                <Tooltip title="删除当前选中的关键帧">
                  <Button
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    disabled={isPlaying}
                    onClick={() => onDeleteKeyframe(selectedKeyframe)}
                  />
                </Tooltip>
              )}
              <Dropdown menu={{ items: actionClipMenu }} trigger={['click']} disabled={isPlaying || !targetActorId}>
                <Button size="small" icon={<ThunderboltOutlined />}>
                  插入动作 <DownOutlined />
                </Button>
              </Dropdown>
              <Dropdown menu={{ items: cameraMotionMenu }} trigger={['click']} disabled={isPlaying || !targetCameraId}>
                <Button size="small" icon={<VideoCameraOutlined />}>
                  套用运镜 <DownOutlined />
                </Button>
              </Dropdown>
              <Popconfirm
                title="清空全部关键帧并恢复静态舞台？"
                okText="确认清空"
                cancelText="取消"
                onConfirm={onClearAnimation}
              >
                <Button size="small" type="text" danger disabled={isPlaying}>
                  清空动画
                </Button>
              </Popconfirm>
            </>
          )}
        </div>
      </div>

      {/* 展开态：时间标尺 + 多轨关键帧通道 */}
      {!collapsed && (
        <div className="drama-stage3d-timeline-body">
          {/* 标尺行 */}
          <div className="drama-stage3d-timeline-row is-ruler">
            <div
              className="drama-stage3d-timeline-track-label"
              style={{ borderColor: palette.timelineBorder, color: palette.timelineRuler }}
            >
              轨道 · {anim.fps}fps
            </div>
            <div
              ref={laneTrackRef}
              className="drama-stage3d-timeline-ruler"
              style={{ borderColor: palette.timelineBorder }}
              onPointerDown={handleRulerPointerDown}
            >
              {rulerTicks.map((tk, idx) => (
                <div
                  key={`${tk.timeMs}-${idx}`}
                  className={`drama-stage3d-timeline-tick${tk.label ? ' is-major' : ''}`}
                  style={{ left: `${tk.pct}%`, borderColor: palette.timelineBorder }}
                >
                  {tk.label && (
                    <span
                      className="drama-stage3d-timeline-tick-label"
                      style={{ color: palette.timelineRuler }}
                    >
                      {tk.label}
                    </span>
                  )}
                </div>
              ))}
              <div
                className="drama-stage3d-timeline-playhead-cap"
                style={{ left: `${playheadPct}%`, background: palette.timelinePlayhead }}
              />
            </div>
          </div>

          {/* 轨道列表（机位轨 + 角色轨） */}
          <div className="drama-stage3d-timeline-tracks">
            {settings.cameras.map((cam) => {
              const track = cameraTrackMap.get(cam.id)
              const isSelectedRow = selection?.kind === 'camera' && selection.id === cam.id
              return (
                <div
                  key={`cam-${cam.id}`}
                  className={`drama-stage3d-timeline-row${isSelectedRow ? ' is-active' : ''}`}
                >
                  <button
                    type="button"
                    className="drama-stage3d-timeline-track-label"
                    style={{ borderColor: palette.timelineBorder }}
                    onClick={() => onSelectTarget({ kind: 'camera', id: cam.id })}
                  >
                    <CameraOutlined style={{ color: palette.cameraActiveFrustum }} />
                    <span className="drama-stage3d-list-item-name">{cam.name}</span>
                  </button>
                  <div
                    className="drama-stage3d-timeline-lane"
                    style={{
                      background: palette.timelineTrackBg,
                      borderColor: palette.timelineBorder,
                    }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return
                      const rect = e.currentTarget.getBoundingClientRect()
                      onSelectTarget({ kind: 'camera', id: cam.id })
                      onSelectKeyframe(null)
                      onScrub(clientXToTimeMs(e.clientX, rect))
                    }}
                  >
                    <div
                      className="drama-stage3d-timeline-playhead-line"
                      style={{ left: `${playheadPct}%`, background: palette.timelinePlayhead }}
                    />
                    {(track?.keyframes ?? []).map((kf) => {
                      const isDragging =
                        draggingKf?.kind === 'camera' &&
                        draggingKf.targetId === cam.id &&
                        draggingKf.originTimeMs === kf.time_ms
                      const displayMs = isDragging ? draggingKf.previewTimeMs : kf.time_ms
                      const pct = durationMs > 0 ? (displayMs / durationMs) * 100 : 0
                      const isSelectedKf =
                        selectedKeyframe?.kind === 'camera' &&
                        selectedKeyframe.targetId === cam.id &&
                        selectedKeyframe.timeMs === kf.time_ms
                      return (
                        <button
                          key={`ckf-${kf.time_ms}`}
                          type="button"
                          className={`drama-stage3d-keyframe-diamond${isSelectedKf ? ' is-selected' : ''}`}
                          title={`${cam.name} 机位关键帧 · ${(displayMs / 1000).toFixed(2)}s (${kf.easing})`}
                          style={{
                            left: `${pct}%`,
                            background: isSelectedKf
                              ? palette.timelineKeyframeSelected
                              : palette.cameraActiveFrustum,
                          }}
                          onPointerDown={(e) => handleDiamondPointerDown(e, 'camera', cam.id, kf.time_ms)}
                        />
                      )
                    })}
                  </div>
                </div>
              )
            })}

            {settings.actors.map((actor) => {
              const track = actorTrackMap.get(actor.id)
              const isSelectedRow = selection?.kind === 'actor' && selection.id === actor.id
              const actorColor = palette.actorColors[actor.color] ?? palette.timelineKeyframe
              return (
                <div
                  key={`actor-${actor.id}`}
                  className={`drama-stage3d-timeline-row${isSelectedRow ? ' is-active' : ''}`}
                >
                  <button
                    type="button"
                    className="drama-stage3d-timeline-track-label"
                    style={{ borderColor: palette.timelineBorder }}
                    onClick={() => onSelectTarget({ kind: 'actor', id: actor.id })}
                  >
                    <UserOutlined style={{ color: actorColor }} />
                    <span className="drama-stage3d-list-item-name">{actor.name}</span>
                  </button>
                  <div
                    className="drama-stage3d-timeline-lane"
                    style={{
                      background: palette.timelineTrackBg,
                      borderColor: palette.timelineBorder,
                    }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return
                      const rect = e.currentTarget.getBoundingClientRect()
                      onSelectTarget({ kind: 'actor', id: actor.id })
                      onSelectKeyframe(null)
                      onScrub(clientXToTimeMs(e.clientX, rect))
                    }}
                  >
                    <div
                      className="drama-stage3d-timeline-playhead-line"
                      style={{ left: `${playheadPct}%`, background: palette.timelinePlayhead }}
                    />
                    {(track?.keyframes ?? []).map((kf) => {
                      const isDragging =
                        draggingKf?.kind === 'actor' &&
                        draggingKf.targetId === actor.id &&
                        draggingKf.originTimeMs === kf.time_ms
                      const displayMs = isDragging ? draggingKf.previewTimeMs : kf.time_ms
                      const pct = durationMs > 0 ? (displayMs / durationMs) * 100 : 0
                      const isSelectedKf =
                        selectedKeyframe?.kind === 'actor' &&
                        selectedKeyframe.targetId === actor.id &&
                        selectedKeyframe.timeMs === kf.time_ms
                      return (
                        <button
                          key={`akf-${kf.time_ms}`}
                          type="button"
                          className={`drama-stage3d-keyframe-diamond${isSelectedKf ? ' is-selected' : ''}`}
                          title={`${actor.name} 动作关键帧 · ${(displayMs / 1000).toFixed(2)}s (${kf.easing})`}
                          style={{
                            left: `${pct}%`,
                            background: isSelectedKf ? palette.timelineKeyframeSelected : actorColor,
                          }}
                          onPointerDown={(e) => handleDiamondPointerDown(e, 'actor', actor.id, kf.time_ms)}
                        />
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

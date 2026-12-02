import { BulbOutlined } from '@ant-design/icons'
import { Button, Radio, Segmented, Select, Slider, Space, Switch, Tag, Tooltip, Typography } from 'antd'
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { kelvinToColor } from '../../../theme/palette'
import { useResolvedTheme } from '../../../theme/themeStore'
import { usePalette } from '../../../theme/usePalette'
import {
  CONTRAST_RATIO_OPTIONS,
  GEL_OPTIONS,
  LIGHTING_PRESETS,
  LIGHT_ROLE_META,
  cloneLightingSettings,
  describeLightingRig,
  hasActiveLight,
  polarToStageCoords,
  stageCoordsToPolar,
  type LightRoleKey,
} from './lighting'
import type { CanvasLightingSettings, CanvasLightSource, LightingContrastRatio, LightingGelColor } from './types'

export interface CanvasLightingControlsProps {
  value: CanvasLightingSettings
  onChange: (next: CanvasLightingSettings) => void
  disabled?: boolean
  compact?: boolean
  showKeepSubject?: boolean
}

const STAGE_SIZE = 232
const CX = STAGE_SIZE / 2
const CY = STAGE_SIZE / 2
const MIN_R = 26
const MAX_R = 92
const LIGHT_ROLES: readonly LightRoleKey[] = ['key', 'fill', 'rim']

export default function CanvasLightingControls({
  value,
  onChange,
  disabled = false,
  compact = false,
  showKeepSubject = true,
}: CanvasLightingControlsProps) {
  const palette = usePalette()
  const resolvedTheme = useResolvedTheme()
  const lightingColors = palette.canvasLighting
  const [selectedRole, setSelectedRole] = useState<LightRoleKey>('key')
  const [guardHint, setGuardHint] = useState('')
  const svgRef = useRef<SVGSVGElement | null>(null)
  const draggingRoleRef = useRef<LightRoleKey | null>(null)

  const activeLight = value[selectedRole]

  const resolveLightVisualColor = (src: CanvasLightSource, role: LightRoleKey): string => {
    if (!src.enabled || src.intensity <= 0) return lightingColors.disabledColor
    if (src.gel !== 'none') return lightingColors.gelColors[src.gel]
    if (Math.abs(src.kelvin - 5600) >= 300) return kelvinToColor(src.kelvin, resolvedTheme)
    if (role === 'key') return lightingColors.keyColor
    if (role === 'fill') return lightingColors.fillColor
    return lightingColors.rimColor
  }

  const updateLight = (role: LightRoleKey, patch: Partial<CanvasLightSource>) => {
    if (disabled) return
    const next = cloneLightingSettings(value)
    next.preset = 'custom'
    next[role] = { ...next[role], ...patch }
    if (!hasActiveLight(next)) {
      setGuardHint('至少需要保留一盏光强大于 0% 的启用光源')
      return
    }
    setGuardHint('')
    onChange(next)
  }

  const updateRoot = (patch: Partial<Pick<CanvasLightingSettings, 'contrast_ratio' | 'ambient_kelvin' | 'keep_subject'>>) => {
    if (disabled) return
    const next = cloneLightingSettings(value)
    next.preset = 'custom'
    if (patch.contrast_ratio !== undefined) next.contrast_ratio = patch.contrast_ratio
    if (patch.ambient_kelvin !== undefined) next.ambient_kelvin = patch.ambient_kelvin
    if (patch.keep_subject !== undefined) next.keep_subject = patch.keep_subject
    setGuardHint('')
    onChange(next)
  }

  const applyPreset = (presetKey: Exclude<CanvasLightingSettings['preset'], 'custom'>) => {
    if (disabled) return
    const found = LIGHTING_PRESETS.find((item) => item.key === presetKey)
    if (!found) return
    const next = cloneLightingSettings(found.config)
    next.keep_subject = value.keep_subject
    setGuardHint('')
    onChange(next)
  }

  const updatePointerForRole = (role: LightRoleKey, event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    if (!svg || disabled) return
    const rect = svg.getBoundingClientRect()
    const x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * STAGE_SIZE
    const y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * STAGE_SIZE
    const { azimuth, elevation } = stageCoordsToPolar(x, y, CX, CY, MIN_R, MAX_R)
    const cur = value[role]
    updateLight(role, {
      enabled: true,
      intensity: cur.intensity > 0 ? cur.intensity : 60,
      azimuth,
      elevation,
    })
  }

  const handleStagePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (disabled) return
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const px = ((event.clientX - rect.left) / Math.max(1, rect.width)) * STAGE_SIZE
    const py = ((event.clientY - rect.top) / Math.max(1, rect.height)) * STAGE_SIZE
    // 若点在某盏灯手柄附近（22px 内），直接选中并拖拽该灯；否则拖拽当前选中的灯
    let targetRole: LightRoleKey = selectedRole
    let bestDist = 22
    for (const role of LIGHT_ROLES) {
      const src = value[role]
      const pos = polarToStageCoords(src.azimuth, src.elevation, CX, CY, MIN_R, MAX_R)
      const d = Math.hypot(px - pos.x, py - pos.y)
      if (d <= bestDist) {
        bestDist = d
        targetRole = role
      }
    }
    setSelectedRole(targetRole)
    draggingRoleRef.current = targetRole
    event.currentTarget.setPointerCapture(event.pointerId)
    updatePointerForRole(targetRole, event)
  }

  const handleStagePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const role = draggingRoleRef.current
    if (!role) return
    updatePointerForRole(role, event)
  }

  const handleStagePointerUp = () => {
    draggingRoleRef.current = null
  }

  return (
    <div className={`drama-canvas-lighting-panel${compact ? ' is-compact' : ''}`}>
      {/* 5 套经典电影布光预设 */}
      <div className="drama-canvas-lighting-presets" role="group" aria-label="电影布光预设">
        {LIGHTING_PRESETS.map((preset) => {
          const active = value.preset === preset.key
          return (
            <Tooltip key={preset.key} title={preset.description}>
              <Button
                size="small"
                type={active ? 'primary' : 'default'}
                disabled={disabled}
                onClick={() => applyPreset(preset.key)}
              >
                {preset.label}
              </Button>
            </Tooltip>
          )
        })}
        {value.preset === 'custom' && <Tag color="processing">自定义</Tag>}
      </div>

      <div className="drama-canvas-lighting-grid">
        {/* 左侧：2D 球面极坐标三灯拖拽舞台 */}
        <div className="drama-canvas-lighting-stage-box">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${STAGE_SIZE} ${STAGE_SIZE}`}
            className="drama-canvas-lighting-svg"
            style={{
              background: lightingColors.stageBg,
              borderColor: lightingColors.stageBorder,
            }}
            aria-label="电影三点布光 2D 球面极坐标舞台"
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
          >
            <defs>
              {LIGHT_ROLES.map((role) => {
                const src = value[role]
                const color = resolveLightVisualColor(src, role)
                const pos = polarToStageCoords(src.azimuth, src.elevation, CX, CY, MIN_R, MAX_R)
                return (
                  <linearGradient
                    key={role}
                    id={`drama-light-beam-${role}`}
                    gradientUnits="userSpaceOnUse"
                    x1={pos.x}
                    y1={pos.y}
                    x2={CX}
                    y2={CY}
                  >
                    <stop offset="0%" stopColor={color} stopOpacity={Math.max(0.15, (src.intensity / 100) * 0.55)} />
                    <stop offset="100%" stopColor={color} stopOpacity={0.04} />
                  </linearGradient>
                )
              })}
            </defs>

            {/* 俯仰同心圆（内环=高顶光，中环=平视，外环=低位底光） */}
            <circle cx={CX} cy={CY} r={MAX_R} fill="none" stroke={lightingColors.ringStroke} strokeWidth={1.2} strokeDasharray="4 4" />
            <circle cx={CX} cy={CY} r={Math.round((MIN_R + MAX_R) / 2)} fill="none" stroke={lightingColors.ringStroke} strokeWidth={1} />
            <circle cx={CX} cy={CY} r={MIN_R} fill="none" stroke={lightingColors.ringStroke} strokeWidth={1} strokeDasharray="2 3" />
            <line x1={CX} y1={18} x2={CX} y2={STAGE_SIZE - 18} stroke={lightingColors.axisStroke} strokeWidth={1} />
            <line x1={18} y1={CY} x2={STAGE_SIZE - 18} y2={CY} stroke={lightingColors.axisStroke} strokeWidth={1} />

            {/* 方向刻度 */}
            <text x={CX} y={13} textAnchor="middle" fontSize="10" fill={palette.textSecondary}>
              背面逆光 180°
            </text>
            <text x={CX} y={STAGE_SIZE - 5} textAnchor="middle" fontSize="10" fill={palette.textSecondary}>
              正面镜头 0°
            </text>
            <text x={8} y={CY + 3} textAnchor="start" fontSize="10" fill={palette.textSecondary}>
              左 -90°
            </text>
            <text x={STAGE_SIZE - 8} y={CY + 3} textAnchor="end" fontSize="10" fill={palette.textSecondary}>
              右 +90°
            </text>

            {/* 实时光束锥面与光线方向 */}
            {LIGHT_ROLES.map((role) => {
              const src = value[role]
              if (!src.enabled || src.intensity <= 0) return null
              const pos = polarToStageCoords(src.azimuth, src.elevation, CX, CY, MIN_R, MAX_R)
              const dx = CX - pos.x
              const dy = CY - pos.y
              const len = Math.max(1, Math.hypot(dx, dy))
              const nx = (-dy / len) * 14
              const ny = (dx / len) * 14
              const color = resolveLightVisualColor(src, role)
              return (
                <g key={`beam-${role}`}>
                  <polygon
                    points={`${pos.x},${pos.y} ${CX + nx},${CY + ny} ${CX - nx},${CY - ny}`}
                    fill={`url(#drama-light-beam-${role})`}
                  />
                  <line
                    x1={pos.x}
                    y1={pos.y}
                    x2={CX}
                    y2={CY}
                    stroke={color}
                    strokeWidth={selectedRole === role ? 2 : 1.2}
                    strokeDasharray={selectedRole === role ? undefined : '3 3'}
                    opacity={Math.max(0.35, src.intensity / 100)}
                  />
                </g>
              )
            })}

            {/* 中心主体（含面部朝向标识 + 实时三灯边缘受光晕） */}
            {LIGHT_ROLES.map((role) => {
              const src = value[role]
              if (!src.enabled || src.intensity <= 0) return null
              const pos = polarToStageCoords(src.azimuth, src.elevation, CX, CY, MIN_R, MAX_R)
              const dx = pos.x - CX
              const dy = pos.y - CY
              const len = Math.max(1, Math.hypot(dx, dy))
              const gx = CX + (dx / len) * 8
              const gy = CY + (dy / len) * 8
              return (
                <circle
                  key={`glow-${role}`}
                  cx={gx}
                  cy={gy}
                  r={10}
                  fill={resolveLightVisualColor(src, role)}
                  opacity={Math.max(0.18, (src.intensity / 100) * 0.45)}
                />
              )
            })}
            <circle
              cx={CX}
              cy={CY}
              r={13}
              fill={lightingColors.subjectFill}
              stroke={lightingColors.subjectStroke}
              strokeWidth={2}
            />
            <polygon
              points={`${CX - 4},${CY + 13} ${CX + 4},${CY + 13} ${CX},${CY + 19}`}
              fill={lightingColors.subjectStroke}
            />

            {/* 可拖拽三盏灯具手柄（K 主光 / F 补光 / R 轮廓光） */}
            {LIGHT_ROLES.map((role) => {
              const src = value[role]
              const pos = polarToStageCoords(src.azimuth, src.elevation, CX, CY, MIN_R, MAX_R)
              const color = resolveLightVisualColor(src, role)
              const isSelected = selectedRole === role
              const isOff = !src.enabled || src.intensity <= 0
              return (
                <g key={`handle-${role}`} className="drama-canvas-lighting-handle">
                  {isSelected && (
                    <circle
                      cx={pos.x}
                      cy={pos.y}
                      r={15}
                      fill="none"
                      stroke={color}
                      strokeWidth={2}
                      strokeDasharray="3 2"
                    />
                  )}
                  <circle
                    cx={pos.x}
                    cy={pos.y}
                    r={11}
                    fill={isOff ? lightingColors.stageBg : color}
                    stroke={isOff ? lightingColors.disabledColor : palette.nodeBg}
                    strokeWidth={2}
                    data-testid={`lighting-handle-${role}`}
                  />
                  <text
                    x={pos.x}
                    y={pos.y + 3.5}
                    textAnchor="middle"
                    fontSize="10"
                    fontWeight="700"
                    fill={isOff ? lightingColors.disabledColor : palette.nodeBg}
                  >
                    {LIGHT_ROLE_META[role].short}
                  </text>
                </g>
              )
            })}
          </svg>
          <Typography.Text type="secondary" style={{ fontSize: 11, textAlign: 'center' }}>
            拖拽 K（主光）/ F（补光）/ R（轮廓光）调节方位与高度（越靠内越接近顶光）
          </Typography.Text>
        </div>

        {/* 右侧：单灯精调与全局光比面板 */}
        <div className="drama-canvas-lighting-sliders">
          <div className="drama-canvas-lighting-summary" data-testid="lighting-summary">
            <BulbOutlined /> <span>{describeLightingRig(value)}</span>
          </div>

          <Segmented
            size="small"
            block
            value={selectedRole}
            onChange={(val) => setSelectedRole(val as LightRoleKey)}
            options={LIGHT_ROLES.map((role) => ({
              value: role,
              label: `${LIGHT_ROLE_META[role].label}${value[role].enabled && value[role].intensity > 0 ? '' : ' (关)'}`,
            }))}
          />

          <div className="drama-canvas-lighting-role-header">
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {LIGHT_ROLE_META[selectedRole].hint}
            </Typography.Text>
            <Space size={6}>
              <Typography.Text style={{ fontSize: 12 }}>启用</Typography.Text>
              <Switch
                size="small"
                disabled={disabled}
                checked={activeLight.enabled}
                onChange={(checked) =>
                  updateLight(selectedRole, {
                    enabled: checked,
                    intensity: checked && activeLight.intensity <= 0 ? 60 : activeLight.intensity,
                  })
                }
              />
            </Space>
          </div>

          {guardHint && (
            <Typography.Text type="warning" style={{ fontSize: 12 }}>
              {guardHint}
            </Typography.Text>
          )}

          <div className="drama-canvas-lighting-slider-row">
            <span>方位角（Azimuth）：{Math.round(activeLight.azimuth)}°</span>
            <Slider
              min={-180}
              max={180}
              disabled={disabled || !activeLight.enabled}
              value={Math.round(activeLight.azimuth)}
              onChange={(azimuth) => updateLight(selectedRole, { azimuth })}
            />
          </div>

          <div className="drama-canvas-lighting-slider-row">
            <span>俯仰高度（Elevation）：{Math.round(activeLight.elevation)}°</span>
            <Slider
              min={-30}
              max={85}
              disabled={disabled || !activeLight.enabled}
              value={Math.round(activeLight.elevation)}
              onChange={(elevation) => updateLight(selectedRole, { elevation })}
            />
          </div>

          <div className="drama-canvas-lighting-slider-row">
            <span>光强（Intensity）：{activeLight.intensity}%</span>
            <Slider
              min={0}
              max={100}
              disabled={disabled || !activeLight.enabled}
              value={activeLight.intensity}
              onChange={(intensity) => updateLight(selectedRole, { intensity })}
            />
          </div>

          <div className="drama-canvas-lighting-slider-row">
            <span className="drama-canvas-lighting-kelvin-label">
              <span>色温（Kelvin）：{activeLight.kelvin}K</span>
              <span
                className="drama-canvas-lighting-swatch"
                style={{ background: kelvinToColor(activeLight.kelvin, resolvedTheme) }}
              />
            </span>
            <div
              className="drama-canvas-lighting-kelvin-bar"
              style={{ background: lightingColors.kelvinGradient }}
            />
            <Slider
              min={2700}
              max={8000}
              step={100}
              disabled={disabled || !activeLight.enabled}
              value={activeLight.kelvin}
              onChange={(kelvin) => updateLight(selectedRole, { kelvin })}
            />
          </div>

          <div className="drama-canvas-lighting-inline-row">
            <Typography.Text style={{ fontSize: 12 }}>电影色纸滤片</Typography.Text>
            <Select<LightingGelColor>
              size="small"
              style={{ width: 148 }}
              disabled={disabled || !activeLight.enabled}
              value={activeLight.gel}
              onChange={(gel) => updateLight(selectedRole, { gel })}
              options={GEL_OPTIONS.map((opt) => ({
                value: opt.value,
                label: (
                  <Space size={6}>
                    <span
                      className="drama-canvas-lighting-swatch"
                      style={{ background: lightingColors.gelColors[opt.value] }}
                    />
                    <span>{opt.label}</span>
                  </Space>
                ),
              }))}
            />
          </div>

          <div>
            <Typography.Text style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
              画面明暗光比（Key : Fill）
            </Typography.Text>
            <Radio.Group
              size="small"
              optionType="button"
              disabled={disabled}
              value={value.contrast_ratio}
              onChange={(e) => updateRoot({ contrast_ratio: e.target.value as LightingContrastRatio })}
              options={CONTRAST_RATIO_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
            />
          </div>

          {showKeepSubject && (
            <Space align="center" style={{ marginTop: 2 }}>
              <Switch
                size="small"
                disabled={disabled}
                checked={value.keep_subject}
                onChange={(keep_subject) => updateRoot({ keep_subject })}
              />
              <Typography.Text style={{ fontSize: 12 }}>锁定主体人物面容、服饰与构图不变，仅重塑光影</Typography.Text>
            </Space>
          )}
        </div>
      </div>
    </div>
  )
}

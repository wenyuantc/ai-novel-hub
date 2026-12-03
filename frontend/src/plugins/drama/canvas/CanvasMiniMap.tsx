import { AimOutlined, CloseOutlined } from '@ant-design/icons'
import { MiniMap, Panel, type MiniMapNodeProps } from '@xyflow/react'
import { Tooltip } from 'antd'
import { createContext, memo, useCallback, useContext, useMemo, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import type { ChartPalette } from '../../../theme/palette'
import { usePalette } from '../../../theme/usePalette'
import type { CanvasFlowNode } from './nodeContext'
import type { CanvasGroup, CanvasNode, GroupColor, NoteColor } from './types'

type MiniMapNodeKind = 'group' | 'text' | 'image' | 'ref' | 'video' | 'script' | 'audio' | 'note' | 'stage3d'

interface MiniMapNodeMeta {
  kind: MiniMapNodeKind
  groupColor?: GroupColor
  noteColor?: NoteColor
  running?: boolean
}

interface MiniMapContextValue {
  metaById: ReadonlyMap<string, MiniMapNodeMeta>
  palette: ChartPalette
}

const MiniMapMetaContext = createContext<MiniMapContextValue | null>(null)

const MINIMAP_WIDTH = 196
const MINIMAP_HEIGHT = 114
const MINIMAP_STYLE = { width: MINIMAP_WIDTH, height: MINIMAP_HEIGHT }
const DRAG_CLICK_THRESHOLD = 4

function topRoundedBarPath(x: number, y: number, width: number, height: number, radius: number): string {
  const r = Math.min(radius, width / 2, height)
  return `M ${x} ${y + height} L ${x} ${y + r} Q ${x} ${y} ${x + r} ${y} L ${x + width - r} ${y} Q ${x + width} ${y} ${x + width} ${y + r} L ${x + width} ${y + height} Z`
}

/** 自定义缩略卡片节点：以柔和暖纸底 + 类型顶栏 + 内部剪影替代原始高饱和色块。 */
const DramaMiniMapNode = memo(function DramaMiniMapNode({
  id,
  x,
  y,
  width,
  height,
  selected,
  onClick,
}: MiniMapNodeProps) {
  const ctx = useContext(MiniMapMetaContext)
  if (!ctx || width <= 0 || height <= 0) return null

  const { metaById, palette } = ctx
  const mm = palette.minimap
  const meta = metaById.get(id)
  const handleClick = onClick ? (event: React.MouseEvent<SVGGElement>) => onClick(event, id) : undefined

  if (meta?.kind === 'group') {
    const groupTone = palette.canvasGroups[meta.groupColor ?? 'default'] ?? palette.canvasGroups.default
    const r = Math.max(16, Math.min(34, Math.min(width, height) * 0.08))
    const headerH = Math.max(24, Math.min(42, height * 0.14))
    return (
      <g
        className="drama-canvas-minimap-group"
        shapeRendering="geometricPrecision"
        onClick={handleClick}
      >
        <rect x={x} y={y} width={width} height={height} rx={r} ry={r} fill={groupTone.bg} />
        <path d={topRoundedBarPath(x, y, width, headerH, r)} fill={groupTone.headerBg} />
        <rect
          x={x}
          y={y}
          width={width}
          height={height}
          rx={r}
          ry={r}
          fill="none"
          stroke={selected ? mm.selectedStroke : groupTone.border}
          strokeWidth={selected ? 1.6 : 1}
          vectorEffect="non-scaling-stroke"
        />
      </g>
    )
  }

  const nodeKind = meta?.kind ?? 'text'
  const noteTone = nodeKind === 'note' ? palette.canvasNotes[meta?.noteColor ?? 'amber'] : null
  const tone = noteTone
    ? { fill: noteTone.bg, header: noteTone.headerBg, body: noteTone.dot, stroke: noteTone.border }
    : mm.nodes[nodeKind]
  const r = Math.max(16, Math.min(28, Math.min(width, height) * 0.14))
  const headerH = Math.max(24, Math.min(44, height * 0.25))
  const padX = Math.max(14, Math.min(24, width * 0.09))
  const bodyTop = y + headerH + Math.max(10, height * 0.06)
  const bodyH = y + height - bodyTop - Math.max(12, height * 0.08)
  const innerW = Math.max(0, width - padX * 2)
  const innerR = Math.max(8, r * 0.45)

  return (
    <g
      className={`drama-canvas-minimap-node${selected ? ' is-selected' : ''}`}
      shapeRendering="geometricPrecision"
      onClick={handleClick}
    >
      {selected && (
        <rect
          x={x - 14}
          y={y - 14}
          width={width + 28}
          height={height + 28}
          rx={r + 10}
          ry={r + 10}
          fill={mm.selectedHalo}
        />
      )}

      <rect x={x} y={y} width={width} height={height} rx={r} ry={r} fill={tone.fill} />
      <path d={topRoundedBarPath(x, y, width, headerH, r)} fill={tone.header} />

      {bodyH > 18 && innerW > 24 && (
        nodeKind === 'text' || nodeKind === 'note' ? (
          <>
            <rect
              x={x + padX}
              y={bodyTop}
              width={innerW * 0.72}
              height={Math.max(12, bodyH * 0.28)}
              rx={innerR}
              ry={innerR}
              fill={tone.body}
            />
            {bodyH > 42 && (
              <rect
                x={x + padX}
                y={bodyTop + bodyH * 0.52}
                width={innerW * 0.48}
                height={Math.max(12, bodyH * 0.26)}
                rx={innerR}
                ry={innerR}
                fill={tone.body}
              />
            )}
          </>
        ) : (
          <>
            <rect
              x={x + padX}
              y={bodyTop}
              width={innerW}
              height={bodyH}
              rx={innerR}
              ry={innerR}
              fill={tone.body}
            />
            {nodeKind === 'video' && bodyH > 34 && innerW > 40 && (
              <polygon
                points={`${x + width / 2 - Math.min(18, innerW * 0.1)} ${bodyTop + bodyH / 2 - Math.min(20, bodyH * 0.22)} ${x + width / 2 + Math.min(22, innerW * 0.13)} ${bodyTop + bodyH / 2} ${x + width / 2 - Math.min(18, innerW * 0.1)} ${bodyTop + bodyH / 2 + Math.min(20, bodyH * 0.22)}`}
                fill={tone.header}
                opacity={0.72}
              />
            )}
          </>
        )
      )}

      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        rx={r}
        ry={r}
        fill="none"
        stroke={selected ? mm.selectedStroke : tone.stroke}
        strokeWidth={selected ? 1.75 : 1}
        vectorEffect="non-scaling-stroke"
      />

      {meta?.running && (
        <circle
          className="drama-canvas-minimap-running-dot"
          cx={x + width - padX * 0.75}
          cy={y + headerH / 2}
          r={Math.max(9, Math.min(14, headerH * 0.28))}
          fill={mm.runningDot}
        />
      )}
    </g>
  )
})

const LEGEND_ITEMS: ReadonlyArray<{ key: 'text' | 'image' | 'ref' | 'video' | 'note' | 'stage3d'; label: string }> = [
  { key: 'text', label: '文本' },
  { key: 'image', label: '图片' },
  { key: 'stage3d', label: '3D' },
  { key: 'ref', label: '引用' },
  { key: 'video', label: '视频' },
  { key: 'note', label: '便签' },
]

export const CanvasMiniMap = memo(function CanvasMiniMap({
  nodes,
  groups,
  runningNodeIds,
  onFitView,
  onFocusItem,
  onClose,
}: {
  nodes: CanvasNode[]
  groups: CanvasGroup[]
  runningNodeIds: ReadonlySet<string>
  onFitView: () => void
  onFocusItem: (id: string, isGroup: boolean) => void
  onClose: () => void
}) {
  const palette = usePalette()
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null)
  const movedRef = useRef(false)

  const metaById = useMemo(() => {
    const map = new Map<string, MiniMapNodeMeta>()
    for (const g of groups) {
      map.set(g.id, { kind: 'group', groupColor: g.color })
    }
    for (const n of nodes) {
      const kind: MiniMapNodeKind = n.ref_type != null ? 'ref' : n.type
      map.set(n.id, {
        kind,
        noteColor: n.type === 'note' ? n.settings.color ?? 'amber' : undefined,
        running: n.type !== 'note' && n.type !== 'stage3d' && runningNodeIds.has(n.id),
      })
    }
    return map
  }, [nodes, groups, runningNodeIds])

  const contextValue = useMemo<MiniMapContextValue>(() => ({ metaById, palette }), [metaById, palette])

  const onStagePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    pointerStartRef.current = { x: event.clientX, y: event.clientY }
    movedRef.current = false
  }, [])

  const onStagePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current
    if (!start) return
    if (
      Math.abs(event.clientX - start.x) > DRAG_CLICK_THRESHOLD ||
      Math.abs(event.clientY - start.y) > DRAG_CLICK_THRESHOLD
    ) {
      movedRef.current = true
    }
  }, [])

  const onStagePointerUp = useCallback(() => {
    pointerStartRef.current = null
  }, [])

  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: CanvasFlowNode) => {
      if (movedRef.current) return
      onFocusItem(node.id, node.type === 'group')
    },
    [onFocusItem],
  )

  const summaryText = groups.length > 0 ? `${nodes.length} 节点 · ${groups.length} 组` : `${nodes.length} 节点`

  return (
    <Panel position="bottom-right" className="drama-canvas-minimap-panel">
      <div className="drama-canvas-minimap-card" aria-label="画布导航地图">
        <div className="drama-canvas-minimap-header">
          <div className="drama-canvas-minimap-title-group">
            <span className="drama-canvas-minimap-title">导航</span>
            <span className="drama-canvas-minimap-count">{summaryText}</span>
          </div>
          <div className="drama-canvas-minimap-actions">
            <Tooltip title="适配全部节点（F）" placement="top">
              <button
                type="button"
                className="drama-canvas-minimap-icon-btn"
                aria-label="导航适配全部节点"
                onClick={onFitView}
              >
                <AimOutlined />
              </button>
            </Tooltip>
            <Tooltip title="收起导航地图" placement="top">
              <button
                type="button"
                className="drama-canvas-minimap-icon-btn"
                aria-label="收起导航地图"
                onClick={onClose}
              >
                <CloseOutlined />
              </button>
            </Tooltip>
          </div>
        </div>

        <div
          className="drama-canvas-minimap-stage"
          onPointerDown={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={onStagePointerUp}
          onPointerCancel={onStagePointerUp}
        >
          <MiniMapMetaContext.Provider value={contextValue}>
            <MiniMap<CanvasFlowNode>
              pannable
              zoomable
              ariaLabel="短剧画布缩略导航图"
              className="drama-canvas-minimap"
              style={MINIMAP_STYLE}
              bgColor="transparent"
              maskColor={palette.minimap.mask}
              maskStrokeColor={palette.minimap.maskStroke}
              maskStrokeWidth={1.35}
              offsetScale={8}
              nodeComponent={DramaMiniMapNode}
              onNodeClick={handleNodeClick}
            />
          </MiniMapMetaContext.Provider>
        </div>

        <div className="drama-canvas-minimap-legend" aria-hidden="true">
          {LEGEND_ITEMS.map((item) => (
            <span key={item.key} className="drama-canvas-minimap-legend-item">
              <span
                className="drama-canvas-minimap-legend-dot"
                style={{ backgroundColor: palette.minimap.nodes[item.key].header }}
              />
              {item.label}
            </span>
          ))}
        </div>
      </div>
    </Panel>
  )
})

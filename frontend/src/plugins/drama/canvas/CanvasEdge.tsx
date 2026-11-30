import { CloseOutlined } from '@ant-design/icons'
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps } from '@xyflow/react'
import { memo, useState } from 'react'
import type { CanvasFlowEdge } from './nodeContext'

/** 自定义画布连线：加宽点击/悬浮热区、选中高亮、运行中流动动效，以及中点一键断开按钮。 */
export const DramaCanvasEdge = memo(function DramaCanvasEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  markerEnd,
  style,
  data,
}: EdgeProps<CanvasFlowEdge>) {
  const [hovered, setHovered] = useState(false)
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  })

  const active = Boolean(selected || hovered)
  const canEdit = Boolean(data?.canEdit)
  const targetRunning = Boolean(data?.targetRunning)

  return (
    <g
      className={`drama-canvas-edge-group${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}${targetRunning ? ' is-running' : ''}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        interactionWidth={26}
        className="drama-canvas-edge-path"
        style={{
          ...style,
          strokeWidth: active ? 2.8 : 2,
        }}
      />
      {canEdit && active && (
        <EdgeLabelRenderer>
          <div
            className="drama-canvas-edge-label nodrag nopan"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            <button
              type="button"
              className="drama-canvas-edge-delete-btn"
              title="断开连线（Delete）"
              aria-label="断开连线"
              onClick={(event) => {
                event.stopPropagation()
                data?.onDeleteEdge(source, target)
              }}
            >
              <CloseOutlined />
            </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  )
})

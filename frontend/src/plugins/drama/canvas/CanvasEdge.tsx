import { CloseOutlined } from '@ant-design/icons'
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps } from '@xyflow/react'
import { memo, useState } from 'react'
import { edgeRoleLabel } from './model'
import type { CanvasFlowEdge } from './nodeContext'
import type { EdgeRole } from './types'

const IMAGE_TO_VIDEO_ROLES: ReadonlyArray<{ role: EdgeRole; shortLabel: string; title: string }> = [
  { role: 'first_frame', shortLabel: '首帧', title: '设为视频首帧' },
  { role: 'last_frame', shortLabel: '尾帧', title: '设为视频尾帧' },
  { role: 'reference', shortLabel: '参考', title: '设为参考图' },
]

const VIDEO_TO_VIDEO_ROLES: ReadonlyArray<{ role: EdgeRole; shortLabel: string; title: string }> = [
  { role: 'motion_ref', shortLabel: '动作参考', title: 'V2V 动作迁移参考视频' },
  { role: 'style_ref', shortLabel: '视频重绘', title: 'V2V 视频风格/主体重绘参考' },
  { role: 'default', shortLabel: '对口型源', title: '后配音对口型源视频' },
]

/** 自定义画布连线：加宽点击/悬浮热区、语义角色标签、选中高亮、运行中流动动效，以及中点快捷切换与断开。 */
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
  const role: EdgeRole = data?.role ?? 'default'
  const canSwitchFrameRole = data?.sourceKind === 'image' && data?.targetType === 'video'
  const isSourceVideo = data?.sourceKind === 'video' && data?.targetType === 'video'
  const showPersistentBadge = role !== 'default' || isSourceVideo
  const showInteractiveBar = canEdit && active
  const badgeText = edgeRoleLabel(role, data?.sourceKind, data?.targetType)
  const badgeClass = isSourceVideo && role === 'default' ? 'source-video' : role

  return (
    <g
      className={`drama-canvas-edge-group${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}${targetRunning ? ' is-running' : ''}${role !== 'default' ? ` is-role-${role}` : ''}`}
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
          strokeWidth: active ? 2.8 : role !== 'default' ? 2.4 : 2,
        }}
      />
      {(showPersistentBadge || showInteractiveBar) && (
        <EdgeLabelRenderer>
          <div
            className="drama-canvas-edge-label nodrag nopan"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            {showInteractiveBar ? (
              <div className="drama-canvas-edge-toolbar">
                {canSwitchFrameRole && (
                  <div className="drama-canvas-edge-role-switch" role="group" aria-label="切换连线角色">
                    {IMAGE_TO_VIDEO_ROLES.map((item) => {
                      const isCur = role === item.role
                      return (
                        <button
                          key={item.role}
                          type="button"
                          className={`drama-canvas-edge-role-btn is-${item.role}${isCur ? ' is-active' : ''}`}
                          title={isCur ? `点击取消${item.shortLabel}角色` : item.title}
                          onClick={(event) => {
                            event.stopPropagation()
                            data?.onChangeEdgeRole(source, target, isCur ? 'default' : item.role)
                          }}
                        >
                          {item.shortLabel}
                        </button>
                      )
                    })}
                  </div>
                )}
                {isSourceVideo && (
                  <div className="drama-canvas-edge-role-switch" role="group" aria-label="切换视频连线角色">
                    {VIDEO_TO_VIDEO_ROLES.map((item) => {
                      const isCur = role === item.role
                      return (
                        <button
                          key={item.role}
                          type="button"
                          className={`drama-canvas-edge-role-btn is-${item.role}${isCur ? ' is-active' : ''}`}
                          title={item.title}
                          onClick={(event) => {
                            event.stopPropagation()
                            if (!isCur) data?.onChangeEdgeRole(source, target, item.role)
                          }}
                        >
                          {item.shortLabel}
                        </button>
                      )
                    })}
                  </div>
                )}
                {!canSwitchFrameRole && !isSourceVideo && showPersistentBadge && (
                  <span className={`drama-canvas-edge-role-badge is-${badgeClass}`}>{badgeText}</span>
                )}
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
            ) : (
              <span className={`drama-canvas-edge-role-badge is-${badgeClass}`}>{badgeText}</span>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  )
})

/**
 * 3D 导演台画布节点卡片（React Flow 轻量卡片，严禁导入 three 或挂载活 WebGL 上下文）。
 * 展示最新离屏渲染静态 PNG、角色/道具/机位计数与过期提示，点击按钮懒加载全功能 3D 导演台弹窗。
 */

import {
  CameraOutlined,
  CodeSandboxOutlined,
  CopyOutlined,
  DeleteOutlined,
  EyeOutlined,
  HistoryOutlined,
  PlusOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Handle, Position, useConnection, type NodeProps } from '@xyflow/react'
import { Button, Tag, Tooltip } from 'antd'
import { memo, useContext } from 'react'
import MediaImage from '../../../components/media/MediaImage'
import { usePalette } from '../../../theme/usePalette'
import { CanvasNodeResizer } from './CanvasNodeResizer'
import { CanvasNodeActionContext, type BusinessFlowNode } from './nodeContext'
import { sanitizeStage3DSettings } from './stage3d/schema'

export const Stage3DCanvasNode = memo(function Stage3DCanvasNode({
  data,
  selected,
}: NodeProps<BusinessFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const palette = usePalette()
  const stagePalette = palette.canvasStage3d
  const { node } = data

  const conn = useConnection((c) => ({
    inProgress: c.inProgress,
    fromNodeId: c.fromNode?.id ?? null,
    fromHandleType: c.fromHandle?.type ?? null,
  }))
  const isConnecting = Boolean(conn.inProgress && conn.fromNodeId && conn.fromNodeId !== node.id)
  const fromType = conn.fromHandleType === 'target' ? 'target' : 'source'
  const canConnectThis = isConnecting && actions.canConnectFrom(conn.fromNodeId!, node.id, fromType)
  const isValidSource = isConnecting && fromType === 'target' && canConnectThis
  const isDimmed = isConnecting && !canConnectThis

  const stage = sanitizeStage3DSettings(node.settings.stage3d)
  const activeCamera = stage.cameras.find((c) => c.id === stage.active_camera_id) ?? stage.cameras[0]
  const cur = node.current_result
  const mediaId = cur?.status === 'ready' ? cur.media_object_id : null
  const renderedCamName =
    cur?.params && typeof cur.params.camera_name === 'string' ? cur.params.camera_name : activeCamera?.name
  const renderedChannel = cur?.params && cur.params.channel === 'depth' ? 'Depth' : cur?.params?.channel === 'clay' ? 'Clay' : null
  const isStale = Boolean(node.is_stale)

  return (
    <div
      className={`drama-canvas-node drama-canvas-stage3d-node${selected ? ' is-selected' : ''}${isStale ? ' is-stale' : ''}${isDimmed ? ' is-dimmed-target' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      {actions.capabilities.canEdit && (
        <CanvasNodeResizer
          kind="stage3d"
          isVisible={Boolean(selected)}
          onCommit={(rect) => actions.onResizeNode(node.id, rect)}
        />
      )}

      {/* 3D 导演台仅支持向右输出参考图，无上游输入端 */}
      <Handle
        type="source"
        position={Position.Right}
        className={`drama-canvas-handle is-source${isValidSource ? ' is-valid-drop' : ''}`}
        title="输出 3D 空间参考图与空间构图词（可连入图片/视频节点）"
      />
      {actions.capabilities.canConnectNodes && (
        <button
          type="button"
          className="drama-canvas-port-plus is-right nodrag nopan"
          title="快速新建下游图片或视频节点并连线"
          aria-label="快速新建下游节点"
          onClick={(event) => {
            event.stopPropagation()
            actions.onQuickAddFromPort(node.id, 'source', event.clientX, event.clientY)
          }}
        >
          <PlusOutlined />
        </button>
      )}

      <div
        className="drama-canvas-node-header"
        title="双击进入 3D 空间导演台"
        onDoubleClick={(event) => {
          event.stopPropagation()
          actions.onOpenStage3DModal(node.id)
        }}
      >
        <div className="drama-canvas-node-heading">
          <Tag
            style={{
              marginInlineEnd: 0,
              background: stagePalette.badgeBg,
              color: stagePalette.badgeText,
              borderColor: stagePalette.badgeBorder,
            }}
          >
            3D 导演台
          </Tag>
          {renderedChannel && <Tag style={{ marginInlineEnd: 0 }}>{renderedChannel}</Tag>}
          {isStale && (
            <Tooltip title={node.stale_reason || '3D 舞台布景或机位已变更，请重新渲染参考图'}>
              <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                需重渲
              </Tag>
            </Tooltip>
          )}
        </div>
        <div className="drama-canvas-node-actions nodrag">
          <Tooltip title={`属性与历史（${node.result_count}）`}>
            <Button
              size="small"
              type="text"
              aria-label="打开详情与历史"
              icon={<HistoryOutlined />}
              onClick={() => actions.onOpenInspector(node.id)}
            />
          </Tooltip>
          {actions.capabilities.canEdit && (
            <>
              <Tooltip title="复制节点">
                <Button
                  size="small"
                  type="text"
                  aria-label="复制节点"
                  icon={<CopyOutlined />}
                  onClick={() => actions.onDuplicateNode(node.id)}
                />
              </Tooltip>
              <Tooltip title="删除节点">
                <Button
                  size="small"
                  type="text"
                  danger
                  aria-label="删除节点"
                  icon={<DeleteOutlined />}
                  onClick={() => actions.onDeleteNode(node.id)}
                />
              </Tooltip>
            </>
          )}
        </div>
      </div>

      <div className="drama-canvas-node-body">
        <div className="drama-canvas-media-frame">
          {mediaId ? (
            <>
              <MediaImage
                objectId={mediaId}
                variant="thumb"
                loading="lazy"
                alt={renderedCamName || '3D 导演台渲染图'}
                className="drama-canvas-media-img"
              />
              <button
                type="button"
                className="drama-canvas-preview-btn nodrag nopan"
                title="查看高清大图"
                aria-label="查看高清大图"
                onClick={(event) => {
                  event.stopPropagation()
                  actions.onPreviewImage(
                    mediaId,
                    `3D 导演台 · ${renderedCamName || '主位'}`,
                    node.id,
                    node.current_result_id,
                  )
                }}
              >
                <EyeOutlined />
              </button>
            </>
          ) : (
            <div className="drama-canvas-media-empty">
              <CodeSandboxOutlined style={{ fontSize: 22, display: 'block', marginBottom: 4 }} />
              尚未离屏渲染，点击下方进入 3D 导演台摆姿出图
            </div>
          )}
        </div>

        <div className="drama-canvas-stage3d-meta">
          <span>
            <UserOutlined /> {stage.actors.length} 人偶
          </span>
          <span>{stage.props.length} 道具</span>
          <span>
            <CameraOutlined /> {stage.cameras.length} 机位
          </span>
          {activeCamera && (
            <span className="drama-canvas-stage3d-cam-name" title={activeCamera.name}>
              {activeCamera.name} · {Math.round(activeCamera.focal_mm)}mm
            </span>
          )}
          {stage.animation && (
            <Tag color="cyan" style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '16px' }}>
              动画 {(stage.animation.duration_ms / 1000).toFixed(1)}s · {stage.animation.fps}fps
            </Tag>
          )}
        </div>

        <div className="drama-canvas-stage3d-actions nodrag nopan">
          <Button
            size="small"
            type="primary"
            block
            icon={<CodeSandboxOutlined />}
            onClick={(event) => {
              event.stopPropagation()
              actions.onOpenStage3DModal(node.id)
            }}
          >
            {actions.capabilities.canEdit ? '进入 3D 导演台' : '预览 3D 舞台'}
          </Button>
        </div>
      </div>
    </div>
  )
})

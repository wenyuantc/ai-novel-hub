import {
  CopyOutlined,
  DeleteOutlined,
  HistoryOutlined,
  PictureOutlined,
  PlayCircleOutlined,
  SendOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UploadOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { Button, Progress, Tag, Tooltip } from 'antd'
import { memo, useContext, useState } from 'react'
import MediaImage from '../../../components/media/MediaImage'
import MediaVideo from '../../../components/media/MediaVideo'
import { canAcceptIncoming, nodeTypeLabel, outputKind, refTypeLabel } from './model'
import { CanvasNodeActionContext, type CanvasFlowNode, type CanvasNodeActions } from './nodeContext'
import type { NodeTaskState } from './taskState'
import type { CanvasNode } from './types'

function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return ''
  const sec = Math.round(ms / 100) / 10
  return `${sec}s`
}

function NodeHeader({
  node,
  taskState,
  submitting,
  actions,
}: {
  node: CanvasNode
  taskState: NodeTaskState | null
  submitting: boolean
  actions: CanvasNodeActions
}) {
  const { capabilities } = actions
  const isRef = node.ref_type != null
  const refDeleted = Boolean(node.reference?.deleted)
  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const canPromote =
    capabilities.canPromote &&
    !isRef &&
    (node.type === 'image' || node.type === 'video') &&
    Boolean(node.current_result?.status === 'ready' && node.current_result.media_object_id)

  return (
    <div className="drama-canvas-node-header">
      <div className="drama-canvas-node-heading">
        {isRef ? (
          <Tag color={refDeleted ? 'error' : 'geekblue'} style={{ marginInlineEnd: 0 }}>
            引用 · {refTypeLabel(node.ref_type!)}
          </Tag>
        ) : (
          <Tag style={{ marginInlineEnd: 0 }}>{nodeTypeLabel(node.type)}</Tag>
        )}
        {isRef && (
          <span className="drama-canvas-node-subtitle" title={node.reference?.title}>
            {refDeleted ? '来源已删除' : (node.reference?.title ?? '剧内素材')}
          </span>
        )}
        {!isRef && isRunning && (
          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
            {taskState?.reconnecting ? '重连中' : '生成中'}
          </Tag>
        )}
        {!isRef && !isRunning && latest?.status === 'failed' && (
          <Tag color="error" style={{ marginInlineEnd: 0 }}>
            失败
          </Tag>
        )}
      </div>
      <div className="drama-canvas-node-actions nodrag">
        {!isRef && isRunning && capabilities.canEdit && taskState && (
          <Tooltip title="取消生成">
            <Button
              size="small"
              type="text"
              danger
              aria-label="取消生成"
              icon={<StopOutlined />}
              onClick={() => actions.onCancelNode(node.id)}
            />
          </Tooltip>
        )}
        {!isRef && !isRunning && capabilities.canGenerate && (
          <Tooltip title="生成">
            <Button
              size="small"
              type="text"
              loading={submitting}
              aria-label="生成节点"
              icon={<ThunderboltOutlined />}
              onClick={() => actions.onRunNode(node.id)}
            />
          </Tooltip>
        )}
        {!isRef && (node.type === 'image' || node.type === 'video') && capabilities.canUpload && (
          <Tooltip title="上传文件">
            <Button
              size="small"
              type="text"
              disabled={isRunning}
              aria-label="上传文件"
              icon={<UploadOutlined />}
              onClick={() => actions.onTriggerUpload(node.id)}
            />
          </Tooltip>
        )}
        {!isRef && (
          <Tooltip title={`历史结果（${node.result_count}）`}>
            <Button
              size="small"
              type="text"
              aria-label="查看历史"
              icon={<HistoryOutlined />}
              onClick={() => actions.onOpenHistory(node.id)}
            />
          </Tooltip>
        )}
        {canPromote && (
          <Tooltip title="存回短剧素材">
            <Button
              size="small"
              type="text"
              aria-label="存回短剧"
              icon={<SendOutlined />}
              onClick={() => actions.onOpenPromote(node.id)}
            />
          </Tooltip>
        )}
        {!isRef && capabilities.canEdit && (
          <Tooltip title="复制节点">
            <Button
              size="small"
              type="text"
              disabled={isRunning}
              aria-label="复制节点"
              icon={<CopyOutlined />}
              onClick={() => actions.onDuplicateNode(node.id)}
            />
          </Tooltip>
        )}
        {capabilities.canEdit && (
          <Tooltip title="删除节点">
            <Button
              size="small"
              type="text"
              danger
              disabled={isRunning}
              aria-label="删除节点"
              icon={<DeleteOutlined />}
              onClick={() => actions.onDeleteNode(node.id)}
            />
          </Tooltip>
        )}
      </div>
    </div>
  )
}

function NodePorts({ node }: { node: CanvasNode }) {
  const acceptsIn = canAcceptIncoming(node)
  const out = outputKind(node)
  return (
    <>
      {acceptsIn && <Handle type="target" position={Position.Left} className="drama-canvas-handle" />}
      {out !== null && (
        <Handle
          type="source"
          position={Position.Right}
          className="drama-canvas-handle"
          title={out === 'text' ? '输出文本' : '输出参考图片'}
        />
      )}
    </>
  )
}

function areNodePropsEqual(prev: NodeProps<CanvasFlowNode>, next: NodeProps<CanvasFlowNode>): boolean {
  return (
    prev.selected === next.selected &&
    prev.data.node === next.data.node &&
    prev.data.taskState === next.data.taskState &&
    prev.data.submitting === next.data.submitting
  )
}

export const TextCanvasNode = memo(function TextCanvasNode({ data, selected }: NodeProps<CanvasFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const { node, taskState, submitting } = data

  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const showError = !isRunning && latest?.status === 'failed' && latest.error_message
  const streamOrResult = taskState?.streamText || node.current_result?.text || ''

  return (
    <div className={`drama-canvas-node${selected ? ' is-selected' : ''}`} data-testid={`canvas-node-${node.id}`}>
      <NodePorts node={node} />
      <NodeHeader node={node} taskState={taskState} submitting={submitting} actions={actions} />
      <div className="drama-canvas-node-body">
        <textarea
          className="drama-canvas-textarea nodrag nowheel"
          aria-label="文本节点内容"
          placeholder={actions.capabilities.canEdit ? '输入提示词或改写指令…' : '暂无内容'}
          value={node.text}
          readOnly={!actions.capabilities.canEdit}
          onChange={(e) => actions.onTextChange(node.id, e.target.value)}
        />
        {taskState && (
          <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />
        )}
        {streamOrResult && (
          <div className="drama-canvas-result-box nodrag nowheel" aria-label="文本节点生成结果">
            {streamOrResult}
          </div>
        )}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}
      </div>
    </div>
  )
}, areNodePropsEqual)

export const ImageCanvasNode = memo(function ImageCanvasNode({ data, selected }: NodeProps<CanvasFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const { node, taskState, submitting } = data
  const isRef = node.ref_type != null
  const refDeleted = Boolean(node.reference?.deleted)
  const mediaId = isRef
    ? (refDeleted ? null : node.reference?.media_object_id ?? null)
    : node.current_result?.media_object_id ?? null
  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const showError = !isRef && !isRunning && latest?.status === 'failed' && latest.error_message

  return (
    <div
      className={`drama-canvas-node${selected ? ' is-selected' : ''}${isRef ? ' is-ref' : ''}${refDeleted ? ' is-deleted-ref' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      <NodePorts node={node} />
      <NodeHeader node={node} taskState={taskState} submitting={submitting} actions={actions} />
      <div className="drama-canvas-node-body">
        <div className="drama-canvas-media-frame">
          {mediaId ? (
            <MediaImage
              objectId={mediaId}
              variant="thumb"
              loading="lazy"
              alt={isRef ? (node.reference?.title ?? '引用素材图') : '画布图片'}
              className="drama-canvas-media-img"
            />
          ) : (
            <div className="drama-canvas-media-empty">
              <PictureOutlined style={{ fontSize: 22, display: 'block', marginBottom: 4 }} />
              {refDeleted
                ? '来源已删除，不可作为输入'
                : isRef
                  ? '来源暂无选定图片'
                  : '暂无图片，可连入文本生成或上传'}
            </div>
          )}
        </div>
        {taskState && (
          <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />
        )}
        {!isRef && node.text.trim() && <div className="drama-canvas-node-caption">{node.text}</div>}
        {isRef && !refDeleted && node.reference?.subtitle && (
          <div className="drama-canvas-node-caption">{node.reference.subtitle}</div>
        )}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}
      </div>
    </div>
  )
}, areNodePropsEqual)

export const VideoCanvasNode = memo(function VideoCanvasNode({ data, selected }: NodeProps<CanvasFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const { node, taskState, submitting } = data
  const isRef = node.ref_type != null
  const refDeleted = Boolean(node.reference?.deleted)
  const mediaId = isRef
    ? (refDeleted ? null : node.reference?.media_object_id ?? null)
    : node.current_result?.media_object_id ?? null
  const posterId = isRef
    ? (refDeleted ? null : node.reference?.poster_object_id ?? null)
    : node.current_result?.poster_object_id ?? null
  const durationMs = isRef ? node.reference?.duration_ms : node.current_result?.duration_ms
  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const showError = !isRef && !isRunning && latest?.status === 'failed' && latest.error_message

  // 性能关键：默认仅展示海报帧缩略图，点击播放按钮后才挂载 <video> 播放器；记录当前播放的 mediaId 以便切换结果自动收起
  const [playingMediaId, setPlayingMediaId] = useState<string | null>(null)
  const playing = Boolean(mediaId && playingMediaId === mediaId)

  return (
    <div
      className={`drama-canvas-node${selected ? ' is-selected' : ''}${isRef ? ' is-ref' : ''}${refDeleted ? ' is-deleted-ref' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      <NodePorts node={node} />
      <NodeHeader node={node} taskState={taskState} submitting={submitting} actions={actions} />
      <div className="drama-canvas-node-body">
        <div className="drama-canvas-media-frame nodrag">
          {mediaId && playing ? (
            <MediaVideo
              objectId={mediaId}
              posterObjectId={posterId}
              label={isRef ? (node.reference?.title ?? '分镜视频') : '画布视频'}
              className="drama-canvas-media-video"
            />
          ) : mediaId ? (
            <>
              {posterId ? (
                <MediaImage
                  objectId={posterId}
                  variant="thumb"
                  loading="lazy"
                  alt="视频海报帧"
                  className="drama-canvas-media-img"
                />
              ) : (
                <div className="drama-canvas-media-empty">
                  <VideoCameraOutlined style={{ fontSize: 22 }} />
                </div>
              )}
              <button
                type="button"
                className="drama-canvas-play-overlay nodrag"
                aria-label="播放视频"
                onClick={() => setPlayingMediaId(mediaId)}
              >
                <span className="drama-canvas-play-pill">
                  <PlayCircleOutlined />
                  播放{formatDuration(durationMs) ? ` ${formatDuration(durationMs)}` : ''}
                </span>
              </button>
            </>
          ) : (
            <div className="drama-canvas-media-empty">
              <VideoCameraOutlined style={{ fontSize: 22, display: 'block', marginBottom: 4 }} />
              {refDeleted
                ? '来源已删除，不可作为输入'
                : isRef
                  ? '分镜暂无选定视频（右侧可输出提示词）'
                  : '暂无视频，可连入文本/图片生成或上传'}
            </div>
          )}
        </div>
        {mediaId && playing && (
          <Button size="small" className="nodrag" onClick={() => setPlayingMediaId(null)}>
            收起播放器
          </Button>
        )}
        {taskState && (
          <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />
        )}
        {isRef && !refDeleted && node.reference?.prompt && (
          <div className="drama-canvas-node-caption" title={node.reference.prompt}>
            提示词：{node.reference.prompt}
          </div>
        )}
        {!isRef && node.text.trim() && <div className="drama-canvas-node-caption">{node.text}</div>}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}
      </div>
    </div>
  )
}, areNodePropsEqual)

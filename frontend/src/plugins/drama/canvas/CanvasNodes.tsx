import {
  AppstoreOutlined,
  AudioOutlined,
  BgColorsOutlined,
  BulbOutlined,
  CameraOutlined,
  ClearOutlined,
  CheckOutlined,
  CodeSandboxOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  EyeOutlined,
  HighlightOutlined,
  HistoryOutlined,
  IdcardOutlined,
  PictureOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SaveOutlined,
  SendOutlined,
  StepForwardOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UngroupOutlined,
  UploadOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { Handle, Position, useConnection, type NodeProps } from '@xyflow/react'
import { Button, Dropdown, Input, Popover, Progress, Tag, Tooltip } from 'antd'
import { memo, useContext, useState } from 'react'
import MediaImage from '../../../components/media/MediaImage'
import MediaVideo from '../../../components/media/MediaVideo'
import { usePalette } from '../../../theme/usePalette'
import { CanvasNodeResizer } from './CanvasNodeResizer'
import { describeLightingRig } from './lighting'
import { describeVideoNativeBadges } from './videoCapabilities'
import { videoEnhanceHistoryBadge } from './videoEnhance'
import {
  canAcceptIncoming,
  isStage3DRenderedDerived,
  isStage3DRenderedSnapshot,
  isStage3DRenderedVideo,
  nodeTypeLabel,
  outputKind,
  refTypeLabel,
  resolveCurrentSheetMeta,
} from './model'
import {
  CanvasNodeActionContext,
  type BusinessFlowNode,
  type CanvasNodeActions,
  type GroupFlowNode,
} from './nodeContext'
import type { NodeTaskState } from './taskState'
import type { CandidateCount, CanvasNode, GroupColor } from './types'

const CANDIDATE_COUNTS: readonly CandidateCount[] = [1, 2, 4]

const GROUP_COLORS: Array<{ key: GroupColor; label: string }> = [
  { key: 'default', label: '默认' },
  { key: 'blue', label: '海蓝' },
  { key: 'green', label: '松绿' },
  { key: 'amber', label: '琥珀' },
  { key: 'purple', label: '暮紫' },
  { key: 'rose', label: '绯红' },
]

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
  const erasing = taskState?.task.kind === 'drama.canvas_video_erase'
    || (isRunning && typeof latest?.params.erase_mode === 'string')
  const lipSyncing = taskState?.task.kind === 'drama.canvas_lip_sync'
    || (isRunning && latest?.params.fingerprint_kind === 'lip_sync')
  const enhancing = taskState?.task.kind === 'drama.canvas_video_enhance'
    || (isRunning && latest?.params.fingerprint_kind === 'video_enhance')
  const isLipSyncNode = !isRef && node.type === 'video' && node.settings.video_mode === 'lip_sync'
  const canReviewVideo = actions.canComment && node.type === 'video' && !refDeleted && Boolean(
    isRef ? node.reference?.media_object_id : node.current_result?.media_object_id,
  )
  const isRenderedSnapshot = isStage3DRenderedSnapshot(node)
  const isRenderedVideo = isStage3DRenderedVideo(node)
  const isRenderedDerived = isStage3DRenderedDerived(node)
  const canPromote =
    capabilities.canPromote &&
    !isRef &&
    (node.type === 'image' || node.type === 'video') &&
    Boolean(node.current_result?.status === 'ready' && node.current_result.media_object_id)

  return (
    <div
      className="drama-canvas-node-header"
      title="双击展开右侧详情与历史面板"
      onDoubleClick={(event) => {
        event.stopPropagation()
        actions.onOpenInspector(node.id)
      }}
    >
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
        {isRunning && (
          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
            {taskState?.reconnecting ? '重连中' : erasing ? '擦除中' : lipSyncing ? '对口型中' : enhancing ? '增强中' : '生成中'}
          </Tag>
        )}
        {isLipSyncNode && !isRunning && (
          <Tag color="volcano" style={{ marginInlineEnd: 0 }}>
            对口型
          </Tag>
        )}
        {!isRef && !isRunning && latest?.status === 'failed' && (
          <Tag color="error" style={{ marginInlineEnd: 0 }}>
            失败
          </Tag>
        )}
        {!isRef && !isRunning && node.current_result?.source === 'edited' && (
          <Tag style={{ marginInlineEnd: 0 }}>
            {videoEnhanceHistoryBadge(node.current_result)
              ?? (typeof node.current_result.params.erase_mode === 'string' ? '已擦除' : '编辑')}
          </Tag>
        )}
        {!isRef && !isRunning && isRenderedSnapshot && (
          <Tag style={{ marginInlineEnd: 0 }}>3D 机位快照</Tag>
        )}
        {!isRef && !isRunning && isRenderedVideo && (
          <Tag style={{ marginInlineEnd: 0 }}>3D 动画视频</Tag>
        )}
        {!isRef && !isRunning && node.is_stale && (
          <Tooltip title={node.stale_reason || '上游节点或提示词已更新，建议重新生成'}>
            <Tag color="warning" style={{ marginInlineEnd: 0 }}>
              已过期
            </Tag>
          </Tooltip>
        )}
      </div>
      <div className="drama-canvas-node-actions nodrag">
        {canReviewVideo && (
          <Tooltip title="打开视频帧级审片灯箱">
            <Button size="small" type="text" icon={<EyeOutlined />} aria-label="帧级审片"
              onClick={(event) => { event.stopPropagation(); actions.onOpenVideoReview(node.id) }}>
              帧级审片
            </Button>
          </Tooltip>
        )}
        {isRunning && capabilities.canEdit && taskState && (
          <Tooltip title={erasing ? '取消擦除' : lipSyncing ? '取消对口型' : '取消生成'}>
            <Button
              size="small"
              type="text"
              danger
              aria-label={erasing ? '取消擦除' : lipSyncing ? '取消对口型' : '取消生成'}
              icon={<StopOutlined />}
              onClick={() => actions.onCancelNode(node.id)}
            />
          </Tooltip>
        )}
        {!isRef && !isRunning && !isRenderedDerived && capabilities.canGenerate && (
          <Tooltip title={isLipSyncNode ? '开始对口型' : '生成'}>
            <Button
              size="small"
              type="text"
              loading={submitting}
              aria-label={isLipSyncNode ? '开始对口型' : '生成节点'}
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
        <Tooltip title={isRef ? '查看来源详情' : `属性与历史（${node.result_count}）`}>
          <Button
            size="small"
            type="text"
            aria-label="打开详情与历史"
            icon={<HistoryOutlined />}
            onClick={() => actions.onOpenInspector(node.id)}
          />
        </Tooltip>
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

function useConnectionTargetState(nodeId: string, actions: CanvasNodeActions): {
  isConnecting: boolean
  isValidTarget: boolean
  isValidSource: boolean
  isDimmed: boolean
} {
  const conn = useConnection((c) => ({
    inProgress: c.inProgress,
    fromNodeId: c.fromNode?.id ?? null,
    fromHandleType: c.fromHandle?.type ?? null,
  }))
  if (!conn.inProgress || !conn.fromNodeId || conn.fromNodeId === nodeId) {
    return { isConnecting: false, isValidTarget: false, isValidSource: false, isDimmed: false }
  }
  const fromType = conn.fromHandleType === 'target' ? 'target' : 'source'
  const ok = actions.canConnectFrom(conn.fromNodeId, nodeId, fromType)
  return {
    isConnecting: true,
    isValidTarget: fromType === 'source' && ok,
    isValidSource: fromType === 'target' && ok,
    isDimmed: !ok,
  }
}

function NodePorts({
  node,
  actions,
  isValidTarget,
  isValidSource,
}: {
  node: CanvasNode
  actions: CanvasNodeActions
  isValidTarget: boolean
  isValidSource: boolean
}) {
  const acceptsIn = canAcceptIncoming(node)
  const out = outputKind(node)
  const canConnect = actions.capabilities.canConnectNodes

  return (
    <>
      {acceptsIn && (
        <>
          <Handle
            type="target"
            position={Position.Left}
            className={`drama-canvas-handle is-target${isValidTarget ? ' is-valid-drop' : ''}`}
            title="输入端口：拖拽至此接入上游"
          />
          {canConnect && (
            <button
              type="button"
              className="drama-canvas-port-plus is-left nodrag nopan"
              title="快速新建上游节点并连入"
              aria-label="快速新建上游节点"
              onClick={(event) => {
                event.stopPropagation()
                actions.onQuickAddFromPort(node.id, 'target', event.clientX, event.clientY)
              }}
            >
              <PlusOutlined />
            </button>
          )}
        </>
      )}
      {out !== null && (
        <>
          <Handle
            type="source"
            position={Position.Right}
            className={`drama-canvas-handle is-source${isValidSource ? ' is-valid-drop' : ''}`}
            title={
              out === 'text'
                ? '输出文本（拖线到空白处可直接建下游节点）'
                : out === 'audio'
                  ? '输出配音音轨（拖线到视频节点用于对口型）'
                  : out === 'video'
                    ? '输出源视频（拖线到下游视频节点用于后配音对口型）'
                    : '输出参考图片（拖线到空白处可直接建下游节点）'
            }
          />
          {canConnect && (
            <button
              type="button"
              className="drama-canvas-port-plus is-right nodrag nopan"
              title="快速新建下游节点并自动连线"
              aria-label="快速新建下游节点"
              onClick={(event) => {
                event.stopPropagation()
                actions.onQuickAddFromPort(node.id, 'source', event.clientX, event.clientY)
              }}
            >
              <PlusOutlined />
            </button>
          )}
        </>
      )}
    </>
  )
}

function NodeStatusFooter({
  node,
  incomingTextCount,
  incomingImageCount,
  incomingAudioCount = 0,
  incomingVideoCount = 0,
  inlinePromptOpen,
  onTogglePrompt,
  extra,
}: {
  node: CanvasNode
  incomingTextCount: number
  incomingImageCount: number
  incomingAudioCount?: number
  incomingVideoCount?: number
  inlinePromptOpen: boolean
  onTogglePrompt: () => void
  extra?: React.ReactNode
}) {
  const isRef = node.ref_type != null
  if (isRef) return null

  const inputParts: string[] = []
  if (incomingTextCount > 0) inputParts.push(`${incomingTextCount} 文本`)
  if (incomingImageCount > 0) inputParts.push(`${incomingImageCount} 图`)
  if (incomingAudioCount > 0) inputParts.push(`${incomingAudioCount} 音轨`)
  if (incomingVideoCount > 0) inputParts.push(`${incomingVideoCount} 源视频`)

  const settingParts: string[] = []
  if (node.settings.aspect_ratio) settingParts.push(node.settings.aspect_ratio)
  if (node.type === 'video' && node.settings.duration_seconds) settingParts.push(`${node.settings.duration_seconds}s`)
  if (node.type === 'video' && node.settings.resolution) settingParts.push(node.settings.resolution)

  return (
    <div className="drama-canvas-node-footer nodrag">
      <div className="drama-canvas-node-footer-meta">
        <span className="drama-canvas-meta-chip" title="已接入的上游节点统计">
          {inputParts.length > 0 ? `入参：${inputParts.join(' · ')}` : '无上游入参'}
        </span>
        {settingParts.map((tag) => (
          <span key={tag} className="drama-canvas-meta-chip">
            {tag}
          </span>
        ))}
      </div>
      <div className="drama-canvas-node-footer-actions">
        {extra}
        {(node.type === 'image' || node.type === 'video') && (
          <Tooltip title={inlinePromptOpen ? '收起补充提示词' : '直接编辑补充提示词'}>
            <Button
              size="small"
              type={inlinePromptOpen || node.text.trim() ? 'link' : 'text'}
              icon={<EditOutlined />}
              aria-label="编辑补充提示词"
              style={{ paddingInline: 4 }}
              onClick={onTogglePrompt}
            >
              {node.text.trim() ? '提示词' : ''}
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  )
}

function areBusinessNodePropsEqual(
  prev: NodeProps<BusinessFlowNode>,
  next: NodeProps<BusinessFlowNode>,
): boolean {
  return (
    prev.selected === next.selected &&
    prev.data.node === next.data.node &&
    prev.data.taskState === next.data.taskState &&
    prev.data.submitting === next.data.submitting &&
    prev.data.incomingTextCount === next.data.incomingTextCount &&
    prev.data.incomingImageCount === next.data.incomingImageCount &&
    prev.data.incomingAudioCount === next.data.incomingAudioCount &&
    prev.data.incomingVideoCount === next.data.incomingVideoCount &&
    prev.data.outgoingCount === next.data.outgoingCount
  )
}

export const TextCanvasNode = memo(function TextCanvasNode({ data, selected }: NodeProps<BusinessFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const { node, taskState, submitting, incomingTextCount, incomingImageCount } = data
  const connState = useConnectionTargetState(node.id, actions)

  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const showError = !isRunning && latest?.status === 'failed' && latest.error_message
  const streamOrResult = taskState?.streamText || node.current_result?.text || ''

  const isStale = !isRunning && Boolean(node.is_stale)

  return (
    <div
      className={`drama-canvas-node${selected ? ' is-selected' : ''}${isStale ? ' is-stale' : ''}${connState.isDimmed ? ' is-dimmed-target' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      {actions.capabilities.canEdit && (
        <CanvasNodeResizer
          kind="text"
          isVisible={Boolean(selected)}
          onCommit={(rect) => actions.onResizeNode(node.id, rect)}
        />
      )}
      <NodePorts
        node={node}
        actions={actions}
        isValidTarget={connState.isValidTarget}
        isValidSource={connState.isValidSource}
      />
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
        {taskState && <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />}
        {streamOrResult && (
          <div className="drama-canvas-result-box nodrag nowheel" aria-label="文本节点生成结果">
            {streamOrResult}
          </div>
        )}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}
        {incomingTextCount > 0 && (
          <NodeStatusFooter
            node={node}
            incomingTextCount={incomingTextCount}
            incomingImageCount={incomingImageCount}
            inlinePromptOpen={false}
            onTogglePrompt={() => {}}
          />
        )}
      </div>
    </div>
  )
}, areBusinessNodePropsEqual)

export const ImageCanvasNode = memo(function ImageCanvasNode({ data, selected }: NodeProps<BusinessFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const palette = usePalette()
  const { node, taskState, submitting, incomingTextCount, incomingImageCount } = data
  const connState = useConnectionTargetState(node.id, actions)
  const [inlinePromptOpen, setInlinePromptOpen] = useState(false)

  const isRef = node.ref_type != null
  const refDeleted = Boolean(node.reference?.deleted)
  const mediaId = isRef
    ? (refDeleted ? null : node.reference?.media_object_id ?? null)
    : node.current_result?.media_object_id ?? null
  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const isStale = !isRef && !isRunning && Boolean(node.is_stale)
  const showError = !isRef && !isRunning && latest?.status === 'failed' && latest.error_message
  const previewTitle = isRef ? (node.reference?.title ?? '引用素材图') : '画布图片'
  const candidateCount: CandidateCount = node.settings.candidate_count ?? 1
  const batchCandidates = !isRef
    ? (node.batch_results ?? []).filter((r) => r.status === 'ready' && Boolean(r.media_object_id))
    : []
  const sheetMeta = resolveCurrentSheetMeta(node)
  const canOpenCharacterSheet =
    actions.capabilities.canGenerate &&
    !isRunning &&
    ((node.ref_type === 'look' && !refDeleted) || node.ref_type == null)

  return (
    <div
      className={`drama-canvas-node${selected ? ' is-selected' : ''}${isRef ? ' is-ref' : ''}${refDeleted ? ' is-deleted-ref' : ''}${isStale ? ' is-stale' : ''}${connState.isDimmed ? ' is-dimmed-target' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      {actions.capabilities.canEdit && (
        <CanvasNodeResizer
          kind="image"
          isVisible={Boolean(selected)}
          onCommit={(rect) => actions.onResizeNode(node.id, rect)}
        />
      )}
      <NodePorts
        node={node}
        actions={actions}
        isValidTarget={connState.isValidTarget}
        isValidSource={connState.isValidSource}
      />
      <NodeHeader node={node} taskState={taskState} submitting={submitting} actions={actions} />
      <div className="drama-canvas-node-body">
        <div className="drama-canvas-media-frame">
          {mediaId ? (
            <>
              <MediaImage
                objectId={mediaId}
                variant="thumb"
                loading="lazy"
                alt={previewTitle}
                className="drama-canvas-media-img"
              />
              <button
                type="button"
                className="drama-canvas-preview-btn nodrag nopan"
                title="查看高清大图"
                aria-label="查看高清大图"
                onClick={(event) => {
                  event.stopPropagation()
                  actions.onPreviewImage(mediaId, previewTitle, node.id, isRef ? null : node.current_result_id)
                }}
              >
                <EyeOutlined />
              </button>
              {actions.capabilities.canGenerate && !isRunning && (
                <div className="drama-canvas-image-hover-bar nodrag nopan">
                  <Tooltip title="图像精修（局部重绘 / 扩图 / AI 超分 / 透明抠图）">
                    <button
                      type="button"
                      className="drama-canvas-image-mini-btn"
                      aria-label="图像精修"
                      onClick={(event) => {
                        event.stopPropagation()
                        actions.onOpenImageStudio(node.id, mediaId)
                      }}
                    >
                      <HighlightOutlined />
                      <span>精修</span>
                    </button>
                  </Tooltip>
                  <Tooltip title="3D 导演机位台（环绕角度 / 俯仰 / 景别 / 焦段重拍）">
                    <button
                      type="button"
                      className="drama-canvas-image-mini-btn"
                      aria-label="3D 导演机位台"
                      onClick={(event) => {
                        event.stopPropagation()
                        actions.onOpenDirectorRig(node.id)
                      }}
                    >
                      <CameraOutlined />
                      <span>机位</span>
                    </button>
                  </Tooltip>
                  <Tooltip title="电影灯光控制器（三点布光 / 预设 / Relight 重打光）">
                    <button
                      type="button"
                      className="drama-canvas-image-mini-btn"
                      aria-label="电影灯光控制器"
                      onClick={(event) => {
                        event.stopPropagation()
                        actions.onOpenLightingModal(node.id)
                      }}
                    >
                      <BulbOutlined />
                      <span>布光</span>
                    </button>
                  </Tooltip>
                  {canOpenCharacterSheet && (
                    <Tooltip title="一键角色三视图（3×1）或 2×2 多表情设定表">
                      <button
                        type="button"
                        className="drama-canvas-image-mini-btn"
                        aria-label="一键角色三视图"
                        onClick={(event) => {
                          event.stopPropagation()
                          actions.onOpenCharacterSheet(node.id)
                        }}
                      >
                        <IdcardOutlined />
                        <span>三视图</span>
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="drama-canvas-media-empty">
              <PictureOutlined style={{ fontSize: 22, display: 'block', marginBottom: 4 }} />
              {refDeleted
                ? '来源已删除，不可作为输入'
                : isRef
                  ? '来源暂无选定图片'
                  : '暂无图片，可连入文本生成或拖入上传'}
            </div>
          )}
        </div>
        {taskState && <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />}
        {batchCandidates.length > 1 && (
          <div className="drama-canvas-batch-strip nodrag nopan" aria-label="同批次候选图快速切换">
            {batchCandidates.map((item, idx) => {
              const isCurrent = item.id === node.current_result_id
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`drama-canvas-batch-thumb${isCurrent ? ' is-active' : ''}`}
                  title={isCurrent ? `当前选中：候选 #${idx + 1}` : `切换为候选 #${idx + 1}`}
                  disabled={!actions.capabilities.canEdit}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (!isCurrent) actions.onSetCurrentResult(node.id, item.id)
                  }}
                >
                  <MediaImage
                    objectId={item.media_object_id!}
                    variant="thumb"
                    loading="lazy"
                    alt={`候选 ${idx + 1}`}
                    className="drama-canvas-batch-thumb-img"
                  />
                  <span className="drama-canvas-batch-index">{isCurrent ? <CheckOutlined /> : idx + 1}</span>
                </button>
              )
            })}
          </div>
        )}
        {!isRef && isStage3DRenderedSnapshot(node) && (
          <button
            type="button"
            className="drama-canvas-lighting-badge nodrag nopan"
            style={{
              background: palette.canvasStage3d.badgeBg,
              color: palette.canvasStage3d.badgeText,
              borderColor: palette.canvasStage3d.badgeBorder,
            }}
            title="点击返回源 3D 导演台对应机位调整并重新渲染"
            onClick={(event) => {
              event.stopPropagation()
              const params = node.current_result?.params
              const parentId =
                params && typeof params.from_node_id === 'string'
                  ? params.from_node_id
                  : params && typeof params.source_stage3d_node_id === 'string'
                    ? params.source_stage3d_node_id
                    : null
              const camId = params && typeof params.camera_id === 'string' ? params.camera_id : null
              if (parentId) {
                actions.onOpenStage3DModal(parentId, camId)
              } else {
                actions.onOpenInspector(node.id)
              }
            }}
          >
            <CodeSandboxOutlined />
            <span>
              3D 快照 ·{' '}
              {typeof node.current_result?.params.camera_name === 'string'
                ? node.current_result.params.camera_name
                : '虚拟机位'}
              {typeof node.current_result?.params.frame_label === 'string' && node.current_result.params.frame_label
                ? ` · ${node.current_result.params.frame_label}`
                : typeof node.current_result?.params.time_ms === 'number'
                  ? ` · ${(node.current_result.params.time_ms / 1000).toFixed(1)}s`
                  : ''}
              {node.current_result?.params.channel === 'depth' ? ' · Depth' : ' · Clay'}
            </span>
          </button>
        )}
        {!isRef && node.settings.lighting && (
          <button
            type="button"
            className="drama-canvas-lighting-badge nodrag nopan"
            style={{
              background: palette.canvasLighting.badgeBg,
              color: palette.canvasLighting.badgeText,
              borderColor: palette.canvasLighting.badgeBorder,
            }}
            disabled={!actions.capabilities.canEdit || isRunning}
            title={describeLightingRig(node.settings.lighting)}
            onClick={(event) => {
              event.stopPropagation()
              if (actions.capabilities.canEdit && !isRunning) actions.onOpenLightingModal(node.id)
            }}
          >
            <BulbOutlined />
            <span>{describeLightingRig(node.settings.lighting)}</span>
          </button>
        )}
        {!isRef && inlinePromptOpen && (
          <textarea
            className="drama-canvas-textarea drama-canvas-inline-prompt nodrag nowheel"
            aria-label="图片补充提示词"
            placeholder="可选：填写补充画面要求（追加在上游文本之后）…"
            value={node.text}
            readOnly={!actions.capabilities.canEdit}
            onChange={(e) => actions.onTextChange(node.id, e.target.value)}
          />
        )}
        {!isRef && !inlinePromptOpen && node.text.trim() && (
          <div className="drama-canvas-node-caption">{node.text}</div>
        )}
        {isRef && !refDeleted && node.reference?.subtitle && (
          <div className="drama-canvas-node-caption">{node.reference.subtitle}</div>
        )}
        {isRef && !refDeleted && node.ref_type === 'look' && !mediaId && canOpenCharacterSheet && (
          <div style={{ marginTop: 4 }}>
            <Button
              size="small"
              icon={<IdcardOutlined />}
              className="nodrag nopan"
              onClick={(event) => {
                event.stopPropagation()
                actions.onOpenCharacterSheet(node.id)
              }}
            >
              三视图/表情表
            </Button>
          </div>
        )}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}
        <NodeStatusFooter
          node={node}
          incomingTextCount={incomingTextCount}
          incomingImageCount={incomingImageCount}
          inlinePromptOpen={inlinePromptOpen}
          onTogglePrompt={() => setInlinePromptOpen((v) => !v)}
          extra={
            actions.capabilities.canEdit ? (
              <>
                {sheetMeta && !isRunning && (
                  <Tooltip
                    title={
                      sheetMeta.sheetType === 'turnaround_3view'
                        ? '无边框精确拆分为 正面 / 侧面 / 背面 3 张独立参考图'
                        : '无边框精确拆分为 4 张独立表情参考图'
                    }
                  >
                    <Button
                      size="small"
                      type="link"
                      icon={<AppstoreOutlined />}
                      aria-label="拆分设定表参考图"
                      style={{ paddingInline: 4 }}
                      onClick={(event) => {
                        event.stopPropagation()
                        actions.onSplitSheet(node.id, sheetMeta)
                      }}
                    >
                      拆{sheetMeta.cols * sheetMeta.rows}图
                    </Button>
                  </Tooltip>
                )}
                {!sheetMeta && mediaId && !isRunning && (
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        {
                          key: '3x3',
                          label: '3×3 切图展开为 9 镜',
                          onClick: () => actions.onSplitGrid(node.id, 3, 3),
                        },
                        {
                          key: '2x2',
                          label: '2×2 切图展开为 4 镜',
                          onClick: () => actions.onSplitGrid(node.id, 2, 2),
                        },
                      ],
                    }}
                  >
                    <Tooltip title="将宫格分镜接触表切图并展开为独立镜头流">
                      <Button
                        size="small"
                        type={node.settings.grid_cols ? 'link' : 'text'}
                        icon={<AppstoreOutlined />}
                        aria-label="宫格切图"
                        style={{ paddingInline: 4 }}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {node.settings.grid_cols ? '切图' : ''}
                      </Button>
                    </Tooltip>
                  </Dropdown>
                )}
                {!mediaId && !isRunning && (
                  <Tooltip title="预先配置节点电影布光参数（生图时自动注入）">
                    <Button
                      size="small"
                      type={node.settings.lighting ? 'link' : 'text'}
                      icon={<BulbOutlined />}
                      aria-label="配置节点电影布光"
                      style={{ paddingInline: 4 }}
                      onClick={(event) => {
                        event.stopPropagation()
                        actions.onOpenLightingModal(node.id)
                      }}
                    />
                  </Tooltip>
                )}
                <div className="drama-canvas-candidate-pills" role="group" aria-label="生图候选张数">
                  {CANDIDATE_COUNTS.map((cnt) => (
                    <button
                      key={cnt}
                      type="button"
                      className={`drama-canvas-candidate-pill${candidateCount === cnt ? ' is-active' : ''}`}
                      title={`每次并发生成 ${cnt} 张候选图`}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (candidateCount !== cnt) {
                          actions.onSettingsChange(node.id, { ...node.settings, candidate_count: cnt })
                        }
                      }}
                    >
                      {cnt}张
                    </button>
                  ))}
                </div>
              </>
            ) : null
          }
        />
      </div>
    </div>
  )
}, areBusinessNodePropsEqual)

export const VideoCanvasNode = memo(function VideoCanvasNode({ data, selected }: NodeProps<BusinessFlowNode>) {
  const palette = usePalette()
  const actions = useContext(CanvasNodeActionContext)
  const { node, taskState, submitting, incomingTextCount, incomingImageCount, incomingAudioCount, incomingVideoCount = 0 } = data
  const connState = useConnectionTargetState(node.id, actions)
  const [inlinePromptOpen, setInlinePromptOpen] = useState(false)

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
  const isStale = !isRef && !isRunning && Boolean(node.is_stale)
  const showError = !isRef && !isRunning && latest?.status === 'failed' && latest.error_message

  // 性能关键：默认仅展示海报帧缩略图，点击播放按钮后才挂载 <video> 播放器
  const [playingMediaId, setPlayingMediaId] = useState<string | null>(null)
  const playing = Boolean(mediaId && playingMediaId === mediaId)

  return (
    <div
      className={`drama-canvas-node${selected ? ' is-selected' : ''}${isRef ? ' is-ref' : ''}${refDeleted ? ' is-deleted-ref' : ''}${isStale ? ' is-stale' : ''}${connState.isDimmed ? ' is-dimmed-target' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      {actions.capabilities.canEdit && (
        <CanvasNodeResizer
          kind="video"
          isVisible={Boolean(selected)}
          onCommit={(rect) => actions.onResizeNode(node.id, rect)}
        />
      )}
      <NodePorts
        node={node}
        actions={actions}
        isValidTarget={connState.isValidTarget}
        isValidSource={connState.isValidSource}
      />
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
                  : node.settings.video_mode === 'lip_sync'
                    ? '待对口型：连入上游源视频与配音音频，或点击下方对口型配置'
                    : '暂无视频，可连入文本/图片生成或拖入上传'}
            </div>
          )}
        </div>
        {mediaId && playing && (
          <Button size="small" className="nodrag" onClick={() => setPlayingMediaId(null)}>
            收起播放器
          </Button>
        )}
        {taskState && <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />}
        {!isRef && isStage3DRenderedVideo(node) && (
          <button
            type="button"
            className="drama-canvas-lighting-badge nodrag nopan"
            style={{
              background: palette.canvasStage3d.badgeBg,
              color: palette.canvasStage3d.badgeText,
              borderColor: palette.canvasStage3d.badgeBorder,
            }}
            title="点击返回源 3D 导演台调整动画并重新渲染"
            onClick={(event) => {
              event.stopPropagation()
              const params = node.current_result?.params
              const parentId =
                params && typeof params.from_node_id === 'string'
                  ? params.from_node_id
                  : params && typeof params.source_stage3d_node_id === 'string'
                    ? params.source_stage3d_node_id
                    : null
              const camId = params && typeof params.camera_id === 'string' ? params.camera_id : null
              if (parentId) {
                actions.onOpenStage3DModal(parentId, camId)
              } else {
                actions.onOpenInspector(node.id)
              }
            }}
          >
            <CodeSandboxOutlined />
            <span>
              3D 动画 ·{' '}
              {typeof node.current_result?.params.camera_name === 'string'
                ? node.current_result.params.camera_name
                : '虚拟机位'}
              {typeof node.current_result?.params.fps === 'number'
                ? ` · ${node.current_result.params.fps}fps`
                : ''}
              {node.current_result?.params.channel === 'depth' ? ' · Depth' : ' · Clay'}
            </span>
          </button>
        )}
        {!isRef && (() => {
          const nativeBadges = describeVideoNativeBadges(node.settings)
          if (nativeBadges.length === 0) return null
          return (
            <div className="drama-canvas-node-badges" style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {nativeBadges.map((label) => (
                <span key={label} className="drama-canvas-meta-chip">
                  {label}
                </span>
              ))}
            </div>
          )
        })()}
        {!isRef && inlinePromptOpen && (
          <textarea
            className="drama-canvas-textarea drama-canvas-inline-prompt nodrag nowheel"
            aria-label="视频补充提示词"
            placeholder="可选：填写运镜或画面补充指令（追加在上游文本之后）…"
            value={node.text}
            readOnly={!actions.capabilities.canEdit}
            onChange={(e) => actions.onTextChange(node.id, e.target.value)}
          />
        )}
        {isRef && !refDeleted && node.reference?.prompt && (
          <div className="drama-canvas-node-caption" title={node.reference.prompt}>
            提示词：{node.reference.prompt}
          </div>
        )}
        {!isRef && !inlinePromptOpen && node.text.trim() && (
          <div className="drama-canvas-node-caption">{node.text}</div>
        )}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}
        {isRef && mediaId && actions.capabilities.canEdit && (
          <div className="drama-canvas-node-footer nodrag">
            <span className="drama-canvas-meta-chip">分镜视频</span>
            {actions.capabilities.canGenerate && (
              <Button size="small" type="link" icon={<AudioOutlined />} disabled={isRunning || submitting}
                onClick={(event) => { event.stopPropagation(); actions.onOpenVideoLipSync(node.id) }}>
                对口型
              </Button>
            )}
            <Button size="small" type="link" icon={<ClearOutlined />} disabled={isRunning || submitting}
              onClick={(event) => { event.stopPropagation(); actions.onOpenVideoErase(node.id) }}>
              去字幕/水印
            </Button>
            <Button size="small" type="link" icon={<ThunderboltOutlined />} disabled={isRunning || submitting}
              onClick={(event) => { event.stopPropagation(); actions.onOpenVideoEnhance(node.id) }}>
              画质增强
            </Button>
            <Tooltip title="抽取当前视频尾帧并自动连出下一镜头视频节点">
              <Button
                size="small"
                type="link"
                icon={<StepForwardOutlined />}
                disabled={isRunning || submitting}
                style={{ paddingInline: 4 }}
                onClick={(event) => {
                  event.stopPropagation()
                  actions.onExtractFrame(node.id, 'last', true)
                }}
              >
                抽尾帧续拍
              </Button>
            </Tooltip>
          </div>
        )}
        <NodeStatusFooter
          node={node}
          incomingTextCount={incomingTextCount}
          incomingImageCount={incomingImageCount}
          incomingAudioCount={incomingAudioCount}
          incomingVideoCount={incomingVideoCount}
          inlinePromptOpen={inlinePromptOpen}
          onTogglePrompt={() => setInlinePromptOpen((v) => !v)}
          extra={
            !isRunning && actions.capabilities.canEdit && (mediaId || node.settings.video_mode === 'lip_sync' || incomingVideoCount > 0) ? (
              <>
                {actions.capabilities.canGenerate && (
                  <Button size="small" type="link" icon={<AudioOutlined />} disabled={submitting}
                    onClick={(event) => { event.stopPropagation(); actions.onOpenVideoLipSync(node.id) }}>
                    对口型
                  </Button>
                )}
                {mediaId && (
                  <>
                    <Button size="small" type="link" icon={<ClearOutlined />} disabled={submitting}
                      onClick={(event) => { event.stopPropagation(); actions.onOpenVideoErase(node.id) }}>
                      去字幕/水印
                    </Button>
                    <Button size="small" type="link" icon={<ThunderboltOutlined />} disabled={submitting}
                      onClick={(event) => { event.stopPropagation(); actions.onOpenVideoEnhance(node.id) }}>
                      画质增强
                    </Button>
                    <Tooltip title="抽取当前视频尾帧为图片节点，并自动以首帧连接下一镜头视频节点">
                      <Button
                        size="small"
                        type="link"
                        icon={<StepForwardOutlined />}
                        style={{ paddingInline: 4 }}
                        onClick={(event) => {
                          event.stopPropagation()
                          actions.onExtractFrame(node.id, 'last', true)
                        }}
                      >
                        抽尾帧续拍
                      </Button>
                    </Tooltip>
                  </>
                )}
              </>
            ) : null
          }
        />
      </div>
    </div>
  )
}, areBusinessNodePropsEqual)

function areGroupNodePropsEqual(prev: NodeProps<GroupFlowNode>, next: NodeProps<GroupFlowNode>): boolean {
  return (
    prev.selected === next.selected &&
    prev.data.group === next.data.group &&
    prev.data.memberCount === next.data.memberCount &&
    prev.data.runnableCount === next.data.runnableCount &&
    prev.data.running === next.data.running &&
    prev.data.runProgressText === next.data.runProgressText
  )
}

export const GroupCanvasNode = memo(function GroupCanvasNode({ data, selected }: NodeProps<GroupFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const palette = usePalette()
  const { group, memberCount, runnableCount, running, runProgressText } = data
  const tone = palette.canvasGroups[group.color] ?? palette.canvasGroups.default
  const { canEdit, canGenerate } = actions.capabilities

  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(group.title)

  const commitTitle = () => {
    setEditingTitle(false)
    const trimmed = titleDraft.trim()
    if (trimmed && trimmed !== group.title) {
      actions.onUpdateGroup(group.id, { title: trimmed })
    } else {
      setTitleDraft(group.title)
    }
  }

  return (
    <div
      className={`drama-canvas-group${selected ? ' is-selected' : ''}`}
      style={{
        borderColor: tone.border,
        background: tone.bg,
      }}
      data-testid={`canvas-group-${group.id}`}
    >
      {canEdit && (
        <CanvasNodeResizer
          kind="group"
          isVisible={Boolean(selected)}
          onCommit={(rect) => {
            actions.onUpdateGroup(group.id, {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            })
          }}
        />
      )}
      <div className="drama-canvas-group-header" style={{ background: tone.headerBg, borderColor: tone.border }}>
        <div className="drama-canvas-group-heading">
          <span className="drama-canvas-group-dot" style={{ background: tone.dot }} />
          {editingTitle && canEdit ? (
            <Input
              size="small"
              className="nodrag nopan"
              style={{ width: 160 }}
              maxLength={100}
              value={titleDraft}
              autoFocus
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onPressEnter={commitTitle}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setEditingTitle(false)
                  setTitleDraft(group.title)
                }
              }}
            />
          ) : (
            <span
              className="drama-canvas-group-title"
              title={canEdit ? '双击重命名分组' : group.title}
              onDoubleClick={(e) => {
                if (!canEdit) return
                e.stopPropagation()
                setTitleDraft(group.title)
                setEditingTitle(true)
              }}
            >
              {group.title}
            </span>
          )}
          <span className="drama-canvas-group-count">{memberCount} 节点</span>
          {running && runProgressText && (
            <Tag color="processing" style={{ marginInlineEnd: 0 }}>
              {runProgressText}
            </Tag>
          )}
        </div>

        <div className="drama-canvas-group-actions nodrag nopan">
          {canGenerate && runnableCount > 0 && (
            <Tooltip title={running ? '停止整组运行' : '按组内上下游依赖依次运行'}>
              <Button
                size="small"
                type={running ? 'primary' : 'text'}
                danger={running}
                icon={running ? <StopOutlined /> : <PlayCircleOutlined />}
                onClick={(e) => {
                  e.stopPropagation()
                  if (running) actions.onStopGroupRun(group.id)
                  else actions.onRunGroup(group.id)
                }}
              >
                {running ? '停止' : '整组运行'}
              </Button>
            </Tooltip>
          )}
          {canEdit && (
            <>
              <Popover
                trigger="click"
                placement="bottom"
                content={
                  <div className="drama-canvas-menu-colors">
                    {GROUP_COLORS.map((c) => (
                      <button
                        key={c.key}
                        type="button"
                        title={c.label}
                        aria-label={`切换分组颜色${c.label}`}
                        className={`drama-canvas-color-dot${group.color === c.key ? ' is-active' : ''}`}
                        style={{ background: palette.canvasGroups[c.key].dot }}
                        onClick={() => actions.onUpdateGroup(group.id, { color: c.key })}
                      />
                    ))}
                  </div>
                }
              >
                <Tooltip title="切换分组颜色">
                  <Button
                    size="small"
                    type="text"
                    icon={<BgColorsOutlined />}
                    aria-label="切换分组颜色"
                    onClick={(e) => e.stopPropagation()}
                  />
                </Tooltip>
              </Popover>
              {memberCount > 0 && (
                <Tooltip title="将此分组存为可复用工作流模板">
                  <Button
                    size="small"
                    type="text"
                    icon={<SaveOutlined />}
                    aria-label="存为工作流模板"
                    onClick={(e) => {
                      e.stopPropagation()
                      actions.onSaveGroupAsWorkflow(group.id)
                    }}
                  />
                </Tooltip>
              )}
              <Tooltip title="解除分组（保留内部节点）">
                <Button
                  size="small"
                  type="text"
                  icon={<UngroupOutlined />}
                  aria-label="解除分组"
                  onClick={(e) => {
                    e.stopPropagation()
                    actions.onUngroup(group.id)
                  }}
                />
              </Tooltip>
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    {
                      key: 'ungroup',
                      icon: <UngroupOutlined />,
                      label: '仅删除分组框（保留节点）',
                      onClick: () => actions.onUngroup(group.id),
                    },
                    {
                      key: 'delete-all',
                      danger: true,
                      icon: <DeleteOutlined />,
                      label: `删除分组及内部 ${memberCount} 个节点`,
                      onClick: () => actions.onDeleteGroupWithMembers(group.id),
                    },
                  ],
                }}
              >
                <Tooltip title="删除分组">
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    aria-label="删除分组"
                    onClick={(e) => e.stopPropagation()}
                  />
                </Tooltip>
              </Dropdown>
            </>
          )}
        </div>
      </div>
    </div>
  )
}, areGroupNodePropsEqual)

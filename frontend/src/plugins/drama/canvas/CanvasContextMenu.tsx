import {
  AimOutlined,
  AppstoreAddOutlined,
  AppstoreOutlined,
  AudioOutlined,
  BorderOuterOutlined,
  BulbOutlined,
  CameraOutlined,
  CodeSandboxOutlined,
  CommentOutlined,
  CopyOutlined,
  DeleteOutlined,
  DisconnectOutlined,
  ExportOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderAddOutlined,
  GroupOutlined,
  HighlightOutlined,
  IdcardOutlined,
  InfoCircleOutlined,
  OrderedListOutlined,
  PartitionOutlined,
  PictureOutlined,
  PlayCircleOutlined,
  RedoOutlined,
  SaveOutlined,
  ScissorOutlined,
  SendOutlined,
  SnippetsOutlined,
  SoundOutlined,
  StepForwardOutlined,
  StopOutlined,
  SwapOutlined,
  ThunderboltOutlined,
  UndoOutlined,
  UngroupOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { usePalette } from '../../../theme/usePalette'
import { allowedTypesForPort } from './layout'
import { isStage3DRenderedDerived, nodeTypeLabel, outputKind, resolveCurrentSheetMeta } from './model'
import type { CanvasCapabilities } from './taskState'
import type { CanvasEdge, CanvasGroup, CanvasNode, EdgeRole, GroupColor, NodeType, ResolvedSheetMeta } from './types'

export type CanvasMenuState =
  | { kind: 'pane'; clientX: number; clientY: number; flowX: number; flowY: number }
  | { kind: 'node'; clientX: number; clientY: number; nodeId: string }
  | { kind: 'group'; clientX: number; clientY: number; groupId: string }
  | { kind: 'edge'; clientX: number; clientY: number; sourceId: string; targetId: string }
  | {
      kind: 'quick-create'
      clientX: number
      clientY: number
      flowX: number
      flowY: number
      connectFrom?: { nodeId: string; handleType: 'source' | 'target' }
    }

const GROUP_COLOR_OPTIONS: Array<{ key: GroupColor; label: string }> = [
  { key: 'default', label: '默认' },
  { key: 'blue', label: '海蓝' },
  { key: 'green', label: '松绿' },
  { key: 'amber', label: '琥珀' },
  { key: 'purple', label: '暮紫' },
  { key: 'rose', label: '绯红' },
]

function typeIcon(type: NodeType) {
  if (type === 'note') return <SnippetsOutlined />
  if (type === 'stage3d') return <CodeSandboxOutlined />
  if (type === 'text') return <FileTextOutlined />
  if (type === 'script') return <OrderedListOutlined />
  if (type === 'image') return <PictureOutlined />
  if (type === 'audio') return <SoundOutlined />
  return <VideoCameraOutlined />
}

export interface CanvasContextMenuProps {
  menu: CanvasMenuState | null
  capabilities: CanvasCapabilities
  nodes: readonly CanvasNode[]
  edges: readonly CanvasEdge[]
  groups: readonly CanvasGroup[]
  selectedNodeIds: ReadonlySet<string>
  runningNodeIds: ReadonlySet<string>
  runningGroupIds: ReadonlySet<string>
  hasClipboard: boolean
  canUndo: boolean
  canRedo: boolean
  onClose: () => void
  onCreateNode: (type: NodeType, pos: { x: number; y: number }, connectFrom?: { nodeId: string; handleType: 'source' | 'target' }) => void
  onCreateEmptyGroup: (pos: { x: number; y: number }) => void
  onPasteAt: (pos: { x: number; y: number }) => void
  onAutoLayout: () => void
  onFitView: () => void
  onResetZoom: () => void
  onUndo: () => void
  onRedo: () => void
  onOpenInspector: (nodeId: string) => void
  onRunNode: (nodeId: string) => void
  onCancelNode: (nodeId: string) => void
  onPreviewImage: (objectId: string, title: string, nodeId?: string, resultId?: number | null) => void
  onNoteColorChange?: (nodeId: string, color: GroupColor) => void
  onOpenVideoReview?: (nodeId: string) => void
  canComment?: boolean
  onOpenComments?: (nodeId: string) => void
  onCopySelected: (fallbackNodeId?: string, fallbackGroupId?: string) => void
  onDuplicateNode: (nodeId: string) => void
  onDeleteNodes: (nodeIds: string[]) => void
  onDeleteEdge: (sourceId: string, targetId: string) => void
  onChangeEdgeRole: (sourceId: string, targetId: string, role: EdgeRole) => void
  onExtractFrame: (nodeId: string, position: 'first' | 'last', spawnNextVideo: boolean) => void
  onSplitGrid: (nodeId: string, cols: 2 | 3, rows: 2 | 3) => void
  onSplitSheet?: (nodeId: string, meta: ResolvedSheetMeta) => void
  onOpenImageStudio: (nodeId: string, mediaObjectId: string) => void
  onOpenDirectorRig: (nodeId: string) => void
  onOpenStage3DModal?: (nodeId: string, initialCameraId?: string | null) => void
  onOpenLightingModal?: (nodeId: string) => void
  onOpenCharacterSheet?: (nodeId: string) => void
  onOpenVideoLipSync?: (nodeId: string) => void
  onOpenVideoEnhance?: (nodeId: string) => void
  onOpenPromote: (nodeId: string) => void
  onOpenEpisodeWriteback: (nodeId: string) => void
  onDisconnectNodeEdges: (nodeId: string, direction: 'in' | 'out' | 'all') => void
  onFocusNode: (nodeId: string) => void
  onGroupSelected: (nodeIds: string[]) => void
  onAssignNodeGroup: (nodeId: string, groupId: string | null) => void
  onSaveSelectionAsWorkflow: (nodeIds: string[], groupIds?: string[]) => void
  onUpdateGroup: (groupId: string, patch: { color?: GroupColor }) => void
  onRunGroup: (groupId: string) => void
  onStopGroupRun: (groupId: string) => void
  onUngroup: (groupId: string) => void
  onDeleteGroupWithMembers: (groupId: string) => void
  onOpenWorkflowSidebar: () => void
  onDeriveFromNode: (nodeId: string, type: NodeType) => void
}

export default function CanvasContextMenu(props: CanvasContextMenuProps) {
  const { menu, capabilities, onClose } = props
  const palette = usePalette()
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })

  useLayoutEffect(() => {
    if (!menu) return
    const el = ref.current
    const menuW = el?.offsetWidth ?? 232
    const menuH = el?.offsetHeight ?? 280
    const pad = 12
    const maxLeft = Math.max(pad, window.innerWidth - menuW - pad)
    const maxTop = Math.max(pad, window.innerHeight - menuH - pad)
    setPos({
      left: Math.min(Math.max(pad, menu.clientX), maxLeft),
      top: Math.min(Math.max(pad, menu.clientY), maxTop),
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && ref.current.contains(event.target as Node)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onWheel = () => onClose()
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('wheel', onWheel)
    }
  }, [menu, onClose])

  if (!menu) return null

  const run = (fn: () => void) => {
    onClose()
    fn()
  }

  if (menu.kind === 'quick-create') {
    const sourceNode = menu.connectFrom
      ? props.nodes.find((n) => n.id === menu.connectFrom!.nodeId) ?? null
      : null
    const types: NodeType[] =
      sourceNode && menu.connectFrom
        ? allowedTypesForPort(sourceNode, menu.connectFrom.handleType)
        : ['text', 'script', 'image', 'stage3d', 'audio', 'video', 'note']
    const directionHint =
      menu.connectFrom?.handleType === 'target'
        ? '新建上游节点并自动连入'
        : menu.connectFrom?.handleType === 'source'
          ? '新建下游节点并自动连线'
          : '在当前位置新建节点'

    return (
      <div
        ref={ref}
        className="drama-canvas-context-menu"
        style={{ left: pos.left, top: pos.top }}
        role="menu"
        aria-label="快速新建节点"
      >
        <div className="drama-canvas-menu-section-title">{directionHint}</div>
        {types.length === 0 ? (
          <div className="drama-canvas-menu-empty">该端口暂不支持连出新节点</div>
        ) : (
          types.map((t) => (
            <button
              key={t}
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onCreateNode(t, { x: menu.flowX, y: menu.flowY }, menu.connectFrom))}
            >
              <span className="drama-canvas-menu-item-main">
                {typeIcon(t)}
                <span>新建{nodeTypeLabel(t)}节点</span>
              </span>
              <span className="drama-canvas-menu-shortcut">
                {t === 'text'
                  ? '提示词/改写'
                  : t === 'script'
                    ? '拆镜/9宫格'
                    : t === 'image'
                      ? '生图/上传'
                      : t === 'stage3d'
                        ? '3D布景/摆姿'
                        : t === 'audio'
                          ? '配音/上传'
                          : t === 'note'
                            ? '导演笔记/备忘'
                            : '生视频/上传'}
              </span>
            </button>
          ))
        )}
        {!menu.connectFrom && capabilities.canEdit && (
          <>
            <div className="drama-canvas-menu-divider" />
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onCreateEmptyGroup({ x: menu.flowX, y: menu.flowY }))}
            >
              <span className="drama-canvas-menu-item-main">
                <BorderOuterOutlined />
                <span>新建分组框</span>
              </span>
            </button>
          </>
        )}
      </div>
    )
  }

  if (menu.kind === 'edge') {
    const edgeObj = props.edges.find((e) => e.source_id === menu.sourceId && e.target_id === menu.targetId)
    const curRole: EdgeRole = edgeObj?.role ?? 'default'
    const srcNode = props.nodes.find((n) => n.id === menu.sourceId)
    const dstNode = props.nodes.find((n) => n.id === menu.targetId)
    const isImageToVideo = Boolean(srcNode && dstNode && outputKind(srcNode) === 'image' && dstNode.type === 'video')
    const isVideoToVideo = Boolean(
      srcNode && dstNode && outputKind(srcNode) === 'video' && dstNode.type === 'video' && dstNode.ref_type == null,
    )

    return (
      <div
        ref={ref}
        className="drama-canvas-context-menu"
        style={{ left: pos.left, top: pos.top }}
        role="menu"
        aria-label="连线右键菜单"
      >
        <div className="drama-canvas-menu-section-title">连线操作</div>
        {capabilities.canEdit && isImageToVideo && (
          <>
            {(
              [
                { role: 'first_frame', label: '设为视频首帧' },
                { role: 'last_frame', label: '设为视频尾帧' },
                { role: 'reference', label: '设为参考图' },
                { role: 'default', label: '恢复默认角色' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.role}
                type="button"
                className="drama-canvas-menu-item"
                disabled={curRole === opt.role}
                onClick={() => run(() => props.onChangeEdgeRole(menu.sourceId, menu.targetId, opt.role))}
              >
                <span className="drama-canvas-menu-item-main">
                  <SwapOutlined />
                  <span>{opt.label}</span>
                </span>
                {curRole === opt.role && <span className="drama-canvas-menu-shortcut">当前</span>}
              </button>
            ))}
            <div className="drama-canvas-menu-divider" />
          </>
        )}
        {capabilities.canEdit && isVideoToVideo && (
          <>
            {(
              [
                { role: 'motion_ref', label: '设为动作参考（V2V 动作迁移）' },
                { role: 'style_ref', label: '设为视频重绘（风格/主体迁移）' },
                { role: 'default', label: '设为对口型源视频' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.role}
                type="button"
                className="drama-canvas-menu-item"
                disabled={curRole === opt.role}
                onClick={() => run(() => props.onChangeEdgeRole(menu.sourceId, menu.targetId, opt.role))}
              >
                <span className="drama-canvas-menu-item-main">
                  <SwapOutlined />
                  <span>{opt.label}</span>
                </span>
                {curRole === opt.role && <span className="drama-canvas-menu-shortcut">当前</span>}
              </button>
            ))}
            <div className="drama-canvas-menu-divider" />
          </>
        )}
        {capabilities.canEdit && (
          <button
            type="button"
            className="drama-canvas-menu-item is-danger"
            onClick={() => run(() => props.onDeleteEdge(menu.sourceId, menu.targetId))}
          >
            <span className="drama-canvas-menu-item-main">
              <ScissorOutlined />
              <span>断开连线</span>
            </span>
            <span className="drama-canvas-menu-shortcut">Del</span>
          </button>
        )}
        <button
          type="button"
          className="drama-canvas-menu-item"
          onClick={() => run(() => props.onFocusNode(menu.sourceId))}
        >
          <span className="drama-canvas-menu-item-main">
            <AimOutlined />
            <span>定位上游节点</span>
          </span>
        </button>
        <button
          type="button"
          className="drama-canvas-menu-item"
          onClick={() => run(() => props.onFocusNode(menu.targetId))}
        >
          <span className="drama-canvas-menu-item-main">
            <AimOutlined />
            <span>定位下游节点</span>
          </span>
        </button>
      </div>
    )
  }

  if (menu.kind === 'group') {
    const group = props.groups.find((g) => g.id === menu.groupId)
    if (!group) return null
    const members = props.nodes.filter((n) => n.group_id === group.id)
    const isGroupRunning = props.runningGroupIds.has(group.id)
    const hasRunnable = members.some(
      (n) => n.ref_type == null && n.type !== 'note' && n.type !== 'stage3d' && !isStage3DRenderedDerived(n),
    )

    return (
      <div
        ref={ref}
        className="drama-canvas-context-menu"
        style={{ left: pos.left, top: pos.top }}
        role="menu"
        aria-label="分组右键菜单"
      >
        <div className="drama-canvas-menu-section-title">
          分组：{group.title}（{members.length} 节点）
        </div>
        {capabilities.canGenerate && hasRunnable && (
          <button
            type="button"
            className={`drama-canvas-menu-item${isGroupRunning ? ' is-danger' : ''}`}
            onClick={() => run(() => (isGroupRunning ? props.onStopGroupRun(group.id) : props.onRunGroup(group.id)))}
          >
            <span className="drama-canvas-menu-item-main">
              {isGroupRunning ? <StopOutlined /> : <PlayCircleOutlined />}
              <span>{isGroupRunning ? '停止整组运行' : '整组按链路运行'}</span>
            </span>
          </button>
        )}
        {capabilities.canEdit && (
          <>
            <div className="drama-canvas-menu-colors">
              {GROUP_COLOR_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  title={`颜色：${opt.label}`}
                  aria-label={`分组颜色${opt.label}`}
                  className={`drama-canvas-color-dot${group.color === opt.key ? ' is-active' : ''}`}
                  style={{ background: palette.canvasGroups[opt.key].dot }}
                  onClick={() => run(() => props.onUpdateGroup(group.id, { color: opt.key }))}
                />
              ))}
            </div>
            <div className="drama-canvas-menu-divider" />
            {members.length > 0 && (
              <button
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onSaveSelectionAsWorkflow([], [group.id]))}
              >
                <span className="drama-canvas-menu-item-main">
                  <SaveOutlined />
                  <span>存为工作流模板</span>
                </span>
              </button>
            )}
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onCopySelected(undefined, group.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <CopyOutlined />
                <span>复制整个分组</span>
              </span>
            </button>
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onUngroup(group.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <UngroupOutlined />
                <span>解除分组（保留节点）</span>
              </span>
              <span className="drama-canvas-menu-shortcut">⇧⌘G</span>
            </button>
            <div className="drama-canvas-menu-divider" />
            <button
              type="button"
              className="drama-canvas-menu-item is-danger"
              onClick={() => run(() => props.onDeleteGroupWithMembers(group.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <DeleteOutlined />
                <span>删除分组及内部节点</span>
              </span>
            </button>
          </>
        )}
      </div>
    )
  }

  if (menu.kind === 'node') {
    const node = props.nodes.find((n) => n.id === menu.nodeId)
    if (!node) return null
    const isMulti = props.selectedNodeIds.has(node.id) && props.selectedNodeIds.size > 1
    const targetIds = isMulti ? [...props.selectedNodeIds] : [node.id]
    const isRef = node.ref_type != null
    const isNote = node.type === 'note'
    const isStage3d = node.type === 'stage3d'
    const isRenderedSnapshot = isStage3DRenderedDerived(node)
    const isRunning = props.runningNodeIds.has(node.id)
    const downstreamTypes = allowedTypesForPort(node, 'source')
    const inCount = props.edges.filter((e) => e.target_id === node.id).length
    const outCount = props.edges.filter((e) => e.source_id === node.id).length
    const previewImgId =
      node.type === 'image'
        ? isRef
          ? node.reference?.deleted
            ? null
            : (node.reference?.media_object_id ?? null)
          : (node.current_result?.media_object_id ?? null)
        : node.type === 'stage3d'
          ? (node.current_result?.media_object_id ?? null)
          : null
    const sheetMeta = resolveCurrentSheetMeta(node)
    const canCharacterSheet =
      capabilities.canGenerate &&
      !isRunning &&
      node.type === 'image' &&
      ((node.ref_type === 'look' && !node.reference?.deleted) || !isRef)

    return (
      <div
        ref={ref}
        className="drama-canvas-context-menu"
        style={{ left: pos.left, top: pos.top }}
        role="menu"
        aria-label="节点右键菜单"
      >
        <div className="drama-canvas-menu-section-title">
          {isMulti ? `已选 ${targetIds.length} 个节点` : `${nodeTypeLabel(node.type)}节点操作`}
        </div>
        {!isMulti && isStage3d && props.onOpenStage3DModal && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onOpenStage3DModal?.(node.id))}
          >
            <span className="drama-canvas-menu-item-main">
              <CodeSandboxOutlined />
              <span>{capabilities.canEdit ? '进入 3D 空间导演台' : '预览 3D 导演台'}</span>
            </span>
          </button>
        )}
        {!isMulti &&
          isRenderedSnapshot &&
          typeof node.current_result?.params.source_stage3d_node_id === 'string' &&
          props.onOpenStage3DModal && (
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => {
                const params = node.current_result?.params
                const parentId = typeof params?.source_stage3d_node_id === 'string' ? params.source_stage3d_node_id : null
                const camId = typeof params?.camera_id === 'string' ? params.camera_id : null
                if (parentId) run(() => props.onOpenStage3DModal?.(parentId, camId))
              }}
            >
              <span className="drama-canvas-menu-item-main">
                <CodeSandboxOutlined />
                <span>回到 3D 导演台重渲该机位</span>
              </span>
            </button>
          )}
        {!isMulti && !isRef && !isNote && !isStage3d && !isRenderedSnapshot && capabilities.canGenerate && (
          <button
            type="button"
            className={`drama-canvas-menu-item${isRunning ? ' is-danger' : ''}`}
            onClick={() => run(() => (isRunning ? props.onCancelNode(node.id) : props.onRunNode(node.id)))}
          >
            <span className="drama-canvas-menu-item-main">
              {isRunning ? <StopOutlined /> : <ThunderboltOutlined />}
              <span>{isRunning ? '取消生成' : '立即生成'}</span>
            </span>
          </button>
        )}
        {!isMulti && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onOpenInspector(node.id))}
          >
            <span className="drama-canvas-menu-item-main">
              <InfoCircleOutlined />
              <span>{isNote ? '打开便签详情' : '打开详情与历史'}</span>
            </span>
          </button>
        )}
        {!isMulti && previewImgId && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onPreviewImage(previewImgId, node.reference?.title || '节点图片', node.id, isRef ? null : node.current_result_id))}
          >
            <span className="drama-canvas-menu-item-main">
              <EyeOutlined />
              <span>查看高清大图</span>
            </span>
          </button>
        )}
        {!isMulti && props.canComment && props.onOpenComments && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onOpenComments?.(node.id))}
          >
            <span className="drama-canvas-menu-item-main">
              <CommentOutlined />
              <span>审片批注</span>
            </span>
          </button>
        )}
        {!isMulti && props.canComment && node.type === 'video' && props.onOpenVideoReview && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            disabled={isRef ? node.reference?.deleted || !node.reference?.media_object_id : !node.current_result?.media_object_id}
            onClick={() => run(() => props.onOpenVideoReview?.(node.id))}
          >
            <span className="drama-canvas-menu-item-main">
              <VideoCameraOutlined />
              <span>帧级审片</span>
            </span>
          </button>
        )}
        {!isMulti && isNote && capabilities.canEdit && props.onNoteColorChange && (
          <div className="drama-canvas-menu-colors" aria-label="便签底色">
            {GROUP_COLOR_OPTIONS.map((item) => (
              <button
                key={item.key}
                type="button"
                title={`便签底色：${item.label}`}
                aria-label={`便签底色：${item.label}`}
                aria-pressed={(node.settings.color ?? 'amber') === item.key}
                className={`drama-canvas-color-dot${(node.settings.color ?? 'amber') === item.key ? ' is-active' : ''}`}
                style={{ background: palette.canvasNotes[item.key].dot }}
                onClick={() => run(() => props.onNoteColorChange?.(node.id, item.key))}
              />
            ))}
          </div>
        )}
        {!isMulti && capabilities.canGenerate && node.type === 'image' && !isRunning && previewImgId && (
          <>
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onOpenImageStudio(node.id, previewImgId))}
            >
              <span className="drama-canvas-menu-item-main">
                <HighlightOutlined />
                <span>图像精修（重绘 / 扩图 / 放大 / 抠图）</span>
              </span>
            </button>
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onOpenDirectorRig(node.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <CameraOutlined />
                <span>3D 导演机位台重拍</span>
              </span>
            </button>
            {props.onOpenLightingModal && (
              <button
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onOpenLightingModal?.(node.id))}
              >
                <span className="drama-canvas-menu-item-main">
                  <BulbOutlined />
                  <span>电影灯光控制器（Relight）</span>
                </span>
              </button>
            )}
          </>
        )}
        {!isMulti && !isRef && capabilities.canEdit && node.type === 'image' && !isRunning && !previewImgId && props.onOpenLightingModal && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onOpenLightingModal?.(node.id))}
          >
            <span className="drama-canvas-menu-item-main">
              <BulbOutlined />
              <span>配置节点电影布光参数</span>
            </span>
          </button>
        )}
        {!isMulti && canCharacterSheet && props.onOpenCharacterSheet && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onOpenCharacterSheet?.(node.id))}
          >
            <span className="drama-canvas-menu-item-main">
              <IdcardOutlined />
              <span>一键角色三视图 / 表情设定表</span>
            </span>
          </button>
        )}
        {!isMulti && !isRef && capabilities.canEdit && !isRunning && sheetMeta && props.onSplitSheet && (
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onSplitSheet?.(node.id, sheetMeta))}
          >
            <span className="drama-canvas-menu-item-main">
              <AppstoreOutlined />
              <span>
                {sheetMeta.sheetType === 'turnaround_3view'
                  ? '一键拆分为 3 张独立参考图'
                  : '一键拆分为 4 张表情参考图'}
              </span>
            </span>
          </button>
        )}
        {!isMulti && !isRef && capabilities.canEdit && node.type === 'image' && !isRunning && previewImgId && (
          <>
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onSplitGrid(node.id, 3, 3))}
            >
              <span className="drama-canvas-menu-item-main">
                <AppstoreOutlined />
                <span>3×3 宫格切图展开（9 镜）</span>
              </span>
            </button>
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onSplitGrid(node.id, 2, 2))}
            >
              <span className="drama-canvas-menu-item-main">
                <AppstoreOutlined />
                <span>2×2 宫格切图展开（4 镜）</span>
              </span>
            </button>
          </>
        )}
        {!isMulti &&
          !isRef &&
          capabilities.canPromote &&
          (node.type === 'image' || node.type === 'video') &&
          node.current_result?.status === 'ready' &&
          Boolean(node.current_result.media_object_id) && (
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onOpenPromote(node.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <SendOutlined />
                <span>回写至剧内{node.type === 'image' ? '资产' : '分镜'}</span>
              </span>
            </button>
          )}
        {!isMulti &&
          !isRef &&
          capabilities.canEdit &&
          node.type === 'script' &&
          Array.isArray(node.current_result?.params?.shots) &&
          node.current_result.params.shots.length > 0 && (
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onOpenEpisodeWriteback(node.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <ExportOutlined />
                <span>批量写入剧集分镜表</span>
              </span>
            </button>
          )}
        {!isMulti &&
          capabilities.canEdit &&
          capabilities.canGenerate &&
          node.type === 'video' &&
          !isRunning &&
          props.onOpenVideoLipSync &&
          Boolean(
            isRef
              ? !node.reference?.deleted && node.reference?.media_object_id
              : (node.current_result?.status === 'ready' && node.current_result.media_object_id) ||
                  node.settings.video_mode === 'lip_sync',
          ) && (
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onOpenVideoLipSync?.(node.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <AudioOutlined />
                <span>{isRef ? '后配音对口型（派生新视频）' : '后配音对口型'}</span>
              </span>
            </button>
          )}
        {!isMulti &&
          capabilities.canEdit &&
          node.type === 'video' &&
          !isRunning &&
          Boolean(
            isRef
              ? !node.reference?.deleted && node.reference?.media_object_id
              : node.current_result?.status === 'ready' && node.current_result.media_object_id,
          ) && (
            <>
              {props.onOpenVideoEnhance && (
                <button
                  type="button"
                  className="drama-canvas-menu-item"
                  onClick={() => run(() => props.onOpenVideoEnhance?.(node.id))}
                >
                  <span className="drama-canvas-menu-item-main">
                    <ThunderboltOutlined />
                    <span>{isRef ? '画质增强（AI 超分 / 60fps 插帧，派生新视频）' : '画质增强（AI 超分 / 60fps 插帧）'}</span>
                  </span>
                </button>
              )}
              <button
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onExtractFrame(node.id, 'last', true))}
              >
                <span className="drama-canvas-menu-item-main">
                  <StepForwardOutlined />
                  <span>抽尾帧并续拍下一镜</span>
                </span>
              </button>
              <button
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onExtractFrame(node.id, 'last', false))}
              >
                <span className="drama-canvas-menu-item-main">
                  <PictureOutlined />
                  <span>仅抽取尾帧为图片节点</span>
                </span>
              </button>
            </>
          )}
        {capabilities.canEdit && !isMulti && downstreamTypes.length > 0 && (
          <>
            <div className="drama-canvas-menu-divider" />
            <div className="drama-canvas-menu-section-title">快速连出下游</div>
            {downstreamTypes.map((t) => (
              <button
                key={t}
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onDeriveFromNode(node.id, t))}
              >
                <span className="drama-canvas-menu-item-main">
                  {typeIcon(t)}
                  <span>连出新{nodeTypeLabel(t)}节点</span>
                </span>
              </button>
            ))}
          </>
        )}
        {capabilities.canEdit && (
          <>
            <div className="drama-canvas-menu-divider" />
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onCopySelected(node.id))}
            >
              <span className="drama-canvas-menu-item-main">
                <CopyOutlined />
                <span>{isMulti ? `复制所选（${targetIds.length}）` : '复制节点'}</span>
              </span>
              <span className="drama-canvas-menu-shortcut">⌘C</span>
            </button>
            {!isMulti && !isRef && !isRunning && (
              <button
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onDuplicateNode(node.id))}
              >
                <span className="drama-canvas-menu-item-main">
                  <SnippetsOutlined />
                  <span>{isNote ? '创建便签副本' : '创建副本（含结果媒体）'}</span>
                </span>
              </button>
            )}
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onGroupSelected(targetIds))}
            >
              <span className="drama-canvas-menu-item-main">
                <GroupOutlined />
                <span>{isMulti ? `打包为分组（${targetIds.length}）` : '为此节点建分组框'}</span>
              </span>
              <span className="drama-canvas-menu-shortcut">⌘G</span>
            </button>
            {!isMulti && node.group_id && (
              <button
                type="button"
                className="drama-canvas-menu-item"
                onClick={() => run(() => props.onAssignNodeGroup(node.id, null))}
              >
                <span className="drama-canvas-menu-item-main">
                  <UngroupOutlined />
                  <span>移出当前分组</span>
                </span>
              </button>
            )}
            <button
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onSaveSelectionAsWorkflow(targetIds))}
            >
              <span className="drama-canvas-menu-item-main">
                <SaveOutlined />
                <span>存为工作流模板</span>
              </span>
            </button>
            {!isMulti && (inCount > 0 || outCount > 0) && (
              <>
                <div className="drama-canvas-menu-divider" />
                {inCount > 0 && (
                  <button
                    type="button"
                    className="drama-canvas-menu-item"
                    onClick={() => run(() => props.onDisconnectNodeEdges(node.id, 'in'))}
                  >
                    <span className="drama-canvas-menu-item-main">
                      <DisconnectOutlined />
                      <span>断开所有输入连线（{inCount}）</span>
                    </span>
                  </button>
                )}
                {outCount > 0 && (
                  <button
                    type="button"
                    className="drama-canvas-menu-item"
                    onClick={() => run(() => props.onDisconnectNodeEdges(node.id, 'out'))}
                  >
                    <span className="drama-canvas-menu-item-main">
                      <DisconnectOutlined />
                      <span>断开所有输出连线（{outCount}）</span>
                    </span>
                  </button>
                )}
              </>
            )}
            <div className="drama-canvas-menu-divider" />
            <button
              type="button"
              className="drama-canvas-menu-item is-danger"
              disabled={!isMulti && isRunning}
              onClick={() => run(() => props.onDeleteNodes(targetIds))}
            >
              <span className="drama-canvas-menu-item-main">
                <DeleteOutlined />
                <span>{isMulti ? `删除所选 ${targetIds.length} 个节点` : '删除节点'}</span>
              </span>
              <span className="drama-canvas-menu-shortcut">Del</span>
            </button>
          </>
        )}
      </div>
    )
  }

  // 画布空白处右键
  return (
    <div
      ref={ref}
      className="drama-canvas-context-menu"
      style={{ left: pos.left, top: pos.top }}
      role="menu"
      aria-label="画布右键菜单"
    >
      {capabilities.canEdit && (
        <>
          <div className="drama-canvas-menu-section-title">在此处新建</div>
          {(['text', 'script', 'image', 'stage3d', 'audio', 'video', 'note'] as NodeType[]).map((t) => (
            <button
              key={t}
              type="button"
              className="drama-canvas-menu-item"
              onClick={() => run(() => props.onCreateNode(t, { x: menu.flowX, y: menu.flowY }))}
            >
              <span className="drama-canvas-menu-item-main">
                {typeIcon(t)}
                <span>新建{nodeTypeLabel(t)}节点</span>
              </span>
            </button>
          ))}
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(() => props.onCreateEmptyGroup({ x: menu.flowX, y: menu.flowY }))}
          >
            <span className="drama-canvas-menu-item-main">
              <FolderAddOutlined />
              <span>新建分组框</span>
            </span>
          </button>
          <button
            type="button"
            className="drama-canvas-menu-item"
            onClick={() => run(props.onOpenWorkflowSidebar)}
          >
            <span className="drama-canvas-menu-item-main">
              <AppstoreAddOutlined />
              <span>插入工作流模板…</span>
            </span>
          </button>
          <div className="drama-canvas-menu-divider" />
          <button
            type="button"
            className="drama-canvas-menu-item"
            disabled={!props.hasClipboard}
            onClick={() => run(() => props.onPasteAt({ x: menu.flowX, y: menu.flowY }))}
          >
            <span className="drama-canvas-menu-item-main">
              <SnippetsOutlined />
              <span>粘贴到此位置</span>
            </span>
            <span className="drama-canvas-menu-shortcut">⌘V</span>
          </button>
          <button
            type="button"
            className="drama-canvas-menu-item"
            disabled={props.nodes.length === 0}
            onClick={() => run(props.onAutoLayout)}
          >
            <span className="drama-canvas-menu-item-main">
              <PartitionOutlined />
              <span>一键自动整理布局</span>
            </span>
          </button>
          <div className="drama-canvas-menu-divider" />
          <button
            type="button"
            className="drama-canvas-menu-item"
            disabled={!props.canUndo}
            onClick={() => run(props.onUndo)}
          >
            <span className="drama-canvas-menu-item-main">
              <UndoOutlined />
              <span>撤销</span>
            </span>
            <span className="drama-canvas-menu-shortcut">⌘Z</span>
          </button>
          <button
            type="button"
            className="drama-canvas-menu-item"
            disabled={!props.canRedo}
            onClick={() => run(props.onRedo)}
          >
            <span className="drama-canvas-menu-item-main">
              <RedoOutlined />
              <span>重做</span>
            </span>
            <span className="drama-canvas-menu-shortcut">⇧⌘Z</span>
          </button>
          <div className="drama-canvas-menu-divider" />
        </>
      )}
      <div className="drama-canvas-menu-section-title">视图</div>
      <button type="button" className="drama-canvas-menu-item" onClick={() => run(props.onFitView)}>
        <span className="drama-canvas-menu-item-main">
          <AimOutlined />
          <span>适配全部节点</span>
        </span>
        <span className="drama-canvas-menu-shortcut">F</span>
      </button>
      <button type="button" className="drama-canvas-menu-item" onClick={() => run(props.onResetZoom)}>
        <span className="drama-canvas-menu-item-main">
          <AimOutlined />
          <span>重置缩放 100%</span>
        </span>
        <span className="drama-canvas-menu-shortcut">0</span>
      </button>
    </div>
  )
}

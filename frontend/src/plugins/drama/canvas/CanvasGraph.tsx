// 短剧无限画布图形层（仅由懒加载的 CanvasPage 引入，@xyflow/react 不进入入口与 vendor chunk）

import {
  Background,
  ConnectionLineType,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type EdgeChange,
  type IsValidConnection,
  type NodeChange,
  type OnConnectStartParams,
  type Viewport,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useResolvedTheme } from '../../../theme/themeStore'
import { usePalette } from '../../../theme/usePalette'
import { AudioCanvasNode } from './CanvasAudioNode'
import CanvasContextMenu, { type CanvasMenuState } from './CanvasContextMenu'
import { DramaCanvasEdge } from './CanvasEdge'
import { CanvasMiniMap } from './CanvasMiniMap'
import { CanvasCollabCursors } from './CanvasCollabCursors'
import { CanvasCommentPins } from './CanvasCommentPins'
import { NoteCanvasNode } from './CanvasNoteNode'
import { GroupCanvasNode, ImageCanvasNode, TextCanvasNode, VideoCanvasNode } from './CanvasNodes'
import { ScriptCanvasNode } from './CanvasScriptNode'
import { Stage3DCanvasNode } from './CanvasStage3DNode'
import { CanvasBottomControls, CanvasMultiSelectBar } from './CanvasToolbarOverlays'
import {
  parseDragRefPayload,
  parseDragWorkflowPayload,
  type DragRefPayload,
  type DragWorkflowPayload,
} from './dragRef'
import {
  DEFAULT_NODE_WIDTH,
  estimateNodeSize,
  type AlignMode,
  type MeasuredSizeMap,
} from './layout'
import { buildNoteSettings, edgeKey, isStage3DRenderedDerived, outputKind, validateConnection } from './model'
import {
  CanvasNodeActionContext,
  type CanvasFlowEdge,
  type CanvasFlowNode,
  type CanvasNodeActions,
} from './nodeContext'
import type { NodeTaskState } from './taskState'
import type { CanvasCommentControls } from './reviewTypes'
import { isValidCanvasCoord, isValidCanvasDim, overlayLiveNodes, type ResizeDraft } from './resize'
import type {
  CanvasCommentThread,
  CanvasDetail,
  CanvasDragPreviewItem,
  CanvasRemoteCursor,
  CanvasRemoteDragPreview,
  CanvasSoftLockItem,
  CanvasViewport,
  EdgeRole,
  NodeType,
} from './types'

const CANVAS_NODE_TYPES = {
  text: TextCanvasNode,
  script: ScriptCanvasNode,
  image: ImageCanvasNode,
  stage3d: Stage3DCanvasNode,
  audio: AudioCanvasNode,
  video: VideoCanvasNode,
  note: NoteCanvasNode,
  group: GroupCanvasNode,
}

const CANVAS_EDGE_TYPES = {
  drama: DramaCanvasEdge,
}

const SNAP_GRID: [number, number] = [20, 20]
const PRO_OPTIONS = { hideAttribution: true }
const DELETE_KEY_CODES = ['Backspace', 'Delete']
const SELECTION_PAN_BUTTONS = [1, 2]

export interface CanvasGraphHandle {
  zoomIn: () => void
  zoomOut: () => void
  zoomTo: (zoom: number) => void
  fitView: (options?: { silent?: boolean }) => void
  focusNode: (nodeId: string) => void
  focusPoint: (x: number, y: number, zoom?: number) => void
  getViewportCenter: () => { x: number; y: number }
  getMeasuredSizes: () => MeasuredSizeMap
  openPortQuickCreate: (nodeId: string, handleType: 'source' | 'target', clientX: number, clientY: number) => void
  clearSelection: () => void
  selectNodeIds: (ids: string[]) => void
}

export interface CanvasGraphProps {
  review?: CanvasCommentControls
  commentPlacementMode?: boolean
  onCommentPlacementEnd?: () => void
  onSelectComment?: (comment: CanvasCommentThread) => void
  focusedCommentId?: number | null
  collabCursors?: readonly CanvasRemoteCursor[]
  collabLocks?: Readonly<Record<string, readonly CanvasSoftLockItem[]>>
  collabDragPreviews?: readonly CanvasRemoteDragPreview[]
  localConnectionId?: string | null
  onCursorMove?: (x: number | null, y: number | null) => void
  onDragPreview?: (nodes: CanvasDragPreviewItem[], groups: CanvasDragPreviewItem[]) => void
  onStageNodeFocus?: (nodeId: string | null, field?: string | null) => void
  shortcutsBlocked?: boolean
  canvas: CanvasDetail
  selectedNodeId: string | null
  selectedNodeIds: ReadonlySet<string>
  tasksByNode: Record<string, NodeTaskState>
  submittingNodes: ReadonlySet<string>
  groupRunProgress: Readonly<Record<string, string>>
  actions: CanvasNodeActions
  selectionMode: boolean
  hasClipboard: boolean
  canUndo: boolean
  canRedo: boolean
  graphHandleRef: MutableRefObject<CanvasGraphHandle | null>
  onSelectionChange: (nodeIds: ReadonlySet<string>, primaryNodeId: string | null) => void
  onToggleSelectionMode: (next: boolean) => void
  onCommitPositions: (
    nodeMoves: Array<{ id: string; x: number; y: number }>,
    groupMoves: Array<{ id: string; x: number; y: number }>,
  ) => void
  onConnectEdge: (sourceId: string, targetId: string) => void
  onReconnectEdge: (oldSourceId: string, oldTargetId: string, newSourceId: string, newTargetId: string) => void
  onInvalidConnect: (reason: string) => void
  onDeleteElements: (
    nodeIds: string[],
    edges: Array<{ source_id: string; target_id: string }>,
    groupIds: string[],
  ) => void
  onDeleteEdge: (sourceId: string, targetId: string) => void
  onChangeEdgeRole: (sourceId: string, targetId: string, role: EdgeRole) => void
  onDisconnectNodeEdges: (nodeId: string, direction: 'in' | 'out' | 'all') => void
  onViewportCommit: (viewport: CanvasViewport) => void
  onDropRef: (payload: DragRefPayload, position: { x: number; y: number }) => void
  onDropWorkflow: (payload: DragWorkflowPayload, position: { x: number; y: number }) => void
  onDropLocalFiles: (files: File[], position: { x: number; y: number }) => void
  onCreateNodeAt: (
    type: NodeType,
    pos: { x: number; y: number },
    connectFrom?: { nodeId: string; handleType: 'source' | 'target' },
  ) => void
  onCreateEmptyGroupAt: (pos: { x: number; y: number }) => void
  onDeriveFromNode: (nodeId: string, type: NodeType) => void
  onPasteAt: (pos: { x: number; y: number }) => void
  onCopySelected: (fallbackNodeId?: string, fallbackGroupId?: string) => void
  onAutoLayout: () => void
  onAlignSelected: (mode: AlignMode) => void
  onGroupSelected: (nodeIds: string[]) => void
  onAssignNodeGroup: (nodeId: string, groupId: string | null) => void
  onSaveSelectionAsWorkflow: (nodeIds: string[], groupIds?: string[]) => void
  onBatchRunSelected: () => void
  onUndo: () => void
  onRedo: () => void
  onOpenShortcuts: () => void
  onOpenWorkflowSidebar: () => void
}

function pointerCoords(event: MouseEvent | TouchEvent): { clientX: number; clientY: number } | null {
  if ('clientX' in event) {
    return { clientX: event.clientX, clientY: event.clientY }
  }
  const touch = event.changedTouches?.[0] ?? event.touches?.[0]
  return touch ? { clientX: touch.clientX, clientY: touch.clientY } : null
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function CanvasGraphInner(props: CanvasGraphProps) {
  const {
    canvas,
    selectedNodeIds,
    tasksByNode,
    submittingNodes,
    groupRunProgress,
    actions,
    selectionMode,
    graphHandleRef,
    onSelectionChange,
    onCommitPositions,
    onConnectEdge,
    onReconnectEdge,
    onInvalidConnect,
    onDeleteElements,
    onDeleteEdge,
    onChangeEdgeRole,
    onViewportCommit,
    onDropRef,
    onDropWorkflow,
    onDropLocalFiles,
    collabCursors,
    collabLocks,
    collabDragPreviews,
    localConnectionId = null,
    onCursorMove,
    onDragPreview,
    onStageNodeFocus,
  } = props

  const resolved = useResolvedTheme()
  const palette = usePalette()
  const rf = useReactFlow()
  const { canEdit, canGenerate } = actions.capabilities

  const stageRef = useRef<HTMLDivElement | null>(null)
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [resizeDrafts, setResizeDrafts] = useState<Record<string, ResizeDraft>>({})
  const [measuredSizes, setMeasuredSizes] = useState<Record<string, { width: number; height: number }>>({})
  const [selectedGroupIds, setSelectedGroupIds] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<ReadonlySet<string>>(() => new Set())
  const [menu, setMenu] = useState<CanvasMenuState | null>(null)
  const [snapToGrid, setSnapToGrid] = useState(false)
  const [minimapVisible, setMinimapVisible] = useState(true)
  const [spacePanning, setSpacePanning] = useState(false)
  const [localFileDragOver, setLocalFileDragOver] = useState(false)
  const [commentPoint, setCommentPoint] = useState<{ x: number; y: number } | null>(null)
  const endCommentPlacement = props.onCommentPlacementEnd
  const placementMode = Boolean(props.commentPlacementMode && props.review?.canComment)

  const lastViewportRef = useRef<CanvasViewport>(canvas.viewport)
  const suppressViewportCommitUntilRef = useRef<number>(0)
  const canvasRef = useRef(canvas)
  const measuredSizesRef = useRef(measuredSizes)
  const selectedNodeIdsRef = useRef(selectedNodeIds)
  const selectedGroupIdsRef = useRef(selectedGroupIds)
  const dragPositionsRef = useRef(dragPositions)
  const activeResizeIdsRef = useRef<Set<string>>(new Set())
  const hadLocalPreviewRef = useRef(false)

  useEffect(() => { canvasRef.current = canvas }, [canvas])
  useEffect(() => { measuredSizesRef.current = measuredSizes }, [measuredSizes])
  useEffect(() => { selectedNodeIdsRef.current = selectedNodeIds }, [selectedNodeIds])
  useEffect(() => { selectedGroupIdsRef.current = selectedGroupIds }, [selectedGroupIds])
  useEffect(() => { dragPositionsRef.current = dragPositions }, [dragPositions])

  useEffect(() => {
    if (!onDragPreview) return
    if (!canEdit) {
      if (hadLocalPreviewRef.current) {
        hadLocalPreviewRef.current = false
        onDragPreview([], [])
      }
      return
    }
    const groupsById = new Map((canvasRef.current.groups ?? []).map((g) => [g.id, g]))
    const nodesById = new Map(canvasRef.current.nodes.map((n) => [n.id, n]))
    const ids = new Set<string>([...Object.keys(dragPositions), ...Object.keys(resizeDrafts)])
    if (ids.size === 0) {
      if (hadLocalPreviewRef.current) {
        hadLocalPreviewRef.current = false
        onDragPreview([], [])
      }
      return
    }
    const previewNodes: CanvasDragPreviewItem[] = []
    const previewGroups: CanvasDragPreviewItem[] = []
    for (const id of ids) {
      const pos = dragPositions[id]
      const resize = resizeDrafts[id]
      const group = groupsById.get(id)
      if (group) {
        const x = resize?.x ?? pos?.x ?? group.x
        const y = resize?.y ?? pos?.y ?? group.y
        const item: CanvasDragPreviewItem = { id, x, y }
        if (resize?.width !== undefined) item.width = resize.width
        if (resize?.height !== undefined) item.height = resize.height
        previewGroups.push(item)
        continue
      }
      const node = nodesById.get(id)
      if (!node) continue
      const x = resize?.x ?? pos?.x ?? node.x
      const y = resize?.y ?? pos?.y ?? node.y
      const item: CanvasDragPreviewItem = { id, x, y }
      if (resize?.width !== undefined) item.width = resize.width
      if (resize?.height !== undefined) item.height = resize.height
      previewNodes.push(item)
    }
    if (previewNodes.length > 0 || previewGroups.length > 0) {
      hadLocalPreviewRef.current = true
      onDragPreview(previewNodes, previewGroups)
    } else if (hadLocalPreviewRef.current) {
      hadLocalPreviewRef.current = false
      onDragPreview([], [])
    }
  }, [canEdit, dragPositions, resizeDrafts, onDragPreview])

  // 连线拖放新建 & 端点改接状态引用
  const connectStartRef = useRef<{ nodeId: string; handleType: 'source' | 'target' } | null>(null)
  const connectSucceededRef = useRef(false)
  const reconnectSucceededRef = useRef(false)

  // Space 按住临时切换平移模式
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (props.shortcutsBlocked || (event.target instanceof Element
        && event.target.closest('.ant-modal-wrap, .ant-modal-content, .ant-drawer, button, [role="button"]'))) return
      if (event.code !== 'Space' || event.repeat || isEditableTarget(event.target)) return
      event.preventDefault()
      setSpacePanning(true)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpacePanning(false)
    }
    const onBlur = () => setSpacePanning(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [props.shortcutsBlocked])

  useEffect(() => {
    if (!placementMode) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setCommentPoint(null)
      endCommentPlacement?.()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [placementMode, endCommentPlacement])

  // 暴露给 CanvasPage 的视图与选择控制句柄
  useEffect(() => {
    graphHandleRef.current = {
      zoomIn: () => void rf.zoomIn({ duration: 150 }),
      zoomOut: () => void rf.zoomOut({ duration: 150 }),
      zoomTo: (zoom: number) => void rf.zoomTo(zoom, { duration: 150 }),
      fitView: (options?: { silent?: boolean }) => {
        if (options?.silent) {
          suppressViewportCommitUntilRef.current = performance.now() + 600
        }
        void rf.fitView({ padding: 0.16, duration: 220 })
      },
      focusPoint: (x, y, zoom) => {
        void rf.setCenter(x, y, { zoom: zoom ?? Math.max(rf.getZoom(), 0.9), duration: 240 })
      },
      focusNode: (nodeId: string) => {
        const node = canvasRef.current.nodes.find((n) => n.id === nodeId)
        if (!node) return
        const sz = estimateNodeSize(node, measuredSizesRef.current)
        void rf.setCenter(node.x + sz.width / 2, node.y + sz.height / 2, {
          zoom: Math.max(rf.getZoom(), 0.9),
          duration: 240,
        })
        onSelectionChange(new Set([nodeId]), nodeId)
      },
      getViewportCenter: () => {
        const rect = stageRef.current?.getBoundingClientRect()
        if (rect) {
          const pos = rf.screenToFlowPosition({
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          })
          return { x: Math.round(pos.x), y: Math.round(pos.y) }
        }
        const vp = rf.getViewport()
        return { x: Math.round(-vp.x / vp.zoom + 240), y: Math.round(-vp.y / vp.zoom + 160) }
      },
      getMeasuredSizes: () => measuredSizesRef.current,
      openPortQuickCreate: (nodeId, handleType, clientX, clientY) => {
        const pos = rf.screenToFlowPosition({ x: clientX, y: clientY })
        setMenu({
          kind: 'quick-create',
          clientX,
          clientY,
          flowX: Math.round(pos.x),
          flowY: Math.round(pos.y),
          connectFrom: { nodeId, handleType },
        })
      },
      clearSelection: () => {
        setSelectedGroupIds(new Set())
        setSelectedEdgeIds(new Set())
        setMenu(null)
        onSelectionChange(new Set(), null)
      },
      selectNodeIds: (ids: string[]) => {
        setSelectedEdgeIds(new Set())
        setSelectedGroupIds(new Set())
        onSelectionChange(new Set(ids), ids[0] ?? null)
      },
    }
    return () => {
      graphHandleRef.current = null
    }
  }, [graphHandleRef, rf, onSelectionChange])

  // 预计算每个节点的入参统计（按输出类型区分文本/参考图/音轨/源视频）与出边数
  const portStats = useMemo(() => {
    const nodeById = new Map(canvas.nodes.map((n) => [n.id, n]))
    const stats = new Map<string, { inText: number; inImage: number; inAudio: number; inVideo: number; out: number }>()
    for (const n of canvas.nodes) stats.set(n.id, { inText: 0, inImage: 0, inAudio: 0, inVideo: 0, out: 0 })
    for (const e of canvas.edges) {
      const src = nodeById.get(e.source_id)
      const dstStat = stats.get(e.target_id)
      const srcStat = stats.get(e.source_id)
      if (srcStat) srcStat.out += 1
      if (src && dstStat) {
        const kind = outputKind(src)
        if (kind === 'text') dstStat.inText += 1
        else if (kind === 'image') dstStat.inImage += 1
        else if (kind === 'audio') dstStat.inAudio += 1
        else if (kind === 'video') dstStat.inVideo += 1
      }
    }
    return stats
  }, [canvas.nodes, canvas.edges])

  const remoteLockByNode = useMemo(() => {
    const map = new Map<string, CanvasSoftLockItem>()
    if (!collabLocks) return map
    for (const [nodeId, list] of Object.entries(collabLocks)) {
      const primary = list.find((item) => !localConnectionId || item.connection_id !== localConnectionId)
      if (primary) map.set(nodeId, primary)
    }
    return map
  }, [collabLocks, localConnectionId])

  const stableNodes = useMemo<CanvasFlowNode[]>(() => {
    const groupMemberCount = new Map<string, { total: number; runnable: number }>()
    for (const g of canvas.groups ?? []) groupMemberCount.set(g.id, { total: 0, runnable: 0 })
    for (const n of canvas.nodes) {
      if (n.group_id && groupMemberCount.has(n.group_id)) {
        const stat = groupMemberCount.get(n.group_id)!
        stat.total += 1
        if (n.ref_type == null && n.type !== 'note' && n.type !== 'stage3d' && !isStage3DRenderedDerived(n)) {
          stat.runnable += 1
        }
      }
    }

    const groupNodes: CanvasFlowNode[] = (canvas.groups ?? []).map((group) => {
      const stat = groupMemberCount.get(group.id) ?? { total: 0, runnable: 0 }
      const progressText = groupRunProgress[group.id] ?? ''
      const measured = measuredSizes[group.id]
      return {
        id: group.id,
        type: 'group',
        position: { x: group.x, y: group.y },
        width: group.width,
        height: group.height,
        initialWidth: group.width,
        initialHeight: group.height,
        ...(measured ? { measured } : {}),
        zIndex: -1,
        selected: selectedGroupIds.has(group.id),
        draggable: canEdit,
        connectable: false,
        data: {
          group,
          memberCount: stat.total,
          runnableCount: stat.runnable,
          running: Boolean(progressText),
          runProgressText: progressText,
        },
      }
    })

    const businessNodes: CanvasFlowNode[] = canvas.nodes.map((node) => {
      const stat = portStats.get(node.id)
      const measured = measuredSizes[node.id]
      const fallbackW =
        node.type === 'note'
          ? 260
          : node.type === 'stage3d'
            ? 310
            : node.type === 'script'
              ? 340
              : node.type === 'audio'
                ? 300
                : DEFAULT_NODE_WIDTH
      const fallbackH =
        node.type === 'note'
          ? 200
          : node.type === 'stage3d'
            ? 290
            : node.type === 'text'
              ? 196
              : node.type === 'script'
                ? 320
                : node.type === 'audio'
                  ? 248
                  : node.type === 'image'
                    ? 250
                    : 260
      const lock = remoteLockByNode.get(node.id)
      const lockSeat = lock
        ? palette.canvasCollab.seats[Math.abs(lock.color_index) % palette.canvasCollab.seats.length]
        : null
      return {
        id: node.id,
        type: node.type,
        position: { x: node.x, y: node.y },
        ...(node.width != null ? { width: node.width } : {}),
        ...(node.height != null ? { height: node.height } : {}),
        initialWidth: node.width ?? measured?.width ?? fallbackW,
        initialHeight: node.height ?? measured?.height ?? fallbackH,
        ...(measured ? { measured } : {}),
        zIndex: 1,
        selected: selectedNodeIds.has(node.id),
        draggable: canEdit,
        connectable: canEdit && node.type !== 'note',
        ...(lockSeat
          ? {
              className: 'has-collab-soft-lock',
              style: {
                '--collab-lock-border': lockSeat.border,
                '--collab-lock-halo': lockSeat.halo,
              } as CSSProperties,
            }
          : {}),
        data: {
          node,
          taskState: tasksByNode[node.id] ?? null,
          submitting: submittingNodes.has(node.id),
          incomingTextCount: stat?.inText ?? 0,
          incomingImageCount: stat?.inImage ?? 0,
          incomingAudioCount: stat?.inAudio ?? 0,
          incomingVideoCount: stat?.inVideo ?? 0,
          outgoingCount: stat?.out ?? 0,
        },
      }
    })

    return [...groupNodes, ...businessNodes]
  }, [
    canvas.groups,
    canvas.nodes,
    measuredSizes,
    selectedGroupIds,
    selectedNodeIds,
    canEdit,
    tasksByNode,
    submittingNodes,
    groupRunProgress,
    portStats,
    remoteLockByNode,
    palette,
  ])

  const { effectiveDragPositions, effectiveResizeDrafts } = useMemo(() => {
    if (!collabDragPreviews || collabDragPreviews.length === 0) {
      return { effectiveDragPositions: dragPositions, effectiveResizeDrafts: resizeDrafts }
    }
    const nextPos: Record<string, { x: number; y: number }> = { ...dragPositions }
    const nextResize: Record<string, ResizeDraft> = { ...resizeDrafts }
    for (const preview of collabDragPreviews) {
      if (localConnectionId && preview.connection_id === localConnectionId) continue
      for (const item of [...preview.groups, ...preview.nodes]) {
        if (item.id in dragPositions || item.id in resizeDrafts) continue
        if (item.width !== undefined || item.height !== undefined) {
          nextResize[item.id] = { x: item.x, y: item.y, width: item.width, height: item.height }
        } else {
          nextPos[item.id] = { x: item.x, y: item.y }
        }
      }
    }
    return { effectiveDragPositions: nextPos, effectiveResizeDrafts: nextResize }
  }, [collabDragPreviews, localConnectionId, dragPositions, resizeDrafts])

  const rfNodes = useMemo<CanvasFlowNode[]>(
    () => overlayLiveNodes(stableNodes, effectiveDragPositions, effectiveResizeDrafts),
    [stableNodes, effectiveDragPositions, effectiveResizeDrafts],
  )

  const rfEdges = useMemo<CanvasFlowEdge[]>(() => {
    const nodeById = new Map(canvas.nodes.map((n) => [n.id, n]))
    const runningTargetIds = new Set<string>(Object.keys(tasksByNode))
    for (const n of canvas.nodes) {
      if (n.latest_result?.status === 'pending' || n.latest_result?.status === 'generating') {
        runningTargetIds.add(n.id)
      }
    }
    return canvas.edges.map((edge) => {
      const id = edgeKey(edge.source_id, edge.target_id)
      const isSelected = selectedEdgeIds.has(id)
      const role: EdgeRole = edge.role ?? 'default'
      const srcNode = nodeById.get(edge.source_id)
      const dstNode = nodeById.get(edge.target_id)
      const isVideoToVideo = Boolean(
        srcNode && dstNode && outputKind(srcNode) === 'video' && dstNode.type === 'video' && dstNode.ref_type == null,
      )
      const stroke = isSelected
        ? palette.danger
        : role === 'first_frame'
          ? palette.success
          : role === 'last_frame'
            ? palette.warning
            : role === 'audio'
              ? palette.series.coherence
              : role === 'motion_ref'
                ? palette.canvasEdges.motionRef
                : role === 'style_ref'
                  ? palette.canvasEdges.styleRef
                  : isVideoToVideo
                    ? palette.canvasEdges.lipSyncSource
                    : palette.primary
      return {
        id,
        type: 'drama',
        source: edge.source_id,
        target: edge.target_id,
        selected: isSelected,
        reconnectable: canEdit,
        style: { stroke },
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 16, height: 16 },
        data: {
          canEdit,
          targetRunning: runningTargetIds.has(edge.target_id),
          role,
          sourceKind: srcNode ? outputKind(srcNode) : null,
          targetType: dstNode?.type ?? 'video',
          onDeleteEdge,
          onChangeEdgeRole,
        },
      }
    })
  }, [canvas.edges, canvas.nodes, tasksByNode, selectedEdgeIds, palette, canEdit, onDeleteEdge, onChangeEdgeRole])

  const onNodesChange = useCallback(
    (changes: NodeChange<CanvasFlowNode>[]) => {
      const posUpdates: Array<{ id: string; pos: { x: number; y: number } | null }> = []
      const resizeDraftUpdates = new Map<string, ResizeDraft>()
      const resizeEndedIds = new Set<string>()
      const dimUpdates: Array<{ id: string; width: number; height: number }> = []
      const nodeSelUpdates: Array<{ id: string; selected: boolean }> = []
      const groupSelUpdates: Array<{ id: string; selected: boolean }> = []

      const resizingIdsInBatch = new Set<string>()
      for (const change of changes) {
        if (change.type === 'dimensions' && change.resizing === true) {
          resizingIdsInBatch.add(change.id)
          activeResizeIdsRef.current.add(change.id)
        } else if (change.type === 'dimensions' && change.resizing === false) {
          activeResizeIdsRef.current.delete(change.id)
        }
      }

      const groupsById = new Map((canvasRef.current.groups ?? []).map((g) => [g.id, g]))
      const getResizeDraftEntry = (id: string): ResizeDraft => {
        let entry = resizeDraftUpdates.get(id)
        if (!entry) {
          entry = {}
          resizeDraftUpdates.set(id, entry)
        }
        return entry
      }

      for (const change of changes) {
        if (change.type === 'position') {
          if (change.dragging && change.position) {
            posUpdates.push({ id: change.id, pos: change.position })
            // 拖动分组框时，成员节点实时按相同位移跟随平移
            const group = groupsById.get(change.id)
            if (group) {
              const dx = change.position.x - group.x
              const dy = change.position.y - group.y
              for (const n of canvasRef.current.nodes) {
                if (n.group_id === group.id) {
                  posUpdates.push({ id: n.id, pos: { x: n.x + dx, y: n.y + dy } })
                }
              }
            }
          } else if (change.dragging === false) {
            posUpdates.push({ id: change.id, pos: null })
          } else if (
            change.position &&
            (resizingIdsInBatch.has(change.id) || activeResizeIdsRef.current.has(change.id)) &&
            isValidCanvasCoord(change.position.x) &&
            isValidCanvasCoord(change.position.y)
          ) {
            // NodeResizer 拖动左上/右上/左下角时实时同步位置，不污染 dragPositions
            const entry = getResizeDraftEntry(change.id)
            entry.x = change.position.x
            entry.y = change.position.y
          }
        } else if (change.type === 'dimensions') {
          if (change.resizing === true && change.dimensions) {
            const { width, height } = change.dimensions
            if (isValidCanvasDim(width) && isValidCanvasDim(height)) {
              const roundedW = Math.round(width)
              const roundedH = Math.round(height)
              const entry = getResizeDraftEntry(change.id)
              if (change.setAttributes === 'width') {
                entry.width = roundedW
              } else if (change.setAttributes === 'height') {
                entry.height = roundedH
              } else {
                entry.width = roundedW
                entry.height = roundedH
              }
              measuredSizesRef.current = {
                ...measuredSizesRef.current,
                [change.id]: { width: roundedW, height: roundedH },
              }
            }
          } else if (change.resizing === false) {
            resizeEndedIds.add(change.id)
            if (
              change.dimensions &&
              isValidCanvasDim(change.dimensions.width) &&
              isValidCanvasDim(change.dimensions.height)
            ) {
              dimUpdates.push({
                id: change.id,
                width: Math.round(change.dimensions.width),
                height: Math.round(change.dimensions.height),
              })
            }
          } else if (change.dimensions) {
            const { width, height } = change.dimensions
            if (isValidCanvasDim(width) && isValidCanvasDim(height)) {
              const roundedW = Math.round(width)
              const roundedH = Math.round(height)
              if (activeResizeIdsRef.current.has(change.id)) {
                // 缩放进行中由 resizeDrafts 实时提供尺寸，避免 ResizeObserver 每帧触发 stableNodes 全图重建
                measuredSizesRef.current = {
                  ...measuredSizesRef.current,
                  [change.id]: { width: roundedW, height: roundedH },
                }
              } else {
                dimUpdates.push({ id: change.id, width: roundedW, height: roundedH })
              }
            }
          }
        } else if (change.type === 'select') {
          if (groupsById.has(change.id)) {
            groupSelUpdates.push({ id: change.id, selected: change.selected })
          } else {
            nodeSelUpdates.push({ id: change.id, selected: change.selected })
          }
        }
      }

      if (posUpdates.length > 0) {
        setDragPositions((prev) => {
          const next = { ...prev }
          let mutated = false
          for (const item of posUpdates) {
            if (item.pos) {
              next[item.id] = item.pos
              mutated = true
            } else if (item.id in next) {
              delete next[item.id]
              mutated = true
            }
          }
          return mutated ? next : prev
        })
      }

      if (resizeDraftUpdates.size > 0 || resizeEndedIds.size > 0) {
        setResizeDrafts((prev) => {
          const next = { ...prev }
          let mutated = false
          for (const [id, patch] of resizeDraftUpdates) {
            const old = prev[id]
            const merged: ResizeDraft = { ...old, ...patch }
            if (
              !old ||
              old.x !== merged.x ||
              old.y !== merged.y ||
              old.width !== merged.width ||
              old.height !== merged.height
            ) {
              next[id] = merged
              mutated = true
            }
          }
          for (const id of resizeEndedIds) {
            if (id in next) {
              delete next[id]
              mutated = true
            }
          }
          return mutated ? next : prev
        })
      }

      if (dimUpdates.length > 0) {
        setMeasuredSizes((prev) => {
          let mutated = false
          const next = { ...prev }
          for (const item of dimUpdates) {
            const old = prev[item.id]
            if (!old || Math.abs(old.width - item.width) > 1 || Math.abs(old.height - item.height) > 1) {
              next[item.id] = { width: item.width, height: item.height }
              mutated = true
            }
          }
          return mutated ? next : prev
        })
      }

      if (groupSelUpdates.length > 0) {
        setSelectedGroupIds((prev) => {
          const next = new Set(prev)
          for (const item of groupSelUpdates) {
            if (item.selected) next.add(item.id)
            else next.delete(item.id)
          }
          return next
        })
      }

      if (nodeSelUpdates.length > 0) {
        const next = new Set(selectedNodeIdsRef.current)
        let lastSelected: string | null = null
        for (const item of nodeSelUpdates) {
          if (item.selected) {
            next.add(item.id)
            lastSelected = item.id
          } else {
            next.delete(item.id)
          }
        }
        const primary = lastSelected ?? (next.size === 1 ? [...next][0] : null)
        onSelectionChange(next, primary)
      }
    },
    [onSelectionChange],
  )

  const onEdgesChange = useCallback((changes: EdgeChange<CanvasFlowEdge>[]) => {
    const selUpdates = changes.filter((c) => c.type === 'select')
    if (selUpdates.length === 0) return
    setSelectedEdgeIds((prev) => {
      const next = new Set(prev)
      for (const item of selUpdates) {
        if (item.type === 'select') {
          if (item.selected) next.add(item.id)
          else next.delete(item.id)
        }
      }
      return next
    })
  }, [])

  const onNodeDragStop = useCallback(
    (_event: unknown, _node: CanvasFlowNode, draggedNodes: CanvasFlowNode[]) => {
      if (!canEdit) return
      const curNodes = new Map(canvasRef.current.nodes.map((n) => [n.id, n]))
      const curGroups = new Map((canvasRef.current.groups ?? []).map((g) => [g.id, g]))
      const nodeMovesMap = new Map<string, { id: string; x: number; y: number }>()
      const groupMoves: Array<{ id: string; x: number; y: number }> = []
      const doneIds = new Set<string>()

      for (const item of draggedNodes) {
        doneIds.add(item.id)
        const group = curGroups.get(item.id)
        if (group) {
          const gx = Math.round(item.position.x * 100) / 100
          const gy = Math.round(item.position.y * 100) / 100
          const dx = gx - group.x
          const dy = gy - group.y
          if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
            groupMoves.push({ id: group.id, x: gx, y: gy })
            for (const member of canvasRef.current.nodes) {
              if (member.group_id === group.id) {
                doneIds.add(member.id)
                const nx = Math.round((member.x + dx) * 100) / 100
                const ny = Math.round((member.y + dy) * 100) / 100
                nodeMovesMap.set(member.id, { id: member.id, x: nx, y: ny })
              }
            }
          }
          continue
        }
        const cur = curNodes.get(item.id)
        if (!cur) continue
        const nx = Math.round(item.position.x * 100) / 100
        const ny = Math.round(item.position.y * 100) / 100
        if (Math.abs(nx - cur.x) > 0.01 || Math.abs(ny - cur.y) > 0.01) {
          nodeMovesMap.set(item.id, { id: item.id, x: nx, y: ny })
        }
      }

      if (doneIds.size > 0 || Object.keys(dragPositionsRef.current).length > 0) {
        setDragPositions((prev) => {
          const next = { ...prev }
          let mutated = false
          for (const id of doneIds) {
            if (id in next) {
              delete next[id]
              mutated = true
            }
          }
          return mutated ? next : prev
        })
      }

      const nodeMoves = [...nodeMovesMap.values()]
      if (nodeMoves.length > 0 || groupMoves.length > 0) {
        onCommitPositions(nodeMoves, groupMoves)
      }
    },
    [canEdit, onCommitPositions],
  )

  const isValidConnection = useCallback<IsValidConnection>((conn) => {
    if (!conn.source || !conn.target) return false
    const cur = canvasRef.current
    return validateConnection(cur.nodes, cur.edges, conn.source, conn.target).ok
  }, [])

  const onConnectStart = useCallback((_event: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
    if (!params.nodeId || !params.handleType) {
      connectStartRef.current = null
      return
    }
    connectStartRef.current = { nodeId: params.nodeId, handleType: params.handleType }
    connectSucceededRef.current = false
  }, [])

  const onConnect = useCallback(
    (conn: Connection) => {
      if (!canEdit || !conn.source || !conn.target) return
      connectSucceededRef.current = true
      const cur = canvasRef.current
      const result = validateConnection(cur.nodes, cur.edges, conn.source, conn.target)
      if (!result.ok) {
        onInvalidConnect(result.reason)
        return
      }
      onConnectEdge(conn.source, conn.target)
    },
    [canEdit, onConnectEdge, onInvalidConnect],
  )

  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent) => {
      const started = connectStartRef.current
      connectStartRef.current = null
      if (!canEdit || !started || connectSucceededRef.current) return
      const target = event.target as HTMLElement | null
      // 松手落在画布空白区或分组底板上时，呼出快捷新建并自动连接菜单（Drop-to-Create）
      const droppedOnBlank =
        Boolean(target?.classList.contains('react-flow__pane')) ||
        Boolean(target?.closest('.drama-canvas-group') && !target?.closest('.drama-canvas-node'))
      if (!droppedOnBlank) return
      const coords = pointerCoords(event)
      if (!coords) return
      const flowPos = rf.screenToFlowPosition({ x: coords.clientX, y: coords.clientY })
      setMenu({
        kind: 'quick-create',
        clientX: coords.clientX,
        clientY: coords.clientY,
        flowX: Math.round(flowPos.x),
        flowY: Math.round(flowPos.y),
        connectFrom: started,
      })
    },
    [canEdit, rf],
  )

  const onReconnectStart = useCallback(() => {
    reconnectSucceededRef.current = false
  }, [])

  const onReconnect = useCallback(
    (oldEdge: CanvasFlowEdge, newConnection: Connection) => {
      if (!canEdit || !newConnection.source || !newConnection.target) return
      reconnectSucceededRef.current = true
      if (oldEdge.source === newConnection.source && oldEdge.target === newConnection.target) return
      const cur = canvasRef.current
      const withoutOld = cur.edges.filter(
        (e) => !(e.source_id === oldEdge.source && e.target_id === oldEdge.target),
      )
      const check = validateConnection(cur.nodes, withoutOld, newConnection.source, newConnection.target)
      if (!check.ok) {
        onInvalidConnect(check.reason)
        return
      }
      onReconnectEdge(oldEdge.source, oldEdge.target, newConnection.source, newConnection.target)
    },
    [canEdit, onInvalidConnect, onReconnectEdge],
  )

  const onReconnectEnd = useCallback(
    (_event: MouseEvent | TouchEvent, edge: CanvasFlowEdge) => {
      if (!canEdit) return
      if (!reconnectSucceededRef.current) {
        // 将已有连线的端点拖到空白处松手 → 直接断开连线
        onDeleteEdge(edge.source, edge.target)
      }
      reconnectSucceededRef.current = false
    },
    [canEdit, onDeleteEdge],
  )

  const onDelete = useCallback(
    ({ nodes: delNodes, edges: delEdges }: { nodes: CanvasFlowNode[]; edges: CanvasFlowEdge[] }) => {
      if (!canEdit) return
      const groupIds: string[] = []
      const nodeIds: string[] = []
      for (const n of delNodes) {
        if (n.type === 'group') groupIds.push(n.id)
        else nodeIds.push(n.id)
      }
      const edges = delEdges.map((e) => ({ source_id: e.source, target_id: e.target }))
      if (nodeIds.length > 0 || edges.length > 0 || groupIds.length > 0) {
        onDeleteElements(nodeIds, edges, groupIds)
        setSelectedEdgeIds(new Set())
        setSelectedGroupIds(new Set())
      }
    },
    [canEdit, onDeleteElements],
  )

  const onMoveEnd = useCallback(
    (_event: unknown, viewport: Viewport) => {
      if (!canEdit) return
      const prev = lastViewportRef.current
      const next: CanvasViewport = {
        x: Math.round(viewport.x * 100) / 100,
        y: Math.round(viewport.y * 100) / 100,
        zoom: Math.round(viewport.zoom * 1000) / 1000,
      }
      if (
        Math.abs(next.x - prev.x) < 0.5 &&
        Math.abs(next.y - prev.y) < 0.5 &&
        Math.abs(next.zoom - prev.zoom) < 0.002
      ) {
        return
      }
      lastViewportRef.current = next
      if (performance.now() < suppressViewportCommitUntilRef.current) {
        suppressViewportCommitUntilRef.current = 0
        return
      }
      onViewportCommit(next)
    },
    [canEdit, onViewportCommit],
  )

  const onDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!canEdit) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      if (Array.from(event.dataTransfer.types).includes('Files')) {
        setLocalFileDragOver(true)
      }
    },
    [canEdit],
  )

  const onDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setLocalFileDragOver(false)
    }
  }, [])

  const onDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      setLocalFileDragOver(false)
      if (!canEdit) return
      event.preventDefault()
      const flowPos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      const rounded = { x: Math.round(flowPos.x), y: Math.round(flowPos.y) }

      const refPayload = parseDragRefPayload(event.dataTransfer)
      if (refPayload) {
        onDropRef(refPayload, rounded)
        return
      }
      const wfPayload = parseDragWorkflowPayload(event.dataTransfer)
      if (wfPayload) {
        onDropWorkflow(wfPayload, rounded)
        return
      }
      if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
        const mediaFiles = Array.from(event.dataTransfer.files).filter(
          (f) => f.type.startsWith('image/') || f.type.startsWith('video/') || f.type.startsWith('audio/'),
        )
        if (mediaFiles.length > 0) {
          onDropLocalFiles(mediaFiles, rounded)
        } else {
          onInvalidConnect('仅支持拖入图片、视频或音频文件')
        }
      }
    },
    [canEdit, rf, onDropRef, onDropWorkflow, onDropLocalFiles, onInvalidConnect],
  )

  const onPaneContextMenu = useCallback(
    (event: MouseEvent | ReactMouseEvent) => {
      event.preventDefault()
      const flowPos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      setMenu({
        kind: 'pane',
        clientX: event.clientX,
        clientY: event.clientY,
        flowX: Math.round(flowPos.x),
        flowY: Math.round(flowPos.y),
      })
    },
    [rf],
  )

  const onNodeContextMenu = useCallback(
    (event: ReactMouseEvent, node: CanvasFlowNode) => {
      event.preventDefault()
      if (node.type === 'group') {
        setSelectedGroupIds(new Set([node.id]))
        setSelectedEdgeIds(new Set())
        setMenu({ kind: 'group', clientX: event.clientX, clientY: event.clientY, groupId: node.id })
        return
      }
      if (!selectedNodeIdsRef.current.has(node.id)) {
        onSelectionChange(new Set([node.id]), node.id)
      }
      setSelectedEdgeIds(new Set())
      setMenu({ kind: 'node', clientX: event.clientX, clientY: event.clientY, nodeId: node.id })
    },
    [onSelectionChange],
  )

  const onEdgeContextMenu = useCallback(
    (event: ReactMouseEvent, edge: CanvasFlowEdge) => {
      event.preventDefault()
      setSelectedEdgeIds(new Set([edge.id]))
      onSelectionChange(new Set(), null)
      setMenu({
        kind: 'edge',
        clientX: event.clientX,
        clientY: event.clientY,
        sourceId: edge.source,
        targetId: edge.target,
      })
    },
    [onSelectionChange],
  )

  const onStageDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!canEdit || placementMode) return
      const target = event.target as HTMLElement | null
      if (!target?.classList.contains('react-flow__pane')) return
      const flowPos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      setMenu({
        kind: 'quick-create',
        clientX: event.clientX,
        clientY: event.clientY,
        flowX: Math.round(flowPos.x),
        flowY: Math.round(flowPos.y),
      })
    },
    [canEdit, rf, placementMode],
  )

  const runningNodeIds = useMemo(() => {
    const ids = new Set<string>(Object.keys(tasksByNode))
    for (const n of canvas.nodes) {
      if (n.latest_result?.status === 'pending' || n.latest_result?.status === 'generating') {
        ids.add(n.id)
      }
    }
    return ids
  }, [tasksByNode, canvas.nodes])

  const runningGroupIds = useMemo(
    () => new Set(Object.keys(groupRunProgress).filter((gid) => Boolean(groupRunProgress[gid]))),
    [groupRunProgress],
  )

  const selectedRunnableCount = useMemo(
    () =>
      canvas.nodes.filter(
        (n) =>
          selectedNodeIds.has(n.id) &&
          n.type !== 'note' &&
          n.type !== 'stage3d' &&
          !isStage3DRenderedDerived(n) &&
          n.ref_type == null &&
          !runningNodeIds.has(n.id),
      ).length,
    [canvas.nodes, selectedNodeIds, runningNodeIds],
  )

  const handleMiniMapFocus = useCallback(
    (id: string, isGroup: boolean) => {
      if (isGroup) {
        const group = (canvasRef.current.groups ?? []).find((g) => g.id === id)
        if (!group) return
        void rf.setCenter(group.x + group.width / 2, group.y + group.height / 2, {
          zoom: Math.max(rf.getZoom(), 0.65),
          duration: 240,
        })
        setSelectedGroupIds(new Set([group.id]))
        setSelectedEdgeIds(new Set())
        onSelectionChange(new Set(), null)
        return
      }
      graphHandleRef.current?.focusNode(id)
    },
    [rf, onSelectionChange, graphHandleRef],
  )

  const effectiveSelectionMode = canEdit && selectionMode && !spacePanning && !placementMode
  const connectionLineStyle = useMemo(
    () => ({ stroke: palette.primary, strokeWidth: 2.2, strokeDasharray: '6 4' }),
    [palette.primary],
  )
  const onNodeClick = useCallback(
    (_event: ReactMouseEvent, node: CanvasFlowNode) => {
      setMenu(null)
      setSelectedEdgeIds(new Set())
      if (node.type === 'group') {
        setSelectedGroupIds(new Set([node.id]))
        onSelectionChange(new Set(), null)
        return
      }
      setSelectedGroupIds(new Set())
      onSelectionChange(new Set([node.id]), node.id)
    },
    [onSelectionChange],
  )
  const onEdgeClick = useCallback(
    (_event: ReactMouseEvent, edge: CanvasFlowEdge) => {
      setMenu(null)
      setSelectedGroupIds(new Set())
      setSelectedEdgeIds(new Set([edge.id]))
      onSelectionChange(new Set(), null)
    },
    [onSelectionChange],
  )
  const onPaneClick = useCallback(
    (event: ReactMouseEvent) => {
      setMenu(null)
      if (placementMode) {
        const point = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
        setCommentPoint({ x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 })
        return
      }
      setSelectedGroupIds(new Set())
      setSelectedEdgeIds(new Set())
      onSelectionChange(new Set(), null)
    },
    [placementMode, rf, onSelectionChange],
  )
  const handleZoomIn = useCallback(() => void rf.zoomIn({ duration: 150 }), [rf])
  const handleZoomOut = useCallback(() => void rf.zoomOut({ duration: 150 }), [rf])
  const handleZoomTo = useCallback((zoom: number) => void rf.zoomTo(zoom, { duration: 150 }), [rf])
  const handleFitView = useCallback(() => void rf.fitView({ padding: 0.16, duration: 220 }), [rf])
  const handleToggleSnap = useCallback(() => setSnapToGrid((v) => !v), [])
  const handleToggleMinimap = useCallback(() => setMinimapVisible((v) => !v), [])
  const handleCloseMinimap = useCallback(() => setMinimapVisible(false), [])

  const handleStagePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!canEdit || !onCursorMove) return
      const pos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      if (isValidCanvasCoord(pos.x) && isValidCanvasCoord(pos.y)) {
        onCursorMove(pos.x, pos.y)
      }
    },
    [canEdit, onCursorMove, rf],
  )

  const handleStagePointerLeave = useCallback(() => {
    if (!canEdit || !onCursorMove) return
    onCursorMove(null, null)
  }, [canEdit, onCursorMove])

  const handleStageFocusCapture = useCallback(
    (event: ReactFocusEvent<HTMLDivElement>) => {
      if (!canEdit || !onStageNodeFocus || !isEditableTarget(event.target)) return
      const el = event.target as HTMLElement
      const nodeId = el.closest('.react-flow__node[data-id]')?.getAttribute('data-id') ?? null
      if (!nodeId) return
      if ((canvasRef.current.groups ?? []).some((g) => g.id === nodeId)) return
      onStageNodeFocus(nodeId, el.tagName.toLowerCase())
    },
    [canEdit, onStageNodeFocus],
  )

  const handleStageBlurCapture = useCallback(
    (event: ReactFocusEvent<HTMLDivElement>) => {
      if (!onStageNodeFocus) return
      const related = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null
      const nextNodeId =
        related && isEditableTarget(related)
          ? related.closest('.react-flow__node[data-id]')?.getAttribute('data-id') ?? null
          : null
      if (!nextNodeId) onStageNodeFocus(null, null)
    },
    [onStageNodeFocus],
  )

  return (
    <CanvasNodeActionContext.Provider value={actions}>
      <div
        ref={stageRef}
        className={`drama-canvas-stage${spacePanning ? ' is-space-panning' : ''}${localFileDragOver ? ' is-file-drop' : ''}${placementMode ? ' is-comment-placement' : ''}`}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onDoubleClick={onStageDoubleClick}
        onPointerMove={handleStagePointerMove}
        onPointerLeave={handleStagePointerLeave}
        onFocusCapture={handleStageFocusCapture}
        onBlurCapture={handleStageBlurCapture}
      >
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={CANVAS_NODE_TYPES}
          edgeTypes={CANVAS_EDGE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={onNodeDragStop}
          onConnectStart={onConnectStart}
          onConnect={onConnect}
          onConnectEnd={onConnectEnd}
          onReconnectStart={onReconnectStart}
          onReconnect={onReconnect}
          onReconnectEnd={onReconnectEnd}
          isValidConnection={isValidConnection}
          onDelete={onDelete}
          onMoveEnd={onMoveEnd}
          onNodeClick={onNodeClick}
          onEdgeClick={onEdgeClick}
          onPaneClick={onPaneClick}
          onPaneContextMenu={onPaneContextMenu}
          onNodeContextMenu={onNodeContextMenu}
          onEdgeContextMenu={onEdgeContextMenu}
          defaultViewport={canvas.viewport}
          colorMode={resolved}
          onlyRenderVisibleElements
          nodesDraggable={canEdit}
          nodesConnectable={canEdit}
          edgesReconnectable={canEdit}
          elementsSelectable
          selectionOnDrag={effectiveSelectionMode}
          panOnDrag={effectiveSelectionMode ? SELECTION_PAN_BUTTONS : true}
          zoomOnDoubleClick={!canEdit}
          snapToGrid={snapToGrid}
          snapGrid={SNAP_GRID}
          connectionRadius={32}
          connectionLineType={ConnectionLineType.Bezier}
          connectionLineStyle={connectionLineStyle}
          deleteKeyCode={canEdit && !props.shortcutsBlocked && !placementMode ? DELETE_KEY_CODES : null}
          minZoom={0.1}
          maxZoom={2.5}
          proOptions={PRO_OPTIONS}
        >
          <Background gap={20} />

          <CanvasBottomControls
            canEdit={canEdit}
            selectionMode={selectionMode}
            spacePanning={spacePanning}
            snapToGrid={snapToGrid}
            minimapVisible={minimapVisible}
            hasNodes={canvas.nodes.length > 0}
            onToggleSelectionMode={props.onToggleSelectionMode}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onZoomTo={handleZoomTo}
            onFitView={handleFitView}
            onToggleSnap={handleToggleSnap}
            onAutoLayout={props.onAutoLayout}
            onToggleMinimap={handleToggleMinimap}
            onOpenShortcuts={props.onOpenShortcuts}
          />

          {canEdit && (
            <CanvasMultiSelectBar
              selectedCount={selectedNodeIds.size}
              runnableCount={selectedRunnableCount}
              canGenerate={canGenerate}
              onGroup={() => props.onGroupSelected([...selectedNodeIds])}
              onSaveWorkflow={() => props.onSaveSelectionAsWorkflow([...selectedNodeIds])}
              onAlign={props.onAlignSelected}
              onBatchRun={props.onBatchRunSelected}
              onCopy={() => props.onCopySelected()}
              onDelete={() => props.onDeleteElements([...selectedNodeIds], [], [...selectedGroupIdsRef.current])}
            />
          )}

          {props.review && (
            <CanvasCommentPins
              items={props.review.items}
              canComment={props.review.canComment}
              busy={props.review.busy}
              placementMode={placementMode}
              draftPoint={placementMode ? commentPoint : null}
              selectedCommentId={props.focusedCommentId}
              onSelect={(comment) => props.onSelectComment?.(comment)}
              onCreate={props.review.onCreate}
              onCancelPlacement={() => {
                setCommentPoint(null)
                props.onCommentPlacementEnd?.()
              }}
            />
          )}

          {(collabCursors?.length || (collabLocks && Object.keys(collabLocks).length > 0)) ? (
            <CanvasCollabCursors
              cursors={collabCursors ?? []}
              locks={collabLocks ?? {}}
              nodes={rfNodes}
              localConnectionId={localConnectionId}
            />
          ) : null}

          {minimapVisible && (
            <CanvasMiniMap
              nodes={canvas.nodes}
              groups={canvas.groups ?? []}
              runningNodeIds={runningNodeIds}
              onFitView={handleFitView}
              onFocusItem={handleMiniMapFocus}
              onClose={handleCloseMinimap}
            />
          )}
        </ReactFlow>

        {localFileDragOver && (
          <div className="drama-canvas-drop-hint">松开鼠标即可在落点新建图片/视频节点并上传</div>
        )}

        <CanvasContextMenu
          menu={menu}
          capabilities={actions.capabilities}
          nodes={canvas.nodes}
          edges={canvas.edges}
          groups={canvas.groups ?? []}
          selectedNodeIds={selectedNodeIds}
          runningNodeIds={runningNodeIds}
          runningGroupIds={runningGroupIds}
          hasClipboard={props.hasClipboard}
          canUndo={props.canUndo}
          canRedo={props.canRedo}
          onClose={() => setMenu(null)}
          onCreateNode={props.onCreateNodeAt}
          onCreateEmptyGroup={props.onCreateEmptyGroupAt}
          onPasteAt={props.onPasteAt}
          onAutoLayout={props.onAutoLayout}
          onFitView={() => void rf.fitView({ padding: 0.16, duration: 220 })}
          onResetZoom={() => void rf.zoomTo(1, { duration: 150 })}
          onUndo={props.onUndo}
          onRedo={props.onRedo}
          onOpenInspector={actions.onOpenInspector}
          canComment={actions.canComment}
          onOpenComments={actions.onOpenComments}
          onOpenVideoReview={actions.onOpenVideoReview}
          onNoteColorChange={(nodeId, color) => {
            const node = canvasRef.current.nodes.find((item) => item.id === nodeId)
            if (node?.type === 'note') actions.onSettingsChange(nodeId, buildNoteSettings(node, { color }))
          }}
          onRunNode={actions.onRunNode}
          onCancelNode={actions.onCancelNode}
          onPreviewImage={actions.onPreviewImage}
          onCopySelected={props.onCopySelected}
          onDuplicateNode={actions.onDuplicateNode}
          onDeleteNodes={(ids) => props.onDeleteElements(ids, [], [])}
          onDeleteEdge={onDeleteEdge}
          onChangeEdgeRole={onChangeEdgeRole}
          onExtractFrame={actions.onExtractFrame}
          onSplitGrid={actions.onSplitGrid}
          onSplitSheet={actions.onSplitSheet}
          onOpenImageStudio={actions.onOpenImageStudio}
          onOpenDirectorRig={actions.onOpenDirectorRig}
          onOpenStage3DModal={actions.onOpenStage3DModal}
          onOpenLightingModal={actions.onOpenLightingModal}
          onOpenCharacterSheet={actions.onOpenCharacterSheet}
          onOpenVideoLipSync={actions.onOpenVideoLipSync}
          onOpenVideoEnhance={actions.onOpenVideoEnhance}
          onOpenPromote={actions.onOpenPromote}
          onOpenEpisodeWriteback={actions.onOpenEpisodeWriteback}
          onDisconnectNodeEdges={props.onDisconnectNodeEdges}
          onFocusNode={(nid) => graphHandleRef.current?.focusNode(nid)}
          onGroupSelected={props.onGroupSelected}
          onAssignNodeGroup={props.onAssignNodeGroup}
          onSaveSelectionAsWorkflow={props.onSaveSelectionAsWorkflow}
          onUpdateGroup={(gid, patch) => actions.onUpdateGroup(gid, patch)}
          onRunGroup={actions.onRunGroup}
          onStopGroupRun={actions.onStopGroupRun}
          onUngroup={actions.onUngroup}
          onDeleteGroupWithMembers={actions.onDeleteGroupWithMembers}
          onOpenWorkflowSidebar={props.onOpenWorkflowSidebar}
          onDeriveFromNode={props.onDeriveFromNode}
        />
      </div>
    </CanvasNodeActionContext.Provider>
  )
}

export default function CanvasGraph(props: CanvasGraphProps) {
  return (
    <ReactFlowProvider>
      <CanvasGraphInner {...props} />
    </ReactFlowProvider>
  )
}

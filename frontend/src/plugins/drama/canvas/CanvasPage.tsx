import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  CodeSandboxOutlined,
  DownloadOutlined,
  EditOutlined,
  FileTextOutlined,
  OrderedListOutlined,
  PartitionOutlined,
  PictureOutlined,
  CommentOutlined,
  PushpinOutlined,
  SnippetsOutlined,
  RedoOutlined,
  RobotOutlined,
  SaveOutlined,
  ScissorOutlined,
  SoundOutlined,
  SyncOutlined,
  UndoOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Badge,
  Button,
  Drawer,
  Form,
  Grid,
  Input,
  Modal,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ApiError, buildUrl, errorMessage } from '../../../api/client'
import { taskApi } from '../../../api/tasks'
import MediaVideo from '../../../components/media/MediaVideo'
import { usePublishAgentContext } from '../../../hooks/useAgentPageContext'
import { useLoader } from '../../../hooks/useLoader'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { useAuthStore } from '../../../stores/auth'
import {
  DRAMA_CANVAS_AGENT_EVENT,
  requestOpenProjectAgent,
  type DramaCanvasAgentExecutedDetail,
} from '../../../utils/agent'
import PageScope, { LoadError, type Access } from '../components/PageScope'
import { useDramaSettings } from '../settings'
import { canvasApi } from './api'
import CanvasGraph, { type CanvasGraphHandle } from './CanvasGraph'
import { CanvasCollabBar } from './CanvasCollabBar'
import { CanvasCommentsDrawer } from './CanvasCommentsDrawer'
import { resolveCommentJumpAction } from './comments'
import CanvasSourcesPanel, { type CanvasSidebarTab } from './CanvasSources'
import CanvasTimelineDock from './CanvasTimelineDock'
import { ImageLightboxModal, SaveWorkflowModal, ShortcutsModal } from './CanvasToolbarOverlays'
import { CanvasSyncController, type CanvasControllerSnapshot } from './controller'
import {
  CanvasExportController,
  coalesceCanvasAgentChanges,
  type CanvasExportState,
} from './exportController'
import type { DragRefPayload, DragWorkflowPayload } from './dragRef'
import {
  buildPasteClipboardOps,
  buildSubgraphClipboard,
  buildWorkflowInsertOps,
  computeAlignment,
  computeAutoLayout,
  computeDerivedNodePosition,
  computeGroupBounds,
  computeTopologicalLevels,
  extractWorkflowGraph,
  type AlignMode,
  type SubgraphClipboard,
} from './layout'
import {
  AUDIO_MODE_LABELS,
  MAX_TIMELINE_AUDIO_TRACKS,
  buildAudioTimelineTrack,
  cloneCanvas,
  cloneNodeSettings,
  cloneTimeline,
  createNodeId,
  defaultEdgeRoleForConnection,
  buildNoteSettings,
  isStage3DRenderedDerived,
  nodeDisplayTitle,
  edgeRoleLabel,
  opSummary,
  resolveAudioNodeMedia,
  resolveAudioNodeMode,
  resolveAudioResultMode,
  validateConnection,
  validateEdgeRole,
} from './model'
import { resolveVideoFirstFrameObjectId } from './motionBrush'
import type { CanvasNodeActions } from './nodeContext'
import { buildNodeResizePatch, sanitizeGroupPatch } from './resize'
import CanvasCharacterSheetModal from './CanvasCharacterSheetModal'
import CanvasDirectorRigModal from './CanvasDirectorRigModal'
import CanvasImageStudioModal from './CanvasImageStudioModal'
import CanvasLightingModal from './CanvasLightingModal'
import CanvasModelBar from './CanvasModelBar'
import CanvasWritebackModal from './CanvasWritebackModal'
import {
  confirmCanvasModel,
  resolveCanvasTaskModel,
  resolveConfirmedCanvasModelId,
  resolveImageToolModel,
  resolveLipSyncModelConfig,
  type CanvasModelType,
} from './canvasModels'
import {
  extractImageResult,
  findTaskImageResult,
  supportsToolEngine,
  type ImageEditCompletion,
  type ImageEditSubmission,
} from './imageStudio'
import { resolveImageRequestModel } from './lighting'
import NodeDetailsPanel from './NodeDetails'
import { canvasCapabilities, matchTaskToNodeIds } from './taskState'
import { useCanvasModelSettings } from './useCanvasModelSettings'
import type {
  CanvasChangedEvent,
  CanvasCharacterSheetRequest,
  CanvasCollabMember,
  CanvasDetail,
  CanvasImageEditRequest,
  CanvasLightingSettings,
  CanvasNodeSettings,
  CanvasOp,
  CanvasOpsCommittedEvent,
  CanvasRemoteCursor,
  CanvasViewport,
  CanvasVideoEnhanceRequest,
  CanvasVideoEraseRequest,
  CanvasVideoLipSyncRequest,
  CanvasWorkflowGraph,
  EdgeRole,
  GroupColor,
  NodeType,
  ResolvedSheetMeta,
  ScriptShotItem,
} from './types'
import { useCanvasTasks, type CanvasTaskOutcome } from './useCanvasTasks'
import { useCanvasCollab } from './useCanvasCollab'
import { useCanvasComments } from './useCanvasComments'
import type { CanvasAudioSeekRequest, CanvasCommentAnchor, CanvasCommentControls, CanvasVideoReviewTarget, ImageReviewTarget } from './reviewTypes'
import type { CanvasCommentThread } from './types'
import { BUILTIN_WORKFLOW_PRESETS } from './workflowPresets'
import { createDefaultStage3DSettings } from './stage3d/presets'
import type { Stage3DSettings } from './stage3d/types'
import './canvas.css'

const CanvasVideoEraseModal = lazy(() => import('./CanvasVideoEraseModal'))
const CanvasVideoEnhanceModal = lazy(() => import('./CanvasVideoEnhanceModal'))
const CanvasVideoLipSyncModal = lazy(() => import('./CanvasVideoLipSyncModal'))
const CanvasMotionBrushModal = lazy(() => import('./CanvasMotionBrushModal'))
const CanvasVideoReviewModal = lazy(() => import('./CanvasVideoReviewModal'))
const CanvasStage3DModal = lazy(() => import('./stage3d/CanvasStage3DModal'))

const SAVE_STATUS_META: Record<
  CanvasControllerSnapshot['saveStatus'],
  { label: string; color: string }
> = {
  idle: { label: '已同步', color: 'default' },
  dirty: { label: '有未保存改动', color: 'gold' },
  saving: { label: '保存中…', color: 'processing' },
  saved: { label: '已保存', color: 'success' },
  error: { label: '保存失败', color: 'error' },
  conflict: { label: '存在冲突', color: 'warning' },
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function CanvasWorkspace({
  pid,
  sid,
  cid,
  initial,
  access,
}: {
  pid: number
  sid: number
  cid: number
  initial: CanvasDetail
  access: Access
}) {
  const { message } = App.useApp()
  const navigate = useNavigate()
  const currentUserId = useAuthStore((state) => state.user?.id ?? null)
  const settings = useDramaSettings()
  const screens = Grid.useBreakpoint()
  const isCompact = !screens.lg
  const capabilities = useMemo(
    () => canvasCapabilities({ canEdit: access.canEdit, canUseAI: access.canUseAI }),
    [access.canEdit, access.canUseAI],
  )
  const { canEditNow, canUseAINow } = access

  const aiConfigs = useAIConfigStore((s) => s.configs)
  const loadAIConfigs = useAIConfigStore((s) => s.load)
  // 协作者未配置本人图像后处理模型且作品授权回退作者模型时，专有引擎留空交由服务端解析作者授权默认模型
  const imageToolOwnerFallback = useAIModelSource('image_tool') === 'owner'
  useEffect(() => {
    if (!access.canUseAI) return
    void loadAIConfigs().catch(() => {})
  }, [access.canUseAI, loadAIConfigs])

  const showCanvasModels = capabilities.canEdit && capabilities.canUseAI
  const canvasModels = useCanvasModelSettings(cid, showCanvasModels, canUseAINow)
  const { reload: reloadCanvasModels, binding: canvasModelBinding } = canvasModels
  const handleRefreshCanvasModels = useCallback(async () => {
    try {
      await loadAIConfigs(true)
      reloadCanvasModels()
      message.success('已刷新最新模型配置')
    } catch (err) {
      message.error(errorMessage(err))
    }
  }, [loadAIConfigs, reloadCanvasModels, message])

  const sourcesLoader = useLoader(useCallback(() => canvasApi.sources(sid), [sid]))
  const { reload: reloadSources } = sourcesLoader
  const workflowsLoader = useLoader(useCallback(() => canvasApi.listWorkflows(), []))

  const normalizedInitial = useMemo<CanvasDetail>(
    () => ({ ...initial, groups: initial.groups ?? [] }),
    [initial],
  )

  const [snapshot, setSnapshot] = useState<CanvasControllerSnapshot>(() => ({
    serverCanvas: normalizedInitial,
    localCanvas: normalizedInitial,
    pendingOps: [],
    inFlightOps: [],
    canUndo: false,
    canRedo: false,
    undoLabel: '',
    redoLabel: '',
    saveStatus: 'idle',
    error: '',
    notice: '',
    conflict: null,
  }))
  const [canvasName, setCanvasName] = useState(initial.name)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameForm] = Form.useForm<{ name: string }>()
  const [sidebarOpen, setSidebarOpen] = useState(!isCompact)
  const [sidebarTab, setSidebarTab] = useState<CanvasSidebarTab>('sources')
  const [timelineOpen, setTimelineOpen] = useState(false)
  const [highlightedAudioTrackId, setHighlightedAudioTrackId] = useState<string | null>(null)
  const highlightAudioTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (highlightAudioTimerRef.current !== null) {
      window.clearTimeout(highlightAudioTimerRef.current)
    }
  }, [])
  const flashHighlightedAudioTrack = useCallback((trackId: string) => {
    setHighlightedAudioTrackId(trackId)
    if (highlightAudioTimerRef.current !== null) {
      window.clearTimeout(highlightAudioTimerRef.current)
    }
    highlightAudioTimerRef.current = window.setTimeout(() => {
      setHighlightedAudioTrackId(null)
      highlightAudioTimerRef.current = null
    }, 2500)
  }, [])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectedNodeIds, setSelectedNodeIds] = useState<ReadonlySet<string>>(() => new Set())
  // 方案 A：单击节点仅高亮选中，点击「详情/历史」/ 双击节点头 / 右键「打开详情」再展开右侧详情栏
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [selectionMode, setSelectionMode] = useState(false)
  const [promoteTarget, setPromoteTarget] = useState<{
    nodeId: string
    resultId: number | null
    mode: 'media' | 'episode_shots'
  } | null>(null)
  const [previewTarget, setPreviewTarget] = useState<ImageReviewTarget | null>(null)
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [commentPlacementMode, setCommentPlacementMode] = useState(false)
  const [selectedCommentId, setSelectedCommentId] = useState<number | null>(null)
  const [commentNodeFilter, setCommentNodeFilter] = useState<string | null>(null)
  const [commentDraft, setCommentDraft] = useState<CanvasCommentAnchor | null>(null)
  const [videoReviewTarget, setVideoReviewTarget] = useState<CanvasVideoReviewTarget | null>(null)
  const [audioSeekRequest, setAudioSeekRequest] = useState<CanvasAudioSeekRequest | null>(null)
  const reviewSeekNonce = useRef(0)
  const [imageStudioTarget, setImageStudioTarget] = useState<{ nodeId: string; mediaObjectId: string } | null>(null)
  const [directorRigNodeId, setDirectorRigNodeId] = useState<string | null>(null)
  const [stage3dModalTarget, setStage3dModalTarget] = useState<{ nodeId: string; initialCameraId?: string | null } | null>(null)
  const [lightingModalNodeId, setLightingModalNodeId] = useState<string | null>(null)
  const [characterSheetNodeId, setCharacterSheetNodeId] = useState<string | null>(null)
  const [videoEraseNodeId, setVideoEraseNodeId] = useState<string | null>(null)
  const [videoEnhanceNodeId, setVideoEnhanceNodeId] = useState<string | null>(null)
  const [videoLipSyncNodeId, setVideoLipSyncNodeId] = useState<string | null>(null)
  const [motionBrushNodeId, setMotionBrushNodeId] = useState<string | null>(null)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [saveWfDraft, setSaveWfDraft] = useState<{
    graph: CanvasWorkflowGraph
    convertedRefCount: number
    defaultName: string
  } | null>(null)
  const [saveWfBusy, setSaveWfBusy] = useState(false)
  const [clipboard, setClipboard] = useState<SubgraphClipboard | null>(null)
  const [groupRunProgress, setGroupRunProgress] = useState<Record<string, string>>({})
  const [stageFocus, setStageFocus] = useState<{ nodeId: string; field: string | null } | null>(null)
  const [collabClientId] = useState(() => `c-${createNodeId()}`)

  const graphHandleRef = useRef<CanvasGraphHandle | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const uploadNodeIdRef = useRef<string | null>(null)
  const pasteOffsetStepRef = useRef(0)
  const groupRunsRef = useRef<Record<string, { aborted: boolean; activeNodeIds: Set<string> }>>({})
  const isMultiPeerRef = useRef(false)

  const [controller] = useState(
    () =>
      new CanvasSyncController({
        initial: normalizedInitial,
        limits: settings,
        debounceMs: 450,
        submitOps: (revision, ops) => canvasApi.applyOps(cid, revision, ops, canEditNow, collabClientId),
        onChange: (next) => setSnapshot(next),
      }),
  )

  useEffect(() => {
    controller.setLimits(settings)
  }, [controller, settings])

  useEffect(() => {
    controller.setSubmitOps((revision, ops) =>
      canvasApi.applyOps(cid, revision, ops, canEditNow, collabClientId),
    )
  }, [controller, cid, canEditNow, collabClientId])

  useEffect(() => {
    controller.setSources(sourcesLoader.data ?? null)
  }, [controller, sourcesLoader.data])

  useEffect(() => {
    return () => {
      controller.dispose()
    }
  }, [controller])

  // 页面关闭前如有未保存内容给出原生提醒
  useEffect(() => {
    if (snapshot.pendingOps.length === 0 && snapshot.inFlightOps.length === 0) return
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [snapshot.pendingOps.length, snapshot.inFlightOps.length])

  const mountedRef = useRef(true)
  const scopeGenRef = useRef(0)
  const canEditNowRef = useRef(canEditNow)
  const messageRef = useRef(message)
  useEffect(() => {
    canEditNowRef.current = canEditNow
    messageRef.current = message
  }, [canEditNow, message])

  const [exportState, setExportState] = useState<CanvasExportState>(() => ({
    activeTask: null,
    exportsList: [],
    latestReadyExport: null,
    playerExport: null,
    syncWarning: null,
  }))

  const [exportController] = useState(
    () =>
      new CanvasExportController({
        projectId: pid,
        seriesId: sid,
        canvasId: cid,
        isCurrent: () => true,
        canFollow: () => false,
        listTasks: (projectId) => taskApi.list({ project_id: projectId, kind: 'drama.canvas_export', active: true }),
        getTask: (task) => taskApi.get(task),
        listExports: (canvasId) => canvasApi.listExports(canvasId),
        onChange: (next) => setExportState(next),
      }),
  )

  useEffect(() => {
    exportController.setCallbacks({
      isCurrent: () => mountedRef.current,
      canFollow: () => canEditNowRef.current(),
      onNotify: (kind, text) => {
        messageRef.current[kind](text)
      },
    })
  }, [exportController])

  useEffect(() => {
    mountedRef.current = true
    scopeGenRef.current += 1
    exportController.setCallbacks({
      isCurrent: () => mountedRef.current,
      canFollow: () => canEditNowRef.current(),
      onNotify: (kind, text) => {
        messageRef.current[kind](text)
      },
    })
    void exportController.init()
    return () => {
      mountedRef.current = false
      scopeGenRef.current += 1
      exportController.dispose()
    }
  }, [exportController])

  useEffect(() => {
    exportController.syncAccess(capabilities.canEdit)
  }, [exportController, capabilities.canEdit])

  const refreshFromServerAsync = useCallback(async (): Promise<boolean> => {
    const capturedGen = scopeGenRef.current
    try {
      const fresh = await canvasApi.get(cid)
      if (!mountedRef.current || scopeGenRef.current !== capturedGen || fresh.id !== cid || fresh.project_id !== pid) {
        return false
      }
      setCanvasName(fresh.name)
      controller.mergeServerSnapshot({ ...fresh, groups: fresh.groups ?? [] })
      return true
    } catch {
      return false
    }
  }, [cid, pid, controller])

  const refreshFromServer = useCallback(() => {
    void refreshFromServerAsync()
  }, [refreshFromServerAsync])

  useEffect(() => {
    controller.setOnRevisionGap(refreshFromServer)
  }, [controller, refreshFromServer])

  const tasks = useCanvasTasks({
    pid,
    sid,
    cid,
    canEditNow,
    canUseAINow,
    onRefresh: refreshFromServer,
  })

  const { syncActiveTasks, startNodeRun, trackSubmittedTask, cancelTask, byNode } = tasks
  const byNodeRef = useRef(byNode)
  useEffect(() => {
    byNodeRef.current = byNode
  }, [byNode])

  useEffect(() => {
    void syncActiveTasks(snapshot.serverCanvas.nodes)
  }, [syncActiveTasks, snapshot.serverCanvas.nodes])

  const canvas = snapshot.localCanvas
  const selectedNode = useMemo(
    () => (selectedNodeId ? canvas.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [canvas.nodes, selectedNodeId],
  )
  const selectedPersisted = useMemo(
    () => Boolean(selectedNodeId && snapshot.serverCanvas.nodes.some((n) => n.id === selectedNodeId)),
    [snapshot.serverCanvas.nodes, selectedNodeId],
  )
  const edgeVersion = useMemo(
    () => canvas.edges.map((e) => `${e.source_id}->${e.target_id}:${e.role ?? 'default'}`).sort().join('|'),
    [canvas.edges],
  )
  const staleNodeIds = useMemo(
    () =>
      canvas.nodes
        .filter(
          (n) =>
            n.type !== 'note' &&
            n.type !== 'stage3d' &&
            !isStage3DRenderedDerived(n) &&
            n.ref_type == null &&
            Boolean(n.is_stale),
        )
        .map((n) => n.id),
    [canvas.nodes],
  )
  const nodeMap = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas.nodes])

  const getRunningNodeIdSet = useCallback(() => {
    const ids = new Set<string>(Object.keys(byNodeRef.current))
    for (const n of controller.getSnapshot().localCanvas.nodes) {
      if (n.latest_result?.status === 'pending' || n.latest_result?.status === 'generating') {
        ids.add(n.id)
      }
    }
    return ids
  }, [controller])

  const handleSelectionChange = useCallback((ids: ReadonlySet<string>, primary: string | null) => {
    setSelectedNodeIds(ids)
    setSelectedNodeId(primary)
    if (!primary) setInspectorOpen(false)
  }, [])

  const handleOpenInspector = useCallback((nodeId: string) => {
    setSelectedNodeIds(new Set([nodeId]))
    setSelectedNodeId(nodeId)
    setInspectorOpen(true)
  }, [])

  const handleUndo = useCallback(() => {
    if (!canEditNow()) return
    const res = controller.undo(getRunningNodeIdSet())
    if (res.ok) {
      message.info(`已撤销：${res.label || '上一步操作'}`)
    } else if (res.blockedRunning) {
      message.warning('部分节点正在生成中，暂无法撤销删除')
    }
  }, [canEditNow, controller, getRunningNodeIdSet, message])

  const handleRedo = useCallback(() => {
    if (!canEditNow()) return
    const res = controller.redo(getRunningNodeIdSet())
    if (res.ok) {
      message.info(`已重做：${res.label || '编辑操作'}`)
    } else if (res.blockedRunning) {
      message.warning('部分节点正在生成中，暂无法重做删除')
    }
  }, [canEditNow, controller, getRunningNodeIdSet, message])

  const addNodeAt = useCallback(
    (
      type: NodeType,
      position?: { x: number; y: number },
      ref?: { ref_type: DragRefPayload['ref_type']; ref_id: number },
      connectFrom?: { nodeId: string; handleType: 'source' | 'target' },
    ) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      if (cur.nodes.length >= settings.max_nodes_per_canvas) {
        message.warning(`画布节点数已达上限（${settings.max_nodes_per_canvas} 个）`)
        return
      }
      const center = graphHandleRef.current?.getViewportCenter()
      const count = cur.nodes.length
      const pos = position ?? (center
        ? { x: center.x - 140 + (count % 4) * 32, y: center.y - 90 + Math.floor(count / 4) * 28 }
        : {
            x: Math.round(-cur.viewport.x / cur.viewport.zoom + 120 + (count % 5) * 48),
            y: Math.round(-cur.viewport.y / cur.viewport.zoom + 80 + Math.floor(count / 5) * 42),
          })
      const id = createNodeId()
      const anchorNode = connectFrom ? cur.nodes.find((n) => n.id === connectFrom.nodeId) ?? null : null
      const addOp: CanvasOp = ref
        ? { op: 'add_node', id, type, x: pos.x, y: pos.y, ref_type: ref.ref_type, ref_id: ref.ref_id }
        : {
            op: 'add_node',
            id,
            type,
            x: pos.x,
            y: pos.y,
            text: '',
            settings:
              type === 'note'
                ? { color: 'amber' }
                : type === 'stage3d'
                  ? { stage3d: createDefaultStage3DSettings() }
                  : {},
          }

      const ops: CanvasOp[] = [addOp]
      if (connectFrom) {
        const sourceId = connectFrom.handleType === 'source' ? connectFrom.nodeId : id
        const targetId = connectFrom.handleType === 'source' ? id : connectFrom.nodeId
        const newMinimal = { id, type, ref_type: ref?.ref_type ?? null, settings: addOp.op === 'add_node' ? addOp.settings : undefined }
        const srcNode = sourceId === id ? newMinimal : anchorNode
        const dstNode = targetId === id ? newMinimal : anchorNode
        const defaultRole: EdgeRole = srcNode && dstNode ? defaultEdgeRoleForConnection(srcNode, dstNode) : 'default'
        const previewNodes = [...cur.nodes, { id, type, ref_type: ref?.ref_type ?? null }]
        const check = validateConnection(previewNodes, cur.edges, sourceId, targetId, defaultRole)
        if (check.ok) {
          ops.push({ op: 'add_edge', source_id: sourceId, target_id: targetId, role: defaultRole })
        } else {
          message.warning(check.reason)
          return
        }
      }

      controller.enqueue(ops, { label: connectFrom ? '新建并连接节点' : '新建节点' })
      setSelectedNodeIds(new Set([id]))
      setSelectedNodeId(id)
    },
    [canEditNow, controller, message, settings],
  )

  const handleDeriveFromNode = useCallback(
    (nodeId: string, type: NodeType) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const anchor = cur.nodes.find((n) => n.id === nodeId)
      if (!anchor) return
      const pos = computeDerivedNodePosition(
        anchor,
        'downstream',
        cur.nodes,
        graphHandleRef.current?.getMeasuredSizes(),
      )
      addNodeAt(type, pos, undefined, { nodeId, handleType: 'source' })
    },
    [canEditNow, controller, addNodeAt],
  )

  const handleCommitPositions = useCallback(
    (
      nodeMoves: Array<{ id: string; x: number; y: number }>,
      groupMoves: Array<{ id: string; x: number; y: number }>,
    ) => {
      if (!canEditNow()) return
      const ops: CanvasOp[] = [
        ...groupMoves.map((g) => ({ op: 'update_group' as const, id: g.id, x: g.x, y: g.y })),
        ...nodeMoves.map((m) => ({ op: 'update_node' as const, id: m.id, x: m.x, y: m.y })),
      ]
      if (ops.length > 0) {
        controller.enqueue(ops, {
          label: groupMoves.length > 0 ? '移动分组' : '移动节点',
          immediate: isMultiPeerRef.current,
        })
      }
    },
    [canEditNow, controller],
  )

  const handleConnectEdge = useCallback(
    (sourceId: string, targetId: string) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const src = cur.nodes.find((n) => n.id === sourceId)
      const dst = cur.nodes.find((n) => n.id === targetId)
      const role: EdgeRole = src && dst ? defaultEdgeRoleForConnection(src, dst) : 'default'
      controller.enqueue([{ op: 'add_edge', source_id: sourceId, target_id: targetId, role }], {
        label: '新建连线',
        immediate: isMultiPeerRef.current,
      })
    },
    [canEditNow, controller],
  )

  const handleReconnectEdge = useCallback(
    (oldSourceId: string, oldTargetId: string, newSourceId: string, newTargetId: string) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const src = cur.nodes.find((n) => n.id === newSourceId)
      const dst = cur.nodes.find((n) => n.id === newTargetId)
      const oldEdge = cur.edges.find((e) => e.source_id === oldSourceId && e.target_id === oldTargetId)
      let role: EdgeRole = src && dst ? defaultEdgeRoleForConnection(src, dst) : 'default'
      if (src && dst && oldEdge?.role && oldTargetId === newTargetId) {
        const remaining = cur.edges.filter((e) => !(e.source_id === oldSourceId && e.target_id === oldTargetId))
        if (validateEdgeRole(src, dst, oldEdge.role, remaining, undefined, new Map(cur.nodes.map((n) => [n.id, n]))).ok) {
          role = oldEdge.role
        }
      }
      const ops: CanvasOp[] = [
        { op: 'delete_edge', source_id: oldSourceId, target_id: oldTargetId },
        { op: 'add_edge', source_id: newSourceId, target_id: newTargetId, role },
      ]
      controller.enqueue(ops, { label: '改接连线', immediate: isMultiPeerRef.current })
      message.success('已改接连线')
    },
    [canEditNow, controller, message],
  )

  const handleDeleteEdge = useCallback(
    (sourceId: string, targetId: string) => {
      if (!canEditNow()) return
      controller.enqueue(
        { op: 'delete_edge', source_id: sourceId, target_id: targetId },
        { label: '断开连线', immediate: isMultiPeerRef.current },
      )
    },
    [canEditNow, controller],
  )

  const handleChangeEdgeRole = useCallback(
    (sourceId: string, targetId: string, role: EdgeRole) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const src = cur.nodes.find((n) => n.id === sourceId)
      const dst = cur.nodes.find((n) => n.id === targetId)
      if (!src || !dst) return

      const ops: CanvasOp[] = []
      let effectiveEdges = cur.edges
      if (role === 'first_frame' || role === 'last_frame') {
        const existing = cur.edges.find(
          (e) =>
            e.target_id === targetId &&
            (e.role ?? 'default') === role &&
            !(e.source_id === sourceId && e.target_id === targetId),
        )
        if (existing) {
          ops.push({
            op: 'update_edge',
            source_id: existing.source_id,
            target_id: existing.target_id,
            role: 'reference',
          })
          effectiveEdges = cur.edges.map((e) =>
            e.source_id === existing.source_id && e.target_id === existing.target_id
              ? { ...e, role: 'reference' as EdgeRole }
              : e,
          )
        }
      }
      const check = validateEdgeRole(
        src,
        dst,
        role,
        effectiveEdges,
        { sourceId, targetId },
        new Map(cur.nodes.map((n) => [n.id, n])),
      )
      if (!check.ok) {
        message.warning(check.reason)
        return
      }
      ops.push({ op: 'update_edge', source_id: sourceId, target_id: targetId, role })
      // 视频 -> 视频切换角色时同步目标节点的生成/对口型模式，避免连线与节点模式错位
      if (src.type === 'video' && src.ref_type == null && dst.type === 'video' && dst.ref_type == null) {
        if (role === 'default' && dst.settings.video_mode !== 'lip_sync') {
          ops.push({
            op: 'update_node',
            id: dst.id,
            settings: { ...cloneNodeSettings(dst.settings), video_mode: 'lip_sync' },
          })
        } else if ((role === 'motion_ref' || role === 'style_ref') && dst.settings.video_mode === 'lip_sync') {
          const nextSettings = cloneNodeSettings(dst.settings)
          delete nextSettings.video_mode
          ops.push({ op: 'update_node', id: dst.id, settings: nextSettings })
        }
      }
      controller.enqueue(ops, { label: `连线设为${edgeRoleLabel(role)}`, immediate: isMultiPeerRef.current })
    },
    [canEditNow, controller, message],
  )

  const handleDisconnectNodeEdges = useCallback(
    (nodeId: string, direction: 'in' | 'out' | 'all') => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const ops: CanvasOp[] = []
      for (const e of cur.edges) {
        const matchIn = (direction === 'in' || direction === 'all') && e.target_id === nodeId
        const matchOut = (direction === 'out' || direction === 'all') && e.source_id === nodeId
        if (matchIn || matchOut) {
          ops.push({ op: 'delete_edge', source_id: e.source_id, target_id: e.target_id })
        }
      }
      if (ops.length > 0) {
        controller.enqueue(ops, { label: '断开连线' })
        message.success(`已断开 ${ops.length} 条连线`)
      }
    },
    [canEditNow, controller, message],
  )

  const handleDeleteElements = useCallback(
    (
      nodeIds: string[],
      edges: Array<{ source_id: string; target_id: string }>,
      groupIds: string[] = [],
    ) => {
      if (!canEditNow()) return
      const runningIds = getRunningNodeIdSet()
      const ops: CanvasOp[] = []
      const blocked: string[] = []
      for (const id of nodeIds) {
        if (runningIds.has(id)) {
          blocked.push(id)
          continue
        }
        ops.push({ op: 'delete_node', id })
      }
      for (const edge of edges) {
        if (nodeIds.includes(edge.source_id) || nodeIds.includes(edge.target_id)) continue
        ops.push({ op: 'delete_edge', source_id: edge.source_id, target_id: edge.target_id })
      }
      for (const gid of groupIds) {
        ops.push({ op: 'delete_group', id: gid })
      }
      if (blocked.length > 0) {
        message.warning('正在生成的节点无法删除，请先取消生成。')
      }
      if (ops.length > 0) {
        controller.enqueue(ops, {
          label: nodeIds.length > 0 ? '删除节点' : groupIds.length > 0 ? '解除分组' : '断开连线',
          immediate: isMultiPeerRef.current,
        })
        if (selectedNodeId && nodeIds.includes(selectedNodeId) && !blocked.includes(selectedNodeId)) {
          setSelectedNodeId(null)
          setInspectorOpen(false)
        }
        setSelectedNodeIds((prev) => {
          const next = new Set(prev)
          for (const id of nodeIds) {
            if (!blocked.includes(id)) next.delete(id)
          }
          return next
        })
      }
    },
    [canEditNow, getRunningNodeIdSet, selectedNodeId, controller, message],
  )

  const handleViewportCommit = useCallback(
    (viewport: CanvasViewport) => {
      if (!canEditNow()) return
      // 决策 D1：多人实时协同或协作者会话下解耦个人视口平移/缩放，避免递增全局 revision
      if (access.role !== 'owner' || isMultiPeerRef.current) return
      controller.enqueue(
        { op: 'set_viewport', x: viewport.x, y: viewport.y, zoom: viewport.zoom },
        { recordUndo: false },
      )
    },
    [access.role, canEditNow, controller],
  )

  const handleTextChange = useCallback(
    (nodeId: string, text: string) => {
      if (!canEditNow()) return
      controller.enqueue(
        { op: 'update_node', id: nodeId, text },
        { label: '编辑文本', mergeKey: `text:${nodeId}` },
      )
    },
    [canEditNow, controller],
  )

  const handleSettingsChange = useCallback(
    (nodeId: string, settings: CanvasNodeSettings) => {
      if (!canEditNow()) return
      const node = controller.getSnapshot().localCanvas.nodes.find((item) => item.id === nodeId)
      const merged = node?.type === 'note' ? buildNoteSettings(node, settings) : settings
      controller.enqueue({ op: 'update_node', id: nodeId, settings: merged }, {
        label: node?.type === 'note' ? '编辑便签标题与底色' : '修改节点参数',
        ...(node?.type === 'note' ? { mergeKey: `note-settings:${nodeId}` } : {}),
      })
    },
    [canEditNow, controller],
  )

  const handleResizeNode = useCallback(
    (nodeId: string, rect: { width: number; height: number; x?: number; y?: number }) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas.nodes.find((item) => item.id === nodeId)
      if (!cur) return
      const patch = buildNodeResizePatch(cur, rect)
      if (!patch) return
      controller.enqueue({ op: 'update_node', id: nodeId, ...patch }, {
        label: '调整节点尺寸',
        immediate: isMultiPeerRef.current,
      })
    },
    [canEditNow, controller],
  )

  // 分组框操作
  const handleGroupSelected = useCallback(
    (nodeIds: string[]) => {
      if (!canEditNow() || nodeIds.length === 0) return
      const cur = controller.getSnapshot().localCanvas
      if ((cur.groups ?? []).length >= settings.max_groups_per_canvas) {
        message.warning(`单块画布最多包含 ${settings.max_groups_per_canvas} 个分组框`)
        return
      }
      const members = cur.nodes.filter((n) => nodeIds.includes(n.id))
      if (members.length === 0) return
      const bounds = computeGroupBounds(members, graphHandleRef.current?.getMeasuredSizes())
      const gid = createNodeId()
      const ops: CanvasOp[] = [
        {
          op: 'add_group',
          id: gid,
          title: `工作流分组 ${(cur.groups ?? []).length + 1}`,
          color: 'blue',
          ...bounds,
        },
        ...members.map((m) => ({ op: 'update_node' as const, id: m.id, group_id: gid })),
      ]
      controller.enqueue(ops, { label: '打包分组' })
      message.success(`已将 ${members.length} 个节点打包为分组`)
    },
    [canEditNow, controller, message, settings],
  )

  const handleCreateEmptyGroupAt = useCallback(
    (pos: { x: number; y: number }) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      if ((cur.groups ?? []).length >= settings.max_groups_per_canvas) {
        message.warning(`单块画布最多包含 ${settings.max_groups_per_canvas} 个分组框`)
        return
      }
      const gid = createNodeId()
      controller.enqueue(
        {
          op: 'add_group',
          id: gid,
          title: `新建分组 ${(cur.groups ?? []).length + 1}`,
          color: 'default',
          x: pos.x,
          y: pos.y,
          width: 440,
          height: 300,
        },
        { label: '新建分组框' },
      )
    },
    [canEditNow, controller, message, settings],
  )

  const handleUpdateGroup = useCallback(
    (
      groupId: string,
      patch: { title?: string; color?: GroupColor; x?: number; y?: number; width?: number; height?: number },
    ) => {
      if (!canEditNow()) return
      const cur = (controller.getSnapshot().localCanvas.groups ?? []).find((item) => item.id === groupId)
      if (!cur) return
      const cleaned = sanitizeGroupPatch(cur, patch)
      if (!cleaned) return
      controller.enqueue({ op: 'update_group', id: groupId, ...cleaned }, { label: '更新分组' })
    },
    [canEditNow, controller],
  )

  const handleAssignNodeGroup = useCallback(
    (nodeId: string, groupId: string | null) => {
      if (!canEditNow()) return
      controller.enqueue(
        { op: 'update_node', id: nodeId, group_id: groupId },
        { label: groupId ? '加入分组' : '移出分组' },
      )
    },
    [canEditNow, controller],
  )

  const handleUngroup = useCallback(
    (groupId: string) => {
      if (!canEditNow()) return
      controller.enqueue({ op: 'delete_group', id: groupId }, { label: '解除分组' })
      message.info('已解除分组，内部节点已保留')
    },
    [canEditNow, controller, message],
  )

  const handleDeleteGroupWithMembers = useCallback(
    (groupId: string) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const memberIds = cur.nodes.filter((n) => n.group_id === groupId).map((n) => n.id)
      const running = getRunningNodeIdSet()
      if (memberIds.some((id) => running.has(id))) {
        message.warning('分组内有正在生成的节点，请先取消生成后再删除')
        return
      }
      const ops: CanvasOp[] = [
        ...memberIds.map((id) => ({ op: 'delete_node' as const, id })),
        { op: 'delete_group', id: groupId },
      ]
      controller.enqueue(ops, { label: '删除分组及成员' })
      if (selectedNodeId && memberIds.includes(selectedNodeId)) {
        setSelectedNodeId(null)
        setInspectorOpen(false)
      }
    },
    [canEditNow, controller, getRunningNodeIdSet, selectedNodeId, message],
  )

  // 自动排版与多选对齐
  const handleAutoLayout = useCallback(() => {
    if (!canEditNow()) return
    const cur = controller.getSnapshot().localCanvas
    const { nodeMoves, groupMoves } = computeAutoLayout(
      cur.nodes,
      cur.edges,
      cur.groups ?? [],
      graphHandleRef.current?.getMeasuredSizes(),
    )
    const ops: CanvasOp[] = [
      ...nodeMoves.map((m) => ({ op: 'update_node' as const, id: m.id, x: m.x, y: m.y })),
      ...groupMoves.map((g) => ({
        op: 'update_group' as const,
        id: g.id,
        x: g.x,
        y: g.y,
        width: g.width,
        height: g.height,
      })),
    ]
    if (ops.length === 0) {
      message.info('当前布局已整齐')
      return
    }
    controller.enqueue(ops, { label: '自动整理布局' })
    message.success('已按上下游依赖自动整理布局')
    setTimeout(() => graphHandleRef.current?.fitView(), 80)
  }, [canEditNow, controller, message])

  const handleAlignSelected = useCallback(
    (mode: AlignMode) => {
      if (!canEditNow() || selectedNodeIds.size < 2) return
      const cur = controller.getSnapshot().localCanvas
      const moves = computeAlignment(cur.nodes, selectedNodeIds, mode, graphHandleRef.current?.getMeasuredSizes())
      if (moves.length === 0) return
      controller.enqueue(
        moves.map((m) => ({ op: 'update_node' as const, id: m.id, x: m.x, y: m.y })),
        { label: '对齐节点' },
      )
    },
    [canEditNow, selectedNodeIds, controller],
  )

  // 子图复制 / 粘贴
  const handleCopySelected = useCallback(
    (fallbackNodeId?: string, fallbackGroupId?: string) => {
      const cur = controller.getSnapshot().localCanvas
      const nodeIds =
        fallbackGroupId
          ? new Set<string>()
          : selectedNodeIds.size > 0
            ? selectedNodeIds
            : fallbackNodeId
              ? new Set([fallbackNodeId])
              : new Set<string>()
      const groupIds = fallbackGroupId ? new Set([fallbackGroupId]) : new Set<string>()
      const clip = buildSubgraphClipboard(cur.nodes, cur.edges, cur.groups ?? [], nodeIds, groupIds)
      if (!clip) {
        message.info('请先选中要复制的节点或分组')
        return
      }
      setClipboard(clip)
      pasteOffsetStepRef.current = 0
      message.success(
        `已复制 ${clip.nodes.length} 个节点${clip.edges.length > 0 ? `（含 ${clip.edges.length} 条连线）` : ''}`,
      )
    },
    [controller, selectedNodeIds, message],
  )

  const handlePasteAt = useCallback(
    (anchorPos?: { x: number; y: number }) => {
      if (!canEditNow() || !clipboard) return
      const cur = controller.getSnapshot().localCanvas
      pasteOffsetStepRef.current += 1
      const center = graphHandleRef.current?.getViewportCenter() ?? { x: 160, y: 120 }
      const targetPos = anchorPos ?? {
        x: center.x - 120 + pasteOffsetStepRef.current * 28,
        y: center.y - 80 + pasteOffsetStepRef.current * 28,
      }
      const res = buildPasteClipboardOps(clipboard, targetPos, cur.nodes.length, (cur.groups ?? []).length, undefined, settings)
      if (res.ops.length === 0) {
        message.warning(`画布节点数已达上限（${settings.max_nodes_per_canvas} 个）`)
        return
      }
      controller.enqueue(res.ops, { label: '粘贴节点' })
      graphHandleRef.current?.selectNodeIds(res.createdNodeIds)
      if (res.truncatedNodes > 0) {
        message.warning(`已粘贴 ${res.createdNodeIds.length} 个节点（因达到上限略过 ${res.truncatedNodes} 个）`)
      } else {
        message.success(`已粘贴 ${res.createdNodeIds.length} 个节点`)
      }
    },
    [canEditNow, clipboard, controller, message, settings],
  )

  // 工作流模板保存与插入
  const handleSaveSelectionAsWorkflow = useCallback(
    (nodeIds: string[], groupIds: string[] = []) => {
      if (!canEditNow()) return
      if ((workflowsLoader.data?.length ?? 0) >= settings.max_workflows_per_user) {
        message.warning(`个人工作流模板已达上限（${settings.max_workflows_per_user}），请先删除旧模板`)
        return
      }
      const cur = controller.getSnapshot().localCanvas
      const extracted = extractWorkflowGraph(
        cur.nodes,
        cur.edges,
        cur.groups ?? [],
        new Set(nodeIds),
        new Set(groupIds),
      )
      if (!extracted) {
        message.info('请先选中至少一个节点或非空分组')
        return
      }
      const groupTitle =
        groupIds.length === 1 ? (cur.groups ?? []).find((g) => g.id === groupIds[0])?.title : undefined
      setSaveWfDraft({
        graph: extracted.graph,
        convertedRefCount: extracted.convertedRefCount,
        defaultName: groupTitle || `${canvasName} 工作流`,
      })
    },
    [canEditNow, controller, canvasName, message, workflowsLoader.data, settings],
  )

  const handleSaveWorkflowSubmit = useCallback(
    async (values: { name: string; description: string }) => {
      if (!saveWfDraft || !canEditNow() || saveWfBusy) return
      if ((workflowsLoader.data?.length ?? 0) >= settings.max_workflows_per_user) {
        message.warning(`个人工作流模板已达上限（${settings.max_workflows_per_user}），请先删除旧模板`)
        return
      }
      setSaveWfBusy(true)
      try {
        await canvasApi.createWorkflow({
          name: values.name,
          description: values.description,
          graph: saveWfDraft.graph,
        })
        setSaveWfDraft(null)
        workflowsLoader.reload()
        setSidebarOpen(true)
        setSidebarTab('workflows')
        message.success(`已保存工作流模板「${values.name}」，可跨剧随时调用`)
      } catch (err) {
        message.error(errorMessage(err))
      } finally {
        setSaveWfBusy(false)
      }
    },
    [saveWfDraft, canEditNow, saveWfBusy, workflowsLoader, message, settings],
  )

  const handleInsertWorkflow = useCallback(
    (graph: CanvasWorkflowGraph, name: string, anchorPos?: { x: number; y: number }) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      const center = graphHandleRef.current?.getViewportCenter() ?? { x: 140, y: 120 }
      const targetPos = anchorPos ?? { x: Math.round(center.x - 180), y: Math.round(center.y - 120) }
      const res = buildWorkflowInsertOps(graph, targetPos, cur.nodes.length, (cur.groups ?? []).length, undefined, settings)
      if (res.ops.length === 0) {
        message.warning(`画布节点数已达上限（${settings.max_nodes_per_canvas} 个）`)
        return
      }
      controller.enqueue(res.ops, { label: `插入工作流「${name}」` })
      graphHandleRef.current?.selectNodeIds(res.createdNodeIds)
      message.success(`已插入工作流「${name}」（${res.createdNodeIds.length} 节点）`)
    },
    [canEditNow, controller, message, settings],
  )

  const handleDropWorkflow = useCallback(
    (payload: DragWorkflowPayload, pos: { x: number; y: number }) => {
      if (payload.kind === 'preset') {
        const preset = BUILTIN_WORKFLOW_PRESETS.find((p) => p.id === payload.id)
        if (preset) handleInsertWorkflow(preset.graph, preset.name, pos)
        return
      }
      const custom = (workflowsLoader.data ?? []).find((w) => w.id === payload.id)
      if (custom) handleInsertWorkflow(custom.graph, custom.name, pos)
    },
    [workflowsLoader.data, handleInsertWorkflow],
  )

  const handleRenameWorkflow = useCallback(
    async (workflowId: number, name: string, description: string) => {
      try {
        await canvasApi.updateWorkflow(workflowId, { name, description })
        workflowsLoader.reload()
        message.success('已更新工作流模板')
      } catch (err) {
        message.error(errorMessage(err))
        throw err
      }
    },
    [workflowsLoader, message],
  )

  const handleDeleteWorkflow = useCallback(
    async (workflowId: number) => {
      try {
        await canvasApi.deleteWorkflow(workflowId)
        workflowsLoader.reload()
        message.success('已删除工作流模板')
      } catch (err) {
        message.error(errorMessage(err))
      }
    },
    [workflowsLoader, message],
  )

  const ensureSavedBeforeNodeAction = useCallback(async (): Promise<boolean> => {
    const snap = controller.getSnapshot()
    if (snap.conflict) {
      message.warning('请先处理顶部画布冲突后再执行节点操作。')
      return false
    }
    if (snap.pendingOps.length > 0) {
      const ok = await controller.flush()
      if (!ok) {
        message.error('保存画布改动失败，无法执行操作，请重试。')
        return false
      }
    }
    return true
  }, [controller, message])

  const closePrivateReview = useCallback(() => {
    setCommentsOpen(false)
    setCommentPlacementMode(false)
    setSelectedCommentId(null)
    setCommentNodeFilter(null)
    setCommentDraft(null)
    setVideoReviewTarget(null)
    setPreviewTarget(null)
    setAudioSeekRequest(null)
  }, [])
  const commentSession = useCanvasComments({ pid, cid, access, onRevoked: closePrivateReview })
  const review = useMemo<CanvasCommentControls>(() => ({
    ...commentSession.controls,
    onCreate: async (request) => {
      if (request.node_id && !await ensureSavedBeforeNodeAction()) {
        throw new DOMException('请先保存目标节点', 'AbortError')
      }
      await commentSession.controls.onCreate(request)
    },
  }), [commentSession.controls, ensureSavedBeforeNodeAction])
  const mediaVersion = useMemo(() => canvas.nodes.map((node) =>
    `${node.id}:${node.current_result_id ?? ''}:${node.reference?.media_object_id ?? ''}`).join('|'), [canvas.nodes])
  const previousMediaVersion = useRef(mediaVersion)
  const refreshComments = review.onRefresh
  useEffect(() => {
    if (previousMediaVersion.current === mediaVersion) return
    previousMediaVersion.current = mediaVersion
    void refreshComments()
  }, [mediaVersion, refreshComments])

  const handleCollabWelcome = useCallback(
    (serverRevision: number) => {
      if (serverRevision > controller.getSnapshot().serverCanvas.revision) {
        refreshFromServer()
      }
    },
    [controller, refreshFromServer],
  )

  const handleCollabOpsCommitted = useCallback(
    (event: CanvasOpsCommittedEvent) => {
      controller.applyRemoteOps(event, collabClientId)
    },
    [controller, collabClientId],
  )

  const handleCollabCanvasChanged = useCallback(
    (event: CanvasChangedEvent) => {
      if (event.reason === 'deleted') {
        message.warning('该画布已被删除')
        navigate(`/projects/${pid}/features/drama/${sid}`, { replace: true })
        return
      }
      if (event.reason === 'comments') {
        if (review.canComment) void refreshComments()
        return
      }
      if (event.reason === 'task') {
        void refreshFromServerAsync().then((ok) => {
          if (ok) void syncActiveTasks(controller.getSnapshot().serverCanvas.nodes)
        })
        if (event.task?.kind === 'drama.canvas_export') {
          void exportController.loadExports()
        }
        return
      }
      if (event.client_id && event.client_id === collabClientId) return
      if (event.reason === 'canvas_meta' && typeof event.name === 'string') {
        setCanvasName(event.name)
      }
      refreshFromServer()
    },
    [
      message,
      navigate,
      pid,
      sid,
      review.canComment,
      refreshComments,
      refreshFromServerAsync,
      syncActiveTasks,
      controller,
      exportController,
      collabClientId,
      refreshFromServer,
    ],
  )

  const handleCollabRoleDowngraded = useCallback(() => {
    message.info('您的协作权限已变更为只读查看')
  }, [message])

  const collab = useCanvasCollab({
    pid,
    cid,
    access,
    clientId: collabClientId,
    onWelcome: handleCollabWelcome,
    onOpsCommitted: handleCollabOpsCommitted,
    onCanvasChanged: handleCollabCanvasChanged,
    onRoleDowngraded: handleCollabRoleDowngraded,
  })

  const hasOtherPeers = useMemo(() => {
    if (collab.members.length > 1) return true
    return (collab.members[0]?.connection_count ?? 0) > 1
  }, [collab.members])

  useEffect(() => {
    isMultiPeerRef.current = hasOtherPeers
  }, [hasOtherPeers])

  const activeFocusTarget = useMemo<{ nodeId: string | null; field: string | null }>(() => {
    if (!capabilities.canEdit) return { nodeId: null, field: null }
    if (stageFocus) return stageFocus
    if (imageStudioTarget) return { nodeId: imageStudioTarget.nodeId, field: 'image_studio' }
    if (directorRigNodeId) return { nodeId: directorRigNodeId, field: 'director_rig' }
    if (stage3dModalTarget) return { nodeId: stage3dModalTarget.nodeId, field: 'stage3d' }
    if (lightingModalNodeId) return { nodeId: lightingModalNodeId, field: 'lighting' }
    if (characterSheetNodeId) return { nodeId: characterSheetNodeId, field: 'character_sheet' }
    if (videoEraseNodeId) return { nodeId: videoEraseNodeId, field: 'video_erase' }
    if (videoEnhanceNodeId) return { nodeId: videoEnhanceNodeId, field: 'video_enhance' }
    if (videoLipSyncNodeId) return { nodeId: videoLipSyncNodeId, field: 'lip_sync' }
    if (motionBrushNodeId) return { nodeId: motionBrushNodeId, field: 'motion_brush' }
    if (inspectorOpen && selectedNodeId) return { nodeId: selectedNodeId, field: 'inspector' }
    return { nodeId: null, field: null }
  }, [
    capabilities.canEdit,
    stageFocus,
    imageStudioTarget,
    directorRigNodeId,
    stage3dModalTarget,
    lightingModalNodeId,
    characterSheetNodeId,
    videoEraseNodeId,
    videoEnhanceNodeId,
    videoLipSyncNodeId,
    motionBrushNodeId,
    inspectorOpen,
    selectedNodeId,
  ])

  const setFocusedNode = collab.setFocusedNode
  useEffect(() => {
    setFocusedNode(activeFocusTarget.nodeId, activeFocusTarget.field)
  }, [setFocusedNode, activeFocusTarget.nodeId, activeFocusTarget.field])

  const handleStageNodeFocus = useCallback((nodeId: string | null, field: string | null = null) => {
    setStageFocus(nodeId ? { nodeId, field } : null)
  }, [])

  const handleFocusCollabMember = useCallback(
    (member: CanvasCollabMember, cursor: CanvasRemoteCursor | null) => {
      if (member.focus_node_id && canvas.nodes.some((n) => n.id === member.focus_node_id)) {
        graphHandleRef.current?.focusNode(member.focus_node_id)
        return
      }
      if (cursor) {
        graphHandleRef.current?.focusPoint(cursor.x, cursor.y)
      }
    },
    [canvas.nodes],
  )

  const selectedNodeSoftLocks = useMemo(() => {
    if (!selectedNode) return []
    const list = collab.locks[selectedNode.id] ?? []
    return collab.connectionId ? list.filter((item) => item.connection_id !== collab.connectionId) : list
  }, [selectedNode, collab.locks, collab.connectionId])

  const handleOpenComments = useCallback((nodeId?: string) => {
    if (!review.canComment) return
    setCommentPlacementMode(false)
    setCommentNodeFilter(nodeId ?? null)
    setCommentDraft(nodeId ? { target_type: 'node', node_id: nodeId } : null)
    setSelectedCommentId(null)
    setCommentsOpen(true)
  }, [review.canComment])

  const handleOpenVideoReview = useCallback((nodeId: string) => {
    if (!review.canComment) return
    const node = controller.getSnapshot().localCanvas.nodes.find((item) => item.id === nodeId)
    if (!node || node.type !== 'video') return
    const objectId = node.ref_type !== null
      ? node.reference?.media_object_id : node.current_result?.status === 'ready'
        ? node.current_result.media_object_id : null
    if (!objectId) { message.info('这个视频节点尚无可供审片的媒体'); return }
    setVideoReviewTarget({ nodeId, objectId, title: nodeDisplayTitle(node),
      resultId: node.ref_type !== null ? null : node.current_result_id,
      seekNonce: ++reviewSeekNonce.current })
    setCommentPlacementMode(false)
    setCommentsOpen(false)
  }, [review.canComment, controller, message])

  const handleAddAudioComment = useCallback((nodeId: string, timecodeMs: number) => {
    if (!review.canComment) return
    const node = controller.getSnapshot().localCanvas.nodes.find((item) => item.id === nodeId)
    if (!node || node.type !== 'audio') return
    setCommentNodeFilter(nodeId)
    setCommentDraft({ target_type: 'audio', node_id: nodeId, result_id: node.current_result_id,
      timecode_ms: Math.max(0, Math.min(3_600_000, Math.round(timecodeMs))) })
    setSelectedCommentId(null)
    setCommentPlacementMode(false)
    setCommentsOpen(true)
  }, [review.canComment, controller])

  const handleJumpComment = useCallback((comment: CanvasCommentThread) => {
    if (!review.canComment) return
    const current = controller.getSnapshot().localCanvas
    const jump = resolveCommentJumpAction(comment, current)
    setSelectedCommentId(comment.id)
    setCommentPlacementMode(false)
    if (jump.kind === 'canvas_point') {
      graphHandleRef.current?.focusPoint(jump.x, jump.y)
      return
    }
    if (jump.kind === 'missing_node') { message.warning('批注关联的节点已不存在'); return }
    graphHandleRef.current?.focusNode(jump.nodeId)
    const node = current.nodes.find((item) => item.id === jump.nodeId)
    if (jump.kind === 'image_lightbox') {
      setPreviewTarget({ objectId: jump.objectId, title: node ? nodeDisplayTitle(node) : '图片审片',
        nodeId: jump.nodeId, resultId: jump.resultId, commentId: comment.id })
      setCommentsOpen(false)
    } else if (jump.kind === 'video_review') {
      setVideoReviewTarget({ nodeId: jump.nodeId, objectId: jump.objectId,
        title: node ? nodeDisplayTitle(node) : '视频审片', resultId: jump.resultId,
        timecodeMs: jump.timecodeMs, commentId: comment.id, seekNonce: ++reviewSeekNonce.current })
      setCommentsOpen(false)
    } else if (jump.kind === 'audio_focus') {
      setAudioSeekRequest({ nodeId: jump.nodeId, timecodeMs: jump.timecodeMs, nonce: ++reviewSeekNonce.current })
      setCommentsOpen(false)
    } else {
      if (comment.target_type !== 'node') message.info('关联媒体暂不可用，已定位到对应节点')
      setInspectorOpen(true)
    }
  }, [review.canComment, controller, message])

  const handleSelectCommentPin = useCallback((comment: CanvasCommentThread) => {
    setCommentNodeFilter(null)
    setCommentDraft(null)
    setCommentsOpen(true)
    handleJumpComment(comment)
  }, [handleJumpComment])

  const endCommentPlacement = useCallback(() => setCommentPlacementMode(false), [])

  const executeNodeRun = useCallback(
    async (nodeId: string, waitForCompletion = false) => {
      if (!canEditNow() || !canUseAINow()) return 'detached' as const
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return 'failed' as const
      const curCanvas = controller.getSnapshot().localCanvas
      const latestNode = curCanvas.nodes.find((n) => n.id === nodeId)
      if (
        !latestNode ||
        latestNode.type === 'note' ||
        latestNode.type === 'stage3d' ||
        isStage3DRenderedDerived(latestNode) ||
        latestNode.ref_type != null
      ) {
        return 'detached' as const
      }
      const resultCount = latestNode.type === 'image' ? (latestNode.settings.candidate_count ?? 1) : 1
      if (latestNode.result_count + resultCount > settings.max_results_per_node) {
        message.warning(`每个节点最多保留 ${settings.max_results_per_node} 条结果，请先删除旧结果`)
        return 'failed' as const
      }
      const isLipSyncRun =
        latestNode.type === 'video' &&
        (latestNode.settings.video_mode === 'lip_sync' ||
          (Boolean(latestNode.is_stale) && latestNode.current_result?.params?.fingerprint_kind === 'lip_sync'))
      if (isLipSyncRun) {
        const hasAudioEdge = curCanvas.edges.some((e) => {
          if (e.target_id !== nodeId) return false
          return curCanvas.nodes.some((n) => {
            if (n.id !== e.source_id || n.type !== 'audio') return false
            const mode = n.current_result ? resolveAudioResultMode(n.current_result) : resolveAudioNodeMode(n)
            return mode === 'tts'
          })
        })
        if (!waitForCompletion && !hasAudioEdge) {
          setVideoLipSyncNodeId(nodeId)
          return 'detached' as const
        }
        const resolvedLipSync = resolveLipSyncModelConfig(null, canvasModelBinding, aiConfigs)
        if (!resolvedLipSync.ok) {
          message.warning(resolvedLipSync.reason)
          return 'failed' as const
        }
        const cfg = latestNode.settings.lip_sync
        const lipSyncReq: CanvasVideoLipSyncRequest = {
          ...(cfg?.face_box ? { face_box: cfg.face_box } : {}),
          ...(cfg?.start_ms != null ? { start_ms: cfg.start_ms } : {}),
          ...(cfg?.end_ms != null ? { end_ms: cfg.end_ms } : {}),
          ...(cfg?.sync_mode ? { sync_mode: cfg.sync_mode } : {}),
          output_mode: 'new_version',
          ai_config_id: resolvedLipSync.aiConfigId,
          expected_config_instance_key: resolvedLipSync.expectedInstanceKey ?? null,
        }
        let lipSyncError: unknown
        const outcome = await startNodeRun(
          nodeId,
          async () => {
            const baseCanvas = controller.getSnapshot().localCanvas
            try {
              const out = await canvasApi.lipSyncVideo(cid, nodeId, lipSyncReq, canEditNow)
              controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
              return out.task
            } catch (err) {
              lipSyncError = err
              throw err
            }
          },
          waitForCompletion,
          {
            requiresAI: true,
            resolveNodeIds: (task) => {
              const matched = matchTaskToNodeIds(task, controller.getSnapshot().localCanvas.nodes)
              return matched.length > 0 ? matched : [nodeId]
            },
          },
        )
        if (
          outcome !== 'done' &&
          lipSyncError instanceof ApiError &&
          lipSyncError.status === 409 &&
          lipSyncError.body?.code === 'lip_sync_source_missing'
        ) {
          message.warning('原无声源视频已删除，请重新选择源视频或派生新节点。')
          if (!waitForCompletion) setVideoLipSyncNodeId(nodeId)
        }
        return outcome
      }
      const expectedModelType: CanvasModelType = latestNode.type === 'script' ? 'text' : latestNode.type
      const resolved = resolveCanvasTaskModel(
        expectedModelType,
        latestNode.settings.ai_config_id,
        canvasModelBinding,
        aiConfigs,
        latestNode.type === 'audio' ? resolveAudioNodeMode(latestNode) : undefined,
      )
      if (!resolved.ok) {
        message.warning(resolved.reason)
        return 'failed' as const
      }
      return startNodeRun(
        nodeId,
        () =>
          canvasApi.runNode(
            cid,
            nodeId,
            {
              ai_config_id: resolved.aiConfigId,
              expected_config_instance_key: resolved.expectedInstanceKey,
              count: latestNode.type === 'image' ? (latestNode.settings.candidate_count ?? 1) : undefined,
            },
            canEditNow,
          ),
        waitForCompletion,
      )
    },
    [
      canEditNow,
      canUseAINow,
      ensureSavedBeforeNodeAction,
      canvasModelBinding,
      aiConfigs,
      startNodeRun,
      cid,
      controller,
      message,
      settings,
    ],
  )

  const handleRunNode = useCallback(
    async (nodeId: string) => {
      await executeNodeRun(nodeId, false)
    },
    [executeNodeRun],
  )

  const handleCancelNode = useCallback(
    (nodeId: string) => {
      const state = byNodeRef.current[nodeId]
      if (state) void cancelTask(state.task)
    },
    [cancelTask],
  )

  // 整组 / 多选拓扑分层运行
  const runNodesTopologically = useCallback(
    async (runKey: string, targetIds: ReadonlySet<string>, label: string) => {
      if (!canEditNow() || !canUseAINow()) return
      if (groupRunsRef.current[runKey]) {
        message.info(`${label}正在运行中`)
        return
      }
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const cur = controller.getSnapshot().localCanvas
      const levels = computeTopologicalLevels(targetIds, cur.nodes, cur.edges)
      if (levels.length === 0) {
        message.info('没有可运行的普通节点（引用节点无需生成）')
        return
      }

      const runState = { aborted: false, activeNodeIds: new Set<string>() }
      groupRunsRef.current[runKey] = runState
      const failedIds = new Set<string>()
      let succeededCount = 0
      let skippedCount = 0

      // 计算下游可达传播表，用于在某节点失败时仅跳过其依赖下游
      const edges = cur.edges
      const hasFailedAncestor = (nid: string) => {
        const visited = new Set<string>()
        const queue = [nid]
        while (queue.length > 0) {
          const id = queue.shift()!
          for (const e of edges) {
            if (e.target_id !== id) continue
            if (failedIds.has(e.source_id)) return true
            if (!visited.has(e.source_id)) {
              visited.add(e.source_id)
              queue.push(e.source_id)
            }
          }
        }
        return false
      }

      message.info(`开始运行${label}（共 ${levels.length} 层）`)
      try {
        for (let idx = 0; idx < levels.length; idx += 1) {
          if (runState.aborted) break
          setGroupRunProgress((prev) => ({ ...prev, [runKey]: `第 ${idx + 1}/${levels.length} 层` }))
          const wave = levels[idx]
          const runnable: string[] = []
          for (const nid of wave) {
            if (hasFailedAncestor(nid)) {
              failedIds.add(nid)
              skippedCount += 1
            } else {
              runnable.push(nid)
            }
          }
          if (runnable.length === 0) continue
          for (const nid of runnable) runState.activeNodeIds.add(nid)
          const results = await Promise.all(
            runnable.map(async (nid) => {
              const status = await executeNodeRun(nid, true)
              runState.activeNodeIds.delete(nid)
              return { nid, status }
            }),
          )
          for (const item of results) {
            if (item.status === 'done') succeededCount += 1
            else failedIds.add(item.nid)
          }
          await refreshFromServerAsync()
        }
      } finally {
        delete groupRunsRef.current[runKey]
        setGroupRunProgress((prev) => {
          const next = { ...prev }
          delete next[runKey]
          return next
        })
      }

      if (runState.aborted) {
        message.info(`已停止${label}（已完成 ${succeededCount} 个节点）`)
      } else if (failedIds.size > 0) {
        message.warning(
          `${label}结束：成功 ${succeededCount} 个，失败或跳过 ${failedIds.size} 个（含跳过下游 ${skippedCount} 个）`,
        )
      } else {
        message.success(`${label}全部完成（共 ${succeededCount} 个节点）`)
      }
    },
    [canEditNow, canUseAINow, ensureSavedBeforeNodeAction, controller, executeNodeRun, refreshFromServerAsync, message],
  )

  const handleRunGroup = useCallback(
    (groupId: string) => {
      const cur = controller.getSnapshot().localCanvas
      const group = (cur.groups ?? []).find((g) => g.id === groupId)
      const members = new Set(cur.nodes.filter((n) => n.group_id === groupId).map((n) => n.id))
      void runNodesTopologically(groupId, members, `分组「${group?.title ?? '未命名'}」`)
    },
    [controller, runNodesTopologically],
  )

  const handleStopGroupRun = useCallback(
    (groupId: string) => {
      const runState = groupRunsRef.current[groupId]
      if (!runState) return
      runState.aborted = true
      for (const nid of runState.activeNodeIds) {
        const taskState = byNodeRef.current[nid]
        if (taskState) void cancelTask(taskState.task)
      }
      message.info('正在停止整组运行…')
    },
    [cancelTask, message],
  )

  const handleBatchRunSelected = useCallback(() => {
    void runNodesTopologically('__selection__', selectedNodeIds, '所选节点')
  }, [runNodesTopologically, selectedNodeIds])

  const handleRerunStale = useCallback(() => {
    if (staleNodeIds.length === 0) return
    void runNodesTopologically('__stale__', new Set(staleNodeIds), '过期节点')
  }, [runNodesTopologically, staleNodeIds])

  // M6: 向项目智能体实时同步当前画布上下文与选中节点
  const publishedSelectedNodeIds = useMemo(
    () => (selectedNodeIds.size > 0 ? Array.from(selectedNodeIds) : selectedNodeId ? [selectedNodeId] : undefined),
    [selectedNodeIds, selectedNodeId],
  )
  usePublishAgentContext(pid, {
    drama_series_id: sid,
    drama_canvas_id: cid,
    selected_node_ids: publishedSelectedNodeIds,
  })

  // M6+: 监听项目智能体已确认执行的画布提案，归并同批动作并带刷新/代次守卫自动联动时间线、导出与资产刷新
  const handledAgentChangesRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const handleAgentExecuted = (event: Event) => {
      const detail = (event as CustomEvent<DramaCanvasAgentExecutedDetail>).detail
      if (!detail || detail.projectId !== pid || !Array.isArray(detail.changes)) return
      const batch = coalesceCanvasAgentChanges(detail.changes, cid, handledAgentChangesRef.current)
      if (batch.keys.length === 0) return

      const capturedGen = scopeGenRef.current
      if (batch.exportTasks.length > 0 && canEditNowRef.current()) {
        const latestExport = batch.exportTasks[batch.exportTasks.length - 1]
        exportController.attachTask(latestExport.task, latestExport.exportId)
        setTimelineOpen(true)
      }

      void (async () => {
        const refreshed = await refreshFromServerAsync()
        if (!mountedRef.current || scopeGenRef.current !== capturedGen) return
        if (!refreshed) {
          messageRef.current.warning('画布同步刷新失败，请点击刷新按钮重试')
          return
        }
        for (const key of batch.keys) {
          handledAgentChangesRef.current.add(key)
        }
        if (batch.shouldFitView) {
          window.setTimeout(() => {
            if (mountedRef.current && scopeGenRef.current === capturedGen) {
              graphHandleRef.current?.fitView({ silent: true })
            }
          }, 80)
        }
        if (batch.hasTimelineEdit) {
          setTimelineOpen(true)
          messageRef.current.success('已同步智能体编排的画布时间线')
        }
        if (batch.hasStructureEdit) {
          messageRef.current.success('已同步智能体对画布的最新修改')
        }
        if (batch.hasSyncAssets) {
          reloadSources()
          messageRef.current.success('已将画布生成结果同步至短剧资产库与分镜表')
        }
        for (const runCh of batch.runChanges) {
          const rawIds = runCh.result?.node_ids
          const nodeIds = Array.isArray(rawIds)
            ? rawIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
            : []
          if (nodeIds.length > 0) {
            void runNodesTopologically(`agent-run-${runCh.id}`, new Set(nodeIds), '智能体编排的节点')
          }
        }
      })()
    }
    window.addEventListener(DRAMA_CANVAS_AGENT_EVENT, handleAgentExecuted)
    return () => window.removeEventListener(DRAMA_CANVAS_AGENT_EVENT, handleAgentExecuted)
  }, [pid, cid, exportController, refreshFromServerAsync, reloadSources, runNodesTopologically])

  const handleExtractFrame = useCallback(
    async (nodeId: string, position: 'first' | 'last', spawnNextVideo: boolean) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      try {
        const out = await canvasApi.extractFrame(
          cid,
          nodeId,
          { position, spawn_next_video: spawnNextVideo, predict_next_prompt: spawnNextVideo },
          canEditNow,
        )
        controller.acceptServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] })
        const focusId = out.video_node_id ?? out.image_node_id
        setTimeout(() => graphHandleRef.current?.focusNode(focusId), 60)
        message.success(
          spawnNextVideo ? '已抽取尾帧并自动连接下一镜头视频节点' : '已抽取视频帧为图片节点',
        )
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller, message],
  )

  const handleUpdateScriptShots = useCallback(
    async (nodeId: string, shots: ScriptShotItem[]) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      try {
        const updated = await canvasApi.updateScriptShots(cid, nodeId, shots, canEditNow)
        controller.acceptServerCanvas({ ...updated, groups: updated.groups ?? [] })
        message.success(`已保存 ${shots.length} 条分镜修改`)
      } catch (e) {
        message.error(errorMessage(e))
        throw e
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller, message],
  )

  const handleGenerateGrid = useCallback(
    async (nodeId: string, cols: 2 | 3, rows: 2 | 3) => {
      if (!canEditNow() || !canUseAINow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const resolved = resolveCanvasTaskModel('image', undefined, canvasModelBinding, aiConfigs)
      if (!resolved.ok) {
        message.warning(resolved.reason)
        return
      }
      try {
        const out = await canvasApi.generateGrid(
          cid,
          nodeId,
          {
            cols,
            rows,
            ...(resolved.aiConfigId === null ? { ai_config_id: null } : {}),
            expected_config_instance_key: resolved.expectedInstanceKey,
            auto_run: true,
          },
          canEditNow,
        )
        controller.acceptServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] })
        setTimeout(() => graphHandleRef.current?.focusNode(out.grid_node_id), 80)
        message.success(`已创建 ${rows}×${cols} 宫格分镜节点并开始生图`)
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, canUseAINow, ensureSavedBeforeNodeAction, canvasModelBinding, aiConfigs, cid, controller, message],
  )

  const handleSplitGrid = useCallback(
    async (nodeId: string, cols: 2 | 3, rows: 2 | 3) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const baseCanvas = cloneCanvas(controller.getSnapshot().serverCanvas)
      try {
        const out = await canvasApi.splitGrid(cid, nodeId, { cols, rows, spawn_videos: true }, canEditNow)
        controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
        const firstId = out.image_node_ids[0]
        if (firstId) setTimeout(() => graphHandleRef.current?.focusNode(firstId), 80)
        message.success(`已将宫格图切分为 ${out.image_node_ids.length} 组独立镜头流`)
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller, message],
  )

  const handleSplitSheet = useCallback(
    async (nodeId: string, meta: ResolvedSheetMeta) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const baseCanvas = cloneCanvas(controller.getSnapshot().serverCanvas)
      try {
        const out = await canvasApi.splitGrid(
          cid,
          nodeId,
          {
            cols: meta.cols,
            rows: meta.rows,
            result_id: meta.resultId,
            panel_labels: meta.panelLabels,
            auto_trim_border: false,
            trim_margin_ratio: 0,
            spawn_videos: false,
            group_title: meta.sheetType === 'turnaround_3view' ? '角色三视图参考拆分' : '角色多表情参考拆分',
          },
          canEditNow,
        )
        controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
        const firstId = out.image_node_ids[0]
        if (firstId) setTimeout(() => graphHandleRef.current?.focusNode(firstId), 80)
        if (out.warnings && out.warnings.length > 0) {
          message.warning(`已拆分为 ${out.image_node_ids.length} 张参考图；${out.warnings.join('；')}`)
        } else {
          message.success(`已无边框精确拆分为 ${out.image_node_ids.length} 张独立角色参考图`)
        }
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller, message],
  )

  const handleExpandShots = useCallback(
    async (nodeId: string, includeAudio: boolean) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      try {
        const out = await canvasApi.expandShots(cid, nodeId, { include_audio: includeAudio }, canEditNow)
        controller.acceptServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] })
        setTimeout(() => graphHandleRef.current?.fitView(), 80)
        message.success(`已展开分镜流水线（共创建 ${out.created_node_ids.length} 个节点）`)
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller, message],
  )

  const handleTriggerUpload = useCallback(
    (nodeId: string) => {
      if (!canEditNow()) return
      const node = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nodeId)
      if (!node || node.ref_type != null) return
      if (node.result_count >= settings.max_results_per_node) {
        message.warning(`每个节点最多保留 ${settings.max_results_per_node} 条结果，请先删除旧结果`)
        return
      }
      uploadNodeIdRef.current = nodeId
      const input = fileInputRef.current
      if (!input) return
      input.accept = node.type === 'image' ? 'image/*' : node.type === 'audio' ? 'audio/*' : 'video/*'
      input.value = ''
      input.click()
    },
    [canEditNow, controller, message, settings],
  )

  const handleFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    const nodeId = uploadNodeIdRef.current
    uploadNodeIdRef.current = null
    if (!file || !nodeId || !canEditNow()) return
    const ready = await ensureSavedBeforeNodeAction()
    if (!ready) return
    try {
      await canvasApi.uploadMedia(cid, nodeId, file, canEditNow)
      message.success('文件已上传并设为当前展示结果')
      refreshFromServer()
    } catch (e) {
      message.error(errorMessage(e))
    }
  }

  // 本地图片/视频直接拖入画布创建节点并上传
  const handleDropLocalFiles = useCallback(
    async (files: File[], position: { x: number; y: number }) => {
      if (!canEditNow() || files.length === 0) return
      const cur = controller.getSnapshot().localCanvas
      const capacity = Math.max(0, settings.max_nodes_per_canvas - cur.nodes.length)
      if (capacity === 0) {
        message.warning(`画布节点数已达上限（${settings.max_nodes_per_canvas} 个）`)
        return
      }
      const picked = files.slice(0, capacity)
      const created: Array<{ id: string; file: File }> = []
      const ops: CanvasOp[] = []
      picked.forEach((file, idx) => {
        const type: NodeType = file.type.startsWith('video/')
          ? 'video'
          : file.type.startsWith('audio/')
            ? 'audio'
            : 'image'
        const id = createNodeId()
        created.push({ id, file })
        ops.push({
          op: 'add_node',
          id,
          type,
          x: Math.round(position.x + idx * 44),
          y: Math.round(position.y + idx * 36),
          text: '',
          settings: {},
        })
      })
      controller.enqueue(ops, { label: '拖入本地媒体', immediate: true })
      const saved = await controller.flush()
      if (!saved) {
        message.error('保存新节点失败，无法上传本地文件')
        return
      }
      let okCount = 0
      for (const item of created) {
        try {
          await canvasApi.uploadMedia(cid, item.id, item.file, canEditNow)
          okCount += 1
        } catch (err) {
          message.error(`${item.file.name} 上传失败：${errorMessage(err)}`)
        }
      }
      if (okCount > 0) {
        message.success(`已上传 ${okCount} 个本地媒体文件到画布`)
        refreshFromServer()
      }
    },
    [canEditNow, controller, cid, refreshFromServer, message, settings],
  )

  const handleDuplicateNode = useCallback(
    async (nodeId: string) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      try {
        if (controller.getSnapshot().localCanvas.nodes.length >= settings.max_nodes_per_canvas) {
          message.warning(`画布节点数已达上限（${settings.max_nodes_per_canvas} 个）`)
          return
        }
        const updated = await canvasApi.duplicateNode(cid, nodeId, {}, canEditNow)
        controller.acceptServerCanvas({ ...updated, groups: updated.groups ?? [] })
        message.success('已创建节点副本（含独立媒体）')
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller, message, settings],
  )

  const handleDeleteSingleNode = useCallback(
    (nodeId: string) => {
      handleDeleteElements([nodeId], [], [])
    },
    [handleDeleteElements],
  )

  const handleSetCurrentResult = useCallback(
    (nodeId: string, resultId: number | null) => {
      if (!canEditNow()) return
      controller.enqueue(
        { op: 'set_current_result', node_id: nodeId, result_id: resultId },
        { immediate: true, label: '切换展示结果' },
      )
    },
    [canEditNow, controller],
  )

  const handleDeleteResult = useCallback(
    async (_nodeId: string, resultId: number) => {
      if (!canEditNow()) return
      try {
        await canvasApi.deleteResult(resultId)
        refreshFromServer()
      } catch (e) {
        message.error(errorMessage(e))
      }
    },
    [canEditNow, refreshFromServer, message],
  )

  const handleRenameSubmit = async () => {
    if (!canEditNow() || renameBusy) return
    const values = await renameForm.validateFields()
    const nextName = values.name.trim()
    if (!nextName) return
    setRenameBusy(true)
    try {
      const updated = await canvasApi.rename(cid, nextName)
      setCanvasName(updated.name)
      setRenameOpen(false)
    } catch (e) {
      message.error(errorMessage(e))
    } finally {
      setRenameBusy(false)
    }
  }

  // 全套对标 LibTV 的快捷键监听
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableElement(event.target)) return
      if (event.target instanceof Element && event.target.closest('.ant-modal-wrap, .ant-modal-content, .ant-drawer')) return
      if (
        renameOpen ||
        shortcutsOpen ||
        Boolean(saveWfDraft) ||
        Boolean(promoteTarget) ||
        Boolean(previewTarget) ||
        commentsOpen ||
        Boolean(videoReviewTarget) ||
        Boolean(imageStudioTarget) ||
        Boolean(directorRigNodeId) ||
        Boolean(lightingModalNodeId) ||
        Boolean(characterSheetNodeId) ||
        Boolean(videoEraseNodeId && controller.getSnapshot().localCanvas.nodes.some((node) => node.id === videoEraseNodeId)) ||
        Boolean(videoLipSyncNodeId && controller.getSnapshot().localCanvas.nodes.some((node) => node.id === videoLipSyncNodeId)) ||
        Boolean(videoEnhanceNodeId && controller.getSnapshot().localCanvas.nodes.some((node) => node.id === videoEnhanceNodeId)) ||
        Boolean(motionBrushNodeId && controller.getSnapshot().localCanvas.nodes.some((node) => node.id === motionBrushNodeId))
      ) {
        return
      }
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (commentPlacementMode) {
        if (key === 'escape') setCommentPlacementMode(false)
        return
      }

      if (mod && key === 'z') {
        if (!capabilities.canEdit) return
        event.preventDefault()
        if (event.shiftKey) handleRedo()
        else handleUndo()
        return
      }
      if (mod && key === 'y') {
        if (!capabilities.canEdit) return
        event.preventDefault()
        handleRedo()
        return
      }
      if (mod && key === 'c') {
        if (!capabilities.canEdit) return
        if (selectedNodeIds.size > 0) {
          event.preventDefault()
          handleCopySelected()
        }
        return
      }
      if (mod && key === 'v') {
        if (!capabilities.canEdit || !clipboard) return
        event.preventDefault()
        handlePasteAt()
        return
      }
      if (mod && key === 'd') {
        if (!capabilities.canEdit || selectedNodeIds.size === 0) return
        event.preventDefault()
        const cur = controller.getSnapshot().localCanvas
        const clip = buildSubgraphClipboard(cur.nodes, cur.edges, cur.groups ?? [], selectedNodeIds)
        if (clip) {
          const picked = cur.nodes.filter((n) => selectedNodeIds.has(n.id))
          const minX = Math.min(...picked.map((n) => n.x))
          const minY = Math.min(...picked.map((n) => n.y))
          const res = buildPasteClipboardOps(
            clip,
            { x: Math.round(minX + 48), y: Math.round(minY + 48) },
            cur.nodes.length,
            (cur.groups ?? []).length,
            undefined,
            settings,
          )
          if (res.ops.length > 0) {
            controller.enqueue(res.ops, { label: '快速复制节点' })
            graphHandleRef.current?.selectNodeIds(res.createdNodeIds)
          }
        }
        return
      }
      if (mod && key === 'a') {
        event.preventDefault()
        const allIds = controller.getSnapshot().localCanvas.nodes.map((n) => n.id)
        graphHandleRef.current?.selectNodeIds(allIds)
        return
      }
      if (mod && key === 'g') {
        if (!capabilities.canEdit) return
        event.preventDefault()
        if (event.shiftKey) {
          // Ctrl/Cmd+Shift+G 解组选中节点所属分组
          const cur = controller.getSnapshot().localCanvas
          const targetGroups = new Set<string>()
          for (const id of selectedNodeIds) {
            const gid = cur.nodes.find((n) => n.id === id)?.group_id
            if (gid) targetGroups.add(gid)
          }
          if (targetGroups.size > 0) {
            controller.enqueue(
              [...targetGroups].map((id) => ({ op: 'delete_group' as const, id })),
              { label: '解除分组' },
            )
            message.info('已解除分组')
          }
        } else if (selectedNodeIds.size > 0) {
          handleGroupSelected([...selectedNodeIds])
        }
        return
      }
      if (mod) return

      if (key === 'v' && capabilities.canEdit) {
        setSelectionMode(true)
      } else if (key === 'h' && capabilities.canEdit) {
        setSelectionMode(false)
      } else if (key === 'f') {
        graphHandleRef.current?.fitView()
      } else if (key === '0') {
        graphHandleRef.current?.zoomTo(1)
      } else if (key === '+' || key === '=') {
        graphHandleRef.current?.zoomIn()
      } else if (key === '-') {
        graphHandleRef.current?.zoomOut()
      } else if (event.key === '?') {
        setShortcutsOpen(true)
      } else if (key === 'escape') {
        graphHandleRef.current?.clearSelection()
        setInspectorOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    capabilities.canEdit,
    renameOpen,
    shortcutsOpen,
    saveWfDraft,
    promoteTarget,
    previewTarget,
    commentsOpen,
    videoReviewTarget,
    commentPlacementMode,
    imageStudioTarget,
    directorRigNodeId,
    lightingModalNodeId,
    characterSheetNodeId,
    videoEraseNodeId,
    videoLipSyncNodeId,
    videoEnhanceNodeId,
    motionBrushNodeId,
    selectedNodeIds,
    clipboard,
    controller,
    settings,
    handleUndo,
    handleRedo,
    handleCopySelected,
    handlePasteAt,
    handleGroupSelected,
    message,
  ])

  const canConnectFrom = useCallback(
    (fromNodeId: string, candidateNodeId: string, fromHandleType: 'source' | 'target') => {
      const cur = controller.getSnapshot().localCanvas
      const sourceId = fromHandleType === 'source' ? fromNodeId : candidateNodeId
      const targetId = fromHandleType === 'source' ? candidateNodeId : fromNodeId
      return validateConnection(cur.nodes, cur.edges, sourceId, targetId).ok
    },
    [controller],
  )

  const handleSubmitImageEdit = useCallback(
    async (sourceNodeId: string, req: CanvasImageEditRequest): Promise<ImageEditSubmission | void> => {
      if (!canEditNow() || !canUseAINow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const baseCanvas = cloneCanvas(controller.getSnapshot().serverCanvas)
      const curNode = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === sourceNodeId)
      let payload: CanvasImageEditRequest
      if (req.engine === 'tool' && supportsToolEngine(req.mode)) {
        // 专有后处理引擎：按 显式选择 > 画布抠图/超分子槽位 > 默认图像后处理模型 解析；
        // 不读取 / 不写回图片节点 settings.ai_config_id，也不回退图片主槽位
        const resolvedTool = resolveImageToolModel(req.ai_config_id ?? null, req.mode, canvasModelBinding, aiConfigs, {
          ownerFallback: imageToolOwnerFallback,
        })
        if (!resolvedTool.ok) throw new Error(resolvedTool.reason)
        payload = {
          ...req,
          ai_config_id: resolvedTool.aiConfigId,
          expected_config_instance_key: resolvedTool.expectedInstanceKey ?? null,
        }
      } else {
        // 生成模型引擎（现状路径）：节点绑定 > 画布图片槽位 > 默认图片模型
        const hasExplicitModel = Object.prototype.hasOwnProperty.call(req, 'ai_config_id')
        const explicitNodeModel = hasExplicitModel ? (req.ai_config_id ?? null) : (curNode?.settings.ai_config_id ?? null)
        let canvasImageForRequest: number | null = null
        if (explicitNodeModel === null) {
          const resolvedCanvas = resolveCanvasTaskModel('image', null, canvasModelBinding, aiConfigs)
          if (!resolvedCanvas.ok) {
            throw new Error(resolvedCanvas.reason)
          }
          canvasImageForRequest = resolvedCanvas.aiConfigId
        }
        const modelPayload = resolveImageRequestModel(
          req,
          curNode?.settings.ai_config_id,
          aiConfigs,
          canvasImageForRequest,
        )
        payload = {
          ...req,
          ...(modelPayload.hasExplicitModel
            ? { ai_config_id: modelPayload.ai_config_id ?? null }
            : modelPayload.ai_config_id != null
              ? { ai_config_id: modelPayload.ai_config_id }
              : {}),
          expected_config_instance_key: modelPayload.expected_config_instance_key,
        }
      }
      const out = await canvasApi.editImage(cid, sourceNodeId, payload, canEditNow)
      if (out.canvas) {
        controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
      } else {
        refreshFromServer()
      }
      let tracked: Promise<CanvasTaskOutcome>
      if (out.task) {
        tracked = trackSubmittedTask(out.task, out.node_id)
      } else {
        refreshFromServer()
        tracked = Promise.resolve({ status: 'detached', result: null, detail: '' })
      }
      if (out.node_id !== sourceNodeId) {
        setTimeout(() => graphHandleRef.current?.focusNode(out.node_id), 80)
      }
      message.success(req.mode === 'lighting' ? '电影重打光任务已发起，完成后将自动刷新结果' : '图像精修任务已发起，完成后将自动刷新结果')
      // 导演机位台与重打光弹窗忽略该返回值；图像工坊据此等待完成并进入分屏对比
      const completion = tracked.then(async (outcome): Promise<ImageEditCompletion> => {
        const base: ImageEditCompletion = {
          status: outcome.status,
          nodeId: out.node_id,
          resultId: null,
          mediaObjectId: null,
          detail: outcome.detail,
        }
        if (outcome.status !== 'done') return base
        const parsed = extractImageResult(outcome.result)
        if (parsed) {
          return { ...base, nodeId: parsed.nodeId ?? out.node_id, resultId: parsed.resultId, mediaObjectId: parsed.mediaObjectId }
        }
        // 响应时任务已终态（TaskOut 不含 result）或结果未随终态发布：按任务 ID 从节点历史结果中找回本次图片
        try {
          const hit = findTaskImageResult(await canvasApi.listResults(cid, out.node_id), out.task_id)
          return hit ? { ...base, resultId: hit.id, mediaObjectId: hit.media_object_id } : base
        } catch {
          return base
        }
      })
      return { out, completion }
    },
    [
      canEditNow,
      canUseAINow,
      ensureSavedBeforeNodeAction,
      controller,
      canvasModelBinding,
      aiConfigs,
      imageToolOwnerFallback,
      cid,
      refreshFromServer,
      trackSubmittedTask,
      message,
    ],
  )

  const handleSubmitCharacterSheet = useCallback(
    async (sourceNodeId: string, req: CanvasCharacterSheetRequest) => {
      if (!canEditNow() || !canUseAINow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const baseCanvas = cloneCanvas(controller.getSnapshot().serverCanvas)
      const curNode = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === sourceNodeId)
      const hasExplicitModel = Object.prototype.hasOwnProperty.call(req, 'ai_config_id')
      const explicitNodeModel = hasExplicitModel ? (req.ai_config_id ?? null) : (curNode?.settings.ai_config_id ?? null)
      let canvasImageForRequest: number | null = null
      if (explicitNodeModel === null) {
        const resolvedCanvas = resolveCanvasTaskModel('image', null, canvasModelBinding, aiConfigs)
        if (!resolvedCanvas.ok) {
          throw new Error(resolvedCanvas.reason)
        }
        canvasImageForRequest = resolvedCanvas.aiConfigId
      }
      const modelPayload = resolveImageRequestModel(
        req,
        curNode?.settings.ai_config_id,
        aiConfigs,
        canvasImageForRequest,
      )
      const payload: CanvasCharacterSheetRequest = {
        ...req,
        ...(modelPayload.hasExplicitModel
          ? { ai_config_id: modelPayload.ai_config_id ?? null }
          : modelPayload.ai_config_id != null
            ? { ai_config_id: modelPayload.ai_config_id }
            : {}),
        expected_config_instance_key: modelPayload.expected_config_instance_key,
      }
      const out = await canvasApi.generateCharacterSheet(cid, sourceNodeId, payload, canEditNow)
      controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
      void trackSubmittedTask(out.task, out.node_id)
      if (out.node_id !== sourceNodeId) {
        setTimeout(() => graphHandleRef.current?.focusNode(out.node_id), 80)
      }
      message.success(
        req.sheet_type === 'turnaround_3view'
          ? '角色三视图（3×1）任务已发起，出图后可一键拆分为 3 张参考图'
          : '2×2 多表情设定表任务已发起，出图后可一键拆分为 4 张表情参考图',
      )
    },
    [
      canEditNow,
      canUseAINow,
      ensureSavedBeforeNodeAction,
      controller,
      canvasModelBinding,
      aiConfigs,
      cid,
      trackSubmittedTask,
      message,
    ],
  )

  const handleOpenStage3DModal = useCallback(
    (nodeId: string, initialCameraId?: string | null) => {
      const targetNode = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nodeId)
      if (!targetNode || targetNode.type !== 'stage3d') {
        message.warning('关联的 3D 导演台节点已不存在')
        return
      }
      setStage3dModalTarget({ nodeId, initialCameraId: initialCameraId ?? null })
    },
    [controller, message],
  )

  const handleSaveStage3DScene = useCallback(
    async (
      nodeId: string,
      nextStage3d: Stage3DSettings,
      options?: { forceOverwrite?: boolean },
    ): Promise<{ ok: boolean; canvas?: CanvasDetail; conflict?: boolean; error?: string }> => {
      if (!canEditNow()) {
        return { ok: false, error: '当前没有画布编辑权限' }
      }
      try {
        if (options?.forceOverwrite) {
          const latest = await canvasApi.get(cid)
          const normalizedLatest = { ...latest, groups: latest.groups ?? [] }
          const updated = await canvasApi.applyOps(
            cid,
            normalizedLatest.revision,
            [{ op: 'update_node', id: nodeId, settings: { stage3d: nextStage3d } }],
            canEditNow,
          )
          const normalizedUpdated = { ...updated, groups: updated.groups ?? [] }
          controller.reconcileServerCanvas(normalizedUpdated, normalizedLatest)
          return { ok: true, canvas: cloneCanvas(normalizedUpdated) }
        }

        const ready = await ensureSavedBeforeNodeAction()
        if (!ready) {
          const snap = controller.getSnapshot()
          return {
            ok: false,
            conflict: Boolean(snap.conflict),
            error: snap.conflict
              ? '检测到并发版本冲突，请选择拉取最新舞台或覆盖保存'
              : snap.error || '请先等待画布保存完成',
          }
        }
        controller.enqueue([{ op: 'update_node', id: nodeId, settings: { stage3d: nextStage3d } }], {
          label: '更新 3D 导演台舞台',
        })
        const flushed = await controller.flush()
        const snap = controller.getSnapshot()
        if (!flushed) {
          return {
            ok: false,
            conflict: Boolean(snap.conflict),
            error: snap.conflict
              ? '检测到并发版本冲突，请选择拉取最新舞台或覆盖保存'
              : snap.error || '保存 3D 导演台失败',
          }
        }
        return { ok: true, canvas: cloneCanvas(snap.serverCanvas) }
      } catch (err) {
        return { ok: false, error: errorMessage(err) }
      }
    },
    [canEditNow, cid, controller, ensureSavedBeforeNodeAction],
  )

  const handleReconcileStage3DCanvas = useCallback(
    (fresh: CanvasDetail, baseBeforeRequest: CanvasDetail) => {
      controller.reconcileServerCanvas({ ...fresh, groups: fresh.groups ?? [] }, baseBeforeRequest)
    },
    [controller],
  )

  const handleSaveNodeLighting = useCallback(
    (nodeId: string, nextLighting: CanvasLightingSettings | null, nextAiConfigId?: number | null) => {
      if (!canEditNow()) return
      const curNode = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nodeId)
      if (!curNode || curNode.ref_type != null || curNode.type !== 'image') return
      const nextSettings = cloneNodeSettings(curNode.settings)
      if (nextLighting) {
        nextSettings.lighting = nextLighting
      } else {
        delete nextSettings.lighting
      }
      if (nextAiConfigId !== undefined) {
        if (nextAiConfigId === null) {
          delete nextSettings.ai_config_id
        } else {
          nextSettings.ai_config_id = nextAiConfigId
        }
      }
      handleSettingsChange(nodeId, nextSettings)
      message.success(
        nextLighting
          ? nextAiConfigId !== undefined
            ? '电影布光参数与所选图片模型已保存到节点'
            : '电影布光参数已保存到节点，生图时将自动注入'
          : '已清除节点电影布光参数',
      )
    },
    [canEditNow, controller, handleSettingsChange, message],
  )

  const handleOpenVideoErase = useCallback((nodeId: string) => {
    if (!canEditNow() || getRunningNodeIdSet().has(nodeId)) return
    const node = controller.getSnapshot().localCanvas.nodes.find((candidate) => candidate.id === nodeId)
    const media = node?.ref_type != null ? node.reference?.media_object_id : node?.current_result?.media_object_id
    if (node?.type !== 'video' || !media) return
    setVideoEraseNodeId(nodeId)
  }, [canEditNow, controller, getRunningNodeIdSet])

  const handleOpenVideoEnhance = useCallback((nodeId: string) => {
    if (!canEditNow() || getRunningNodeIdSet().has(nodeId)) return
    const node = controller.getSnapshot().localCanvas.nodes.find((candidate) => candidate.id === nodeId)
    const media = node?.ref_type != null ? node.reference?.media_object_id : node?.current_result?.media_object_id
    if (node?.type !== 'video' || !media) return
    setVideoEnhanceNodeId(nodeId)
  }, [canEditNow, controller, getRunningNodeIdSet])

  const handleSubmitVideoEnhance = useCallback(
    async (nodeId: string, request: CanvasVideoEnhanceRequest) => {
      const requiresAI = request.engine === 'video_tool'
      const current = () => canEditNow() && (!requiresAI || canUseAINow())
      if (!current()) throw new Error('权限已变化，无法发起视频画质增强。')
      if (!(await ensureSavedBeforeNodeAction())) {
        throw new Error('请先保存画布并处理版本冲突，再发起视频画质增强。')
      }
      if (getRunningNodeIdSet().has(nodeId)) {
        throw new Error('该节点正在处理其他任务，请等待完成或先取消。')
      }
      let submissionError: unknown
      let targetNodeId: string | null = null
      const outcome = await startNodeRun(
        nodeId,
        async () => {
          const baseCanvas = controller.getSnapshot().localCanvas
          try {
            const out = await canvasApi.enhanceVideo(cid, nodeId, request, current)
            targetNodeId = out.node.id
            controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
            return out.task
          } catch (err) {
            submissionError = err
            throw err
          }
        },
        false,
        {
          requiresAI,
          resolveNodeIds: (task) => {
            const matched = matchTaskToNodeIds(task, controller.getSnapshot().localCanvas.nodes)
            const ids = [...matched]
            if (targetNodeId && !ids.includes(targetNodeId)) ids.unshift(targetNodeId)
            if (!ids.includes(nodeId)) ids.push(nodeId)
            return ids
          },
        },
      )
      if (outcome !== 'done') {
        throw submissionError ?? new Error('视频画质增强任务未能发起，请检查权限或稍后重试。')
      }
      if (!current()) return
      if (targetNodeId && targetNodeId !== nodeId) {
        const focusId = targetNodeId
        setSelectedNodeId(focusId)
        setSelectedNodeIds(new Set([focusId]))
        requestAnimationFrame(() => graphHandleRef.current?.focusNode(focusId))
      }
      message.success('视频画质增强任务已发起，完成后会自动刷新；可通过节点上的取消按钮停止。')
    },
    [
      canEditNow,
      canUseAINow,
      ensureSavedBeforeNodeAction,
      getRunningNodeIdSet,
      startNodeRun,
      cid,
      controller,
      message,
    ],
  )

  const handleSubmitVideoErase = useCallback(async (nodeId: string, request: CanvasVideoEraseRequest) => {
    const requiresAI = request.mode === 'external_api'
    const current = () => canEditNow() && (!requiresAI || canUseAINow())
    if (!current()) throw new Error('权限已变化，无法发起视频擦除。')
    if (!await ensureSavedBeforeNodeAction()) throw new Error('请先保存画布并处理版本冲突，再发起视频擦除。')
    if (getRunningNodeIdSet().has(nodeId)) throw new Error('该节点正在处理其他任务，请等待完成或先取消。')
    let submissionError: unknown
    let submittedTaskId: number | null = null
    const outcome = await startNodeRun(nodeId, async () => {
      try {
        const task = await canvasApi.eraseVideo(cid, nodeId, request, current)
        submittedTaskId = task.id
        return task
      } catch (err) {
        submissionError = err
        throw err
      }
    }, false, { requiresAI })
    if (outcome !== 'done') throw submissionError ?? new Error('擦除任务未能发起，请检查权限或稍后重试。')
    await refreshFromServerAsync()
    if (!current()) return
    const target = controller.getSnapshot().localCanvas.nodes.find((node) =>
      node.latest_result?.task_id === submittedTaskId || node.current_result?.task_id === submittedTaskId)
    if (target && target.id !== nodeId) {
      setSelectedNodeId(target.id)
      setSelectedNodeIds(new Set([target.id]))
      requestAnimationFrame(() => graphHandleRef.current?.focusNode(target.id))
    }
    message.success('擦除任务已发起，完成后会自动刷新；可通过节点上的取消按钮停止。')
  }, [canEditNow, canUseAINow, ensureSavedBeforeNodeAction, getRunningNodeIdSet, startNodeRun, cid,
    refreshFromServerAsync, controller, message])

  const handleOpenVideoLipSync = useCallback(
    (nodeId: string) => {
      if (!canEditNow() || !canUseAINow() || getRunningNodeIdSet().has(nodeId)) return
      const cur = controller.getSnapshot().localCanvas
      const node = cur.nodes.find((candidate) => candidate.id === nodeId)
      if (!node || node.type !== 'video') return
      const media = node.ref_type != null ? node.reference?.media_object_id : node.current_result?.media_object_id
      const hasUpstreamVideo =
        node.ref_type == null &&
        cur.edges.some((e) => {
          if (e.target_id !== nodeId || (e.role ?? 'default') !== 'default') return false
          const src = cur.nodes.find((n) => n.id === e.source_id)
          return Boolean(src && src.type === 'video' && (src.ref_type == null || src.ref_type === 'shot'))
        })
      if (!media && node.settings.video_mode !== 'lip_sync' && !hasUpstreamVideo) return
      setVideoLipSyncNodeId(nodeId)
    },
    [canEditNow, canUseAINow, controller, getRunningNodeIdSet],
  )

  const handleSubmitVideoLipSync = useCallback(
    async (nodeId: string, request: CanvasVideoLipSyncRequest) => {
      const current = () => canEditNow() && canUseAINow()
      if (!current()) throw new Error('权限已变化，无法发起对口型任务。')
      if (!(await ensureSavedBeforeNodeAction())) {
        throw new Error('请先保存画布并处理版本冲突，再发起对口型任务。')
      }
      if (getRunningNodeIdSet().has(nodeId)) {
        throw new Error('该节点正在处理其他任务，请等待完成或先取消。')
      }
      let submissionError: unknown
      let targetNodeId: string | null = null
      const outcome = await startNodeRun(
        nodeId,
        async () => {
          const baseCanvas = controller.getSnapshot().localCanvas
          try {
            const out = await canvasApi.lipSyncVideo(cid, nodeId, request, current)
            targetNodeId = out.node.id
            controller.reconcileServerCanvas({ ...out.canvas, groups: out.canvas.groups ?? [] }, baseCanvas)
            return out.task
          } catch (err) {
            submissionError = err
            throw err
          }
        },
        false,
        {
          requiresAI: true,
          resolveNodeIds: (task) => {
            const matched = matchTaskToNodeIds(task, controller.getSnapshot().localCanvas.nodes)
            const ids = [...matched]
            if (targetNodeId && !ids.includes(targetNodeId)) ids.unshift(targetNodeId)
            if (!ids.includes(nodeId)) ids.push(nodeId)
            return ids
          },
        },
      )
      if (outcome !== 'done') {
        throw submissionError ?? new Error('对口型任务未能发起，请检查权限或稍后重试。')
      }
      if (!current()) return
      if (targetNodeId && targetNodeId !== nodeId) {
        const focusId = targetNodeId
        setSelectedNodeId(focusId)
        setSelectedNodeIds(new Set([focusId]))
        requestAnimationFrame(() => graphHandleRef.current?.focusNode(focusId))
      }
      message.success('对口型任务已发起，完成后会自动刷新；可通过节点上的取消按钮停止。')
    },
    [
      canEditNow,
      canUseAINow,
      ensureSavedBeforeNodeAction,
      getRunningNodeIdSet,
      startNodeRun,
      cid,
      controller,
      message,
    ],
  )

  const handleAddAudioToTimeline = useCallback(
    (nodeId: string) => {
      if (!canEditNow()) return
      const curCanvas = controller.getSnapshot().localCanvas
      const node = curCanvas.nodes.find((n) => n.id === nodeId)
      if (!node || node.type !== 'audio' || !resolveAudioNodeMedia(node)) {
        message.warning('该音频节点尚未生成可用音频，请先生成或上传音频')
        return
      }
      const curTimeline = cloneTimeline(curCanvas.timeline)
      const trackId = `aud-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      const nextTrack = buildAudioTimelineTrack(node, trackId)
      const nextTrackType = nextTrack.track_type ?? 'voiceover'
      setTimelineOpen(true)
      const existing = curTimeline.audio_tracks.find(
        (t) => t.node_id === nodeId && (t.track_type ?? 'voiceover') === nextTrackType,
      )
      if (existing) {
        flashHighlightedAudioTrack(existing.id)
        message.info('该音频已在时间线中，如需再次叠加可在时间线音频轨点击「+ 添加」')
        return
      }
      if (curTimeline.audio_tracks.length >= MAX_TIMELINE_AUDIO_TRACKS) {
        message.warning(`时间线最多支持 ${MAX_TIMELINE_AUDIO_TRACKS} 条音频轨，请先移除不需要的音轨`)
        return
      }
      controller.enqueue(
        [
          {
            op: 'set_timeline',
            timeline: {
              ...curTimeline,
              audio_tracks: [...curTimeline.audio_tracks, nextTrack],
            },
          },
        ],
        { label: '添加音频到时间线' },
      )
      flashHighlightedAudioTrack(nextTrack.id)
      const mode = node.current_result ? resolveAudioResultMode(node.current_result) : resolveAudioNodeMode(node)
      message.success(`已作为「${AUDIO_MODE_LABELS[mode]}」加入底部时间线`)
    },
    [canEditNow, controller, flashHighlightedAudioTrack, message],
  )

  const nodeActions = useMemo<CanvasNodeActions>(
    () => ({
      capabilities,
      canComment: review.canComment,
      audioSeekRequest: review.canComment ? audioSeekRequest : null,
      onOpenVideoReview: handleOpenVideoReview,
      onOpenComments: handleOpenComments,
      onAddAudioComment: handleAddAudioComment,
      sources: sourcesLoader.data ?? null,
      onTextChange: handleTextChange,
      onSettingsChange: handleSettingsChange,
      onSetCurrentResult: handleSetCurrentResult,
      onExtractFrame: (nid, pos, spawn) => void handleExtractFrame(nid, pos, spawn),
      onUpdateScriptShots: handleUpdateScriptShots,
      onGenerateGrid: (nid, cols, rows) => void handleGenerateGrid(nid, cols, rows),
      onSplitGrid: (nid, cols, rows) => void handleSplitGrid(nid, cols, rows),
      onSplitSheet: (nid, meta) => void handleSplitSheet(nid, meta),
      onExpandShots: (nid, includeAudio) => void handleExpandShots(nid, includeAudio),
      onOpenEpisodeWriteback: (nid) => setPromoteTarget({ nodeId: nid, resultId: null, mode: 'episode_shots' }),
      onOpenImageStudio: (nid, mediaObjectId) => setImageStudioTarget({ nodeId: nid, mediaObjectId }),
      onOpenDirectorRig: (nid) => setDirectorRigNodeId(nid),
      onOpenStage3DModal: handleOpenStage3DModal,
      onOpenLightingModal: (nid) => setLightingModalNodeId(nid),
      onOpenCharacterSheet: (nid) => setCharacterSheetNodeId(nid),
      onOpenVideoErase: handleOpenVideoErase,
      onOpenVideoEnhance: handleOpenVideoEnhance,
      onOpenVideoLipSync: handleOpenVideoLipSync,
      onOpenMotionBrush: (nid) => setMotionBrushNodeId(nid),
      onAddAudioToTimeline: handleAddAudioToTimeline,
      onRunNode: (nid) => void handleRunNode(nid),
      onCancelNode: handleCancelNode,
      onOpenInspector: handleOpenInspector,
      onOpenPromote: (nid) => {
        const cur = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nid)
        setPromoteTarget({ nodeId: nid, resultId: cur?.current_result_id ?? null, mode: 'media' })
      },
      onTriggerUpload: handleTriggerUpload,
      onDuplicateNode: (nid) => void handleDuplicateNode(nid),
      onDeleteNode: handleDeleteSingleNode,
      onPreviewImage: (objectId, title, nodeId, resultId) => setPreviewTarget({ objectId, title, nodeId, resultId }),
      onResizeNode: handleResizeNode,
      onQuickAddFromPort: (nodeId, handleType, clientX, clientY) => {
        graphHandleRef.current?.openPortQuickCreate(nodeId, handleType, clientX, clientY)
      },
      canConnectFrom,
      onUpdateGroup: handleUpdateGroup,
      onRunGroup: handleRunGroup,
      onStopGroupRun: handleStopGroupRun,
      onSaveGroupAsWorkflow: (gid) => handleSaveSelectionAsWorkflow([], [gid]),
      onUngroup: handleUngroup,
      onDeleteGroupWithMembers: handleDeleteGroupWithMembers,
    }),
    [
      capabilities,
      review.canComment,
      audioSeekRequest,
      handleOpenVideoReview,
      handleOpenComments,
      handleAddAudioComment,
      sourcesLoader.data,
      controller,
      handleTextChange,
      handleSettingsChange,
      handleSetCurrentResult,
      handleExtractFrame,
      handleUpdateScriptShots,
      handleGenerateGrid,
      handleSplitGrid,
      handleSplitSheet,
      handleExpandShots,
      handleOpenStage3DModal,
      handleOpenVideoErase,
      handleOpenVideoEnhance,
      handleOpenVideoLipSync,
      handleAddAudioToTimeline,
      handleRunNode,
      handleCancelNode,
      handleOpenInspector,
      handleTriggerUpload,
      handleDuplicateNode,
      handleDeleteSingleNode,
      handleResizeNode,
      canConnectFrom,
      handleUpdateGroup,
      handleRunGroup,
      handleStopGroupRun,
      handleSaveSelectionAsWorkflow,
      handleUngroup,
      handleDeleteGroupWithMembers,
    ],
  )

  const saveMeta = SAVE_STATUS_META[snapshot.saveStatus]
  const promoteNode = promoteTarget ? canvas.nodes.find((n) => n.id === promoteTarget.nodeId) ?? null : null
  const imageStudioNode = imageStudioTarget
    ? canvas.nodes.find((n) => n.id === imageStudioTarget.nodeId) ?? null
    : null
  const directorRigNode = directorRigNodeId
    ? canvas.nodes.find((n) => n.id === directorRigNodeId) ?? null
    : null
  const stage3dModalNode = stage3dModalTarget
    ? canvas.nodes.find((n) => n.id === stage3dModalTarget.nodeId) ?? null
    : null
  const lightingModalNode = lightingModalNodeId
    ? canvas.nodes.find((n) => n.id === lightingModalNodeId) ?? null
    : null
  const characterSheetNode = characterSheetNodeId
    ? canvas.nodes.find((n) => n.id === characterSheetNodeId) ?? null
    : null
  const imageConfigs = useMemo(() => aiConfigs.filter((cfg) => cfg.model_type === 'image'), [aiConfigs])
  const imageToolConfigs = useMemo(() => aiConfigs.filter((cfg) => cfg.model_type === 'image_tool'), [aiConfigs])
  const confirmedCanvasRemoveBgId = useMemo(
    () => (canvasModels.values ? (confirmCanvasModel(canvasModels.values, 'image_remove_bg', aiConfigs) ?? null) : null),
    [canvasModels.values, aiConfigs],
  )
  const confirmedCanvasUpscaleId = useMemo(
    () => (canvasModels.values ? (confirmCanvasModel(canvasModels.values, 'image_upscale', aiConfigs) ?? null) : null),
    [canvasModels.values, aiConfigs],
  )
  const confirmedCanvasImageId = useMemo(
    () => resolveConfirmedCanvasModelId(canvasModels.values, 'image', aiConfigs),
    [canvasModels.values, aiConfigs],
  )
  const confirmedCanvasVideoId = useMemo(
    () => resolveConfirmedCanvasModelId(canvasModels.values, 'video', aiConfigs),
    [canvasModels.values, aiConfigs],
  )
  const selectedNodeCanvasModelId = useMemo(() => {
    if (!selectedNode || selectedNode.type === 'note' || selectedNode.type === 'stage3d' || selectedNode.ref_type != null) {
      return null
    }
    const modelType: CanvasModelType = selectedNode.type === 'script' ? 'text' : selectedNode.type
    return resolveConfirmedCanvasModelId(
      canvasModels.values,
      modelType,
      aiConfigs,
      selectedNode.type === 'audio' ? resolveAudioNodeMode(selectedNode) : undefined,
    )
  }, [selectedNode, canvasModels.values, aiConfigs])
  const videoEraseNode = videoEraseNodeId ? canvas.nodes.find((node) => node.id === videoEraseNodeId) ?? null : null
  const videoEnhanceNode = videoEnhanceNodeId ? canvas.nodes.find((node) => node.id === videoEnhanceNodeId) ?? null : null
  const videoLipSyncNode = videoLipSyncNodeId ? canvas.nodes.find((node) => node.id === videoLipSyncNodeId) ?? null : null
  const motionBrushNode = motionBrushNodeId ? canvas.nodes.find((node) => node.id === motionBrushNodeId) ?? null : null
  const motionBrushFirstFrameId = motionBrushNode
    ? resolveVideoFirstFrameObjectId(motionBrushNode.id, canvas.nodes, canvas.edges)
    : null
  const conflict = snapshot.conflict
  const showInspector = inspectorOpen && Boolean(selectedNode)

  return (
    <div className="drama-canvas-page">
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => void handleFilePicked(e)}
      />

      {/* 顶部工具栏 */}
      <div className="drama-canvas-toolbar">
        <div className="drama-canvas-toolbar-group">
          <Link to={`/projects/${pid}/features/drama/${sid}`}>
            <Button size="small" icon={<ArrowLeftOutlined />}>
              返回短剧
            </Button>
          </Link>
          <span className="drama-canvas-title" title={canvasName}>
            {canvasName}
          </span>
          {capabilities.canEdit && (
            <Tooltip title="重命名画布">
              <Button
                size="small"
                type="text"
                icon={<EditOutlined />}
                aria-label="重命名画布"
                onClick={() => {
                  renameForm.setFieldsValue({ name: canvasName })
                  setRenameOpen(true)
                }}
              />
            </Tooltip>
          )}
          <Tag color={capabilities.canEdit ? saveMeta.color : 'default'}>
            {capabilities.canEdit ? saveMeta.label : '只读查看'}
          </Tag>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {canvas.nodes.length}/{settings.max_nodes_per_canvas} 节点
            {(canvas.groups ?? []).length > 0 ? ` · ${(canvas.groups ?? []).length} 分组` : ''}
          </Typography.Text>
          <CanvasCollabBar
            enabled={collab.enabled}
            status={collab.status}
            members={collab.members}
            cursors={collab.cursors}
            currentUserId={currentUserId}
            nodes={canvas.nodes}
            onFocusMember={handleFocusCollabMember}
          />
        </div>

        {showCanvasModels && (
          <CanvasModelBar
            settings={canvasModels}
            aiConfigs={aiConfigs}
            onRefresh={handleRefreshCanvasModels}
          />
        )}

        <div className="drama-canvas-toolbar-group">
          {capabilities.canEdit && (
            <>
              <Button size="small" icon={<FileTextOutlined />} onClick={() => addNodeAt('text')}>
                + 文本
              </Button>
              <Button size="small" icon={<SnippetsOutlined />} onClick={() => addNodeAt('note')}>
                + 便签
              </Button>
              <Button size="small" icon={<OrderedListOutlined />} onClick={() => addNodeAt('script')}>
                + 剧本分镜
              </Button>
              <Button size="small" icon={<PictureOutlined />} onClick={() => addNodeAt('image')}>
                + 图片
              </Button>
              <Button size="small" icon={<CodeSandboxOutlined />} onClick={() => addNodeAt('stage3d')}>
                + 3D 导演台
              </Button>
              <Button size="small" icon={<SoundOutlined />} onClick={() => addNodeAt('audio')}>
                + 音频
              </Button>
              <Button size="small" icon={<VideoCameraOutlined />} onClick={() => addNodeAt('video')}>
                + 视频
              </Button>
              <Tooltip title={snapshot.undoLabel ? `撤销：${snapshot.undoLabel}（Ctrl/Cmd+Z）` : '撤销（Ctrl/Cmd+Z）'}>
                <Button
                  size="small"
                  icon={<UndoOutlined />}
                  disabled={!snapshot.canUndo}
                  onClick={handleUndo}
                >
                  撤销
                </Button>
              </Tooltip>
              <Tooltip title={snapshot.redoLabel ? `重做：${snapshot.redoLabel}（Ctrl/Cmd+Shift+Z）` : '重做（Ctrl/Cmd+Shift+Z）'}>
                <Button
                  size="small"
                  icon={<RedoOutlined />}
                  disabled={!snapshot.canRedo}
                  aria-label="重做"
                  onClick={handleRedo}
                />
              </Tooltip>
              <Tooltip title="按上下游连线从左到右自动整理画布">
                <Button
                  size="small"
                  icon={<PartitionOutlined />}
                  disabled={canvas.nodes.length === 0}
                  onClick={handleAutoLayout}
                >
                  自动排版
                </Button>
              </Tooltip>
              {staleNodeIds.length > 0 && capabilities.canGenerate && (
                <Tooltip title="按上下游拓扑顺序一键重跑所有已过期节点">
                  <Button
                    size="small"
                    className="drama-canvas-stale-rerun-btn"
                    icon={<SyncOutlined spin={Boolean(groupRunProgress.__stale__)} />}
                    onClick={handleRerunStale}
                  >
                    重跑过期 ({staleNodeIds.length})
                  </Button>
                </Tooltip>
              )}
              {(snapshot.saveStatus === 'dirty' || snapshot.saveStatus === 'error') && (
                <Button
                  size="small"
                  type="primary"
                  icon={<SaveOutlined />}
                  onClick={() => void controller.flush()}
                >
                  立即保存
                </Button>
              )}
            </>
          )}
          {review.canComment && (
            <>
              <Button size="small" icon={<PushpinOutlined />} type={commentPlacementMode ? 'primary' : 'default'}
                aria-pressed={commentPlacementMode}
                onClick={() => {
                  setCommentsOpen(false)
                  setCommentPlacementMode((current) => !current)
                }}>
                {commentPlacementMode ? '取消画布打点' : '画布打点'}
              </Button>
              <Badge count={commentSession.unresolvedCount} size="small" showZero>
                <Button size="small" icon={<CommentOutlined />} onClick={() => handleOpenComments()}>
                  审片批注
                </Button>
              </Badge>
            </>
          )}
          <Badge
            dot={
              Boolean(
                exportState.activeTask &&
                  (exportState.activeTask.status === 'queued' || exportState.activeTask.status === 'running'),
              ) || Boolean(exportState.latestReadyExport)
            }
            status={
              exportState.activeTask &&
              (exportState.activeTask.status === 'queued' || exportState.activeTask.status === 'running')
                ? 'processing'
                : 'success'
            }
          >
            <Button
              size="small"
              type={timelineOpen ? 'primary' : 'default'}
              ghost={timelineOpen}
              icon={<ScissorOutlined />}
              onClick={() => setTimelineOpen((open) => !open)}
            >
              {exportState.activeTask &&
              (exportState.activeTask.status === 'queued' || exportState.activeTask.status === 'running')
                ? `导出中 ${exportState.activeTask.progress ?? 20}%`
                : `时间线成片${(canvas.timeline?.clips?.length ?? 0) > 0 ? ` (${canvas.timeline?.clips?.length})` : ''}`}
            </Button>
          </Badge>
          {access.canViewAgent && (
            <Tooltip title="打开右侧项目智能体，以导演对话编排或运行当前画布">
              <Button size="small" icon={<RobotOutlined />} onClick={requestOpenProjectAgent}>
                AI 导演
              </Button>
            </Tooltip>
          )}
          <Button
            size="small"
            type={sidebarOpen ? 'primary' : 'default'}
            ghost={sidebarOpen}
            icon={<AppstoreOutlined />}
            onClick={() => setSidebarOpen((open) => !open)}
          >
            素材与模板
          </Button>
        </div>
      </div>

      {/* 仅保留持久关键横幅：版本冲突 / 保存错误 / 未映射后台任务，普通反馈改用轻提示不抖动画布 */}
      {(conflict || snapshot.error || snapshot.notice || tasks.taskError || tasks.unmappedTasks.length > 0) && (
        <div className="drama-canvas-banners">
          {conflict && (
            <Alert
              type="warning"
              showIcon
              message="检测到画布版本冲突，您的本地未提交修改已完整保留"
              description={
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  {conflict.replay.conflicts.length > 0 && (
                    <div>
                      <Typography.Text strong>内容冲突项：</Typography.Text>
                      <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                        {conflict.replay.conflicts.map((issue, idx) => (
                          <li key={`c-${idx}`}>
                            {opSummary(issue.op, nodeMap)}（{issue.reason}）
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {conflict.replay.droppedOps.length > 0 && (
                    <div>
                      <Typography.Text strong>在最新画布上无法自动重放的操作：</Typography.Text>
                      <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                        {conflict.replay.droppedOps.map((issue, idx) => (
                          <li key={`d-${idx}`}>
                            {opSummary(issue.op, nodeMap)}（{issue.reason}）
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <Space wrap>
                    {conflict.replay.validOps.length > 0 && (
                      <Button
                        size="small"
                        type="primary"
                        onClick={() => void controller.resolveReplayValid()}
                      >
                        重放可合并改动（{conflict.replay.validOps.length} 项）
                      </Button>
                    )}
                    <Button size="small" onClick={() => controller.resolveReloadServer()}>
                      重新载入服务端版本
                    </Button>
                    <Button size="small" danger onClick={() => void controller.resolveOverwriteWithLocal()}>
                      保留我的版本并覆盖
                    </Button>
                  </Space>
                </Space>
              }
            />
          )}
          {snapshot.error && !conflict && (
            <Alert
              type="error"
              showIcon
              message={snapshot.error}
              action={
                <Button size="small" onClick={() => void controller.flush()}>
                  重试保存
                </Button>
              }
            />
          )}
          {snapshot.notice && (
            <Alert
              type="info"
              showIcon
              closable
              message={snapshot.notice}
              onClose={() => controller.clearNotice()}
            />
          )}
          {tasks.taskError && (
            <Alert type="error" showIcon closable message={tasks.taskError} onClose={tasks.clearError} />
          )}
          {tasks.unmappedTasks.map((item) => (
            <Alert
              key={item.key}
              type="info"
              showIcon
              message={`${item.task.title || '画布任务'}：${item.reconnecting ? '正在重新连接…' : item.task.stage || '排队中'}`}
              action={
                capabilities.canEdit && (
                  <Button size="small" danger onClick={() => void tasks.cancelTask(item.task)}>
                    取消
                  </Button>
                )
              }
            />
          ))}
        </div>
      )}

      {/* 主工作区：左侧素材/模板侧栏 + 中央 React Flow + 按需展开的右侧节点详情 */}
      <div className="drama-canvas-workspace">
        {!isCompact && sidebarOpen && (
          <aside className="drama-canvas-sidebar">
            <CanvasSourcesPanel
              activeTab={sidebarTab}
              onTabChange={setSidebarTab}
              sources={sourcesLoader.data ?? null}
              loading={sourcesLoader.loading}
              error={sourcesLoader.error ?? ''}
              workflows={workflowsLoader.data ?? []}
              workflowsLoading={workflowsLoader.loading}
              workflowsError={workflowsLoader.error ?? ''}
              canEdit={capabilities.canEdit}
              onReload={sourcesLoader.reload}
              onReloadWorkflows={workflowsLoader.reload}
              onAddRef={(payload) => addNodeAt(payload.type, undefined, { ref_type: payload.ref_type, ref_id: payload.ref_id })}
              onInsertWorkflow={(graph, name) => handleInsertWorkflow(graph, name)}
              onRenameWorkflow={handleRenameWorkflow}
              onDeleteWorkflow={handleDeleteWorkflow}
            />
          </aside>
        )}

        <CanvasGraph
          review={review.canComment ? review : undefined}
          commentPlacementMode={commentPlacementMode}
          onCommentPlacementEnd={endCommentPlacement}
          onSelectComment={handleSelectCommentPin}
          focusedCommentId={selectedCommentId}
          collabCursors={collab.cursors}
          collabLocks={collab.locks}
          collabDragPreviews={collab.dragPreviews}
          localConnectionId={collab.connectionId}
          onCursorMove={collab.enabled ? collab.sendCursor : undefined}
          onDragPreview={collab.enabled ? collab.sendDragPreview : undefined}
          onStageNodeFocus={collab.enabled ? handleStageNodeFocus : undefined}
          shortcutsBlocked={commentsOpen || Boolean(videoReviewTarget) || Boolean(previewTarget)
            || renameOpen || shortcutsOpen || Boolean(imageStudioTarget) || Boolean(directorRigNodeId)
            || Boolean(stage3dModalTarget) || Boolean(lightingModalNodeId) || Boolean(characterSheetNodeId)
            || Boolean(videoEraseNodeId) || Boolean(videoEnhanceNode) || Boolean(videoLipSyncNode) || Boolean(motionBrushNode) || Boolean(promoteTarget) || Boolean(saveWfDraft)}
          canvas={canvas}
          selectedNodeId={selectedNodeId}
          selectedNodeIds={selectedNodeIds}
          tasksByNode={byNode}
          submittingNodes={tasks.submittingNodes}
          groupRunProgress={groupRunProgress}
          actions={nodeActions}
          selectionMode={selectionMode}
          hasClipboard={Boolean(clipboard)}
          canUndo={snapshot.canUndo}
          canRedo={snapshot.canRedo}
          graphHandleRef={graphHandleRef}
          onSelectionChange={handleSelectionChange}
          onToggleSelectionMode={setSelectionMode}
          onCommitPositions={handleCommitPositions}
          onConnectEdge={handleConnectEdge}
          onReconnectEdge={handleReconnectEdge}
          onInvalidConnect={(reason) => message.warning(reason)}
          onDeleteElements={handleDeleteElements}
          onDeleteEdge={handleDeleteEdge}
          onChangeEdgeRole={handleChangeEdgeRole}
          onDisconnectNodeEdges={handleDisconnectNodeEdges}
          onViewportCommit={handleViewportCommit}
          onDropRef={(payload, position) =>
            addNodeAt(payload.type, position, { ref_type: payload.ref_type, ref_id: payload.ref_id })
          }
          onDropWorkflow={handleDropWorkflow}
          onDropLocalFiles={(files, pos) => void handleDropLocalFiles(files, pos)}
          onCreateNodeAt={(type, pos, connectFrom) => addNodeAt(type, pos, undefined, connectFrom)}
          onCreateEmptyGroupAt={handleCreateEmptyGroupAt}
          onDeriveFromNode={handleDeriveFromNode}
          onPasteAt={(pos) => handlePasteAt(pos)}
          onCopySelected={handleCopySelected}
          onAutoLayout={handleAutoLayout}
          onAlignSelected={handleAlignSelected}
          onGroupSelected={handleGroupSelected}
          onAssignNodeGroup={handleAssignNodeGroup}
          onSaveSelectionAsWorkflow={handleSaveSelectionAsWorkflow}
          onBatchRunSelected={handleBatchRunSelected}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenWorkflowSidebar={() => {
            setSidebarOpen(true)
            setSidebarTab('workflows')
          }}
        />

        {!isCompact && showInspector && selectedNode && (
          <aside className="drama-canvas-inspector">
            <NodeDetailsPanel
              key={selectedNode.id}
              canvasId={cid}
              node={selectedNode}
              canvasNodes={canvas.nodes}
              canvasEdges={canvas.edges}
              persisted={selectedPersisted}
              edgeVersion={edgeVersion}
              saveStatus={snapshot.saveStatus}
              sources={sourcesLoader.data ?? null}
              aiConfigs={aiConfigs}
              canvasModelConfigId={selectedNodeCanvasModelId}
              capabilities={capabilities}
              taskState={byNode[selectedNode.id] ?? null}
              submitting={tasks.submittingNodes.has(selectedNode.id)}
              onClose={() => setInspectorOpen(false)}
              onSelectNode={(nid) => {
                graphHandleRef.current?.focusNode(nid)
                setInspectorOpen(true)
              }}
              onTextChange={handleTextChange}
              onSettingsChange={handleSettingsChange}
              onRunNode={(nid) => void handleRunNode(nid)}
              onCancelNode={handleCancelNode}
              onSetCurrentResult={handleSetCurrentResult}
              onDeleteResult={handleDeleteResult}
              onTriggerUpload={handleTriggerUpload}
              onDuplicateNode={(nid) => void handleDuplicateNode(nid)}
              onDeleteNode={handleDeleteSingleNode}
              onOpenPromote={(nid, rid) => setPromoteTarget({ nodeId: nid, resultId: rid, mode: 'media' })}
              onOpenVideoErase={handleOpenVideoErase}
              onOpenVideoEnhance={handleOpenVideoEnhance}
              onOpenVideoLipSync={handleOpenVideoLipSync}
              onOpenMotionBrush={(nid) => setMotionBrushNodeId(nid)}
              onOpenLightingModal={(nid) => setLightingModalNodeId(nid)}
              onOpenStage3DModal={handleOpenStage3DModal}
              onOpenCharacterSheet={(nid) => setCharacterSheetNodeId(nid)}
              onSplitSheet={(nid, meta) => void handleSplitSheet(nid, meta)}
              onAddAudioToTimeline={handleAddAudioToTimeline}
              canComment={review.canComment}
              onOpenComments={handleOpenComments}
              onOpenVideoReview={handleOpenVideoReview}
              softLocks={selectedNodeSoftLocks}
            />
          </aside>
        )}
      </div>

      {timelineOpen && (
        <CanvasTimelineDock
          canvasId={cid}
          canvas={canvas}
          canEdit={capabilities.canEdit}
          isCurrent={canEditNow}
          ensureSaved={ensureSavedBeforeNodeAction}
          exportState={exportState}
          highlightedAudioTrackId={highlightedAudioTrackId}
          onAttachExportTask={(task) => exportController.attachTask(task)}
          onRefreshExports={() => exportController.loadExports()}
          onPlayExport={(record) => exportController.openPlayer(record)}
          onDismissReadyBanner={() => exportController.dismissReadyBanner()}
          onChangeTimeline={(timeline, label) => {
            if (!canEditNow()) return
            controller.enqueue([{ op: 'set_timeline', timeline }], { label: label ?? '更新画布时间线' })
          }}
          onFocusNode={(nid) => graphHandleRef.current?.focusNode(nid)}
          onClose={() => setTimelineOpen(false)}
        />
      )}

      {/* 画布成片播放弹窗（上提至 CanvasPage，时间线收起时导出完成也可自动弹出并下载） */}
      <Modal
        title={exportState.playerExport ? `画布成片播放 #${exportState.playerExport.id}` : '画布成片播放'}
        open={Boolean(exportState.playerExport)}
        footer={
          exportState.playerExport?.media_object_id ? (
            <Space>
              <Button
                type="primary"
                icon={<DownloadOutlined />}
                href={buildUrl('/media/' + encodeURIComponent(exportState.playerExport.media_object_id))}
                target="_blank"
                rel="noreferrer"
              >
                下载 MP4
              </Button>
              <Button onClick={() => exportController.closePlayer()}>关闭</Button>
            </Space>
          ) : null
        }
        width={760}
        destroyOnHidden
        onCancel={() => exportController.closePlayer()}
      >
        {exportState.playerExport?.media_object_id && (
          <MediaVideo
            objectId={exportState.playerExport.media_object_id}
            label={`画布成片 #${exportState.playerExport.id}`}
          />
        )}
      </Modal>

      {/* 小屏抽屉 */}
      {isCompact && (
        <Drawer
          open={sidebarOpen}
          placement="left"
          title="素材与工作流"
          width={300}
          styles={{ body: { padding: 0 } }}
          onClose={() => setSidebarOpen(false)}
        >
          <CanvasSourcesPanel
            activeTab={sidebarTab}
            onTabChange={setSidebarTab}
            sources={sourcesLoader.data ?? null}
            loading={sourcesLoader.loading}
            error={sourcesLoader.error ?? ''}
            workflows={workflowsLoader.data ?? []}
            workflowsLoading={workflowsLoader.loading}
            workflowsError={workflowsLoader.error ?? ''}
            canEdit={capabilities.canEdit}
            onReload={sourcesLoader.reload}
            onReloadWorkflows={workflowsLoader.reload}
            onAddRef={(payload) => {
              addNodeAt(payload.type, undefined, { ref_type: payload.ref_type, ref_id: payload.ref_id })
              setSidebarOpen(false)
            }}
            onInsertWorkflow={(graph, name) => {
              handleInsertWorkflow(graph, name)
              setSidebarOpen(false)
            }}
            onRenameWorkflow={handleRenameWorkflow}
            onDeleteWorkflow={handleDeleteWorkflow}
          />
        </Drawer>
      )}
      {isCompact && showInspector && selectedNode && (
        <Drawer
          open
          placement="right"
          title="节点详情与历史"
          width={340}
          onClose={() => setInspectorOpen(false)}
        >
          <NodeDetailsPanel
            key={selectedNode.id}
            canvasId={cid}
            node={selectedNode}
            canvasNodes={canvas.nodes}
            canvasEdges={canvas.edges}
            persisted={selectedPersisted}
            edgeVersion={edgeVersion}
            saveStatus={snapshot.saveStatus}
            sources={sourcesLoader.data ?? null}
            aiConfigs={aiConfigs}
            canvasModelConfigId={selectedNodeCanvasModelId}
            capabilities={capabilities}
            taskState={byNode[selectedNode.id] ?? null}
            submitting={tasks.submittingNodes.has(selectedNode.id)}
            onClose={() => setInspectorOpen(false)}
            onSelectNode={(nid) => {
              graphHandleRef.current?.focusNode(nid)
              setInspectorOpen(true)
            }}
            onTextChange={handleTextChange}
            onSettingsChange={handleSettingsChange}
            onRunNode={(nid) => void handleRunNode(nid)}
            onCancelNode={handleCancelNode}
            onSetCurrentResult={handleSetCurrentResult}
            onDeleteResult={handleDeleteResult}
            onTriggerUpload={handleTriggerUpload}
            onDuplicateNode={(nid) => void handleDuplicateNode(nid)}
            onDeleteNode={handleDeleteSingleNode}
            onOpenPromote={(nid, rid) => setPromoteTarget({ nodeId: nid, resultId: rid, mode: 'media' })}
            onOpenVideoErase={handleOpenVideoErase}
            onOpenVideoEnhance={handleOpenVideoEnhance}
            onOpenVideoLipSync={handleOpenVideoLipSync}
            onOpenMotionBrush={(nid) => setMotionBrushNodeId(nid)}
            onOpenLightingModal={(nid) => setLightingModalNodeId(nid)}
            onOpenStage3DModal={handleOpenStage3DModal}
            onOpenCharacterSheet={(nid) => setCharacterSheetNodeId(nid)}
            onSplitSheet={(nid, meta) => void handleSplitSheet(nid, meta)}
            onAddAudioToTimeline={handleAddAudioToTimeline}
              canComment={review.canComment}
              onOpenComments={handleOpenComments}
              onOpenVideoReview={handleOpenVideoReview}
              softLocks={selectedNodeSoftLocks}
          />
        </Drawer>
      )}

      {/* 重命名画布弹窗 */}
      <Modal
        open={renameOpen}
        title="重命名画布"
        okText="保存"
        cancelText="取消"
        confirmLoading={renameBusy}
        onCancel={() => setRenameOpen(false)}
        onOk={() => void handleRenameSubmit()}
      >
        <Form form={renameForm} layout="vertical">
          <Form.Item
            name="name"
            label="画布名称"
            rules={[
              { required: true, whitespace: true, message: '请输入画布名称' },
              { max: 100, message: '名称不能超过 100 字' },
            ]}
          >
            <Input maxLength={100} autoFocus />
          </Form.Item>
        </Form>
      </Modal>

      {/* 回写资产 / 分镜 / 剧集弹窗 */}
      {promoteNode && promoteTarget && (
        <CanvasWritebackModal
          key={`${promoteNode.id}-${promoteTarget.mode}-${promoteTarget.resultId ?? 'current'}`}
          open
          mode={promoteTarget.mode}
          canvasId={cid}
          node={promoteNode}
          resultId={promoteTarget.resultId}
          sources={sourcesLoader.data ?? null}
          onClose={() => setPromoteTarget(null)}
          onSuccess={(msg) => {
            message.success(msg)
            sourcesLoader.reload()
          }}
        />
      )}

      {/* 图片高清灯箱 */}
      <ImageLightboxModal key={commentSession.scopeKey} target={previewTarget}
        canvas={canvas} review={review.canComment ? review : undefined} onClose={() => setPreviewTarget(null)} />

      {review.canComment && videoReviewTarget && (
        <Suspense fallback={<Spin aria-label="正在加载视频审片工具" />}>
          <CanvasVideoReviewModal key={commentSession.scopeKey} target={videoReviewTarget}
            canvas={canvas} review={review} onClose={() => setVideoReviewTarget(null)} />
        </Suspense>
      )}

      {review.canComment && (
        <CanvasCommentsDrawer key={`${commentSession.scopeKey}/${commentNodeFilter ?? 'all'}`}
          open={commentsOpen} onClose={() => setCommentsOpen(false)} canvas={canvas} review={review}
          onJump={handleJumpComment} selectedCommentId={selectedCommentId} initialNodeId={commentNodeFilter}
          draft={commentDraft} onDraftClose={() => setCommentDraft(null)} />
      )}

      {/* 图像精修工坊弹窗（M3） */}
      {imageStudioNode && imageStudioTarget && (
        <CanvasImageStudioModal
          key={`${imageStudioNode.id}-${imageStudioTarget.mediaObjectId}`}
          open
          canvasId={cid}
          node={imageStudioNode}
          mediaObjectId={imageStudioTarget.mediaObjectId}
          imageConfigs={imageConfigs}
          canvasImageConfigId={confirmedCanvasImageId}
          imageToolConfigs={imageToolConfigs}
          imageToolOwnerFallback={imageToolOwnerFallback}
          canvasRemoveBgConfigId={confirmedCanvasRemoveBgId}
          canvasUpscaleConfigId={confirmedCanvasUpscaleId}
          toolSlotUnavailable={{
            remove_bg: canvasModels.unavailable.includes('image_remove_bg'),
            upscale: canvasModels.unavailable.includes('image_upscale'),
          }}
          taskStates={byNode}
          onCancelTask={cancelTask}
          onClose={() => setImageStudioTarget(null)}
          onSubmit={(req) => handleSubmitImageEdit(imageStudioNode.id, req)}
        />
      )}

      {/* 3D 导演机位台弹窗（M3） */}
      {directorRigNode && (
        <CanvasDirectorRigModal
          key={directorRigNode.id}
          open
          node={directorRigNode}
          imageConfigs={imageConfigs}
          canvasImageConfigId={confirmedCanvasImageId}
          onClose={() => setDirectorRigNodeId(null)}
          onSubmit={async (req) => {
            await handleSubmitImageEdit(directorRigNode.id, req)
          }}
        />
      )}

      {/* 轻量 WebGL 3D 空间导演台（条件按需懒加载，不进入入口主包与画布首屏包） */}
      {stage3dModalNode && stage3dModalTarget && (
        <Suspense fallback={<Spin aria-label="正在加载 3D 空间导演台" />}>
          <CanvasStage3DModal
            key={`${stage3dModalNode.id}-${stage3dModalTarget.initialCameraId ?? 'default'}`}
            projectId={pid}
            seriesId={sid}
            canvasId={cid}
            canvas={canvas}
            node={stage3dModalNode}
            initialCameraId={stage3dModalTarget.initialCameraId}
            sources={sourcesLoader.data ?? null}
            readOnly={!capabilities.canEdit}
            canUseAI={capabilities.canUseAI}
            maxNodesPerCanvas={settings.max_nodes_per_canvas}
            canvasVideoConfigId={confirmedCanvasVideoId}
            onSaveScene={handleSaveStage3DScene}
            onReconcileCanvas={handleReconcileStage3DCanvas}
            onClose={() => setStage3dModalTarget(null)}
          />
        </Suspense>
      )}

      {/* 电影灯光控制器弹窗（专业摄影控制面板） */}
      {lightingModalNode && capabilities.canEdit && (
        <CanvasLightingModal
          key={lightingModalNode.id}
          open
          node={lightingModalNode}
          hasImage={Boolean(
            lightingModalNode.ref_type != null
              ? !lightingModalNode.reference?.deleted && lightingModalNode.reference?.media_object_id
              : lightingModalNode.current_result?.status === 'ready' && lightingModalNode.current_result.media_object_id,
          )}
          canEdit={capabilities.canEdit}
          canGenerate={capabilities.canGenerate}
          imageConfigs={imageConfigs}
          canvasImageConfigId={confirmedCanvasImageId}
          onClose={() => setLightingModalNodeId(null)}
          onSubmitRelight={async (req) => {
            await handleSubmitImageEdit(lightingModalNode.id, req)
          }}
          onSaveNodeLighting={(nextLighting, nextAiConfigId) =>
            handleSaveNodeLighting(lightingModalNode.id, nextLighting, nextAiConfigId)
          }
        />
      )}

      {/* 一键角色三视图与 2×2 多表情设定表弹窗 */}
      {characterSheetNode && capabilities.canGenerate && (
        <CanvasCharacterSheetModal
          key={characterSheetNode.id}
          open
          node={characterSheetNode}
          imageConfigs={imageConfigs}
          canvasImageConfigId={confirmedCanvasImageId}
          onClose={() => setCharacterSheetNodeId(null)}
          onSubmit={(req) => handleSubmitCharacterSheet(characterSheetNode.id, req)}
        />
      )}

      {/* 视频字幕/水印擦除弹窗，按需加载 */}
      {videoEraseNode && capabilities.canEdit && (
        <Suspense fallback={<Spin aria-label="正在加载视频擦除工具" />}>
          <CanvasVideoEraseModal
            key={`${videoEraseNode.id}-${videoEraseNode.current_result_id ?? videoEraseNode.reference?.media_object_id}`}
            canvasId={cid}
            node={videoEraseNode}
            aiConfigs={aiConfigs}
            canvasVideoConfigId={confirmedCanvasVideoId}
            canUseAI={capabilities.canUseAI}
            isCurrent={canEditNow}
            onClose={() => setVideoEraseNodeId(null)}
            onSubmit={(request) => handleSubmitVideoErase(videoEraseNode.id, request)}
          />
        </Suspense>
      )}

      {/* 视频后期画质增强弹窗（AI 超分 / 60fps 插帧），条件懒加载独立分包 */}
      {videoEnhanceNode && capabilities.canEdit && (
        <Suspense fallback={<Spin aria-label="正在加载视频画质增强工具" />}>
          <CanvasVideoEnhanceModal
            key={`${videoEnhanceNode.id}-${videoEnhanceNode.current_result_id ?? videoEnhanceNode.reference?.media_object_id}`}
            canvasId={cid}
            node={videoEnhanceNode}
            aiConfigs={aiConfigs}
            canvasModelBinding={canvasModelBinding}
            canUseAI={capabilities.canUseAI}
            isCurrent={canEditNow}
            onClose={() => setVideoEnhanceNodeId(null)}
            onSubmit={(request) => handleSubmitVideoEnhance(videoEnhanceNode.id, request)}
          />
        </Suspense>
      )}

      {/* 视频后配音对口型弹窗，按需加载 */}
      {videoLipSyncNode && capabilities.canEdit && capabilities.canUseAI && (
        <Suspense fallback={<Spin aria-label="正在加载对口型工具" />}>
          <CanvasVideoLipSyncModal
            key={`${videoLipSyncNode.id}-${videoLipSyncNode.current_result_id ?? videoLipSyncNode.reference?.media_object_id ?? 'empty'}`}
            canvasId={cid}
            node={videoLipSyncNode}
            nodes={canvas.nodes}
            edges={canvas.edges}
            aiConfigs={aiConfigs}
            canvasModelBinding={canvasModelBinding}
            canUseAI={capabilities.canUseAI}
            isCurrent={canEditNow}
            onClose={() => setVideoLipSyncNodeId(null)}
            onSubmit={(request) => handleSubmitVideoLipSync(videoLipSyncNode.id, request)}
          />
        </Suspense>
      )}

      {/* 首帧运动轨迹笔刷弹窗，按需懒加载 */}
      {motionBrushNode && motionBrushNode.type === 'video' && motionBrushNode.ref_type == null && (
        <Suspense fallback={<Spin aria-label="正在加载运动轨迹笔刷" />}>
          <CanvasMotionBrushModal
            key={`${motionBrushNode.id}-${motionBrushFirstFrameId ?? 'none'}`}
            open
            firstFrameObjectId={motionBrushFirstFrameId}
            initialValue={motionBrushNode.settings.motion_brush ?? null}
            canEdit={capabilities.canEdit}
            onCancel={() => setMotionBrushNodeId(null)}
            onSave={(nextBrush) => {
              const nextSettings = cloneNodeSettings(motionBrushNode.settings)
              if (nextBrush && nextBrush.regions.length > 0) {
                nextSettings.motion_brush = nextBrush
              } else {
                delete nextSettings.motion_brush
              }
              handleSettingsChange(motionBrushNode.id, nextSettings)
              setMotionBrushNodeId(null)
              message.success(nextBrush ? '已保存首帧运动笔刷轨迹' : '已清除节点运动笔刷')
            }}
          />
        </Suspense>
      )}

      {/* 快捷键指南 */}
      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      {/* 保存个人工作流模板弹窗 */}
      <SaveWorkflowModal
        open={Boolean(saveWfDraft)}
        draft={saveWfDraft}
        saving={saveWfBusy}
        onClose={() => setSaveWfDraft(null)}
        onSubmit={handleSaveWorkflowSubmit}
      />
    </div>
  )
}

function CanvasPageInner({ pid, sid, access }: { pid: number; sid: number; access: Access }) {
  const params = useParams()
  const cid = Number(params.cid)
  const validCid = Number.isSafeInteger(cid) && cid > 0
  const loader = useLoader(
    useCallback(async () => {
      if (!validCid) throw new Error('画布编号无效')
      const detail = await canvasApi.get(cid)
      if (detail.project_id !== pid || detail.series_id !== sid) {
        throw new Error('当前短剧中不存在这张画布')
      }
      return detail
    }, [validCid, cid, pid, sid]),
  )

  if (loader.error) return <LoadError error={loader.error} reload={loader.reload} />
  if (!loader.data) return <Spin aria-label="正在加载画布" />
  return <CanvasWorkspace key={loader.data.id} pid={pid} sid={sid} cid={cid} initial={loader.data} access={access} />
}

export default function CanvasPage() {
  return <PageScope>{(pid, sid, _eid, access) => <CanvasPageInner pid={pid} sid={sid} access={access} />}</PageScope>
}

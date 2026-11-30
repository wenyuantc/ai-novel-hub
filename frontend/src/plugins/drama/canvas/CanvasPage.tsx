import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  BorderOutlined,
  EditOutlined,
  FileTextOutlined,
  PictureOutlined,
  SaveOutlined,
  UndoOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  Alert,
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
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import { useLoader } from '../../../hooks/useLoader'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import PageScope, { LoadError, type Access } from '../components/PageScope'
import { canvasApi } from './api'
import CanvasGraph from './CanvasGraph'
import CanvasSourcesPanel from './CanvasSources'
import type { DragRefPayload } from './dragRef'
import { CanvasSyncController, type CanvasControllerSnapshot } from './controller'
import {
  MAX_NODES_PER_CANVAS,
  createNodeId,
  opSummary,
} from './model'
import type { CanvasNodeActions } from './nodeContext'
import NodeDetailsPanel, { PromoteModal } from './NodeDetails'
import { canvasCapabilities } from './taskState'
import type { CanvasDetail, CanvasNodeSettings, CanvasOp, CanvasViewport, NodeType } from './types'
import { useCanvasTasks } from './useCanvasTasks'
import './canvas.css'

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
  const screens = Grid.useBreakpoint()
  const isCompact = !screens.lg
  const capabilities = useMemo(
    () => canvasCapabilities({ canEdit: access.canEdit, canUseAI: access.canUseAI }),
    [access.canEdit, access.canUseAI],
  )
  const { canEditNow, canUseAINow } = access

  const aiConfigs = useAIConfigStore((s) => s.configs)
  const loadAIConfigs = useAIConfigStore((s) => s.load)
  useEffect(() => {
    if (!access.canUseAI) return
    void loadAIConfigs().catch(() => {})
  }, [access.canUseAI, loadAIConfigs])

  const sourcesLoader = useLoader(useCallback(() => canvasApi.sources(sid), [sid]))
  const [snapshot, setSnapshot] = useState<CanvasControllerSnapshot>(() => ({
    serverCanvas: initial,
    localCanvas: initial,
    pendingOps: [],
    inFlightOps: [],
    canUndo: false,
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
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectionMode, setSelectionMode] = useState(false)
  const [feedback, setFeedback] = useState<{ type: 'success' | 'warning' | 'error'; text: string } | null>(null)
  const [promoteTarget, setPromoteTarget] = useState<{ nodeId: string; resultId: number | null } | null>(null)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const uploadNodeIdRef = useRef<string | null>(null)

  const [controller] = useState(
    () =>
      new CanvasSyncController({
        initial,
        debounceMs: 450,
        submitOps: (revision, ops) => canvasApi.applyOps(cid, revision, ops, canEditNow),
        onChange: (next) => setSnapshot(next),
      }),
  )

  useEffect(() => {
    controller.setSubmitOps((revision, ops) => canvasApi.applyOps(cid, revision, ops, canEditNow))
  }, [controller, cid, canEditNow])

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

  const refreshFromServer = useCallback(() => {
    void canvasApi
      .get(cid)
      .then((fresh) => {
        setCanvasName(fresh.name)
        controller.mergeServerSnapshot(fresh)
      })
      .catch(() => {})
  }, [cid, controller])

  const tasks = useCanvasTasks({
    pid,
    sid,
    cid,
    canEditNow,
    canUseAINow,
    onRefresh: refreshFromServer,
  })

  const { syncActiveTasks, startNodeRun, cancelTask, byNode } = tasks
  useEffect(() => {
    void syncActiveTasks(snapshot.serverCanvas.nodes)
  }, [syncActiveTasks, snapshot.serverCanvas.nodes])

  // 键盘 Ctrl/Cmd+Z 撤销未提交操作
  useEffect(() => {
    if (!capabilities.canEdit) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableElement(event.target)) return
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
        if (controller.undo()) {
          event.preventDefault()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [capabilities.canEdit, controller])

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
    () => canvas.edges.map((e) => `${e.source_id}->${e.target_id}`).sort().join('|'),
    [canvas.edges],
  )
  const nodeMap = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas.nodes])

  const addNodeAt = useCallback(
    (type: NodeType, position?: { x: number; y: number }, ref?: { ref_type: DragRefPayload['ref_type']; ref_id: number }) => {
      if (!canEditNow()) return
      const cur = controller.getSnapshot().localCanvas
      if (cur.nodes.length >= MAX_NODES_PER_CANVAS) {
        setFeedback({ type: 'warning', text: `画布节点数已达上限（${MAX_NODES_PER_CANVAS} 个）` })
        return
      }
      const count = cur.nodes.length
      const pos = position ?? {
        x: Math.round(-cur.viewport.x / cur.viewport.zoom + 120 + (count % 5) * 48),
        y: Math.round(-cur.viewport.y / cur.viewport.zoom + 80 + Math.floor(count / 5) * 42),
      }
      const id = createNodeId()
      const op: CanvasOp = ref
        ? { op: 'add_node', id, type, x: pos.x, y: pos.y, ref_type: ref.ref_type, ref_id: ref.ref_id }
        : { op: 'add_node', id, type, x: pos.x, y: pos.y, text: '', settings: {} }
      controller.enqueue(op)
      setSelectedNodeId(id)
    },
    [canEditNow, controller],
  )

  const handleCommitPositions = useCallback(
    (moves: Array<{ id: string; x: number; y: number }>) => {
      if (!canEditNow() || moves.length === 0) return
      controller.enqueue(
        moves.map((m) => ({ op: 'update_node' as const, id: m.id, x: m.x, y: m.y })),
      )
    },
    [canEditNow, controller],
  )

  const handleConnectEdge = useCallback(
    (sourceId: string, targetId: string) => {
      if (!canEditNow()) return
      controller.enqueue({ op: 'add_edge', source_id: sourceId, target_id: targetId })
    },
    [canEditNow, controller],
  )

  const handleDeleteElements = useCallback(
    (nodeIds: string[], edges: Array<{ source_id: string; target_id: string }>) => {
      if (!canEditNow()) return
      const runningIds = new Set(Object.keys(byNode))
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
      if (blocked.length > 0) {
        setFeedback({ type: 'warning', text: '正在生成的节点无法删除，请先取消生成。' })
      }
      if (ops.length > 0) {
        controller.enqueue(ops)
        if (selectedNodeId && nodeIds.includes(selectedNodeId) && !blocked.includes(selectedNodeId)) {
          setSelectedNodeId(null)
        }
      }
    },
    [canEditNow, byNode, selectedNodeId, controller],
  )

  const handleViewportCommit = useCallback(
    (viewport: CanvasViewport) => {
      if (!canEditNow()) return
      controller.enqueue(
        { op: 'set_viewport', x: viewport.x, y: viewport.y, zoom: viewport.zoom },
        { recordUndo: false },
      )
    },
    [canEditNow, controller],
  )

  const handleTextChange = useCallback(
    (nodeId: string, text: string) => {
      if (!canEditNow()) return
      controller.enqueue({ op: 'update_node', id: nodeId, text })
    },
    [canEditNow, controller],
  )

  const handleSettingsChange = useCallback(
    (nodeId: string, settings: CanvasNodeSettings) => {
      if (!canEditNow()) return
      controller.enqueue({ op: 'update_node', id: nodeId, settings })
    },
    [canEditNow, controller],
  )

  const ensureSavedBeforeNodeAction = useCallback(async (): Promise<boolean> => {
    const snap = controller.getSnapshot()
    if (snap.conflict) {
      setFeedback({ type: 'warning', text: '请先处理顶部画布冲突后再执行节点操作。' })
      return false
    }
    if (snap.pendingOps.length > 0) {
      const ok = await controller.flush()
      if (!ok) {
        setFeedback({ type: 'error', text: '保存画布改动失败，无法执行操作，请重试。' })
        return false
      }
    }
    return true
  }, [controller])

  const handleRunNode = useCallback(
    async (nodeId: string) => {
      if (!canEditNow() || !canUseAINow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      const latestNode = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nodeId)
      if (!latestNode || latestNode.ref_type != null) return
      const chosenId = latestNode.settings.ai_config_id ?? null
      const seen = aiConfigs.find(
        (cfg) =>
          (chosenId != null && cfg.id === chosenId) ||
          (chosenId == null && cfg.model_type === latestNode.type && cfg.is_default),
      )
      await startNodeRun(nodeId, () =>
        canvasApi.runNode(
          cid,
          nodeId,
          {
            ai_config_id: chosenId ?? undefined,
            expected_config_instance_key: seen?.instance_key ?? undefined,
          },
          canEditNow,
        ),
      )
    },
    [canEditNow, canUseAINow, ensureSavedBeforeNodeAction, aiConfigs, startNodeRun, cid, controller],
  )

  const handleCancelNode = useCallback(
    (nodeId: string) => {
      const state = byNode[nodeId]
      if (state) void cancelTask(state.task)
    },
    [byNode, cancelTask],
  )

  const handleTriggerUpload = useCallback(
    (nodeId: string) => {
      if (!canEditNow()) return
      const node = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nodeId)
      if (!node || node.ref_type != null) return
      uploadNodeIdRef.current = nodeId
      const input = fileInputRef.current
      if (!input) return
      input.accept = node.type === 'image' ? 'image/*' : 'video/*'
      input.value = ''
      input.click()
    },
    [canEditNow, controller],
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
      setFeedback({ type: 'success', text: '文件已上传并设为当前展示结果' })
      refreshFromServer()
    } catch (e) {
      setFeedback({ type: 'error', text: errorMessage(e) })
    }
  }

  const handleDuplicateNode = useCallback(
    async (nodeId: string) => {
      if (!canEditNow()) return
      const ready = await ensureSavedBeforeNodeAction()
      if (!ready) return
      try {
        const updated = await canvasApi.duplicateNode(cid, nodeId, {}, canEditNow)
        controller.acceptServerCanvas(updated)
        setFeedback({ type: 'success', text: '已复制节点' })
      } catch (e) {
        setFeedback({ type: 'error', text: errorMessage(e) })
      }
    },
    [canEditNow, ensureSavedBeforeNodeAction, cid, controller],
  )

  const handleDeleteSingleNode = useCallback(
    (nodeId: string) => {
      handleDeleteElements([nodeId], [])
    },
    [handleDeleteElements],
  )

  const handleSetCurrentResult = useCallback(
    (nodeId: string, resultId: number | null) => {
      if (!canEditNow()) return
      controller.enqueue(
        { op: 'set_current_result', node_id: nodeId, result_id: resultId },
        { immediate: true },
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
        setFeedback({ type: 'error', text: errorMessage(e) })
      }
    },
    [canEditNow, refreshFromServer],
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
      setFeedback({ type: 'error', text: errorMessage(e) })
    } finally {
      setRenameBusy(false)
    }
  }

  const nodeActions = useMemo<CanvasNodeActions>(
    () => ({
      capabilities,
      onTextChange: handleTextChange,
      onRunNode: (nid) => void handleRunNode(nid),
      onCancelNode: handleCancelNode,
      onOpenHistory: (nid) => setSelectedNodeId(nid),
      onOpenPromote: (nid) => {
        const cur = controller.getSnapshot().localCanvas.nodes.find((n) => n.id === nid)
        setPromoteTarget({ nodeId: nid, resultId: cur?.current_result_id ?? null })
      },
      onTriggerUpload: handleTriggerUpload,
      onDuplicateNode: (nid) => void handleDuplicateNode(nid),
      onDeleteNode: handleDeleteSingleNode,
    }),
    [
      capabilities,
      controller,
      handleTextChange,
      handleRunNode,
      handleCancelNode,
      handleTriggerUpload,
      handleDuplicateNode,
      handleDeleteSingleNode,
    ],
  )

  const saveMeta = SAVE_STATUS_META[snapshot.saveStatus]
  const promoteNode = promoteTarget ? canvas.nodes.find((n) => n.id === promoteTarget.nodeId) ?? null : null
  const conflict = snapshot.conflict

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
            {canvas.nodes.length}/{MAX_NODES_PER_CANVAS} 节点
          </Typography.Text>
        </div>

        <div className="drama-canvas-toolbar-group">
          {capabilities.canEdit && (
            <>
              <Button size="small" icon={<FileTextOutlined />} onClick={() => addNodeAt('text')}>
                + 文本
              </Button>
              <Button size="small" icon={<PictureOutlined />} onClick={() => addNodeAt('image')}>
                + 图片
              </Button>
              <Button size="small" icon={<VideoCameraOutlined />} onClick={() => addNodeAt('video')}>
                + 视频
              </Button>
              <Tooltip title="撤销未提交操作（Ctrl/Cmd+Z）">
                <Button
                  size="small"
                  icon={<UndoOutlined />}
                  disabled={!snapshot.canUndo}
                  onClick={() => controller.undo()}
                >
                  撤销
                </Button>
              </Tooltip>
              <Tooltip title={selectionMode ? '当前：框选模式（点击切回平移）' : '切换到框选多选模式'}>
                <Button
                  size="small"
                  type={selectionMode ? 'primary' : 'default'}
                  icon={<BorderOutlined />}
                  onClick={() => setSelectionMode((v) => !v)}
                >
                  {selectionMode ? '框选中' : '框选'}
                </Button>
              </Tooltip>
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
          <Button
            size="small"
            type={sidebarOpen ? 'primary' : 'default'}
            ghost={sidebarOpen}
            icon={<AppstoreOutlined />}
            onClick={() => setSidebarOpen((open) => !open)}
          >
            素材侧栏
          </Button>
        </div>
      </div>

      {/* 状态/错误/冲突/未映射任务提示区 */}
      {(conflict ||
        snapshot.error ||
        snapshot.notice ||
        tasks.taskError ||
        feedback ||
        tasks.unmappedTasks.length > 0) && (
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
                    <Button
                      size="small"
                      onClick={() => controller.resolveReloadServer()}
                    >
                      重新载入服务端版本
                    </Button>
                    <Button
                      size="small"
                      danger
                      onClick={() => void controller.resolveOverwriteWithLocal()}
                    >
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
          {feedback && (
            <Alert
              type={feedback.type}
              showIcon
              closable
              message={feedback.text}
              onClose={() => setFeedback(null)}
            />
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

      {/* 主工作区：左侧素材侧栏 + 中央 React Flow + 右侧节点详情 */}
      <div className="drama-canvas-workspace">
        {!isCompact && sidebarOpen && (
          <aside className="drama-canvas-sidebar">
            <CanvasSourcesPanel
              sources={sourcesLoader.data ?? null}
              loading={sourcesLoader.loading}
              error={sourcesLoader.error ?? ''}
              canEdit={capabilities.canEdit}
              onReload={sourcesLoader.reload}
              onAddRef={(payload) => addNodeAt(payload.type, undefined, { ref_type: payload.ref_type, ref_id: payload.ref_id })}
            />
          </aside>
        )}

        <CanvasGraph
          canvas={canvas}
          selectedNodeId={selectedNodeId}
          tasksByNode={byNode}
          submittingNodes={tasks.submittingNodes}
          actions={nodeActions}
          selectionMode={selectionMode}
          onSelectNode={setSelectedNodeId}
          onCommitPositions={handleCommitPositions}
          onConnectEdge={handleConnectEdge}
          onInvalidConnect={(reason) => setFeedback({ type: 'warning', text: reason })}
          onDeleteElements={handleDeleteElements}
          onViewportCommit={handleViewportCommit}
          onDropRef={(payload, position) =>
            addNodeAt(payload.type, position, { ref_type: payload.ref_type, ref_id: payload.ref_id })
          }
        />

        {!isCompact && selectedNode && (
          <aside className="drama-canvas-inspector">
            <NodeDetailsPanel
              key={selectedNode.id}
              canvasId={cid}
              node={selectedNode}
              persisted={selectedPersisted}
              edgeVersion={edgeVersion}
              saveStatus={snapshot.saveStatus}
              sources={sourcesLoader.data ?? null}
              aiConfigs={aiConfigs}
              capabilities={capabilities}
              taskState={byNode[selectedNode.id] ?? null}
              submitting={tasks.submittingNodes.has(selectedNode.id)}
              onClose={() => setSelectedNodeId(null)}
              onSelectNode={setSelectedNodeId}
              onTextChange={handleTextChange}
              onSettingsChange={handleSettingsChange}
              onRunNode={(nid) => void handleRunNode(nid)}
              onCancelNode={handleCancelNode}
              onSetCurrentResult={handleSetCurrentResult}
              onDeleteResult={handleDeleteResult}
              onTriggerUpload={handleTriggerUpload}
              onDuplicateNode={(nid) => void handleDuplicateNode(nid)}
              onDeleteNode={handleDeleteSingleNode}
              onOpenPromote={(nid, rid) => setPromoteTarget({ nodeId: nid, resultId: rid })}
            />
          </aside>
        )}
      </div>

      {/* 小屏抽屉：素材侧栏与节点详情不挤压画布 */}
      {isCompact && (
        <Drawer
          open={sidebarOpen}
          placement="left"
          title="剧内素材"
          width={300}
          styles={{ body: { padding: 0 } }}
          onClose={() => setSidebarOpen(false)}
        >
          <CanvasSourcesPanel
            sources={sourcesLoader.data ?? null}
            loading={sourcesLoader.loading}
            error={sourcesLoader.error ?? ''}
            canEdit={capabilities.canEdit}
            onReload={sourcesLoader.reload}
            onAddRef={(payload) => {
              addNodeAt(payload.type, undefined, { ref_type: payload.ref_type, ref_id: payload.ref_id })
              setSidebarOpen(false)
            }}
          />
        </Drawer>
      )}
      {isCompact && selectedNode && (
        <Drawer
          open
          placement="right"
          title="节点详情"
          width={340}
          onClose={() => setSelectedNodeId(null)}
        >
          <NodeDetailsPanel
            key={selectedNode.id}
            canvasId={cid}
            node={selectedNode}
            persisted={selectedPersisted}
            edgeVersion={edgeVersion}
            saveStatus={snapshot.saveStatus}
            sources={sourcesLoader.data ?? null}
            aiConfigs={aiConfigs}
            capabilities={capabilities}
            taskState={byNode[selectedNode.id] ?? null}
            submitting={tasks.submittingNodes.has(selectedNode.id)}
            onClose={() => setSelectedNodeId(null)}
            onSelectNode={setSelectedNodeId}
            onTextChange={handleTextChange}
            onSettingsChange={handleSettingsChange}
            onRunNode={(nid) => void handleRunNode(nid)}
            onCancelNode={handleCancelNode}
            onSetCurrentResult={handleSetCurrentResult}
            onDeleteResult={handleDeleteResult}
            onTriggerUpload={handleTriggerUpload}
            onDuplicateNode={(nid) => void handleDuplicateNode(nid)}
            onDeleteNode={handleDeleteSingleNode}
            onOpenPromote={(nid, rid) => setPromoteTarget({ nodeId: nid, resultId: rid })}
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

      {/* 存回弹窗 */}
      {promoteNode && (
        <PromoteModal
          key={`${promoteNode.id}-${promoteTarget?.resultId ?? 'current'}`}
          open
          canvasId={cid}
          node={promoteNode}
          resultId={promoteTarget?.resultId ?? null}
          sources={sourcesLoader.data ?? null}
          onClose={() => setPromoteTarget(null)}
          onPromoted={(msg) => setFeedback({ type: 'success', text: msg })}
        />
      )}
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

// 短剧无限画布图形层（仅由懒加载的 CanvasPage 引入，@xyflow/react 不进入入口与 vendor chunk）

import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type IsValidConnection,
  type NodeChange,
  type Viewport,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { usePalette } from '../../../theme/usePalette'
import { useResolvedTheme } from '../../../theme/themeStore'
import { ImageCanvasNode, TextCanvasNode, VideoCanvasNode } from './CanvasNodes'
import { parseDragRefPayload, type DragRefPayload } from './dragRef'
import { edgeKey, validateConnection } from './model'
import { CanvasNodeActionContext, type CanvasFlowNode, type CanvasNodeActions } from './nodeContext'
import type { NodeTaskState } from './taskState'
import type { CanvasDetail, CanvasViewport } from './types'

const CANVAS_NODE_TYPES = {
  text: TextCanvasNode,
  image: ImageCanvasNode,
  video: VideoCanvasNode,
}

export interface CanvasGraphProps {
  canvas: CanvasDetail
  selectedNodeId: string | null
  tasksByNode: Record<string, NodeTaskState>
  submittingNodes: ReadonlySet<string>
  actions: CanvasNodeActions
  selectionMode: boolean
  onSelectNode: (nodeId: string | null) => void
  onCommitPositions: (moves: Array<{ id: string; x: number; y: number }>) => void
  onConnectEdge: (sourceId: string, targetId: string) => void
  onInvalidConnect: (reason: string) => void
  onDeleteElements: (nodeIds: string[], edges: Array<{ source_id: string; target_id: string }>) => void
  onViewportCommit: (viewport: CanvasViewport) => void
  onDropRef: (payload: DragRefPayload, position: { x: number; y: number }) => void
}

function CanvasGraphInner({
  canvas,
  selectedNodeId,
  tasksByNode,
  submittingNodes,
  actions,
  selectionMode,
  onSelectNode,
  onCommitPositions,
  onConnectEdge,
  onInvalidConnect,
  onDeleteElements,
  onViewportCommit,
  onDropRef,
}: CanvasGraphProps) {
  const resolved = useResolvedTheme()
  const palette = usePalette()
  const rf = useReactFlow()
  const { canEdit } = actions.capabilities

  // 仅保存拖动过程中的临时坐标与框选多选集合；松手后入队并清掉临时坐标，避免 100 节点拖动引发全图重算
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [selectionState, setSelectionState] = useState<{
    ids: ReadonlySet<string>
    anchorProp: string | null
  }>({ ids: new Set(), anchorProp: null })

  const lastViewportRef = useRef<CanvasViewport>(canvas.viewport)
  const canvasRef = useRef(canvas)
  useEffect(() => {
    canvasRef.current = canvas
  }, [canvas])

  const activeSelectedIds = useMemo(() => {
    if (selectionState.anchorProp === selectedNodeId && selectionState.ids.size > 0) {
      return selectionState.ids
    }
    return selectedNodeId ? new Set([selectedNodeId]) : new Set<string>()
  }, [selectionState, selectedNodeId])

  const rfNodes = useMemo<CanvasFlowNode[]>(
    () =>
      canvas.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        position: dragPositions[node.id] ?? { x: node.x, y: node.y },
        selected: activeSelectedIds.has(node.id),
        draggable: canEdit,
        data: {
          node,
          taskState: tasksByNode[node.id] ?? null,
          submitting: submittingNodes.has(node.id),
        },
      })),
    [canvas.nodes, dragPositions, activeSelectedIds, canEdit, tasksByNode, submittingNodes],
  )

  const rfEdges = useMemo<Edge[]>(
    () =>
      canvas.edges.map((edge) => ({
        id: edgeKey(edge.source_id, edge.target_id),
        source: edge.source_id,
        target: edge.target_id,
        style: { stroke: palette.primary, strokeWidth: 2 },
        markerEnd: { type: MarkerType.ArrowClosed, color: palette.primary },
      })),
    [canvas.edges, palette.primary],
  )

  const onNodesChange = useCallback(
    (changes: NodeChange<CanvasFlowNode>[]) => {
      const posUpdates: Array<{ id: string; pos: { x: number; y: number } | null }> = []
      const selUpdates: Array<{ id: string; selected: boolean }> = []
      for (const change of changes) {
        if (change.type === 'position') {
          if (change.dragging && change.position) {
            posUpdates.push({ id: change.id, pos: change.position })
          } else if (change.dragging === false) {
            posUpdates.push({ id: change.id, pos: null })
          }
        } else if (change.type === 'select') {
          selUpdates.push({ id: change.id, selected: change.selected })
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
      if (selUpdates.length > 0) {
        setSelectionState((prev) => {
          const base =
            prev.anchorProp === selectedNodeId
              ? new Set(prev.ids)
              : selectedNodeId
                ? new Set([selectedNodeId])
                : new Set<string>()
          for (const item of selUpdates) {
            if (item.selected) base.add(item.id)
            else base.delete(item.id)
          }
          return { ids: base, anchorProp: selectedNodeId }
        })
      }
    },
    [selectedNodeId],
  )

  const onEdgesChange = useCallback(() => {}, [])

  const onNodeDragStop = useCallback(
    (_event: unknown, _node: CanvasFlowNode, draggedNodes: CanvasFlowNode[]) => {
      if (!canEdit) return
      const moves: Array<{ id: string; x: number; y: number }> = []
      const doneIds: string[] = []
      for (const item of draggedNodes) {
        doneIds.push(item.id)
        const cur = canvasRef.current.nodes.find((n) => n.id === item.id)
        if (!cur) continue
        const nx = Math.round(item.position.x * 100) / 100
        const ny = Math.round(item.position.y * 100) / 100
        if (Math.abs(nx - cur.x) > 0.01 || Math.abs(ny - cur.y) > 0.01) {
          moves.push({ id: item.id, x: nx, y: ny })
        }
      }
      if (doneIds.length > 0) {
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
      if (moves.length > 0) onCommitPositions(moves)
    },
    [canEdit, onCommitPositions],
  )

  const isValidConnection = useCallback<IsValidConnection>((conn) => {
    if (!conn.source || !conn.target) return false
    const cur = canvasRef.current
    return validateConnection(cur.nodes, cur.edges, conn.source, conn.target).ok
  }, [])

  const onConnect = useCallback(
    (conn: Connection) => {
      if (!canEdit || !conn.source || !conn.target) return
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

  const onDelete = useCallback(
    ({ nodes: delNodes, edges: delEdges }: { nodes: CanvasFlowNode[]; edges: Edge[] }) => {
      if (!canEdit) return
      const nodeIds = delNodes.map((n) => n.id)
      const edges = delEdges.map((e) => ({ source_id: e.source, target_id: e.target }))
      if (nodeIds.length > 0 || edges.length > 0) {
        onDeleteElements(nodeIds, edges)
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
      onViewportCommit(next)
    },
    [canEdit, onViewportCommit],
  )

  const onDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!canEdit) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    [canEdit],
  )

  const onDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!canEdit) return
      event.preventDefault()
      const payload = parseDragRefPayload(event.dataTransfer)
      if (!payload) return
      const pos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      onDropRef(payload, { x: Math.round(pos.x), y: Math.round(pos.y) })
    },
    [canEdit, rf, onDropRef],
  )

  return (
    <CanvasNodeActionContext.Provider value={actions}>
      <div className="drama-canvas-stage" onDragOver={onDragOver} onDrop={onDrop}>
        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={CANVAS_NODE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={onNodeDragStop}
          onConnect={onConnect}
          isValidConnection={isValidConnection}
          onDelete={onDelete}
          onMoveEnd={onMoveEnd}
          onNodeClick={(_, node) => onSelectNode(node.id)}
          onPaneClick={() => {
            setSelectionState({ ids: new Set(), anchorProp: null })
            onSelectNode(null)
          }}
          defaultViewport={canvas.viewport}
          colorMode={resolved}
          onlyRenderVisibleElements
          nodesDraggable={canEdit}
          nodesConnectable={canEdit}
          elementsSelectable
          selectionOnDrag={canEdit && selectionMode}
          panOnDrag={selectionMode ? [1, 2] : true}
          deleteKeyCode={canEdit ? ['Backspace', 'Delete'] : null}
          minZoom={0.1}
          maxZoom={2.5}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={20} />
          <Controls showInteractive={false} />
          <MiniMap
            pannable
            zoomable
            nodeColor={(node) => {
              if (node.type === 'text') return palette.primary
              if (node.type === 'image') return palette.success
              return palette.warning
            }}
          />
        </ReactFlow>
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

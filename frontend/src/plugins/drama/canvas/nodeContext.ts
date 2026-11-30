import { createContext } from 'react'
import type { Edge, Node } from '@xyflow/react'
import type { CanvasCapabilities, NodeTaskState } from './taskState'
import type { CanvasGroup, CanvasNode, GroupColor } from './types'

export interface FlowNodeData extends Record<string, unknown> {
  node: CanvasNode
  taskState: NodeTaskState | null
  submitting: boolean
  incomingTextCount: number
  incomingImageCount: number
  outgoingCount: number
}

export interface GroupFlowNodeData extends Record<string, unknown> {
  group: CanvasGroup
  memberCount: number
  runnableCount: number
  running: boolean
  runProgressText: string
}

export type BusinessFlowNode = Node<FlowNodeData, 'text' | 'image' | 'video'>
export type GroupFlowNode = Node<GroupFlowNodeData, 'group'>
export type CanvasFlowNode = BusinessFlowNode | GroupFlowNode

export interface DramaEdgeData extends Record<string, unknown> {
  canEdit: boolean
  targetRunning: boolean
  onDeleteEdge: (sourceId: string, targetId: string) => void
}

export type CanvasFlowEdge = Edge<DramaEdgeData, 'drama'>

export interface CanvasNodeActions {
  capabilities: CanvasCapabilities
  onTextChange: (nodeId: string, text: string) => void
  onRunNode: (nodeId: string) => void
  onCancelNode: (nodeId: string) => void
  onOpenInspector: (nodeId: string) => void
  onOpenPromote: (nodeId: string) => void
  onTriggerUpload: (nodeId: string) => void
  onDuplicateNode: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
  onPreviewImage: (objectId: string, title: string) => void
  onResizeNode: (nodeId: string, width: number, height: number) => void
  onQuickAddFromPort: (nodeId: string, handleType: 'source' | 'target', clientX: number, clientY: number) => void
  canConnectFrom: (fromNodeId: string, candidateNodeId: string, fromHandleType: 'source' | 'target') => boolean
  onUpdateGroup: (
    groupId: string,
    patch: { title?: string; color?: GroupColor; x?: number; y?: number; width?: number; height?: number },
  ) => void
  onRunGroup: (groupId: string) => void
  onStopGroupRun: (groupId: string) => void
  onSaveGroupAsWorkflow: (groupId: string) => void
  onUngroup: (groupId: string) => void
  onDeleteGroupWithMembers: (groupId: string) => void
}

const noop = () => {}

export const CanvasNodeActionContext = createContext<CanvasNodeActions>({
  capabilities: {
    canEdit: false,
    canUseAI: false,
    canDragNodes: false,
    canConnectNodes: false,
    canAddNodes: false,
    canMutateNode: false,
    canGenerate: false,
    canUpload: false,
    canPromote: false,
  },
  onTextChange: noop,
  onRunNode: noop,
  onCancelNode: noop,
  onOpenInspector: noop,
  onOpenPromote: noop,
  onTriggerUpload: noop,
  onDuplicateNode: noop,
  onDeleteNode: noop,
  onPreviewImage: noop,
  onResizeNode: noop,
  onQuickAddFromPort: noop,
  canConnectFrom: () => false,
  onUpdateGroup: noop,
  onRunGroup: noop,
  onStopGroupRun: noop,
  onSaveGroupAsWorkflow: noop,
  onUngroup: noop,
  onDeleteGroupWithMembers: noop,
})

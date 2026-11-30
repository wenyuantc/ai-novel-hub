import { createContext } from 'react'
import type { Node } from '@xyflow/react'
import type { CanvasCapabilities, NodeTaskState } from './taskState'
import type { CanvasNode } from './types'

export interface FlowNodeData extends Record<string, unknown> {
  node: CanvasNode
  taskState: NodeTaskState | null
  submitting: boolean
}

export type CanvasFlowNode = Node<FlowNodeData>

export interface CanvasNodeActions {
  capabilities: CanvasCapabilities
  onTextChange: (nodeId: string, text: string) => void
  onRunNode: (nodeId: string) => void
  onCancelNode: (nodeId: string) => void
  onOpenHistory: (nodeId: string) => void
  onOpenPromote: (nodeId: string) => void
  onTriggerUpload: (nodeId: string) => void
  onDuplicateNode: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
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
  onOpenHistory: noop,
  onOpenPromote: noop,
  onTriggerUpload: noop,
  onDuplicateNode: noop,
  onDeleteNode: noop,
})

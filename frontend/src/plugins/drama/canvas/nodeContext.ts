import { createContext } from 'react'
import type { Edge, Node } from '@xyflow/react'
import type { CanvasCapabilities, NodeTaskState } from './taskState'
import type { CanvasAudioSeekRequest } from './reviewTypes'
import type {
  CanvasGroup,
  CanvasNode,
  CanvasNodeSettings,
  CanvasSources,
  EdgeRole,
  GroupColor,
  NodeType,
  ResolvedSheetMeta,
  ScriptShotItem,
} from './types'

export interface FlowNodeData extends Record<string, unknown> {
  node: CanvasNode
  taskState: NodeTaskState | null
  submitting: boolean
  incomingTextCount: number
  incomingImageCount: number
  incomingAudioCount?: number
  incomingVideoCount?: number
  outgoingCount: number
}

export interface GroupFlowNodeData extends Record<string, unknown> {
  group: CanvasGroup
  memberCount: number
  runnableCount: number
  running: boolean
  runProgressText: string
}

export type BusinessFlowNode = Node<FlowNodeData, NodeType>
export type GroupFlowNode = Node<GroupFlowNodeData, 'group'>
export type CanvasFlowNode = BusinessFlowNode | GroupFlowNode

export interface DramaEdgeData extends Record<string, unknown> {
  canEdit: boolean
  targetRunning: boolean
  role: EdgeRole
  sourceKind: 'text' | 'image' | 'audio' | 'video' | null
  targetType: NodeType
  onDeleteEdge: (sourceId: string, targetId: string) => void
  onChangeEdgeRole: (sourceId: string, targetId: string, role: EdgeRole) => void
}

export type CanvasFlowEdge = Edge<DramaEdgeData, 'drama'>

export interface CanvasNodeActions {
  capabilities: CanvasCapabilities
  canComment: boolean
  audioSeekRequest?: CanvasAudioSeekRequest | null
  onOpenVideoReview: (nodeId: string) => void
  onOpenComments: (nodeId?: string) => void
  onAddAudioComment: (nodeId: string, timecodeMs: number) => void
  sources?: CanvasSources | null
  onTextChange: (nodeId: string, text: string) => void
  onSettingsChange: (nodeId: string, settings: CanvasNodeSettings) => void
  onSetCurrentResult: (nodeId: string, resultId: number | null) => void
  onExtractFrame: (nodeId: string, position: 'first' | 'last', spawnNextVideo: boolean) => void
  onUpdateScriptShots: (nodeId: string, shots: ScriptShotItem[]) => Promise<void>
  onGenerateGrid: (nodeId: string, cols: 2 | 3, rows: 2 | 3) => void
  onSplitGrid: (nodeId: string, cols: 2 | 3, rows: 2 | 3) => void
  onSplitSheet: (nodeId: string, meta: ResolvedSheetMeta) => void
  onExpandShots: (nodeId: string, includeAudio: boolean) => void
  onOpenEpisodeWriteback: (nodeId: string) => void
  onOpenImageStudio: (nodeId: string, mediaObjectId: string) => void
  onOpenDirectorRig: (nodeId: string) => void
  onOpenStage3DModal: (nodeId: string, initialCameraId?: string | null) => void
  onOpenLightingModal: (nodeId: string) => void
  onOpenCharacterSheet: (nodeId: string) => void
  onOpenVideoErase: (nodeId: string) => void
  onOpenVideoEnhance: (nodeId: string) => void
  onOpenVideoLipSync: (nodeId: string) => void
  onOpenMotionBrush: (nodeId: string) => void
  onAddAudioToTimeline: (nodeId: string) => void
  onRunNode: (nodeId: string) => void
  onCancelNode: (nodeId: string) => void
  onOpenInspector: (nodeId: string) => void
  onOpenPromote: (nodeId: string) => void
  onTriggerUpload: (nodeId: string) => void
  onDuplicateNode: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
  onPreviewImage: (objectId: string, title: string, nodeId?: string, resultId?: number | null) => void
  onResizeNode: (nodeId: string, rect: { width: number; height: number; x?: number; y?: number }) => void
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
  canComment: false,
  audioSeekRequest: null,
  onOpenVideoReview: noop,
  onOpenComments: noop,
  onAddAudioComment: noop,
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
  onSettingsChange: noop,
  onSetCurrentResult: noop,
  onExtractFrame: noop,
  onUpdateScriptShots: async () => {},
  onGenerateGrid: noop,
  onSplitGrid: noop,
  onSplitSheet: noop,
  onExpandShots: noop,
  onOpenEpisodeWriteback: noop,
  onOpenImageStudio: noop,
  onOpenDirectorRig: noop,
  onOpenStage3DModal: noop,
  onOpenLightingModal: noop,
  onOpenCharacterSheet: noop,
  onOpenVideoErase: noop,
  onOpenVideoEnhance: noop,
  onOpenVideoLipSync: noop,
  onOpenMotionBrush: noop,
  onAddAudioToTimeline: noop,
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

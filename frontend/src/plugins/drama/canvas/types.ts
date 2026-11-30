/** 短剧无限创作画布前端类型定义，与后端 canvas_schemas.py 一一对应。 */

export type NodeType = 'text' | 'image' | 'video'
export type RefType = 'look' | 'scene' | 'prop' | 'shot'
export type GroupColor = 'default' | 'blue' | 'green' | 'amber' | 'purple' | 'rose'
export type ResultStatus = 'pending' | 'generating' | 'ready' | 'failed' | 'cancelled'
export type ResultSource = 'generated' | 'uploaded'
export type ImageAspectRatio = '1:1' | '16:9' | '9:16' | '4:3' | '3:4'
export type VideoAspectRatio = '16:9' | '9:16' | '1:1'
export type VideoResolution = '480p' | '720p' | '1080p'

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasNodeSettings {
  aspect_ratio?: ImageAspectRatio | VideoAspectRatio
  duration_seconds?: number
  resolution?: VideoResolution
  ai_config_id?: number
}

export interface CanvasSummary {
  id: number
  series_id: number
  name: string
  revision: number
  node_count: number
  created_at: string
  updated_at: string
}

export interface CanvasResult {
  id: number
  node_id: string
  kind: NodeType
  text: string
  media_object_id: string | null
  poster_object_id: string | null
  duration_ms: number | null
  job_id: string | null
  task_id: number | null
  status: ResultStatus
  params: Record<string, unknown>
  error_message: string
  source: ResultSource
  created_at: string
  updated_at: string
}

export interface CanvasRef {
  ref_type: RefType
  ref_id: number
  deleted: boolean
  title: string
  subtitle: string
  prompt: string
  media_object_id: string | null
  poster_object_id: string | null
  duration_ms: number | null
  episode_id: number | null
}

export interface CanvasGroup {
  id: string
  canvas_id: number
  title: string
  color: GroupColor
  x: number
  y: number
  width: number
  height: number
  created_at: string
  updated_at: string
}

export interface CanvasNode {
  id: string
  canvas_id: number
  group_id: string | null
  type: NodeType
  x: number
  y: number
  width: number | null
  height: number | null
  ref_type: RefType | null
  ref_id: number | null
  text: string
  settings: CanvasNodeSettings
  current_result_id: number | null
  current_result: CanvasResult | null
  latest_result: CanvasResult | null
  result_count: number
  reference: CanvasRef | null
  created_at: string
  updated_at: string
}

export interface CanvasEdge {
  source_id: string
  target_id: string
}

export interface CanvasDetail {
  id: number
  series_id: number
  project_id: number
  name: string
  viewport: CanvasViewport
  revision: number
  groups: CanvasGroup[]
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  created_at: string
  updated_at: string
}

export type CanvasOp =
  | {
      op: 'add_group'
      id: string
      title?: string
      color?: GroupColor
      x: number
      y: number
      width: number
      height: number
    }
  | {
      op: 'update_group'
      id: string
      title?: string
      color?: GroupColor
      x?: number
      y?: number
      width?: number
      height?: number
    }
  | { op: 'delete_group'; id: string }
  | {
      op: 'add_node'
      id: string
      type: NodeType
      x: number
      y: number
      width?: number | null
      height?: number | null
      group_id?: string | null
      ref_type?: RefType | null
      ref_id?: number | null
      text?: string
      settings?: CanvasNodeSettings
    }
  | {
      op: 'update_node'
      id: string
      x?: number
      y?: number
      width?: number | null
      height?: number | null
      group_id?: string | null
      text?: string
      settings?: CanvasNodeSettings
    }
  | { op: 'delete_node'; id: string }
  | { op: 'add_edge'; source_id: string; target_id: string }
  | { op: 'delete_edge'; source_id: string; target_id: string }
  | { op: 'set_viewport'; x: number; y: number; zoom: number }
  | { op: 'set_current_result'; node_id: string; result_id: number | null }

export interface CanvasSourceLook {
  id: number
  character_id: number
  character_name: string
  name: string
  is_default: boolean
  image_prompt: string
  media_object_id: string | null
}

export interface CanvasSourceScene {
  id: number
  location: string
  time_of_day: string
  image_prompt: string
  media_object_id: string | null
}

export interface CanvasSourceProp {
  id: number
  name: string
  category: string
  image_prompt: string
  media_object_id: string | null
}

export interface CanvasSourceShot {
  id: number
  episode_id: number
  episode_number: number
  episode_title: string
  position: number
  title: string
  video_prompt: string
  media_object_id: string | null
  poster_object_id: string | null
  duration_ms: number | null
}

export interface CanvasSources {
  looks: CanvasSourceLook[]
  scenes: CanvasSourceScene[]
  props: CanvasSourceProp[]
  shots: CanvasSourceShot[]
}

export interface CanvasUpstreamImageItem {
  node_id: string
  media_object_id: string
  ref_type: RefType | null
  title: string
}

export interface CanvasUnreadyNodeItem {
  node_id: string
  code: string
  reason: string
}

export interface CanvasInputsPreview {
  node_id: string
  node_type: NodeType
  upstream_texts: string[]
  instruction: string
  prompt: string
  image_nodes: CanvasUpstreamImageItem[]
  dropped_image_nodes: CanvasUpstreamImageItem[]
  unready_nodes: CanvasUnreadyNodeItem[]
  max_reference_images: number | null
}

export interface CanvasPromoteResult {
  target_type: RefType
  target_id: number
  asset_image_id: number | null
  shot_video_id: number | null
  media_object_id: string
  poster_object_id: string | null
}

export interface CanvasOpIssue {
  op: CanvasOp
  reason: string
  kind: 'dropped' | 'conflict'
}

export interface CanvasReplayResult {
  replayedCanvas: CanvasDetail
  validOps: CanvasOp[]
  droppedOps: CanvasOpIssue[]
  conflicts: CanvasOpIssue[]
  redundantCount: number
  canAutoReplay: boolean
}

export interface CanvasConflictState {
  serverCanvas: CanvasDetail
  localCanvas: CanvasDetail
  pendingOps: CanvasOp[]
  replay: CanvasReplayResult
}

export interface CanvasWorkflowGroupItem {
  key: string
  title: string
  color: GroupColor
  x: number
  y: number
  width: number
  height: number
}

export interface CanvasWorkflowNodeItem {
  key: string
  type: NodeType
  x: number
  y: number
  width?: number | null
  height?: number | null
  text: string
  settings: CanvasNodeSettings
  group_key: string | null
}

export interface CanvasWorkflowEdgeItem {
  source_key: string
  target_key: string
}

export interface CanvasWorkflowGraph {
  nodes: CanvasWorkflowNodeItem[]
  edges: CanvasWorkflowEdgeItem[]
  groups: CanvasWorkflowGroupItem[]
}

export interface CanvasWorkflow {
  id: number
  name: string
  description: string
  graph: CanvasWorkflowGraph
  node_count: number
  edge_count: number
  group_count: number
  created_at: string
  updated_at: string
}

export interface CanvasWorkflowPreset {
  id: string
  name: string
  description: string
  graph: CanvasWorkflowGraph
}

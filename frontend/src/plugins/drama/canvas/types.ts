/** 短剧无限创作画布前端类型定义，与后端 canvas_schemas.py 一一对应。 */

import type { Task } from '../../../api/types'
import type { Stage3DSettings } from './stage3d/types'

export type ResultKind = 'text' | 'image' | 'video' | 'audio' | 'script'
export type NodeType = ResultKind | 'note' | 'stage3d'
export type RefType = 'look' | 'scene' | 'prop' | 'shot'
export type EdgeRole =
  | 'default'
  | 'first_frame'
  | 'last_frame'
  | 'reference'
  | 'audio'
  | 'motion_ref'
  | 'style_ref'
export type GroupColor = 'default' | 'blue' | 'green' | 'amber' | 'purple' | 'rose'
export type NoteColor = GroupColor
export type CanvasCommentTargetType = 'canvas' | 'image' | 'video' | 'audio' | 'node'
export type CanvasCommentStatus = 'all' | 'unresolved' | 'resolved'
export type ResultStatus = 'pending' | 'generating' | 'ready' | 'failed' | 'cancelled'
export type ResultSource = 'generated' | 'uploaded' | 'extracted' | 'edited' | 'rendered'
export type CandidateCount = 1 | 2 | 4
export type ImageEditMode = 'inpaint' | 'outpaint' | 'upscale' | 'remove_bg' | 'camera_angle' | 'lighting'
export type CharacterSheetMode = 'turnaround_3view' | 'expression_2x2'
export type LightingPresetKey = 'custom' | 'rembrandt' | 'butterfly' | 'cyber_neon' | 'golden_hour' | 'low_key'
export type LightingContrastRatio = '1:1' | '2:1' | '4:1' | '8:1' | '16:1'
export type LightingGelColor = 'none' | 'warm_amber' | 'cool_blue' | 'cyan' | 'magenta' | 'red' | 'emerald'
export type ShotSizeKey = 'extreme_wide' | 'wide' | 'medium' | 'close_up' | 'extreme_close_up'
export type FocalLengthKey = '24mm' | '35mm' | '50mm' | '85mm'
export type ImageAspectRatio = '1:1' | '16:9' | '9:16' | '4:3' | '3:4'
export type VideoAspectRatio = '16:9' | '9:16' | '1:1'
export type VideoResolution = '480p' | '720p' | '1080p'
export type SubtitlePosition = 'bottom' | 'middle' | 'top'
export type VideoEraseMode = 'ffmpeg_delogo' | 'external_api'
export type VideoNodeMode = 'generate' | 'lip_sync'
export type AudioNodeMode = 'tts' | 'bgm' | 'sfx'
export type LipSyncSyncMode = 'cut_off' | 'loop' | 'bounce' | 'silence'
export type VideoCameraPreset =
  | 'none'
  | 'simple'
  | 'down_back'
  | 'forward_up'
  | 'right_turn_forward'
  | 'left_turn_forward'
export type VideoQualityMode = 'std' | 'pro'
export type CharacterOrientation = 'video' | 'image'

export interface CanvasCameraControlSettings {
  preset: VideoCameraPreset
  horizontal?: number | null
  vertical?: number | null
  pan?: number | null
  tilt?: number | null
  roll?: number | null
  zoom?: number | null
}

export interface CanvasMotionBrushStroke {
  radius: number
  points: Array<[number, number]>
}

export interface CanvasMotionBrushPoint {
  x: number
  y: number
  cp_in?: [number, number] | null
  cp_out?: [number, number] | null
}

export interface CanvasMotionBrushRegion {
  id: string
  color_index: number
  mask_strokes: CanvasMotionBrushStroke[]
  trajectory: CanvasMotionBrushPoint[]
}

export interface CanvasMotionBrushSettings {
  regions: CanvasMotionBrushRegion[]
  static_strokes?: CanvasMotionBrushStroke[]
}

export interface CanvasFaceBox {
  x: number
  y: number
  w: number
  h: number
}

export interface CanvasLipSyncSettings {
  face_box?: CanvasFaceBox | null
  start_ms?: number | null
  end_ms?: number | null
  sync_mode?: LipSyncSyncMode
}

export interface CanvasLightSource {
  enabled: boolean
  azimuth: number
  elevation: number
  intensity: number
  kelvin: number
  gel: LightingGelColor
}

export interface CanvasLightingSettings {
  preset: LightingPresetKey
  contrast_ratio: LightingContrastRatio
  ambient_kelvin: number
  key: CanvasLightSource
  fill: CanvasLightSource
  rim: CanvasLightSource
  keep_subject: boolean
}

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasNodeSettings {
  title?: string
  color?: NoteColor
  aspect_ratio?: ImageAspectRatio | VideoAspectRatio
  duration_seconds?: number
  resolution?: VideoResolution
  ai_config_id?: number
  candidate_count?: CandidateCount
  grid_cols?: 2 | 3
  grid_rows?: 1 | 2 | 3
  sheet_mode?: CharacterSheetMode
  lighting?: CanvasLightingSettings
  voice?: string
  speed?: number
  emotion?: string
  audio_mode?: AudioNodeMode
  instrumental?: boolean
  style_tags?: string[]
  prompt_influence?: number
  loop?: boolean
  shot_count?: number
  generate_audio?: boolean
  video_mode?: VideoNodeMode
  lip_sync?: CanvasLipSyncSettings
  stage3d?: Stage3DSettings
  inject_spatial_prompt?: boolean
  camera_control?: CanvasCameraControlSettings
  motion_strength?: number
  video_quality_mode?: VideoQualityMode
  negative_prompt?: string
  character_orientation?: CharacterOrientation
  subject_binding?: boolean
  motion_brush?: CanvasMotionBrushSettings
}

export interface ResolvedSheetMeta {
  sheetType: CharacterSheetMode
  cols: 2 | 3
  rows: 1 | 2
  panelLabels: string[]
  resultId: number
}

export interface CanvasTimelineClip {
  id: string
  node_id: string
  trim_start_ms?: number
  trim_end_ms?: number | null
  mute?: boolean
  transition?: 'cut' | 'fade' | 'dissolve'
  transition_ms?: number
}

export interface CanvasTimelineAudioTrack {
  id: string
  node_id: string
  track_type?: 'voiceover' | 'bgm' | 'sfx'
  offset_ms?: number
  volume?: number
  fade_in_ms?: number
  fade_out_ms?: number
  loop?: boolean
}

export interface CanvasSubtitleStyle {
  font_size: number
  color: string
  outline_color: string
  position: SubtitlePosition
  margin_v: number
  bg_opacity: number
}

/** 默认字段可省略；保存时由后端补全，兼容旧备份中未填写的样式。 */
export interface CanvasTimelineSubtitle extends Partial<CanvasSubtitleStyle> {
  id: string
  text: string
  start_ms: number
  end_ms: number
  speaker?: string
}

export interface CanvasTimeline {
  clips: CanvasTimelineClip[]
  audio_tracks: CanvasTimelineAudioTrack[]
  subtitles: CanvasTimelineSubtitle[]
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
  kind: ResultKind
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
  batch_results?: CanvasResult[]
  result_count: number
  is_stale?: boolean
  stale_reason?: string
  reference: CanvasRef | null
  created_at: string
  updated_at: string
}

export interface CanvasEdge {
  source_id: string
  target_id: string
  role?: EdgeRole
}

export interface CanvasDetail {
  id: number
  series_id: number
  project_id: number
  name: string
  viewport: CanvasViewport
  timeline?: CanvasTimeline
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
  | { op: 'add_edge'; source_id: string; target_id: string; role?: EdgeRole }
  | { op: 'update_edge'; source_id: string; target_id: string; role: EdgeRole }
  | { op: 'delete_edge'; source_id: string; target_id: string }
  | { op: 'set_viewport'; x: number; y: number; zoom: number }
  | { op: 'set_timeline'; timeline: CanvasTimeline }
  | { op: 'set_current_result'; node_id: string; result_id: number | null }

/** 画布审片批注的持久化字段；署名快照保留，身份和媒体引用可因删除或导入为空。 */
export interface CanvasCommentReply {
  id: number
  canvas_id: number
  node_id: string | null
  result_id: number | null
  parent_id: number | null
  target_type: CanvasCommentTargetType
  anchor_x: number | null
  anchor_y: number | null
  timecode_ms: number | null
  body: string
  author_id: number | null
  author_name: string
  operation_id: string | null
  resolved: boolean
  resolved_by_id: number | null
  resolved_by_name: string | null
  resolved_at: string | null
  created_at: string
  updated_at: string
}

export interface CanvasCommentThread extends CanvasCommentReply {
  replies: CanvasCommentReply[]
  result_outdated: boolean
}

export interface CanvasCommentList {
  items: CanvasCommentThread[]
  unresolved_count: number
  total_count: number
}

export interface CanvasCommentReplyCreateRequest {
  body: string
  operation_id?: string | null
}

export interface CanvasCommentCreateRequest extends CanvasCommentReplyCreateRequest {
  target_type: CanvasCommentTargetType
  node_id?: string | null
  result_id?: number | null
  anchor_x?: number | null
  anchor_y?: number | null
  timecode_ms?: number | null
}

export interface CanvasCommentPatchRequest {
  resolved: boolean
}

export interface CanvasCommentListQuery {
  status?: CanvasCommentStatus
  target_type?: CanvasCommentTargetType
  node_id?: string
}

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

export interface CanvasSourceEpisode {
  id: number
  number: number
  title: string
  shot_count: number
  text: string
}

export interface CanvasSourceChapter {
  id: number
  chapter_no: number
  title: string
  text: string
}

export interface CanvasSourceCharacter {
  id: number
  name: string
  default_look_id: number | null
  media_object_id: string | null
}

export interface CanvasSources {
  characters?: CanvasSourceCharacter[]
  looks: CanvasSourceLook[]
  scenes: CanvasSourceScene[]
  props: CanvasSourceProp[]
  shots: CanvasSourceShot[]
  episodes?: CanvasSourceEpisode[]
  chapters?: CanvasSourceChapter[]
}

export interface CanvasStage3DRenderOut {
  canvas: CanvasDetail
  node: CanvasNode
  result: CanvasResult
}

export interface ScriptShotItem {
  index: number
  title: string
  shot_size: string
  camera_move: string
  visual_prompt: string
  video_prompt: string
  dialogue: string
  duration_seconds: number
}

export interface CanvasGenerateGridOut {
  grid_node_id: string
  cols: number
  rows: number
  prompt: string
  task_id: number | null
  task_key: string | null
  canvas: CanvasDetail
}

export interface CanvasSplitGridOut {
  group_id: string
  image_node_ids: string[]
  video_node_ids: string[]
  warnings?: string[]
  canvas: CanvasDetail
}

export interface CanvasExpandShotsOut {
  group_id: string
  created_node_ids: string[]
  canvas: CanvasDetail
}

export interface CanvasWritebackEpisodeShotsOut {
  episode_id: number
  created_shot_ids: number[]
  total_shots: number
}

export interface CanvasImageEditRequest {
  mode: ImageEditMode
  prompt?: string
  result_id?: number | null
  output_mode?: 'new_version' | 'new_node'
  ai_config_id?: number | null
  expected_config_instance_key?: string | null
  aspect_ratio?: ImageAspectRatio
  mask_data_url?: string
  pad_left?: number
  pad_right?: number
  pad_top?: number
  pad_bottom?: number
  yaw?: number
  pitch?: number
  shot_size?: ShotSizeKey
  focal?: FocalLengthKey
  keep_subject?: boolean
  lighting?: CanvasLightingSettings
  /** 处理引擎：仅 upscale / remove_bg 可为 tool（专有图像后处理模型，ai_config_id 指向 image_tool 配置）；默认 model */
  engine?: ImageEditEngine
  /** 超分倍率（仅 upscale，默认 2） */
  scale?: UpscaleScale
  /** 超分保真度 0–1（仅 upscale）；null / 省略 = 服务或模型默认 */
  fidelity?: number | null
  /** Inpaint 蒙版羽化半径（仅 inpaint，0–64px，默认 0 = 硬边） */
  feather_px?: number
}

/** 图像精修处理引擎：model = 图片生成模型重绘（现状）；tool = 专有图像后处理模型 */
export type ImageEditEngine = 'model' | 'tool'
export type UpscaleScale = 2 | 4

export interface CanvasImageEditOut {
  node_id: string
  task_id: number
  task_key: string
  mode: ImageEditMode
  task?: Task | null
  canvas: CanvasDetail | null
}

export type SegmentPromptKind = 'point' | 'box'

export interface CanvasSegmentPointPrompt {
  type: 'point'
  x: number
  y: number
  label: 0 | 1
}

export interface CanvasSegmentBoxPrompt {
  type: 'box'
  x: number
  y: number
  w: number
  h: number
}

export type CanvasSegmentPrompt = CanvasSegmentPointPrompt | CanvasSegmentBoxPrompt

export interface CanvasImageSegmentModel {
  id: number
  name: string
  provider: string
  model: string
  instance_key: string
  prompts: SegmentPromptKind[]
  is_default: boolean
}

export interface CanvasImageSegmentCapabilities {
  available: boolean
  default_config_id: number | null
  using_owner_default: boolean
  prompts: SegmentPromptKind[]
  models: CanvasImageSegmentModel[]
}

export interface CanvasImageSegmentRequest {
  prompts: CanvasSegmentPrompt[]
  result_id?: number | null
  ai_config_id?: number | null
  expected_config_instance_key?: string | null
}

export interface CanvasImageSegmentOut {
  mask_data_url: string
  width: number
  height: number
  input_downscaled: boolean
  model_source: 'actor' | 'owner'
}

export interface CanvasCharacterSheetRequest {
  sheet_type: CharacterSheetMode
  result_id?: number | null
  prompt?: string
  expressions?: [string, string, string, string] | null
  aspect_ratio?: ImageAspectRatio
  output_mode?: 'new_node' | 'new_version'
  ai_config_id?: number | null
  expected_config_instance_key?: string | null
}

export interface CanvasCharacterSheetOut {
  node_id: string
  sheet_type: CharacterSheetMode
  cols: 2 | 3
  rows: 1 | 2
  panel_labels: string[]
  task_id: number
  task_key: string
  task: Task
  canvas: CanvasDetail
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

export interface CanvasUpstreamAudioItem {
  node_id: string
  media_object_id: string
  duration_ms: number | null
  title: string
}

export interface CanvasUpstreamVideoItem {
  node_id: string
  media_object_id: string
  duration_ms: number | null
  title: string
}

export interface CanvasInputsPreview {
  node_id: string
  node_type: NodeType
  upstream_texts: string[]
  spatial_prompts?: string[]
  instruction: string
  prompt: string
  first_frame_node?: CanvasUpstreamImageItem | null
  last_frame_node?: CanvasUpstreamImageItem | null
  image_nodes: CanvasUpstreamImageItem[]
  dropped_image_nodes: CanvasUpstreamImageItem[]
  audio_nodes?: CanvasUpstreamAudioItem[]
  video_nodes?: CanvasUpstreamVideoItem[]
  unready_nodes: CanvasUnreadyNodeItem[]
  max_reference_images: number | null
}

export interface CanvasExtractFrameOut {
  image_node_id: string
  video_node_id: string | null
  media_object_id: string
  predicted_prompt: string
  canvas: CanvasDetail
}

export interface CanvasPromoteResult {
  target_type: RefType
  target_id: number
  asset_image_id: number | null
  shot_video_id: number | null
  media_object_id: string
  poster_object_id: string | null
  is_selected?: boolean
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
  role?: EdgeRole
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

export interface CanvasExportRecord {
  id: number
  canvas_id: number
  task_id: number | null
  status: 'pending' | 'processing' | 'ready' | 'failed'
  params: Record<string, unknown>
  media_object_id: string | null
  duration_ms: number | null
  error_message: string
  created_at: string
  updated_at: string
}

export interface CanvasExportCreateRequest {
  subtitles?: CanvasTimelineSubtitle[] | null
  clips?: CanvasTimelineClip[] | null
  audio_tracks?: CanvasTimelineAudioTrack[] | null
  resolution?: VideoResolution | null
  aspect_ratio?: VideoAspectRatio | null
}


export interface VideoEraseRegion {
  x: number
  y: number
  w: number
  h: number
}

export interface CanvasVideoEraseRequest {
  mode?: VideoEraseMode
  regions: VideoEraseRegion[]
  result_id?: number | null
  output_mode?: 'new_version' | 'new_node'
  start_ms?: number | null
  end_ms?: number | null
  ai_config_id?: number | null
  expected_config_instance_key?: string | null
  mask_data_url?: string | null
}

export interface CanvasVideoEraseCapabilities {
  ffmpeg_delogo: boolean
  deployment_external_api: boolean
  supports_openai_compat_config: boolean
}


/** 后端保留的业务响应结构；当前擦除POST实际返回通用Task。 */
export interface CanvasVideoEraseOut {
  node_id: string
  task_id: number
  task_key: string
  mode: VideoEraseMode
  canvas: CanvasDetail | null
}

export interface CanvasVideoLipSyncRequest {
  audio_node_id?: string | null
  audio_result_id?: number | null
  source_video_node_id?: string | null
  source_result_id?: number | null
  output_mode?: 'new_version' | 'new_node'
  face_box?: CanvasFaceBox | null
  start_ms?: number | null
  end_ms?: number | null
  sync_mode?: LipSyncSyncMode
  ai_config_id?: number | null
  expected_config_instance_key?: string | null
}

export interface CanvasVideoLipSyncOut {
  canvas: CanvasDetail
  task: Task
  node: CanvasNode
  result: CanvasResult
}

export interface CanvasVideoLipSyncCapabilities {
  available: boolean
  provider: string | null
  input_transport: 'signed_url' | 'multipart_upload' | 'auto' | null
  supports_face_box: boolean
  supports_time_range: boolean
  supports_sync_mode: boolean
  supported_sync_modes: LipSyncSyncMode[]
  max_video_seconds: number | null
  has_public_media_url: boolean
}

export interface CanvasVideoCapabilities {
  available: boolean
  provider: string | null
  supports_first_frame: boolean
  supports_last_frame: boolean
  max_images: number
  max_videos: number
  max_audios: number
  allowed_durations: number[]
  aspect_ratios: string[]
  resolutions: string[]
  supports_motion_ref: boolean
  supports_style_ref: boolean
  supports_camera_control: boolean
  camera_presets: VideoCameraPreset[]
  supports_motion_strength: boolean
  supports_quality_mode: boolean
  supports_negative_prompt: boolean
  supports_character_orientation: boolean
  supports_subject_binding: boolean
  supports_motion_brush: boolean
  has_public_media_url: boolean
}

export type VideoEnhanceOperation = 'upscale' | 'interpolate'
export type VideoEnhanceEngine = 'local_ffmpeg' | 'video_tool'
export type VideoEnhanceResolution = '1080p' | '4k'

export interface CanvasVideoEnhanceRequest {
  operation: VideoEnhanceOperation
  engine: VideoEnhanceEngine
  target_resolution?: VideoEnhanceResolution | null
  target_fps?: 60 | null
  fidelity?: number | null
  result_id?: number | null
  output_mode?: 'new_version' | 'new_node'
  ai_config_id?: number | null
  expected_config_instance_key?: string | null
}

export interface CanvasVideoEnhanceToolSlot {
  available: boolean
  provider: string | null
  input_transport: 'signed_url' | 'multipart_upload' | 'auto' | null
  upscale_resolutions: VideoEnhanceResolution[]
  interpolate_fps: number[]
  supports_fidelity: boolean
  max_video_seconds: number | null
}

export interface CanvasVideoEnhanceCapabilities {
  local_ffmpeg_available: boolean
  local_ffmpeg_max_duration_seconds: number
  max_source_video_mb: number
  has_public_media_url: boolean
  upscale_tool: CanvasVideoEnhanceToolSlot
  interpolate_tool: CanvasVideoEnhanceToolSlot
}

export interface CanvasVideoEnhanceOut {
  canvas: CanvasDetail
  task: Task
  node: CanvasNode
  result: CanvasResult
}

export type CanvasCollabRole = 'owner' | 'editor' | 'viewer'

export type CanvasCollabConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline'

export interface CanvasCollabMember {
  user_id: number
  username: string
  role: CanvasCollabRole
  can_edit: boolean
  color_index: number
  focus_node_id: string | null
  connection_count: number
}

export interface CanvasSoftLockItem {
  connection_id: string
  user_id: number
  username: string
  color_index: number
  field?: string | null
}

export interface CanvasRemoteCursor {
  connection_id: string
  user_id: number
  username: string
  color_index: number
  x: number
  y: number
  updated_at: number
}

export interface CanvasDragPreviewItem {
  id: string
  x: number
  y: number
  width?: number
  height?: number
}

export interface CanvasRemoteDragPreview {
  connection_id: string
  user_id: number
  username: string
  color_index: number
  nodes: CanvasDragPreviewItem[]
  groups: CanvasDragPreviewItem[]
  updated_at: number
}

export interface CanvasOpsCommittedEvent {
  type: 'ops_committed'
  canvas_id: number
  from_revision: number
  revision: number
  actor_id: number
  actor_name: string
  client_id: string | null
  ops: CanvasOp[]
  stale_map: Record<string, [boolean, string]> | null
}

export type CanvasChangedReason = 'canvas_meta' | 'structure' | 'result' | 'task' | 'comments' | 'deleted'

export interface CanvasChangedEvent {
  type: 'canvas_changed'
  canvas_id: number
  revision: number
  reason: CanvasChangedReason
  actor_id: number | null
  client_id: string | null
  node_ids: string[]
  name?: string
  task?: {
    id: number | null
    kind: string
    status: string
  }
}

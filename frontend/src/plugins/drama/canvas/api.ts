import { ApiError, api, request, type RequestOptions } from '../../../api/client'
import type { Task } from '../../../api/types'
import { dramaActorRequest, dramaWrite } from '../write'
import type { CanvasModelIds, CanvasModelSlot } from './canvasModels'
import type {
  CandidateCount,
  CanvasCharacterSheetOut,
  CanvasCharacterSheetRequest,
  CanvasCommentCreateRequest,
  CanvasCommentList,
  CanvasCommentListQuery,
  CanvasCommentPatchRequest,
  CanvasCommentReply,
  CanvasCommentReplyCreateRequest,
  CanvasCommentThread,
  CanvasDetail,
  CanvasExpandShotsOut,
  CanvasExportCreateRequest,
  CanvasExportRecord,
  CanvasExtractFrameOut,
  CanvasGenerateGridOut,
  CanvasImageEditOut,
  CanvasImageEditRequest,
  CanvasImageSegmentCapabilities,
  CanvasImageSegmentOut,
  CanvasImageSegmentRequest,
  CanvasInputsPreview,
  CanvasOp,
  CanvasPromoteResult,
  CanvasResult,
  CanvasSources,
  CanvasSplitGridOut,
  CanvasStage3DRenderOut,
  CanvasSummary,
  CanvasVideoCapabilities,
  CanvasVideoEnhanceCapabilities,
  CanvasVideoEnhanceOut,
  CanvasVideoEnhanceRequest,
  CanvasVideoEraseCapabilities,
  CanvasVideoEraseRequest,
  CanvasVideoLipSyncCapabilities,
  CanvasVideoLipSyncOut,
  CanvasVideoLipSyncRequest,
  CanvasWorkflow,
  CanvasWorkflowGraph,
  CanvasWritebackEpisodeShotsOut,
  ImageAspectRatio,
  RefType,
  ScriptShotItem,
} from './types'
import type {
  Stage3DRenderMeta,
  Stage3DVideoCapabilities,
  Stage3DVideoRenderMeta,
} from './stage3d/types'

const BASE = '/plugins/drama'

export function isStaleRevisionError(err: unknown): err is ApiError & {
  body: { code: 'stale_revision'; canvas: CanvasDetail }
} {
  if (!(err instanceof ApiError) || err.status !== 409 || !err.body) return false
  return err.body.code === 'stale_revision' && typeof err.body.canvas === 'object' && err.body.canvas !== null
}

export const canvasApi = {
  list: (seriesId: number) => api.get<CanvasSummary[]>(`${BASE}/series/${seriesId}/canvases`),

  create: (seriesId: number, name: string) =>
    dramaWrite<CanvasSummary>(`${BASE}/series/${seriesId}/canvases`, {
      method: 'POST',
      body: { name },
    }),

  get: (canvasId: number) => api.get<CanvasDetail>(`${BASE}/canvases/${canvasId}`),

  rename: (canvasId: number, name: string, revision?: number) =>
    dramaWrite<CanvasSummary>(`${BASE}/canvases/${canvasId}`, {
      method: 'PATCH',
      body: revision === undefined ? { name } : { name, revision },
    }),

  remove: (canvasId: number) =>
    dramaWrite<void>(`${BASE}/canvases/${canvasId}`, { method: 'DELETE' }),

  getModels: (canvasId: number, isCurrent?: () => boolean) =>
    dramaActorRequest<CanvasModelIds>(`${BASE}/canvases/${canvasId}/models`, {
      method: 'GET',
      isCurrent,
    }),

  setModel: (
    canvasId: number,
    slot: CanvasModelSlot,
    configId: number | null,
    isCurrent?: () => boolean,
    expectedInstance?: string,
  ) =>
    dramaWrite<CanvasModelIds>(`${BASE}/canvases/${canvasId}/models`, {
      method: 'PATCH',
      body: expectedInstance ? { [slot]: configId, expected_instances: { [slot]: expectedInstance } } : { [slot]: configId },
      isCurrent,
    }),

  applyOps: (
    canvasId: number,
    revision: number,
    ops: CanvasOp[],
    isCurrent?: () => boolean,
    clientId?: string | null,
  ) =>
    dramaWrite<CanvasDetail>(`${BASE}/canvases/${canvasId}/ops`, {
      method: 'POST',
      body: clientId ? { revision, ops, client_id: clientId } : { revision, ops },
      isCurrent,
    }),

  sources: (seriesId: number) => api.get<CanvasSources>(`${BASE}/series/${seriesId}/canvas-sources`),

  previewInputs: (canvasId: number, nodeId: string, aiConfigId?: number | null) =>
    api.get<CanvasInputsPreview>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/inputs`, {
      ai_config_id: aiConfigId ?? undefined,
    }),

  runNode: (
    canvasId: number,
    nodeId: string,
    body?: {
      ai_config_id?: number | null
      expected_config_instance_key?: string | null
      count?: CandidateCount
    },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<Task>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/run`, {
      method: 'POST',
      body: body ?? {},
      isCurrent,
    }),

  extractFrame: (
    canvasId: number,
    nodeId: string,
    body?: {
      position?: 'first' | 'last' | number
      spawn_next_video?: boolean
      predict_next_prompt?: boolean
    },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasExtractFrameOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/extract-frame`, {
      method: 'POST',
      body: body ?? { position: 'last', spawn_next_video: true, predict_next_prompt: true },
      isCurrent,
    }),

  videoEraseCapabilities: (canvasId: number) =>
    api.get<CanvasVideoEraseCapabilities>(`${BASE}/canvases/${canvasId}/video-erase/capabilities`),

  eraseVideo: (
    canvasId: number,
    nodeId: string,
    body: CanvasVideoEraseRequest,
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<Task>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/erase-video`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  videoEnhanceCapabilities: (canvasId: number, aiConfigId?: number | null) =>
    api.get<CanvasVideoEnhanceCapabilities>(`${BASE}/canvases/${canvasId}/video-enhance/capabilities`, {
      ai_config_id: aiConfigId ?? undefined,
    }),

  enhanceVideo: (
    canvasId: number,
    nodeId: string,
    body: CanvasVideoEnhanceRequest,
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasVideoEnhanceOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/enhance-video`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  lipSyncCapabilities: (canvasId: number, aiConfigId?: number | null) =>
    api.get<CanvasVideoLipSyncCapabilities>(`${BASE}/canvases/${canvasId}/lip-sync/capabilities`, {
      ai_config_id: aiConfigId ?? undefined,
    }),

  lipSyncVideo: (
    canvasId: number,
    nodeId: string,
    body: CanvasVideoLipSyncRequest,
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasVideoLipSyncOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/lip-sync`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  listComments: async (
    canvasId: number,
    query: CanvasCommentListQuery = {},
    options: Pick<RequestOptions, 'signal' | 'isCurrent'> = {},
  ): Promise<CanvasCommentList> => {
    const isCurrent = () => !options.signal?.aborted && (options.isCurrent?.() ?? true)
    if (!isCurrent()) throw new DOMException('已离开审片页面', 'AbortError')
    const result = await request<CanvasCommentList>(`${BASE}/canvases/${canvasId}/comments`, {
      ...options,
      query: { status: query.status, target_type: query.target_type, node_id: query.node_id },
      isCurrent,
    })
    if (!isCurrent()) throw new DOMException('已离开审片页面', 'AbortError')
    return result
  },

  createComment: (canvasId: number, body: CanvasCommentCreateRequest, isCurrent?: () => boolean) =>
    dramaWrite<CanvasCommentThread>(`${BASE}/canvases/${canvasId}/comments`, {
      method: 'POST', body, isCurrent,
    }),

  createCommentReply: (
    canvasId: number,
    commentId: number,
    body: CanvasCommentReplyCreateRequest,
    isCurrent?: () => boolean,
  ) => dramaWrite<CanvasCommentReply>(`${BASE}/canvases/${canvasId}/comments/${commentId}/replies`, {
    method: 'POST', body, isCurrent,
  }),

  patchComment: (
    canvasId: number,
    commentId: number,
    body: CanvasCommentPatchRequest,
    isCurrent?: () => boolean,
  ) => dramaWrite<CanvasCommentThread>(`${BASE}/canvases/${canvasId}/comments/${commentId}`, {
    method: 'PATCH', body, isCurrent,
  }),

  deleteComment: (canvasId: number, commentId: number, isCurrent?: () => boolean) =>
    dramaWrite<void>(`${BASE}/canvases/${canvasId}/comments/${commentId}`, { method: 'DELETE', isCurrent }),

  listResults: (canvasId: number, nodeId: string) =>
    api.get<CanvasResult[]>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/results`),

  deleteResult: (resultId: number) =>
    dramaWrite<void>(`${BASE}/canvas-results/${resultId}`, { method: 'DELETE' }),

  uploadMedia: (canvasId: number, nodeId: string, file: File, isCurrent?: () => boolean) => {
    const form = new FormData()
    form.append('file', file)
    return dramaWrite<CanvasResult>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/upload`, {
      method: 'POST',
      body: form,
      isCurrent,
    })
  },

  uploadStage3DRender: (
    canvasId: number,
    nodeId: string,
    file: Blob,
    meta: Stage3DRenderMeta,
    isCurrent?: () => boolean,
    signal?: AbortSignal,
  ) => {
    const form = new FormData()
    form.append('file', file, `stage3d-${meta.camera_id}-${meta.channel}.png`)
    form.append('meta', JSON.stringify(meta))
    return dramaWrite<CanvasStage3DRenderOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/stage3d-render`, {
      method: 'POST',
      body: form,
      isCurrent,
      signal,
    })
  },

  uploadStage3DVideoRender: (
    canvasId: number,
    nodeId: string,
    bundle: Blob,
    meta: Stage3DVideoRenderMeta,
    isCurrent?: () => boolean,
    signal?: AbortSignal,
  ) => {
    const form = new FormData()
    form.append('file', bundle, `stage3d-${meta.camera_id}-${meta.channel}.s3df`)
    form.append('meta', JSON.stringify(meta))
    return dramaWrite<CanvasStage3DRenderOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/stage3d-render-video`, {
      method: 'POST',
      body: form,
      isCurrent,
      signal,
    })
  },

  stage3dVideoCapabilities: (canvasId: number) =>
    api.get<Stage3DVideoCapabilities>(`${BASE}/canvases/${canvasId}/stage3d/video-capabilities`),

  videoCapabilities: (canvasId: number, aiConfigId?: number | null) =>
    api.get<CanvasVideoCapabilities>(`${BASE}/canvases/${canvasId}/video/capabilities`, {
      ai_config_id: aiConfigId ?? undefined,
    }),

  promoteResult: (
    canvasId: number,
    nodeId: string,
    body: { target_type: RefType; target_id: number; result_id?: number | null; select?: boolean },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasPromoteResult>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/promote`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  writebackAsset: (
    canvasId: number,
    nodeId: string,
    body: { target_type: 'look' | 'scene' | 'prop'; target_id: number; result_id?: number | null; select?: boolean },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasPromoteResult>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/writeback-asset`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  writebackShot: (
    canvasId: number,
    nodeId: string,
    body: { target_type: 'shot'; target_id: number; result_id?: number | null; select?: boolean },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasPromoteResult>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/writeback-shot`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  writebackEpisodeShots: (
    canvasId: number,
    nodeId: string,
    body: { episode_id: number; mode?: 'append' | 'replace'; shots?: ScriptShotItem[] },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasWritebackEpisodeShotsOut>(
      `${BASE}/canvases/${canvasId}/nodes/${nodeId}/writeback-episode-shots`,
      {
        method: 'POST',
        body,
        isCurrent,
      },
    ),

  updateScriptShots: (
    canvasId: number,
    nodeId: string,
    shots: ScriptShotItem[],
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasDetail>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/script-shots`, {
      method: 'PATCH',
      body: { shots },
      isCurrent,
    }),

  generateGrid: (
    canvasId: number,
    nodeId: string,
    body?: {
      cols?: 2 | 3
      rows?: 2 | 3
      aspect_ratio?: ImageAspectRatio
      ai_config_id?: number | null
      expected_config_instance_key?: string | null
      ref_node_ids?: string[]
      auto_run?: boolean
    },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasGenerateGridOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/generate-grid`, {
      method: 'POST',
      body: body ?? { cols: 3, rows: 3, auto_run: true },
      isCurrent,
    }),

  splitGrid: (
    canvasId: number,
    nodeId: string,
    body?: {
      cols?: 2 | 3
      rows?: 1 | 2 | 3
      result_id?: number | null
      panel_labels?: string[]
      auto_trim_border?: boolean
      trim_margin_ratio?: number
      spawn_videos?: boolean
      script_node_id?: string | null
      group_title?: string
    },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasSplitGridOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/split-grid`, {
      method: 'POST',
      body: body ?? { cols: 3, rows: 3, spawn_videos: true },
      isCurrent,
    }),

  expandShots: (
    canvasId: number,
    nodeId: string,
    body?: { ref_node_ids?: string[]; include_audio?: boolean; group_title?: string },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasExpandShotsOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/expand-shots`, {
      method: 'POST',
      body: body ?? { include_audio: false },
      isCurrent,
    }),

  editImage: (
    canvasId: number,
    nodeId: string,
    body: CanvasImageEditRequest,
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasImageEditOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/edit-image`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  imageSegmentCapabilities: (
    canvasId: number,
    options: Pick<RequestOptions, 'signal' | 'isCurrent'> = {},
  ) =>
    request<CanvasImageSegmentCapabilities>(`${BASE}/canvases/${canvasId}/image-segment/capabilities`, {
      method: 'GET',
      ...options,
    }),

  segmentImage: (
    canvasId: number,
    nodeId: string,
    body: CanvasImageSegmentRequest,
    options: Pick<RequestOptions, 'signal' | 'isCurrent'> = {},
  ) =>
    dramaWrite<CanvasImageSegmentOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/segment-image`, {
      method: 'POST',
      body,
      ...options,
    }),

  generateCharacterSheet: (
    canvasId: number,
    nodeId: string,
    body: CanvasCharacterSheetRequest,
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasCharacterSheetOut>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/character-sheet`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  duplicateNode: (
    canvasId: number,
    nodeId: string,
    body?: { id?: string; x?: number; y?: number },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasDetail>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/duplicate`, {
      method: 'POST',
      body: body ?? {},
      isCurrent,
    }),

  listWorkflows: () => api.get<CanvasWorkflow[]>(`${BASE}/canvas-workflows`),

  createWorkflow: (body: { name: string; description?: string; graph: CanvasWorkflowGraph }) =>
    dramaWrite<CanvasWorkflow>(`${BASE}/canvas-workflows`, {
      method: 'POST',
      body,
    }),

  updateWorkflow: (workflowId: number, body: { name?: string; description?: string }) =>
    dramaWrite<CanvasWorkflow>(`${BASE}/canvas-workflows/${workflowId}`, {
      method: 'PATCH',
      body,
    }),

  deleteWorkflow: (workflowId: number) =>
    dramaWrite<void>(`${BASE}/canvas-workflows/${workflowId}`, {
      method: 'DELETE',
    }),

  listExports: (canvasId: number) => api.get<CanvasExportRecord[]>(`${BASE}/canvases/${canvasId}/exports`),

  createExport: (canvasId: number, body: CanvasExportCreateRequest, isCurrent?: () => boolean) =>
    dramaWrite<Task>(`${BASE}/canvases/${canvasId}/exports`, {
      method: 'POST',
      body,
      isCurrent,
    }),

  deleteExport: (canvasId: number, exportId: number, isCurrent?: () => boolean) =>
    dramaWrite<void>(`${BASE}/canvases/${canvasId}/exports/${exportId}`, {
      method: 'DELETE',
      isCurrent,
    }),
}

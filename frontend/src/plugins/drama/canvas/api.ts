import { ApiError, api } from '../../../api/client'
import type { Task } from '../../../api/types'
import { dramaWrite } from '../write'
import type {
  CanvasDetail,
  CanvasInputsPreview,
  CanvasOp,
  CanvasPromoteResult,
  CanvasResult,
  CanvasSources,
  CanvasSummary,
  CanvasWorkflow,
  CanvasWorkflowGraph,
  RefType,
} from './types'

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

  applyOps: (canvasId: number, revision: number, ops: CanvasOp[], isCurrent?: () => boolean) =>
    dramaWrite<CanvasDetail>(`${BASE}/canvases/${canvasId}/ops`, {
      method: 'POST',
      body: { revision, ops },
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
    body?: { ai_config_id?: number | null; expected_config_instance_key?: string | null },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<Task>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/run`, {
      method: 'POST',
      body: body ?? {},
      isCurrent,
    }),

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

  promoteResult: (
    canvasId: number,
    nodeId: string,
    body: { target_type: RefType; target_id: number; result_id?: number | null },
    isCurrent?: () => boolean,
  ) =>
    dramaWrite<CanvasPromoteResult>(`${BASE}/canvases/${canvasId}/nodes/${nodeId}/promote`, {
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
}

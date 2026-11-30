import type { NodeType, RefType } from './types'

export const DRAMA_CANVAS_REF_MIME = 'application/x-drama-canvas-ref'
export const DRAMA_CANVAS_WORKFLOW_MIME = 'application/x-drama-canvas-workflow'

export interface DragRefPayload {
  ref_type: RefType
  ref_id: number
  type: NodeType
}

export type DragWorkflowPayload =
  | { kind: 'preset'; id: string }
  | { kind: 'custom'; id: number }

export function parseDragRefPayload(dataTransfer: DataTransfer): DragRefPayload | null {
  const raw = dataTransfer.getData(DRAMA_CANVAS_REF_MIME) || dataTransfer.getData('text/plain')
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<DragRefPayload>
    if (
      (parsed.ref_type === 'look' ||
        parsed.ref_type === 'scene' ||
        parsed.ref_type === 'prop' ||
        parsed.ref_type === 'shot') &&
      typeof parsed.ref_id === 'number' &&
      parsed.ref_id > 0 &&
      (parsed.type === 'image' || parsed.type === 'video')
    ) {
      return { ref_type: parsed.ref_type, ref_id: parsed.ref_id, type: parsed.type }
    }
  } catch {
    return null
  }
  return null
}

export function parseDragWorkflowPayload(dataTransfer: DataTransfer): DragWorkflowPayload | null {
  const raw = dataTransfer.getData(DRAMA_CANVAS_WORKFLOW_MIME)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<DragWorkflowPayload>
    if (parsed.kind === 'preset' && typeof parsed.id === 'string' && parsed.id) {
      return { kind: 'preset', id: parsed.id }
    }
    if (parsed.kind === 'custom' && typeof parsed.id === 'number' && parsed.id > 0) {
      return { kind: 'custom', id: parsed.id }
    }
  } catch {
    return null
  }
  return null
}

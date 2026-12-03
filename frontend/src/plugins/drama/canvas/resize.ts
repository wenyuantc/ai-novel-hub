/** 画布节点与分组缩放边界、合法性校验及实时草稿合成纯逻辑（零外部图库运行时依赖，可直接单测）。 */

import type { CanvasFlowNode } from './nodeContext'
import type { CanvasGroup, CanvasNode, CanvasOp, GroupColor, NodeType } from './types'

/** 与后端 canvas_schemas.py `_check_positive_dim` / `_check_finite` 对齐。 */
export const MAX_CANVAS_DIM = 10_000
export const MAX_CANVAS_COORD = 1_000_000

export type ResizableKind = NodeType | 'group'

export interface ResizeBounds {
  minWidth: number
  maxWidth: number
  minHeight: number
  maxHeight: number
}

/** 各节点类型与分组的统一缩放边界，与 canvas.css 最小宽度及后端上限保持一致。 */
export const NODE_RESIZE_BOUNDS: Readonly<Record<ResizableKind, ResizeBounds>> = {
  text: { minWidth: 260, maxWidth: 960, minHeight: 132, maxHeight: 960 },
  image: { minWidth: 260, maxWidth: 1200, minHeight: 180, maxHeight: 1200 },
  video: { minWidth: 260, maxWidth: 1200, minHeight: 190, maxHeight: 1200 },
  script: { minWidth: 320, maxWidth: 1000, minHeight: 240, maxHeight: 1200 },
  audio: { minWidth: 260, maxWidth: 720, minHeight: 200, maxHeight: 720 },
  note: { minWidth: 200, maxWidth: 1000, minHeight: 160, maxHeight: 1000 },
  stage3d: { minWidth: 280, maxWidth: 1000, minHeight: 220, maxHeight: 960 },
  group: { minWidth: 300, maxWidth: MAX_CANVAS_DIM, minHeight: 200, maxHeight: MAX_CANVAS_DIM },
}

export interface NodeResizeRect {
  width: number
  height: number
  x?: number
  y?: number
}

export interface ResizeDraft {
  x?: number
  y?: number
  width?: number
  height?: number
}

export function isValidCanvasDim(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_CANVAS_DIM
}

export function isValidCanvasCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_CANVAS_COORD
}

export function roundCoord(value: number): number {
  return Math.round(value * 100) / 100
}

/** 校验缩放过程中的单帧参数是否有效，拦截未完成测量时算出的 0 / 负数 / 越界值。 */
export function isValidResizeFrame(params: { width: number; height: number; x?: number; y?: number }): boolean {
  if (!isValidCanvasDim(params.width) || !isValidCanvasDim(params.height)) return false
  if (params.x !== undefined && !isValidCanvasCoord(params.x)) return false
  if (params.y !== undefined && !isValidCanvasCoord(params.y)) return false
  return true
}

/** 将正有限尺寸夹紧到节点类型允许区间并取整；非正数或非有限数字返回 null。 */
export function clampResizeDim(value: number, min: number, max: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null
  const upper = Math.min(max, MAX_CANVAS_DIM)
  const lower = Math.max(1, Math.min(min, upper))
  return Math.round(Math.min(upper, Math.max(lower, value)))
}

/** 规范化业务节点缩放提交，保留左/上角缩放带来的坐标变更，过滤非法或无变化的提交。 */
export function buildNodeResizePatch(
  node: Pick<CanvasNode, 'type' | 'x' | 'y' | 'width' | 'height'>,
  rect: NodeResizeRect,
): { x?: number; y?: number; width: number; height: number } | null {
  const bounds = NODE_RESIZE_BOUNDS[node.type]
  const width = clampResizeDim(rect.width, bounds.minWidth, bounds.maxWidth)
  const height = clampResizeDim(rect.height, bounds.minHeight, bounds.maxHeight)
  if (width === null || height === null) return null

  const patch: { x?: number; y?: number; width: number; height: number } = { width, height }
  if (rect.x !== undefined && isValidCanvasCoord(rect.x)) {
    const nextX = roundCoord(rect.x)
    if (Math.abs(nextX - node.x) > 0.01) patch.x = nextX
  }
  if (rect.y !== undefined && isValidCanvasCoord(rect.y)) {
    const nextY = roundCoord(rect.y)
    if (Math.abs(nextY - node.y) > 0.01) patch.y = nextY
  }

  if (
    node.width === patch.width &&
    node.height === patch.height &&
    patch.x === undefined &&
    patch.y === undefined
  ) {
    return null
  }
  return patch
}

export interface GroupPatchInput {
  title?: string
  color?: GroupColor
  x?: number
  y?: number
  width?: number
  height?: number
}

/** 规范化分组更新补丁，拦截非法尺寸/坐标并避免空补丁入队。 */
export function sanitizeGroupPatch(
  group: Pick<CanvasGroup, 'title' | 'color' | 'x' | 'y' | 'width' | 'height'>,
  patch: GroupPatchInput,
): GroupPatchInput | null {
  const bounds = NODE_RESIZE_BOUNDS.group
  const next: GroupPatchInput = {}

  if (patch.title !== undefined && patch.title !== group.title) {
    next.title = patch.title
  }
  if (patch.color !== undefined && patch.color !== group.color) {
    next.color = patch.color
  }
  if (patch.x !== undefined && isValidCanvasCoord(patch.x)) {
    const roundedX = roundCoord(patch.x)
    if (Math.abs(roundedX - group.x) > 0.01) next.x = roundedX
  }
  if (patch.y !== undefined && isValidCanvasCoord(patch.y)) {
    const roundedY = roundCoord(patch.y)
    if (Math.abs(roundedY - group.y) > 0.01) next.y = roundedY
  }
  if (patch.width !== undefined) {
    const width = clampResizeDim(patch.width, bounds.minWidth, bounds.maxWidth)
    if (width !== null && width !== group.width) next.width = width
  }
  if (patch.height !== undefined) {
    const height = clampResizeDim(patch.height, bounds.minHeight, bounds.maxHeight)
    if (height !== null && height !== group.height) next.height = height
  }

  return Object.keys(next).length > 0 ? next : null
}

/** 同步队列入口/发送前兜底清洗：杜绝非法尺寸或坐标污染 pendingOps 导致整批 422。 */
export function sanitizeCanvasOp(op: CanvasOp): CanvasOp | null {
  if (op.op === 'update_node') {
    const cleaned: Extract<CanvasOp, { op: 'update_node' }> = { op: 'update_node', id: op.id }
    let hasChange = false
    if (op.x !== undefined && isValidCanvasCoord(op.x)) {
      cleaned.x = op.x
      hasChange = true
    }
    if (op.y !== undefined && isValidCanvasCoord(op.y)) {
      cleaned.y = op.y
      hasChange = true
    }
    if (op.width !== undefined) {
      if (op.width === null || isValidCanvasDim(op.width)) {
        cleaned.width = op.width
        hasChange = true
      }
    }
    if (op.height !== undefined) {
      if (op.height === null || isValidCanvasDim(op.height)) {
        cleaned.height = op.height
        hasChange = true
      }
    }
    if (op.group_id !== undefined) {
      cleaned.group_id = op.group_id
      hasChange = true
    }
    if (op.text !== undefined) {
      cleaned.text = op.text
      hasChange = true
    }
    if (op.settings !== undefined) {
      cleaned.settings = op.settings
      hasChange = true
    }
    return hasChange ? cleaned : null
  }

  if (op.op === 'update_group') {
    const cleaned: Extract<CanvasOp, { op: 'update_group' }> = { op: 'update_group', id: op.id }
    let hasChange = false
    if (op.title !== undefined) {
      cleaned.title = op.title
      hasChange = true
    }
    if (op.color !== undefined) {
      cleaned.color = op.color
      hasChange = true
    }
    if (op.x !== undefined && isValidCanvasCoord(op.x)) {
      cleaned.x = op.x
      hasChange = true
    }
    if (op.y !== undefined && isValidCanvasCoord(op.y)) {
      cleaned.y = op.y
      hasChange = true
    }
    if (op.width !== undefined && isValidCanvasDim(op.width)) {
      cleaned.width = op.width
      hasChange = true
    }
    if (op.height !== undefined && isValidCanvasDim(op.height)) {
      cleaned.height = op.height
      hasChange = true
    }
    return hasChange ? cleaned : null
  }

  if (op.op === 'add_node') {
    const width = op.width === undefined ? undefined : op.width === null || isValidCanvasDim(op.width) ? op.width : null
    const height = op.height === undefined ? undefined : op.height === null || isValidCanvasDim(op.height) ? op.height : null
    return {
      ...op,
      x: isValidCanvasCoord(op.x) ? op.x : 0,
      y: isValidCanvasCoord(op.y) ? op.y : 0,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    }
  }

  if (op.op === 'add_group') {
    const bounds = NODE_RESIZE_BOUNDS.group
    const width = clampResizeDim(op.width, bounds.minWidth, bounds.maxWidth) ?? 360
    const height = clampResizeDim(op.height, bounds.minHeight, bounds.maxHeight) ?? 260
    return {
      ...op,
      x: isValidCanvasCoord(op.x) ? op.x : 0,
      y: isValidCanvasCoord(op.y) ? op.y : 0,
      width,
      height,
    }
  }

  return op
}

/**
 * 仅对当前正在拖动或缩放的节点生成新对象，未改动节点直接复用原引用，
 * 避免 React Flow adoptUserNodes 全图重建内部状态与清空 measured/handleBounds。
 */
export function overlayLiveNodes<T extends CanvasFlowNode>(
  stableNodes: readonly T[],
  dragPositions: Readonly<Record<string, { x: number; y: number }>>,
  resizeDrafts: Readonly<Record<string, ResizeDraft>>,
): T[] {
  if (Object.keys(dragPositions).length === 0 && Object.keys(resizeDrafts).length === 0) {
    return stableNodes as T[]
  }

  let mutated = false
  const next = stableNodes.map((item) => {
    const dragPos = dragPositions[item.id]
    const resize = resizeDrafts[item.id]
    if (!dragPos && !resize) return item
    mutated = true
    const position =
      resize?.x !== undefined && resize?.y !== undefined
        ? { x: resize.x, y: resize.y }
        : (dragPos ?? item.position)
    if (!resize) {
      return { ...item, position }
    }
    const width = resize.width ?? item.width
    const height = resize.height ?? item.height
    const measuredWidth = resize.width ?? item.measured?.width ?? item.initialWidth
    const measuredHeight = resize.height ?? item.measured?.height ?? item.initialHeight
    return {
      ...item,
      position,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(measuredWidth !== undefined && measuredHeight !== undefined
        ? { measured: { width: measuredWidth, height: measuredHeight } }
        : {}),
      resizing: true,
    }
  })

  return mutated ? next : (stableNodes as T[])
}

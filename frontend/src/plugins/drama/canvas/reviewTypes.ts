import type {
  CanvasCommentCreateRequest,
  CanvasCommentReply,
  CanvasCommentThread,
} from './types'

/** 页面统一处理身份、请求失效与错误提示；组件只在提交成功后清空草稿。 */
export interface CanvasCommentControls {
  items: CanvasCommentThread[]
  loading: boolean
  busy: boolean
  canComment: boolean
  /** 达到总条数上限仅禁新增，仍可查看、解决和删除。 */
  canCreate?: boolean
  canResolve: boolean
  canDelete: (comment: CanvasCommentReply) => boolean
  onCreate: (request: CanvasCommentCreateRequest) => Promise<void>
  onReply: (id: number, body: string) => Promise<void>
  onResolve: (id: number, resolved: boolean) => Promise<void>
  onDelete: (id: number) => Promise<void>
  onRefresh: () => Promise<void>
}

export type CanvasCommentAnchor = Omit<CanvasCommentCreateRequest, 'body' | 'operation_id'>

export interface ImageReviewTarget {
  objectId: string
  title: string
  nodeId?: string
  resultId?: number | null
  commentId?: number | null
}

export interface CanvasVideoReviewTarget {
  nodeId: string
  objectId: string
  title: string
  resultId: number | null
  timecodeMs?: number
  commentId?: number | null
  seekNonce: number
}

export interface CanvasAudioSeekRequest {
  nodeId: string
  timecodeMs: number
  nonce: number
}

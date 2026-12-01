import {
  CheckCircleOutlined,
  DeleteOutlined,
  EnvironmentOutlined,
  MessageOutlined,
  SendOutlined,
  UndoOutlined,
} from '@ant-design/icons'
import { App, Button, Empty, Input, Space, Spin, Tag, Typography, theme } from 'antd'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { formatTime } from '../../../utils/time'
import { cleanCommentBody, formatTimecodeMs } from './comments'
import { nodeDisplayTitle } from './model'
import type { CanvasCommentAnchor, CanvasCommentControls } from './reviewTypes'
import type { CanvasCommentReply, CanvasCommentThread, CanvasCommentTargetType, CanvasDetail } from './types'

const TARGET_LABELS: Record<CanvasCommentTargetType, string> = {
  canvas: '画布', image: '图片', video: '视频', audio: '音频', node: '节点',
}

/** 锚点文字在抽屉、媒体侧栏及发评表单中保持一致。 */
export function CommentAnchorLabel({ comment, canvas }: { comment: CanvasCommentAnchor; canvas?: CanvasDetail }) {
  let detail = ''
  if (comment.target_type === 'canvas' && comment.anchor_x != null && comment.anchor_y != null) {
    detail = `(${Math.round(comment.anchor_x * 10) / 10}, ${Math.round(comment.anchor_y * 10) / 10})`
  } else if (comment.timecode_ms != null) {
    detail = formatTimecodeMs(comment.timecode_ms)
  } else if (comment.anchor_x != null && comment.anchor_y != null) {
    detail = `${Math.round(comment.anchor_x * 100)}%, ${Math.round(comment.anchor_y * 100)}%`
  }
  const node = canvas?.nodes.find((item) => item.id === comment.node_id)
  return (
    <span className="drama-canvas-comment-anchor-label">
      {TARGET_LABELS[comment.target_type]}{detail ? ` · ${detail}` : ''}
      {node ? <span className="drama-canvas-comment-node-name"> · {nodeDisplayTitle(node)}</span> : null}
    </span>
  )
}

export interface CommentComposerProps {
  onSubmit: (body: string) => Promise<void>
  disabled?: boolean
  busy?: boolean
  placeholder?: string
  submitLabel?: string
  onCancel?: () => void
  autoFocus?: boolean
}

/** 请求失败保留原文；页面控制器负责显示错误和生成幂等操作标识。 */
export function CommentComposer({
  onSubmit,
  disabled = false,
  busy = false,
  placeholder = '写下审片意见，最多 2000 字',
  submitLabel = '发表批注',
  onCancel,
  autoFocus = false,
}: CommentComposerProps) {
  const [body, setBody] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const submittedBody = cleanCommentBody(body)
  const valid = submittedBody.length > 0 && Array.from(submittedBody).length <= 2000
  const submit = async () => {
    if (disabled || busy || submittingRef.current || !valid) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      await onSubmit(submittedBody)
      if (mountedRef.current) setBody('')
    } catch {
      // 页面控制器已展示错误；保留正文便于使用同一操作标识重试。
    } finally {
      submittingRef.current = false
      if (mountedRef.current) setSubmitting(false)
    }
  }
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    void submit()
  }
  return (
    <form
      className="drama-canvas-comment-composer nodrag nopan nowheel"
      onSubmit={handleSubmit}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing) return
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          event.preventDefault()
          void submit()
        } else if (event.key === 'Escape' && onCancel && !submitting) {
          event.preventDefault()
          onCancel()
        }
      }}
    >
      <Input.TextArea
        aria-label={placeholder}
        placeholder={placeholder}
        value={body}
        count={{ show: true, max: 2000, strategy: (value) => Array.from(cleanCommentBody(value)).length }}
        autoSize={{ minRows: 2, maxRows: 6 }}
        autoFocus={autoFocus}
        disabled={disabled || busy || submitting}
        onChange={(event) => setBody(event.target.value)}
      />
      <div className="drama-canvas-comment-composer-actions">
        {onCancel ? <Button size="small" onClick={onCancel} disabled={submitting}>取消</Button> : null}
        <Button
          type="primary"
          htmlType="submit"
          size="small"
          icon={<SendOutlined />}
          loading={submitting}
          disabled={disabled || busy || !valid}
        >
          {submitLabel}
        </Button>
      </div>
    </form>
  )
}

export interface CanvasCommentThreadListProps {
  items: CanvasCommentThread[]
  canvas: CanvasDetail
  review: CanvasCommentControls
  onJump?: (comment: CanvasCommentThread) => void
  selectedCommentId?: number | null
  onSelect?: (comment: CanvasCommentThread) => void
}

function CommentThread({
  comment,
  canvas,
  review,
  onJump,
  onSelect,
  selected,
}: Omit<CanvasCommentThreadListProps, 'items' | 'selectedCommentId'> & {
  comment: CanvasCommentThread
  selected: boolean
}) {
  const { modal } = App.useApp()
  const { token } = theme.useToken()
  const [expanded, setExpanded] = useState(comment.replies.length > 0)
  const [resolving, setResolving] = useState(false)
  const resolvingRef = useRef(false)
  const articleRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (selected) articleRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])
  const select = () => {
    onSelect?.(comment)
    onJump?.(comment)
  }
  const remove = (row: CanvasCommentReply) => {
    if (!review.canDelete(row) || review.busy) return
    modal.confirm({
      title: row.parent_id == null ? '删除这条批注及其全部回复？' : '删除这条回复？',
      content: '删除后无法恢复。',
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => review.onDelete(row.id),
    })
  }
  const resolve = async () => {
    if (!review.canResolve || review.busy || resolvingRef.current) return
    resolvingRef.current = true
    setResolving(true)
    try {
      await review.onResolve(comment.id, !comment.resolved)
    } catch {
      // 页面已提示失败；继续展示服务器确认过的状态。
    } finally {
      resolvingRef.current = false
      setResolving(false)
    }
  }
  return (
    <article
      ref={articleRef}
      className={`drama-canvas-comment-thread${selected ? ' is-selected' : ''}${comment.resolved ? ' is-resolved' : ''}`}
      style={{ background: token.colorBgContainer, borderColor: selected ? token.colorPrimary : token.colorBorderSecondary }}
      aria-label={`审片批注 ${comment.id}`}
    >
      <div className="drama-canvas-comment-thread-header">
        <Tag color={comment.resolved ? 'success' : 'warning'}>{comment.resolved ? '已解决' : '待处理'}</Tag>
        <button type="button" className="drama-canvas-comment-anchor-button" onClick={select}>
          <CommentAnchorLabel comment={comment} canvas={canvas} />
        </button>
      </div>
      <div className="drama-canvas-comment-byline">
        <Typography.Text strong>{comment.author_name}</Typography.Text>
        <Typography.Text type="secondary">{formatTime(comment.created_at)}</Typography.Text>
      </div>
      <p className="drama-canvas-comment-body" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {comment.body}
      </p>
      {comment.result_outdated ? (
        <Typography.Paragraph type="secondary" className="drama-canvas-comment-outdated">
          关联媒体版本已更新，定位时将使用当前媒体。
        </Typography.Paragraph>
      ) : null}
      {comment.resolved && comment.resolved_by_name ? (
        <Typography.Paragraph type="secondary" className="drama-canvas-comment-resolved-by">
          {comment.resolved_by_name} · {formatTime(comment.resolved_at)} 解决
        </Typography.Paragraph>
      ) : null}
      <Space size={4} wrap className="drama-canvas-comment-actions">
        {onJump || onSelect ? (
          <Button size="small" type="text" icon={<EnvironmentOutlined />} onClick={select}>定位</Button>
        ) : null}
        <Button size="small" type="text" icon={<MessageOutlined />} onClick={() => setExpanded((value) => !value)}>
          {expanded ? '收起' : '回复'}{comment.replies.length ? `（${comment.replies.length}）` : ''}
        </Button>
        {review.canResolve ? (
          <Button
            size="small"
            type="text"
            icon={comment.resolved ? <UndoOutlined /> : <CheckCircleOutlined />}
            disabled={review.busy}
            loading={resolving}
            onClick={() => void resolve()}
          >
            {comment.resolved ? '重新打开' : '标记已解决'}
          </Button>
        ) : null}
        {review.canDelete(comment) ? (
          <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={review.busy}
            onClick={() => remove(comment)}>删除</Button>
        ) : null}
      </Space>
      {expanded ? (
        <div className="drama-canvas-comment-replies">
          {comment.replies.map((reply) => (
            <div className="drama-canvas-comment-reply" key={reply.id}>
              <div className="drama-canvas-comment-byline">
                <Typography.Text strong>{reply.author_name}</Typography.Text>
                <Typography.Text type="secondary">{formatTime(reply.created_at)}</Typography.Text>
                {review.canDelete(reply) ? (
                  <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={review.busy}
                    aria-label={`删除 ${reply.author_name} 的回复`} onClick={() => remove(reply)} />
                ) : null}
              </div>
              <p className="drama-canvas-comment-body" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {reply.body}
              </p>
            </div>
          ))}
          {review.canComment ? (
            <CommentComposer
              busy={review.busy}
              disabled={review.canCreate === false}
              placeholder={`回复 ${comment.author_name}，最多 2000 字`}
              submitLabel="发送回复"
              onSubmit={async (body) => { await review.onReply(comment.id, body) }}
            />
          ) : null}
        </div>
      ) : null}
    </article>
  )
}

export function CanvasCommentThreadList({ items, canvas, review, onJump, selectedCommentId, onSelect }: CanvasCommentThreadListProps) {
  return (
    <Spin spinning={review.loading}>
      <div className="drama-canvas-comment-thread-list" aria-live="polite">
        {items.length ? items.map((comment) => (
          <CommentThread
            key={comment.id}
            comment={comment}
            canvas={canvas}
            review={review}
            onJump={onJump}
            onSelect={onSelect}
            selected={comment.id === selectedCommentId}
          />
        )) : !review.loading ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无审片批注" /> : null}
      </div>
    </Spin>
  )
}

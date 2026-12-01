import { ReloadOutlined } from '@ant-design/icons'
import { Button, Drawer, Select, Space, Tag, Typography } from 'antd'
import { useMemo, useState } from 'react'
import { CanvasCommentThreadList, CommentAnchorLabel, CommentComposer } from './CanvasCommentThreadList'
import { countCommentsWithReplies, countUnresolvedComments, filterCanvasComments } from './comments'
import { nodeDisplayTitle } from './model'
import { useDramaSettings } from '../settings'
import type { CanvasCommentAnchor, CanvasCommentControls } from './reviewTypes'
import type { CanvasCommentStatus, CanvasCommentTargetType, CanvasCommentThread, CanvasDetail } from './types'

export interface CanvasCommentsDrawerProps {
  open: boolean
  onClose: () => void
  canvas: CanvasDetail
  review: CanvasCommentControls
  onJump: (comment: CanvasCommentThread) => void
  selectedCommentId?: number | null
  initialNodeId?: string | null
  draft?: CanvasCommentAnchor | null
  onDraftClose?: () => void
}

const TARGET_OPTIONS: Array<{ value: CanvasCommentTargetType | 'all'; label: string }> = [
  { value: 'all', label: '全部类型' },
  { value: 'canvas', label: '画布' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
  { value: 'node', label: '节点' },
]

function DrawerContents({
  canvas, review, onJump, selectedCommentId, initialNodeId, draft, onDraftClose,
}: Omit<CanvasCommentsDrawerProps, 'open' | 'onClose'>) {
  const settings = useDramaSettings()
  const totalCount = countCommentsWithReplies(review.items)
  const [status, setStatus] = useState<CanvasCommentStatus>('all')
  const [targetType, setTargetType] = useState<CanvasCommentTargetType | 'all'>('all')
  const [nodeId, setNodeId] = useState<string | null>(initialNodeId ?? null)
  const [newNodeId, setNewNodeId] = useState<string | null>(initialNodeId ?? null)
  const [showNodeComposer, setShowNodeComposer] = useState(Boolean(initialNodeId))
  const items = useMemo(
    () => filterCanvasComments(review.items, { status, targetType, nodeId }),
    [review.items, status, targetType, nodeId],
  )
  const anchor: CanvasCommentAnchor | null = draft ?? (
    showNodeComposer && newNodeId ? { target_type: 'node', node_id: newNodeId } : null
  )
  const draftKey = anchor ? JSON.stringify(anchor) : ''
  const selectedNode = canvas.nodes.find((item) => item.id === nodeId)
  const refresh = async () => {
    try {
      await review.onRefresh()
    } catch {
      // 页面控制器已展示错误并清理失去权限的批注状态。
    }
  }
  return (
    <div className="drama-canvas-comments-drawer-content">
      <div className="drama-canvas-comment-summary">
        <Typography.Text>批注及回复 {totalCount} / {settings.max_comments_per_canvas} 条</Typography.Text>
        <Tag color="warning">{countUnresolvedComments(review.items)} 条待处理</Tag>
        <Button size="small" icon={<ReloadOutlined />} loading={review.loading} disabled={review.busy}
          onClick={() => void refresh()}>刷新</Button>
      </div>
      <div className="drama-canvas-comment-filters">
        <Select<CanvasCommentStatus>
          aria-label="按解决状态筛选批注"
          value={status}
          onChange={setStatus}
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'unresolved', label: '待处理' },
            { value: 'resolved', label: '已解决' },
          ]}
        />
        <Select<CanvasCommentTargetType | 'all'>
          aria-label="按锚点类型筛选批注"
          value={targetType}
          onChange={setTargetType}
          options={TARGET_OPTIONS}
        />
      </div>
      {nodeId ? (
        <Tag closable onClose={() => setNodeId(null)} className="drama-canvas-comment-node-filter">
          当前节点：{selectedNode ? nodeDisplayTitle(selectedNode) : '节点已删除'}
        </Tag>
      ) : null}
      {review.canComment ? (
        <div className="drama-canvas-comment-create-section">
          {!draft ? (
            <Space wrap className="drama-canvas-comment-node-picker">
              <Select<string>
                aria-label="选择节点添加批注"
                placeholder="选择节点添加批注"
                showSearch
                optionFilterProp="label"
                value={newNodeId ?? undefined}
                disabled={review.busy}
                onChange={(value) => { setNewNodeId(value); setShowNodeComposer(true) }}
                options={canvas.nodes.map((node) => ({ value: node.id, label: nodeDisplayTitle(node) }))}
              />
            </Space>
          ) : null}
          {anchor ? (
            <div className="drama-canvas-comment-new-anchor">
              <Typography.Paragraph type="secondary">
                新批注 · <CommentAnchorLabel comment={anchor} canvas={canvas} />
              </Typography.Paragraph>
              <CommentComposer
                key={draftKey}
                busy={review.busy}
                disabled={review.canCreate === false}
                autoFocus={Boolean(draft)}
                onSubmit={async (body) => {
                  await review.onCreate({ ...anchor, body })
                }}
                onCancel={() => {
                  if (draft) onDraftClose?.()
                  else setShowNodeComposer(false)
                }}
              />
            </div>
          ) : (
            <Typography.Paragraph type="secondary" className="drama-canvas-comment-create-help">
              可选择节点发表评论，也可在画布、图片或音视频播放位置打点。
            </Typography.Paragraph>
          )}
        </div>
      ) : null}
      {review.canCreate === false ? <Typography.Paragraph type="warning">已达批注及回复上限，可继续查看、解决或删除已有批注。</Typography.Paragraph> : null}
      <CanvasCommentThreadList
        items={items}
        canvas={canvas}
        review={review}
        onJump={onJump}
        selectedCommentId={selectedCommentId}
      />
    </div>
  )
}

export function CanvasCommentsDrawer(props: CanvasCommentsDrawerProps) {
  return (
    <Drawer
      title="审片批注"
      open={props.open}
      width="min(440px, 100vw)"
      onClose={props.onClose}
      destroyOnHidden
      className="drama-canvas-comments-drawer"
    >
      {props.open ? (
        <DrawerContents key={`${props.canvas.id}:${props.initialNodeId ?? 'all'}`} {...props} />
      ) : null}
    </Drawer>
  )
}

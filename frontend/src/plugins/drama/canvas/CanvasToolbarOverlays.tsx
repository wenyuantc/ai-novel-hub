import {
  AimOutlined,
  AlignCenterOutlined,
  AlignLeftOutlined,
  AlignRightOutlined,
  BorderOutlined,
  CompassOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  DragOutlined,
  GroupOutlined,
  MinusOutlined,
  PartitionOutlined,
  PlusOutlined,
  QuestionCircleOutlined,
  SaveOutlined,
  TableOutlined,
  ThunderboltOutlined,
  VerticalAlignBottomOutlined,
  VerticalAlignMiddleOutlined,
  VerticalAlignTopOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons'
import { Panel, useStore } from '@xyflow/react'
import { Alert, Button, Dropdown, Form, Input, Modal, Space, Tag, Tooltip, Typography, type MenuProps } from 'antd'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { buildUrl } from '../../../api/client'
import { useModalWidth } from '../../../hooks/useIsMobile'
import { usePalette } from '../../../theme/usePalette'
import { CanvasCommentThreadList, CommentComposer } from './CanvasCommentThreadList'
import { clampUnitCoord } from './comments'
import type { CanvasCommentControls, ImageReviewTarget } from './reviewTypes'
import type { AlignMode } from './layout'
import type { CanvasDetail, CanvasWorkflowGraph } from './types'

const CanvasZoomPercentButton = memo(function CanvasZoomPercentButton({
  zoomMenu,
}: {
  zoomMenu: MenuProps['items']
}) {
  // 仅订阅取整后的缩放百分比，画布平移或细微浮点变化时不重渲染底栏
  const zoomPercent = useStore((s) => Math.round(s.transform[2] * 100))
  return (
    <Dropdown menu={{ items: zoomMenu }} trigger={['click']} placement="top">
      <Button size="small" type="text" className="drama-canvas-zoom-btn" aria-label="选择缩放比例">
        {zoomPercent}%
      </Button>
    </Dropdown>
  )
})

export const CanvasBottomControls = memo(function CanvasBottomControls({
  canEdit,
  selectionMode,
  spacePanning,
  snapToGrid,
  minimapVisible,
  hasNodes,
  onToggleSelectionMode,
  onZoomIn,
  onZoomOut,
  onZoomTo,
  onFitView,
  onToggleSnap,
  onAutoLayout,
  onToggleMinimap,
  onOpenShortcuts,
}: {
  canEdit: boolean
  selectionMode: boolean
  spacePanning: boolean
  snapToGrid: boolean
  minimapVisible: boolean
  hasNodes: boolean
  onToggleSelectionMode: (next: boolean) => void
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomTo: (zoom: number) => void
  onFitView: () => void
  onToggleSnap: () => void
  onAutoLayout: () => void
  onToggleMinimap: () => void
  onOpenShortcuts: () => void
}) {
  const zoomMenu = useMemo<MenuProps['items']>(
    () => [
      { key: '0.5', label: '缩放至 50%', onClick: () => onZoomTo(0.5) },
      { key: '0.75', label: '缩放至 75%', onClick: () => onZoomTo(0.75) },
      { key: '1', label: '重置为 100%（0）', onClick: () => onZoomTo(1) },
      { key: '1.5', label: '缩放至 150%', onClick: () => onZoomTo(1.5) },
      { type: 'divider' },
      { key: 'fit', label: '适配全部节点（F）', onClick: onFitView },
    ],
    [onZoomTo, onFitView],
  )

  const activePan = !selectionMode || spacePanning

  return (
    <Panel position="bottom-left" className="drama-canvas-bottom-panel">
      <div className="drama-canvas-floating-pill">
        {canEdit && (
          <>
            <Tooltip title="平移模式（H，或按住空格临时平移）">
              <Button
                size="small"
                type={activePan ? 'primary' : 'text'}
                icon={<DragOutlined />}
                aria-label="平移模式"
                onClick={() => onToggleSelectionMode(false)}
              />
            </Tooltip>
            <Tooltip title="框选多选模式（V）">
              <Button
                size="small"
                type={!activePan ? 'primary' : 'text'}
                icon={<BorderOutlined />}
                aria-label="框选模式"
                onClick={() => onToggleSelectionMode(true)}
              />
            </Tooltip>
            <span className="drama-canvas-pill-sep" />
          </>
        )}

        <Tooltip title="缩小（-）">
          <Button size="small" type="text" icon={<MinusOutlined />} aria-label="缩小画布" onClick={onZoomOut} />
        </Tooltip>
        <CanvasZoomPercentButton zoomMenu={zoomMenu} />
        <Tooltip title="放大（+）">
          <Button size="small" type="text" icon={<PlusOutlined />} aria-label="放大画布" onClick={onZoomIn} />
        </Tooltip>

        <span className="drama-canvas-pill-sep" />

        <Tooltip title="适配全部节点（F）">
          <Button size="small" type="text" icon={<AimOutlined />} aria-label="适配画布" onClick={onFitView} />
        </Tooltip>

        {canEdit && (
          <>
            <Tooltip title={snapToGrid ? '已开启网格吸附（20px）' : '开启网格吸附'}>
              <Button
                size="small"
                type={snapToGrid ? 'primary' : 'text'}
                ghost={snapToGrid}
                icon={<TableOutlined />}
                aria-label="切换网格吸附"
                onClick={onToggleSnap}
              />
            </Tooltip>
            <Tooltip title="一键自动整理布局（从左到右）">
              <Button
                size="small"
                type="text"
                disabled={!hasNodes}
                icon={<PartitionOutlined />}
                aria-label="一键整理布局"
                onClick={onAutoLayout}
              />
            </Tooltip>
          </>
        )}

        <Tooltip title={minimapVisible ? '隐藏小地图' : '显示小地图'}>
          <Button
            size="small"
            type={minimapVisible ? 'primary' : 'text'}
            ghost={minimapVisible}
            icon={<CompassOutlined />}
            aria-label="切换小地图"
            onClick={onToggleMinimap}
          />
        </Tooltip>

        <Tooltip title="快捷键与操作指南（?）">
          <Button
            size="small"
            type="text"
            icon={<QuestionCircleOutlined />}
            aria-label="打开快捷键面板"
            onClick={onOpenShortcuts}
          />
        </Tooltip>
      </div>
    </Panel>
  )
})

export function CanvasMultiSelectBar({
  selectedCount,
  runnableCount,
  canGenerate,
  onGroup,
  onSaveWorkflow,
  onAlign,
  onBatchRun,
  onCopy,
  onDelete,
}: {
  selectedCount: number
  runnableCount: number
  canGenerate: boolean
  onGroup: () => void
  onSaveWorkflow: () => void
  onAlign: (mode: AlignMode) => void
  onBatchRun: () => void
  onCopy: () => void
  onDelete: () => void
}) {
  if (selectedCount < 2) return null

  const alignItems: MenuProps['items'] = [
    { key: 'left', icon: <AlignLeftOutlined />, label: '左对齐', onClick: () => onAlign('left') },
    { key: 'center-x', icon: <AlignCenterOutlined />, label: '水平居中', onClick: () => onAlign('center-x') },
    { key: 'right', icon: <AlignRightOutlined />, label: '右对齐', onClick: () => onAlign('right') },
    { type: 'divider' },
    { key: 'top', icon: <VerticalAlignTopOutlined />, label: '顶对齐', onClick: () => onAlign('top') },
    { key: 'center-y', icon: <VerticalAlignMiddleOutlined />, label: '垂直居中', onClick: () => onAlign('center-y') },
    { key: 'bottom', icon: <VerticalAlignBottomOutlined />, label: '底对齐', onClick: () => onAlign('bottom') },
    ...(selectedCount >= 3
      ? [
          { type: 'divider' as const },
          { key: 'distribute-x', label: '水平等距分布', onClick: () => onAlign('distribute-x') },
          { key: 'distribute-y', label: '垂直等距分布', onClick: () => onAlign('distribute-y') },
        ]
      : []),
  ]

  return (
    <Panel position="top-center" className="drama-canvas-multi-panel">
      <div className="drama-canvas-floating-pill">
        <Tag style={{ marginInlineEnd: 0 }}>已选 {selectedCount} 节点</Tag>
        <Tooltip title="打包为分组框（Ctrl/Cmd+G）">
          <Button size="small" type="text" icon={<GroupOutlined />} onClick={onGroup}>
            打组
          </Button>
        </Tooltip>
        <Tooltip title="将所选节点与内部连线存为跨剧复用工作流模板">
          <Button size="small" type="text" icon={<SaveOutlined />} onClick={onSaveWorkflow}>
            存为模板
          </Button>
        </Tooltip>
        <Dropdown menu={{ items: alignItems }} trigger={['click']}>
          <Button size="small" type="text" icon={<AlignLeftOutlined />}>
            对齐
          </Button>
        </Dropdown>
        {canGenerate && runnableCount > 0 && (
          <Tooltip title={`按拓扑顺序运行所选 ${runnableCount} 个可生成节点`}>
            <Button size="small" type="primary" icon={<ThunderboltOutlined />} onClick={onBatchRun}>
              批量运行（{runnableCount}）
            </Button>
          </Tooltip>
        )}
        <Tooltip title="复制所选（Ctrl/Cmd+C）">
          <Button size="small" type="text" icon={<CopyOutlined />} aria-label="复制所选节点" onClick={onCopy} />
        </Tooltip>
        <Tooltip title="删除所选（Delete）">
          <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label="删除所选节点" onClick={onDelete} />
        </Tooltip>
      </div>
    </Panel>
  )
}

export function ImageLightboxModal({
  target,
  onClose,
  canvas,
  review,
}: {
  target: ImageReviewTarget | null
  onClose: () => void
  canvas?: CanvasDetail
  review?: CanvasCommentControls
}) {
  const width = useModalWidth(canvas && review && target?.nodeId ? 1180 : 860)
  if (!target) return null
  return <ImageLightboxContent key={`${target.objectId}:${target.nodeId ?? ''}`} target={target}
    onClose={onClose} canvas={canvas} review={review} width={width} />
}

function ImageLightboxContent({ target, onClose, canvas, review, width }: {
  target: ImageReviewTarget
  onClose: () => void
  canvas?: CanvasDetail
  review?: CanvasCommentControls
  width: number | string
}) {
  const palette = usePalette()
  const stageRef = useRef<HTMLDivElement>(null)
  const selectedPinRef = useRef<HTMLButtonElement>(null)
  const draftPinRef = useRef<HTMLSpanElement>(null)
  const [scale, setScale] = useState(1)
  const [draft, setDraft] = useState<{ target: ImageReviewTarget; point: { x: number; y: number } | null }>({ target, point: null })
  const anchor = draft.target === target ? draft.point : null
  const setAnchor = (point: { x: number; y: number } | null) => setDraft((current) => (
    point === null && current.target !== target ? current : { target, point }
  ))
  const [selection, setSelection] = useState({ target, id: target.commentId ?? null })
  const selectedId = selection.target === target ? selection.id : target.commentId ?? null
  const setSelectedId = (id: number | null) => setSelection({ target, id })
  const [imageReady, setImageReady] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const fullUrl = buildUrl('/media/' + encodeURIComponent(target.objectId))
  const showReview = Boolean(canvas && review && target.nodeId)
  const canComment = showReview && Boolean(review?.canComment)
  const items = (review?.items ?? []).filter((item) => item.target_type === 'image' && item.node_id === target.nodeId)

  useEffect(() => {
    const stage = stageRef.current
    const pin = anchor ? draftPinRef.current : selectedPinRef.current
    if (!imageReady || !stage || !pin) return
    const bounds = stage.getBoundingClientRect()
    const point = pin.getBoundingClientRect()
    stage.scrollTo({
      left: stage.scrollLeft + point.left + point.width / 2 - bounds.left - stage.clientWidth / 2,
      top: stage.scrollTop + point.top + point.height / 2 - bounds.top - stage.clientHeight / 2,
      behavior: 'smooth',
    })
  }, [anchor, selectedId, target, scale, imageReady])

  return (
    <Modal open title={target.title || '图片原图预览'} width={width} centered onCancel={onClose}
      className="drama-canvas-review-modal"
      footer={
        <Space wrap className="drama-canvas-review-image-controls">
          <Button size="small" icon={<ZoomOutOutlined />} disabled={scale <= 0.5}
            onClick={() => setScale((value) => Math.max(0.5, Math.round((value - 0.25) * 100) / 100))}>
            缩小
          </Button>
          <Button size="small" onClick={() => setScale(1)}>{Math.round(scale * 100)}%</Button>
          <Button size="small" icon={<ZoomInOutlined />} disabled={scale >= 3}
            onClick={() => setScale((value) => Math.min(3, Math.round((value + 0.25) * 100) / 100))}>
            放大
          </Button>
          {canComment && <Button size="small" disabled={!imageReady || imageFailed || review?.busy}
            onClick={() => { setSelectedId(null); setAnchor({ x: 0.5, y: 0.5 }) }}>在图片中心批注</Button>}
          <Button size="small" icon={<DownloadOutlined />} href={fullUrl} target="_blank" rel="noreferrer">
            新标签打开 / 下载
          </Button>
        </Space>
      }>
      <div className={`drama-canvas-review-layout${showReview ? ' has-sidebar' : ''}`}>
        <section className="drama-canvas-review-player" aria-label="图片原图与局部锚点">
          {imageFailed && <Alert type="error" showIcon message="图片加载失败，关联媒体可能已更新或删除。" />}
          {canComment && <Typography.Paragraph type="secondary">
            点击图片留下局部批注；图钉与右侧列表可互相定位。
          </Typography.Paragraph>}
          <div ref={stageRef} className="drama-canvas-review-image-stage">
            <div className="drama-canvas-review-image-content" style={{ width: `${scale * 100}%`, position: 'relative' }}>
              <img src={fullUrl} alt={target.title || '原图预览'}
                className="drama-canvas-review-image" style={{ display: 'block', width: '100%', height: 'auto' }}
                onLoad={() => { setImageReady(true); setImageFailed(false) }}
                onError={() => { setImageReady(false); setImageFailed(true) }}
                onClick={(event) => {
                  if (!canComment || review?.busy || !imageReady) return
                  const rect = event.currentTarget.getBoundingClientRect()
                  if (rect.width <= 0 || rect.height <= 0) return
                  setSelectedId(null)
                  setAnchor({ x: clampUnitCoord((event.clientX - rect.left) / rect.width),
                    y: clampUnitCoord((event.clientY - rect.top) / rect.height) })
                }} />
              {items.filter((item) => item.anchor_x != null && item.anchor_y != null).map((item, index) => (
                <button type="button" key={item.id} ref={item.id === selectedId ? selectedPinRef : undefined}
                  className={`drama-canvas-comment-media-pin${item.id === selectedId ? ' is-selected' : ''}`}
                  style={{ position: 'absolute', left: `${item.anchor_x! * 100}%`, top: `${item.anchor_y! * 100}%`,
                    background: item.resolved ? palette.canvasComments.pinResolvedBg : palette.canvasComments.pinBg,
                    color: item.resolved ? palette.canvasComments.pinResolvedText : palette.canvasComments.pinText,
                    borderColor: palette.canvasComments.pinBorder }}
                  aria-label={`定位图片批注 ${index + 1}：${item.body}`}
                  onClick={(event) => { event.stopPropagation(); setSelectedId(item.id); setAnchor(null) }}>
                  {item.resolved ? '✓' : index + 1}
                </button>
              ))}
              {anchor && <span ref={draftPinRef} className="drama-canvas-comment-media-pin is-draft" aria-label="待发表图片打点"
                style={{ position: 'absolute', left: `${anchor.x * 100}%`, top: `${anchor.y * 100}%`,
                  background: palette.canvasComments.pinBg, color: palette.canvasComments.pinText,
                  borderColor: palette.canvasComments.pinBorder }}>＋</span>}
            </div>
          </div>
        </section>
        {showReview && canvas && review && (
          <aside className="drama-canvas-review-sidebar" aria-label="图片批注列表">
            <div className="drama-canvas-review-sidebar-heading">
              <Typography.Text strong>图片批注（{items.length}）</Typography.Text>
              <Button size="small" type="text" loading={review.loading}
                onClick={() => void review.onRefresh().catch(() => {})}>刷新</Button>
            </div>
            {anchor && canComment && (
              <div className="drama-canvas-comment-composer-panel">
                <Typography.Text strong>图片局部批注</Typography.Text>
                <CommentComposer key={`${anchor.x}:${anchor.y}`} autoFocus busy={review.busy} disabled={review.canCreate === false}
                  placeholder="记录这个位置需要调整的内容…" submitLabel="发表图片批注"
                  onCancel={() => setAnchor(null)} onSubmit={async (body) => {
                    if (!target.nodeId) return
                    await review.onCreate({ target_type: 'image', node_id: target.nodeId,
                      result_id: target.resultId ?? undefined, anchor_x: anchor.x, anchor_y: anchor.y, body })
                    setAnchor(null)
                  }} />
              </div>
            )}
            <CanvasCommentThreadList items={items} canvas={canvas} review={review} selectedCommentId={selectedId}
              onSelect={(comment) => { setSelectedId(comment.id); setAnchor(null) }} />
          </aside>
        )}
      </div>
    </Modal>
  )
}

export function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
  const mod = isMac ? '⌘' : 'Ctrl'
  const groups: Array<{ title: string; items: Array<{ keys: string; desc: string }> }> = [
    {
      title: '连线与节点创建',
      items: [
        { keys: '空白处右键', desc: '在光标位置新建节点/分组、粘贴或整理布局' },
        { keys: '空白处双击', desc: '快速弹出新建节点面板' },
        { keys: '端口拖至空白松手', desc: '按规则过滤并一步创建+自动连接新节点' },
        { keys: '点击端口「+」', desc: '在侧方不重叠位置衍生并连接新节点' },
        { keys: '拖拽本地图片/视频', desc: '直接拖入画布在落点新建节点并上传' },
      ],
    },
    {
      title: '删线与改线',
      items: [
        { keys: '悬浮/选中连线点 ×', desc: '一键断开当前连线' },
        { keys: '右键连线 → 断开', desc: '右键菜单断开连线或定位上下游节点' },
        { keys: '点击连线 + Del', desc: '选中后按 Delete / Backspace 删除' },
        { keys: '拖拽连线末端', desc: '改接到其他合法节点，拖到空白松手即断开' },
      ],
    },
    {
      title: '分组、编辑与视图导航',
      items: [
        { keys: `${mod} + G / ⇧${mod}G`, desc: '将所选节点打组 / 解除分组' },
        { keys: `${mod} + Z / ⇧${mod}Z`, desc: '全会话撤销 / 重做（跨自动保存仍有效）' },
        { keys: `${mod} + C / ${mod} + V`, desc: '复制粘贴所选节点（连同内部连线与分组）' },
        { keys: `${mod} + D / ${mod} + A`, desc: '原地复制节点 / 全选画布节点' },
        { keys: 'H / V / 按住 Space', desc: '切换平移模式 / 框选模式 / 临时抓手平移' },
        { keys: 'F / 0 / + / -', desc: '适配全图 / 重置 100% / 放大缩小' },
        { keys: '双击节点标题栏', desc: '展开右侧节点详情与历史版本面板' },
      ],
    },
  ]

  return (
    <Modal open={open} title="画布快捷键与高效操作指南" footer={null} width={640} onCancel={onClose}>
      <div className="drama-canvas-shortcuts-grid">
        {groups.map((group) => (
          <div key={group.title} className="drama-canvas-shortcuts-group">
            <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>
              {group.title}
            </Typography.Text>
            <div className="drama-canvas-shortcuts-list">
              {group.items.map((item) => (
                <div key={item.keys} className="drama-canvas-shortcut-row">
                  <Tag style={{ marginInlineEnd: 0 }}>{item.keys}</Tag>
                  <span className="drama-canvas-shortcut-desc">{item.desc}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  )
}

export function SaveWorkflowModal({
  open,
  draft,
  saving,
  onClose,
  onSubmit,
}: {
  open: boolean
  draft: { graph: CanvasWorkflowGraph; convertedRefCount: number; defaultName: string } | null
  saving: boolean
  onClose: () => void
  onSubmit: (values: { name: string; description: string }) => Promise<void>
}) {
  const [form] = Form.useForm<{ name: string; description: string }>()

  const handleOk = async () => {
    const values = await form.validateFields()
    await onSubmit({ name: values.name.trim(), description: (values.description || '').trim() })
  }

  return (
    <Modal
      open={open && Boolean(draft)}
      title="保存为个人工作流模板"
      okText="保存模板"
      cancelText="取消"
      confirmLoading={saving}
      destroyOnClose
      onCancel={onClose}
      onOk={() => void handleOk()}
    >
      {draft && (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Space size={6} wrap>
            <Tag color="processing">{draft.graph.nodes.length} 个节点</Tag>
            <Tag>{draft.graph.edges.length} 条连线</Tag>
            {draft.graph.groups.length > 0 && <Tag color="geekblue">{draft.graph.groups.length} 个分组框</Tag>}
          </Space>
          {draft.convertedRefCount > 0 && (
            <Alert
              type="info"
              showIcon
              message={`包含的 ${draft.convertedRefCount} 个剧内引用节点已自动转为保留原提示词的通用占位节点，以便跨剧复用。`}
            />
          )}
          <Form
            form={form}
            layout="vertical"
            initialValues={{ name: draft.defaultName, description: '' }}
          >
            <Form.Item
              name="name"
              label="工作流名称"
              rules={[
                { required: true, whitespace: true, message: '请输入模板名称' },
                { max: 100, message: '名称不能超过 100 字' },
              ]}
            >
              <Input maxLength={100} placeholder="例如：古风角色三视图转运镜成片" autoFocus />
            </Form.Item>
            <Form.Item name="description" label="用途说明（可选）" rules={[{ max: 500, message: '最多 500 字' }]}>
              <Input.TextArea rows={2} maxLength={500} placeholder="简要说明适用场景或上游输入要求" />
            </Form.Item>
          </Form>
        </Space>
      )}
    </Modal>
  )
}

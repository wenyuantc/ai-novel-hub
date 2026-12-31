import {
  ApartmentOutlined,
  DeleteOutlined,
  EditOutlined,
  MoreOutlined,
  PictureOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  ShareAltOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Collapse,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import type { MenuProps } from 'antd'
import { useMemo, useState, type DragEvent } from 'react'
import MediaImage from '../../../components/media/MediaImage'
import ShareToWorkshopModal from '../../../components/workshop/ShareToWorkshopModal'
import { useDramaSettings } from '../settings'
import {
  DRAMA_CANVAS_REF_MIME,
  DRAMA_CANVAS_WORKFLOW_MIME,
  type DragRefPayload,
  type DragWorkflowPayload,
} from './dragRef'
import { BUILTIN_WORKFLOW_PRESETS } from './workflowPresets'
import type { CanvasSources, CanvasWorkflow, CanvasWorkflowGraph, NodeType, RefType } from './types'

interface SourceRow {
  key: string
  refType: RefType
  refId: number
  nodeType: NodeType
  title: string
  subtitle: string
  searchText: string
  thumbObjectId: string | null
  isVideo: boolean
}

export type CanvasSidebarTab = 'sources' | 'workflows'

export default function CanvasSourcesPanel({
  activeTab,
  onTabChange,
  sources,
  loading,
  error,
  workflows,
  workflowsLoading,
  workflowsError,
  canEdit,
  onReload,
  onReloadWorkflows,
  onAddRef,
  onInsertWorkflow,
  onRenameWorkflow,
  onDeleteWorkflow,
}: {
  activeTab: CanvasSidebarTab
  onTabChange: (tab: CanvasSidebarTab) => void
  sources: CanvasSources | null
  loading: boolean
  error: string
  workflows: readonly CanvasWorkflow[]
  workflowsLoading: boolean
  workflowsError: string
  canEdit: boolean
  onReload: () => void
  onReloadWorkflows: () => void
  onAddRef: (payload: DragRefPayload) => void
  onInsertWorkflow: (graph: CanvasWorkflowGraph, name: string) => void
  onRenameWorkflow: (workflowId: number, name: string, description: string) => Promise<void>
  onDeleteWorkflow: (workflowId: number) => Promise<void>
}) {
  const { modal } = App.useApp()
  const settings = useDramaSettings()
  const [keyword, setKeyword] = useState('')
  const [editingWf, setEditingWf] = useState<CanvasWorkflow | null>(null)
  const [sharingWfId, setSharingWfId] = useState<number | null>(null)
  const [editBusy, setEditBusy] = useState(false)
  const [editForm] = Form.useForm<{ name: string; description: string }>()

  const groups = useMemo(() => {
    if (!sources) return []
    const q = keyword.trim().toLowerCase()
    const match = (text: string) => !q || text.toLowerCase().includes(q)

    const lookRows: SourceRow[] = sources.looks
      .map((item) => ({
        key: `look:${item.id}`,
        refType: 'look' as const,
        refId: item.id,
        nodeType: 'image' as const,
        title: `${item.character_name} · ${item.name}`,
        subtitle: item.is_default ? '默认造型' : '造型',
        searchText: `${item.character_name} ${item.name} ${item.image_prompt}`,
        thumbObjectId: item.media_object_id,
        isVideo: false,
      }))
      .filter((row) => match(row.searchText))

    const sceneRows: SourceRow[] = sources.scenes
      .map((item) => ({
        key: `scene:${item.id}`,
        refType: 'scene' as const,
        refId: item.id,
        nodeType: 'image' as const,
        title: item.location,
        subtitle: item.time_of_day || '场景',
        searchText: `${item.location} ${item.time_of_day} ${item.image_prompt}`,
        thumbObjectId: item.media_object_id,
        isVideo: false,
      }))
      .filter((row) => match(row.searchText))

    const propRows: SourceRow[] = sources.props
      .map((item) => ({
        key: `prop:${item.id}`,
        refType: 'prop' as const,
        refId: item.id,
        nodeType: 'image' as const,
        title: item.name,
        subtitle: item.category || '道具',
        searchText: `${item.name} ${item.category} ${item.image_prompt}`,
        thumbObjectId: item.media_object_id,
        isVideo: false,
      }))
      .filter((row) => match(row.searchText))

    const epSeq = new Map<number, number>()
    const shotRows: SourceRow[] = sources.shots
      .map((item) => {
        const seq = (epSeq.get(item.episode_id) ?? 0) + 1
        epSeq.set(item.episode_id, seq)
        return {
          key: `shot:${item.id}`,
          refType: 'shot' as const,
          refId: item.id,
          nodeType: 'video' as const,
          title: item.title || `第 ${item.episode_number} 集 · 第 ${seq} 镜`,
          subtitle: `第 ${item.episode_number} 集 · 第 ${seq} 镜`,
          searchText: `${item.episode_title} ${item.title} ${item.video_prompt}`,
          thumbObjectId: item.poster_object_id,
          isVideo: true,
        }
      })
      .filter((row) => match(row.searchText))

    return [
      { key: 'looks', label: `角色造型（${lookRows.length}）`, rows: lookRows },
      { key: 'scenes', label: `场景（${sceneRows.length}）`, rows: sceneRows },
      { key: 'props', label: `道具（${propRows.length}）`, rows: propRows },
      { key: 'shots', label: `分镜（${shotRows.length}）`, rows: shotRows },
    ]
  }, [sources, keyword])

  const filteredPresets = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    if (!q) return BUILTIN_WORKFLOW_PRESETS
    return BUILTIN_WORKFLOW_PRESETS.filter(
      (item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q),
    )
  }, [keyword])

  const filteredWorkflows = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    if (!q) return workflows
    return workflows.filter(
      (item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q),
    )
  }, [workflows, keyword])

  const handleDragRefStart = (event: DragEvent<HTMLDivElement>, row: SourceRow) => {
    if (!canEdit) return
    const payload: DragRefPayload = { ref_type: row.refType, ref_id: row.refId, type: row.nodeType }
    const serialized = JSON.stringify(payload)
    event.dataTransfer.setData(DRAMA_CANVAS_REF_MIME, serialized)
    event.dataTransfer.setData('text/plain', serialized)
    event.dataTransfer.effectAllowed = 'copy'
  }

  const handleDragWorkflowStart = (event: DragEvent<HTMLDivElement>, payload: DragWorkflowPayload) => {
    if (!canEdit) return
    event.dataTransfer.setData(DRAMA_CANVAS_WORKFLOW_MIME, JSON.stringify(payload))
    event.dataTransfer.effectAllowed = 'copy'
  }

  const handleEditSubmit = async () => {
    if (!editingWf || editBusy) return
    const values = await editForm.validateFields()
    setEditBusy(true)
    try {
      await onRenameWorkflow(editingWf.id, values.name.trim(), (values.description || '').trim())
      setEditingWf(null)
    } finally {
      setEditBusy(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div
        style={{
          padding: '10px 10px 8px',
          borderBottom: '1px solid var(--color-border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          <Segmented
            size="small"
            value={activeTab}
            options={[
              { label: '剧内素材', value: 'sources' },
              { label: `工作流（${workflows.length}/${settings.max_workflows_per_user}）`, value: 'workflows' },
            ]}
            onChange={(val) => onTabChange(val as CanvasSidebarTab)}
          />
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            loading={activeTab === 'sources' ? loading : workflowsLoading}
            aria-label={activeTab === 'sources' ? '刷新素材' : '刷新工作流'}
            onClick={activeTab === 'sources' ? onReload : onReloadWorkflows}
          />
        </div>
        <Input
          size="small"
          allowClear
          prefix={<SearchOutlined />}
          placeholder={activeTab === 'sources' ? '搜索造型、场景、道具、分镜' : '搜索内置预设或个人工作流'}
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {activeTab === 'sources'
            ? canEdit
              ? '拖拽或点击「+」将素材引用到画布'
              : '只读模式：可浏览剧内关联素材'
            : canEdit
              ? '拖拽或点击「+」将整组工作流插入画布'
              : '只读模式：可浏览工作流模板'}
        </Typography.Text>
      </div>

      {activeTab === 'sources' ? (
        <div className="drama-canvas-source-list">
          {error && (
            <Alert
              type="error"
              showIcon
              message={error}
              action={
                <Button size="small" onClick={onReload}>
                  重试
                </Button>
              }
            />
          )}
          {loading && !sources && <Spin />}
          {sources && (
            <Collapse
              size="small"
              ghost
              defaultActiveKey={['looks', 'scenes', 'props', 'shots']}
              items={groups.map((group) => ({
                key: group.key,
                label: group.label,
                children:
                  group.rows.length === 0 ? (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配素材" />
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {group.rows.map((row) => (
                        <div
                          key={row.key}
                          className={`drama-canvas-source-item${canEdit ? '' : ' is-readonly'}`}
                          draggable={canEdit}
                          onDragStart={(e) => handleDragRefStart(e, row)}
                        >
                          <div className="drama-canvas-source-thumb">
                            {row.thumbObjectId ? (
                              <MediaImage objectId={row.thumbObjectId} variant="thumb" loading="lazy" alt={row.title} />
                            ) : row.isVideo ? (
                              <VideoCameraOutlined />
                            ) : (
                              <PictureOutlined />
                            )}
                          </div>
                          <div className="drama-canvas-source-meta">
                            <div className="drama-canvas-source-title" title={row.title}>
                              {row.title}
                            </div>
                            <div className="drama-canvas-source-sub" title={row.subtitle}>
                              {row.subtitle}
                            </div>
                          </div>
                          {canEdit && (
                            <Button
                              size="small"
                              type="text"
                              icon={<PlusOutlined />}
                              aria-label={`加入画布：${row.title}`}
                              onClick={() =>
                                onAddRef({ ref_type: row.refType, ref_id: row.refId, type: row.nodeType })
                              }
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  ),
              }))}
            />
          )}
        </div>
      ) : (
        <div className="drama-canvas-source-list">
          {workflowsError && (
            <Alert
              type="error"
              showIcon
              message={workflowsError}
              action={
                <Button size="small" onClick={onReloadWorkflows}>
                  重试
                </Button>
              }
            />
          )}

          <div className="drama-canvas-wf-section-label">我的工作流（跨剧复用）</div>
          {workflowsLoading && workflows.length === 0 ? (
            <Spin size="small" />
          ) : filteredWorkflows.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                keyword.trim()
                  ? '无匹配的个人工作流'
                  : '框选节点或点击分组「存为模板」即可沉淀个人工作流'
              }
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {filteredWorkflows.map((wf) => (
                <div
                  key={wf.id}
                  className={`drama-canvas-wf-card${canEdit ? '' : ' is-readonly'}`}
                  draggable={canEdit}
                  onDragStart={(e) => handleDragWorkflowStart(e, { kind: 'custom', id: wf.id })}
                >
                  <div className="drama-canvas-wf-card-top">
                    <span className="drama-canvas-wf-card-title" title={wf.name}>
                      <ApartmentOutlined /> {wf.name}
                    </span>
                    <Space size={2}>
                      {canEdit && (
                        <Tooltip title="插入到画布">
                          <Button
                            size="small"
                            type="text"
                            icon={<PlusOutlined />}
                            aria-label={`插入工作流：${wf.name}`}
                            onClick={() => onInsertWorkflow(wf.graph, wf.name)}
                          />
                        </Tooltip>
                      )}
                      <Dropdown
                        trigger={['click']}
                        menu={{
                          items: [
                            { key: 'share', icon: <ShareAltOutlined />, label: '分享到创作工坊' },
                            ...(canEdit
                              ? [
                                  { key: 'edit', icon: <EditOutlined />, label: '编辑名称与说明' },
                                  { key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true },
                                ]
                              : []),
                          ] satisfies MenuProps['items'],
                          onClick: ({ key }) => {
                            if (key === 'share') {
                              setSharingWfId(wf.id)
                            } else if (key === 'edit') {
                              editForm.setFieldsValue({ name: wf.name, description: wf.description })
                              setEditingWf(wf)
                            } else if (key === 'delete') {
                              modal.confirm({
                                title: `删除工作流「${wf.name}」？`,
                                content: '不影响已插入画布的节点。',
                                okText: '删除',
                                cancelText: '取消',
                                okButtonProps: { danger: true },
                                onOk: () => onDeleteWorkflow(wf.id),
                              })
                            }
                          },
                        }}
                      >
                        <Button
                          size="small"
                          type="text"
                          icon={<MoreOutlined />}
                          aria-label={`更多操作：${wf.name}`}
                        />
                      </Dropdown>
                    </Space>
                  </div>
                  {wf.description && <div className="drama-canvas-wf-card-desc">{wf.description}</div>}
                  <div className="drama-canvas-wf-card-tags">
                    <Tag style={{ marginInlineEnd: 0 }}>{wf.node_count} 节点</Tag>
                    <Tag style={{ marginInlineEnd: 0 }}>{wf.edge_count} 连线</Tag>
                    {wf.group_count > 0 && <Tag style={{ marginInlineEnd: 0 }}>{wf.group_count} 分组</Tag>}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="drama-canvas-wf-section-label" style={{ marginTop: 10 }}>
            内置推荐预设
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {filteredPresets.map((preset) => (
              <div
                key={preset.id}
                className={`drama-canvas-wf-card${canEdit ? '' : ' is-readonly'}`}
                draggable={canEdit}
                onDragStart={(e) => handleDragWorkflowStart(e, { kind: 'preset', id: preset.id })}
              >
                <div className="drama-canvas-wf-card-top">
                  <span className="drama-canvas-wf-card-title" title={preset.name}>
                    <ApartmentOutlined /> {preset.name}
                  </span>
                  {canEdit && (
                    <Tooltip title="插入到画布">
                      <Button
                        size="small"
                        type="text"
                        icon={<PlusOutlined />}
                        aria-label={`插入预设：${preset.name}`}
                        onClick={() => onInsertWorkflow(preset.graph, preset.name)}
                      />
                    </Tooltip>
                  )}
                </div>
                <div className="drama-canvas-wf-card-desc">{preset.description}</div>
                <div className="drama-canvas-wf-card-tags">
                  <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>
                    内置
                  </Tag>
                  <Tag style={{ marginInlineEnd: 0 }}>{preset.graph.nodes.length} 节点</Tag>
                  <Tag style={{ marginInlineEnd: 0 }}>{preset.graph.edges.length} 连线</Tag>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <Modal
        open={Boolean(editingWf)}
        title="编辑工作流模板"
        okText="保存"
        cancelText="取消"
        confirmLoading={editBusy}
        onCancel={() => setEditingWf(null)}
        onOk={() => void handleEditSubmit()}
      >
        <Form form={editForm} layout="vertical">
          <Form.Item
            name="name"
            label="模板名称"
            rules={[
              { required: true, whitespace: true, message: '请输入模板名称' },
              { max: 100, message: '最多 100 字' },
            ]}
          >
            <Input maxLength={100} autoFocus />
          </Form.Item>
          <Form.Item name="description" label="说明" rules={[{ max: 500, message: '最多 500 字' }]}>
            <Input.TextArea rows={2} maxLength={500} />
          </Form.Item>
        </Form>
      </Modal>

      {sharingWfId !== null && (
        <ShareToWorkshopModal
          prepareSource={{ kind: 'drama_workflow', sourceId: sharingWfId }}
          onClose={() => setSharingWfId(null)}
        />
      )}
    </div>
  )
}

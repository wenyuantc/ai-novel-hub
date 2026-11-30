import {
  PictureOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { Alert, Button, Collapse, Empty, Input, Spin, Typography } from 'antd'
import { useMemo, useState, type DragEvent } from 'react'
import MediaImage from '../../../components/media/MediaImage'
import { DRAMA_CANVAS_REF_MIME, type DragRefPayload } from './dragRef'
import type { CanvasSources, NodeType, RefType } from './types'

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

export default function CanvasSourcesPanel({
  sources,
  loading,
  error,
  canEdit,
  onReload,
  onAddRef,
}: {
  sources: CanvasSources | null
  loading: boolean
  error: string
  canEdit: boolean
  onReload: () => void
  onAddRef: (payload: DragRefPayload) => void
}) {
  const [keyword, setKeyword] = useState('')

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

  const handleDragStart = (event: DragEvent<HTMLDivElement>, row: SourceRow) => {
    if (!canEdit) return
    const payload: DragRefPayload = { ref_type: row.refType, ref_id: row.refId, type: row.nodeType }
    const serialized = JSON.stringify(payload)
    event.dataTransfer.setData(DRAMA_CANVAS_REF_MIME, serialized)
    event.dataTransfer.setData('text/plain', serialized)
    event.dataTransfer.effectAllowed = 'copy'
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
          <Typography.Text strong>剧内素材</Typography.Text>
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            loading={loading}
            aria-label="刷新素材"
            onClick={onReload}
          />
        </div>
        <Input
          size="small"
          allowClear
          prefix={<SearchOutlined />}
          placeholder="搜索造型、场景、道具、分镜"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {canEdit ? '拖拽或点击「+」将素材引用到画布' : '只读模式：可浏览剧内关联素材'}
        </Typography.Text>
      </div>

      <div className="drama-canvas-source-list">
        {error && (
          <Alert
            type="error"
            showIcon
            message={error}
            action={<Button size="small" onClick={onReload}>重试</Button>}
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
                        onDragStart={(e) => handleDragStart(e, row)}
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
    </div>
  )
}

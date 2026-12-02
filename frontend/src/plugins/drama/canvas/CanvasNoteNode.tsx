import { CodeOutlined, EditOutlined, EyeOutlined, InfoCircleOutlined } from '@ant-design/icons'
import type { NodeProps } from '@xyflow/react'
import { App, Button, Input, Popover, Space, Tooltip, Typography } from 'antd'
import { memo, useContext, useRef, useState } from 'react'
import { usePalette } from '../../../theme/usePalette'
import { CanvasNodeResizer } from './CanvasNodeResizer'
import { buildNoteSettings, nodeDisplayTitle } from './model'
import { CanvasNodeActionContext, type BusinessFlowNode } from './nodeContext'
import NoteMarkdown from './NoteMarkdown'
import type { CanvasNode, CanvasNodeSettings, NoteColor } from './types'

const NOTE_COLORS: ReadonlyArray<{ key: NoteColor; label: string }> = [
  { key: 'default', label: '默认' },
  { key: 'blue', label: '海蓝' },
  { key: 'green', label: '松绿' },
  { key: 'amber', label: '琥珀' },
  { key: 'purple', label: '暮紫' },
  { key: 'rose', label: '绯红' },
]

/** 画布卡片与详情面板共用编辑器，设置更新始终保留标题和底色。 */
export function CanvasNoteEditor({
  node,
  canEdit,
  onTextChange,
  onSettingsChange,
  onOpenInspector,
  details = false,
}: {
  node: CanvasNode
  canEdit: boolean
  onTextChange: (nodeId: string, text: string) => void
  onSettingsChange: (nodeId: string, settings: CanvasNodeSettings) => void
  onOpenInspector?: (nodeId: string) => void
  details?: boolean
}) {
  const palette = usePalette()
  const { message } = App.useApp()
  const color = node.settings.color ?? 'amber'
  const tone = palette.canvasNotes[color]
  const [bodyDraft, setBodyDraft] = useState<{ nodeId: string; text: string } | null>(null)
  const [titleDraft, setTitleDraft] = useState<{ nodeId: string; text: string } | null>(null)
  const committedRef = useRef(false)
  const editing = canEdit && bodyDraft?.nodeId === node.id
  const body = editing ? bodyDraft.text : node.text
  const bodyLength = Array.from(body).length
  const title = titleDraft?.nodeId === node.id ? titleDraft.text : node.settings.title ?? ''

  const beginEditing = () => {
    if (!canEdit) return
    committedRef.current = false
    setBodyDraft({ nodeId: node.id, text: node.text })
  }

  const commitBody = () => {
    if (!canEdit || !editing || committedRef.current) return
    if (bodyLength > 20_000) {
      void message.warning('便签正文最多 20,000 字，请缩短后保存')
      return
    }
    committedRef.current = true
    if (body !== node.text) onTextChange(node.id, body)
    setBodyDraft(null)
  }

  const commitTitle = () => {
    if (!canEdit || titleDraft?.nodeId !== node.id) return
    const cleaned = title.replace(/\p{Cc}/gu, '').trim()
    if (Array.from(cleaned).length > 100) {
      void message.warning('便签标题最多 100 字，请缩短后保存')
      return
    }
    if (cleaned !== (node.settings.title ?? '')) {
      onSettingsChange(node.id, buildNoteSettings(node, { title: cleaned }))
    }
    setTitleDraft(null)
  }

  return (
    <div
      className={`drama-canvas-note-editor${details ? ' is-details' : ''}`}
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, color: tone.text }}
    >
      <div className="drama-canvas-note-header" style={{ background: tone.headerBg, padding: '8px 10px' }}>
        {canEdit ? (
          <Input
            className="drama-canvas-note-title nodrag nowheel"
            aria-label="便签标题"
            value={title}
            placeholder={nodeDisplayTitle(node)}
            variant="borderless"
            style={{ color: tone.text, paddingInline: 0, fontWeight: 600 }}
            onChange={(event) => setTitleDraft({ nodeId: node.id, text: event.target.value })}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.currentTarget.blur()
              }
            }}
          />
        ) : (
          <Typography.Text strong style={{ color: tone.text }}>
            {nodeDisplayTitle(node)}
          </Typography.Text>
        )}
        <Space size={4} wrap className="nodrag nopan">
          <Typography.Text style={{ color: tone.muted, fontSize: 12 }}>便签</Typography.Text>
          {canEdit && (
            <Popover
              trigger="click"
              title="便签底色"
              content={
                <div className="drama-canvas-note-colors" style={{ display: 'flex', gap: 6 }}>
                  {NOTE_COLORS.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={`drama-canvas-color-dot${item.key === color ? ' is-active' : ''}`}
                      aria-label={`便签底色：${item.label}`}
                      aria-pressed={item.key === color}
                      title={item.label}
                      style={{ background: palette.canvasNotes[item.key].dot }}
                      onClick={() => onSettingsChange(node.id, buildNoteSettings(node, { color: item.key }))}
                    />
                  ))}
                </div>
              }
            >
              <Button size="small" type="text" aria-label="选择便签底色" style={{ color: tone.text }}>
                底色
              </Button>
            </Popover>
          )}
          {canEdit && (
            <Tooltip title={editing ? '保存并预览（Ctrl/Cmd+Enter）' : '编辑 Markdown 备注'}>
              <Button
                size="small"
                type="text"
                icon={editing ? <EyeOutlined /> : <EditOutlined />}
                aria-label={editing ? '保存并预览便签' : '编辑便签正文'}
                style={{ color: tone.text }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={editing ? commitBody : beginEditing}
              />
            </Tooltip>
          )}
          {onOpenInspector && (
            <Tooltip title="打开便签详情">
              <Button
                size="small"
                type="text"
                icon={<InfoCircleOutlined />}
                aria-label="打开便签详情"
                style={{ color: tone.text }}
                onClick={() => onOpenInspector(node.id)}
              />
            </Tooltip>
          )}
        </Space>
      </div>
      <div className="drama-canvas-note-content nodrag nowheel" style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 12 }}>
        {editing ? (
          <Input.TextArea
            autoFocus
            className="drama-canvas-note-source nodrag nowheel"
            aria-label="便签 Markdown 正文"
            value={body}
            rows={details ? 10 : 5}
            status={bodyLength > 20_000 ? 'error' : undefined}
            showCount={{ formatter: () => `${bodyLength} / 20000` }}
            style={{ resize: 'none' }}
            onChange={(event) => setBodyDraft({ nodeId: node.id, text: event.target.value })}
            onBlur={commitBody}
            onKeyDown={(event) => {
              event.stopPropagation()
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                commitBody()
              }
            }}
          />
        ) : (
          <div
            className="drama-canvas-note-preview"
            onDoubleClick={(event) => {
              event.stopPropagation()
              beginEditing()
            }}
          >
            {node.text ? <NoteMarkdown text={node.text} /> : (
              <Typography.Paragraph style={{ color: tone.muted, margin: 0 }}>
                {canEdit ? '双击填写导演笔记、修改清单或 Markdown 备注…' : '暂无便签内容'}
              </Typography.Paragraph>
            )}
          </div>
        )}
      </div>
      {editing && (
        <div className="drama-canvas-note-hint" style={{ color: tone.muted, padding: '6px 12px', fontSize: 11 }}>
          <CodeOutlined /> Markdown · Ctrl/Cmd+Enter 或移出正文保存
        </div>
      )}
    </div>
  )
}

function areNoteNodePropsEqual(
  prev: NodeProps<BusinessFlowNode>,
  next: NodeProps<BusinessFlowNode>,
): boolean {
  return prev.selected === next.selected && prev.data.node === next.data.node
}

export const NoteCanvasNode = memo(function NoteCanvasNode({ data, selected }: NodeProps<BusinessFlowNode>) {
  const actions = useContext(CanvasNodeActionContext)
  const palette = usePalette()
  const { node } = data
  const tone = palette.canvasNotes[node.settings.color ?? 'amber']
  return (
    <article
      className={`drama-canvas-node drama-canvas-note-node${selected ? ' is-selected' : ''}`}
      data-testid={`canvas-node-${node.id}`}
      style={{ background: tone.bg, color: tone.text, borderColor: tone.border, height: '100%', minHeight: 160 }}
    >
      {actions.capabilities.canEdit && (
        <CanvasNodeResizer
          kind="note"
          isVisible={Boolean(selected)}
          onCommit={(rect) => actions.onResizeNode(node.id, rect)}
        />
      )}
      <CanvasNoteEditor
        node={node}
        canEdit={actions.capabilities.canEdit}
        onTextChange={actions.onTextChange}
        onSettingsChange={actions.onSettingsChange}
        onOpenInspector={actions.onOpenInspector}
      />
    </article>
  )
}, areNoteNodePropsEqual)

export default NoteCanvasNode

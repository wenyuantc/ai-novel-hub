import {
  AppstoreOutlined,
  CheckOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  ExportOutlined,
  HistoryOutlined,
  ImportOutlined,
  OrderedListOutlined,
  PartitionOutlined,
  PlusOutlined,
  RightOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { Handle, NodeResizer, Position, useConnection, type NodeProps } from '@xyflow/react'
import { Button, Dropdown, Input, InputNumber, Progress, Tag, Tooltip } from 'antd'
import { memo, useContext, useMemo, useState } from 'react'
import { CanvasNodeActionContext, type BusinessFlowNode } from './nodeContext'
import type { ScriptShotItem } from './types'
import { useDramaSettings } from '../settings'

const SHOT_COUNTS = [4, 6, 9, 12] as const

function readShots(params: Record<string, unknown> | undefined, defaultDuration: number): ScriptShotItem[] {
  const raw = params?.shots
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => ({
      index: typeof item.index === 'number' ? item.index : idx + 1,
      title: String(item.title ?? `镜头 ${idx + 1}`),
      shot_size: String(item.shot_size ?? '中景'),
      camera_move: String(item.camera_move ?? '固定'),
      visual_prompt: String(item.visual_prompt ?? ''),
      video_prompt: String(item.video_prompt ?? ''),
      dialogue: String(item.dialogue ?? ''),
      duration_seconds: typeof item.duration_seconds === 'number' ? item.duration_seconds : defaultDuration,
    }))
}

function areScriptNodePropsEqual(
  prev: NodeProps<BusinessFlowNode>,
  next: NodeProps<BusinessFlowNode>,
): boolean {
  return (
    prev.selected === next.selected &&
    prev.data.node === next.data.node &&
    prev.data.taskState === next.data.taskState &&
    prev.data.submitting === next.data.submitting &&
    prev.data.incomingTextCount === next.data.incomingTextCount &&
    prev.data.outgoingCount === next.data.outgoingCount
  )
}

export const ScriptCanvasNode = memo(function ScriptCanvasNode({
  data,
  selected,
}: NodeProps<BusinessFlowNode>) {
  const settings = useDramaSettings()
  const actions = useContext(CanvasNodeActionContext)
  const { node, taskState, submitting, incomingTextCount } = data
  const { capabilities } = actions

  const conn = useConnection((c) => ({
    inProgress: c.inProgress,
    fromNodeId: c.fromNode?.id ?? null,
    fromHandleType: c.fromHandle?.type ?? null,
  }))
  const connActive = Boolean(conn.inProgress && conn.fromNodeId && conn.fromNodeId !== node.id)
  const fromType = conn.fromHandleType === 'target' ? 'target' : 'source'
  const connOk = connActive ? actions.canConnectFrom(conn.fromNodeId!, node.id, fromType) : false
  const isValidTarget = connActive && fromType === 'source' && connOk
  const isValidSource = connActive && fromType === 'target' && connOk
  const isDimmed = connActive && !connOk

  const latest = node.latest_result
  const isRunning = Boolean(taskState) || latest?.status === 'pending' || latest?.status === 'generating'
  const isStale = !isRunning && Boolean(node.is_stale)
  const showError = !isRunning && latest?.status === 'failed' && latest.error_message
  const shotCount = node.settings.shot_count ?? 6

  const defaultDuration = Math.max(settings.shot_duration_min_seconds, Math.min(5, settings.shot_duration_max_seconds))
  const serverShots = useMemo(
    () => readShots(node.current_result?.params, defaultDuration),
    [node.current_result, defaultDuration],
  )
  const [draftState, setDraftState] = useState<{ resultId: number | null; shots: ScriptShotItem[] } | null>(null)
  const [expandedShotIdx, setExpandedShotIdx] = useState<number | null>(null)
  const [savingShots, setSavingShots] = useState(false)

  const editingShots =
    draftState && draftState.resultId === node.current_result_id ? draftState.shots : serverShots
  const shotsDirty = Boolean(draftState && draftState.resultId === node.current_result_id)

  const patchShot = (idx: number, patch: Partial<ScriptShotItem>) => {
    const next = editingShots.map((item, i) => (i === idx ? { ...item, ...patch } : item))
    setDraftState({ resultId: node.current_result_id, shots: next })
  }

  const handleSaveShots = async () => {
    if (!shotsDirty || savingShots) return
    setSavingShots(true)
    try {
      await actions.onUpdateScriptShots(node.id, editingShots)
      setDraftState(null)
    } finally {
      setSavingShots(false)
    }
  }

  const importMenuItems = useMemo(() => {
    const eps = actions.sources?.episodes ?? []
    const chs = actions.sources?.chapters ?? []
    const items: Array<{ key: string; label: string; disabled?: boolean; onClick?: () => void }> = []
    if (eps.length > 0) {
      eps.forEach((ep) => {
        items.push({
          key: `ep-${ep.id}`,
          label: `剧集 · 第 ${ep.number} 集 ${ep.title}`,
          disabled: !ep.text.trim(),
          onClick: () => {
            if (ep.text.trim()) actions.onTextChange(node.id, ep.text)
          },
        })
      })
    }
    if (chs.length > 0) {
      chs.slice(0, 20).forEach((ch) => {
        items.push({
          key: `ch-${ch.id}`,
          label: `小说 · 第 ${ch.chapter_no} 章 ${ch.title || '未命名'}`,
          disabled: !ch.text.trim(),
          onClick: () => {
            if (ch.text.trim()) actions.onTextChange(node.id, ch.text)
          },
        })
      })
    }
    if (items.length === 0) {
      items.push({ key: 'empty', label: '暂无可导入的剧集或章节', disabled: true })
    }
    return items
  }, [actions, node.id])

  return (
    <div
      className={`drama-canvas-node drama-canvas-script-node${selected ? ' is-selected' : ''}${isStale ? ' is-stale' : ''}${isDimmed ? ' is-dimmed-target' : ''}`}
      data-testid={`canvas-node-${node.id}`}
    >
      {capabilities.canEdit && (
        <NodeResizer
          isVisible={Boolean(selected)}
          minWidth={320}
          maxWidth={680}
          minHeight={240}
          maxHeight={760}
          lineClassName="drama-canvas-resizer-line"
          handleClassName="drama-canvas-resizer-handle"
          onResizeEnd={(_event, params) => {
            actions.onResizeNode(node.id, Math.round(params.width), Math.round(params.height))
          }}
        />
      )}

      <Handle
        type="target"
        position={Position.Left}
        className={`drama-canvas-handle is-target${isValidTarget ? ' is-valid-drop' : ''}`}
        title="输入端口：接入剧本/章纲文本节点"
      />
      {capabilities.canConnectNodes && (
        <button
          type="button"
          className="drama-canvas-port-plus is-left nodrag nopan"
          title="快速新建上游节点并连入"
          aria-label="快速新建上游节点"
          onClick={(event) => {
            event.stopPropagation()
            actions.onQuickAddFromPort(node.id, 'target', event.clientX, event.clientY)
          }}
        >
          <PlusOutlined />
        </button>
      )}
      <Handle
        type="source"
        position={Position.Right}
        className={`drama-canvas-handle is-source${isValidSource ? ' is-valid-drop' : ''}`}
        title="输出分镜脚本文本"
      />
      {capabilities.canConnectNodes && (
        <button
          type="button"
          className="drama-canvas-port-plus is-right nodrag nopan"
          title="快速新建下游节点并自动连线"
          aria-label="快速新建下游节点"
          onClick={(event) => {
            event.stopPropagation()
            actions.onQuickAddFromPort(node.id, 'source', event.clientX, event.clientY)
          }}
        >
          <PlusOutlined />
        </button>
      )}

      <div
        className="drama-canvas-node-header"
        title="双击展开右侧详情与历史面板"
        onDoubleClick={(event) => {
          event.stopPropagation()
          actions.onOpenInspector(node.id)
        }}
      >
        <div className="drama-canvas-node-heading">
          <Tag color="purple" icon={<OrderedListOutlined />} style={{ marginInlineEnd: 0 }}>
            剧本分镜
          </Tag>
          {editingShots.length > 0 && (
            <span className="drama-canvas-node-subtitle">{editingShots.length} 镜</span>
          )}
          {isRunning && (
            <Tag color="processing" style={{ marginInlineEnd: 0 }}>
              拆镜中
            </Tag>
          )}
          {!isRunning && latest?.status === 'failed' && (
            <Tag color="error" style={{ marginInlineEnd: 0 }}>
              失败
            </Tag>
          )}
          {isStale && (
            <Tooltip title={node.stale_reason || '上游输入已变更，建议重新拆镜'}>
              <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                已过期
              </Tag>
            </Tooltip>
          )}
        </div>
        <div className="drama-canvas-node-actions nodrag">
          {capabilities.canEdit && (
            <Dropdown trigger={['click']} menu={{ items: importMenuItems }}>
              <Tooltip title="从剧集或小说章节导入文本">
                <Button size="small" type="text" icon={<ImportOutlined />} aria-label="导入剧集或章节" />
              </Tooltip>
            </Dropdown>
          )}
          {isRunning && capabilities.canEdit && taskState && (
            <Tooltip title="取消拆镜">
              <Button
                size="small"
                type="text"
                danger
                icon={<StopOutlined />}
                aria-label="取消拆镜"
                onClick={() => actions.onCancelNode(node.id)}
              />
            </Tooltip>
          )}
          {!isRunning && capabilities.canGenerate && (
            <Tooltip title="AI 结构化拆镜">
              <Button
                size="small"
                type="text"
                loading={submitting}
                icon={<ThunderboltOutlined />}
                aria-label="拆解分镜"
                onClick={() => actions.onRunNode(node.id)}
              />
            </Tooltip>
          )}
          <Tooltip title={`属性与历史（${node.result_count}）`}>
            <Button
              size="small"
              type="text"
              icon={<HistoryOutlined />}
              aria-label="打开详情与历史"
              onClick={() => actions.onOpenInspector(node.id)}
            />
          </Tooltip>
          {capabilities.canEdit && (
            <>
              <Tooltip title="复制节点">
                <Button
                  size="small"
                  type="text"
                  disabled={isRunning}
                  icon={<CopyOutlined />}
                  aria-label="复制节点"
                  onClick={() => actions.onDuplicateNode(node.id)}
                />
              </Tooltip>
              <Tooltip title="删除节点">
                <Button
                  size="small"
                  type="text"
                  danger
                  disabled={isRunning}
                  icon={<DeleteOutlined />}
                  aria-label="删除节点"
                  onClick={() => actions.onDeleteNode(node.id)}
                />
              </Tooltip>
            </>
          )}
        </div>
      </div>

      <div className="drama-canvas-node-body">
        <textarea
          className="drama-canvas-textarea drama-canvas-inline-prompt nodrag nowheel"
          aria-label="剧本或故事大纲输入"
          placeholder={capabilities.canEdit ? '输入剧本/情节片段，或点击右上角导入剧集/章节…' : '暂无剧本内容'}
          value={node.text}
          readOnly={!capabilities.canEdit}
          onChange={(e) => actions.onTextChange(node.id, e.target.value)}
        />

        {taskState && <Progress size="small" percent={taskState.task.progress ?? 0} status="active" />}
        {showError && <div className="drama-canvas-node-error">{latest.error_message}</div>}

        {editingShots.length > 0 && (
          <div className="drama-canvas-script-shots nodrag nowheel" aria-label="结构化分镜列表">
            {editingShots.map((shot, idx) => {
              const isOpen = expandedShotIdx === idx
              return (
                <div key={idx} className={`drama-canvas-script-shot-item${isOpen ? ' is-open' : ''}`}>
                  <button
                    type="button"
                    className="drama-canvas-script-shot-head"
                    onClick={() => setExpandedShotIdx(isOpen ? null : idx)}
                  >
                    <span className="drama-canvas-script-shot-title">
                      {isOpen ? <DownOutlined /> : <RightOutlined />}
                      <strong>镜{idx + 1}</strong>
                      <span>{shot.title}</span>
                    </span>
                    <span className="drama-canvas-meta-chip">
                      {shot.shot_size} · {shot.duration_seconds}s
                    </span>
                  </button>
                  {isOpen && (
                    <div className="drama-canvas-script-shot-editor">
                      <div className="drama-canvas-script-shot-row">
                        <Input
                          size="small"
                          value={shot.title}
                          disabled={!capabilities.canEdit}
                          placeholder="镜头标题"
                          onChange={(e) => patchShot(idx, { title: e.target.value })}
                        />
                        <Input
                          size="small"
                          style={{ width: 72 }}
                          value={shot.shot_size}
                          disabled={!capabilities.canEdit}
                          placeholder="景别"
                          onChange={(e) => patchShot(idx, { shot_size: e.target.value })}
                        />
                        <InputNumber
                          size="small"
                          precision={0}
                          changeOnBlur={false}
                          min={settings.shot_duration_min_seconds}
                          max={settings.shot_duration_max_seconds}
                          style={{ width: 64 }}
                          value={shot.duration_seconds}
                          disabled={!capabilities.canEdit}
                          suffix="s"
                          onChange={(val) => patchShot(idx, { duration_seconds: Number(val ?? defaultDuration) })}
                        />
                      </div>
                      <Input.TextArea
                        size="small"
                        autoSize={{ minRows: 2, maxRows: 4 }}
                        value={shot.visual_prompt}
                        disabled={!capabilities.canEdit}
                        placeholder="关键帧生图提示词"
                        onChange={(e) => patchShot(idx, { visual_prompt: e.target.value })}
                      />
                      <Input.TextArea
                        size="small"
                        autoSize={{ minRows: 2, maxRows: 4 }}
                        value={shot.video_prompt}
                        disabled={!capabilities.canEdit}
                        placeholder="视频动态运镜提示词"
                        onChange={(e) => patchShot(idx, { video_prompt: e.target.value })}
                      />
                      <Input
                        size="small"
                        value={shot.dialogue}
                        disabled={!capabilities.canEdit}
                        placeholder="台词/旁白（可选）"
                        onChange={(e) => patchShot(idx, { dialogue: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {shotsDirty && capabilities.canEdit && (
          <Button
            size="small"
            type="primary"
            icon={<CheckOutlined />}
            loading={savingShots}
            className="nodrag"
            onClick={() => void handleSaveShots()}
          >
            保存分镜修改
          </Button>
        )}

        {editingShots.length > 0 && capabilities.canEdit && (
          <div className="drama-canvas-script-toolbar nodrag nopan">
            {capabilities.canGenerate && (
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    {
                      key: '3x3',
                      label: '生成 3×3 九宫格分镜图（9 镜）',
                      onClick: () => actions.onGenerateGrid(node.id, 3, 3),
                    },
                    {
                      key: '2x2',
                      label: '生成 2×2 四宫格分镜图（4 镜）',
                      onClick: () => actions.onGenerateGrid(node.id, 2, 2),
                    },
                  ],
                }}
              >
                <Button size="small" icon={<AppstoreOutlined />}>
                  宫格分镜图
                </Button>
              </Dropdown>
            )}
            <Tooltip title="一键在右侧创建分组与逐镜「提示词→生图→视频」工作流">
              <Button
                size="small"
                icon={<PartitionOutlined />}
                onClick={() => actions.onExpandShots(node.id, false)}
              >
                展开分镜流
              </Button>
            </Tooltip>
            <Tooltip title="批量写入到当前短剧的指定剧集分镜表">
              <Button
                size="small"
                icon={<ExportOutlined />}
                onClick={() => actions.onOpenEpisodeWriteback(node.id)}
              >
                写入剧集
              </Button>
            </Tooltip>
          </div>
        )}

        <div className="drama-canvas-node-footer nodrag">
          <div className="drama-canvas-node-footer-meta">
            <span className="drama-canvas-meta-chip">
              {incomingTextCount > 0 ? `入参：${incomingTextCount} 文本` : '独立剧本'}
            </span>
          </div>
          {capabilities.canEdit && (
            <div className="drama-canvas-candidate-pills" role="group" aria-label="目标分镜数">
              {SHOT_COUNTS.map((cnt) => (
                <button
                  key={cnt}
                  type="button"
                  className={`drama-canvas-candidate-pill${shotCount === cnt ? ' is-active' : ''}`}
                  title={`目标拆分为 ${cnt} 个镜头`}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (shotCount !== cnt) {
                      actions.onSettingsChange(node.id, { ...node.settings, shot_count: cnt })
                    }
                  }}
                >
                  {cnt}镜
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}, areScriptNodePropsEqual)

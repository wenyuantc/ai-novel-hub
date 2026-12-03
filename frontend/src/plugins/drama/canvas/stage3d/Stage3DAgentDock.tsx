/**
 * 3D 导演台内嵌悬浮 AI 对话搭景面板（对齐 LibTV 截图交互，内核直连项目智能体并支持模型自由切换）。
 * - 默认收起为 3D 视口底部悬浮条（左侧 `<` 折叠按钮 + `+` 快捷菜单 + 「描述想搭建的场景 / 继续补充描述」输入框 + 紧凑模型选择器 + 发送 ↑ / 停止 ■）；
 * - 展开后无缝向上拉出 `历史对话` 卡片（用户气泡、3D 搭建状态行、手动确认/预览卡片与单步撤回）；
 * - 复用 `useAgentConversation` 协议（SSE 实时流 + paused 5s 兜底轮询 + 前台重读 + `createAgentAccessRecovery` 失权停止）；
 * - 严格一次性、版本绑定自动确认与「场景已应用 / 轮次已结束」两阶段状态隔离；零硬编码颜色。
 */

import {
  ArrowUpOutlined,
  BorderOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  CodeSandboxOutlined,
  DownOutlined,
  EyeOutlined,
  LeftOutlined,
  LoadingOutlined,
  PlusOutlined,
  RightOutlined,
  RollbackOutlined,
} from '@ant-design/icons'
import { App, Button, Dropdown, Switch, Tooltip, Typography, type MenuProps } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { agentApi } from '../../../../api/agent'
import { errorMessage } from '../../../../api/client'
import { isOpenTask } from '../../../../api/tasks'
import type { AgentChange, AgentSendRequest } from '../../../../api/types'
import AIConfigSelect from '../../../../components/AIConfigSelect'
import { useAgentConversation } from '../../../../components/agent/useAgentConversation'
import { useAuthStore } from '../../../../stores/auth'
import { useTasksStore } from '../../../../stores/tasks'
import type { CanvasStage3DPalette } from '../../../../theme/palette'
import { canvasApi } from '../api'
import type { CanvasDetail } from '../types'
import {
  STAGE3D_AGENT_QUICK_PROMPTS,
  buildDockHistoryEntries,
  canVerifySingleStepUndo,
  evaluateAutoConfirmStage3DChange,
  extractStage3DPreviewDraft,
  resolveDockTurnStatus,
  stage3dAgentStorageKey,
  type ActiveAutoApplyTurn,
  type Stage3DAppliedUndoRecord,
} from './agentDockState'
import { cloneStage3DSettings } from './schema'
import type { Stage3DSettings } from './types'

export interface Stage3DAgentDockProps {
  projectId: number
  seriesId: number
  canvasId: number
  nodeId: string
  palette: CanvasStage3DPalette
  readOnly: boolean
  canUseAI: boolean
  draftEpoch: number
  isDirty: boolean
  savedBaseline: Stage3DSettings
  previewingChangeId: number | null
  onFlushBeforeAgentSend: () => Promise<boolean>
  onStage3DAppliedFromAgent: (
    freshCanvas: CanvasDetail,
    beforeScene: Stage3DSettings,
    change: AgentChange,
    sentDraftEpoch: number | null,
  ) => Stage3DAppliedUndoRecord | null
  onUndoAgentStage3D: (beforeScene: Stage3DSettings) => Promise<boolean>
  onTogglePreviewProposal: (changeId: number | null, draft: Stage3DSettings | null) => void
}

function readStoredConversationId(key: string): number | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const id = Number(raw)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

function writeStoredConversationId(key: string, id: number | null): void {
  try {
    if (id === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, String(id))
  } catch {
    // 隐私模式或存储配额受限时安全忽略
  }
}

interface Stage3DAgentSessionProps extends Stage3DAgentDockProps {
  conversationId: number
  dockCollapsed: boolean
  historyOpen: boolean
  autoApply: boolean
  aiConfigId: number | null
  inputText: string
  undoRecord: Stage3DAppliedUndoRecord | null
  activeAutoApplyTurn: ActiveAutoApplyTurn | null
  onChangeActiveAutoApplyTurn: (next: ActiveAutoApplyTurn | null) => void
  onChangeDockCollapsed: (next: boolean) => void
  onChangeHistoryOpen: (next: boolean) => void
  onChangeAutoApply: (next: boolean) => void
  onChangeAiConfigId: (next: number | null) => void
  onChangeInputText: (next: string) => void
  onChangeUndoRecord: (next: Stage3DAppliedUndoRecord | null) => void
  onResetConversation: () => void
}

function Stage3DAgentSession({
  projectId,
  seriesId,
  canvasId,
  nodeId,
  palette,
  readOnly,
  canUseAI,
  draftEpoch,
  isDirty,
  savedBaseline,
  previewingChangeId,
  conversationId,
  dockCollapsed,
  historyOpen,
  autoApply,
  aiConfigId,
  inputText,
  undoRecord,
  activeAutoApplyTurn,
  onChangeActiveAutoApplyTurn,
  onFlushBeforeAgentSend,
  onStage3DAppliedFromAgent,
  onUndoAgentStage3D,
  onTogglePreviewProposal,
  onChangeDockCollapsed,
  onChangeHistoryOpen,
  onChangeAutoApply,
  onChangeAiConfigId,
  onChangeInputText,
  onChangeUndoRecord,
  onResetConversation,
}: Stage3DAgentSessionProps) {
  const { message } = App.useApp()
  const noopUpdated = useCallback(() => {}, [])
  const conv = useAgentConversation(projectId, conversationId, noopUpdated)

  const [submitting, setSubmitting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const [manualNotice, setManualNotice] = useState<string | null>(null)
  const [consumedChangeKeys, setConsumedChangeKeys] = useState<ReadonlySet<string>>(() => new Set())

  const autoConfirmLockRef = useRef(false)
  const consumedChangeKeysRef = useRef<Set<string>>(new Set())
  const pendingSendEpochRef = useRef<{ sentDraftEpoch: number; prevTaskIdentity: string | null } | null>(null)
  const historyBodyRef = useRef<HTMLDivElement | null>(null)
  const savedBaselineRef = useRef(savedBaseline)
  const draftEpochRef = useRef(draftEpoch)

  useEffect(() => {
    savedBaselineRef.current = savedBaseline
    draftEpochRef.current = draftEpoch
  }, [savedBaseline, draftEpoch])

  // 当本会话发出新消息后，把新生成的 active_task 精确绑定到 activeAutoApplyTurn
  useEffect(() => {
    const pending = pendingSendEpochRef.current
    const active = conv.detail?.active_task
    if (!pending || !active || !active.task_key) return
    const curIdentity = `${active.id}:${active.task_key}`
    if (curIdentity === pending.prevTaskIdentity) return
    pendingSendEpochRef.current = null
    queueMicrotask(() => {
      onChangeActiveAutoApplyTurn({
        conversationId,
        turnTaskId: active.id,
        turnTaskKey: active.task_key!,
        sentDraftEpoch: pending.sentDraftEpoch,
        consumed: false,
      })
    })
  }, [conv.detail?.active_task, conversationId, onChangeActiveAutoApplyTurn])

  // 确认指定 3D 搭景提案并立即刷新 3D 视口 + 登记单步撤回凭据
  const executeConfirmChange = useCallback(
    async (change: AgentChange, sentEpochForSync: number | null, isAuto: boolean) => {
      if (confirming) return
      setConfirming(true)
      const beforeScene = cloneStage3DSettings(savedBaselineRef.current)
      try {
        onTogglePreviewProposal(null, null)
        const ok = await conv.change(change, 'confirm')
        if (!ok) {
          if (isAuto) {
            setManualNotice('自动应用未完成（可能画布版本已变更），请核对最新方案后手动确认。')
          }
          return
        }
        try {
          const fresh = await canvasApi.get(canvasId)
          const record = onStage3DAppliedFromAgent(fresh, beforeScene, change, sentEpochForSync)
          if (record) {
            onChangeUndoRecord(record)
          }
          setManualNotice(null)
        } catch (err) {
          message.warning(`3D 舞台已落库，但同步画布视图失败：${errorMessage(err)}`)
        }
      } finally {
        setConfirming(false)
      }
    },
    [
      confirming,
      conv,
      canvasId,
      onStage3DAppliedFromAgent,
      onChangeUndoRecord,
      onTogglePreviewProposal,
      message,
    ],
  )

  // 计算当前是否满足一次性版本绑定自动确认门禁（纯派生状态，无 ref 渲染期读取）
  const autoConfirmDecision = useMemo(
    () =>
      evaluateAutoConfirmStage3DChange({
        autoApplyEnabled: autoApply && !readOnly,
        writable: conv.writable,
        lost: conv.lost,
        conversationId,
        canvasId,
        nodeId,
        activeTask: conv.detail?.active_task,
        changes: conv.detail?.changes ?? [],
        activeTurn: activeAutoApplyTurn,
        currentDraftEpoch: draftEpoch,
        consumedChangeKeys,
      }),
    [
      autoApply,
      readOnly,
      conv.writable,
      conv.lost,
      conv.detail?.active_task,
      conv.detail?.changes,
      conversationId,
      canvasId,
      nodeId,
      activeAutoApplyTurn,
      draftEpoch,
      consumedChangeKeys,
    ],
  )

  const derivedManualNotice =
    manualNotice ??
    (autoConfirmDecision.action === 'manual' &&
    autoApply &&
    conv.detail?.active_task?.status === 'paused'
      ? autoConfirmDecision.reason
      : null)

  // 一次性版本绑定自动确认执行（同步 ref 锁 + 一次性消费账本，防止 StrictMode / 409 重试）
  useEffect(() => {
    if (autoConfirmDecision.action === 'wait') return

    if (autoConfirmDecision.action === 'manual') {
      if (autoApply && conv.detail?.active_task?.status === 'paused' && !historyOpen) {
        queueMicrotask(() => onChangeHistoryOpen(true))
      }
      return
    }

    const targetChange = autoConfirmDecision.change
    if (
      autoConfirmLockRef.current ||
      confirming ||
      conv.busy ||
      (targetChange.change_key && consumedChangeKeysRef.current.has(targetChange.change_key))
    ) {
      return
    }
    autoConfirmLockRef.current = true
    if (targetChange.change_key) {
      consumedChangeKeysRef.current.add(targetChange.change_key)
      const nextSet = new Set(consumedChangeKeysRef.current)
      queueMicrotask(() => setConsumedChangeKeys(nextSet))
    }
    const sentEpoch = activeAutoApplyTurn?.sentDraftEpoch ?? null
    if (activeAutoApplyTurn) {
      const consumedTurn = { ...activeAutoApplyTurn, consumed: true }
      queueMicrotask(() => onChangeActiveAutoApplyTurn(consumedTurn))
    }

    void executeConfirmChange(targetChange, sentEpoch, true).finally(() => {
      autoConfirmLockRef.current = false
    })
  }, [
    autoConfirmDecision,
    autoApply,
    conv.detail?.active_task?.status,
    conv.busy,
    confirming,
    historyOpen,
    activeAutoApplyTurn,
    onChangeActiveAutoApplyTurn,
    executeConfirmChange,
    onChangeHistoryOpen,
  ])

  // 若对话不再处于 paused 或目标提案已非 proposed，退出只读预览态
  useEffect(() => {
    if (previewingChangeId === null) return
    const stillProposed = conv.detail?.changes.some(
      (c) => c.id === previewingChangeId && c.status === 'proposed',
    )
    if (!stillProposed) {
      onTogglePreviewProposal(null, null)
    }
  }, [previewingChangeId, conv.detail?.changes, onTogglePreviewProposal])

  const historyEntries = useMemo(
    () => buildDockHistoryEntries(conv.detail, canvasId, nodeId),
    [conv.detail, canvasId, nodeId],
  )

  const latestToolLabel = useMemo(() => {
    const running = [...conv.steps].reverse().find((s) => s.ok === undefined)
    return running?.label ?? null
  }, [conv.steps])

  const turnStatus = useMemo(
    () =>
      resolveDockTurnStatus({
        activeTask: conv.detail?.active_task,
        lastTask: conv.lastTask,
        changes: conv.detail?.changes ?? [],
        canvasId,
        nodeId,
        submitting,
        confirming,
        activeToolLabel: latestToolLabel,
      }),
    [
      conv.detail?.active_task,
      conv.detail?.changes,
      conv.lastTask,
      canvasId,
      nodeId,
      submitting,
      confirming,
      latestToolLabel,
    ],
  )

  // 自动滚动历史对话到底部
  useEffect(() => {
    if (!historyOpen || !historyBodyRef.current) return
    historyBodyRef.current.scrollTop = historyBodyRef.current.scrollHeight
  }, [historyOpen, historyEntries.length, turnStatus.phase, turnStatus.label])

  const hasHistory = historyEntries.length > 0
  const activeTask = conv.detail?.active_task
  const canStop = Boolean(activeTask && isOpenTask(activeTask.status) && conv.writable && !conv.lost)
  const sendDisabled =
    readOnly ||
    !canUseAI ||
    !conv.writable ||
    conv.lost ||
    conv.historySealed ||
    turnStatus.inputBlocked ||
    !inputText.trim()

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? inputText).trim()
    if (!text || readOnly || !canUseAI || turnStatus.inputBlocked || conv.busy || !conv.writable || conv.lost) {
      return
    }
    setSubmitting(true)
    setManualNotice(null)
    onTogglePreviewProposal(null, null)
    try {
      if (isDirty) {
        const flushed = await onFlushBeforeAgentSend()
        if (!flushed) {
          message.warning('请先解决舞台保存冲突后再发送 AI 搭景指令')
          return
        }
      }
      const prevTask = conv.detail?.active_task
      pendingSendEpochRef.current = {
        sentDraftEpoch: draftEpochRef.current,
        prevTaskIdentity: prevTask && prevTask.task_key ? `${prevTask.id}:${prevTask.task_key}` : null,
      }
      const payload: AgentSendRequest = {
        content: text,
        ai_config_id: aiConfigId ?? undefined,
        page_context: {
          route: window.location.pathname,
          drama_series_id: seriesId,
          drama_canvas_id: canvasId,
          drama_stage3d_node_id: nodeId,
          selected_node_ids: [nodeId],
        },
      }
      const accepted = await conv.send(payload)
      if (accepted) {
        onChangeInputText('')
        onChangeHistoryOpen(true)
      } else {
        pendingSendEpochRef.current = null
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleStop = () => {
    if (!activeTask || !canStop) return
    void conv.cancel(activeTask)
  }

  const handleUndoLatest = async () => {
    if (!undoRecord || undoing || readOnly) return
    const check = canVerifySingleStepUndo(undoRecord, savedBaselineRef.current)
    if (!check.ok) {
      message.warning(check.reason ?? '舞台已有后续变更，请使用画布撤销或手动调整')
      return
    }
    setUndoing(true)
    try {
      const ok = await onUndoAgentStage3D(undoRecord.before)
      if (ok) {
        onChangeUndoRecord(null)
        message.success('已撤回此步 AI 3D 搭景修改')
      }
    } finally {
      setUndoing(false)
    }
  }

  const plusMenuItems: MenuProps['items'] = [
    ...STAGE3D_AGENT_QUICK_PROMPTS.map((item, idx) => ({
      key: `preset-${idx}`,
      label: item.label,
      disabled: turnStatus.inputBlocked || readOnly || !canUseAI,
      onClick: () => {
        onChangeInputText(item.prompt)
        void handleSend(item.prompt)
      },
    })),
    { type: 'divider' },
    {
      key: 'toggle-history',
      label: historyOpen ? '收起历史对话' : '展开历史对话',
      onClick: () => onChangeHistoryOpen(!historyOpen),
    },
    {
      key: 'new-conv',
      label: '开启新 3D 搭景对话',
      disabled: turnStatus.inputBlocked,
      onClick: () => {
        onChangeActiveAutoApplyTurn(null)
        onTogglePreviewProposal(null, null)
        onChangeUndoRecord(null)
        onResetConversation()
      },
    },
  ]

  if (dockCollapsed) {
    return (
      <div className="drama-stage3d-agent-dock is-collapsed">
        <Tooltip title="展开 AI 3D 场景搭建助手">
          <button
            type="button"
            className="drama-stage3d-dock-circle-btn"
            style={{
              background: palette.dockBg,
              borderColor: palette.dockBorder,
              color: palette.dockText,
            }}
            aria-label="展开 AI 3D 搭景助手"
            onClick={() => onChangeDockCollapsed(false)}
          >
            <RightOutlined />
          </button>
        </Tooltip>
      </div>
    )
  }

  return (
    <div className="drama-stage3d-agent-dock">
      {/* 左侧圆形收起按钮（对齐 LibTV `<` 按钮） */}
      <Tooltip title="收起 AI 3D 搭景助手">
        <button
          type="button"
          className="drama-stage3d-dock-circle-btn"
          style={{
            background: palette.dockBg,
            borderColor: palette.dockBorder,
            color: palette.dockText,
          }}
          aria-label="收起 AI 3D 搭景助手"
          onClick={() => onChangeDockCollapsed(true)}
        >
          <LeftOutlined />
        </button>
      </Tooltip>

      {/* 右侧悬浮卡片容器（展开时带历史对话面板 + 底部圆角输入框；收起时仅展示圆角输入框） */}
      <div
        className={`drama-stage3d-dock-card${historyOpen ? ' is-expanded' : ''}`}
        style={{
          background: palette.dockBg,
          borderColor: palette.dockBorder,
          color: palette.dockText,
          boxShadow: palette.dockShadow,
        }}
      >
        {historyOpen && (
          <div className="drama-stage3d-dock-history">
            <div
              className="drama-stage3d-dock-history-head"
              style={{ borderColor: palette.dockBorder }}
            >
              <span style={{ color: palette.dockMuted, fontSize: 12 }}>历史对话</span>
              <div className="drama-stage3d-dock-history-tools">
                <Tooltip title="开启后，仅当本轮单条提案指向当前 3D 导演台且期间无手工改动时自动一次性落盘；否则转为人工确认">
                  <span className="drama-stage3d-dock-auto-toggle" style={{ color: palette.dockMuted }}>
                    <span>直出应用</span>
                    <Switch
                      size="small"
                      disabled={readOnly || turnStatus.inputBlocked}
                      checked={autoApply}
                      onChange={onChangeAutoApply}
                    />
                  </span>
                </Tooltip>
                <button
                  type="button"
                  className="drama-stage3d-dock-icon-btn"
                  style={{ color: palette.dockMuted }}
                  aria-label="收起历史对话"
                  onClick={() => onChangeHistoryOpen(false)}
                >
                  <DownOutlined />
                </button>
              </div>
            </div>

            {conv.readOnlyNotice && (
              <div className="drama-stage3d-dock-notice" style={{ color: palette.dockMuted }}>
                {conv.readOnlyNotice}
              </div>
            )}
            {derivedManualNotice && (
              <div className="drama-stage3d-dock-notice" style={{ color: palette.dockMuted }}>
                {derivedManualNotice}
              </div>
            )}
            {conv.error && (
              <div className="drama-stage3d-dock-notice" style={{ color: palette.dockStatusErr }}>
                {conv.error}
              </div>
            )}

            <div className="drama-stage3d-dock-history-body" ref={historyBodyRef}>
              {historyEntries.length === 0 && !turnStatus.inputBlocked && (
                <div className="drama-stage3d-dock-empty" style={{ color: palette.dockMuted }}>
                  输入自然语言即可定制角色人数、站位、道具、机位景别与打斗关键帧动画，或点击左下角 `+` 选择模板。
                </div>
              )}

              {historyEntries.map((entry) => {
                if (entry.kind === 'user') {
                  return (
                    <div key={entry.key} className="drama-stage3d-dock-user-row">
                      <div
                        className="drama-stage3d-dock-user-bubble"
                        style={{
                          background: palette.dockBubbleBg,
                          color: palette.dockText,
                        }}
                      >
                        {entry.text}
                      </div>
                    </div>
                  )
                }

                if (entry.kind === 'assistant') {
                  return (
                    <div
                      key={entry.key}
                      className="drama-stage3d-dock-assistant-note"
                      style={{ color: palette.dockMuted }}
                    >
                      {entry.text}
                    </div>
                  )
                }

                const ch = entry.change
                const isPendingProposal = ch?.status === 'proposed'
                const previewDraft = ch && isPendingProposal ? extractStage3DPreviewDraft(ch, canvasId, nodeId) : null
                const isPreviewingThis = Boolean(ch && previewingChangeId === ch.id)
                const isUndoableThis = Boolean(ch && undoRecord && undoRecord.changeId === ch.id && ch.status === 'executed')

                return (
                  <div key={entry.key} className="drama-stage3d-dock-status-block">
                    <div
                      className="drama-stage3d-dock-status-row"
                      style={{
                        color:
                          entry.statusTone === 'success'
                            ? palette.dockText
                            : entry.statusTone === 'error'
                              ? palette.dockStatusErr
                              : palette.dockMuted,
                      }}
                    >
                      {entry.statusTone === 'success' ? (
                        <CheckCircleOutlined style={{ color: palette.dockStatusOk }} />
                      ) : entry.statusTone === 'error' ? (
                        <CloseCircleOutlined style={{ color: palette.dockStatusErr }} />
                      ) : (
                        <CodeSandboxOutlined />
                      )}
                      <span>{entry.text}</span>
                      {isUndoableThis && !readOnly && (
                        <Button
                          size="small"
                          type="link"
                          icon={<RollbackOutlined />}
                          loading={undoing}
                          disabled={turnStatus.inputBlocked}
                          style={{ paddingInline: 4, height: 'auto' }}
                          onClick={() => void handleUndoLatest()}
                        >
                          撤回此步
                        </Button>
                      )}
                    </div>

                    {entry.summaryLine && (
                      <div className="drama-stage3d-dock-summary-sub" style={{ color: palette.dockMuted }}>
                        {entry.summaryLine}
                      </div>
                    )}

                    {isPendingProposal && ch && !readOnly && (
                      <div
                        className="drama-stage3d-dock-proposal-actions"
                        style={{ borderColor: palette.dockBorder }}
                      >
                        {previewDraft && (
                          <Button
                            size="small"
                            type={isPreviewingThis ? 'primary' : 'default'}
                            ghost={isPreviewingThis}
                            icon={<EyeOutlined />}
                            onClick={() =>
                              onTogglePreviewProposal(
                                isPreviewingThis ? null : ch.id,
                                isPreviewingThis ? null : previewDraft,
                              )
                            }
                          >
                            {isPreviewingThis ? '退出预览' : '预览效果'}
                          </Button>
                        )}
                        <Button
                          size="small"
                          type="primary"
                          loading={confirming || conv.actingKey === ch.change_key}
                          disabled={conv.busy || confirming || !conv.writable}
                          onClick={() => void executeConfirmChange(ch, null, false)}
                        >
                          应用到 3D 舞台
                        </Button>
                        <Button
                          size="small"
                          danger
                          disabled={conv.busy || confirming || !conv.writable}
                          onClick={() => {
                            onTogglePreviewProposal(null, null)
                            void conv.change(ch, 'reject')
                          }}
                        >
                          拒绝
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })}

              {/* 实时运行态 / 场景已应用等待收尾总结态 */}
              {turnStatus.inputBlocked && turnStatus.label && (
                <div
                  className="drama-stage3d-dock-status-row"
                  style={{ color: palette.dockMuted }}
                >
                  <LoadingOutlined />
                  <span>{turnStatus.label}</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 底部药丸形输入框 + 紧凑模型选择器 + 发送/停止按钮 */}
        <div
          className="drama-stage3d-dock-input-bar"
          style={{
            background: palette.dockBg,
            borderColor: palette.dockBorder,
          }}
        >
          <Dropdown menu={{ items: plusMenuItems }} trigger={['click']}>
            <Tooltip title="快捷 3D 场景指令与对话菜单">
              <button
                type="button"
                className="drama-stage3d-dock-icon-btn"
                style={{ color: palette.dockText }}
                aria-label="快捷指令与菜单"
              >
                <PlusOutlined />
              </button>
            </Tooltip>
          </Dropdown>

          <input
            type="text"
            className="drama-stage3d-dock-input"
            style={{ color: palette.dockText }}
            disabled={readOnly || !canUseAI || turnStatus.inputBlocked || !conv.writable || conv.lost}
            placeholder={hasHistory ? '继续补充描述' : '描述想搭建的场景'}
            aria-label={hasHistory ? '继续补充描述' : '描述想搭建的场景'}
            value={inputText}
            onFocus={() => {
              if (hasHistory && !historyOpen) onChangeHistoryOpen(true)
            }}
            onChange={(e) => onChangeInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSend()
              }
            }}
          />

          {/* 显眼且紧凑的模型选择器（随时切换文本模型，轮次进行中禁用） */}
          <div className="drama-stage3d-dock-model-select" title="选择用于 3D 场景搭建与动作编排的大模型">
            <AIConfigSelect
              compact
              size="small"
              modelType="text"
              disabled={readOnly || !canUseAI || turnStatus.inputBlocked}
              value={aiConfigId}
              onChange={onChangeAiConfigId}
            />
          </div>

          {canStop ? (
            <Tooltip title="停止本次 3D 场景搭建">
              <button
                type="button"
                className="drama-stage3d-dock-action-btn is-stop"
                style={{
                  background: palette.dockText,
                  color: palette.dockBg,
                }}
                aria-label="停止 AI 搭建"
                onClick={handleStop}
              >
                <BorderOutlined />
              </button>
            </Tooltip>
          ) : (
            <Tooltip title={turnStatus.inputBlocked ? turnStatus.label : '发送 3D 场景搭建指令 (Enter)'}>
              <button
                type="button"
                className="drama-stage3d-dock-action-btn"
                disabled={sendDisabled}
                style={{
                  background: sendDisabled ? palette.dockBubbleBg : palette.timelinePlayhead,
                  color: sendDisabled ? palette.dockMuted : palette.dockBubbleText,
                }}
                aria-label="发送搭建指令"
                onClick={() => void handleSend()}
              >
                <ArrowUpOutlined />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
    </div>
  )
}

export default function Stage3DAgentDock(props: Stage3DAgentDockProps) {
  const {
    projectId,
    seriesId,
    canvasId,
    nodeId,
    palette,
    readOnly,
    canUseAI,
    draftEpoch,
    isDirty,
    onFlushBeforeAgentSend,
  } = props
  const { message } = App.useApp()
  const userId = useAuthStore((s) => s.user?.id)
  const trackTask = useTasksStore((s) => s.track)
  const storageKey = useMemo(
    () => stage3dAgentStorageKey(userId, projectId, canvasId, nodeId),
    [userId, projectId, canvasId, nodeId],
  )

  const [conversationId, setConversationId] = useState<number | null>(() => readStoredConversationId(storageKey))
  const [dockCollapsed, setDockCollapsed] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [autoApply, setAutoApply] = useState(true)
  const [aiConfigId, setAiConfigId] = useState<number | null>(null)
  const [inputText, setInputText] = useState('')
  const [creating, setCreating] = useState(false)
  const [undoRecord, setUndoRecord] = useState<Stage3DAppliedUndoRecord | null>(null)
  const [activeAutoApplyTurn, setActiveAutoApplyTurn] = useState<ActiveAutoApplyTurn | null>(null)
  const draftEpochRef = useRef(draftEpoch)
  useEffect(() => {
    draftEpochRef.current = draftEpoch
  }, [draftEpoch])

  // 校验本地缓存的 conversationId 是否仍属于当前作品且未被删除
  useEffect(() => {
    const stored = readStoredConversationId(storageKey)
    if (!stored || !canUseAI) return
    let active = true
    const ac = new AbortController()
    void agentApi
      .list(projectId, ac.signal, () => active)
      .then((list) => {
        if (!active) return
        if (!list.some((item) => item.id === stored)) {
          writeStoredConversationId(storageKey, null)
          setConversationId(null)
        } else {
          setConversationId(stored)
        }
      })
      .catch(() => {
        // 网络波动时保留原 ID，由内层 useAgentConversation 处理恢复或清理
      })
    return () => {
      active = false
      ac.abort()
    }
  }, [storageKey, projectId, canUseAI])

  const handleFirstSend = async (overrideText?: string) => {
    const text = (overrideText ?? inputText).trim()
    if (!text || readOnly || !canUseAI || creating) return
    setCreating(true)
    try {
      if (isDirty) {
        const flushed = await onFlushBeforeAgentSend()
        if (!flushed) {
          message.warning('请先解决舞台保存冲突后再发送 AI 搭景指令')
          return
        }
      }
      const created = await agentApi.create(projectId, '3D 导演台搭景')
      writeStoredConversationId(storageKey, created.id)
      const sent = await agentApi.send(projectId, created.id, {
        content: text,
        ai_config_id: aiConfigId ?? undefined,
        page_context: {
          route: window.location.pathname,
          drama_series_id: seriesId,
          drama_canvas_id: canvasId,
          drama_stage3d_node_id: nodeId,
          selected_node_ids: [nodeId],
        },
      })
      trackTask(sent.task)
      if (sent.task.task_key) {
        setActiveAutoApplyTurn({
          conversationId: created.id,
          turnTaskId: sent.task.id,
          turnTaskKey: sent.task.task_key,
          sentDraftEpoch: draftEpochRef.current,
          consumed: false,
        })
      }
      setInputText('')
      setHistoryOpen(true)
      setConversationId(created.id)
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  if (readOnly && !conversationId) {
    return null
  }

  if (conversationId !== null) {
    return (
      <Stage3DAgentSession
        {...props}
        conversationId={conversationId}
        dockCollapsed={dockCollapsed}
        historyOpen={historyOpen}
        autoApply={autoApply}
        aiConfigId={aiConfigId}
        inputText={inputText}
        undoRecord={undoRecord}
        activeAutoApplyTurn={activeAutoApplyTurn}
        onChangeActiveAutoApplyTurn={setActiveAutoApplyTurn}
        onChangeDockCollapsed={setDockCollapsed}
        onChangeHistoryOpen={setHistoryOpen}
        onChangeAutoApply={setAutoApply}
        onChangeAiConfigId={setAiConfigId}
        onChangeInputText={setInputText}
        onChangeUndoRecord={setUndoRecord}
        onResetConversation={() => {
          writeStoredConversationId(storageKey, null)
          setConversationId(null)
          setHistoryOpen(false)
        }}
      />
    )
  }

  if (dockCollapsed) {
    return (
      <div className="drama-stage3d-agent-dock is-collapsed">
        <Tooltip title="展开 AI 3D 场景搭建助手">
          <button
            type="button"
            className="drama-stage3d-dock-circle-btn"
            style={{
              background: palette.dockBg,
              borderColor: palette.dockBorder,
              color: palette.dockText,
            }}
            aria-label="展开 AI 3D 搭景助手"
            onClick={() => setDockCollapsed(false)}
          >
            <RightOutlined />
          </button>
        </Tooltip>
      </div>
    )
  }

  const idlePlusMenu: MenuProps['items'] = [
    ...STAGE3D_AGENT_QUICK_PROMPTS.map((item, idx) => ({
      key: `idle-preset-${idx}`,
      label: item.label,
      disabled: readOnly || !canUseAI || creating,
      onClick: () => {
        setInputText(item.prompt)
        void handleFirstSend(item.prompt)
      },
    })),
    { type: 'divider' },
    {
      key: 'idle-auto-apply',
      label: (
        <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Typography.Text style={{ fontSize: 12 }}>AI 生成后直出应用</Typography.Text>
          <Switch size="small" checked={autoApply} onChange={setAutoApply} />
        </span>
      ),
    },
  ]

  const idleSendDisabled = readOnly || !canUseAI || creating || !inputText.trim()

  return (
    <div className="drama-stage3d-agent-dock">
      <Tooltip title="收起 AI 3D 搭景助手">
        <button
          type="button"
          className="drama-stage3d-dock-circle-btn"
          style={{
            background: palette.dockBg,
            borderColor: palette.dockBorder,
            color: palette.dockText,
          }}
          aria-label="收起 AI 3D 搭景助手"
          onClick={() => setDockCollapsed(true)}
        >
          <LeftOutlined />
        </button>
      </Tooltip>

      <div
        className="drama-stage3d-dock-card"
        style={{
          background: palette.dockBg,
          borderColor: palette.dockBorder,
          color: palette.dockText,
          boxShadow: palette.dockShadow,
        }}
      >
        <div
          className="drama-stage3d-dock-input-bar"
          style={{
            background: palette.dockBg,
            borderColor: palette.dockBorder,
          }}
        >
          <Dropdown menu={{ items: idlePlusMenu }} trigger={['click']}>
            <Tooltip title="选择 3D 场景快捷指令">
              <button
                type="button"
                className="drama-stage3d-dock-icon-btn"
                style={{ color: palette.dockText }}
                aria-label="选择 3D 场景快捷指令"
              >
                <PlusOutlined />
              </button>
            </Tooltip>
          </Dropdown>

          <input
            type="text"
            className="drama-stage3d-dock-input"
            style={{ color: palette.dockText }}
            disabled={readOnly || !canUseAI || creating}
            placeholder={canUseAI ? '描述想搭建的场景' : '当前权限暂不可调用 AI 搭景'}
            aria-label="描述想搭建的场景"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleFirstSend()
              }
            }}
          />

          <div className="drama-stage3d-dock-model-select" title="选择用于 3D 场景搭建与动作编排的大模型">
            <AIConfigSelect
              compact
              size="small"
              modelType="text"
              disabled={readOnly || !canUseAI || creating}
              value={aiConfigId}
              onChange={setAiConfigId}
            />
          </div>

          <Tooltip title="发送 3D 场景搭建指令 (Enter)">
            <button
              type="button"
              className="drama-stage3d-dock-action-btn"
              disabled={idleSendDisabled}
              style={{
                background: idleSendDisabled ? palette.dockBubbleBg : palette.timelinePlayhead,
                color: idleSendDisabled ? palette.dockMuted : palette.dockBubbleText,
              }}
              aria-label="发送搭建指令"
              onClick={() => void handleFirstSend()}
            >
              {creating ? <LoadingOutlined /> : <ArrowUpOutlined />}
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}

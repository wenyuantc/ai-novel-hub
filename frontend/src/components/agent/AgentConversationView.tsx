import { ReloadOutlined, SendOutlined, StopOutlined, ThunderboltOutlined } from '@ant-design/icons'
import { Alert, AutoComplete, Button, Dropdown, Input, Select, Skeleton, Space, Switch, Typography, theme } from 'antd'
import { useCallback, useMemo, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { mcpApi } from '../../api/mcp'
import { hasTaskIdentity } from '../../api/tasks'
import { useAgentPageContext } from '../../hooks/useAgentPageContext'
import { useAIModelSource } from '../../hooks/useAIModelSource'
import { useIndexStatus } from '../../hooks/useIndexStatus'
import { useLoader } from '../../hooks/useLoader'
import { useAuthStore } from '../../stores/auth'
import { useProjectStore } from '../../stores/project'
import { useSkills } from '../../stores/skills'
import { agentOwnerCostNotice } from '../../utils/kb'
import { matchTrigger, triggerOptions } from '../../utils/skills'
import AIConfigSelect from '../AIConfigSelect'
import SkillChoiceField from '../skills/SkillChoiceField'
import { useSkillChoice } from '../../hooks/useSkillChoice'
import { skillChoiceProblemText } from '../../utils/skillInputs'
import AgentTimeline from './AgentTimeline'
import { useAgentConversation } from './useAgentConversation'
import { readMentionAnchor, readPositiveId } from '../../utils/mentions'
import { buildDramaCanvasQuickPrompts } from '../../utils/agent'
import SourceMentionFocus from '../mentions/SourceMentionFocus'
import TaskActionConfirm from '../TaskActionConfirm'

interface Props { pid: number; cid: number; onUpdated: () => void; onCreate: () => void; creating: boolean }
export default function AgentConversationView({ pid, cid, onUpdated, onCreate, creating }: Props) {
  const { token } = theme.useToken()
  const location = useLocation()
  const params = new URLSearchParams(location.search)
  const focusMessageId = readPositiveId(params.get('conversation_id')) === cid ? readPositiveId(params.get('message_id')) : null
  const mentionAnchor = readMentionAnchor(params)
  const context = useAgentPageContext(pid, location.pathname)
  const agent = useAgentConversation(pid, cid, onUpdated)
  const [input, setInput] = useState('')
  const [configId, setConfigId] = useState<number | null>(null)
  // 本轮强制启用的 Skill 及其输入项（选择器优先于 /触发词）；发送后清空。触发词命中时不填表单，由智能体按对话代填
  const skillChoice = useSkillChoice()
  const skillId = skillChoice.skillId
  const skillProblem = skillChoiceProblemText(skillChoice)
  const { skills } = useSkills()
  const mcpEnabled = useAuthStore((s) => s.mcpEnabled)
  const suggestions = useMemo(() => triggerOptions(input, skills), [input, skills])
  const triggered = useMemo(() => (skillId === null ? matchTrigger(input, skills) : null), [input, skills, skillId])
  const modelSource = useAIModelSource('text')
  const { detail, stream, historySealed, writable } = agent
  // 裁决 31：可写的协作者会话读 index-status，检索是否使用作者向量只看服务端投影；
  // 键随作品 / 授权轮次 / 模型授权变化，旧响应不生效（currentIndexStatus），查看者与作者不读取。
  const project = useProjectStore((s) => s.project)
  const accessKey = `${project?.id === pid ? project.access?.authorization_version ?? '' : ''}:${project?.access?.allow_owner_ai ? 1 : 0}`
  const { status: indexStatus } = useIndexStatus(pid, {
    enabled: agent.collaborator && writable && !historySealed, foreground: true, revalidateKey: accessKey,
  })
  const costNotice = agentOwnerCostNotice({ collaborator: agent.collaborator, modelSource, status: indexStatus })
  const lastTask = agent.lastTask
  const openTask = detail?.active_task
  const blocked = historySealed || !writable || agent.busy || !!openTask || stream.running
  const send = async () => {
    if (blocked || !input.trim() || Array.from(input).length > 8000 || skillProblem) return
    if (await agent.send({ content: input.trim(), page_context: context, ai_config_id: configId, ...skillChoice.payload })) { setInput(''); skillChoice.setSkillId(null) }
  }
  if (!detail) return <div style={{ padding: 16 }}>{agent.error ? <Alert type="error" showIcon message={agent.error} action={<Button onClick={agent.refresh}>重试</Button>} /> : <Skeleton active paragraph={{ rows: 6 }} />}</div>
  const canResume = !historySealed && hasTaskIdentity(openTask) && openTask.status === 'paused'
    && !detail.changes.some((change) => change.turn_task_id === openTask.id && (change.status === 'proposed' || change.status === 'executing'))
  const persisted = detail.messages.filter((m) => m.role === 'assistant' && m.turn_task_id === stream.task?.id
    && !!m.turn_task_key && m.turn_task_key === stream.task?.task_key).map((m) => m.content).join('')
  const liveText = persisted && stream.text.startsWith(persisted) ? stream.text.slice(persisted.length) : stream.text
  const contextLabel = context.drama_canvas_id
    ? `当前短剧画布 #${context.drama_canvas_id}${context.selected_node_ids?.length ? ` · 已选 ${context.selected_node_ids.length} 个节点` : ''}`
    : context.chapter_id
      ? `当前章节 #${context.chapter_id}`
      : context.outline_id
        ? `当前大纲 #${context.outline_id}`
        : context.character_id
          ? `当前角色 #${context.character_id}`
          : '当前项目页面'
  const dramaQuickPrompts = buildDramaCanvasQuickPrompts(context)
  return <>
    {historySealed && <Alert type="warning" showIcon message="此会话仅供查看"
      description={`设定 AI 可见策略已收紧。旧消息和工具记录仍保留，但不会再作为模型上下文${agent.canCreate ? '；请新开会话继续' : ''}。`}
      action={agent.canCreate ? <Button size="small" loading={creating} onClick={onCreate}>新开会话</Button> : undefined} />}
    {!historySealed && !writable && <Alert type="info" showIcon message="此会话仅供查看" description={agent.readOnlyNotice}
      action={<Button size="small" icon={<ReloadOutlined />} aria-label="刷新对话" onClick={agent.refresh} />} />}
    {!historySealed && writable && (
    <div style={{ padding: '8px 16px', borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
      <Space wrap size={8}>
        <Switch size="small" aria-label="自动执行小修改" checked={detail.auto_execute} loading={agent.busy} disabled={!!openTask} onChange={(auto_execute) => void agent.update({ auto_execute })} />
        <Typography.Text>自动执行小修改</Typography.Text>
        <Button type="text" size="small" icon={<ReloadOutlined />} aria-label="刷新对话" onClick={agent.refresh} />
      </Space>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 0' }}>每轮首次不超过 3 项小修改可直接执行；删除、后续修改、启动任务和外部插件调用仍需确认。</Typography.Paragraph>
      {/* 裁决 2：协作者 V1 不开放 MCP 插件，设置入口对协作者隐藏（服务端另以 403 兜底）。 */}
      {mcpEnabled && !agent.collaborator && <AgentPluginSelect value={detail.mcp_plugin_ids ?? []} disabled={!!openTask || agent.busy} onChange={(mcp_plugin_ids) => void agent.update({ mcp_plugin_ids })} />}
    </div>
    )}
    {(agent.error || stream.error) && <Alert type="error" showIcon message={agent.error ?? stream.error} action={<Button size="small" onClick={agent.refresh}>刷新</Button>} />}
    {!openTask && !stream.error && lastTask?.error && <Alert type="warning" showIcon message={lastTask.error}
      description={writable && !historySealed ? agent.retryHint : null} />}
    {stream.reconnecting && <Alert type="warning" showIcon message="连接中断，正在恢复对话…后台任务仍在继续。" />}
    {openTask && writable && <div style={{ padding: '8px 16px' }}><Space wrap>
      <Typography.Text type="secondary" role="status">{openTask.status === 'paused'
        ? historySealed ? '旧会话不能继续，可以停止这一轮。' : canResume ? '本轮提案已处理，等待继续' : '请确认或拒绝修改，随后继续对话'
        : stream.task?.stage || openTask.stage || '正在思考…'}</Typography.Text>
      {canResume && <Button size="small" type="primary" loading={agent.busy} onClick={() => void agent.resume(openTask)}>继续本轮</Button>}
      <TaskActionConfirm task={openTask} title="停止这一轮对话？" description="已经执行的修改会保留，可逐项撤销。"
        onConfirm={(selected) => { void agent.cancel(selected) }}><Button size="small" icon={<StopOutlined />} loading={agent.busy} disabled={!hasTaskIdentity(openTask)}>停止</Button></TaskActionConfirm>
    </Space></div>}
    {!historySealed && writable && lastTask && agent.retryAllowed && !openTask && <div style={{ padding: '8px 16px' }}><Button size="small" loading={agent.busy} disabled={!hasTaskIdentity(lastTask)} onClick={() => void agent.retry(lastTask)}>重试本轮</Button></div>}
    {focusMessageId && !detail.messages.some((m) => m.id === focusMessageId) && <Alert type="warning" message="指定消息不存在或已删除" />}
    {focusMessageId && mentionAnchor && detail.messages.some((m) => m.id === focusMessageId) && <SourceMentionFocus projectId={pid} type="chat" id={focusMessageId} anchor={mentionAnchor} />}
    <AgentTimeline focusMessageId={focusMessageId} messages={detail.messages} changes={detail.changes} steps={agent.steps} text={liveText} running={stream.running} busy={agent.busy} actingKey={agent.actingKey} confirmationReady={!historySealed && writable && openTask?.status === 'paused'} confirmationTask={openTask} canWrite={writable}
      onAction={(item, action) => void agent.change(item, action)} onTurn={(task, action, shown) => void agent.turn(task, action, shown)} />
    {!historySealed && writable && (
    <div style={{ padding: 16, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>{contextLabel}{context.selection ? ` · 已附带选中的 ${Array.from(context.selection).length} 字` : ''}</Typography.Paragraph>
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        <AIConfigSelect value={configId} onChange={setConfigId} disabled={blocked} />
        {costNotice && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{costNotice}</Typography.Text>}
        <SkillChoiceField aria-label="本轮启用的 Skill" choice={skillChoice} disabled={blocked} placeholder="Skill（可选，或输入 / 选择触发词）" />
        {dramaQuickPrompts.length > 0 && detail.messages.length === 0 && (
          <Space wrap size={[6, 6]} aria-label="短剧画布导演快捷指令">
            {dramaQuickPrompts.map((prompt) => (
              <Button key={prompt} size="small" disabled={blocked} onClick={() => setInput(prompt)}>
                {prompt}
              </Button>
            ))}
          </Space>
        )}
        {dramaQuickPrompts.length > 0 && detail.messages.length > 0 && (
          <div>
            <Dropdown
              trigger={['click']}
              disabled={blocked}
              menu={{
                items: dramaQuickPrompts.map((prompt, index) => ({
                  key: String(index),
                  label: prompt,
                  onClick: () => setInput(prompt),
                })),
              }}
            >
              <Button size="small" icon={<ThunderboltOutlined />} disabled={blocked} aria-label="打开导演快捷指令">
                导演快捷指令
              </Button>
            </Dropdown>
          </div>
        )}
        <AutoComplete
          value={input}
          onChange={(value: string) => setInput(value.slice(0, 8000))}
          options={suggestions.map((o) => ({ value: o.value, label: <span style={{ overflowWrap: 'anywhere' }}>/{o.trigger}<Typography.Text type="secondary"> · {o.skill.name}</Typography.Text></span> }))}
          style={{ width: '100%' }}
        >
          <Input.TextArea aria-label="发给项目智能体的消息" placeholder="告诉我你想了解或修改什么…（输入 / 选择 Skill 触发词）" autoSize={{ minRows: 2, maxRows: 6 }} onKeyDown={(e) => {
            // 补全列表展开时 Enter 用于选择触发词
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && suggestions.length === 0) { e.preventDefault(); void send() }
          }} />
        </AutoComplete>
        {(skillId !== null || triggered) && <Typography.Text type="secondary" style={{ fontSize: 12 }}>本轮将启用 Skill「{skillId !== null ? skillChoice.skill?.name ?? '已选择' : triggered?.name}」{triggered && triggered.inputs.length > 0 ? `；它有 ${triggered.inputs.length} 个输入项，将由智能体根据对话代填，必填项不确定时会先问你` : ''}</Typography.Text>}
        {skillProblem && <Typography.Text type="warning" style={{ fontSize: 12 }}>{skillProblem}</Typography.Text>}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}><Typography.Text type="secondary" style={{ fontSize: 12 }}>Enter 发送 · Shift + Enter 换行</Typography.Text><Button type="primary" icon={<SendOutlined />} disabled={blocked || !input.trim() || !!skillProblem} loading={agent.busy} onClick={() => void send()}>发送</Button></div>
      </Space>
    </div>
    )}
  </>
}

/** 本会话启用的 MCP 插件（多选）；列表读取失败（如部署关闭 MCP）时不显示。 */
function AgentPluginSelect({ value, disabled, onChange }: { value: number[]; disabled: boolean; onChange: (ids: number[]) => void }) {
  const loader = useCallback(() => mcpApi.list(), [])
  const { data: plugins, loading, error } = useLoader(loader)
  if (error || (plugins && plugins.length === 0 && value.length === 0)) return null
  const known = new Set((plugins ?? []).map((p) => p.id))
  return <div style={{ marginTop: 8 }}>
    <Select<number[]>
      mode="multiple"
      aria-label="本会话启用的 MCP 插件"
      placeholder="启用 MCP 插件（可选）"
      value={value.filter((id) => known.has(id) || loading)}
      loading={loading}
      disabled={disabled}
      onChange={onChange}
      options={(plugins ?? []).map((p) => ({ value: p.id, label: p.enabled ? p.name : `${p.name}（已停用）`, disabled: !p.enabled && !value.includes(p.id) }))}
      maxTagCount="responsive"
      style={{ width: '100%' }}
    />
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>插件工具的调用默认需要确认，且无法撤销。</Typography.Text>
  </div>
}

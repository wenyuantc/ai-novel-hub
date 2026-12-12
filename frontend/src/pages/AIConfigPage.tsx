import { CloudDownloadOutlined, PlusOutlined } from '@ant-design/icons'
import {
  Alert,
  App,
  AutoComplete,
  Button,
  Card,
  Checkbox,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  aiConfigApi,
  AUDIO_HELP,
  EMBEDDING_HELP,
  embeddingDimension,
  IMAGE_TOOL_HELP,
  VIDEO_TOOL_HELP,
  LIP_SYNC_HELP,
  MODEL_TYPE_LABELS,
  modelTypesFor,
  PROVIDER_LABELS,
  providersFor,
  STABILITY_IMAGE_TOOL_MODELS,
  THINKING_LABELS,
} from '../api/aiConfigs'
import { errorMessage } from '../api/client'
import type {
  AIConfig,
  AIConfigTestResult,
  ModelInfo,
  ModelType,
  ProviderName,
  ThinkingLevel,
} from '../api/types'
import { useAIConfigStore } from '../stores/aiConfigs'
import VideoProbeModal from '../components/media/VideoProbeModal'
import UsagePriceModal from '../components/aiUsage/UsagePriceModal'
import { useAiUsageSession } from '../components/aiUsage/useAiUsageRequest'
import {
  AI_CONFIG_DECRYPT_FAILED_MASK,
  AI_CONFIG_NAME_MAX,
  type AIConfigFormValues,
  type AIConfigModalMode,
  allowsEmptyApiKey,
  apiKeyHint,
  apiKeyPlaceholder,
  buildConfigBaseBody,
  buildCreateConfigPayload,
  copyFormValues,
  defaultCreateFormValues,
  editFormValues,
  isApiKeyRequired,
  modalKeyConfigId,
  modalTitle,
} from '../utils/aiConfigs'
import { formatTime } from '../utils/time'

const THINKING_OPTIONS = (Object.keys(THINKING_LABELS) as ThinkingLevel[]).map((v) => ({
  value: v,
  label: THINKING_LABELS[v],
}))

/** 列表中的参数标签 */
function paramTags(c: AIConfig): string[] {
  // 思考与上下文参数仅作用于文本生成
  if (c.model_type !== 'text') return []
  const k = (v: number | null) => (v ? `${v}K` : '默认')
  return [`思考 ${THINKING_LABELS[c.thinking_level]}`, `上下文 ${k(c.context_window_k)}`, `输出 ${k(c.max_output_k)}`]
}

const MODEL_HINTS: Record<ModelType, Partial<Record<ProviderName, string>>> = {
  text: {
    openai_compat: '例如：gpt-4o-mini、deepseek-chat、qwen2.5:14b',
    anthropic: '例如：claude-sonnet-4-5',
    gemini: '例如：gemini-2.5-flash',
  },
  image: {
    openai_compat: '例如：gpt-image-1、dall-e-3',
    anthropic: '填写接口提供的图片模型名',
    gemini: '例如：imagen-4.0-generate-001',
  },
  video: {
    volcengine: '填写 Seedance 模型或推理接入点 ID',
    openai_compat: '填写兼容服务提供的视频模型名',
    minimax: '例如：MiniMax-H3',
    aliyun_wan: '例如：wan3.0-video',
    kling: '例如：kling-v2-6、kling-v2-1、kling-v1-6、kling-video-o1',
  },
  embedding: {
    openai_compat: '例如：text-embedding-3-small、bge-m3、nomic-embed-text',
    anthropic: 'Anthropic 不提供向量模型',
    gemini: '例如：gemini-embedding-001、text-embedding-004',
  },
  audio: {
    openai_compat: '例如：tts-1、gpt-4o-mini-tts、music-1、sfx-1',
    minimax: '例如：speech-02-hd、speech-02-turbo、music-2.5',
    elevenlabs: '例如：eleven_multilingual_v2、music_v1、eleven_text_to_sound_v2',
  },
  lip_sync: {
    kling: '例如：kling-lip-sync',
    sync: '例如：lipsync-2、lipsync-2-pro',
    openai_compat: '填写兼容对口型服务提供的模型名',
    self_hosted_lipsync: '例如：musetalk-v1.5、latentsync-1.6',
  },
  image_tool: {
    openai_compat: '填写网关提供的抠图 / 超分模型名，例如：birefnet-portrait、realesrgan-x4plus',
    self_hosted_image: '例如：birefnet-portrait、realesrgan-x4plus（服务不区分模型时可填 default）',
    stability: 'fast、conservative 或 creative（决定超分端点；抠图忽略模型名）',
  },
  video_tool: {
    openai_compat: '填写兼容视频后处理网关的模型名，例如：realesrgan-video-x2、rife-v4.25',
    self_hosted_video: '例如：realesrgan-video、rife-v4、topaz-proteus（不区分模型可填 default）',
  },
}

const MANUAL_MODEL_PROVIDERS: ReadonlySet<ProviderName> = new Set([
  'volcengine',
  'minimax',
  'aliyun_wan',
  'kling',
  'sync',
  'self_hosted_lipsync',
  'self_hosted_image',
  'stability',
  'self_hosted_video',
])

const MODEL_TYPE_COLORS: Record<ModelType, string> = {
  text: 'green',
  image: 'purple',
  embedding: 'cyan',
  video: 'blue',
  audio: 'magenta',
  lip_sync: 'volcano',
  image_tool: 'geekblue',
  video_tool: 'gold',
}

/** 无需联网获取、可直接选用的模型名（Stability 图像后处理的三个超分端点）。 */
function staticModelOptions(provider: ProviderName | undefined, modelType: ModelType): ModelInfo[] {
  if (provider === 'stability' && modelType === 'image_tool') {
    return STABILITY_IMAGE_TOOL_MODELS.map((id) => ({ id, name: id }))
  }
  return []
}

export default function AIConfigPage() {
  const { message } = App.useApp()
  const { configs, loading, load } = useAIConfigStore()
  const [modalState, setModalState] = useState<AIConfigModalMode | null>(null)
  const modalOpen = modalState !== null
  const editing = modalState?.mode === 'edit' ? modalState.config : null
  const copySource = modalState?.mode === 'copy' ? modalState.source : null
  const [saving, setSaving] = useState(false)
  const usageSession = useAiUsageSession()
  const [priceTarget, setPriceTarget] = useState<{ identity: string; config: AIConfig } | null>(null)
  const priceConfig = priceTarget?.identity === usageSession?.key && priceTarget
    ? configs.find((item) => item.id === priceTarget.config.id && item.updated_at === priceTarget.config.updated_at)
    : undefined
  const [probeTarget, setProbeTarget] = useState<{ sessionKey: string; config: AIConfig } | null>(null)
  const probeConfig = probeTarget && probeTarget.sessionKey === usageSession?.key
    ? configs.find((item) => item.id === probeTarget.config.id && item.updated_at === probeTarget.config.updated_at)
    : undefined
  const [testing, setTesting] = useState<number | null>(null)
  const [testResults, setTestResults] = useState<Record<number, AIConfigTestResult>>({})
  const [form] = Form.useForm<AIConfigFormValues>()
  const provider = Form.useWatch('provider', form)
  const modelType = Form.useWatch('model_type', form) ?? 'text'
  const [models, setModels] = useState<ModelInfo[]>([])
  const [fetchingModels, setFetchingModels] = useState(false)

  useEffect(() => {
    void load(true)
  }, [load])

  const refresh = () => load(true)

  const openCreate = () => {
    form.setFieldsValue(defaultCreateFormValues(configs))
    setModels([])
    setModalState({ mode: 'create' })
  }

  const openEdit = (config: AIConfig) => {
    form.setFieldsValue(editFormValues(config))
    setModels([])
    setModalState({ mode: 'edit', config })
  }

  const openCopy = (source: AIConfig) => {
    form.setFieldsValue(copyFormValues(source))
    setModels([])
    setModalState({ mode: 'copy', source })
  }

  const handleSave = async () => {
    if (saving || !modalState) return
    const v = await form.validateFields()
    const key = v.api_key?.trim() ?? ''
    setSaving(true)
    try {
      if (modalState.mode === 'edit') {
        const base = buildConfigBaseBody(v)
        const shouldClear = Boolean(v.clear_api_key) && allowsEmptyApiKey(v.provider) && !key
        // 编辑时 Key 留空表示不修改；仅本地/自托管支持显式清空已保存 Key
        await aiConfigApi.update(
          modalState.config.id,
          shouldClear ? { ...base, clear_api_key: true } : key ? { ...base, api_key: key } : base,
        )
        message.success('已保存')
      } else {
        await aiConfigApi.create(buildCreateConfigPayload(v, copySource))
        message.success(copySource ? '已复制并创建' : '已添加')
      }
      setModalState(null)
      await refresh()
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleFetchModels = async () => {
    const v = await form.validateFields(['provider', 'base_url']).catch(() => null)
    if (!v) return
    const key = (form.getFieldValue('api_key') as string | undefined)?.trim() ?? ''
    setFetchingModels(true)
    try {
      const list = await aiConfigApi.listModels({
        provider: v.provider,
        base_url: v.base_url?.trim() ? v.base_url.trim() : null,
        api_key: key || null,
        // 编辑或复制（源配置含有效 Key）时，Key 留空则由后端回退读取已保存的 Key
        config_id: modalKeyConfigId(modalState),
      })
      setModels(list)
      if (list.length) message.success(`已获取 ${list.length} 个模型`)
      else message.warning('接口未返回任何模型，请手动填写')
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setFetchingModels(false)
    }
  }

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn()
      message.success(ok)
      await refresh()
    } catch (err) {
      message.error(errorMessage(err))
    }
  }

  const handleTest = async (c: AIConfig) => {
    setTesting(c.id)
    try {
      const r = await aiConfigApi.test(c.id)
      setTestResults((prev) => ({ ...prev, [c.id]: r }))
      if (r.ok) message.success(`连通成功（${r.latency_ms} ms）`)
      else message.error(`连通失败：${r.message}`)
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setTesting(null)
    }
  }

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto', padding: 24 }}>
      <Card
        title="模型配置"
        extra={
          <Space wrap>
            <Link to="/settings/ai-usage">AI 用量与费用</Link>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新增配置</Button>
          </Space>
        }
      >
        <Typography.Paragraph type="secondary">
          文本、图片、向量和视频模型可分别设置默认配置。API Key 在服务端加密存储，此处仅显示掩码。向量模型{EMBEDDING_HELP}。
        </Typography.Paragraph>
        <Table<AIConfig>
          rowKey="id"
          loading={loading}
          dataSource={configs}
          pagination={false}
          scroll={{ x: 960 }}
          columns={[
            {
              title: '配置',
              key: 'name',
              width: 240,
              render: (_, r) => (
                <Space direction="vertical" size={2}>
                  <Space size={6}>
                    <Typography.Text strong>{r.name}</Typography.Text>
                    <Tag
                      color={MODEL_TYPE_COLORS[r.model_type]}
                      bordered={false}
                      style={{ marginInlineEnd: 0 }}
                    >
                      {MODEL_TYPE_LABELS[r.model_type]}
                    </Tag>
                    {r.is_default && (
                      <Tag color="blue" bordered={false} style={{ marginInlineEnd: 0 }}>
                        默认
                      </Tag>
                    )}
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {PROVIDER_LABELS[r.provider]}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '模型 / 参数',
              key: 'model',
              render: (_, r) => (
                <Space direction="vertical" size={4}>
                  <Typography.Text style={{ wordBreak: 'break-all' }}>{r.model}</Typography.Text>
                  <Space size={4} wrap>
                    {paramTags(r).map((t) => (
                      <Tag key={t} bordered={false} style={{ marginInlineEnd: 0, fontSize: 12 }}>
                        {t}
                      </Tag>
                    ))}
                  </Space>
                </Space>
              ),
            },
            {
              title: '接入',
              key: 'endpoint',
              width: 240,
              render: (_, r) => (
                <Space direction="vertical" size={2} style={{ width: '100%' }}>
                  {r.base_url ? (
                    <Typography.Text style={{ fontSize: 12 }} ellipsis={{ tooltip: r.base_url }}>
                      {r.base_url}
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      官方默认地址
                    </Typography.Text>
                  )}
                  {r.api_key_masked ? (
                    <Typography.Text code style={{ fontSize: 12 }}>
                      {r.api_key_masked}
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      未设置 Key
                    </Typography.Text>
                  )}
                </Space>
              ),
            },
            {
              title: '连通性',
              key: 'test',
              width: 160,
              render: (_, r) => {
                if (r.model_type === 'video') return <Button type="link" size="small" disabled={!usageSession}
                  onClick={() => usageSession && setProbeTarget({ sessionKey: usageSession.key, config: r })}>测试生成</Button>
                const t = testResults[r.id]
                if (!t) return <Typography.Text type="secondary">未测试</Typography.Text>
                return (
                  <Space direction="vertical" size={0}>
                    <Space size={4} wrap>
                      <Tag color={t.ok ? 'success' : 'error'} style={{ marginInlineEnd: 0 }}>
                        {t.ok ? '正常' : '失败'} · {t.latency_ms} ms
                      </Tag>
                      {t.ok && r.model_type === 'embedding' && embeddingDimension(t.message) !== null && (
                        <Tag color="cyan" bordered={false} style={{ marginInlineEnd: 0 }}>
                          维度 {embeddingDimension(t.message)}
                        </Tag>
                      )}
                    </Space>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: t.message }}>
                      {t.message}
                    </Typography.Text>
                  </Space>
                )
              },
            },
            { title: '更新时间', dataIndex: 'updated_at', width: 150, render: (t: string) => formatTime(t) },
            {
              title: '操作',
              key: 'actions',
              fixed: 'right',
              width: 240,
              render: (_, r) => (
                <Space size={0} wrap>
                  {r.model_type !== 'video' && <Button type="link" size="small" loading={testing === r.id}
                    onClick={() => void handleTest(r)}>测试</Button>}
                  <Button type="link" size="small" onClick={() => openEdit(r)}>
                    编辑
                  </Button>
                  <Button type="link" size="small" onClick={() => openCopy(r)}>
                    复制
                  </Button>
                  {usageSession && (
                    <Button type="link" size="small" onClick={() => setPriceTarget({ identity: usageSession.key, config: r })}>
                      设置单价
                    </Button>
                  )}
                  {!r.is_default && (
                    <Button
                      type="link"
                      size="small"
                      onClick={() => void run(() => aiConfigApi.setDefault(r.id), '已设为默认')}
                    >
                      设为默认
                    </Button>
                  )}
                  <Popconfirm
                    title="删除该配置？"
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => run(() => aiConfigApi.remove(r.id), '已删除')}
                  >
                    <Button type="link" size="small" danger>
                      删除
                    </Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      {usageSession && probeConfig && <VideoProbeModal key={usageSession.key + ':' + probeConfig.id}
        session={usageSession} config={probeConfig} onClose={() => setProbeTarget(null)} />}
      {usageSession && priceConfig && <UsagePriceModal key={`${usageSession.key}:${priceConfig.id}`} config={priceConfig}
        session={usageSession} onClose={() => setPriceTarget(null)} />}

      <Modal
        title={modalTitle(modalState)}
        open={modalOpen}
        onOk={() => void handleSave()}
        onCancel={() => { if (!saving) setModalState(null) }}
        confirmLoading={saving}
        okText={editing ? '保存' : '创建'}
        cancelText="取消"
        maskClosable={!saving}
        closable={!saving}
        keyboard={!saving}
        cancelButtonProps={{ disabled: saving }}
        forceRender
      >
        {copySource && (
          <Alert
            type="info"
            showIcon
            message={`正在基于「${copySource.name}」复制创建新配置，可修改任意参数后创建`}
            style={{ marginBottom: 16 }}
          />
        )}
        <Form form={form} layout="vertical" disabled={saving}>
          <Form.Item name="name" label="名称" rules={[{ required: true, whitespace: true, message: '请输入名称' }]}>
            <Input placeholder="例如：DeepSeek 主力" maxLength={AI_CONFIG_NAME_MAX} />
          </Form.Item>
          <Form.Item
            name="model_type"
            label="模型类型"
            rules={[{ required: true }]}
            extra={
              modelType === 'embedding'
                ? EMBEDDING_HELP
                : modelType === 'audio'
                  ? AUDIO_HELP
                  : modelType === 'lip_sync'
                    ? LIP_SYNC_HELP
                    : modelType === 'image_tool'
                      ? IMAGE_TOOL_HELP
                      : modelType === 'video_tool'
                        ? VIDEO_TOOL_HELP
                        : undefined
            }
          >
            <Radio.Group
              optionType="button"
              buttonStyle="solid"
              onChange={(event) => {
                const next = event.target.value as ModelType
                setModels([])
                if (!modelTypesFor(provider).includes(next)) form.setFieldValue('provider', providersFor(next)[0])
              }}
              options={modelTypesFor().map((t) => ({
                value: t,
                label: MODEL_TYPE_LABELS[t],
              }))}
            />
          </Form.Item>
          <Form.Item name="provider" label="接口类型" rules={[{ required: true }]}>
            <Select
              onChange={(nextProvider: ProviderName) => {
                setModels([])
                if (!allowsEmptyApiKey(nextProvider)) form.setFieldValue('clear_api_key', false)
              }}
              options={providersFor(modelType).map((p) => ({
                value: p,
                label: PROVIDER_LABELS[p],
              }))}
            />
          </Form.Item>
          <Form.Item
            name="base_url"
            label="Base URL"
            extra={
              provider === 'aliyun_wan'
                ? '填写百炼工作空间所在地域的接口地址，例如 https://你的工作空间ID.cn-beijing.maas.aliyuncs.com/api/v1。'
                : provider === 'self_hosted_lipsync'
                  ? '填写自托管 MuseTalk / LatentSync 服务地址（需实现 /v1/lip-sync 提交、轮询与下载；本机/内网地址需开启 ALLOW_PRIVATE_AI_ENDPOINTS）。'
                : modelType === 'lip_sync' && provider === 'openai_compat'
                  ? '填写提供 /lip-sync 的兼容对口型网关地址，包含版本前缀（如 /v1）。'
                : provider === 'self_hosted_image'
                  ? '填写自托管抠图 / 超分服务地址（需实现通用图像后处理协议 v1：/v1/images/remove-background 与 /v1/images/upscale；rembg 等原生接口需加一层薄代理；本机/内网地址需开启 ALLOW_PRIVATE_AI_ENDPOINTS）。'
                : modelType === 'image_tool' && provider === 'openai_compat'
                  ? '填写实现通用图像后处理协议 v1 的兼容网关地址，包含版本前缀（如 /v1）。'
                : provider === 'self_hosted_video'
                  ? '填写自托管视频超分 / 插帧服务地址（需实现通用视频后处理协议 v1：/v1/videos/upscale、/v1/videos/interpolate 与 /v1/videos/tasks/{id}；支持流式直传无需 PUBLIC_BASE_URL；本机/内网地址需开启 ALLOW_PRIVATE_AI_ENDPOINTS）。'
                : modelType === 'video_tool' && provider === 'openai_compat'
                  ? '填写实现通用视频后处理协议 v1 的兼容网关地址，包含版本前缀（如 /v1）。'
                : provider === 'stability'
                  ? '留空使用 Stability AI 官方默认地址 https://api.stability.ai；使用代理时填写。'
                : provider === 'kling'
                  ? '留空使用可灵官方默认地址 https://api.klingai.com；使用代理时填写。'
                : provider === 'sync'
                  ? '留空使用 Sync Labs 官方默认地址 https://api.sync.so/v2；使用代理时填写。'
                : provider === 'elevenlabs'
                  ? '留空使用 ElevenLabs 官方默认地址 https://api.elevenlabs.io；使用代理时填写。'
                : provider === 'minimax' && modelType === 'audio'
                  ? '留空使用 MiniMax 官方默认地址 https://api.minimax.io；使用代理时填写。'
                : modelType === 'video' && provider === 'openai_compat'
                  ? '填写提供 /videos 的兼容服务地址，包含版本前缀（如 /v1）。'
                : provider === 'openai_compat'
                  ? '可填写中转地址或本地 LLM，例如 https://api.deepseek.com/v1、http://host.docker.internal:11434/v1（Docker 部署下的本机 Ollama，需部署方开启 ALLOW_PRIVATE_AI_ENDPOINTS）；留空使用 OpenAI 官方地址'
                : '一般留空使用官方地址；使用代理时填写'
            }
            rules={[
              {
                required:
                  (modelType === 'video' && (provider === 'openai_compat' || provider === 'aliyun_wan')) ||
                  (modelType === 'lip_sync' && (provider === 'openai_compat' || provider === 'self_hosted_lipsync')) ||
                  (modelType === 'image_tool' && (provider === 'openai_compat' || provider === 'self_hosted_image')) ||
                  (modelType === 'video_tool' && (provider === 'openai_compat' || provider === 'self_hosted_video')),
                message: modelType === 'lip_sync'
                  ? '请输入对口型服务地址'
                  : modelType === 'image_tool'
                    ? '请输入图像后处理服务地址'
                    : modelType === 'video_tool'
                      ? '请输入视频后处理服务地址'
                      : '请输入视频服务地址',
              },
              { type: 'url', message: '请输入合法的 URL（以 http:// 或 https:// 开头）' },
            ]}
          >
            <Input
              placeholder={
                provider === 'self_hosted_lipsync'
                  ? 'http://127.0.0.1:8088/v1'
                  : provider === 'self_hosted_image'
                    ? 'http://127.0.0.1:7000/v1'
                  : provider === 'self_hosted_video'
                    ? 'http://127.0.0.1:8188/v1'
                  : provider === 'stability'
                    ? 'https://api.stability.ai'
                  : modelType === 'video' || modelType === 'lip_sync' || modelType === 'image_tool' || modelType === 'video_tool'
                    ? undefined
                    : 'https://api.openai.com/v1'
              }
              maxLength={500}
            />
          </Form.Item>
          <Form.Item
            name="api_key"
            label="API Key"
            dependencies={['provider', 'clear_api_key']}
            extra={apiKeyHint(modalState, provider, modelType)}
            rules={[
              {
                required: isApiKeyRequired(modalState, provider),
                whitespace: true,
                message: copySource?.api_key_masked === AI_CONFIG_DECRYPT_FAILED_MASK
                  ? '原配置 Key 无法解密，请重新输入 API Key'
                  : '请输入 API Key',
              },
            ]}
          >
            <Input.Password
              placeholder={apiKeyPlaceholder(modalState, provider)}
              autoComplete="new-password"
              onChange={(event) => {
                if (event.target.value.trim()) form.setFieldValue('clear_api_key', false)
              }}
            />
          </Form.Item>
          {editing && allowsEmptyApiKey(provider) && Boolean(editing.api_key_masked) && (
            <Form.Item name="clear_api_key" valuePropName="checked" style={{ marginTop: -12 }}>
              <Checkbox
                onChange={(event) => {
                  if (event.target.checked) form.setFieldValue('api_key', '')
                }}
              >
                清空已保存的 API Key（用于无鉴权本地服务）
              </Checkbox>
            </Form.Item>
          )}
          <Form.Item
            label="模型"
            required
            extra={(modelType === 'video' || modelType === 'lip_sync' || modelType === 'image_tool' || modelType === 'video_tool') && provider === 'openai_compat'
              ? `列表可能包含其他类型的模型，请选择${modelType === 'lip_sync' ? '对口型' : modelType === 'image_tool' ? '图像后处理' : modelType === 'video_tool' ? '视频后处理' : '视频'}模型；也可手动输入${models.length ? `（已获取 ${models.length} 个）` : ''}`
              : provider === 'stability' && modelType === 'image_tool'
                ? '超分端点：fast（固定 4 倍，不支持保真度）、conservative（保真，最多约 4MP）、creative（创意重绘，异步较慢）；2× 由 4× 结果规整得到'
                : models.length ? `可选 ${models.length} 个模型，也可手动输入` : undefined}
          >
            <Space.Compact style={{ width: '100%', display: 'flex' }}>
              <Form.Item
                name="model"
                noStyle
                rules={[{ required: true, whitespace: true, message: '请输入模型名' }]}
              >
                <AutoComplete
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={MODEL_HINTS[modelType][provider ?? 'openai_compat']}
                  maxLength={200}
                  options={(models.length ? models : staticModelOptions(provider, modelType)).map((m) => ({
                    value: m.id,
                    label: m.name && m.name !== m.id ? `${m.id}（${m.name}）` : m.id,
                  }))}
                  filterOption={(input, option) =>
                    String(option?.value ?? '')
                      .toLowerCase()
                      .includes(input.trim().toLowerCase())
                  }
                />
              </Form.Item>
              {!MANUAL_MODEL_PROVIDERS.has(provider ?? 'openai_compat') && <Button
                htmlType="button"
                icon={<CloudDownloadOutlined />}
                loading={fetchingModels}
                onClick={() => void handleFetchModels()}
              >
                获取模型
              </Button>}
            </Space.Compact>
          </Form.Item>
          {modelType === 'text' && (
            <>
              <Form.Item
                name="thinking_level"
                label="思考等级"
                extra="关闭时不发送思考参数（部分模型默认即会思考，无法强制关闭）。xhigh / max 并非所有模型都支持，不支持时请改用 high"
              >
                <Select options={THINKING_OPTIONS} />
              </Form.Item>
              <Space size="middle" style={{ display: 'flex' }} align="start">
                <Form.Item name="context_window_k" label="上下文大小" extra="留空使用系统默认；用于截断章节前文">
                  <InputNumber
                    min={1}
                    max={2000}
                    precision={0}
                    addonAfter="K"
                    placeholder="如 128"
                    style={{ width: 200 }}
                  />
                </Form.Item>
                <Form.Item
                  name="max_output_k"
                  label="最大输出"
                  extra="留空使用接口默认"
                  dependencies={['context_window_k']}
                  rules={[
                    ({ getFieldValue }) => ({
                      validator: (_, value?: number | null) => {
                        const ctx = getFieldValue('context_window_k') as number | null | undefined
                        if (value != null && ctx != null && value >= ctx) {
                          return Promise.reject(new Error('需小于上下文大小'))
                        }
                        return Promise.resolve()
                      },
                    }),
                  ]}
                >
                  <InputNumber
                    min={1}
                    max={256}
                    precision={0}
                    addonAfter="K"
                    placeholder="如 8"
                    style={{ width: 200 }}
                  />
                </Form.Item>
              </Space>
            </>
          )}
          <Form.Item name="is_default" valuePropName="checked">
            <Checkbox>设为默认{MODEL_TYPE_LABELS[modelType]}</Checkbox>
          </Form.Item>
        </Form>
        {editing && <Alert type="info" showIcon message="修改接口类型或 Base URL 后建议重新测试连通性" />}
      </Modal>
    </div>
  )
}

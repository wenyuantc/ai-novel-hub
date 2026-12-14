import {
  AppstoreOutlined,
  AudioOutlined,
  BulbOutlined,
  CheckCircleOutlined,
  ClearOutlined,
  CloseOutlined,
  CodeSandboxOutlined,
  CommentOutlined,
  CopyOutlined,
  DeleteOutlined,
  DiffOutlined,
  EditOutlined,
  IdcardOutlined,
  PlusCircleOutlined,
  ReloadOutlined,
  SendOutlined,
  SettingOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UploadOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Divider,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Radio,
  Select,
  Slider,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { PROVIDER_LABELS } from '../../../api/aiConfigs'
import { errorMessage } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import MediaImage from '../../../components/media/MediaImage'
import MediaVideo from '../../../components/media/MediaVideo'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { formatTime } from '../../../utils/time'
import { canvasApi } from './api'
import { useDramaSettings } from '../settings'
import CanvasImageCompareModal from './CanvasImageCompareModal'
import { CanvasNoteEditor } from './CanvasNoteNode'
import { historyEditInfo, type HistoryEditInfo } from './imageStudio'
import { describeLightingRig } from './lighting'
import { describeMotionBrush, hasActiveMotionBrush, resolveVideoFirstFrameObjectId } from './motionBrush'
import { videoEnhanceHistoryBadge, videoEnhanceResultMeta } from './videoEnhance'
import {
  AUDIO_BGM_STYLE_OPTIONS,
  AUDIO_EMOTION_OPTIONS,
  AUDIO_MODE_LABELS,
  AUDIO_SFX_STYLE_OPTIONS,
  AUDIO_SPEED_OPTIONS,
  AUDIO_VOICE_OPTIONS,
  buildAudioModeSwitchSettings,
  isStage3DRenderedDerived,
  isStage3DRenderedSnapshot,
  isStage3DRenderedVideo,
  nodeDisplayTitle,
  nodeTypeLabel,
  refTypeLabel,
  resolveAudioNodeMode,
  resolveAudioResultMode,
  resolveCurrentSheetMeta,
} from './model'
import { sanitizeStage3DSettings } from './stage3d/schema'
import {
  findPromoteTarget,
  promoteTargetsForNode,
  type CanvasCapabilities,
  type NodeTaskState,
} from './taskState'
import type {
  AudioNodeMode,
  CanvasCameraControlSettings,
  CanvasEdge,
  CanvasInputsPreview,
  CanvasNode,
  CanvasNodeSettings,
  CanvasResult,
  CanvasSoftLockItem,
  CanvasSources,
  CanvasVideoCapabilities,
  CharacterOrientation,
  ImageAspectRatio,
  ResolvedSheetMeta,
  ResultSource,
  ResultStatus,
  VideoAspectRatio,
  VideoCameraPreset,
  VideoNodeMode,
  VideoQualityMode,
  VideoResolution,
} from './types'
import {
  CAMERA_AXIS_FIELDS,
  CAMERA_PRESET_LABELS,
  CAMERA_PRESET_OPTIONS,
  CHARACTER_ORIENTATION_LABELS,
  QUALITY_MODE_LABELS,
  clearIncompatibleVideoSettings,
  detectVideoIncompatibilities,
  hasActiveCameraControl,
  summarizeVideoIncoming,
} from './videoCapabilities'

const IMAGE_RATIOS: ImageAspectRatio[] = ['16:9', '9:16', '1:1', '4:3', '3:4']
const VIDEO_RATIOS: VideoAspectRatio[] = ['16:9', '9:16', '1:1']
const VIDEO_RESOLUTIONS: VideoResolution[] = ['480p', '720p', '1080p']
const RESULT_SOURCE_LABELS: Record<ResultSource, string> = {
  uploaded: '上传', extracted: '抽帧', edited: '编辑', generated: '生成', rendered: '3D 渲染',
}
const RESULT_STATUS_LABELS: Record<ResultStatus, string> = {
  pending: '排队中', generating: '处理中', ready: '已完成', failed: '失败', cancelled: '已取消',
}

export function PromoteModal({
  open,
  canvasId,
  node,
  resultId,
  sources,
  onClose,
  onPromoted,
}: {
  open: boolean
  canvasId: number
  node: CanvasNode
  resultId: number | null
  sources: CanvasSources | null
  onClose: () => void
  onPromoted: (summary: string) => void
}) {
  const [selectedValue, setSelectedValue] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const groups = useMemo(() => promoteTargetsForNode(node.type, sources), [node.type, sources])

  const target = selectedValue ? findPromoteTarget(groups, selectedValue) : null

  const submit = async () => {
    if (!target || busy) return
    setBusy(true)
    setError('')
    try {
      await canvasApi.promoteResult(canvasId, node.id, {
        target_type: target.target_type,
        target_id: target.target_id,
        result_id: resultId ?? undefined,
      })
      onPromoted(`已存回至「${target.label}」（未自动设为当前选定，可前往对应页面决定是否选用）`)
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title={node.type === 'image' ? '存回剧内素材图' : '存回分镜视频版本'}
      okText="确认存回"
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ disabled: !target }}
      onCancel={onClose}
      onOk={() => void submit()}
    >
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Alert
          type="info"
          showIcon
          message="存回后将复制一份独立文件添加到目标列表，不会自动替换现有选定版本，删除画布结果也不影响已存回文件。"
        />
        {error && <Alert type="error" showIcon message={error} />}
        {groups.length === 0 ? (
          <Empty
            description={
              node.type === 'image'
                ? '当前短剧还没有可存回的造型、场景或道具，请先在素材库创建'
                : '当前短剧还没有可存回的分镜，请先在剧集里创建分镜'
            }
          />
        ) : (
          <Select
            style={{ width: '100%' }}
            showSearch
            optionFilterProp="label"
            placeholder={node.type === 'image' ? '选择目标造型、场景或道具' : '选择目标分镜'}
            value={selectedValue || undefined}
            options={groups}
            onChange={(value) => setSelectedValue(value)}
          />
        )}
      </Space>
    </Modal>
  )
}

export default function NodeDetailsPanel({
  canvasId,
  node,
  canvasNodes = [],
  canvasEdges = [],
  persisted,
  edgeVersion,
  saveStatus,
  sources,
  aiConfigs,
  canvasModelConfigId = null,
  capabilities,
  taskState,
  submitting,
  onClose,
  onSelectNode,
  onTextChange,
  onSettingsChange,
  onRunNode,
  onCancelNode,
  onSetCurrentResult,
  onDeleteResult,
  onTriggerUpload,
  onDuplicateNode,
  onDeleteNode,
  onOpenPromote,
  onOpenVideoErase,
  onOpenVideoLipSync,
  onOpenVideoEnhance,
  onOpenMotionBrush,
  onOpenLightingModal,
  onOpenStage3DModal,
  onOpenCharacterSheet,
  onSplitSheet,
  onAddAudioToTimeline,
  canComment = false,
  onOpenComments,
  onOpenVideoReview,
  softLocks = [],
}: {
  canvasId: number
  node: CanvasNode
  canvasNodes?: readonly CanvasNode[]
  canvasEdges?: readonly CanvasEdge[]
  persisted: boolean
  edgeVersion: string
  saveStatus: string
  sources: CanvasSources | null
  aiConfigs: readonly AIConfig[]
  canvasModelConfigId?: number | null
  capabilities: CanvasCapabilities
  taskState: NodeTaskState | null
  submitting: boolean
  onClose: () => void
  onSelectNode: (nodeId: string) => void
  onTextChange: (nodeId: string, text: string) => void
  onSettingsChange: (nodeId: string, settings: CanvasNodeSettings) => void
  onRunNode: (nodeId: string) => void
  onCancelNode: (nodeId: string) => void
  onSetCurrentResult: (nodeId: string, resultId: number | null) => void
  onDeleteResult: (nodeId: string, resultId: number) => Promise<void>
  onTriggerUpload: (nodeId: string) => void
  onDuplicateNode: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
  onOpenPromote: (nodeId: string, resultId: number | null) => void
  onOpenVideoErase: (nodeId: string) => void
  onOpenVideoLipSync?: (nodeId: string) => void
  onOpenVideoEnhance?: (nodeId: string) => void
  onOpenMotionBrush?: (nodeId: string) => void
  onOpenLightingModal?: (nodeId: string) => void
  onOpenStage3DModal?: (nodeId: string, initialCameraId?: string | null) => void
  onOpenCharacterSheet?: (nodeId: string) => void
  onSplitSheet?: (nodeId: string, meta: ResolvedSheetMeta) => void
  onAddAudioToTimeline?: (nodeId: string) => void
  canComment?: boolean
  onOpenComments?: (nodeId: string) => void
  onOpenVideoReview?: (nodeId: string) => void
  softLocks?: readonly CanvasSoftLockItem[]
}) {
  const { message } = App.useApp()
  const configsLoading = useAIConfigStore((s) => s.loading)
  const loadConfigs = useAIConfigStore((s) => s.load)
  const settings = useDramaSettings()
  const resultsFull = node.result_count >= settings.max_results_per_node
  const isRef = node.ref_type != null
  const isNote = node.type === 'note'
  const isStage3d = node.type === 'stage3d'
  const isRenderedSnapshot = isStage3DRenderedSnapshot(node)
  const isRenderedVideo = isStage3DRenderedVideo(node)
  const isRenderedDerived = isStage3DRenderedDerived(node)
  const stage3dCfg = isStage3d ? sanitizeStage3DSettings(node.settings.stage3d) : null
  const sheetMeta = resolveCurrentSheetMeta(node)
  const isRunning =
    Boolean(taskState) ||
    node.latest_result?.status === 'pending' ||
    node.latest_result?.status === 'generating'
  const erasing = taskState?.task.kind === 'drama.canvas_video_erase'
    || (isRunning && typeof node.latest_result?.params.erase_mode === 'string')
  const lipSyncing = taskState?.task.kind === 'drama.canvas_lip_sync'
    || (isRunning && node.latest_result?.params.fingerprint_kind === 'lip_sync')
  const enhancing = taskState?.task.kind === 'drama.canvas_video_enhance'
    || (isRunning && node.latest_result?.params.fingerprint_kind === 'video_enhance')
  const mediaBusy = erasing || lipSyncing || enhancing
  const isLipSyncMode = !isRef && node.type === 'video' && node.settings.video_mode === 'lip_sync'
  const audioMode: AudioNodeMode = node.type === 'audio' ? resolveAudioNodeMode(node) : 'tts'
  const frozenAudioMode =
    node.type === 'audio' && node.current_result?.status === 'ready'
      ? resolveAudioResultMode(node.current_result)
      : null

  const [results, setResults] = useState<CanvasResult[]>([])
  const [resultsLoading, setResultsLoading] = useState(!isRef && !isNote && persisted)
  const [resultsError, setResultsError] = useState('')
  const [resultsVersion, setResultsVersion] = useState(0)
  const [inputs, setInputs] = useState<CanvasInputsPreview | null>(null)
  const [videoCapsState, setVideoCapsState] = useState<{ key: string; caps: CanvasVideoCapabilities } | null>(null)
  const [playingResultId, setPlayingResultId] = useState<number | null>(null)
  const [compareInfo, setCompareInfo] = useState<HistoryEditInfo | null>(null)

  const targetModelType = node.type === 'script' ? 'text' : node.type
  const matchingConfigs = useMemo(
    () => aiConfigs.filter((cfg) => cfg.model_type === targetModelType),
    [aiConfigs, targetModelType],
  )
  const canvasModelConfig = useMemo(
    () => (canvasModelConfigId != null ? matchingConfigs.find((cfg) => cfg.id === canvasModelConfigId) ?? null : null),
    [canvasModelConfigId, matchingConfigs],
  )
  const effectivePreviewConfigId = node.settings.ai_config_id ?? canvasModelConfig?.id
  const isMissingSavedModel =
    node.settings.ai_config_id != null &&
    !matchingConfigs.some((cfg) => cfg.id === node.settings.ai_config_id)

  useEffect(() => {
    if (isNote || isRef || !persisted) return
    let active = true
    void canvasApi
      .listResults(canvasId, node.id)
      .then((list) => {
        if (!active) return
        setResults(list)
        setResultsError('')
      })
      .catch((e) => {
        if (active) setResultsError(errorMessage(e))
      })
      .finally(() => {
        if (active) setResultsLoading(false)
      })
    return () => {
      active = false
    }
  }, [
    canvasId,
    node.id,
    isRef,
    isNote,
    persisted,
    resultsVersion,
    node.result_count,
    node.current_result_id,
    node.latest_result?.id,
    node.latest_result?.status,
  ])

  useEffect(() => {
    if (isNote || isRef || isStage3d || !persisted || saveStatus === 'saving') return
    let active = true
    void canvasApi
      .previewInputs(canvasId, node.id, effectivePreviewConfigId)
      .then((data) => {
        if (active) setInputs(data)
      })
      .catch(() => {
        if (active) setInputs(null)
      })
    return () => {
      active = false
    }
  }, [canvasId, node.id, isNote, isRef, isStage3d, persisted, effectivePreviewConfigId, edgeVersion, saveStatus, node.text])

  const shouldLoadVideoCaps =
    node.type === 'video' && !isRef && !isLipSyncMode && !isRenderedDerived && persisted
  const videoCapsKey = `${canvasId}:${effectivePreviewConfigId ?? 'default'}:${aiConfigs.length}`
  const videoCaps = shouldLoadVideoCaps && videoCapsState?.key === videoCapsKey ? videoCapsState.caps : null

  useEffect(() => {
    if (!shouldLoadVideoCaps) return
    let active = true
    void canvasApi
      .videoCapabilities(canvasId, effectivePreviewConfigId)
      .then((caps) => {
        if (active) setVideoCapsState({ key: videoCapsKey, caps })
      })
      .catch(() => {
        if (active) setVideoCapsState(null)
      })
    return () => {
      active = false
    }
  }, [shouldLoadVideoCaps, canvasId, effectivePreviewConfigId, videoCapsKey])

  const videoIncoming = useMemo(() => {
    if (node.type !== 'video') {
      return { videoRole: null, hasFirstFrame: false, hasLastFrame: false, imageCount: 0 }
    }
    const byId = new Map(canvasNodes.map((n) => [n.id, n]))
    return summarizeVideoIncoming(node.id, canvasEdges, byId)
  }, [node.id, node.type, canvasNodes, canvasEdges])

  const videoIncompatibilities = useMemo(() => {
    if (node.type !== 'video' || isRef || isLipSyncMode || isRenderedDerived) return []
    return detectVideoIncompatibilities(node.settings, videoIncoming, videoCaps)
  }, [node.type, isRef, isLipSyncMode, isRenderedDerived, node.settings, videoIncoming, videoCaps])

  const videoFirstFrameId = useMemo(
    () => (node.type === 'video' && !isRef ? resolveVideoFirstFrameObjectId(node.id, canvasNodes, canvasEdges) : null),
    [node.id, node.type, isRef, canvasNodes, canvasEdges],
  )

  const hasClearableVideoIncompatibilities = videoIncompatibilities.some((item) => item.clearable)

  const updateSetting = <K extends keyof CanvasNodeSettings>(key: K, value: CanvasNodeSettings[K]) => {
    if (!capabilities.canEdit || isRef) return
    const next: CanvasNodeSettings = { ...node.settings }
    if (value === undefined || value === null) delete next[key]
    else next[key] = value
    onSettingsChange(node.id, next)
  }

  const softLockSummary = useMemo(() => {
    if (!softLocks || softLocks.length === 0) return ''
    const names = Array.from(new Set(softLocks.map((item) => item.username).filter(Boolean)))
    if (names.length === 0) return ''
    return names.length === 1
      ? `${names[0]} 正在编辑此节点`
      : `${names.slice(0, 2).join('、')}${names.length > 2 ? ` 等 ${names.length} 人` : ''}正在编辑此节点`
  }, [softLocks])

  if (isNote) {
    return (
      <div className="drama-canvas-note-details" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Typography.Text strong>便签详情</Typography.Text>
          <Button size="small" type="text" icon={<CloseOutlined />} aria-label="关闭便签详情" onClick={onClose} />
        </div>
        {softLockSummary && (
          <Alert
            type="info"
            showIcon
            message={`${softLockSummary}（提示性提醒，您仍可正常编辑；若修改同一字段将自动进入三方合并）`}
          />
        )}
        <CanvasNoteEditor
          node={node}
          canEdit={capabilities.canEdit}
          onTextChange={onTextChange}
          onSettingsChange={onSettingsChange}
          details
        />
        <Space wrap size={6}>
          {canComment && onOpenComments && (
            <Button icon={<CommentOutlined />} onClick={() => onOpenComments(node.id)}>审片批注</Button>
          )}
          {capabilities.canEdit && (
            <>
              <Button icon={<CopyOutlined />} onClick={() => onDuplicateNode(node.id)}>复制便签</Button>
              <Popconfirm
                title="删除此便签及其节点批注？"
                okText="删除"
                cancelText="取消"
                onConfirm={() => onDeleteNode(node.id)}
              >
                <Button danger icon={<DeleteOutlined />}>删除便签</Button>
              </Popconfirm>
            </>
          )}
        </Space>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Space size={6} wrap>
          <Tag color={isRef ? (node.reference?.deleted ? 'error' : 'geekblue') : 'default'}>
            {isRef ? `引用 · ${refTypeLabel(node.ref_type!)}` : `${nodeTypeLabel(node.type)}节点`}
          </Tag>
          <Typography.Text strong ellipsis style={{ maxWidth: 180 }}>
            {nodeDisplayTitle(node)}
          </Typography.Text>
        </Space>
        <Button size="small" type="text" icon={<CloseOutlined />} aria-label="关闭节点详情" onClick={onClose} />
      </div>

      {softLockSummary && (
        <Alert
          type="info"
          showIcon
          message={`${softLockSummary}（提示性提醒，您仍可正常编辑；若修改同一字段将自动进入三方合并）`}
        />
      )}

      {canComment && (
        <Space wrap size={6}>
          {canComment && onOpenComments && (
            <Button icon={<CommentOutlined />} onClick={() => onOpenComments(node.id)}>审片批注</Button>
          )}
          {node.type === 'video' && onOpenVideoReview && (
            <Button
              icon={<VideoCameraOutlined />}
              disabled={isRef ? node.reference?.deleted || !node.reference?.media_object_id : !node.current_result?.media_object_id}
              onClick={() => onOpenVideoReview(node.id)}
            >
              帧级审片
            </Button>
          )}
        </Space>
      )}

      {isRef ? (
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          {node.reference?.deleted ? (
            <Alert type="error" showIcon message="来源已删除，该节点内容不可再作为上游输入。" />
          ) : (
            <Alert
              type="info"
              showIcon
              message={
                node.ref_type === 'shot'
                  ? '分镜引用节点只读：连出到下游时提供该分镜的视频提示词文本。'
                  : '素材引用节点只读：画布始终同步源头最新选定图片。'
              }
            />
          )}
          {node.reference && !node.reference.deleted && (
            <>
              <Typography.Text type="secondary">{node.reference.subtitle}</Typography.Text>
              {node.reference.prompt && (
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {node.ref_type === 'shot' ? '分镜视频提示词' : '素材提示词'}
                  </Typography.Text>
                  <div className="drama-canvas-result-box" style={{ marginTop: 4 }}>
                    {node.reference.prompt}
                  </div>
                </div>
              )}
            </>
          )}
          {capabilities.canEdit && (
            <>
            {node.ref_type === 'look' && !node.reference?.deleted && capabilities.canGenerate && onOpenCharacterSheet && (
              <Button icon={<IdcardOutlined />} disabled={isRunning || submitting} onClick={() => onOpenCharacterSheet(node.id)}>
                一键角色三视图 / 表情设定表
              </Button>
            )}
            {node.type === 'image' && !node.reference?.deleted && node.reference?.media_object_id && capabilities.canGenerate && onOpenLightingModal && (
              <Button icon={<BulbOutlined />} disabled={isRunning || submitting} onClick={() => onOpenLightingModal(node.id)}>
                电影布光重打光（派生新节点）
              </Button>
            )}
            {node.type === 'video' && !node.reference?.deleted && node.reference?.media_object_id && (
              <>
                {capabilities.canGenerate && onOpenVideoLipSync && (
                  <Button icon={<AudioOutlined />} disabled={isRunning || submitting} onClick={() => onOpenVideoLipSync(node.id)}>
                    后配音对口型（派生新视频）
                  </Button>
                )}
                <Button icon={<ClearOutlined />} disabled={isRunning || submitting} onClick={() => onOpenVideoErase(node.id)}>
                  去字幕/水印（派生新视频）
                </Button>
                {onOpenVideoEnhance && (
                  <Button icon={<ThunderboltOutlined />} disabled={isRunning || submitting} onClick={() => onOpenVideoEnhance(node.id)}>
                    画质增强（AI 超分 / 60fps，派生新视频）
                  </Button>
                )}
              </>
            )}
            {isRunning && taskState && (
              <Button danger icon={<StopOutlined />} onClick={() => onCancelNode(node.id)}>
                {lipSyncing ? '取消对口型' : enhancing ? '取消画质增强' : '取消擦除'}
              </Button>
            )}
            <Popconfirm
              title="从画布移除该引用节点？不会删除源素材。"
              okText="移除"
              cancelText="取消"
              onConfirm={() => onDeleteNode(node.id)}
            >
              <Button danger icon={<DeleteOutlined />} disabled={isRunning || submitting}>
                从画布删除
              </Button>
            </Popconfirm>
            </>
          )}
        </Space>
      ) : isStage3d && stage3dCfg ? (
        <>
          <Alert
            type="info"
            showIcon
            message="3D 导演台节点在浏览器端实时布景摆姿并离屏出图，不直接消耗 AI 生图额度；可将渲染结果连入下游图片或视频节点。"
          />
          <div className="drama-canvas-result-box">
            <div>人偶数量：{stage3dCfg.actors.length} · 道具数量：{stage3dCfg.props.length} · 虚拟机位：{stage3dCfg.cameras.length}</div>
            {(() => {
              const cam = stage3dCfg.cameras.find((c) => c.id === stage3dCfg.active_camera_id) ?? stage3dCfg.cameras[0]
              return cam ? (
                <div style={{ marginTop: 4 }}>
                  当前机位：{cam.name}（{Math.round(cam.focal_mm)}mm · {cam.aspect_ratio}）
                </div>
              ) : null
            })()}
            {stage3dCfg.animation && (
              <div style={{ marginTop: 4 }}>
                动画轨道：{(stage3dCfg.animation.duration_ms / 1000).toFixed(1)}s · {stage3dCfg.animation.fps}fps ·{' '}
                {stage3dCfg.animation.actor_tracks.length} 角色轨 / {stage3dCfg.animation.camera_tracks.length} 机位轨
              </div>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              自动向下游注入 3D 空间构图词
            </Typography.Text>
            <Switch
              size="small"
              disabled={!capabilities.canEdit}
              checked={stage3dCfg.inject_spatial_prompt}
              onChange={(checked) => {
                onSettingsChange(node.id, {
                  ...node.settings,
                  stage3d: { ...stage3dCfg, inject_spatial_prompt: checked },
                })
              }}
            />
          </div>
          <Space wrap size={6}>
            {onOpenStage3DModal && (
              <Button
                type="primary"
                icon={<CodeSandboxOutlined />}
                onClick={() => onOpenStage3DModal(node.id)}
              >
                {capabilities.canEdit ? '进入 3D 空间导演台' : '预览 3D 导演台'}
              </Button>
            )}
            {capabilities.canEdit && (
              <>
                <Button icon={<CopyOutlined />} onClick={() => onDuplicateNode(node.id)}>
                  复制
                </Button>
                <Popconfirm
                  title="删除该 3D 导演台节点及其渲染历史？"
                  okText="删除"
                  cancelText="取消"
                  onConfirm={() => onDeleteNode(node.id)}
                >
                  <Button danger icon={<DeleteOutlined />}>
                    删除
                  </Button>
                </Popconfirm>
              </>
            )}
          </Space>
          <Divider style={{ margin: '4px 0' }} />
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                渲染历史（{results.length}/{settings.max_results_per_node}）
              </Typography.Text>
              <Button
                size="small"
                type="link"
                onClick={() => {
                  setResultsLoading(true)
                  setResultsVersion((v) => v + 1)
                }}
              >
                刷新
              </Button>
            </div>
            {resultsError && <Alert type="error" showIcon message={resultsError} style={{ marginBottom: 8 }} />}
            {resultsLoading && results.length === 0 ? (
              <Spin size="small" />
            ) : results.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有离屏渲染结果" />
            ) : (
              <Space direction="vertical" style={{ width: '100%' }} size={8}>
                {results.map((item) => {
                  const isCurrent = node.current_result_id === item.id
                  return (
                    <div
                      key={item.id}
                      className={`drama-canvas-history-item${isCurrent ? ' is-current' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                        <Space size={4} wrap>
                          {isCurrent && (
                            <Tag color="success" icon={<CheckCircleOutlined />}>
                              当前
                            </Tag>
                          )}
                          <Tag>{RESULT_SOURCE_LABELS[item.source]}</Tag>
                          {typeof item.params.camera_name === 'string' && <Tag>{item.params.camera_name}</Tag>}
                          {item.params.channel === 'depth' && <Tag>Depth</Tag>}
                        </Space>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          {formatTime(item.created_at, 'MM-DD HH:mm')}
                        </Typography.Text>
                      </div>
                      {item.media_object_id && (
                        <div className="drama-canvas-media-frame">
                          <MediaImage
                            objectId={item.media_object_id}
                            variant="thumb"
                            loading="lazy"
                            alt="3D 离屏渲染历史"
                            className="drama-canvas-media-img"
                          />
                        </div>
                      )}
                      {capabilities.canEdit && (
                        <Space wrap size={4}>
                          {item.status === 'ready' && !isCurrent && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              onClick={() => onSetCurrentResult(node.id, item.id)}
                            >
                              设为当前
                            </Button>
                          )}
                          <Popconfirm
                            title="删除这条 3D 渲染历史？"
                            okText="删除"
                            cancelText="取消"
                            onConfirm={() => void onDeleteResult(node.id, item.id)}
                          >
                            <Button size="small" danger>
                              删除
                            </Button>
                          </Popconfirm>
                        </Space>
                      )}
                    </div>
                  )
                })}
              </Space>
            )}
          </div>
        </>
      ) : (
        <>
          {isRenderedSnapshot && (
            <Alert
              type="info"
              showIcon
              message="此图片节点为 3D 导演台派生的固定机位构图参考快照，不参与直接 AI 生成；请连接下游图片/视频节点，或返回源 3D 导演台重渲。"
              action={
                (() => {
                  const params = node.current_result?.params
                  const parentId =
                    typeof params?.from_node_id === 'string'
                      ? params.from_node_id
                      : typeof params?.source_stage3d_node_id === 'string'
                        ? params.source_stage3d_node_id
                        : null
                  const camId = typeof params?.camera_id === 'string' ? params.camera_id : null
                  return parentId && onOpenStage3DModal ? (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      onClick={() => onOpenStage3DModal(parentId, camId)}
                    >
                      去 3D 台重渲
                    </Button>
                  ) : undefined
                })()
              }
            />
          )}
          {isRenderedVideo && (
            <Alert
              type="info"
              showIcon
              message="此视频节点为 3D 导演台动画合成的预演 MP4，可直接拖入多轨时间线或作为动作参考，不参与直接 AI 生成；如需修改动作请返回源 3D 导演台重渲。"
              action={
                (() => {
                  const params = node.current_result?.params
                  const parentId =
                    typeof params?.from_node_id === 'string'
                      ? params.from_node_id
                      : typeof params?.source_stage3d_node_id === 'string'
                        ? params.source_stage3d_node_id
                        : null
                  const camId = typeof params?.camera_id === 'string' ? params.camera_id : null
                  return parentId && onOpenStage3DModal ? (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      onClick={() => onOpenStage3DModal(parentId, camId)}
                    >
                      去 3D 台重渲
                    </Button>
                  ) : undefined
                })()
              }
            />
          )}
          {isRenderedSnapshot && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                向下游注入本机位 3D 空间构图词
              </Typography.Text>
              <Switch
                size="small"
                disabled={!capabilities.canEdit}
                checked={node.settings.inject_spatial_prompt ?? true}
                onChange={(checked) => updateSetting('inject_spatial_prompt', checked)}
              />
            </div>
          )}
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {node.type === 'text' ? '文本 / 指令' : '补充提示词（追加在上游文本之后）'}
            </Typography.Text>
            <Input.TextArea
              style={{ marginTop: 4 }}
              rows={3}
              value={node.text}
              readOnly={!capabilities.canEdit}
              placeholder={node.type === 'text' ? '输入提示词或对上游文本的改写指令…' : '可选补充画面/镜头要求…'}
              onChange={(e) => onTextChange(node.id, e.target.value)}
            />
          </div>

          {capabilities.canEdit && (
            <Space direction="vertical" style={{ width: '100%' }} size={8}>
              {node.type === 'video' && !isRenderedDerived && (
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    视频模式
                  </Typography.Text>
                  <div style={{ marginTop: 4 }}>
                    <Radio.Group
                      size="small"
                      optionType="button"
                      buttonStyle="solid"
                      disabled={isRunning || submitting}
                      value={isLipSyncMode ? 'lip_sync' : 'generate'}
                      onChange={(e) => {
                        const mode = e.target.value as VideoNodeMode
                        updateSetting('video_mode', mode === 'generate' ? undefined : 'lip_sync')
                      }}
                    >
                      <Radio.Button value="generate">视频生成</Radio.Button>
                      <Radio.Button value="lip_sync">对口型</Radio.Button>
                    </Radio.Group>
                  </div>
                </div>
              )}

              {isLipSyncMode ? (
                <div className="drama-canvas-result-box" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <Typography.Text strong style={{ fontSize: 12 }}>
                    后配音对口型模式
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    使用顶部工具栏或对口型弹窗中指定的「对口型」专用模型（不混用普通视频生成模型）。连入上游源视频与配音音频节点后可直接执行对口型。
                  </Typography.Text>
                  {node.settings.lip_sync && (
                    <Space size={4} wrap>
                      {node.settings.lip_sync.sync_mode && (
                        <Tag>{`对齐：${node.settings.lip_sync.sync_mode}`}</Tag>
                      )}
                      {node.settings.lip_sync.face_box && <Tag color="purple">已框选人脸区域</Tag>}
                      {node.settings.lip_sync.start_ms != null && node.settings.lip_sync.end_ms != null && (
                        <Tag>{`片段 ${(node.settings.lip_sync.start_ms / 1000).toFixed(1)}s–${(node.settings.lip_sync.end_ms / 1000).toFixed(1)}s`}</Tag>
                      )}
                    </Space>
                  )}
                  <Space size={6} wrap>
                    {capabilities.canGenerate && onOpenVideoLipSync && (
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<AudioOutlined />}
                        disabled={isRunning || submitting}
                        onClick={() => onOpenVideoLipSync(node.id)}
                      >
                        配置对口型参数与模型
                      </Button>
                    )}
                    {node.settings.lip_sync && (
                      <Button
                        size="small"
                        danger
                        disabled={isRunning || submitting}
                        onClick={() => updateSetting('lip_sync', undefined)}
                      >
                        清除参数
                      </Button>
                    )}
                  </Space>
                </div>
              ) : (
                <>
                  <div>
                    <div className="drama-canvas-inspector-model-head">
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        生成模型（{nodeTypeLabel(node.type)}）
                      </Typography.Text>
                      <Space size={2}>
                        <Tooltip title="刷新最新模型配置">
                          <Button
                            size="small"
                            type="text"
                            icon={<ReloadOutlined />}
                            loading={configsLoading}
                            aria-label="刷新模型配置"
                            onClick={() =>
                              void loadConfigs(true)
                                .then(() => message.success('已刷新最新模型配置'))
                                .catch((err) => message.error(errorMessage(err)))
                            }
                          />
                        </Tooltip>
                        <Tooltip title="在新标签页管理或修改模型配置">
                          <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                            <Button size="small" type="link" icon={<SettingOutlined />} style={{ paddingInline: 4 }}>
                              修改模型
                            </Button>
                          </Link>
                        </Tooltip>
                      </Space>
                    </div>
                    <Select
                      style={{ width: '100%', marginTop: 4 }}
                      size="small"
                      allowClear
                      showSearch
                      optionFilterProp="searchText"
                      loading={configsLoading}
                      placeholder={
                        canvasModelConfig
                          ? `跟随画布模型：${canvasModelConfig.name}（${canvasModelConfig.model}）`
                          : '跟随作品/账号默认模型'
                      }
                      value={isMissingSavedModel ? undefined : (node.settings.ai_config_id ?? undefined)}
                      options={matchingConfigs.map((cfg) => ({
                        value: cfg.id,
                        searchText: `${cfg.name} ${cfg.model} ${PROVIDER_LABELS[cfg.provider] ?? cfg.provider}`,
                        label: `${cfg.name}（${PROVIDER_LABELS[cfg.provider] ?? cfg.provider} · ${cfg.model}）${cfg.is_default ? ' · 默认' : ''}`,
                      }))}
                      onChange={(value) => updateSetting('ai_config_id', value)}
                    />
                    {isMissingSavedModel && (
                      <Alert
                        type="warning"
                        showIcon
                        style={{ marginTop: 6 }}
                        message="原绑定模型已删除，请重新选择或改用默认模型"
                        action={
                          <Button size="small" onClick={() => updateSetting('ai_config_id', undefined)}>
                            改用默认
                          </Button>
                        }
                      />
                    )}
                  </div>

                  {(node.type === 'image' || node.type === 'video') && (
                    <div>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        画幅比例
                      </Typography.Text>
                      <Select
                        style={{ width: '100%', marginTop: 4 }}
                        size="small"
                        allowClear
                        placeholder="跟随短剧默认画幅"
                        value={node.settings.aspect_ratio ?? undefined}
                        options={(node.type === 'image' ? IMAGE_RATIOS : VIDEO_RATIOS).map((ratio) => ({
                          value: ratio,
                          label: ratio,
                        }))}
                        onChange={(value) => updateSetting('aspect_ratio', value)}
                      />
                    </div>
                  )}

                  {node.type === 'image' && (
                    <div>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        电影布光控制
                      </Typography.Text>
                      <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <Typography.Text type={node.settings.lighting ? undefined : 'secondary'} style={{ fontSize: 12 }}>
                          {node.settings.lighting ? describeLightingRig(node.settings.lighting) : '未配置（可在生图前预设或对成图重打光）'}
                        </Typography.Text>
                        <Space size={6} wrap>
                          {onOpenLightingModal && (
                            <Button
                              size="small"
                              icon={<BulbOutlined />}
                              disabled={isRunning || submitting}
                              onClick={() => onOpenLightingModal(node.id)}
                            >
                              {node.settings.lighting ? '编辑布光 / 重打光' : '打开电影布光台'}
                            </Button>
                          )}
                          {node.settings.lighting && (
                            <Button
                              size="small"
                              danger
                              disabled={isRunning || submitting}
                              onClick={() => updateSetting('lighting', undefined)}
                            >
                              清除布光
                            </Button>
                          )}
                        </Space>
                      </div>
                    </div>
                  )}

                  {node.type === 'audio' && (
                    <Space direction="vertical" style={{ width: '100%' }} size={8}>
                      <div>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          音频模式
                        </Typography.Text>
                        <div style={{ marginTop: 4 }}>
                          <Radio.Group
                            size="small"
                            optionType="button"
                            buttonStyle="solid"
                            disabled={isRunning || submitting}
                            value={audioMode}
                            onChange={(e) => {
                              const nextMode = e.target.value as AudioNodeMode
                              if (nextMode === audioMode) return
                              onSettingsChange(node.id, buildAudioModeSwitchSettings(node.settings, nextMode))
                            }}
                          >
                            <Radio.Button value="tts">TTS 配音</Radio.Button>
                            <Radio.Button value="bgm">BGM 配乐</Radio.Button>
                            <Radio.Button value="sfx">SFX 音效</Radio.Button>
                          </Radio.Group>
                        </div>
                        {frozenAudioMode && frozenAudioMode !== audioMode && (
                          <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 4 }}>
                            当前激活音频结果生成于「{AUDIO_MODE_LABELS[frozenAudioMode]}」模式，重跑前加入时间线或下游引用仍沿用该模式。
                          </Typography.Text>
                        )}
                      </div>

                      {audioMode === 'tts' && (
                        <Space direction="vertical" style={{ width: '100%' }} size={6}>
                          <div>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              音色
                            </Typography.Text>
                            <Select
                              style={{ width: '100%', marginTop: 4 }}
                              size="small"
                              value={node.settings.voice ?? 'alloy'}
                              options={AUDIO_VOICE_OPTIONS}
                              onChange={(val) => updateSetting('voice', val)}
                            />
                          </div>
                          <Space style={{ width: '100%' }} size={8}>
                            <div style={{ flex: 1 }}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                语速
                              </Typography.Text>
                              <Select
                                style={{ width: '100%', marginTop: 4 }}
                                size="small"
                                value={node.settings.speed ?? 1}
                                options={AUDIO_SPEED_OPTIONS}
                                onChange={(val) => updateSetting('speed', val)}
                              />
                            </div>
                            <div style={{ flex: 1 }}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                情绪
                              </Typography.Text>
                              <Select
                                style={{ width: '100%', marginTop: 4 }}
                                size="small"
                                value={node.settings.emotion ?? ''}
                                options={AUDIO_EMOTION_OPTIONS}
                                onChange={(val) => updateSetting('emotion', val || undefined)}
                              />
                            </div>
                          </Space>
                        </Space>
                      )}

                      {audioMode === 'bgm' && (
                        <Space direction="vertical" style={{ width: '100%' }} size={8}>
                          <Space style={{ width: '100%', justifyContent: 'space-between' }} size={8}>
                            <div style={{ flex: 1 }}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                时长（3–300 秒）
                              </Typography.Text>
                              <InputNumber
                                style={{ width: '100%', marginTop: 4 }}
                                size="small"
                                min={3}
                                max={300}
                                step={5}
                                changeOnBlur={false}
                                placeholder="模型默认"
                                value={node.settings.duration_seconds ?? null}
                                onChange={(value) =>
                                  updateSetting('duration_seconds', typeof value === 'number' ? value : undefined)
                                }
                              />
                            </div>
                            <div>
                              <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                                纯音乐
                              </Typography.Text>
                              <Switch
                                style={{ marginTop: 6 }}
                                size="small"
                                checked={node.settings.instrumental ?? true}
                                onChange={(checked) => updateSetting('instrumental', checked)}
                              />
                            </div>
                          </Space>
                          <div>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              风格标签（最多 10 个）
                            </Typography.Text>
                            <Select<string[]>
                              style={{ width: '100%', marginTop: 4 }}
                              size="small"
                              mode="tags"
                              maxCount={10}
                              placeholder="如：古风、悬疑、弦乐"
                              value={node.settings.style_tags ?? []}
                              options={AUDIO_BGM_STYLE_OPTIONS}
                              onChange={(vals) => {
                                const cleaned = Array.from(
                                  new Set(vals.map((v) => v.trim()).filter((v) => v.length > 0 && v.length <= 40)),
                                ).slice(0, 10)
                                updateSetting('style_tags', cleaned.length > 0 ? cleaned : undefined)
                              }}
                            />
                          </div>
                        </Space>
                      )}

                      {audioMode === 'sfx' && (
                        <Space direction="vertical" style={{ width: '100%' }} size={8}>
                          <Space style={{ width: '100%' }} size={8}>
                            <div style={{ flex: 1 }}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                时长（0.5–30 秒）
                              </Typography.Text>
                              <InputNumber
                                style={{ width: '100%', marginTop: 4 }}
                                size="small"
                                min={0.5}
                                max={30}
                                step={0.5}
                                precision={1}
                                changeOnBlur={false}
                                placeholder="自动"
                                value={node.settings.duration_seconds ?? null}
                                onChange={(value) =>
                                  updateSetting('duration_seconds', typeof value === 'number' ? value : undefined)
                                }
                              />
                            </div>
                            <div style={{ flex: 1 }}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                提示词紧贴度（0–1）
                              </Typography.Text>
                              <InputNumber
                                style={{ width: '100%', marginTop: 4 }}
                                size="small"
                                min={0}
                                max={1}
                                step={0.1}
                                precision={2}
                                changeOnBlur={false}
                                placeholder="默认 0.3"
                                value={node.settings.prompt_influence ?? null}
                                onChange={(value) =>
                                  updateSetting('prompt_influence', typeof value === 'number' ? value : undefined)
                                }
                              />
                            </div>
                          </Space>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              无缝循环（加入时间线时默认勾选循环）
                            </Typography.Text>
                            <Switch
                              size="small"
                              checked={Boolean(node.settings.loop)}
                              onChange={(checked) => updateSetting('loop', checked)}
                            />
                          </div>
                          <div>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              音效标签（最多 10 个）
                            </Typography.Text>
                            <Select<string[]>
                              style={{ width: '100%', marginTop: 4 }}
                              size="small"
                              mode="tags"
                              maxCount={10}
                              placeholder="如：雨声、脚步、剑鸣"
                              value={node.settings.style_tags ?? []}
                              options={AUDIO_SFX_STYLE_OPTIONS}
                              onChange={(vals) => {
                                const cleaned = Array.from(
                                  new Set(vals.map((v) => v.trim()).filter((v) => v.length > 0 && v.length <= 40)),
                                ).slice(0, 10)
                                updateSetting('style_tags', cleaned.length > 0 ? cleaned : undefined)
                              }}
                            />
                          </div>
                        </Space>
                      )}
                    </Space>
                  )}

                  {node.type === 'video' && (
                    <Space direction="vertical" style={{ width: '100%' }} size={8}>
                      {videoCaps?.available && (
                        <Space size={4} wrap>
                          {videoCaps.provider && (
                            <Tag bordered={false}>
                              {PROVIDER_LABELS[videoCaps.provider as AIConfig['provider']] ?? videoCaps.provider}
                            </Tag>
                          )}
                          {videoCaps.supports_motion_ref && <Tag color="cyan" bordered={false}>动作迁移</Tag>}
                          {videoCaps.supports_style_ref && <Tag color="purple" bordered={false}>视频重绘</Tag>}
                          {videoCaps.supports_camera_control && <Tag color="blue" bordered={false}>运镜控制</Tag>}
                          {videoCaps.supports_subject_binding && <Tag color="geekblue" bordered={false}>主体绑定</Tag>}
                        </Space>
                      )}

                      {videoIncompatibilities.length > 0 && (
                        <Alert
                          type="warning"
                          showIcon
                          message="当前参数与所选视频模型不兼容（草稿已保留，切回兼容模型可继续使用）"
                          description={
                            <Space direction="vertical" size={4} style={{ width: '100%' }}>
                              {videoIncompatibilities.map((issue) => (
                                <div key={`${issue.key}-${issue.message}`} style={{ fontSize: 12 }}>
                                  · {issue.message}
                                </div>
                              ))}
                              {hasClearableVideoIncompatibilities && videoCaps && (
                                <Button
                                  size="small"
                                  danger
                                  onClick={() =>
                                    onSettingsChange(
                                      node.id,
                                      clearIncompatibleVideoSettings(node.settings, videoIncoming, videoCaps),
                                    )
                                  }
                                >
                                  一键清除不兼容参数
                                </Button>
                              )}
                            </Space>
                          }
                        />
                      )}

                      <Space style={{ width: '100%' }} size={8}>
                        <div style={{ flex: 1 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            时长（秒）
                          </Typography.Text>
                          {videoCaps?.available && videoCaps.allowed_durations.length > 0 && videoCaps.allowed_durations.length <= 8 ? (
                            <Select<number>
                              style={{ width: '100%', marginTop: 4 }}
                              size="small"
                              allowClear
                              placeholder={`默认 ${videoCaps.allowed_durations[0]}s`}
                              value={node.settings.duration_seconds ?? undefined}
                              options={[
                                ...videoCaps.allowed_durations.map((sec) => ({ value: sec, label: `${sec} 秒` })),
                                ...(node.settings.duration_seconds !== undefined &&
                                !videoCaps.allowed_durations.includes(node.settings.duration_seconds)
                                  ? [
                                      {
                                        value: node.settings.duration_seconds,
                                        label: `${node.settings.duration_seconds} 秒（当前模型不支持）`,
                                      },
                                    ]
                                  : []),
                              ]}
                              onChange={(value) => updateSetting('duration_seconds', value)}
                            />
                          ) : (
                            <InputNumber
                              style={{ width: '100%', marginTop: 4 }}
                              size="small"
                              precision={0}
                              changeOnBlur={false}
                              min={settings.shot_duration_min_seconds}
                              max={settings.shot_duration_max_seconds}
                              placeholder="默认"
                              value={node.settings.duration_seconds ?? null}
                              onChange={(value) =>
                                updateSetting('duration_seconds', typeof value === 'number' ? value : undefined)
                              }
                            />
                          )}
                        </div>
                        <div style={{ flex: 1 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            分辨率
                          </Typography.Text>
                          <Select
                            style={{ width: '100%', marginTop: 4 }}
                            size="small"
                            allowClear
                            placeholder="默认"
                            value={node.settings.resolution ?? undefined}
                            options={(() => {
                              const allowed =
                                videoCaps?.available && videoCaps.resolutions.length > 0
                                  ? videoCaps.resolutions
                                  : VIDEO_RESOLUTIONS
                              const items = allowed.map((res) => ({ value: res, label: res }))
                              if (node.settings.resolution && !allowed.includes(node.settings.resolution)) {
                                items.push({
                                  value: node.settings.resolution,
                                  label: `${node.settings.resolution}（当前模型不支持）`,
                                })
                              }
                              return items
                            })()}
                            onChange={(value) => updateSetting('resolution', value as VideoResolution | undefined)}
                          />
                        </div>
                      </Space>

                      {(videoCaps?.supports_quality_mode || node.settings.video_quality_mode !== undefined) && (
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              画质档位
                            </Typography.Text>
                            {node.settings.video_quality_mode !== undefined && (
                              <Button
                                size="small"
                                type="link"
                                style={{ padding: 0, height: 'auto', fontSize: 11 }}
                                onClick={() => updateSetting('video_quality_mode', undefined)}
                              >
                                恢复默认
                              </Button>
                            )}
                          </div>
                          <Radio.Group
                            style={{ marginTop: 4 }}
                            size="small"
                            optionType="button"
                            buttonStyle="solid"
                            value={node.settings.video_quality_mode ?? 'std'}
                            onChange={(e) => updateSetting('video_quality_mode', e.target.value as VideoQualityMode)}
                          >
                            <Radio.Button value="std">{QUALITY_MODE_LABELS.std}</Radio.Button>
                            <Radio.Button value="pro">{QUALITY_MODE_LABELS.pro}</Radio.Button>
                          </Radio.Group>
                        </div>
                      )}

                      {(videoCaps?.supports_camera_control || hasActiveCameraControl(node.settings.camera_control)) && (
                        <div className="drama-canvas-result-box" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <Typography.Text strong style={{ fontSize: 12 }}>
                              镜头运镜控制
                            </Typography.Text>
                            {node.settings.camera_control && (
                              <Button
                                size="small"
                                type="link"
                                danger
                                style={{ padding: 0, height: 'auto', fontSize: 11 }}
                                onClick={() => updateSetting('camera_control', undefined)}
                              >
                                清除运镜
                              </Button>
                            )}
                          </div>
                          <Select<VideoCameraPreset>
                            size="small"
                            style={{ width: '100%' }}
                            allowClear
                            placeholder="未启用（由提示词自动运镜）"
                            value={
                              node.settings.camera_control && node.settings.camera_control.preset !== 'none'
                                ? node.settings.camera_control.preset
                                : undefined
                            }
                            options={CAMERA_PRESET_OPTIONS.filter(
                              (opt) =>
                                !videoCaps?.available ||
                                videoCaps.camera_presets.length === 0 ||
                                videoCaps.camera_presets.includes(opt.value) ||
                                node.settings.camera_control?.preset === opt.value,
                            ).map((opt) => ({
                              value: opt.value,
                              label: CAMERA_PRESET_LABELS[opt.value],
                            }))}
                            onChange={(preset) => {
                              if (!preset || preset === 'none') {
                                updateSetting('camera_control', undefined)
                                return
                              }
                              const existingCam = node.settings.camera_control
                              const hasAnyAxis = CAMERA_AXIS_FIELDS.some(
                                (axis) => Math.abs(existingCam?.[axis.key] ?? 0) > 1e-6,
                              )
                              const nextCam: CanvasCameraControlSettings =
                                preset === 'simple'
                                  ? {
                                      preset: 'simple',
                                      horizontal: existingCam?.horizontal ?? 0,
                                      vertical: existingCam?.vertical ?? 0,
                                      pan: existingCam?.pan ?? 0,
                                      tilt: existingCam?.tilt ?? 0,
                                      roll: existingCam?.roll ?? 0,
                                      zoom: hasAnyAxis ? (existingCam?.zoom ?? 0) : 2,
                                    }
                                  : { preset }
                              updateSetting('camera_control', nextCam)
                            }}
                          />
                          {node.settings.camera_control?.preset === 'simple' && (
                            <Space direction="vertical" size={4} style={{ width: '100%' }}>
                              {CAMERA_AXIS_FIELDS.map((axis) => {
                                const val = node.settings.camera_control?.[axis.key] ?? 0
                                return (
                                  <div key={axis.key} style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}>
                                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                        {axis.label}（{axis.negHint} ↔ {axis.posHint}）
                                      </Typography.Text>
                                      <Typography.Text style={{ fontSize: 11 }}>{val.toFixed(1)}</Typography.Text>
                                    </div>
                                    <Slider
                                      min={-10}
                                      max={10}
                                      step={0.5}
                                      value={val}
                                      style={{ margin: '2px 4px 4px' }}
                                      onChange={(nextVal) => {
                                        const base = node.settings.camera_control ?? { preset: 'simple' as const }
                                        const updated: CanvasCameraControlSettings = {
                                          ...base,
                                          preset: 'simple',
                                          [axis.key]: nextVal,
                                        }
                                        const anyNonZero = CAMERA_AXIS_FIELDS.some(
                                          (item) => Math.abs(updated[item.key] ?? 0) > 1e-6,
                                        )
                                        updateSetting('camera_control', anyNonZero ? updated : undefined)
                                      }}
                                    />
                                  </div>
                                )
                              })}
                            </Space>
                          )}
                        </div>
                      )}

                      {(videoCaps?.supports_motion_strength || node.settings.motion_strength !== undefined) && (
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              动作幅度 / 提示词紧贴度（{node.settings.motion_strength !== undefined ? node.settings.motion_strength.toFixed(2) : '模型默认'}）
                            </Typography.Text>
                            {node.settings.motion_strength !== undefined && (
                              <Button
                                size="small"
                                type="link"
                                style={{ padding: 0, height: 'auto', fontSize: 11 }}
                                onClick={() => updateSetting('motion_strength', undefined)}
                              >
                                恢复默认
                              </Button>
                            )}
                          </div>
                          <Slider
                            min={0}
                            max={1}
                            step={0.05}
                            value={node.settings.motion_strength ?? 0.5}
                            style={{ margin: '4px 6px' }}
                            onChange={(val) => updateSetting('motion_strength', val)}
                          />
                        </div>
                      )}

                      {(videoCaps?.supports_character_orientation || node.settings.character_orientation !== undefined) &&
                        (videoIncoming.videoRole === 'motion_ref' || node.settings.character_orientation !== undefined) && (
                          <div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                V2V 角色朝向基准
                              </Typography.Text>
                              {node.settings.character_orientation !== undefined && (
                                <Button
                                  size="small"
                                  type="link"
                                  style={{ padding: 0, height: 'auto', fontSize: 11 }}
                                  onClick={() => updateSetting('character_orientation', undefined)}
                                >
                                  清除
                                </Button>
                              )}
                            </div>
                            <Radio.Group
                              style={{ marginTop: 4 }}
                              size="small"
                              optionType="button"
                              buttonStyle="solid"
                              value={node.settings.character_orientation ?? 'video'}
                              onChange={(e) =>
                                updateSetting('character_orientation', e.target.value as CharacterOrientation)
                              }
                            >
                              <Radio.Button value="video">{CHARACTER_ORIENTATION_LABELS.video}</Radio.Button>
                              <Radio.Button value="image">{CHARACTER_ORIENTATION_LABELS.image}</Radio.Button>
                            </Radio.Group>
                          </div>
                        )}

                      {(videoCaps?.supports_subject_binding || Boolean(node.settings.subject_binding)) && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            主体特征强绑定（Omni 多参考元素锁定）
                          </Typography.Text>
                          <Switch
                            size="small"
                            checked={Boolean(node.settings.subject_binding)}
                            onChange={(checked) => updateSetting('subject_binding', checked ? true : undefined)}
                          />
                        </div>
                      )}

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          同步生成视频原声
                        </Typography.Text>
                        <Switch
                          size="small"
                          checked={node.settings.generate_audio ?? true}
                          onChange={(checked) => updateSetting('generate_audio', checked)}
                        />
                      </div>

                      {(videoCaps?.supports_motion_brush || hasActiveMotionBrush(node.settings.motion_brush)) && (
                        <div className="drama-canvas-result-box" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <Typography.Text strong style={{ fontSize: 12 }}>
                              首帧运动轨迹笔刷
                            </Typography.Text>
                            {hasActiveMotionBrush(node.settings.motion_brush) && (
                              <Button
                                size="small"
                                type="link"
                                danger
                                style={{ padding: 0, height: 'auto', fontSize: 11 }}
                                onClick={() => updateSetting('motion_brush', undefined)}
                              >
                                清除笔刷
                              </Button>
                            )}
                          </div>
                          <Typography.Text type={hasActiveMotionBrush(node.settings.motion_brush) ? undefined : 'secondary'} style={{ fontSize: 12 }}>
                            {hasActiveMotionBrush(node.settings.motion_brush)
                              ? describeMotionBrush(node.settings.motion_brush)
                              : videoFirstFrameId
                                ? '已连接首帧图，可绘制 1–6 组运动主体区域与三次贝塞尔轨迹'
                                : '请先将上游图片节点以「首帧」角色连入本视频节点后再绘制'}
                          </Typography.Text>
                          {onOpenMotionBrush && (
                            <Button
                              size="small"
                              icon={<EditOutlined />}
                              disabled={isRunning || submitting || (!videoFirstFrameId && !hasActiveMotionBrush(node.settings.motion_brush))}
                              onClick={() => onOpenMotionBrush(node.id)}
                            >
                              {hasActiveMotionBrush(node.settings.motion_brush) ? '编辑运动笔刷轨迹' : '打开运动笔刷画板'}
                            </Button>
                          )}
                        </div>
                      )}

                      {(videoCaps?.supports_negative_prompt || Boolean(node.settings.negative_prompt)) && (
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            反向提示词（避免出现的画面元素）
                          </Typography.Text>
                          <Input.TextArea
                            style={{ marginTop: 4 }}
                            rows={2}
                            maxLength={2000}
                            placeholder="例如：模糊、畸变、水印、画面抖动…"
                            value={node.settings.negative_prompt ?? ''}
                            onChange={(e) => updateSetting('negative_prompt', e.target.value || undefined)}
                          />
                        </div>
                      )}
                    </Space>
                  )}
                </>
              )}
            </Space>
          )}

          {!capabilities.canEdit &&
            !isRef &&
            node.type === 'video' &&
            hasActiveMotionBrush(node.settings.motion_brush) &&
            onOpenMotionBrush && (
              <div className="drama-canvas-result-box" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <Typography.Text style={{ fontSize: 12 }}>
                  {describeMotionBrush(node.settings.motion_brush)}
                </Typography.Text>
                <Button size="small" icon={<EditOutlined />} onClick={() => onOpenMotionBrush(node.id)}>
                  查看轨迹
                </Button>
              </div>
            )}

          {/* 操作按钮栏 */}
          {capabilities.canEdit && (
            <Space wrap size={6}>
              {isRunning && taskState ? (
                <Button danger icon={<StopOutlined />} onClick={() => onCancelNode(node.id)}>
                  {erasing ? '取消擦除' : lipSyncing ? '取消对口型' : enhancing ? '取消画质增强' : '取消生成'}
                </Button>
              ) : (
                capabilities.canGenerate && !isRenderedDerived && (
                  <Tooltip
                    title={
                      videoIncompatibilities.length > 0
                        ? `存在 ${videoIncompatibilities.length} 项模型不兼容参数，请先切换模型或清除不兼容参数`
                        : undefined
                    }
                  >
                    <Button
                      type="primary"
                      icon={isLipSyncMode ? <AudioOutlined /> : <ThunderboltOutlined />}
                      loading={submitting}
                      disabled={isRunning || resultsFull || videoIncompatibilities.length > 0}
                      onClick={() => onRunNode(node.id)}
                    >
                      {isLipSyncMode ? '开始对口型' : '生成'}
                    </Button>
                  </Tooltip>
                )
              )}
              {(node.type === 'image' || node.type === 'video' || node.type === 'audio') && (
                <Button
                  icon={<UploadOutlined />}
                  disabled={isRunning || resultsFull}
                  onClick={() => onTriggerUpload(node.id)}
                >
                  上传
                </Button>
              )}
              {node.type === 'audio' &&
                onAddAudioToTimeline &&
                node.current_result?.status === 'ready' &&
                node.current_result.media_object_id && (
                  <Button
                    icon={<PlusCircleOutlined />}
                    disabled={isRunning}
                    onClick={() => onAddAudioToTimeline(node.id)}
                  >
                    加入时间线
                  </Button>
                )}
              {node.type === 'image' && capabilities.canGenerate && onOpenCharacterSheet && (
                <Button
                  icon={<IdcardOutlined />}
                  disabled={isRunning || submitting}
                  onClick={() => onOpenCharacterSheet(node.id)}
                >
                  三视图/表情表
                </Button>
              )}
              {sheetMeta && onSplitSheet && (
                <Button
                  type="primary"
                  ghost
                  icon={<AppstoreOutlined />}
                  disabled={isRunning || submitting}
                  onClick={() => onSplitSheet(node.id, sheetMeta)}
                >
                  拆分为 {sheetMeta.cols * sheetMeta.rows} 张参考图
                </Button>
              )}
              {node.type === 'video' &&
                !isLipSyncMode &&
                capabilities.canGenerate &&
                onOpenVideoLipSync &&
                node.current_result?.status === 'ready' &&
                node.current_result.media_object_id && (
                  <Button icon={<AudioOutlined />} disabled={isRunning || submitting} onClick={() => onOpenVideoLipSync(node.id)}>
                    对口型
                  </Button>
                )}
              {node.type === 'video' && node.current_result?.status === 'ready' && node.current_result.media_object_id && (
                <>
                  <Button icon={<ClearOutlined />} disabled={isRunning || submitting} onClick={() => onOpenVideoErase(node.id)}>
                    去字幕/水印
                  </Button>
                  {onOpenVideoEnhance && (
                    <Button icon={<ThunderboltOutlined />} disabled={isRunning || submitting} onClick={() => onOpenVideoEnhance(node.id)}>
                      画质增强
                    </Button>
                  )}
                </>
              )}
              {(node.type === 'image' || node.type === 'video') &&
                node.current_result?.status === 'ready' &&
                node.current_result.media_object_id && (
                  <Button
                    icon={<SendOutlined />}
                    disabled={!sources}
                    onClick={() => onOpenPromote(node.id, node.current_result_id)}
                  >
                    存回短剧
                  </Button>
                )}
              <Button icon={<CopyOutlined />} disabled={isRunning} onClick={() => onDuplicateNode(node.id)}>
                复制
              </Button>
              <Popconfirm
                title="删除该节点及其历史结果？"
                okText="删除"
                cancelText="取消"
                onConfirm={() => onDeleteNode(node.id)}
              >
                <Button danger icon={<DeleteOutlined />} disabled={isRunning}>
                  删除
                </Button>
              </Popconfirm>
            </Space>
          )}

          {/* 实时生成进度 */}
          {taskState && (
            <div className="drama-canvas-history-item">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Typography.Text strong>
                  {taskState.reconnecting ? '正在重新连接任务…' : taskState.task.stage || '正在生成…'}
                </Typography.Text>
                <Tag color="processing">{taskState.task.progress ?? 0}%</Tag>
              </div>
              <Progress percent={taskState.task.progress ?? 0} size="small" status="active" />
              {taskState.streamText && (
                <div className="drama-canvas-result-box">{taskState.streamText}</div>
              )}
            </div>
          )}

          {/* 上游输入预览与截断/未就绪提示 */}
          <Divider style={{ margin: '4px 0' }} />
          <div>
            <Typography.Text strong style={{ fontSize: 13 }}>
              上游输入预览
            </Typography.Text>
            {inputs && (
              <Space direction="vertical" style={{ width: '100%', marginTop: 6 }} size={6}>
                {inputs.unready_nodes.length > 0 && (
                  <Alert
                    type="warning"
                    showIcon
                    message="有上游节点尚未就绪，暂无法生成"
                    description={
                      <Space direction="vertical" size={4}>
                        {inputs.unready_nodes.map((item) => (
                          <div key={item.node_id}>
                            <span>{item.reason} </span>
                            <Button
                              size="small"
                              type="link"
                              style={{ paddingInline: 2 }}
                              onClick={() => onSelectNode(item.node_id)}
                            >
                              定位节点
                            </Button>
                          </div>
                        ))}
                      </Space>
                    }
                  />
                )}
                {inputs.dropped_image_nodes.length > 0 && (
                  <Alert
                    type="warning"
                    showIcon
                    message={`当前模型最多接受 ${inputs.max_reference_images ?? 0} 张参考图，以下 ${inputs.dropped_image_nodes.length} 张将被忽略：`}
                    description={inputs.dropped_image_nodes.map((item) => item.title || item.node_id.slice(0, 6)).join('、')}
                  />
                )}
                {inputs.spatial_prompts && inputs.spatial_prompts.length > 0 && (
                  <div>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      已自动注入 3D 空间构图词（{inputs.spatial_prompts.length}）
                    </Typography.Text>
                    <div className="drama-canvas-result-box" style={{ marginTop: 4 }}>
                      {inputs.spatial_prompts.join('\n')}
                    </div>
                  </div>
                )}
                {inputs.prompt ? (
                  <div className="drama-canvas-result-box" aria-label="汇集后的提示词预览">
                    {inputs.prompt}
                  </div>
                ) : (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    暂无汇集文本（可连入上游文本节点或填写补充说明）
                  </Typography.Text>
                )}
                {inputs.image_nodes.length > 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    将带入 {inputs.image_nodes.length} 张上游参考图
                    {inputs.max_reference_images != null ? `（模型上限 ${inputs.max_reference_images} 张）` : ''}
                  </Typography.Text>
                )}
                {(inputs.video_nodes?.length ?? 0) > 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    将带入 {inputs.video_nodes!.length} 个上游视频（
                    {videoIncoming.videoRole === 'motion_ref'
                      ? 'V2V 动作参考'
                      : videoIncoming.videoRole === 'style_ref'
                        ? 'V2V 视频重绘参考'
                        : '后配音对口型源视频'}
                    ）
                  </Typography.Text>
                )}
                {(inputs.audio_nodes?.length ?? 0) > 0 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    将带入 {inputs.audio_nodes!.length} 个上游配音音轨
                  </Typography.Text>
                )}
              </Space>
            )}
          </div>

          {/* 历史结果列表 */}
          <Divider style={{ margin: '4px 0' }} />
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                历史结果（{results.length}/{settings.max_results_per_node}）
              </Typography.Text>
              <Button
                size="small"
                type="link"
                onClick={() => {
                  setResultsLoading(true)
                  setResultsVersion((v) => v + 1)
                }}
              >
                刷新
              </Button>
            </div>
            {resultsFull && <Alert type="warning" showIcon message={`历史结果已达上限（${settings.max_results_per_node}），请先删除旧结果再生成或上传。`} style={{ marginBottom: 8 }} />}
            {resultsError && <Alert type="error" showIcon message={resultsError} style={{ marginBottom: 8 }} />}
            {resultsLoading && results.length === 0 ? (
              <Spin size="small" />
            ) : results.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有历史结果" />
            ) : (
              <Space direction="vertical" style={{ width: '100%' }} size={8}>
                {results.map((item) => {
                  const isCurrent = node.current_result_id === item.id
                  const itemRunning = item.status === 'pending' || item.status === 'generating'
                  const editInfo = item.kind === 'image' ? historyEditInfo(item) : null
                  const enhanceBadge = item.kind === 'video' ? videoEnhanceHistoryBadge(item) : null
                  const enhanceMeta = enhanceBadge ? videoEnhanceResultMeta(item) : null
                  return (
                    <div
                      key={item.id}
                      className={`drama-canvas-history-item${isCurrent ? ' is-current' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                        <Space size={4} wrap>
                          {isCurrent && (
                            <Tag color="success" icon={<CheckCircleOutlined />}>
                              当前
                            </Tag>
                          )}
                          <Tag>{RESULT_SOURCE_LABELS[item.source]}</Tag>
                          {item.kind === 'audio' && (
                            <Tag color={resolveAudioResultMode(item) === 'bgm' ? 'purple' : resolveAudioResultMode(item) === 'sfx' ? 'cyan' : 'magenta'}>
                              {AUDIO_MODE_LABELS[resolveAudioResultMode(item)]}
                            </Tag>
                          )}
                          {editInfo && (
                            <Tag color="blue">
                              {editInfo.modeLabel}
                              {editInfo.scaleLabel ? ` ${editInfo.scaleLabel}` : ''}
                            </Tag>
                          )}
                          {editInfo?.toolEngine && <Tag color="geekblue">专有引擎</Tag>}
                          {editInfo?.featherSkipped && (
                            <Tooltip title="结果与源图宽高比偏差过大，已跳过羽化合成并保留模型输出">
                              <Tag color="warning">未羽化</Tag>
                            </Tooltip>
                          )}
                          {typeof item.params.erase_mode === 'string' && <Tag color="processing">擦除</Tag>}
                          {item.params.fingerprint_kind === 'lip_sync' && <Tag color="purple">对口型</Tag>}
                          {enhanceBadge && (
                            enhanceMeta ? (
                              <Tooltip title={`真实输出规格：${enhanceMeta}`}>
                                <Tag color="gold">{enhanceBadge}</Tag>
                              </Tooltip>
                            ) : (
                              <Tag color="gold">{enhanceBadge}</Tag>
                            )
                          )}
                          {item.status !== 'ready' && (
                            <Tag color={item.status === 'failed' ? 'error' : 'processing'}>{RESULT_STATUS_LABELS[item.status]}</Tag>
                          )}
                        </Space>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          {formatTime(item.created_at, 'MM-DD HH:mm')}
                        </Typography.Text>
                      </div>

                      {item.kind === 'text' && item.text && (
                        <div className="drama-canvas-result-box">{item.text}</div>
                      )}
                      {item.kind === 'image' && item.media_object_id && (
                        <div className="drama-canvas-media-frame">
                          <MediaImage
                            objectId={item.media_object_id}
                            variant="thumb"
                            loading="lazy"
                            alt="历史图片"
                            className="drama-canvas-media-img"
                          />
                        </div>
                      )}
                      {item.kind === 'video' && item.media_object_id && (
                        <div className="drama-canvas-media-frame">
                          {playingResultId === item.id ? (
                            <MediaVideo
                              objectId={item.media_object_id}
                              posterObjectId={item.poster_object_id}
                              label="历史视频"
                              className="drama-canvas-media-video"
                            />
                          ) : (
                            <>
                              {item.poster_object_id && (
                                <MediaImage
                                  objectId={item.poster_object_id}
                                  variant="thumb"
                                  loading="lazy"
                                  alt="历史视频海报"
                                  className="drama-canvas-media-img"
                                />
                              )}
                              <button
                                type="button"
                                className="drama-canvas-play-overlay"
                                onClick={() => setPlayingResultId(item.id)}
                              >
                                <span className="drama-canvas-play-pill">播放预览</span>
                              </button>
                            </>
                          )}
                        </div>
                      )}
                      {item.error_message && (
                        <div className="drama-canvas-node-error">{item.error_message}</div>
                      )}

                      {/* 「对比源图」只读查看，查看者同样可用 */}
                      {editInfo?.canCompare && (
                        <Button
                          size="small"
                          icon={<DiffOutlined />}
                          style={{ alignSelf: 'flex-start' }}
                          onClick={() => setCompareInfo(editInfo)}
                        >
                          对比源图
                        </Button>
                      )}

                      {capabilities.canEdit && !itemRunning && (
                        <Space wrap size={4}>
                          {item.status === 'ready' && !isCurrent && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              disabled={mediaBusy}
                              onClick={() => onSetCurrentResult(node.id, item.id)}
                            >
                              设为当前
                            </Button>
                          )}
                          {item.status === 'ready' &&
                            (item.kind === 'image' || item.kind === 'video') &&
                            item.media_object_id && (
                              <Button
                                size="small"
                                onClick={() => onOpenPromote(node.id, item.id)}
                              >
                                存回
                              </Button>
                            )}
                          <Popconfirm
                            title="删除这条历史结果？"
                            okText="删除"
                            cancelText="取消"
                            onConfirm={() => void onDeleteResult(node.id, item.id)}
                            disabled={mediaBusy}
                          >
                            <Button size="small" danger disabled={mediaBusy}>
                              删除
                            </Button>
                          </Popconfirm>
                        </Space>
                      )}
                    </div>
                  )
                })}
              </Space>
            )}
          </div>
        </>
      )}
      {compareInfo && (
        <CanvasImageCompareModal open info={compareInfo} onClose={() => setCompareInfo(null)} />
      )}
    </div>
  )
}

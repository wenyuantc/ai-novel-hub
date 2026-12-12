import { ClearOutlined, ReloadOutlined, SoundOutlined } from '@ant-design/icons'
import { Alert, Button, Checkbox, InputNumber, Modal, Radio, Select, Slider, Space, Spin, Tag, Typography, theme } from 'antd'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react'
import { Link } from 'react-router-dom'
import { PROVIDER_LABELS } from '../../../api/aiConfigs'
import { buildUrl, errorMessage } from '../../../api/client'
import type { AIConfig, ProviderName } from '../../../api/types'
import { useModalWidth } from '../../../hooks/useIsMobile'
import { useLoader } from '../../../hooks/useLoader'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { canvasApi } from './api'
import { resolveLipSyncModelConfig, type CanvasModelBinding } from './canvasModels'
import {
  AUDIO_MODE_LABELS,
  nodeDisplayTitle,
  resolveAudioNodeMedia,
  resolveAudioResultMode,
  resolveVideoNodeMedia,
} from './model'
import type {
  CanvasEdge,
  CanvasFaceBox,
  CanvasNode,
  CanvasVideoLipSyncRequest,
  LipSyncSyncMode,
} from './types'
import './CanvasVideoLipSyncModal.css'

interface Props {
  canvasId: number
  node: CanvasNode
  nodes: readonly CanvasNode[]
  edges: readonly CanvasEdge[]
  aiConfigs: readonly AIConfig[]
  canvasModelBinding: CanvasModelBinding
  canUseAI: boolean
  isCurrent: () => boolean
  onClose: () => void
  onSubmit: (request: CanvasVideoLipSyncRequest) => Promise<void>
}

interface Point {
  x: number
  y: number
}

const SYNC_MODE_OPTIONS: ReadonlyArray<{ value: LipSyncSyncMode; label: string; desc: string }> = [
  { value: 'cut_off', label: '截断对齐', desc: '按较短一侧截断' },
  { value: 'loop', label: '循环画面', desc: '音频更长时循环视频画面' },
  { value: 'bounce', label: '往复循环', desc: '音频更长时正反往复循环视频' },
  { value: 'silence', label: '静音补齐', desc: '视频更长时尾段保持静音' },
]

const BOX_FIELDS: ReadonlyArray<{ key: keyof CanvasFaceBox; label: string }> = [
  { key: 'x', label: '左侧' },
  { key: 'y', label: '顶部' },
  { key: 'w', label: '宽度' },
  { key: 'h', label: '高度' },
]

function makeRect(a: Point, b: Point): CanvasFaceBox {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  const w = Math.abs(a.x - b.x)
  const h = Math.abs(a.y - b.y)
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  }
}

function pointerPoint(event: PointerEvent<HTMLCanvasElement>): Point {
  const bounds = event.currentTarget.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
  }
}

function validSize(width: number, height: number): boolean {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
}

function formatSeconds(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '未知'
  return `${(ms / 1000).toFixed(1)}s`
}

/** 视频后配音对口型配置弹窗：视频帧单人脸框选、音频源选择、时长对齐与厂商能力预检。 */
export default function CanvasVideoLipSyncModal({
  canvasId,
  node,
  nodes,
  edges,
  aiConfigs,
  canvasModelBinding,
  canUseAI,
  isCurrent,
  onClose,
  onSubmit,
}: Props) {
  const { token } = theme.useToken()
  const width = useModalWidth(1060)
  const hintId = useId()
  const loadConfigs = useAIConfigStore((s) => s.load)
  const configsLoading = useAIConfigStore((s) => s.loading)

  const isRef = node.ref_type != null
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])

  // 检测是否已有上游源视频连线（仅认 default 角色，不把 motion_ref / style_ref 误认为对口型源视频）
  const upstreamVideoNode = useMemo(() => {
    for (const e of edges) {
      if (e.target_id !== node.id || (e.role ?? 'default') !== 'default') continue
      const src = byId.get(e.source_id)
      if (!src) continue
      if (src.type === 'video' && (src.ref_type == null || (node.settings.video_mode === 'lip_sync' && src.ref_type === 'shot'))) {
        return src
      }
    }
    return null
  }, [edges, node.id, node.settings.video_mode, byId])

  const connectedAudioNode = useMemo(() => {
    for (const e of edges) {
      if (e.target_id !== node.id || (e.role ?? 'default') !== 'audio') continue
      const src = byId.get(e.source_id)
      if (src?.type === 'audio') return src
    }
    return null
  }, [edges, node.id, byId])

  const readyAudioNodes = useMemo(
    () =>
      nodes
        .filter((n) => n.type === 'audio' && resolveAudioNodeMedia(n) !== null)
        .map((n) => {
          const mode = resolveAudioResultMode(n.current_result)
          return { node: n, media: resolveAudioNodeMedia(n)!, mode, eligible: mode === 'tts' }
        }),
    [nodes],
  )
  const eligibleAudioNodes = useMemo(
    () => readyAudioNodes.filter((item) => item.eligible),
    [readyAudioNodes],
  )

  const isDownstreamNode = Boolean(upstreamVideoNode) || node.settings.video_mode === 'lip_sync'
  const previewSourceNode = upstreamVideoNode ?? node
  const videoMedia = resolveVideoNodeMedia(previewSourceNode)
  const mediaObjectId = videoMedia?.mediaObjectId ?? null
  const posterObjectId = videoMedia?.posterObjectId ?? null

  const existingLs = node.settings.lip_sync
  const [selectedAudioNodeId, setSelectedAudioNodeId] = useState<string | undefined>(() => {
    if (
      connectedAudioNode &&
      resolveAudioNodeMedia(connectedAudioNode) &&
      resolveAudioResultMode(connectedAudioNode.current_result) === 'tts'
    ) {
      return connectedAudioNode.id
    }
    return eligibleAudioNodes[0]?.node.id
  })
  const [outputMode, setOutputMode] = useState<'new_version' | 'new_node'>(() =>
    isRef ? 'new_node' : 'new_version',
  )
  const [faceBox, setFaceBox] = useState<CanvasFaceBox | null>(() =>
    existingLs?.face_box ? { ...existingLs.face_box } : null,
  )
  const [draftBox, setDraftBox] = useState<CanvasFaceBox | null>(null)
  const [syncMode, setSyncMode] = useState<LipSyncSyncMode>(() => existingLs?.sync_mode ?? 'cut_off')
  const [timeWindow, setTimeWindow] = useState<boolean>(
    () => existingLs?.start_ms != null || existingLs?.end_ms != null,
  )
  const [startSec, setStartSec] = useState<number>(() => (existingLs?.start_ms ?? 0) / 1000)
  const [endSec, setEndSec] = useState<number>(() =>
    existingLs?.end_ms != null
      ? existingLs.end_ms / 1000
      : Math.max(1, (videoMedia?.durationMs ?? 5000) / 1000),
  )
  const [selectedConfigId, setSelectedConfigId] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const videoRef = useRef<HTMLVideoElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const dragRef = useRef<{ pointerId: number; start: Point } | null>(null)
  const [size, setSize] = useState({ width: 1280, height: 720 })
  const [videoDurationSec, setVideoDurationSec] = useState(() =>
    Math.min(3600, (videoMedia?.durationMs ?? 0) / 1000),
  )
  const [seekTime, setSeekTime] = useState(0)
  const [videoFailed, setVideoFailed] = useState(false)
  const [posterFailed, setPosterFailed] = useState(false)

  const lipSyncConfigs = useMemo(
    () => (canUseAI ? aiConfigs.filter((cfg) => cfg.model_type === 'lip_sync') : []),
    [aiConfigs, canUseAI],
  )

  const resolvedModel = useMemo(
    () => resolveLipSyncModelConfig(selectedConfigId, canvasModelBinding, aiConfigs),
    [selectedConfigId, canvasModelBinding, aiConfigs],
  )

  const effectiveConfigIdForCap = resolvedModel.ok ? resolvedModel.aiConfigId : null
  const capabilities = useLoader(
    useCallback(
      () => canvasApi.lipSyncCapabilities(canvasId, effectiveConfigIdForCap),
      [canvasId, effectiveConfigIdForCap],
    ),
  )
  const caps = capabilities.data

  const chosenAudioEntry =
    readyAudioNodes.find((item) => item.node.id === selectedAudioNodeId && item.eligible) ?? null
  const willAutoConnectAudio =
    !isRef &&
    !isDownstreamNode &&
    chosenAudioEntry != null &&
    connectedAudioNode?.id !== chosenAudioEntry.node.id

  const previewWidth = Math.min(720, size.width)
  const previewHeight = Math.max(1, Math.round((previewWidth * size.height) / size.width))
  const mediaUrl = mediaObjectId ? buildUrl('/media/' + encodeURIComponent(mediaObjectId)) : undefined
  const posterUrl = posterObjectId ? buildUrl('/media/' + encodeURIComponent(posterObjectId)) : undefined

  const faceBoxUnsupported = Boolean(caps && !caps.supports_face_box && faceBox != null)
  const timeRangeUnsupported = Boolean(caps && !caps.supports_time_range && timeWindow)
  const syncModeUnsupported = Boolean(
    caps &&
      syncMode !== 'cut_off' &&
      (!caps.supports_sync_mode || !caps.supported_sync_modes.includes(syncMode)),
  )
  const missingPublicUrl = Boolean(caps && caps.input_transport === 'signed_url' && !caps.has_public_media_url)
  const exceedsMaxSeconds = Boolean(
    caps?.max_video_seconds &&
      videoDurationSec > 0 &&
      Math.ceil(videoDurationSec) > caps.max_video_seconds,
  )
  const validTime =
    !timeWindow ||
    (Number.isFinite(startSec) &&
      Number.isFinite(endSec) &&
      startSec >= 0 &&
      endSec > startSec &&
      endSec <= 3600 &&
      (videoDurationSec <= 0 || endSec <= videoDurationSec + 0.05))

  const canSubmit =
    !submitting &&
    canUseAI &&
    !capabilities.loading &&
    !capabilities.error &&
    Boolean(caps?.available) &&
    resolvedModel.ok &&
    Boolean(mediaObjectId) &&
    Boolean(chosenAudioEntry) &&
    validTime &&
    !faceBoxUnsupported &&
    !timeRangeUnsupported &&
    !syncModeUnsupported &&
    !missingPublicUrl &&
    !exceedsMaxSeconds

  // 绘制人脸选区叠加层（仅用 AntD design token 颜色，零硬编码颜色）
  useEffect(() => {
    const ctx = overlayRef.current?.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, previewWidth, previewHeight)
    const active = draftBox ?? faceBox
    if (!active) return
    const x = active.x * previewWidth
    const y = active.y * previewHeight
    const w = active.w * previewWidth
    const h = active.h * previewHeight
    ctx.fillStyle = token.colorPrimary
    ctx.globalAlpha = draftBox ? 0.16 : 0.22
    ctx.fillRect(x, y, w, h)
    ctx.globalAlpha = 1
    ctx.strokeStyle = token.colorPrimary
    ctx.lineWidth = 2
    if (draftBox) ctx.setLineDash([6, 4])
    ctx.strokeRect(x + 1, y + 1, Math.max(1, w - 2), Math.max(1, h - 2))
    ctx.setLineDash([])
    if (!draftBox) {
      ctx.fillStyle = token.colorPrimary
      ctx.fillRect(x + 2, y + 2, 54, 20)
      ctx.fillStyle = token.colorTextLightSolid
      ctx.font = '600 12px sans-serif'
      ctx.fillText('人脸框', x + 8, y + 16)
    }
  }, [faceBox, draftBox, previewWidth, previewHeight, token.colorPrimary, token.colorTextLightSolid])

  const updateBoxField = (field: keyof CanvasFaceBox, pctValue: number | null) => {
    if (!faceBox || pctValue == null || !Number.isFinite(pctValue)) return
    const next = { ...faceBox, [field]: pctValue / 100 }
    next.x = Math.max(0, Math.min(0.99, next.x))
    next.y = Math.max(0, Math.min(0.99, next.y))
    next.w = Math.max(0.01, Math.min(1 - next.x, next.w))
    next.h = Math.max(0.01, Math.min(1 - next.y, next.h))
    setFaceBox({
      x: Number(next.x.toFixed(4)),
      y: Number(next.y.toFixed(4)),
      w: Number(next.w.toFixed(4)),
      h: Number(next.h.toFixed(4)),
    })
  }

  const endDrag = (event: PointerEvent<HTMLCanvasElement>, commit: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDraftBox(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (!commit) return
    const rect = makeRect(drag.start, pointerPoint(event))
    if (rect.w * previewWidth >= 8 && rect.h * previewHeight >= 8) {
      setFaceBox(rect)
    }
  }

  const seek = (value: number) => {
    setSeekTime(value)
    const video = videoRef.current
    if (video && video.readyState >= 1) {
      video.pause()
      video.currentTime = Math.min(value, Math.max(0, video.duration - 0.001))
    }
  }

  const refreshConfigs = async () => {
    if (!isCurrent() || !canUseAI || submitting) return
    setError('')
    try {
      await loadConfigs(true)
      capabilities.reload()
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const submit = async () => {
    if (!canSubmit || !chosenAudioEntry || !resolvedModel.ok) return
    if (!isCurrent()) {
      setError('作品权限已变化，请刷新页面后重试。')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onSubmit({
        audio_node_id: chosenAudioEntry.node.id,
        output_mode: isRef ? 'new_node' : isDownstreamNode ? 'new_version' : outputMode,
        face_box: faceBox,
        ...(timeWindow
          ? { start_ms: Math.round(startSec * 1000), end_ms: Math.round(endSec * 1000) }
          : { start_ms: null, end_ms: null }),
        sync_mode: syncMode,
        ai_config_id: resolvedModel.aiConfigId,
        expected_config_instance_key: resolvedModel.expectedInstanceKey ?? null,
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const videoDurMs = videoDurationSec > 0 ? Math.round(videoDurationSec * 1000) : videoMedia?.durationMs
  const audioDurMs = chosenAudioEntry?.media.durationMs ?? null
  const audioLongerThanVideo =
    videoDurMs != null && audioDurMs != null && videoDurMs > 0 && audioDurMs > videoDurMs + 250

  const faceBoxDisabled = Boolean(caps && !caps.supports_face_box)

  return (
    <Modal
      open
      title="视频后配音对口型"
      width={width}
      style={{ top: 24 }}
      className="canvas-video-lipsync-modal"
      destroyOnHidden
      okText="开始对口型"
      cancelText="取消"
      confirmLoading={submitting}
      okButtonProps={{ disabled: !canSubmit }}
      cancelButtonProps={{ disabled: submitting }}
      closable={!submitting}
      maskClosable={false}
      keyboard={!submitting}
      onCancel={() => {
        if (!submitting) onClose()
      }}
      onOk={() => void submit()}
    >
      <div className="canvas-video-lipsync-layout">
        <section className="canvas-video-lipsync-preview" aria-label="源视频预览与人脸框选">
          <div className="canvas-video-lipsync-row">
            <p id={hintId} className="canvas-video-lipsync-hint">
              {faceBoxDisabled
                ? '当前对口型模型自动检测主说话人脸，不支持手动人脸框。'
                : '可拖动画面框选单个说话人脸区域，留空则由模型自动检测主说话人。'}
            </p>
            {faceBox && (
              <Button
                size="small"
                icon={<ClearOutlined />}
                disabled={submitting}
                onClick={() => setFaceBox(null)}
              >
                清除人脸框（自动检测）
              </Button>
            )}
          </div>
          <div className="canvas-video-lipsync-stage-wrap">
            <div
              className="canvas-video-lipsync-stage"
              style={{ aspectRatio: size.width / size.height, maxWidth: (360 * size.width) / size.height }}
            >
              {!videoFailed && mediaUrl ? (
                <video
                  ref={videoRef}
                  src={mediaUrl}
                  poster={posterUrl}
                  muted
                  playsInline
                  preload="auto"
                  width={size.width}
                  height={size.height}
                  aria-label="对口型源视频画面"
                  onLoadedMetadata={(event) => {
                    const video = event.currentTarget
                    if (validSize(video.videoWidth, video.videoHeight)) {
                      setSize({ width: video.videoWidth, height: video.videoHeight })
                    }
                    if (Number.isFinite(video.duration) && video.duration > 0) {
                      setVideoDurationSec(Math.min(3600, video.duration))
                      if (existingLs?.end_ms == null) {
                        setEndSec(Number(Math.min(3600, video.duration).toFixed(2)))
                      }
                    }
                  }}
                  onError={() => setVideoFailed(true)}
                />
              ) : posterUrl && !posterFailed ? (
                <img
                  src={posterUrl}
                  alt="对口型源视频封面"
                  onLoad={(event) => {
                    const img = event.currentTarget
                    if (validSize(img.naturalWidth, img.naturalHeight)) {
                      setSize({ width: img.naturalWidth, height: img.naturalHeight })
                    }
                  }}
                  onError={() => setPosterFailed(true)}
                />
              ) : (
                <div className="canvas-video-lipsync-placeholder">
                  {mediaObjectId ? '无法预览视频帧，请检查网络或媒体文件' : '当前节点及上游均无可用源视频，请先生成或上传视频'}
                </div>
              )}
              <canvas
                ref={overlayRef}
                width={previewWidth}
                height={previewHeight}
                aria-describedby={hintId}
                className={`canvas-video-lipsync-overlay${faceBoxDisabled ? ' is-disabled' : ''}`}
                onPointerDown={(event) => {
                  if (submitting || faceBoxDisabled) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  dragRef.current = { pointerId: event.pointerId, start: pointerPoint(event) }
                  setDraftBox(null)
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current
                  if (!drag || drag.pointerId !== event.pointerId) return
                  setDraftBox(makeRect(drag.start, pointerPoint(event)))
                }}
                onPointerUp={(event) => endDrag(event, true)}
                onPointerCancel={(event) => endDrag(event, false)}
              />
            </div>
          </div>

          {!videoFailed && videoDurationSec > 0 && (
            <div>
              <div className="canvas-video-lipsync-row">
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  预览帧时间：{seekTime.toFixed(1)}s / {videoDurationSec.toFixed(1)}s
                </Typography.Text>
              </div>
              <Slider
                min={0}
                max={Number(videoDurationSec.toFixed(2))}
                step={0.1}
                value={seekTime}
                disabled={submitting}
                onChange={seek}
                tooltip={{ formatter: (v) => `${v ?? 0}s` }}
              />
            </div>
          )}

          {faceBox && (
            <fieldset className="canvas-video-lipsync-fieldset">
              <legend>人脸选区坐标（%）</legend>
              <div className="canvas-video-lipsync-coordinates">
                {BOX_FIELDS.map(({ key, label }) => (
                  <label key={key}>
                    <span>{label}</span>
                    <InputNumber
                      size="small"
                      min={key === 'w' || key === 'h' ? 1 : 0}
                      max={100}
                      step={1}
                      precision={1}
                      disabled={submitting || faceBoxDisabled}
                      value={Number((faceBox[key] * 100).toFixed(1))}
                      onChange={(val) => updateBoxField(key, val)}
                    />
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div className="canvas-video-lipsync-duration-bar">
            <span>源视频时长：<strong>{formatSeconds(videoDurMs)}</strong></span>
            <span>·</span>
            <span>目标配音时长：<strong>{formatSeconds(audioDurMs)}</strong></span>
            {audioLongerThanVideo && (
              <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                音频长于视频，建议调整对齐策略或裁剪音频
              </Tag>
            )}
          </div>
        </section>

        <section className="canvas-video-lipsync-options" aria-label="对口型参数配置">
          <fieldset className="canvas-video-lipsync-fieldset">
            <legend>
              <SoundOutlined /> 目标配音节点
            </legend>
            <Select<string>
              placeholder={
                eligibleAudioNodes.length > 0
                  ? '选择画布中已就绪的 TTS 配音节点'
                  : '画布中暂无可用的 TTS 配音节点'
              }
              value={selectedAudioNodeId}
              disabled={submitting || eligibleAudioNodes.length === 0}
              onChange={setSelectedAudioNodeId}
              options={readyAudioNodes.map(({ node: aNode, media, mode, eligible }) => ({
                value: aNode.id,
                disabled: !eligible,
                label: eligible
                  ? `${nodeDisplayTitle(aNode)}（${formatSeconds(media.durationMs)}）${connectedAudioNode?.id === aNode.id ? ' · 已连线' : ''}`
                  : `${nodeDisplayTitle(aNode)}（${AUDIO_MODE_LABELS[mode]}，不可用于对口型）`,
              }))}
            />
            {eligibleAudioNodes.length === 0 && (
              <Alert
                type="info"
                showIcon
                message={
                  readyAudioNodes.length > 0
                    ? '当前画布仅包含配乐/音效节点，对口型需要人声配音（TTS）节点。请新建音频节点并选择「TTS 配音」模式。'
                    : '画布中尚无可用配音音频。请先新建「音频」节点并生成 TTS 配音或上传人声 WAV/MP3 音频。'
                }
              />
            )}
            {willAutoConnectAudio && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                提交后将自动为该视频节点建立音轨连线，后续更新该音频会自动标记口型过期。
              </Typography.Text>
            )}
          </fieldset>

          <fieldset className="canvas-video-lipsync-fieldset">
            <legend>对口型模型</legend>
            <Space.Compact style={{ width: '100%' }}>
              <Select<number | null>
                style={{ flex: 1, minWidth: 0 }}
                allowClear
                placeholder="跟随画布顶部对口型模型 / 默认配置"
                value={selectedConfigId ?? undefined}
                disabled={submitting || !canUseAI}
                loading={configsLoading}
                onChange={(val) => setSelectedConfigId(val ?? null)}
                options={lipSyncConfigs.map((cfg) => ({
                  value: cfg.id,
                  label: `${cfg.name}（${PROVIDER_LABELS[cfg.provider as ProviderName] ?? cfg.provider} · ${cfg.model}）${cfg.is_default ? ' · 默认' : ''}`,
                }))}
              />
              <Button
                icon={<ReloadOutlined />}
                loading={configsLoading || capabilities.loading}
                disabled={submitting}
                aria-label="刷新对口型模型与能力"
                onClick={() => void refreshConfigs()}
              />
            </Space.Compact>
            {capabilities.loading && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                <Spin size="small" /> 正在查询对口型模型能力…
              </Typography.Text>
            )}
            {caps && (
              <Space size={4} wrap>
                {caps.provider && (
                  <Tag bordered={false}>
                    {PROVIDER_LABELS[caps.provider as ProviderName] ?? caps.provider}
                  </Tag>
                )}
                {caps.input_transport && (
                  <Tag bordered={false}>
                    {caps.input_transport === 'multipart_upload'
                      ? '直传文件体'
                      : caps.input_transport === 'signed_url'
                        ? '公网签名 URL'
                        : '自适应传输'}
                  </Tag>
                )}
                {caps.max_video_seconds && <Tag bordered={false}>最长 {caps.max_video_seconds}s</Tag>}
              </Space>
            )}
            {!capabilities.loading && caps && !caps.available && (
              <Alert
                type="warning"
                showIcon
                message="尚未配置可用的「对口型」模型"
                description={
                  <span>
                    请先前往{' '}
                    <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                      模型配置
                    </Link>{' '}
                    添加可灵 Kling、Sync Labs 或自托管 MuseTalk / LatentSync 对口型配置，然后点击右侧刷新按钮。
                  </span>
                }
              />
            )}
            {!resolvedModel.ok && <Alert type="warning" showIcon message={resolvedModel.reason} />}
            {missingPublicUrl && (
              <Alert
                type="error"
                showIcon
                message="云端对口型模型需要公网媒体地址（PUBLIC_BASE_URL）"
                description="当前部署未配置 PUBLIC_BASE_URL，外部厂商无法拉取音视频。请配置 PUBLIC_BASE_URL 或切换为支持直传文件体的自托管对口型服务。"
              />
            )}
            {exceedsMaxSeconds && caps?.max_video_seconds && (
              <Alert
                type="error"
                showIcon
                message={`源视频超过当前模型最长限制（${caps.max_video_seconds} 秒），请先裁剪视频或更换模型。`}
              />
            )}
          </fieldset>

          <fieldset className="canvas-video-lipsync-fieldset">
            <legend>音视频时长对齐策略</legend>
            <Radio.Group
              value={syncMode}
              disabled={submitting}
              onChange={(event) => setSyncMode(event.target.value as LipSyncSyncMode)}
              optionType="button"
              buttonStyle="solid"
              size="small"
            >
              {SYNC_MODE_OPTIONS.map((opt) => {
                const supported =
                  opt.value === 'cut_off' ||
                  Boolean(caps?.supports_sync_mode && caps.supported_sync_modes.includes(opt.value))
                return (
                  <Radio.Button key={opt.value} value={opt.value} disabled={Boolean(caps) && !supported}>
                    {opt.label}
                  </Radio.Button>
                )
              })}
            </Radio.Group>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {SYNC_MODE_OPTIONS.find((o) => o.value === syncMode)?.desc}
            </Typography.Text>
            {syncModeUnsupported && (
              <Alert type="warning" showIcon message="当前对口型模型不支持所选时长对齐策略，请改选「截断对齐」或更换模型。" />
            )}
          </fieldset>

          <fieldset className="canvas-video-lipsync-fieldset">
            <legend>时间区间（可选）</legend>
            <Checkbox
              checked={timeWindow}
              disabled={submitting || Boolean(caps && !caps.supports_time_range)}
              onChange={(event) => setTimeWindow(event.target.checked)}
            >
              仅对指定片段执行对口型
            </Checkbox>
            {timeWindow && (
              <div className="canvas-video-lipsync-time-range">
                <label>
                  <span>开始时间（秒）</span>
                  <InputNumber
                    size="small"
                    min={0}
                    max={Math.max(1, videoDurationSec || 3600)}
                    step={0.1}
                    precision={2}
                    disabled={submitting}
                    value={startSec}
                    onChange={(v) => setStartSec(v ?? 0)}
                  />
                </label>
                <label>
                  <span>结束时间（秒）</span>
                  <InputNumber
                    size="small"
                    min={0.1}
                    max={Math.max(1, videoDurationSec || 3600)}
                    step={0.1}
                    precision={2}
                    disabled={submitting}
                    value={endSec}
                    onChange={(v) => setEndSec(v ?? 1)}
                  />
                </label>
              </div>
            )}
            {!validTime && (
              <Alert type="warning" showIcon message="结束时间必须大于开始时间，且不能超过源视频时长。" />
            )}
            {timeRangeUnsupported && (
              <Alert type="warning" showIcon message="当前模型不支持局部时间区间，请取消勾选或更换支持区间的模型。" />
            )}
          </fieldset>

          {faceBoxUnsupported && (
            <Alert
              type="warning"
              showIcon
              message="当前模型不支持手动人脸框，请点击左侧「清除人脸框」以自动检测主说话人。"
            />
          )}

          {!isRef && !isDownstreamNode && (
            <fieldset className="canvas-video-lipsync-fieldset">
              <legend>结果输出方式</legend>
              <Radio.Group
                value={outputMode}
                disabled={submitting}
                onChange={(event) => setOutputMode(event.target.value as 'new_version' | 'new_node')}
              >
                <Space direction="vertical" size={4}>
                  <Radio value="new_version">在当前节点生成新版本（保留原无声视频可随时回退）</Radio>
                  <Radio value="new_node">派生独立下游对口型节点（DAG 流水线，原节点不变）</Radio>
                </Space>
              </Radio.Group>
            </fieldset>
          )}
          {(isRef || isDownstreamNode) && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {isRef
                ? '分镜引用节点为只读来源，将自动派生独立的下游对口型视频节点。'
                : '当前为下游对口型节点，将在本节点生成新版本并保留历史记录。'}
            </Typography.Text>
          )}
        </section>
      </div>

      {capabilities.error && (
        <Alert
          type="error"
          showIcon
          className="canvas-video-lipsync-error"
          message={`能力查询失败：${capabilities.error}`}
        />
      )}
      {error && (
        <Alert
          type="error"
          showIcon
          className="canvas-video-lipsync-error"
          message={error}
        />
      )}
    </Modal>
  )
}

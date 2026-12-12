import { ThunderboltOutlined } from '@ant-design/icons'
import { Alert, Button, Modal, Radio, Select, Slider, Space, Spin, Tabs, Tag, Typography } from 'antd'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { PROVIDER_LABELS } from '../../../api/aiConfigs'
import { buildUrl } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { canvasApi } from './api'
import { type CanvasModelBinding, previewVideoToolConfig } from './canvasModels'
import type {
  CanvasNode,
  CanvasVideoEnhanceCapabilities,
  CanvasVideoEnhanceRequest,
  VideoEnhanceEngine,
  VideoEnhanceOperation,
  VideoEnhanceResolution,
} from './types'
import { buildVideoEnhanceRequest } from './videoEnhance'
import './CanvasVideoEnhanceModal.css'

export interface CanvasVideoEnhanceModalProps {
  canvasId: number
  node: CanvasNode
  aiConfigs: readonly AIConfig[]
  canvasModelBinding: CanvasModelBinding
  canUseAI: boolean
  isCurrent: () => boolean
  onClose: () => void
  onSubmit: (request: CanvasVideoEnhanceRequest) => Promise<void>
}

export default function CanvasVideoEnhanceModal({
  canvasId,
  node,
  aiConfigs,
  canvasModelBinding,
  canUseAI,
  isCurrent,
  onClose,
  onSubmit,
}: CanvasVideoEnhanceModalProps) {
  const isShotRef = node.ref_type === 'shot'
  const mediaObjectId = isShotRef
    ? (node.reference && !node.reference.deleted ? (node.reference.media_object_id ?? null) : null)
    : (node.current_result?.status === 'ready' ? (node.current_result.media_object_id ?? null) : null)
  const durationMs = isShotRef ? null : (node.current_result?.duration_ms ?? null)
  const videoUrl = mediaObjectId ? buildUrl('/media/' + encodeURIComponent(mediaObjectId)) : null

  const videoToolConfigs = useMemo(
    () => aiConfigs.filter((cfg) => cfg.model_type === 'video_tool'),
    [aiConfigs],
  )
  const ownerFallback = useAIModelSource('video_tool') === 'owner' && videoToolConfigs.length === 0

  const [operation, setOperation] = useState<VideoEnhanceOperation>('upscale')
  const [interpolateEngine, setInterpolateEngine] = useState<VideoEnhanceEngine>('local_ffmpeg')
  const [targetResolution, setTargetResolution] = useState<VideoEnhanceResolution>('1080p')
  const [fidelity, setFidelity] = useState<number>(0.7)
  const [outputMode, setOutputMode] = useState<'new_version' | 'new_node'>(isShotRef ? 'new_node' : 'new_version')
  const [explicitConfigId, setExplicitConfigId] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [sourceMeta, setSourceMeta] = useState<{ width: number; height: number; durationSec: number } | null>(null)

  const [capsState, setCapsState] = useState<{
    key: string
    loading: boolean
    data: CanvasVideoEnhanceCapabilities | null
    error: string | null
  }>({ key: '', loading: true, data: null, error: null })

  const capsQueryKey = `${canvasId}:${explicitConfigId ?? 'slot'}`

  useEffect(() => {
    let active = true
    canvasApi
      .videoEnhanceCapabilities(canvasId, explicitConfigId)
      .then((data) => {
        if (!active || !isCurrent()) return
        setCapsState({ key: capsQueryKey, loading: false, data, error: null })
      })
      .catch((err) => {
        if (!active) return
        setCapsState({
          key: capsQueryKey,
          loading: false,
          data: null,
          error: err instanceof Error ? err.message : '加载视频增强能力失败',
        })
      })
    return () => {
      active = false
    }
  }, [canvasId, explicitConfigId, capsQueryKey, isCurrent])

  const capsLoading = capsState.loading || capsState.key !== capsQueryKey
  const capabilities = capsState.key === capsQueryKey ? capsState.data : null
  const capsError = capsState.key === capsQueryKey ? capsState.error : null

  const activeEngine: VideoEnhanceEngine = operation === 'upscale' ? 'video_tool' : interpolateEngine
  const slotKey = operation === 'upscale' ? 'video_upscale' : 'video_interpolate'
  const canvasSlotConfigId = canvasModelBinding.configFor(slotKey) ?? null
  const effectiveToolConfig = useMemo(
    () => previewVideoToolConfig(explicitConfigId, canvasSlotConfigId, videoToolConfigs),
    [explicitConfigId, canvasSlotConfigId, videoToolConfigs],
  )
  const slotCap = operation === 'upscale' ? capabilities?.upscale_tool : capabilities?.interpolate_tool
  const supportsFidelity = slotCap?.available ? slotCap.supports_fidelity : true

  const validation = useMemo(
    () =>
      buildVideoEnhanceRequest(
        {
          operation,
          engine: activeEngine,
          targetResolution,
          fidelity,
          outputMode: isShotRef ? 'new_node' : outputMode,
          explicitConfigId,
        },
        {
          capabilities,
          canUseAI,
          isShotRef,
          resultId: isShotRef ? null : (node.current_result_id ?? null),
          binding: canvasModelBinding,
          catalog: aiConfigs,
          ownerFallback,
        },
      ),
    [
      operation,
      activeEngine,
      targetResolution,
      fidelity,
      isShotRef,
      outputMode,
      explicitConfigId,
      capabilities,
      canUseAI,
      node.current_result_id,
      canvasModelBinding,
      aiConfigs,
      ownerFallback,
    ],
  )

  const handleConfirm = async () => {
    if (!validation.ok || !validation.request) {
      setSubmitError(validation.reason ?? '请检查视频增强参数')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      await onSubmit(validation.request)
      onClose()
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '提交视频画质增强任务失败')
    } finally {
      setSubmitting(false)
    }
  }

  const renderToolModelSection = () => (
    <div className="drama-video-enhance-section">
      <div className="drama-video-enhance-section-label">视频后处理模型（video_tool）</div>
      <Select<number>
        style={{ width: '100%' }}
        allowClear
        showSearch
        optionFilterProp="searchText"
        disabled={submitting || (videoToolConfigs.length === 0 && explicitConfigId == null)}
        placeholder={
          effectiveToolConfig
            ? `跟随${canvasSlotConfigId != null ? '画布子槽位' : '默认'}：${effectiveToolConfig.name}（${effectiveToolConfig.model}）`
            : ownerFallback
              ? '使用作者授权默认视频后处理模型'
              : '尚未配置「视频后处理」模型'
        }
        value={explicitConfigId ?? undefined}
        onChange={(next) => setExplicitConfigId(next ?? null)}
        options={videoToolConfigs.map((cfg) => ({
          value: cfg.id,
          label: `${cfg.name} · ${cfg.model}`,
          searchText: `${cfg.name} ${cfg.model} ${PROVIDER_LABELS[cfg.provider] ?? cfg.provider}`,
        }))}
      />
      {videoToolConfigs.length === 0 && !ownerFallback && (
        <Alert
          type="warning"
          showIcon
          message="尚未配置「视频后处理（video_tool）」模型"
          description={
            <span>
              AI 超分与云端插帧需使用专有视频后处理服务（Real-ESRGAN / RIFE / Topaz 薄代理或兼容网关）。请前往{' '}
              <Link to="/settings/ai" target="_blank" rel="noopener noreferrer">
                模型配置
              </Link>{' '}
              新增「视频后处理」配置后返回重试。
            </span>
          }
        />
      )}
      {slotCap?.available && slotCap.input_transport === 'signed_url' && capabilities && !capabilities.has_public_media_url && (
        <Alert
          type="warning"
          showIcon
          message="当前服务需要公网媒体地址"
          description="请配置部署的 PUBLIC_BASE_URL 或 S3 存储，或改用支持流式直传的自托管视频后处理服务。"
        />
      )}
    </div>
  )

  return (
    <Modal
      open
      title={
        <Space size={8}>
          <ThunderboltOutlined />
          <span>视频后期画质增强</span>
        </Space>
      }
      width={560}
      onCancel={onClose}
      destroyOnHidden
      maskClosable={!submitting}
      footer={
        <Space>
          <Button onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            type="primary"
            icon={<ThunderboltOutlined />}
            loading={submitting}
            disabled={!mediaObjectId || capsLoading || !validation.ok}
            onClick={() => void handleConfirm()}
          >
            {operation === 'upscale'
              ? `开始 ${targetResolution.toUpperCase()} AI 超分`
              : activeEngine === 'local_ffmpeg'
                ? '开始本地 60fps 插帧'
                : '开始云端 60fps 插帧'}
          </Button>
        </Space>
      }
    >
      <div className="drama-video-enhance-modal-body">
        <div className="drama-video-enhance-preview">
          <div className="drama-video-enhance-video-wrap">
            {videoUrl ? (
              <video
                src={videoUrl}
                muted
                playsInline
                preload="metadata"
                className="drama-video-enhance-video"
                onLoadedMetadata={(event) => {
                  const el = event.currentTarget
                  if (el.videoWidth > 0 && el.videoHeight > 0) {
                    setSourceMeta({
                      width: el.videoWidth,
                      height: el.videoHeight,
                      durationSec: Number.isFinite(el.duration) ? el.duration : 0,
                    })
                  }
                }}
              />
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                暂无视频预览
              </Typography.Text>
            )}
          </div>
          <div className="drama-video-enhance-meta">
            <Typography.Text strong ellipsis>
              {node.text.trim() || (isShotRef ? node.reference?.title || '分镜视频' : '当前视频节点')}
            </Typography.Text>
            <Space size={6} wrap>
              {sourceMeta && <Tag>{sourceMeta.width}×{sourceMeta.height}</Tag>}
              {(sourceMeta?.durationSec || durationMs) ? (
                <Tag>
                  {(sourceMeta?.durationSec || (durationMs ?? 0) / 1000).toFixed(1)} 秒
                </Tag>
              ) : null}
              {capabilities && <Tag>源文件上限 {capabilities.max_source_video_mb}MB</Tag>}
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              增强完成后自动通过 FFprobe 核验真实分辨率与帧率，原视频版本保留在历史中随时可回切。
            </Typography.Text>
          </div>
        </div>

        {capsLoading && (
          <div style={{ textAlign: 'center', padding: 8 }}>
            <Spin size="small" /> <Typography.Text type="secondary">正在读取增强能力…</Typography.Text>
          </div>
        )}
        {capsError && <Alert type="error" showIcon message={capsError} />}

        <Tabs
          activeKey={operation}
          onChange={(key) => {
            setOperation(key as VideoEnhanceOperation)
            setSubmitError(null)
          }}
          items={[
            {
              key: 'upscale',
              label: 'AI 视频超分（1080p / 4K）',
              children: (
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                  <Alert
                    type="info"
                    showIcon
                    message="AI 超分严格使用专有视频后处理模型（video_tool）"
                    description="绝不使用普通 FFmpeg 放大冒充 AI 超分；服务端会在落盘前经 FFprobe 复核真实输出尺寸。"
                  />
                  <div className="drama-video-enhance-section">
                    <div className="drama-video-enhance-section-label">目标分辨率</div>
                    <Radio.Group
                      value={targetResolution}
                      onChange={(e) => setTargetResolution(e.target.value as VideoEnhanceResolution)}
                      optionType="button"
                      buttonStyle="solid"
                      disabled={submitting}
                      options={[
                        { value: '1080p', label: '1080p 全高清' },
                        { value: '4k', label: '4K 超高清' },
                      ]}
                    />
                  </div>
                  {supportsFidelity && (
                    <div className="drama-video-enhance-section">
                      <div className="drama-video-enhance-section-label">
                        细节保真度（{fidelity.toFixed(2)}，越高越忠于原画面纹理）
                      </div>
                      <div className="drama-video-enhance-slider-row">
                        <div className="drama-video-enhance-slider-wrap">
                          <Slider
                            min={0}
                            max={1}
                            step={0.05}
                            value={fidelity}
                            disabled={submitting}
                            onChange={(val) => setFidelity(val)}
                          />
                        </div>
                        <Tag>{Math.round(fidelity * 100)}%</Tag>
                      </div>
                    </div>
                  )}
                  {renderToolModelSection()}
                </Space>
              ),
            },
            {
              key: 'interpolate',
              label: '插帧提帧率（→60fps）',
              children: (
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                  <div className="drama-video-enhance-section">
                    <div className="drama-video-enhance-section-label">插帧引擎</div>
                    <Radio.Group
                      value={interpolateEngine}
                      onChange={(e) => {
                        setInterpolateEngine(e.target.value as VideoEnhanceEngine)
                        setSubmitError(null)
                      }}
                      disabled={submitting}
                    >
                      <Space direction="vertical" size={8}>
                        <Radio value="local_ffmpeg" disabled={capabilities ? !capabilities.local_ffmpeg_available : false}>
                          <div className="drama-video-enhance-engine-option">
                            <span>本地 FFmpeg 运动补偿插帧（免费 · 无需 AI 模型）</span>
                            <span className="drama-video-enhance-engine-desc">
                              使用 minterpolate 提升至 60fps，仅需编辑权限，适合 ≤
                              {capabilities?.local_ffmpeg_max_duration_seconds ?? 60} 秒短镜头。
                            </span>
                          </div>
                        </Radio>
                        <Radio value="video_tool" disabled={!canUseAI}>
                          <div className="drama-video-enhance-engine-option">
                            <span>专有云端视频后处理模型（RIFE 等 · 按秒计费）</span>
                            <span className="drama-video-enhance-engine-desc">
                              走外部异步台账支持长视频与断点续等，需配置「视频后处理」模型。
                            </span>
                          </div>
                        </Radio>
                      </Space>
                    </Radio.Group>
                  </div>
                  {interpolateEngine === 'video_tool' && renderToolModelSection()}
                </Space>
              ),
            },
          ]}
        />

        <div className="drama-video-enhance-section">
          <div className="drama-video-enhance-section-label">输出方式</div>
          <Radio.Group
            value={isShotRef ? 'new_node' : outputMode}
            onChange={(e) => setOutputMode(e.target.value as 'new_version' | 'new_node')}
            disabled={submitting || isShotRef}
            options={[
              { value: 'new_version', label: '原地新版本（保留原视频随时回切）', disabled: isShotRef },
              { value: 'new_node', label: '派生新视频节点' },
            ]}
          />
          {isShotRef && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              分镜引用节点不支持原地覆盖，将自动派生新视频节点保存增强结果。
            </Typography.Text>
          )}
        </div>

        {!validation.ok && validation.reason && (
          <Alert type="warning" showIcon message={validation.reason} />
        )}
        {submitError && <Alert type="error" showIcon message={submitError} />}
      </div>
    </Modal>
  )
}

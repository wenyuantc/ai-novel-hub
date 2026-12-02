import { ClearOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { Alert, Button, Checkbox, InputNumber, Modal, Radio, Select, Slider, Spin, Tag, Typography, theme } from 'antd'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react'
import { Link } from 'react-router-dom'
import { buildUrl, errorMessage } from '../../../api/client'
import type { AIConfig } from '../../../api/types'
import { useModalWidth } from '../../../hooks/useIsMobile'
import { useLoader } from '../../../hooks/useLoader'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { VIDEO_ERASE_MASK_COLORS } from '../../../theme/palette'
import { canvasApi } from './api'
import type { CanvasNode, CanvasVideoEraseRequest, VideoEraseMode, VideoEraseRegion } from './types'
import './CanvasVideoEraseModal.css'

interface Props {
  canvasId: number
  node: CanvasNode
  aiConfigs: readonly AIConfig[]
  canvasVideoConfigId?: number | null
  canUseAI: boolean
  isCurrent: () => boolean
  onClose: () => void
  onSubmit: (request: CanvasVideoEraseRequest) => Promise<void>
}

interface Selection extends VideoEraseRegion { key: string }
interface Point { x: number; y: number }
const PRESETS = [
  { label: '底部字幕区', region: { x: 0.08, y: 0.76, w: 0.84, h: 0.18 } },
  { label: '右上角水印', region: { x: 0.74, y: 0.05, w: 0.22, h: 0.14 } },
  { label: '右下角水印', region: { x: 0.74, y: 0.81, w: 0.22, h: 0.14 } },
] as const
const REGION_FIELDS = [
  { key: 'x', label: '左侧' }, { key: 'y', label: '顶部' },
  { key: 'w', label: '宽度' }, { key: 'h', label: '高度' },
] as const

function rectangle(a: Point, b: Point): VideoEraseRegion {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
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

/** 以真实视频帧或海报为底图，框选并提交可回退的视频字幕/水印擦除。 */
export default function CanvasVideoEraseModal({ canvasId, node, aiConfigs, canvasVideoConfigId = null, canUseAI, isCurrent, onClose, onSubmit }: Props) {
  const { token } = theme.useToken()
  const width = useModalWidth(1080)
  const hintId = useId()
  const regionId = useId()
  const capabilities = useLoader(useCallback(() => canvasApi.videoEraseCapabilities(canvasId), [canvasId]))
  const loadConfigs = useAIConfigStore((state) => state.load)
  const configsLoading = useAIConfigStore((state) => state.loading)
  const isRef = node.ref_type != null
  const source = isRef ? node.reference : node.current_result
  const mediaObjectId = source?.media_object_id
  const posterObjectId = source?.poster_object_id
  const videoRef = useRef<HTMLVideoElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const maskRef = useRef<HTMLCanvasElement>(null)
  const dragRef = useRef<{ pointerId: number; start: Point } | null>(null)
  const nextKey = useRef(1)
  const [size, setSize] = useState({ width: 1280, height: 720 })
  const [duration, setDuration] = useState(Math.min(3600, (source?.duration_ms ?? 0) / 1000))
  const [seekTime, setSeekTime] = useState(0)
  const [videoFailed, setVideoFailed] = useState(false)
  const [posterFailed, setPosterFailed] = useState(false)
  const [frameReady, setFrameReady] = useState(false)
  const [regions, setRegions] = useState<Selection[]>([{ ...PRESETS[0].region, key: 'initial' }])
  const [selectedKey, setSelectedKey] = useState('initial')
  const [draft, setDraft] = useState<VideoEraseRegion | null>(null)
  const [mode, setMode] = useState<VideoEraseMode>('ffmpeg_delogo')
  const [serviceChoice, setServiceChoice] = useState<number | 'deployment' | 'auto'>('auto')
  const [outputMode, setOutputMode] = useState<'new_version' | 'new_node'>(isRef ? 'new_node' : 'new_version')
  const [timeWindow, setTimeWindow] = useState(false)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(duration)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('已选择底部字幕区，可拖动框选其他区域或调整下方位置。')

  const configs = useMemo(
    () => canUseAI ? aiConfigs.filter((cfg) => cfg.model_type === 'video' && cfg.provider === 'openai_compat') : [],
    [aiConfigs, canUseAI],
  )
  const caps = capabilities.data
  const defaultConfig = configs.find((cfg) => cfg.id === node.settings.ai_config_id)
    ?? (canvasVideoConfigId != null ? configs.find((cfg) => cfg.id === canvasVideoConfigId) : undefined)
    ?? configs.find((cfg) => cfg.is_default) ?? configs[0]
  const chosenService = serviceChoice === 'auto'
    ? defaultConfig?.id ?? (caps?.deployment_external_api ? 'deployment' : undefined)
    : serviceChoice
  const chosenConfig = configs.find((cfg) => cfg.id === chosenService)
  const selected = regions.find((region) => region.key === selectedKey) ?? regions.at(-1)
  const previewWidth = Math.min(720, size.width)
  const previewHeight = Math.max(1, Math.round(previewWidth * size.height / size.width))
  const mediaUrl = mediaObjectId ? buildUrl('/media/' + encodeURIComponent(mediaObjectId)) : undefined
  const posterUrl = posterObjectId ? buildUrl('/media/' + encodeURIComponent(posterObjectId)) : undefined
  const externalReady = canUseAI && (chosenService === 'deployment'
    ? caps?.deployment_external_api : caps?.supports_openai_compat_config && Boolean(chosenConfig))
  const validTime = !timeWindow || (
    Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && end <= 3600
    && (duration <= 0 || end <= duration)
  )
  const canSubmit = !submitting && !capabilities.loading && !capabilities.error && regions.length > 0
    && validTime && Boolean(mediaObjectId) && (mode === 'ffmpeg_delogo' ? caps?.ffmpeg_delogo : externalReady)

  useEffect(() => {
    const overlay = overlayRef.current?.getContext('2d')
    const mask = maskRef.current?.getContext('2d')
    if (!overlay || !mask) return
    overlay.clearRect(0, 0, previewWidth, previewHeight)
    mask.fillStyle = VIDEO_ERASE_MASK_COLORS.keep
    mask.fillRect(0, 0, previewWidth, previewHeight)
    for (const [index, region] of regions.entries()) {
      const x = region.x * previewWidth
      const y = region.y * previewHeight
      const w = region.w * previewWidth
      const h = region.h * previewHeight
      overlay.fillStyle = token.colorPrimary
      overlay.globalAlpha = region.key === selected?.key ? 0.24 : 0.12
      overlay.fillRect(x, y, w, h)
      overlay.globalAlpha = 1
      overlay.strokeStyle = region.key === selected?.key ? token.colorPrimary : token.colorTextLightSolid
      overlay.lineWidth = 2
      overlay.strokeRect(x + 1, y + 1, Math.max(1, w - 2), Math.max(1, h - 2))
      overlay.fillStyle = token.colorPrimary
      overlay.fillRect(x + 2, y + 2, 22, 20)
      overlay.fillStyle = token.colorTextLightSolid
      overlay.font = '600 13px sans-serif'
      overlay.fillText(String(index + 1), x + 8, y + 17)
      // 与服务器的 delogo 安全边缘使用同一组真实像素边界。
      const px = Math.max(1, Math.min(size.width - 3, Math.round(region.x * size.width)))
      const py = Math.max(1, Math.min(size.height - 3, Math.round(region.y * size.height)))
      const pw = Math.max(2, Math.min(size.width - 1 - px, Math.round(region.w * size.width)))
      const ph = Math.max(2, Math.min(size.height - 1 - py, Math.round(region.h * size.height)))
      mask.fillStyle = VIDEO_ERASE_MASK_COLORS.erase
      const mx = Math.round(px / size.width * previewWidth)
      const my = Math.round(py / size.height * previewHeight)
      mask.fillRect(mx, my, Math.max(1, Math.round((px + pw) / size.width * previewWidth) - mx),
        Math.max(1, Math.round((py + ph) / size.height * previewHeight) - my))
    }
    if (draft) {
      overlay.setLineDash([6, 4])
      overlay.strokeStyle = token.colorPrimary
      overlay.strokeRect(draft.x * previewWidth, draft.y * previewHeight, draft.w * previewWidth, draft.h * previewHeight)
      overlay.setLineDash([])
    }
  }, [regions, selected?.key, draft, size, previewWidth, previewHeight, token.colorPrimary, token.colorTextLightSolid])

  const addRegion = (region: VideoEraseRegion) => {
    if (submitting || regions.length >= 8) return
    const key = `region-${nextKey.current++}`
    setRegions((previous) => [...previous, { ...region, key }])
    setSelectedKey(key)
    setNotice(`已添加第 ${regions.length + 1} 个擦除区域。`)
  }

  const updateRegion = (field: keyof VideoEraseRegion, value: number | null) => {
    if (!selected || value == null || !Number.isFinite(value)) return
    setRegions((previous) => previous.map((region) => {
      if (region.key !== selected.key) return region
      const next = { ...region, [field]: value / 100 }
      next.x = Math.max(0, Math.min(0.995, next.x))
      next.y = Math.max(0, Math.min(0.995, next.y))
      next.w = Math.max(0.005, Math.min(1 - next.x, next.w))
      next.h = Math.max(0.005, Math.min(1 - next.y, next.h))
      return next
    }))
  }

  const endDrag = (event: PointerEvent<HTMLCanvasElement>, commit: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDraft(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (!commit) return
    const area = rectangle(drag.start, pointerPoint(event))
    if (area.w * previewWidth >= 3 && area.h * previewHeight >= 3) addRegion(area)
    else {
      const point = pointerPoint(event)
      const clicked = [...regions].reverse().find((region) => point.x >= region.x && point.x <= region.x + region.w
        && point.y >= region.y && point.y <= region.y + region.h)
      if (clicked) setSelectedKey(clicked.key)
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

  const submit = async () => {
    if (!canSubmit) return
    if (!isCurrent()) {
      setError('作品权限已变化，请刷新页面后重试。')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onSubmit({
        mode,
        regions: regions.map(({ x, y, w, h }) => ({ x, y, w, h })),
        result_id: isRef ? undefined : node.current_result_id,
        output_mode: isRef ? 'new_node' : outputMode,
        ...(timeWindow ? { start_ms: Math.round(start * 1000), end_ms: Math.round(end * 1000) } : {}),
        ...(mode === 'external_api' && chosenConfig ? {
          ai_config_id: chosenConfig.id, expected_config_instance_key: chosenConfig.instance_key,
        } : {}),
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const refreshConfigs = async () => {
    if (!isCurrent() || !canUseAI || submitting) return
    setError('')
    try {
      await loadConfigs(true)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  return (
    <Modal open title="去字幕 / 水印" width={width} style={{ top: 24 }} className="canvas-video-erase-modal" destroyOnHidden
      okText="开始擦除" cancelText="取消" confirmLoading={submitting}
      okButtonProps={{ disabled: !canSubmit }} cancelButtonProps={{ disabled: submitting }}
      closable={!submitting} maskClosable={false} keyboard={!submitting}
      onCancel={() => { if (!submitting) onClose() }} onOk={() => void submit()}>
      <div className="canvas-video-erase-layout">
        <section className="canvas-video-erase-preview" aria-label="选择擦除区域">
          <p id={hintId} className="canvas-video-erase-hint">拖动视频画面框选 1–8 个区域，也可使用预设和下方位置输入框。</p>
          <div className="canvas-video-erase-stage-wrap">
            <div className="canvas-video-erase-stage" style={{ aspectRatio: size.width / size.height, maxWidth: 360 * size.width / size.height }}>
              {!videoFailed && mediaUrl ? (
                <video ref={videoRef} src={mediaUrl} poster={posterUrl} muted playsInline preload="auto"
                  width={size.width} height={size.height} aria-label="擦除前视频画面"
                  onLoadedMetadata={(event) => {
                    const video = event.currentTarget
                    if (validSize(video.videoWidth, video.videoHeight)) setSize({ width: video.videoWidth, height: video.videoHeight })
                    if (Number.isFinite(video.duration) && video.duration > 0) {
                      const seconds = Math.min(3600, video.duration)
                      setDuration(seconds)
                      setEnd((previous) => previous > 0 ? Math.min(previous, seconds) : seconds)
                    }
                    video.pause()
                  }}
                  onLoadedData={() => setFrameReady(true)} onSeeked={() => setFrameReady(true)}
                  onError={() => setVideoFailed(true)} />
              ) : posterUrl && !posterFailed ? (
                <img src={posterUrl} alt="视频无法解码，使用海报定位擦除区域" onError={() => setPosterFailed(true)}
                  onLoad={(event) => {
                    const image = event.currentTarget
                    if (validSize(image.naturalWidth, image.naturalHeight)) setSize({ width: image.naturalWidth, height: image.naturalHeight })
                  }} />
              ) : <div className="canvas-video-erase-unavailable">画面暂不可用，可使用预设或位置输入框设置区域。</div>}
              {!frameReady && !videoFailed && <div className="canvas-video-erase-loading"><Spin aria-label="正在读取视频画面" /></div>}
              <canvas ref={overlayRef} width={previewWidth} height={previewHeight} className="canvas-video-erase-overlay"
                aria-label="框选擦除区域，或使用下方位置输入框" aria-describedby={hintId}
                onPointerDown={(event) => {
                  if (event.button !== 0 || !event.isPrimary || submitting || (!frameReady && !videoFailed)) return
                  const point = pointerPoint(event)
                  dragRef.current = { pointerId: event.pointerId, start: point }
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  if (dragRef.current?.pointerId === event.pointerId) setDraft(rectangle(dragRef.current.start, pointerPoint(event)))
                }}
                onPointerUp={(event) => endDrag(event, true)} onPointerCancel={(event) => endDrag(event, false)}
                onLostPointerCapture={() => { dragRef.current = null; setDraft(null) }} />
            </div>
          </div>
          {videoFailed ? <Alert type="info" showIcon message="当前浏览器无法读取视频，已回退海报；服务器仍会处理原视频。" /> : (
            <div className="canvas-video-erase-scrubber">
              <label htmlFor={`${hintId}-seek`}>预览位置：{seekTime.toFixed(2)} / {duration.toFixed(2)} 秒</label>
              <Slider id={`${hintId}-seek`} min={0} max={duration || 1} step={0.01} value={seekTime}
                disabled={!frameReady || duration <= 0 || submitting} onChange={seek} tooltip={{ formatter: (value) => `${value ?? 0} 秒` }} />
            </div>
          )}
          <div className="canvas-video-erase-presets">
            {PRESETS.map((preset) => <Button key={preset.label} size="small" disabled={submitting || regions.length >= 8}
              onClick={() => addRegion(preset.region)}>{preset.label}</Button>)}
            <Button size="small" icon={<PlusOutlined />} disabled={submitting || regions.length >= 8}
              onClick={() => addRegion({ x: 0.25, y: 0.25, w: 0.5, h: 0.25 })}>添加区域</Button>
          </div>
          <fieldset className="canvas-video-erase-regions" disabled={submitting}>
            <legend>擦除区域（{regions.length}/8）</legend>
            <div className="canvas-video-erase-region-tabs">
              {regions.map((region, index) => <Button key={region.key} size="small" aria-pressed={selected?.key === region.key}
                type={selected?.key === region.key ? 'primary' : 'default'} onClick={() => setSelectedKey(region.key)}>区域 {index + 1}</Button>)}
            </div>
            {selected && <div className="canvas-video-erase-coordinates">
              {REGION_FIELDS.map((field) => <label key={field.key} htmlFor={`${regionId}-${field.key}`}>{field.label}（%）
                <InputNumber id={`${regionId}-${field.key}`} aria-label={`所选区域${field.label}百分比`}
                  min={field.key === 'w' || field.key === 'h' ? 0.5 : 0} max={100} step={0.5} precision={1}
                  value={Math.round(selected[field.key] * 1000) / 10} onChange={(value) => updateRegion(field.key, value)} />
              </label>)}
            </div>}
            <div className="canvas-video-erase-presets">
              <Button size="small" danger icon={<DeleteOutlined />} disabled={!selected || submitting}
                onClick={() => { setRegions((previous) => previous.filter((region) => region.key !== selected?.key)); setNotice('已删除所选擦除区域。') }}>删除所选区域</Button>
              <Button size="small" icon={<ClearOutlined />} disabled={regions.length === 0 || submitting}
                onClick={() => { setRegions([]); setNotice('已清空擦除区域，请重新框选或添加预设。') }}>清空全部</Button>
            </div>
            <p role="status" className="canvas-video-erase-hint">{notice}</p>
          </fieldset>
        </section>

        <section className="canvas-video-erase-options" aria-label="擦除设置">
          {capabilities.loading && <Spin aria-label="正在检查擦除服务" />}
          {capabilities.error && <Alert type="error" showIcon message="擦除能力读取失败" description={capabilities.error}
            action={<Button size="small" icon={<ReloadOutlined />} onClick={capabilities.reload}>重试</Button>} />}
          <fieldset className="canvas-video-erase-fieldset" disabled={submitting}>
            <legend>擦除引擎</legend>
            <Radio.Group value={mode} onChange={(event) => setMode(event.target.value)} className="canvas-video-erase-engine">
              <Radio value="ffmpeg_delogo" disabled={!caps?.ffmpeg_delogo}>本地轻量擦除 <Tag>免费</Tag></Radio>
              <Radio value="external_api" disabled={!canUseAI}>第三方擦除模型</Radio>
            </Radio.Group>
            <p className="canvas-video-erase-hint">{mode === 'ffmpeg_delogo'
              ? '使用周围像素补画，适合固定字幕和角落水印；复杂背景可能留有模糊痕迹。'
              : '会将当前视频和框选蒙版发送至所选服务，费用与处理效果以该服务为准。'}</p>
            {!canUseAI && <Typography.Text type="secondary">当前权限支持本地擦除，第三方模型需要 AI 使用权限。</Typography.Text>}
            {mode === 'ffmpeg_delogo' && caps && !caps.ffmpeg_delogo && <Alert type="warning" showIcon message="本实例尚未安装 FFmpeg，请联系部署者。" />}
            {mode === 'external_api' && <>
              <label htmlFor={`${hintId}-service`}>擦除服务</label>
              <Select id={`${hintId}-service`} value={chosenService} disabled={submitting} placeholder="选择擦除服务"
                options={[
                  ...(caps?.supports_openai_compat_config ? configs.map((cfg) => ({ value: cfg.id, label: `${cfg.name} · ${cfg.model}` })) : []),
                  ...(caps?.deployment_external_api ? [{ value: 'deployment', label: '部署者配置的擦除接口' }] : []),
                ]} onChange={(value: number | 'deployment') => setServiceChoice(value)} />
              <Button size="small" icon={<ReloadOutlined />} loading={configsLoading} disabled={submitting}
                onClick={() => void refreshConfigs()}>刷新个人模型</Button>
              {!externalReady && <Alert type="warning" showIcon message="尚无可用的擦除服务"
                description={<>请选择个人兼容视频配置，或联系部署者配置擦除接口。<Link to="/settings/ai" target="_blank" rel="noopener noreferrer">配置个人视频模型</Link></>} />}
            </>}
          </fieldset>
          <fieldset className="canvas-video-erase-fieldset" disabled={submitting}>
            <legend>生效时间</legend>
            <Checkbox checked={timeWindow} onChange={(event) => setTimeWindow(event.target.checked)}>仅擦除指定时间段</Checkbox>
            {timeWindow ? <div className="canvas-video-erase-time-range">
              <label htmlFor={`${hintId}-start`}>开始（秒）<InputNumber id={`${hintId}-start`} min={0} max={duration || 3600}
                step={0.1} precision={3} value={start} onChange={(value) => setStart(value ?? 0)} /></label>
              <label htmlFor={`${hintId}-end`}>结束（秒）<InputNumber id={`${hintId}-end`} min={0.001} max={duration || 3600}
                step={0.1} precision={3} value={end} onChange={(value) => setEnd(value ?? 0)} /></label>
            </div> : <p className="canvas-video-erase-hint">对完整视频生效，保留原音轨。</p>}
            {!validTime && <Typography.Text type="danger">结束时间须晚于开始时间，并在视频时长内。</Typography.Text>}
          </fieldset>
          <fieldset className="canvas-video-erase-fieldset" disabled={submitting}>
            <legend>输出方式</legend>
            <Radio.Group value={isRef ? 'new_node' : outputMode} disabled={isRef} onChange={(event) => setOutputMode(event.target.value)}
              className="canvas-video-erase-engine" options={[
                { value: 'new_version', label: '本节点新增版本（保留历史）' },
                { value: 'new_node', label: '派生新视频节点' },
              ]} />
            <p className="canvas-video-erase-hint">{isRef ? '分镜引用只读，擦除后会生成独立视频节点，原分镜视频保持原样。' : '原视频完整保留，可在节点历史中随时切换回原版本。'}</p>
          </fieldset>
          <figure className="canvas-video-erase-mask">
            <canvas ref={maskRef} width={previewWidth} height={previewHeight} role="img" aria-label="擦除蒙版：白色区域将擦除，黑色区域保留" />
            <figcaption>蒙版预览 · 白色擦除，黑色保留</figcaption>
          </figure>
        </section>
      </div>
      {error && <Alert type="error" showIcon message={error} className="canvas-video-erase-error" />}
    </Modal>
  )
}

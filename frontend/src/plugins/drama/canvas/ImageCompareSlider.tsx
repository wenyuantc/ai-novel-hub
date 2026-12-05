import { ExclamationCircleOutlined } from '@ant-design/icons'
import { Segmented, Spin, Typography } from 'antd'
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { buildUrl } from '../../../api/client'
import { usePalette } from '../../../theme/usePalette'
import {
  checkerboardStyle,
  clampPan,
  compareDisplaySize,
  formatImageSize,
  rezoomPan,
  splitClipPath,
  splitFromPointer,
  stepSplit,
  type CompareZoom,
  type ImageSize,
  type Point,
} from './imageStudio'

export interface ImageCompareSliderProps {
  /** 处理前（源图）媒体对象 */
  beforeObjectId: string
  /** 处理后（结果图）媒体对象 */
  afterObjectId: string
  /** 结果带透明通道（抠图）时以棋盘格背景显示 */
  transparent?: boolean
  /** 对比视口高度（px） */
  height?: number
  beforeLabel?: string
  afterLabel?: string
}

const ZOOM_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'fit', label: '适应' },
  { value: '1', label: '100%' },
  { value: '2', label: '200%' },
]

function parseZoom(value: string): CompareZoom {
  return value === '1' ? 1 : value === '2' ? 2 : 'fit'
}

function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [size, setSize] = useState<ImageSize>({ width: 0, height: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) =>
      setSize({ width: Math.round(entry.contentRect.width), height: Math.round(entry.contentRect.height) }),
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, size] as const
}

type DragState =
  | { kind: 'split'; pointerId: number }
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; origin: Point }

/**
 * 「处理前 / 处理后」分屏对比：两层图片同框，顶层（处理前）按分割线裁切；
 * 分割线可拖拽或用方向键调节（role=slider），支持适应 / 100% / 200%（以结果图像素为基准，源图拉伸到同尺寸）
 * 与放大后同步平移两层；透明结果以主题调色板棋盘格作背景。
 */
export default function ImageCompareSlider({
  beforeObjectId,
  afterObjectId,
  transparent = false,
  height = 420,
  beforeLabel = '处理前',
  afterLabel = '处理后',
}: ImageCompareSliderProps) {
  const palette = usePalette().canvasCompare
  const [viewportRef, viewport] = useElementSize<HTMLDivElement>()
  const [zoom, setZoom] = useState<CompareZoom>('fit')
  const [split, setSplit] = useState(0.5)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const [beforeSize, setBeforeSize] = useState<ImageSize | null>(null)
  const [afterSize, setAfterSize] = useState<ImageSize | null>(null)
  const [beforeFailed, setBeforeFailed] = useState(false)
  const [afterFailed, setAfterFailed] = useState(false)
  const dragRef = useRef<DragState | null>(null)

  const beforeSrc = buildUrl('/media/' + encodeURIComponent(beforeObjectId))
  const afterSrc = buildUrl('/media/' + encodeURIComponent(afterObjectId))

  const display = compareDisplaySize(afterSize ?? { width: 0, height: 0 }, viewport, zoom)
  const offset = clampPan(pan, display, viewport)
  const canPan = display.width > viewport.width || display.height > viewport.height

  const changeZoom = (next: CompareZoom) => {
    if (!afterSize) {
      setZoom(next)
      return
    }
    const nextDisplay = compareDisplaySize(afterSize, viewport, next)
    setPan(rezoomPan(offset, display.scale, nextDisplay, viewport))
    setZoom(next)
  }

  const updateSplitFromEvent = (event: ReactPointerEvent<HTMLElement>) => {
    const el = viewportRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    setSplit(splitFromPointer(event.clientX, rect.left, rect.width))
  }

  const onHandlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation()
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { kind: 'split', pointerId: event.pointerId }
  }

  const onViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    if (canPan) {
      dragRef.current = { kind: 'pan', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: offset }
    } else {
      dragRef.current = { kind: 'split', pointerId: event.pointerId }
      updateSplitFromEvent(event)
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.kind === 'split') {
      updateSplitFromEvent(event)
    } else {
      setPan(
        clampPan(
          { x: drag.origin.x + event.clientX - drag.startX, y: drag.origin.y + event.clientY - drag.startY },
          display,
          viewport,
        ),
      )
    }
  }

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null
  }

  const onHandleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = stepSplit(split, event.key, event.shiftKey)
    if (next === null) return
    event.preventDefault()
    setSplit(next)
  }

  const imageStyle = {
    position: 'absolute' as const,
    left: offset.x,
    top: offset.y,
    width: display.width,
    height: display.height,
    maxWidth: 'none',
  }
  const stageBackground = transparent ? checkerboardStyle(palette) : { backgroundColor: palette.stageBg }
  const percent = Math.round(split * 100)

  return (
    <div className="drama-canvas-compare">
      <div className="drama-canvas-compare-toolbar">
        <Segmented
          size="small"
          value={String(zoom)}
          options={ZOOM_OPTIONS}
          onChange={(value) => changeZoom(parseZoom(String(value)))}
          aria-label="对比缩放"
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {formatImageSize(beforeSize)} → {formatImageSize(afterSize)}
        </Typography.Text>
      </div>
      <div
        ref={viewportRef}
        className={`drama-canvas-compare-viewport${canPan ? ' is-pannable' : ''}`}
        style={{ height, ...stageBackground }}
        onPointerDown={onViewportPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <img
          src={afterSrc}
          alt={afterLabel}
          draggable={false}
          className="drama-canvas-compare-img"
          style={imageStyle}
          onLoad={(event) => {
            const el = event.currentTarget
            if (el.naturalWidth > 0) setAfterSize({ width: el.naturalWidth, height: el.naturalHeight })
          }}
          onError={() => setAfterFailed(true)}
        />
        <div className="drama-canvas-compare-before" style={{ clipPath: splitClipPath(split) }}>
          {!beforeFailed && (
            <img
              src={beforeSrc}
              alt={beforeLabel}
              draggable={false}
              className="drama-canvas-compare-img"
              style={imageStyle}
              onLoad={(event) => {
                const el = event.currentTarget
                if (el.naturalWidth > 0) setBeforeSize({ width: el.naturalWidth, height: el.naturalHeight })
              }}
              onError={() => setBeforeFailed(true)}
            />
          )}
        </div>
        {!afterSize && !afterFailed && (
          <div className="drama-canvas-compare-overlay">
            <Spin size="small" />
          </div>
        )}
        {(beforeFailed || afterFailed) && (
          <div className="drama-canvas-compare-overlay" role="status">
            <span className="drama-canvas-compare-notice" style={{ background: palette.labelBg, color: palette.labelText }}>
              <ExclamationCircleOutlined aria-hidden="true" />{' '}
              {afterFailed ? '结果图暂不可用，无法对比' : '源图已删除，无法对比'}
            </span>
          </div>
        )}
        <span
          className="drama-canvas-compare-label is-before"
          style={{ background: palette.labelBg, color: palette.labelText }}
        >
          {beforeLabel}
        </span>
        <span
          className="drama-canvas-compare-label is-after"
          style={{ background: palette.labelBg, color: palette.labelText }}
        >
          {afterLabel}
        </span>
        <div
          className="drama-canvas-compare-divider"
          style={{ left: `${split * 100}%`, background: palette.divider }}
          aria-hidden="true"
        />
        <div
          role="slider"
          tabIndex={0}
          aria-label="对比分割线：左侧处理前，右侧处理后"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`处理前显示 ${percent}%`}
          className="drama-canvas-compare-handle"
          style={{
            left: `${split * 100}%`,
            background: palette.handleBg,
            borderColor: palette.handleBorder,
            color: palette.handleText,
          }}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onHandleKeyDown}
        >
          ⇆
        </div>
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
        拖动分割线或聚焦后用 ←/→ 键（Shift 加速、Home/End 到两端）对比；放大到 100% / 200% 后拖动画面可同步平移两层。
      </Typography.Text>
    </div>
  )
}

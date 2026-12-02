import { NodeResizer, type ResizeParams } from '@xyflow/react'
import { memo, useCallback, useEffect, useRef } from 'react'
import { isValidResizeFrame, NODE_RESIZE_BOUNDS, type ResizableKind } from './resize'

export interface CanvasNodeResizerProps {
  kind: ResizableKind
  isVisible: boolean
  onCommit: (rect: { x: number; y: number; width: number; height: number }) => void
}

/**
 * 统一的节点/分组缩放手柄封装：
 * - 通过 ref 保持传给 NodeResizer 的回调引用恒定，防止节点重渲染（如生成进度刷新）
 *   触发 @xyflow/react ResizeControl useEffect 销毁重建 XYResizer；
 * - 拦截未完成测量产生的 0 / 负数 / 越界帧，并忽略无位移的误触点击。
 */
export const CanvasNodeResizer = memo(function CanvasNodeResizer({
  kind,
  isVisible,
  onCommit,
}: CanvasNodeResizerProps) {
  const bounds = NODE_RESIZE_BOUNDS[kind]
  const onCommitRef = useRef(onCommit)
  const didResizeRef = useRef(false)

  useEffect(() => {
    onCommitRef.current = onCommit
  }, [onCommit])

  const handleResizeStart = useCallback(() => {
    didResizeRef.current = false
  }, [])

  const handleShouldResize = useCallback((_event: unknown, params: ResizeParams) => {
    return isValidResizeFrame(params)
  }, [])

  const handleResize = useCallback(() => {
    didResizeRef.current = true
  }, [])

  const handleResizeEnd = useCallback((_event: unknown, params: ResizeParams) => {
    const moved = didResizeRef.current
    didResizeRef.current = false
    if (!moved || !isValidResizeFrame(params)) return
    onCommitRef.current({
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
    })
  }, [])

  return (
    <NodeResizer
      isVisible={isVisible}
      minWidth={bounds.minWidth}
      maxWidth={bounds.maxWidth}
      minHeight={bounds.minHeight}
      maxHeight={bounds.maxHeight}
      lineClassName="drama-canvas-resizer-line"
      handleClassName="drama-canvas-resizer-handle"
      onResizeStart={handleResizeStart}
      shouldResize={handleShouldResize}
      onResize={handleResize}
      onResizeEnd={handleResizeEnd}
    />
  )
})

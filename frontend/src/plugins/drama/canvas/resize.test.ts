import { describe, expect, it } from 'vitest'
import type { CanvasFlowNode } from './nodeContext'
import {
  MAX_CANVAS_DIM,
  NODE_RESIZE_BOUNDS,
  buildNodeResizePatch,
  clampResizeDim,
  isValidResizeFrame,
  overlayLiveNodes,
  sanitizeCanvasOp,
  sanitizeGroupPatch,
} from './resize'
import type { CanvasGroup, CanvasNode } from './types'

function makeNode(overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id: 'n1',
    canvas_id: 1,
    group_id: null,
    type: 'script',
    x: 100,
    y: 200,
    width: null,
    height: null,
    ref_type: null,
    ref_id: null,
    text: '',
    settings: {},
    current_result_id: null,
    current_result: null,
    latest_result: null,
    result_count: 0,
    reference: null,
    created_at: '2026-12-02T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    ...overrides,
  }
}

function makeGroup(overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id: 'g1',
    canvas_id: 1,
    title: '分组 1',
    color: 'default',
    x: 50,
    y: 60,
    width: 400,
    height: 300,
    created_at: '2026-12-02T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    ...overrides,
  }
}

function makeFlowNode(id: string, x = 0, y = 0): CanvasFlowNode {
  const node = makeNode({ id, type: 'text', x, y })
  return {
    id,
    type: 'text',
    position: { x, y },
    initialWidth: 280,
    initialHeight: 196,
    measured: { width: 280, height: 196 },
    zIndex: 1,
    selected: false,
    draggable: true,
    connectable: true,
    data: {
      node,
      taskState: null,
      submitting: false,
      incomingTextCount: 0,
      incomingImageCount: 0,
      incomingAudioCount: 0,
      outgoingCount: 0,
    },
  }
}

describe('画布节点缩放边界与校验', () => {
  it('所有节点类型与分组的缩放边界均满足后端 (0, 10000] 约束且与 CSS 最小宽度对齐', () => {
    for (const bounds of Object.values(NODE_RESIZE_BOUNDS)) {
      expect(bounds.minWidth).toBeGreaterThan(0)
      expect(bounds.minHeight).toBeGreaterThan(0)
      expect(bounds.maxWidth).toBeLessThanOrEqual(MAX_CANVAS_DIM)
      expect(bounds.maxHeight).toBeLessThanOrEqual(MAX_CANVAS_DIM)
      expect(bounds.minWidth).toBeLessThanOrEqual(bounds.maxWidth)
      expect(bounds.minHeight).toBeLessThanOrEqual(bounds.maxHeight)
    }
    expect(NODE_RESIZE_BOUNDS.text.minWidth).toBeGreaterThanOrEqual(260)
    expect(NODE_RESIZE_BOUNDS.script.minWidth).toBeGreaterThanOrEqual(320)
    expect(NODE_RESIZE_BOUNDS.note.minWidth).toBeGreaterThanOrEqual(200)
  })

  it('拦截未完成测量产生的 0、负数、NaN 与超界尺寸帧', () => {
    expect(isValidResizeFrame({ width: 0, height: 320 })).toBe(false)
    expect(isValidResizeFrame({ width: -220, height: 240 })).toBe(false)
    expect(isValidResizeFrame({ width: 320, height: Number.NaN })).toBe(false)
    expect(isValidResizeFrame({ width: 10001, height: 300 })).toBe(false)
    expect(isValidResizeFrame({ width: 400, height: 320, x: Number.POSITIVE_INFINITY, y: 10 })).toBe(false)
    expect(isValidResizeFrame({ width: 400, height: 320, x: 10, y: 20 })).toBe(true)

    expect(clampResizeDim(0, 260, 960)).toBeNull()
    expect(clampResizeDim(-100, 260, 960)).toBeNull()
    expect(clampResizeDim(Number.NaN, 260, 960)).toBeNull()
    expect(clampResizeDim(120, 260, 960)).toBe(260)
    expect(clampResizeDim(12000, 260, 15000)).toBe(MAX_CANVAS_DIM)
  })

  it('buildNodeResizePatch 拒绝非法尺寸，并在拖左/上角时一并提交坐标变化', () => {
    const scriptNode = makeNode({ type: 'script', x: 100, y: 200, width: 360, height: 420 })

    // 复现截图报错场景：未测得尺寸时算出 0 或负数 -> 直接拦截
    expect(buildNodeResizePatch(scriptNode, { width: 0, height: 420 })).toBeNull()
    expect(buildNodeResizePatch(scriptNode, { width: -220, height: -180 })).toBeNull()

    // 拖左上角：同时更新 x/y 与 width/height
    expect(
      buildNodeResizePatch(scriptNode, { x: 60.126, y: 150.444, width: 400.4, height: 469.6 }),
    ).toEqual({
      x: 60.13,
      y: 150.44,
      width: 400,
      height: 470,
    })

    // 拖右下角：坐标未变时不携带冗余 x/y
    expect(buildNodeResizePatch(scriptNode, { x: 100, y: 200, width: 480, height: 520 })).toEqual({
      width: 480,
      height: 520,
    })

    // 尺寸与位置均无变化时跳过提交
    expect(buildNodeResizePatch(scriptNode, { x: 100, y: 200, width: 360, height: 420 })).toBeNull()
  })

  it('sanitizeGroupPatch 夹紧超限尺寸并过滤非法尺寸', () => {
    const group = makeGroup({ x: 50, y: 60, width: 400, height: 300 })
    expect(sanitizeGroupPatch(group, { width: -50, height: 0 })).toBeNull()
    expect(sanitizeGroupPatch(group, { width: 12500, height: 120, x: 30, y: 40 })).toEqual({
      x: 30,
      y: 40,
      width: MAX_CANVAS_DIM,
      height: NODE_RESIZE_BOUNDS.group.minHeight,
    })
    expect(sanitizeGroupPatch(group, { title: '新分组名' })).toEqual({ title: '新分组名' })
  })

  it('sanitizeCanvasOp 剔除非法尺寸字段而不丢失合法文本编辑，纯非法操作直接丢弃', () => {
    expect(sanitizeCanvasOp({ op: 'update_node', id: 'n1', width: 0, height: -120 })).toBeNull()
    expect(sanitizeCanvasOp({ op: 'update_node', id: 'n1', width: 10001, text: '保留正文' })).toEqual({
      op: 'update_node',
      id: 'n1',
      text: '保留正文',
    })
    expect(sanitizeCanvasOp({ op: 'update_node', id: 'n1', width: null, height: null })).toEqual({
      op: 'update_node',
      id: 'n1',
      width: null,
      height: null,
    })
    expect(sanitizeCanvasOp({ op: 'update_group', id: 'g1', width: 0, height: -10 })).toBeNull()
  })

  it('overlayLiveNodes 在缩放单个节点时保持其他节点引用完全不变', () => {
    const n1 = makeFlowNode('n1', 10, 20)
    const n2 = makeFlowNode('n2', 300, 40)
    const stable = [n1, n2]

    // 无拖动/缩放草稿时直接返回原数组引用
    expect(overlayLiveNodes(stable, {}, {})).toBe(stable)

    // 仅缩放 n1：n1 获得实时位置、尺寸与 measured，n2 保持严格同引用（===）
    const overlaid = overlayLiveNodes(
      stable,
      {},
      { n1: { x: -20, y: 15, width: 410, height: 320 } },
    )
    expect(overlaid).not.toBe(stable)
    expect(overlaid[1]).toBe(n2)
    expect(overlaid[0]).not.toBe(n1)
    expect(overlaid[0].position).toEqual({ x: -20, y: 15 })
    expect(overlaid[0].width).toBe(410)
    expect(overlaid[0].height).toBe(320)
    expect(overlaid[0].measured).toEqual({ width: 410, height: 320 })
    expect(overlaid[0].resizing).toBe(true)
  })
})

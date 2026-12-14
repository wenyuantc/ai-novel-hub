import { describe, expect, it } from 'vitest'
import {
  MAX_SEGMENT_PROMPTS,
  appendPointPrompt,
  clampUnit,
  clearSegmentPrompts,
  extractBinaryMaskAlpha,
  hasAnySelectedPixel,
  hasMaskEditHistory,
  normalizeDragBox,
  pointerToNormalized,
  resolveActiveSegmentCapability,
  shouldProbeSegmentCapabilities,
  summarizeSegmentPrompts,
  undoSegmentPrompt,
  upsertBoxPrompt,
} from './imageSegment'
import type { CanvasImageSegmentCapabilities, CanvasSegmentPrompt } from './types'

describe('画布图像工坊 SAM 智能选区纯函数', () => {
  it('归一化坐标安全收敛到 [0, 1] 并处理无效矩形', () => {
    expect(clampUnit(-0.25)).toBe(0)
    expect(clampUnit(1.5)).toBe(1)
    expect(clampUnit(Number.NaN)).toBe(0)
    expect(clampUnit(0.1234567)).toBe(0.123457)

    expect(pointerToNormalized(150, 75, { left: 100, top: 50, width: 200, height: 100 })).toEqual({
      x: 0.25,
      y: 0.25,
    })
    expect(pointerToNormalized(50, 200, { left: 100, top: 50, width: 200, height: 100 })).toEqual({
      x: 0,
      y: 1,
    })
    expect(pointerToNormalized(10, 10, { left: 0, top: 0, width: 0, height: 100 })).toBeNull()
  })

  it('拖拽框选忽略微抖并自动规整反向拖拽坐标', () => {
    expect(normalizeDragBox({ x: 0.2, y: 0.2 }, { x: 0.205, y: 0.5 })).toBeNull()
    expect(normalizeDragBox({ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.205 })).toBeNull()
    expect(normalizeDragBox({ x: 0.8, y: 0.7 }, { x: 0.2, y: 0.1 })).toEqual({
      type: 'box',
      x: 0.2,
      y: 0.1,
      w: 0.6,
      h: 0.6,
    })
  })

  it('提示队列支持正负点累加、32 条上限、重新框选替换旧框且保留点击点、撤销与清空', () => {
    let list: CanvasSegmentPrompt[] = []
    let res = appendPointPrompt(list, { x: 0.5, y: 0.4 }, 1)
    expect(res.limitReached).toBe(false)
    list = res.prompts

    res = appendPointPrompt(list, { x: 0.1, y: 0.9 }, 0)
    list = res.prompts
    expect(summarizeSegmentPrompts(list)).toEqual({
      positivePoints: 1,
      negativePoints: 1,
      boxes: 0,
      text: '已标 1 正 · 1 负',
    })

    const box1 = { type: 'box' as const, x: 0.1, y: 0.1, w: 0.4, h: 0.4 }
    const box2 = { type: 'box' as const, x: 0.2, y: 0.2, w: 0.5, h: 0.5 }
    list = upsertBoxPrompt(list, box1).prompts
    expect(summarizeSegmentPrompts(list).text).toBe('已标 1 正 · 1 负 · 1 框')
    list = upsertBoxPrompt(list, box2).prompts
    expect(list.filter((p) => p.type === 'box')).toEqual([box2])
    expect(list.filter((p) => p.type === 'point')).toHaveLength(2)

    list = undoSegmentPrompt(list)
    expect(list).toHaveLength(2)
    expect(clearSegmentPrompts()).toEqual([])
    expect(summarizeSegmentPrompts([]).text).toBe('尚未标记提示')

    let full: CanvasSegmentPrompt[] = []
    for (let i = 0; i < MAX_SEGMENT_PROMPTS; i += 1) {
      full = appendPointPrompt(full, { x: 0.5, y: 0.5 }, 1).prompts
    }
    expect(full).toHaveLength(MAX_SEGMENT_PROMPTS)
    expect(appendPointPrompt(full, { x: 0.3, y: 0.3 }, 0).limitReached).toBe(true)
    expect(upsertBoxPrompt(full, box1).limitReached).toBe(true)
  })

  it('能力探测门控跳过空配置与纯 Stability，放行通用协议或作者授权回退', () => {
    expect(shouldProbeSegmentCapabilities([], false)).toBe(false)
    expect(shouldProbeSegmentCapabilities([], true)).toBe(true)
    expect(shouldProbeSegmentCapabilities([{ model_type: 'image_tool', provider: 'stability' }], true)).toBe(false)
    expect(
      shouldProbeSegmentCapabilities(
        [
          { model_type: 'image_tool', provider: 'stability' },
          { model_type: 'image_tool', provider: 'self_hosted_image' },
        ],
        false,
      ),
    ).toBe(true)
    expect(shouldProbeSegmentCapabilities([{ model_type: 'image_tool', provider: 'openai_compat' }], false)).toBe(true)
  })

  it('解析当前激活智能选区模型与作者脱敏回退能力', () => {
    expect(resolveActiveSegmentCapability(null, null).available).toBe(false)
    expect(
      resolveActiveSegmentCapability(
        { available: false, default_config_id: null, using_owner_default: false, prompts: [], models: [] },
        null,
      ).available,
    ).toBe(false)

    const ownerCaps: CanvasImageSegmentCapabilities = {
      available: true,
      default_config_id: null,
      using_owner_default: true,
      prompts: ['point'],
      models: [],
    }
    expect(resolveActiveSegmentCapability(ownerCaps, 99)).toEqual({
      available: true,
      configId: null,
      expectedInstanceKey: null,
      prompts: ['point'],
      usingOwnerDefault: true,
    })

    const multiCaps: CanvasImageSegmentCapabilities = {
      available: true,
      default_config_id: 20,
      using_owner_default: false,
      prompts: ['point', 'box'],
      models: [
        {
          id: 20,
          name: 'SAM-主',
          provider: 'self_hosted_image',
          model: 'sam2',
          instance_key: 'inst-20',
          prompts: ['point', 'box'],
          is_default: true,
        },
        {
          id: 21,
          name: 'SAM-点选',
          provider: 'openai_compat',
          model: 'sam-point',
          instance_key: 'inst-21',
          prompts: ['point'],
          is_default: false,
        },
      ],
    }
    expect(resolveActiveSegmentCapability(multiCaps, null)).toEqual({
      available: true,
      configId: 20,
      expectedInstanceKey: 'inst-20',
      prompts: ['point', 'box'],
      usingOwnerDefault: false,
    })
    expect(resolveActiveSegmentCapability(multiCaps, 21)).toEqual({
      available: true,
      configId: 21,
      expectedInstanceKey: 'inst-21',
      prompts: ['point'],
      usingOwnerDefault: false,
    })
  })

  it('严格提取单通道二值选区掩码并判断选区非空与编辑历史', () => {
    const rgba = new Uint8ClampedArray([
      0, 0, 0, 255, // 未选中（黑色不透明）
      255, 255, 255, 255, // 选中（白色不透明）
      200, 200, 200, 128, // 阈值边界选中
      255, 255, 255, 100, // 透明不选中
    ])
    expect(Array.from(extractBinaryMaskAlpha(rgba))).toEqual([0, 255, 255, 0])

    expect(hasAnySelectedPixel(new Uint8ClampedArray([255, 0, 0, 0, 255, 0, 0, 127]))).toBe(false)
    expect(hasAnySelectedPixel(new Uint8ClampedArray([255, 0, 0, 0, 255, 0, 0, 128]))).toBe(true)

    expect(hasMaskEditHistory(0, false)).toBe(false)
    expect(hasMaskEditHistory(1, false)).toBe(true)
    expect(hasMaskEditHistory(0, true)).toBe(true)
  })
})

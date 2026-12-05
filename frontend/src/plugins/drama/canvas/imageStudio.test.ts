import { describe, expect, it } from 'vitest'
import type { AIConfig } from '../../../api/types'
import {
  AUTHOR_DEFAULT_TOOL_CAPABILITY,
  centerPan,
  checkerboardStyle,
  clampFeatherPx,
  clampPan,
  compareDisplaySize,
  computeUpscaleTarget,
  extractImageResult,
  featherPreviewBlurPx,
  fidelityForRequest,
  findTaskImageResult,
  formatScale,
  historyEditInfo,
  imageToolCapabilities,
  INITIAL_STUDIO_PHASE,
  rezoomPan,
  splitClipPath,
  splitFromPointer,
  stepSplit,
  studioEngineFields,
  studioReducer,
  studioRequestPrompt,
  toolPromptAllowed,
  toolPromptNote,
  upscaleWarnings,
  type ImageEditCompletion,
  type StudioPhase,
} from './imageStudio'
import type { CanvasResult } from './types'

function toolConfig(provider: AIConfig['provider'], model: string, modelType: AIConfig['model_type'] = 'image_tool') {
  return { provider, model, model_type: modelType }
}

function result(overrides: Partial<CanvasResult>): CanvasResult {
  return {
    id: 1,
    node_id: 'n1',
    kind: 'image',
    text: '',
    media_object_id: 'after-obj',
    poster_object_id: null,
    duration_ms: null,
    job_id: null,
    task_id: 7,
    status: 'ready',
    params: {},
    error_message: '',
    source: 'edited',
    created_at: '2026-12-05T00:00:00Z',
    updated_at: '2026-12-05T00:00:00Z',
    ...overrides,
  }
}

describe('超分目标尺寸与 4096 长边上限', () => {
  it('720p 2× 得到 2560×1440，4× 收敛到长边 4096 并给出实际倍率', () => {
    expect(computeUpscaleTarget({ width: 1280, height: 720 }, 2)).toEqual({
      width: 2560, height: 1440, effectiveScale: 2, capped: false,
    })
    const capped = computeUpscaleTarget({ width: 1280, height: 720 }, 4)
    expect(capped).toEqual({ width: 4096, height: 2304, effectiveScale: 3.2, capped: true })
    expect(formatScale(capped!.effectiveScale)).toBe('3.2×')
    expect(formatScale(2)).toBe('2×')
  })

  it('竖图按长边收敛，恰好等于上限不算收敛；非法尺寸返回 null', () => {
    expect(computeUpscaleTarget({ width: 1024, height: 2048 }, 2)).toEqual({
      width: 2048, height: 4096, effectiveScale: 2, capped: false,
    })
    const tall = computeUpscaleTarget({ width: 1080, height: 1920 }, 4)
    expect(tall?.height).toBe(4096)
    expect(tall?.width).toBe(2304)
    expect(tall?.capped).toBe(true)
    expect(computeUpscaleTarget({ width: 0, height: 720 }, 2)).toBeNull()
  })
})

describe('图像后处理静态能力矩阵', () => {
  it('通用协议（OpenAI 兼容 / 自托管）默认支持抠图、2/4 倍与保真度', () => {
    for (const provider of ['openai_compat', 'self_hosted_image'] as const) {
      const cap = imageToolCapabilities(toolConfig(provider, 'anything'))
      expect(cap).toMatchObject({ vendor: 'generic', removeBg: true, upscale: true, scales: [2, 4], supportsFidelity: true })
    }
  })

  it('Stability：fast 无保真度，conservative / creative 支持保真度，未知模型名禁用超分但可抠图', () => {
    const fast = imageToolCapabilities(toolConfig('stability', ' Fast '))
    expect(fast).toMatchObject({ vendor: 'stability', removeBg: true, upscale: true, supportsFidelity: false, upscaleModel: 'fast' })
    expect(fast.fidelityNote).toContain('fast')
    for (const model of ['conservative', 'creative']) {
      expect(imageToolCapabilities(toolConfig('stability', model))).toMatchObject({
        supportsFidelity: true, upscale: true, upscaleModel: model,
      })
    }
    const unknown = imageToolCapabilities(toolConfig('stability', 'ultra'))
    expect(unknown).toMatchObject({ removeBg: true, upscale: false })
    expect(unknown.upscaleNote).toContain('fast、conservative 或 creative')
  })

  it('非 image_tool 配置与空配置一律不可用', () => {
    expect(imageToolCapabilities(null)).toMatchObject({ vendor: 'unsupported', removeBg: false, upscale: false })
    expect(imageToolCapabilities(toolConfig('openai_compat', 'gpt-image-1', 'image'))).toMatchObject({ vendor: 'unsupported' })
  })

  it('Stability 原生输出不足目标时提示服务端将拒收', () => {
    const conservative = imageToolCapabilities(toolConfig('stability', 'conservative'))
    const source = { width: 1280, height: 720 }
    expect(upscaleWarnings(conservative, source, computeUpscaleTarget(source, 2))).toEqual([])
    expect(upscaleWarnings(conservative, source, computeUpscaleTarget(source, 4))[0]).toContain('约 4MP')
    const wide = { width: 3000, height: 1000 }
    expect(upscaleWarnings(conservative, wide, computeUpscaleTarget(wide, 2)).some((w) => w.includes('2.5:1'))).toBe(true)
    const fast = imageToolCapabilities(toolConfig('stability', 'fast'))
    expect(upscaleWarnings(fast, source, computeUpscaleTarget(source, 4))).toEqual([])
    const generic = imageToolCapabilities(toolConfig('self_hosted_image', 'x'))
    expect(upscaleWarnings(generic, source, computeUpscaleTarget(source, 4))).toEqual([])
  })
})

describe('专有引擎描述词与服务端拒收规则对齐', () => {
  const generic = imageToolCapabilities(toolConfig('self_hosted_image', 'x'))
  const gateway = imageToolCapabilities(toolConfig('openai_compat', 'x'))
  const fast = imageToolCapabilities(toolConfig('stability', 'fast'))
  const conservative = imageToolCapabilities(toolConfig('stability', 'conservative'))
  const creative = imageToolCapabilities(toolConfig('stability', 'creative'))
  const removeBgOnly = imageToolCapabilities(toolConfig('stability', 'ultra'))

  it('能力矩阵 supportsPrompt：通用协议与 Stability conservative / creative 接收，fast 与未知模型不接收', () => {
    expect([generic, gateway, conservative, creative].map((cap) => cap.supportsPrompt)).toEqual([true, true, true, true])
    expect(fast.supportsPrompt).toBe(false)
    expect(fast.promptNote).toContain('fast')
    expect(removeBgOnly.supportsPrompt).toBe(false)
    expect(imageToolCapabilities(null).supportsPrompt).toBe(false)
    // 作者授权默认模型：前端不知型号，按通用能力放开，由服务端显式校验
    expect(AUTHOR_DEFAULT_TOOL_CAPABILITY).toMatchObject({
      vendor: 'author', removeBg: true, upscale: true, scales: [2, 4], supportsFidelity: true, supportsPrompt: true,
    })
  })

  it('专有抠图一律不发送描述词（服务端返回「专有抠图不使用描述词」）', () => {
    for (const cap of [generic, gateway, fast, conservative, AUTHOR_DEFAULT_TOOL_CAPABILITY]) {
      expect(toolPromptAllowed('remove_bg', 'tool', cap)).toBe(false)
      expect(studioRequestPrompt(' 保留剑客 ', 'remove_bg', 'tool', cap)).toBe('')
    }
    expect(toolPromptNote('remove_bg', generic)).toContain('不使用描述词')
  })

  it('专有超分：Stability fast 不发送描述词（服务端返回「所选超分模型不支持补充描述」），其余照常 trim 发送', () => {
    expect(toolPromptAllowed('upscale', 'tool', fast)).toBe(false)
    expect(studioRequestPrompt(' 清晰发丝 ', 'upscale', 'tool', fast)).toBe('')
    expect(toolPromptNote('upscale', fast)).toContain('不接收补充描述')
    expect(toolPromptNote('upscale', removeBgOnly)).toContain('不接收补充描述')
    for (const cap of [generic, gateway, conservative, creative, AUTHOR_DEFAULT_TOOL_CAPABILITY]) {
      expect(toolPromptAllowed('upscale', 'tool', cap)).toBe(true)
      expect(studioRequestPrompt(' 清晰发丝 ', 'upscale', 'tool', cap)).toBe('清晰发丝')
    }
  })

  it('生成模型引擎与其他模式行为不变：描述词照常 trim 发送', () => {
    for (const mode of ['upscale', 'remove_bg', 'inpaint', 'outpaint', 'lighting', 'camera_angle'] as const) {
      expect(toolPromptAllowed(mode, 'model', fast)).toBe(true)
      expect(studioRequestPrompt(' 银白长剑 ', mode, 'model', fast)).toBe('银白长剑')
    }
    // engine=tool 对不支持专有引擎的模式不生效（服务端另有 422 校验），描述词不被吞掉
    expect(studioRequestPrompt(' 银白长剑 ', 'inpaint', 'tool', fast)).toBe('银白长剑')
  })
})

describe('请求字段组装', () => {
  it('保真度未启用或不支持时为 null，启用时换算到 0–1', () => {
    expect(fidelityForRequest(false, 80, true)).toBeNull()
    expect(fidelityForRequest(true, 80, false)).toBeNull()
    expect(fidelityForRequest(true, 80, true)).toBe(0.8)
    expect(fidelityForRequest(true, 140, true)).toBe(1)
    expect(fidelityForRequest(true, -5, true)).toBe(0)
  })

  it('只为适用模式附加 engine / scale / fidelity / feather_px', () => {
    expect(studioEngineFields({ mode: 'upscale', engine: 'tool', scale: 4, fidelity: 0.6, featherPx: 20 })).toEqual({
      engine: 'tool', scale: 4, fidelity: 0.6,
    })
    expect(studioEngineFields({ mode: 'upscale', engine: 'model', scale: 2, fidelity: null, featherPx: 0 })).toEqual({ scale: 2 })
    expect(studioEngineFields({ mode: 'remove_bg', engine: 'tool', scale: 4, fidelity: 0.5, featherPx: 10 })).toEqual({ engine: 'tool' })
    expect(studioEngineFields({ mode: 'remove_bg', engine: 'model', scale: 2, fidelity: null, featherPx: 0 })).toEqual({})
    expect(studioEngineFields({ mode: 'inpaint', engine: 'tool', scale: 4, fidelity: 0.5, featherPx: 24 })).toEqual({ feather_px: 24 })
    expect(studioEngineFields({ mode: 'inpaint', engine: 'model', scale: 2, fidelity: null, featherPx: 0 })).toEqual({})
    expect(studioEngineFields({ mode: 'outpaint', engine: 'tool', scale: 4, fidelity: 0.5, featherPx: 24 })).toEqual({})
    expect(studioEngineFields({ mode: 'lighting', engine: 'tool', scale: 4, fidelity: 0.5, featherPx: 24 })).toEqual({})
    expect(clampFeatherPx(99)).toBe(64)
    expect(clampFeatherPx(Number.NaN)).toBe(0)
  })
})

describe('任务结果读取', () => {
  it('解析图片终态载荷，拒绝非图片或缺媒体的载荷', () => {
    expect(extractImageResult({ result_id: 9, node_id: 'n2', kind: 'image', media_object_id: 'obj' })).toEqual({
      resultId: 9, nodeId: 'n2', mediaObjectId: 'obj',
    })
    expect(extractImageResult({ kind: 'video', media_object_id: 'obj' })).toBeNull()
    expect(extractImageResult({ kind: 'image', media_object_id: '' })).toBeNull()
    expect(extractImageResult(null)).toBeNull()
  })

  it('已终态时按任务 ID 在节点历史中找回本次就绪图片', () => {
    const list = [
      result({ id: 1, task_id: 6 }),
      result({ id: 2, task_id: 7, status: 'failed', media_object_id: null }),
      result({ id: 3, task_id: 7, media_object_id: 'mine' }),
    ]
    expect(findTaskImageResult(list, 7)?.id).toBe(3)
    expect(findTaskImageResult(list, 8)).toBeNull()
  })
})

describe('工坊状态机', () => {
  const done = (overrides: Partial<ImageEditCompletion> = {}): ImageEditCompletion => ({
    status: 'done', nodeId: 'n1', resultId: 5, mediaObjectId: 'res', detail: '', ...overrides,
  })

  function submit(state: StudioPhase = INITIAL_STUDIO_PHASE): StudioPhase {
    return studioReducer(state, { type: 'submitted', nodeId: 'n1', taskId: 7, mode: 'upscale', engine: 'tool' })
  }

  it('editing → running → compare，调整参数后回到 editing 保留轮次', () => {
    const running = submit()
    expect(running).toMatchObject({ phase: 'running', attempt: 1, taskId: 7, engine: 'tool' })
    const compare = studioReducer(running, { type: 'completed', attempt: 1, outcome: done({ nodeId: 'n9' }) })
    expect(compare).toMatchObject({ phase: 'compare', resultObjectId: 'res', nodeId: 'n9', mode: 'upscale' })
    const editing = studioReducer(compare, { type: 'edit' })
    expect(editing).toEqual({ phase: 'editing', attempt: 1 })
    expect(submit(editing)).toMatchObject({ phase: 'running', attempt: 2 })
  })

  it('失败、取消、断开跟踪分别进入 failed 并可返回编辑', () => {
    const running = submit()
    const failed = studioReducer(running, { type: 'completed', attempt: 1, outcome: done({ status: 'failed', detail: '抠图服务未返回透明通道' }) })
    expect(failed).toMatchObject({ phase: 'failed', tone: 'error', message: '抠图服务未返回透明通道' })
    expect(studioReducer(running, { type: 'completed', attempt: 1, outcome: done({ status: 'cancelled' }) })).toMatchObject({ tone: 'info' })
    const detached = studioReducer(running, { type: 'completed', attempt: 1, outcome: done({ status: 'detached' }) })
    expect(detached).toMatchObject({ phase: 'failed', tone: 'info' })
    if (detached.phase === 'failed') expect(detached.message).toContain('后台')
    expect(studioReducer(running, { type: 'completed', attempt: 1, outcome: done({ mediaObjectId: null }) })).toMatchObject({
      phase: 'failed', tone: 'warning',
    })
    expect(studioReducer(failed, { type: 'edit' })).toEqual({ phase: 'editing', attempt: 1 })
  })

  it('忽略迟到或过期轮次的完成事件，运行中不能直接回到编辑或重复提交', () => {
    const running = submit()
    expect(studioReducer(running, { type: 'completed', attempt: 0, outcome: done() })).toBe(running)
    expect(studioReducer(INITIAL_STUDIO_PHASE, { type: 'completed', attempt: 0, outcome: done() })).toBe(INITIAL_STUDIO_PHASE)
    expect(studioReducer(running, { type: 'edit' })).toBe(running)
    expect(submit(running)).toBe(running)
    const compare = studioReducer(running, { type: 'completed', attempt: 1, outcome: done() })
    expect(studioReducer(compare, { type: 'completed', attempt: 1, outcome: done({ status: 'failed' }) })).toBe(compare)
  })
})

describe('分屏对比几何', () => {
  const viewport = { width: 800, height: 450 }

  it('适应不放大、100%/200% 以结果图像素为基准', () => {
    expect(compareDisplaySize({ width: 2560, height: 1440 }, viewport, 'fit')).toEqual({ width: 800, height: 450, scale: 0.3125 })
    expect(compareDisplaySize({ width: 400, height: 300 }, viewport, 'fit')).toEqual({ width: 400, height: 300, scale: 1 })
    expect(compareDisplaySize({ width: 2560, height: 1440 }, viewport, 1)).toEqual({ width: 2560, height: 1440, scale: 1 })
    expect(compareDisplaySize({ width: 2560, height: 1440 }, viewport, 2)).toEqual({ width: 5120, height: 2880, scale: 2 })
    expect(compareDisplaySize({ width: 0, height: 0 }, viewport, 'fit').width).toBe(0)
  })

  it('平移：小图居中，大图限制在不露空白的范围', () => {
    expect(clampPan({ x: 100, y: -50 }, { width: 400, height: 300 }, viewport)).toEqual({ x: 200, y: 75 })
    const big = { width: 2560, height: 1440 }
    expect(clampPan({ x: 100, y: 100 }, big, viewport)).toEqual({ x: 0, y: 0 })
    expect(clampPan({ x: -5000, y: -5000 }, big, viewport)).toEqual({ x: -1760, y: -990 })
    expect(centerPan(big, viewport)).toEqual({ x: -880, y: -495 })
  })

  it('切换缩放保持视口中心对应的图片位置', () => {
    const fit = compareDisplaySize({ width: 2560, height: 1440 }, viewport, 'fit')
    const fitPan = clampPan({ x: 0, y: 0 }, fit, viewport)
    const full = compareDisplaySize({ width: 2560, height: 1440 }, viewport, 1)
    expect(rezoomPan(fitPan, fit.scale, full, viewport)).toEqual(centerPan(full, viewport))
    const double = compareDisplaySize({ width: 2560, height: 1440 }, viewport, 2)
    const fromCenter = rezoomPan(centerPan(full, viewport), 1, double, viewport)
    expect(fromCenter).toEqual(centerPan(double, viewport))
  })

  it('分割线：指针换算、键盘步进与裁切路径', () => {
    expect(splitFromPointer(300, 100, 400)).toBe(0.5)
    expect(splitFromPointer(-20, 100, 400)).toBe(0)
    expect(splitFromPointer(900, 100, 400)).toBe(1)
    expect(splitFromPointer(300, 100, 0)).toBe(0.5)
    expect(stepSplit(0.5, 'ArrowLeft')).toBe(0.48)
    expect(stepSplit(0.5, 'ArrowRight', true)).toBe(0.6)
    expect(stepSplit(0.99, 'ArrowRight')).toBe(1)
    expect(stepSplit(0.3, 'Home')).toBe(0)
    expect(stepSplit(0.3, 'End')).toBe(1)
    expect(stepSplit(0.3, 'Enter')).toBeNull()
    expect(splitClipPath(0.25)).toBe('inset(0 75% 0 0)')
    expect(splitClipPath(2)).toBe('inset(0 0% 0 0)')
  })

  it('棋盘格只使用传入的调色板颜色', () => {
    const style = checkerboardStyle({ checkerLight: 'var(--a)', checkerDark: 'var(--b)' }, 8)
    expect(style.backgroundColor).toBe('var(--a)')
    expect(style.backgroundImage).toBe('conic-gradient(var(--b) 25%, var(--a) 0 50%, var(--b) 0 75%, var(--a) 0)')
    expect(style.backgroundSize).toBe('16px 16px')
  })
})

describe('羽化预览与历史对比入口', () => {
  it('羽化半径按显示比例换算为 CSS 模糊半径', () => {
    expect(featherPreviewBlurPx(24, 1920, 720)).toBe(9)
    expect(featherPreviewBlurPx(0, 1920, 720)).toBe(0)
    expect(featherPreviewBlurPx(24, 0, 720)).toBe(0)
    expect(featherPreviewBlurPx(200, 640, 640)).toBe(64)
  })

  it('精修结果给出模式 / 专有引擎 / 倍率 / 未羽化标签，记录源图时可对比', () => {
    const upscale = historyEditInfo(result({
      params: { edit_mode: 'upscale', from_object_id: 'before-obj', engine: 'tool', scale: 4, effective_scale: 3.2, input_downscaled: true },
    }))
    expect(upscale).toMatchObject({
      mode: 'upscale', modeLabel: '超分', toolEngine: true, scaleLabel: '3.2×', inputDownscaled: true,
      canCompare: true, beforeObjectId: 'before-obj', afterObjectId: 'after-obj', transparent: false,
    })
    expect(historyEditInfo(result({ params: { edit_mode: 'upscale', from_object_id: 'b', scale: 2 } }))?.scaleLabel).toBe('2×')
    const removeBg = historyEditInfo(result({ params: { edit_mode: 'remove_bg', from_object_id: 'b' } }))
    expect(removeBg).toMatchObject({ transparent: true, toolEngine: false, scaleLabel: null })
    const inpaint = historyEditInfo(result({ params: { edit_mode: 'inpaint', from_object_id: 'b', feather_px: 24, feather_applied: false } }))
    expect(inpaint?.featherSkipped).toBe(true)
  })

  it('非精修、未就绪或缺源图的结果不提供对比', () => {
    expect(historyEditInfo(result({ params: {} }))).toBeNull()
    expect(historyEditInfo(result({ params: { edit_mode: 'unknown', from_object_id: 'b' } }))).toBeNull()
    expect(historyEditInfo(result({ params: { edit_mode: 'upscale' } }))?.canCompare).toBe(false)
    expect(historyEditInfo(result({ status: 'failed', params: { edit_mode: 'upscale', from_object_id: 'b' } }))?.canCompare).toBe(false)
    expect(historyEditInfo(result({ media_object_id: null, params: { edit_mode: 'upscale', from_object_id: 'b' } }))?.canCompare).toBe(false)
  })
})

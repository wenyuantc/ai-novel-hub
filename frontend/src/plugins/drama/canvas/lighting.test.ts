import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AIConfig, Task, User } from '../../../api/types'
import { useAuthStore } from '../../../stores/auth'
import { chartPalette, kelvinToColor } from '../../../theme/palette'
import { canvasApi } from './api'
import { CanvasSyncController } from './controller'
import { CanvasUndoRedoHistory, buildInverseOps } from './history'
import { buildPasteClipboardOps, buildSubgraphClipboard, buildWorkflowInsertOps, extractWorkflowGraph } from './layout'
import {
  LIGHTING_PRESETS,
  checkImageModelCapability,
  createDefaultLightingSettings,
  describeLightingRig,
  hasActiveLight,
  polarToStageCoords,
  resolveImageRequestModel,
  resolveSelectedImageModel,
  stageCoordsToPolar,
} from './lighting'
import {
  applyOpsLocally,
  canonicalSerialize,
  cloneCanvas,
  cloneNodeSettings,
  coalesceOps,
  resolveCurrentSheetMeta,
} from './model'
import type { CanvasDetail, CanvasNode, CanvasOp } from './types'
import { BUILTIN_WORKFLOW_PRESETS } from './workflowPresets'

function makeImageNode(id: string, overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id,
    canvas_id: 1,
    group_id: null,
    type: 'image',
    x: 0,
    y: 0,
    width: 280,
    height: null,
    ref_type: null,
    ref_id: null,
    text: '角色定妆',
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

function makeCanvas(nodes: CanvasNode[], revision = 1): CanvasDetail {
  return {
    id: 1,
    series_id: 1,
    project_id: 1,
    name: '专业摄影测试画布',
    viewport: { x: 0, y: 0, zoom: 1 },
    revision,
    groups: [],
    nodes,
    edges: [],
    created_at: '2026-12-02T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
  }
}

describe('电影布光预设、极坐标换算、色温令牌与模型能力矩阵', () => {
  it('内置 5 套经典布光预设均有有效启用光源并产出可读中文摘要', () => {
    expect(LIGHTING_PRESETS).toHaveLength(5)
    for (const preset of LIGHTING_PRESETS) {
      expect(hasActiveLight(preset.config)).toBe(true)
      const summary = describeLightingRig(preset.config)
      expect(summary).toContain(preset.label)
      expect(summary).toContain(`光比 ${preset.config.contrast_ratio}`)
    }
    const lowKey = createDefaultLightingSettings('low_key')
    expect(lowKey.fill.enabled).toBe(false)
    expect(lowKey.contrast_ratio).toBe('16:1')
  })

  it('2D 极坐标与方位/俯仰角双向换算闭环稳定', () => {
    const cases = [
      { azimuth: 0, elevation: 30 },
      { azimuth: 45, elevation: 45 },
      { azimuth: -90, elevation: 0 },
      { azimuth: -135, elevation: 60 },
      { azimuth: 180, elevation: -20 },
    ]
    for (const item of cases) {
      const pt = polarToStageCoords(item.azimuth, item.elevation, 120, 120, 24, 96)
      const back = stageCoordsToPolar(pt.x, pt.y, 120, 120, 24, 96)
      expect(Math.abs(back.elevation - item.elevation)).toBeLessThanOrEqual(1)
      const azDiff = Math.abs((((back.azimuth - item.azimuth) + 540) % 360) - 180)
      expect(azDiff).toBeLessThanOrEqual(2)
    }
  })

  it('palette.ts 提供明暗双套 canvasLighting 与色温映射', () => {
    const light = chartPalette('light')
    const dark = chartPalette('dark')
    expect(light.canvasLighting.stageBg).not.toBe(dark.canvasLighting.stageBg)
    expect(kelvinToColor(2700, 'light')).toMatch(/^rgb\(/)
    expect(kelvinToColor(8000, 'dark')).toMatch(/^rgb\(/)
    expect(kelvinToColor(2700, 'dark')).not.toBe(kelvinToColor(8000, 'dark'))
  })

  it('前端模型×参考图×画幅能力判定与后端一致', () => {
    expect(
      checkImageModelCapability(
        { provider: 'openai_compat', model: 'gpt-image-1' },
        { hasReferences: true, aspectRatio: '16:9' },
      ),
    ).toMatchObject({ ok: false, suggestSquare: true })
    expect(
      checkImageModelCapability(
        { provider: 'openai_compat', model: 'gpt-image-1' },
        { hasReferences: true, aspectRatio: '1:1' },
      ),
    ).toEqual({ ok: true })
    expect(
      checkImageModelCapability(
        { provider: 'openai_compat', model: 'dall-e-3' },
        { hasReferences: true, aspectRatio: '1:1' },
      ),
    ).toMatchObject({ ok: false })
    expect(
      checkImageModelCapability(
        { provider: 'gemini', model: 'imagen-3.0-generate-002' },
        { hasReferences: true, aspectRatio: '16:9' },
      ),
    ).toMatchObject({ ok: false })
    expect(
      checkImageModelCapability(
        { provider: 'gemini', model: 'gemini-2.5-flash-image' },
        { hasReferences: true, aspectRatio: '16:9' },
      ),
    ).toEqual({ ok: true })
  })
})

describe('全链路深拷贝隔离、结果驱动设定表识别与三方快照合并', () => {
  it('cloneNodeSettings / history / clipboard / workflow 全部深拷贝隔离 nested lighting', () => {
    const rig = createDefaultLightingSettings('rembrandt')
    const node = makeImageNode('n1', {
      settings: { aspect_ratio: '16:9', ai_config_id: 99, grid_cols: 3, grid_rows: 1, sheet_mode: 'turnaround_3view', lighting: rig },
    })
    const c0 = makeCanvas([node])

    // 1. cloneCanvas 与 cloneNodeSettings 深隔离
    const cloned = cloneCanvas(c0)
    cloned.nodes[0].settings.lighting!.key.kelvin = 7777
    expect(c0.nodes[0].settings.lighting!.key.kelvin).toBe(4200)

    // 2. history buildInverseOps + record 深隔离
    const hist = new CanvasUndoRedoHistory()
    const nextRig = createDefaultLightingSettings('cyber_neon')
    const op: CanvasOp = { op: 'update_node', id: 'n1', settings: { ...cloneNodeSettings(node.settings), lighting: nextRig } }
    hist.record(c0, [op], { label: '调整布光' })
    nextRig.key.kelvin = 2700 // 外部二次修改传入对象，不得污染撤销/重做栈
    const entry = hist.popUndo()!
    expect((entry.redoOps[0] as Extract<CanvasOp, { op: 'update_node' }>).settings?.lighting?.key.kelvin).toBe(3200)
    const inv = buildInverseOps(c0, [op])
    ;(inv[0] as Extract<CanvasOp, { op: 'update_node' }>).settings!.lighting!.key.azimuth = -120
    expect(c0.nodes[0].settings.lighting!.key.azimuth).toBe(45)

    // 3. coalesceOps 隔离
    const merged = coalesceOps([], op)
    expect((merged[0] as Extract<CanvasOp, { op: 'update_node' }>).settings?.lighting?.key.kelvin).toBe(2700)
    ;(merged[0] as Extract<CanvasOp, { op: 'update_node' }>).settings!.lighting!.key.kelvin = 6000
    expect(nextRig.key.kelvin).toBe(2700)

    // 4. 剪贴板捕获与粘贴深隔离
    const clip = buildSubgraphClipboard([node], [], [], new Set(['n1']))!
    clip.nodes[0].settings.lighting!.rim.intensity = 10
    expect(node.settings.lighting!.rim.intensity).toBe(35)
    const pasted = buildPasteClipboardOps(clip, { x: 100, y: 100 }, 1, 0)
    const addOp = pasted.ops[0] as Extract<CanvasOp, { op: 'add_node' }>
    addOp.settings!.lighting!.rim.intensity = 88
    expect(clip.nodes[0].settings.lighting!.rim.intensity).toBe(10)

    // 5. 工作流模板抽取剥离 ai_config_id 但深保留 lighting / grid_rows=1 / sheet_mode
    const extracted = extractWorkflowGraph([node], [], [], new Set(['n1']))!
    expect(extracted.graph.nodes[0].settings.ai_config_id).toBeUndefined()
    expect(extracted.graph.nodes[0].settings.grid_rows).toBe(1)
    expect(extracted.graph.nodes[0].settings.sheet_mode).toBe('turnaround_3view')
    expect(extracted.graph.nodes[0].settings.lighting?.preset).toBe('rembrandt')
    const inserted = buildWorkflowInsertOps(extracted.graph, { x: 0, y: 0 }, 1, 0)
    const insAdd = inserted.ops[0] as Extract<CanvasOp, { op: 'add_node' }>
    insAdd.settings!.lighting!.key.intensity = 11
    expect(extracted.graph.nodes[0].settings.lighting?.key.intensity).toBe(90)

    // 6. canonicalSerialize 对嵌套键序不敏感
    const a = { lighting: { key: { kelvin: 3200, azimuth: 45 }, preset: 'custom' } }
    const b = { lighting: { preset: 'custom', key: { azimuth: 45, kelvin: 3200 } } }
    expect(canonicalSerialize(a)).toBe(canonicalSerialize(b))

    // 7. 内置工作流包含「角色定妆与电影布光流」
    expect(BUILTIN_WORKFLOW_PRESETS.some((p) => p.id === 'preset-character-lighting')).toBe(true)
  })

  it('resolveCurrentSheetMeta 仅认当前激活结果的 params，切回普通历史图后自动返回 null', () => {
    const baseNode = makeImageNode('sheet-1', {
      settings: { grid_cols: 3, grid_rows: 1, sheet_mode: 'turnaround_3view' },
      current_result_id: 101,
      current_result: {
        id: 101,
        node_id: 'sheet-1',
        kind: 'image',
        text: '',
        media_object_id: 'obj-sheet',
        poster_object_id: null,
        duration_ms: null,
        job_id: null,
        task_id: 10,
        status: 'ready',
        params: {
          sheet_type: 'turnaround_3view',
          cols: 3,
          rows: 1,
          panel_labels: ['正面视图', '侧面视图', '背面视图'],
        },
        error_message: '',
        source: 'edited',
        created_at: '2026-12-02T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      },
    })
    expect(resolveCurrentSheetMeta(baseNode)).toEqual({
      sheetType: 'turnaround_3view',
      cols: 3,
      rows: 1,
      panelLabels: ['正面视图', '侧面视图', '背面视图'],
      resultId: 101,
    })

    // 切换到普通单图历史版本（即使 node.settings 仍残留 sheet_mode），不得误判为可切分设定表
    const switchedToNormal: CanvasNode = {
      ...baseNode,
      current_result_id: 99,
      current_result: {
        ...baseNode.current_result!,
        id: 99,
        source: 'generated',
        params: { prompt: '普通单图' },
      },
    }
    expect(resolveCurrentSheetMeta(switchedToNormal)).toBeNull()
  })

  it('controller.reconcileServerCanvas 在外带请求期间同节点修改 settings 时进入三方冲突，绝不静默覆盖', () => {
    const base = makeCanvas([makeImageNode('n1', { settings: { aspect_ratio: '16:9' } })], 1)
    const ctrl = new CanvasSyncController({
      initial: base,
      debounceMs: 5000,
      submitOps: async () => base,
    })

    // 模拟在 Relight 请求发出后、返回前，用户修改了同一节点的 settings（例如改为 1:1）
    const baseBeforeRequest = cloneCanvas(ctrl.getSnapshot().serverCanvas)
    ctrl.enqueue({ op: 'update_node', id: 'n1', settings: { aspect_ratio: '1:1' } })

    // 服务端 Relight 返回新画布（revision=2，写入了 lighting）
    const serverFresh: CanvasDetail = {
      ...applyOpsLocally(baseBeforeRequest, [
        {
          op: 'update_node',
          id: 'n1',
          settings: { aspect_ratio: '16:9', lighting: createDefaultLightingSettings('rembrandt') },
        },
      ]),
      revision: 2,
    }
    ctrl.reconcileServerCanvas(serverFresh, baseBeforeRequest)
    const snap = ctrl.getSnapshot()
    expect(snap.saveStatus).toBe('conflict')
    expect(snap.conflict).not.toBeNull()
    expect(snap.conflict!.replay.conflicts).toHaveLength(1)
    ctrl.dispose()
  })
})

describe('角色设定表与 3×1 切图 API 契约', () => {
  const actor: User = {
    id: 31,
    username: '导演',
    created_at: '2026-12-01T00:00:00Z',
    is_admin: false,
    is_super_admin: false,
    effective_permissions: [],
    authorization_revision: 1,
    roles: [],
  }
  const originalAuth = useAuthStore.getState()

  beforeEach(() => useAuthStore.setState({ user: actor, status: 'authenticated' }))
  afterEach(() => {
    useAuthStore.setState(originalAuth)
    vi.unstubAllGlobals()
  })

  it('generateCharacterSheet 与 splitGrid(3×1, auto_trim_border=false) 发送完整参数', async () => {
    const fakeTask: Task = {
      id: 88,
      task_key: '11111111-1111-4111-8111-111111111111',
      kind: 'drama.canvas',
      status: 'queued',
      title: '画布角色设定表',
      project_id: 1,
      chapter_id: null,
      plugin_scope: { series_id: 1, canvas_id: 9 },
      progress: 0,
      stage: '排队中',
      error: '',
      retry_of_id: null,
      character_id: null,
      analysis_id: null,
      outline_id: null,
      checkpoint: null,
      step_cursor: 0,
      queue_position: 0,
      created_at: '2026-12-02T00:00:00Z',
      started_at: null,
      finished_at: null,
    }
    const respPayload = {
      node_id: 'new-node',
      sheet_type: 'turnaround_3view',
      cols: 3,
      rows: 1,
      panel_labels: ['正面视图', '侧面视图', '背面视图'],
      task_id: 88,
      task_key: fakeTask.task_key,
      task: fakeTask,
      canvas: makeCanvas([]),
    }
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(respPayload, { status: 202 }))
    vi.stubGlobal('fetch', fetch)

    const out = await canvasApi.generateCharacterSheet(9, 'look-node', {
      sheet_type: 'turnaround_3view',
      aspect_ratio: '16:9',
    })
    expect(out.task.id).toBe(88)
    expect(fetch.mock.calls[0][0]).toBe('/api/v1/plugins/drama/canvases/9/nodes/look-node/character-sheet')
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      sheet_type: 'turnaround_3view',
      aspect_ratio: '16:9',
    })

    fetch.mockResolvedValueOnce(
      Response.json({ group_id: 'g1', image_node_ids: ['a', 'b', 'c'], video_node_ids: [], warnings: [], canvas: makeCanvas([]) }),
    )
    await canvasApi.splitGrid(9, 'sheet-node', {
      cols: 3,
      rows: 1,
      result_id: 101,
      spawn_videos: false,
      auto_trim_border: false,
      trim_margin_ratio: 0,
      panel_labels: ['正面视图', '侧面视图', '背面视图'],
    })
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      cols: 3,
      rows: 1,
      result_id: 101,
      spawn_videos: false,
      auto_trim_border: false,
      trim_margin_ratio: 0,
      panel_labels: ['正面视图', '侧面视图', '背面视图'],
    })
  })

  it('resolveSelectedImageModel 与 resolveImageRequestModel 准确处理显式切换模型、清空回退默认与旧节点兼容', () => {
    const configs: AIConfig[] = [
      {
        id: 10,
        instance_key: 'inst-gemini',
        name: 'Gemini 默认',
        provider: 'gemini',
        model_type: 'image',
        base_url: null,
        model: 'gemini-2.5-flash-image',
        api_key_masked: 'sk-****',
        is_default: true,
        thinking_level: 'off',
        context_window_k: null,
        max_output_k: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 11,
        instance_key: 'inst-gpt',
        name: 'GPT Image',
        provider: 'openai_compat',
        model_type: 'image',
        base_url: 'https://example.test/v1',
        model: 'gpt-image-1',
        api_key_masked: 'sk-****',
        is_default: false,
        thinking_level: 'off',
        context_window_k: null,
        max_output_k: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
    ]

    expect(resolveSelectedImageModel(null, configs)?.id).toBe(10)
    expect(resolveSelectedImageModel(11, configs)?.id).toBe(11)
    expect(resolveSelectedImageModel(999, configs)).toBeNull()

    // 显式切换为另一模型：覆盖节点原有绑定并附带目标实例 key
    expect(resolveImageRequestModel({ ai_config_id: 10 }, 11, configs)).toEqual({
      hasExplicitModel: true,
      ai_config_id: 10,
      expected_config_instance_key: 'inst-gemini',
    })

    // 显式清空为 null：绝不回退节点原有 11，而是清空并校验默认模型实例
    expect(resolveImageRequestModel({ ai_config_id: null }, 11, configs)).toEqual({
      hasExplicitModel: true,
      ai_config_id: null,
      expected_config_instance_key: 'inst-gemini',
    })

    // 省略 ai_config_id：保持向后兼容，继承节点原配置 11
    expect(resolveImageRequestModel({}, 11, configs)).toEqual({
      hasExplicitModel: false,
      ai_config_id: 11,
      expected_config_instance_key: 'inst-gpt',
    })

    // 传入画布顶部图片模型 11：弹窗留空时能力预检与 instance_key 均跟随画布顶部模型，且不把 11 写死进请求 ai_config_id
    expect(resolveSelectedImageModel(null, configs, 11)?.id).toBe(11)
    expect(resolveSelectedImageModel(10, configs, 11)?.id).toBe(10)
    expect(resolveImageRequestModel({ ai_config_id: null }, 10, configs, 11)).toEqual({
      hasExplicitModel: true,
      ai_config_id: null,
      expected_config_instance_key: 'inst-gpt',
    })
  })
})

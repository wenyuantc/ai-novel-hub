import { describe, expect, it } from 'vitest'
import {
  allowedTypesForPort,
  buildPasteClipboardOps,
  buildSubgraphClipboard,
  buildWorkflowInsertOps,
  computeAlignment,
  computeAutoLayout,
  computeDerivedNodePosition,
  computeGroupBounds,
  computeTopologicalLevels,
  extractWorkflowGraph,
  estimateNodeSize,
} from './layout'
import { validateConnection } from './model'
import { BUILTIN_WORKFLOW_PRESETS } from './workflowPresets'
import type { CanvasGroup, CanvasNode } from './types'

function makeNode(id: string, overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id,
    canvas_id: 1,
    group_id: null,
    type: 'text',
    x: 0,
    y: 0,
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
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    ...overrides,
  }
}

function makeGroup(id: string, overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id,
    canvas_id: 1,
    title: '分组',
    color: 'blue',
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    ...overrides,
  }
}

describe('画布排版、端口规则、对齐与工作流抽取纯逻辑', () => {
  it('allowedTypesForPort 与 DAG 连线规则严格一致', () => {
    expect(allowedTypesForPort({ type: 'text', ref_type: null }, 'source')).toEqual([
      'image',
      'video',
      'text',
      'script',
      'audio',
    ])
    expect(allowedTypesForPort({ type: 'script', ref_type: null }, 'source')).toEqual([
      'image',
      'video',
      'text',
      'script',
      'audio',
    ])
    expect(allowedTypesForPort({ type: 'image', ref_type: null }, 'source')).toEqual(['video', 'image'])
    expect(allowedTypesForPort({ type: 'image', ref_type: 'look' }, 'source')).toEqual(['video', 'image'])
    expect(allowedTypesForPort({ type: 'audio', ref_type: null }, 'source')).toEqual(['video'])
    expect(allowedTypesForPort({ type: 'video', ref_type: null }, 'source')).toEqual(['video'])
    expect(allowedTypesForPort({ type: 'video', ref_type: 'shot' }, 'source')).toEqual([
      'image',
      'video',
      'text',
      'script',
      'audio',
    ])
    expect(allowedTypesForPort({ type: 'text', ref_type: null }, 'target')).toEqual(['text', 'script'])
    expect(allowedTypesForPort({ type: 'script', ref_type: null }, 'target')).toEqual(['text', 'script'])
    expect(allowedTypesForPort({ type: 'audio', ref_type: null }, 'target')).toEqual(['text', 'script'])
    expect(allowedTypesForPort({ type: 'image', ref_type: null }, 'target')).toEqual(['text', 'image', 'stage3d', 'script'])
    expect(allowedTypesForPort({ type: 'video', ref_type: null }, 'target')).toEqual([
      'text',
      'image',
      'stage3d',
      'script',
      'audio',
      'video',
    ])
    expect(allowedTypesForPort({ type: 'stage3d', ref_type: null }, 'source')).toEqual(['video', 'image'])
    expect(allowedTypesForPort({ type: 'stage3d', ref_type: null }, 'target')).toEqual([])
    expect(allowedTypesForPort({ type: 'image', ref_type: 'scene' }, 'target')).toEqual([])
  })

  it('computeDerivedNodePosition 自动避开已有重叠节点', () => {
    const anchor = makeNode('a', { x: 0, y: 100 })
    const occupied = makeNode('b', { x: 376, y: 100 })
    const pos = computeDerivedNodePosition(anchor, 'downstream', [anchor, occupied])
    expect(pos.x).toBe(376)
    expect(pos.y).toBeGreaterThan(100)
  })

  it('computeAutoLayout 按拓扑从左到右分层排布并更新分组包围盒', () => {
    const g1 = makeGroup('g1')
    const nodes = [
      makeNode('n1', { group_id: 'g1', x: 500, y: 300 }),
      makeNode('n2', { type: 'image', group_id: 'g1', x: 100, y: 100 }),
      makeNode('n3', { type: 'video', x: 50, y: 200 }),
      makeNode('iso', { x: 900, y: 400 }),
    ]
    const edges = [
      { source_id: 'n1', target_id: 'n2' },
      { source_id: 'n2', target_id: 'n3' },
    ]
    const { nodeMoves, groupMoves } = computeAutoLayout(nodes, edges, [g1])
    const pos = new Map(nodeMoves.map((m) => [m.id, m]))
    expect(pos.get('n1')!.x).toBeLessThan(pos.get('n2')!.x)
    expect(pos.get('n2')!.x).toBeLessThan(pos.get('n3')!.x)
    expect(pos.get('iso')!.y).toBeGreaterThan(pos.get('n1')!.y)
    expect(groupMoves).toHaveLength(1)
    expect(groupMoves[0].width).toBeGreaterThan(500)
  })

  it('computeAlignment 支持左对齐与水平等距分布', () => {
    const nodes = [
      makeNode('a', { x: 100, y: 50 }),
      makeNode('b', { x: 260, y: 80 }),
      makeNode('c', { x: 900, y: 120 }),
    ]
    const leftMoves = computeAlignment(nodes, new Set(['a', 'b', 'c']), 'left')
    expect(leftMoves).toEqual([
      { id: 'b', x: 100, y: 80 },
      { id: 'c', x: 100, y: 120 },
    ])
    const distMoves = computeAlignment(nodes, new Set(['a', 'b', 'c']), 'distribute-x')
    expect(distMoves).toHaveLength(1)
    expect(distMoves[0].id).toBe('b')
    expect(distMoves[0].x).toBe(500)
  })

  it('子图复制粘贴保留内部连线、分组与引用关系并重生成 UUID', () => {
    const g1 = makeGroup('g1', { x: 0, y: 0, width: 600, height: 300 })
    const nodes = [
      makeNode('n1', { group_id: 'g1', x: 20, y: 40, text: '上游' }),
      makeNode('n2', { group_id: 'g1', type: 'image', ref_type: 'look', ref_id: 7, x: 20, y: 200 }),
      makeNode('n3', { group_id: 'g1', type: 'video', x: 340, y: 100 }),
      makeNode('ext', { x: 800, y: 100 }),
    ]
    const edges = [
      { source_id: 'n1', target_id: 'n3' },
      { source_id: 'n2', target_id: 'n3' },
      { source_id: 'n1', target_id: 'ext' }, // 外部边应忽略
    ]
    const clip = buildSubgraphClipboard(nodes, edges, [g1], new Set(), new Set(['g1']))
    expect(clip).not.toBeNull()
    expect(clip!.nodes).toHaveLength(3)
    expect(clip!.edges).toHaveLength(2)

    let seq = 1
    const pasted = buildPasteClipboardOps(clip!, { x: 500, y: 400 }, 4, 1, () => `uuid-${seq++}`)
    expect(pasted.createdGroupIds).toEqual(['uuid-1'])
    expect(pasted.createdNodeIds).toEqual(['uuid-2', 'uuid-3', 'uuid-4'])
    const addEdges = pasted.ops.filter((op) => op.op === 'add_edge')
    expect(addEdges).toHaveLength(2)
  })

  it('extractWorkflowGraph 自动剥离 ai_config_id 并将剧内引用节点转为通用占位节点', () => {
    const g1 = makeGroup('g1')
    const nodes = [
      makeNode('look1', {
        type: 'image',
        ref_type: 'look',
        ref_id: 5,
        group_id: 'g1',
        x: 10,
        y: 20,
        reference: {
          ref_type: 'look',
          ref_id: 5,
          deleted: false,
          title: '主角常服',
          subtitle: '默认造型',
          prompt: '玄色长袍',
          media_object_id: 'm1',
          poster_object_id: null,
          duration_ms: null,
          episode_id: null,
        },
      }),
      makeNode('shot1', {
        type: 'video',
        ref_type: 'shot',
        ref_id: 9,
        group_id: 'g1',
        x: 10,
        y: 260,
        reference: {
          ref_type: 'shot',
          ref_id: 9,
          deleted: false,
          title: '第1镜',
          subtitle: '第1集',
          prompt: '推进特写',
          media_object_id: null,
          poster_object_id: null,
          duration_ms: null,
          episode_id: 1,
        },
      }),
      makeNode('vid1', {
        type: 'video',
        group_id: 'g1',
        x: 340,
        y: 120,
        settings: { ai_config_id: 12, aspect_ratio: '16:9', duration_seconds: 5 },
      }),
    ]
    const edges = [
      { source_id: 'look1', target_id: 'vid1' },
      { source_id: 'shot1', target_id: 'vid1' },
    ]
    const extracted = extractWorkflowGraph(nodes, edges, [g1], new Set(), new Set(['g1']))
    expect(extracted).not.toBeNull()
    expect(extracted!.convertedRefCount).toBe(2)
    expect(extracted!.graph.nodes[0].type).toBe('image')
    expect(extracted!.graph.nodes[0].text).toBe('玄色长袍')
    expect(extracted!.graph.nodes[1].type).toBe('text') // shot 引用转为 text 节点
    expect(extracted!.graph.nodes[1].text).toBe('推进特写')
    expect(extracted!.graph.nodes[2].settings).toEqual({ aspect_ratio: '16:9', duration_seconds: 5 })

    // 校验 3 套内置预设全部符合画布连线规则
    for (const preset of BUILTIN_WORKFLOW_PRESETS) {
      const miniNodes = preset.graph.nodes.map((n) => ({ id: n.key, type: n.type, ref_type: null }))
      const builtEdges: Array<{ source_id: string; target_id: string }> = []
      for (const edge of preset.graph.edges) {
        const res = validateConnection(miniNodes, builtEdges, edge.source_key, edge.target_key)
        expect(res.ok).toBe(true)
        builtEdges.push({ source_id: edge.source_key, target_id: edge.target_key })
      }
      const inserted = buildWorkflowInsertOps(preset.graph, { x: 100, y: 100 }, 0, 0)
      expect(inserted.createdNodeIds).toHaveLength(preset.graph.nodes.length)
    }
  })

  it('computeTopologicalLevels 按上游到下游划分整组执行波次并排除引用节点', () => {
    const nodes = [
      makeNode('ref', { type: 'image', ref_type: 'look', ref_id: 1 }),
      makeNode('t1', { type: 'text' }),
      makeNode('t2', { type: 'text' }),
      makeNode('img', { type: 'image' }),
      makeNode('vid', { type: 'video' }),
    ]
    const edges = [
      { source_id: 'ref', target_id: 'img' },
      { source_id: 't1', target_id: 't2' },
      { source_id: 't2', target_id: 'img' },
      { source_id: 'img', target_id: 'vid' },
    ]
    const levels = computeTopologicalLevels(new Set(['ref', 't1', 't2', 'img', 'vid']), nodes, edges)
    expect(levels).toEqual([['t1'], ['t2'], ['img'], ['vid']])
  })

  it('computeGroupBounds 生成包含边距与标题高度的外接框', () => {
    const bounds = computeGroupBounds([makeNode('a', { x: 100, y: 200 })])
    expect(bounds.x).toBe(72)
    expect(bounds.y).toBe(146)
    expect(bounds.width).toBeGreaterThanOrEqual(320)
    expect(bounds.height).toBeGreaterThanOrEqual(220)
  })
})


describe('便签布局与模板隔离', () => {
  it('默认尺寸260×200，端口双向不推荐便签，运行波次跳过便签', () => {
    const note = makeNode('note', { type: 'note' })
    expect(estimateNodeSize(note)).toEqual({ width: 260, height: 200 })
    expect(estimateNodeSize({ ...note, width: 320, height: 240 })).toEqual({ width: 320, height: 240 })
    expect(allowedTypesForPort(note, 'source')).toEqual([])
    expect(allowedTypesForPort(note, 'target')).toEqual([])
    const nodes = [note, makeNode('text'), makeNode('image', { type: 'image' })]
    for (const node of nodes) for (const direction of ['source', 'target'] as const) {
      expect(allowedTypesForPort(node, direction)).not.toContain('note')
    }
    expect(computeTopologicalLevels(new Set(nodes.map((node) => node.id)), nodes, [
      { source_id: 'text', target_id: 'image' },
    ])).toEqual([['text'], ['image']])
    expect(computeTopologicalLevels(new Set(['note']), nodes, [])).toEqual([])
  })

  it('自动排版忽略自由便签的位置，并将组内便签贴本组内容排布', () => {
    const group = makeGroup('g')
    const free = makeNode('free', { type: 'note', x: -5000, y: -5000 })
    const text = makeNode('text', { group_id: 'g', x: 10, y: 20 })
    const note = makeNode('note', { type: 'note', group_id: 'g', x: 9000, y: 9000 })
    const extra = makeNode('extra', { x: 800, y: 700 })
    const before = [free, text, note, extra]
    const output = computeAutoLayout(before, [], [group])
    expect(output.nodeMoves.some((move) => move.id === free.id)).toBe(false)
    const positions = new Map(before.map((node) => [node.id, { x: node.x, y: node.y }]))
    for (const move of output.nodeMoves) positions.set(move.id, move)
    const notePosition = positions.get(note.id)!
    const textPosition = positions.get(text.id)!
    expect(notePosition.x).toBe(textPosition.x)
    expect(notePosition.y).toBe(textPosition.y + estimateNodeSize(text).height + 36)
    const bounds = output.groupMoves.find((move) => move.id === group.id)!
    expect(bounds.width).toBeLessThan(400)
    expect(bounds.height).toBeLessThan(600)
    const extraPosition = positions.get(extra.id)!
    const extraSize = estimateNodeSize(extra)
    expect(extraPosition.x >= bounds.x + bounds.width || extraPosition.x + extraSize.width <= bounds.x ||
      extraPosition.y >= bounds.y + bounds.height || extraPosition.y + extraSize.height <= bounds.y).toBe(true)
    const onlyFree = computeAutoLayout([free], [], [])
    expect(onlyFree).toEqual({ nodeMoves: [], groupMoves: [] })
  })

  it('便签组独立排布且工作流复制保留正文、标题、底色与尺寸', () => {
    const group = makeGroup('g', { x: 300, y: 400 })
    const note = makeNode('note', { type: 'note', group_id: 'g', text: '# 提示\n- 改运镜',
      settings: { title: '导演备忘', color: 'purple' }, width: 300, height: 220, x: 999, y: 999 })
    const layout = computeAutoLayout([note], [], [group])
    expect(layout.nodeMoves[0]).toMatchObject({ id: note.id, x: 328, y: 454 })
    const workflow = extractWorkflowGraph([note], [], [group], new Set([note.id]), new Set([group.id]))!
    expect(workflow.graph.nodes[0]).toMatchObject({ type: 'note', text: note.text,
      settings: { title: '导演备忘', color: 'purple' }, width: 300, height: 220 })
    let sequence = 0
    const pasted = buildWorkflowInsertOps(workflow.graph, { x: 0, y: 0 }, 0, 0, () => `new-${++sequence}`)
    expect(pasted.ops.find((op) => op.op === 'add_node')).toMatchObject({ type: 'note', text: note.text,
      settings: { title: '导演备忘', color: 'purple' }, width: 300, height: 220 })
  })
})


describe('粘贴与工作流插入动态限额', () => {
  const nodes = [makeNode('a', { group_id: 'ga' }), makeNode('b', { group_id: 'gb' })]
  const groups = [makeGroup('ga'), makeGroup('gb')]
  const clipboard = buildSubgraphClipboard(nodes, [], groups, new Set(['a', 'b']), new Set(['ga', 'gb']))!
  const graph = extractWorkflowGraph(nodes, [], groups, new Set(['a', 'b']), new Set(['ga', 'gb']))!.graph
  const position = { x: 0, y: 0 }

  it('调大节点与分组上限后粘贴和工作流均能突破旧默认容量', () => {
    let id = 0
    const idGen = () => `new-${++id}`
    const limits = { max_nodes_per_canvas: 310, max_groups_per_canvas: 60 }
    expect(buildPasteClipboardOps(clipboard, position, 300, 50, idGen).createdNodeIds).toEqual([])
    const pasted = buildPasteClipboardOps(clipboard, position, 300, 50, idGen, limits)
    expect(pasted.createdNodeIds).toHaveLength(2)
    expect(pasted.createdGroupIds).toHaveLength(2)
    const inserted = buildWorkflowInsertOps(graph, position, 300, 50, idGen, limits)
    expect(inserted.createdNodeIds).toHaveLength(2)
    expect(inserted.createdGroupIds).toHaveLength(2)
  })

  it('调低限额时不生成超额新增操作，也不改写剪贴板中的已有内容', () => {
    const result = buildPasteClipboardOps(clipboard, position, 12, 3, undefined,
      { max_nodes_per_canvas: 10, max_groups_per_canvas: 2 })
    expect(result.ops).toEqual([])
    expect(result.truncatedNodes).toBe(2)
    expect(clipboard.nodes).toHaveLength(2)
    expect(clipboard.groups).toHaveLength(2)
  })

  it('仅剩一个动态位置时截断新增并保留可插入的分组归属', () => {
    let id = 0
    const result = buildWorkflowInsertOps(graph, position, 11, 1, () => `new-${++id}`,
      { max_nodes_per_canvas: 12, max_groups_per_canvas: 2 })
    expect(result.createdNodeIds).toHaveLength(1)
    expect(result.createdGroupIds).toHaveLength(1)
    expect(result.truncatedNodes).toBe(1)
    expect(result.ops.find((op) => op.op === 'add_node')).toMatchObject({ group_id: result.createdGroupIds[0] })
  })

  it('Stage3D 工作流抽取自动剥离 character_id，且拓扑运行自动跳过 stage3d 与派生 rendered 快照', () => {
    const preset3d = BUILTIN_WORKFLOW_PRESETS.find((p) => p.id === 'preset-stage3d-director')
    expect(preset3d).toBeDefined()
    const baseScene = preset3d!.graph.nodes[0].settings.stage3d!
    const boundScene = {
      ...baseScene,
      actors: baseScene.actors.map((a, idx) => (idx === 0 ? { ...a, character_id: 99 } : a)),
    }
    const stageNode = makeNode('s1', { type: 'stage3d', settings: { stage3d: boundScene } })
    const derivedSnap = makeNode('img-snap', {
      type: 'image',
      settings: { inject_spatial_prompt: false },
      current_result_id: 5,
      current_result: {
        id: 5, node_id: 'img-snap', kind: 'image', text: '', media_object_id: 'm1', poster_object_id: null,
        duration_ms: null, job_id: null, task_id: null, status: 'ready', params: {}, error_message: '',
        source: 'rendered', created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z',
      },
    })
    const genImg = makeNode('img-gen', { type: 'image', text: '写实成图' })
    const wf = extractWorkflowGraph(
      [stageNode, derivedSnap, genImg],
      [
        { source_id: 's1', target_id: 'img-snap', role: 'reference' },
        { source_id: 'img-snap', target_id: 'img-gen', role: 'reference' },
      ],
      [],
      new Set(['s1', 'img-snap', 'img-gen']),
    )!
    expect(wf.graph.nodes[0].settings.stage3d?.actors[0].character_id).toBeNull()
    expect(wf.graph.nodes[1].settings.inject_spatial_prompt).toBe(false)

    const levels = computeTopologicalLevels(
      new Set(['s1', 'img-snap', 'img-gen']),
      [stageNode, derivedSnap, genImg],
      [
        { source_id: 's1', target_id: 'img-snap', role: 'reference' },
        { source_id: 'img-snap', target_id: 'img-gen', role: 'reference' },
      ],
    )
    expect(levels).toEqual([['img-gen']])
  })
})

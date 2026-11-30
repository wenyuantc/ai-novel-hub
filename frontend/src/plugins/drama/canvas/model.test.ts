import { describe, expect, it } from 'vitest'
import cases from './connectionCases.json'
import {
  applyOpsLocally,
  buildForceOverwriteOps,
  coalesceOpList,
  coalesceOps,
  outputKind,
  replayOpsOnServer,
  validateConnection,
} from './model'
import type { CanvasDetail, CanvasNode, CanvasOp, NodeType, RefType } from './types'

function makeNode(
  id: string,
  type: NodeType = 'text',
  overrides: Partial<CanvasNode> = {},
): CanvasNode {
  return {
    id,
    canvas_id: 1,
    group_id: null,
    type,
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
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z',
    ...overrides,
  }
}

function makeCanvas(nodes: CanvasNode[], edges: Array<{ source_id: string; target_id: string }> = [], revision = 1): CanvasDetail {
  return {
    id: 1,
    series_id: 1,
    project_id: 1,
    name: '测试画布',
    viewport: { x: 0, y: 0, zoom: 1 },
    revision,
    groups: [],
    nodes,
    edges,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z',
  }
}

describe('画布连线与成环规则（前后端共享用例）', () => {
  for (const tc of cases) {
    it(tc.name, () => {
      const nodes = tc.nodes.map((n) => ({
        id: n.id,
        type: n.type as NodeType,
        ref_type: (n.ref_type ?? null) as RefType | null,
      }))
      const result = validateConnection(nodes, tc.edges, tc.source, tc.target)
      expect(result.ok).toBe(tc.allowed)
    })
  }

  it('outputKind 准确区分普通节点与分镜引用节点', () => {
    expect(outputKind({ type: 'text', ref_type: null })).toBe('text')
    expect(outputKind({ type: 'image', ref_type: null })).toBe('image')
    expect(outputKind({ type: 'image', ref_type: 'look' })).toBe('image')
    expect(outputKind({ type: 'video', ref_type: null })).toBeNull()
    expect(outputKind({ type: 'video', ref_type: 'shot' })).toBe('text')
  })
})

describe('操作队列合并（coalesceOps）', () => {
  it('连续移动同一节点只保留最后一次坐标并保留其他变更字段', () => {
    let ops: CanvasOp[] = []
    ops = coalesceOps(ops, { op: 'update_node', id: 'n1', x: 10, y: 20 })
    ops = coalesceOps(ops, { op: 'update_node', id: 'n1', text: '雨夜镜头' })
    ops = coalesceOps(ops, { op: 'update_node', id: 'n1', x: 180, y: 95 })
    expect(ops).toEqual([{ op: 'update_node', id: 'n1', x: 180, y: 95, text: '雨夜镜头' }])
  })

  it('新建节点后的编辑与移动直接合并进 add_node，未提交即删除则完全抵消', () => {
    const ops = coalesceOpList([], [
      { op: 'add_node', id: 'n1', type: 'text', x: 0, y: 0, text: '' },
      { op: 'update_node', id: 'n1', x: 50, y: 60, text: '初稿' },
      { op: 'add_edge', source_id: 'n1', target_id: 'n2' },
    ])
    expect(ops).toEqual([
      { op: 'add_node', id: 'n1', type: 'text', x: 50, y: 60, text: '初稿' },
      { op: 'add_edge', source_id: 'n1', target_id: 'n2' },
    ])

    const afterDelete = coalesceOps(ops, { op: 'delete_node', id: 'n1' })
    expect(afterDelete).toEqual([])
  })

  it('连续视角调整只留最后一次，同一条边加后再删互相抵消', () => {
    const ops = coalesceOpList([], [
      { op: 'set_viewport', x: 10, y: 10, zoom: 1 },
      { op: 'add_edge', source_id: 'a', target_id: 'b' },
      { op: 'set_viewport', x: 200, y: -50, zoom: 0.75 },
      { op: 'delete_edge', source_id: 'a', target_id: 'b' },
    ])
    expect(ops).toEqual([{ op: 'set_viewport', x: 200, y: -50, zoom: 0.75 }])
  })
})

describe('409 冲突重放与整图覆盖差量', () => {
  it('两个窗口分别编辑不同节点时可完全自动合并', () => {
    const base = makeCanvas([makeNode('n1', 'text', { x: 0, y: 0 }), makeNode('n2', 'image', { x: 200, y: 0 })], [], 1)
    const server = makeCanvas(
      [makeNode('n1', 'text', { x: 100, y: 80 }), makeNode('n2', 'image', { x: 200, y: 0 })],
      [],
      2,
    )
    const pending: CanvasOp[] = [{ op: 'update_node', id: 'n2', x: 320, y: 120 }]
    const replay = replayOpsOnServer(server, pending, base)
    expect(replay.canAutoReplay).toBe(true)
    expect(replay.droppedOps).toEqual([])
    expect(replay.conflicts).toEqual([])
    expect(replay.validOps).toEqual(pending)
    expect(replay.replayedCanvas.nodes.find((n) => n.id === 'n1')?.x).toBe(100)
    expect(replay.replayedCanvas.nodes.find((n) => n.id === 'n2')?.x).toBe(320)
  })

  it('重放时挑出已被删除的节点操作、会成环的连线以及双端文本冲突', () => {
    const base = makeCanvas(
      [
        makeNode('n1', 'text', { text: '原稿' }),
        makeNode('n2', 'text', { text: '节点2' }),
        makeNode('n3', 'text', { text: '待删节点' }),
      ],
      [],
      1,
    )
    // 服务端：修改了 n1 文本、删除了 n3、加了 n2 -> n1 的边
    const server = makeCanvas(
      [
        makeNode('n1', 'text', { text: '另一窗口改后的文本' }),
        makeNode('n2', 'text', { text: '节点2' }),
      ],
      [{ source_id: 'n2', target_id: 'n1' }],
      2,
    )
    const pending: CanvasOp[] = [
      { op: 'update_node', id: 'n1', text: '我改的文本', x: 88, y: 44 },
      { op: 'update_node', id: 'n3', x: 300, y: 300 }, // 目标已被删
      { op: 'add_edge', source_id: 'n1', target_id: 'n2' }, // 与 n2 -> n1 成环
      { op: 'delete_node', id: 'n3' }, // 服务端已删，视为冗余不报错
      { op: 'add_node', id: 'n4', type: 'image', x: 400, y: 50, text: '' }, // 依然合法
    ]

    const replay = replayOpsOnServer(server, pending, base)
    expect(replay.canAutoReplay).toBe(false)
    expect(replay.conflicts).toHaveLength(1)
    expect(replay.conflicts[0].op).toMatchObject({ op: 'update_node', id: 'n1' })
    expect(replay.droppedOps).toHaveLength(2)
    expect(replay.droppedOps.map((d) => d.op.op)).toEqual(['update_node', 'add_edge'])
    expect(replay.redundantCount).toBe(1)
    // n1 的位置改动被拆出保留，n4 新建节点被保留
    expect(replay.validOps).toEqual([
      { op: 'update_node', id: 'n1', x: 88, y: 44 },
      { op: 'add_node', id: 'n4', type: 'image', x: 400, y: 50, text: '' },
    ])
  })

  it('buildForceOverwriteOps 能把服务端画布精确变换回本地画布', () => {
    const server = makeCanvas(
      [
        makeNode('n1', 'text', { x: 10, y: 10, text: '服务端' }),
        makeNode('n2', 'text', { x: 100, y: 10 }),
      ],
      [{ source_id: 'n1', target_id: 'n2' }],
      3,
    )
    const local = makeCanvas(
      [
        makeNode('n1', 'text', { x: 50, y: 60, text: '本地稿' }),
        makeNode('n3', 'image', { x: 300, y: 90, text: '电影感' }),
      ],
      [{ source_id: 'n1', target_id: 'n3' }],
      2,
    )
    local.viewport = { x: 12, y: -34, zoom: 1.25 }

    const overwriteOps = buildForceOverwriteOps(server, local)
    const applied = applyOpsLocally(server, overwriteOps)
    expect(applied.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, text: n.text }))).toEqual([
      { id: 'n1', x: 50, y: 60, text: '本地稿' },
      { id: 'n3', x: 300, y: 90, text: '电影感' },
    ])
    expect(applied.edges).toEqual([{ source_id: 'n1', target_id: 'n3' }])
    expect(applied.viewport).toEqual({ x: 12, y: -34, zoom: 1.25 })
  })
})

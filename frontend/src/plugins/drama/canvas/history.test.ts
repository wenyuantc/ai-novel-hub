import { describe, expect, it } from 'vitest'
import { CanvasUndoRedoHistory, buildInverseOps, filterExecutableHistoryOps } from './history'
import { applyOpsLocally } from './model'
import type { CanvasDetail, CanvasEdge, CanvasGroup, CanvasNode, CanvasOp } from './types'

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

function makeCanvas(
  nodes: CanvasNode[],
  edges: CanvasEdge[] = [],
  groups: CanvasGroup[] = [],
): CanvasDetail {
  return {
    id: 1,
    series_id: 1,
    project_id: 1,
    name: '历史测试画布',
    viewport: { x: 0, y: 0, zoom: 1 },
    revision: 1,
    groups,
    nodes,
    edges,
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
  }
}

describe('CanvasUndoRedoHistory 逆向推导与跨保存撤销/重做', () => {
  it('删除带连线与分组归属的节点后，逆向操作完整恢复节点、分组归属与级联连线', () => {
    const g1 = makeGroup('g1')
    const base = makeCanvas(
      [
        makeNode('n1', { group_id: 'g1', text: '提示词', x: 20, y: 30 }),
        makeNode('n2', { type: 'image', group_id: 'g1', x: 320, y: 30 }),
      ],
      [{ source_id: 'n1', target_id: 'n2' }],
      [g1],
    )
    const forward: CanvasOp[] = [{ op: 'delete_node', id: 'n1' }]
    const afterDelete = applyOpsLocally(base, forward)
    expect(afterDelete.nodes.map((n) => n.id)).toEqual(['n2'])
    expect(afterDelete.edges).toEqual([])

    const inverse = buildInverseOps(base, forward)
    const restored = applyOpsLocally(afterDelete, inverse)
    expect(restored.nodes.map((n) => ({ id: n.id, group_id: n.group_id, text: n.text }))).toEqual([
      { id: 'n2', group_id: 'g1', text: '' },
      { id: 'n1', group_id: 'g1', text: '提示词' },
    ])
    expect(restored.edges).toEqual([{ source_id: 'n1', target_id: 'n2', role: 'default' }])
  })

  it('删除分组后逆向恢复分组框及所有成员的 group_id', () => {
    const g1 = makeGroup('g1', { title: '开场组', color: 'amber' })
    const base = makeCanvas(
      [makeNode('n1', { group_id: 'g1' }), makeNode('n2', { group_id: 'g1' })],
      [],
      [g1],
    )
    const forward: CanvasOp[] = [{ op: 'delete_group', id: 'g1' }]
    const after = applyOpsLocally(base, forward)
    expect(after.groups).toEqual([])
    expect(after.nodes.every((n) => n.group_id === null)).toBe(true)

    const inverse = buildInverseOps(base, forward)
    const restored = applyOpsLocally(after, inverse)
    expect(restored.groups).toHaveLength(1)
    expect(restored.groups[0].title).toBe('开场组')
    expect(restored.nodes.every((n) => n.group_id === 'g1')).toBe(true)
  })

  it('800ms 窗口内相同 mergeKey 的连续输入合并为单条撤销记录，并支持重做', () => {
    const history = new CanvasUndoRedoHistory(50, 800)
    const c0 = makeCanvas([makeNode('n1', { text: '' })])
    const op1: CanvasOp[] = [{ op: 'update_node', id: 'n1', text: '雨' }]
    history.record(c0, op1, { label: '编辑文本', mergeKey: 'text:n1', now: 1000 })
    const c1 = applyOpsLocally(c0, op1)
    const op2: CanvasOp[] = [{ op: 'update_node', id: 'n1', text: '雨夜古街' }]
    history.record(c1, op2, { label: '编辑文本', mergeKey: 'text:n1', now: 1400 })
    const c2 = applyOpsLocally(c1, op2)

    const undoEntry = history.popUndo()!
    expect(history.canUndo).toBe(false)
    expect(history.canRedo).toBe(true)
    const undone = applyOpsLocally(c2, undoEntry.undoOps)
    expect(undone.nodes[0].text).toBe('')

    const redoEntry = history.popRedo()!
    const redone = applyOpsLocally(undone, redoEntry.redoOps)
    expect(redone.nodes[0].text).toBe('雨夜古街')
  })

  it('正在生成的节点无法通过撤销删除，会被安全跳过并标记 blockedRunning', () => {
    const canvas = makeCanvas([makeNode('n1'), makeNode('n2')])
    const { ops, blockedRunning } = filterExecutableHistoryOps(
      canvas,
      [{ op: 'delete_node', id: 'n1' }, { op: 'delete_node', id: 'n2' }],
      new Set(['n1']),
    )
    expect(blockedRunning).toBe(true)
    expect(ops).toEqual([{ op: 'delete_node', id: 'n2' }])
  })

  it('切换连线角色与删除首帧连线后撤销可完整恢复原角色', () => {
    const base = makeCanvas(
      [makeNode('i1', { type: 'image' }), makeNode('v1', { type: 'video' })],
      [{ source_id: 'i1', target_id: 'v1', role: 'first_frame' }],
    )
    const forwardRole: CanvasOp[] = [{ op: 'update_edge', source_id: 'i1', target_id: 'v1', role: 'last_frame' }]
    const afterRole = applyOpsLocally(base, forwardRole)
    expect(afterRole.edges[0].role).toBe('last_frame')
    const restoredRole = applyOpsLocally(afterRole, buildInverseOps(base, forwardRole))
    expect(restoredRole.edges[0].role).toBe('first_frame')

    const forwardDel: CanvasOp[] = [{ op: 'delete_edge', source_id: 'i1', target_id: 'v1' }]
    const afterDel = applyOpsLocally(base, forwardDel)
    expect(afterDel.edges).toHaveLength(0)
    const restoredDel = applyOpsLocally(afterDel, buildInverseOps(base, forwardDel))
    expect(restoredDel.edges).toEqual([{ source_id: 'i1', target_id: 'v1', role: 'first_frame' }])
  })
})

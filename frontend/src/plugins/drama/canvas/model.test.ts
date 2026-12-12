import { describe, expect, it } from 'vitest'
import cases from './connectionCases.json'
import { extractWorkflowGraph } from './layout'
import {
  applyOpsLocally,
  buildAudioModeSwitchSettings,
  buildAudioTimelineTrack,
  buildForceOverwriteOps,
  buildNoteSettings,
  canAcceptIncoming,
  cloneCameraControlSettings,
  cloneNodeSettings,
  defaultEdgeRoleForConnection,
  edgeRoleLabel,
  isStage3DRenderedDerived,
  isStage3DRenderedSnapshot,
  isStage3DRenderedVideo,
  MAX_TIMELINE_AUDIO_TRACKS,
  nodeDisplayTitle,
  nodeTypeLabel,
  coalesceOpList,
  coalesceOps,
  collectReadyVideoClips,
  cloneCanvas,
  computeTimelineDurationMs,
  outputKind,
  replayOpsOnServer,
  resolveAudioResultLoop,
  resolveAudioResultMode,
  validateConnection,
} from './model'
import type {
  CanvasDetail,
  CanvasEdge,
  CanvasNode,
  CanvasOp,
  CanvasTimeline,
  EdgeRole,
  NodeType,
  RefType,
} from './types'
import { chartPalette, SUBTITLE_STYLE_DEFAULTS } from '../../../theme/palette'
import { contrastRatio } from '../../../utils/shelf'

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

function makeCanvas(nodes: CanvasNode[], edges: CanvasEdge[] = [], revision = 1): CanvasDetail {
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
      const role = ((tc as { role?: EdgeRole }).role ?? 'default') as EdgeRole
      const result = validateConnection(nodes, tc.edges as CanvasEdge[], tc.source, tc.target, role)
      expect(result.ok).toBe(tc.allowed)
    })
  }

  it('outputKind 准确区分普通节点与分镜引用节点', () => {
    expect(outputKind({ type: 'text', ref_type: null })).toBe('text')
    expect(outputKind({ type: 'image', ref_type: null })).toBe('image')
    expect(outputKind({ type: 'image', ref_type: 'look' })).toBe('image')
    expect(outputKind({ type: 'video', ref_type: null })).toBe('video')
    expect(outputKind({ type: 'video', ref_type: 'shot' })).toBe('text')
  })

  it('video -> video 智能默认角色、标签与 camera_control 深拷贝/工作流保留', () => {
    const srcVid = makeNode('v1', 'video')
    const dstNormal = makeNode('v2', 'video')
    const dstLipSync = makeNode('v3', 'video', { settings: { video_mode: 'lip_sync' } })
    const img = makeNode('i1', 'image')

    expect(defaultEdgeRoleForConnection(srcVid, dstNormal)).toBe('motion_ref')
    expect(defaultEdgeRoleForConnection(srcVid, dstLipSync)).toBe('default')
    expect(defaultEdgeRoleForConnection(img, dstNormal)).toBe('default')

    expect(edgeRoleLabel('motion_ref', 'video', 'video')).toBe('动作参考')
    expect(edgeRoleLabel('style_ref', 'video', 'video')).toBe('视频重绘')
    expect(edgeRoleLabel('default', 'video', 'video')).toBe('源视频')

    const cc = { preset: 'simple' as const, horizontal: 3, zoom: -2 }
    const clonedCc = cloneCameraControlSettings(cc)
    expect(clonedCc).toEqual(cc)
    clonedCc.horizontal = -5
    expect(cc.horizontal).toBe(3)

    const srcSettings = {
      ai_config_id: 42,
      camera_control: cc,
      motion_strength: 0.75,
      video_quality_mode: 'pro' as const,
      negative_prompt: 'blurry',
      character_orientation: 'video' as const,
      subject_binding: true,
    }
    const clonedSettings = cloneNodeSettings(srcSettings)
    expect(clonedSettings.camera_control).toEqual(cc)
    clonedSettings.camera_control!.zoom = 8
    expect(cc.zoom).toBe(-2)

    const v2WithParams = makeNode('v2', 'video', { settings: srcSettings })
    const wf = extractWorkflowGraph(
      [srcVid, v2WithParams],
      [{ source_id: 'v1', target_id: 'v2', role: 'motion_ref' }],
      [],
      new Set(['v1', 'v2']),
    )
    expect(wf).not.toBeNull()
    const exportedTarget = wf!.graph.nodes.find((n) => n.settings?.motion_strength === 0.75)
    expect(exportedTarget?.settings.ai_config_id).toBeUndefined()
    expect(exportedTarget?.settings.camera_control).toEqual(cc)
    expect(exportedTarget?.settings.video_quality_mode).toBe('pro')
    expect(exportedTarget?.settings.negative_prompt).toBe('blurry')
    expect(exportedTarget?.settings.character_orientation).toBe('video')
    expect(exportedTarget?.settings.subject_binding).toBe(true)
    expect(wf!.graph.edges[0]?.role).toBe('motion_ref')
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
    expect(applied.edges).toEqual([{ source_id: 'n1', target_id: 'n3', role: 'default' }])
    expect(applied.viewport).toEqual({ x: 12, y: -34, zoom: 1.25 })
  })

  it('首尾帧边角色校验、单视频目标唯一性、合并与时间轴操作', () => {
    const nodes = [
      makeNode('i1', 'image'),
      makeNode('i2', 'image'),
      makeNode('v1', 'video'),
      makeNode('a1', 'audio'),
      makeNode('s1', 'script'),
    ]
    expect(outputKind({ type: 'script', ref_type: null })).toBe('text')
    expect(outputKind({ type: 'audio', ref_type: null })).toBe('audio')

    expect(validateConnection(nodes, [], 'i1', 'v1', 'first_frame')).toEqual({ ok: true })
    expect(
      validateConnection(nodes, [{ source_id: 'i1', target_id: 'v1', role: 'first_frame' }], 'i2', 'v1', 'first_frame')
        .ok,
    ).toBe(false)
    expect(validateConnection(nodes, [], 'a1', 'v1', 'audio')).toEqual({ ok: true })
    expect(validateConnection(nodes, [], 'a1', 'i1').ok).toBe(false)

    // update_edge 合入同批 add_edge；delete_edge 清除同边 update_edge
    let ops: CanvasOp[] = []
    ops = coalesceOps(ops, { op: 'add_edge', source_id: 'i1', target_id: 'v1' })
    ops = coalesceOps(ops, { op: 'update_edge', source_id: 'i1', target_id: 'v1', role: 'first_frame' })
    expect(ops).toEqual([{ op: 'add_edge', source_id: 'i1', target_id: 'v1', role: 'first_frame' }])

    ops = coalesceOps(ops, { op: 'delete_edge', source_id: 'i1', target_id: 'v1' })
    expect(ops).toEqual([])

    const base = makeCanvas(nodes, [{ source_id: 'i1', target_id: 'v1', role: 'first_frame' }])
    const updated = applyOpsLocally(base, [
      { op: 'update_edge', source_id: 'i1', target_id: 'v1', role: 'last_frame' },
      { op: 'set_timeline', timeline: { clips: [{ id: 'c1', node_id: 'v1' }], audio_tracks: [], subtitles: [] } },
    ])
    expect(updated.edges[0].role).toBe('last_frame')
    expect(updated.timeline?.clips).toHaveLength(1)
  })

  it('M5 时间线纯函数：拓扑收集就绪视频节点并准确计算含裁剪与转场的总时长', () => {
    const v1 = makeNode('v1', 'video', {
      x: 400,
      y: 0,
      current_result: {
        id: 1,
        node_id: 'v1',
        kind: 'video',
        text: '',
        media_object_id: 'm1',
        poster_object_id: null,
        duration_ms: 4000,
        job_id: null,
        task_id: null,
        status: 'ready',
        params: {},
        error_message: '',
        source: 'generated',
        created_at: '',
        updated_at: '',
      },
    })
    const v2 = makeNode('v2', 'video', {
      x: 0,
      y: 0,
      current_result: {
        id: 2,
        node_id: 'v2',
        kind: 'video',
        text: '',
        media_object_id: 'm2',
        poster_object_id: null,
        duration_ms: 5000,
        job_id: null,
        task_id: null,
        status: 'ready',
        params: {},
        error_message: '',
        source: 'generated',
        created_at: '',
        updated_at: '',
      },
    })
    const img = makeNode('i1', 'image', { x: 200, y: 0 })
    // v1 -> i1 -> v2 的拓扑顺序应把 v1 排在 v2 之前
    const clips = collectReadyVideoClips([v2, img, v1], [
      { source_id: 'v1', target_id: 'i1' },
      { source_id: 'i1', target_id: 'v2' },
    ])
    expect(clips.map((c) => c.node_id)).toEqual(['v1', 'v2'])

    const totalMs = computeTimelineDurationMs(
      {
        clips: [
          { id: 'c1', node_id: 'v1', trim_start_ms: 500, trim_end_ms: 3500, transition: 'cut' },
          { id: 'c2', node_id: 'v2', trim_start_ms: 0, trim_end_ms: 4000, transition: 'fade', transition_ms: 500 },
        ],
      },
      [v1, v2],
    )
    // 3000 + 4000 - 500 = 6500
    expect(totalMs).toBe(6500)
  })
})


describe('字幕时间线状态与冲突恢复', () => {
  function timeline(): CanvasTimeline {
    return {
      clips: [{ id: 'clip', node_id: 'video', trim_start_ms: 200, trim_end_ms: 1900, transition: 'fade' }],
      audio_tracks: [{ id: 'voice', node_id: 'audio', offset_ms: 100, volume: 0.7 }],
      subtitles: [{
        ...SUBTITLE_STYLE_DEFAULTS,
        id: 'subtitle', text: '保留字幕\n与第二行', speaker: '林雾', start_ms: 100, end_ms: 1500,
        font_size: 36, position: 'top', margin_v: 48, bg_opacity: 0.4,
      }],
    }
  }

  it('克隆、乐观更新和撤销快照完整保留三轨，字幕对象不共享引用', () => {
    const original = { ...makeCanvas([makeNode('video', 'video'), makeNode('audio', 'audio')]), timeline: timeline() }
    const cloned = cloneCanvas(original)
    expect(cloned.timeline).toEqual(original.timeline)
    expect(cloned.timeline?.subtitles?.[0]).not.toBe(original.timeline.subtitles?.[0])
    cloned.timeline!.subtitles![0].text = '改过的文案'
    expect(original.timeline.subtitles?.[0].text).toBe('保留字幕\n与第二行')

    const replacement = timeline()
    const applied = applyOpsLocally(original, [{ op: 'set_timeline', timeline: replacement }])
    expect(applied.timeline).toEqual(replacement)
    replacement.subtitles![0].bg_opacity = 0.9
    expect(applied.timeline?.subtitles?.[0].bg_opacity).toBe(0.4)
    expect(original.timeline.subtitles?.[0].bg_opacity).toBe(0.4)
  })

  it('409重放与强制覆盖都保留字幕正文、说话人、时间及全部样式', () => {
    const base = makeCanvas([makeNode('video', 'video'), makeNode('audio', 'audio')])
    const pending: CanvasOp[] = [{ op: 'set_timeline', timeline: timeline() }]
    const server = { ...cloneCanvas(base), revision: 8, name: '服务端已修改' }
    const replay = replayOpsOnServer(server, pending, base)
    expect(replay.canAutoReplay).toBe(true)
    expect(replay.replayedCanvas.timeline).toEqual(timeline())
    const operations = buildForceOverwriteOps(server, replay.replayedCanvas)
    const subtitleOp = operations.find((op) => op.op === 'set_timeline')
    expect(subtitleOp).toEqual(pending[0])
    replay.replayedCanvas.timeline!.subtitles![0].text = '本地后续编辑'
    expect(subtitleOp?.op === 'set_timeline' && subtitleOp.timeline.subtitles?.[0].text)
      .toBe('保留字幕\n与第二行')
  })

  it('仅修改字幕也生成保存操作，旧画布省略时间线与空三轨视为相同', () => {
    const server = makeCanvas([])
    expect(buildForceOverwriteOps(server, cloneCanvas(server))).toEqual([])
    const local = cloneCanvas(server)
    local.timeline!.subtitles = timeline().subtitles
    expect(buildForceOverwriteOps(server, local)).toEqual([{ op: 'set_timeline', timeline: local.timeline }])
  })
})


describe('便签纯逻辑与冲突保护', () => {
  it('便签不开放端口，所有方向的连线均给出明确中文原因', () => {
    const note = makeNode('note01', 'note')
    const text = makeNode('text01')
    expect(outputKind(note)).toBeNull()
    expect(outputKind({ type: 'note', ref_type: 'shot' })).toBeNull()
    expect(canAcceptIncoming(note)).toBe(false)
    expect(nodeTypeLabel('note')).toBe('便签')
    for (const [source, target] of [[note.id, text.id], [text.id, note.id], [note.id, note.id]]) {
      expect(validateConnection([note, text], [], source, target)).toEqual({
        ok: false, reason: '便签节点不支持连入或连出',
      })
    }
  })

  it('便签标题按显式标题、Markdown首行与节点标识回落', () => {
    expect(nodeDisplayTitle(makeNode('abcdef-01', 'note', {
      settings: { title: ' 导演笔记 ' }, text: '# 备选标题',
    }))).toBe('导演笔记')
    expect(nodeDisplayTitle(makeNode('abcdef-01', 'note', { text: '### 场次一\n后续正文' }))).toBe('场次一')
    expect(nodeDisplayTitle(makeNode('abcdef-01', 'note', { text: '# ' + '长'.repeat(25) }))).toBe('长'.repeat(18) + '…')
    expect(nodeDisplayTitle(makeNode('abcdef-01', 'note'))).toBe('便签节点 #abcdef')
  })

  it('整对象便签设置替换保留另一字段，并清除不属于便签的生成参数', () => {
    const note = makeNode('note', 'note', { settings: { title: '原标题', color: 'rose', ai_config_id: 9 } })
    expect(buildNoteSettings(note, { color: 'blue' })).toEqual({ title: '原标题', color: 'blue' })
    expect(buildNoteSettings(note, { title: '新标题' })).toEqual({ title: '新标题', color: 'rose' })
    expect(buildNoteSettings(note, { title: '' })).toEqual({ title: '', color: 'rose' })
    expect(buildNoteSettings(makeNode('new', 'note'), {})).toEqual({ color: 'amber' })
  })

  it('便签的正文和底色参与409冲突识别、重放及强制覆盖', () => {
    const original = makeNode('note', 'note', { text: '旧正文', settings: { title: '标题', color: 'amber' } })
    const base = makeCanvas([original])
    const localOps: CanvasOp[] = [{ op: 'update_node', id: original.id, text: '本地正文',
      settings: buildNoteSettings(original, { color: 'green' }) }]
    const server = makeCanvas([{ ...original, text: '其他窗口正文', settings: { title: '其他标题', color: 'blue' } }], [], 2)
    const replay = replayOpsOnServer(server, localOps, base)
    expect(replay.canAutoReplay).toBe(false)
    expect(replay.conflicts).toHaveLength(1)
    const local = applyOpsLocally(base, localOps)
    const overridden = applyOpsLocally(server, buildForceOverwriteOps(server, local))
    expect(overridden.nodes[0]).toMatchObject({ type: 'note', text: '本地正文', settings: { title: '标题', color: 'green' } })
    const movedServer = makeCanvas([{ ...original, x: 300 }], [], 2)
    const safeReplay = replayOpsOnServer(movedServer, localOps, base)
    expect(safeReplay.canAutoReplay).toBe(true)
    expect(safeReplay.replayedCanvas.nodes[0]).toMatchObject({ x: 300, text: '本地正文', settings: local.nodes[0].settings })
  })

  it('六色便签的正文与次要文字在亮暗背景及标题背景上都达到AA对比度', () => {
    for (const mode of ['light', 'dark'] as const) {
      const palette = chartPalette(mode)
      expect(Object.keys(palette.canvasNotes).sort()).toEqual(['amber', 'blue', 'default', 'green', 'purple', 'rose'])
      expect(palette.minimap.nodes.note.fill).toBeTruthy()
      for (const tone of Object.values(palette.canvasNotes)) {
        for (const background of [tone.bg, tone.headerBg]) {
          expect(contrastRatio(tone.text, background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(tone.muted, background)).toBeGreaterThanOrEqual(4.5)
        }
      }
      expect(contrastRatio(palette.canvasComments.pinBg, palette.canvasComments.pinText)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(palette.canvasComments.pinResolvedBg, palette.canvasComments.pinResolvedText)).toBeGreaterThanOrEqual(4.5)
    }
  })
})


describe('画布动态节点与分组限额', () => {
  it('节点限额调大后冲突重放接受超过旧默认值的新增', () => {
    const server = makeCanvas(Array.from({ length: 300 }, (_, i) => makeNode(`n${i}`)))
    const ops: CanvasOp[] = [{ op: 'add_node', id: 'new', type: 'text', x: 0, y: 0 }]
    expect(replayOpsOnServer(server, ops).droppedOps).toHaveLength(1)
    const result = replayOpsOnServer(server, ops, null, null, { max_nodes_per_canvas: 310 })
    expect(result.validOps).toEqual(ops)
    expect(result.replayedCanvas.nodes).toHaveLength(301)
  })

  it('限额降低保留超额存量并允许编辑和删除，只丢弃新增', () => {
    const server = makeCanvas(Array.from({ length: 12 }, (_, i) => makeNode(`n${i}`)))
    server.groups = [{ id: 'g1', canvas_id: 1, title: '旧分组', color: 'blue', x: 0, y: 0,
      width: 400, height: 300, created_at: server.created_at, updated_at: server.updated_at }]
    const result = replayOpsOnServer(server, [
      { op: 'update_node', id: 'n0', text: '仍可编辑' },
      { op: 'delete_node', id: 'n1' },
      { op: 'add_node', id: 'new', type: 'text', x: 0, y: 0 },
      { op: 'update_group', id: 'g1', title: '仍可编辑分组' },
      { op: 'add_group', id: 'g2', title: '新分组', color: 'blue', x: 0, y: 0, width: 400, height: 300 },
    ], null, null, { max_nodes_per_canvas: 10, max_groups_per_canvas: 1 })
    expect(result.droppedOps).toHaveLength(2)
    expect(result.validOps).toHaveLength(3)
    expect(result.replayedCanvas.nodes).toHaveLength(11)
    expect(result.replayedCanvas.nodes.find((n) => n.id === 'n0')?.text).toBe('仍可编辑')
    expect(result.replayedCanvas.groups[0].title).toBe('仍可编辑分组')
    expect(server.nodes).toHaveLength(12)
  })
})

describe('严格全序时间线视频收集（6 排列不变性）', () => {
  const readyVideo = (id: string, x: number, y: number): CanvasNode =>
    makeNode(id, 'video', {
      x,
      y,
      current_result_id: 1,
      current_result: {
        id: 1,
        node_id: id,
        kind: 'video',
        text: '',
        media_object_id: `media-${id}`,
        poster_object_id: null,
        duration_ms: 3000,
        job_id: null,
        task_id: null,
        status: 'ready',
        params: {},
        error_message: '',
        source: 'generated',
        created_at: '2026-11-29T00:00:00Z',
        updated_at: '2026-11-29T00:00:00Z',
      },
    })

  it('跨行与同行边界节点在 6 种输入排列下返回完全一致的视频轨顺序', () => {
    // 刻意构造曾导致 |Δy|>40 失去传递性的三节点：(x=300,y=0), (x=100,y=30), (x=0,y=60)
    // 在 80px 行带全序 (rank, floor(y/80), x, y, id) 下，三者同行带且按 x 严格递增：c -> b -> a
    const a = readyVideo('v-a', 300, 0)
    const b = readyVideo('v-b', 100, 30)
    const c = readyVideo('v-c', 0, 60)
    const perms = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]
    for (const perm of perms) {
      expect(collectReadyVideoClips(perm, []).map((clip) => clip.node_id)).toEqual(['v-c', 'v-b', 'v-a'])
    }

    // 跨行带边界 (y=79 行带 0 vs y=80 行带 1 vs y=159 行带 1)
    const n1 = readyVideo('n-1', 400, 79)
    const n2 = readyVideo('n-2', 50, 80)
    const n3 = readyVideo('n-3', 200, 159)
    const crossPerms = [
      [n1, n2, n3],
      [n1, n3, n2],
      [n2, n1, n3],
      [n2, n3, n1],
      [n3, n1, n2],
      [n3, n2, n1],
    ]
    for (const perm of crossPerms) {
      expect(collectReadyVideoClips(perm, []).map((clip) => clip.node_id)).toEqual(['n-1', 'n-2', 'n-3'])
    }
  })

  it('stage3d 节点输出类型、标题、连入限制与深拷贝隔离正确', () => {
    expect(outputKind({ type: 'stage3d', ref_type: null })).toBe('image')
    expect(canAcceptIncoming({ type: 'stage3d', ref_type: null })).toBe(false)
    expect(nodeTypeLabel('stage3d')).toBe('3D 导演台')
    const base = makeCanvas([])
    const after = applyOpsLocally(base, [{ op: 'add_node', id: 's3d', type: 'stage3d', x: 10, y: 20 }])
    expect(after.nodes[0].settings.stage3d?.cameras.length).toBeGreaterThan(0)
    expect(nodeDisplayTitle(after.nodes[0])).toContain('3D 导演台')
    const cloned = cloneCanvas(after)
    cloned.nodes[0].settings.stage3d!.actors[0].name = '外部修改'
    expect(after.nodes[0].settings.stage3d!.actors[0].name).not.toBe('外部修改')

    const renderedVideo = makeNode('v-3d', 'video', {
      current_result: {
        id: 11,
        node_id: 'v-3d',
        kind: 'video',
        text: '',
        media_object_id: 'm1',
        poster_object_id: 'p1',
        duration_ms: 3600,
        status: 'ready',
        params: { from_node_id: 's3d' },
        error_message: '',
        source: 'rendered',
        job_id: null,
        task_id: null,
        created_at: '',
        updated_at: '',
      },
    })
    expect(isStage3DRenderedSnapshot(renderedVideo)).toBe(false)
    expect(isStage3DRenderedVideo(renderedVideo)).toBe(true)
    expect(isStage3DRenderedDerived(renderedVideo)).toBe(true)
  })
})

describe('三模式音频节点、冻结语义与 409 时间线并发保护', () => {
  it('按冻结结果模式构建默认音轨（BGM/SFX/TTS），切节点模式不污染旧结果语义', () => {
    const bgmNode = makeNode('a-bgm', 'audio', {
      settings: { audio_mode: 'tts', voice: 'alloy', ai_config_id: 9 },
      current_result: {
        id: 1, node_id: 'a-bgm', kind: 'audio', text: '', media_object_id: 'm-bgm', poster_object_id: null,
        duration_ms: 15000, job_id: null, task_id: null, status: 'ready',
        params: { audio_mode: 'bgm' }, error_message: '', source: 'generated', created_at: '', updated_at: '',
      },
    })
    expect(resolveAudioResultMode(bgmNode.current_result)).toBe('bgm')
    expect(buildAudioTimelineTrack(bgmNode, 'aud-1')).toEqual({
      id: 'aud-1', node_id: 'a-bgm', track_type: 'bgm', offset_ms: 0,
      volume: 0.35, fade_in_ms: 500, fade_out_ms: 800, loop: true,
    })

    const sfxNode = makeNode('a-sfx', 'audio', {
      settings: { audio_mode: 'sfx', loop: false },
      current_result: {
        id: 2, node_id: 'a-sfx', kind: 'audio', text: '', media_object_id: 'm-sfx', poster_object_id: null,
        duration_ms: 2500, job_id: null, task_id: null, status: 'ready',
        params: { audio_mode: 'sfx', audio_options: { loop: true } },
        error_message: '', source: 'generated', created_at: '', updated_at: '',
      },
    })
    expect(resolveAudioResultLoop(sfxNode.current_result)).toBe(true)
    expect(buildAudioTimelineTrack(sfxNode, 'aud-2')).toMatchObject({
      track_type: 'sfx', volume: 1, loop: true,
    })

    // 切换模式清理不兼容字段但保留 ai_config_id
    expect(
      buildAudioModeSwitchSettings({ ai_config_id: 9, audio_mode: 'bgm', duration_seconds: 20, style_tags: ['古风'] }, 'sfx'),
    ).toEqual({ ai_config_id: 9, audio_mode: 'sfx', loop: false })

    // cloneNodeSettings 深拷贝 style_tags，且工作流导出保留三模式音频参数并剥离 ai_config_id
    const settings = { audio_mode: 'bgm' as const, duration_seconds: 15, instrumental: true, style_tags: ['古风', '弦乐'], ai_config_id: 7 }
    const cloned = cloneNodeSettings(settings)
    cloned.style_tags!.push('电子')
    expect(settings.style_tags).toEqual(['古风', '弦乐'])

    const wf = extractWorkflowGraph([makeNode('n-bgm', 'audio', { settings })], [], [], new Set(['n-bgm']))
    expect(wf?.graph.nodes[0].settings).toEqual({
      audio_mode: 'bgm', duration_seconds: 15, instrumental: true, style_tags: ['古风', '弦乐'],
    })
  })

  it('409 重放 set_timeline：服务端未改自动重放，服务端已改时纯追加音轨自动合并，其他改动报冲突绝不静默覆盖', () => {
    const a1 = makeNode('a1', 'audio')
    const a2 = makeNode('a2', 'audio')
    const a3 = makeNode('a3', 'audio')
    const baseTl: CanvasTimeline = {
      clips: [{ id: 'c1', node_id: 'v1' }],
      audio_tracks: [{ id: 't1', node_id: 'a1', track_type: 'voiceover', offset_ms: 0, volume: 1 }],
      subtitles: [],
    }
    const base = { ...makeCanvas([makeNode('v1', 'video'), a1, a2, a3]), timeline: baseTl }

    // 1) 服务端已由另一窗口追加 t2，本地纯追加 t3 → 安全自动合并为 [t1, t2, t3]
    const serverConcurrent = {
      ...cloneCanvas(base),
      revision: 2,
      timeline: {
        ...baseTl,
        audio_tracks: [
          ...baseTl.audio_tracks,
          { id: 't2', node_id: 'a2', track_type: 'bgm' as const, offset_ms: 0, volume: 0.35, loop: true },
        ],
      },
    }
    const localAppendOp: CanvasOp = {
      op: 'set_timeline',
      timeline: {
        ...baseTl,
        audio_tracks: [
          ...baseTl.audio_tracks,
          { id: 't3', node_id: 'a3', track_type: 'sfx' as const, offset_ms: 0, volume: 1, loop: false },
        ],
      },
    }
    const merged = replayOpsOnServer(serverConcurrent, [localAppendOp], base)
    expect(merged.canAutoReplay).toBe(true)
    expect(merged.replayedCanvas.timeline?.audio_tracks.map((t) => t.id)).toEqual(['t1', 't2', 't3'])

    // 2) 服务端已删除目标音频节点 a3 → 纯追加被 dropped
    const serverDeletedAudio = {
      ...serverConcurrent,
      nodes: serverConcurrent.nodes.filter((n) => n.id !== 'a3'),
    }
    const dropped = replayOpsOnServer(serverDeletedAudio, [localAppendOp], base)
    expect(dropped.canAutoReplay).toBe(false)
    expect(dropped.droppedOps).toHaveLength(1)

    // 3) 服务端已满 50 条音轨 → 合并超限报冲突
    const fullServer = {
      ...cloneCanvas(base),
      revision: 3,
      timeline: {
        ...baseTl,
        audio_tracks: Array.from({ length: MAX_TIMELINE_AUDIO_TRACKS }, (_, idx) => ({
          id: `full-${idx}`, node_id: 'a1', track_type: 'bgm' as const, offset_ms: 0, volume: 0.35,
        })),
      },
    }
    const overflowed = replayOpsOnServer(fullServer, [localAppendOp], base)
    expect(overflowed.canAutoReplay).toBe(false)
    expect(overflowed.conflicts).toHaveLength(1)

    // 4) 服务端已修改时间线且本地同时改了 clips → 报冲突，绝不静默覆盖服务端！
    const localEditClipsOp: CanvasOp = {
      op: 'set_timeline',
      timeline: { clips: [], audio_tracks: baseTl.audio_tracks, subtitles: [] },
    }
    const conflicted = replayOpsOnServer(serverConcurrent, [localEditClipsOp], base)
    expect(conflicted.canAutoReplay).toBe(false)
    expect(conflicted.conflicts).toHaveLength(1)
    expect(conflicted.replayedCanvas.timeline?.audio_tracks.map((t) => t.id)).toEqual(['t1', 't2'])
  })
})

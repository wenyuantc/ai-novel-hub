import { describe, expect, it } from 'vitest'
import type { AIConfig, Task } from '../../../api/types'
import { resolveLipSyncModelConfig, type CanvasModelBinding } from './canvasModels'
import { allowedTypesForPort, extractWorkflowGraph } from './layout'
import {
  cloneLipSyncSettings,
  cloneNodeSettings,
  collectReadyVideoClips,
  edgeRoleLabel,
  outputKind,
  validateConnection,
  validateEdgeRole,
} from './model'
import { canFollowCanvasTask, isCurrentCanvasTask, matchTaskToNodeIds } from './taskState'
import type { CanvasEdge, CanvasNode } from './types'

function makeNode(overrides: Partial<CanvasNode> & Pick<CanvasNode, 'id' | 'type'>): CanvasNode {
  return {
    canvas_id: 1,
    x: 0,
    y: 0,
    width: null,
    height: null,
    group_id: null,
    ref_type: null,
    ref_id: null,
    text: '',
    settings: {},
    current_result_id: null,
    current_result: null,
    latest_result: null,
    result_count: 0,
    reference: null,
    is_stale: false,
    created_at: '2026-12-03T00:00:00Z',
    updated_at: '2026-12-03T00:00:00Z',
    ...overrides,
  }
}

function makeConfig(
  overrides: Partial<AIConfig> & Pick<AIConfig, 'id' | 'model_type' | 'model'>,
): AIConfig {
  return {
    name: overrides.model,
    provider: 'kling',
    base_url: 'https://api.klingai.com',
    api_key_masked: 'ak-****',
    is_default: false,
    thinking_level: 'off',
    context_window_k: null,
    max_output_k: null,
    instance_key: `inst-${overrides.id}`,
    created_at: '2026-12-03T00:00:00Z',
    updated_at: '2026-12-03T00:00:00Z',
    ...overrides,
  }
}

describe('画布后配音对口型纯逻辑与契约', () => {
  it('允许普通 video -> video (default) 并限制源视频与音轨各至多 1 条且禁止环路', () => {
    const v1 = makeNode({ id: 'v1', type: 'video' })
    const v2 = makeNode({ id: 'v2', type: 'video' })
    const v3 = makeNode({ id: 'v3', type: 'video', settings: { video_mode: 'lip_sync' } })
    const a1 = makeNode({ id: 'a1', type: 'audio' })
    const a2 = makeNode({ id: 'a2', type: 'audio' })
    const nodes = [v1, v2, v3, a1, a2]
    const byId = new Map(nodes.map((n) => [n.id, n]))

    expect(outputKind(v1)).toBe('video')
    expect(edgeRoleLabel('default', 'video', 'video')).toBe('源视频')
    expect(allowedTypesForPort(v1, 'source')).toEqual(['video'])
    expect(allowedTypesForPort(v3, 'target')).toContain('video')

    // 首条普通 video -> video 合法
    expect(validateConnection(nodes, [], 'v1', 'v3', 'default').ok).toBe(true)
    // 禁止给 video -> video 指定非 default 角色
    expect(validateConnection(nodes, [], 'v1', 'v3', 'first_frame').ok).toBe(false)
    expect(validateConnection(nodes, [], 'v1', 'v3', 'audio').ok).toBe(false)

    // 已有 1 条普通源视频后，拒绝第 2 条普通源视频
    const edgesWithV1: CanvasEdge[] = [{ source_id: 'v1', target_id: 'v3', role: 'default' }]
    expect(validateConnection(nodes, edgesWithV1, 'v2', 'v3', 'default').ok).toBe(false)
    expect(validateEdgeRole(v2, v3, 'default', edgesWithV1, undefined, byId).ok).toBe(false)

    // 同一节点允许再接 1 条配音音频，拒绝第 2 条音频
    expect(validateConnection(nodes, edgesWithV1, 'a1', 'v3', 'audio').ok).toBe(true)
    const edgesWithV1A1: CanvasEdge[] = [...edgesWithV1, { source_id: 'a1', target_id: 'v3', role: 'audio' }]
    expect(validateConnection(nodes, edgesWithV1A1, 'a2', 'v3', 'audio').ok).toBe(false)

    // 禁止 video 环路
    expect(validateConnection(nodes, edgesWithV1, 'v3', 'v1', 'default').ok).toBe(false)
  })

  it('cloneLipSyncSettings / cloneNodeSettings 与工作流导出深拷贝 lip_sync 且剥离 ai_config_id', () => {
    const src = {
      video_mode: 'lip_sync' as const,
      generate_audio: false,
      ai_config_id: 99,
      lip_sync: {
        face_box: { x: 0.2, y: 0.1, w: 0.4, h: 0.5 },
        start_ms: 500,
        end_ms: 4500,
        sync_mode: 'loop' as const,
      },
    }
    const clonedLipSync = cloneLipSyncSettings(src.lip_sync)
    expect(clonedLipSync).toEqual(src.lip_sync)
    clonedLipSync!.face_box!.x = 0.9
    expect(src.lip_sync.face_box.x).toBe(0.2)

    const clonedNodeSettings = cloneNodeSettings(src)
    expect(clonedNodeSettings.video_mode).toBe('lip_sync')
    expect(clonedNodeSettings.generate_audio).toBe(false)
    expect(clonedNodeSettings.lip_sync).toEqual(src.lip_sync)
    clonedNodeSettings.lip_sync!.face_box!.w = 0.1
    expect(src.lip_sync.face_box.w).toBe(0.4)

    const v1 = makeNode({ id: 'v1', type: 'video', x: 0, y: 0 })
    const v2 = makeNode({ id: 'v2', type: 'video', x: 320, y: 0, settings: src })
    const wf = extractWorkflowGraph([v1, v2], [{ source_id: 'v1', target_id: 'v2', role: 'default' }], [], new Set(['v1', 'v2']))
    expect(wf).not.toBeNull()
    const exportedV2 = wf!.graph.nodes.find((n) => n.settings?.video_mode === 'lip_sync')
    expect(exportedV2).toBeDefined()
    expect(exportedV2?.settings?.ai_config_id).toBeUndefined()
    expect(exportedV2?.settings?.generate_audio).toBe(false)
    expect(exportedV2?.settings?.lip_sync).toEqual(src.lip_sync)
    exportedV2!.settings!.lip_sync!.face_box!.y = 0.8
    expect(src.lip_sync.face_box.y).toBe(0.1)
  })

  it('resolveLipSyncModelConfig 仅接受 lip_sync 配置，绝不误用普通 video 模型且阻止未就绪静默回退', () => {
    const configs: AIConfig[] = [
      makeConfig({ id: 20, model_type: 'video', provider: 'openai_compat', model: 'seedance-1', is_default: true }),
      makeConfig({ id: 40, model_type: 'lip_sync', provider: 'kling', model: 'kling-lip-sync', is_default: true }),
      makeConfig({ id: 41, model_type: 'lip_sync', provider: 'sync', model: 'lipsync-2' }),
    ]
    const readyBinding: CanvasModelBinding = {
      ready: true,
      unavailable: [],
      configFor: (type) => (type === 'lip_sync' ? 41 : null),
      instanceFor: (type) => (type === 'lip_sync' ? 'inst-41' : undefined),
    }

    // 拒绝非 lip_sync 配置
    const wrongType = resolveLipSyncModelConfig(20, readyBinding, configs)
    expect(wrongType.ok).toBe(false)

    // 显式选择 lip_sync 优先
    expect(resolveLipSyncModelConfig(40, readyBinding, configs)).toEqual({
      ok: true,
      source: 'node',
      aiConfigId: 40,
      expectedInstanceKey: 'inst-40',
    })

    // 未显式指定时走画布顶部 lip_sync 槽位
    expect(resolveLipSyncModelConfig(null, readyBinding, configs)).toEqual({
      ok: true,
      source: 'canvas',
      aiConfigId: 41,
      expectedInstanceKey: 'inst-41',
    })

    // 偏好保存中或未就绪时禁止静默回退默认
    const pendingBinding: CanvasModelBinding = {
      ready: false,
      saving: true,
      unavailable: [],
      configFor: () => undefined,
    }
    expect(resolveLipSyncModelConfig(null, pendingBinding, configs).ok).toBe(false)
  })

  it('collectReadyVideoClips 在下游对口型视频就绪时自动排除被消费的上游无声视频', () => {
    const readyResult = (id: number, nodeId: string, mediaId: string) => ({
      id,
      node_id: nodeId,
      kind: 'video' as const,
      status: 'ready' as const,
      source: 'generated' as const,
      text: '',
      media_object_id: mediaId,
      poster_object_id: null,
      duration_ms: 5000,
      params: {},
      error_message: '',
      task_id: null,
      job_id: null,
      created_at: '2026-12-03T00:00:00Z',
      updated_at: '2026-12-03T00:00:00Z',
    })
    const upstream = makeNode({
      id: 'v-src',
      type: 'video',
      x: 0,
      y: 0,
      current_result_id: 1,
      current_result: readyResult(1, 'v-src', 'm-src'),
    })
    const downstreamReady = makeNode({
      id: 'v-lip',
      type: 'video',
      x: 320,
      y: 0,
      settings: { video_mode: 'lip_sync' },
      current_result_id: 2,
      current_result: readyResult(2, 'v-lip', 'm-lip'),
    })
    const downstreamPending = makeNode({
      id: 'v-lip',
      type: 'video',
      x: 320,
      y: 0,
      settings: { video_mode: 'lip_sync' },
    })
    const edges: CanvasEdge[] = [{ source_id: 'v-src', target_id: 'v-lip', role: 'default' }]

    expect(collectReadyVideoClips([upstream, downstreamReady], edges).map((c) => c.node_id)).toEqual(['v-lip'])
    expect(collectReadyVideoClips([upstream, downstreamPending], edges).map((c) => c.node_id)).toEqual(['v-src'])
  })

  it('taskState 正确识别 drama.canvas_lip_sync 权限、作用域与目标/来源三节点占用', () => {
    const task: Pick<Task, 'id' | 'kind' | 'plugin_scope'> = {
      id: 88,
      kind: 'drama.canvas_lip_sync',
      plugin_scope: { series_id: 5, canvas_id: 12 },
    }
    expect(isCurrentCanvasTask(task, 5, 12)).toBe(true)
    expect(isCurrentCanvasTask(task, 5, 13)).toBe(false)
    expect(canFollowCanvasTask(task, { canEdit: true, canUseAI: true })).toBe(true)
    expect(canFollowCanvasTask(task, { canEdit: true, canUseAI: false })).toBe(false)
    expect(canFollowCanvasTask(task, { canEdit: false, canUseAI: true })).toBe(false)

    const nodes = [
      makeNode({ id: 'v-src', type: 'video' }),
      makeNode({ id: 'a-src', type: 'audio' }),
      makeNode({
        id: 'v-dst',
        type: 'video',
        latest_result: {
          id: 99,
          node_id: 'v-dst',
          kind: 'video',
          status: 'generating',
          source: 'edited',
          text: '',
          media_object_id: null,
          poster_object_id: null,
          duration_ms: null,
          params: {
            fingerprint_kind: 'lip_sync',
            source_video_node_id: 'v-src',
            source_audio_node_id: 'a-src',
          },
          error_message: '',
          task_id: 88,
          job_id: null,
          created_at: '2026-12-03T00:00:00Z',
          updated_at: '2026-12-03T00:00:00Z',
        },
      }),
    ]
    expect(matchTaskToNodeIds(task, nodes)).toEqual(['v-dst', 'v-src', 'a-src'])
  })
})

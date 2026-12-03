import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task, User } from '../../../api/types'
import { useAuthStore } from '../../../stores/auth'
import { canvasApi } from './api'
import type { CanvasCommentCreateRequest, CanvasVideoEraseRequest } from './types'

const actor: User = {
  id: 31, username: '作者', created_at: '2026-12-01T00:00:00Z', is_admin: false,
  is_super_admin: false, effective_permissions: [], authorization_revision: 1, roles: [],
}
const originalAuth = useAuthStore.getState()
const task: Task = {
  id: 42, task_key: '11111111-1111-4111-8111-111111111111', kind: 'drama.canvas_video_erase',
  status: 'queued', title: '视频擦除', project_id: 1, chapter_id: null,
  plugin_scope: { series_id: 5, canvas_id: 9 }, progress: 0, stage: '等待处理', error: '',
  retry_of_id: null, character_id: null, analysis_id: null, outline_id: null,
  checkpoint: null, step_cursor: 0, queue_position: 0,
  created_at: '2026-12-01T00:00:00Z', started_at: null, finished_at: null,
}

beforeEach(() => useAuthStore.setState({ user: actor, status: 'authenticated' }))
afterEach(() => {
  useAuthStore.setState(originalAuth)
  vi.unstubAllGlobals()
})

describe('字幕导出与视频擦除API契约', () => {
  it('能力查询使用当前画布URL并保留Cookie会话', async () => {
    const capabilities = { ffmpeg_delogo: true, deployment_external_api: false, supports_openai_compat_config: true }
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(capabilities))
    vi.stubGlobal('fetch', fetch)
    expect(await canvasApi.videoEraseCapabilities(9)).toEqual(capabilities)
    expect(fetch.mock.calls[0][0]).toBe('/api/v1/plugins/drama/canvases/9/video-erase/capabilities')
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'GET', credentials: 'include' })
  })

  it('擦除POST发送完整区域、时间和配置参数并返回实际TaskOut', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(task, { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    const body: CanvasVideoEraseRequest = {
      mode: 'external_api', regions: [{ x: 0.1, y: 0.7, w: 0.8, h: 0.2 }], result_id: 7,
      output_mode: 'new_node', start_ms: 100, end_ms: 900, ai_config_id: 3,
      expected_config_instance_key: '22222222-2222-4222-8222-222222222222', mask_data_url: null,
    }
    const result = await canvasApi.eraseVideo(9, 'video-node', body, () => true)
    expect(result).toEqual(task)
    expect(result.task_key).toBe(task.task_key)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('/api/v1/plugins/drama/canvases/9/nodes/video-node/erase-video')
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' })
    expect(init?.headers).toMatchObject({
      'X-Editor-Actor-Id': '31', 'X-Editor-Actor-Created-At': actor.created_at,
    })
    expect(JSON.parse(String(init?.body))).toEqual(body)
  })

  it('作用域已失效时阻止擦除出站，响应期间失效则不交付旧Task', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(task, { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    const body = { regions: [{ x: 0, y: 0, w: 1, h: 1 }] }
    await expect(canvasApi.eraseVideo(9, 'node', body, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
    let current = true
    fetch.mockImplementation(async () => {
      current = false
      return Response.json(task, { status: 202 })
    })
    await expect(canvasApi.eraseVideo(9, 'node', body, () => current)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('字幕导出保留省略继承、显式空数组与null请求语义', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(task, { status: 202 }))
    vi.stubGlobal('fetch', fetch)
    await canvasApi.createExport(9, {})
    await canvasApi.createExport(9, { subtitles: [] })
    await canvasApi.createExport(9, { subtitles: null, clips: null, audio_tracks: null, resolution: null, aspect_ratio: null })
    expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      ['/api/v1/plugins/drama/canvases/9/exports', {}],
      ['/api/v1/plugins/drama/canvases/9/exports', { subtitles: [] }],
      ['/api/v1/plugins/drama/canvases/9/exports', {
        subtitles: null, clips: null, audio_tracks: null, resolution: null, aspect_ratio: null,
      }],
    ])
  })
})


describe('五个审片批注API与身份守卫', () => {
  it('列表使用状态、类型和节点查询参数，并传递中止信号', async () => {
    const listing = { items: [], unresolved_count: 2, total_count: 5 }
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(listing))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    expect(await canvasApi.listComments(9, { status: 'unresolved', target_type: 'video', node_id: 'node-1' },
      { signal, isCurrent: () => true })).toEqual(listing)
    expect(fetch.mock.calls[0][0]).toBe('/api/v1/plugins/drama/canvases/9/comments?status=unresolved&target_type=video&node_id=node-1')
    expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: 'include', method: 'GET', signal })
  })

  it('创建、回复、解决和删除均使用正确路径、请求体和跨标签页身份头', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, options) =>
      options?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ id: 17 }))
    vi.stubGlobal('fetch', fetch)
    const create: CanvasCommentCreateRequest = { target_type: 'video', node_id: 'video-1', result_id: 8,
      timecode_ms: 2400, anchor_x: 0.25, anchor_y: 0.75, body: '慢一点\n保留停顿',
      operation_id: '12345678-1234-4234-8234-123456789012' }
    await canvasApi.createComment(9, create, () => true)
    await canvasApi.createCommentReply(9, 17, { body: '已调整', operation_id: '23456789-1234-4234-8234-123456789012' })
    await canvasApi.patchComment(9, 17, { resolved: true })
    expect(await canvasApi.deleteComment(9, 17)).toBeUndefined()
    expect(fetch.mock.calls.map(([url, options]) => [url, options?.method, options?.body ? JSON.parse(String(options.body)) : null])).toEqual([
      ['/api/v1/plugins/drama/canvases/9/comments', 'POST', create],
      ['/api/v1/plugins/drama/canvases/9/comments/17/replies', 'POST', {
        body: '已调整', operation_id: '23456789-1234-4234-8234-123456789012',
      }],
      ['/api/v1/plugins/drama/canvases/9/comments/17', 'PATCH', { resolved: true }],
      ['/api/v1/plugins/drama/canvases/9/comments/17', 'DELETE', null],
    ])
    for (const [, options] of fetch.mock.calls) {
      expect(options).toMatchObject({ credentials: 'include', headers: {
        'X-Editor-Actor-Id': String(actor.id), 'X-Editor-Actor-Created-At': actor.created_at,
      } })
    }
  })

  it('列表作用域或信号已失效时不出站，迟到响应不交付旧批注内容', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ items: [] }))
    vi.stubGlobal('fetch', fetch)
    await expect(canvasApi.listComments(9, {}, { isCurrent: () => false })).rejects.toMatchObject({ name: 'AbortError' })
    const abort = new AbortController()
    abort.abort()
    await expect(canvasApi.listComments(9, {}, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
    let current = true
    fetch.mockImplementation(async () => {
      current = false
      return Response.json({ items: [{ body: '旧账号私有批注' }], total_count: 1, unresolved_count: 1 })
    })
    await expect(canvasApi.listComments(9, {}, { isCurrent: () => current })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('批注写入支持撤权/离页作用域守卫，保留409幂等冲突码', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      detail: '该操作标识已用于另一条批注', code: 'canvas_comment_operation_conflict',
    }, { status: 409 }))
    vi.stubGlobal('fetch', fetch)
    const body: CanvasCommentCreateRequest = { target_type: 'canvas', anchor_x: 0, anchor_y: 0, body: '备注' }
    await expect(canvasApi.createComment(9, body, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(canvasApi.createCommentReply(9, 1, { body: '答复' }, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(canvasApi.patchComment(9, 1, { resolved: true }, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(canvasApi.deleteComment(9, 1, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
    await expect(canvasApi.createComment(9, body)).rejects.toMatchObject({
      status: 409, body: { code: 'canvas_comment_operation_conflict' },
    })
  })
})

describe('画布四类模型偏好API与身份守卫', () => {
  it('读取与部分更新携带身份头和expected_instances，清空发送显式null', async () => {
    const models = {
      text: 1, image: null, video: 3, audio: 4,
      instances: { text: '11111111-1111-4111-8111-111111111111', image: null, video: null, audio: null },
    }
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(models))
    vi.stubGlobal('fetch', fetch)

    expect(await canvasApi.getModels(9, () => true)).toEqual(models)
    await canvasApi.setModel(9, 'audio', 4, () => true, '22222222-2222-4222-8222-222222222222')
    await canvasApi.setModel(9, 'image', null, () => true)

    expect(fetch.mock.calls.map(([url, init]) => [
      url, init?.method, init?.body ? JSON.parse(String(init.body)) : null,
    ])).toEqual([
      ['/api/v1/plugins/drama/canvases/9/models', 'GET', null],
      ['/api/v1/plugins/drama/canvases/9/models', 'PATCH', {
        audio: 4, expected_instances: { audio: '22222222-2222-4222-8222-222222222222' },
      }],
      ['/api/v1/plugins/drama/canvases/9/models', 'PATCH', { image: null }],
    ])
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({
        credentials: 'include',
        headers: { 'X-Editor-Actor-Id': String(actor.id), 'X-Editor-Actor-Created-At': actor.created_at },
      })
    }
  })

  it('作用域失效时阻止模型偏好读写出站', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}))
    vi.stubGlobal('fetch', fetch)
    await expect(canvasApi.getModels(9, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(canvasApi.setModel(9, 'text', 1, () => false)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uploadStage3DRender 通过 FormData 上传 PNG 与 meta 并遵守作用域守卫', async () => {
    const mockOut = { canvas: { id: 9, revision: 2 }, node: { id: 's3d' }, result: { id: 10, source: 'rendered' } }
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(mockOut, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    const meta = {
      camera_id: 'cam-ots',
      channel: 'clay' as const,
      output_mode: 'current_node' as const,
      rendered_scene_fingerprint: 'be32e70c1d87d0762836aace',
      expected_revision: 1,
      spatial_summary: { camera_angle_hint: 'eye_level' as const, visible_actors: [], prop_count: 2 },
    }
    const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    await expect(canvasApi.uploadStage3DRender(9, 's3d', blob, meta, () => false)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetch).not.toHaveBeenCalled()

    const out = await canvasApi.uploadStage3DRender(9, 's3d', blob, meta, () => true)
    expect(out).toEqual(mockOut)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('/api/v1/plugins/drama/canvases/9/nodes/s3d/stage3d-render')
    expect(init?.method).toBe('POST')
    const sentForm = init?.body as FormData
    expect(sentForm).toBeInstanceOf(FormData)
    expect(JSON.parse(String(sentForm.get('meta')))).toEqual(meta)
  })
})

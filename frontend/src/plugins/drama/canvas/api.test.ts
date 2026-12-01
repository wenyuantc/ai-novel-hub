import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task, User } from '../../../api/types'
import { useAuthStore } from '../../../stores/auth'
import { canvasApi } from './api'
import type { CanvasVideoEraseRequest } from './types'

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

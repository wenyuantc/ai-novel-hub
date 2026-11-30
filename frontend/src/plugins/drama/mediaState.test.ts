import { describe, expect, it } from 'vitest'
import { selectedVideos, videoState, orderedSelectedShots, videoEstimate, isCurrentDramaTask } from './mediaState'
import type { ShotVideo } from './mediaApi'
import type { Shot } from './shots'

const version = (id: number, shot: number, status: ShotVideo['status'], selected = false) =>
  ({ id, shot_id: shot, status, media_object_id: status === 'ready' ? 'video' : null, is_selected: selected }) as ShotVideo

describe('媒体制作的数据选择', () => {
  it('展示每条分镜持久状态，选定版本用于成片，失败版本保留原因不冒充可用', () => {
    const rows = [version(1, 1, 'ready', true), version(2, 1, 'failed'), version(3, 2, 'generating')]
    expect(selectedVideos(rows).get(1)?.id).toBe(1)
    expect(videoState(rows.filter((row) => row.shot_id === 1))).toBe('failed')
    expect(videoState(rows.filter((row) => row.shot_id === 2))).toBe('generating')
    expect(videoState([])).toBe('none')
    expect(selectedVideos([version(8, 3, 'failed', true)]).has(3)).toBe(false)
  })
  it('只导出仍存在的已勾选镜头，保留用户调整后的拼接顺序', () => {
    const shots = [{ id: 1 }, { id: 2 }, { id: 3 }] as Shot[]
    expect(orderedSelectedShots(shots, [3, 1, 99, 3]).map((shot) => shot.id)).toEqual([3, 1])
  })
  it('按视频秒数和当前单价估算，区分未定价与作者付费', () => {
    expect(videoEstimate(null, 12, 'owner')).toBe('由作者付费')
    expect(videoEstimate(null, 12, 'own')).toContain('未定价')
    expect(videoEstimate({ currency: 'CNY', per_video_second: '0.25', input_per_million: null, output_per_million: null, per_image: null }, 12, 'own')).toContain('3.0000 CNY')
  })
})


it('跨午夜的空闲时段按定价时区估算，时段之外恢复高峰价', () => {
  const price = {currency:'CNY' as const,per_video_second:'0.5',input_per_million:null,output_per_million:null,per_image:null,
    off_peak:{timezone:'Asia/Shanghai',start:'23:00',end:'07:00',per_video_second:'0.1',input_per_million:null,output_per_million:null,per_image:null}}
  expect(videoEstimate(price,10,'own',new Date('2026-11-28T16:00:00Z'))).toContain('1.0000 CNY（按当前空闲价')
  expect(videoEstimate(price,10,'own',new Date('2026-11-28T07:00:00Z'))).toContain('5.0000 CNY（按当前高峰价')
})


it('刷新重连按插件通用作用域准确定位剧与集，不把其他任务或旧记录挂到当前页面', () => {
  expect(isCurrentDramaTask({kind:'drama.video',plugin_scope:{series_id:4,episode_id:7}},4,7)).toBe(true)
  expect(isCurrentDramaTask({kind:'drama.merge',plugin_scope:{series_id:4,episode_id:7}},4,7)).toBe(true)
  expect(isCurrentDramaTask({kind:'drama.image',plugin_scope:{series_id:4}},4)).toBe(true)
  expect(isCurrentDramaTask({kind:'drama.image',plugin_scope:{series_id:4,episode_id:7}},4)).toBe(false)
  expect(isCurrentDramaTask({kind:'drama.video',plugin_scope:{series_id:4,episode_id:8}},4,7)).toBe(false)
  expect(isCurrentDramaTask({kind:'drama.video',plugin_scope:{series_id:5,episode_id:7}},4,7)).toBe(false)
  expect(isCurrentDramaTask({kind:'chapter.generate',plugin_scope:{series_id:4,episode_id:7}},4,7)).toBe(false)
  expect(isCurrentDramaTask({kind:'drama.canvas',plugin_scope:{series_id:4,canvas_id:2}},4)).toBe(false)
  expect(isCurrentDramaTask({kind:'drama.video'},4,7)).toBe(false)
})

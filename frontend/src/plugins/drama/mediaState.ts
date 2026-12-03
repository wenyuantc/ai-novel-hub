import type { Task } from '../../api/types'
import type { UsageModelPrice } from '../../api/aiUsage'
import type { AIModelSource } from '../../utils/projectAccess'
import type { ShotVideo, VideoStatus } from './mediaApi'
import type { Shot } from './shots'

export const VIDEO_LABEL: Record<VideoStatus | 'none', string> = {
  none: '未生成', pending: '等待生成', generating: '生成中', ready: '已完成', failed: '失败', cancelled: '已取消',
}
export function videoState(versions: readonly ShotVideo[]): VideoStatus | 'none' {
  const active = versions.find((row) => row.status === 'pending' || row.status === 'generating')
  return active?.status ?? [...versions].sort((a, b) => b.id - a.id)[0]?.status ?? 'none'
}
export function selectedVideos(versions: readonly ShotVideo[]) {
  return new Map(versions.filter((row) => row.is_selected && row.status === 'ready' && row.media_object_id).map((row) => [row.shot_id, row]))
}
export function orderedSelectedShots(shots: readonly Shot[], order: readonly number[]) {
  const catalog = new Map(shots.map((shot) => [shot.id, shot]))
  return [...new Set(order)].flatMap((id) => catalog.has(id) ? [catalog.get(id)!] : [])
}
function offPeak(price: UsageModelPrice, now: Date) {
  const scheduled = price.off_peak
  if (!scheduled) return false
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: scheduled.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const value = parts.find((part) => part.type === 'hour')!.value + ':' + parts.find((part) => part.type === 'minute')!.value
  return [scheduled, ...(scheduled.additional_windows ?? [])].some(({ start, end }) => start < end ? value >= start && value < end : value >= start || value < end)
}
export function videoEstimate(price: UsageModelPrice | null | undefined, seconds: number, source: AIModelSource, now = new Date()) {
  if (source === 'owner') return '由作者付费'
  if (!price) return '未定价，以实际用量为准'
  const rate = offPeak(price, now) ? price.off_peak?.per_video_second : price.per_video_second
  if (rate == null) return '未定价，以实际用量为准'
  const total = Number(rate) * seconds
  return Number.isFinite(total) ? `${total.toFixed(4)} ${price.currency}（按当前${price.off_peak ? offPeak(price, now) ? '空闲价' : '高峰价' : '固定单价'}估算）` : '未定价，以实际用量为准'
}

/** 插件任务作用域只从服务端投影读取，不按标题或整数任务 ID 推断。画布任务由画布页独立接管。 */
export function isCurrentDramaTask(task: Pick<Task, 'kind' | 'plugin_scope'>, seriesId: number, episodeId?: number) {
  const scope = task.plugin_scope
  return task.kind.startsWith('drama.') && !task.kind.startsWith('drama.canvas') && scope?.series_id === seriesId &&
    (episodeId === undefined ? scope.episode_id == null : scope.episode_id === episodeId)
}

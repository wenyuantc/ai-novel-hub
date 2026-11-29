import { api, rawRequest } from '../../api/client'
import { receiveAttachment } from '../../api/exports'
import { dramaActorRequest, dramaWrite } from './write'

export type VideoStatus = 'pending' | 'generating' | 'ready' | 'failed' | 'cancelled'
export interface ShotVideo {
  id: number
  shot_id: number
  status: VideoStatus
  media_object_id: string | null
  poster_object_id: string | null
  duration_ms: number | null
  params: Record<string, unknown>
  error_message: string
  is_selected: boolean
  created_at: string
}
export interface Reference {
  image_id: number
  media_object_id: string
  name: string
  number: number
  owner_type: 'look' | 'scene' | 'prop'
  owner_id: number
}
export interface MissingReference {
  name: string
  owner_type: 'look' | 'scene' | 'prop'
  owner_id: number
}
export interface ShotReferences {
  references: Reference[]
  missing: MissingReference[]
  dropped: Reference[]
  prompt: string
  max_reference_images: number | null
}
export interface DramaExport {
  id: number
  episode_id: number
  status: 'pending' | 'processing' | 'ready' | 'failed'
  shot_video_ids: number[]
  media_object_id: string | null
  duration_ms: number | null
  error_message: string
  created_at: string
}
const base = '/plugins/drama'
export const dramaMediaApi = {
  references: (id: number, configId?: number | null, isCurrent?: () => boolean) =>
    dramaActorRequest<ShotReferences>(`${base}/shots/${id}/references`, { query: { ai_config_id: configId }, isCurrent }),
  videos: (eid: number) => api.get<ShotVideo[]>(`${base}/episodes/${eid}/videos`),
  selectVideo: (id: number) => dramaWrite<ShotVideo>(`${base}/shot-videos/${id}`, { method: 'PATCH', body: { is_selected: true } }),
  deleteVideo: (id: number) => dramaWrite<void>(`${base}/shot-videos/${id}`, { method: 'DELETE' }),
  exports: (eid: number) => api.get<DramaExport[]>(`${base}/episodes/${eid}/exports`),
  deleteExport: (id: number) => dramaWrite<void>(`${base}/exports/${id}`, { method: 'DELETE' }),
  download: async (objectId: string, isCurrent: () => boolean) => {
    if (!isCurrent()) return
    const response = await rawRequest('/media/' + encodeURIComponent(objectId), { query: { download: 1 }, isCurrent })
    await receiveAttachment(response, '短剧成片.mp4', { isCurrent })
  },
}

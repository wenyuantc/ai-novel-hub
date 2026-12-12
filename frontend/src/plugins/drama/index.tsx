import { VideoCameraOutlined } from '@ant-design/icons'
import type { FeaturePlugin } from '../types'

export const dramaPlugin: FeaturePlugin = {
  id: 'drama',
  tasks: {
    'drama.image': { label: '生成素材图片', collaboratorStream: true },
    'drama.video': { label: '生成分镜视频', collaboratorStream: true },
    'drama.merge': { label: '拼接导出成片', collaboratorStream: false },
    'drama.rewrite': { label: '改写短剧剧本', collaboratorStream: true },
    'drama.extract': { label: '提取短剧素材', collaboratorStream: true },
    'drama.storyboard': { label: '拆解短剧分镜', collaboratorStream: true },
    'drama.prompts': { label: '生成短剧提示词', collaboratorStream: true },
    'drama.canvas': { label: '画布节点生成', collaboratorStream: true },
    'drama.canvas_lip_sync': { label: '画布视频对口型', collaboratorStream: true },
    'drama.canvas_video_enhance': { label: '画布视频画质增强', collaboratorStream: true },
  },
  project: [
    {
      path: 'drama',
      nav: { group: '改编', label: '短剧', icon: <VideoCameraOutlined /> },
      load: () => import('./pages/SeriesList'),
    },
    { path: 'drama/:sid', load: () => import('./pages/SeriesDetail') },
    { path: 'drama/:sid/episodes/:eid', load: () => import('./pages/EpisodeWorkbench') },
    { path: 'drama/:sid/canvas/:cid', load: () => import('./canvas/CanvasPage') },
  ],
}

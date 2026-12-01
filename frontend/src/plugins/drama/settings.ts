import { usePluginSettings } from '../settings'

export interface DramaSettings {
  max_series_per_project: number
  max_episodes_per_series: number
  max_source_chapters_per_episode: number
  max_episode_source_chars: number
  max_shots_per_episode: number
  shot_duration_min_seconds: number
  shot_duration_max_seconds: number
  max_images_per_asset: number
  max_videos_per_shot: number
  max_batch_image_targets: number
  max_batch_video_shots: number
  max_batch_prompt_targets: number
  max_canvases_per_series: number
  max_nodes_per_canvas: number
  max_groups_per_canvas: number
  max_results_per_node: number
  max_comments_per_canvas: number
  max_workflows_per_user: number
}

export const DEFAULT_DRAMA_SETTINGS: DramaSettings = {
  max_series_per_project: 20,
  max_episodes_per_series: 200,
  max_source_chapters_per_episode: 20,
  max_episode_source_chars: 60_000,
  max_shots_per_episode: 200,
  shot_duration_min_seconds: 2,
  shot_duration_max_seconds: 30,
  max_images_per_asset: 10,
  max_videos_per_shot: 10,
  max_batch_image_targets: 30,
  max_batch_video_shots: 30,
  max_batch_prompt_targets: 200,
  max_canvases_per_series: 10,
  max_nodes_per_canvas: 300,
  max_groups_per_canvas: 50,
  max_results_per_node: 24,
  max_comments_per_canvas: 1000,
  max_workflows_per_user: 100,
}

export function useDramaSettings(): DramaSettings {
  return usePluginSettings('drama', DEFAULT_DRAMA_SETTINGS)
}

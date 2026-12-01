import type { DramaAssets, ImageOwner, ImageTarget } from './assetTypes'
import { DEFAULT_DRAMA_SETTINGS, type DramaSettings } from './settings'

export const MAX_ASSET_IMAGES = DEFAULT_DRAMA_SETTINGS.max_images_per_asset
export const MAX_BATCH_IMAGES = DEFAULT_DRAMA_SETTINGS.max_batch_image_targets
export const MAX_BATCH_PROMPTS = DEFAULT_DRAMA_SETTINGS.max_batch_prompt_targets

type AssetLimits = Partial<Pick<DramaSettings, 'max_images_per_asset' | 'max_batch_image_targets' | 'max_batch_prompt_targets'>>

export type PromptTargetKind = ImageOwner | 'shot'

export interface PromptTarget {
  type: PromptTargetKind
  id: number
}

export interface TargetPlan {
  targets: ImageTarget[]
  total: number
  truncated: boolean
}

/** 构造单个素材或分镜目标的唯一键，用于按项隔离加载态。 */
export function assetTargetKey(type: PromptTargetKind, id: number): string {
  return `${type}:${id}`
}

function isPromptTargetKind(value: unknown): value is PromptTargetKind {
  return value === 'look' || value === 'scene' || value === 'prop' || value === 'shot'
}

/** 从任务参数中安全提取合法的 targets 列表，用于标识当前正在生成的提示词条目。 */
export function extractTargets(params?: Record<string, unknown>): PromptTarget[] {
  const raw = params?.targets
  if (!Array.isArray(raw)) return []
  const targets: PromptTarget[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (isPromptTargetKind(record.type) && typeof record.id === 'number' && Number.isSafeInteger(record.id) && record.id > 0) {
      targets.push({ type: record.type, id: record.id })
    }
  }
  return targets
}

/** 按「角色造型 → 场景 → 道具」顺序收集提示词目标，missing 仅收集未填写提示词的条目。 */
export function collectPromptTargets(assets: DramaAssets, mode: 'missing' | 'all', limits: AssetLimits = {}): TargetPlan {
  const maximum = limits.max_batch_prompt_targets ?? MAX_BATCH_PROMPTS
  const matched: ImageTarget[] = []
  for (const person of assets.characters) {
    for (const look of person.looks) {
      if (mode === 'all' || !(look.image_prompt ?? '').trim()) matched.push({ type: 'look', id: look.id })
    }
  }
  for (const scene of assets.scenes) {
    if (mode === 'all' || !(scene.image_prompt ?? '').trim()) matched.push({ type: 'scene', id: scene.id })
  }
  for (const prop of assets.props) {
    if (mode === 'all' || !(prop.image_prompt ?? '').trim()) matched.push({ type: 'prop', id: prop.id })
  }
  return {
    targets: matched.slice(0, maximum),
    total: matched.length,
    truncated: matched.length > maximum,
  }
}

function isImageEligible(
  type: ImageOwner,
  item: { id: number; image_count?: number; pending_image_count?: number },
  pendingKeys?: ReadonlySet<string>,
  maximum = MAX_ASSET_IMAGES,
): boolean {
  return (
    (item.image_count ?? 0) < maximum &&
    (item.pending_image_count ?? 0) === 0 &&
    !pendingKeys?.has(assetTargetKey(type, item.id))
  )
}

/** 按「角色造型 → 场景 → 道具」顺序收集可生图目标，按当前图片与批次配额过滤。 */
export function collectImageTargets(
  assets: DramaAssets,
  mode: 'missing' | 'all',
  pendingKeys?: ReadonlySet<string>,
  limits: AssetLimits = {},
): TargetPlan {
  const maximum = limits.max_batch_image_targets ?? MAX_BATCH_IMAGES
  const maxImages = limits.max_images_per_asset ?? MAX_ASSET_IMAGES
  const matched: ImageTarget[] = []
  for (const person of assets.characters) {
    for (const look of person.looks) {
      if (isImageEligible('look', look, pendingKeys, maxImages) && (mode === 'all' || !look.selected_image)) {
        matched.push({ type: 'look', id: look.id })
      }
    }
  }
  for (const scene of assets.scenes) {
    if (isImageEligible('scene', scene, pendingKeys, maxImages) && (mode === 'all' || !scene.selected_image)) {
      matched.push({ type: 'scene', id: scene.id })
    }
  }
  for (const prop of assets.props) {
    if (isImageEligible('prop', prop, pendingKeys, maxImages) && (mode === 'all' || !prop.selected_image)) {
      matched.push({ type: 'prop', id: prop.id })
    }
  }
  return {
    targets: matched.slice(0, maximum),
    total: matched.length,
    truncated: matched.length > maximum,
  }
}

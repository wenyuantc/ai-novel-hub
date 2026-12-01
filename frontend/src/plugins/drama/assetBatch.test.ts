import { describe, expect, it } from 'vitest'
import {
  assetTargetKey,
  collectImageTargets,
  collectPromptTargets,
  extractTargets,
  MAX_BATCH_IMAGES,
  MAX_BATCH_PROMPTS,
} from './assetBatch'
import type { DramaAssets } from './assetTypes'

function sampleAssets(): DramaAssets {
  return {
    characters: [
      {
        id: 1,
        revision: 0,
        name: '夜承渊',
        role: '',
        description: '',
        appearance: '',
        novel_character_id: null,
        novel_character_name: null,
        looks: [
          {
            id: 1,
            revision: 0,
            character_id: 1,
            name: '常服',
            styling: '',
            image_prompt: '已有提示词',
            is_default: true,
            selected_image: {
              id: 10,
              media_object_id: 'obj-1',
              prompt: '',
              status: 'ready',
              error_message: '',
              is_selected: true,
              created_at: '',
            },
            image_count: 1,
            pending_image_count: 0,
            latest_image_error: null,
          },
          {
            id: 2,
            revision: 0,
            character_id: 1,
            name: '礼服',
            styling: '',
            image_prompt: '   ',
            is_default: false,
            selected_image: null,
            image_count: 1,
            pending_image_count: 0,
            latest_image_error: '上次生成失败',
          },
        ],
      },
    ],
    scenes: [
      {
        id: 1,
        revision: 0,
        location: '两仪殿',
        time_of_day: '凌晨',
        description: '',
        lighting: '',
        image_prompt: '',
        novel_world_setting_id: null,
        novel_world_setting_title: null,
        selected_image: null,
        image_count: 0,
        pending_image_count: 1,
        latest_image_error: null,
      },
      {
        id: 2,
        revision: 0,
        location: '两仪殿',
        time_of_day: '清晨',
        description: '',
        lighting: '',
        image_prompt: '已有场景提示词',
        novel_world_setting_id: null,
        novel_world_setting_title: null,
        selected_image: null,
        image_count: 10,
        pending_image_count: 0,
        latest_image_error: null,
      },
    ],
    props: [
      {
        id: 1,
        revision: 0,
        name: '狐皮护膝',
        category: '',
        description: '',
        image_prompt: '',
        selected_image: null,
        image_count: 0,
        pending_image_count: 0,
        latest_image_error: null,
      },
    ],
  }
}

describe('assetBatch', () => {
  it('按类型与编号构造隔离键，避免不同类型同 ID 冲突', () => {
    expect(new Set([assetTargetKey('look', 1), assetTargetKey('scene', 1), assetTargetKey('prop', 1), assetTargetKey('shot', 1)]).size).toBe(4)
  })

  it('安全提取合法的任务 targets 列表', () => {
    expect(extractTargets(undefined)).toEqual([])
    expect(
      extractTargets({
        targets: [
          { type: 'scene', id: 3 },
          { type: 'prop', id: 4 },
          { type: 'invalid', id: 5 },
          { type: 'look', id: 0 },
          null,
        ],
      }),
    ).toEqual([
      { type: 'scene', id: 3 },
      { type: 'prop', id: 4 },
    ])
  })

  it('collectPromptTargets 支持仅收集缺失项和全部项', () => {
    const assets = sampleAssets()
    expect(collectPromptTargets(assets, 'missing')).toEqual({
      targets: [
        { type: 'look', id: 2 },
        { type: 'scene', id: 1 },
        { type: 'prop', id: 1 },
      ],
      total: 3,
      truncated: false,
    })
    expect(collectPromptTargets(assets, 'all')).toEqual({
      targets: [
        { type: 'look', id: 1 },
        { type: 'look', id: 2 },
        { type: 'scene', id: 1 },
        { type: 'scene', id: 2 },
        { type: 'prop', id: 1 },
      ],
      total: 5,
      truncated: false,
    })
  })

  it('collectImageTargets 排除进行中、达上限及本地生成中的项，仅失败过仍视作缺图', () => {
    const assets = sampleAssets()
    expect(collectImageTargets(assets, 'missing')).toEqual({
      targets: [
        { type: 'look', id: 2 },
        { type: 'prop', id: 1 },
      ],
      total: 2,
      truncated: false,
    })
    expect(collectImageTargets(assets, 'missing', new Set([assetTargetKey('prop', 1)]))).toEqual({
      targets: [{ type: 'look', id: 2 }],
      total: 1,
      truncated: false,
    })
    expect(collectImageTargets(assets, 'all')).toEqual({
      targets: [
        { type: 'look', id: 1 },
        { type: 'look', id: 2 },
        { type: 'prop', id: 1 },
      ],
      total: 3,
      truncated: false,
    })
  })

  it('超出后端单次上限时截断并标记 truncated', () => {
    const manyProps = Array.from({ length: MAX_BATCH_PROMPTS + 5 }, (_, index) => ({
      id: index + 1,
      revision: 0,
      name: `道具 ${index + 1}`,
      category: '',
      description: '',
      image_prompt: '',
      selected_image: null,
      image_count: 0,
      pending_image_count: 0,
      latest_image_error: null,
    }))
    const assets: DramaAssets = { characters: [], scenes: [], props: manyProps }
    const promptPlan = collectPromptTargets(assets, 'missing')
    expect(promptPlan.targets).toHaveLength(MAX_BATCH_PROMPTS)
    expect(promptPlan.total).toBe(MAX_BATCH_PROMPTS + 5)
    expect(promptPlan.truncated).toBe(true)

    const imagePlan = collectImageTargets(assets, 'missing')
    expect(imagePlan.targets).toHaveLength(MAX_BATCH_IMAGES)
    expect(imagePlan.total).toBe(MAX_BATCH_PROMPTS + 5)
    expect(imagePlan.truncated).toBe(true)
  })

  it('动态图片保留数和批次容量分别控制资格与截断，调小不改动存量素材', () => {
    const assets = sampleAssets()
    const lower = collectImageTargets(assets, 'all', undefined, { max_images_per_asset: 1 })
    expect(lower.targets).toEqual([{ type: 'prop', id: 1 }])
    const raised = collectImageTargets(assets, 'all', undefined, { max_images_per_asset: 11, max_batch_image_targets: 2 })
    expect(raised.targets).toEqual([{ type: 'look', id: 1 }, { type: 'look', id: 2 }])
    expect(raised.total).toBe(4)
    expect(raised.truncated).toBe(true)
    expect(assets.scenes[1].image_count).toBe(10)
  })

  it('提示词与生图批次上限可分别超过或低于旧默认值', () => {
    const assets = sampleAssets()
    expect(collectPromptTargets(assets, 'all', { max_batch_prompt_targets: 2 })).toEqual({
      targets: [{ type: 'look', id: 1 }, { type: 'look', id: 2 }], total: 5, truncated: true,
    })
    const many: DramaAssets = { characters: [], scenes: [], props: Array.from({ length: 40 }, (_, index) => ({ ...assets.props[0], id: index + 1 })) }
    expect(collectImageTargets(many, 'all', undefined, { max_batch_image_targets: 35 }).targets).toHaveLength(35)
    expect(collectPromptTargets(many, 'all', { max_batch_prompt_targets: 35 }).targets).toHaveLength(35)
  })
})

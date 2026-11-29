import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { assetTargetKey } from '../assetBatch'
import AssetStep from './AssetStep'

vi.mock('../../../hooks/useLoader', () => ({
  useLoader: () => ({
    data: {
      characters: [
        {
          id: 1,
          name: '小云',
          novel_character_name: '云生',
          looks: [
            {
              id: 2,
              name: '常服',
              is_default: true,
              image_prompt: '青衫角色立绘',
              image_count: 1,
              pending_image_count: 0,
              selected_image: { id: 4, status: 'ready', media_object_id: 'look-media', is_selected: true },
            },
          ],
        },
      ],
      scenes: [{ id: 3, location: '花园', time_of_day: '黄昏', novel_world_setting_title: '南园' }],
      props: [{ id: 4, name: '药瓶' }],
    },
  }),
}))

function findButtonByAriaLabel(html: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = html.match(new RegExp(`<button[^>]*aria-label="${escaped}"[^>]*>.*?</button>`))
  expect(match, `未找到按钮：${label}`).not.toBeNull()
  return match![0]
}

it('查看者可看关联设定、默认造型和提示词，所有写入与 AI 操作隐藏', () => {
  const html = renderToStaticMarkup(
    createElement(AssetStep, { pid: 1, sid: 2, eid: 3, canEdit: false, canEditNow: () => false, onTask: vi.fn() }),
  )
  for (const text of ['已关联小说角色', '云生', '已关联小说地点', '南园', '默认造型', '青衫角色立绘'])
    expect(html).toContain(text)
  expect(html).toContain('/api/v1/media/look-media?variant=thumb')
  expect(html).toContain('图片历史')
  for (const text of [
    '重新生成图片',
    '生成图片',
    '一键生成图片',
    '一键生成提示词',
    '从剧本提取资产',
    '生成图片提示词',
    '编辑角色',
    '新建道具',
    '移出本集',
  ])
    expect(html).not.toContain(text)
})

it('集内可移出素材，剧级才允许删除，剧集和素材库均可生成与一键生成提示词', () => {
  const episode = renderToStaticMarkup(
    createElement(AssetStep, {
      pid: 1,
      sid: 2,
      eid: 3,
      episodeRevision: 0,
      canEdit: true,
      canEditNow: () => true,
      onTask: vi.fn(),
    }),
  )
  const library = renderToStaticMarkup(
    createElement(AssetStep, { pid: 1, sid: 2, canEdit: true, canEditNow: () => true, onTask: vi.fn() }),
  )
  for (const text of ['移出本集', '从素材库加入本集', '从剧本提取资产']) {
    expect(episode).toContain(text)
    expect(library).not.toContain(text)
  }
  for (const html of [episode, library]) {
    expect(html).toContain('生成图片提示词')
    expect(html).toContain('一键生成提示词')
  }
})

it('在两处资产页面都显示独立的生图与一键生图按钮，文本和图片权限分别控制', () => {
  for (const eid of [undefined, 3]) {
    const html = renderToStaticMarkup(
      createElement(AssetStep, {
        pid: 1,
        sid: 2,
        eid,
        canEdit: true,
        canEditNow: () => true,
        imageAction: { model: 'own', generate: vi.fn(), generateTargets: vi.fn(), generateBatch: vi.fn(), pendingLookId: null },
      }),
    )
    expect(html).toContain('重新生成图片')
    expect(html).toContain('一键生成图片')
    expect(html).not.toContain('生成图片提示词')
    expect(html).not.toContain('一键生成提示词')
  }
})

it('单次生成图片仅让被点击的素材卡片转圈，其余素材与一键按钮保持可用且不转圈', () => {
  const html = renderToStaticMarkup(
    createElement(AssetStep, {
      pid: 1,
      sid: 2,
      eid: 3,
      episodeRevision: 0,
      canEdit: true,
      canEditNow: () => true,
      textAction: { pending: false, pendingPromptTargets: new Set<string>(), promptMode: null, run: vi.fn(), runBatchPrompts: vi.fn() },
      imageAction: {
        model: 'own',
        pendingLookId: null,
        pendingTargets: new Set([assetTargetKey('scene', 3)]),
        batchPending: false,
        generate: vi.fn(),
        generateTargets: vi.fn(),
        generateBatch: vi.fn(),
      },
    }),
  )
  const sceneBtn = findButtonByAriaLabel(html, '生成图片：花园 · 黄昏')
  const propBtn = findButtonByAriaLabel(html, '生成图片：药瓶')
  const lookBtn = findButtonByAriaLabel(html, '重新生成图片：小云 · 常服')
  expect(sceneBtn).toContain('ant-btn-loading')
  expect(propBtn).not.toContain('ant-btn-loading')
  expect(propBtn).not.toContain('disabled=""')
  expect(lookBtn).not.toContain('ant-btn-loading')
  expect(lookBtn).not.toContain('disabled=""')
  expect(findButtonByAriaLabel(html, '生成图片提示词：药瓶')).not.toContain('disabled=""')
})

it('单次生成图片提示词仅让被点击的素材转圈，其余提示词按钮置灰但不消失也不转圈，生图不受阻塞', () => {
  const html = renderToStaticMarkup(
    createElement(AssetStep, {
      pid: 1,
      sid: 2,
      eid: 3,
      episodeRevision: 0,
      canEdit: true,
      canEditNow: () => true,
      textAction: {
        pending: true,
        pendingPromptTargets: new Set([assetTargetKey('scene', 3)]),
        promptMode: 'single',
        run: undefined,
        runBatchPrompts: undefined,
      },
      imageAction: {
        model: 'own',
        pendingLookId: null,
        pendingTargets: new Set<string>(),
        batchPending: false,
        generate: vi.fn(),
        generateTargets: vi.fn(),
        generateBatch: vi.fn(),
      },
    }),
  )
  const scenePromptBtn = findButtonByAriaLabel(html, '生成图片提示词：花园 · 黄昏')
  const propPromptBtn = findButtonByAriaLabel(html, '生成图片提示词：药瓶')
  const lookPromptBtn = findButtonByAriaLabel(html, '生成图片提示词：小云 · 常服')
  expect(scenePromptBtn).toContain('ant-btn-loading')
  expect(propPromptBtn).not.toContain('ant-btn-loading')
  expect(propPromptBtn).toContain('disabled=""')
  expect(lookPromptBtn).not.toContain('ant-btn-loading')
  expect(lookPromptBtn).toContain('disabled=""')
  expect(html).not.toMatch(/<button[^>]*ant-btn-loading[^>]*>[^<]*一键生成提示词/)
  expect(findButtonByAriaLabel(html, '生成图片：药瓶')).not.toContain('disabled=""')
})

it('一键批量生成时仅目标卡片与对应一键按钮转圈，已有提示词/图片的项不转圈', () => {
  const html = renderToStaticMarkup(
    createElement(AssetStep, {
      pid: 1,
      sid: 2,
      eid: 3,
      episodeRevision: 0,
      canEdit: true,
      canEditNow: () => true,
      textAction: {
        pending: true,
        pendingPromptTargets: new Set([assetTargetKey('scene', 3), assetTargetKey('prop', 4)]),
        promptMode: 'batch',
        run: undefined,
        runBatchPrompts: undefined,
      },
      imageAction: {
        model: 'own',
        pendingLookId: null,
        pendingTargets: new Set([assetTargetKey('scene', 3), assetTargetKey('prop', 4)]),
        batchPending: true,
        generate: vi.fn(),
        generateTargets: vi.fn(),
        generateBatch: undefined,
      },
    }),
  )
  expect(findButtonByAriaLabel(html, '生成图片提示词：花园 · 黄昏')).toContain('ant-btn-loading')
  expect(findButtonByAriaLabel(html, '生成图片提示词：药瓶')).toContain('ant-btn-loading')
  expect(findButtonByAriaLabel(html, '生成图片提示词：小云 · 常服')).not.toContain('ant-btn-loading')
  expect(findButtonByAriaLabel(html, '生成图片：花园 · 黄昏')).toContain('ant-btn-loading')
  expect(findButtonByAriaLabel(html, '生成图片：药瓶')).toContain('ant-btn-loading')
  expect(findButtonByAriaLabel(html, '重新生成图片：小云 · 常服')).not.toContain('ant-btn-loading')
  expect(findButtonByAriaLabel(html, '重新生成图片：小云 · 常服')).not.toContain('disabled=""')
  expect(html).toMatch(/<button[^>]*ant-btn-loading[^>]*>.*?一键生成提示词<\/span><\/button>/)
  expect(html).toMatch(/<button[^>]*ant-btn-loading[^>]*>.*?一键生成图片<\/span><\/button>/)
})

import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import AssetStep from './AssetStep'
import VideoStep from './VideoStep'
import ReferencePreview from './ReferencePreview'
import ShotInspector from './ShotInspector'
import type { Access } from './PageScope'
import type { DramaAssets } from '../assetTypes'
import type { Shot } from '../shots'

const view = vi.hoisted(() => ({
  mode: 'assets',
  calls: 0,
  assets: null as unknown,
  shots: [] as unknown,
  reload: vi.fn(),
  imageChanges: new Map<string, () => void>(),
}))

vi.mock('../../../hooks/useLoader', () => ({
  useLoader: () => ({
    data: view.mode === 'assets' ? view.assets : view.calls++ % 2 === 0 ? { shots: view.shots, assets: view.assets } : [],
    loading: false,
    error: null,
    reload: view.reload,
  }),
}))
vi.mock('../../../hooks/useAIModelSource', () => ({ useAIModelSource: () => 'own' }))
vi.mock('./LookPictures', () => ({
  default: ({ onChange }: { onChange: () => void }) => {
    view.imageChanges.set('look', onChange)
    return null
  },
}))
vi.mock('./AssetPictures', () => ({
  default: ({ ownerType, onChange }: { ownerType: string; onChange: () => void }) => {
    view.imageChanges.set(ownerType, onChange)
    return null
  },
}))

const assets: DramaAssets = {
  characters: [{
    id: 1, revision: 0, name: '阿禾', role: '', description: '', appearance: '',
    novel_character_id: null, novel_character_name: null,
    looks: [{
      id: 2, character_id: 1, revision: 0, name: '常服', styling: '', image_prompt: '', is_default: true,
      selected_image: null, image_count: 0, pending_image_count: 0, latest_image_error: null,
    }],
  }],
  scenes: [{
    id: 3, revision: 0, location: '庭院', time_of_day: '午后', description: '', lighting: '', image_prompt: '',
    novel_world_setting_id: null, novel_world_setting_title: null,
  }],
  props: [{ id: 4, revision: 0, name: '灯', category: '', description: '', image_prompt: '' }],
}
const shots: Shot[] = [{
  id: 5, episode_id: 7, position: 10, revision: 0, title: '转身', description: '', shot_size: '',
  atmosphere: '', duration_seconds: 4, scene_id: 3, video_prompt: '@阿禾 在 @庭院 转身', look_ids: [2], prop_ids: [4],
}]

beforeEach(() => {
  vi.clearAllMocks()
  view.mode = 'assets'
  view.calls = 0
  view.assets = assets
  view.shots = shots
  view.imageChanges.clear()
})

it.each(['look', 'scene', 'prop'])('更改 %s 图片会通知工作台，使已打开的媒体步骤失效刷新', (kind) => {
  const changed = vi.fn()
  renderToStaticMarkup(createElement(AssetStep, {
    pid: 1, sid: 4, eid: 7, canEdit: true, canEditNow: () => true, onChange: changed,
  }))
  expect(view.imageChanges.has(kind)).toBe(true)
  view.imageChanges.get(kind)!()
  expect(view.reload).toHaveBeenCalledOnce()
  expect(changed).toHaveBeenCalledOnce()
})

function descendants(node: ReactNode): ReactElement<{ children?: ReactNode }>[] {
  const found: ReactElement<{ children?: ReactNode }>[] = []
  Children.forEach(node, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return
    found.push(child, ...descendants(child.props.children))
  })
  return found
}

function captureVideo(reloadKey: number) {
  view.mode = 'video'
  view.calls = 0
  let tree: ReactNode
  function Harness() {
    tree = VideoStep({
      eid: 7, reloadKey, access: { canEdit: true, canUseAI: true, canReadNow: () => true, canEditNow: () => true } as Access,
      binding: { ready: true, configFor: () => 8 }, onDirty: vi.fn(),
    })
    return null
  }
  renderToStaticMarkup(createElement(Harness))
  const nodes = descendants(tree)
  return {
    preview: nodes.find((node) => node.type === ReferencePreview),
    inspector: nodes.find((node) => node.type === ShotInspector),
  }
}

it('同一分镜改选素材图片后重新载入参考预览，同时保留编辑器的组件身份', () => {
  const before = captureVideo(1)
  const after = captureVideo(2)
  expect(before.preview).toBeDefined()
  expect(after.preview?.key).not.toBe(before.preview?.key)
  expect(before.inspector).toBeDefined()
  expect(after.inspector?.key).toBe(before.inspector?.key)
})

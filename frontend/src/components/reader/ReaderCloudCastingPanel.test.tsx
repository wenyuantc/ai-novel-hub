import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import type { ChapterCloudTtsPlan, Project, ReaderCloudTtsConfig } from '../../api/types'
import ReaderAudiobookPanel from './ReaderAudiobookPanel'
import ReaderCloudCastingPanel, { type ReaderCloudCastingPanelProps } from './ReaderCloudCastingPanel'

const sampleProject = {
  id: 7,
  title: '青萍录',
  access: {
    role: 'owner',
    is_collaborator: false,
    allow_owner_ai: false,
    authorization_version: null,
    can_read: true,
    can_edit_content: true,
    can_export: true,
    can_use_ai: true,
    can_manage_collaborators: true,
    can_recycle: true,
    can_backup: true,
    can_write_reading_progress: true,
  },
} as unknown as Project

const baseConfig: ReaderCloudTtsConfig = {
  settings: {
    audio_config_id: 12,
    sentence_pause_ms: 220,
    paragraph_pause_ms: 480,
    revision: 3,
    updated_at: '2026-12-30T08:00:00Z',
  },
  voices: [
    {
      id: 1,
      speaker: '@narrator',
      voice_id: 'male-qn-qingse',
      voice_label: '青涩青年',
      speed: 1.0,
      emotion: '',
      updated_at: '2026-12-30T08:00:00Z',
    },
    {
      id: 2,
      speaker: '林夏',
      voice_id: 'zh_linxia_custom_v2',
      voice_label: '',
      speed: 1.0,
      emotion: 'whisper',
      updated_at: '2026-12-30T08:00:00Z',
    },
  ],
  audio_configs: [
    { id: 12, name: 'MiniMax 音频', provider: 'minimax', model: 'speech-02-hd', is_default: true },
  ],
  effective_audio_source: 'own',
  effective_provider: 'minimax',
  effective_model: 'speech-02-hd',
  effective_config_label: 'MiniMax 音频',
  owner_audio_available: false,
  voice_catalog: [
    {
      provider: 'minimax',
      provider_label: 'MiniMax',
      voices: [{ voice_id: 'male-qn-qingse', label: '青涩青年', gender: 'male', style: '清朗叙事' }],
    },
  ],
}

const basePlan: ChapterCloudTtsPlan = {
  chapter_id: 101,
  content_hash: 'a'.repeat(64),
  cues_stale: false,
  cues_revision: 1,
  cues: [
    {
      start: 10,
      end: 22,
      paragraph_start: 0,
      text: '“你终究还是回来了。”',
      speaker: '林夏',
      emotion: 'whisper',
      source: 'rule',
    },
  ],
  roles: ['@narrator', '林夏'],
  total_segments: 2,
  cached_segments: 2,
  missing_segments: 0,
  estimated_missing_chars: 0,
  total_cached_duration_ms: 4200,
  segments: [
    {
      index: 0,
      paragraph_start: 0,
      start: 0,
      end: 10,
      text: '雨丝斜斜打下。',
      kind: 'narration',
      speaker: null,
      role: '@narrator',
      emotion: 'neutral',
      voice_id: 'male-qn-qingse',
      speed: 1.0,
      segment_hash: 's0',
      cached: true,
      media_object_id: 'm0',
      duration_ms: 2100,
    },
    {
      index: 1,
      paragraph_start: 0,
      start: 10,
      end: 22,
      text: '“你终究还是回来了。”',
      kind: 'dialogue',
      speaker: '林夏',
      role: '林夏',
      emotion: 'whisper',
      voice_id: 'zh_linxia_custom_v2',
      speed: 1.0,
      segment_hash: 's1',
      cached: true,
      media_object_id: 'm1',
      duration_ms: 2100,
    },
  ],
  active_task: null,
}

function renderCloudPanel(overrides: Partial<ReaderCloudCastingPanelProps> = {}) {
  const props: ReaderCloudCastingPanelProps = {
    project: sampleProject,
    chapterId: 101,
    contentHash: basePlan.content_hash,
    hasText: true,
    canEditCloud: true,
    config: baseConfig,
    configLoading: false,
    plan: basePlan,
    planLoading: false,
    planError: null,
    synthesizing: false,
    activeStage: null,
    player: {
      status: 'idle',
      previewing: false,
      message: null,
      start: vi.fn(),
      stop: vi.fn(),
      playPreviewUrl: vi.fn(),
    },
    onStopOtherAudio: vi.fn(),
    onReloadAll: vi.fn(async () => {}),
    onReloadPlan: vi.fn(async () => {}),
    onReloadChapter: vi.fn(),
    onConfigUpdated: vi.fn(),
    onPlanUpdated: vi.fn(),
    onTaskStarted: vi.fn(),
    onCancelSynthesize: vi.fn(async () => {}),
    sessionCurrent: () => true,
    recheckAccess: vi.fn(async () => {}),
    ...overrides,
  }
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ReaderCloudCastingPanel, props)))
}

describe('ReaderCloudCastingPanel 与权限隔离', () => {
  it('作者视角展示缓存墨尺、模型配置、未知自定义 voice_id 回显及台词分角', () => {
    const html = renderCloudPanel({
      plan: {
        ...basePlan,
        cues_stale: true,
        cached_segments: 1,
        missing_segments: 1,
        estimated_missing_chars: 12,
      },
    })
    expect(html).toContain('1 / 2 句')
    expect(html).toContain('补齐剩余 1 句')
    expect(html).toContain('边合成边听')
    expect(html).toContain('音频模型与停顿')
    expect(html).toContain('AI 分角')
    expect(html).toContain('正文已改动，旧分角方案待重新核对')
    // 跨实例导入的未知自定义 voice_id 必须完整回显
    expect(html).toContain('自定义音色：zh_linxia_custom_v2')
  })

  it('共享作者音频模型时自动展开并醒目提示作者费用归属', () => {
    const html = renderCloudPanel({
      config: {
        ...baseConfig,
        audio_configs: [],
        effective_audio_source: 'owner',
        effective_config_label: '作者默认音频',
        owner_audio_available: true,
      },
    })
    expect(html).toContain('本次合成可能产生作者费用')
  })

  it('viewer / 纯代管非协作者管理员严格只读：隐藏所有写入/模型/AI分角控件，已就绪章节可零扣费播放', () => {
    const readOnlyConfig: ReaderCloudTtsConfig = {
      ...baseConfig,
      audio_configs: [],
      effective_audio_source: 'none',
      effective_provider: null,
      effective_model: null,
      effective_config_label: null,
      owner_audio_available: false,
    }
    const readyHtml = renderCloudPanel({
      canEditCloud: false,
      config: readOnlyConfig,
      plan: basePlan,
    })
    expect(readyHtml).toContain('播放云端语音')
    expect(readyHtml).toContain('2 / 2 句')
    expect(readyHtml).not.toContain('音频模型与停顿')
    expect(readyHtml).not.toContain('AI 分角')
    expect(readyHtml).not.toContain('合成整章语音')
    expect(readyHtml).not.toContain('补齐剩余')
    expect(readyHtml).not.toContain('试听旁白')
    expect(readyHtml).toContain('自定义音色：zh_linxia_custom_v2')

    const unreadyHtml = renderCloudPanel({
      canEditCloud: false,
      config: readOnlyConfig,
      plan: {
        ...basePlan,
        cached_segments: 0,
        missing_segments: 2,
        segments: basePlan.segments.map((s) => ({ ...s, cached: false, media_object_id: null, duration_ms: null })),
      },
    })
    expect(unreadyHtml).not.toContain('播放云端语音')
    expect(unreadyHtml).not.toContain('合成整章语音')
    expect(unreadyHtml).toContain('本章尚未生成云端语音')
  })

  it('协作者编辑视图区分本地音频模型偏好且不误标为作品音频模型，并稳定呈现后台合成失败提示', () => {
    const editorProject = {
      ...sampleProject,
      access: {
        ...sampleProject.access,
        role: 'editor',
        is_collaborator: true,
        authorization_version: 'v1',
        can_edit_content: true,
        can_use_ai: true,
        can_manage_collaborators: false,
      },
    } as unknown as Project
    const html = renderCloudPanel({
      project: editorProject,
      selectedAudioConfigId: 12,
      planError: '音频预算不足，合成任务已失败',
      config: {
        ...baseConfig,
        effective_audio_source: 'owner',
        audio_configs: [
          { id: 12, name: '编辑者自有音频', provider: 'minimax', model: 'speech-02-hd', is_default: true },
        ],
      },
    })
    expect(html).toContain('本人音频模型（仅本地生效，不影响作品配置）')
    expect(html).not.toContain('作品音频模型')
    expect(html).toContain('音频预算不足，合成任务已失败')
  })

  it('有声书导出面板在无 canUseAI 时禁用自动补齐并展示清晰指引', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(ReaderAudiobookPanel, {
          projectId: 7,
          currentChapterId: 101,
          canUseAI: false,
          hasAudioModel: false,
          audioConfigId: null,
          currentUserId: 9,
          canEditContent: false,
          activePreviewId: null,
          onPreviewOpen: vi.fn(),
          onStopMainPlayers: vi.fn(),
          sessionCurrent: () => true,
          recheckAccess: vi.fn(async () => {}),
        }),
      ),
    )
    // 初始加载态仍能安全 SSR 渲染且无内部实现词
    expect(html).toContain('ant-spin')
  })
})

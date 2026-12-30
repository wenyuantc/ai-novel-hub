import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReaderCloudTtsCatalogGroup, ReaderCloudTtsConfig, ReaderCloudTtsVoice } from '../api/types'
import {
  AUDIOBOOK_FORMAT_OPTIONS,
  AUDIOBOOK_STATUS_LABELS,
  audiobookChapterCacheLabel,
  buildCloudTtsConfigPayload,
  cloudTtsStatusSummary,
  combineCloudErrors,
  computeCacheInkMeter,
  findCatalogVoice,
  formatAudioDuration,
  formatSpeakerEmotion,
  groupCloudTtsChapters,
  providerDefaultVoiceId,
  readCollaboratorAudioConfigId,
  readReaderTtsEngine,
  resolveActiveAudioProvider,
  resolveCuePreviewParams,
  resolveEffectiveAudioConfigId,
  resolveInheritedRoleVoice,
  resolveRolePreviewParams,
  selectAiCastingVoiceCandidates,
  validateCustomVoiceId,
  writeCollaboratorAudioConfigId,
  writeReaderTtsEngine,
} from './readerCloudTts'

const FORBIDDEN_INTERNAL_TERMS = [
  'segment_hash',
  'FFMETADATA',
  'media_object_id',
  'ai_config_id',
  'reader.cloud_tts',
  'MediaObject',
]

describe('readerCloudTts 纯函数', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('缓存进度墨尺按真实句数计算已就绪、合成中与待合成三段比例', () => {
    expect(computeCacheInkMeter(null, false)).toEqual({
      readyRatio: 0,
      activeRatio: 0,
      missingRatio: 1,
      total: 0,
      cached: 0,
      missing: 0,
      synthesizing: false,
    })

    const partial = computeCacheInkMeter({ total_segments: 40, cached_segments: 30, missing_segments: 10 }, false)
    expect(partial.readyRatio).toBeCloseTo(0.75)
    expect(partial.activeRatio).toBe(0)
    expect(partial.missingRatio).toBeCloseTo(0.25)
    expect(partial.synthesizing).toBe(false)

    const running = computeCacheInkMeter({ total_segments: 10, cached_segments: 4, missing_segments: 6 }, true)
    expect(running.readyRatio).toBeCloseTo(0.4)
    expect(running.activeRatio).toBeCloseTo(0.1)
    expect(running.missingRatio).toBeCloseTo(0.5)
    expect(running.synthesizing).toBe(true)

    const full = computeCacheInkMeter({ total_segments: 10, cached_segments: 10, missing_segments: 0 }, true)
    expect(full.readyRatio).toBe(1)
    expect(full.activeRatio).toBe(0)
    expect(full.missingRatio).toBe(0)
    expect(full.synthesizing).toBe(false)
  })

  it('状态文案与改稿失效提示准确且不泄露任何内部实现术语', () => {
    const scenarios = [
      cloudTtsStatusSummary(null),
      cloudTtsStatusSummary({ total_segments: 42, cached_segments: 0, missing_segments: 42, cues_stale: false }),
      cloudTtsStatusSummary({ total_segments: 42, cached_segments: 0, missing_segments: 42, cues_stale: false }, { readOnly: true }),
      cloudTtsStatusSummary({ total_segments: 42, cached_segments: 38, missing_segments: 4, cues_stale: true }),
      cloudTtsStatusSummary({ total_segments: 42, cached_segments: 38, missing_segments: 4, cues_stale: false }, { synthesizing: true }),
      cloudTtsStatusSummary({ total_segments: 42, cached_segments: 42, missing_segments: 0, cues_stale: false }),
    ]

    expect(scenarios[0].kind).toBe('empty')
    expect(scenarios[1]).toMatchObject({ kind: 'none', title: '尚未合成（共 42 句）' })
    expect(scenarios[2].hint).toContain('设备本地语音')
    expect(scenarios[3]).toMatchObject({
      kind: 'partial',
      title: '已缓存 38 句，待补合成 4 句',
      staleNotice: '正文已改动，旧分角方案待重新核对；未改句段仍可复用缓存',
    })
    expect(scenarios[4]).toMatchObject({
      kind: 'synthesizing',
      title: '正在合成第 39 句（已完成 38/42 句）',
    })
    expect(scenarios[5]).toMatchObject({
      kind: 'ready',
      title: '已全部就绪（42/42 句，重复收听零费用）',
    })

    const allCopy = [
      ...scenarios.flatMap((s) => [s.title, s.hint ?? '', s.staleNotice ?? '']),
      ...AUDIOBOOK_FORMAT_OPTIONS.flatMap((o) => [o.label, o.description]),
      ...Object.values(AUDIOBOOK_STATUS_LABELS),
    ].join('\n')
    for (const term of FORBIDDEN_INTERNAL_TERMS) {
      expect(allCopy).not.toContain(term)
    }
  })

  it('自定义 voice_id 校验拒绝空白与超过 160 码点的值', () => {
    expect(validateCustomVoiceId('   ')).toEqual({ valid: false, value: '', error: '请输入自定义音色 ID' })
    expect(validateCustomVoiceId('  zh_linxia_v2  ')).toEqual({ valid: true, value: 'zh_linxia_v2', error: null })
    expect(validateCustomVoiceId('a'.repeat(160)).valid).toBe(true)
    expect(validateCustomVoiceId('a'.repeat(161))).toEqual({
      valid: false,
      value: 'a'.repeat(161),
      error: '音色 ID 最多 160 个字符',
    })
  })

  it('时长格式化覆盖空值、分钟与超过一小时', () => {
    expect(formatAudioDuration(null)).toBe('00:00')
    expect(formatAudioDuration(-500)).toBe('00:00')
    expect(formatAudioDuration(0)).toBe('00:00')
    expect(formatAudioDuration(74_900)).toBe('01:14')
    expect(formatAudioDuration(3_725_000)).toBe('01:02:05')
  })

  it('说话人情绪格式、预设目录查找与引擎本地偏好读写', () => {
    expect(formatSpeakerEmotion('@narrator', 'neutral')).toBe('旁白')
    expect(formatSpeakerEmotion('林夏', 'whisper')).toBe('林夏（轻声）')
    expect(formatSpeakerEmotion(null, 'happy')).toBe('')

    const catalog = [
      {
        provider: 'minimax',
        provider_label: 'MiniMax',
        voices: [{ voice_id: 'male-qn-qingse', label: '青涩青年', gender: 'male', style: '清朗' }],
      },
    ]
    expect(findCatalogVoice(catalog, 'male-qn-qingse')?.voice.label).toBe('青涩青年')
    expect(findCatalogVoice(catalog, 'custom_clone_01')).toBeNull()

    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    })
    expect(readReaderTtsEngine(9)).toBe('local')
    writeReaderTtsEngine(9, 'cloud')
    expect(readReaderTtsEngine(9)).toBe('cloud')
    expect(readReaderTtsEngine(10)).toBe('local')
  })

  it('多章摘要按卷分组且章节缓存标签清晰', () => {
    const groups = groupCloudTtsChapters([
      {
        chapter_id: 2, chapter_no: 2, title: '雨夜归舟', word_count: 2680,
        volume_no: 1, volume_title: '雾起青萍', total_segments: 42, cached_segments: 38, missing_segments: 4, estimated_missing_chars: 96,
      },
      {
        chapter_id: 1, chapter_no: 1, title: '旧巷来信', word_count: 2140,
        volume_no: 1, volume_title: '雾起青萍', total_segments: 36, cached_segments: 36, missing_segments: 0, estimated_missing_chars: 0,
      },
      {
        chapter_id: 3, chapter_no: 3, title: '灯下长谈', word_count: 1920,
        volume_no: null, volume_title: null, total_segments: 20, cached_segments: 0, missing_segments: 20, estimated_missing_chars: 500,
      },
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0].label).toBe('第1卷 雾起青萍')
    expect(groups[0].items.map((i) => i.chapter_id)).toEqual([1, 2])
    expect(audiobookChapterCacheLabel(groups[0].items[0])).toBe('已就绪')
    expect(audiobookChapterCacheLabel(groups[0].items[1])).toBe('待补 4 句')
    expect(audiobookChapterCacheLabel(groups[1].items[0])).toBe('未合成')
  })

  it('非所有者 PUT /cloud-tts/config 固定发送 audio_config_id: null，所有者发送完整配置且支持协作者本地模型偏好', () => {
    const config: ReaderCloudTtsConfig = {
      settings: {
        audio_config_id: 12,
        sentence_pause_ms: 220,
        paragraph_pause_ms: 480,
        revision: 5,
        updated_at: '2026-12-30T08:00:00Z',
      },
      voices: [
        { id: 1, speaker: '@narrator', voice_id: 'male-qn-qingse', voice_label: '青涩青年', speed: 1.0, emotion: '', updated_at: '2026-12-30T08:00:00Z' },
      ],
      audio_configs: [
        { id: 77, name: '编辑者 MiniMax', provider: 'minimax', model: 'speech-02-hd', is_default: true },
        { id: 88, name: '编辑者 ElevenLabs', provider: 'elevenlabs', model: 'eleven_v2', is_default: false },
      ],
      effective_audio_source: 'own',
      effective_provider: 'minimax',
      effective_model: 'speech-02-hd',
      effective_config_label: '编辑者 MiniMax',
      owner_audio_available: false,
      voice_catalog: [],
    }

    // 非所有者（editor）保存音色/停顿时，绝不提交非空 audio_config_id
    const editorPayload = buildCloudTtsConfigPayload(config, false, {
      audio_config_id: 77,
      sentence_pause_ms: 300,
    })
    expect(editorPayload).toEqual({
      expected_revision: 5,
      audio_config_id: null,
      sentence_pause_ms: 300,
      paragraph_pause_ms: 480,
      voices: [
        { speaker: '@narrator', voice_id: 'male-qn-qingse', voice_label: '青涩青年', speed: 1.0, emotion: '' },
      ],
    })

    // 所有者保留并可更新 audio_config_id
    const ownerPayload = buildCloudTtsConfigPayload(config, true, { paragraph_pause_ms: 600 })
    expect(ownerPayload.audio_config_id).toBe(12)
    expect(ownerPayload.paragraph_pause_ms).toBe(600)

    // 协作者本地音频偏好按 userId + projectId 持久化，并正确解析生效配置与厂商
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    })
    expect(readCollaboratorAudioConfigId(3, 9)).toBeNull()
    writeCollaboratorAudioConfigId(3, 9, 88)
    expect(readCollaboratorAudioConfigId(3, 9)).toBe(88)
    expect(readCollaboratorAudioConfigId(4, 9)).toBeNull()
    expect(resolveEffectiveAudioConfigId(false, config, 88)).toBe(88)
    expect(resolveEffectiveAudioConfigId(false, config, 999)).toBeNull()
    expect(resolveEffectiveAudioConfigId(true, config, 88)).toBe(12)
    expect(resolveActiveAudioProvider(config, 88)).toBe('elevenlabs')
    writeCollaboratorAudioConfigId(3, 9, null)
    expect(readCollaboratorAudioConfigId(3, 9)).toBeNull()
  })

  it('AI 分角候选音色按当前 effective_provider 过滤，仅厂商为空时回退全目录', () => {
    const catalog: ReaderCloudTtsCatalogGroup[] = [
      {
        provider: 'openai_compat',
        provider_label: 'OpenAI 兼容',
        voices: [{ voice_id: 'alloy', label: 'Alloy', gender: 'neutral', style: '自然' }],
      },
      {
        provider: 'minimax',
        provider_label: 'MiniMax',
        voices: [
          { voice_id: 'male-qn-qingse', label: '青涩青年', gender: 'male', style: '清朗' },
          { voice_id: 'female-shaonv', label: '少女', gender: 'female', style: '灵动' },
        ],
      },
      {
        provider: 'elevenlabs',
        provider_label: 'ElevenLabs',
        voices: [{ voice_id: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel', gender: 'female', style: '温和' }],
      },
    ]

    expect(selectAiCastingVoiceCandidates(catalog, 'minimax').map((v) => v.id)).toEqual([
      'male-qn-qingse',
      'female-shaonv',
    ])
    expect(selectAiCastingVoiceCandidates(catalog, 'elevenlabs').map((v) => v.id)).toEqual([
      '21m00Tcm4TlvDq8ikWAM',
    ])
    // 未知厂商或空分组回退全目录
    expect(selectAiCastingVoiceCandidates(catalog, 'unknown_provider').map((v) => v.id)).toEqual([
      'alloy',
      'male-qn-qingse',
      'female-shaonv',
      '21m00Tcm4TlvDq8ikWAM',
    ])
  })

  it('角色音色继承链与厂商默认音色对齐后端：对白回退 @dialogue 与当前厂商首音色，试听复用 matchedSeg 与继承 speed/emotion', () => {
    const catalog: ReaderCloudTtsCatalogGroup[] = [
      {
        provider: 'openai_compat',
        provider_label: 'OpenAI 兼容',
        voices: [{ voice_id: 'alloy', label: 'Alloy', gender: 'neutral', style: '自然' }],
      },
      {
        provider: 'minimax',
        provider_label: 'MiniMax',
        voices: [{ voice_id: 'male-qn-qingse', label: '青涩青年', gender: 'male', style: '清朗' }],
      },
    ]

    expect(providerDefaultVoiceId(catalog, 'minimax')).toBe('male-qn-qingse')
    expect(providerDefaultVoiceId(catalog, 'missing')).toBe('alloy')

    const voices: ReaderCloudTtsVoice[] = [
      { id: 1, speaker: '@narrator', voice_id: 'narrator-v', voice_label: '旁白', speed: 0.95, emotion: 'sad', updated_at: '' },
      { id: 2, speaker: '@dialogue', voice_id: 'dialogue-v', voice_label: '对白', speed: 1.15, emotion: 'happy', updated_at: '' },
    ]

    // 对白角色未单配时优先回退 @dialogue（含 voice_id、speed、emotion）
    expect(resolveInheritedRoleVoice('林夏', voices, { catalog, effectiveProvider: 'minimax' })).toEqual({
      voiceId: 'dialogue-v',
      speed: 1.15,
      emotion: 'happy',
    })
    // 旁白不走 @dialogue，直接取 @narrator
    expect(resolveInheritedRoleVoice('@narrator', voices, { catalog, effectiveProvider: 'minimax' })).toEqual({
      voiceId: 'narrator-v',
      speed: 0.95,
      emotion: 'sad',
    })
    // 无任何配置时按当前生效厂商取默认音色（非写死 alloy）
    expect(resolveInheritedRoleVoice('陆沉', [], { catalog, effectiveProvider: 'minimax' })).toEqual({
      voiceId: 'male-qn-qingse',
      speed: 1.0,
      emotion: '',
    })

    // 角色试听继承 @dialogue 的 speed 与 emotion
    expect(resolveRolePreviewParams('林夏', '试听文本', voices, { catalog, effectiveProvider: 'minimax' })).toEqual({
      text: '试听文本',
      voiceId: 'dialogue-v',
      speed: 1.15,
      emotion: 'happy',
    })

    // 单句试听有 matchedSeg 时 100% 复用 matchedSeg 参数（与后端 segment_hash 一致）
    expect(
      resolveCuePreviewParams(
        { text: '“你终究还是回来了。”', speaker: '林夏', emotion: 'whisper' },
        { text: '“你终究还是回来了。”', voice_id: 'seg-voice', speed: 1.25, emotion: 'whisper' },
        voices,
        { catalog, effectiveProvider: 'minimax' },
      ),
    ).toEqual({
      text: '“你终究还是回来了。”',
      voiceId: 'seg-voice',
      speed: 1.25,
      emotion: 'whisper',
    })

    // 单句试听无 matchedSeg 时沿继承链取 voice_id / speed / emotion
    expect(
      resolveCuePreviewParams(
        { text: '“别怕。”', speaker: '林夏', emotion: 'whisper' },
        null,
        voices,
        { catalog, effectiveProvider: 'minimax' },
      ),
    ).toEqual({
      text: '“别怕。”',
      voiceId: 'dialogue-v',
      speed: 1.15,
      emotion: 'happy',
    })
  })

  it('后台合成失败错误在局部计划刷新清除 planError 后依然保留', () => {
    const taskError = '音频预算已超限，合成中断'
    let planError: string | null = '临时加载错误'
    expect(combineCloudErrors(taskError, planError)).toBe(taskError)
    // 模拟 loadCloudPlan(true) 刷新部分缓存成功后清空 planError
    planError = null
    expect(combineCloudErrors(taskError, planError)).toBe(taskError)
    // 仅在重试/重新合成清理 taskError 后才清空
    expect(combineCloudErrors(null, planError)).toBeNull()
  })
})

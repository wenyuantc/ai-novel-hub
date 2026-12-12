/** 画布纯逻辑：连线校验、本地应用、操作合并、409 重放与整图覆盖差量计算。 */

import type { DramaSettings } from '../settings'
import { cloneLightingSettings } from './lighting'
import { cloneMotionBrushSettings } from './motionBrush'
import { createDefaultStage3DSettings } from './stage3d/presets'
import { cloneStage3DSettings } from './stage3d/schema'
import type {
  AudioNodeMode,
  CanvasCameraControlSettings,
  CanvasDetail,
  CanvasEdge,
  CanvasGroup,
  CanvasLipSyncSettings,
  CanvasNode,
  CanvasNodeSettings,
  CanvasOp,
  CanvasOpIssue,
  CanvasRef,
  CanvasReplayResult,
  CanvasResult,
  CanvasSources,
  CanvasTimeline,
  CanvasTimelineAudioTrack,
  CanvasTimelineClip,
  CharacterSheetMode,
  EdgeRole,
  NodeType,
  RefType,
  ResolvedSheetMeta,
} from './types'

export const MAX_CANVASES_PER_SERIES = 10
export const MAX_NODES_PER_CANVAS = 300
export const MAX_GROUPS_PER_CANVAS = 50
export const MAX_RESULTS_PER_NODE = 24
export const MAX_TIMELINE_AUDIO_TRACKS = 50

export const AUDIO_MODE_LABELS: Record<AudioNodeMode, string> = {
  tts: 'TTS 配音',
  bgm: 'BGM 配乐',
  sfx: 'SFX 音效',
}

export const AUDIO_VOICE_OPTIONS = [
  { value: 'alloy', label: 'Alloy · 中性均衡' },
  { value: 'nova', label: 'Nova · 明亮女声' },
  { value: 'shimmer', label: 'Shimmer · 柔和女声' },
  { value: 'onyx', label: 'Onyx · 沉稳男声' },
  { value: 'echo', label: 'Echo · 磁性男声' },
  { value: 'fable', label: 'Fable · 叙事旁白' },
  { value: 'male-qn-qingse', label: 'MiniMax · 青涩男声' },
  { value: 'female-shaonv', label: 'MiniMax · 少女音色' },
  { value: 'presenter_male', label: 'MiniMax · 播音男声' },
]

export const AUDIO_SPEED_OPTIONS = [
  { value: 0.75, label: '0.75x' },
  { value: 0.9, label: '0.9x' },
  { value: 1, label: '1.0x' },
  { value: 1.15, label: '1.15x' },
  { value: 1.3, label: '1.3x' },
  { value: 1.5, label: '1.5x' },
]

export const AUDIO_EMOTION_OPTIONS = [
  { value: '', label: '默认情绪' },
  { value: 'neutral', label: '平静' },
  { value: 'happy', label: '欢快' },
  { value: 'sad', label: '低沉' },
  { value: 'angry', label: '激烈' },
  { value: 'fearful', label: '紧张' },
]

export const AUDIO_BGM_STYLE_OPTIONS = [
  '古风', '悬疑', '弦乐', '史诗', '舒缓', '紧张', '温情', '钢琴', '电子', '燃系',
].map((tag) => ({ value: tag, label: tag }))

export const AUDIO_SFX_STYLE_OPTIONS = [
  '雨声', '雷鸣', '脚步', '风声', '剑鸣', '心跳', '门轴', '钟声', '人群', '环境底噪',
].map((tag) => ({ value: tag, label: tag }))

/** 读取音频节点当前配置的模式（缺省为 tts）。 */
export function resolveAudioNodeMode(node: Pick<CanvasNode, 'settings'>): AudioNodeMode {
  const raw = node.settings?.audio_mode
  return raw === 'bgm' || raw === 'sfx' ? raw : 'tts'
}

/** 从已生成/已上传结果的冻结 params 读取音频模式（缺省兼容旧数据为 tts）。 */
export function resolveAudioResultMode(
  result: Pick<CanvasResult, 'params'> | null | undefined,
): AudioNodeMode {
  const raw = result?.params?.audio_mode
  return raw === 'bgm' || raw === 'sfx' ? raw : 'tts'
}

/** 从结果冻结 params 读取 SFX 循环标记（缺省 false）。 */
export function resolveAudioResultLoop(
  result: Pick<CanvasResult, 'params'> | null | undefined,
): boolean {
  const opts = result?.params?.audio_options
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return false
  return (opts as Record<string, unknown>).loop === true
}

/** 切换音频节点模式时清理不兼容参数，仅保留节点级 ai_config_id 并补全目标模式默认值。 */
export function buildAudioModeSwitchSettings(
  currentSettings: CanvasNodeSettings,
  nextMode: AudioNodeMode,
): CanvasNodeSettings {
  const base: CanvasNodeSettings = {}
  if (currentSettings.ai_config_id !== undefined) {
    base.ai_config_id = currentSettings.ai_config_id
  }
  base.audio_mode = nextMode
  if (nextMode === 'bgm') {
    base.instrumental = true
  } else if (nextMode === 'sfx') {
    base.loop = false
  }
  return base
}

/** 按音频节点当前选定结果的冻结模式构造默认时间线音轨配置。 */
export function buildAudioTimelineTrack(
  node: Pick<CanvasNode, 'id' | 'settings' | 'current_result'>,
  id: string,
): CanvasTimelineAudioTrack {
  const mode = node.current_result ? resolveAudioResultMode(node.current_result) : resolveAudioNodeMode(node)
  if (mode === 'bgm') {
    return {
      id,
      node_id: node.id,
      track_type: 'bgm',
      offset_ms: 0,
      volume: 0.35,
      fade_in_ms: 500,
      fade_out_ms: 800,
      loop: true,
    }
  }
  if (mode === 'sfx') {
    return {
      id,
      node_id: node.id,
      track_type: 'sfx',
      offset_ms: 0,
      volume: 1,
      fade_in_ms: 0,
      fade_out_ms: 0,
      loop: node.current_result ? resolveAudioResultLoop(node.current_result) : Boolean(node.settings.loop),
    }
  }
  return {
    id,
    node_id: node.id,
    track_type: 'voiceover',
    offset_ms: 0,
    volume: 1,
    fade_in_ms: 0,
    fade_out_ms: 0,
    loop: false,
  }
}

/** 纯逻辑默认沿用代码限额，页面可传当前运行时设置。 */
export type CanvasLimits = Partial<Pick<DramaSettings, 'max_nodes_per_canvas' | 'max_groups_per_canvas'>>

export type MinimalNode = Pick<CanvasNode, 'id' | 'type' | 'ref_type'>

export function outputKind(node: Pick<MinimalNode, 'type' | 'ref_type'>): 'text' | 'image' | 'audio' | 'video' | null {
  if (node.type === 'note') return null
  if (node.ref_type === 'shot') return 'text'
  if (node.type === 'text' || node.type === 'script') return 'text'
  if (node.type === 'image' || node.type === 'stage3d') return 'image'
  if (node.type === 'audio') return 'audio'
  if (node.type === 'video' && node.ref_type == null) return 'video'
  return null
}

export function canAcceptIncoming(node: Pick<MinimalNode, 'ref_type' | 'type'>): boolean {
  return node.ref_type == null && node.type !== 'note' && node.type !== 'stage3d'
}

/** 判断节点是否为由 3D 导演台派生的固定机位构图参考快照图片节点（不参与 AI 生成）。 */
export function isStage3DRenderedSnapshot(
  node: Pick<CanvasNode, 'type' | 'ref_type' | 'current_result'>,
): boolean {
  return (
    node.type === 'image' &&
    node.ref_type == null &&
    node.current_result != null &&
    node.current_result.status === 'ready' &&
    node.current_result.source === 'rendered'
  )
}

/** 判断节点是否为由 3D 导演台导出的预演动画视频节点（不参与 AI 生成，可直接进入时间线）。 */
export function isStage3DRenderedVideo(
  node: Pick<CanvasNode, 'type' | 'ref_type' | 'current_result'>,
): boolean {
  return (
    node.type === 'video' &&
    node.ref_type == null &&
    node.current_result != null &&
    node.current_result.status === 'ready' &&
    node.current_result.source === 'rendered'
  )
}

/** 判断节点是否为任意 3D 导演台派生只读节点（构图快照图或预演动画视频）。 */
export function isStage3DRenderedDerived(
  node: Pick<CanvasNode, 'type' | 'ref_type' | 'current_result'>,
): boolean {
  return isStage3DRenderedSnapshot(node) || isStage3DRenderedVideo(node)
}

/** 便签 settings 是整对象替换；改标题或底色时保留另一字段，且不夹带生成参数。 */
export function buildNoteSettings(
  node: Pick<CanvasNode, 'settings'>,
  patch: Pick<CanvasNodeSettings, 'title' | 'color'>,
): CanvasNodeSettings {
  const title = patch.title ?? node.settings.title
  return {
    ...(title !== undefined ? { title } : {}),
    color: patch.color ?? node.settings.color ?? 'amber',
  }
}

export function edgeKey(sourceId: string, targetId: string): string {
  return `${sourceId}->${targetId}`
}

export function edgeRoleLabel(
  role?: EdgeRole | null,
  sourceKind?: 'text' | 'image' | 'audio' | 'video' | null,
  targetType?: NodeType,
): string {
  if (role === 'first_frame') return '首帧'
  if (role === 'last_frame') return '尾帧'
  if (role === 'reference') return '参考图'
  if (role === 'audio') return '音轨'
  if (role === 'motion_ref') return '动作参考'
  if (role === 'style_ref') return '视频重绘'
  if (sourceKind === 'video' && targetType === 'video') return '源视频'
  return '默认'
}

/**
 * 计算新建连线时的智能默认边角色：
 * - 普通 video -> video：目标处于 lip_sync 模式时默认 `default`（对口型源视频），否则默认 `motion_ref`（V2V 动作参考）；
 * - 其他连线保持 `default`。
 */
export function defaultEdgeRoleForConnection(
  source: Pick<MinimalNode, 'type' | 'ref_type'>,
  target: Pick<MinimalNode, 'type' | 'ref_type'> & { settings?: CanvasNodeSettings },
): EdgeRole {
  if (outputKind(source) === 'video' && target.type === 'video' && target.ref_type == null) {
    return target.settings?.video_mode === 'lip_sync' ? 'default' : 'motion_ref'
  }
  return 'default'
}

/** 校验边角色是否符合两端节点类型及单目标首尾帧/音轨/源视频唯一性约束。 */
export function validateEdgeRole(
  source: MinimalNode,
  target: MinimalNode,
  role: EdgeRole,
  edges: readonly CanvasEdge[],
  excludePair?: { sourceId: string; targetId: string },
  nodesById?: ReadonlyMap<string, MinimalNode>,
): { ok: true } | { ok: false; reason: string } {
  if (source.type === 'note' || target.type === 'note') {
    return { ok: false, reason: '便签节点不支持连入或连出' }
  }
  if (target.type === 'stage3d') {
    return { ok: false, reason: '3D 导演台节点不支持上游连入' }
  }
  const kind = outputKind(source)
  if (kind === 'video') {
    if (target.type !== 'video' || target.ref_type != null) {
      return { ok: false, reason: '普通视频节点仅能连入其他普通视频节点' }
    }
    if (role !== 'default' && role !== 'motion_ref' && role !== 'style_ref') {
      return { ok: false, reason: '视频指向视频节点仅支持动作参考、视频重绘或默认（源视频）连线角色' }
    }
    if (nodesById) {
      const hasOtherVideo = edges.some((e) => {
        if (e.target_id !== target.id) return false
        if (excludePair && e.source_id === excludePair.sourceId && e.target_id === excludePair.targetId) return false
        const srcNode = nodesById.get(e.source_id)
        return srcNode != null && srcNode.type === 'video' && srcNode.ref_type == null
      })
      if (hasOtherVideo) {
        return { ok: false, reason: '该视频节点已存在上游参考视频或源视频连线' }
      }
    }
    return { ok: true }
  }
  if (role === 'motion_ref' || role === 'style_ref') {
    return { ok: false, reason: '动作参考/视频重绘角色仅可用于普通视频指向普通视频节点的连线' }
  }
  if (role === 'first_frame' || role === 'last_frame') {
    if (kind !== 'image' || target.type !== 'video') {
      return { ok: false, reason: '首帧/尾帧角色仅可用于图片指向视频节点的连线' }
    }
    const conflict = edges.some(
      (e) =>
        e.target_id === target.id &&
        (e.role ?? 'default') === role &&
        !(excludePair && e.source_id === excludePair.sourceId && e.target_id === excludePair.targetId),
    )
    if (conflict) {
      return {
        ok: false,
        reason: role === 'first_frame' ? '该视频节点已存在首帧连线' : '该视频节点已存在尾帧连线',
      }
    }
  } else if (role === 'reference') {
    if (kind !== 'image' || (target.type !== 'image' && target.type !== 'video')) {
      return { ok: false, reason: '参考图角色仅可用于图片指向图片或视频节点的连线' }
    }
  } else if (role === 'audio') {
    if (kind !== 'audio' || target.type !== 'video') {
      return { ok: false, reason: '参考音轨角色仅可用于音频指向视频节点的连线' }
    }
    const hasOtherAudio = edges.some(
      (e) =>
        e.target_id === target.id &&
        (e.role ?? 'default') === 'audio' &&
        !(excludePair && e.source_id === excludePair.sourceId && e.target_id === excludePair.targetId),
    )
    if (hasOtherAudio) {
      return { ok: false, reason: '该视频节点已存在音频连线' }
    }
  }
  return { ok: true }
}

/** 校验在当前图上新增 sourceId -> targetId 是否合法，与后端 canvas.validate_connection 保持一致。 */
export function validateConnection(
  nodes: readonly MinimalNode[],
  edges: readonly CanvasEdge[],
  sourceId: string,
  targetId: string,
  role: EdgeRole = 'default',
): { ok: true } | { ok: false; reason: string } {
  const byId = new Map<string, MinimalNode>()
  for (const n of nodes) byId.set(n.id, n)
  const source = byId.get(sourceId)
  const target = byId.get(targetId)
  if (!source || !target) return { ok: false, reason: '连线端点节点不存在' }
  if (source.type === 'note' || target.type === 'note') {
    return { ok: false, reason: '便签节点不支持连入或连出' }
  }
  if (sourceId === targetId) return { ok: false, reason: '节点不能连接到自身' }
  if (target.type === 'stage3d') return { ok: false, reason: '3D 导演台节点不支持上游连入' }
  if (target.ref_type != null) return { ok: false, reason: '不能连入引用节点' }
  if (edges.some((e) => e.source_id === sourceId && e.target_id === targetId)) {
    return { ok: false, reason: '该连线已存在' }
  }
  const kind = outputKind(source)
  if (kind === null) return { ok: false, reason: '该节点不能连出到其他节点' }
  if (kind === 'image' && (target.type === 'text' || target.type === 'script' || target.type === 'audio')) {
    return { ok: false, reason: '图片节点不能连入文本、剧本或音频节点' }
  }
  if (kind === 'audio' && target.type !== 'video') {
    return { ok: false, reason: '音频节点仅能连入视频节点作为参考音轨' }
  }
  if (kind === 'video' && target.type !== 'video') {
    return { ok: false, reason: '普通视频节点仅能连入其他普通视频节点' }
  }
  const roleCheck = validateEdgeRole(source, target, role, edges, undefined, byId)
  if (!roleCheck.ok) return roleCheck
  // 成环检查：若 target 可达 source，则增加 source -> target 将成环
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    const list = adj.get(e.source_id)
    if (list) list.push(e.target_id)
    else adj.set(e.source_id, [e.target_id])
  }
  const visited = new Set<string>([targetId])
  const queue = [targetId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const nexts = adj.get(cur)
    if (!nexts) continue
    for (const nxt of nexts) {
      if (nxt === sourceId) return { ok: false, reason: '连线会形成循环，画布只允许无环连接' }
      if (!visited.has(nxt)) {
        visited.add(nxt)
        queue.push(nxt)
      }
    }
  }
  return { ok: true }
}

export function nodeTypeLabel(type: NodeType): string {
  if (type === 'note') return '便签'
  if (type === 'stage3d') return '3D 导演台'
  if (type === 'text') return '文本'
  if (type === 'image') return '图片'
  if (type === 'script') return '剧本分镜'
  if (type === 'audio') return '音频'
  return '视频'
}

export function refTypeLabel(refType: RefType): string {
  if (refType === 'look') return '造型'
  if (refType === 'scene') return '场景'
  if (refType === 'prop') return '道具'
  return '分镜'
}

export function nodeDisplayTitle(
  node: Pick<CanvasNode, 'id' | 'type' | 'ref_type' | 'text' | 'reference'> & Partial<Pick<CanvasNode, 'settings'>>,
): string {
  if (node.type === 'note') {
    const title = node.settings?.title?.trim()
    if (title) return title
    const firstLine = node.text.trim().split(/\r?\n/, 1)[0].replace(/^#{1,6}\s*/, '').trim()
    if (firstLine) return firstLine.length > 18 ? `${firstLine.slice(0, 18)}…` : firstLine
    return `便签节点 #${node.id.slice(0, 6)}`
  }
  if (node.type === 'stage3d') {
    const st = node.settings?.stage3d
    const activeCam = st?.cameras.find((c) => c.id === st.active_camera_id) ?? st?.cameras[0]
    if (activeCam?.name) return `3D 导演台 · ${activeCam.name}`
    return `3D 导演台 #${node.id.slice(0, 6)}`
  }
  if (node.ref_type) {
    if (node.reference?.deleted) return `${refTypeLabel(node.ref_type)} · 来源已删除`
    return node.reference?.title ? `${refTypeLabel(node.ref_type)} · ${node.reference.title}` : `${refTypeLabel(node.ref_type)}引用`
  }
  const snippet = node.text.trim().replace(/\s+/g, ' ')
  if (snippet) return snippet.length > 18 ? `${snippet.slice(0, 18)}…` : snippet
  return `${nodeTypeLabel(node.type)}节点 #${node.id.slice(0, 6)}`
}

export function opSummary(op: CanvasOp, nodeMap?: ReadonlyMap<string, CanvasNode>): string {
  const nameOf = (id: string) => {
    const node = nodeMap?.get(id)
    return node ? nodeDisplayTitle(node) : `节点 #${id.slice(0, 6)}`
  }
  switch (op.op) {
    case 'add_group':
      return `新增分组「${op.title || '新建分组'}」`
    case 'update_group':
      return `更新分组 #${op.id.slice(0, 6)}`
    case 'delete_group':
      return `删除分组 #${op.id.slice(0, 6)}`
    case 'add_node':
      return `新增${op.ref_type ? `${refTypeLabel(op.ref_type)}引用` : nodeTypeLabel(op.type)}节点`
    case 'update_node': {
      const parts: string[] = []
      if (op.x !== undefined || op.y !== undefined) parts.push('移动位置')
      if (op.width !== undefined || op.height !== undefined) parts.push('调整尺寸')
      if (op.group_id !== undefined) parts.push(op.group_id ? '加入分组' : '移出分组')
      if (op.text !== undefined) parts.push('修改文本')
      if (op.settings !== undefined) parts.push('修改参数')
      return `${nameOf(op.id)}：${parts.join('、') || '更新'}`
    }
    case 'delete_node':
      return `删除 ${nameOf(op.id)}`
    case 'add_edge':
      return `连线 ${nameOf(op.source_id)} → ${nameOf(op.target_id)}`
    case 'update_edge':
      return `设置连线角色为「${edgeRoleLabel(op.role)}」`
    case 'delete_edge':
      return `断开 ${nameOf(op.source_id)} → ${nameOf(op.target_id)}`
    case 'set_viewport':
      return '调整画布视角'
    case 'set_timeline':
      return '更新成片时间轴'
    case 'set_current_result':
      return `${nameOf(op.node_id)}：切换展示结果`
  }
}

export function buildRefPreview(sources: CanvasSources | null, refType: RefType, refId: number): CanvasRef | null {
  if (!sources) return null
  if (refType === 'look') {
    const row = sources.looks.find((item) => item.id === refId)
    if (!row) return null
    return {
      ref_type: 'look',
      ref_id: refId,
      deleted: false,
      title: `${row.character_name} · ${row.name}`,
      subtitle: row.is_default ? '默认造型' : '造型',
      prompt: row.image_prompt,
      media_object_id: row.media_object_id,
      poster_object_id: null,
      duration_ms: null,
      episode_id: null,
    }
  }
  if (refType === 'scene') {
    const row = sources.scenes.find((item) => item.id === refId)
    if (!row) return null
    return {
      ref_type: 'scene',
      ref_id: refId,
      deleted: false,
      title: row.location,
      subtitle: row.time_of_day || '场景',
      prompt: row.image_prompt,
      media_object_id: row.media_object_id,
      poster_object_id: null,
      duration_ms: null,
      episode_id: null,
    }
  }
  if (refType === 'prop') {
    const row = sources.props.find((item) => item.id === refId)
    if (!row) return null
    return {
      ref_type: 'prop',
      ref_id: refId,
      deleted: false,
      title: row.name,
      subtitle: row.category || '道具',
      prompt: row.image_prompt,
      media_object_id: row.media_object_id,
      poster_object_id: null,
      duration_ms: null,
      episode_id: null,
    }
  }
  const row = sources.shots.find((item) => item.id === refId)
  if (!row) return null
  return {
    ref_type: 'shot',
    ref_id: refId,
    deleted: false,
    title: row.title || `第 ${row.episode_number} 集 · 镜头 ${row.position}`,
    subtitle: `第 ${row.episode_number} 集 ${row.episode_title} · 镜头 ${row.position}`,
    prompt: row.video_prompt,
    media_object_id: row.media_object_id,
    poster_object_id: row.poster_object_id,
    duration_ms: row.duration_ms,
    episode_id: row.episode_id,
  }
}

export function cloneTimeline(timeline: CanvasTimeline | undefined): CanvasTimeline {
  return {
    clips: (timeline?.clips ?? []).map((clip) => ({ ...clip })),
    audio_tracks: (timeline?.audio_tracks ?? []).map((track) => ({ ...track })),
    subtitles: (timeline?.subtitles ?? []).map((subtitle) => ({ ...subtitle })),
  }
}

/** 深拷贝对口型参数（含嵌套 face_box），确保撤销栈/剪贴板/工作流隔离可变对象引用。 */
export function cloneLipSyncSettings(cfg: CanvasLipSyncSettings): CanvasLipSyncSettings {
  return {
    ...cfg,
    ...(cfg.face_box ? { face_box: { ...cfg.face_box } } : {}),
  }
}

/** 深拷贝镜头运镜参数，避免撤销栈/剪贴板/工作流之间共享可变引用。 */
export function cloneCameraControlSettings(cfg: CanvasCameraControlSettings): CanvasCameraControlSettings {
  return { ...cfg }
}

/** 深拷贝节点 settings（含嵌套 lighting、lip_sync、camera_control 与 stage3d 场景），避免撤销栈、剪贴板或队列之间共享可变引用。 */
export function cloneNodeSettings(settings: CanvasNodeSettings | undefined): CanvasNodeSettings {
  if (!settings) return {}
  const next: CanvasNodeSettings = { ...settings }
  if (settings.lighting) {
    next.lighting = cloneLightingSettings(settings.lighting)
  }
  if (settings.lip_sync) {
    next.lip_sync = cloneLipSyncSettings(settings.lip_sync)
  }
  if (settings.camera_control) {
    next.camera_control = cloneCameraControlSettings(settings.camera_control)
  }
  if (settings.motion_brush) {
    next.motion_brush = cloneMotionBrushSettings(settings.motion_brush)
  }
  if (settings.stage3d) {
    next.stage3d = cloneStage3DSettings(settings.stage3d)
  }
  if (Array.isArray(settings.style_tags)) {
    next.style_tags = [...settings.style_tags]
  }
  return next
}

/** 深拷贝单条 CanvasOp（含嵌套 settings 与 timeline）。 */
export function cloneCanvasOp(op: CanvasOp): CanvasOp {
  if (op.op === 'add_node') {
    return {
      ...op,
      ...(op.settings !== undefined ? { settings: cloneNodeSettings(op.settings) } : {}),
    }
  }
  if (op.op === 'update_node') {
    return {
      ...op,
      ...(op.settings !== undefined ? { settings: cloneNodeSettings(op.settings) } : {}),
    }
  }
  if (op.op === 'set_timeline') {
    return {
      ...op,
      timeline: cloneTimeline(op.timeline),
    }
  }
  return { ...op }
}

/** 递归键排序序列化，用于嵌套设置（如 lighting）与对象深比较。 */
export function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([k1], [k2]) => k1.localeCompare(k2))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`)
  return `{${entries.join(',')}}`
}

export function cloneCanvas(canvas: CanvasDetail): CanvasDetail {
  return {
    ...canvas,
    viewport: { ...canvas.viewport },
    timeline: cloneTimeline(canvas.timeline),
    groups: (canvas.groups ?? []).map((group) => ({ ...group })),
    nodes: canvas.nodes.map((node) => ({
      ...node,
      settings: cloneNodeSettings(node.settings),
      current_result: node.current_result ? { ...node.current_result, params: { ...node.current_result.params } } : null,
      latest_result: node.latest_result ? { ...node.latest_result, params: { ...node.latest_result.params } } : null,
      batch_results: (node.batch_results ?? []).map((r) => ({ ...r, params: { ...r.params } })),
      reference: node.reference ? { ...node.reference } : null,
    })),
    edges: canvas.edges.map((edge) => ({ ...edge, role: edge.role ?? 'default' })),
  }
}

function sameSettings(a: CanvasNodeSettings, b: CanvasNodeSettings): boolean {
  return canonicalSerialize(a) === canonicalSerialize(b)
}

/**
 * 权威解析节点当前激活结果是否为角色设定表（3×1 三视图或 2×2 多表情表）。
 * 仅读取 current_result.params，不信任 node.settings，避免用户切回普通历史图后误显示切图入口。
 */
export function resolveCurrentSheetMeta(node: CanvasNode): ResolvedSheetMeta | null {
  if (node.ref_type != null || node.type !== 'image') return null
  const cur = node.current_result
  if (!cur || cur.status !== 'ready' || !cur.media_object_id) return null
  const params = cur.params
  if (!params || typeof params !== 'object') return null
  const rawType = params.sheet_type
  if (rawType !== 'turnaround_3view' && rawType !== 'expression_2x2') return null
  const sheetType: CharacterSheetMode = rawType
  const cols = params.cols === 3 ? 3 : params.cols === 2 ? 2 : sheetType === 'turnaround_3view' ? 3 : 2
  const rows = params.rows === 1 ? 1 : params.rows === 2 ? 2 : sheetType === 'turnaround_3view' ? 1 : 2
  if (rows === 1 && cols !== 3) return null
  const expectedLen = cols * rows
  const rawLabels = Array.isArray(params.panel_labels)
    ? params.panel_labels.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  const panelLabels =
    rawLabels.length === expectedLen
      ? rawLabels
      : sheetType === 'turnaround_3view'
        ? ['正面视图', '侧面视图', '背面视图']
        : ['平静', '喜悦', '愤怒', '悲伤']
  return {
    sheetType,
    cols,
    rows,
    panelLabels,
    resultId: cur.id,
  }
}

/** 将单个操作乐观应用到本地画布副本。 */
export function applyOpLocally(
  canvas: CanvasDetail,
  op: CanvasOp,
  sources: CanvasSources | null = null,
): CanvasDetail {
  const now = new Date().toISOString()
  const existingGroups = canvas.groups ?? []
  switch (op.op) {
    case 'add_group': {
      if (existingGroups.some((g) => g.id === op.id)) return canvas
      const group: CanvasGroup = {
        id: op.id,
        canvas_id: canvas.id,
        title: op.title?.trim() || '新建分组',
        color: op.color ?? 'default',
        x: op.x,
        y: op.y,
        width: op.width,
        height: op.height,
        created_at: now,
        updated_at: now,
      }
      return { ...canvas, groups: [...existingGroups, group] }
    }
    case 'update_group': {
      let changed = false
      const groups = existingGroups.map((group) => {
        if (group.id !== op.id) return group
        changed = true
        return {
          ...group,
          title: op.title !== undefined ? op.title : group.title,
          color: op.color !== undefined ? op.color : group.color,
          x: op.x !== undefined ? op.x : group.x,
          y: op.y !== undefined ? op.y : group.y,
          width: op.width !== undefined ? op.width : group.width,
          height: op.height !== undefined ? op.height : group.height,
          updated_at: now,
        }
      })
      return changed ? { ...canvas, groups } : canvas
    }
    case 'delete_group': {
      const groups = existingGroups.filter((g) => g.id !== op.id)
      const nodes = canvas.nodes.map((node) => (node.group_id === op.id ? { ...node, group_id: null } : node))
      return { ...canvas, groups, nodes }
    }
    case 'add_node': {
      if (canvas.nodes.some((n) => n.id === op.id)) return canvas
      const refType = op.ref_type ?? null
      const refId = op.ref_id ?? null
      const node: CanvasNode = {
        id: op.id,
        canvas_id: canvas.id,
        group_id: op.group_id ?? null,
        type: op.type,
        x: op.x,
        y: op.y,
        width: op.width ?? null,
        height: op.height ?? null,
        ref_type: refType,
        ref_id: refId,
        text: refType || op.type === 'stage3d' ? '' : (op.text ?? ''),
        settings: refType
          ? {}
          : op.type === 'stage3d'
            ? {
                stage3d: op.settings?.stage3d
                  ? cloneStage3DSettings(op.settings.stage3d)
                  : createDefaultStage3DSettings(),
              }
            : cloneNodeSettings(op.settings),
        current_result_id: null,
        current_result: null,
        latest_result: null,
        result_count: 0,
        reference: refType && refId ? buildRefPreview(sources, refType, refId) : null,
        created_at: now,
        updated_at: now,
      }
      return { ...canvas, nodes: [...canvas.nodes, node] }
    }
    case 'update_node': {
      let changed = false
      const nodes = canvas.nodes.map((node) => {
        if (node.id !== op.id) return node
        changed = true
        return {
          ...node,
          x: op.x !== undefined ? op.x : node.x,
          y: op.y !== undefined ? op.y : node.y,
          width: op.width !== undefined ? op.width : node.width,
          height: op.height !== undefined ? op.height : node.height,
          group_id: op.group_id !== undefined ? op.group_id : node.group_id,
          text: op.text !== undefined && node.ref_type == null ? op.text : node.text,
          settings: op.settings !== undefined && node.ref_type == null ? cloneNodeSettings(op.settings) : node.settings,
          updated_at: now,
        }
      })
      return changed ? { ...canvas, nodes } : canvas
    }
    case 'delete_node': {
      const nodes = canvas.nodes.filter((n) => n.id !== op.id)
      const edges = canvas.edges.filter((e) => e.source_id !== op.id && e.target_id !== op.id)
      return { ...canvas, nodes, edges }
    }
    case 'add_edge': {
      if (canvas.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
        return canvas
      }
      return {
        ...canvas,
        edges: [
          ...canvas.edges,
          { source_id: op.source_id, target_id: op.target_id, role: op.role ?? 'default' },
        ],
      }
    }
    case 'update_edge': {
      let changed = false
      const edges = canvas.edges.map((e) => {
        if (e.source_id !== op.source_id || e.target_id !== op.target_id) return e
        if ((e.role ?? 'default') === op.role) return e
        changed = true
        return { ...e, role: op.role }
      })
      return changed ? { ...canvas, edges } : canvas
    }
    case 'delete_edge': {
      return {
        ...canvas,
        edges: canvas.edges.filter((e) => !(e.source_id === op.source_id && e.target_id === op.target_id)),
      }
    }
    case 'set_viewport': {
      return {
        ...canvas,
        viewport: { x: op.x, y: op.y, zoom: op.zoom },
      }
    }
    case 'set_timeline': {
      return {
        ...canvas,
        timeline: cloneTimeline(op.timeline),
      }
    }
    case 'set_current_result': {
      const nodes = canvas.nodes.map((node) => {
        if (node.id !== op.node_id) return node
        const fromBatch =
          op.result_id === null ? null : (node.batch_results ?? []).find((r) => r.id === op.result_id) ?? null
        const current =
          op.result_id === null
            ? null
            : fromBatch ??
              (node.current_result?.id === op.result_id
                ? node.current_result
                : node.latest_result?.id === op.result_id
                  ? node.latest_result
                  : node.current_result)
        return { ...node, current_result_id: op.result_id, current_result: current }
      })
      return { ...canvas, nodes }
    }
  }
}

export function applyOpsLocally(
  canvas: CanvasDetail,
  ops: readonly CanvasOp[],
  sources: CanvasSources | null = null,
): CanvasDetail {
  let cur = canvas
  for (const op of ops) cur = applyOpLocally(cur, op, sources)
  return cur
}

/**
 * 把新操作合并进待提交队列：
 * - 连续移动 / 编辑同一节点只保留最终值（若节点是本批次新建的，直接合入 add_node）；
 * - 连续 set_viewport 只保留最后一次；
 * - 新建后未提交就删除的节点直接抵消；
 * - 同一条边的加与删互相抵消。
 */
export function coalesceOps(existing: readonly CanvasOp[], incoming: CanvasOp): CanvasOp[] {
  const next = existing.map(cloneCanvasOp)
  const incomingClone = cloneCanvasOp(incoming)

  if (incomingClone.op === 'set_viewport') {
    const filtered: CanvasOp[] = next.filter((item) => item.op !== 'set_viewport')
    filtered.push(incomingClone)
    return filtered
  }

  if (incomingClone.op === 'set_timeline') {
    const filtered: CanvasOp[] = next.filter((item) => item.op !== 'set_timeline')
    filtered.push(incomingClone)
    return filtered
  }

  if (incoming.op === 'update_group') {
    const addIdx = next.findIndex((item) => item.op === 'add_group' && item.id === incoming.id)
    if (addIdx >= 0) {
      const target = next[addIdx] as Extract<CanvasOp, { op: 'add_group' }>
      next[addIdx] = {
        ...target,
        ...(incoming.title !== undefined ? { title: incoming.title } : {}),
        ...(incoming.color !== undefined ? { color: incoming.color } : {}),
        x: incoming.x !== undefined ? incoming.x : target.x,
        y: incoming.y !== undefined ? incoming.y : target.y,
        width: incoming.width !== undefined ? incoming.width : target.width,
        height: incoming.height !== undefined ? incoming.height : target.height,
      }
      return next
    }
    const updIdx = next.findIndex((item) => item.op === 'update_group' && item.id === incoming.id)
    if (updIdx >= 0) {
      const prev = next[updIdx] as Extract<CanvasOp, { op: 'update_group' }>
      next[updIdx] = {
        ...prev,
        ...(incoming.title !== undefined ? { title: incoming.title } : {}),
        ...(incoming.color !== undefined ? { color: incoming.color } : {}),
        ...(incoming.x !== undefined ? { x: incoming.x } : {}),
        ...(incoming.y !== undefined ? { y: incoming.y } : {}),
        ...(incoming.width !== undefined ? { width: incoming.width } : {}),
        ...(incoming.height !== undefined ? { height: incoming.height } : {}),
      }
      return next
    }
    next.push({ ...incoming })
    return next
  }

  if (incoming.op === 'delete_group') {
    const addedLocally = next.some((item) => item.op === 'add_group' && item.id === incoming.id)
    const stripped: CanvasOp[] = []
    for (const item of next) {
      if ((item.op === 'add_group' || item.op === 'update_group') && item.id === incoming.id) continue
      if (item.op === 'add_node' && item.group_id === incoming.id) {
        stripped.push({ ...item, group_id: null })
        continue
      }
      if (item.op === 'update_node' && item.group_id === incoming.id) {
        const rest = { ...item }
        delete rest.group_id
        if (Object.keys(rest).length > 2) stripped.push(rest)
        continue
      }
      stripped.push(item)
    }
    if (!addedLocally) stripped.push({ ...incoming })
    return stripped
  }

  if (incoming.op === 'update_node') {
    const addIdx = next.findIndex((item) => item.op === 'add_node' && item.id === incoming.id)
    if (addIdx >= 0) {
      const target = next[addIdx] as Extract<CanvasOp, { op: 'add_node' }>
      next[addIdx] = {
        ...target,
        x: incoming.x !== undefined ? incoming.x : target.x,
        y: incoming.y !== undefined ? incoming.y : target.y,
        width: incoming.width !== undefined ? incoming.width : target.width,
        height: incoming.height !== undefined ? incoming.height : target.height,
        ...(incoming.group_id !== undefined ? { group_id: incoming.group_id } : {}),
        ...(target.ref_type == null && incoming.text !== undefined ? { text: incoming.text } : {}),
        ...(target.ref_type == null && incoming.settings !== undefined
          ? { settings: cloneNodeSettings(incoming.settings) }
          : {}),
      }
      return next
    }
    const updIdx = next.findIndex((item) => item.op === 'update_node' && item.id === incoming.id)
    if (updIdx >= 0) {
      const prev = next[updIdx] as Extract<CanvasOp, { op: 'update_node' }>
      next[updIdx] = {
        ...prev,
        ...(incoming.x !== undefined ? { x: incoming.x } : {}),
        ...(incoming.y !== undefined ? { y: incoming.y } : {}),
        ...(incoming.width !== undefined ? { width: incoming.width } : {}),
        ...(incoming.height !== undefined ? { height: incoming.height } : {}),
        ...(incoming.group_id !== undefined ? { group_id: incoming.group_id } : {}),
        ...(incoming.text !== undefined ? { text: incoming.text } : {}),
        ...(incoming.settings !== undefined ? { settings: cloneNodeSettings(incoming.settings) } : {}),
      }
      return next
    }
    next.push(cloneCanvasOp(incoming))
    return next
  }

  if (incoming.op === 'delete_node') {
    const addedLocally = next.some((item) => item.op === 'add_node' && item.id === incoming.id)
    const stripped = next.filter((item) => {
      if ((item.op === 'add_node' || item.op === 'update_node') && item.id === incoming.id) return false
      if (item.op === 'set_current_result' && item.node_id === incoming.id) return false
      if (
        (item.op === 'add_edge' || item.op === 'update_edge' || item.op === 'delete_edge') &&
        (item.source_id === incoming.id || item.target_id === incoming.id)
      ) {
        return false
      }
      return true
    })
    if (!addedLocally) stripped.push({ ...incoming })
    return stripped
  }

  if (incoming.op === 'add_edge') {
    const delIdx = next.findIndex(
      (item) =>
        item.op === 'delete_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (delIdx >= 0) {
      next.splice(delIdx, 1)
      if (incoming.role && incoming.role !== 'default') {
        next.push({
          op: 'update_edge',
          source_id: incoming.source_id,
          target_id: incoming.target_id,
          role: incoming.role,
        })
      }
      return next
    }
    const dupIdx = next.findIndex(
      (item) =>
        item.op === 'add_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (dupIdx < 0) next.push({ ...incoming })
    else if (incoming.role) {
      const prev = next[dupIdx] as Extract<CanvasOp, { op: 'add_edge' }>
      next[dupIdx] = { ...prev, role: incoming.role }
    }
    return next
  }

  if (incoming.op === 'update_edge') {
    const addIdx = next.findIndex(
      (item) =>
        item.op === 'add_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (addIdx >= 0) {
      const prev = next[addIdx] as Extract<CanvasOp, { op: 'add_edge' }>
      next[addIdx] = { ...prev, role: incoming.role }
      return next
    }
    const updIdx = next.findIndex(
      (item) =>
        item.op === 'update_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (updIdx >= 0) {
      next[updIdx] = { ...incoming }
      return next
    }
    next.push({ ...incoming })
    return next
  }

  if (incoming.op === 'delete_edge') {
    const cleaned = next.filter(
      (item) =>
        !(item.op === 'update_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id),
    )
    const addIdx = cleaned.findIndex(
      (item) =>
        item.op === 'add_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (addIdx >= 0) {
      cleaned.splice(addIdx, 1)
      return cleaned
    }
    const dup = cleaned.some(
      (item) =>
        item.op === 'delete_edge' && item.source_id === incoming.source_id && item.target_id === incoming.target_id,
    )
    if (!dup) cleaned.push({ ...incoming })
    return cleaned
  }

  if (incoming.op === 'set_current_result') {
    const filtered = next.filter(
      (item) => !(item.op === 'set_current_result' && item.node_id === incoming.node_id),
    )
    filtered.push({ ...incoming })
    return filtered
  }

  next.push(cloneCanvasOp(incoming))
  return next
}

export function coalesceOpList(existing: readonly CanvasOp[], incomingList: readonly CanvasOp[]): CanvasOp[] {
  let acc = existing.map(cloneCanvasOp)
  for (const op of incomingList) acc = coalesceOps(acc, op)
  return acc
}

/**
 * 409 冲突重放（纯函数）：
 * - 在服务端最新状态上逐条验证 pendingOps；
 * - 仍有效且无内容冲突的操作进入 validOps 并应用到 replayedCanvas；
 * - 失效的操作（目标节点已被删、连线成环等）挑出到 droppedOps；
 * - 若提供了 baseCanvas，且同一节点的文本/参数在服务端也被改动过，挑出到 conflicts 交给用户决定。
 */
export function replayOpsOnServer(
  serverCanvas: CanvasDetail,
  pendingOps: readonly CanvasOp[],
  baseCanvas: CanvasDetail | null = null,
  sources: CanvasSources | null = null,
  limits: CanvasLimits = {},
): CanvasReplayResult {
  const maxNodes = limits.max_nodes_per_canvas ?? MAX_NODES_PER_CANVAS
  const maxGroups = limits.max_groups_per_canvas ?? MAX_GROUPS_PER_CANVAS
  let working = cloneCanvas(serverCanvas)
  const validOps: CanvasOp[] = []
  const droppedOps: CanvasOpIssue[] = []
  const conflicts: CanvasOpIssue[] = []
  let redundantCount = 0

  const baseNodes = new Map<string, CanvasNode>()
  if (baseCanvas) {
    for (const n of baseCanvas.nodes) baseNodes.set(n.id, n)
  }
  let expectedTimeline: CanvasTimeline | null = baseCanvas ? cloneTimeline(baseCanvas.timeline) : null
  const sameTimeline = (a: CanvasTimeline | undefined, b: CanvasTimeline | undefined) =>
    canonicalSerialize(cloneTimeline(a)) === canonicalSerialize(cloneTimeline(b))

  for (const op of pendingOps) {
    switch (op.op) {
      case 'add_group': {
        if ((working.groups ?? []).some((g) => g.id === op.id)) {
          droppedOps.push({ op, reason: '画布上已存在同 ID 分组', kind: 'dropped' })
          continue
        }
        if ((working.groups ?? []).length >= maxGroups) {
          droppedOps.push({ op, reason: `画布分组数已达上限（${maxGroups}）`, kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'update_group': {
        const cur = (working.groups ?? []).find((g) => g.id === op.id)
        if (!cur) {
          droppedOps.push({ op, reason: '目标分组已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'delete_group': {
        if (!(working.groups ?? []).some((g) => g.id === op.id)) {
          redundantCount += 1
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'add_node': {
        if (working.nodes.some((n) => n.id === op.id)) {
          droppedOps.push({ op, reason: '画布上已存在同 ID 节点', kind: 'dropped' })
          continue
        }
        if (working.nodes.length >= maxNodes) {
          droppedOps.push({ op, reason: `画布节点数已达上限（${maxNodes}）`, kind: 'dropped' })
          continue
        }
        const safeOp: CanvasOp =
          op.group_id && !(working.groups ?? []).some((g) => g.id === op.group_id)
            ? { ...op, group_id: null }
            : op
        working = applyOpLocally(working, safeOp, sources)
        validOps.push(safeOp)
        break
      }
      case 'update_node': {
        const cur = working.nodes.find((n) => n.id === op.id)
        if (!cur) {
          droppedOps.push({ op, reason: '目标节点已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        if (cur.ref_type != null && (op.text !== undefined || op.settings !== undefined)) {
          droppedOps.push({ op, reason: '引用节点只读，无法修改文本或参数', kind: 'dropped' })
          continue
        }
        if (op.group_id && !(working.groups ?? []).some((g) => g.id === op.group_id)) {
          droppedOps.push({ op, reason: '目标分组已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        const base = baseNodes.get(op.id)
        const textConflict =
          op.text !== undefined && base !== undefined && base.text !== cur.text && op.text !== cur.text
        const settingsConflict =
          op.settings !== undefined &&
          base !== undefined &&
          !sameSettings(base.settings, cur.settings) &&
          !sameSettings(op.settings, cur.settings)
        if (textConflict || settingsConflict) {
          const reasons: string[] = []
          if (textConflict) reasons.push('节点文本已被另一窗口修改')
          if (settingsConflict) reasons.push('节点生成参数已被另一窗口修改')
          conflicts.push({ op, reason: reasons.join('，'), kind: 'conflict' })
          // 如果此 op 还同时包含位移，把位移剥离保留，避免用户白拖
          if (op.x !== undefined || op.y !== undefined || op.width !== undefined || op.height !== undefined) {
            const geomOp: CanvasOp = {
              op: 'update_node',
              id: op.id,
              ...(op.x !== undefined ? { x: op.x } : {}),
              ...(op.y !== undefined ? { y: op.y } : {}),
              ...(op.width !== undefined ? { width: op.width } : {}),
              ...(op.height !== undefined ? { height: op.height } : {}),
            }
            working = applyOpLocally(working, geomOp, sources)
            validOps.push(geomOp)
          }
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'delete_node': {
        const exists = working.nodes.some((n) => n.id === op.id)
        if (!exists) {
          redundantCount += 1
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'add_edge': {
        if (working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
          redundantCount += 1
          continue
        }
        const check = validateConnection(
          working.nodes,
          working.edges,
          op.source_id,
          op.target_id,
          op.role ?? 'default',
        )
        if (!check.ok) {
          droppedOps.push({ op, reason: check.reason, kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'update_edge': {
        const edgeExists = working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)
        if (!edgeExists) {
          droppedOps.push({ op, reason: '目标连线已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        const src = working.nodes.find((n) => n.id === op.source_id)
        const dst = working.nodes.find((n) => n.id === op.target_id)
        if (!src || !dst) {
          droppedOps.push({ op, reason: '连线端点节点不存在', kind: 'dropped' })
          continue
        }
        const check = validateEdgeRole(
          src,
          dst,
          op.role,
          working.edges,
          { sourceId: op.source_id, targetId: op.target_id },
          new Map(working.nodes.map((n) => [n.id, n])),
        )
        if (!check.ok) {
          droppedOps.push({ op, reason: check.reason, kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'delete_edge': {
        if (!working.edges.some((e) => e.source_id === op.source_id && e.target_id === op.target_id)) {
          redundantCount += 1
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'set_viewport': {
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
      case 'set_timeline': {
        const nextTimeline = cloneTimeline(op.timeline)
        const serverTimeline = cloneTimeline(working.timeline)
        if (sameTimeline(serverTimeline, nextTimeline)) {
          redundantCount += 1
          expectedTimeline = nextTimeline
          continue
        }
        if (expectedTimeline === null || sameTimeline(expectedTimeline, serverTimeline)) {
          working = applyOpLocally(working, op, sources)
          validOps.push(op)
          expectedTimeline = nextTimeline
          break
        }
        // 服务端时间线已被另一窗口修改：仅在本地变更为「纯音频轨追加」且不越界时自动合并，否则上报冲突。
        const sameClips = canonicalSerialize(expectedTimeline.clips) === canonicalSerialize(nextTimeline.clips)
        const sameSubtitles =
          canonicalSerialize(expectedTimeline.subtitles) === canonicalSerialize(nextTimeline.subtitles)
        const baseAudioLen = expectedTimeline.audio_tracks.length
        const isPureAudioAppend =
          sameClips &&
          sameSubtitles &&
          nextTimeline.audio_tracks.length > baseAudioLen &&
          canonicalSerialize(nextTimeline.audio_tracks.slice(0, baseAudioLen)) ===
            canonicalSerialize(expectedTimeline.audio_tracks)
        if (!isPureAudioAppend) {
          conflicts.push({ op, reason: '时间线已被另一窗口修改，请确认合并方式', kind: 'conflict' })
          continue
        }
        const existingIds = new Set(serverTimeline.audio_tracks.map((t) => t.id))
        const appended = nextTimeline.audio_tracks.slice(baseAudioLen).filter((t) => !existingIds.has(t.id))
        if (appended.length === 0) {
          redundantCount += 1
          expectedTimeline = nextTimeline
          continue
        }
        const missingAudioNode = appended.some((track) => {
          const target = working.nodes.find((n) => n.id === track.node_id)
          return !target || target.type !== 'audio'
        })
        if (missingAudioNode) {
          droppedOps.push({ op, reason: '目标音频节点已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        if (serverTimeline.audio_tracks.length + appended.length > MAX_TIMELINE_AUDIO_TRACKS) {
          conflicts.push({
            op,
            reason: `合并后时间线音轨数超过上限（${MAX_TIMELINE_AUDIO_TRACKS} 条），请确认合并方式`,
            kind: 'conflict',
          })
          continue
        }
        const mergedOp: CanvasOp = {
          op: 'set_timeline',
          timeline: {
            ...serverTimeline,
            audio_tracks: [...serverTimeline.audio_tracks, ...appended.map((t) => ({ ...t }))],
          },
        }
        working = applyOpLocally(working, mergedOp, sources)
        validOps.push(mergedOp)
        expectedTimeline = nextTimeline
        break
      }
      case 'set_current_result': {
        const cur = working.nodes.find((n) => n.id === op.node_id)
        if (!cur) {
          droppedOps.push({ op, reason: '目标节点已在最新画布中被删除', kind: 'dropped' })
          continue
        }
        if (cur.ref_type != null) {
          droppedOps.push({ op, reason: '引用节点不能切换历史结果', kind: 'dropped' })
          continue
        }
        working = applyOpLocally(working, op, sources)
        validOps.push(op)
        break
      }
    }
  }

  return {
    replayedCanvas: working,
    validOps,
    droppedOps,
    conflicts,
    redundantCount,
    canAutoReplay: droppedOps.length === 0 && conflicts.length === 0,
  }
}

/** 计算把 serverCanvas 强制覆盖为 localCanvas 所需的合法操作批次（用于冲突兜底「保留我的版本并覆盖」）。 */
export function buildForceOverwriteOps(serverCanvas: CanvasDetail, localCanvas: CanvasDetail): CanvasOp[] {
  const ops: CanvasOp[] = []
  const serverGroups = new Map((serverCanvas.groups ?? []).map((g) => [g.id, g]))
  const localGroups = new Map((localCanvas.groups ?? []).map((g) => [g.id, g]))
  const serverNodes = new Map(serverCanvas.nodes.map((n) => [n.id, n]))
  const localNodes = new Map(localCanvas.nodes.map((n) => [n.id, n]))

  const deletedNodeIds = new Set<string>()
  for (const sNode of serverCanvas.nodes) {
    if (!localNodes.has(sNode.id)) deletedNodeIds.add(sNode.id)
  }

  const localEdgeKeys = new Set(localCanvas.edges.map((e) => edgeKey(e.source_id, e.target_id)))
  const serverEdgeKeys = new Set(serverCanvas.edges.map((e) => edgeKey(e.source_id, e.target_id)))

  // 1. 先删不需要的旧边（端点会被删的边由 delete_node 级联清理，避免冗余）
  for (const sEdge of serverCanvas.edges) {
    if (deletedNodeIds.has(sEdge.source_id) || deletedNodeIds.has(sEdge.target_id)) continue
    if (!localEdgeKeys.has(edgeKey(sEdge.source_id, sEdge.target_id))) {
      ops.push({ op: 'delete_edge', source_id: sEdge.source_id, target_id: sEdge.target_id })
    }
  }

  // 2. 删除本地不存在的服务端节点与分组
  for (const id of deletedNodeIds) {
    ops.push({ op: 'delete_node', id })
  }
  for (const sGroup of serverCanvas.groups ?? []) {
    if (!localGroups.has(sGroup.id)) {
      ops.push({ op: 'delete_group', id: sGroup.id })
    }
  }

  // 3. 新增与更新分组（先于节点创建，确保节点 group_id 有效）
  for (const lGroup of localCanvas.groups ?? []) {
    const sGroup = serverGroups.get(lGroup.id)
    if (!sGroup) {
      ops.push({
        op: 'add_group',
        id: lGroup.id,
        title: lGroup.title,
        color: lGroup.color,
        x: lGroup.x,
        y: lGroup.y,
        width: lGroup.width,
        height: lGroup.height,
      })
      continue
    }
    const patch: Extract<CanvasOp, { op: 'update_group' }> = { op: 'update_group', id: lGroup.id }
    let dirty = false
    if (lGroup.title !== sGroup.title) { patch.title = lGroup.title; dirty = true }
    if (lGroup.color !== sGroup.color) { patch.color = lGroup.color; dirty = true }
    if (lGroup.x !== sGroup.x) { patch.x = lGroup.x; dirty = true }
    if (lGroup.y !== sGroup.y) { patch.y = lGroup.y; dirty = true }
    if (lGroup.width !== sGroup.width) { patch.width = lGroup.width; dirty = true }
    if (lGroup.height !== sGroup.height) { patch.height = lGroup.height; dirty = true }
    if (dirty) ops.push(patch)
  }

  // 4. 新增本地存在但服务端没有的节点
  for (const lNode of localCanvas.nodes) {
    if (serverNodes.has(lNode.id)) continue
    ops.push({
      op: 'add_node',
      id: lNode.id,
      type: lNode.type,
      x: lNode.x,
      y: lNode.y,
      ...(lNode.width != null ? { width: lNode.width } : {}),
      ...(lNode.height != null ? { height: lNode.height } : {}),
      ...(lNode.group_id != null ? { group_id: lNode.group_id } : {}),
      ...(lNode.ref_type != null && lNode.ref_id != null
        ? { ref_type: lNode.ref_type, ref_id: lNode.ref_id }
        : { text: lNode.text, settings: cloneNodeSettings(lNode.settings) }),
    })
  }

  // 5. 更新两边都存在的节点差异
  for (const lNode of localCanvas.nodes) {
    const sNode = serverNodes.get(lNode.id)
    if (!sNode) continue
    const patch: Extract<CanvasOp, { op: 'update_node' }> = { op: 'update_node', id: lNode.id }
    let dirty = false
    if (lNode.x !== sNode.x) {
      patch.x = lNode.x
      dirty = true
    }
    if (lNode.y !== sNode.y) {
      patch.y = lNode.y
      dirty = true
    }
    if (lNode.width !== sNode.width) {
      patch.width = lNode.width
      dirty = true
    }
    if (lNode.height !== sNode.height) {
      patch.height = lNode.height
      dirty = true
    }
    if ((lNode.group_id ?? null) !== (sNode.group_id ?? null)) {
      patch.group_id = lNode.group_id ?? null
      dirty = true
    }
    if (lNode.ref_type == null && sNode.ref_type == null) {
      if (lNode.text !== sNode.text) {
        patch.text = lNode.text
        dirty = true
      }
      if (!sameSettings(lNode.settings, sNode.settings)) {
        patch.settings = cloneNodeSettings(lNode.settings)
        dirty = true
      }
    }
    if (dirty) ops.push(patch)
    if (lNode.ref_type == null && lNode.current_result_id !== sNode.current_result_id) {
      ops.push({ op: 'set_current_result', node_id: lNode.id, result_id: lNode.current_result_id })
    }
  }

  // 5. 补加本地有但服务端没有的边，以及同步已有边的角色变更
  const serverEdgeByKey = new Map(serverCanvas.edges.map((e) => [edgeKey(e.source_id, e.target_id), e]))
  // 先降级为非唯一角色，再升级唯一角色，防止同一视频节点首尾帧互换时临时撞车
  for (const lEdge of localCanvas.edges) {
    const sEdge = serverEdgeByKey.get(edgeKey(lEdge.source_id, lEdge.target_id))
    const lRole = lEdge.role ?? 'default'
    if (sEdge && (sEdge.role ?? 'default') !== lRole && lRole !== 'first_frame' && lRole !== 'last_frame') {
      ops.push({ op: 'update_edge', source_id: lEdge.source_id, target_id: lEdge.target_id, role: lRole })
    }
  }
  for (const lEdge of localCanvas.edges) {
    const k = edgeKey(lEdge.source_id, lEdge.target_id)
    const lRole = lEdge.role ?? 'default'
    if (!serverEdgeKeys.has(k)) {
      ops.push({
        op: 'add_edge',
        source_id: lEdge.source_id,
        target_id: lEdge.target_id,
        ...(lRole !== 'default' ? { role: lRole } : {}),
      })
    } else {
      const sEdge = serverEdgeByKey.get(k)!
      if ((sEdge.role ?? 'default') !== lRole && (lRole === 'first_frame' || lRole === 'last_frame')) {
        ops.push({ op: 'update_edge', source_id: lEdge.source_id, target_id: lEdge.target_id, role: lRole })
      }
    }
  }

  // 6. 时间轴与视角
  const st = JSON.stringify(cloneTimeline(serverCanvas.timeline))
  const lt = JSON.stringify(cloneTimeline(localCanvas.timeline))
  if (st !== lt && localCanvas.timeline) {
    ops.push({ op: 'set_timeline', timeline: cloneTimeline(localCanvas.timeline) })
  }
  const sv = serverCanvas.viewport
  const lv = localCanvas.viewport
  if (sv.x !== lv.x || sv.y !== lv.y || sv.zoom !== lv.zoom) {
    ops.push({ op: 'set_viewport', x: lv.x, y: lv.y, zoom: lv.zoom })
  }

  return ops
}

export function createNodeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase()
  }
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${((Math.floor(Math.random() * 4) + 8).toString(16))}${hex(3)}-${hex(12)}`
}

const SHOT_SIZE_LABELS: Record<string, string> = {
  extreme_wide: '大远景',
  wide: '全景',
  medium: '中景',
  close_up: '近景特写',
  extreme_close_up: '大特写',
}

/** 纯函数：将 3D 导演机位台参数映射为中文机位摘要。 */
export function describeCameraRig(
  yaw: number,
  pitch: number,
  shotSize: string,
  focal: string,
): string {
  const yawText =
    Math.abs(yaw) <= 20
      ? '正面'
      : yaw > 20 && yaw <= 65
        ? '右前 3/4'
        : yaw > 65 && yaw <= 115
          ? '右侧 90°'
          : yaw > 115 && yaw < 160
            ? '右后过肩'
            : yaw < -20 && yaw >= -65
              ? '左前 3/4'
              : yaw < -65 && yaw >= -115
                ? '左侧 90°'
                : yaw < -115 && yaw > -160
                  ? '左后过肩'
                  : '背面跟拍'
  const pitchText = pitch <= -18 ? '低角仰拍' : pitch < 12 ? '平视机位' : pitch < 32 ? '轻度俯拍' : '高空俯拍'
  const sizeLabel = SHOT_SIZE_LABELS[shotSize] ?? '中景'
  return `${yawText} (${yaw > 0 ? `+${yaw}` : yaw}°) · ${pitchText} (${pitch > 0 ? `+${pitch}` : pitch}°) · ${sizeLabel} · ${focal}`
}

/** 读取节点当前可用视频媒体信息（支持普通视频节点与分镜引用节点）。 */
export function resolveVideoNodeMedia(node: CanvasNode): {
  mediaObjectId: string
  posterObjectId: string | null
  durationMs: number
  label: string
} | null {
  if (node.type !== 'video') return null
  if (node.ref_type === 'shot') {
    if (!node.reference || node.reference.deleted || !node.reference.media_object_id) return null
    return {
      mediaObjectId: node.reference.media_object_id,
      posterObjectId: node.reference.poster_object_id,
      durationMs: node.reference.duration_ms ?? 5000,
      label: node.reference.title || `分镜 ${node.id.slice(0, 6)}`,
    }
  }
  const cur = node.current_result
  if (!cur || cur.status !== 'ready' || !cur.media_object_id) return null
  return {
    mediaObjectId: cur.media_object_id,
    posterObjectId: cur.poster_object_id,
    durationMs: cur.duration_ms ?? 5000,
    label: node.text.trim().slice(0, 18) || `镜头 ${node.id.slice(0, 6)}`,
  }
}

/** 读取节点当前可用音频媒体信息。 */
export function resolveAudioNodeMedia(node: CanvasNode): {
  mediaObjectId: string
  durationMs: number
  label: string
} | null {
  if (node.type !== 'audio' || node.ref_type != null) return null
  const cur = node.current_result
  if (!cur || cur.status !== 'ready' || !cur.media_object_id) return null
  const filename = typeof cur.params?.filename === 'string' && cur.params.filename.trim() ? cur.params.filename.trim() : ''
  return {
    mediaObjectId: cur.media_object_id,
    durationMs: cur.duration_ms ?? 3000,
    label: node.text.trim().slice(0, 18) || filename || `音频 ${node.id.slice(0, 6)}`,
  }
}

/** 按坐标与拓扑顺序收集画布内全部就绪的终端视频节点，生成时间线片段列表（自动排除已被下游就绪视频消费的源视频）。 */
export function collectReadyVideoClips(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
): CanvasTimelineClip[] {
  const allReadyVideos = nodes.filter((n) => resolveVideoNodeMedia(n) !== null)
  if (allReadyVideos.length === 0) return []
  const readyVideoIds = new Set(allReadyVideos.map((n) => n.id))
  const readyPlainVideoIds = new Set(allReadyVideos.filter((n) => n.ref_type == null).map((n) => n.id))
  const consumedByDownstream = new Set<string>()
  for (const e of edges) {
    if (readyVideoIds.has(e.source_id) && readyPlainVideoIds.has(e.target_id) && e.source_id !== e.target_id) {
      consumedByDownstream.add(e.source_id)
    }
  }
  const readyVideos = allReadyVideos.filter((n) => !consumedByDownstream.has(n.id))
  if (readyVideos.length === 0) return []
  const rank = new Map<string, number>()
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const indeg = new Map<string, number>()
  const nexts = new Map<string, string[]>()
  for (const n of nodes) {
    indeg.set(n.id, 0)
    nexts.set(n.id, [])
  }
  for (const e of edges) {
    if (!byId.has(e.source_id) || !byId.has(e.target_id)) continue
    nexts.get(e.source_id)!.push(e.target_id)
    indeg.set(e.target_id, (indeg.get(e.target_id) ?? 0) + 1)
  }
  const q: string[] = []
  for (const [id, deg] of indeg) {
    if (deg === 0) {
      rank.set(id, 0)
      q.push(id)
    }
  }
  let head = 0
  while (head < q.length) {
    const cur = q[head++]
    const curR = rank.get(cur) ?? 0
    for (const nxt of nexts.get(cur) ?? []) {
      rank.set(nxt, Math.max(rank.get(nxt) ?? 0, curR + 1))
      const d = (indeg.get(nxt) ?? 1) - 1
      indeg.set(nxt, d)
      if (d === 0) q.push(nxt)
    }
  }
  const ordered = [...readyVideos].sort((a, b) => {
    const ra = rank.get(a.id) ?? 0
    const rb = rank.get(b.id) ?? 0
    if (ra !== rb) return ra - rb
    const rowA = Math.floor(a.y / 80)
    const rowB = Math.floor(b.y / 80)
    if (rowA !== rowB) return rowA - rowB
    if (a.x !== b.x) return a.x - b.x
    if (a.y !== b.y) return a.y - b.y
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return ordered.map((n, idx) => ({
    id: `clip-${idx + 1}-${n.id.slice(0, 6)}`,
    node_id: n.id,
    trim_start_ms: 0,
    trim_end_ms: null,
    mute: false,
    transition: 'cut',
    transition_ms: 400,
  }))
}

/** 计算时间线成片总时长（毫秒），计入单段裁剪与转场叠化时长。 */
export function computeTimelineDurationMs(
  timeline: { clips?: readonly CanvasTimelineClip[] } | undefined,
  nodes: readonly CanvasNode[],
): number {
  const clips = timeline?.clips ?? []
  if (clips.length === 0) return 0
  const byId = new Map(nodes.map((n) => [n.id, n]))
  let total = 0
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]
    const node = byId.get(clip.node_id)
    const media = node ? resolveVideoNodeMedia(node) : null
    const rawDur = media?.durationMs ?? 5000
    const start = Math.max(0, clip.trim_start_ms ?? 0)
    const end = clip.trim_end_ms != null && clip.trim_end_ms > 0 ? Math.min(rawDur, clip.trim_end_ms) : rawDur
    const seg = Math.max(100, end - start)
    if (i > 0 && (clip.transition === 'fade' || clip.transition === 'dissolve')) {
      const tr = Math.min(clip.transition_ms ?? 400, Math.floor(total * 0.4), Math.floor(seg * 0.4))
      total = Math.max(100, total + seg - Math.max(0, tr))
    } else {
      total += seg
    }
  }
  return total
}

// 与后端 app/schemas/*.py 对齐的类型定义

export interface User {
  has_local_password?: boolean
  id: number
  username: string
  is_admin: boolean
  is_super_admin: boolean
  effective_permissions: PermissionCode[]
  authorization_revision: number
  roles: RoleBrief[]
  created_at: string
}

export interface AuthConfig {
  registration_enabled: boolean
  /** 已启用的内置功能插件标识。旧后端缺失时视为空。 */
  enabled_plugins?: string[]
  /** 已安装且启用的社区插件。旧后端缺失时视为空。 */
  community_plugins?: CommunityPluginPublic[]
  /** 部署是否开启 MCP 插件（关闭时隐藏入口）；旧后端没有该字段时按开启处理 */
  mcp_enabled?: boolean
}

export type CommunityPluginIcon = 'appstore' | 'chart' | 'book' | 'bulb' | 'tool' | 'edit' | 'cluster' | 'compass' | 'file' | 'robot'

export interface CommunityPluginNav {
  group: string
  label: string
  icon: CommunityPluginIcon
}

export interface CommunityPluginPage {
  path: string
  entry: string
  nav: CommunityPluginNav | null
}

export interface CommunityPluginPages {
  global: CommunityPluginPage[]
  project: CommunityPluginPage[]
}

export interface CommunityPluginPublic {
  id: string
  name: string
  description: string
  version: string
  pages: CommunityPluginPages
  permissions: string[]
  has_settings: boolean
}

export interface CommunitySourceCreate {
  name: string
  repo: string
  branch?: string
  index_path?: string
  enabled?: boolean
  token?: string | null
}

/** 省略保持；token 的空串或 null 清除凭据，其他字段不可提交 null。 */
export interface CommunitySourceUpdate {
  revision: number
  name?: string
  repo?: string
  branch?: string
  index_path?: string
  enabled?: boolean
  token?: string | null
}

export interface CommunityRevision { revision: number }

export interface CommunitySource {
  id: number
  name: string
  repo: string
  branch: string
  index_path: string
  enabled: boolean
  has_token: boolean
  cached_index: Record<string, unknown>[] | null
  last_synced_at: string | null
  last_error: string | null
  revision: number
  created_at: string
  updated_at: string
}

export interface CommunitySourceList { items: CommunitySource[] }

export interface CommunityPluginInstall {
  source_id?: number | null
  entry_id?: string | null
  github_repo?: string | null
  github_ref?: string | null
  token?: string | null
  enable_after_install?: boolean
}

export interface CommunityPluginUpdate extends CommunityRevision {
  github_ref?: string | null
  token?: string | null
}

export interface CommunityPluginEnabled extends CommunityRevision { enabled: boolean }

export interface CommunityPlugin {
  id: string
  name: string
  description: string
  version: string
  author: string
  homepage: string | null
  source_id: number | null
  github_repo: string
  github_ref: string
  resolved_sha: string | null
  package_sha256: string
  enabled: boolean
  revision: number
  has_token: boolean
  has_settings: boolean
  permissions: string[]
  csp_connect_src: string[]
  manifest_json: Record<string, unknown>
  installed_at: string
  updated_at: string
}

export interface CommunityPluginList { items: CommunityPlugin[] }

export interface CommunityLaunchIn {
  project_id?: number | null
  page_path?: string | null
}

export interface CommunityProjectCapabilities {
  can_read: boolean
  can_edit_content: boolean
  can_use_ai: boolean
}

export interface CommunityLaunch {
  plugin_id: string
  version: string
  launch_url: string
  permissions: string[]
  csp_connect_src: string[]
  has_settings: boolean
  project_capabilities: CommunityProjectCapabilities | null
}

export type CommunityKvScope = { scope: 'project'; project_id: number } | { scope: 'user'; project_id?: never }
export interface CommunityKvPutIn { value: unknown }
export interface CommunityKv { key: string; value: unknown }
export interface CommunityKvList { items: CommunityKv[] }

export type CommunityHostReadAction = 'project.get' | 'chapters.list' | 'chapters.get' | 'characters.list' | 'world.list' | 'outlines.list' | 'organizations.list' | 'relationships.list'
export type CommunityHostWriteAction = 'chapters.create' | 'chapters.update' | 'characters.create' | 'characters.update' | 'world.create' | 'world.update'

export interface CommunityHostReadIn {
  action: CommunityHostReadAction
  project_id: number
  params?: Record<string, unknown>
}

export interface CommunityHostWriteIn {
  action: CommunityHostWriteAction
  project_id: number
  params?: Record<string, unknown>
}

export interface CommunityAIMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface CommunityAICompleteIn {
  messages: CommunityAIMessage[]
  project_id?: number | null
  ai_config_id?: number | null
  temperature?: number | null
  max_tokens?: number | null
}

export interface CommunityAIComplete {
  text: string
  usage: { input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null }
}

export type SystemSettingBoolKey = 'registration_enabled' | 'auto_analyze_enabled' | 'mcp_enabled' | 'task_admission_closed'
export type SystemSettingIntKey = 'task_max_concurrency' | 'task_max_per_user' | 'open_api_rate_limit_per_minute'
export type SystemSettingKey = SystemSettingBoolKey | SystemSettingIntKey
export type SystemSettingSource = 'admin' | 'deployment' | 'default'

interface SystemSettingItemBase {
  source: SystemSettingSource
  deployment_source: 'deployment' | 'default'
  overridden: boolean
  requires_restart: false
}

export interface SystemSettingBoolItem extends SystemSettingItemBase {
  key: SystemSettingBoolKey
  value: boolean
  deployment_value: boolean
  default_value: boolean
}

export interface SystemSettingIntItem extends SystemSettingItemBase {
  key: SystemSettingIntKey
  value: number
  deployment_value: number
  default_value: number
}

export type SystemSettingItem = SystemSettingBoolItem | SystemSettingIntItem

export interface SystemSettings {
  revision: number
  updated_at: string | null
  items: SystemSettingItem[]
}

/** 省略保持，null取消后台覆盖；false是明确关闭，不是恢复部署。 */
export interface SystemSettingChanges {
  registration_enabled?: boolean | null
  task_max_concurrency?: number | null
  task_max_per_user?: number | null
  auto_analyze_enabled?: boolean | null
  mcp_enabled?: boolean | null
  task_admission_closed?: boolean | null
  open_api_rate_limit_per_minute?: number | null
}

export interface SystemSettingsUpdate {
  revision: number
  changes: SystemSettingChanges
}

export interface TaskDrainStatus {
  enabled: boolean
  sampled_at: string
  queued: number
  running: number
  paused: number
  finalizing: number
  active_backups: number
  workers: Array<{
    hostname: string
    pid: number
    started_at: string
    heartbeat_at: string
  }>
}

export interface SystemSettingAuditChange {
  key: SystemSettingKey
  before_override: boolean | number | null
  after_override: boolean | number | null
  before_effective: boolean | number
  after_effective: boolean | number
  before_source: SystemSettingSource
  after_source: SystemSettingSource
}

export interface Credentials {
  username: string
  password: string
}

export interface ChangePasswordRequest {
  old_password: string
  new_password: string
}

/** 分页结果（后端 {items, total}） */
export interface Page<T> {
  items: T[]
  total: number
}

/** 管理员视角的用户（不含任何小说内容） */
export interface AdminUser {
  id: number
  username: string
  is_admin: boolean
  is_active: boolean
  created_at: string
  project_count: number
  is_super_admin: boolean
  is_management_account: boolean
  authorization_revision: number
  roles: RoleBrief[]
}

export interface AdminResourceUsage {
  project_count: number
  chapter_count: number
  total_words: number
}

/** 安全账号详情；全部作品数包括正常、回收站及删除中。 */
export interface AdminUserDetail extends AdminUser {
  two_step_enabled?: boolean
  last_login_at: string | null
  usage: {
    active: AdminResourceUsage
    recycled: AdminResourceUsage
    deleting: AdminResourceUsage
  }
}

export interface AdminUserListQuery {
  q?: string
  page?: number
  page_size?: number
}

export interface AdminUserCreate {
  username: string
  password: string
}

/** 省略的字段保持不变 */
export interface AdminUserUpdate {
  is_active?: boolean
}

export interface ResetPasswordRequest {
  new_password: string
}

// 管理员审计；与 schemas/audit.py 保持一致，不包含正文或凭据。
export type AuditAction =
  | 'user.two_step.reset' | 'user.two_step.local_recovery'
  | 'planning.update'
  | 'role.create' | 'role.update' | 'role.delete' | 'user.roles.update' | 'user.roles.bootstrap' | 'user.quotas.update'
  | 'task.cancel_request'
  | 'publication_terms.update'
  | 'feature_plugin.enable' | 'feature_plugin.disable' | 'feature_plugin.settings_update' | 'media_storage.update'
  | 'community_plugin.source_create' | 'community_plugin.source_update' | 'community_plugin.source_delete'
  | 'community_plugin.install' | 'community_plugin.update' | 'community_plugin.uninstall'
  | 'community_plugin.enable' | 'community_plugin.disable'
  | 'system_settings.update'
  | 'backup.settings.update' | 'backup.run.accept' | 'backup.download.authorize'
  | 'user.create' | 'user.update' | 'user.reset_password' | 'user.delete'
  | 'project.update' | 'project.delete' | 'project.restore' | 'project.purge' | 'project.expire'
  | 'chapter.create' | 'chapter.create_from_outlines'
  | 'chapter.update' | 'chapter.delete' | 'chapter.cast.update' | 'chapter_version.update'
  | 'chapter_version.delete' | 'chapter_version.restore' | 'workshop.publish' | 'workshop.approve'
  | 'workshop.reject' | 'workshop.update' | 'workshop.hide' | 'workshop.unhide' | 'workshop.delete'
  | 'skill.create' | 'skill.import' | 'skill.update' | 'skill.references.replace' | 'skill.delete'
  | 'skill.restore_builtin' | 'audit.cleanup'
export type AuditTargetType = 'media_storage' | 'feature_plugin' | 'community_plugin' | 'community_plugin_source' | 'user' | 'project' | 'chapter' | 'chapter_version' | 'workshop_item' | 'workshop_submission' | 'skill' | 'audit' | 'task' | 'system_settings' | 'publication_terms' | 'role' | 'backup_settings' | 'backup_run'
export type AuditResult = 'success' | 'failure'
export type AuditErrorCode = 'bad_request' | 'forbidden' | 'not_found' | 'conflict' | 'system_error' | 'invalid_preview' | 'preview_actor_mismatch' | 'preview_replayed'
export type AuditField =
  | 'storage_location' | 'default_quota_bytes'
  | 'username' | 'is_admin' | 'is_active' | 'title' | 'genre' | 'premise' | 'synopsis' | 'theme' | 'tags'
  | 'selling_points' | 'audience' | 'target_words' | 'status' | 'style' | 'default_style_id' | 'auto_analyze'
  | 'chapter_no' | 'outline_id' | 'plan_id' | 'style_id' | 'content' | 'starred' | 'note' | 'cast'
  | 'slug' | 'name' | 'description' | 'category' | 'triggers' | 'body' | 'inputs' | 'references' | 'builtin_key' | 'hidden_by'
  | 'setting_fields' | 'field_definitions'
  | 'setting_categories' | 'setting_tags'
export type AuditSafeState = 'draft' | 'planning' | 'writing' | 'completed' | 'archived' | 'generating' | 'done' | 'active' | 'hidden' | 'admin' | 'author' | 'pending' | 'approved' | 'rejected' | 'cancelled'

export interface AuditValueChange {
  field: 'is_admin' | 'is_active' | 'target_words' | 'status' | 'chapter_no' | 'outline_id' | 'plan_id' | 'style_id' | 'starred' | 'hidden_by' | 'auto_analyze' | 'default_style_id'
  before: boolean | number | AuditSafeState | null
  after: boolean | number | AuditSafeState | null
}

export interface PluginSettingAuditChange {
  key: string
  before: number | boolean | string
  after: number | boolean | string
  reset_to_default: boolean
}

export interface AuditSummary {
  backup_change?: BackupAuditChange | null
  rbac_change?: { source_role_id: number | null; role_ids_before: number[]; role_ids_after: number[]; permissions_before: PermissionCode[]; permissions_after: PermissionCode[]; quotas: { metric: 'project_count' | 'task_concurrency'; before: QuotaConfig; after: QuotaConfig }[]; ids_truncated: boolean } | null
  settings_changes?: SystemSettingAuditChange[]
  plugin_settings_changes?: PluginSettingAuditChange[]
  changed_fields: AuditField[]
  changes: AuditValueChange[]
  word_count_before: number | null
  word_count_after: number | null
  body_chars_before: number | null
  body_chars_after: number | null
  reference_count_before: number | null
  reference_count_after: number | null
  affected_count: number | null
  affected_ids: number[]
  ids_truncated: boolean
  chapter_count: number | null
  version_count: number | null
  from_at: string | null
  to_at: string | null
  expected_count: number | null
  deleted_count: number | null
  high_water_id: number | null
  lifecycle_action?: 'soft_delete' | 'restore' | 'purge' | 'expire' | null
  retention_days?: 30 | null
  cancelled_task_count?: number | null
  task_key?: string | null
  task_kind?: TaskKind | 'unknown' | null
  accepted_from_status?: 'queued' | 'running' | 'paused' | null
  cancel_reason?: string | null
}

export interface AuditVersionRef {
  project_id: number
  chapter_id: number
  version_id: number
  seq: number
  content_sha256: string
}

export interface AuditLogBrief {
  id: number
  operation_id: string
  occurred_at: string
  actor_user_id: number | null
  actor_username: string
  action: AuditAction
  result: AuditResult
  target_type: AuditTargetType
  target_id: number | null
  target_label: string | null
  owner_user_id: number | null
  owner_username: string | null
  project_id: number | null
  project_title: string | null
  chapter_id: number | null
  error_code: AuditErrorCode | null
  error_message: string | null
}

export interface AuditLogDetail extends AuditLogBrief {
  summary: AuditSummary
  version_ref: AuditVersionRef | null
  version_status: 'available' | 'changed' | 'missing' | null
}

export interface AuditLogListQuery {
  actor_user_id?: number
  actor_q?: string
  target_type?: AuditTargetType
  target_id?: number
  action?: AuditAction
  result?: AuditResult
  from_at?: string
  to_at?: string
  page?: number
  page_size?: number
}

export interface AuditDateRange {
  from_at: string
  to_at: string
}

export interface AuditCleanupPreview extends AuditDateRange {
  count: number
  protected_count: number
  expires_at: string
  preview_token: string
}

export interface AuditCleanupRequest {
  preview_token: string
  confirm: true
}

export interface AuditCleanupResult {
  deleted_count: number
  audit_log_id: number
}

export type ApiKeyStatus = 'active' | 'expired' | 'revoked'

/** 平台访问密钥的默认响应；不包含完整 Key、摘要或密文。 */
export interface ApiKey {
  id: number
  name: string
  key_masked: string
  all_projects: boolean
  project_ids: number[]
  status: ApiKeyStatus
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
  created_at: string
  updated_at: string
}

export interface ApiKeyCreate {
  name: string
  all_projects?: boolean
  project_ids?: number[]
  /** 省略默认 90 天，显式 null 表示不过期。 */
  expires_at?: string | null
}

export type ApiKeyUpdate = Partial<ApiKeyCreate>

/** 创建响应含完整 Key，不能直接存入默认列表状态。 */
export interface ApiKeyCreated extends ApiKey {
  key: string
}

export interface ApiKeyRevealed {
  key: string
}

export type ProviderName =
  | 'openai_compat'
  | 'anthropic'
  | 'gemini'
  | 'volcengine'
  | 'minimax'
  | 'aliyun_wan'
  | 'kling'
  | 'sync'
  | 'self_hosted_lipsync'
  | 'elevenlabs'
  | 'self_hosted_image'
  | 'stability'
  | 'self_hosted_video'

/** off = 不发送思考参数 */
/**
 * embedding = 向量模型（知识库与剧情记忆的语义检索；Anthropic 不支持）；audio = 音频（TTS/BGM/SFX）；lip_sync = 视频对口型；
 * image_tool = 图像后处理（专有抠图 / AI 超分，按次计价）；video_tool = 视频后处理（AI 超分 / 专有插帧，按秒计价）
 */
export type ModelType =
  | 'text'
  | 'image'
  | 'embedding'
  | 'video'
  | 'audio'
  | 'lip_sync'
  | 'image_tool'
  | 'video_tool'

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface AIConfig {
  id: number
  /** 不可复用的配置实例，用于拒绝旧页面误用同 ID 的新配置。 */
  instance_key?: string
  name: string
  provider: ProviderName
  base_url: string | null
  model: string
  model_type: ModelType
  api_key_masked: string
  is_default: boolean
  thinking_level: ThinkingLevel
  /** 单位 K（×1000 tokens），null = 默认 */
  context_window_k: number | null
  max_output_k: number | null
  created_at: string
  updated_at: string
}

export interface AIConfigCreate {
  name: string
  provider: ProviderName
  base_url?: string | null
  api_key?: string
  /** 复制创建时传入本人源配置 ID；当 api_key 留空时在服务端复用其加密密钥 */
  source_config_id?: number | null
  model: string
  model_type?: ModelType
  is_default?: boolean
  thinking_level?: ThinkingLevel
  context_window_k?: number | null
  max_output_k?: number | null
}

export type AIConfigUpdate = Partial<Omit<AIConfigCreate, 'source_config_id'>> & {
  /** 仅 openai_compat / self_hosted_lipsync：显式清空已保存 API Key */
  clear_api_key?: boolean
}

export interface ModelListRequest {
  provider: ProviderName
  base_url?: string | null
  /** 为空时用 config_id 对应配置已保存的 Key */
  api_key?: string | null
  config_id?: number | null
}

export interface ModelInfo {
  id: string
  name: string | null
}

export interface AIConfigTestResult {
  ok: boolean
  message: string
  latency_ms: number
}

export type ProjectStatus = 'planning' | 'writing' | 'completed'

export interface ProjectOwner {
  id: number
  username: string
}

/** 作者私有的笔名；revision 用于改名及删除的并发检查。 */
export interface PenName {
  id: number
  name: string
  revision: number
  created_at: string
  updated_at: string
}

/** 非作者只能看到名称，库 ID 为 null。 */
export interface ProjectPenName {
  id: number | null
  name: string
}

/** 后端针对当前登录者计算的作品能力；role 仅供展示，具体操作使用对应布尔值。 */
export interface ProjectAccess {
  role: 'owner' | 'viewer' | 'editor' | 'admin' | null
  is_collaborator: boolean
  /** 协作者授权轮次的不透明版本；作者及纯管理员为 null。 */
  authorization_version: string | null
  allow_owner_ai: boolean
  can_read: boolean
  can_edit_content: boolean
  can_export: boolean
  can_use_ai: boolean
  can_manage_collaborators: boolean
  can_recycle: boolean
  can_backup: boolean
  can_write_reading_progress: boolean
}

export interface AdminProject {
  id: number
  title: string
  genre: string
  status: ProjectStatus
  owner_user_id: number
  owner_username: string
  chapter_count: number
  total_words: number
  created_at: string
  updated_at: string
}

export interface AdminProjectListQuery {
  q?: string
  owner_user_id?: number
  status?: ProjectStatus
  page?: number
  page_size?: number
}

/** 管理员回收站元数据；删除时间原样回传，不能截断微秒后作为操作代次。 */
export interface RecycleProject {
  id: number
  title: string
  genre: string
  status: ProjectStatus
  owner_user_id: number
  owner_username: string
  deleted_by_user_id: number | null
  deleted_by_username: string | null
  deleted_at: string
  expires_at: string
  restorable: boolean
  chapter_count: number
  total_words: number
}

export interface RecycleProjectListQuery {
  q?: string
  owner_user_id?: number
  page?: number
  page_size?: number
}

export interface RecycleRestoreRequest {
  deleted_at: string
  confirm: true
}

export interface RecyclePurgeRequest extends RecycleRestoreRequest {
  title: string
}

export interface Project {
  id: number
  /** 必填的当前 actor 访问快照；它不是服务端动作授权的替代。 */
  access: ProjectAccess
  /** 仅作品作者可读取所属系列摘要。 */
  series?: { id: number; name: string; revision: number; authorization_version: string | null } | null
  /** 服务端确认的项目归属；旧的自有项目响应可省略。 */
  owner?: ProjectOwner | null
  /** 当前作品署名；未设置时回退真实作者账号名。 */
  pen_name?: ProjectPenName | null
  title: string
  genre: string
  premise: string
  status: ProjectStatus
  created_at: string
  updated_at: string
  chapter_count: number
  total_words: number
  /** 封面版本；null = 无封面，图片通过独立接口读取 */
  cover_updated_at: string | null
  /** 整章 AI 生成 / 润色 / 按建议重写成功后自动排队一次章级分析（默认 true）；单场景正文改稿仅令已有章分析过期，不自动分析。 */
  auto_analyze: boolean
  /** 向导进度（outline-pro）：步骤名由前端定义（WIZARD_STEP_KEYS），后端不校验取值 */
  wizard_progress: WizardProgress
  /** 项目默认写作风格（prompt-styles）；null = 不用风格 */
  default_style_id: number | null
  default_style: StyleBrief | null
  /** 兼容提示（例如请求里仍传了已废弃的 style 字段） */
  notice?: string | null
  /** 立项结构化字段（inspiration）：非空时注入所有 AI 调用的【作品信息】；target_words 不进提示词 */
  synopsis: string
  theme: string
  /** 类型标签：≤8 个、每个 ≤10 字（后端 normalize_tags 去空白、去重） */
  tags: string[]
  selling_points: string
  audience: string
  /** 目标总字数（1000–10,000,000）；null = 未设置 */
  target_words: number | null
  /** 最近编辑的章节（reader-ui）：正文非空、updated_at 最大；没有已写章节时为 null */
  last_edited_chapter_id: number | null
  /** 阅读进度（reader-ui）；从未阅读为 null。进度指向的章节已删除时后端退回之前最近的已写章节 */
  reading: ReadingPosition | null
}

/** POST /projects/{pid}/cover/generate：仅返回预览，确认时再上传。 */
export interface CoverPreview {
  image_base64: string
  mime_type: string
  /** 协作者返回实际模型来源；旧作者响应可能缺失。 */
  model_source?: 'actor' | 'owner' | null
}

export interface CoverGenerateRequest {
  prompt: string
  config_id?: number
}

/** ProjectOut.reading */
export interface ReadingPosition {
  chapter_id: number
  chapter_no: number
  /** 章内位置 0–1 */
  ratio: number
}

/** PUT /projects/{pid}/reading-progress（204） */
export interface ReadingProgressUpdate {
  chapter_id: number
  ratio: number
}

/** GET /projects/{pid}/reader/toc：只含已写章节，按章节号升序；卷信息经 outline_id 取大纲 */
export interface ReaderTocItem {
  id: number
  chapter_no: number
  title: string
  word_count: number
  /** 没有关联大纲的章节两者都为 null */
  volume_no: number | null
  volume_title: string | null
}

// ---------------- 阅读器云端多角色神经 TTS 与有声书导出（F-03） ----------------

export type ReaderTtsEmotion = 'neutral' | 'happy' | 'angry' | 'afraid' | 'sad' | 'whisper'
export type ReaderCloudTtsAudioSource = 'own' | 'owner' | 'none'

export interface ReaderCloudTtsSettings {
  audio_config_id: number | null
  sentence_pause_ms: number
  paragraph_pause_ms: number
  revision: number
  updated_at: string | null
}

export interface ReaderCloudTtsVoice {
  id: number
  speaker: string
  voice_id: string
  voice_label: string
  speed: number
  emotion: string
  updated_at: string
}

export interface ReaderCloudTtsVoiceInput {
  speaker: string
  voice_id: string
  voice_label?: string
  speed?: number
  emotion?: string
}

export interface ReaderCloudTtsAudioConfigOption {
  id: number
  name: string
  provider: string
  model: string
  is_default: boolean
}

export interface ReaderCloudTtsCatalogVoice {
  voice_id: string
  label: string
  gender: string
  style: string
}

export interface ReaderCloudTtsCatalogGroup {
  provider: string
  provider_label: string
  voices: ReaderCloudTtsCatalogVoice[]
}

export interface ReaderCloudTtsConfig {
  settings: ReaderCloudTtsSettings
  voices: ReaderCloudTtsVoice[]
  audio_configs: ReaderCloudTtsAudioConfigOption[]
  effective_audio_source: ReaderCloudTtsAudioSource
  effective_provider: string | null
  effective_model: string | null
  effective_config_label: string | null
  owner_audio_available: boolean
  voice_catalog: ReaderCloudTtsCatalogGroup[]
}

export interface ReaderCloudTtsConfigUpdate {
  expected_revision?: number | null
  audio_config_id: number | null
  sentence_pause_ms: number
  paragraph_pause_ms: number
  voices: ReaderCloudTtsVoiceInput[]
}

export interface ChapterCloudTtsCue {
  start: number
  end: number
  paragraph_start: number
  text: string
  speaker: string | null
  emotion: ReaderTtsEmotion
  source: 'rule' | 'ai' | 'manual'
}

export interface ChapterCloudTtsCueInput {
  start: number
  speaker: string | null
  emotion: ReaderTtsEmotion
  source?: 'ai' | 'manual'
}

export interface ChapterCloudTtsSegment {
  index: number
  paragraph_start: number
  start: number
  end: number
  text: string
  kind: 'narration' | 'dialogue'
  speaker: string | null
  role: string
  emotion: ReaderTtsEmotion
  voice_id: string
  speed: number
  segment_hash: string
  cached: boolean
  media_object_id: string | null
  duration_ms: number | null
}

export interface ChapterCloudTtsActiveTask {
  id: number
  task_key: string | null
  status: TaskStatus
  progress: number
  stage: string
}

export interface ChapterCloudTtsPlan {
  chapter_id: number
  content_hash: string
  cues_stale: boolean
  cues_revision: number
  cues: ChapterCloudTtsCue[]
  roles: string[]
  total_segments: number
  cached_segments: number
  missing_segments: number
  estimated_missing_chars: number
  total_cached_duration_ms: number
  segments: ChapterCloudTtsSegment[]
  active_task: ChapterCloudTtsActiveTask | null
}

export interface ChapterCloudTtsCuesUpdate {
  content_hash: string
  expected_revision?: number | null
  cues: ChapterCloudTtsCueInput[]
}

export interface CloudTtsPreviewRequest {
  text: string
  voice_id: string
  emotion?: ReaderTtsEmotion
  speed?: number
  ai_config_id?: number | null
}

export interface CloudTtsPreviewResult {
  segment_hash: string
  media_object_id: string
  mime_type: string
  duration_ms: number
  cached: boolean
}

export interface ChapterCloudTtsSynthesizeRequest {
  content_hash?: string | null
  ai_config_id?: number | null
}

export interface ChapterCloudTtsSynthesizeResult {
  task: Task | null
  already_cached: boolean
  total_segments: number
  cached_segments: number
  missing_segments: number
}

export interface ChapterCloudTtsSummaryItem {
  chapter_id: number
  chapter_no: number
  title: string
  word_count: number
  volume_no: number | null
  volume_title: string | null
  total_segments: number
  cached_segments: number
  missing_segments: number
  estimated_missing_chars: number
}

export type AudiobookFormat = 'mp3' | 'm4b'
export type AudiobookExportStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface AudiobookChapterMark {
  chapter_id: number
  chapter_no: number
  title: string
  start_ms: number
  end_ms: number
}

export interface AudiobookExport {
  id: number
  project_id: number
  created_by_user_id: number | null
  task_id: number | null
  task_key: string | null
  title: string
  format: AudiobookFormat
  status: AudiobookExportStatus
  chapter_ids: number[]
  chapter_marks: AudiobookChapterMark[]
  audio_object_id: string | null
  duration_ms: number | null
  include_speaker_in_subtitles: boolean
  has_srt: boolean
  has_lrc: boolean
  error_detail: string
  created_at: string
  updated_at: string
}

export interface AudiobookExportCreateRequest {
  chapter_ids: number[]
  format: AudiobookFormat
  title?: string | null
  synthesize_missing?: boolean
  include_speaker_in_subtitles?: boolean
  ai_config_id?: number | null
}

export interface AudiobookExportCreateResult {
  export: AudiobookExport
  task: Task
}

/** 向导参数建议（灵感模式转为项目时写入；向导页优先用它初始化参数） */
export interface WizardParams {
  volume_count: number
  chapters_per_volume: number
  character_count: number
}

export interface WizardProgress {
  done: string[]
  skipped: string[]
  current: string | null
  /** 只由灵感模式「转为项目」写入；PATCH /wizard-progress 不修改它 */
  params?: WizardParams | null
}

/** PATCH /projects/{pid}/wizard-progress：给出的字段整体替换，未给的不变；current 显式 null = 清空 */
export interface WizardProgressUpdate {
  done?: string[]
  skipped?: string[]
  current?: string | null
}

export interface ProjectCreate {
  title: string
  /** 创建者本人笔名；null 表示不设置。 */
  pen_name_id?: number | null
  genre?: string
  premise?: string
  /** 项目默认写作风格；已废弃的 style 自由文本前端不再发送 */
  default_style_id?: number | null
  synopsis?: string
  theme?: string
  tags?: string[]
  selling_points?: string
  audience?: string
  /** PATCH 时显式 null = 清空 */
  target_words?: number | null
}

export interface ProjectUpdate extends Partial<Omit<ProjectCreate, 'pen_name_id'>> {
  status?: ProjectStatus
  auto_analyze?: boolean
  /** 显式 null = 取消项目默认风格 */
  default_style_id?: number | null
}

export type WorldCategory = 'place' | 'faction' | 'item' | 'rule' | 'history' | 'other'

export type SettingOrigin = { scope: 'book' } | {
  scope: 'series'
  series_id?: number | null
  series_entry_id?: number | null
}

/** 图片内容通过受授权的独立接口读取，列表中只携带版本和尺寸。 */
export interface SettingThumbnailInfo {
  version: string
  mime_type: string
  width: number
  height: number
}

export interface WorldSetting {
  id: number
  thumbnail?: SettingThumbnailInfo | null
  /** 持久化条目的服务端图片写权限；旧草稿可能没有此字段。 */
  thumbnail_editable?: boolean
  origin?: SettingOrigin
  project_id: number
  title: string
  content: string
  /** 后端为 str；正常取值为 WorldCategory */
  category: string
  /** 旧向导草稿可能省略；持久化条目返回数组。 */
  aliases?: string[]
  sort: number
}

export interface WorldSettingInput {
  title: string
  content?: string
  category?: WorldCategory
  aliases?: string[]
  sort?: number | null
}

export type LifeStatus = 'alive' | 'dead' | 'missing' | 'other'

export interface Character {
  id: number
  thumbnail?: SettingThumbnailInfo | null
  /** 持久化条目的服务端图片写权限；旧草稿可能没有此字段。 */
  thumbnail_editable?: boolean
  origin?: SettingOrigin
  project_id: number
  name: string
  role_type: string
  /** 简介 */
  profile: string
  /** 旧关系备注：界面只读 */
  relations_text: string
  aliases: string[]
  age: string
  gender: string
  appearance: string
  personality: string
  background: string
  current_state: string
  life_status: string
  always_in_context: boolean
  sort: number
}

export interface CharacterInput {
  name: string
  role_type?: string
  profile?: string
  relations_text?: string
  /** 单个 ≤50 字，最多 10 个 */
  aliases?: string[]
  age?: string
  gender?: string
  appearance?: string
  personality?: string
  background?: string
  current_state?: string
  life_status?: LifeStatus
  /** 创建时省略 = 按定位推断（主角默认开启） */
  always_in_context?: boolean | null
  sort?: number | null
  /** 编辑已有时间线时显式指定修改基础值，并携带读取时的修订号。 */
  edit_mode?: 'baseline'
  expected_revision?: number
}

export interface Outline {
  id: number
  project_id: number
  volume_no: number
  volume_title: string
  chapter_no: number
  title: string
  summary: string
  sort: number
}

export interface OutlineInput {
  volume_no?: number
  volume_title?: string
  chapter_no?: number
  title: string
  summary?: string
  sort?: number | null
}

export type ChapterStatus = 'draft' | 'generating' | 'done'

export interface ChapterBrief {
  id: number
  project_id: number
  outline_id: number | null
  /** 对应的细纲（outline-pro）；未按细纲建章时为 null */
  plan_id: number | null
  /** 本章写作风格覆盖（null = 继承项目默认） */
  style_id: number | null
  chapter_no: number
  title: string
  status: ChapterStatus
  word_count: number
  content_revision: number
  updated_at: string
}

export interface Chapter extends ChapterBrief {
  content: string
  author_note_before?: string
  author_note_after?: string
  author_note_revision?: number
}

export interface ChapterAuthorNotesUpdate {
  author_note_before: string
  author_note_after: string
  expected_author_note_revision: number
  expected_scene_id: number
}

export interface ChapterAuthorNotesOut {
  chapter_id: number
  author_note_before: string
  author_note_after: string
  author_note_revision: number
  updated_at: string
}

// ---------------- 独立场景（backend/app/schemas/scene.py） ----------------
export type ScenePlanningField = 'pov' | 'tags' | PlanningReferenceKind
export type ScenePlanningMode = 'inherit' | 'override'
export interface ScenePlanningRaw {
  modes: Record<ScenePlanningField, ScenePlanningMode>
  pov_character_id: number | null
  tag_ids: number[]
  references: PlanningReference[]
}
export interface ScenePlanning {
  unit_id: number | null
  binding_epoch: number | null
  raw: ScenePlanningRaw
  effective: {
    pov_character_id: number | null
    pov_character_name: string | null
    tags: PlanningTag[]
    references: PlanningReference[]
    sources: Record<ScenePlanningField, 'chapter' | 'scene'>
  }
  revision: number
}
export interface SceneBrief {
  id: number
  chapter_id: number
  chapter_no: number
  chapter_title: string
  title: string
  summary: string
  sort: number
  word_count: number
  content_revision: number
  planning_revision: number
  created_at: string
  updated_at: string
  planning: ScenePlanning
}
export interface Scene extends SceneBrief {
  content: string
  separator_before: string
  active: boolean
}
export interface ScenePage {
  items: SceneBrief[]
  total: number
  offset: number
  limit: number
  content_revision: number | null
  planning_revision: number
}
export interface SceneCreate {
  expected_content_revision: number
  title?: string
  content?: string
  summary?: string
  after_scene_id?: number | null
}
export interface SceneUpdate {
  expected_content_revision: number
  title?: string
  content?: string
  summary?: string
}
export interface SceneMutation { items: Scene[]; content_revision: number; planning_revision: number }
export interface SceneReorder { expected_content_revision: number; scene_ids: number[] }
export interface SceneSplit { expected_content_revision: number; offset: number; right_title?: string }
export interface SceneReferenceBlocker { kind: string; id: number; label: string }
export interface SceneMergePreview {
  scene_ids: number[]
  content_revision: number
  planning_revision: number
  signature: string
  blockers: SceneReferenceBlocker[]
  conflicts: { field: string; left: string | null; right: string | null }[]
}
export interface SceneMerge extends SceneReorder {
  expected_planning_revision: number
  signature: string
  metadata_source: 'left' | 'right'
}
export interface SceneMoveSelection {
  target_chapter_id: number
  insert_before_scene_id: number | null
}
export interface SceneMoveChapter {
  chapter_id: number
  chapter_no: number
  title: string
  content_revision: number
  scene_count: number
}
export interface SceneMovePreview {
  scene_id: number
  source: SceneMoveChapter
  target: SceneMoveChapter
  source_position: number
  target_position: number
  insert_before_scene_id: number | null
  planning_revision: number
  signature: string
  story_date_before: string
  story_date_after: string
  source_will_be_empty: boolean
  planning_changes: { field: ScenePlanningField; before: string[]; after: string[] }[]
  timeline_events: { id: number; label: string; boundary: 'start' | 'end' }[]
  source_seam: { before: string; after: string }
  target_seam: { before: string; after: string }
  moved_start: string
  moved_end: string
  blockers: SceneReferenceBlocker[]
}
export interface SceneMoveResult {
  scene_id: number
  source_chapter_id: number
  target_chapter_id: number
  source_content_revision: number
  target_content_revision: number
  planning_revision: number
}
export type SceneRestructureOperation = 'split' | 'merge'
export type SceneRestructureRequest = { expected_content_revision: number } & (
  | { operation: 'split'; scene_ids: [number] }
  | { operation: 'merge'; scene_ids: [number, number] }
)
export interface SceneRestructurePreview {
  operation: SceneRestructureOperation
  scene_ids: number[]
  content_revision: number
  planning_revision: number
  signature: string
  scenes: { scene_id: number; title: string; content: string }[]
  candidates: { candidate_id: number; offset: number | null }[]
  blockers: SceneReferenceBlocker[]
  conflicts: SceneMergePreview['conflicts']
}
export interface SceneRestructureResult {
  operation: SceneRestructureOperation
  scene_ids: number[]
  content_revision: number
  planning_revision: number
  signature: string
  proposals: { candidate_id: number; offset: number | null; before: string; after: string; reason: string }[]
  conflicts: SceneMergePreview['conflicts']
}
export type SceneRestructureApply = { candidate_id: number; signature: string } & (
  | { right_title: string; metadata_source?: never }
  | { metadata_source: SceneMerge['metadata_source']; right_title?: never }
)
export interface ScenePositionResolution {
  scene_id: number | null
  start: number | null
  end: number | null
  content_revision: number
  fingerprint: string
  reason: 'stale' | 'cross_scene' | 'separator' | null
}
export interface SceneSettingContext extends Omit<ChapterSettingContext, 'position'> {
  position: { chapter_id: number; chapter_no: number; scene_id: number; scene_order: number; boundary: 'start' }
}
export interface ChapterContentRevision { chapter_id: number; content_revision: number }

export interface ChapterCreate {
  outline_id?: number | null
  chapter_no?: number | null
  title?: string | null
  content?: string
}

export interface ChapterUpdate {
  outline_id?: number | null
  /** 显式 null = 继承项目默认风格；省略 = 不变 */
  style_id?: number | null
  chapter_no?: number | null
  title?: string | null
  content?: string | null
  status?: 'draft' | 'done' | null
  expected_title?: string
  expected_scene_id?: number
  expected_content_revision?: number
}

export interface ChapterTitleSave {
  title: string
  expected_title: string
  expected_scene_id: number
  expected_content_revision: number
}

export interface GenerateChapterRequest {
  ai_config_id?: number | null
  instruction?: string
  target_words?: number
  /** 后端默认 false；编辑器默认开启并显式传 true */
  auto_continue?: boolean
  style?: StyleChoice
  /** 选用的 Skill（本人或全局）作为补充工作流；任务创建时快照 */
  skill_id?: number | null
  /** Skill 输入项的值（标识 → 值）；仅在选了带输入项的 Skill 时发送，服务端校验并补默认值后快照 */
  skill_inputs?: SkillInputValues
  expected_content_revision?: number
  expected_planning_revision?: number
}

/** generate SSE 的 continue 事件：每轮自动续写开始前，round 从 1 起，最多 2 */
export interface ContinueEvent {
  round: number
  words: number
  target: number
}

/** 章节生成/润色的 done 载荷；warning 仅在自动续写失败时出现 */
export interface ChapterDone {
  chapter: Chapter
  warning?: string
  scene?: Scene
  scene_ids?: number[]
}

export interface SceneAIRevision { expected_content_revision: number; expected_planning_revision: number }
export type GenerateSceneRequest = GenerateChapterRequest & SceneAIRevision
export type PolishSceneRequest = PolishChapterRequest & SceneAIRevision
export type ReviseSceneRequest = ReviseChapterRequest & SceneAIRevision
export type SceneRewriteRequest = RewriteRequest & SceneAIRevision
export interface SceneRewriteDone extends RewriteDone { scene_id: number; chapter_id: number; content_revision: number; planning_revision: number }
export type SceneRewriteApply = RewriteApply & SceneAIRevision
export interface SceneRichHistoryChange {
  scene_id: number; will_retire: boolean
  before_sections: number; after_sections: number; before_markers: number; after_markers: number
  sections_changed: boolean; markers_changed: boolean; format_changed: boolean; before_format_ranges: number; after_format_ranges: number
}
export interface SceneRestorePreview { version_id: number; has_scene_snapshot: boolean; content_revision: number; scene_ids: number[]; retiring_scene_ids: number[]; blockers: SceneReferenceBlocker[]; requires_rich_confirmation: boolean; rich_changes: SceneRichHistoryChange[] }
export interface SceneExtractPreview { version_id: number; scene_id: number; content_revision: number; original: string; replacement: string; signature: string; requires_rich_confirmation: boolean; rich_changes: SceneRichHistoryChange[] }

export interface PolishChapterRequest {
  ai_config_id?: number | null
  instruction?: string
  style?: StyleChoice
  skill_id?: number | null
  /** Skill 输入项的值（标识 → 值）；仅在选了带输入项的 Skill 时发送，服务端校验并补默认值后快照 */
  skill_inputs?: SkillInputValues
  expected_content_revision?: number
  expected_planning_revision?: number
}

export type WizardKind = 'outline' | 'characters' | 'world' | 'careers'

/** 大纲向导 / 大纲导入的写入模式：replace = 覆盖（先自动存快照）；append = 追加到末尾 */
export type OutlineMode = 'replace' | 'append'

export interface WizardRequest {
  ai_config_id?: number | null
  instruction?: string
  /** 仅 outline：默认 replace */
  outline_mode?: OutlineMode
  volume_count?: number
  chapters_per_volume?: number
  character_count?: number
  /** 仅 careers：1–12，默认 4 */
  career_count?: number
  /** 续写必须同时绑定原任务实例；不能由整数 ID 查询替代。 */
  continue_from_task_id?: number
  continue_from_task_key?: string
}

export interface WizardItemMap {
  outline: Outline
  characters: Character
  world: WorldSetting
  careers: Career
}

/** import = 拆书导入时为每章建的初始版本 */
export type VersionSource = 'manual' | 'baseline' | 'generate' | 'polish' | 'rewrite' | 'restore' | 'revise' | 'import' | 'agent'

export interface ChapterVersionBrief {
  id: number
  chapter_id: number
  seq: number
  source: VersionSource
  word_count: number
  starred: boolean
  note: string
  generation_log_id: number | null
  created_at: string
  updated_at: string
  has_scene_snapshot: boolean
}

export interface ChapterVersion extends ChapterVersionBrief {
  content: string
  scene_snapshot: SceneSnapshot | null
}

export interface SceneSnapshot {
  schema_version: 1 | 2
  scenes: { id: number; title: string; content: string; summary: string; sort: number; separator_before: string; planning: { unit_id: number | null; binding_epoch: number | null; raw: ScenePlanningRaw } | null }[]
}

/** 省略或 null = 不变 */
export interface ChapterVersionUpdate {
  starred?: boolean | null
  note?: string | null
}

export type GenerationKind =
  | 'generate'
  | 'polish'
  | 'rewrite'
  | 'expand'
  | 'condense'
  | 'deslop'
  | 'continue'
  | 'revise'
  | 'book_import.digest'
  | 'book_import.synthesize'
  | 'book_import.style'
  | 'agent.turn'

export type GenerationStatus = 'success' | 'error' | 'cancelled'

export interface GenerationLogBrief {
  id: number
  project_id: number
  chapter_id: number | null
  kind: GenerationKind
  ai_config_id: number | null
  provider: string
  model: string
  params: Record<string, unknown>
  status: GenerationStatus
  error: string
  output_chars: number
  duration_ms: number
  /** 目前恒为 null（provider 流式接口拿不到用量） */
  prompt_tokens: number | null
  completion_tokens: number | null
  created_at: string
}

export interface GenerationMessage {
  role: string
  content: string
}

export interface GenerationLog extends GenerationLogBrief {
  messages: GenerationMessage[]
}

export type RewriteOp = 'rewrite' | 'expand' | 'condense' | 'deslop' | 'continue'

/** 偏移均为码点偏移；op=continue 时 start === end 表示光标位置 */
export interface RewriteRequest {
  ai_config_id?: number | null
  op: RewriteOp
  start: number
  end: number
  instruction?: string
  style?: StyleChoice
  skill_id?: number | null
  /** Skill 输入项的值（标识 → 值）；仅在选了带输入项的 Skill 时发送，服务端校验并补默认值后快照 */
  skill_inputs?: SkillInputValues
}

/** 局部改写 done 载荷：正文未改，需调用 apply 采纳 */
export interface RewriteDone {
  text: string
  start: number
  end: number
  original: string
  /** 选区（光标）前最多 200 码点的原文；采纳时原样传回做乐观校验 */
  before: string
  log_id: number | null
}

export interface RewriteApply {
  expected_content_revision?: number
  expected_planning_revision?: number
  start: number
  end: number
  original: string
  /** 预览 done 载荷的 before；光标续写 original 为空，必须靠它发现前文变化 */
  before?: string | null
  replacement: string
  log_id?: number | null
  confirm_format_loss?: boolean
}

// ---------------- 后台任务（backend/app/schemas/task.py） ----------------

export type CoreTaskKind =
  | 'ai.video_probe'
  | 'chapter.generate'
  | 'chapter.polish'
  | 'wizard.outline'
  | 'wizard.characters'
  | 'wizard.world'
  | 'character.generate'
  | 'organization.generate'
  | 'relations.parse'
  | 'relations.generate'
  | 'career.generate'
  | 'wizard.careers'
  | 'chapter.analyze'
  | 'chapter.revise'
  | 'scene.restructure'
  | 'outline.continue'
  | 'outline.expand'
  | 'chapter.batch'
  | 'kb.index'
  | 'book.import'
  | 'agent.turn'
  | 'consistency.check'
  | 'consistency.impact'
  | 'reader.tts_synthesize'
  | 'reader.audiobook_export'

/** 插件任务使用 <插件标识>.<任务名>。核心目录仍须穷尽所有内置类型。 */
export type TaskKind = CoreTaskKind | `${string}.${string}`

/** paused = 待审核（多步任务到达审核点）：不占并发名额，可继续 / 结束 / 取消，不能删除 / 重试 */
export type TaskStatus = 'queued' | 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'

export interface Task {
  id: number
  /** 不可复用的任务实例身份；历史任务可能缺失，此时不得按整数 ID 操作。 */
  task_key: string | null
  kind: TaskKind
  status: TaskStatus
  /** 后端生成的展示标题，如「第 3 章 xx · AI 生成」「大纲向导」 */
  title: string
  project_id: number | null
  chapter_id: number | null
  plugin_scope?: Record<string, number> | null
  /** 缺失或 null 为整章，真实场景任务指向稳定身份。 */
  scene_id?: number | null
  /** 0–100 */
  progress: number
  stage: string
  error: string
  retry_of_id: number | null
  video_object_id?: string | null
  /** 任务针对的角色（目前仅 relations.parse 有值），用于按角色接上活动任务 */
  character_id: number | null
  /** 按建议重写引用的分析（仅 chapter.revise 有值），用于重写前后评分对比 */
  analysis_id: number | null
  /** 展开的大纲（仅 outline.expand 有值），用于按大纲接上活动任务 */
  outline_id: number | null
  /** 生成类任务选用的 Skill（创建时的快照，只含 id 与名称） */
  skill?: SkillRef | null
  /**
   * 多步任务的断点（首次运行前为 null）：chapter.batch 为 BatchCheckpoint；book.import 为断点摘要 BookImportSummary。
   * 按 kind 收窄：批量用 utils/batchState.ts 的 batchCheckpoint，拆书用 utils/bookImport.ts 的 bookImportSummary（任务面板只用 bookImportState.ts 的轻量读取）
   */
  checkpoint: BatchCheckpoint | BookImportSummary | AgentCheckpoint | null
  rich_review?: { task_key: string; run_key: string; token: string; chapter_id: number; phase: 'awaiting_review' | 'applied' | 'discarded' } | null
  /** 断点：下一步要处理的章节在 checkpoint.items 中的下标（仅多步任务有意义） */
  step_cursor: number
  /** 仅 queued 有值：前面还在排队的任务数（0 = 下一个执行） */
  queue_position: number | null
  /**
   * 只读（后端 TaskOut.retry_blocked_reason）：任务输入本身决定不能直接重试的原因，与后端重试受理同一判定；
   * 非空时不显示重试。为空不代表一定可重试（状态与授权仍由后端判定）。旧后端缺省视为 null。
   */
  retry_blocked_reason?: TaskRetryBlockedReason | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

/** 目前仅 kb.index：memory_bound = 记忆条目 / 分析派生绑定；legacy_index = 旧版无占用清理记录；其余为原绑定 / 请求破损。 */
export type TaskRetryBlockedReason = 'memory_bound' | 'legacy_index' | 'binding_invalid' | 'request_invalid'

export interface TaskListQuery {
  project_id?: number
  chapter_id?: number
  kind?: TaskKind
  /** true = 未结束（排队 + 运行中 + 待审核）；false = 已结束；省略 = 全部 */
  active?: boolean
  /** 默认 50，最大 200 */
  limit?: number
}

export interface TaskOutput {
  text: string
}

export interface TaskClearResult {
  deleted: number
}

/** 订阅 progress 事件载荷 */
export interface TaskProgress {
  status: TaskStatus
  progress: number
  stage: string
  queue_position?: number | null
}

// ---------------- 批量顺序生成（backend/app/schemas/batch.py、services/batch_service.py） ----------------

export interface BatchGenerateRequest {
  start_chapter_id: number
  end_chapter_id: number
  include_written?: boolean
  /** 300–20000，默认 3000 */
  target_words?: number
  /** 章节有细纲时用细纲 est_words（默认 true）；false = 统一字数覆盖全部章节 */
  use_plan_words?: boolean
  auto_continue?: boolean
  /** 0 = 不暂停；1–50 = 每 N 章进入待审核 */
  review_every?: number
  skip_on_fail?: boolean
  /** ≤2000 */
  instruction?: string
  ai_config_id?: number | null
  /** inherit = 按章节覆盖或项目默认（逐章解析）；none = 不用风格；数字 = 全部章节使用该风格；续跑 / 重试沿用 */
  style?: StyleChoice
  /** 全部章节使用的 Skill；创建时快照，续跑 / 重试沿用 */
  skill_id?: number | null
  /** Skill 输入项的值（标识 → 值）；仅在选了带输入项的 Skill 时发送，服务端校验并补默认值后快照 */
  skill_inputs?: SkillInputValues
}

export type BatchWordsSource = 'plan' | 'uniform'

export interface BatchPreviewItem {
  chapter_id: number
  chapter_no: number
  title: string
  target_words: number
  words_source: BatchWordsSource
  /** 已写章节（勾选包含已写时会被重写） */
  written: boolean
}

export interface BatchSkippedItem {
  chapter_id: number
  chapter_no: number
  title: string
  word_count: number
}

export interface BatchPreview {
  /** 范围内章节总数 */
  total: number
  items: BatchPreviewItem[]
  skipped: BatchSkippedItem[]
  analyze: boolean
  estimated_minutes: number
  warnings: string[]
  cost: BatchCostEstimate | null
}

export type UsagePricePeriod = 'fixed' | 'peak' | 'off_peak'

export interface BatchCostEstimate {
  status: 'estimated' | 'missing_price' | 'unavailable' | 'author_paid'
  currency: 'CNY' | 'USD' | null
  estimated_amount: string | null
  price_period?: UsagePricePeriod | null
  price_timezone?: string | null
  assumes_uncached_input?: boolean
  steps: {
    kind: 'generation' | 'analysis'
    calls: number
    estimated_input_tokens: number | null
    estimated_output_tokens: number | null
    estimated_amount: string | null
  }[]
  budgets: {
    scope: 'account' | 'project'
    limit: string
    projected_spent: string
    state: 'normal' | 'near' | 'exceeded'
    unpriced_calls: number
  }[]
}

export type BatchItemState = 'pending' | 'done' | 'skipped_written' | 'skipped_missing' | 'failed'
export type BatchAnalysisState = 'ok' | 'skipped' | 'failed'

/** checkpoint.items 的一项（与 input.chapter_ids 一一对应） */
export interface BatchItem {
  chapter_id: number
  chapter_no: number | null
  title: string
  state: BatchItemState
  target_words: number
  words_source?: BatchWordsSource
  words: number
  analysis: BatchAnalysisState | null
  warning: string
  error: string
}

export interface BatchCheckpoint {
  /** cursor 所指章节的阶段：analyze = 正文已写好、还没分析 */
  phase: 'generate' | 'analyze'
  current: { chapter_id: number; prev_status: string } | null
  since_review: number
  items: BatchItem[]
}

export interface BatchChapterRef {
  chapter_id: number
  chapter_no: number | null
  title: string
}

/** done.result / paused.result / 结束后的 result */
export interface BatchSummary {
  total: number
  done: number
  skipped_written: number
  skipped_missing: number
  failed: (BatchChapterRef & { error: string })[]
  analysis_failed: (BatchChapterRef & { warning: string })[]
  remaining: number
  warnings: string[]
  ended_early?: boolean
}

/** 订阅事件 chapter_start */
export interface BatchChapterStart {
  index: number
  total: number
  chapter_id: number
  chapter_no: number | null
  title: string
  target_words: number
}

/** 订阅事件 chapter_end */
export interface BatchChapterEnd {
  index: number
  item: BatchItem
}

// ---------------- 拆书导入（backend/app/schemas/book_import.py、services/book_import/reverse.py） ----------------

export type BookKind = 'txt' | 'md' | 'docx' | 'epub'
export type BookSplitMode = 'auto' | 'regex'
/** short < 300 字、long > 2 万字、dup_title 标题重复、gap 序号断档 */
export type BookChapterWarning = 'short' | 'long' | 'dup_title' | 'gap'
export type BookOp = 'rename' | 'merge_next' | 'split' | 'delete' | 'start_volume' | 'rename_volume' | 'clear_volume'
/** [起, 止]：章节序号从 1 起、两端包含 */
export type BookRange = [number, number]

export interface BookImportBrief {
  id: number
  filename: string
  book_title: string
  chapter_count: number
  total_chars: number
  expires_at: string
  updated_at: string
}

export interface BookChapterView {
  /** 从 1 起 */
  index: number
  title: string
  /** 0 = 不归属任何卷（排在第一个卷之前）；没有任何分卷时全部为 1、卷名为空 */
  volume_no: number
  volume_title: string
  /** 从标题解析出的原始序号（只用于序号断档提示） */
  source_no: number | null
  chars: number
  /** 开头一行（≤60 字） */
  first_line: string
  warnings: BookChapterWarning[]
}

export type BookWarningCounts = Record<BookChapterWarning, number>

export interface BookImport {
  id: number
  filename: string
  kind: BookKind
  size: number
  book_title: string
  split_mode: BookSplitMode
  split_pattern: string | null
  /** 修订号：每次校正 / 重切都要带上，过期 → 409 */
  revision: number
  notices: string[]
  chapters: BookChapterView[]
  warning_counts: BookWarningCounts
  chapter_count: number
  total_chars: number
  /** 章节数超过 max_import_chapters：导入范围必须缩小 */
  too_many: boolean
  max_import_chapters: number
  expires_at: string
  created_at: string
  updated_at: string
}

export interface BookChapterText {
  index: number
  title: string
  /** 正文按行切分：行号 = 下标 + 1（拆分时传这个行号，不能是第 1 行） */
  lines: string[]
}

export interface BookResplitRequest {
  mode: BookSplitMode
  /** regex 模式必填，≤100 字 */
  pattern?: string | null
  revision: number
}

export interface BookOpRequest {
  op: BookOp
  index: number
  /** rename / start_volume / rename_volume 必填（1–200 字） */
  title?: string | null
  /** split 必填：章内行号（从 1 起，不能是第 1 行） */
  line?: number | null
  revision: number
}

export interface BookEstimateRequest {
  import_range: BookRange
  reverse_range: BookRange
  extract_style?: boolean
  deep_analyze?: boolean
}

/** 预估的 AI 输入字数（单位：字符） */
export interface BookEstimate {
  import_chapters: number
  import_chars: number
  reverse_chars: number
  batches: number
  digest_input: number
  synthesize_input: number
  style_input: number
  analyze_input: number
  total_input: number
}

export interface BookStartRequest {
  revision: number
  /** 1–200 字 */
  title: string
  /** ≤100 字 */
  genre?: string
  import_range: BookRange
  reverse_range: BookRange
  extract_style?: boolean
  deep_analyze?: boolean
  ai_config_id?: number | null
}

export interface BookStartResult {
  project_id: number
  task: Task
}

export type BookImportPhase = 'digest' | 'synthesize' | 'apply' | 'style' | 'analyze' | 'done'

export interface BookImportStats {
  summaries: number
  characters: number
  organizations: number
  world: number
  careers: number
  relations: number
  analyses_queued: number
  style_id: number | null
  /** 写入的项目字段名（简介、主题等，后端字段名） */
  project_fields: string[]
}

export type BookImportSkipped =
  | { stage: 'digest'; batch_index: number; chapter_nos: number[] }
  | { stage: 'synthesize'; chapter_nos: number[] }

export interface BookImportPauseReason {
  reason: 'failed'
  phase: 'digest' | 'synthesize'
  batch_index: number | null
  error: string
}

/** book.import 的 TaskOut.checkpoint / done.result / paused.result（同一结构；/finish 之后 result 另有 ended_early） */
export interface BookImportSummary {
  phase: BookImportPhase
  batches_total: number
  batches_done: number
  batches_skipped: number
  stats: BookImportStats
  skipped: BookImportSkipped[]
  warnings: string[]
  pause_reason: BookImportPauseReason | null
  ended_early?: boolean
}

/** 订阅事件 batch_end（book.import 通读每批结束） */
export interface BookBatchEnd {
  /** 从 0 起 */
  index: number
  total: number
  state: 'done'
}

// ---------------- 结构化设定（backend/app/schemas/{organization,relationship,card,entity_ai}.py） ----------------

export interface ChapterCast {
  character_ids: number[]
}

export type MemberStatus = 'active' | 'left' | 'expelled' | 'dead'

export interface Organization {
  id: number
  thumbnail?: SettingThumbnailInfo | null
  project_id: number
  name: string
  org_type: string
  purpose: string
  location: string
  /** 0–100，null = 未设定 */
  power_level: number | null
  parent_id: number | null
  description: string
  sort: number
  member_count: number
}

export interface OrganizationInput {
  name: string
  org_type?: string
  purpose?: string
  location?: string
  power_level?: number | null
  parent_id?: number | null
  description?: string
  sort?: number | null
}

/** PATCH：省略 = 不变；parent_id / power_level 显式 null = 清空 */
export type OrganizationUpdate = Partial<OrganizationInput>

export interface Member {
  id: number
  organization_id: number
  organization_name: string
  character_id: number
  character_name: string
  position: string
  status: string
  note: string
}

export interface MemberInput {
  character_id: number
  position?: string
  status?: MemberStatus
  note?: string
  edit_mode?: 'baseline' | 'progression' | null
  /** 0 表示预期时间线不存在；正数表示匹配现有时间线的版本。 */
  expected_revision?: number | null
  anchor_kind?: ProgressionAnchorKind | null
  scene_id?: number | null
  chapter_id?: number | null
  chapter_no?: number | null
  boundary?: ProgressionBoundary
}

export interface MemberUpdate {
  position?: string | null
  status?: MemberStatus | null
  note?: string | null
  edit_mode?: 'baseline' | 'progression' | null
  /** 更新已有时间线时提供其正数版本。 */
  expected_revision?: number | null
  anchor_kind?: ProgressionAnchorKind | null
  scene_id?: number | null
  chapter_id?: number | null
  chapter_no?: number | null
  boundary?: ProgressionBoundary
}

export interface OrganizationWithMembers {
  organization: OrganizationInput
  members: MemberInput[]
}

export interface OrganizationWithMembersOut {
  organization: Organization
  members: Member[]
}

export type RelationCategory = 'family' | 'social' | 'hostile' | 'work' | 'other'
export type RelationStatus = 'normal' | 'broken' | 'past' | 'complicated'

export interface RelationshipType {
  id: number
  /** null = 全局预置（只读） */
  project_id: number | null
  category: string
  role_a: string
  role_b: string
  sort: number
  builtin: boolean
}

export interface RelationshipTypeInput {
  category?: RelationCategory
  role_a: string
  role_b: string
}

/** 指定关系类型：type_id，或 role_a + role_b（匹配不上后端新建自定义类型） */
export interface TypeRef {
  type_id?: number | null
  role_a?: string | null
  role_b?: string | null
  category?: RelationCategory
}

/** 语义：「a 是 b 的 role_a，b 是 a 的 role_b」 */
export interface RelationshipCreate extends TypeRef {
  a_id: number
  b_id: number
  intimacy?: number
  status?: RelationStatus
  description?: string
  source?: 'manual' | 'ai_parse' | 'ai_generate'
  chapter_no?: number | null
  chapter_id?: number | null
  anchor_kind?: ProgressionAnchorKind | null
  scene_id?: number | null
  boundary?: ProgressionBoundary
  /** 0 表示预期时间线不存在；正数表示匹配现有时间线的版本。 */
  expected_revision?: number | null
  note?: string
}

/** 省略 = 不变；a_id 用于调换方向（必须是这对角色之一） */
export interface RelationshipUpdate {
  a_id?: number | null
  type_id?: number | null
  intimacy?: number | null
  status?: RelationStatus | null
  description?: string | null
  chapter_no?: number | null
  chapter_id?: number | null
  anchor_kind?: ProgressionAnchorKind | null
  scene_id?: number | null
  boundary?: ProgressionBoundary
  edit_mode?: 'baseline' | 'progression' | null
  expected_revision?: number | null
  note?: string
}

export interface Relationship {
  id: number
  project_id: number
  a_id: number
  b_id: number
  a_name: string
  b_name: string
  type_id: number
  category: string
  role_a: string
  role_b: string
  intimacy: number
  status: string
  description: string
  created_at: string
  updated_at: string
  /** 以下仅在 ?character_id= 查询时有值 */
  other_id: number | null
  other_name: string | null
  /** 对方在我眼中的身份，如「徒弟」 */
  other_role: string | null
  /** 我自己的身份，如「师父」 */
  self_role: string | null
}

export interface RelationshipHistory {
  id: number
  relationship_id: number
  chapter_no: number | null
  source: string
  /** {字段: [旧, 新]}；type / direction 存名称 */
  changes: Record<string, unknown>
  note: string
  created_at: string
}

/** 随新角色一起保存的关系（subject = 新角色；subject_is_a 为真时新角色是 role_a 一方） */
export interface RelationDraft extends TypeRef {
  target_id: number
  subject_is_a: boolean
  intimacy?: number
  status?: RelationStatus
  description?: string
}

export interface CharacterWithRelations {
  character: CharacterInput
  relations: RelationDraft[]
  /** 勾选的职业挂接（最多 4 个：主 1 副 3），后端以 source=ai 写入 */
  careers?: CareerAssignDraft[]
}

export interface CharacterWithRelationsOut {
  character: Character
  relationships: Relationship[]
  careers: Assignment[]
}

export interface GraphNode {
  id: number
  name: string
  aliases: string[]
  role_type: string
  is_protagonist: boolean
  life_status: string
  organization_ids: number[]
}

export interface GraphEdge {
  id: number
  source: number
  target: number
  type_id: number
  category: string
  role_a: string
  role_b: string
  label: string
  intimacy: number
  status: string
  description: string
}

export interface GraphOrganization {
  id: number
  name: string
  parent_id: number | null
  org_type: string
}

export interface RelationshipGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
  organizations: GraphOrganization[]
}

// 卡片（ainovel.cards v7，兼容导入 v1–v6）
export type CardVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7

export interface CardExportRequest {
  character_ids: number[]
  organization_ids: number[]
}

export type CardResolution = 'skip' | 'rename'

export interface CardResolutions {
  characters: Record<string, CardResolution>
  organizations: Record<string, CardResolution>
  careers?: Record<string, CardResolution>
}
export interface CardFieldOption { ref: string; label: string; sort: number; archived: boolean }
export interface CardDefinitionMapping { action: 'reuse' | 'rename'; target_definition_id?: number | null; label?: string | null; option_mappings: Record<string, number> }
export interface CardMappings { references: Record<string, SettingEntryRef>; definitions: Record<string, CardDefinitionMapping> }
export interface CardPreviewRequest { data: unknown; resolutions?: CardResolutions; mappings?: CardMappings }
export interface CardImportRequest extends CardPreviewRequest {
  thumbnail_refs?: string[]
  expected_fields_revision?: number | null
  expected_categories_revision?: number | null
  expected_ai_visibility_revision?: number | null
}
export interface CardPreviewFieldDefinition {
  ref: string
  label: string
  field_type: SettingFieldType
  ai_hidden: boolean
  status: 'new' | 'conflict' | 'reuse' | 'rename' | 'incompatible'
  rename_to: string | null
  target_definition_id: number | null
  options: CardFieldOption[]
  compatible_targets: SettingFieldDefinition[]
  reason: string | null
}
export interface CardPreviewReference {
  ref: string
  kind: SettingEntryKind
  name: string
  status: 'internal' | 'mapped' | 'unresolved'
  target: SettingEntryRef | null
  reason: string | null
  source_fields: string[]
  source_links: string[]
}

export interface CardPreviewItem {
  name: string
  status: 'new' | 'conflict'
  rename_to: string | null
}

export interface CardPreviewRelationship {
  a_name: string
  b_name: string
  role_a: string
  role_b: string
  status: 'ok' | 'unresolved'
}

/** v2：职业按名匹配目标项目；reuse 时 stages_added 为将追加到阶梯末尾的阶段名 */
export interface CardPreviewCareer {
  name: string
  status: 'new' | 'reuse' | 'conflict' | 'rename'
  rename_to?: string | null
  stages_added: string[]
}

export interface CardPreview {
  thumbnails?: Array<{ ref: string; kind: 'character' | 'organization' | 'career'; name: string }>
  fields_revision: number
  categories_revision: number
  ai_visibility_revision: number
  can_import: boolean
  field_definitions: CardPreviewFieldDefinition[]
  references: CardPreviewReference[]
  characters: CardPreviewItem[]
  organizations: CardPreviewItem[]
  relationships: CardPreviewRelationship[]
  /** v1 卡片为空数组 */
  careers: CardPreviewCareer[]
  warnings: string[]
}

export interface CardImportedItem {
  name: string
  imported_name: string | null
  id: number | null
  action: 'created' | 'renamed' | 'skipped'
}

export interface CardImportedCareer {
  name: string
  id: number
  action: 'created' | 'reused'
  /** 追加到阶梯末尾的阶段数 */
  stages_added: number
}

export interface CardImportResult {
  characters: CardImportedItem[]
  organizations: CardImportedItem[]
  careers: CardImportedCareer[]
  relationships_created: number
  members_created: number
  careers_assigned: number
  warnings: string[]
}

// AI 单体生成 / 旧关系解析（任务 done.result，需经 api/entityTasks.ts 的 parse* 收窄）

export interface CharacterGenerateRequest {
  ai_config_id?: number | null
  instruction?: string
  role_type?: string
}

export interface OrganizationGenerateRequest {
  ai_config_id?: number | null
  instruction?: string
}

export interface RelationsParseRequest {
  ai_config_id?: number | null
}

export interface RelationsGenerateRequest {
  character_ids: number[]
  count?: number
  instruction?: string
  ai_config_id?: number | null
}

/** 主体视角的关系建议；resolved=false 不可保存，reason 说明原因 */
export interface RelationSuggestion {
  target_name: string
  target_id: number | null
  resolved: boolean
  reason: string
  existing_relationship_id: number | null
  self_role: string
  target_role: string
  subject_is_a: boolean
  type: { type_id: number | null; role_a: string; role_b: string; category: string }
  intimacy: number
  status: string
  description: string
}

export interface CharacterDraft {
  name: string
  aliases: string[]
  role_type: string
  age: string
  gender: string
  appearance: string
  personality: string
  background: string
  profile: string
  current_state: string
  life_status: string
  always_in_context: boolean
}

/** 职业挂接建议：resolved=false（职业对不上 / 超出主 1 副 3 / 没有阶段）不可勾选，reason 说明原因 */
export interface CareerSuggestion {
  career_name: string
  career_id: number | null
  career_kind: CareerKind | null
  role: CareerKind | null
  stage_name: string
  stage_id: number | null
  stage_position: number | null
  note: string
  resolved: boolean
  reason: string
}

export interface CharacterGenerateResult {
  draft: CharacterDraft
  relation_suggestions: RelationSuggestion[]
  /** 项目没有职业时为空数组 */
  career_suggestions: CareerSuggestion[]
  warnings: string[]
}

export interface OrganizationDraft {
  name: string
  org_type: string
  purpose: string
  location: string
  power_level: number | null
  description: string
  parent_name: string | null
  parent_id: number | null
}

export interface MemberSuggestion {
  character_name: string
  character_id: number | null
  position: string
  resolved: boolean
  reason: string
}

export interface OrganizationGenerateResult {
  draft: OrganizationDraft
  member_suggestions: MemberSuggestion[]
  warnings: string[]
}

export interface RelationsParseResult {
  character_id: number
  character_name: string
  suggestions: RelationSuggestion[]
  warnings: string[]
}

export interface GeneratedRelationSuggestion extends RelationSuggestion {
  subject_id: number | null
  subject_name: string
}

export interface RelationsGenerateResult {
  character_ids: number[]
  suggestions: GeneratedRelationSuggestion[]
  warnings: string[]
}

// ---------------- 职业等级体系（backend/app/schemas/career.py） ----------------

/** main = 主修（只能挂成主职业），sub = 副修（只能挂成副职业） */
export type CareerKind = 'main' | 'sub'

export interface CareerStage {
  id: number
  /** 从 1 连续 */
  position: number
  name: string
  description: string
}

/** 整体提交阶段：带 id = 更新，无 id = 新建，缺失 = 删除；数组顺序即新的 position */
export interface StageInput {
  id?: number | null
  name: string
  description?: string
}

export interface Career {
  id: number
  thumbnail?: SettingThumbnailInfo | null
  project_id: number
  name: string
  /** 后端为 str；正常取值为 CareerKind */
  kind: string
  description: string
  requirements: string
  abilities: string
  rules: string
  sort: number
  stages: CareerStage[]
  holder_count: number
  created_at: string
  updated_at: string
}

export interface CareerInput {
  name: string
  kind?: CareerKind
  description?: string
  requirements?: string
  abilities?: string
  rules?: string
  /** 至少 1 阶 */
  stages: StageInput[]
  sort?: number | null
}

/** PATCH：省略 = 不变；stages 给出时整体同步 */
export type CareerUpdate = Partial<CareerInput>

export interface CareerHolder {
  id: number
  character_id: number
  character_name: string
  role: string
  stage_id: number
  stage_name: string
  stage_position: number
  stage_total: number
  note: string
}

/** 角色的职业挂接（主职业在前） */
export interface Assignment {
  id: number
  character_id: number
  career_id: number
  career_name: string
  career_kind: string
  role: string
  stage_id: number
  stage_name: string
  stage_position: number
  stage_total: number
  note: string
  updated_at: string
}

export interface AssignmentInput {
  career_id: number
  /** 省略 = 第 1 阶 */
  stage_id?: number | null
  note?: string
  /** 给出时必须等于职业类别 */
  role?: CareerKind | null
  chapter_no?: number | null
  chapter_id?: number | null
  anchor_kind?: ProgressionAnchorKind | null
  scene_id?: number | null
  boundary?: ProgressionBoundary
  edit_mode?: 'baseline' | 'progression' | null
  /** 0 表示预期时间线不存在；正数表示匹配现有时间线的版本。 */
  expected_revision?: number | null
  history_note?: string
}

/** 省略 = 不变；章节锚点指定剧情变化的生效位置。 */
export interface AssignmentUpdate {
  stage_id?: number | null
  note?: string | null
  chapter_no?: number | null
  chapter_id?: number | null
  anchor_kind?: ProgressionAnchorKind | null
  scene_id?: number | null
  boundary?: ProgressionBoundary
  edit_mode?: 'baseline' | 'progression' | null
  expected_revision?: number | null
  history_note?: string
}

export interface CareerHistory {
  id: number
  character_id: number
  career_id: number | null
  career_name: string
  source: string
  chapter_no: number | null
  /** {role|stage|note|removed: [旧, 新]}；阶段以「第N阶·名称」记录 */
  changes: Record<string, unknown>
  note: string
  created_at: string
}

export interface CareerAssignDraft {
  career_id: number
  stage_id?: number | null
  note?: string
}

export interface CareerGenerateRequest {
  ai_config_id?: number | null
  /** 1–5，默认 3 */
  count?: number
  /** 省略 = 由模型决定 */
  kind?: CareerKind | null
  instruction?: string
}

export interface CareerDraftStage {
  name: string
  description: string
}

export interface CareerDraft {
  name: string
  kind: CareerKind
  description: string
  requirements: string
  abilities: string
  rules: string
  stages: CareerDraftStage[]
  /** 与已有职业同名：需改名后才能保存 */
  conflict: boolean
}

export interface CareerGenerateResult {
  drafts: CareerDraft[]
  warnings: string[]
}

// ---------------- 章节分析与回写（backend/app/schemas/analysis.py、chapter.py ReviseChapterRequest） ----------------

/** none = 未分析；analyzing = 有排队 / 运行中的分析任务；analyzed = 最新分析与正文一致；stale = 正文已变化 */
export type AnalysisStatus = 'none' | 'analyzing' | 'analyzed' | 'stale'

export type ChangeKind =
  | 'character_state'
  | 'life_status'
  | 'relationship_update'
  | 'relationship_create'
  | 'career_stage'
  | 'org_membership'
  | 'foreshadow_resolve'
  | 'foreshadow_plant_planned'
  | 'foreshadow_new'

export type ChangeStatus = 'applied' | 'pending' | 'reverted' | 'rejected' | 'skipped' | 'failed'

export type ScoreKey = 'overall' | 'pacing' | 'engagement' | 'coherence'

/** 1.0–10.0，一位小数；模型没给出的项为 null；overall = 有值项的平均（服务端复算） */
export type AnalysisScores = Partial<Record<ScoreKey, number | null>>

/** 本地规则计算；dialogue_ratio 为 0–1 */
export interface AnalysisMetrics {
  words: number
  paragraphs: number
  avg_paragraph_chars: number
  dialogue_ratio: number
}

export interface AnalyzeRequest {
  ai_config_id?: number | null
}

export interface AnalyzePendingResult {
  queued: number
  task_ids: number[]
}

export interface ChapterAnalysisState {
  chapter_id: number
  status: AnalysisStatus
  latest_analysis_id: number | null
  scores: AnalysisScores | null
  analyzed_at: string | null
  /** 排队 / 运行中的分析任务（最新一个） */
  active_task_id: number | null
}

export interface AnalysisBrief {
  id: number
  chapter_id: number
  chapter_no: number
  task_id: number | null
  model: string
  scores: AnalysisScores
  /** 后端为 dict；正常结构为 AnalysisMetrics */
  metrics: Partial<AnalysisMetrics>
  /** 正文已变化（分析时的正文 hash ≠ 当前正文） */
  stale: boolean
  created_at: string
}

export interface PlotPoint {
  text: string
  /** 1–5 */
  importance: number
}

export interface Hook {
  /** 悬念 | 冲突 | 情感 | 反转 | 其他 */
  type: string
  /** 1–10 */
  strength: number
  text: string
}

export interface AnalysisConflict {
  level: number | null
  types: string[]
}

export interface AnalysisEmotion {
  tone: string
  start: string
  middle: string
  end: string
}

export type MetricsSource = 'analysis' | 'live'

export type AnalysisTrendsQuery = {
  volume_no?: number
  unassigned?: boolean
  from_chapter_no?: number
  to_chapter_no?: number
}

export interface AnalysisTrendHook {
  type: string
  strength: number
  text: string
}

export interface AnalysisTrendVolume {
  volume_no: number
  volume_title: string
  chapter_count: number
}

export interface AnalysisTrendSummary {
  total_chapters: number
  empty_chapters: number
  analyzed_chapters: number
  stale_chapters: number
  analyzing_chapters: number
  unanalyzed_chapters: number
  pending_analyze_chapters: number
}

export interface AnalysisTrendItem {
  chapter_id: number
  chapter_no: number
  title: string
  word_count: number
  chapter_status: ChapterStatus
  volume_no: number | null
  volume_title: string
  is_empty: boolean
  status: AnalysisStatus
  latest_analysis_id: number | null
  analyzed_at: string | null
  active_task_id: number | null
  scores: AnalysisScores | null
  metrics: Partial<AnalysisMetrics> | null
  metrics_source: MetricsSource | null
  hook_count: number
  strongest_hook: AnalysisTrendHook | null
  hooks: AnalysisTrendHook[]
  conflict_level: number | null
  conflict_types: string[]
  emotion: Partial<AnalysisEmotion> | null
  summary: string
  suggestion_count: number
}

export interface ProjectAnalysisTrends {
  volumes: AnalysisTrendVolume[]
  unassigned_chapter_count: number
  summary: AnalysisTrendSummary
  items: AnalysisTrendItem[]
}

export type SuggestionPriority = 'high' | 'medium' | 'low'

export interface Suggestion {
  /** 本次分析内从 1 起 */
  id: number
  /** 节奏 | 对话 | 描写 | 冲突 | 人物 | 其他 */
  category: string
  priority: SuggestionPriority
  text: string
}

/**
 * 回写条目。target / before / after 的结构随 kind 变化（见 api/analysis.ts 的 describeChange）；
 * 未匹配到对象的条目 target 只含原始名字、field_key 为空串、status = skipped、原因在 reason。
 */
export interface AnalysisChange {
  id: number
  analysis_id: number
  chapter_no: number
  kind: ChangeKind
  target: Record<string, unknown>
  field_key: string
  before: unknown
  after: unknown
  status: ChangeStatus
  reason: string
  applied_at: string | null
  resolved_at: string | null
  created_at: string
}

export interface Analysis extends AnalysisBrief {
  summary: string
  plot_points: PlotPoint[]
  hooks: Hook[]
  conflict: Partial<AnalysisConflict>
  emotion: Partial<AnalysisEmotion>
  changes_raw: Record<string, unknown>
  /** 伏笔候选（规范化后为 ForeshadowCandidate；经 api/foreshadows.ts 的 readCandidates 收窄） */
  foreshadow_candidates: unknown[]
  suggestions: Suggestion[]
  warnings: string[]
  changes: AnalysisChange[]
}

/** chapter.analyze 的 done.result（经 parseAnalyzeDone 收窄） */
export interface AnalyzeDone {
  analysis_id: number
  chapter_id: number
  chapter_no: number
  summary: string
  scores: AnalysisScores
  change_counts: Partial<Record<ChangeStatus, number>>
  warnings: string[]
}

/** 按建议整章重写（chapter.revise）：至少勾选一条建议或填写 instruction */
export interface ReviseChapterRequest {
  analysis_id: number
  /** 最多 20 条 */
  suggestion_ids: number[]
  /** ≤2000 字 */
  instruction: string
  /** 最多 10 项 */
  preserve: string[]
  /** 300–20000；省略 = 原文字数 */
  target_words?: number | null
  ai_config_id?: number | null
  style?: StyleChoice
  skill_id?: number | null
  /** Skill 输入项的值（标识 → 值）；仅在选了带输入项的 Skill 时发送，服务端校验并补默认值后快照 */
  skill_inputs?: SkillInputValues
  expected_content_revision?: number
  expected_planning_revision?: number
}

// ---------------- 伏笔（backend/app/schemas/foreshadow.py） ----------------

/** pending 待埋 / planted 已埋 / resolved 已回收 / partial 部分回收 / abandoned 已废弃 */
export type ForeshadowStatus = 'pending' | 'planted' | 'resolved' | 'partial' | 'abandoned'

export type ForeshadowSort = 'planned_resolve' | 'importance'

export interface Foreshadow {
  id: number
  project_id: number
  title: string
  content: string
  /** 埋法要点 */
  plant_hint: string
  /** 回收要点 */
  reveal_hint: string
  status: ForeshadowStatus
  /** 四个章节字段存章节号（可指向尚未创建的章节） */
  planned_plant_chapter: number | null
  actual_plant_chapter: number | null
  planned_resolve_chapter: number | null
  actual_resolve_chapter: number | null
  /** 1–5 */
  importance: number
  include_in_context: boolean
  note: string
  /** manual | analysis */
  source: string
  /** 与 character_names 一一对应 */
  character_ids: number[]
  character_names: string[]
  /** 派生：已埋 / 部分回收且没有计划回收章 */
  is_long_term: boolean
  /** 派生：超期章数，0 = 未超期（列表以项目当前章为参照，提醒以该章为参照） */
  overdue_by: number
  created_at: string
  updated_at: string
}

export interface ForeshadowInput {
  title: string
  content?: string
  plant_hint?: string
  reveal_hint?: string
  status?: ForeshadowStatus
  planned_plant_chapter?: number | null
  actual_plant_chapter?: number | null
  planned_resolve_chapter?: number | null
  actual_resolve_chapter?: number | null
  /** 1–5，默认 3 */
  importance?: number
  include_in_context?: boolean
  note?: string
  /** ≤50，须属于本项目 */
  character_ids?: number[]
}

/** 省略 = 不变；章节字段显式 null = 清空；character_ids 给出时整体替换；chapter_no / history_note 只记入历史 */
export interface ForeshadowUpdate extends Partial<ForeshadowInput> {
  chapter_no?: number | null
  /** ≤200 */
  history_note?: string
}

export interface ForeshadowListQuery {
  status?: ForeshadowStatus
  overdue?: boolean
  long_term?: boolean
  character_id?: number
  sort?: ForeshadowSort
}

export interface ForeshadowHistory {
  id: number
  foreshadow_id: number
  source: string
  chapter_no: number | null
  /** {字段: [旧, 新]}；关联角色以名字列表记在 characters 键 */
  changes: Record<string, unknown>
  note: string
  created_at: string
}

export interface ForeshadowStats {
  pending: number
  planted: number
  resolved: number
  partial: number
  abandoned: number
  overdue: number
  long_term: number
  /** 已有正文的最大章节号（没有时为 0），超期按它判断 */
  current_chapter: number
}

/** 某一章的伏笔提醒（与章节上下文【伏笔提醒】同源，只含注入上下文开启的伏笔） */
export interface ForeshadowReminders {
  chapter_no: number
  to_plant: Foreshadow[]
  must_resolve: Foreshadow[]
  overdue: Foreshadow[]
  upcoming: Foreshadow[]
  long_term: Foreshadow[]
}

/** 确认分析识别的新伏笔时可修改的字段（省略 = 用分析给出的值；planned_resolve_chapter 显式 null = 清空） */
export interface ForeshadowOverrides {
  title?: string
  content?: string
  plant_hint?: string
  reveal_hint?: string
  planned_resolve_chapter?: number | null
  importance?: number
  character_ids?: number[]
}

/** 分析详情 foreshadow_candidates 的规范化结构 */
export interface ForeshadowCandidate {
  action: 'plant' | 'resolve'
  ref_id: number | null
  text: string
  keyword: string
  expected_resolve_chapter: number | null
  partial: boolean
}

// ---------------- 大纲进阶（backend/app/schemas/outline.py，outline-pro） ----------------

/** 细纲（chapter_plans） */
export interface Plan {
  id: number
  project_id: number
  outline_id: number
  /** 大纲内顺序，从 1 起 */
  seq: number
  title: string
  summary: string
  key_events: string[]
  /** 已过滤掉被删除的角色 */
  character_ids: number[]
  emotion: string
  goal: string
  /** 300–20000 */
  est_words: number
  /** 已建章时有值 */
  chapter_id: number | null
  chapter_no: number | null
  /** 已建章且章节有正文：不能删除 */
  has_content: boolean
  created_at: string
  updated_at: string
}

export interface PlanFields {
  title: string
  summary?: string
  key_events?: string[]
  character_ids?: number[]
  emotion?: string
  goal?: string
  est_words?: number
}

/** 整体同步的一条：带 id = 更新已有细纲，无 id = 新建 */
export interface PlanInput extends PlanFields {
  id?: number | null
}

/** PUT /outlines/{oid}/plans：缺失的细纲被删除，顺序即 seq */
export interface PlansSync {
  plans: PlanInput[]
}

/** PATCH /outlines/{oid}/plans/{id}：省略 = 不变 */
export type PlanUpdate = Partial<PlanFields>

export interface PlanBuildResult {
  chapters: ChapterBrief[]
  plans: Plan[]
}

/** GET /outlines/tree 的一行 */
export interface OutlineDetail extends Outline {
  /** 「1 纲 1 章」关联的章节（未展开时）；已展开时为 null，章节见 plans[].chapter_id */
  chapter_id: number | null
  plans: Plan[]
  plan_count: number
  built_count: number
}

export interface OutlineAppendItem {
  volume_no: number
  volume_title: string
  title: string
  summary: string
}

export type OutlineMoveDirection = 'up' | 'down'

export type SnapshotReason = 'wizard_replace' | 'import_replace' | 'reexpand' | 'manual' | 'restore'

export interface OutlineSnapshot {
  id: number
  reason: SnapshotReason
  note: string
  created_at: string
  outline_count: number
  plan_count: number
  link_count: number
}

export interface SnapshotOutlineBrief {
  volume_no: number
  volume_title: string
  chapter_no: number
  title: string
  plan_count: number
}

export interface OutlineSnapshotDetail extends OutlineSnapshot {
  outlines: SnapshotOutlineBrief[]
  /** 恢复前的提示（如快照保存后章节号发生过平移） */
  warnings: string[]
}

export interface SnapshotRestoreResult {
  /** 恢复前为当前状态自动保存的快照：再恢复它即可撤销本次恢复 */
  backup: OutlineSnapshot
  outlines: number
  plans: number
  links_restored: number
  warnings: string[]
}

export interface OutlineImportPreview {
  volumes: number
  outlines: number
  plans: number
  unresolved_characters: string[]
  warnings: string[]
}

export interface OutlineImportResult extends OutlineImportPreview {
  mode: OutlineMode
  /** replace 时替换前自动保存的快照 */
  snapshot_id: number | null
  items: Outline[]
}

export interface OutlineContinueRequest {
  ai_config_id?: number | null
  /** 1–20，默认 5 */
  count?: number
  direction?: string
  /** 给出 = 开新卷；省略 / null = 接在当前最后一卷之后 */
  new_volume?: { title: string } | null
}

export interface OutlineExpandRequest {
  ai_config_id?: number | null
  /** 展开后的总章数（含保留的有正文细纲），2–10 */
  count?: number
  instruction?: string
}

export interface OutlineContinueDraft {
  volume_no: number
  volume_title: string
  chapter_no: number
  title: string
  summary: string
}

/** outline.continue 的 done.result */
export interface OutlineContinueResult {
  drafts: OutlineContinueDraft[]
  warnings: string[]
}

export interface ExpandDraftCharacter {
  name: string
  character_id: number | null
  resolved: boolean
}

export interface OutlineExpandDraft {
  title: string
  summary: string
  key_events: string[]
  characters: ExpandDraftCharacter[]
  emotion: string
  goal: string
  est_words: number
}

export interface OutlineExpandExisting {
  id: number
  seq: number
  title: string
  summary: string
  chapter_id: number | null
  chapter_no: number | null
  has_content: boolean
}

/** outline.expand 的 done.result */
export interface OutlineExpandResult {
  outline_id: number
  drafts: OutlineExpandDraft[]
  existing: OutlineExpandExisting[]
  warnings: string[]
}

// ---------------- 写作风格库（backend/app/schemas/style.py） ----------------

/** 生成时的风格选择：inherit = 章节覆盖 > 项目默认；none = 不用风格；数字 = 指定风格 id */
export type StyleChoice = 'inherit' | 'none' | number

/** 风格字段（全部选填）；长度与后端一致 */
export interface StyleFields {
  /** ≤200 */
  description: string
  /** 以下维度 ≤500 */
  pov: string
  rhythm: string
  dialogue: string
  description_density: string
  tone: string
  diction: string
  /** ≤1000 */
  taboos: string
  /** ≤2000 */
  sample: string
  /** ≤5000 */
  extra: string
}

export interface StyleReferences {
  projects: number
  chapters: number
}

export interface WritingStyle extends StyleFields {
  id: number
  name: string
  preset_key: string | null
  /** 预设：所有用户可见、只读，可复制 */
  is_preset: boolean
  sort: number
  /** 只统计本人的项目 / 章节 */
  references: StyleReferences
  created_at: string
  updated_at: string
}

export interface StyleBrief {
  id: number
  name: string
  description: string
  is_preset: boolean
}

export interface StyleCreate extends Partial<StyleFields> {
  /** 1–100 */
  name: string
}

/** 省略 = 不变 */
export interface StyleUpdate extends Partial<StyleFields> {
  name?: string
  sort?: number
}

export interface StyleExtractRequest {
  /** 200–10000 字 */
  sample_text: string
  ai_config_id?: number | null
}

/** 未保存的风格字段（提取结果 / 试写）；名称可空 */
export interface StyleDraft extends StyleFields {
  name: string
}

/** 提取的 done 载荷：草稿不落库 */
export interface StyleExtractDone {
  draft: StyleDraft
  warnings: string[]
}

export interface StyleTrialRequest {
  /** 二选一：已保存的风格 id，或未保存的风格字段 */
  style_id?: number | null
  style?: StyleDraft | null
  /** 1–500 */
  scene: string
  /** 200–1000，默认 500 */
  words?: number
  ai_config_id?: number | null
}

export interface StyleTrialDone {
  text: string
}

export interface StyleImportItem {
  id: number
  name: string
  /** 同名改名时的原名 */
  renamed_from: string | null
}

export interface StyleImportResult {
  items: StyleImportItem[]
  warnings: string[]
}

// ---------------- 提示词模板（backend/app/schemas/prompt.py） ----------------

export type TemplatePart = 'system' | 'user'

/** 模板校验问题：part / line 为空表示整体问题（如渲染失败） */
export interface TemplateIssue {
  part: TemplatePart | null
  line: number | null
  message: string
}

/** 变量类型：后端为 str，正常取值 text | int | bool | list */
export interface TemplateVar {
  name: string
  label: string
  kind: string
  required: boolean
  /** 锁定变量：内容由代码提供，必须以 {{ name }} 出现且只出现一次，不能放进 if / for */
  locked: boolean
  sample: unknown
}

export interface LockedBlock {
  name: string
  label: string
  value: string
}

export interface PromptTemplateBrief {
  key: string
  name: string
  category: string
  category_label: string
  description: string
  overridden: boolean
  enabled: boolean
  /** 覆盖保存后系统默认已变化 */
  outdated: boolean
  updated_at: string | null
}

export interface PromptOverride {
  system: string
  user: string
  enabled: boolean
  base_fingerprint: string
  /** 保存覆盖时的系统默认全文（三方对比的「旧默认」） */
  base_system: string
  base_user: string
  updated_at: string
}

export interface PromptTemplateDetail extends PromptTemplateBrief {
  default_system: string
  default_user: string
  default_fingerprint: string
  variables: TemplateVar[]
  locked: LockedBlock[]
  override: PromptOverride | null
  /** 覆盖原文引用的本人组件（未覆盖时为空） */
  components: PromptComponentRef[]
}

export interface PromptSave {
  system?: string
  user: string
  /** ≤200 */
  note?: string
}

export interface PromptPatch {
  enabled?: boolean | null
  /** 确认已阅新默认：内容不变，base 更新为当前系统默认 */
  ack_default?: boolean
}

export interface PromptVersion {
  id: number
  system: string
  user: string
  note: string
  created_at: string
}

export interface PromptPreviewRequest {
  system?: string
  user: string
  /** 变量值；缺省用示例值（锁定变量始终用代码值） */
  variables?: Record<string, unknown>
}

export interface PromptPreview {
  messages: GenerationMessage[]
  errors: TemplateIssue[]
  locked: LockedBlock[]
  /** 请求体模板中引用的本人组件 */
  components: PromptComponentRef[]
}

export type PromptImportStatus = 'created' | 'updated' | 'unchanged' | 'default' | 'skipped' | 'invalid'

export interface PromptImportItemResult {
  key: string
  status: PromptImportStatus
  message: string
  errors: TemplateIssue[]
}

export interface PromptImportResult {
  items: PromptImportItemResult[]
}

// ---------------- 灵感模式（schemas/inspiration.py） ----------------

/** AI 生成选项的固定步骤（顺序即 stale 传播顺序） */
export type InspirationStepKey = 'title' | 'synopsis' | 'theme' | 'tags' | 'selling_points' | 'audience'
/** 会话当前所在步骤：想法 idea 是第 0 步，规模 / 确认不调用 AI */
export type InspirationCurrent = 'idea' | InspirationStepKey | 'scale' | 'confirm'
export type InspirationStepStatus = 'pending' | 'decided' | 'skipped'
/** project = 从项目预填（只由后端写入） */
export type InspirationStepSource = 'ai' | 'edited' | 'manual' | 'project'
export type InspirationSessionStatus = 'active' | 'converted'

export interface InspirationRound {
  options: string[]
  feedback: string
  /** ISO 时间（带时区） */
  created_at: string
}

export interface InspirationStepState {
  /** tags 步骤为 string[]，其余为 string；未定 / 跳过为 null */
  value: string | string[] | null
  status: InspirationStepStatus
  /** 前面的步骤被修改后为 true（保留原值，提示「可能需要更新」） */
  stale: boolean
  source: InspirationStepSource | null
  /** 最多保留最近 10 轮 */
  rounds: InspirationRound[]
}

export interface InspirationScale {
  target_words: number | null
  volume_count: number
  chapters_per_volume: number
  character_count: number
}

export interface InspirationState {
  idea: string
  notes: string[]
  /** 从已有项目发起时项目的题材 */
  genre: string
  steps: Record<InspirationStepKey, InspirationStepState>
  scale: InspirationScale | null
  current: InspirationCurrent
}

export interface InspirationSession {
  id: number
  title: string
  status: InspirationSessionStatus
  project_id: number | null
  converted_project_id: number | null
  state: InspirationState
  created_at: string
  updated_at: string
}

export interface InspirationSessionBrief {
  id: number
  title: string
  status: InspirationSessionStatus
  project_id: number | null
  converted_project_id: number | null
  /** 已定或已跳过的步骤数 / 步骤总数（6） */
  done_steps: number
  total_steps: number
  stale_steps: number
  current: InspirationCurrent
  created_at: string
  updated_at: string
}

/** PATCH /sessions/{id}：给出的字段才修改；修改 idea 时所有已定步骤标为 stale；scale 显式 null = 清空 */
export interface InspirationSessionUpdate {
  idea?: string
  current?: InspirationCurrent
  scale?: InspirationScale | null
}

/** decide：定下 value；skip：跳过；keep：保持不变（清除 stale）；clear：回到待定 */
export interface InspirationStepUpdate {
  action: 'decide' | 'skip' | 'keep' | 'clear'
  value?: string | string[] | null
  source?: 'ai' | 'edited' | 'manual'
}

export interface InspirationGenerateRequest {
  /** ≤500 */
  feedback?: string
  ai_config_id?: number | null
}

/** 生成选项 done 载荷 */
export interface InspirationGenerateDone {
  round: InspirationRound
  session: InspirationSession
}

/** 生成选项 retry 事件：输出不合格，清空已显示原文后重试 */
export interface InspirationRetryEvent {
  attempt: number
  max: number
  reason: string
}

export interface InspirationConvertRequest {
  title_override?: string | null
  scale?: InspirationScale | null
}

export type InspirationApplyField = InspirationStepKey | 'premise' | 'target_words'

export interface InspirationApplyPreviewItem {
  field: InspirationApplyField
  label: string
  current: string | string[] | number | null
  proposed: string | string[] | number | null
  /** 项目中该字段为空时默认勾选 */
  default_checked: boolean
}

export interface InspirationApplyRequest {
  project_id: number
  fields: InspirationApplyField[]
}

// ---------------- 知识库（backend/app/schemas/kb.py） ----------------

/** parsing 目前不使用（解析在上传请求内同步完成）；ready_keyword_only = 已分块但缺少当前向量模型的向量 */
export type KbDocumentStatus = 'pending' | 'parsing' | 'indexing' | 'ready' | 'ready_keyword_only' | 'failed'
/** hybrid = 向量 + 关键词混合；keyword = 只用关键词 */
export type SearchMode = 'hybrid' | 'keyword'

export interface KbSettings {
  auto_inject: boolean
  /** 1–20 */
  top_k: number
  /** 0–1 */
  min_score: number
  /** 500–8000 */
  max_chars: number
  /** 1–20 */
  memory_top_k: number
  /** 300–6000 */
  memory_max_chars: number
  /** 0–1 */
  memory_min_score: number
}

/** 省略 = 不变 */
export type KbSettingsUpdate = Partial<KbSettings>

export interface KbDocument {
  id: number
  project_id: number
  filename: string
  mime: string
  size: number
  sha256: string
  status: KbDocumentStatus
  error: string
  warnings: string[]
  char_count: number
  chunk_count: number
  inject: boolean
  created_at: string
  updated_at: string
}

export interface KbUploadResult {
  document: KbDocument
  /** 编辑者只建关键词索引时同步完成，不创建后台任务。 */
  task: Task | null
}

export interface KbChunk {
  id: number
  seq: number
  heading_path: string
  content: string
  start_offset: number
  end_offset: number
}

export interface KbChunkPage {
  items: KbChunk[]
  total: number
  page: number
  page_size: number
}

export interface KbSearchRequest {
  query: string
  /** 1–50，省略 = 项目设置 */
  top_k?: number | null
  /** 0–1，省略 = 项目设置 */
  min_score?: number | null
}

export interface KbSearchHit {
  chunk_id: number
  document_id: number
  filename: string
  heading_path: string
  content: string
  score: number
  /** 只用关键词时为 null */
  vector_score: number | null
  keyword_score: number
}

export interface KbSearchResult {
  hits: KbSearchHit[]
  mode: SearchMode
  warnings: string[]
  candidates: number
}

/** index-status 关键词降级原因（backend/app/schemas/kb.py IndexStatus.keyword_reason） */
export type IndexKeywordReason = 'owner_embedding_not_allowed' | 'embedding_config_missing' | 'owner_embedding_unavailable'

export interface IndexStatus {
  /**
   * 当前默认向量模型（配置名 · 模型名）；作者未配置时为 null（只用关键词检索）。
   * 协作者视图恒为 null（不暴露作者配置），不代表「未配置」——须看 owner_embedding_configured。
   */
  embedding_model: string | null
  /** 存在缺少当前向量模型向量的检索单元 */
  needs_rebuild: boolean
  stale_count: number
  stale: { kb: number; memory: number }
  /** 项目有排队 / 运行中的建索引任务 */
  indexing: boolean
  /** 作品作者是否配置了默认向量模型（作者与协作者视图都有） */
  owner_embedding_configured: boolean
  /** 当前请求者的同步检索 / AI 上下文用作者共享向量（vector）还是只用关键词（keyword） */
  retrieval_mode: 'vector' | 'keyword'
  /** keyword 时的原因；vector 时为 null */
  keyword_reason: IndexKeywordReason | null
}

// ---------------- 剧情记忆（backend/app/schemas/memory.py） ----------------

export type MemoryKind = 'summary' | 'plot_point' | 'hook' | 'character' | 'foreshadow' | 'manual'
export type MemoryOrigin = 'auto' | 'manual'

export interface Memory {
  id: number
  project_id: number
  chapter_id: number | null
  chapter_no: number
  kind: MemoryKind
  content: string
  characters: string[]
  /** 1–5 */
  importance: number
  origin: MemoryOrigin
  analysis_id: number | null
  /** 自动记忆来源分析是否过期；null/缺省表示不可验证，手动记忆不适用。 */
  source_stale?: boolean | null
  pinned: boolean
  muted: boolean
  created_at: string
  updated_at: string
}

export interface MemoryPage {
  items: Memory[]
  total: number
  page: number
  page_size: number
}

export interface MemoryListQuery {
  kind?: MemoryKind
  origin?: MemoryOrigin
  chapter_from?: number
  chapter_to?: number
  pinned?: boolean
  muted?: boolean
  /** ≤200 */
  q?: string
  page?: number
  /** 1–200，默认 50 */
  page_size?: number
}

export interface MemoryCreate {
  chapter_no: number
  /** ≤1000 */
  content: string
  /** ≤20 个 */
  characters?: string[]
  /** 1–5，默认 3 */
  importance?: number
  pinned?: boolean
}

/** 省略 = 不变；chapter_no / content / characters / importance 只有手动记忆可以修改 */
export interface MemoryUpdate {
  pinned?: boolean
  muted?: boolean
  chapter_no?: number
  content?: string
  characters?: string[]
  importance?: number
}

export interface MemorySearchRequest {
  query: string
  /** 按第 N 章召回：只在第 N 章之前的记忆中检索 */
  before_chapter_no?: number | null
  top_k?: number | null
  min_score?: number | null
  include_muted?: boolean
}

export interface MemorySearchHit {
  memory: Memory
  score: number
  vector_score: number | null
  keyword_score: number
}

export interface MemorySearchResult {
  hits: MemorySearchHit[]
  mode: SearchMode
  warnings: string[]
  candidates: number
}

/** GET /chapters/{cid}/context-preview：本次生成会注入的两块（带标题行、裁剪前；空串 = 不注入） */
export interface ContextPreview {
  knowledge: string
  memories: string
}

// ---- 项目备份与导入（ainovel.project，见 backend/app/schemas/transfer.py） ----

/** 备份可选项（核心数据始终包含）；查询参数里 generation_logs 写作 logs */
export interface BackupOptions {
  versions: boolean
  snapshots: boolean
  generation_logs: boolean
  inspiration: boolean
}

export type BackupOptionKey = keyof BackupOptions

export interface EstimateGroup {
  rows: number
  chars: number
  /** 粗估的文件字节数（chars × 3 + rows × 150） */
  bytes: number
}

/** GET /projects/{pid}/backup/estimate */
export interface BackupEstimate {
  warnings?: string[]
  core: EstimateGroup
  versions: EstimateGroup
  snapshots: EstimateGroup
  generation_logs: EstimateGroup
  inspiration: EstimateGroup
}

/** preset = 对应到预设；reuse = 复用同名同内容；create = 新建（name 为导入后的名称）；copy = 预设缺失，复制为自定义风格 */
export type ImportStyleAction = 'preset' | 'reuse' | 'create' | 'copy'

export interface ImportStyleBrief {
  name: string
  preset_key: string | null
  action: ImportStyleAction
}

/** POST /projects/import/preview（multipart file）；文件不合法 → 400，ApiError.body.errors 为前 20 条问题 */
export interface ImportPreview {
  token: string
  title: string
  /** 实际导入时使用的书名（重名时加「（导入）」） */
  final_title: string
  version: number
  exported_at: string | null
  app_schema: string | null
  options: BackupOptions
  /** 表名 → 行数（只含非空的表） */
  counts: Record<string, number>
  styles: ImportStyleBrief[]
  warnings: string[]
  /** 令牌有效期（秒） */
  expires_in: number
}

export interface ImportRequest {
  token: string
  title?: string | null
}

/** POST /projects/import → 201 */
export interface ImportResult {
  project: Project
  counts: Record<string, number>
  warnings: string[]
  /** 有向量模型时排队的重建索引任务 */
  task_id: number | null
}

// ---------------- 项目智能体（backend/app/schemas/agent.py） ----------------

export interface AgentPageContext {
  route: string
  chapter_id?: number
  outline_id?: number
  character_id?: number
  selection?: string
  drama_series_id?: number
  drama_canvas_id?: number
  drama_stage3d_node_id?: string
  selected_node_ids?: string[]
}

export interface AgentToolCall { id: string; name: string; arguments: string }
export interface AgentCheckpoint {
  tool_calls_used: number
  pending_change_ids: number[]
  assistant_message_id: number | null
}
export interface AgentConversation {
  id: number
  user_id: number
  project_id: number
  title: string
  auto_execute: boolean
  summary: string
  summarized_until: number | null
  /** 策略收紧后，旧上下文仍可查看但不得继续用于请求。 */
  history_sealed: boolean
  last_message_at: string | null
  /** 本会话启用的 MCP 插件 id（[] = 不启用） */
  mcp_plugin_ids: number[]
  /**
   * 服务端计算：当前用户此刻能否写入该会话（作者，或当前邀请轮次的 accepted 编辑者）。
   * 查看者、撤权后重邀的旧会话为 false；不含邀请标识，写入口仍以 409 permission_denied 兜底。
   */
  writable: boolean
  created_at: string
  updated_at: string
}
export interface AgentConversationUpdate { title?: string; auto_execute?: boolean; mcp_plugin_ids?: number[] }
export interface AgentMessage {
  id: number
  conversation_id: number
  turn_task_id: number | null
  turn_task_key?: string | null
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_calls: AgentToolCall[] | null
  tool_call_id: string | null
  tool_name: string | null
  page_context: AgentPageContext | null
  usage: Record<string, unknown> | null
  /** 本轮强制启用的 Skill（快照） */
  skill_id?: number | null
  skill?: SkillRef | null
  created_at: string
  updated_at: string
}
export type AgentChangeStatus = 'proposed' | 'executing' | 'executed' | 'rejected' | 'failed' | 'undone'
export interface AgentPreview {
  title: string
  target: unknown
  diff: { field: string; label: string; before: unknown; after: unknown }[]
  warnings: string[]
  /** 仅 kind = external：外部插件调用（插件、工具与完整参数） */
  external?: AgentExternalCall
}
export interface AgentExternalCall {
  plugin: { id: number; slug: string; name: string }
  tool: string
  arguments: Record<string, unknown>
  /** MCP readOnlyHint：只作提示，不代表免确认 */
  read_only_hint: boolean | null
}
/** external = MCP 插件调用：不可撤销、不参与自动执行 */
export type AgentChangeKind = 'small' | 'delete' | 'task' | 'text' | 'external'
export interface AgentEffect {
  table: string
  pk: unknown
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}
export interface AgentChange {
  id: number
  change_key: string | null
  view_version: string | null
  conversation_id: number
  project_id: number
  turn_task_id: number | null
  turn_task_key?: string | null
  tool_call_id: string
  tool_name: string
  arguments: Record<string, unknown>
  kind: AgentChangeKind
  preview: AgentPreview
  status: AgentChangeStatus
  result: Record<string, unknown> | null
  effects: AgentEffect[]
  error: string
  executed_at: string | null
  undone_at: string | null
  seq: number
  created_at: string
  updated_at: string
}
export interface AgentConversationDetail extends AgentConversation {
  messages: AgentMessage[]
  changes: AgentChange[]
  active_task: Task | null
}
export interface AgentSendRequest { content: string; page_context?: AgentPageContext; ai_config_id?: number | null; skill_id?: number | null; skill_inputs?: SkillInputValues }
export interface AgentSendResult { message: AgentMessage; task: Task }
export interface AgentTurnResult { changes: AgentChange[]; task: Task | null; error?: string | null; notice?: string | null }
export interface AgentToolStart { call_id: string; name: string; label: string }
export interface AgentToolEnd { call_id: string; ok: boolean; summary: string }

// ---------------- 提示词组件（backend/app/schemas/prompt_component.py） ----------------

export interface PromptComponentRef { id: number; slug: string; name: string }
/** 引用方：skill → id 为 Skill id；override → key 为模板 key，enabled 为覆盖是否启用 */
export interface PromptComponentUsage {
  kind: 'skill' | 'override'
  id: number | null
  key: string | null
  name: string
  enabled: boolean | null
}
export interface PromptComponentBrief {
  id: number
  slug: string
  name: string
  description: string
  revision: number
  content_chars: number
  usage_count: number
  created_at: string
  updated_at: string
}
export interface PromptComponent extends PromptComponentBrief {
  content: string
  usages: PromptComponentUsage[]
}
export interface PromptComponentCreate {
  slug: string
  /** 1–100 */
  name: string
  /** ≤500 */
  description?: string
  /** ≤20000，不能含 {{> }} */
  content?: string
}
export interface PromptComponentUpdate extends PromptComponentCreate {
  /** 读取时的修订号；不一致 → 409 stale_revision */
  revision: number
}
/** 修改内容会让引用它的覆盖校验失败时的逐项原因（400 component_breaks_usages 的 failures） */
export interface PromptComponentFailure { key: string; name: string; errors: TemplateIssue[] }
export interface PromptComponentImportItem {
  slug: string
  status: 'created' | 'updated' | 'unchanged' | 'invalid'
  message: string
  failures: PromptComponentFailure[]
}
export interface PromptComponentImportResult { items: PromptComponentImportItem[] }

// ---------------- Skill（backend/app/schemas/skill.py） ----------------

/** mine = 我的；global = 管理员发布的全局 Skill（普通用户只读，可复制） */
export type SkillScope = 'mine' | 'global'
export interface SkillRef { id: number; name: string }
export interface SkillReference { id: number; title: string; sort: number; content: string }
export interface SkillReferenceInput { title: string; content: string }
/** text = 单行（≤200 字）；textarea = 多行（≤5000 字）；select = 单选下拉（2–50 个选项） */
export type SkillInputKind = 'text' | 'textarea' | 'select'
/** Skill 的自定义输入项；正文用 {{ name }} 引用其值 */
export interface SkillInputDef {
  /** 标识：字母 / 数字 / 下划线 / 汉字，不以数字开头，≤32；Skill 内唯一 */
  name: string
  /** 显示名 ≤30 */
  label: string
  /** 说明 ≤200 */
  help: string
  kind: SkillInputKind
  required: boolean
  /** 下拉时须是选项之一（或为空） */
  default: string
  /** 仅下拉：2–50 项，每项 ≤50 */
  options: string[]
}
/** 请求中的 Skill 输入值（标识 → 值），≤20 项 */
export type SkillInputValues = Record<string, string>
export interface SkillPreviewRequest { inputs: SkillInputValues }
/** 填入输入值、展开组件后的正文（即实际注入的补充工作流）；不落库 */
export interface SkillPreviewOut { body: string; missing_required: string[]; errors: string[] }
/** 列表项：不含正文与参考资料内容 */
export interface SkillBrief {
  id: number
  scope: SkillScope
  slug: string
  name: string
  description: string
  category: string
  /** 不带 / */
  triggers: string[]
  builtin_key: string | null
  source_skill_id: number | null
  /** 当前用户能否修改 / 删除（全局 Skill 仅管理员） */
  editable: boolean
  body_chars: number
  reference_titles: string[]
  /** 自定义输入项定义（列表也带，选中后无需再取详情即可渲染表单） */
  inputs: SkillInputDef[]
  created_at: string
  updated_at: string
}
export interface Skill extends SkillBrief {
  body: string
  references: SkillReference[]
  /** 正文引用的所有者本人的提示词组件 */
  components: PromptComponentRef[]
  /** 占位提示：正文里未声明的 {{ x }}、声明了却未引用的输入项（不阻止保存） */
  input_warnings: string[]
}
export interface SkillCreate {
  scope?: SkillScope
  slug: string
  name: string
  description?: string
  category?: string
  triggers?: string[]
  body?: string
  inputs?: SkillInputDef[]
  references?: SkillReferenceInput[]
}
export type SkillUpdate = Partial<Pick<SkillCreate, 'slug' | 'name' | 'description' | 'category' | 'triggers' | 'body' | 'inputs'>>

// ---------------- MCP 插件（backend/app/schemas/mcp.py） ----------------

export type McpTransport = 'streamable_http' | 'sse' | 'stdio'

export interface McpCatalogEntry {
  available: boolean
  id: string
  name: string
  description: string
  version: string
}
export interface McpTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
  read_only_hint: boolean | null
  schema_hash: string
  enabled: boolean
  auto_confirm: boolean
}
export interface McpPlugin {
  id: number
  slug: string
  name: string
  transport: McpTransport
  catalog_id: string | null
  catalog_version: string | null
  url: string
  enabled: boolean
  /** 只回显请求头名称；取值加密存储，任何接口都不返回 */
  header_names: string[]
  has_headers: boolean
  tools: McpTool[]
  tools_refreshed_at: string | null
  last_tested_at: string | null
  last_error: string
  created_at: string
  updated_at: string
}
export interface McpPluginCreate {
  name: string
  slug?: string | null
  transport: Exclude<McpTransport, 'stdio'>
  url: string
  headers?: Record<string, string> | null
  enabled?: boolean
}
/** headers：不提交 = 保持原值；提交（含 {}）= 整体替换 */
export type McpPluginUpdate = Partial<McpPluginCreate>
export interface McpImportItem { name: string; status: 'created' | 'error'; detail: string; plugin: McpPlugin | null }
export interface McpImportResult { items: McpImportItem[] }
export interface McpToolPrefUpdate { enabled?: boolean; auto_confirm?: boolean }
/** PATCH /mcp-plugins/{id}/tools 的请求体：工具名在 body 里 */
export interface McpToolPrefRequest extends McpToolPrefUpdate { tool: string }
export interface McpCallResult { text: string; is_error: boolean; truncated: boolean }

// ---------------- 实例内创作工坊（backend/app/schemas/workshop.py） ----------------

export type WorkshopKind = 'style' | 'prompt' | 'skill' | 'prompt_component' | 'novel_template' | 'drama_workflow'
export type WorkshopPrepareKind = 'skill' | 'prompt_component' | 'novel_template' | 'drama_workflow'
export type WorkshopCategory = 'general' | 'xuanhuan' | 'wuxia' | 'romance' | 'scifi' | 'suspense' | 'history' | 'urban' | 'other'
export type WorkshopSubmissionStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'

export interface WorkshopMetadata {
  category: WorkshopCategory
  tags: string[]
}

export interface WorkshopContentSummary {
  filled_fields?: number | null
  has_sample?: boolean | null
  prompt_key?: string | null
  slug?: string | null
  skill_category?: string | null
  triggers?: string[] | null
  input_count?: number | null
  reference_count?: number | null
  char_count?: number | null
  include_config?: boolean | null
  counts?: {
    characters: number
    world_settings: number
    organizations: number
    careers: number
    outlines: number
    images?: number
  } | null
  node_count?: number | null
  edge_count?: number | null
  group_count?: number | null
  node_type_counts?: Record<string, number> | null
}

export interface WorkshopSubmit extends WorkshopMetadata {
  kind: WorkshopKind
  item_id?: number | null
  prompt_key?: string | null
  name: string
  description: string
  content: Record<string, unknown>
  is_anonymous: boolean
}

export interface WorkshopItem extends WorkshopMetadata {
  id: number
  kind: WorkshopKind
  prompt_key: string | null
  name: string
  description: string
  content: Record<string, unknown>
  summary?: WorkshopContentSummary
  author_name: string | null
  author_username: string | null
  is_mine: boolean
  is_anonymous: boolean
  is_official: boolean
  status: 'active' | 'hidden'
  hidden_by: 'author' | 'admin' | null
  like_count: number
  download_count: number
  liked: boolean
  imported: boolean
  published_at: string
  created_at: string
  updated_at: string
}

export interface WorkshopSubmission extends WorkshopMetadata {
  id: number
  item_id: number | null
  kind: WorkshopKind
  prompt_key: string | null
  name: string
  description: string
  content: Record<string, unknown>
  is_anonymous: boolean
  author_name: string | null
  author_username: string | null
  status: WorkshopSubmissionStatus
  review_note: string
  reviewed_at: string | null
  created_at: string
  updated_at: string
}

export interface WorkshopItemList { items: WorkshopItem[]; total: number }
export interface WorkshopSubmissionList { items: WorkshopSubmission[]; total: number }

export interface WorkshopPrepareRequest {
  kind: WorkshopPrepareKind
  source_id: number
}

export interface WorkshopPrepareResult {
  kind: WorkshopPrepareKind
  name: string
  description: string
  content: Record<string, unknown>
  notices: string[]
  byte_size: number
}

export interface WorkshopImportRequest {
  on_conflict?: 'fail' | 'rename'
  target_name?: string | null
  target_slug?: string | null
}

export interface WorkshopImportResult {
  style_id: number | null
  prompt_key: string | null
  skill_id: number | null
  component_id: number | null
  novel_template_id: number | null
  workflow_id: number | null
  imported_name: string | null
  imported_slug: string | null
  download_count: number
  imported: boolean
}

export interface WorkshopImportConflict {
  code: 'workshop_import_conflict'
  detail: string
  kind: WorkshopPrepareKind
  conflict_name: boolean
  conflict_slug: boolean
  suggested_name: string
  suggested_slug: string | null
}

/** 工坊载入个人画布工作流的轻量摘要，避免从工坊模块静态引入画布运行时代码。 */
export interface WorkshopDramaWorkflowBrief {
  id: number
  name: string
  description: string
  node_count: number
  edge_count: number
  group_count: number
  updated_at: string
}

// 管理员全站首页：日日期由后端按北京时间计算，null 表示未观测而不是真实的零。
export type AdminDashboardDays = 7 | 30 | 90
export interface AdminDashboardTotals {
  users: number
  projects: number
  chapters: number
  total_words: number
  pending_submissions: number
}
export interface AdminDashboardMeta {
  as_of: string
  tracking_since: string
  timezone: 'Asia/Shanghai'
}
export interface AdminDashboardOverview extends AdminDashboardMeta, AdminDashboardTotals {}
export interface AdminDashboardTasks extends AdminDashboardMeta {
  baseline_tasks: number
  new_tasks: number
  queued: number
  running: number
  paused: number
  succeeded: number
  failed: number
  cancelled: number
  interrupted: number
  failed_24h: number
  interrupted_24h: number
  removed_unfinished: number
}
export interface AdminDashboardTaskDay {
  created: number
  succeeded: number
  failed: number
  cancelled: number
  interrupted: number
}
export interface AdminDashboardHistoryPoint {
  day: string
  captured_at: string | null
  totals: AdminDashboardTotals | null
  tasks: AdminDashboardTaskDay | null
  partial: boolean
}
export interface AdminDashboardComparison {
  from_day: string
  to_day: string
  users: number | null
  projects: number | null
  chapters: number | null
  total_words: number | null
}
export interface AdminDashboardHistory extends AdminDashboardMeta {
  days: AdminDashboardDays
  start_date: string
  end_date: string
  points: AdminDashboardHistoryPoint[]
  comparison: AdminDashboardComparison
}

// 管理员现存任务安全投影；不能用个人 Task 替代，详情与取消按不可复用 UUID 定位。
export type AdminTaskSort = 'created_desc' | 'queue_longest' | 'running_longest'
export type AdminTaskError = 'execution_failed' | 'cancelled' | 'interrupted' | 'cleanup_pending'
export type AdminTaskStatus = TaskStatus | 'unknown'
export interface AdminTaskBrief {
  id: number
  task_key: string | null
  kind: TaskKind | 'unknown'
  title: string
  status: AdminTaskStatus
  progress: number
  owner_user_id: number
  owner_username: string
  project_id: number | null
  project_title: string | null
  project_lifecycle: 'active' | 'deleting' | 'recycled' | 'none'
  chapter_id: number | null
  stage: string
  error_code: AdminTaskError | null
  error_message: string | null
  created_at: string
  queued_at: string | null
  started_at: string | null
  finished_at: string | null
  queued_seconds: number | null
  running_seconds: number | null
  cancellation_pending: boolean
  cancel_requested_at: string | null
  can_cancel: boolean
}
export interface AdminTaskDetail extends AdminTaskBrief { as_of: string }
export type AdminTaskCounts = Record<AdminTaskStatus, number>
export interface AdminTaskList {
  items: AdminTaskBrief[]
  total: number
  counts: AdminTaskCounts
  as_of: string
}
export interface AdminTaskListQuery {
  q?: string
  owner_user_id?: number
  project_id?: number
  task_id?: number
  kind?: TaskKind
  status?: TaskStatus[]
  from_at?: string
  to_at?: string
  sort?: AdminTaskSort
  page?: number
  page_size?: number
}
export interface AdminTaskCancelRequest { confirm: true; reason: string }
export interface AdminTaskCancelOut { operation_id: string; audit_log_id: number | null }

// 账号管理权限与角色；权限代码由服务端目录校验。
export interface RoleBrief { id: number; name: string; system_key: string | null; is_builtin: boolean }
export interface PermissionDefinition { code: PermissionCode; label: string; group: string; dangerous: boolean; requires: PermissionCode[] }
export interface Role extends RoleBrief { description: string; permissions: PermissionCode[]; revision: number; member_count: number; created_at: string; updated_at: string; authorization_revision: number }
export interface RoleList extends Page<Role> { authorization_revision: number }
export interface RoleCreate { name: string; description?: string; permissions?: PermissionCode[]; source_role_id?: number; source_revision?: number }
export interface RoleUpdate { authorization_revision: number; revision: number; name?: string; description?: string; permissions?: PermissionCode[] }
export type QuotaConfig = { mode: 'inherit' } | { mode: 'unlimited' } | { mode: 'limited'; value: number }
export interface QuotaItem { config: QuotaConfig; effective_limit: number | null; source: 'user' | 'system' | 'default'; used: number }
export interface UserQuota { user_id: number; username: string; is_management_account: boolean; revision: number; authorization_revision: number; global_task_limit: number; project_count: QuotaItem; task_concurrency: QuotaItem }
export interface UserQuotaUpdate { authorization_revision: number; revision: number; changes: { project_count?: QuotaConfig; task_concurrency?: QuotaConfig } }
export type PermissionCode =
  | 'dashboard.read'
  | 'ai_usage.read'
  | 'users.read' | 'users.create' | 'users.status' | 'users.reset_password' | 'users.delete'
  | 'quotas.read' | 'quotas.update'
  | 'projects.read' | 'projects.edit' | 'projects.recycle'
  | 'recycle_bin.read' | 'recycle_bin.restore' | 'recycle_bin.purge'
  | 'tasks.read' | 'tasks.cancel' | 'audit.read' | 'audit.cleanup'
  | 'publication_terms.read' | 'publication_terms.update'
  | 'plugins.read' | 'plugins.update'
  | 'media_storage.read' | 'media_storage.configure'
  | 'settings.read' | 'settings.update'
  | 'backups.read' | 'backups.configure' | 'backups.run' | 'backups.download'
  | 'workshop.read' | 'workshop.approve' | 'workshop.reject' | 'workshop.publish' | 'workshop.update' | 'workshop.hide' | 'workshop.unhide' | 'workshop.delete'
  | 'global_skills.create' | 'global_skills.update' | 'global_skills.references' | 'global_skills.delete' | 'global_skills.restore_builtin'


// 实例级整库备份；不与个人作品 JSON BackupOptions 混用。
export type BackupDestination = 'local' | 's3'
export type BackupSource = 'manual' | 'scheduled'
export type BackupRunStatus = 'queued' | 'running' | 'succeeded' | 'partial' | 'failed' | 'interrupted'
export type BackupArtifactStatus = 'pending' | 'ready' | 'failed' | 'unknown' | 'deleting' | 'deleted' | 'missing'
export type BackupNotificationStatus = 'not_configured' | 'pending' | 'sending' | 'sent' | 'failed' | 'unknown'
export type BackupCleanupStatus = 'not_required' | 'pending' | 'succeeded' | 'failed' | 'unknown'
export interface BackupConfiguration {
  schedule_enabled: boolean
  schedule_time: string
  local_enabled: boolean
  s3_enabled: boolean
  local_keep: number
  s3_keep: number
  encryption_enabled: boolean
  s3_endpoint: string
  s3_region: string
  s3_bucket: string
  s3_prefix: string
  smtp_host: string
  smtp_port: number
  smtp_security: 'ssl' | 'starttls'
  smtp_from_address: string
  smtp_recipients: string[]
}
export type BackupSettingKey = keyof BackupConfiguration | BackupSecretKey
export interface BackupAuditChange { fields: BackupSettingKey[]; settings_revision: number; execution_key: string | null; destination: BackupDestination | null; encrypted: boolean | null }
export type BackupSecretKey = 'backup_password' | 's3_access_key' | 's3_secret_key' | 'smtp_username' | 'smtp_password'
/** 秘密省略保持、非空替换、null显式清除；普通配置不接受null。 */
export type BackupSettingsChanges = Partial<BackupConfiguration> & Partial<Record<BackupSecretKey, string | null>>
export interface BackupSettingsOut extends BackupConfiguration {
  revision: number
  updated_at: string | null
  timezone: 'Asia/Shanghai'
  backup_password_configured: boolean
  s3_access_key_configured: boolean
  s3_secret_key_configured: boolean
  smtp_username_configured: boolean
  smtp_password_configured: boolean
}
export interface BackupSettingsUpdate { revision: number; changes: BackupSettingsChanges }
export interface BackupManualRequest { request_id: string; settings_revision: number }
export interface BackupArtifactOut {
  id: number
  destination: BackupDestination
  status: BackupArtifactStatus
  filename: string | null
  size_bytes: number | null
  checksum_sha256: string | null
  error_code: string | null
  error_message: string | null
  downloadable: boolean
  deleted_at: string | null
}
export interface BackupRunOut {
  id: number
  execution_key: string
  source: BackupSource
  actor_user_id: number | null
  actor_username: string | null
  settings_revision: number
  database_engine: 'postgresql' | 'sqlite'
  schema_revision: string | null
  encrypted: boolean
  file_format: string
  status: BackupRunStatus
  created_at: string
  started_at: string | null
  finished_at: string | null
  error_code: string | null
  error_message: string | null
  notification_status: BackupNotificationStatus
  notification_error: string | null
  cleanup_status: BackupCleanupStatus
  cleanup_error: string | null
  artifacts: BackupArtifactOut[]
}
export interface BackupRunList { items: BackupRunOut[]; total: number }
export interface BackupRunFilters { status?: BackupRunStatus; source?: BackupSource; page?: number; page_size?: number }
export interface BackupOverview {
  revision: number
  schedule_enabled: boolean
  schedule_time: string
  timezone: 'Asia/Shanghai'
  local_enabled: boolean
  s3_enabled: boolean
  local_keep: number
  s3_keep: number
  encryption_enabled: boolean
  ready: boolean
  readiness_errors: string[]
  notification_ready: boolean
  next_scheduled_at: string | null
  active_run: BackupRunOut | null
  last_success: BackupRunOut | null
  last_failure: BackupRunOut | null
  last_available: BackupRunOut | null
}

// 类型化设定字段：镜像 app/schemas/setting_fields.py，引用仅使用公开条目身份。
export type SettingFieldType = 'text' | 'line' | 'dropdown' | 'reference'
export type SettingEntryKind = 'character' | 'world' | 'organization' | 'career'
export type SettingEntryType = 'character' | `world.${WorldCategory}` | 'organization' | 'career'
export interface SettingEntryRef { kind: SettingEntryKind; id: number }
export interface SettingEntry { reference: SettingEntryRef; type: SettingEntryType; name: string; category: string | null }
export interface SettingEntryPage { items: SettingEntry[]; total: number }
export interface SettingFieldsRevision { fields_revision: number }
export interface SettingFieldOption { id: number; definition_id: number; label: string; sort: number; archived: boolean }
export interface SettingFieldDefinition {
  id: number
  project_id: number
  label: string
  field_type: SettingFieldType
  applicable_types: SettingEntryType[]
  reference_types: SettingEntryType[]
  sort: number
  archived: boolean
  ai_hidden: boolean
  options: SettingFieldOption[]
}
export interface SettingFieldDefinitionList extends SettingFieldsRevision { items: SettingFieldDefinition[]; total: number }
export interface SettingFieldDefinitionMutation extends SettingFieldsRevision { item: SettingFieldDefinition }
export interface SettingFieldOptionMutation extends SettingFieldsRevision { item: SettingFieldOption }
export interface SettingFieldDefinitionCreate {
  expected_fields_revision: number
  label: string
  field_type: SettingFieldType
  applicable_types: SettingEntryType[]
  reference_types?: SettingEntryType[]
  sort?: number
  archived?: boolean
  ai_hidden?: boolean
}
export interface SettingFieldDefinitionUpdate {
  expected_fields_revision: number
  label?: string | null
  field_type?: SettingFieldType | null
  applicable_types?: SettingEntryType[] | null
  reference_types?: SettingEntryType[] | null
  sort?: number | null
  archived?: boolean | null
  ai_hidden?: boolean
}
export interface SettingFieldOptionCreate { expected_fields_revision: number; label: string; sort?: number; archived?: boolean }
export interface SettingFieldOptionUpdate { expected_fields_revision: number; label?: string | null; sort?: number | null; archived?: boolean | null }
/** 空字符串清空文本；null 清空下拉与引用，省略 value 的 PATCH 另有不变语义。 */
export type SettingFieldValue =
  | { field_type: 'text'; value: string }
  | { field_type: 'line'; value: string }
  | { field_type: 'dropdown'; value: { option_id: number } | null }
  | { field_type: 'reference'; value: SettingEntryRef | null }
export type SettingFieldSlot = {
  field_id: number | null
  definition_id: number | null
  label: string
  source: 'shared' | 'legacy'
  reference_types: SettingEntryType[]
  options: SettingFieldOption[]
  archived: boolean
  ai_hidden: boolean
  sort: number
  reference: SettingEntry | null
  base_reference: SettingEntry | null
} & (
  | { field_type: 'text'; base_value: string; value: string }
  | { field_type: 'line'; base_value: string; value: string }
  | { field_type: 'dropdown'; base_value: { option_id: number } | null; value: { option_id: number } | null }
  | { field_type: 'reference'; base_value: SettingEntryRef | null; value: SettingEntryRef | null }
)
export interface SettingEntryFields extends SettingFieldsRevision {
  entry: SettingEntry
  timeline_id: number | null
  timeline_revision: number
  ai_visibility_revision: number
  position: { chapter_id: number | null; chapter_no: number; scene_id?: number | null; scene_order?: number | null; boundary: ProgressionBoundary } | null
  fields: SettingFieldSlot[]
  legacy_fields: SettingFieldSlot[]
}
export type SettingFieldValueWrite = SettingFieldValue & { expected_fields_revision: number; expected_timeline_revision: number }
export type SettingFieldProgressionCreate = SettingFieldValueWrite & ProgressionPositionInput & {
  operation: ProgressionOperation
  sort_order?: number
  note?: string
}
export interface SettingLegacyBinding { expected_fields_revision: number; expected_timeline_revision: number; definition_id: number }
export interface SettingFieldProgressionMutation extends ProgressionMutation<SettingProgression> { fields_revision: number }

// 自动分类：镜像 app/schemas/setting_categories.py；标签为当前整理信息，不加入旧条目DTO。
export type SettingCategoryMatchMode = 'all' | 'any'
export type SettingCategoryRuleInput =
  | { kind: 'tag'; tag: string; sort?: number }
  | { kind: 'dropdown'; definition_id: number; option_id: number; sort?: number }
/** 规范化响应始终含sort；保存payload不携带规则行ID。 */
export type SettingCategoryRuleSpec = SettingCategoryRuleInput & { sort: number }
export type SettingCategoryRule = SettingCategoryRuleSpec & { id: number; category_id: number }
export interface SettingCategorySpec {
  name: string
  applicable_types: SettingEntryType[]
  match_mode: SettingCategoryMatchMode
  sort: number
  rules: SettingCategoryRuleSpec[]
}
/** 创建及草稿预览允许省略sort，默认值由后端应用。 */
export interface SettingCategoryInput extends Omit<SettingCategorySpec, 'sort' | 'rules'> {
  sort?: number
  rules: SettingCategoryRuleInput[]
}
export interface SettingCategory extends Omit<SettingCategorySpec, 'rules'> {
  id: number
  project_id: number
  rules: SettingCategoryRule[]
}
export interface SettingCategoriesRevision { categories_revision: number }
/** 两个版本与同一响应内容来自同一读取快照，不从其他请求补齐。 */
export interface SettingCategoryVersions extends SettingCategoriesRevision { fields_revision: number }
export interface SettingCategoryWriteVersions { expected_categories_revision: number; expected_fields_revision: number }
export interface SettingCategoryCreate extends SettingCategoryInput, SettingCategoryWriteVersions {}
/** 省略保持原值；分类修改不接受显式null。 */
export interface SettingCategoryUpdate extends Partial<SettingCategoryInput>, SettingCategoryWriteVersions {}
export interface SettingCategoryMutation extends SettingCategoryVersions { item: SettingCategory }
export interface SettingCategoryListQuery {
  types?: SettingEntryType[] | null
  q?: string | null
  page?: number
  page_size?: number
}
export interface SettingCategoryPage extends SettingCategoryVersions { items: SettingCategory[]; total: number; page: number; page_size: number }
export interface SettingCategoryEntryQuery extends SettingCategoryListQuery {
  scene_id?: number | null
  chapter_id?: number | null
  chapter_no?: number | null
  boundary?: ProgressionBoundary
}
export interface SettingCategoryMatchReason {
  rule_index: number
  rule_id: number | null
  kind: SettingCategoryRuleInput['kind']
  description: string
  tag: string | null
  definition_id: number | null
  definition_label: string | null
  option_id: number | null
  option_label: string | null
}
export interface SettingCategoryEntry extends SettingEntry { setting_tags: string[]; reasons: SettingCategoryMatchReason[] }
export interface SettingCategoryEntryPage extends SettingCategoryVersions {
  category: SettingCategory | SettingCategorySpec
  position: SettingEntryFields['position']
  items: SettingCategoryEntry[]
  total: number
  page: number
  page_size: number
}
export interface SettingCategoryPreview {
  draft: SettingCategoryInput
  filters?: SettingCategoryEntryQuery
  editing_category_id?: number | null
}
export interface SettingTagsValue { setting_tags: string[] }
export interface SettingTagsUpdate extends SettingTagsValue { expected_categories_revision: number }
export interface SettingTagsOut extends SettingTagsValue, SettingCategoriesRevision { entry: SettingEntry }
export interface SettingTagSuggestions extends SettingCategoriesRevision { items: string[]; has_more: boolean }
export interface SettingTagSuggestionsQuery { q?: string | null; limit?: number }

/** 剧情变化的位置：已有章节使用稳定 ID，计划章节使用章节号。 */
/** planned 始终按章号锚定，不自动绑定同号已有章节。 */
export type ProgressionAnchorKind = 'chapter' | 'planned' | 'scene'
export type ProgressionBoundary = 'start' | 'end'
export interface ProgressionPositionInput {
  anchor_kind: ProgressionAnchorKind
  chapter_id: number | null
  chapter_no: number | null
  scene_id?: number | null
  boundary: ProgressionBoundary
}

export type ProgressionSubject =
  | { subject_kind: 'character'; character_id: number }
  | { subject_kind: 'world'; world_setting_id: number }
  | { subject_kind: 'relationship'; character_id: number; related_character_id: number }
  | { subject_kind: 'career'; character_id: number; career_id: number }
  | { subject_kind: 'membership'; character_id: number; organization_id: number }
  | { subject_kind: 'organization'; organization_id: number }
  | { subject_kind: 'career_entry'; career_id: number }
export interface ProgressionSubjectFilter {
  subject_kind?: ProgressionSubject['subject_kind']
  character_id?: number
  related_character_id?: number
  world_setting_id?: number
  career_id?: number
  organization_id?: number
}
export type ProgressionBaselineStatus = 'confirmed' | 'legacy_unverified'
export type ProgressionOperation = 'append' | 'replace'
export type ProgressionSource = 'manual' | 'analysis' | 'legacy_import'
export type ProgressionProtection = 'automatic' | 'confirmed' | 'manual'
export type ProgressionJsonValue = string | number | boolean | null | ProgressionJsonValue[] | { [key: string]: ProgressionJsonValue }

export interface SettingTimeline {
  id: number
  project_id: number
  subject_kind: ProgressionSubject['subject_kind']
  character_id: number | null
  related_character_id: number | null
  world_setting_id: number | null
  career_id: number | null
  organization_id: number | null
  baseline_status: ProgressionBaselineStatus
  legacy_compat_allowed: boolean
  revision: number
}

export interface SettingBaseline {
  timeline_id: number
  baseline: Record<string, ProgressionJsonValue>
  baseline_status: ProgressionBaselineStatus
  legacy_compat_allowed: boolean
  timeline_revision: number
}

export interface SettingProgression extends ProgressionPositionInput {
  id: number
  timeline_id: number
  field_key: string | null
  custom_field_id: number | null
  operation: ProgressionOperation
  value: ProgressionJsonValue
  field_type?: SettingFieldType | null
  definition_id?: number | null
  field_label?: string | null
  reference?: SettingEntryRef | null
  reference_name?: string | null
  reference_type?: SettingEntryType | null
  anchor_label: string
  resolved_chapter_no: number | null
  orphaned: boolean
  sort_order: number
  source: ProgressionSource
  protection: ProgressionProtection
  source_change_id: number | null
  source_content_hash: string | null
  revision: number
  active: boolean
  superseded_by_id: number | null
  reverted_at: string | null
  note: string
  created_at: string
  updated_at: string
}

export interface SettingProgressionInput extends ProgressionPositionInput {
  expected_revision: number
  expected_fields_revision?: number | null
  field_key: string | null
  custom_field_id: number | null
  operation: ProgressionOperation
  value: ProgressionJsonValue
  sort_order: number
  note: string
}

export interface SettingProgressionUpdate extends Partial<Omit<SettingProgressionInput, 'expected_revision'>> {
  expected_revision: number
}

export interface SettingTextField {
  id: number
  timeline_id: number
  label: string
  base_value: string
  sort: number
}

export interface SettingTextFieldInput {
  expected_revision: number
  label: string
  base_value: string
  sort: number
}

export interface SettingTextFieldUpdate extends Partial<Omit<SettingTextFieldInput, 'expected_revision'>> {
  expected_revision: number
}

export interface SettingEffective {
  timeline_id: number
  position: { chapter_id: number | null; chapter_no: number; scene_id?: number | null; scene_order?: number | null; boundary: ProgressionBoundary }
  fields: Record<string, ProgressionJsonValue>
  custom_fields: Record<string, string>
  field_values?: Record<string, SettingFieldValue>
  fields_revision?: number | null
  field_labels?: Record<string, string>
  reference_names?: Record<string, string>
  reference_types?: Record<string, SettingEntryType>
  applied_event_ids: number[]
  orphaned_event_ids: number[]
  baseline_status: ProgressionBaselineStatus
  timeline_revision: number
}

/** 本章生成时使用的设定块预览，不包含完整提示词或其他上下文。 */
export interface ChapterSettingContext {
  position: { chapter_id: number; chapter_no: number; boundary: 'start' }
  text: string
  legacy_unverified_count: number
  warnings: string[]
}

export interface ProgressionList<T> { items: T[]; total: number; timeline_revision: number; fields_revision?: number | null }
export interface ProgressionMutation<T> { item: T; timeline_revision: number; fields_revision?: number | null }
export interface ProgressionRevision { timeline_revision: number; fields_revision?: number | null }
export interface SettingBaselineUpdate {
  expected_revision: number
  changes?: Record<string, ProgressionJsonValue>
  confirm?: boolean
}

// 章级规划：镜像 app/schemas/planning.py，关系引用使用稳定 timeline_id。
export type PlanningTone = 'default' | 'red' | 'orange' | 'gold' | 'green' | 'cyan' | 'blue' | 'purple'
export type PlanningSourceKind = 'chapter' | 'plan' | 'scene' | 'detached'
export type PlanningReferenceKind = 'character' | 'world' | 'organization' | 'career' | 'relationship'
export interface PlanningSource { kind: PlanningSourceKind; id: number }
export type PlanningReference =
  | { kind: Exclude<PlanningReferenceKind, 'relationship'>; id: number }
  | { kind: 'relationship'; timeline_id: number }
export interface PlanningEntry {
  reference: PlanningReference
  name: string
  category: string | null
  tracking_supported: boolean
  relationship_id: number | null
  character_ids: number[]
  is_present: boolean | null
}
export interface PlanningPickerEntry extends PlanningEntry {
  series_shared: boolean
}
export interface PlanningRevision { revision: number }
export interface PlanningPage<T> extends PlanningRevision { items: T[]; total: number; page: number; page_size: number }
export interface PlanningTag { id: number; name: string; tone: PlanningTone; usage_count: number }
export interface PlanningTagCreate { expected_revision: number; name: string; tone?: PlanningTone }
export interface PlanningTagUpdate { expected_revision: number; name?: string; tone?: PlanningTone }
export interface PlanningTagMutation extends PlanningRevision { item: PlanningTag }
export interface Subplot { id: number; name: string; description: string; tone: PlanningTone; sort: number; node_count: number; crossing_count: number }
export interface SubplotCreate { expected_revision: number; name: string; description?: string; tone?: PlanningTone; sort?: number }
export interface SubplotUpdate { expected_revision: number; name?: string; description?: string; tone?: PlanningTone; sort?: number }
export interface SubplotMutation extends PlanningRevision { item: Subplot }
export interface SubplotNode { id: number; subplot_id: number; unit_id: number; content: string }
export interface SubplotNodePut { expected_revision: number; content: string }
export interface SubplotNodeMutation extends PlanningRevision { item: SubplotNode }
export interface SubplotCrossing {
  id: number
  unit_id: number
  source: PlanningSource
  title: string
  description: string
  sort: number
  subplot_ids: number[]
}
export interface SubplotCrossingCreate {
  expected_revision: number
  source: PlanningSource
  title: string
  description: string
  subplot_ids: number[]
  sort?: number
}
export interface SubplotCrossingUpdate {
  expected_revision: number
  source?: PlanningSource
  title?: string
  description?: string
  subplot_ids?: number[]
  sort?: number
}
export interface SubplotCrossingMutation extends PlanningRevision { item: SubplotCrossing }
export interface PlanningRow {
  key: string
  unit_id: number | null
  source: PlanningSource
  chapter_id: number | null
  plan_id: number | null
  title: string
  chapter_no: number | null
  outline_id: number | null
  volume_no: number | null
  volume_title: string
  seq: number | null
  has_content: boolean
  pov_character_id: number | null
  pov_character_name: string | null
  tags: PlanningTag[]
  references: PlanningReference[]
  scene_id: number | null
  scene_sort: number | null
  scene_planning: ScenePlanning | null
  content_revision: number | null
  source_level: 'chapter' | 'scene'
  source_chapter_id: number | null
}
export type MatrixColumnRef = { kind: 'setting'; reference: PlanningReference } | { kind: 'subplot'; subplot_id: number }
export interface MatrixColumn { key: string; selection: MatrixColumnRef; name: string; tone: PlanningTone; tracking_supported: boolean }
export interface MatrixSettingCell {
  kind: 'setting'
  row_key: string
  column_key: string
  manual: boolean
  pov: boolean
  tracking_supported: boolean
  has_content: boolean
  mention_count: number
  ambiguous_count: number
}
export interface MatrixSubplotCell {
  kind: 'subplot'
  row_key: string
  column_key: string
  node: SubplotNode | null
  crossings: SubplotCrossing[]
  has_progress: boolean
}
export type MatrixCell = MatrixSettingCell | MatrixSubplotCell
export interface PlanningMatrix extends PlanningRevision {
  rows: PlanningRow[]
  columns: MatrixColumn[]
  cells: MatrixCell[]
  total: number
  column_total: number
  page: number
  page_size: number
  column_page: number
  warnings: string[]
}
export type PlanningCollectionOp = 'add' | 'remove' | 'replace' | 'clear' | 'inherit'
export interface PlanningCollectionOperation { op: PlanningCollectionOp; ids?: number[] }
export type PlanningReferenceOperation =
  | (PlanningCollectionOperation & { kind: Exclude<PlanningReferenceKind, 'relationship'> })
  | { kind: 'relationship'; op: PlanningCollectionOp; timeline_ids?: number[] }
export type PlanningPovOperation = { op: 'set'; character_id: number } | { op: 'clear' | 'inherit' }
export interface PlanningBatch {
  expected_revision: number
  targets: PlanningSource[]
  pov?: PlanningPovOperation
  tags?: PlanningCollectionOperation
  references?: PlanningReferenceOperation[]
  expected_content_revisions?: ChapterContentRevision[]
}
export interface PlanningMutation extends PlanningRevision { rows: PlanningRow[]; content_revisions: ChapterContentRevision[] }
export interface PlanningBinding { expected_revision: number; target: PlanningSource; expected_content_revisions?: ChapterContentRevision[] }
export interface PlanningNodeResolution { subplot_id: number; keep_node_id: number; content: string }
export interface PlanningMerge {
  expected_revision: number
  survivor_unit_id: number
  other_unit_id: number
  pov_character_id: number | null
  node_resolutions?: PlanningNodeResolution[]
}
export interface WeaveGap { after_key: string; before_key: string | null; after_label: string; before_label: string | null; gap_units: number; is_tail: boolean; exceeds_threshold: boolean }
export interface WeaveTrack { subplot: Subplot; progress_keys: string[]; nodes: SubplotNode[]; crossing_ids: number[]; gaps: WeaveGap[]; unplanned: boolean }
export interface PlanningWeave extends PlanningRevision {
  axis: 'chapter' | 'plan' | 'scene'
  rows: PlanningRow[]
  tracks: WeaveTrack[]
  crossings: SubplotCrossing[]
  same_position: Record<string, number[]>
  total: number
  page: number
  page_size: number
  subplot_total: number
  subplot_page: number
  gap_threshold: number
}
export interface PlanningContextPreview extends PlanningRevision {
  scene_id: number | null
  content_revision: number | null
  unit_id: number | null
  source: PlanningSource
  chapter_id: number | null
  plan_id: number | null
  text: string
  warnings: string[]
  node_ids: number[]
  crossing_ids: number[]
  subplot_ids: number[]
  references: PlanningReference[]
  truncated: boolean
}
export interface PlanningDetached extends PlanningPage<PlanningRow> { updated_at: string | null }

export type MediaStorageKind = 'local' | 's3'
export interface MediaLocationConfig {
  endpoint?: string
  bucket?: string
  region?: string
  prefix?: string
  path_style?: boolean
}
export interface MediaLocationInput extends MediaLocationConfig {
  kind: MediaStorageKind
  access_key?: string
  secret_key?: string
}
export type MediaConnectionTest = MediaLocationInput | { location_id: number }
export interface MediaStorageLocation {
  id: number
  kind: MediaStorageKind
  state: 'active' | 'readonly' | 'retired'
  configuration: MediaLocationConfig
  has_access_key: boolean
  has_secret_key: boolean
  file_count: number
  size_bytes: number
}
export interface MediaStorageOverview {
  revision: number
  default_quota_bytes: number
  total_bytes: number
  locations: MediaStorageLocation[]
  volume_mismatch: boolean
  volume_reports: { worker_key: string; volume_id: string; seen_at: string }[]
}
export interface MediaStoragePatch {
  revision: number
  default_quota_bytes?: number
  location?: MediaLocationInput
}

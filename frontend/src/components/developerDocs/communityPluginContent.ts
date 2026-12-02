import type { CommunityHostReadAction, CommunityHostWriteAction } from '../../api/types'
import type { ManifestFieldDoc } from './pluginContent'

// BEGIN COMMUNITY_MANIFEST_FIELDS
export const COMMUNITY_MANIFEST_FIELDS: Record<string, ManifestFieldDoc> = {
  schema_version: { type: '1', required: '必填', description: '当前清单版本固定为数字 1，拒绝未知字段与重复 JSON 键。' },
  id: { type: 'string', required: '必填', description: '匹配 ^[a-z][a-z0-9_]{1,31}$，不得与内置或已安装插件冲突。' },
  name: { type: 'string', required: '必填', description: '非空展示名称，最多 50 字符。' },
  description: { type: 'string', required: '可选，默认空串', description: '功能简介，最多 300 字符。' },
  version: { type: 'string', required: '必填', description: '非空版本，最多 32 字符；建议与 Release 和源索引保持一致。' },
  author: { type: 'string', required: '可选，默认空串', description: '作者署名，最多 100 字符。' },
  homepage: { type: 'string | null', required: '可选', description: '最多 500 字符的 HTTPS 主页，不得带凭据。' },
  runtime: { type: '"sandbox_iframe"', required: '必填', description: 'L2 纯前端沙箱，不执行第三方 Python，也不注册主站路由或任务。' },
  remote: { type: 'null', required: '可选，默认 null', description: '预留 L3 扩展口，当前拒绝任何非 null 值。' },
  entry: { type: 'string', required: '可选，默认 index.html', description: '包内安全相对路径，所有声明的入口必须存在。' },
  pages: { type: '{ global: Page[], project: Page[] }', required: '可选，默认空列表', description: '每页包含 path、可选 entry/nav；path 首段等于 id，跨作用域也不能重复，不允许空段、. 或 ..。nav 包含 group/label/icon。' },
  permissions: { type: 'string[]', required: '可选，默认 []', description: '仅声明实际需要的白名单权限，无隐式授权或通配符，不能重复。' },
  csp_connect_src: { type: 'string[]', required: '可选，默认 []', description: '空列表禁止直接联网；非空仅接收公网 HTTPS origin 与可选端口，禁止路径、凭据、通配符和 IP。' },
  settings_schema: { type: 'object | null', required: '可选', description: 'JSON 分组与 integer/boolean/string/select 字段；严格类型和范围校验，public 字段才下发。不能声明可执行 validator。' },
}
// END COMMUNITY_MANIFEST_FIELDS

export const COMMUNITY_MANIFEST_EXAMPLE = `{
  "schema_version": 1,
  "id": "community_sample",
  "name": "社区插件示例",
  "description": "演示读取章节、插件笔记、写确认和宿主 AI。",
  "version": "1.0.0",
  "author": "your-account",
  "homepage": "https://github.com/your-account/ainovel-community-sample",
  "runtime": "sandbox_iframe",
  "remote": null,
  "entry": "index.html",
  "pages": {
    "global": [{
      "path": "community_sample/global", "entry": "index.html",
      "nav": { "group": "社区扩展", "label": "插件示例", "icon": "appstore" }
    }],
    "project": [{
      "path": "community_sample/project", "entry": "index.html",
      "nav": { "group": "社区扩展", "label": "插件示例", "icon": "book" }
    }]
  },
  "permissions": ["project:read", "chapters:read", "chapters:write", "kv:read", "kv:write", "ai:invoke", "settings:read"],
  "csp_connect_src": [],
  "settings_schema": {
    "groups": [{ "key": "general", "label": "通用设置" }],
    "fields": [{
      "key": "target_words", "group": "general", "label": "目标字数",
      "value_type": "integer", "default": 3000,
      "min_value": 500, "max_value": 50000, "public": true
    }]
  }
}`

export const COMMUNITY_REGISTRY_EXAMPLE = `{
  "schema_version": 1,
  "name": "我的 aiNovel 社区插件源",
  "plugins": [{
    "id": "community_sample",
    "name": "社区插件示例",
    "description": "演示读取章节、插件笔记、写确认和宿主 AI。",
    "version": "1.0.0",
    "author": "your-account",
    "repo": "your-account/ainovel-community-sample",
    "ref": "v1.0.0",
    "asset_name": "community-sample-1.0.0.zip",
    "sha256": null,
    "permissions": ["project:read", "chapters:read", "chapters:write", "kv:read", "kv:write", "ai:invoke", "settings:read"],
    "tags": ["示例", "开发"]
  }]
}`

interface RpcMethodDoc { permission: string; params: string; result: string }

// BEGIN COMMUNITY_RPC_METHODS
export const COMMUNITY_RPC_METHODS = {
  'context.get': { permission: '无额外声明', params: '{}', result: '当前初始化上下文，包含最新 theme。' },
  'settings.get': { permission: 'settings:read', params: '{}', result: '{plugin_id, revision, values}；仅公开设置。' },
  'kv.list': { permission: 'kv:read', params: '{scope?}', result: '{items: [{key, value}]}。' },
  'kv.get': { permission: 'kv:read', params: '{scope?, key}', result: '{key, value}；不存在时返回错误。' },
  'kv.set': { permission: 'kv:write', params: '{scope?, key, value}', result: '{key, value}；value 必填，允许 JSON null。' },
  'kv.delete': { permission: 'kv:write', params: '{scope?, key}', result: '成功结果为 undefined。' },
  'host.read': { permission: '按 action 的 :read 权限', params: '{action, params?}', result: '对象或数组，见下表；所有领域操作仅限当前作品。' },
  'host.write': { permission: '按 action 的 :write 权限', params: '{action, params?}', result: '宿主确认后返回已保存对象；拒绝返回 user_rejected。' },
  'ai.complete': { permission: 'ai:invoke', params: '{messages, ai_config_id?, temperature?, max_tokens?}', result: '{text, usage: {input_tokens, output_tokens, cached_input_tokens}}；用量可能为 null。' },
} satisfies Record<string, RpcMethodDoc>
// END COMMUNITY_RPC_METHODS

interface RpcActionDoc { permission: string; params: string; result: string }

// BEGIN COMMUNITY_READ_PERMISSIONS_DOCS
export const COMMUNITY_READ_ACTIONS = {
  'project.get': { permission: 'project:read', params: '{}', result: '作品对象与 chapter_count / total_words。' },
  'chapters.list': { permission: 'chapters:read', params: '{}', result: '章节目录数组，包含 content_revision，不带正文。' },
  'chapters.get': { permission: 'chapters:read', params: '{chapter_id}', result: '单章对象，包含 content 与 content_revision。' },
  'characters.list': { permission: 'characters:read', params: '{}', result: '角色数组。' },
  'world.list': { permission: 'world:read', params: '{}', result: '世界观设定数组。' },
  'outlines.list': { permission: 'outlines:read', params: '{}', result: '大纲数组。' },
  'organizations.list': { permission: 'organizations:read', params: '{}', result: '组织数组。' },
  'relationships.list': { permission: 'relationships:read', params: '{}', result: '有效且在场的人物关系数组。' },
} satisfies Record<CommunityHostReadAction, RpcActionDoc>
// END COMMUNITY_READ_PERMISSIONS_DOCS

// BEGIN COMMUNITY_WRITE_PERMISSIONS_DOCS
export const COMMUNITY_WRITE_ACTIONS = {
  'chapters.create': { permission: 'chapters:write', params: 'ChapterCreate 字段，如 {title, chapter_no, content}', result: '新建章节。' },
  'chapters.update': { permission: 'chapters:write', params: '{chapter_id, content, expected_content_revision}，可带 title/status 等章节字段', result: '更新章节；修改正文前自动保存历史快照。' },
  'characters.create': { permission: 'characters:write', params: 'CharacterCreate 字段，如 {name, profile}', result: '新建角色。' },
  'characters.update': { permission: 'characters:write', params: '{id, ...CharacterUpdate 字段}', result: '更新当前作品角色。' },
  'world.create': { permission: 'world:write', params: 'WorldSettingCreate 字段，如 {category, title, content}', result: '新建世界观设定。' },
  'world.update': { permission: 'world:write', params: '{id, ...WorldSettingUpdate 字段}', result: '更新当前作品世界观设定。' },
} satisfies Record<CommunityHostWriteAction, RpcActionDoc>
// END COMMUNITY_WRITE_PERMISSIONS_DOCS

export const COMMUNITY_SDK_EXAMPLE = `// index.html 中按顺序加载 ./ainovel-sdk.js 与 ./app.js（普通 script）。
void (async () => {
  const context = await aiNovel.ready
  // 全局页 projectId/capabilities 为 null，不能读取或写入作品。
  const settings = await aiNovel.rpc('settings.get')
  await aiNovel.rpc('kv.set', { scope: 'user', key: 'note', value: '我的笔记' })
  const note = await aiNovel.rpc('kv.get', { scope: 'user', key: 'note' })

  if (context.scope === 'project') {
    const project = await aiNovel.rpc('host.read', { action: 'project.get' })
    const chapters = await aiNovel.rpc('host.read', { action: 'chapters.list' })
    if (chapters.length > 0) {
      const chapter = await aiNovel.rpc('host.read', {
        action: 'chapters.get', params: { chapter_id: chapters[0].id },
      })
      // 只在用户点击保存后调用；宿主还会独立弹出确认框。
      // await aiNovel.rpc('host.write', {
      //   action: 'chapters.update', params: {
      //     chapter_id: chapter.id, content: '用户编辑后的正文',
      //     expected_content_revision: chapter.content_revision,
      //   },
      // })
    }
  }
  // AI 仅在用户明确点击生成后代调，不自动提交章节正文。
  // const output = await aiNovel.rpc('ai.complete', {
  //   messages: [{ role: 'user', content: '给我一句写作建议' }], max_tokens: 200,
  // })
  const unsubscribe = aiNovel.onTheme(({ mode, token }) => {
    document.documentElement.style.colorScheme = mode
    document.documentElement.style.setProperty('--plugin-text', token.colorText)
    document.documentElement.style.setProperty('--plugin-bg', token.colorBgContainer)
  })
  // 离开插件页面时，解除回调并关闭端口：unsubscribe(); aiNovel.dispose()
})()`

export const COMMUNITY_WIRE_EXAMPLE = `// 1. 插件向父窗口报告 ready；宿主严格验证 event.source 是当前 iframe。
parent.postMessage({ type: 'ainovel:ready' }, '*')
// 2. 宿主将 channel.port2 作为唯一 transfer port 交给插件。
// 插件验证 event.source === parent，并只接受一次合法初始化。
{ type: 'ainovel:init', context: {
  protocolVersion: 1, pluginId: 'community_sample', version: '1.0.0',
  scope: 'project', projectId: 42, pagePath: 'community_sample/project',
  permissions: ['chapters:read'],
  capabilities: { can_read: true, can_edit_content: false, can_use_ai: false },
  theme: { mode: 'dark', token: { /* 宿主主题 token */ } },
} }
// 3. 后续请求、响应和主题通知全部走 MessagePort。
{ type: 'ainovel:rpc', id: 'request-1', method: 'host.read',
  params: { action: 'chapters.list', params: {} } }
{ type: 'ainovel:rpc_result', id: 'request-1', ok: true, result: [] }
{ type: 'ainovel:rpc_result', id: 'request-2', ok: false,
  error: { code: 'user_rejected', message: '用户拒绝了写入操作' } }
{ type: 'ainovel:theme', theme: { mode: 'light', token: { /* 最新 token */ } } }`

export const COMMUNITY_VERIFY_COMMANDS = `# 在仓库根目录运行；子 shell 不改变当前目录
# 后端专项与真实示例安装链路
(cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile \\
  tests/test_plugin_docs_consistency.py tests/test_community_plugin_sample.py \\
  tests/test_community_plugins_migration.py tests/test_community_plugins_audit.py \\
  tests/test_community_plugins_admin.py tests/test_community_plugins_runtime.py)

# 前端完整回归
(cd frontend && npx tsc --noEmit && npm run lint && npm test && npm run build)`

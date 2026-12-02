import type { FeaturePlugin, PluginPage } from '../../plugins/types'

export interface ManifestFieldDoc {
  type: string
  required: string
  description: string
}

// BEGIN BACKEND_MANIFEST_FIELDS
export const BACKEND_MANIFEST_FIELDS: Record<string, ManifestFieldDoc> = {
  id: {
    type: 'str',
    required: '必填',
    description: '全应用唯一标识，须匹配 ^[a-z][a-z0-9_]{1,31}$；同时决定接口前缀、任务前缀、智能体工具前缀、页面首段和备份表前缀。若插件登记了任务处理器，还不能与核心任务命名空间重名。',
  },
  name: {
    type: 'str',
    required: '必填',
    description: '管理后台「功能插件」页展示的模块名称，去除首尾空白后非空且不超过 50 个字符。',
  },
  description: {
    type: 'str',
    required: '必填',
    description: '模块功能说明，展示在管理后台插件列表，长度不超过 300 个字符。',
  },
  version: {
    type: 'str',
    required: '必填',
    description: '随应用版本发布的插件版本号，去除首尾空白后非空且不超过 32 个字符。',
  },
  routers: {
    type: 'tuple[APIRouter, ...]',
    required: '可选（默认空元组）',
    description: '插件 HTTP 路由元组。每个 router 的前缀与展开后的 APIRoute 路径都必须位于 /plugins/{id} 或其子路径；装配时统一挂载到 /api/v1 并附加 require_plugin 门禁。',
  },
  task_handlers: {
    type: 'tuple[TaskHandler, ...]',
    required: '可选（默认空元组）',
    description: '后台任务处理器元组。声明的每个 kind 须匹配 {id}.<name>（总长不超过 32 字符）且全应用唯一。',
  },
  transfer_rules: {
    type: 'tuple[TableRule, ...]',
    required: '可选（默认空元组）',
    description: '单书 JSON 备份的表规则，按外键依赖顺序排列；表名必须以 {id}_ 开头并与 ORM 模型 __table__.name 一致。',
  },
  not_exported: {
    type: 'dict[str, str]',
    required: '可选（默认空字典）',
    description: '与作品相关但明确排除单书备份的表及原因字典。键名须以 {id}_ 开头，原因不能为空白字符串。',
  },
  transfer_snapshot: {
    type: 'TransferSnapshot | None',
    required: '可选（默认 None）',
    description: '异步钩子 (db, project_id) -> object，用于在单书导出前后复核插件数据版本是否发生变化。',
  },
  transfer_validator: {
    type: 'TransferValidator | None',
    required: '可选（默认 None）',
    description: '同步校验钩子 (tables) -> None，在单书导入预览/执行阶段检查插件跨表引用与结构完整性。',
  },
  transfer_notice: {
    type: 'TransferNotice | None',
    required: '可选（默认 None）',
    description: '异步钩子 (db, project_id) -> str | None，当有权导出作品的用户打开备份弹窗时，按本书实际数据返回排除项说明。',
  },
  upload_limits: {
    type: 'tuple[tuple[str, str, int, str], ...]',
    required: '可选（默认空元组）',
    description: '解析请求体前的上传体积限制，每项为 (method, path_template, max_bytes, detail)；仅支持 POST/PUT/PATCH 及 /plugins/{id}/... 简单路径模板。',
  },
  agent_tools: {
    type: 'tuple[Any, ...]',
    required: '可选（默认空元组）',
    description: '向项目智能体贡献的白名单 Tool 元组。工具 name 必须以 {id}_ 开头且全局唯一，仅当插件启用时暴露。',
  },
  settings_schema: {
    type: 'PluginSettingsSchema | None',
    required: '可选（默认 None）',
    description: '声明设置分组、字段、代码默认值、范围/枚举、public 可见性及可选跨字段校验器；框架自动提供管理读写接口、运行时只读接口与后台独立设置页。',
  },
}
// END BACKEND_MANIFEST_FIELDS

export const FRONTEND_FEATURE_PLUGIN_FIELDS = {
  id: {
    type: 'string',
    required: '必填',
    description: '插件唯一标识，必须与后端 PluginManifest.id 完全一致，匹配 ^[a-z][a-z0-9_]{1,31}$。',
  },
  tasks: {
    type: 'Readonly<Record<string, { label: string; collaboratorStream: boolean }>>',
    required: '可选',
    description: '后台任务中心展示名称与协作者 SSE 订阅权限配置；由 pluginTaskInfo(kind) 读取。',
  },
  project: {
    type: 'readonly PluginPage[]',
    required: '可选',
    description: '挂载在作品布局 /projects/:pid/features/<path> 下的页面与作品内导航入口。',
  },
  global: {
    type: 'readonly PluginPage[]',
    required: '可选',
    description: '挂载在全站布局 /features/<path> 下的页面与全局工作区导航入口。',
  },
  settingsComponent: {
    type: '() => Promise<{ default: ComponentType<PluginSettingsViewProps> }>',
    required: '可选',
    description: '懒加载后台自定义设置组件，优先替代通用 Schema 表单；接收 pluginId、writable、data、state、controller，沿用统一草稿、保存与会话失效规则。',
  },
} satisfies Record<keyof FeaturePlugin, ManifestFieldDoc>

export const FRONTEND_PLUGIN_PAGE_FIELDS = {
  path: {
    type: 'string',
    required: '必填',
    description: '相对于作用域根路径的路由（可带 :param 参数），首段必须等于 plugin.id，禁止空段、.、.. 或同作用域大小写重复。',
  },
  load: {
    type: '() => Promise<{ default: ComponentType }>',
    required: '必填',
    description: '页面组件懒加载函数；通过 React.lazy 包装在 RequirePlugin 内，插件停用时不会拉取页面 chunk。',
  },
  nav: {
    type: '{ group: string; label: string; icon: ReactNode }',
    required: '可选',
    description: '侧栏与移动端共用导航项；group 与现有分组同名时自动合并，否则新建分组。省略时该路由仅作为深层页面挂载。',
  },
} satisfies Record<keyof PluginPage, ManifestFieldDoc>

export interface ExtensionPointRow {
  capability: string
  contract: string
  location: string
  gate: string
}

export const EXTENSION_POINTS: readonly ExtensionPointRow[] = [
  {
    capability: 'HTTP 业务接口',
    contract: 'APIRouter(prefix="/plugins/<id>")',
    location: 'backend/app/plugins/<id>/api/*.py',
    gate: 'app.main 挂载时自动注入 Depends(require_plugin(id))；业务入口仍需自行校验作品/资源权限',
  },
  {
    capability: '解析前上传限流',
    contract: 'upload_limits = ((method, "/plugins/<id>/...", max_bytes, detail), ...)',
    location: 'backend/app/plugins/<id>/manifest.py',
    gate: 'UploadLimitMiddleware 在 multipart 落盘前校验并返回 400',
  },
  {
    capability: '后台任务处理器',
    contract: '实现 TaskHandler 协议（可选 scope_out、non_ai_admission、atomic_finalization 等）',
    location: 'backend/app/plugins/<id>/*_handler.py',
    gate: '受理、重试、继续与调度领取四处校验插件启用；停用时统一标记取消运行/排队/暂停任务',
  },
  {
    capability: '项目智能体工具',
    contract: 'Tool(name="<id>_...", ...)',
    location: 'backend/app/plugins/<id>/agent_tools.py',
    gate: 'list_tools_for_db / get_tool_for_db 按数据库启用态暴露；工具内部仍需校验启用态与 project_id',
  },
  {
    capability: '前端页面与导航',
    contract: 'FeaturePlugin + PluginPage（path 首段为 <id>）',
    location: 'frontend/src/plugins/<id>/index.tsx + catalog.ts',
    gate: 'RequirePlugin 拦截未启用访问，withPluginNav 按 enabledPlugins 动态过滤导航',
  },
  {
    capability: '插件动态设置',
    contract: 'PluginManifest.settings_schema + FeaturePlugin.settingsComponent（可选）',
    location: 'backend/app/plugins/<id>/settings.py + frontend/src/plugins/settings.ts',
    gate: '管理读写分别需 plugins.read / plugins.update；运行时读取需登录且插件已启用，仅下发 public=True 字段',
  },
  {
    capability: '作品备份与媒体存储',
    contract: 'TableRule / not_exported + app.media.service.store(..., plugin_id="<id>")',
    location: 'backend/app/plugins/<id>/transfer.py + services/',
    gate: '反射测试强校验所有项目相关表已登记；媒体读取接口 /api/v1/media/{id} 核验插件启用态',
  },
]

export interface ChecklistGroup {
  title: string
  items: readonly string[]
}

export const RELEASE_CHECKLIST: readonly ChecklistGroup[] = [
  {
    title: '标识与命名空间隔离',
    items: [
      '前后端插件 id 完全一致，匹配 ^[a-z][a-z0-9_]{1,31}$，不与核心任务命名空间重名。',
      '所有 API 路由前缀为 /plugins/<id>，任务类型为 <id>.<动作>，智能体工具名为 <id>_<动作>，前端页面路径首段为 <id>，插件业务表名为 <id>_*。',
      '不得为了单个插件修改核心路由表、核心导航硬编码分支或核心 TaskOut 专有字段（任务定位使用 TaskHandler.scope_out 投影到 plugin_scope）。',
    ],
  },
  {
    title: '鉴权、启用态与生命周期',
    items: [
      '所有业务接口除依赖框架统一的 require_plugin 门禁外，显式调用 project_access.require_project 等作品/资源鉴权。',
      '写操作与个人偏好接口沿用编辑者身份头或对应请求代次保护，避免标签页切换账号后误写。',
      '插件不能假设自己一直处于启用状态：停用后入口关闭、排队/运行/暂停任务安全取消、已有数据保留、重新启用后立即可读。',
      '声明 settings_schema 时明确默认值、类型、范围、public 可见性及跨字段约束；管理端携带设置 revision，null 表示恢复默认，409 和网络不确定时保留草稿并刷新核实。',
      '运行时使用 usePluginSettings 并提供代码默认值；自定义 settingsComponent 复用 PluginSettingsViewProps 的 controller 与 writable，离页、切账号或撤权后丢弃过期响应。',
    ],
  },
  {
    title: '数据迁移、作品备份与媒体清理',
    items: [
      '新增 ORM 表通过 Alembic 线性迁移创建，外键指向核心实体时明确 ondelete 策略（如 CASCADE 或 SET NULL）并考虑回收站/彻底删除语义。',
      '所有与 projects 直接或间接外键关联的插件表均已登记到 transfer_rules 或 not_exported，并通过 test_project_transfer.py 反射校验。',
      '使用 app.media.service.store 时传入 scope="project"、project_id 与 plugin_id="<id>"；父级删除前校验无活动媒体任务并调用 mark_deleted。',
    ],
  },
  {
    title: '文档与全量测试门禁',
    items: [
      '前端校验 npm run lint && npm run test && npm run build 通过；重型页面/依赖留在懒加载分包，主包不超 chunkSizeWarningLimit。',
      '后端校验 uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20 通过（含 test_plugin_docs_consistency.py）。',
      '新增或调整插件能力时，同步更新根目录 README.md、.trellis/spec/ 及本开发指南。',
    ],
  },
]

export interface DramaWalkthroughFile {
  layer: string
  path: string
  role: string
}

// BEGIN DRAMA_WALKTHROUGH_FILES
export const DRAMA_WALKTHROUGH_FILES: readonly DramaWalkthroughFile[] = [
  {
    layer: '清单入口',
    path: 'backend/app/plugins/drama/manifest.py',
    role: '组装 8 组路由、6 个任务处理器、18 张导出表规则与 5 张排除表、2 条上传限流、10 个智能体工具及备份钩子。',
  },
  {
    layer: '数据模型',
    path: 'backend/app/plugins/drama/models.py',
    role: '定义 drama_series / drama_episodes / drama_characters / drama_looks / drama_scenes / drama_props / drama_shots 等核心业务表。',
  },
  {
    layer: '动态设置声明',
    path: 'backend/app/plugins/drama/settings.py',
    role: '声明 3 组 18 项业务参数、时长跨字段校验与 DRAMA_HARD_LIMITS；后端请求读库获取生效值，离线备份按安全封顶校验。',
  },
  {
    layer: '前端动态设置',
    path: 'frontend/src/plugins/drama/settings.ts',
    role: '定义 DramaSettings、DEFAULT_DRAMA_SETTINGS 与 useDramaSettings，驱动短剧、素材批量和画布的动态限额与加载失败回退。',
  },
  {
    layer: '画布模型',
    path: 'backend/app/plugins/drama/canvas_models.py',
    role: '定义无限创作画布的 6 张表（画布、分组、节点、连线、结果、个人工作流模板与导出记录）。',
  },
  {
    layer: 'HTTP 接口',
    path: 'backend/app/plugins/drama/api/episodes.py',
    role: 'prefix="/plugins/drama"；在路由层用 CurrentUser / EditorUser 与业务层 project_access 守卫读写权限。',
  },
  {
    layer: '任务与媒体接口',
    path: 'backend/app/plugins/drama/api/tasks.py',
    role: '受理剧/集文字、图片、视频与本地成片导出任务，并返回标准 TaskOut。',
  },
  {
    layer: '文字与媒体处理器',
    path: 'backend/app/plugins/drama/handlers.py',
    role: '实现 DramaHandler（scope_out、atomic_finalization、协作者授权与模型绑定预检）。',
  },
  {
    layer: '非 AI 合成与画布任务',
    path: 'backend/app/plugins/drama/merge_handler.py',
    role: '示例 non_ai_admission=True、本地 FFmpeg 合成与 bind_queued / finalize_failure 资源绑定。',
  },
  {
    layer: '画布任务与导出',
    path: 'backend/app/plugins/drama/canvas_export_handler.py',
    role: '画布多轨时间线 FFmpeg 成片导出处理器（drama.canvas_export）。',
  },
  {
    layer: '作品备份与媒体清理',
    path: 'backend/app/plugins/drama/transfer.py',
    role: '登记短剧文字表 TableRule、外键重映射，以及 backup_notice / backup_state / validate_backup。',
  },
  {
    layer: '画布备份规则',
    path: 'backend/app/plugins/drama/canvas_transfer.py',
    role: '登记画布结构表与文本/剧本结果规则，剔除个人 ai_config_id 与媒体对象引用。',
  },
  {
    layer: '媒体父级清理',
    path: 'backend/app/plugins/drama/services/media_lifecycle.py',
    role: '删剧/删集/删分镜前核对无活动媒体任务，并校验归属后调用 mark_deleted 清理媒体。',
  },
  {
    layer: '智能体白名单工具',
    path: 'backend/app/plugins/drama/agent_tools.py',
    role: '提供 10 个 drama_canvas_* 工具（含时间线编排、FFmpeg 成片导出与两阶段无锁资产入库），在工具内部核验插件启用态、项目归属与提案 revision 守卫。',
  },
  {
    layer: '前端清单',
    path: 'frontend/src/plugins/drama/index.tsx',
    role: '声明 8 个任务类型标签及 collaboratorStream，并注册「改编 → 短剧」等 4 条作品内懒加载路由。',
  },
  {
    layer: '前端作品作用域与请求',
    path: 'frontend/src/plugins/drama/components/PageScope.tsx',
    role: '统一校验作品读取权限与账号/权限代次，配合 write.ts 在切换账号时阻止跨身份提交。',
  },
  {
    layer: '懒加载画布页',
    path: 'frontend/src/plugins/drama/canvas/CanvasPage.tsx',
    role: '将 @xyflow/react 等重型画布依赖隔离在插件页面按需分包中，插件未启用时完全不下载。',
  },
]
// END DRAMA_WALKTHROUGH_FILES

export const QUICKSTART_BACKEND_API_CODE = `from typing import Annotated

from fastapi import APIRouter, Path

from app.core.deps import CurrentUser, DbDep
from app.services import project_access

router = APIRouter(prefix="/plugins/hello", tags=["示例插件"])


@router.get("/projects/{pid}/ping")
async def ping_project(
    pid: Annotated[int, Path(ge=1, le=2_147_483_647)],
    user: CurrentUser,
    db: DbDep,
) -> dict[str, object]:
    await project_access.require_project(db, user.id, pid, "content.read")
    return {"plugin": "hello", "project_id": pid, "message": "示例插件已启用"}`

export const QUICKSTART_BACKEND_MANIFEST_CODE = `from app.plugins.hello.api import router
from app.plugins.manifest import PluginManifest

MANIFEST = PluginManifest(
    id="hello",
    name="示例插件",
    description="最小功能插件示例，包含一个作品内接口和一个按需加载页面。",
    version="0.1.0",
    routers=(router,),
)`

export const QUICKSTART_BACKEND_BUILTINS_CODE = `from app.plugins.drama.manifest import MANIFEST as DRAMA
from app.plugins.hello.manifest import MANIFEST as HELLO
from app.plugins.manifest import PluginManifest

REGISTERED: tuple[PluginManifest, ...] = (DRAMA, HELLO)`

export const QUICKSTART_FRONTEND_PAGE_CODE = `import { Alert, Spin } from 'antd'
import { useCallback } from 'react'
import { api } from '../../api/client'
import { StudioPage, StudioPanel } from '../../components/StudioUI'
import { useLoader } from '../../hooks/useLoader'
import { useProjectId } from '../../hooks/useProjectId'

interface PingOut {
  plugin: string
  project_id: number
  message: string
}

/** 示例插件的作品内页面：演示统一客户端请求与作品作用域展示。 */
export default function HelloPage() {
  const pid = useProjectId()
  const load = useCallback(() => api.get<PingOut>(\`/plugins/hello/projects/\${pid}/ping\`), [pid])
  const { data, loading, error } = useLoader(load)

  return (
    <StudioPage title="示例插件" hint="最小内置功能插件页面示例。">
      <StudioPanel>
        {loading ? (
          <Spin aria-label="正在加载示例插件" />
        ) : error ? (
          <Alert type="error" showIcon message={error} />
        ) : (
          <p>{data?.message}（作品 #{data?.project_id}）</p>
        )}
      </StudioPanel>
    </StudioPage>
  )
}`

export const QUICKSTART_FRONTEND_INDEX_CODE = `import { ExperimentOutlined } from '@ant-design/icons'
import type { FeaturePlugin } from '../types'

export const helloPlugin: FeaturePlugin = {
  id: 'hello',
  project: [
    {
      path: 'hello',
      nav: { group: '作品', label: '示例插件', icon: <ExperimentOutlined /> },
      load: () => import('./HelloPage'),
    },
  ],
}`

export const QUICKSTART_FRONTEND_CATALOG_CODE = `import { dramaPlugin } from './drama'
import { helloPlugin } from './hello'
import type { FeaturePlugin } from './types'

export const PLUGINS: readonly FeaturePlugin[] = [dramaPlugin, helloPlugin]`

export const PLUGIN_DIRECTORY_LAYOUT = `aiNovel/
├── backend/app/plugins/
│   ├── builtins.py                 # 后端插件登记表 REGISTERED
│   ├── manifest.py                 # PluginManifest 清单数据类
│   ├── registry.py                 # 启动校验与路由/任务/工具索引
│   ├── state.py                    # 数据库持久开关与停用取消逻辑
│   ├── settings_schema.py          # 设置分组、字段与启动期声明校验
│   ├── settings.py                 # 设置持久化、乐观锁、审计与运行时投影
│   ├── deps.py                     # 路由门禁 require_plugin 与请求作用域
│   └── <plugin_id>/
│       ├── __init__.py
│       ├── manifest.py             # 导出 MANIFEST = PluginManifest(...)
│       ├── settings.py             # PluginSettingsSchema 与业务设置读取（可选）
│       ├── models.py               # ORM 模型（表名须以 <plugin_id>_ 开头）
│       ├── api/                    # FastAPI 路由（前缀 /plugins/<plugin_id>）
│       ├── services/               # 业务逻辑与鉴权校验
│       ├── handlers.py             # TaskHandler 实现（可选）
│       ├── transfer.py             # 作品备份 TableRule 与钩子（若有作品表）
│       └── agent_tools.py          # 项目智能体白名单工具（可选）
└── frontend/src/plugins/
    ├── types.ts                    # FeaturePlugin / PluginPage 类型定义
    ├── settings.ts                 # 会话隔离的运行时设置缓存与 hook
    ├── catalog.ts                  # 前端插件登记表 PLUGINS 与 task 查找
    ├── registry.tsx                # 路由挂载 pluginRoutes 与导航合并 withPluginNav
    ├── RequirePlugin.tsx           # 启用态守卫与按需 Suspense 边界
    └── <plugin_id>/
        ├── index.tsx               # 导出 FeaturePlugin 清单对象
        ├── api.ts                  # 封装 src/api/client 请求
        └── pages/                  # 懒加载页面组件（仅启用后下载）`

export const PLUGIN_SETTINGS_SCHEMA_EXAMPLE = `from app.plugins.manifest import PluginManifest
from app.plugins.settings_schema import PluginSettingField, PluginSettingGroup, PluginSettingsSchema

SETTINGS_SCHEMA = PluginSettingsSchema(
    groups=(PluginSettingGroup("capacity", "创作容量", "调整日常创作上限"),),
    fields=(PluginSettingField(
        key="max_items", group="capacity", label="最多条目数",
        description="每部作品可创建的条目上限；调小后已有条目保留。",
        value_type="integer", default=20, unit="条",
        min_value=1, max_value=200, public=True,
    ),),
)

MANIFEST = PluginManifest(
    id="hello", name="示例插件", description="可动态配置的示例插件", version="0.1.0",
    settings_schema=SETTINGS_SCHEMA,
)

# 业务服务持有 DB 会话时读取；每次请求获取最新持久值。
from app.plugins.settings import get_values

async def read_capacity(db):
    values = await get_values(db, "hello")
    return values["max_items"]`

export const PLUGIN_SETTINGS_CLIENT_EXAMPLE = `import { usePluginSettings } from '../settings'
import type { FeaturePlugin } from '../types'

const DEFAULTS = { max_items: 20 }

export function useHelloSettings() {
  return usePluginSettings('hello', DEFAULTS)
}

export const helloPlugin: FeaturePlugin = {
  id: 'hello',
  // 可选：SettingsPage 的 default 导出组件接收 PluginSettingsViewProps。
  // 未声明此项时，后台自动渲染后端 Schema 的通用设置表单。
  settingsComponent: () => import('./SettingsPage'),
}`

export const UPLOAD_LIMIT_EXAMPLE = `from app.core.upload_limit import MULTIPART_OVERHEAD

upload_limits=(
    (
        "POST",
        "/plugins/drama/assets/{owner_type}/{owner_id}/images/upload",
        10 * 1024 * 1024 + MULTIPART_OVERHEAD,
        "图片过大，上限为 10MB",
    ),
)`

export const SCOPE_OUT_EXAMPLE = `def scope_out(task) -> dict[str, int] | None:
    payload = task.input if isinstance(task.input, dict) else {}
    request = payload.get("request")
    if not isinstance(request, dict) or request.get("project_id") != task.project_id:
        return None
    series_id = request.get("series_id")
    if type(series_id) is not int or not 0 < series_id <= 2**63 - 1:
        return None
    return {"series_id": series_id}`

export const VERIFY_COMMANDS = `# 1. 后端插件体系与文档一致性测试
cd backend && uv run pytest tests/test_feature_plugins_registry.py \\
  tests/test_feature_plugins_api.py \\
  tests/test_feature_plugins_tasks.py \\
  tests/test_feature_plugin_settings.py \\
  tests/test_drama_plugin_settings.py \\
  tests/test_plugin_transfer.py \\
  tests/test_plugin_upload_limits.py \\
  tests/test_plugin_docs_consistency.py -q

# 2. 作品备份表规则反射检查（确保新增作品表已全部登记）
cd backend && uv run pytest tests/test_project_transfer.py -k registry -q

# 3. 前端插件路由、管理页与文档检查
cd frontend && npm run lint && npm run build && \\
  npx vitest run src/plugins/registry.test.ts src/plugins/settings.test.ts src/pages/AdminPluginsPage.test.ts src/pages/AdminPluginSettingsPage.test.ts src/utils/developerDocs.test.ts src/components/developerDocs`

// BEGIN REFERENCED_PATHS
export const REFERENCED_PATHS: readonly string[] = [
  'backend/app/plugins/__init__.py',
  'backend/app/plugins/builtins.py',
  'backend/app/plugins/manifest.py',
  'backend/app/plugins/registry.py',
  'backend/app/plugins/state.py',
  'backend/app/plugins/settings_schema.py',
  'backend/app/plugins/settings.py',
  'backend/app/plugins/deps.py',
  'backend/app/main.py',
  'backend/app/api/v1/admin_plugins.py',
  'backend/app/api/v1/plugin_settings.py',
  'backend/app/api/v1/auth.py',
  'backend/app/core/upload_limit.py',
  'backend/app/models/feature_plugins.py',
  'backend/app/schemas/feature_plugins.py',
  'backend/app/services/task_service.py',
  'backend/app/services/task_engine/registry.py',
  'backend/app/services/task_engine/engine.py',
  'backend/app/services/project_transfer/rules.py',
  'backend/app/services/project_transfer/registry.py',
  'backend/app/services/agent/tools/__init__.py',
  'backend/app/media/service.py',
  'backend/app/media/cleanup.py',
  'backend/alembic/versions',
  'backend/alembic/versions/0091_feature_plugin_settings.py',
  'frontend/src/plugins/types.ts',
  'frontend/src/plugins/catalog.ts',
  'frontend/src/plugins/registry.tsx',
  'frontend/src/plugins/RequirePlugin.tsx',
  'frontend/src/plugins/settings.ts',
  'frontend/src/plugins/settings.test.ts',
  'frontend/src/router.tsx',
  'frontend/src/components/StudioNavigation.tsx',
  'frontend/src/stores/auth.ts',
  'frontend/src/utils/publicConfig.ts',
  'frontend/src/api/client.ts',
  'frontend/src/api/tasks.ts',
  'frontend/src/api/adminPlugins.ts',
  'frontend/src/api/adminPlugins.test.ts',
  'frontend/src/pages/AdminPluginsPage.tsx',
  'frontend/src/pages/AdminPluginSettingsPage.tsx',
  'frontend/src/pages/AdminPluginSettingsPage.css',
  'frontend/src/pages/AdminPluginSettingsPage.test.ts',
  'frontend/src/components/adminPlugins/pluginSettingsController.ts',
  'frontend/src/components/adminPlugins/usePluginSettingsEditor.ts',
  'frontend/src/pages/McpPluginsPage.tsx',
  'frontend/src/components/developerDocs/pluginContent.ts',
  'backend/app/plugins/drama/manifest.py',
  'backend/app/plugins/drama/settings.py',
  'backend/app/plugins/drama/models.py',
  'backend/app/plugins/drama/canvas_models.py',
  'backend/app/plugins/drama/api/episodes.py',
  'backend/app/plugins/drama/api/assets.py',
  'backend/app/plugins/drama/api/images.py',
  'backend/app/plugins/drama/api/tasks.py',
  'backend/app/plugins/drama/api/canvas.py',
  'backend/app/plugins/drama/handlers.py',
  'backend/app/plugins/drama/image_handler.py',
  'backend/app/plugins/drama/video_handler.py',
  'backend/app/plugins/drama/merge_handler.py',
  'backend/app/plugins/drama/canvas_handler.py',
  'backend/app/plugins/drama/canvas_export_handler.py',
  'backend/app/plugins/drama/transfer.py',
  'backend/app/plugins/drama/canvas_transfer.py',
  'backend/app/plugins/drama/services/media_lifecycle.py',
  'backend/app/plugins/drama/services/task_scope.py',
  'backend/app/plugins/drama/agent_tools.py',
  'frontend/src/plugins/drama/index.tsx',
  'frontend/src/plugins/drama/settings.ts',
  'frontend/src/plugins/drama/chapters.ts',
  'frontend/src/plugins/drama/chapters.test.ts',
  'frontend/src/plugins/drama/api.ts',
  'frontend/src/plugins/drama/write.ts',
  'frontend/src/plugins/drama/components/PageScope.tsx',
  'frontend/src/plugins/drama/pages/SeriesList.tsx',
  'frontend/src/plugins/drama/pages/SeriesDetail.tsx',
  'frontend/src/plugins/drama/pages/EpisodeWorkbench.tsx',
  'frontend/src/plugins/drama/canvas/CanvasPage.tsx',
  'backend/tests/test_feature_plugins_registry.py',
  'backend/tests/test_feature_plugins_api.py',
  'backend/tests/test_feature_plugins_tasks.py',
  'backend/tests/test_feature_plugin_settings.py',
  'backend/tests/test_drama_plugin_settings.py',
  'backend/tests/test_drama_plugin_settings_canvas.py',
  'backend/tests/test_drama_plugin_settings_media.py',
  'backend/tests/test_drama_plugin_settings_transfer.py',
  'backend/tests/test_plugin_transfer.py',
  'backend/tests/test_plugin_upload_limits.py',
  'backend/tests/test_project_transfer.py',
  'backend/tests/test_plugin_docs_consistency.py',
  'backend/app/community_plugins/manifest.py',
  'backend/app/community_plugins/archive.py',
  'backend/app/community_plugins/github_client.py',
  'backend/app/community_plugins/installer_service.py',
  'backend/app/community_plugins/sources_service.py',
  'backend/app/community_plugins/bundle_service.py',
  'backend/app/community_plugins/kv_service.py',
  'backend/app/community_plugins/host_service.py',
  'backend/app/api/v1/admin_community_plugins.py',
  'backend/app/api/v1/community_plugin_runtime.py',
  'backend/app/schemas/community_plugins.py',
  'backend/app/schemas/community_plugin_public.py',
  'frontend/src/plugins/communityHostSdk.ts',
  'frontend/src/plugins/CommunityPluginFrame.tsx',
  'frontend/src/api/communityPlugins.ts',
  'frontend/src/components/developerDocs/communityPluginContent.ts',
  'frontend/src/components/developerDocs/CommunityPluginGuide.tsx',
  'docs/examples/community-plugin-sample/plugin.json',
  'docs/examples/community-plugin-sample/index.html',
  'docs/examples/community-plugin-sample/app.js',
  'docs/examples/community-plugin-sample/ainovel-sdk.js',
  'docs/examples/community-plugin-sample/registry.json',
  'docs/examples/community-plugin-sample/README.md',
  'backend/tests/test_community_plugin_sample.py',
  'frontend/src/plugins/registry.test.ts',
  'frontend/src/pages/AdminPluginsPage.test.ts',
  '.trellis/spec/backend/feature-plugins.md',
  '.trellis/spec/frontend/feature-plugins.md',
  '.trellis/spec/backend/drama.md',
]
// END REFERENCED_PATHS

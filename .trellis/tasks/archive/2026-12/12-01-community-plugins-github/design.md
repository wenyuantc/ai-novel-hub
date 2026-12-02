# 技术设计方案：社区插件与 GitHub 源安装卸载

## 1. 总体架构与边界

采用 **「内置功能插件 + 沙箱化社区插件」双轨架构**：
- **内置功能插件（保持不变）**：继续通过 `app/plugins/builtins.py` 与 `frontend/src/plugins/catalog.ts` 随版本发布，服务于需要深度介入 `TaskEngine`、FFmpeg 与媒体表的核心扩展（如短剧 `drama`）。
- **社区插件（新增运行时体系）**：后端代码位于独立包 `backend/app/community_plugins/`，前端容器位于 `frontend/src/plugins/`，通过 **GitHub 源拉取静态包 → 共享目录原子托管 → 数据库持久化元数据/状态 → Sandbox `iframe` + `MessageChannel` Host SDK** 在运行时完成安装、升级、启停与卸载，**全过程零进程重启、零前端重编译、零第三方 Python 代码执行、零主库结构变更**。

```
[Admin UI /admin/plugins]
   │  (plugins.read / plugins.update + revision + AuditOperation)
   ▼
[admin_community_plugins.py]
   ├─► sources_service.py  ──► github_client.py (Allowlist + SSRF + No-Token-Leak Redirect)
   ├─► installer_service.py ──► archive.py (Safe Zip + SHA-256) ──► {MEDIA_DIR}/community_plugins/{id}/{ver}-{hash}/
   └─► DB: community_plugin_sources, community_plugins, community_plugin_kv, feature_plugin_settings

[Author Browser]
   ├─ GET /api/v1/auth/config ──► enabled_plugins + community_plugins (动态合并桌面/移动导航)
   └─ 打开 /features/ext/:pluginId/* 或 /projects/:pid/features/ext/:pluginId/*
        ├─ POST /api/v1/community-plugins/{id}/launch ──► 签发短期 HMAC bundle_token
        ├─ <iframe sandbox="allow-scripts allow-forms allow-downloads" src="/api/v1/community-plugins/bundle/{token}/{entry}" />
        │    └─ 响应头: Strict CSP (默认 connect-src 'none') + ACAO: * (无 Cookie 依赖) + 实时校验 DB enabled
        └─ MessageChannel RPC (Host <-> Sandbox)
             ├─ 只读 / KV / 设置 ──► Host 前端代调 /api/v1/community-plugins/{id}/host/* & /kv/*
             ├─ 写章节 / 写设定   ──► Host 强制弹出「写确认弹窗」──► 用户确认后调用 /host/write (含版本快照与 content.edit)
             └─ AI 文本代调用     ──► Host 调 /host/ai/complete (走用户模型配置 + ai_usage_calls + 配额)
```

---

## 2. 数据模型与迁移（`0092_community_plugins.py`）

`down_revision = "0091"`，新增 3 张表（ORM 位于 `backend/app/models/community_plugins.py`，导出于 `app/models/__init__.py`）：

### 2.1 `community_plugin_sources`（GitHub 市场源索引）
| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `id` | `Integer PK autoincrement` | 源 ID |
| `name` | `String(80) NOT NULL` | 展示名称 |
| `repo` | `String(200) NOT NULL` | 规范化 `owner/repo` |
| `branch` | `String(100) NOT NULL DEFAULT 'main'` | 索引所在分支/Tag |
| `index_path` | `String(200) NOT NULL DEFAULT 'registry.json'` | 索引文件相对路径 |
| `token_encrypted` | `Text NULL` | Fernet 加密 GitHub PAT（接口只返回 `has_token: bool`） |
| `enabled` | `Boolean NOT NULL DEFAULT true` | 是否参与市场目录聚合 |
| `cached_index` | `JSON NULL` | 最近一次同步解析后的目录条目列表 |
| `last_synced_at` | `DateTime(tz) NULL` | 最近同步时间 |
| `last_error` | `String(500) NULL` | 最近同步失败脱敏摘要 |
| `revision` | `Integer NOT NULL CHECK (revision >= 1)` | 乐观锁 |
| `created_at` / `updated_at` | `DateTime(tz) NOT NULL` | 时间戳 |
- 唯一约束：`uq_community_plugin_sources_target (repo, branch, index_path)`。

### 2.2 `community_plugins`（已安装社区插件）
| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `plugin_id` | `String(32) PK` | 正则 `^[a-z][a-z0-9_]{1,31}$`，不得与内置插件冲突 |
| `name` | `String(50) NOT NULL` | 名称 |
| `description` | `String(300) NOT NULL` | 简介 |
| `version` | `String(32) NOT NULL` | 版本号 |
| `author` | `String(100) NOT NULL DEFAULT ''` | 作者 |
| `homepage` | `String(500) NULL` | 主页 URL（仅 `https://`） |
| `source_id` | `Integer FK community_plugin_sources.id ON DELETE SET NULL` | 来源索引（直装为空） |
| `github_repo` | `String(200) NOT NULL` | `owner/repo` |
| `github_ref` | `String(120) NOT NULL` | 已安装 Tag/分支 |
| `resolved_sha` | `String(64) NULL` | 解析到的 Commit SHA / Release ID |
| `package_sha256` | `String(64) NOT NULL` | 归档 SHA-256 |
| `token_encrypted` | `Text NULL` | 可选私有仓库 PAT（用于后续检查更新/升级） |
| `manifest_json` | `JSON NOT NULL` | 校验规范化后的 `plugin.json`（含 `pages`/`permissions`/`csp_connect_src`/`settings_schema`/预留 `remote`） |
| `storage_relpath` | `String(255) NOT NULL` | `{MEDIA_DIR}/community_plugins/` 下相对版本目录 |
| `enabled` | `Boolean NOT NULL DEFAULT false` | 全站启停状态 |
| `revision` | `Integer NOT NULL CHECK (revision >= 1)` | 乐观锁 |
| `installed_by_id` | `Integer FK users.id ON DELETE SET NULL` | 安装者 |
| `installed_at` / `updated_at` | `DateTime(tz) NOT NULL` | 时间戳 |
| `last_operation_id` | `String(36) NULL` | 关联审计操作 ID |

### 2.3 `community_plugin_kv`（社区插件持久化 KV）
| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `id` | `Integer PK autoincrement` | 记录 ID |
| `plugin_id` | `String(32) NOT NULL`（**刻意不建外键到 `community_plugins`**，确保默认卸载保留数据） | 插件 ID |
| `scope` | `String(16) NOT NULL` | `"project"` 或 `"user"` |
| `project_id` | `Integer FK projects.id ON DELETE CASCADE NULL` | 作品作用域 ID |
| `user_id` | `Integer FK users.id ON DELETE CASCADE NULL` | 用户作用域 ID |
| `key` | `String(128) NOT NULL` | 正则 `^[A-Za-z0-9_.:-]{1,128}$` |
| `value_json` | `JSON NOT NULL` | 序列化后 ≤ 64 KB |
| `size_bytes` | `Integer NOT NULL` | UTF-8 JSON 字节大小 |
| `updated_at` | `DateTime(tz) NOT NULL` | 更新时间 |
- 检查约束：`ck_community_plugin_kv_scope` 确保 `(scope='project' AND project_id IS NOT NULL AND user_id IS NULL) OR (scope='user' AND user_id IS NOT NULL AND project_id IS NULL)`。
- 部分唯一索引（同时声明 `sqlite_where` 与 `postgresql_where`）：
  - `uq_community_plugin_kv_project (plugin_id, project_id, key) WHERE scope = 'project'`
  - `uq_community_plugin_kv_user (plugin_id, user_id, key) WHERE scope = 'user'`

### 2.4 备份、单书导出与降级兼容
- **`sqlite_restore.py`**：对 `int(revision) >= 92` 校验 3 张新表及关键列完整性。
- **`project_transfer/registry.py`**：将 `CommunityPluginKv` 登记为 `TableRule(model=CommunityPluginKv, fill={"project_id": "project"}, json_plain=("value_json",), exclude=())`（仅 `project_id == pid` 的 `scope='project'` 行会被导出/导入，`user_id` 为 `NULL` 满足约束）；同步更新 `exporter.py` `VERSION = 24`、`APP_SCHEMA = "0092"` 及往返测试。
- **降级 `0092 -> 0091`**：在表写锁内检查 3 张表均无数据且 `admin_audit_logs` 无 `community_plugin.*` 记录，否则中止降级提示先备份。

---

## 3. 清单规范（`plugin.json`）与市场索引规范（`registry.json`）

### 3.1 `plugin.json`
```json
{
  "schema_version": 1,
  "id": "rhythm_analyzer",
  "name": "章节节奏分析",
  "description": "统计各章字数、情绪起伏与角色出场频率，并支持 AI 节奏诊断。",
  "version": "1.0.0",
  "author": "community-dev",
  "homepage": "https://github.com/owner/repo",
  "runtime": "sandbox_iframe",
  "entry": "index.html",
  "pages": {
    "project": [
      {
        "path": "rhythm_analyzer/dashboard",
        "entry": "index.html",
        "nav": { "group": "社区扩展", "label": "节奏分析", "icon": "chart" }
      }
    ],
    "global": []
  },
  "permissions": [
    "project:read",
    "chapters:read",
    "chapters:write",
    "characters:read",
    "ai:invoke",
    "kv:read",
    "kv:write",
    "settings:read"
  ],
  "csp_connect_src": [],
  "settings_schema": {
    "groups": [{ "key": "general", "label": "通用设置", "description": "" }],
    "fields": [
      {
        "key": "target_words",
        "group": "general",
        "label": "默认目标字数",
        "description": "单章节奏基准字数",
        "value_type": "integer",
        "default": 3000,
        "min_value": 500,
        "max_value": 50000,
        "public": true
      }
    ]
  },
  "remote": null
}
```
- `permissions` 白名单枚举：
  - 读：`project:read`, `chapters:read`, `characters:read`, `world:read`, `outlines:read`, `organizations:read`, `relationships:read`, `settings:read`
  - 写：`chapters:write`, `characters:write`, `world:write`
  - KV：`kv:read`, `kv:write`
  - AI：`ai:invoke`
- `pages.{scope}[].path`：首段必须等于 `id`，不允许 `..`/空段/重复；`nav.icon` 支持受控图标标识白名单（如 `appstore`, `chart`, `book`, `bulb`, `tool`, `edit`, `cluster`, `compass`, `file`, `robot`），未知回退 `appstore`。
- `csp_connect_src`：默认 `[]`；非空时每项必须为严格 `https://<hostname>[:port]`（禁止通配符 `*`、禁止 `http://` 与内网/IP），安装弹窗须高亮提示“该插件声明了外连域名”。
- `remote`：首版仅允许 `null`（非空返回友好提示“当前宿主版本暂不支持 L3 远程后端插件”），为未来 L3 平滑演进预留结构。

### 3.2 GitHub 市场索引 `registry.json`
```json
{
  "schema_version": 1,
  "name": "aiNovel 社区插件源",
  "plugins": [
    {
      "id": "rhythm_analyzer",
      "name": "章节节奏分析",
      "description": "统计各章字数与角色出场频率",
      "version": "1.0.0",
      "author": "community-dev",
      "repo": "owner/rhythm-analyzer",
      "ref": "v1.0.0",
      "asset_name": "rhythm-analyzer-1.0.0.zip",
      "sha256": "<optional 64-hex>",
      "permissions": ["project:read", "chapters:read", "kv:read", "kv:write"],
      "tags": ["分析", "统计"]
    }
  ]
}
```

---

## 4. GitHub 拉取与包安全契约

1. **允许域名白名单**：`github.com`, `api.github.com`, `raw.githubusercontent.com`, `codeload.github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`。
2. **手工重定向与 SSRF 护栏**：
   - `httpx.AsyncClient(follow_redirects=False)`，最多跟随 3 跳 `301/302/303/307/308`；
   - 初始 URL 与每一跳重定向目标均校验域名白名单 + `ensure_endpoint_allowed`（单测可通过 `app.state.community_plugin_github` 注入 Fake Fetcher）；
   - 跨主机重定向时立即剥离 `Authorization` 请求头，防止 GitHub PAT 泄露到 CDN/签名 URL；
   - 错误文案统一脱敏（清除任意 Token 字符串），下载超时 30s / 总超时 60s。
3. **拉取解析顺序**（针对单个 `owner/repo`）：
   - 优先查指定 Tag 的 Release（若 `ref` 为空则查 `/releases/latest`）；若存在匹配 `asset_name` 或唯一/首个 `.zip` 资产，下载该 Release 资产；
   - 否则回退下载 `https://api.github.com/repos/{owner}/{repo}/zipball/{ref_or_default_branch}`（支持仓库根目录或 `dist/` 预构建目录包含 `plugin.json` + 入口 HTML）；
   - 若 `registry.json` 提供了 `sha256`，校验下载包体哈希一致，不一致直接拒绝安装。
4. **安全解压与多实例原子发布**：
   - 校验压缩包 ≤ 20 MB、解压累计 ≤ 50 MB、文件数 ≤ 500；
   - 逐条目拒绝绝对路径、`..`、反斜杠、驱动器盘符、符号链接（`S_ISLNK`）；
   - 先解压至 `{MEDIA_DIR}/community_plugins/.staging/{uuid}/`，校验 `plugin.json` 与所有声明的 `entry` 文件存在，随后原子移动（`os.replace` / 独占目录 rename）至 `{MEDIA_DIR}/community_plugins/{plugin_id}/{version}-{sha256[:12]}/`；
   - 数据库事务提交失败时回滚删除新建版本目录；升级成功提交后最佳努力清理旧版本目录（其他实例正在读取的短窗口内不影响新版本目录）。

---

## 5. 后端 API 契约

### 5.1 管理端 `/api/v1/admin/community-plugins`（`Cache-Control: no-store`）
| 路径 | 权限 | 说明 |
|---|---|---|
| `GET /sources` | `plugins.read` | 列出所有 GitHub 源（含 `has_token`、`cached_index`、`last_synced_at`、`last_error`、`revision`） |
| `POST /sources` | `plugins.update` | 新增 GitHub 源（可选立即拉取校验 `registry.json`） |
| `PATCH /sources/{id}` | `plugins.update` | 修改名称/分支/路径/启停/Token（Token 省略=保持、空串=清空、非空=替换；校验 `revision`） |
| `DELETE /sources/{id}` | `plugins.update` | 删除源（已安装插件保留，`source_id` 置空） |
| `POST /sources/{id}/sync` | `plugins.update` | 刷新拉取该源 `registry.json` 并写缓存 |
| `GET ""` | `plugins.read` | 列出已安装社区插件（含 `permissions`、`csp_connect_src`、`has_settings`、`has_token`、`github_repo`、`github_ref`、`enabled`、`revision`） |
| `POST /install` | `plugins.update` | 安装社区插件：支持 `{ source_id, entry_id, enable_after_install }` 或 `{ github_repo, github_ref?, token?, enable_after_install }` |
| `POST /{plugin_id}/update` | `plugins.update` | 升级或切换版本（传入 `revision`、`github_ref?`、`token?`，若来源绑定了源则可自动按源最新条目升级） |
| `PATCH /{plugin_id}` | `plugins.update` | 启用/停用（`{ enabled, revision }`，与内置插件一致） |
| `DELETE /{plugin_id}` | `plugins.update` | 卸载（请求体或参数带 `revision` 与 `purge_data: bool = False`；默认仅删插件记录与静态目录，勾选 `purge_data=True` 同步删 `community_plugin_kv` 与 `feature_plugin_settings`） |

### 5.2 动态设置复用
- 扩展 `backend/app/plugins/settings.py`：若 `plugin_id` 不在内置 `PluginRegistry`，自动查询 `CommunityPlugin` 并解析 `manifest_json["settings_schema"]` 为 `PluginSettingsSchema`。
- 由此现有 `GET/PATCH /api/v1/admin/plugins/{plugin_id}/settings`、`GET /api/v1/plugins/{plugin_id}/settings` 与前端 `/admin/plugins/:pluginId/settings` 页面**天然兼容社区插件**。

### 5.3 公开配置与运行时端 `/api/v1/community-plugins`
- `GET /api/v1/auth/config` 扩展返回 `community_plugins: list[CommunityPluginPublicNav]`（仅已安装且 `enabled=True` 的插件的 `id`/`name`/`version`/`pages`/`permissions`）。
- `POST /api/v1/community-plugins/{plugin_id}/launch`（需登录）：校验插件已安装且启用；若带 `project_id` 则校验当前用户对该作品的 `content.read`；返回 `{ plugin_id, version, launch_url, permissions, has_settings, project_capabilities }`。
- `GET /api/v1/community-plugins/bundle/{token}/{asset_path:path}`：验证短期 HMAC token（30 分钟有效、域分离密钥 `b"ainovel/community-plugin-bundle/v1"`）+ 实时核验 DB 中该插件仍已安装且启用且版本匹配；返回静态资源并附带：
  - `Content-Security-Policy`: `default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none' <approved_domains>; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`
  - `Access-Control-Allow-Origin: *`（仅限此无 Cookie 静态包路径，保障 `sandbox` 匿名源加载 ES Module）
  - `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`（HTML 入口）
- `GET/PUT/DELETE /api/v1/community-plugins/{plugin_id}/kv`：校验插件已启用 + `kv:read`/`kv:write` + 作用域权限（`project` 读需 `content.read`、写需 `content.edit`；`user` 绑定当前登录用户）；单值 ≤ 64KB，单作用域配额 ≤ 200 键 / 2MB。
- `POST /api/v1/community-plugins/{plugin_id}/host/read`：支持动作 `project.get`, `chapters.list`, `chapters.get`, `characters.list`, `world.list`, `outlines.list`, `organizations.list`, `relationships.list`，严格按动作校验对应 `*:read` 声明与作品 `content.read`。
- `POST /api/v1/community-plugins/{plugin_id}/host/write`：支持动作 `chapters.create`, `chapters.update`, `characters.create`, `characters.update`, `world.create`, `world.update`，严格按动作校验对应 `*:write` 声明与作品 `content.edit`；`chapters.update` 复用 `chapter_service` 自动记录 `ChapterVersion` 历史版本快照并校验乐观修订号。
- `POST /api/v1/community-plugins/{plugin_id}/host/ai/complete`：校验 `ai:invoke` 声明，在作品内校验 `ai.use` 并用 `project_ai_config.resolve_project_model` 解析文本模型（支持可选 `ai_config_id`），在全局作用域使用当前用户的默认文本 `AIConfig`；走 `quota_service` 与 `ai_usage_recording.record_operation(kind="community_plugin.ai")` 完成记账并返回文本与 token 用量。

---

## 6. 前端沙箱运行时与 Host SDK 协议

### 6.1 动态路由与导航
- `useAuthStore` 新增 `communityPlugins: CommunityPluginRuntime[]`，随 `authApi.config`（30s 轮询与切回前台）同步，登出或切账号立即清空。
- `StudioNavigation.tsx` -> `withPluginNav` 同时合并内置 `PLUGINS` 与 `communityPlugins` 到桌面和移动端侧栏。
- `router.tsx` 新增两条懒加载通用路由：
  - 全局：`features/ext/:pluginId/*` -> `<CommunityPluginFrame scope="global" />`
  - 作品内：`projects/:pid/features/ext/:pluginId/*` -> `<CommunityPluginFrame scope="project" />`

### 6.2 `iframe` 沙箱与 `MessageChannel` RPC
- `<iframe sandbox="allow-scripts allow-forms allow-downloads" src={launchUrl} />`（**严禁 `allow-same-origin`**）。
- 握手：插件加载后向父窗口发 `{ type: 'ainovel:ready' }`，宿主核验 `event.source === iframeRef.current.contentWindow` 后创建 `MessageChannel`，将 `port2` 与初始化上下文 `{ pluginId, version, scope, projectId, pagePath, permissions, theme, capabilities }` 通过 `postMessage({ type: 'ainovel:init', ... }, '*', [port2])` 传给插件；后续所有 RPC 请求/响应全部走私有 `port1`/`port2`。
- 写保护拦截器（宿主侧强制执行）：
  - 当插件通过 RPC 调用 `chapters.create` / `chapters.update` / `characters.create` / `characters.update` / `world.create` / `world.update` 时，宿主**不直接发请求**，而是弹出 AntD `Modal` 展示：
    - 插件名称 + 操作动作（如「更新章节正文」「新建角色设定」）
    - 目标标题/ID 与变更内容预览（修改章节时展示字数变化与前后摘要）
    - 「确认写入」/「拒绝」按钮（默认聚焦取消按钮）；用户拒绝时向插件返回标准错误 `{ code: 'user_rejected', message: '用户拒绝了写入操作' }`。
- 会话与切页隔离：任何账号切换、离开页面或 403 `plugin_disabled` 立即关闭 `MessagePort`、取消在途请求并刷新公开配置。

### 6.3 管理后台 `/admin/plugins` 界面重构
保留原有内置插件管理卡片体验，顶部增加清晰的 `Tabs`（或分组切换）：
1. **内置插件**：现有 `AdminPluginsPage` 列表与开关/设置逻辑 100% 保持兼容。
2. **社区插件（已安装）**：展示插件卡片（名称、版本、GitHub 仓库/Ref、权限标签、若声明外连域名则标黄警示）、启停 `Switch`、设置按钮（若 `has_settings`）、检查/应用更新按钮、卸载按钮（弹出含「同时彻底清除该插件的全部 KV 数据与设置」复选框的危险确认框）、以及「从 GitHub 仓库安装」入口按钮。
3. **GitHub 源与市场**：展示已配置的 GitHub 源卡片（新增/编辑/同步/删除、Token 加密保持语义）+ 聚合后的市场目录列表（搜索/标签筛选、已安装/可更新状态标识、一键安装与一键更新）。

---

## 7. 关键权衡与安全考量

1. **为什么不用 `allow-same-origin` + Cookie 鉴权托管插件资源？**
   若给第三方 `iframe` 开 `allow-same-origin` 且同域托管，插件 JS 可以直接访问 `window.parent` 甚至用同域 Cookie 发起任意 `/api/v1/*` 写请求，等同于 XSS。通过无 `allow-same-origin` + 短期 HMAC `bundle/{token}` URL，既能让相对路径 JS/CSS/ESM 正常加载，又把插件彻底锁死在 `null` 匿名源里。
2. **为什么默认卸载不删 `community_plugin_kv`？**
   匹配用户需求：将 `plugin_id` 做逻辑关联而非级联外键，确保重装或跨源切换版本时作者在插件里保存的数据自动恢复；同时提供显式 `purge_data=true` 供管理员彻底清理。
3. **审计与可观测性**：
   在 `backend/app/schemas/audit.py`、`audit_writer.py`、`frontend/src/api/auditLogs.ts` 增加 `community_plugin.*` 审计动作与中文标签，任何安装/更新/启停/卸载/源变更均可追溯。

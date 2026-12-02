# 社区插件与 GitHub 源安装卸载 PRD

## Goal

为 `aiNovel` 构建**运行时可安装、更新、启停与卸载的社区插件体系**（与现有内置深度功能插件双轨共存）：管理员可直接通过 **GitHub 市场源索引（`registry.json`）** 或 **单个 GitHub 仓库/Release 地址** 在运行中安装社区插件，无需重新构建前后端或重启服务；作者可在全站启用后直接进入沙箱化的社区插件页面，在权限与写确认保护下使用完整创作读写、AI 代调用和插件 KV 持久化能力。

## Background & Confirmed Facts

- 现有内置功能插件（如短剧 `drama`）静态登记于 `backend/app/plugins/builtins.py` 与 `frontend/src/plugins/catalog.ts`，状态与动态设置持久于 `feature_plugin_states`（迁移 `0080`）和 `feature_plugin_settings`（迁移 `0091`），管理接口受 `plugins.read` / `plugins.update` 权限保护（`backend/app/api/v1/admin_plugins.py`、`frontend/src/pages/AdminPluginsPage.tsx`）。
- 平台支持单机 SQLite 与多实例 PostgreSQL 部署（`docker-compose.multi.yml`），多实例通过共享目录 `MEDIA_DIR` 共享文件。
- 平台已有 SSRF 防护（`backend/app/ai/endpoint_guard.py`）、Fernet 加密（`app.state.cipher`）、开放只读领域接口（`/api/open/v1`）、章节/设定读写与版本快照服务（`chapter_service` / `story_service`）、AI 用量与配额记账（`ai_usage_recording` / `project_ai_config`）以及单书导出导入注册表（`backend/app/services/project_transfer/registry.py`）。

## Requirements

### R1. 权限与角色边界
- **仅管理员**（具备 `plugins.update` 权限）可执行 GitHub 插件源管理以及社区插件的安装、更新、启停、设置修改和卸载；具备 `plugins.read` 权限的只读管理员仅可查看列表、源状态与设置。
- 所有写操作需通过授权写屏障（`authz.require(..., write=True)`）、乐观锁修订号（`revision`）与完整管理员审计日志记录。
- 生效粒度与内置功能插件保持一致：管理员全站安装并全站启停；启用后普通作者在对应全局或作品导航中可见，只有点开插件页面时才加载沙箱页面。

### R2. L2 纯前端沙箱插件清单与打包规范（预留 L3 扩展口）
- 社区插件包为标准 `.zip` 归档（或 GitHub Release `.zip` 产物 / 仓库源码归档），根目录或单层顶目录下必须包含合法 `plugin.json` 与静态入口页（如 `index.html`）。
- `plugin.json` 声明：`schema_version`、`id`（匹配 `[a-z][a-z0-9_]{1,31}`，且不得与内置插件冲突）、`name`、`description`、`version`、`author`、`homepage`（可选）、`runtime`（首版固定 `sandbox_iframe`，预留 `remote` 可选字段供未来 L3 演进）、`entry`（默认 `index.html`）、`pages`（声明 `global` / `project` 页面路径与导航项）、`permissions`（显式声明所需权限范围）、`csp_connect_src`（可选外连域名白名单，默认空即 `connect-src 'none'`）、`settings_schema`（可选，复用平台声明式设置模型）。
- 严格解包安全校验：拒绝路径穿越（`..` / 绝对路径 / 反斜杠）、拒绝符号链接、限制压缩包体积（≤ 20MB）、解压总大小（≤ 50MB）和文件数（≤ 500），并计算保存包体 `SHA-256`。

### R3. GitHub 源管理与运行时安装/更新/卸载
- **GitHub 市场源索引（Registry）**：管理员可增删改查多个 GitHub 源（`owner/repo` + 分支 + 索引文件路径，默认 `registry.json` + 可选 Fernet 加密 GitHub Token），支持手动刷新目录缓存、浏览源内社区插件清单、一键安装和检测新版本。
- **单仓库直接安装**：管理员可直接输入单个 GitHub 仓库（`owner/repo` 或 `https://github.com/owner/repo`）及可选 Release Tag / 分支（缺省优先最新 Release 的 `.zip` 资产，回退到仓库归档）及可选加密 GitHub Token 完成安装，并支持对已安装插件执行升级/切换版本。
- **GitHub 网络安全**：仅允许访问 GitHub 官方域名白名单（含重定向后的 `codeload.github.com` / `objects.githubusercontent.com` / `release-assets.githubusercontent.com`），每跳重定向均经 SSRF 校验且跨主机跳转不透传 `Authorization` 头；所有报错与日志严禁回显 GitHub Token。
- **多实例热生效**：静态产物解压至共享目录 `{MEDIA_DIR}/community_plugins/{plugin_id}/{version}/`（不可变版本目录 + 原子替换）；元数据和启停状态存数据库。任一实例完成安装/更新/启停/卸载后，其他实例下次请求立即生效，无需重启或重编译前端。
- **卸载与数据清理策略**：卸载社区插件时默认**仅移除插件记录、入口与静态文件目录，保留插件 KV 数据与插件动态设置**（以便误删重装恢复）；卸载确认弹窗提供「同时彻底清除该插件的全部 KV 数据与设置」可选项（默认不勾选），勾选后在事务中一并清除。

### R4. 沙箱前端运行容器与动态导航
- `GET /api/v1/auth/config` 扩展返回已启用社区插件的导航与基础元数据（`community_plugins`），前端复用现有 30 秒及切回前台刷新机制，动态合并至桌面端与移动端导航（`StudioNavigation`）。
- 前端新增通用动态路由 `/features/ext/:pluginId/*`（全局）和 `/projects/:pid/features/ext/:pluginId/*`（作品内），路由守卫核验社区插件已安装且已启用。
- 插件静态资源通过短期 HMAC 签名路径 `/api/v1/community-plugins/bundle/{token}/{asset_path}` 托管，配合 `<iframe sandbox="allow-scripts allow-forms allow-downloads">`（**禁止 `allow-same-origin`**）与严格 `Content-Security-Policy`（默认 `connect-src 'none'`、`frame-ancestors 'self'`），实现与主站 Cookie/JWT/DOM/`localStorage` 的完全隔离。
- 宿主与插件通过 `MessageChannel` 建立专属 `postMessage` RPC 通道，向插件下发上下文（`pluginId`、`projectId`、页面路径、浅色/深色主题 token、当前用户能力标记、插件公开设置）并支持主题切换实时推送。

### R5. Host SDK 完整读写能力与安全保护
- 社区插件仅可调用其在 `plugin.json` 中声明且已获批的权限范围（前后端双重校验）：
  - **只读权限**：`project:read`、`chapters:read`、`characters:read`、`world:read`、`outlines:read`、`organizations:read`、`relationships:read`（复用作品读取权限校验与干净领域投影）。
  - **写操作权限（带强制确认保护）**：`chapters:write`（新建/更新章节）、`characters:write`（新建/更新角色）、`world:write`（新建/更新世界观设定）。所有写请求在宿主侧必须先弹出**写操作确认弹窗**（清晰展示操作类型、目标名称及内容变更摘要），经用户点击确认后才调用后端写入接口；后端二次校验作品 `content.edit` 权限与并发修订，并在修改章节正文前自动保留章节历史版本快照。
  - **宿主 AI 文本代调用**：`ai:invoke`。插件发起文本生成请求时，由宿主校验 `ai.use`（作品内）或当前用户默认文本模型配置，支持在宿主栏或请求参数中选用用户已配模型，调用结果返回插件并完整纳入平台 `ai_usage_calls` 用量统计与配额/预算控制。
  - **插件专属 KV 存储**：`kv:read`、`kv:write`。支持按作品（`scope="project"`）和按用户（`scope="user"`）隔离的 JSON KV 读写、列举与删除，带单值与单插件容量上限；作品级 KV 自动纳入单书备份导入/导出（`project_transfer`）。
  - **动态设置读取**：`settings:read`（复用 `feature_plugin_settings` 与 `/admin/plugins/:pluginId/settings` 管理页，支持公开字段下发）。

### R6. 开发者文档与参考示例
- 在 `/developers` 开发者文档中补充社区插件开发指南（`plugin.json` 规范、GitHub 发布与 `registry.json` 格式、Host SDK RPC 协议与权限列表），并保持 `test_plugin_docs_consistency.py` 全部门禁通过。
- 提供一个轻量级参考示例插件源码（含 `plugin.json` + 静态页面调用读/写/AI/KV 的完整演示），供测试与社区作者参考。

## Acceptance Criteria

- [ ] **权限门禁**：普通用户与只读管理员（仅 `plugins.read`）无法添加/修改/删除 GitHub 源，也无法安装、更新、启停或卸载社区插件（后端返回 403，前端禁用/隐藏写操作）。
- [ ] **GitHub 源索引与直装**：管理员可添加 GitHub `registry.json` 源并刷新展示插件列表、一键安装；也可直接输入 `owner/repo`（含指定 Tag/分支和可选加密 Token）完成安装；非法 URL、越权重定向、路径穿越/超限 zip、冲突插件 ID 均被拒绝且不泄露 Token。
- [ ] **运行时热生效**：安装并启用社区插件后，无需重启后端或重编译前端，其他会话与多实例在配置刷新后即可在全局/作品侧栏看到入口并打开沙箱页面；停用或卸载后入口立即消失，直接访问静态 bundle 与 Host API 返回 403/404。
- [ ] **沙箱隔离**：社区插件运行在无 `allow-same-origin` 的 `iframe` 中，响应头包含严格 CSP（默认 `connect-src 'none'`），无法访问父窗口 DOM 或主站 Cookie/JWT。
- [ ] **Host SDK 读写与 AI 代调用**：插件通过 `postMessage` RPC 成功读取作品/章节/设定、读写插件 KV、读取动态设置；发起写章节或写设定时宿主强制弹出确认弹窗，拒绝则不写入，确认后写入成功且章节修改自动生成历史版本；发起 AI 代调用成功复用当前用户模型并写入 `ai_usage_calls`。
- [ ] **卸载与数据清理**：默认卸载保留 `community_plugin_kv` 与 `feature_plugin_settings`，重装同 ID 插件后历史 KV 与设置可恢复；勾选「同时彻底清除插件数据」卸载后，对应 KV 与设置行被彻底删除。
- [ ] **备份与迁移一致性**：迁移 `0092` 支持 SQLite 与 PostgreSQL 升级及安全降级；`sqlite_restore.py` 校验 `revision >= 92` 新增表完整性；作品级 `community_plugin_kv` 完整纳入单书导出/导入并通过 `test_project_transfer.py` 反射与往返测试。
- [ ] **质量门禁**：后端 pytest、ruff，前端 vitest、typecheck、eslint、build 全部通过。

## Out of Scope

- L3 远程后端服务代理、独立插件容器编排、社区插件注册服务端后台任务处理器（`TaskHandler`）或直接挂载 FastAPI 路由（清单保留扩展字段）。
- 社区插件随包导入 Skill / 提示词模板 / 写作风格资产。
- 作者在作品维度独立开关全站已启用的社区插件。
- 在 FastAPI 进程内通过 `importlib` 执行第三方 Python 代码，或允许社区插件修改主库 Alembic 迁移链。

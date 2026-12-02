# 内置功能插件与沙箱社区插件

内置插件随应用版本发布，可接入 Python 服务和任务引擎；社区插件是运行时安装的 L2 静态页面，只能经宿主的受控 RPC 访问创作数据。两者共用管理权限与声明式设置，社区插件不注册 Python 路由、任务处理器或数据库迁移。

## 登记

内置模块随应用版本发布。后端在 `app/plugins/builtins.py` 的 `REGISTERED` 中登记 `PluginManifest`。每份清单提供标识、名称、简介、版本、API 路由、任务处理器、作品备份规则、上传限制与项目智能体白名单工具。应用启动时构建注册表，并校验以下边界。

| 字段 | 约束 |
| --- | --- |
| 标识 | 匹配 `[a-z][a-z0-9_]{1,31}`，在整个应用中唯一 |
| 路由 | 挂在 `/plugins/{id}` 或其子路径，路径段精确匹配插件标识 |
| 任务类型 | 使用插件标识加点号作为前缀，注册时拒绝与核心或其他处理器重名的类型 |
| 智能体工具 | `agent_tools` 中每个 `Tool.name` 必须以 `{id}_` 为前缀且全局唯一 |

注册错误必须在应用装配时指出冲突项。测试将示例清单注入应用，生产登记表仅收录随版本发布的插件。空登记表是受支持的安装状态。

## 持久状态与数据范围

`0080` 新增 `feature_plugin_states`，以 `plugin_id` 作主键，记录 `enabled`、正整数 `revision`、`updated_at` 和 `last_operation_id`。没有记录时对外返回停用、修订号 0。管理列表和公开配置都基于应用已登记的标识生成。共享数据库的任一实例提交开关后，其他实例的下一次请求就应读到持久值。

停用保留模块的业务数据。整库快照收录开关，单书备份只处理作品数据。[整库备份](./admin-backups.md)

### 从 0080 降级到 0079

迁移在数据库写锁内检查兼容性。出现下列任一情况时终止降级并保留数据：

- 操作日志中有 `feature_plugin.enable` 或 `feature_plugin.disable`。
- 角色创建、更新或删除的审计摘要中含 `plugins.read` 或 `plugins.update`，包括授权已撤销但历史日志仍引用这些权限的情况。
- 超级管理员角色以外的角色仍持有上述任一权限。
- `feature_plugin_states` 中仍有状态行，即使当前已停用或启停日志已清理，降级也会丢失修订号。
- `tasks.kind` 或 `task.cancel_request` 审计摘要的 `task_kind` 含 0079 无法读取的类型。审计允许旧版已支持的 `unknown`。

这些检查通过后，迁移从超级管理员角色移除两项权限、推进角色修订号与全站授权修订号，并删除插件状态表。降级前应保存整库快照。遇到审计记录阻塞时，保留快照并核对需要回退的版本，避免删除历史来绕过检查。

## 作品备份和外键归属

- 在清单的 `transfer_rules` 按外键依赖顺序登记 `app.services.project_transfer.rules.TableRule`。表名使用插件标识加下划线前缀，与 ORM 模型一致且全局唯一。`not_exported` 为排除的表记录原因。
- `transfer_catalog()` 返回当前应用的规则。离线导入和导出使用安装的内置清单。停用开关只影响创作入口。
- `transfer_validator(tables)` 在导入时核对跨行约束，例如角色默认造型与分镜素材同剧。`transfer_snapshot(db, project_id)` 用于出包前后复核数据；期间发生变化则返回冲突，用户可重试。
- `transfer_notice(db, project_id)` 可在有权导出本书的用户打开备份窗口时，按本书实际数据返回一条排除项说明或 `None`。作品备份对已登记且停用的插件同样展示说明。
- 核心实体被删除时，按已登记的可空外键和作品过滤条件核对归属。删除来源章节时可保留本书剧集，解除小说角色或地点关联时可保留本书素材。发现跨作品引用须拒绝操作。

## 管理接口

| 请求 | 权限 | 成功响应 |
| --- | --- | --- |
| `GET /api/v1/admin/plugins` | `plugins.read` | `{items: [...]}`，按登记顺序返回 |
| `PATCH /api/v1/admin/plugins/{plugin_id}`，提交 `{revision, enabled}` | `plugins.update` | 当前插件的最新状态 |

管理项包括 `id`、`name`、`description`、`version`、`enabled`、`revision`、`updated_at`。管理响应和公开配置采用 `Cache-Control: no-store`。PATCH 严格校验布尔值、修订号与字段集合，权限写屏障内检查修订号。只有状态实际改变才推进修订号并写 `feature_plugin.enable` 或 `feature_plugin.disable` 审计，与状态变更同事务提交。

## 请求和后台任务

- 挂载插件路由时统一核验启用状态。模块自己的作品授权和数据归属检查在其业务入口继续执行。
- 公开 `GET /api/v1/auth/config` 的 `enabled_plugins` 仅返回已登记且已启用的标识。服务端分别在请求、新建任务、重试、继续、领取执行、关联媒体读取及项目智能体工具解析（`list_tools_for_db` / `get_tool_for_db`）时核对持久开关。
- 插件提供的项目智能体工具应在预览和执行内再次校验 `plugin_state.require_enabled` 与 `ctx.project_id` 归属；停用插件后不仅不再暴露工具清单，待确认的旧提案在确认路径也会因 `get_tool_for_db` 返回 `None` 被拒绝。
- 停用时在同一事务为该插件排队、运行和暂停任务的当前执行轮次登记取消，复用 `AdminCancellationDrain`。执行者在后续事件或调度扫描时检查取消，沿原路径收尾并释放资源。快速重新启用也不会清除旧轮次的取消意图。插件处理器的 `on_abort` 必须支持对暂停轮次重复调用时安全回退。
- 按注册表的精确类型识别任务归属。标识允许下划线，直接将标识拼入 SQL `LIKE` 会误取消名称相近的插件任务。

### 任务终态与多批订阅

处理器若声明 `atomic_finalization = True`，所有业务写入必须与成功终态共用一个事务。提交前的权限复核失败应回滚该事务，由任务引擎在原执行身份下记失败并释放资源。需要在协作者订阅中推进断点的处理器可实现 `checkpoint_successor(original, later)`。核心核对执行身份、模型、可见性及游标；处理器还须证明输入材料相同并且已完成批次只追加。短剧分镜用两批真实 SSE 订阅覆盖这一契约。

需为任务预留业务记录时，可实现 `bind_queued(db, task)`，在受理事务中将记录绑定到已分配的任务 ID。可选的 `finalize_failure(db, task)` 在赢得失败终态更新后的同一事务清理预留记录及未关联媒体。两个钩子均由引擎提交事务。插件处理器声明 `admission_model_type = "image"` 时，重试必须核对原受理图片配置与授权；未声明时沿用文本模型。造型图的失败、取消与重试回归见 `test_drama_image_task.py`。

## 错误与回归断言

| 场景 | 预期 |
| --- | --- |
| 新登记的插件尚未启用 | 访问插件接口或新建该插件任务得到 403，原因码为 `plugin_disabled` |
| 只读管理员尝试修改开关 | 403，状态和修订号保持原值 |
| 修改未登记插件或提交格式错误 | 分别返回 404、422 |
| 两位管理员基于同一修订号提交不同变更 | 首次成功更新之后，旧修订号得到 409 `stale_revision` |
| 一个任务运行，另一个排队，此时停用 | 两者均取消，既有业务数据在重新启用后仍可读取 |
| A、B 两个应用共用数据库 | 在 A 启用或停用后，B 紧接着的访问按新状态处理 |
| 无登记项 | 列表和公开标识为空，核心任务、MCP 和作者常用入口照常工作 |

## 场景：上传限制、任务定位与本地制作

### 1. 范围

插件通过清单和 handler 声明上传、任务定位与非 AI 制作能力，核心不写具体插件名称的分支。

### 2. 签名

`PluginManifest.upload_limits: tuple[tuple[str, str, int, str], ...]` 的每项是 `(method, path_template, max_bytes, detail)`。可选 handler `scope_out(task) -> dict[str, int] | None` 对应通用响应 `TaskOut.plugin_scope`。`PluginManifest.agent_tools: tuple[Any, ...]` 登记由插件贡献给项目智能体的 `Tool` 列表（可通过 `Tool.extra_id_keys` 声明由插件工具自行校验的插件域 `*_id`/`*_ids` 字段）。

### 3. 契约

上传模板从 `/plugins/{id}/` 开始，只允许普通路径段和 `{参数名}`。注册表校验后编译并加 `/api/v1`，应用将其并入核心请求体限制，先于 multipart 解析；空登记表不改变核心规则。任务定位只接纳当前注册 handler 返回的 1 至 16 项对象，键匹配 `[a-z][a-z0-9_]{0,62}_id`，值为不含 bool 的有界正整数。原任务输入、模型配置及内部授权不随定位响应泄露。

非 AI 作品任务可声明 `non_ai_admission=True`，同时必须支持原执行身份与协作执行。handler 在作品写锁内取得原编辑邀请，生成内部绑定；中央受理再次核对 `content.edit`，执行时冻结作者与邀请轮次。无模型不能成为绕过协作权限的理由，也不能为了排队而借用任意文本模型。内部 `_local_media` 与模型绑定一样禁止客户端提交、不进入公开投影。

### 4. 校验与错误

上传模板跨前缀、带正则分支、重复规则或非法方法在装配时拒绝。超限请求解析前返回 400（`UploadLimitMiddleware`）。未知 handler、无定位钩子、损坏定位或钩子异常只返回 `plugin_scope:null`，不阻断历史任务读取。协作邀请失效、作者变化或伪造内部绑定须在写入前拒绝。

### 5. 示例

正常：插件声明 `("POST", "/plugins/example/files/{id}/upload", 1024, "文件过大")`。基本：无上传规则的插件无需修改核心规则。错误：使用 `/plugins/other/...` 或 `.*|...` 正则越界。

### 6. 回归

`test_plugin_upload_limits.py` 验证解析前限流、空清单与越界模板。`test_feature_plugins_registry.py` 验证安全定位、未知和损坏输入。`test_plugin_docs_consistency.py` 核对 `/developers` 插件开发文档（`frontend/src/components/developerDocs/pluginContent.ts`）与 `PluginManifest` 字段及引用路径一致，增改 `PluginManifest` 字段或新增接入点须同步更新该文档。业务插件的 HTTP 任务回归应覆盖无模型编辑者、查看者拒绝与原邀请绑定。

### 7. 易错方式

错误：给核心 `TaskOut` 添加某个插件的剧／集字段，再在核心按该插件名前缀解析输入。正确：通用 `plugin_scope` 由该插件的 handler 投影，前端同时核对任务类型与作用域后恢复连接。

## 场景：功能插件动态设置

### 1. 范围与触发

迁移 `0091` 新增独立表 `feature_plugin_settings`（与启停状态 `feature_plugin_states` 解耦各自维护 `revision`），允许任意内置插件通过清单声明动态业务参数，并经统一的管理读写接口、运行时只读接口和后端 Python API 暴露。停用插件保留已保存设置；未启用插件也允许管理员预先配置。

### 2. 签名

- 清单字段：`PluginManifest.settings_schema: PluginSettingsSchema | None = None`（由 `app.plugins.settings_schema` 提供 `PluginSettingGroup`、`PluginSettingField`、`PluginSettingOption`、`PluginSettingsSchema`，支持 `integer`/`boolean`/`string`/`select` 及跨字段 `validator`）。
- 后端内部读取：`await app.plugins.settings.get_values(db, plugin_id) -> dict[str, Any]`（无进程内缓存，主键点查保证多实例强一致）。
- 数据库表：`feature_plugin_settings(plugin_id PK, values JSON, revision >= 1, updated_at, last_operation_id)`，仅持久化相对默认值的稀疏覆盖项。
- 整库备份校验：`sqlite_restore.py` 对 `revision >= 91` 校验 `feature_plugin_settings` 表与列完整性。

### 3. 接口与契约

所有管理与运行时设置响应均经 `PluginScope` 与路由响应头带 `Cache-Control: no-store`。

| 接口 | 权限 / 门禁 | 契约 |
| --- | --- | --- |
| `GET /api/v1/admin/plugins` | `plugins.read` | `PluginStateOut` 包含 `has_settings: bool` |
| `GET /api/v1/admin/plugins/{plugin_id}/settings` | `plugins.read` | 返回 `plugin_id`、`plugin_name`、`plugin_version`、`revision`、`updated_at`、`groups`、`items`（含 `default_value`、`value`、`overridden` 与范围约束） |
| `PATCH /api/v1/admin/plugins/{plugin_id}/settings` | `plugins.update` | 请求 `{revision, changes}`（`null` 表示恢复默认）；在授权写屏障与行锁内校验修订号与字段/跨字段约束；无实质变更不推进修订号；变更同事务写 `feature_plugin.settings_update` 审计日志（摘要 `plugin_settings_changes` 有界记录前后值与恢复标记） |
| `GET /api/v1/plugins/{plugin_id}/settings` | `CurrentUser` + 插件已启用 | 仅下发 `public=True` 字段的 `{plugin_id, revision, values}`；未声明设置的已启用插件返回空 `values` |

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 插件私自注册 `/plugins/{id}/settings` 路由或 Schema 非法（如 `bool` 冒充 `int`、默认值未过跨字段校验） | 启动装配阶段 `PluginRegistry` 直接拒绝（`ValueError`） |
| 未登记插件 / 未声明设置的插件访问管理设置接口 | 返回 `404`（后者带 `code="plugin_settings_not_supported"`） |
| 只读管理员修改设置 / 停用插件访问运行时设置接口 | 返回 `403`（后者带 `code="plugin_disabled"`） |
| 携带过期 `revision` 提交 `PATCH` | 返回 `409`（`code="stale_revision"`） |
| 提交未知字段、类型不匹配、越界或跨字段校验失败 | 返回 `400`/`422` 并返回中文原因 |
| 尝试降级 `0091 → 0090` 时仍有设置行、`feature_plugin.settings_update` 审计日志或超出 `2~30` 秒的短剧分镜 | 写锁内终止降级并保留数据 |

### 5. 正常、基本与异常示例

- 正常：管理员将 `drama` 的 `max_canvases_per_series` 从 `10` 更新为 `25`，提交 `null` 恢复默认，另一实例下一次请求立即可见；
- 基本：未声明 `settings_schema` 的插件 `has_settings=false`，运行时读取返回 `values={}`；
- 异常：给 `integer` 字段提交 `true` 或 `"10"` 必须严格拒绝；`public=False` 字段不得出现在 `/api/v1/plugins/{id}/settings` 响应中。

### 6. 必需测试

`test_feature_plugin_settings.py`（装配校验、读写、403/404/409、跨字段校验、空变更幂等、审计、`public=False` 隔离、跨进程即时可见）、`test_feature_plugins_migration.py`（`0091` 升级与安全降级阻断）、`test_plugin_docs_consistency.py`（清单字段与 `/developers` 文档一致）。

### 7. 易错与正确方式

- 错误：把设置存在进程内全局缓存，或直接复用 `feature_plugin_states.revision` 与启停共用版本号。
- 正确：独立表 `feature_plugin_settings` 仅存稀疏覆盖并按请求直读数据库；在 `audit_writer.py` 中对非设置动作剔除空 `plugin_settings_changes` 以保持 `0091` 降级兼容。

## 社区插件数据、清单与安装管理

### 数据与迁移（Slice 1）

- `0092_community_plugins.py` 的前驱为 `0091`，建立 `community_plugin_sources`、`community_plugins`、`community_plugin_kv`。源的 `(repo, branch, index_path)` 唯一，源与安装记录的 `revision >= 1`；删除源将安装记录的 `source_id` 置空，不卸载插件。
- KV 的 `plugin_id` 刻意不关联安装表外键，以便卸载保留。检查约束要求作品作用域仅有 `project_id`、用户作用域仅有 `user_id`；两个作用域各有带 SQLite/PostgreSQL 条件的部分唯一索引。作品／用户删除时级联清理相应 KV。
- `sqlite_restore.py` 对数据库版本 `>= 92` 核验三表及关键列。单书格式为 `VERSION = 24`、`APP_SCHEMA = "0092"`，通过 `project_transfer/registry.py` 登记作品级 KV，重映射作品 ID；兼容 v1–v23 缺省空表。用户级 KV、安装源、凭据与全站设置不随单书导出。
- `downgrade()` 先获取 SQLite 写锁或 PostgreSQL 表锁，三张新表非空或存在 `community_plugin.*` 审计时拒绝降级，不能靠删历史绕过数据保护。

### 清单与市场索引

`app/community_plugins/manifest.py` 的 `parse_plugin_manifest`、`parse_registry` 是外部 JSON 唯一入口：拒绝额外字段、重复 JSON 键、类型混用与重复权限。`plugin.json` 字段为 `schema_version/id/name/description/version/author/homepage/runtime/remote/entry/pages/permissions/csp_connect_src/settings_schema`；`schema_version=1`、`runtime="sandbox_iframe"`、`remote=null`，标识匹配 `[a-z][a-z0-9_]{1,31}` 且不得与内置插件冲突。

- `pages` 含 `global` / `project` 数组；每项为 `{path,entry,nav?}`，路径首段为插件 ID，跨两个作用域也不得重复。`nav` 含 `group/label/icon`，图标只允许 `appstore/chart/book/bulb/tool/edit/cluster/compass/file/robot`。路径只能是安全相对路径，拒绝绝对路径、空段、`.`、`..`、反斜杠及 URL 查询／片段。
- `permissions` 限于七类领域读取（`project/chapters/characters/world/outlines/organizations/relationships:read`）、三类写入（`chapters/characters/world:write`）、`kv:read`、`kv:write`、`settings:read` 和 `ai:invoke`。具体动作还需当前用户作品授权。
- `settings_schema` 复用 `PluginSettingsSchema` 的声明式 `groups/fields`，支持四种字段类型及 `public`，JSON 不允许携带 Python validator。私有字段不能经运行时设置或 SDK 返回。
- `registry.json` 为 `{schema_version:1,name,plugins:[...]}`；条目为 `{id,name,description,version,author,repo,ref?,asset_name?,sha256?,permissions,tags}`，ID 在源内唯一；`repo` 规范化为 GitHub `owner/repo`，`asset_name` 必须为 ZIP 文件名，`sha256` 若提供须为 64 位十六进制并与下载包一致。
- 包根目录或单层顶目录必须包含 `plugin.json` 与所有声明的入口。GitHub 单仓库安装优先指定 Tag／最新 Release 的 ZIP 资产，找不到适用资产才回退源码归档；不能依赖在多层源码目录中递归发现清单。发布示例见 `docs/examples/community-plugin-sample/README.md`。

### 管理接口（Slice 2）

下表路径均相对 `/api/v1/admin/community-plugins`：

| 方法与路径 | 请求与行为 |
| --- | --- |
| `GET /sources`、`GET ""` | 分别返回源／已安装插件的 `{items:[...]}`，需要 `plugins.read` |
| `POST /sources` | `{name,repo,branch?,index_path?,enabled?,token?}`；新增后通过同步单独拉取目录 |
| `PATCH /sources/{id}` | `{revision,...changes}`，Token 省略保持，空串或 `null` 清空 |
| `DELETE /sources/{id}?revision=...` | 删除源，保留已安装插件 |
| `POST /sources/{id}/sync` | `{revision}`，解析并保存索引缓存 |
| `POST /install` | `{source_id,entry_id,enable_after_install?}` 或 `{github_repo,github_ref?,token?,enable_after_install?}`；默认不启用 |
| `POST /{id}/update` | `{revision,github_ref?,token?}`，支持绑定源最新条目或指定 Ref |
| `PATCH /{id}` | `{revision,enabled}` |
| `DELETE /{id}?revision=...&purge_data=false` | 默认保留 KV／设置，显式 `true` 才清空 |

除 GET 外均需要 `plugins.update`；设置继续复用 `GET/PATCH /api/v1/admin/plugins/{id}/settings`，不另建社区设置接口。

- 外部静态插件的管理逻辑独立放在 `app/community_plugins/`；清单与市场索引由 `manifest.py` 严格解析。社区插件不进入内置 `PluginRegistry`，安装时必须拒绝内置标识冲突。首版只接收 `sandbox_iframe`，`remote` 只能为 `null`。
- `create_app(community_plugin_github=...)` 和 `app.state.community_plugin_github` 是 GitHub Fetcher 注入点。官方白名单为 `github.com/api.github.com/raw.githubusercontent.com/codeload.github.com/objects.githubusercontent.com/release-assets.githubusercontent.com`（六个精确主机名）；每一跳都检查白名单与 SSRF 护栏，最多三跳，跨主机永久剥离 `Authorization`；错误和日志不带 Token 或远端原文。
- 管理路由前缀为 `/api/v1/admin/community-plugins`，所有响应带 `Cache-Control: no-store`；读取与写入分别要求 `plugins.read` / `plugins.update`。请求拒绝额外字段，已有记录写入核对正整数 `revision`，冲突返回 `409 stale_revision`。源同步提交 `{revision}`；源删除使用 query `revision`；插件卸载使用 query `revision` 与默认 `false` 的 `purge_data`。
- 所有写入口先通过 `authz.require(..., write=True)`；下载与线程解包前回滚释放数据库事务，完成后在短事务内重新授权、锁定并复核修订号。审计上下文覆盖下载及校验失败，但网络等待期间不得持有数据库事务。社区动作沿用 `0092` 的动作/目标对应关系和摘要白名单，仅写合法字段名或有界计数，不记录仓库、清单或凭据。
- ZIP 上限为 20MB、解压后 50MB、500 个条目，拒绝危险路径及符号链接。先在 `.staging/{uuid}` 校验清单与所有入口，短写事务内原子发布到 `{MEDIA_DIR}/community_plugins/{id}/{version}-{sha256[:12]}`。失败清理新建目录，提交后最佳努力清理旧目录；清理与发布共用写屏障并复核目录未被当前安装记录引用，复用相同包时不能删除活跃目录。
- 源 Token 使用 `SecretCipher` 加密，对外仅暴露 `has_token`；更新时省略保持，空串或 `null` 清空。同步失败原子记录安全 `last_error`、新修订号及失败审计。CSP 外连地址先校验公网 HTTPS origin 语法，安装时在事务外逐项复核 DNS/SSRF。
- 默认卸载只删除安装记录与静态目录，保留 `community_plugin_kv` 和 `feature_plugin_settings`；`purge_data=true` 在同一事务清除两者。设置模块按请求解析已安装社区插件的 `settings_schema`，管理员可在停用时配置，运行时设置读取仍要求启用；写设置与安装更新、卸载共享安装行锁。
- 管理专项回归为 `tests/test_community_plugins_admin.py` 与 `test_community_plugins_audit.py`；数据库与导出契约由 `test_community_plugins_migration.py`、`test_project_transfer.py` 验证。

## 场景：社区插件后端运行时（Slice 3）

### 1. 范围

`app/community_plugins/{bundle_service,kv_service,host_service}.py` 提供静态包、插件 KV 与 Host 领域接口。所有入口通过 `installer_service.require_runtime_plugin` 按请求重读安装行、启停和清单权限。公开 schema 放在纯 Pydantic 叶模块 `schemas/community_plugin_public.py`，供 `schemas.auth` 与清单解析共用；不得让公开认证配置加载插件注册表或服务，避免 `Settings → auth schema → 插件注册表 → Settings` 循环导入。

### 2. 接口

- `GET /api/v1/auth/config` 的 `community_plugins` 仅含已安装且启用的插件，每项严格包含 `id/name/description/version/pages/permissions/has_settings`。
- `POST /api/v1/community-plugins/{id}/launch` 接收 `{project_id?, page_path?}`，返回 `plugin_id/version/launch_url/permissions/csp_connect_src/has_settings/project_capabilities`。全局能力为 `null`；作品能力仅含 `can_read/can_edit_content/can_use_ai`。
- `GET /api/v1/community-plugins/bundle/{token}/{asset_path:path}` 独立于登录 Cookie，其他运行时接口均要求 `CurrentUser`。
- KV 使用 `GET /{id}/kv`、`GET/PUT/DELETE /{id}/kv/{key}`，query 必填 `scope=project|user`，作品作用域另传 `project_id`。PUT body 为 `{value: <JSON>}`，必须有字段且允许显式 `null`；单项返回 `{key,value}`、列举返回 `{items:[...]}`、删除返回 204。
- `POST /{id}/host/read` 与 `/host/write` 接收 `{action,project_id,params:{...}}`；读取章节及更新章节的目标字段为 `params.chapter_id`，更新角色／世界观使用 `params.id`，业务字段直接位于 `params`。
- `POST /{id}/host/ai/complete` 接收 `{messages,project_id?,ai_config_id?,temperature?,max_tokens?}`，返回 `{text,usage:{input_tokens,output_tokens,cached_input_tokens}}`，供应商未报告的用量保留 `null`。

### 3. 安全与事务契约

- Bundle 的 HMAC 密钥为 `hmac.digest(settings.jwt_secret.encode(), b"ainovel/community-plugin-bundle/v1", "sha256")`，令牌绑定 `plugin_id/version/package_sha256/exp`，TTL 1800 秒，以 `compare_digest` 校验。文件读取前后均重读数据库检查启停及版本；`safe_relative_path`、规范路径包含校验和逐层 `openat(O_NOFOLLOW)` 一起拒绝越界、目录与文件符号链接。阻塞文件读取放在线程中，返回已经读取的字节，避免异步文件响应再次打开路径。
- 静态包 CSP 为 `default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`。清单有外连白名单时仅用其 origins 替换 `connect-src 'none'`。
- 静态包响应固定 `Access-Control-Allow-Origin: *`、无 `Access-Control-Allow-Credentials`，并有 `nosniff`、`no-referrer`、`no-store`。`BundleResponseHeaders` 必须注册在全站 CORS 外层，防止全站配置覆盖此契约；其他运行时路由不因此获得通配源。所有运行时响应（含错误）均禁缓存。
- KV 每次按 `kv:read`／`kv:write` 检查权限。作品读／写分别需要 `content.read`／`content.edit`，存 `user_id=NULL`；用户作用域禁止 `project_id`，绑定登录用户。键匹配 `^[A-Za-z0-9_.:-]{1,128}$`；紧凑 JSON 的 UTF-8 大小单值不超过 65536 字节，同插件同作用域目标不超过 200 键或 2097152 字节。统计、覆盖、首次插入与删除均在授权写屏障和用户／项目锁内执行，配额扣除被覆盖值的旧大小。
- Host 读支持 `project.get`、`chapters.list/get`、`characters.list`、`world.list`、`outlines.list`、`organizations.list`、`relationships.list`，按动作检查对应清单权限及作品 `content.read`，使用显式领域投影。
- Host 写支持章节、角色、世界观各自的 `create/update`，要求对应清单权限及作品 `content.edit`，沿核心锁序取得写屏障后再次核验插件。复用 `chapter_service` 和 `story_service(manage=True)`。章节正文更新须传 `params.expected_content_revision`；检查旧修订号后先写 `baseline` 旧稿快照，再由核心更新与审计同事务提交，防止 `record_manual` 的十分钟合并吞掉旧稿。失败整体回滚，不留下孤立快照。网页宿主必须先展示逐次写确认，拒绝返回 RPC `user_rejected` 且不请求后端；后端始终独立检查授权与修订号，不能将前端确认当作后端鉴权。
- AI 需要 `ai:invoke`；作品内通过 `ai.use`、`resolve_project_model(...,"text")` 与现有协作发送守卫，全局仅解析本人文本配置并经 `build_provider` 的 SSRF 护栏。消息 1–20 条、role 仅 `system/user/assistant`，总字符不超过 `min(settings.context_char_budget*2,48000)` 且遵守所选模型上下文；温度 0–2、输出 token 1–8192。
- AI 复用 `record_operation/observed_stream`，每次调用写 `ai_usage_calls.kind="community_plugin.ai"`，该字段是字符串，无须枚举或迁移。发送前通过 `quota_service.task_limits`，将现有任务占用及其他同步插件 pending 调用计入账号并发配额，排除自身预留。使用已有价格及预算查询检查同币种账号预算，作者付费时另查作品预算；缺价沿用平台缺价语义。网络等待前释放请求事务，真实发送时复核认证／插件／模型；租约关闭后再写用量，成功回包时不重复消耗额度检查。

### 4. 错误矩阵

| 条件 | 结果 |
| --- | --- |
| 未安装、已卸载、不可见作品或跨作品目标 | 404 |
| 已停用／缺清单权限 | 403 `plugin_disabled`／`plugin_permission_denied` |
| Bundle 签名无效、过期、版本或包哈希变化 | 403 `plugin_bundle_token_invalid` |
| 不安全静态路径或符号链接 | 404 |
| KV 值或配额超限、错误作用域组合 | 400；query 类型或 scope 非法为 422 |
| 查看者写入／AI | 403；章节旧修订号为 409 |
| AI 并发配额耗尽／同币种预算不足 | 409 `quota_exceeded`／400 `budget_exceeded` |

### 5. 正常、基本与异常示例

正常：作品编辑者用已声明 `chapters:write` 的插件携带当前修订号更新正文，旧正文保留在历史版本中。基本：用户作用域保存 `{value:null}` 后读取仍得到 `null`。异常：停用插件后访问尚未过期的 Bundle 或调用 KV／Host 立即拒绝。

### 6. 专项验证

`tests/test_community_plugins_runtime.py` 覆盖公开字段、启动页面与能力、HTML/JS/CSS、精确 CSP/CORS、令牌与实时失效、路径和符号链接、KV 隔离／配额／竞态、八读六写、旧稿快照与 CAS，以及 FakeLLM 的全局／作品调用、失败计量、配额、预算和在途停用。

### 7. 易错与正确方式

错误：直接把安装 ORM 或整份清单返回公开配置、将静态包交给携带登录 Cookie 的路由、先检查路径再用异步文件响应重新打开、更新后才尝试补旧稿版本。正确：公开字段白名单、短期签名加实时数据库检查、逐层无符号链接打开并返回字节、旧稿快照与核心更新共用事务。

## 参考示例与文档门禁（Slice 6）

- 真实样例位于 `docs/examples/community-plugin-sample/`，包含社区清单、市场索引、静态页、零依赖客户端 SDK 与发布 README。示例必须展示作品／章节读取、公开设置、KV、宿主写确认与 AI 代调用；协议以前端 `communityHostSdk.ts` 为准，详见[前端功能插件规范](../frontend/feature-plugins.md)。
- `test_community_plugin_sample.py` 必须读取该目录真实文件，用 `parse_registry` 解析索引，将目录打 ZIP 后经安装、启用、`launch`、Bundle HTTP 加载验证入口和 SDK，不能以另造内存清单替代活样本。
- `/developers` 的内置 `PluginManifest` 字段标记、前端 `satisfies`、引用路径与短剧走读门禁继续由 `test_plugin_docs_consistency.py` 保证；社区指南同时覆盖 `CommunityPluginManifest`、RPC 与 GitHub 发布，新增字段／方法时须同步。
- 最终范围门禁：`uv run ruff check .` 与 `uv run pytest -n 4 --dist loadfile tests/test_plugin_docs_consistency.py tests/test_community_plugins_migration.py tests/test_community_plugins_audit.py tests/test_community_plugins_admin.py tests/test_community_plugins_runtime.py tests/test_community_plugin_sample.py`；前端执行 `npx tsc --noEmit && npm run lint && npm test && npm run build`。专项通过不等于后端全量或真实 GitHub／真实模型验证。

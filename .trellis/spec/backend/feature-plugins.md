# 内置功能插件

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

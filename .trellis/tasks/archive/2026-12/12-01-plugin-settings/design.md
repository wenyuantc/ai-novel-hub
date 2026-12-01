# 功能插件动态设置与短剧参数配置化：技术设计

> 需求文档：[prd.md](./prd.md)  
> 调研档案：[research/codebase-audit.md](./research/codebase-audit.md)

## 1. 架构概览与模块边界

```
PluginManifest.settings_schema (后端各插件声明)
        │
        ▼ 启动期装配校验（PluginRegistry）
┌──────────────────────────────────────────────────────────┐
│  核心插件设置服务  backend/app/plugins/settings.py        │
│  - Schema 解析、类型/范围/跨字段校验                      │
│  - 持久化覆盖读取与合并 (feature_plugin_settings 表)      │
│  - 乐观锁更新 + 授权写屏障 + 审计日志                     │
└───────┬──────────────────────────┬───────────────────────┘
        │                          │
        ▼ 管理接口                  ▼ 开放运行时只读接口 + 内部 Python API
/api/v1/admin/plugins/{id}/settings   /api/v1/plugins/{id}/settings
  (plugins.read / plugins.update)       (CurrentUser + require_enabled)
        │                                       │
        ▼                                       ▼
AdminPluginsPage -> AdminPluginSettingsPage    前端 usePluginSettings('drama')
(默认 Schema 自动渲染 / 支持插件自定义覆写)    短剧前端页面与画布消费动态限额
```

**边界原则**：
1. **核心不写具体插件分支**：`app/plugins/settings.py`、`admin_plugins.py`、`AdminPluginSettingsPage.tsx` 完全通过声明式 Schema 工作，零 `if plugin_id == "drama"` 硬编码。
2. **只存覆盖值（sparse overrides）**：数据库 `feature_plugin_settings.values` 仅记录管理员显式修改且不等于默认值的项；未配置或已恢复默认的项不入库，插件升级新增设置项自动以默认值生效。
3. **启停与设置独立版本**：插件启停状态留在 `feature_plugin_states`，插件参数设置存独立表 `feature_plugin_settings`，两者拥有各自 `revision`，互不引发误冲突，停用插件不丢设置。
4. **单书备份纯函数护栏与运行时业务限额分层**：每个整型字段同时声明 `default` 与 `[min_value, max_value]`（安全封顶）。Pydantic 静态请求模型和离线单书备份 `parse_backup` 使用安全封顶 `[min_value, max_value]` 做结构与防 DoS 护栏；运行时业务逻辑统一在持有 `AsyncSession` 的 service 层校验当前动态生效值。

---

## 2. 数据库模型与迁移 `0091`

### 2.1 新表 `feature_plugin_settings`

在 `backend/app/models/feature_plugins.py` 新增 `FeaturePluginSetting`（导出至 `backend/app/models/__init__.py`）：

| 列名 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `plugin_id` | `String(32)` | PK | 插件标识，与 `PluginManifest.id` 一致 |
| `values` | `JSON` | `NOT NULL` | 仅存被覆盖的键值对 `{key: value}`（JSON object） |
| `revision` | `Integer` | `NOT NULL`, `CheckConstraint("revision >= 1", name="ck_feature_plugin_settings_positive_revision")` | 乐观锁修订号，无记录时对外视作 `0` |
| `updated_at` | `DateTime(timezone=True)` | `NOT NULL` | 最近保存时间（UTC） |
| `last_operation_id` | `String(36)` | `NULL` | 关联审计操作 ID |

> 之所以不在 `feature_plugin_settings.plugin_id` 上建指向 `feature_plugin_states` 的外键，是因为新登记的插件在从未启用前 `feature_plugin_states` 里可能没有行，但管理员应可以在启用前预先配置好参数。

### 2.2 Alembic 迁移 `0091_feature_plugin_settings.py`

- `revision = "0091"`, `down_revision = "0090"`。
- `upgrade()`：创建 `feature_plugin_settings` 表。
- `downgrade()`：对齐 `0080` 安全降级模式——在数据库写锁内检查：
  1. `admin_audit_logs` 中无 `action = 'feature_plugin.settings_update'` 记录；
  2. `feature_plugin_settings` 表中无任何行。
  若存在任一记录则 `raise RuntimeError("已有功能插件设置数据或操作日志，请先备份并确认处置方式")`，否则删除 `feature_plugin_settings` 表。

### 2.3 整库备份兼容（`sqlite_restore.py`）

在 `backend/app/services/backups/sqlite_restore.py` 新增针对 `revision >= 91` 的一致性校验：
- `("feature_plugin_settings" in tables) != (int(revision) >= 91)` 时报错；
- 存在时校验必需列集合 `{"plugin_id", "values", "revision", "updated_at", "last_operation_id"}`。
- 不改动 `feature_plugin_states`（0080）校验，历史快照 100% 兼容。

---

## 3. 后端声明式设置协议

### 3.1 元数据数据结构（`backend/app/plugins/settings_schema.py`）

```python
SettingValueType = Literal["integer", "boolean", "string", "select"]

@dataclass(frozen=True)
class PluginSettingOption:
    value: str
    label: str

@dataclass(frozen=True)
class PluginSettingGroup:
    key: str          # [a-z][a-z0-9_]{0,31}
    label: str        # 中文分组标题
    description: str = ""

@dataclass(frozen=True)
class PluginSettingField:
    key: str          # [a-z][a-z0-9_]{0,63}，插件内唯一
    group: str        # 必须命中 groups 中的 key
    label: str        # 中文名称
    description: str  # 提示说明
    value_type: SettingValueType
    default: int | bool | str
    unit: str = ""
    min_value: int | None = None      # integer 必填且 >= 0
    max_value: int | None = None      # integer 必填且 >= min_value
    max_length: int | None = None     # string 可选
    options: tuple[PluginSettingOption, ...] = ()  # select 必填
    public: bool = True               # True 时允许经运行时只读接口向已登录用户下发

CrossValidator = Callable[[dict[str, Any]], str | None]  # 返回中文错误消息或 None

@dataclass(frozen=True)
class PluginSettingsSchema:
    groups: tuple[PluginSettingGroup, ...]
    fields: tuple[PluginSettingField, ...]
    validator: CrossValidator | None = None
```

### 3.2 `PluginManifest` 与 `PluginRegistry` 装配校验

- `PluginManifest`（`backend/app/plugins/manifest.py`）新增可选字段：
  ```python
  settings_schema: PluginSettingsSchema | None = None
  ```
- `PluginRegistry.__init__` 启动校验规则（非法配置在应用装配期立即 `ValueError` 失败）：
  - `groups` 非空且 `group.key` 唯一、匹配 `[a-z][a-z0-9_]{0,31}`；
  - `fields` 非空且 `field.key` 唯一、匹配 `[a-z][a-z0-9_]{0,63}`；每个 `field.group` 必须在 `groups` 中；
  - 类型一致性校验（严格区分 `bool` 与 `int`，防止 Python 中 `isinstance(True, int)` 陷阱）：
    - `integer`：`type(default) is int`、`min_value`/`max_value` 均为 int 且 `min_value <= default <= max_value`；
    - `boolean`：`type(default) is bool`；
    - `string`：`type(default) is str` 且满足 `max_length`；
    - `select`：`options` 非空、选项值唯一且 `default` 在选项值内；
  - 若提供 `validator`，用全部默认值试跑一次 `validator(defaults)`，必须返回 `None`（确保默认配置本身永远合法）。

---

## 4. 后端服务与 API 契约

### 4.1 审计日志扩展

- 后端 `backend/app/schemas/audit.py` 新增 action：`"feature_plugin.settings_update"`（复用 `target_type="feature_plugin"`）。
- 前端 `frontend/src/api/types.ts`、`frontend/src/api/auditLogs.ts` 同步增加 `'feature_plugin.settings_update': '更新功能插件设置'`。

### 4.2 核心设置服务（`backend/app/plugins/settings.py`）

- `def defaults_of(schema: PluginSettingsSchema) -> dict[str, Any]`
- `def merge_effective(schema: PluginSettingsSchema, raw_overrides: dict[str, Any] | None) -> tuple[dict[str, Any], dict[str, Any]]`
  - 容错处理数据库中可能因插件版本升级残留的未知 key 或不再合法的旧值（静默忽略并回退默认值，不阻断运行与页面打开），返回 `(effective_values, clean_overrides)`。
- `async def get_values(db: AsyncSession, plugin_id: str) -> dict[str, Any]`
  - 供插件后端业务调用的开放编程接口：读取 `FeaturePluginSetting` 并与 schema 默认值合并后返回完整字典。每次读数据库保证跨进程强一致（主键点查，微秒级开销）。
- `async def get_admin_settings(db: AsyncSession, plugin_id: str) -> PluginSettingsOut`
  - 插件不存在 → `404`；插件未声明 `settings_schema` → `404`（`code="plugin_settings_not_supported"`）。
  - 返回分组、各字段完整元数据 + `default_value` + `value` + `overridden` + `revision` + `updated_at`。
- `async def update_admin_settings(db: AsyncSession, actor: AuthenticatedActor, plugin_id: str, patch: PluginSettingsUpdate) -> PluginSettingsOut`
  - 顺序：
    1. `await authz.require(db, actor, "plugins.update", write=True)`（与其他管理员写接口一致的授权写屏障）；
    2. 校验插件存在且声明了 `settings_schema`；
    3. `db.get(FeaturePluginSetting, plugin_id, with_for_update=True, populate_existing=True)`；
    4. 比对 `patch.revision == (row.revision if row else 0)`，不一致抛 `ConflictError("插件设置已被其他管理员修改", extra={"code": "stale_revision"})`；
    5. 校验 `patch.changes`：
       - 拒绝未知 key（返回 `422` / `BadRequestError`）；
       - `value is None` → 移出覆盖字典（恢复默认）；
       - 非 `None` → 严格类型与上下限/枚举校验（拒绝 `bool` 当 `int` 等）；若值等于 `field.default`，同样从覆盖字典移除；
    6. 计算候选 `effective_values`，若 schema 有 `validator`，执行跨字段校验，不通过抛 `BadRequestError(detail)`；
    7. 若候选 `clean_overrides` 与当前已持久化的干净覆盖字典完全一致（无实质变更），直接返回投影，不递增 `revision`、不写无意义审计日志；
    8. 同事务写入/更新 `FeaturePluginSetting`（`revision = patch.revision + 1`）并经 `AuditOperation(db, actor.id, "feature_plugin.settings_update", "feature_plugin")` 记审计（`target_label=manifest.name`，`summary` 记录变更字段的新旧值与恢复默认标记）。
- `async def get_public_settings(db: AsyncSession, plugin_id: str) -> PluginPublicSettingsOut`
  - 校验插件已登记（未登记 `404`）+ `await plugin_state.require_enabled(db, plugin_id)`（停用 `403 plugin_disabled`）；
  - 未声明 `settings_schema` 时返回 `{ plugin_id, revision: 0, values: {} }`；
  - 否则仅筛选 `field.public is True` 的字段返回 `{ plugin_id, revision, values }`。

### 4.3 HTTP 接口清单

所有设置响应均设置 `Cache-Control: no-store`。

| 接口 | 权限/鉴权 | 请求/响应 |
| --- | --- | --- |
| `GET /api/v1/admin/plugins` | `plugins.read` | `PluginStateOut` 新增 `has_settings: bool` |
| `GET /api/v1/admin/plugins/{plugin_id}/settings` | `plugins.read` | `PluginSettingsOut`（`plugin_id`, `plugin_name`, `plugin_version`, `revision`, `updated_at`, `groups`, `items`） |
| `PATCH /api/v1/admin/plugins/{plugin_id}/settings` | `plugins.update` | 请求 `{ revision: int (>=0), changes: dict[str, int \| bool \| str \| None] }`；成功返回最新 `PluginSettingsOut` |
| `GET /api/v1/plugins/{plugin_id}/settings` | `CurrentUser` + 插件已启用 | `PluginPublicSettingsOut`（`plugin_id`, `revision`, `values`） |

> 路由注册位置：管理接口在 `backend/app/api/v1/admin_plugins.py`；运行时开放接口新增轻量路由 `backend/app/api/v1/plugin_settings.py`（挂 `/api/v1/plugins/{plugin_id}/settings`），核心统一路由、无具体插件硬编码。注意检查路由优先级：FastAPI 静态子路径 `/plugins/drama/...` 优先于带参数的 `/plugins/{plugin_id}/settings`，且 `drama` 自身没有任何 `/settings` 路由冲突；同时在 `PluginRegistry._check_router` 中明确禁止插件私自注册与 `/plugins/{id}/settings` 同路径的路由，防止冲突！

---

## 5. 短剧插件 18 项参数规格与切换方案

在 `backend/app/plugins/drama/settings.py` 统一定义：
- `DramaSettings`（frozen dataclass，字段带类型注解与默认值）
- `DRAMA_SETTINGS_SCHEMA: PluginSettingsSchema`（含跨字段校验：`shot_duration_min_seconds <= shot_duration_max_seconds`）
- `DRAMA_HARD_LIMITS`（从 Schema 自动派生的各字段安全封顶常量，供 Pydantic 静态护栏和单书备份 `transfer.py` / `canvas_transfer.py` 唯一引用，**单一真源**）
- `async def get_drama_settings(db: AsyncSession) -> DramaSettings`

### 5.1 参数规格全表（3 组 18 项）

| 分组 | 字段 Key | 中文标签 | 单位 | 默认值 | 安全范围（min ~ max） | 后端动态校验落点 | 前端动态消费落点 |
| --- | --- | --- | --- | ---: | --- | --- | --- |
| `series_story` 短剧与分镜 | `max_series_per_project` | 每部作品最多短剧数 | 部 | `20` | `1 ~ 200` | `services/episodes.py:create_series` | `pages/SeriesList.tsx`（如有上限提示/拦截） |
| `series_story` | `max_episodes_per_series` | 每部剧最多集数 | 集 | `200` | `1 ~ 2000` | `services/episodes.py:create_episode` | `pages/SeriesDetail.tsx` |
| `series_story` | `max_source_chapters_per_episode` | 每集最多关联来源章节数 | 章 | `20` | `1 ~ 200` | `services/episodes.py:_source_chapters` | `components/NewEpisode.tsx` |
| `series_story` | `max_episode_source_chars` | 单集原始内容最大字数 | 字 | `60000` | `1000 ~ 500000` | `services/episodes.py:create_episode/update_episode` | `components/NewEpisode.tsx`, `components/EpisodeText.tsx` |
| `series_story` | `max_shots_per_episode` | 每集最多分镜数 | 个 | `200` | `1 ~ 2000` | `services/shots.py:create_shot/replace_shots` | `components/ShotStep.tsx` |
| `series_story` | `shot_duration_min_seconds` | 分镜最小时长 | 秒 | `2` | `1 ~ 60` | `services/shots.py`, `services/canvas_storyboard.py` | `components/ShotInspector.tsx`, `canvas/CanvasScriptNode.tsx`, `canvas/NodeDetails.tsx` |
| `series_story` | `shot_duration_max_seconds` | 分镜最大时长 | 秒 | `30` | `1 ~ 300` | `services/shots.py`, `services/canvas_storyboard.py` | `components/ShotInspector.tsx`, `canvas/CanvasScriptNode.tsx`, `canvas/NodeDetails.tsx` |
| `assets_batch` 素材与批量任务 | `max_images_per_asset` | 每素材最多保留图片数 | 张 | `10` | `1 ~ 200` | `services/images.py`, `image_handler.py`, `services/canvas_writeback.py` | `assetBatch.ts`, `components/AssetPictures.tsx`, `components/BatchImages.tsx`, `components/LookPictures.tsx` |
| `assets_batch` | `max_videos_per_shot` | 每分镜最多保留视频版本数 | 个 | `10` | `1 ~ 200` | `services/videos.py`, `video_handler.py`, `services/canvas_writeback.py` | `components/VideoStep.tsx`, `components/VideoVersions.tsx` |
| `assets_batch` | `max_batch_image_targets` | 单次批量生图上限 | 项 | `30` | `1 ~ 200` | `services/task_start.py` / `image_handler.py` | `assetBatch.ts`, `components/BatchImages.tsx`, `components/AssetStep.tsx` |
| `assets_batch` | `max_batch_video_shots` | 单次批量生成分镜视频上限 | 条 | `30` | `1 ~ 200` | `services/video_tasks.py` / `task_start.py` | `components/VideoConfirm.tsx`, `components/VideoStep.tsx` |
| `assets_batch` | `max_batch_prompt_targets` | 单次批量生成提示词上限 | 项 | `200` | `1 ~ 1000` | `services/task_start.py` | `assetBatch.ts`, `components/AssetStep.tsx` |
| `canvas` 无限创作画布 | `max_canvases_per_series` | 每部剧最多画布数 | 张 | `10` | `1 ~ 500` | `services/canvas.py:create_canvas` | `canvas/CanvasList.tsx` |
| `canvas` | `max_nodes_per_canvas` | 单画布最多节点数 | 个 | `300` | `10 ~ 2000` | `services/canvas.py:apply_ops`, `canvas_media.py`, `canvas_image_edit.py`, `canvas_storyboard.py`, `agent_tools.py` | `canvas/CanvasPage.tsx`, `canvas/model.ts`, `canvas/layout.ts` |
| `canvas` | `max_groups_per_canvas` | 单画布最多分组框数 | 个 | `50` | `1 ~ 500` | `services/canvas.py:apply_ops`, `canvas_storyboard.py`, `agent_tools.py` | `canvas/CanvasPage.tsx`, `canvas/model.ts`, `canvas/layout.ts` |
| `canvas` | `max_results_per_node` | 单节点最多保留历史结果数 | 条 | `24` | `1 ~ 200` | `canvas_handler.py`, `services/canvas_media.py`, `services/canvas_image_edit.py` | `canvas/NodeDetails.tsx` |
| `canvas` | `max_comments_per_canvas` | 单画布最多批注及回复数 | 条 | `1000` | `10 ~ 10000` | `services/canvas_comments.py:create_comment` | `canvas/CanvasCommentsDrawer.tsx`（若展示上限） |
| `canvas` | `max_workflows_per_user` | 单账号最多工作流模板数 | 个 | `100` | `1 ~ 1000` | `services/canvas_workflows.py:create_workflow` | `canvas/CanvasPage.tsx`（如有提示） |

### 5.2 静态 Pydantic 模型与单书备份调整细节

- **Pydantic 静态护栏放宽到 `DRAMA_HARD_LIMITS`**：
  - `episode_schemas.py`：`Duration` → `ge=1, le=300`；`LongText` → `max_length=500_000`；`Ids`（分镜重排等）→ `max_length=2000`。去掉 `EpisodePatch` 中写死的 `60_000` 静态 validator，改由 `services/episodes.py` 在 DB 会话中按 `cfg.max_episode_source_chars` 校验。
  - `image_handler.py`：`ImageStart.targets` → `max_length=200`；`services/task_start.py` 或 `image_handler.submit` 校验 `len(targets) <= cfg.max_batch_image_targets`。
  - `video_schemas.py`：`VideoStart.shot_ids` → `max_length=200`；`services/video_tasks.py` 校验 `len(shot_ids) <= cfg.max_batch_video_shots`。
  - `services/task_material.py`：`StartDramaTask.targets` → `max_length=1000`；`services/task_start.py` 校验 `len(targets) <= cfg.max_batch_prompt_targets`。
  - 特别注意 `services/shots.py` 与 `services/canvas_storyboard.py` 和 `prompts/output.py`（检查 AI 输出分镜时长的 clamp 或校验），确保分镜时长上下限统一从 `cfg.shot_duration_min_seconds` / `cfg.shot_duration_max_seconds` 获取。
  - 特别注意 `services/canvas_writeback.py` 与 `agent_tools.py`，确认存回资产图/分镜视频和 Agent 创建画布节点/分组时都走动态配置。
- **单书备份导入校验（D3）**：
  - `transfer.py:validate_backup` 中：`drama_series <= 200`、`drama_episodes <= 2000`、`drama_episode_sources <= 200`、`drama_shots <= 2000`、`source_text <= 500_000`、`duration_seconds in [1, 300]`（全部直接引用 `DRAMA_HARD_LIMITS`）。
  - `canvas_transfer.py:validate_canvas_backup` 中：`canvases <= 500`、`nodes <= 2000`、`groups <= 500`、`results <= 200`、`comments <= 10000`（全部直接引用 `DRAMA_HARD_LIMITS`）。
  - 离线 `parse_backup` 仍保持无 DB 纯函数契约。

---

## 6. 前端架构设计

### 6.1 管理后台入口与独立设置页

1. **`frontend/src/api/adminPlugins.ts`**：
   - `AdminPlugin` 新增 `has_settings: boolean`。
   - 新增类型 `PluginSettingGroup`、`PluginSettingItem`、`PluginSettingsResponse`、`PluginSettingsChanges`。
   - 新增 API：`getSettings(pluginId, opts)`、`updateSettings(pluginId, revision, changes, opts)`。
2. **`frontend/src/pages/AdminPluginsPage.tsx`**：
   - 卡片右侧改为垂直操作区：上方保持 `Switch`（已启用/已停用），下方在 `item.has_settings` 为真时展示「设置」按钮（`<Button size="small" icon={<SettingOutlined />} onClick={() => navigate(\`/admin/plugins/${encodeURIComponent(item.id)}/settings\`)}>设置</Button>`），与用户截图红框位置一致。
   - 仅拥有 `plugins.read` 的只读管理员同样可以点击「设置」进入查看（页面内只读）。
3. **`frontend/src/router.tsx` & `frontend/src/components/AppLayout.tsx`**：
   - 在 `/admin/plugins` 路由下新增子路由 `path: ':pluginId/settings'`，懒加载 `AdminPluginSettingsPage`。
   - `AppLayout.tsx` 识别 `/admin/plugins/.../settings` 路径：侧栏「功能插件」保持高亮，面包屑展示「管理后台 > 功能插件 > 插件设置」。
4. **`frontend/src/pages/AdminPluginSettingsPage.tsx`（及控制器 `frontend/src/components/adminPlugins/usePluginSettingsEditor.ts`）**：
   - 复用 `AdminSystemSettingsPage` 的状态机与交互风格：
     - 顶部面包屑/返回「功能插件」按钮 + 「刷新设置」按钮；
     - 若前端 `getPlugin(pluginId)?.settingsComponent` 存在，懒加载并渲染自定义组件（向其透传 `pluginId`、`writable`、`data`、`controller` 等标准 props）；
     - 否则渲染通用 Schema 驱动表单：按 `groups` 分组，支持 `integer`（`InputNumber` 带 `min`/`max`/单位）、`boolean`（`Switch`）、`string`（`Input`）、`select`（`Select`）；
     - 每行显示标签、来源 Tag（`代码默认` / `已自定义` / `待保存` / `待恢复，尚未保存`）、说明文案、当前有效值与代码默认值对比、单条「恢复默认」按钮；
     - 底部保存栏：保存设置 / 放弃修改 / 全部恢复默认 / 未保存草稿提示 / 操作日志链接（`audit.read`）；
     - 并发冲突 `409` 暂停保存并提示刷新核实；离页/切账号/失权丢弃过期响应；
     - 保存成功后调用 `invalidatePluginSettingsCache(pluginId)` 使同会话运行侧缓存立即失效。

### 6.2 前端插件扩展点与运行时设置消费

1. **`frontend/src/plugins/types.ts`**：
   - `FeaturePlugin` 新增可选字段：
     ```ts
     settingsComponent?: () => Promise<{ default: ComponentType<PluginSettingsViewProps> }>
     ```
   - 同步更新 `frontend/src/components/developerDocs/pluginContent.ts` 中 `FRONTEND_PLUGIN_FIELDS`（满足 `satisfies Record<keyof FeaturePlugin, ManifestFieldDoc>` 类型门禁）。
2. **通用运行时读取模块 `frontend/src/plugins/settings.ts`**：
   - 封装 `GET /api/v1/plugins/{pluginId}/settings`（复用 `request()` 客户端与 `currentRequestGeneration()` 会话代次隔离）。
   - 内存缓存按 `(requestGeneration, pluginId)` 分桶，提供：
     - `fetchPluginSettings<T>(pluginId, defaults, opts?)`
     - `invalidatePluginSettingsCache(pluginId?)`
     - `usePluginSettings<T>(pluginId, defaults)`：首次挂载拉取、页面切回前台（`visibilitychange`）静默刷新、账号切换自动清空并重拉；拉取前或异常时回退到 `defaults`，绝不阻塞渲染。
3. **短剧前端消费改造（`frontend/src/plugins/drama/settings.ts`）**：
   - 定义 `DEFAULT_DRAMA_SETTINGS: DramaSettings` 与 `useDramaSettings()` hook。
   - 纯函数（如 `canvas/model.ts`、`canvas/layout.ts`、`assetBatch.ts`）改为接受可选 `limits` 参数，默认回退到 `DEFAULT_DRAMA_SETTINGS`（保持既有单测向后兼容，同时补充动态限额单测！）。
   - 组件（`CanvasList.tsx`、`CanvasPage.tsx`、`NodeDetails.tsx`、`CanvasScriptNode.tsx`、`BatchImages.tsx`、`AssetPictures.tsx`、`LookPictures.tsx`、`AssetStep.tsx`、`ShotInspector.tsx`、`ShotStep.tsx`、`VideoStep.tsx`、`VideoConfirm.tsx`、`NewEpisode.tsx`、`EpisodeText.tsx` 等）统一通过 `useDramaSettings()` 读取当前上限并驱动展示、禁用、截断与输入框 `min`/`max`/`maxLength`。

---

## 7. 权衡记录与风险缓解

| 问题 | 选择 | 放弃的方案与原因 |
| --- | --- | --- |
| 持久化表结构 | 独立表 `feature_plugin_settings`（sparse overrides） | 复用 `feature_plugin_states` 加列：会混用启停和设置的 `revision` 与 `updated_at`，且未启用插件无法干净预配置 |
| 校验策略 | 静态 Pydantic / 离线备份用安全封顶，业务层读 DB 校验动态值 | 修改核心 `parse_backup` 引入异步 DB：破坏纯函数离线备份架构，且导致跨实例导入被低默认限额卡死 |
| 运行时下发 | 独立接口 `GET /api/v1/plugins/{id}/settings` | 塞进 `GET /api/v1/auth/config`：`/auth/config` 是未登录公开接口，会向未登录访客泄露所有插件内部配置，且随插件增多持续膨胀 |
| 跨进程一致性 | 后端每次业务校验主键点查 `feature_plugin_settings` | 进程内 TTL 缓存：多 worker 部署时管理员改完设置后其他进程会在 TTL 内仍拦截合法请求；单行主键点查在 SQLite/Postgres 均微秒级且天然强一致 |
| 前端纯函数改造 | 保留原常量作为默认值并新增可选 `limits` 入参 | 删除默认常量强制依赖外部状态：会破坏大量画布/批次纯逻辑单测且在接口加载瞬间缺少降级值 |

---

## 8. 开发者文档与规范同步

因 `backend/tests/test_plugin_docs_consistency.py` 强制校验清单字段与路径，实施必须同步更新：
- `frontend/src/components/developerDocs/pluginContent.ts`（`BACKEND_MANIFEST_FIELDS` 新增 `settings_schema`，`FRONTEND_PLUGIN_FIELDS` 新增 `settingsComponent`，`REFERENCED_PATHS` 补充新增文件路径）
- `frontend/src/components/developerDocs/PluginExtensionPoints.tsx` / `PluginLifecycle.tsx`（补充插件设置声明、读写接口、只读开放接口与后台设置页说明）
- `.trellis/spec/backend/feature-plugins.md`、`.trellis/spec/frontend/feature-plugins.md`、`.trellis/spec/backend/drama.md`

# 短剧画布多类型模型动态切换 — 代码库调研记录

## 1. 现有参考实现：分集工作台模型选择

- **数据表与迁移**：
  - `backend/alembic/versions/0085_drama_episode_model_preferences.py`：`drama_episode_model_preferences`，联合主键 `(episode_id, user_id)`，三列外键 `text_config_id`/`image_config_id`/`video_config_id -> ai_configs.id (ON DELETE SET NULL)`，索引齐全；`downgrade()` 保护非空偏好拒绝有损降级（PG 先 `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE`）。
  - `backend/app/plugins/drama/models.py:224-233`：`DramaEpisodeModelPreference`。
- **Schema 与接口**：
  - `backend/app/plugins/drama/episode_schemas.py:142-166`：`ConfigId = Annotated[int, Field(strict=True, ge=1, le=2_147_483_647)]`、`EpisodeModels`、`EpisodeModelsPatch`（含 `expected_instances` UUID 校验）、`EpisodeModelsOut`（含 `instances`）。
  - `backend/app/plugins/drama/api/episodes.py:72-83`：`GET/PATCH /episodes/{eid}/models`，依赖 `EditorUser`（核验 `X-Editor-Actor-Id`），响应头 `Cache-Control: private, no-store`。
  - `backend/app/plugins/drama/services/episode_models.py`：`read_models`（`get_episode` 读权限）与 `update_models`（`get_episode(..., "content.edit")` + `lock_config_owner(db, actor, write=False)`，按 `exclude_unset=True` 合并，校验归属 404 / 类型 400 / 实例 409 `drama_model_changed`，自动清理旧改类字段，全空删除行）。
- **备份与快照**：
  - `backend/app/plugins/drama/manifest.py:38-44`：`not_exported` 登记 `"drama_episode_model_preferences"`，满足 `test_project_transfer.py::test_registry_covers_all_project_tables` 反射检查。
  - `backend/app/services/backups/sqlite_restore.py:128-135`：按迁移版本号核对表存在性与必备列。
  - 实证：`0091_feature_plugin_settings.py`（未改变单书导出表结构）未改动 `exporter.APP_SCHEMA`（保持 `"0092"` / `VERSION = 24`）。
- **前端 Hook 与组件**：
  - `frontend/src/plugins/drama/useEpisodeModelSettings.ts`：`useEpisodeModelSettings` + `confirmEpisodeModel`，跨设备目录失配自动重拉一次、写入加锁、失配项禁用并提示清除或重载。
  - `frontend/src/plugins/drama/write.ts`：`dramaActorRequest` / `dramaWrite` 自动附带 `editorActor` 身份头，防止多标签页切号误操作。

## 2. 短剧画布当前模型调用全景

### 2.1 模型类型覆盖（4 类）

`frontend/src/api/aiConfigs.ts:33-39` 定义全部 5 类模型标签：`text`（文本模型）、`image`（图片模型）、`embedding`（向量模型）、`video`（视频模型）、`audio`（音频 / 配音）。
经全仓检索，短剧画布及短剧插件仅调用以下 4 类，`embedding` 仅用于小说知识库/剧情记忆语义检索且锁定作品作者默认配置：

| 画布模型类型 | 覆盖功能入口 | 现有代码位置 |
| --- | --- | --- |
| `text`（文本模型） | `text` 节点、`script`（剧本分镜）节点运行（单跑/整组/多选/过期重跑/智能体运行） | `CanvasPage.tsx:1077-1113`、`canvas_run.py:28-35, 519-573` |
| `image`（图片模型） | `image` 节点运行；2×2/3×3 宫格分镜生成（当前 `CanvasPage.tsx:1374` 硬编码默认图片模型）；图像精修工坊（inpaint/outpaint/upscale/remove_bg）；3D 导演机位台（camera_angle）；电影灯光控制器（lighting）；角色三视图/2×2 表情设定表（character-sheet）；输入参考上限预览 | `CanvasPage.tsx:1368-1395, 1795-1861`、`CanvasImageModelPicker.tsx`、`CanvasImageStudioModal.tsx`、`CanvasDirectorRigModal.tsx`、`CanvasLightingModal.tsx`、`CanvasCharacterSheetModal.tsx`、`lighting.ts:287-319`、`canvas_storyboard.py:281-375`、`canvas_image_edit.py:399-593`、`canvas_character_sheet.py:191-376` |
| `video`（视频模型） | `video` 节点运行；视频擦除外部 API（`CanvasVideoEraseModal.tsx:90-101`，筛选 `openai_compat` 视频配置）；输入参考上限预览 | `CanvasPage.tsx:1077-1113, 1901-1931`、`CanvasVideoEraseModal.tsx`、`canvas_run.py:464-516` |
| `audio`（音频 / 配音） | `audio` 节点 TTS 合成运行 | `CanvasPage.tsx:1077-1113`、`canvas_run.py:28-35, 519-573` |

### 2.2 关键边界与防回归点

1. **避免画布模型污染节点 `settings.ai_config_id`**：
   - 现有 `test_drama_canvas_photo_studio.py:1088-1143` 断言：
     - 显式传入 `ai_config_id: <id>` 时，写入派生节点 `settings.ai_config_id` 或更新源节点 `settings.ai_config_id`；
     - 显式传入 `ai_config_id: null` 时，清除原节点 `settings.ai_config_id`；
     - 省略 `ai_config_id` 时继承原节点 `settings.ai_config_id`。
   - 新增画布偏好后：当用户在弹窗/宫格未显式指定单节点模型（即跟随画布模型）时，绝不能把画布偏好 ID 静态写死进节点 `settings.ai_config_id`，否则后续切换顶部画布模型对该节点不再动态生效。
   - 解决机制：
     - `canvas_image_edit.py` / `canvas_character_sheet.py` 在 `ai_config_id` 为显式 `None`（清除/未单独指定）或省略且节点自身无绑定时，不往 `new_node_settings` 写入 `ai_config_id`（`new_version` 显式 `None` 仍清除旧节点绑定），执行任务时按 `resolve_canvas_model_id(db, canvas_id, actor_id, "image")` 解析画布图片模型（空则回退默认），并核验 `expected_config_instance_key`。
     - `canvas_storyboard.py::generate_grid_node` 在 `body.ai_config_id is None` 时不把 `ai_config_id` 写死进新建宫格节点 `settings`，`auto_run=True` 时交由 `canvas_run.start_run` 解析画布图片模型并核验 `expected_config_instance_key`。
     - `canvas_run.start_run` 区分 `"ai_config_id" in body.model_fields_set`：显式传 `int` 用该 `int`；显式传 `None` 强制走默认（防多端不同步误切换）；省略字段时按 `node.settings.ai_config_id -> canvas_pref -> None` 解析。
2. **工具栏空间与主题约束**：
   - `CanvasPage.tsx:2045-2195` 当前工具栏分 2 个 `.drama-canvas-toolbar-group`；宽屏下第 1 组右侧有大块留白，窄屏自动折行。
   - `frontend/src/theme/noHardcodedColors.test.ts` 严格禁止组件/CSS 硬编码颜色值，必须全部使用 CSS 变量（`var(--color-*)`）。
   - `AIConfigSelect` 在空配置或 `owner` 回退时会渲染多行 `<Alert>`，不适合直接塞进紧凑顶部工具栏；画布顶部应使用专用紧凑组件 `CanvasModelBar`，通过 Tooltip + 紧凑警告操作保持高度克制。
3. **协作与只读隔离**：
   - 仅 `access.canEdit && access.canUseAI` 展示画布模型条并发起 `GET /canvases/{cid}/models`。
   - 查看者调 `PATCH /canvases/{cid}/models` 返回 403，陌生人读写均返回 404，跨标签切号 `X-Editor-Actor-Id` 不匹配返回 409。

## 3. 相关规范文档

- `.trellis/spec/backend/drama.md`
- `.trellis/spec/backend/project-transfer.md`
- `.trellis/spec/frontend/component-guidelines.md`
- `.trellis/spec/frontend/quality-guidelines.md`

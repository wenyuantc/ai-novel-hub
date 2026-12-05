# Research: 新增独立模型类型 `image_tool` 的接线清单（以 lip_sync / audio 子槽位为样本）

- **Query**: 新增 `AIConfig.model_type = "image_tool"`（抠图 remove_bg / 超分 upscale，按次计价，计入 ai_usage_calls，画布图片槽位细分 Popover）需要触及的完整文件、计价/用量链路、迁移要点、前端入口
- **Scope**: internal（后端 backend/app、backend/alembic、backend/tests；前端 frontend/src）
- **Date**: 2026-12-05
- 说明：本文件只记录现状与证据。标注为“建议”的内容是对问题 2 的直接回答（任务明确要求给出最小改动建议）。

---

## 1. 新增 model_type 的完整触点（以 `lip_sync` 为样本）

`grep -rn lip_sync` 在 backend/app、backend/alembic、backend/tests、frontend/src 中命中 452 处 / 64 个文件。下面按三类整理：**必须改**、**可能改**（取决于 image_tool 的执行路径设计）、**无关**（仅 lip_sync 业务逻辑）。

### 1.1 后端：必须改

| file:line | 现状 | image_tool 需要改什么 |
|---|---|---|
| `backend/app/schemas/ai_config.py:7-10` | `ProviderName` 字面量（含 `kling/sync/self_hosted_lipsync/elevenlabs`） | 若引入专有厂商（如 remove.bg / Clipdrop / 自托管 rembg/Real-ESRGAN 等）需新增 provider 名；只复用 `openai_compat` 则不用改 |
| `backend/app/schemas/ai_config.py:12` | `ModelType = Literal["text","image","embedding","video","audio","lip_sync"]` | 加 `"image_tool"`；`AIConfigCreate/Update/Out`、`schemas/ai_usage.py:41,81,201` 自动继承 |
| `backend/app/schemas/ai_config.py:29-36` | `VIDEO_ONLY_PROVIDERS` / `LIP_SYNC_ONLY_PROVIDERS` / `LIP_SYNC_PROVIDERS` / `MANUAL_MODEL_PROVIDERS` / `EMPTY_KEY_ALLOWED_PROVIDERS` | 新增 `IMAGE_TOOL_ONLY_PROVIDERS` / `IMAGE_TOOL_PROVIDERS`；新厂商若无 /models 接口要加进 `MANUAL_MODEL_PROVIDERS`；自托管无鉴权服务要加进 `EMPTY_KEY_ALLOWED_PROVIDERS` |
| `backend/app/schemas/ai_config.py:39-55` `check_model_provider` | 每类有“仅支持 X”与“该提供方不支持 X”两组判定 | 补 image_tool 两组判定；注意 `minimax` 判定（:46）只允许 video/audio |
| `backend/app/schemas/ai_config.py:58-70` `check_video_endpoint` | 视频、对口型的 Base URL 必填校验 | 补 `elif model_type == "image_tool"` 分支（自托管 / openai_compat 网关必填 Base URL） |
| `backend/app/models/entities.py:185` | `AIConfig.model_type` 为 `String(16)`，**无 CHECK 约束** | `"image_tool"`（10 字符）长度可用，ai_configs 表本身无需迁移 |
| `backend/app/services/ai_config_service.py:291-298` `MODEL_TYPE_LABELS` | `resolve_config`（:305）与 `project_ai_config._missing`（:403）按此取标签，缺键会 KeyError | 加 `"image_tool": "图像后处理"` |
| `backend/app/services/ai_config_service.py:352-377` `test_config` | video 拒绝；lip_sync 走 `_test_lip_sync_config`（:528-555，不发计费任务，只校验解密+端点+适配器 capabilities）；其他类型走 `build_provider`（LLMProvider 工厂） | 加 `if cfg.model_type == "image_tool": return await _test_image_tool_config(...)`，否则会落到文本流式测试分支 |
| `backend/app/services/ai_config_service.py:562-594` `list_models` | `MANUAL_MODEL_PROVIDERS` 直接拒绝 | 依赖上面白名单 |
| `backend/app/services/project_ai_config.py:39` | `ProjectGenerationType = Literal["text","image","video","audio","lip_sync"]` | 加 `"image_tool"` |
| `backend/app/services/project_ai_config.py:227` `deserialize_project_model` | 允许集合硬编码 | 加 `"image_tool"` |
| `backend/app/services/project_ai_config.py:577` `preflight_project_model` | 允许集合硬编码 | 加 `"image_tool"` |
| `backend/app/services/project_ai_config.py:694` `preflight_original_project_model`（重试） | 允许集合硬编码 | 加 `"image_tool"` |
| `backend/app/services/project_ai_config.py:860` `resolve_project_model` | 允许集合硬编码 | 加 `"image_tool"` |
| `backend/app/services/project_ai_config.py:433-455` `_validate_local` | 调 `check_model_provider`，并要求 provider ∈ `get_args(ProviderName)` | 随 schema 自动生效 |
| `backend/app/services/collaboration_ai_guard.py:291` `_checked_binding` | `binding.model_type not in ("text","image","video","audio","lip_sync")` → `CollaborationSendBlocked` | 加 `"image_tool"`，否则协作者任务一律被拦 |
| `backend/app/services/collaboration_ai_guard.py:1071-1074` `prepare_provider` | `model_type in ("video","lip_sync")` 时拒绝构造 LLMProvider（这两类走 external_jobs） | image_tool 不是 LLMProvider：若走独立适配器，需同样加入拒绝集合，并为其写独立受控发送路径（参见 1.2） |
| `backend/app/services/task_engine/admission.py:136-161` | video/lip_sync 用各自 `build_*_provider` 做 DNS/可用性检查；其他类型走 `ai_config_service.build_provider(..., ctx.factory)` | image_tool 若用独立厂商适配器，必须加分支调用 `build_image_tool_provider`，否则 `create_provider` 会因未知 provider 抛 `AIProviderError`（`ai/providers/__init__.py:32-36`）→ `_invalid()` |
| `backend/app/models/ai_usage.py:52-68` `AiModelPrice` rate_shape CHECK | 见第 2 节 | 把 `model_type = 'image'` 扩成 `model_type IN ('image','image_tool')`（推荐方案） |
| `backend/app/models/ai_usage.py:144-147` `ck_ai_usage_calls_model_type` | `IN ('text','embedding','image','video','audio','lip_sync')` | 加 `'image_tool'` |
| `backend/app/services/ai_usage_storage.py:300-302` `_price_measurement` | `model_type == "image"` → `image_count × image_price_nano`；未知类型 `raise ValueError("模型类型无效")`（:330-331） | 改为 `model_type in ("image","image_tool")` |
| `backend/app/services/ai_usage_storage.py:389-390` `_validate_rates` | `case "image"` | 改为 `case "image" \| "image_tool"`；否则 `case _: valid=False` 拒绝设置单价 |
| `backend/app/services/ai_usage_query.py:154` `_usage_summary.missing_usage` | `c.model_type == "image"` 且 `image_count IS NULL` 计“用量不完整” | 改为 `in_(("image","image_tool"))` |
| `backend/app/services/ai_usage_recording.py:182-186` `record_operation` | `model_type == "image"` 时调用 `check_image_budget` 预检 | 若 image_tool 复用 `record_operation`，需同样纳入预检（`== "image"` → `in (...)`）；若走独立结算（类似 `settle_video`），在新路径里调用 `check_image_budget` |
| `backend/app/plugins/drama/canvas_models.py:277-293` `DramaCanvasModelPreference` | 已有 text/image/video/audio/audio_bgm/audio_sfx/lip_sync 七列 `*_config_id`（FK ai_configs ON DELETE SET NULL + index） | 新增细分列，例如 `image_remove_bg_config_id`、`image_upscale_config_id`（命名需满足 `f"{kind}_config_id"` 约定，见 services/canvas_models.py:26,85,118） |
| `backend/app/plugins/drama/canvas_schemas.py:1382-1392` | `CanvasModelKind` Literal 与 `CanvasModels` 字段 | 加两个 kind 与字段；`CANVAS_MODEL_KINDS = tuple(CanvasModels.model_fields)`（services/canvas_models.py:13）自动派生 |
| `backend/app/plugins/drama/services/canvas_models.py:14-22` `SLOT_MODEL_TYPE` | 子槽位映射（`audio_bgm/audio_sfx → audio`） | 加 `"image_remove_bg": "image_tool"`, `"image_upscale": "image_tool"`；`resolve_canvas_model_id`（:92-130）现在只对 `model_type == "audio"` 做子槽位候选，image_tool 需新增按 `edit_mode` 取对应子槽位的分支 |
| `backend/app/services/backups/sqlite_restore.py:105-200` | 见第 4 节 | 增加 0097 列/FK/索引/CHECK 与版本号一致性校验 |
| `backend/alembic/versions/0097_*.py`（新建） | 见第 4 节 | 改 ai_model_prices rate_shape、ai_usage_calls model_type CHECK、画布偏好新列；降级守卫 |
| `backend/app/services/project_transfer/exporter.py:37-39` | `VERSION = 27`、`APP_SCHEMA = "0096"`（注释：新增迁移时同步更新） | `APP_SCHEMA = "0097"`；若节点 settings / 结果 params / 任务 input 新增键（引擎选择、倍率、保真度），`VERSION` → 28 |

### 1.2 后端：可能改（取决于 image_tool 执行路径设计）

| file:line | 现状 | 何时需要改 |
|---|---|---|
| `backend/app/ai/providers/lip_sync/__init__.py:22-44` | 对口型独立适配器注册表 `_PROVIDERS` + `build_lip_sync_provider(provider, api_key, base_url, timeout, *, allow_private)` | image_tool 照此新建 `backend/app/ai/providers/image_tool/`（base + 各厂商）——PRD D1 已指定参照此包 |
| `backend/app/ai/providers/__init__.py:20-36` | LLMProvider 工厂 `create_provider`，只认 openai_compat/anthropic/gemini/minimax/elevenlabs | 若反而选择把 image_tool 做成 LLMProvider 新方法（如 `remove_background()`），需在 `LLMProvider` base、`_MeteredProvider`（ai_usage_recording.py:266-352）、`_BoundModelProvider`（collaboration_ai_guard.py:145-240，`_check(model, model_type)`）各加方法 |
| `backend/app/ai/external_jobs.py`、`backend/app/models/ai_external_jobs.py:15` | `kind IN ('video','lip_sync')`，异步外部任务协议（提交/轮询/取消） | 仅当抠图/超分服务是异步任务型（提交后轮询）才需要扩；同步 HTTP 返回结果则不涉及 |
| `backend/app/plugins/drama/manifest.py:30-39` | `task_handlers` 含 `CanvasLipSyncHandler()`（对口型独立任务 kind `drama.canvas_lip_sync`） | 若 image_tool 复用 `CanvasHandler`（drama.canvas）图像精修路径则不改；独立 handler 才改 |
| `backend/app/plugins/drama/canvas_handler.py:1300-1333` | upscale/remove_bg 先 `generate_image` 再 Pillow 后处理 | 引擎分派点（D2：专有引擎 vs 生成模型重绘） |
| `backend/app/plugins/drama/services/canvas_image_edit.py:399,512` | `start_image_edit` 受理；`resolve_canvas_model_id(..., "image")` 解析画布模型 | 专有引擎时需按 edit_mode 解析 image_tool 子槽位，并以 `model_type="image_tool"` 做 preflight |
| `backend/app/plugins/drama/canvas_schemas.py:36` | `ImageEditMode` 与精修请求参数 | 新增 `engine` / `scale` / `fidelity` 等参数 |
| `backend/app/services/project_transfer/importer.py:785-846` | `migrate()` 逐级 `_migrate_vN_to_vN+1`；`_migrate_v25_to_v26`（:738-759）含 lip_sync 设置拒绝 | 若 VERSION 升到 28，需新增 `_migrate_v27_to_v28` 拒绝旧版不认识的新键并登记到 steps 字典（:819-841） |
| `backend/app/services/ai_media_billing.py:92-98` `check_image_budget` | 用 `identity.model_type` 估价（`estimate_amount_nano`），`UsageMeasurement(image_count=count)` | 只要 `_price_measurement` 支持 image_tool 就可直接复用 |
| `backend/app/media/cleanup.py:136-138` | 对口型 staging 临时目录清扫 | 只有 image_tool 需要落盘中转文件时才需要 |

### 1.3 无关（仅 lip_sync 业务逻辑，不需随新类型改）

`backend/app/ai/lip_sync_job_inputs.py`、`backend/app/ai/providers/lip_sync/*`、`backend/app/plugins/drama/canvas_lip_sync_handler.py`、`services/canvas_lip_sync.py`、`services/canvas_fingerprint.py:55-82,314-357`、`services/canvas_run.py:669-730`（require_video_not_lip_sync_mode）、`services/media_lifecycle.py`、`services/videos.py:141-143`、`services/canvas.py:990-1004`、`agent_tools.py:461-468,844-846`、`api/canvas.py:443`、`canvas_schemas.py:43,309,376,1339`、`canvas_handler.py:633,927`。前端：`CanvasVideoLipSyncModal.tsx`、`lipSync.test.ts`、`CanvasContextMenu.tsx`、`CanvasNodes.tsx`、`NodeDetails.tsx`、`layout.ts:728`、`model.ts:541-549`（只做 lip_sync 设置深拷贝，与模型类型无关）、`taskState.ts:47-103`、`types.ts:29,95`。

### 1.4 前端：必须改

| file:line | 现状 | image_tool 需要改什么 |
|---|---|---|
| `frontend/src/api/types.ts:521-532` `ProviderName` | 前后端字面量需一致 | 若新增厂商则同步 |
| `frontend/src/api/types.ts:535` `ModelType` | `'text'\|'image'\|'embedding'\|'video'\|'audio'\|'lip_sync'` | 加 `'image_tool'`；所有 `Record<ModelType, …>` 会因 TS 穷尽检查报错，正好用来定位遗漏 |
| `frontend/src/api/aiConfigs.ts:24-35` `PROVIDER_LABELS` | `Record<provider, string>` | 新厂商加标签 |
| `frontend/src/api/aiConfigs.ts:37-44` `MODEL_TYPE_LABELS` | `Record<ModelType,string>` | 加 `image_tool: '图像后处理'` |
| `frontend/src/api/aiConfigs.ts:46-57` `PROVIDER_MODEL_TYPES` | 厂商 → 可选类型（`openai_compat` 含全部六类） | 给相关厂商加 `'image_tool'`；新厂商 `['image_tool']` |
| `frontend/src/api/aiConfigs.ts:67-69` `*_HELP` | `EMBEDDING_HELP/AUDIO_HELP/LIP_SYNC_HELP` | 新增 `IMAGE_TOOL_HELP` |
| `frontend/src/pages/AIConfigPage.tsx:80-112` `MODEL_HINTS` | `Record<ModelType, Partial<Record<ProviderName,string>>>` | 加 `image_tool` 键 |
| `frontend/src/pages/AIConfigPage.tsx:114-121` `MANUAL_MODEL_PROVIDERS` | 前端副本 | 与后端白名单同步 |
| `frontend/src/pages/AIConfigPage.tsx:123-130` `MODEL_TYPE_COLORS` | `Record<ModelType,string>` | 加颜色 |
| `frontend/src/pages/AIConfigPage.tsx:455-481` 类型 Radio | `extra` 按类型显示 HELP；`options={modelTypesFor()}`（取自 `MODEL_TYPE_LABELS` 的 key） | 在 extra 三元链里加 image_tool 分支 |
| `frontend/src/pages/AIConfigPage.tsx:483-493` 厂商下拉 | `providersFor(modelType)` | 自动生效 |
| `frontend/src/pages/AIConfigPage.tsx:494-538` Base URL | `extra` 三元链（:498-517）、`required` 规则（:520-525，video/lip_sync）、`placeholder`（:530-536） | 加 image_tool 的提示、必填规则与报错文案 |
| `frontend/src/pages/AIConfigPage.tsx:575-579` 模型 extra | video/lip_sync + openai_compat 时提示“列表可能包含其他类型” | 视情况加 image_tool |
| `frontend/src/pages/AIConfigPage.tsx:353,384` 测试按钮 | video 显示“测试生成”，其他类型显示“测试” | image_tool 用默认“测试”，配合后端 `_test_image_tool_config` |
| `frontend/src/utils/aiConfigs.ts:115-117,160-177` | `allowsEmptyApiKey`（openai_compat、self_hosted_lipsync）；API Key 提示按 provider/modelType | 自托管厂商允许空 Key 时同步 |
| `frontend/src/components/aiUsage/UsagePriceModal.tsx:38-49` `priceFields` | `Record<model_type, PriceField[]>`；`image: [{ name:'per_image', label:'每张返回图片' }]`；`lip_sync: per_video_second` | 加 `image_tool: [{ name: 'per_image', label: '每次处理' }]`（复用 per_image 字段） |
| `frontend/src/components/aiUsage/UsageLedgerViews.tsx:52-64` `RowUsage` | 按 model_type 渲染用量；`image` → `图片 {image_count}`；未匹配类型落到 tokens 展示 | 加 image_tool 分支（如 `处理 N 次`）；`PRICE_LABELS`（:13-22）的 `per_image: '每张图片'` 文案可能要改为通用表述 |
| `frontend/src/components/aiUsage/UsageLedgerViews.tsx:82` 汇总 | `已记录图片 {summary.image_count} 张` | 若 image_tool 复用 image_count，汇总会把“次”混进“张”（见第 2 节说明） |
| `frontend/src/plugins/drama/canvas/canvasModels.ts:6,9,12-15,19-28` | `CANVAS_MODEL_TYPES`、`CANVAS_MODEL_SLOTS`、`slotModelType`、`CanvasModelIds` | 加 `'image_tool'` 类型与两个子槽位；`slotModelType` 映射子槽位 → `'image_tool'` |
| `frontend/src/plugins/drama/canvas/canvasModels.ts:72-80,86-147` | `unavailableReason` 子槽位文案、`resolveCanvasTaskModel` 音频子槽位优先逻辑 | 新增 image_tool 子槽位解析函数（类似 `resolveLipSyncModelConfig`，:153-174） |
| `frontend/src/plugins/drama/canvas/CanvasModelBar.tsx` | 见第 5 节 | 在图片槽位旁加细分 Popover |
| `frontend/src/plugins/drama/canvas/useCanvasModelSettings.ts:48-50` | `unavailable` 遍历 `CANVAS_MODEL_SLOTS` | 随常量自动覆盖 |

### 1.5 测试：需要同步

| 文件:行 | 断言 |
|---|---|
| 共 ~25 个测试文件断言 `app_schema == "0096"`（以及 `version == 27`）：`test_reader.py:260`、`test_agent_api.py:272`、`test_setting_ai_visibility_formats.py:65`、`test_series_transfer.py:117`、`test_rich_document_transfer.py:44`、`test_drama_canvas_transfer.py:156,357`、`test_drama_canvas_subtitles_and_erase.py:816`、`test_category_transfer.py:93`、`test_kb_index_claims.py:194`、`test_project_transfer.py:653,1672,1871`、`test_consistency_transfer.py:96`、`test_consistency_impact_transfer.py:59`、`test_pen_names.py:185`、`test_scene_transfer.py:62`、`test_drama_canvas_lip_sync.py:667`、`test_chapter_claim_migration.py:129`、`test_serialization_transfer.py:63`、`test_setting_fields_categories_roundtrip.py:218`、`test_drama_canvas_audio_music_sfx.py:365`、`test_drama_canvas_stage3d_animation.py:705`、`test_batch_revision_transfer.py:46`、`test_drama_canvas_stage3d.py:676`、`test_project_cover.py:202`、`test_notes.py:237`、`test_mention_compat.py:25` | 改为 `"0097"`；若 VERSION 升 28，`27` 也一起改 |
| `backend/tests/test_drama_canvas_models.py:30-40,171-175` | `EMPTY` 字典列出所有槽位（含 `lip_sync: None`）；0093 冻结 FK 名单的排除注释 | 加新槽位键；FK 排除名单加入 0097 新列 |
| `backend/tests/test_ai_external_jobs_migration.py:22-36`、`test_ai_usage_migration.py:24` | 冻结结构比对时排除后来迁移新增的列/约束（`_AUDIO_0096_COLUMNS`） | 若 0097 新增列（推荐方案不新增 usage/price 列，只改 CHECK），可能要把改动后的 CHECK 加入排除 |
| `backend/tests/test_drama_canvas_audio_music_sfx.py:490-560` | 0096 升/降级守卫与 `_snapshot_revision` 正反用例 | 0097 照此写守卫测试 |
| `test_c3_schema_boundaries.py:35`、`test_c7_migration_concurrency.py:20`、`test_backup_sqlite_restore.py:88,215` | 用 `ScriptDirectory.get_current_head()` 动态取 head | **无需改** |
| 前端 `frontend/src/api/kb.test.ts:124,131` | `modelTypesFor('openai_compat')` 的完整列表断言 | 加 `'image_tool'` |
| `frontend/src/plugins/drama/canvas/canvasModels.test.ts:46,149,165`、`CanvasModelBar.test.ts:37-81`、`UsageLedgerViews.test.ts:39` | `CANVAS_MODEL_TYPES` / `CANVAS_MODEL_SLOTS` 精确数组断言、槽位标签表 | 同步 |

---

## 2. 计价：`ai_model_prices` / `ai_usage_calls` 现状与按次计价方案

### 2.1 0096 之后的最终约束（ORM 与迁移一致，`backend/app/models/ai_usage.py`）

`ai_model_prices`（:48-103）列：`config_instance_key`(PK, FK ai_configs.instance_key)、`provider`、`model`、`model_type String(16)`、`currency`、`input_price_nano`、`cached_input_price_nano`、`output_price_nano`、`image_price_nano`、`video_price_nano`、`audio_char_price_nano`、`audio_second_price_nano`、`audio_call_price_nano`、`off_peak JSON`、`updated_at`。

`ck_ai_model_prices_rate_shape`（:52-68，即 0096 `NEW_RATE_SHAPE`）：

```sql
((((model_type = 'text' AND image_price_nano IS NULL
     AND (input_price_nano IS NOT NULL OR output_price_nano IS NOT NULL)) OR
   (model_type = 'embedding' AND input_price_nano IS NOT NULL
     AND output_price_nano IS NULL AND image_price_nano IS NULL) OR
   (model_type = 'image' AND image_price_nano IS NOT NULL
     AND input_price_nano IS NULL AND output_price_nano IS NULL)) AND video_price_nano IS NULL) OR
 (model_type IN ('video', 'lip_sync') AND video_price_nano IS NOT NULL AND image_price_nano IS NULL
   AND input_price_nano IS NULL AND output_price_nano IS NULL))
AND audio_char_price_nano IS NULL AND audio_second_price_nano IS NULL AND audio_call_price_nano IS NULL
OR (model_type = 'audio' AND input_price_nano IS NULL AND output_price_nano IS NULL
    AND image_price_nano IS NULL AND video_price_nano IS NULL
    AND ((CASE WHEN audio_char_price_nano IS NOT NULL THEN 1 ELSE 0 END)
       + (CASE WHEN audio_second_price_nano IS NOT NULL THEN 1 ELSE 0 END)
       + (CASE WHEN audio_call_price_nano IS NOT NULL THEN 1 ELSE 0 END) = 1))
```

其他 CHECK：`ck_ai_model_prices_currency`、各单价列 `BETWEEN 0 AND MAX_RATE_NANO`（:69-80）、列级 `cached_input_price_nano` 仅 text（:91-95）。

`ai_usage_calls`（:139-265）与 model_type 有关的 CHECK：

- `ck_ai_usage_calls_model_type`：`model_type IN ('text', 'embedding', 'image', 'video', 'audio', 'lip_sync')`（:144-147）
- `ck_ai_usage_calls_video_seconds` / `price_video_nano`：仅 `IN ('video','lip_sync')`（:172-181）
- `audio_chars` / `audio_duration_ms` / `audio_calls` / `price_audio_*_nano`：仅 `model_type = 'audio'`（:182-201）
- `image_count` 的 CHECK（:159-171）**只约束 `image_source` 与数量范围（0..MAX_IMAGES=1000），不限 model_type**
- `price_image_nano`（:259）**没有任何 model_type CHECK**
- 列级：`cached_input_tokens`、`price_cached_input_nano` 仅 text；`price_period`

### 2.2 图片类型现在怎么按张计价

- 单价语义：`image_price_nano` = 每张返回图片的单价（纳单位，`NANOS_PER_UNIT = 1e9`，ai_usage.py:24）；前端标签“每张返回图片”（UsagePriceModal.tsx:47）。API 字段 `per_image`（ai_usage_query.py:290,351）。
- 写单价：`update_model_price` → `_rates_in_nanos`（ai_usage_query.py:342-362，`per_image → image_price_nano`）→ `ai_usage_storage.set_price`（:420-470），先走 `_validate_rates`（:371-417，`case "image"`：image 价必填，input/output 必须为空）。
- 记录调用：`reserve_call`（ai_usage_storage.py:555-618）把快照写入 `price_image_nano`；`finish_call`（:675-739）用 `_normalized`（:267-290）规整计量，再用 `_price_measurement`（:293-340）计算：`model_type == "image"` → `components = ((measurement.image_count, image_price_nano),)`，`denominator = 1`；金额写 `amount_nano`，状态 `priced/missing_price/missing_usage`。
- 计量字段：`ai_usage_calls.image_count` + `image_source`（provider/estimated/unknown）。

### 2.3 建议（问题 2 要求的最小改动建议）：复用 `image_price_nano` + `image_count`，不新增列

理由（都有代码证据）：

1. `ai_usage_calls.image_count`、`image_source`、`price_image_nano` 不受 model_type CHECK 限制（2.1），image_tool 写这几列**不需要**改 usage 表的列级约束，只需改 `ck_ai_usage_calls_model_type` 加 `'image_tool'`。
2. `ai_model_prices` 只需把 rate_shape 里的 `model_type = 'image'` 改成 `model_type IN ('image', 'image_tool')`，**不新增单价列**，也不需要像 0096 那样处理 `off_peak` / `pending_price_schedule` JSON 新键（0096 降级要逐行 `json_remove`，见 0096:318-340；复用现有键可省掉这一整套）。
3. 计价代码只是把三处 `== "image"` 改成二元集合：`_price_measurement`（:300）、`_validate_rates`（:389）、`ai_usage_query._usage_summary`（:154）；预算预检 `check_image_budget`（ai_media_billing.py:92-98）完全复用。
4. 一次抠图/超分 = 1 次调用 → `image_count = 1`；语义上“每次处理单价”等同于“每张输出图单价”。
5. 对比方案：新增 `image_tool_call_price_nano` + `image_tool_calls` 两列，需同步改 ai_usage_storage 中 `OffPeakPrice` / `UsagePriceSnapshot` / `EffectiveUsagePrice` 三个 dataclass、`_price_payload` 可省略键（:198-204）、`_call_price`、`finish_call` 的 price_fields、`_rates_in_nanos`、`_price_view` 版本指纹、`schemas/ai_usage.py` 的 ModelPrice/UsageRow、`sqlite_restore` 列一致性校验、前端 `UsagePriceRates` 等，改动量约为 0096 级别。

需要接受的代价：

- 账本汇总 `UsageSummary.image_count`（ai_usage_query.py:173,260）会把 image_tool 的次数并入“已记录图片 N 张”（UsageLedgerViews.tsx:82）；若需要分开展示，可在前端行级 `RowUsage` 按 model_type 区分文案，汇总按 model_type 筛选后再看。
- 若厂商按“输出像素/倍率”分档计费，单一每次单价无法表达（当前范围外）。

---

## 3. 图片生成用量记录链路（现状）

1. **取 provider**：画布任务 `CanvasHandler` 在 `canvas_handler.py:1007-1009` 通过 `collaboration_ai_guard.for_task(...)` 建 guard，再 `guard.prepare_provider(ctx.sessionmaker, ctx.factory, ...)`（图片路径的调用点约在 :1097，未逐行核对是否传了 `usage_kind`）。
2. **prepare_provider**（collaboration_ai_guard.py:1060-1158）：校验 binding，读 `AIConfig` 快照 → `ai_config_service.build_provider`（LLMProvider 工厂）→ 包成 `_BoundModelProvider(provider, model, model_type)`（generate_image 内部 `_check(model, "image")`，:220-229）→ `guard_provider`（发送租约 / DispatchHooks）→ `ai_usage_recording.meter_provider(...)`（:1146-1155）。`kind = usage_kind or task.kind or f"{model_type}.generate"`（:1142-1143），画布任务一般是 `drama.canvas`。
3. **meter_provider**（ai_usage_recording.py:377-393）：构造 `UsageCallIdentity(actor_id, payer_id=config.user_id, project_id, chapter_id, task_id, task_key, config_instance_key, provider, model, model_type=config.model_type, kind, author_paid=...)`（ai_usage_storage.py:60-76），`_bind` 时如果是 `_GuardedProvider` 就直接挂 `_usage_binding`，否则包一层 `_MeteredProvider`。
4. **调用 generate_image**：`canvas_handler.py:1303` `job.provider.provider.generate_image(prompt, model, options=options)` → `_MeteredProvider.generate_image`（:314-316）→ `_call` → `record_operation(binding, model)`（:172-208）。
5. **预算预检（图片已有）**：`record_operation` 中 `if binding.identity.model_type == "image": await check_image_budget(db, identity, now=...)`（:182-186）；`check_image_budget`（ai_media_billing.py:92-98）用当前价估算 `image_count=1` 的费用，与账号预算 / 作者承担时的作品预算比较，超额抛 `BadRequestError("预计生成费用超过可用预算")`（:29-52）。音频对应 `check_audio_budget`（:55-89），视频是 `check_video_budget` / `check_frozen_video_budget`（冻结报价）。
6. **计量**：`observed_call`（:239-263）设置 `observe_model_usage(recorder)`；`reports_model_usage=True` 的 provider（openai_compat:97、gemini:219、anthropic:94）在 SDK 边界自己 `model_attempt()`：openai_compat 图片在 `openai_compat.py:255-279` 调 `attempt.set_usage(image_count=sum(有 b64/url 的 data))`；gemini 在 `gemini.py:284,316`。不报告用量的 provider 由 `observed_call` 兜底 `attempt.set_usage(image_count=1)`（:256-257）。
7. **落库**：`ModelAttempt.begin` → `UsageRecorder.begin`（:65-75）`storage.price_snapshot` + `reserve_call`（写 `model_type=identity.model_type`、`price_image_nano` 快照）；`ModelAttempt.finish` → `UsageRecorder.finish` 收集；外层关闭后 `flush` → `_persist_result`（:80-109）`finish_call(measurement=UsageMeasurement(image_count=..., image_source="provider" if not None))`。若在 DispatchHooks 下运行，flush 通过 `hooks.after_close` 延迟到租约关闭之后（:204-208，dispatch_hooks.py:57-71）。

对 image_tool 的影响：专有服务不是 LLMProvider（参照 lip_sync 适配器包）时，上述 2→7 的链路不会自动生效，需要在新执行路径里显式构造 `UsageCallIdentity(model_type="image_tool", kind=...)`，并且 (a) 复用 `record_operation` + `model_attempt()`（需要让 `record_operation` 的图片预检覆盖 image_tool，并在适配器 HTTP 边界接上 `observe_model_http_request` / DispatchHooks 发送租约），或 (b) 参照 `settle_video`（ai_media_billing.py:138-162）调用前 `check_image_budget`，成功后在一个事务里 `reserve_call` + `finish_call(UsageMeasurement(image_count=1))`。协作计费的撤权围栏目前由 `prepare_provider` 的租约提供；video/lip_sync 被排除出 `prepare_provider`，改走 external_jobs 自己的协议（collaboration_ai_guard.py:1071-1074 注释）。

---

## 4. 迁移 0095 结构要点与 0097 需要同步的地方

### 4.1 0095（`backend/alembic/versions/0095_ai_config_lip_sync.py`）

- `revision="0095"`, `down_revision="0094"`（:9-10）。
- `_sqlite_fk_guard()`（:38-79）：仅 SQLite 生效；记录 `PRAGMA foreign_keys` 与 `sqlite_sequence` 高水位 → 在 `autocommit_block` 里关外键 → yield → 恢复 sequence（UPDATE 或 INSERT）→ `PRAGMA foreign_key_check` 有结果就 `RuntimeError` → finally 重新打开外键。0096 原样复制了一份（0096:73-114），只改了报错文案。
- `_usage_table_batch(name, inline_columns)`（:82-94）：SQLite 下 `autoload` 表，把列级 CHECK（如 `ck_ai_model_prices_cached_input_price_nano`、`ck_ai_usage_calls_price_period/cached_input_tokens/price_cached_input_nano`）挪回列上，再 `batch_alter_table(copy_from=table, recreate="always")`，避免之后 DROP COLUMN 时报错。ai_model_prices 的 inline 列为 `("cached_input_price_nano",)`，ai_usage_calls 为 `("price_period","cached_input_tokens","price_cached_input_nano")`。
- upgrade（:109-156）：`ai_external_jobs` kind CHECK；`ai_model_prices` 先 drop 再 create `ck_ai_model_prices_rate_shape`；`ai_usage_calls` 重建 model_type / video_seconds / price_video_nano 三个 CHECK；`drama_canvas_model_preferences` `add_column` + `create_foreign_key(op.f("fk_drama_canvas_model_preferences_<col>_ai_configs"), ondelete="SET NULL")` + `create_index(op.f("ix_drama_canvas_model_preferences_<col>"))`。普通表用 `sqlite_rebuild = {"recreate": "always"}`。
- downgrade（:159-258）：PostgreSQL 先 `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE`（:162-167）；**有损降级拒绝的 evidence SELECT 列表**（:169-182）：
  - `SELECT 1 FROM ai_configs WHERE model_type = 'lip_sync'`
  - `SELECT 1 FROM ai_external_jobs WHERE kind = 'lip_sync'`
  - `SELECT 1 FROM ai_model_prices WHERE model_type = 'lip_sync'`
  - `SELECT 1 FROM ai_usage_calls WHERE model_type = 'lip_sync'`
  - `SELECT 1 FROM drama_canvas_model_preferences WHERE lip_sync_config_id IS NOT NULL`
  - `SELECT 1 FROM tasks WHERE kind = 'drama.canvas_lip_sync'`
  - 视频→视频连线 JOIN 查询
  - 每条后面拼 `LIMIT 1`，任意命中就 `RuntimeError`；接着逐行解析 JSON（节点 settings、结果 params `fingerprint_kind`、工作流模板 graph）（:186-221）；最后按逆序重建约束。
- 0096 降级补充（0096:241-252）：SQLite 先执行 `UPDATE alembic_version SET version_num=version_num` 取写锁；非 sqlite/postgresql 直接拒绝。

### 4.2 0097 推荐结构（照抄 0095/0096 骨架）

- upgrade：`_usage_table_batch("ai_model_prices", ("cached_input_price_nano",))` 把 rate_shape 换成 `model_type IN ('image','image_tool')` 版本；`_usage_table_batch("ai_usage_calls", (...))` 重建 `ck_ai_usage_calls_model_type`；`drama_canvas_model_preferences` 新增两列 + FK + 索引。
- downgrade evidence 建议包含：`ai_configs WHERE model_type='image_tool'`、`ai_model_prices WHERE model_type='image_tool'`、`ai_usage_calls WHERE model_type='image_tool'`、偏好新列 IS NOT NULL、新厂商 provider（若新增）、以及节点 settings / 结果 params / tasks.input 中新增的引擎键（参照 0096:291-316 的 JSON 扫描）。

### 4.3 `sqlite_restore.py` 需要同步的校验（`backend/app/services/backups/sqlite_restore.py`）

- `_snapshot_revision` 按 `int(revision) >= N` 校验结构与版本一致：偏好表 lip_sync 列（:118-139，列存在性 + FK SET NULL + 单列索引）、audio 子槽位列（:140-161）、lip_sync CHECK（:162-190）、音频计价列与 CHECK（:191-217）。0097 要加：新偏好列的存在性 `== (revision >= 97)`、FK / 索引校验、`_check_allows_literal(call_ddl, "ck_ai_usage_calls_model_type", "model_type", "image_tool") == (revision >= 97)`，以及 rate_shape 的 image_tool 校验。
- **注意**：`_check_allows_literal`（:41-48）用 `re.search` 只取 CHECK 表达式里**第一个** `model_type IN (...)`。现在 rate_shape 里第一个 `IN` 是 `('video','lip_sync')`（:175-177 靠这一点判断 lip_sync）。如果 0097 把 image 子句写成 `model_type IN ('image','image_tool')` 并放在 video 子句前面，现有 lip_sync 校验会把 image 的 IN 当作第一个匹配，结果判为 False，revision ≥ 95 的快照会被误拒。可选做法：image 子句写成 `(model_type = 'image' OR model_type = 'image_tool')`，或改写 `_check_allows_literal` 为遍历所有 IN 匹配（`re.finditer`）。

### 4.4 版本号断言

- `exporter.py:39` `APP_SCHEMA = "0096"` → `"0097"`；硬编码 `"0096"` 的测试见 1.5（约 25 个文件）。
- 动态取 head 的测试（`get_current_head()`）不需要改。
- `VERSION = 27`（exporter.py:37）是否升 28 取决于单书备份里是否出现新键（PRD D1 已接受升级）；升级时要加 `importer._migrate_v27_to_v28` 并登记到 `migrate()` steps（importer.py:785-846）。`drama_canvas_model_preferences` 不导出（manifest.py:44），新偏好列不影响单书备份。

---

## 5. 前端：AI 配置页入口与画布细分 Popover

### 5.1 AI 配置页（`frontend/src/pages/AIConfigPage.tsx`）

- 类型选择：`Form.Item name="model_type"`（:455-481）是 Radio.Group，选项来自 `modelTypesFor()` → `MODEL_TYPE_LABELS` 的 key（aiConfigs.ts:59-61）；切换类型时如果当前厂商不支持，会重置为 `providersFor(next)[0]`（:475）。
- 厂商可选集合：`providersFor(modelType)`（:489）← `PROVIDER_MODEL_TYPES`（aiConfigs.ts:46-57）。
- Base URL：提示三元链（:498-517）、必填规则（:520-525）、placeholder（:530-536）。
- 模型名提示：`MODEL_HINTS[modelType][provider]`（:589，表在 :80-112）；手动填写厂商 `MANUAL_MODEL_PROVIDERS`（:114-121）。
- 列表：类型 Tag 颜色 `MODEL_TYPE_COLORS`（:123-130,287-291）；测试列（:353-384）。
- 价格单位表单：AI 配置页“设置单价”按钮（:390 附近）打开 `UsagePriceModal`；字段表 `priceFields`（UsagePriceModal.tsx:38-49）；audio 额外有计价单位 Radio（:17-36,133,186）。image_tool 复用 `per_image` 时只需在 `priceFields` 加一项。
- API 层：`frontend/src/api/aiConfigs.ts`（标签、映射、HELP）；`frontend/src/utils/aiConfigs.ts`（Key 必填/提示逻辑）；`frontend/src/api/aiUsage.ts:43-125`（价格类型 `UsagePriceRates` / `UsageModelPrice`，含 `per_image`）。

### 5.2 画布顶栏音频“配乐/音效”细分 Popover（`frontend/src/plugins/drama/canvas/CanvasModelBar.tsx`）

- 子槽位定义：`AUDIO_SUB_SLOTS`（:30-41），每项 `{ slot, label, hint }`。
- 子选择器 `AudioSubSlotSelector`（:57-138）：读 `settings.values?.[slot]`，失配时显示“配置待确认 / 重读 / 清除”（:81-98），否则 `Select allowClear`，`onChange → settings.change(slot, next ?? null)`，placeholder 是“跟随音频主槽位”。
- 触发器 `audioSubTrigger`（:169-217）：仅在 `type === 'audio'` 时渲染 `Popover trigger="click"`，内容是子选择器列表；按钮带 `Badge dot`（任一子槽位已设置或失配时显示），Tooltip 显示已指定数量；正常态和失配态都会渲染在主槽位旁边（:245,318）。
- 主槽位列表 `CANVAS_MODEL_TYPES.map(...)`（:346-355），`configs={aiConfigs.filter(cfg => cfg.model_type === type)}`。**注意**：子选择器的 `configs` 直接沿用父槽位按 `model_type === type` 过滤的列表（:183）。图片槽位旁的 image_tool 子槽位需要单独传 `aiConfigs.filter(c => c.model_type === 'image_tool')`，不能复用图片槽位的 configs。另外，若 `'image_tool'` 不加进 `CANVAS_MODEL_TYPES`（不作为独立主槽位），就要保证 `TYPE_ICONS`（:22-28）、`useAIModelSource` 等以 `CanvasModelType` 为键的表不会出错。
- 状态 hook `useCanvasModelSettings`（useCanvasModelSettings.ts:27-146）：`canvasApi.getModels`（GET）→ `confirmCanvasModel` 按 `slotModelType(slot)` + `instance_key` 核对目录（canvasModels.ts:53-70）；失配时自动刷新目录一次（:54-69）；`change(slot,id)` 校验 `seen.model_type === slotModelType(slot)` 后调 `canvasApi.setModel(cid, slot, id, current, seen.instance_key)`（:103-134）。
- 后端接口：`GET/PATCH /plugins/drama/canvases/{cid}/models`（`backend/app/plugins/drama/api/canvas.py:114-125`）→ `services/canvas_models.read_models / update_models`（:50-89）；PATCH 体 `{ [slot]: id, expected_instances: { [slot]: instance_key } }`（前端 `canvas/api.ts:79-97`）；服务端按 `SLOT_MODEL_TYPE[kind]` 校验类型（:71-72）、校验 `expected_instances`（:73-75），并顺手清除已改类的失效引用（:77-79）。任务受理时由 `resolve_canvas_model_id(db, canvas_id, actor_id, model_type, audio_mode=...)`（:92-130）解析：audio 按 `bgm/sfx` 先取子槽位再回退主槽位。
- 前端提交时解析：`CanvasPage.tsx:2124-2170` `handleSubmitImageEdit` 用 `resolveCanvasTaskModel('image', ...)` 取图片模型；专有引擎需要在这里增加 image_tool 子槽位解析并附带 `expected_config_instance_key`。

---

## 新增 `image_tool` 类型改动清单汇总

| 层 | 文件 | 改动 | 必须/可能 |
|---|---|---|---|
| 迁移 | `backend/alembic/versions/0097_*.py`（新） | rate_shape 改 `image`→`image/image_tool`；usage model_type CHECK 加值；偏好表两列+FK+索引；降级 evidence 守卫 | 必须 |
| ORM | `backend/app/models/ai_usage.py:52-68,144-147` | 同步两条 CHECK | 必须 |
| ORM | `backend/app/plugins/drama/canvas_models.py:277-293` | 新增 `image_remove_bg_config_id`、`image_upscale_config_id` | 必须 |
| Schema | `backend/app/schemas/ai_config.py:7-70` | ModelType、（新厂商）ProviderName、白名单、`check_model_provider`、`check_video_endpoint` | 必须 |
| Schema | `backend/app/plugins/drama/canvas_schemas.py:1382-1392` | CanvasModelKind / CanvasModels 新字段 | 必须 |
| 服务 | `backend/app/services/ai_config_service.py:291-298,352-377` | 标签；`_test_image_tool_config` 分派 | 必须 |
| 服务 | `backend/app/services/project_ai_config.py:39,227,577,694,860` | 五处允许集合 | 必须 |
| 服务 | `backend/app/services/collaboration_ai_guard.py:291,1071-1074` | 允许集合；（独立适配器时）排除出 prepare_provider | 必须 |
| 服务 | `backend/app/services/task_engine/admission.py:136-161` | image_tool 适配器的可用性/DNS 分支 | 必须（独立适配器时） |
| 计价 | `backend/app/services/ai_usage_storage.py:300,389` | `image` → `("image","image_tool")` | 必须 |
| 计价 | `backend/app/services/ai_usage_query.py:154` | missing_usage 分支 | 必须 |
| 计价 | `backend/app/services/ai_usage_recording.py:182` | 图片预算预检覆盖 image_tool（若复用 record_operation） | 可能 |
| 适配器 | `backend/app/ai/providers/image_tool/`（新） | base + 厂商实现 + `build_image_tool_provider` | 必须（D1） |
| 画布 | `backend/app/plugins/drama/services/canvas_models.py:14-22,92-130` | SLOT_MODEL_TYPE；按 edit_mode 解析子槽位 | 必须 |
| 画布 | `canvas_handler.py:1300-1333`、`services/canvas_image_edit.py:399,512`、`canvas_schemas.py:36` | 引擎分派、参数、preflight model_type | 必须（业务） |
| 插件 | `backend/app/plugins/drama/manifest.py:30-39` | 独立 handler 才需要改 | 可能 |
| 外部任务 | `backend/app/ai/external_jobs.py`、`models/ai_external_jobs.py:15` | 仅异步轮询型服务 | 可能 |
| 备份 | `backend/app/services/backups/sqlite_restore.py:105-217` | 0097 列/FK/索引/CHECK 一致性；注意 `_check_allows_literal` 只看第一个 IN | 必须 |
| 备份 | `backend/app/services/project_transfer/exporter.py:37-39` | `APP_SCHEMA="0097"`；（有新键时）VERSION 28 | 必须 / 可能 |
| 备份 | `backend/app/services/project_transfer/importer.py:785-846` | `_migrate_v27_to_v28` | 可能 |
| 前端类型 | `frontend/src/api/types.ts:521-535` | ModelType（+ProviderName） | 必须 |
| 前端配置 | `frontend/src/api/aiConfigs.ts:24-69` | 标签、映射、HELP | 必须 |
| 前端配置 | `frontend/src/pages/AIConfigPage.tsx:80-130,455-579` | HINTS、颜色、手动厂商、HELP、Base URL 提示/必填 | 必须 |
| 前端配置 | `frontend/src/utils/aiConfigs.ts:115-177` | 空 Key / 提示 | 可能 |
| 前端计价 | `frontend/src/components/aiUsage/UsagePriceModal.tsx:38-49` | `image_tool: per_image（每次处理）` | 必须 |
| 前端账本 | `frontend/src/components/aiUsage/UsageLedgerViews.tsx:13-22,52-64,82` | 行级用量文案；汇总文案 | 必须 |
| 前端画布 | `frontend/src/plugins/drama/canvas/canvasModels.ts:6-28,72-174` | 类型/槽位常量、slotModelType、子槽位解析 | 必须 |
| 前端画布 | `frontend/src/plugins/drama/canvas/CanvasModelBar.tsx:30-217,346-355` | 图片槽位旁细分 Popover（configs 按 image_tool 过滤） | 必须 |
| 前端画布 | `frontend/src/plugins/drama/canvas/CanvasPage.tsx:2124-2170`、`CanvasImageStudioModal.tsx` | 引擎切换与请求模型解析 | 必须（业务） |
| 测试 | 约 25 个 `app_schema == "0096"` 断言；`test_drama_canvas_models.py:30-40,171-175`；迁移冻结测试；前端 `kb.test.ts:124`、`canvasModels.test.ts:46,149`、`CanvasModelBar.test.ts` | 同步 | 必须 |

## Caveats / Not Found

- 没有逐行核对图片节点生成在 `canvas_handler.py:~1097` 调 `prepare_provider` 时是否传了 `usage_kind`；kind 取值按 `collaboration_ai_guard.py:1142-1143` 的默认规则推断为 `task.kind`（`drama.canvas`）。
- 没有展开 `schemas/ai_usage.py:150-200` 中 `ModelPrice` 是否有按 model_type 的校验器（只看到 `per_image` 字段定义）；实际按类型的校验在 `ai_usage_storage._validate_rates`。
- 没有检查前端账本筛选控件（模型类型下拉）的选项来源，推测来自 `MODEL_TYPE_LABELS`，加键后会自动出现。
- 推荐复用 `image_price_nano` 的代价：账本汇总 `image_count` 会把“次”和“张”合在一起，需要产品确认是否可以接受。

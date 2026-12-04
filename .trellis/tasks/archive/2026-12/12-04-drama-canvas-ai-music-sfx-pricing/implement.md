# 执行计划：AI 音乐与环境音效生成（Text-to-Music / Text-to-SFX）与音频计价

> 按可独立验证的薄切片（S1 → S7）顺序推进；每完成一个切片即跑对应单测，最后执行完整门禁与规范/README/TODOS 同步。

## Ordered Implementation Checklist

### S1. 数据库迁移 `0096`、`sqlite_restore`、核心模型与历史冻结测试适配
- [ ] 更新 `backend/app/models/ai_usage.py`：定义 `MAX_AUDIO_CHARS = 1_000_000`、`MAX_AUDIO_DURATION_MS = 1_800_000`、`MAX_AUDIO_CALLS = 1_000`；`AiModelPrice` 新增三列音频单价与更新后的 `rate_shape` 约束；`AiUsageCall` 新增 6 列音频计量/单价快照与命名 CHECK。
- [ ] 更新 `backend/app/plugins/drama/canvas_models.py`：`DramaCanvasModelPreference` 新增 `audio_bgm_config_id` / `audio_sfx_config_id`（外键 `SET NULL` + 单列索引）。
- [ ] 新增 `backend/alembic/versions/0096_audio_music_sfx_pricing.py`（`down_revision = "0095"`）：
  - 使用 `_sqlite_fk_guard` 与 `_usage_table_batch`（保留 SQLite 列级 CHECK 归属与 `sqlite_sequence` 高水位）；
  - 完备降级保护：PG 锁定 8 张表（含 `drama_canvas_results`、`tasks`），检查 `ai_configs`、`ai_model_prices`（含 `off_peak` JSON）、`ai_usage_calls`（含 `pending_price_schedule` 顶层与 `off_peak`）、`drama_canvas_model_preferences`、`drama_canvas_nodes`、`drama_canvas_results.params`、`drama_canvas_workflows` 与 `tasks.input`，并在降级回退前显式清理 JSON `null` 键。
- [ ] 更新 `backend/app/services/backups/sqlite_restore.py`：新增适配 `= 'audio'` 约束的 `_check_has_audio_rate_shape` 及 `revision >= 96` 对三张表的新列/CHECK/FK/索引双向校验（保持 `0093`/`0095` 正反校验不变）。
- [ ] 更新三处历史冻结结构测试 helper（保持历史迁移文件本身只读不改）：
  - `backend/tests/test_ai_usage_migration.py`（`0061–0063` helper 排除 `0096` 新增音频列与 CHECK）；
  - `backend/tests/test_ai_external_jobs_migration.py`（`0082`/`0095` helper 排除 `0096` 新增音频列与 CHECK）；
  - `backend/tests/test_drama_canvas_models.py`（`0093` 冻结外键检查排除 `audio_bgm_config_id` / `audio_sfx_config_id`）。

### S2. 音频 Provider 目录（MiniMax / ElevenLabs / OpenAI 兼容）、可信白名单与安全测试
- [ ] 更新 `backend/app/schemas/ai_config.py`：`ProviderName` 新增 `"elevenlabs"`，`AUDIO_PROVIDERS = {"openai_compat", "minimax", "elevenlabs"}`，同步 `check_model_provider` 与端点校验。
- [ ] 扩展 `backend/app/ai/providers/base.py` 与 `usage.py`：新增 `MusicOptions`、`SfxOptions`、`GeneratedAudio.duration_ms`、`ModelListUnsupportedError`、`LLMProvider.generate_music/generate_sfx`，以及 `ModelUsage`/`ModelAttempt` 的 `audio_chars`/`audio_duration_ms`/`audio_calls`。
- [ ] 新建 `backend/app/ai/providers/audio/`（`payload.py`、`stream_io.py`、`duration.py`、`minimax.py`、`elevenlabs.py`、`__init__.py`），保留 `audio_tts.py` 兼容导出：
  - 修复原 MiniMax `model_client_event_hooks()` 零参调用缺陷；
  - 所有适配器统一流式分块限额读取（50 MiB 二进制 / 104 MiB hex JSON / 70 MiB base64 JSON，解码前长度校验 + 魔数验证）；
  - ElevenLabs 三个端点均将 `output_format` 放入 URL query，WAV 请求走 `pcm_44100` 本地封装标准 WAV；
  - OpenAI 兼容扩展 `generate_music` / `generate_sfx`，且 `list_models()` 仅在 404/405/501 抛 `ModelListUnsupportedError`。
- [ ] 完成两处可信类型登记与三层代理透传：
  - `providers/__init__.py` 注册 `elevenlabs`；
  - `collaboration_ai_guard.py` 登记 `_PROVIDER_TYPES["elevenlabs"]` 并在 `_BoundModelProvider` 新增 `generate_music`/`generate_sfx`（调用 `self._check(model, "audio")`）；
  - `ai_dispatch.py` 登记可信 provider 表并在 `_GuardedProvider` 透传 `generate_music`/`generate_sfx` 与 `AudioCallContext`；
  - `ai_usage_recording.py` 透传 `AudioCallContext` 至 `record_operation` 与 `observed_call`（统一真实适配器与 FakeLLM 计量上下文）。
- [ ] 更新 `backend/app/services/ai_config_service.py`：`elevenlabs` 密钥校验、`list_models` 支持及 `_test_audio_config` 零高费安全策略（单总超时、OpenAI 兼容仅 404/405/501 且非音乐/音效模型回退短 TTS）。

### S3. 音频计价、精准计量结算与预算预检（后端）
- [ ] 更新 `backend/app/schemas/ai_usage.py`、`services/ai_usage_storage.py`、`services/ai_usage_query.py`：
  - 实现 `per_1k_chars` / `per_audio_second` / `per_audio_call` 互斥单价校验与分时同单位校验；
  - `_price_payload`（`asdict`）与 `_price_view`（版本指纹）双路径省略 `None` 音频字段，保持旧模型价格指纹不变；
  - 闭合 `ModelAttempt → ModelUsage → UsageRecorder → UsageMeasurement → _normalized → finish_call → query` 完整传播链（出站前设 `audio_chars`，成功后设 `audio_duration_ms`/`audio_calls`，正确处理 `not_sent`/`unconfirmed`/响应头后取消）；
  - `_price_measurement` 按配置单位判定 `missing_usage`，`_usage_summary.unknown_usage_calls` 仅依据公开计量列判定（保证代付隐私一致）。
- [ ] 更新 `backend/app/services/ai_media_billing.py`：实现 `check_audio_budget`（字符/次/显式秒数精确拦截，未指定秒数按秒价仅拦已超额）。

### S4. 短剧画布后端：三模式校验、结果模式冻结、分模式偏好、时间线、对口型隔离与备份 v27
- [ ] 更新 `backend/app/plugins/drama/canvas_schemas.py`：新增 `AudioNodeMode`、严格数值校验 `StrictFiniteDuration`（强转前拒布尔/字符串；`video` 严格 int，`bgm` 3–300，`sfx` 0.5–30，`tts` 禁填）、`instrumental`/`style_tags`/`prompt_influence`/`loop`，以及 `CanvasModels` 的 `audio_bgm`/`audio_sfx`。
- [ ] 更新 `backend/app/plugins/drama/services/canvas.py`、`canvas_workflows.py`、`agent_tools.py`：`validate_duration_settings` 按 `node_type` 隔离（仅视频套分镜范围），并扩展 `AgentNodeSettings` 与工作流模板参数白名单。
- [ ] 更新 `backend/app/plugins/drama/services/canvas_models.py`、`canvas_run.py`、`canvas_handler.py`、`services/canvas_media.py`、`services/canvas_fingerprint.py`：
  - `SLOT_MODEL_TYPE` 映射与按 `audio_mode` 解析 `audio_bgm`/`audio_sfx` → `audio` 回退；
  - 生成与上传结果均冻结 `params["audio_mode"]`，提供共享解析函数 `resolve_audio_result_mode`；
  - `canvas_handler.py` 受理前调用 `check_audio_budget`、按模式分发生成并写 32 柱波形与指纹。
- [ ] 更新 `backend/app/plugins/drama/services/canvas_timeline.py` 与 `canvas_lip_sync_handler.py`：按选中结果冻结模式映射音轨、过滤字幕，并在对口型入口拒绝 `bgm`/`sfx` 音频结果。
- [ ] 升级单书备份至 `VERSION = 27` / `APP_SCHEMA = "0096"`（`exporter.py`、`importer.py` 新增 `_migrate_v26_to_v27`），并全库 grep 更新所有备份版本断言（含非元组形式）。

### S5. 前端：模型配置、单价弹窗、用量视图与画布三模式音频交互
- [ ] 更新 `frontend/src/api/{types.ts,aiConfigs.ts,aiUsage.ts}`、`utils/aiConfigs.ts`、`pages/AIConfigPage.tsx`：接入 `elevenlabs`、开放 `audio` 模型「设置单价」、补模型提示与「获取模型」。
- [ ] 更新 `frontend/src/components/aiUsage/{UsagePriceModal.tsx,UsageLedgerViews.tsx}`：音频互斥三选一计价单位切换（含分时同单位）与全视图音频用量/单价展示。
- [ ] 更新 `frontend/src/plugins/drama/canvas/{types.ts,api.ts,canvasModels.ts,useCanvasModelSettings.ts,CanvasModelBar.tsx,CanvasAudioNode.tsx,NodeDetails.tsx,CanvasTimelineDock.tsx,CanvasVideoLipSyncModal.tsx,CanvasPage.tsx,nodeContext.ts,model.ts,controller.ts,subtitles.ts,layout.ts}`：
  - `CanvasModelBar` 5 主槽位 + 音频槽「配乐/音效」浮层，全部使用 `slotModelType(slot)` 核验实例键与 `unavailable`；
  - `CanvasAudioNode` & `NodeDetails` 支持三模式切换、模式控件、结果冻结模式展示与「一键加入时间线」（同节点同类型去重定位提示 + 50 轨上限校验）；
  - `model.ts` / `controller.ts` 为 `set_timeline` 增加基线比对 409 冲突守卫与安全合并/显式冲突；
  - `subtitles.ts`、`CanvasVideoLipSyncModal.tsx` 与 `CanvasPage.tsx` 按选中结果冻结模式隔离字幕提取与对口型；
  - `layout.ts` 保留新音频字段；零硬编码颜色且保持 `@xyflow/react` 懒加载隔离。

### S6. 测试替身升级、专项测试与完整回归
- [ ] 升级 `backend/tests/helpers.py`（FakeLLM 支持 `generate_music`/`generate_sfx`/`elevenlabs`/`list_models`），更新 `backend/tests/test_drama_canvas_m4.py` 等依赖旧 `_test_audio_config` 的断言。
- [ ] 新增后端专项测试：
  - `backend/tests/test_audio_providers_contract.py`（真实适配器 + `httpx.MockTransport`：MiniMax hooks 修复/TTS/Music、ElevenLabs 可信白名单/撤权/query `output_format`/字节魔数/TTS/Music/SFX/Models、OpenAI 兼容三端点与 404/405/501 vs 401/429/500 测试回退次数断言、无/伪造 `Content-Length` 与分块超限防 OOM、时长探测）
  - `backend/tests/test_ai_usage_audio_pricing.py`（三单价互斥与分时同单位、旧价格指纹不变、最大合法乘积与首次越界、统一上下文 Fake/真实一致、发送前拒绝/无响应头中断/响应头后取消/重试、字符/次数价缺时长可结算、秒价缺时长记 `missing_usage`、`unknown_usage_calls` 代付一致性、预算预检）
  - `backend/tests/test_drama_canvas_audio_music_sfx.py`（三模式严格校验含拒布尔/字符串与服务层时长隔离、分模式偏好路由与整组/过期重跑、结果模式冻结含上传与切模式未重跑/回切历史、字幕过滤、对口型拒绝 BGM/SFX、自动时间线与 M5 导出、工作流与智能体、单书备份 v27 往返与旧版拒收、迁移 `0096` 升级/降级反例（残留快照/结果历史/任务快照/JSON null 清理/失败无变更）与 `sqlite_restore` 0093/0095/0096 正反恢复校验）
- [ ] 新增/扩展前端 Vitest 测试（`UsagePriceModal`、`UsageLedgerViews`、`AIConfigPage.test.ts`、`canvasModels.test.ts`、`subtitles.test.ts`、`model.test.ts`/`controller.test.ts` 并发时间线 409 冲突与去重、`lipSync.test.ts`、音频节点交互、`noHardcodedColors.test.ts`）。

### S7. 完整门禁验证、规范与文档同步
- [ ] 执行后端与前端完整门禁；
- [ ] 同步更新 `.trellis/spec/backend/{ai-media-models.md,ai-usage.md,drama.md,project-transfer.md}`、根目录 `README.md` 与 `TODOS.md`（勾选第 41 项并如实记录验证边界；未配置隔离 PG 时不得标为 PG 已通过）。

---

## Validation Commands

```bash
# 1. 后端风格与新增专项
cd backend && uv run ruff check .
cd backend && uv run pytest \
  tests/test_audio_providers_contract.py \
  tests/test_ai_usage_audio_pricing.py \
  tests/test_drama_canvas_audio_music_sfx.py

# 2. 迁移、冻结结构、恢复与备份专项
cd backend && uv run pytest \
  tests/test_migrations.py \
  tests/test_ai_usage_migration.py \
  tests/test_ai_external_jobs_migration.py \
  tests/test_drama_canvas_models.py \
  tests/test_drama_canvas_migration.py \
  tests/test_backup_migrations.py \
  tests/test_project_transfer*.py \
  tests/test_consistency*_transfer.py \
  tests/test_plugin_docs_consistency.py

# 3. 后端 SQLite 全量门禁（最终收口前必跑；若配置 AINOVEL_POSTGRES_TEST_URL 则另行串行 pytest -n 0 跑 PG 专项）
cd backend && uv run pytest -n 4 --dist loadfile --durations=20

# 4. 前端静态检查、懒加载构建与全量 Vitest（含主题配色守卫）
cd frontend && npm run lint && npm run build && npx vitest run
```

---

## Risky Files & Verification Checkpoints

- **高风险文件**：
  - `backend/alembic/versions/0096_audio_music_sfx_pricing.py` & `backend/app/services/backups/sqlite_restore.py`：保留 SQLite 列级 CHECK 与 `sqlite_sequence`，完备降级检查 + JSON `null` 清理，且绝不改动 `0093`/`0095` 迁移文件。
  - `backend/app/services/ai_dispatch.py` & `collaboration_ai_guard.py`：同步登记 `ElevenLabsAudioProvider` 可信类白名单并修复零参 `model_client_event_hooks()`。
  - `backend/app/services/ai_usage_storage.py` & `ai_usage_query.py`：旧模型价格版本指纹、异常/取消计量与代付脱敏 `unknown_usage_calls`。
  - `backend/app/plugins/drama/services/canvas.py` & `frontend/src/plugins/drama/canvas/model.ts`：业务层时长隔离与时间线 409 基线冲突守卫。
- **阶段验证检查点**：
  - S1 完成后先跑迁移/冻结/恢复专项（确认 0061–0063/0082/0093/0095/0096 全部绿灯）；
  - S2/S3 完成后先跑音频真实适配器契约与计价预算回归；
  - S4/S5/S6 完成后跑完整前后端全量门禁。

## Pre-Start Checklist

- [x] `prd.md` 已根据 16 项 Codex 二审发现完成修订与无损收敛
- [x] `design.md` 已补全所有跨层契约、白名单、流式限额、降级守卫、并发冲突与快照回滚规范
- [x] `implement.md` 已覆盖全部文件清单、冻结测试适配、替身升级与全量门禁命令
- [x] `implement.jsonl` 与 `check.jsonl` 已填入真实规范与调研条目并通过 `task.py validate`
- [ ] 等待用户明确批准更新后的最终规划摘要后再执行 `task.py start`

# F-03 阅读器云端多角色神经 TTS 与有声书导出静态代码审查报告

- **基线提交**：`main @ b46b8fb4`
- **审查范围**：工作区 `backend/` 63 个文件与 `frontend/` 16 个文件的全量未提交改动（含已跟踪修改与新增未跟踪文件）
- **专项核查通过项摘要**：
  - **迁移 `0101`、整库恢复与单书备份 `v30`**：`0101_reader_cloud_tts_audiobook.py` 在 PG `ACCESS EXCLUSIVE` 表锁与 SQLite 写锁内完整拦截 5 张业务表非空数据及活跃任务的有损降级；`sqlite_restore.py` 完成 `0100 <-> 0101` 双向表结构/CHECK/`AUTOINCREMENT` 校验；单书备份 `v30` 准确导出 `reader_tts_voices` 与排除 `revision` 的 `reader_tts_chapter_cues`，排除 3 张实例/媒体表并输出迁移提示，拒绝 `v1–v29` 夹带，且 `agent/effects.py` 与 `chapter_delete_guard.py` 删章/撤销隔离兼容。
  - **计费、配额、媒体生命周期与多租户读隔离**：单句试听、整章合成与带补齐的有声书导出均经 `collaboration_ai_guard`、`ai_media_billing.check_audio_budget`（`kind="reader.cloud_tts"`）与 `media_service` 配额预检；并发试听撞唯一键、合成异常、导出失败/取消及删除导出记录均在事务内调用 `cleanup.mark_deleted` 回收媒体对象；`viewer` 与纯代管非协作者管理员对他人音频模型零信息泄露，非本人任务隐藏 `task_id` / `task_key`，中途撤权即时终止任务。
  - **确定性分句、FFmpeg 有声书管线与三底色主题**：前后端 `ReaderChapterContent`（剥离作者的话与私有区块）码点分句及 UTF-16 引语归属长度阈值 1:1 对齐；`render_audiobook` 采用受控临时目录、安全数字 `concat` 清单、`;FFMETADATA1` 特殊字符及反斜杠结尾章名转义，并按实测解码 PCM 采样帧累加对齐 M4B `[CHAPTER]` 书签与 `.srt` / `.lrc` 时间轴；前端 `READER_TONES`（`light` / `sepia` / `dark`）零硬编码色值，双 `<audio>` 播放器在切章、切引擎、离页与失权时立即停播并失效旧回调。

---

## Findings

### 1. [P1] 隔离作品共享 `audio_config_id`，防止协作者覆盖作者配置或遗留已撤权私有引用
- **文件与行号**：[reader_cloud_tts_service.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/reader_cloud_tts_service.py#L199-L204)（关联读取逻辑见 [reader_cloud_tts_service.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/reader_cloud_tts_service.py#L132-L148)）
- **说明**：`ReaderTtsSetting` 是按 `project_id` 唯一共享的作品级配置行，而 `selection()` 在 `settings.audio_config_id` 不属于当前 `actor` 时会将其脱敏置为 `None`（第 147–148 行），但 `update_config()` 对任意具备 `ai.use` 的协作者（`editor`）仍无条件执行 `row.audio_config_id = body.audio_config_id`。当作者已为作品选定非默认音频配置后，无个人音频配置的 `editor` 只要修改任意角色音色、停顿时长或执行 AI 分角，前端全量提交的 `audio_config_id: null` 就会静默清空作者保存的 `audio_config_id`，导致作者下次打开时回退到其他默认模型并使整书句段缓存哈希失配；反之若 `editor` 选用了个人 `AIConfig`，该私有配置 ID 会覆盖写入作品共享行，且第 135–136 行 `keys.where(AIConfig.id == settings.audio_config_id)` 未限定 `AIConfig.user_id == project.user_id`（或有效成员身份），即使该协作者事后被撤权，作品的 `cache_model` 仍会继续读取已撤权成员的私有 `AIConfig`（违背 [.trellis/spec/backend/ai-usage.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/spec/backend/ai-usage.md#L56-L56) 中模型身份归属隔离原则）。

### 2. [P1] 云端 AI 分角需按当前生效音频厂商过滤候选音色目录
- **文件与行号**：[ReaderCloudCastingPanel.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/reader/ReaderCloudCastingPanel.tsx#L514-L519)
- **说明**：`GET /cloud-tts/config` 返回的 `voice_catalog` 固定包含 `openai_compat`、`minimax`、`elevenlabs` 三家厂商的全部预设音色，而 `handleRunAiCasting` 未按 `config.effective_provider` 过滤便将三家音色展平混入 `candidates` 提交给 `/ai-casting`，随后又将模型为区分人物而跨厂商挑选的 `voice_id`（例如在 OpenAI 项目中分配 MiniMax 的 `female-shaonv` 或 ElevenLabs 的 `21m00Tcm4TlvDq8ikWAM`）自动持久化至 `PUT /cloud-tts/config`。只要用户在任一单厂商音频配置下对含未绑定角色的章节执行「AI 分角」，后续点击「合成整章语音」或「试听」即会因跨厂商 `voice_id` 非法而被上游 TTS 接口拒绝失败。

### 3. [P2] 保留后台语音合成失败原因，避免被 `loadCloudPlan` 立即清空
- **文件与行号**：[ReaderPage.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/pages/ReaderPage.tsx#L590-L597)（关联清空位置见 [ReaderPage.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/pages/ReaderPage.tsx#L555-L557)）
- **说明**：当后台 `reader.tts_synthesize` 任务因自定义 `voice_id` 无效、上游模型报错或运行中途触发预算/媒体配额上限而以 `failed` / `interrupted` 结束时，`subscribeTask.then` 先调用 `setCloudPlanError(end.detail)`，紧接着在下一行执行 `void loadCloudPlan(true)`；由于 `GET /reader/chapters/{cid}/cloud-tts` 仍正常返回 `200` 部分缓存计划，`loadCloudPlan` 内的 `setCloudPlanError(null)` 会在数毫秒内将刚刚写入的任务失败原因覆盖清空，导致配音抽屉中的错误提示条一闪而逝、用户看不到任何合成失败原因（违背 [.trellis/spec/frontend/quality-guidelines.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/spec/frontend/quality-guidelines.md#L70-L70) 禁止在用户操作中静默吞掉错误的要求）。

### 4. [P2] 对齐角色默认音色回退链与当前厂商默认音色
- **文件与行号**：[ReaderCloudCastingPanel.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/reader/ReaderCloudCastingPanel.tsx#L209-L218)
- **说明**：后端 `_make_plan` 对未单独绑定音色的对白角色按 `voices[role] -> voices["@dialogue"] -> voices["@narrator"] -> DEFAULT_VOICES[provider]` 解析音色，但前端 `effectiveVoiceIdForRole` 跳过了 `DIALOGUE_ROLE`（`@dialogue`），直接优先取 `NARRATOR_ROLE`（`@narrator`），且兜底 `defaultCatalogVoiceId` 恒取 `voice_catalog[0]`（即 OpenAI 的 `alloy`）。当用户为「未指定角色（`@dialogue`）」和「旁白（`@narrator`）」设置了不同音色、而具体角色保持默认继承时，点击该角色的「试听」会误播旁白音色，展开调音点击「应用设置」还会把旁白 `voice_id` 固化写入该角色；若在 MiniMax 或 ElevenLabs 模型下打开纯对白章节且未显式保存旁白音色，试听还会因回退提交 `alloy` 而报错。

### 5. [P2] 单句台词试听在角色继承语速或固定情绪时需复用 `matchedSeg` 参数
- **文件与行号**：[ReaderCloudCastingPanel.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/reader/ReaderCloudCastingPanel.tsx#L406-L416)
- **说明**：在 `handlePreviewCue` 试听未缓存台词时，若该台词说话人未在 `config.voices` 单独建行、而是继承了 `@dialogue` 或 `@narrator` 配置的非 `1.0` 语速或固定情绪，`plan.segments` 中的 `matchedSeg` 已算好继承后的 `speed` 与 `emotion`，但请求体仍按 `voiceBySpeaker.get(role)` 发送 `speed: existing?.speed ?? 1.0` 与 `emotion: (existing?.emotion as ReaderEmotion) || cue.emotion`。这会导致付费试听按错误参数生成另一份 `segment_hash`，`onReloadPlan()` 刷新后该句在章节计划中依然处于「需合成 1 句」未命中状态，整章合成时会被重复计费合成第二次。

### 6. [P3] 清理新增测试文件末尾多余空行以通过暂存空白门禁
- **文件与行号**：[test_reader_cloud_tts_audiobook.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/tests/test_reader_cloud_tts_audiobook.py#L869-L871)
- **说明**：新增未跟踪文件 `backend/tests/test_reader_cloud_tts_audiobook.py` 第 871 行存在多余文件末尾空行（`git diff --no-index --check /dev/null backend/tests/test_reader_cloud_tts_audiobook.py` 报 `new blank line at EOF`）；普通 `git diff --check` 仅检查已跟踪文件因而未暴露，但在暂存提交执行仓库强制门禁 `git diff --cached --check` 时会直接失败退出（见 [.trellis/spec/frontend/quality-guidelines.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/spec/frontend/quality-guidelines.md#L23-L25)）。

---

**Overall correctness**: `patch is incorrect`

当前补丁的数据库迁移 `0101`、单书备份 `v30`、FFmpeg MP3/M4B 章节书签及字幕时间轴对齐、三层计费/配额预检与阅读器三底色双引擎播放整体实现扎实，但存在 2 项 P1 功能与多租户配置隔离缺陷（协作者更新配音设置会覆盖/污染作品共享 `audio_config_id`、云端 AI 分角跨厂商混选音色导致后续合成失败）及 3 项 P2 交互计费边界问题、1 项 P3 暂存空白门禁问题，需在合入前修复。

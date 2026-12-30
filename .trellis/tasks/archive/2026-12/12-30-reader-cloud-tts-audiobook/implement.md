# 实施计划：阅读器接入云端多角色神经 TTS 与有声书导出（F-03）

## 1. 模块职责与正交文件切分

| 轨道 | 负责文件 | 说明 |
| --- | --- | --- |
| **前端视觉与交互规范（Phase 1）** | `.trellis/tasks/12-30-reader-cloud-tts-audiobook/research/ui-design.md` | 由 `前端设计师` 设计阅读页（浅色/护眼羊皮纸/暗色三底色 `READER_TONES` 兼容！）下的「本机 / 云端双引擎配音抽屉」、缓存命中与改稿失效状态条、边合成边跟读播放条、有声书与字幕（MP3/M4B + SRT/LRC）导出面板、`viewer` 只读共听态及 `375px` 窄屏规范 |
| **后端迁移、TTS缓存、FFmpeg有声书与测试（Phase 2 轨道 A）** | `backend/app/models/reader_tts.py` & `backend/app/models/__init__.py`<br>`backend/alembic/versions/0101_reader_cloud_tts_audiobook.py`<br>`backend/app/services/backups/sqlite_restore.py`<br>`backend/app/services/project_transfer/{exporter,importer,registry}.py` & `backend/app/services/agent/effects.py`<br>`backend/app/media/ffmpeg.py`<br>`backend/app/schemas/reader_tts.py`<br>`backend/app/services/reader_script_service.py`<br>`backend/app/services/reader_cloud_tts_service.py`<br>`backend/app/services/reader_audiobook_service.py`<br>`backend/app/services/task_engine/handlers/reader_tts.py`（及任务注册表）<br>`backend/app/api/v1/reader.py`<br>`backend/tests/test_reader_cloud_tts_audiobook.py` 及存量 `(29, "0100") -> (30, "0101")` 版本断言同步 | 落地 `0101` 迁移与有损降级守卫、`sqlite_restore` 双向校验、备份 `v30`（导出纯文本音色/分角、排除媒体/配置表并添加迁移提示）、确定性分句与增量句段缓存、预算与媒体配额门禁、`reader.tts_synthesize` 与 `reader.audiobook_export` 任务、FFmpeg MP3/M4B `[CHAPTER]` 书签合成及 SRT/LRC 字幕导出 |
| **前端阅读器双引擎播放、云端配音与有声书导出面板及测试（Phase 2 轨道 B，仅限 `antigravity`）** | `frontend/src/api/types.ts` & `frontend/src/api/reader.ts`<br>`frontend/src/utils/readerCloudTts.ts` & `frontend/src/utils/readerCloudTts.test.ts`<br>`frontend/src/hooks/useCloudReadAloud.ts` & `frontend/src/hooks/useCloudReadAloud.test.ts`<br>`frontend/src/components/reader/{ReaderCloudCastingPanel,ReaderAudiobookPanel}.tsx`（及测试）<br>`frontend/src/pages/ReaderPage.tsx` & `frontend/src/pages/ReaderPage.css` | 落地本机/云端双引擎切换、双 `<audio>` 预加载跟读与段落高亮/倍速、角色云端音色预设+自定义输入与试听、增量缓存与边合成边听状态联动、单章/多章 MP3/M4B + SRT/LRC 导出面板、`READER_TONES` 三底色自适应与零硬编码色值 |
| **规范与文档同步（Phase 3 收口）** | `.trellis/spec/backend/{reader,media-storage,project-transfer,ai-usage,index}.md`<br>`.trellis/spec/frontend/index.md`<br>`README.md`<br>`TASKS.md` | 同步 `0101` / `v30`、云端多角色 TTS 缓存/计费与 FFmpeg MP3/M4B/SRT/LRC 导出契约，勾选 `TASKS.md` F-03（完成全部 3 项 P0！） |

---

## 2. 有序执行步骤

1. **[Phase 1 · 视觉设计]** 重置并唤醒 `前端设计师` 产出 `research/ui-design.md`（重点兼顾 `ReaderPage` 特有的浅色/护眼 sepia/暗色三套阅读底色与零硬编码色值，不修改业务源码）。
2. **[Phase 1 · 规划门禁]** 呈交最终规划摘要由用户审批，获批后运行 `task.py start 12-30-reader-cloud-tts-audiobook`。
3. **[Phase 2 · 编码落地]** `总控工程师` 并行推进后端（`codex`）与前端（**严格使用 `antigravity`，禁用 `claude-code`**）实现及自动化测试。
4. **[Phase 2 · 静态审查]** `代码审查员` 执行 P0–P3 静态审查（重点核查：三层 AI 门禁与音频预算/媒体配额预检、撤权与 `viewer` 只读隔离、删章/删导出媒体对象 `mark_deleted` 回收、`0101` 有损降级与 `v30` 备份、`ffprobe` M4B 章节书签与 SRT/LRC 毫秒对齐、切章/离页 `<audio>` 回调失效与零硬编码色值）。
5. **[Phase 3 · 规范同步与提交推送]** 原地修复审查发现（若有）、同步规范/README/TASKS、经用户确认提交计划后完成归档与远端推送。

---

## 3. 验证命令与质量门禁

```bash
# 1. 后端静态检查与专项/关联回归（含真实 FFmpeg/FFprobe M4B 章节书签测试、迁移与备份）
cd backend && uv run ruff check .
cd backend && uv run pytest tests/test_reader_cloud_tts_audiobook.py tests/test_reader.py tests/test_media_ffmpeg.py tests/test_project_transfer.py tests/test_agent_effects.py -q

# 2. 前端静态检查、云端跟读与阅读器单测、零硬编码颜色与生产构建
cd frontend && npm run lint
cd frontend && npx vitest run src/theme/noHardcodedColors.test.ts src/utils/readerCloudTts.test.ts src/hooks/useCloudReadAloud.test.ts src/hooks/useReadAloud.test.ts
cd frontend && npm run build
```

## 4. 关键风险与防呆要点

- **阅读器三底色（`light` / `sepia` / `dark`）对比度风险**：`ReaderPage` 独立于 `ProjectLayout`，拥有护眼羊皮纸色（`sepia`）模式！抽屉与顶部跟读条必须继承 `ReaderPage` 当前 `ConfigProvider` / CSS 变量与 `READER_TONES`，禁止写死仅适合纯白底的硬编码颜色。
- **媒体对象孤儿泄漏风险**：删除有声书导出记录或覆盖旧句段音频时，必须在业务事务内调用 `media_service.mark_deleted(db, [old_object_id])`，确保 `media/cleanup.py` 正常回收磁盘/S3 空间与用户配额。
- **FFmpeg 编码器可移植性**：MP3 优先探测/使用 `libmp3lame`，M4B 使用 FFmpeg 原生内置 `aac` 编码器 + `-f mp4` 容器 + `ffmetadata`，严禁把书名或章名直接拼进未转义的 shell 或滤镜字符串（必须写受控临时 `ffmetadata` 文件并转义 `=;#\` 与换行）。
- **测试集版本冻结断言**：升级 `(30, "0101")` 时一次性全局更新 `backend/tests/` 中的 `(29, "0100")` 断言。

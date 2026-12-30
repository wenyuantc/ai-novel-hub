# 阅读器（阅读进度 / 目录 / 书架字段）

> 来源任务：`10-27-reader-ui`（迁移 `0016`）。备份登记见 [project-transfer.md](./project-transfer.md)，表结构见 [database-guidelines.md](./database-guidelines.md)。

## 场景：阅读进度与书架字段

### 1. 范围 / 触发条件

`projects.reading_progress`、`app/services/reader_service.py`、`project_service._last_edited` / `_reading` / `parse_progress`，
以及任何改动 `ProjectOut` 的 `last_edited_chapter_id` / `reading` 的代码。

### 2. 签名

```python
# projects.reading_progress: JSON，默认 {}；结构 {chapter_id, chapter_no, ratio: 0–1, updated_at: "…Z"}
PUT  /api/v1/projects/{pid}/reading-progress   body ReadingProgressIn {chapter_id: int, ratio: float ∈ [0, 1]} → 204
GET  /api/v1/projects/{pid}/reader/toc         → list[TocItem {id, chapter_no, title, word_count, volume_no: int|null, volume_title: str|null}]
GET  /api/v1/projects/{pid}/reader/chapters/{cid} → ReaderChapter {chapter: ChapterOut, blocks: list[ReaderBlock] | null}
ProjectOut.last_edited_chapter_id: int | None
ProjectOut.reading: ReadingOut {chapter_id, chapter_no, ratio} | None
project_service.WRITTEN = Chapter.word_count > 0   # 「已写章节」
```

### 3. 契约

- **已写章节** = `word_count > 0`（正文有非空白字符）。目录、最近编辑、进度兜底都用同一个条件。
- PUT：项目归属不符 → 404；章节不存在或不属于该项目 → 404 `章节不存在`；`ratio` 越界 / 非数字 / NaN → 422。
  整体替换进度，同时记下章节当前 `chapter_no` 与 UTC `updated_at`。用 Core `UPDATE … SET updated_at = updated_at`
  写入，**不改项目的 `updated_at`**（书架「最近更新」排序不因阅读变化）。可以指向空章节（读取时兜底）。
- `reading`（读时兜底，删章节时不联动）：进度章节存在、属于本项目且已写 → 原样返回；否则以（章号, id）为界，
  取排在它前面的最近一个已写章节，`ratio = 0`。章节已删除时用进度里记录的 `chapter_no` 与旧 id 作界；没有记录 → null。
  前面没有已写章节 → null。结构不对的旧数据按无进度处理，不报错。
- `last_edited_chapter_id`：已写章节中 `updated_at` 最大（同时间取 id 大）的一个（`row_number() over (partition by project_id)`）。
- 列表与详情都返回这两个字段；`list_projects` 查询次数固定（项目 + 统计 + 风格 1 次、最近编辑 1 次、进度至多 2 次），不随项目数增长。
- 目录只含已写章节，按 `(chapter_no, id)` 排序；卷信息经 `outline_id` 取大纲 `volume_no` / `volume_title`，没有关联大纲时都为 null。侧边栏复用分析接口。
- 阅读章接口以一致快照返回 `Chapter.content` 和仅面向读者的块／行内格式；无格式时 `blocks=null`，避免长纯文本膨胀。作者区块、区块标题和标记不出现在阅读载荷中。正文由 Scene 有序投影维护；排序、拆并、恢复和 AI 保存必须同步投影与字数。Reader 不在客户端重新拼场景、不跳过零字／空白景，不把摘要插入正文。旧 TXT／Markdown／EPUB 和开放章正文沿用完整章兼容投影；新 TXT／Markdown／Word 还可选择场景和摘要，Markdown／Word／EPUB 可包含读者格式。进度仍为章 ID＋ratio。见[场景合同](./scenes.md)、[富文档合同](./rich-documents.md)、[文档导出](./document-export.md)。
- 备份：`reading_progress` 登记在 `PROJECT_RULE.json_refs`（`remap.reading_progress`），见 project-transfer.md。

### 阅读页朗读

- 用户点击「朗读」才开始。每条短句取自当前已鉴权的 `chapter.content`，显式绑定 `localService === true` 的中文声音。无合格声音时提示安装，等用户重试。声音不可用时禁止提交短句给默认合成器。
- 朗读段落沿用正文的 Unicode 码点位置。纯文本按换行，富文本按读者块范围。原生开始事件触发当前段落高亮。高亮可以与提及、跨行搜索命中并存，不移动阅读焦点。
- 每次只提交一条短句。调速对下一条生效，暂停保留段落，继续时允许重读当前短句。停止、章末和错误都清除标记。切章、正文快照变化、会话失效或离页后，旧语音回调不能再标记正文或提交下一条。
- 语速保存在本机阅读设置 `ainovel.reader`，缺失或无效时回退到 1 倍。播放位置仅存在于当前页面。只读访问者可听稿，朗读动作不触发阅读进度写入。

- 配音在本机将旁白和引号台词定位到正文码点，再选择角色声音和情绪。所有朗读和试听均须显式绑定本机中文声音，受当前阅读会话和正文快照约束。角色音色依账号与作品隔离，逐句纠正还须匹配章节和指纹。角色和情绪的保存不修改正文。

### AI 自动配音

`POST /api/v1/projects/{pid}/reader/chapters/{cid}/ai-casting` 需要作品 AI 使用权限。浏览器传正文指纹、台词的码点范围、设备音色候选和文本模型选择。服务端取对应章节的已保存正文，在模型实际发送前以及返回方案前重新校验访问和指纹。普通阅读、朗读、试听与刷新均不触发此端点。

模型消息包含本章正文、台词位置及候选声音的编号、名称和语言。返回结果必须完整覆盖请求的台词和所需角色，情绪来自固定枚举，音色编号须属于本次候选列表。超出模型上下文预算或结果无效时提示重试或改选模型。手工设置优先于 AI 结果，两者各自保存。模型用量按 `reader.ai_casting` 记录到发起人、承担账号、作品和章节。

### 4. 必需的测试

`tests/test_reader.py`：写入 / 读取与校验（边界 0 / 1、越界 422、他项目章节 404、不改 `updated_at`）、删章 / 空章兜底与 null、
`last_edited_chapter_id` 只看已写章节、目录只含已写章节并带卷信息、跨用户 404、项目列表 SQL 计数恒定、备份往返映射与对应不上时清空并警告；
`tests/test_migrations.py::test_0016_reading_progress`；`tests/test_rich_document_render.py` 覆盖一致快照、公共格式和私有作者资料隔离。

### 5. 错误写法

```python
project.reading_progress = {...}; await db.commit()   # ORM 赋值会触发 onupdate，项目「最近更新」被阅读刷新
for p in projects: await _reading(db, [p])            # N+1：必须批量传入
```

---

## 场景：云端多角色神经 TTS、句段增量缓存与有声书导出（`0101`）

### 1. 范围与触发条件

迁移 `0101_reader_cloud_tts_audiobook.py`、模型 `app/models/reader_tts.py`、接口 `app/api/v1/reader.py`、服务 `app/services/reader_{script,cloud_tts,audiobook}_service.py`、任务处理器 `app/services/task_engine/handlers/reader_tts.py`、FFmpeg 纯音频拼接 `app/media/ffmpeg.py` 及前端阅读器双引擎播放与三底色主题。

### 2. 存储与接口签名

- **五张表（`0101`）**：
  - `reader_tts_voices`（随单书备份 `v30`）：`(project_id, speaker)` 唯一，`speed ∈ [0.5, 2.0]`。
  - `reader_tts_chapter_cues`（随单书备份 `v30`，`exclude=("revision",)`，纳入 `agent/effects.py` 删章撤销）：`chapter_id` 唯一，`content_hash`、`cues` JSON、`revision >= 0`。
  - `reader_tts_settings`（`NOT_EXPORTED`）：`project_id` 主键，**作品所有者专属**的 `audio_config_id`（`ON DELETE SET NULL`）、`sentence_pause_ms ∈ [0, 2000]`、`paragraph_pause_ms ∈ [0, 3000]`、`revision >= 0`。
  - `reader_tts_segments`（`NOT_EXPORTED`，`sqlite_autoincrement=True`）：`(project_id, segment_hash)` 唯一，指向 `media_objects.id`（`ON DELETE CASCADE`），`duration_ms > 0`、`char_count > 0`。
  - `reader_audiobook_exports`（`NOT_EXPORTED`，`sqlite_autoincrement=True`）：`format ∈ ('mp3','m4b')`、`status ∈ ('queued','running','succeeded','failed','cancelled')`，存 `chapter_ids`、`chapter_marks`、`audio_object_id`、`srt_text`、`lrc_text`。
- **11 个路由（`/api/v1/projects/{pid}/reader` 下）**：`GET/PUT /cloud-tts/config`、`GET /cloud-tts/chapters-summary`、`GET /chapters/{cid}/cloud-tts`、`PUT /chapters/{cid}/cloud-tts/cues`、`POST /chapters/{cid}/cloud-tts/preview`、`POST /chapters/{cid}/cloud-tts/synthesize`（`202`）、`GET/POST /audiobooks`、`DELETE /audiobooks/{eid}`、`GET /audiobooks/{eid}/subtitles?format=srt|lrc`。
- **后台任务类型**：`reader.tts_synthesize`（同章唯一）与 `reader.audiobook_export`（同项目串行），均登记入任务目录与协作者可订阅白名单。

### 3. 关键契约与安全边界

- **确定性分句与正文隔离**：后端 `reader_script_service` 从 `load_chapter_projections` 读取读者可见正文（天然排除 F-02 前置/后置「作者的话」与作者私有区块），按 Unicode 码点 1:1 复刻前端 `readerParagraphs`、`buildReaderScript` 与 `shortSentences`（单句 `<= 120` 码点，收引号随前句）。存库 `cues` 仅在 `content_hash` 匹配当前正文时生效，正文改动后标记 `cues_stale=True` 回退规则识别，未变更句段仍按 `(project_id, segment_hash)` 命中缓存。
- **作品共享 `audio_config_id` 归属隔离**：`ReaderTtsSetting.audio_config_id` 仅归作品所有者（`project.user_id`）所有。`selection()` 解析作品保存配置时必须限定 `AIConfig.user_id == project.user_id`；`update_config()` 仅在 `actor == project.user_id` 时允许变更 `row.audio_config_id`，协作者（`editor`）修改音色/停顿传 `audio_config_id=None` 时保留作者原值，传非空则 `403` 拒绝。非所有者使用个人多模型时以请求参数 `ai_config_id` 传入，不写入共享表。
- **`viewer` 只读零扣费共听与纯代管管理员隔离**：无 `ai.use` 成员调用 `GET /cloud-tts/config` 隐藏模型列表与私有配置 ID；调用 `GET /chapters/{cid}/cloud-tts` 在服务端仅取非敏感 `(provider, model)` 匹配已就绪 `reader_tts_segments`，凭 `/api/v1/media/{oid}` 直接收听零扣费。具备 `export` 权限的 `viewer` 仅可零模型开销导出已 100% 缓存的章节（无模型绑定、走受限 `cached_audiobook` 任务流与邀请轮次/撤权校验），含未合成句段且 `synthesize_missing=False` 返回 `400`。`GET /audiobooks` 仅向任务创建者返回 `task_id` / `task_key`，对其他成员置空。
- **三层 AI 门禁、增量缓存与媒体回收**：单句试听、整章合成与带补齐导出均走 `collaboration_ai_guard`、`ai_media_billing.check_audio_budget`（`usage_kind="reader.cloud_tts"`，按去重缺失句数预检）与 `media_service` 配额检查；并发撞唯一键、合成异常、导出失败/取消与删除导出记录均在事务内调用 `cleanup.mark_deleted` 回收 `MediaObject`。`GET /audiobooks/{eid}/subtitles` 执行下载前后双检 `capture_document_access` / `verify_document_access`。
- **前端双引擎与三底色主题**：`palette.ts` `READER_TONES` 为 `light` / `sepia` / `dark` 补齐 WCAG AA 语义令牌并注入 `ReaderPage` 嵌套 `ConfigProvider` 与 `--reader-*` 变量（零硬编码色值）；本机 `useReadAloud`、云端双 `<audio>` 预加载 `useCloudReadAloud`（客户端 `playbackRate` 零扣费倍速、边合成边听自动接续）与导出记录内联试听三者严格互斥，切章/切引擎/失权/离页即时清空 `src` 与旧回调；云端 AI 分角按 `effective_provider` 过滤候选音色目录，试听与默认音色回退链与后端完全一致。

### 4. 必需的测试

`backend/tests/test_reader_cloud_tts_audiobook.py`（分句与作者的话隔离、增量缓存零重复计费、并发冲突回收、预算/配额/撤权/所有者 `audio_config_id` 隔离、`viewer` 只读共听与全缓存导出、非本人任务脱敏、真实 FFmpeg MP3/M4B 章节书签含反斜杠章名与 SRT/LRC 对齐、`0101` 有损降级与 `sqlite_restore` 双向校验、单书 `v30` 往返）；前端 `noHardcodedColors.test.ts`、`readerCloudTts.test.ts`、`useCloudReadAloud.test.ts`、`ReaderCloudCastingPanel.test.tsx`。

# 技术设计：阅读器接入云端多角色神经 TTS 与有声书导出（F-03）

## 1. 数据模型、迁移 `0101` 与单书备份 `v30`

### 1.1 新增 ORM 表（`backend/app/models/reader_tts.py`）
1. **`reader_tts_voices`（作品级角色云端音色绑定，随单书备份 `v30` 迁移）**：
   - `id: int` PK
   - `project_id: int` FK `projects.id ON DELETE CASCADE`
   - `speaker: str`（`String(64)`，如 `"@narrator"`、`"@dialogue"` 或角色名 `"林夏"`，`UniqueConstraint("project_id", "speaker")`）
   - `voice_id: str`（`String(160)`，厂商音色标识，非空）
   - `voice_label: str`（`String(160)`，可选展示备注，默认 `""`）
   - `speed: float`（默认 `1.0`，`CheckConstraint("speed >= 0.5 AND speed <= 2.0")`）
   - `emotion: str`（`String(24)`，默认 `""` 表示跟随台词识别情绪，或强制指定固定情绪）
   - `created_at` / `updated_at`
2. **`reader_tts_chapter_cues`（作品级章节台词分角与情绪方案，随单书备份 `v30` 迁移）**：
   - `id: int` PK
   - `project_id: int` FK `projects.id ON DELETE CASCADE`
   - `chapter_id: int` FK `chapters.id ON DELETE CASCADE`（`UniqueConstraint("chapter_id")`）
   - `content_hash: str`（`String(64)`，对应 `scene_service.content_fingerprint(chapter.content)`）
   - `cues: list[dict]`（JSON：`[{"start": int, "speaker": str | null, "emotion": str, "source": "ai" | "manual"}]`）
   - `revision: int`（`>= 0`，导入新书时列入 `TableRule.exclude` 重置为 `0`）
   - `created_at` / `updated_at`
3. **`reader_tts_settings`（实例级作品音频模型偏好，登记入 `NOT_EXPORTED`）**：
   - `project_id: int` PK, FK `projects.id ON DELETE CASCADE`
   - `audio_config_id: int | None` FK `ai_configs.id ON DELETE SET NULL`（为空时使用当前发起人默认或作者共享音频模型）
   - `sentence_pause_ms: int`（默认 `220`，范围 `0..2000`）
   - `paragraph_pause_ms: int`（默认 `480`，范围 `0..3000`）
   - `revision: int`（`>= 0`）
   - `updated_at`
4. **`reader_tts_segments`（作品级句段音频缓存，登记入 `NOT_EXPORTED`）**：
   - `id: int` PK（`sqlite_autoincrement=True`）
   - `project_id: int` FK `projects.id ON DELETE CASCADE`
   - `chapter_id: int | None` FK `chapters.id ON DELETE SET NULL`（允许同书跨章相同短句如「“是！”」按 `(project_id, segment_hash)` 复用，或按项目级唯一缓存！）
   - `segment_hash: str`（`String(64)`，`UniqueConstraint("project_id", "segment_hash")`，由 `sha256(json([provider_type, model_name, voice_id, effective_emotion, round(speed, 2), normalized_text]))` 计算）
   - `media_object_id: str` FK `media_objects.id ON DELETE CASCADE`
   - `mime_type: str`（`String(40)`，`audio/mpeg` 或 `audio/wav`）
   - `duration_ms: int`（`> 0`）
   - `char_count: int`（`> 0`）
   - `provider: str`, `model: str`, `voice_id: str`
   - `created_at: datetime`
5. **`reader_audiobook_exports`（有声书与字幕导出记录，登记入 `NOT_EXPORTED`）**：
   - `id: int` PK（`sqlite_autoincrement=True`）
   - `project_id: int` FK `projects.id ON DELETE CASCADE`
   - `created_by_user_id: int | None` FK `users.id ON DELETE SET NULL`
   - `task_id: int | None` FK `tasks.id ON DELETE SET NULL`
   - `title: str`（`String(240)`）
   - `format: str`（`CheckConstraint("format IN ('mp3','m4b')")`）
   - `status: str`（`CheckConstraint("status IN ('queued','running','succeeded','failed','cancelled')")`）
   - `chapter_ids: list[int]`（JSON）
   - `chapter_marks: list[dict]`（JSON：`[{"chapter_id", "chapter_no", "title", "start_ms", "end_ms"}]`）
   - `audio_object_id: str | None` FK `media_objects.id ON DELETE SET NULL`
   - `duration_ms: int | None`
   - `include_speaker_in_subtitles: bool`（默认 `True`）
   - `srt_text: str`（`Text`，默认 `""`）
   - `lrc_text: str`（`Text`，默认 `""`）
   - `error_detail: str`（`String(500)`，默认 `""`）
   - `created_at` / `updated_at`

### 1.2 Alembic `0101`、`sqlite_restore`、单书备份 `v30` 与 `agent/effects.py`
- **迁移 `0101_reader_cloud_tts_audiobook.py`**：建上述 5 张表；`downgrade()` 在 PG 表锁与 SQLite 写锁下检查 5 张表是否存在任意记录（或未结束的 `reader.tts_synthesize` / `reader.audiobook_export` 任务），非空则抛出可读 `RuntimeError` 硬拒有损降级；干净时按外键逆序删表。
- **`sqlite_restore.py`**：更新最新修订号至 `"0101"`，校验 `>= 101` 具备该 5 张表与关键 CHECK / `AUTOINCREMENT`，`< 101` 不得携带该 5 张表。
- **单书备份 `v30`（`APP_SCHEMA = "0101"`）**：
  - `RULES` 在 `chapters` 之后新增 `reader_tts_voices`（`fill=_P`）与 `reader_tts_chapter_cues`（`fill=_P`, `fk={"chapter_id": "chapters"}`, `exclude=("revision",)`, `json_plain=("cues",)`）；`ExportPlan` 纳入两表版本摘要防并发导出不一致；
  - `NOT_EXPORTED` 登记 `reader_tts_settings`、`reader_tts_segments`、`reader_audiobook_exports`；备份估算 `transfer_notice` 当项目存有 `reader_tts_segments` 或 `reader_audiobook_exports` 时友好提示“云端朗读音频缓存与有声书文件保存在原部署实例，导入后保留角色音色与分角配置”。
  - `importer.py` 新增 `_migrate_v29_to_v30`：拒绝 `version < 30` 夹带 `reader_tts_voices` / `reader_tts_chapter_cues`，为合法 `v1–v29` 补空列表 `[]`；同步更新测试集中 `(29, "0100") -> (30, "0101")` 冻结断言。
  - `agent/effects.py`：确认 `reader_tts_chapter_cues.revision` 在 `effects._columns` 被忽略（或与 `TableRule.exclude` 对齐），确保删章撤销无回归。

---

## 2. 确定性分句与增量哈希契约（前后端零漂移）

- 后端新增 `backend/app/services/reader_script_service.py`：
  - 基于读者可见的 `Chapter.content`（及 `load_chapter_projections` 的 `blocks` 段落边界，与前端 `readerParagraphs` 规则 1:1 对齐，并通过前后端共享黄金向量单测锁死！），将正文切分为段落 → 旁白/对白 `Passage` → 短句 `TtsSegmentPlan`（单句不超过 120 码点，收引号随前句不拆碎，与 `useReadAloud.ts` 的 `shortSentences` 一致）。
  - 叠加 `reader_tts_chapter_cues`（仅当 `content_hash == content_fingerprint(chapter.content)` 时应用存储的 AI/人工 `cues`；若正文已改导致 `cues_stale = True`，自动回退本地规则识别并在响应中标记 `cues_stale: true`，提示可重新核对台词）。
  - 为每条非空短句解析目标角色 `role`（`@narrator` / `@dialogue` / 角色名）、对应的作品级 `voice_id`（未单独绑定角色时：旁白用 `@narrator` 绑定或模型默认音色，对白回退 `@dialogue` 或 `@narrator` 音色）与 `emotion`，算出 `segment_hash`。
  - 批量查询 `reader_tts_segments` 中该项目已就绪且关联 `MediaObject.status == "ready"` 的缓存行，产出完整章节配音计划 `ChapterCloudTtsPlan`：
    - `content_hash`, `cues_stale`, `total_segments`, `cached_segments`, `missing_segments`, `estimated_missing_chars`
    - `segments`: `[{index, paragraph_start, start, end, text, kind, speaker, role, emotion, voice_id, speed, segment_hash, cached, media_object_id, duration_ms}]`
    - `active_task_id`（经可见性校验的运行中合成任务）

---

## 3. 后端接口与后台任务设计

### 3.1 API 路由（`/api/v1/projects/{project_id}/reader` 扩展）
1. `GET /cloud-tts/config`（`owner/editor/viewer` 可读，非协作者纯管理员对 AI 模型部分脱敏或 `404`）：返回作品 `reader_tts_settings`、角色音色表 `voices`、当前可用云端音频模型状态（本人配置列表 / 作者共享回退状态）及内置厂商推荐音色目录。
2. `PUT /cloud-tts/config`（`content.edit` 或 `ai.use`：`owner` / `editor` 可写，`expected_revision` CAS）：更新 `audio_config_id`（校验为可用 `model_type="audio"`）、停顿毫秒数与角色云端音色绑定表。
3. `GET /chapters/{chapter_id}/cloud-tts`（`content.read`：`owner/editor/viewer` 均可读！）：返回本章 `ChapterCloudTtsPlan`（含每句 `media_object_id`、`duration_ms`、`paragraph_start`、缓存统计与角色清单）。**`viewer` 凭此接口 + `GET /api/v1/media/{object_id}` 即可零扣费收听全部已合成句段！**
4. `PUT /chapters/{chapter_id}/cloud-tts/cues`（`content.edit`：`owner/editor` 可写）：保存本章 AI 分角结果或人工单句角色/情绪覆写（校验 `content_hash` 一致，否则 `409`）。
5. `POST /chapters/{chapter_id}/cloud-tts/preview`（`ai.use`）：单句或角色样音云端试听（输入 `{text, voice_id, emotion, speed, ai_config_id?}`，命中 `reader_tts_segments` 直接返回既有 `media_object_id`，未命中则走 `collaboration_ai_guard.for_http` + `usage_kind="reader.cloud_tts"` 合成一句、存入 `media_service` 与 `reader_tts_segments` 后返回）。
6. `POST /chapters/{chapter_id}/cloud-tts/synthesize`（`ai.use`，`202 Accepted`）：发起后台任务 `reader.tts_synthesize`（同章已有排队/运行任务时幂等返回），仅合成当前缺失的 `missing_segments`，每合成完 1–2 句更新任务进度与 `stage`，前端可边合成边跟读！
7. `GET /audiobooks`（`content.read`）& `POST /audiobooks`（`202 Accepted`）& `DELETE /audiobooks/{export_id}`（`content.edit` 或本人）：
   - `POST /audiobooks` 请求体：`{chapter_ids: list[int] (1..100), format: "mp3" | "m4b", synthesize_missing: bool = True, include_speaker_in_subtitles: bool = True, ai_config_id: int | None = None}`。
   - 权限门禁：必须具备 `export` 能力；若存在缺失句段：当 `synthesize_missing=True` 时必须同时具备 `ai.use` 并通过音频模型预检与预算门禁；当 `synthesize_missing=False`（如无 AI 权限的导出者）时，若所选章节未 100% 缓存则 `400` 明确提示先由作者/编辑者完成章节语音合成，若已 100% 缓存则零模型调用直接进入 FFmpeg 合成！
8. `GET /audiobooks/{export_id}/subtitles?format=srt|lrc`（校验 `export` 权限）：下载对应 UTF-8 `.srt` 或 `.lrc` 字幕附件（导出渲染前后双检 `capture_document_access` / `verify_document_access`）；音频文件直接通过 `/api/v1/media/{audio_object_id}?download=1` 鉴权下载。

### 3.2 FFmpeg 有声书拼接与 M4B 章节书签管线（`backend/app/media/ffmpeg.py` 扩展）
新增纯音频专用合成函数 `render_audiobook(chapters_audio, out_path, *, book_title, output_format: Literal["mp3", "m4b"], settings=None) -> AudiobookRenderResult`：
- **不经过视频 H.264 管线**（纯音频流归一化为 `44100 Hz` 单声道或双声道 PCM，拼接速度比视频快 20 倍以上！）：
  - 在受控 `TemporaryDirectory` 中生成精确毫秒静音 WAV 块（句间 `sentence_pause_ms`、段间 `paragraph_pause_ms`、章间 `1000ms`），通过安全数字命名 `concat` 清单文件（无任何用户输入进入命令行或路径）流式拼接：
  - `output_format == "mp3"`：输出 `-vn -ar 44100 -ac 1 -c:a libmp3lame -q:a 4`（若环境 FFmpeg 无 `libmp3lame` 则探测回退可用 MP3 编码器或清晰报错）。
  - `output_format == "m4b"`：在临时目录写入转义后的 `;FFMETADATA1` 文件（转义 `=`, `;`, `#`, `\`, `\n`），按累计精确毫秒写入每章：
    ```ini
    [CHAPTER]
    TIMEBASE=1/1000
    START=0
    END=184320
    title=第 1 章 风起青萍
    ```
    执行 `-f concat -safe 0 -i list.txt -f ffmetadata -i meta.txt -map 0:a -map_metadata 1 -vn -ar 44100 -ac 1 -c:a aac -b:a 96k -movflags +faststart -f mp4 out.m4b`。
  - 完成后调用 `ffprobe` 校验真实音频总时长（以及 M4B 的 `-show_chapters` 章节数），再存入 `media_service.store(..., scope="project", kind="audio", mime="audio/mpeg" | "audio/mp4")`。
- **字幕时间轴生成（`build_srt_subtitles` / `build_lrc_subtitles`）**：
  - 使用每句的实测 `duration_ms` 与实际插入的静音间隔累加计算每句精确 `[start_ms, end_ms)`：
  - `.srt`：标准序号 + `HH:MM:SS,mmm --> HH:MM:SS,mmm` + 正文（`include_speaker_in_subtitles=True` 且为角色对白时加 `【角色名】`，旁白不加冗余前缀）。
  - `.lrc`：文件头 `[ti:书名 / 章节]`，章节切换处插入章标题行，每句 `[mm:ss.xx]文本`（超过 99 分钟时仍按标准分钟累计如 `[125:04.20]`）。

---

## 4. 前端阅读器双引擎播放与有声书工作区

- **`useCloudReadAloud.ts`（与现有本机 `useReadAloud.ts` 并列，共用同一播放状态接口 `PlaybackState`）**：
  - 维护双 `<audio>` 实例（当前句 `primary` + 下一句 `preload`）加载 `/api/v1/media/{media_object_id}`：
    - 播放第 `i` 句时，将 `activeStart` 设为 `segment.paragraph_start`（复用 `PlainReaderContent` / `RichReaderContent` / `SearchHitContent` 既有高亮，零渲染层侵入！），`activeRole` 设为 `segment.role`，`activeEmotion` 设为 `segment.emotion`；
    - 倍速通过 `audio.playbackRate = rate` 即时生效（无需重调云端 TTS 重生成音频！）；
    - 当后台任务 `reader.tts_synthesize` 正在运行时，若用户点击「边合成边听」，播放完已缓存句后若下一句仍在合成则切入 `waiting` 状态并在任务推进刷新出新 `media_object_id` 后自动接续播放；
    - 切章、退出云端模式、会话变化、协作撤权或组件卸载时，立即 `pause()`、清空 `src`、失效所有 `onended`/`onerror` 回调（对齐 `ReaderSession` 安全基线）。
- **配音与有声书抽屉（`ReaderPage` 既有抽屉扩展，不污染入口主包，因为 `ReaderPage` 本身已是 `lazyPage` 独立 chunk！）**：
  - 顶部模式切换：`本机语音（免费）` / `云端神经语音` + `有声书导出` 页签；
  - 云端配音区：模型选择与共享计费提示、角色云端音色绑定（预设分组下拉 + 自定义 `voice_id` 输入 + 单句试听）、本章缓存覆盖状态条（`已就绪 42/42 句` 或 `已命中缓存 38 句，待补合成 4 句`）与「合成/补齐本章语音」按钮；
  - 有声书导出区：单章快捷导出 / 多章勾选（显示各章字数与缓存覆盖率预估）、`MP3` / `M4B（带章节书签）` 选择、说话人字幕开关、任务进度追踪及历史导出列表（在线试听、下载音频、下载 `.srt`、下载 `.lrc`、删除）。

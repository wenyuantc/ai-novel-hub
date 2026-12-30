# 阅读器接入云端多角色神经 TTS 与有声书导出（F-03）

## Goal

在阅读器（`ReaderPage`）现有的设备本地免费朗读与 AI 台词分角基础上，打通作品级共享的**云端多角色神经 TTS 配音、句段级增量音频缓存、边合成边高亮跟读**，以及基于内置 FFmpeg 的**单章/多章 MP3 与带章节书签 M4B 有声书 + 时间轴精确对齐 `.srt` / `.lrc` 字幕导出**闭环。

## Background & Repository Facts

1. **云端音频驱动与三层计量安全门禁**（`backend/app/ai/providers/audio/`、`backend/app/services/collaboration_ai_guard.py:241`、`backend/app/services/ai_dispatch.py:757`、`backend/app/services/ai_usage_recording.py:323`）：
   - `LLMProvider.synthesize_speech(text, model, options=AudioOptions(voice, speed, emotion, response_format))` 已支持 `openai_compat`、`minimax`（T2A v2）与 `elevenlabs` 三类 `model_type="audio"` 配置。
   - 三层包装已内置协作者 `allow_owner_ai` 模型授权绑定、撤权即时中断、发起前音频预算预检（`check_audio_budget`）及三单位计价（`per_1k_chars` / `per_audio_second` / `per_audio_call`）。
2. **阅读器台词分角与正文隔离基线**（`frontend/src/hooks/useReadAloud.ts`、`backend/app/services/reader_casting_service.py`、`backend/app/schemas/reader.py:41`）：
   - 阅读器使用 `ReaderChapterContent`（F-02 已将前置/后置「作者的话」与作者私有区块、批注彻底剥离），按正文 Unicode 码点切分段落、旁白（`@narrator`）、未知对白（`@dialogue`）与角色台词，支持规则识别、文本模型 `reader.ai_casting` 分角及人工覆写角色/情绪，并按段落 `paragraph_start` 同步高亮。
3. **媒体存储配额与 FFmpeg 子进程基建**（`backend/app/media/service.py`、`backend/app/media/ffmpeg.py`、`backend/app/media/cleanup.py`）：
   - `media_service.store(..., scope="project", kind="audio", ...)` 支持作品级鉴权流式读取（`GET /api/v1/media/{object_id}` Range `206`，`content.read` 校验）、用户存储配额拦截（`media_quota_exceeded`）与删章/删书孤儿文件自动回收。
   - `app.media.ffmpeg` 提供安全无 shell 子进程执行、超时/取消进程回收与音频时长探测（`probe_audio_duration`）。
4. **单书备份注册表规则**（`backend/app/services/project_transfer/registry.py`、`backend/alembic/versions/0100_chapter_author_notes.py`）：
   - 当前最新迁移为 `0100`，单书备份为 `v29`（`APP_SCHEMA = "0100"`）。纯文本作品级角色云端音色表与章节分角覆写可随单书备份升级至 `v30`（`APP_SCHEMA = "0101"`）跨实例保留；引用实例级 `ai_configs` 或 `media_objects` 二进制文件的模型偏好、句段音频缓存与有声书导出成品表登记入 `NOT_EXPORTED`。

## Requirements

- **R1 作品级角色云端音色绑定与双引擎切换（已确认产品决策）**：
  - 在阅读器配音面板提供 **「设备本地语音（免费）」** 与 **「云端神经语音」** 模式切换（保持现有本机免费朗读 100% 可用且零回归）。
  - 云端模式下：
    - `owner` 与具备 `canUseAI` 的 `editor` 可选择作品使用的 `audio` 模型配置（本人优先，无本人配置且 `allow_owner_ai=true` 时可回退作者默认音频模型并提示费用归属），并为 `@narrator`（旁白）、`@dialogue`（未归属对白）及各角色名配置云端 `voice_id`（提供 OpenAI / MiniMax / ElevenLabs 常用预设列表 + 支持输入任意自定义 `voice_id`）、默认语速与情绪策略，落库至作品级共享表并跨章/跨设备记忆。
    - 支持同步「AI 分角识别 + 匹配云端音色」及人工逐句修正说话人与情绪（落库作品级章节台词分角表），以及单句云端试听（命中缓存零扣费，未命中走预算/配额门禁合成 1 句并入库缓存）。
    - 只读协作者（`viewer`）不可修改作品配音配置或发起付费合成，但可直接切换到「云端神经语音」收听作品已合成就绪的章节音频。
- **R2 句段级增量音频缓存、后台任务合成与流式高亮跟读**：
  - 以句段归一化哈希 `segment_hash = sha256(provider, model, voice_id, emotion, speed, text)` 在作品内缓存已合成的 `MediaObject`（含精确毫秒 `duration_ms` 与字符数）：
    - 正文未改动时重复收听或多格式有声书导出 **100% 复用缓存、零重复模型调用**；
    - **正文局部改稿或仅调整单个角色音色/单句台词归属后**，未变化句段继续自动命中缓存，界面明确提示「已缓存 X 句 / 待补合成 Y 句（正文或配音已更新）」，后台合成仅对缺失的 Y 句发起 TTS 调用并计费（`usage_kind = "reader.cloud_tts"`）。
  - 整章云端语音合成走标准后台任务 `reader.tts_synthesize`（切章、刷新或关闭页面不中断，支持随时取消）；阅读页云端播放器基于鉴权媒体 URL 逐句连续播放并预加载下一句，**支持边合成边流式跟读已就绪句段**，实时高亮正文对应段落、展示当前说话人与情绪标签，支持播放/暂停/倍速（客户端 `playbackRate` 无损变速免重算）/上一句下一句及切章/失权即时清理。
- **R3 单章/多章有声书（MP3 / 带书签 M4B）与时间轴对齐字幕（`.srt` / `.lrc`）导出**：
  - 在阅读器提供「有声书导出」面板/弹窗（对具备 `canExport` 权限的成员开放导出下载；若所选章节含未合成句段，需同时具备 `canUseAI` 方可勾选「自动补齐未合成句段并导出」，否则仅允许对已全部合成完毕的章节执行零模型开销纯 FFmpeg 拼接导出）。
  - 支持选择「当前章节」或从已写章节目录勾选多章（按章节顺序排列），后台任务 `reader.audiobook_export` 调用 FFmpeg：
    1. 按自然停顿（句间、段间、章节标题过渡静音）拼接各章句段音频；
    2. 导出 **MP3** 音频，或写入标准 FFMETADATA `[CHAPTER]` 毫秒章节书签的 **M4B** 有声书（支持播客/苹果图书等播放器按章跳转）；
    3. 按各句段实测毫秒时长与停顿偏移同步生成时间轴严格对齐的 **`.srt`**（含可选角色名前缀如 `【林夏】……`）与 **`.lrc`** 字幕，支持分别一键下载音频文件、`.srt` 字幕与 `.lrc` 字幕。
- **R4 数据库迁移 `0101` 与单书备份 `v30`**：
  - 新增 Alembic 迁移 `0101_reader_cloud_tts_audiobook.py`（含非空业务数据有损 `downgrade` 硬拒守卫与 `sqlite_restore.py` `0100 <-> 0101` 双向快照校验）。
  - 单书备份升级至 `v30`（`APP_SCHEMA = "0101"`）：将纯文本创作配置（角色云端音色绑定与章节台词分角覆写）纳入 `RULES` 随书备份与章节 ID 重映射，将依赖本实例 `ai_configs` / `media_objects` / `tasks` 的音频模型设置、句段媒体缓存与有声书导出成品登记入 `NOT_EXPORTED`（并在备份估算中提示云端合成音频文件留在原实例）。

## Acceptance Criteria

- [ ] **AC-1 安全、预算与媒体配额门禁**：单句试听、整章合成与带补合成的有声书导出均接入 `ai_dispatch`、`collaboration_ai_guard`、`ai_usage_recording`（`kind = "reader.cloud_tts"`）与 `media_service` 配额检查；预算超限或媒体配额不足前准确拦截零泄漏；协作者撤权或降为 `viewer` 时运行中任务立即终止且不泄露后续帧。
- [ ] **AC-2 句段增量缓存与改稿复用**：正文未改时重复播放/导出 FakeAudioProvider 调用数为 `0`；修改章节中 1 句正文或 1 个角色音色后，仅对受影响句段调用 `synthesize_speech`，其余句段 100% 复用已有媒体对象，界面清晰展示已缓存/待合成句数与旧配音失效提示。
- [ ] **AC-3 双引擎播放与角色协作边界**：阅读页可自由切换「本机免费语音」与「云端神经语音」；云端播放时正文段落高亮、说话人/情绪展示、暂停/继续/倍速/跳句及切章失权清理准确；`viewer` 只读可听已合成云端章节且零触发写/AI 请求；非成员返回 `404`（纯代管非协作者管理员不展示或拒绝触发他人 AI 任务）。
- [ ] **AC-4 FFmpeg MP3/M4B 章节书签与 SRT/LRC 对齐**：单章及多章导出产出的 MP3 与 M4B 经真实 `ffprobe` 校验音频流有效、M4B `chapters` 数量/标题/起止毫秒书签准确；导出的 `.srt` 与 `.lrc` 时间码单调递增、无重叠且与总音频时长吻合。
- [ ] **AC-5 迁移 `0101`、备份 `v30`、零硬编码色值与文档同步**：`0100 <-> 0101` 升降级有损守卫、`sqlite_restore` 双向校验、单书备份 `v30` 往返与旧版夹带拒收、`agent/effects.py` 兼容全绿；前端 `noHardcodedColors.test.ts` 零豁免、lint/build/Vitest 与后端 ruff/pytest 全绿，同步更新 `.trellis/spec/`、`README.md` 与 `TASKS.md` F-03 勾选状态。

## Out of Scope

- 不在应用容器内捆绑数 GB 级本地 GPU TTS 权重（自托管 TTS 统一经 `openai_compat` 音频接口接入）。
- 不为有声书自动混入背景配乐 BGM 或环境音效（专注纯净多角色人声朗读与有声书交付）。

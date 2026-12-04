# 图片参考图与视频生成

## 使用范围

作品资产生图使用 `app.services.generated_media.generate_stored_image`。模型配置页通过后台任务 `ai.video_probe` 生成测试视频。插件可复用 `app.ai.external_jobs.create_job` 和 `drive`，在自己的任务类型内关联素材、展示结果。

## 接口和归属

- 生图协议为 `generate_image(prompt, model, *, options=None)`。显式画幅或参考图封装在 `ImageOptions`。封面和缩略图省略选项时须维持原来的请求。核心存储入口按作品权限解析模型，记录发起人和付费人，结果归作品。
- 视频配置归用户，`model_type="video"`。厂商为 `volcengine`、`openai_compat`、`minimax` 或 `aliyun_wan`。OpenAI 兼容和 Wan 3.0 需显式填写接口地址。作品内调用须绑定当前协作授权和原配置实例。
- `POST /api/v1/ai-configs/{id}/video-probe/reference` 接受 multipart 的 `file`，返回 201 和 `object_id`。`POST /api/v1/ai-configs/{id}/video-probe` 接受 `{"image_ids":[...]}`，返回 202 和任务。`GET` 同路径读取本人最近一次测试。成功任务的 `video_object_id` 交给鉴权媒体读取接口。探针参考图和结果按 24 小时清理。
- 后台请求保存素材 UUID。提交前按发起人和作品重新校验归属，图片可内联，视频和音频从媒体服务取得限时外链。PCM WAV 可作参考音频。密钥和包含签名的 URL 均不写入外部任务台账。
- `0082` 新增 `ai_external_jobs`。作品备份排除该表，整库备份保留任务与其厂商编号。运行中任务恢复还需原媒体卷或存储桶。

## 状态和恢复

1. 受理任务时同时写入台账。真正发送前从 `created` 改为 `submitting` 并提交事务。
2. 收到厂商任务号立即写入 `external_id` 和 `submitted`。只有取得此收据才可自动轮询同一任务。进程丢失收据时提示用户核对厂商记录，自动重发会产生第二笔费用。
3. 处理器显式声明 `resume_after_interrupt = True`。接管者保留原任务轮次，重新领取执行身份并核对取消意图。等待上限由 `VIDEO_JOB_TIMEOUT_SECONDS` 控制，默认 1800 秒。
4. 成功收尾关联媒体对象、台账和用量。优先使用厂商返回的输出秒数，缺失时从 MP4 电影头读取实际时长，两者都未知时保留计量缺口。一条台账以自己的 UUID 对应一条调用。取消和失败结束本地等待，远端取消取决于厂商协议及排队状态。

## 输入和错误

| 输入或事件 | 行为 |
| --- | --- |
| 模型无法处理参考图或指定画幅 | 显示能力限制，禁止静默丢弃用户选项 |
| 私有素材属于另一用户，或作品素材属于另一作品 | 拒绝读取或发送 |
| 参考音视频需要外链，但本地没有配置公网地址 | 提示配置公网地址或 S3 |
| 账号或适用作品的预计费用超出预算 | 生成前拒绝；预算判断使用已结算的开销，不预占其他等待任务的费用 |
| 供应商限流、查询网络短暂中断 | 在截止时间内继续查询原任务 |
| 内容审核、鉴权或参数错误 | 显示可读原因，错误消息不包含密钥或原始厂商响应 |
| 第三方结果是内网地址或重定向 | 拒绝下载；只向配置的兼容接口内容路径发送该服务的密钥 |

## 示例与易错点

常规情况是受理时保存一行台账，厂商成功后保存一份视频，写入一次秒数。换实例后从 `submitted` 继续查询。若在发送后、持久化厂商任务号前丢失进程，继续生成可能重复扣费，须显示提交结果未知。若下载链接指向第三方 CDN，只附带该 URL 自身的签名，不复制模型请求的 Authorization 头。

## 验证

- `test_image_options.py` 覆盖图像选项、编辑输入与媒体写入；封面、缩略图回归覆盖旧调用。
- `test_video_adapters_contract.py` 检查四种请求结构、状态映射与边界；样例不替代有额度的真实厂商账号验收。
- `test_external_jobs.py`、`test_ai_video_probe.py` 检查提交、费用幂等、取消、超时和私有结果。硬杀接管由 `test_task_engine_auto_resume.py` 验证。
- `test_ai_external_jobs_migration.py` 检查升级、降级保护、旧数据与备份。原音频/视频文件仍依赖媒体存储备份。

## 对口型模型（`model_type="lip_sync"`）

- 迁移 `0095` 扩展 `ai_configs.model_type` 与 `ai_external_jobs.kind` 支持 `"lip_sync"`。服务商支持 `kling`（可灵对口型，需 AK/SK）、`sync`（Sync Labs，需 API Key）、`openai_compat`（兼容网关，允许无鉴权本地服务）与 `self_hosted_lipsync`（自托管 MuseTalk / LatentSync HTTP 服务，支持 multipart 流式直传与 `clear_api_key=True` 清空密钥）。
- 驱动层位于 `app/ai/providers/lip_sync/`（`LipSyncProvider`、`LipSyncOptions`、`LipSyncFaceBox`、`LipSyncCapabilities`）；每个适配器在提交前执行 `validate(req)` 显式拒绝不支持的 `face_box`、时间区间或 `sync_mode`，禁止静默忽略。
- `app/ai/lip_sync_job_inputs.py` 负责从素材 UUID 解析并生成外链或受控暂存目录（`<media_dir>/.tmp/lip_sync_staging/`）；台账 `AiExternalJob.request` 严禁持久化 API Key 或带签名的临时 URL。硬杀残留暂存目录由 `media/cleanup.py` 的 `sweep()` 读取 `db.info["media_settings"].media_dir` 调用 `sweep_orphan_lip_sync_staging` 自动回收。
- 对口型计费与视频一致：复用 `ai_usage_prices.video_price_nano`（接口字段 `per_video_second`）与 `ai_usage_calls.video_seconds` 按实际输出秒数结算，并在发起前走账号/作品预算预检与协作者 `allow_owner_ai` 围栏。
- 验证：`test_lip_sync_adapters_contract.py` 覆盖 4 类适配器协议、能力拒绝与取消语义；`test_drama_canvas_lip_sync.py` 覆盖完整画布异步闭环、中断续等/取消与计费。

## 音频生成模型（`model_type="audio"`：TTS / BGM / SFX）

- 保持单一 `AIConfig.model_type = "audio"`，不拆分新模型类型、不在 `ai_configs` 新增能力列。供应商支持 `openai_compat`（`/audio/speech`、`/audio/music`、`/audio/sound-effects`，支持二进制或 JSON hex/base64）、`minimax`（`/v1/t2a_v2` 语音合成与 `/v1/music_generation` 背景配乐，显式拒绝 SFX）与 `elevenlabs`（`/v1/text-to-speech/{voice_id}`、`/v1/music`、`/v1/sound-generation`、`/v1/models`，`xi-api-key` 鉴权，WAV 输出经 `pcm_44100` 封装标准 RIFF/WAVE 头并拦截 HTML/JSON 伪装体）。
- 音频适配包位于 `app/ai/providers/audio/`（`payload.py`、`stream_io.py`、`duration.py`、`minimax.py`、`elevenlabs.py`，`audio_tts.py` 保留重导出兼容）；`elevenlabs` 同步登记在 `collaboration_ai_guard._PROVIDER_TYPES` 与 `ai_dispatch._chapter_provider_allowed` 受信白名单。
- 统一防 OOM 与安全边界：`read_stream_limited` 强制流式分块限额（音频二进制 50 MiB、hex JSON 104 MiB、base64 JSON 70 MiB），无视缺失或伪造的 `Content-Length`；遵守 `follow_redirects` 防 SSRF 跳转；不静默截断输入文本，使出站文本与 `AudioCallContext.chars` 完全一致；时长探测优先纯内存 WAV/MP3 头解析，缺失时以受控超时 `ffprobe` 兜底。
- 零高成本连通性测试（`POST /api/v1/ai-configs/{id}/test`）：`elevenlabs` 仅调用 `GET /v1/models`；`minimax` 的 `music*` 模型仅本地校验配置、不触发计费生成；`openai_compat` 优先 `GET /models`，仅在 404/405/501（`ModelListUnsupportedError`）且非 `music`/`sfx`/`sound` 模型时回退单次极短 TTS，401/403/429/500 永不回退。
- 验证：`test_audio_providers_contract.py` 使用真实 `httpx.MockTransport` / `httpx2.MockTransport` 覆盖三供应商协议、dispatch hooks、协作者撤权前零发送、流式超限防 OOM、PCM→WAV 封装与 `test_config` 请求计数策略。

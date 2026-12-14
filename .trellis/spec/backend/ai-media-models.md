# 图片参考图与视频生成

## 使用范围

作品资产生图使用 `app.services.generated_media.generate_stored_image`。模型配置页通过后台任务 `ai.video_probe` 生成测试视频。插件可复用 `app.ai.external_jobs.create_job` 和 `drive`，在自己的任务类型内关联素材、展示结果。

## 接口和归属

- 生图协议为 `generate_image(prompt, model, *, options=None)`。显式画幅或参考图封装在 `ImageOptions`。封面和缩略图省略选项时须维持原来的请求。核心存储入口按作品权限解析模型，记录发起人和付费人，结果归作品。
- 视频配置归用户，`model_type="video"`。厂商为 `volcengine`、`openai_compat`、`minimax`、`aliyun_wan` 或 `kling`（可灵原生）。OpenAI 兼容和 Wan 3.0 需显式填写接口地址；可灵使用 `AccessKey:SecretKey` 生成 JWT 鉴权（默认 `https://api-beijing.klingai.com`）。作品内调用须绑定当前协作授权和原配置实例。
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

## 场景：图像后处理模型（`model_type="image_tool"`：专有抠图 / AI 超分）

### 1. 范围与触发

修改图像后处理配置白名单、`LLMProvider` 的后处理方法、协作 / 发送 / 计量三层包装、`app/ai/providers/image_tool/` 适配器、通用图像后处理协议 v1 或 Stability AI 映射时检查本节。迁移 `0097` 引入该类型；计价与汇总见 [AI 用量与费用](./ai-usage.md#场景图像后处理按次计价迁移-0097)，画布精修分叉见 [短剧](./drama.md#场景图像工坊专有抠图ai-超分蒙版羽化与分屏对比0097)，备份边界见 [项目备份](./project-transfer.md#场景0097-只升-app_schema单书备份保持-v27)。

抠图与超分是同步 HTTP 调用（或单次调用内的短轮询），执行与计量沿用音频的「提供方方法」形态：不写 `ai_external_jobs` 台账，`collaboration_ai_guard.prepare_provider` 不把 `image_tool` 列入拒绝集合（只拒 `video` / `lip_sync`），`task_engine/admission.py` 默认分支 `build_provider` 即可构造。配置白名单、画布槽位和迁移守卫则参照对口型。

### 2. 签名

```python
# app/schemas/ai_config.py
ModelType = Literal["text", "image", "embedding", "video", "audio", "lip_sync", "image_tool"]
IMAGE_TOOL_ONLY_PROVIDERS = frozenset({"self_hosted_image", "stability"})
IMAGE_TOOL_PROVIDERS = frozenset({"openai_compat", "self_hosted_image", "stability"})
# MANUAL_MODEL_PROVIDERS 增加 self_hosted_image、stability；EMPTY_KEY_ALLOWED_PROVIDERS 增加 self_hosted_image
# ai_config_service.MODEL_TYPE_LABELS["image_tool"] = "图像后处理"

# app/ai/providers/base.py
ImageToolOperation = Literal["remove_bg", "upscale"]
@dataclass(frozen=True)
class RemoveBgOptions: output_format: Literal["png"] = "png"
@dataclass(frozen=True)
class UpscaleOptions: scale: Literal[2, 4] = 2; fidelity: float | None = None; prompt: str = ""
@dataclass(frozen=True)
class ImageToolCapabilities:  # operations, scales, supports_fidelity, max_input_pixels, max_input_side,
    ...                       # min_input_side/pixels, oversize_input("downscale"|"reject"), max_aspect_ratio,
                              # remove_bg_max_input_pixels, remove_bg_min_input_side/pixels, native_scale,
                              # max_native_output_pixels, exact_output, max_output_long_edge=4096
@dataclass(frozen=True)
class ProcessedImage(GeneratedImage): width; height; native_width; native_height; input_downscaled

class LLMProvider:  # 三个默认实现均抛 AIProviderError（「该提供方不支持专有抠图／超分／智能选区分割…」）
    async def remove_background(self, image: ImageInput, model: str, *, options: RemoveBgOptions | None = None) -> GeneratedImage
    async def upscale_image(self, image: ImageInput, model: str, *, options: UpscaleOptions) -> GeneratedImage
    async def segment_image(self, image: ImageInput, model: str, *, options: SegmentOptions) -> GeneratedImage

# app/ai/providers/base.py
MAX_SEGMENT_PROMPTS = 32
@dataclass(frozen=True) class SegmentPointPrompt: x: float; y: float; label: Literal[0, 1] = 1
@dataclass(frozen=True) class SegmentBoxPrompt: x: float; y: float; w: float; h: float
@dataclass(frozen=True) class SegmentOptions: prompts: tuple[SegmentPrompt, ...]; output: Literal["mask"] = "mask"

# app/ai/providers/image_tool/__init__.py
def validate_image_tool_capability(provider, model, operation, *, width, height, scale=None, fidelity=None) -> ImageToolPlan
    # 失败：BadRequestError(可读原因, extra={"code": "image_tool_capability"})
def parse_segment_capability(declared: Mapping[str, Any] | None) -> SegmentDeclaredCapability
def finalize_segment_mask(raw: bytes, plan: ImageToolPlan) -> ProcessedImage
def verify_segment_mask_output(image: GeneratedImage, target_size: tuple[int, int]) -> tuple[bytes, bool]
```

- `image_tool/capabilities.py`：`GENERIC_CAPABILITIES = ImageToolCapabilities(operations=("remove_bg", "upscale", "segment"))`、`STABILITY_UPSCALE_MODELS = ("fast", "conservative", "creative")`（Stability 静态能力保持不含 `"segment"`）、`SegmentDeclaredCapability(available, prompts)`、`parse_segment_capability(declared)`、`image_tool_capabilities(provider, model)`、`image_tool_plan(...)`。
- `image_tool/base.py`：`plan_image_tool`（含 `operation == "segment"` 分支）、`ImageToolPlan`（`effective_scale`、`input_downscaled`）、`upscale_target_size`、`finalize_remove_bg` / `finalize_upscale` / `extract_binary_segment_mask` / `finalize_segment_mask` / `verify_segment_mask_output`、`encode_output_image`、`ImageToolHttp`；常量 `MAX_OUTPUT_LONG_EDGE=4096`、`MAX_RESULT_BYTES=MAX_COVER_BYTES`（10MB）、`MAX_DOWNLOAD_BYTES=64MiB`、`MAX_DECODE_PIXELS=80_000_000`、`MAX_SOURCE_SIDE=16384`、`NATIVE_OUTPUT_TOLERANCE=0.9`。
- `image_tool/generic.py`：`GenericImageToolClient`（通用协议 v1 `remove_background` / `upscale_image` / `segment_image` 与零成本 `probe_capabilities()`）；`image_tool/self_hosted.py`：`SelfHostedImageToolProvider` 与 `generic_client(provider, name)`；`image_tool/stability.py`：`StabilityImageToolProvider`（继承默认 `segment_image` 拒收）。`OpenAICompatProvider.remove_background/upscale_image/segment_image` 委托 `generic_client(self, "openai_compat")`。
- `app/ai/providers/private_http.py`：视频擦除与图像后处理共用的 `RUNNING/SUCCESS/FAILURE_STATES`、`private_http_logging()`、`versioned_base_url(base, *, version="/v1")`、`same_origin()`、`guard_target()`。
- 新厂商须同时登记在 `ai/providers/__init__._PROVIDERS`、`collaboration_ai_guard._PROVIDER_TYPES`、`ai_dispatch._chapter_provider_allowed` 三处。

### 3. 契约

**厂商规则**

| provider | 模型类型 | Base URL | API Key | 模型名 |
| --- | --- | --- | --- | --- |
| `openai_compat` | 也可用于其他类型 | `image_tool` 时必填（「请填写兼容图像后处理接口的 Base URL」） | 可空 | 可列模型或手填 |
| `self_hosted_image` | 仅 `image_tool` | 必填 | 可空、可 `none`（均不发送鉴权头），允许 `clear_api_key=True` | 手填 |
| `stability` | 仅 `image_tool` | 可空，默认 `https://api.stability.ai`，`versioned_base_url(..., version="/v2beta")` | 创建时必填（「请输入 API Key」），不能清空 | 手填；`fast/conservative/creative` 决定超分端点，抠图忽略模型名 |

**三层包装（新增提供方方法必须三层都加）**

1. `collaboration_ai_guard._BoundModelProvider`：`_check(model, "image_tool")` 核对绑定模型与类型，数据库故障按原规则映射；`_checked_binding` 允许 `image_tool`。
2. `ai_dispatch._GuardedProvider`：经 `self._call(..., model=model)` 取得可见性与发送租约、协作撤权围栏。
3. `ai_usage_recording._MeteredProvider`：`record_operation` 对 `("image", "image_tool")` 发送前调用 `check_image_budget`；`observed_call` 对不自报用量的替身按 `GeneratedImage` 兜底 `image_count=1`，真实适配器 `reports_model_usage=True` 自行 `set_usage`。

三个包装类都继承 `LLMProvider`。任一层漏写同名方法时，调用会落到基类默认实现并抛「该提供方不支持专有抠图／超分」，表现为功能不可用而不是绕过围栏；新增方法后须用协作与计量用例确认三层均生效。

**能力规划（`plan_image_tool`，受理与执行共用，不探测网络）**

- 源图每边 1–16384 像素且不超过 80MP。
- 抠图：不接受 `scale` / `fidelity`；检查最小边与最小像素；超过 `remove_bg_max_input_pixels` 先等比缩小输入；目标尺寸等于源图。
- 智能选区分割（`segment`）：仅通用协议支持（Stability 静态拒收），不接受 `scale` / `fidelity`，目标尺寸等于源图；提示参数经 `SegmentOptions` 校验（1–32 条有限非布尔 `[0, 1]` 归一化点/框，框选面积 > 0 且不越界）。
- 超分：`scale ∈ {2, 4}` 且在 `capabilities.scales` 内；`fidelity` 为 0–1 有限数且 `supports_fidelity`；检查宽高比上限；超输入上限时按 `oversize_input` 缩小或拒收；目标尺寸 = `upscale_target_size(w, h, scale)`（长边不超过 4096，超限等比收敛），目标长边不大于源长边时拒收「源图长边已达 4096 像素上限」。
- 原生输出估算：`native_scale` → 输入 × 固定倍数；`max_native_output_pixels` → 按面积估算；否则输入 × `scale`。原生输出超过 80MP 解码上限时拒收（「请改用 2x」），低于目标像素 90% 时拒收，专有路径不做向上插值。
- 静态能力：通用协议默认支持抠图、超分（2/4 倍 + 保真度）与智能选区分割（`exact_output=True`），但画布智能选区入口仅在 `GET /v1/images/capabilities` 显式声明 `segment` 时开放（`parse_segment_capability` 将缺失/404/`false`/空列表/畸形声明均判为不可用）；Stability 按模型名取能力，其他模型名只能抠图，始终不支持 `segment`。服务实际不支持时依赖其 `422`。

**通用图像后处理协议 v1（`openai_compat` / `self_hosted_image`）**

- 地址：`versioned_base_url` 路径不以 `/v1` 结尾时追加 `/v1`，以 `/v1` 结尾时直接拼资源路径，拒绝查询参数。`Authorization: Bearer <key>`，Key 为空或 `none` 时不发送；`Accept: image/png, image/webp, image/jpeg, application/json`。
- `POST {base}/images/remove-background`：`image` 文件、可选 `model`、固定 `output_format=png`、`output=rgba`。
- `POST {base}/images/upscale`：`image`、`scale`、可选 `model`、`fidelity`（非空时发送，格式化为最多 4 位小数）、`prompt`（非空时发送）、`output_format`（源图无 Alpha 时 `webp`，有 Alpha 时 `png`；服务可忽略，平台仍按嗅探结果处理）。
- `POST {base}/images/segment`：`image` 文件、`prompts`（JSON 数组，元素为 `{"type":"point","x":0..1,"y":0..1,"label":1|0}` 或 `{"type":"box","x":0..1,"y":0..1,"w":0..1,"h":0..1}`，1–32 条）、固定 `output=mask`、可选 `model`。
- 响应：图片二进制；JSON `data[0]`、`result`、`output` 中的 `b64_json` / `image_base64` / `image`（可为 data URL 或结果地址）或 `url` / `image_url`。异步：`202` 或带运行中状态，首份收据的 `status_url` 或 `id/task_id` 决定轮询地址 `GET {base}/images/tasks/{id}`；间隔取 `Retry-After` 头与 `retry_after` 字段较大值，下限 1 秒、上限 30 秒；成功但无内联结果时读 `…/tasks/{id}/content`。失败状态的 `error.code` 含 `unsupported` 时：超分提示「该服务不支持所选超分选项」，分割提示「该服务不支持当前智能选区提示方式，请检查服务能力声明」。
- 结果复核：抠图须带 Alpha；`exact_output` 时尺寸必须等于输入（超分允许 ±1 像素），Stability 等非精确服务抠图宽高比偏差不超过 2%、超分不足目标 90% 像素即失败。规整用 Lanczos（带 Alpha 先预乘），编码规则：带 Alpha → PNG；否则 PNG，超过 10MB 改 WebP（quality 92），仍超限失败。智能选区蒙版经 `finalize_segment_mask` / `verify_segment_mask_output` 复核：必须与输入精确同尺寸、为单通道灰度或纯白+Alpha（拒收彩色 RGB 非灰度图）、二值阈值化为 `0/255` 且至少含一个白色选中像素（全黑空选区报错），若输入被缩过则以 `NEAREST` 最近邻还原到源图尺寸以严格保持硬边，最终编码为 ≤10MB 的 8 位单通道 `L` PNG。

**Stability AI 映射**

| 模型名 | 端点 | 能力声明 | 请求要点 |
| --- | --- | --- | --- |
| 任意 | `stable-image/edit/remove-background` | 输入 ≤4,194,304 像素（超出先缩小，结果放回源尺寸），每边 ≥64 | `output_format=png` |
| `fast` | `stable-image/upscale/fast` | `native_scale=4`，输入 ≤1,048,576 像素且单边 ≤1536（超出先缩小），每边 ≥32，`supports_fidelity=False` | 不发送 `prompt`、`creativity`；画布受理阶段已对非空补充描述 400 拒收（`_tool_accepts_prompt`，见 [drama.md](./drama.md)），适配器层不会静默丢弃用户输入 |
| `conservative` | `stable-image/upscale/conservative` | 输入 ≤9,437,184 像素超出拒收，宽高比 ≤2.5，原生约 4,194,304 像素 | 必发 `prompt`（固定 `high quality, detailed, faithful to the original` + 用户补充），`creativity = 0.5 − 0.3 × fidelity`（空按 1.0） |
| `creative` | `stable-image/upscale/creative`（异步） | 输入 ≤1,048,576 像素（超出先缩小），原生输出按约 4MP 估算（未经真实账号核实） | 同上，`creativity = 0.5 − 0.4 × fidelity`；`Accept: application/json` 提交，`GET /v2beta/results/{id}` 每 10 秒轮询，`202` 继续等待 |

请求体上限 10MiB（预留 256KiB 给 multipart），超出先改 WebP，仍超限失败。同步请求 `Accept: image/*`，从响应头 `finish-reason` 读取过滤结果。平台 2x 由原生输出 Lanczos 下采样得到，仍计一次。

**计量**

端点校验在 `model_attempt()` 之前，被拒绝的地址不留下发送记录。服务返回非 2xx 时 `image_count=0`。已取得结果（同步图片、内联、URL 或成功状态）即 `image_count=1`，之后的下载、解码、尺寸或 Alpha 校验失败仍计 1 次。异步任务报告失败且没有结果时不写用量（保持未知，不臆测 0 或 1）。Stability `CONTENT_FILTERED` 计 1 次并失败。

**连通测试（`_test_image_tool_config`）**

只做解密、`ensure_endpoint_allowed`（未开私网时）、`image_tool_capabilities` 与适配器构造：Stability 调 `ensure_configured()` 不发请求；通用协议仅读取 `GET {base}/images/capabilities`，`404/405/501` 视为未声明，声明结构不符按未声明处理，不能导致 500；若显式声明 `segment`，连通测试摘要附带展示「智能选区（点击/框选）」或对应子集。全程不上传图片、不产生用量记录。

**安全**

`httpx.AsyncClient(follow_redirects=False, trust_env=False)`；提交、轮询、`/content` 与结果地址每次都经 `guard_target`：私网开关（`ALLOW_PRIVATE_AI_ENDPOINTS`，由 `build_provider` 写入 `follow_redirects`）只放行已配置服务及其同源地址，第三方地址始终校验。轮询非同源时不带鉴权头，结果地址下载 `headers={}`。所有响应流式限额：原生图片 64MiB，JSON 约 4/3 倍加 1MiB，错误体 64KiB，`Content-Length` 超限提前拒绝。`open_image` 先按文件头确认 PNG / JPEG / WebP，再检查 80MP 上限后才解码；HTML、未知类型、深层嵌套 JSON（`RecursionError`）一律拒收。`httpx.RequestError` 不透传，错误文案只用分类码生成，不含密钥、签名地址或厂商原文；执行期间 `private_http_logging()` 屏蔽 httpx/httpcore 日志。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| `self_hosted_image` / `stability` 用于非 `image_tool`，或其他厂商用于 `image_tool` | 请求校验拒绝（400/422）：「该提供方仅支持图像后处理模型」/「该提供方不支持图像后处理模型」 |
| 通用协议缺 Base URL；创建 Stability 配置未填 Key；清空 Stability 密钥 | 400/422，不保存；清空提示「仅 OpenAI 兼容接口或自托管服务支持清空密钥」 |
| 非 `{2,4}` 倍率、保真度越界、模型不支持保真度或倍率、源图过小、宽高比超限、`conservative` 输入超限、原生输出不足 90% 或超 80MP | 400 `code="image_tool_capability"`，零出站 |
| `3xx` | 「发生重定向，已拒绝」 |
| `401/403`、`402`、`413`、`429/5xx` | 鉴权失败、额度不足、图片过大、暂时不可用；Stability 的 403 为内容审核拒绝 |
| `404/405/501` | 「该服务未实现抠图／超分／智能选区分割接口」 |
| `400/422` | 超分：「该服务不支持所选超分选项」；智能选区：「智能选区服务拒绝了分割提示参数，请检查点击或框选区域后重试」；抠图：拒绝请求；Stability `public_figure`：「服务拒绝处理疑似公众人物图片」 |
| 抠图无 Alpha、尺寸不符、彩色非灰度蒙版、全黑空选区、结果非图片、超限 | 失败并显示安全原因，不回退泛洪抠图、插值或静默降级 |
| 结果 URL 指向内网或发生重定向 | 拒绝下载，不发送服务鉴权头，按 1 次计量 |

### 5. 正常、基本与异常示例

- 正常：自托管 rembg 薄代理同步返回与输入同尺寸的 RGBA PNG，平台复核后保存 PNG，记 1 次用量。
- 基本：通用协议服务未实现 `/v1/images/capabilities`，连通测试提示「未提供能力声明，按默认能力处理」；Stability `fast` 对 600×400 做 2x，原生 2400×1600 规整为 1200×800，`effective_scale=2.0`。
- 异常：服务把 4x 请求静默按 2x 输出，尺寸校验失败且计 1 次；`conservative` 对 1024×1024 做 4x，受理时拒收「最多输出约 4.2MP」，不发送请求。

### 6. 必需测试

- `test_image_tool_providers.py`：真实 `httpx.MockTransport` 覆盖通用协议三种响应、异步轮询与 `/content`、`output_format` 随源图 Alpha、状态码映射与 0 次计量、尺寸不符与缺 Alpha、下载重定向与超限、私网开关、已给出结果后下载失败仍计 1 次、任务失败保持未知、深层嵌套 JSON、HTML 拒收、4096 收敛、能力探测；以及 `segment` 归一化点/框 `prompts`、单通道 `L`/灰度 `RGB`/白+Alpha `RGBA` 蒙版规整、`input_downscaled` 最近邻硬边还原、彩色/空选区/尺寸不符/422/异步 `unsupported`/SSRF 拒收、`parse_segment_capability` 边界矩阵、`Stability` 与非法 `SegmentOptions` 拒收；Stability 各端点请求形态、`fast` 降采样与规整、`creativity` 映射、`creative` 轮询、`CONTENT_FILTERED` 与 `public_figure`、缺 Key 和未知模型名零出站；`validate_image_tool_capability` 的拒收与规划矩阵。
- `test_image_tool_config_and_pricing.py`：类型 × 厂商白名单、空 Key 规则与标签、连通测试零处理请求（含 `segment` 能力展示）及畸形能力声明、三层包装拦截错类型/预算/计量 `drama.canvas_segment`、三处注册表。
- `tests/helpers.py` 的 `FakeLLM` 提供 `remove_background` / `upscale_image` / `segment_image` 替身（`image_tool_results`、`image_tool_calls`、`image_tool_after_gates`；`stability` 等不支持厂商走基类默认拒收）。真实 Stability 与自托管服务的视觉效果、SAM 轮廓贴合度及 `fast` / `creative` 的实际输出尺寸须用真实账号另行验收。

### 7. 错误写法与正确方式

错误：只在 `OpenAICompatProvider` 上实现 `upscale_image`，三层包装不加同名方法（调用落到基类默认实现报不支持）；下载结果 URL 时复用带 `Authorization` 的请求头；原生结果不足目标尺寸时用 Lanczos 放大冒充 AI 超分；在受理时访问 `/capabilities` 决定能否提交。

正确：基类、三层包装和适配器同时提供方法；结果地址经 SSRF 校验且不带鉴权头；不足目标即在受理阶段拒收或运行时失败；受理只用静态能力矩阵，服务不支持时由其 `422` 失败。

## 场景：可灵（Kling）原生视频驱动、V2V 与运动笔刷（`0098`）

### 1. 范围与触发

修改 `app/ai/providers/video/kling.py`、`app/ai/providers/kling_auth.py`、`app/ai/providers/video/motion_brush.py`、`VideoCapabilities` 动态能力矩阵、`video_job_inputs.py` V2V/笔刷输入解析，或扩展视频厂商原生命名参数时检查本节。

### 2. 签名与路由

- `kling_auth.py`：复用可灵 AK/SK HS256 JWT 签发工具，同时服务 `video` 与 `lip_sync` 两类配置（`kling` 登记于 `VIDEO_PROVIDERS` 与 `LIP_SYNC_PROVIDERS`，强制要求 API Key，不允许清空）。
- `VideoCapabilities`（`providers/video/base.py`）：按 `provider + model` 声明 `supports_first_frame`、`supports_last_frame`、`supports_reference_images`、`supports_audio_ref`、`supports_motion_ref`、`supports_style_ref`、`supports_camera_control`、`supports_motion_strength`、`supports_motion_brush`、`supports_subject_refs`、`max_motion_brush_tracks`、`supported_durations`、`supported_aspect_ratios`、`supported_resolutions`。
- `KlingVideoProvider` 四路自动分流：
  1. **动作迁移（`motion_ref`）**：`POST /v1/videos/motion-control`（源参考视频 + 首帧角色图 + `character_orientation` / `mode`）。
  2. **视频重绘 / 多参考主体（`style_ref` 或 `subject_refs`）**：`POST /v1/videos/omni-video`（参考视频与多参考图通过 `image_list` / `video_list` / `<<<image_N>>>` 绑定）。
  3. **图生视频（`first_frame` 含可选 `last_frame` / `camera_control` / `motion_brush`）**：`POST /v1/videos/image2video`。
  4. **文生视频（默认）**：`POST /v1/videos/text2video`（含 `camera_control` 预设与 6 轴分量）。
- `motion_brush.py`：`sample_cubic_bezier_arc_length(points, width, height, count)` 以统一 IEEE-754 弧长参数化采样归一化三阶贝塞尔轨迹到整数像素坐标（与前端 `motionBrush.ts` 黄金向量逐像素完全一致），`rasterize_polygon_mask_png(polygons, width, height)` 用 Pillow `L` 模式生成二值掩膜，输出 Kling `dynamic_masks`（最多 6 条轨迹）与 `static_mask`。

### 3. 契约与错误矩阵

- **Fail-Closed 能力拒绝**：提交前由 `validate_video_request` 校验 `motion_ref`、`style_ref`、`camera_control`、`motion_brush`、`subject_refs`、`motion_strength`；模型不支持任一能力时返回可读 400 错误，严禁静默丢弃用户参数。
- **互斥规则**：同一请求中 `motion_brush` 与 `camera_control`、`last_frame`、`motion_ref`、`style_ref` 互斥；`motion_ref` 与 `style_ref` 不可同时指定；`motion_brush` 必须绑定就绪首帧图。
- **安全与外部台账**：沿用 `ai_external_jobs(kind="video")` 生命周期与 `video_job_inputs.py` 归属校验；密钥、JWT 与临时签名地址严禁写入台账或错误日志。

### 4. 必需测试

- `test_kling_video_adapter_contract.py`：4 路由载荷结构、JWT 鉴权、状态映射、能力硬拒与错误脱敏。
- `test_video_motion_brush.py`：直线与 9 点 S 形三阶贝塞尔黄金向量与前端逐像素一致、Pillow `L` 通道掩膜栅格化、Kling `dynamic_masks`/`static_mask` 序列化与互斥校验。
- `test_drama_canvas_v2v_kling.py`：画布 V2V 连线、能力接口与异步端到端回归。

## 场景：视频后处理模型（`model_type="video_tool"`：AI 超分 / 60fps 插帧，`0099`）

### 1. 范围与触发

修改 `AIConfig.model_type = "video_tool"`、`self_hosted_video`、`app/ai/providers/video_tool/`、`app/ai/video_tool_job_inputs.py`、`ai_external_jobs.kind = "video_tool"` 或通用视频后处理协议 v1 时检查本节。计价见 [AI 用量与费用](./ai-usage.md#场景视频后处理按秒计价迁移-0099)，画布任务流见 [短剧](./drama.md#场景v2v-动作迁移运镜笔刷与视频画质增强00980099)，迁移与备份见 [项目备份](./project-transfer.md#场景v280098与-0099-只升-app_schema)。

### 2. 签名与结构

```python
# app/schemas/ai_config.py
ModelType = Literal["text", "image", "embedding", "video", "audio", "lip_sync", "image_tool", "video_tool"]
VIDEO_TOOL_ONLY_PROVIDERS = frozenset({"self_hosted_video"})
VIDEO_TOOL_PROVIDERS = frozenset({"openai_compat", "self_hosted_video"})
# MANUAL_MODEL_PROVIDERS 与 EMPTY_KEY_ALLOWED_PROVIDERS 均包含 self_hosted_video

# app/ai/external_jobs.py
ExternalJobKind = Literal["video", "lip_sync", "video_tool"]
```

- `providers/video_tool/base.py`：`VideoToolOperation = Literal["upscale", "interpolate"]`、`VideoToolRequest`、`VideoToolCapabilities`、`VideoToolSubmitResult`、`VideoToolStatusResult`、`verify_enhanced_video_metrics(path, operation, target_resolution, target_fps, source_meta)`。
- `providers/video_tool/generic.py`：`GenericVideoToolClient` 实现通用视频后处理协议 v1 及零成本 `probe_capabilities()`；`self_hosted.py` 复用通用协议并支持本地 multipart 流式直传（免 `PUBLIC_BASE_URL`）。
- `app/ai/video_tool_job_inputs.py`：受控暂存目录 `<media_dir>/.tmp/video_tool_staging/`，与 `media/cleanup.py` 的 `sweep_orphan_video_tool_staging` 联动回收硬杀残留文件。

### 3. 通用视频后处理协议 v1 与安全契约

- **端点**：`versioned_base_url(..., version="/v1")` 下 `POST /v1/videos/upscale`（`target_resolution: "1080p"|"4k"`、`fidelity`、视频 URL 或 multipart 文件）、`POST /v1/videos/interpolate`（`target_fps: 60`）、`GET /v1/videos/tasks/{id}`、`GET /v1/videos/tasks/{id}/content`、`DELETE /v1/videos/tasks/{id}`、`GET /v1/videos/capabilities`。
- **同步 / 异步兼容**：服务可返回 `202` 异步任务 ID 由 `ai_external_jobs` 轮询，也可同步直接返回结果 URL（以无状态 `sync:<url>` 占位写入收据，轮询阶段直接安全下载，兼容多实例中断接管）。
- **防伪超分 / 防伪插帧（FFprobe 实测红线）**：下载产出视频后，必须以 `ffprobe` 校验真实像素尺寸与帧率——`1080p` 短边 ≥1080 或长边 ≥1920、`4k` 短边 ≥2160 或长边 ≥3840、`60fps` 实测帧率 ≥55fps；不达标即任务失败，严禁静默发布假超分或未插帧视频。
- **零成本连通测试（`_test_video_tool_config`）**：仅校验密钥解密、私网地址守卫与 `GET /v1/videos/capabilities`（404/405/501 视作按默认能力处理），不上传视频、不触发计费。
- **SSRF 与隐私边界**：`httpx.AsyncClient(follow_redirects=False, trust_env=False)`，每次提交、轮询与下载均执行 `guard_target`；跨源下载剥离 `Authorization` 头；所有错误文案脱敏。

### 4. 必需测试

- `test_video_tool_providers.py`：通用协议 v1 超分/插帧异步轮询、`sync:` 同步结果、取消 DELETE、能力探测、SSRF 与跨源剥离鉴权头、FFprobe 防伪核验拒绝不达标输出。
- `test_video_tool_migration.py` 与 `test_drama_canvas_video_enhance.py`：迁移 `0099`、双引擎画布端到端、计费预算、忙碌保护、协作者授权回退与孤儿暂存清理。真实外部 `video_tool` 服务画质与真实可灵账号效果须另行实测验收。

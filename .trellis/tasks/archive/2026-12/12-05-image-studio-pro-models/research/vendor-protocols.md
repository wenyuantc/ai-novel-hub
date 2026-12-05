# Research: 图像后处理（抠图 / AI 超分）厂商协议与通用协议草案

- **Query**: Stability AI v2beta 抠图/超分端点细节；其他托管厂商简评；自托管开源 HTTP 形态；据此设计"自定义通用协议"（openai_compat 网关与自托管共用），预留 segment。
- **Scope**: mixed（外部官方文档为主，辅以仓库内现有适配器模式）
- **Date**: 2026-12-05（下文所有"查证"均为该日期）
- **查证方式说明**: 本会话没有 Context7 / WebFetch 工具，全部外部结论均通过 `curl` 直接抓取官方页面（Stability 与 Leonardo 文档站提供 `.md` 版本，fal / Replicate 提供 `llms.txt`），未经第三方转述。抓取失败或文档自相矛盾的地方逐条标注"未核实"或"文档冲突"。

---

## 0. 仓库内可复用的既有模式（供协议设计对齐）

| File Path | Description |
|---|---|
| `backend/app/ai/providers/video_erase.py` | 独立"视频擦除"HTTP 协议：multipart 上传 + 同步二进制 / JSON Base64 / JSON URL / 异步轮询四种响应统一处理，是本次图像协议最接近的模板 |
| `backend/app/ai/providers/lip_sync/self_hosted.py` | 自托管对口型适配器：`/v1/lip-sync` multipart，`options` 以 JSON 字符串字段传递，空密钥或 `none` 时不带鉴权头 |
| `backend/app/ai/providers/lip_sync/openai_compat.py` | 兼容网关对口型：签名 URL 与 multipart 二选一，`/v1/videos/lip-sync`，轮询 `GET .../{id}`，取结果 `.../{id}/content` |
| `backend/app/ai/providers/lip_sync/base.py:90` | `LipSyncCapabilities` 的 docstring 写明"禁止静默丢弃用户选项，越界即在受理/提交前拒绝"，与本次"倍率与保真度无法满足时显式拒收"的要求一致 |
| `backend/app/schemas/ai_config.py:7-36` | `ProviderName`、各模型类型厂商白名单，`EMPTY_KEY_ALLOWED_PROVIDERS = {openai_compat, self_hosted_lipsync}` |

关键代码事实：

- `video_erase.py:30-32` 定义了任务状态集合：`_RUNNING_STATES = {queued, pending, running, in_progress, processing}`、`_SUCCESS_STATES = {succeeded, completed, success, done}`、`_FAILURE_STATES = {failed, error, expired, cancelled, canceled}`。
- `video_erase.py:138` 使用 `httpx.AsyncClient(follow_redirects=False, trust_env=False, ...)`。
- `video_erase.py:182-209` `_read_response` 按 `content-type` 分流：媒体或 `application/octet-stream` 走流式限额写盘，否则按限额读取 JSON。
- `video_erase.py:211-227` `_poll_url` 的优先级为 `status_url`、`poll_url`、`base_url/{id}`。
- `video_erase.py:229-250` `_materialize` 支持 `url` / `video_url` 或 `video_base64`（允许 `data:` 前缀）。
- `video_erase.py` 的 `_download` 访问外部 CDN 时始终经过 SSRF 守卫，且不附带鉴权头。
- `video_erase.py:118-129` 的 Base URL 规范化规则：路径为空时补 `/v1/videos/erase`，以 `/v1` 结尾时补 `/videos/erase`。

---

## 1. Stability AI 官方 REST API（v2beta stable-image）

### 1.1 全局约定

来源：<https://docs.stability.ai/api-reference/index.md>，查证 2026-12-05。旧入口 `platform.stability.ai/docs/api-reference` 现已跳转到 `docs.stability.ai/api-reference`。

| 项 | 结论 |
|---|---|
| Base URL | `https://api.stability.ai`，当前端点位于 `/v2beta` 下 |
| 鉴权 | `Authorization: Bearer <key>`；缺失或无效时返回 401 |
| 请求格式 | 一律 `multipart/form-data`：文本参数作表单字段，图片作文件字段 |
| 响应协商 | `Accept: image/*` 返回原始字节，`finish-reason` 与 `seed` 放在响应头；`Accept: application/json` 返回 `{image: <base64>, seed, finish_reason}`，`content-type` 形如 `application/json; type=image/png` |
| `finish_reason` | 取值 `SUCCESS` 或 `CONTENT_FILTERED`。后者表示输出违反审核策略并已被**模糊处理**，HTTP 状态仍为 200，需要适配器主动识别（来源：Fast 页 OpenAPI 的 `ImageFinishReason` 枚举） |
| 请求体上限 | 10 MiB，超出返回 413 `payload_too_large`（来源：各端点 OpenAPI 的 `PayloadTooLarge`："Your request was larger than 10MiB"） |
| 错误体 | `{id, name, errors: [...]}`。状态码：400 参数错误、401 密钥问题、402 余额不足、403 内容审核拦截、413 请求过大、422 合法但被拒（如 `public_figure`、`invalid_language`）、429 限流、500 服务端错误 |
| 限流 | 每 10 秒 150 次请求，超出返回 429 并封禁 60 秒 |
| 异步任务 | 返回 `{id}`（64 位字符串）。轮询 `GET /v2beta/results/{id}`：202 加 `{id, status: "in-progress"}` 表示进行中，200 返回结果；必须用**同一把 key** 查询，否则 404；结果保存 24 小时 |
| 可选追踪头 | `stability-client-id`、`stability-client-user-id`、`stability-client-version`，各最长 256 字符 |
| 计费 | 1 credit = 0.01 美元，失败不扣费（来源：<https://docs.stability.ai/pricing.md>） |

### 1.2 各端点明细

| 端点 | 必填字段 | 可选字段 | 输入限制（官方 Validation Rules） | 输出 | 同步/异步 | 计费 |
|---|---|---|---|---|---|---|
| **Remove Background** `POST /v2beta/stable-image/edit/remove-background` | `image`（jpeg/png/webp） | `output_format`：`png`（默认）或 `webp`，**不支持 jpeg** | 每边至少 64 px；总像素 4,096 到 4,194,304（约 4.19 MP） | 与输入同尺寸的带透明背景图（文档未给出尺寸说明，同尺寸属推断，**未核实**） | 同步 | 5 credits/次 |
| **Upscale Fast** `POST /v2beta/stable-image/upscale/fast` | `image` | `output_format`：jpeg/png/webp，默认 png | 宽、高各 32 到 1,536 px；总像素 1,024 到 1,048,576（1 MP） | **固定 4 倍**；API 参考页写"最大 16 MP"，但 Pricing 页与 2024-09-10 Release Notes 写"up to 4 megapixels"，**文档冲突** | 同步，约 1 秒 | 2 credits/次 |
| **Upscale Conservative** `POST /v2beta/stable-image/upscale/conservative` | `image`、`prompt`（1 到 10,000 字符） | `negative_prompt`、`seed`（0 到 4,294,967,294，0 表示随机）、`output_format`、`creativity` | 每边至少 64 px；总像素 4,096 到 9,437,184；宽高比在 1:2.5 与 2.5:1 之间 | 页面写"The resolution of the generated image will be 4 megapixels"，即**按目标像素而非倍率输出**（页首摘要又写"upscale … to 4K"，表述不一致） | 同步 | 40 credits/次 |
| **Upscale Creative** `POST /v2beta/stable-image/upscale/creative` | `image`、`prompt` | `negative_prompt`、`seed`、`output_format`、`creativity`、`style_preset`（enhance、anime、photographic 等 17 项） | 每边至少 64 px；总像素 4,096 到 1,048,576（1 MP）；官方提示"不适用于 1 MP 及以上的照片" | "upscales them all the way to 4K"，**精确输出尺寸文档未给出（未核实）** | **异步**：200 返回 `{id}`，再轮询 `/v2beta/results/{id}`；官方提示**轮询间隔不要短于 10 秒**，否则可能被限流 | 60 credits/次 |

`creativity` 的取值范围：

- **Conservative**：`number`，最小 0.2、最大 0.5、默认 0.35，含义为"在不受原图强约束的情况下生成额外细节的可能性"。
- **Creative**：`number`，最小 0.1、最大 0.5、默认 0.3，含义为"值越高，放大时添加的细节越多"。
- **Fast** 与 **Remove Background** 没有任何强度参数。

来源（均于 2026-12-05 查证）：

- <https://docs.stability.ai/api-reference/edit/remove-background.md>
- <https://docs.stability.ai/api-reference/upscale/fast.md>
- <https://docs.stability.ai/api-reference/upscale/conservative.md>
- <https://docs.stability.ai/api-reference/upscale/creative-upscale-async.md>
- <https://docs.stability.ai/api-reference/results/fetch-async-generation-result.md>
- <https://docs.stability.ai/pricing.md>
- <https://docs.stability.ai/release-notes.md>：2024-10-11 起旧 `esrgan-v1-x2plus`（唯一的 2 倍超分）已下线，官方推荐改用 Fast Upscaler。

### 1.3 能否映射"2x / 4x + 保真度"语义

| 平台请求 | Stability 能否满足 | 说明与需要显式拒收的情况 |
|---|---|---|
| 4x，高保真（保守） | **Fast** 可以 | 固定 4 倍且无旋钮，fidelity 只能视为"最高保真"。输入单边超过 1,536 px 或总像素超过 1 MP 时**必须拒收**。720p（1280×720 ≈ 0.92 MP）放大 4 倍后为 5120×2880 ≈ 14.7 MP，满足 API 参考页的 16 MP 上限，但与 Pricing 页的"4 MP"矛盾，**需实测（未核实）** |
| 2x，任意保真度 | **没有原生端点** | Fast 固定 4 倍；Conservative 和 Creative 按约 4 MP 或"4K"目标输出，倍率由输入尺寸决定，并非精确的 2 倍或 4 倍。可选做法：①显式拒收；②调用 Fast 后在本地 LANCZOS 下采样到 2 倍（属于平台二次处理，需要在 UI 或计费上说明）；③巧合情况：输入约 1 MP 时，Conservative 的 4 MP 输出约等于 2 倍线性放大，但不可泛化 |
| 指定倍率，可调保真度 | Conservative 和 Creative 有 `creativity` 旋钮，但**输出尺寸不可控** | fidelity 可以线性映射到 creativity，例如 Conservative 用 `creativity = 0.5 − 0.3 × fidelity`，Creative 用 `creativity = 0.5 − 0.4 × fidelity`。倍率需要事后缩放，或只在输入尺寸恰好合适时成立 |
| 指定保真度，但使用 Fast | 不支持 | Fast 没有任何参数，用户选的保真度不是默认值时，应按项目"禁止静默丢弃选项"原则**拒收**（`lip_sync/base.py:90`） |
| 输入超过 1 MP，使用 Creative | 不支持 | 官方校验上限为 1,048,576 px，必须拒收或先降采样 |
| 输入超过 9.4 MP，或宽高比超过 2.5:1，使用 Conservative | 不支持 | 必须拒收 |
| 抠图输入超过 4.19 MP | 不支持 | 必须拒收或先降采样，并在结果上说明 |
| 编码后请求体超过 10 MiB | 不支持（413） | 提交前本地校验 |
| Conservative 或 Creative 不带 prompt | 不支持（必填，minLength 1） | 平台需提供默认 prompt，例如 "high quality, detailed"；具体措辞属于产品决策 |
| 人物图被识别为公众人物 | 返回 422 `public_figure` | 短剧场景中的真人素材有被拒风险，需要映射成友好的错误提示 |
| 200 但 `finish_reason = CONTENT_FILTERED` | 输出已被模糊 | 不能当作成功落盘，需按失败处理（是否扣费文档未说明，**未核实**） |

**小结**：Stability 能覆盖"抠图"、"4 倍保守超分（Fast）"和"约 4 MP 带强度的生成式超分（Conservative/Creative）"。它**不能精确表达 2 倍**，也不能同时满足"精确倍率加可调保真度"。若要接入，适配器需要把能力声明为：`scale ∈ {4}`（Fast）或"目标像素模式"（Conservative/Creative），并对其余组合显式拒收；或者经产品确认后允许"4 倍再下采样到 2 倍"。

---

## 2. 其他候选托管服务简评

| 厂商 | 抠图 | 超分 | 同步/异步 | 鉴权 | 关键要点 |
|---|---|---|---|---|---|
| **remove.bg**（已并入 Leonardo.Ai） | 有 | 无 | 原 API 同步 | 原 `X-Api-Key`，新 API 用 `Authorization: Bearer` | `www.remove.bg/api` 已 301 跳转到 `docs.leonardo.ai/docs/remove-bg`，跳转参数为 `utm_campaign=remove_bg_sunsetting`；`www.remove.bg` 首页跳到 Canva 页面。官方迁移指南给出的原端点为 `POST https://api.remove.bg/v1.0/removebg`（multipart 或 JSON，字段 `image_file`/`image_url`/`image_file_b64`，输入最大 22 MB，计费看 `X-Credits-Charged` 响应头）。今天无密钥 POST 该端点返回 403，**能否新注册、何时停服未核实**。**结论：不建议作为新接入目标** |
| **Leonardo.Ai**（remove.bg 的继任者） | `remove-bg` 模型 | Pro Upscaler Precise / Creative | 抠图有 Sync（`POST https://cloud.leonardo.ai/api/rest/v2/generationssync`，约 27 秒超时）与 Async；超分只给出 Async 示例 | Bearer | 请求体**只接受 JSON**：图片走 `parameters.guidances.image_reference[{image:{type: URL/BASE64/UPLOADED…}}]`，同步接口的 BASE64 约 7.5 MB 以内。响应恒为 JSON，`results[0].url` 或 `dataB64`（需设 `base64: true`）。抠图参数包括 `channels`（`rgba` 或 `alpha` 蒙版）、`semitransparency`（默认 true）、`type`（person/product…）、`roi`；抠图单价 0.1047 美元。超分为 `aurora-upscaler-precise`/`-creative`，`upscale_factor ∈ {2,3,4,5,6,8}`；Precise 用 `upscale_mode: clean/detailed`，Creative 用 `creativity: low/mid/high`。超分示例只演示 GENERATED/UPLOADED 图片 ID，上传需走预签名 S3 两步流程，链路较重。默认限流 100 次生成请求/分钟（来源见下方） |
| **Clipdrop**（现属 Jasper） | 有 | 有 | **均为同步** | `x-api-key` | 抠图 `POST https://clipdrop-api.co/remove-background/v1`，multipart 字段 `image_file`，输入最大 25 MP / 30 MB，输出与输入同尺寸，可通过 `accept` 选 png/webp/jpg。超分 `POST https://clipdrop-api.co/image-upscaling/v1/upscale`，字段 `image_file`、`target_width`、`target_height`（各 1 到 4096），输入最大 16 MP / 30 MB；输出带透明时为 webp，否则为 jpeg。两者各 1 credit/次，默认 60 次/分钟，响应头带 `x-credits-consumed`。可以精确表达 2 倍或 4 倍（受 4096 上限约束），但**没有保真度旋钮**。页面顶部写着"Clipdrop is part of Jasper now… contact Jasper's team"，**能否自助开通、credit 单价未核实** |
| **Replicate** | 有，社区模型，如 `men1scus/birefnet`、`851-labs/background-remover` | 有，如 `nightmareai/real-esrgan` | 默认异步：`POST /v1/predictions` 后轮询 `urls.get`；加 `Prefer: wait[=N]` 头可同步等待（默认 60 秒，超时返回未完成对象） | `Authorization: Bearer` | 输入文件只能是 **HTTP URL 或 data URL**，官方建议 256 KB 以内用 data URL。API 创建的预测，其输入、输出与日志**默认 1 小时后删除**。状态值为 starting/processing/succeeded/failed/canceled；支持 `Cancel-After` 头（5 秒到 24 小时）。非官方模型必须锁定 version。real-esrgan 参数为 `image`、`scale`（number）、`face_enhance`，建议输入不超过 1440p；birefnet 参数为 `image`、`resolution`（"WxH"）。按硬件秒计费，**具体单价未核实** |
| **fal.ai** | 有，`fal-ai/birefnet/v2`（BiRefNet 官方 README 推荐的托管 API） | 有，`fal-ai/esrgan` 与 `fal-ai/clarity-upscaler` | 同步 `POST https://fal.run/{model}`（无排队、无服务端重试，临时失败时响应头 `X-Fal-Needs-Retry: 1`）；异步 `POST https://queue.fal.run/{model}`，返回 `status_url`/`response_url`/`cancel_url`，状态为 IN_QUEUE/IN_PROGRESS/COMPLETED | `Authorization: Key $FAL_KEY` | 请求体为 JSON，输入 `image_url`（是否接受 data URI **未核实**），`sync_mode: true` 时输出为 data URI。birefnet/v2 可选 `model`（Light/Light 2K/Heavy/Matting/Portrait/Dynamic）、`operating_resolution`（1024/2048/2304）、`output_mask`、`mask_only`、`refine_foreground`，输出 png/webp/gif。esrgan 的 `scale` 为 1 到 8（默认 2），`model` 可选 RealESRGAN_x4plus/x2plus/anime 等，按 0.00111 美元/计算秒计费。clarity-upscaler 的 `upscale_factor` 为 1 到 4（默认 2），`creativity` 为 0 到 1（去噪强度，默认 0.35），`resemblance` 为 0 到 1（ControlNet 强度，默认 0.6），按 0.03 美元/MP 计费。**"精确倍率加保真度"语义映射最自然**，但计费并非固定单价。birefnet/v2 页面显示"$0 per compute seconds"，疑为展示异常，**未核实** |
| **Photoroom** | 有（据记忆） | 有（据记忆，在 v2 edit 中） | **未核实** | **未核实** | `docs.photoroom.com`、`www.photoroom.com`、`sdk.photoroom.com`、`image-api.photoroom.com` 在本网络下均 TLS 握手失败（`SSL_ERROR_SYSCALL`），**本节全部未核实**。据训练记忆：抠图为 `POST https://sdk.photoroom.com/v1/segment`（multipart `image_file`、`x-api-key`、同步返回 PNG），v2 Image Editing API 为 `https://image-api.photoroom.com/v2/edit`，含 `removeBackground` 与 upscale 选项。唯一已核实的事实是 rembg README 将 Photoroom 列为赞助商并链接到 `photoroom.com/api/remove-background` |

来源（均于 2026-12-05 查证）：

- remove.bg / Leonardo：`curl -I https://www.remove.bg/api` 的 301 响应；<https://docs.leonardo.ai/docs/remove-bg>（`.md` 抓取不可用，改为 HTML 抓取）；<https://docs.leonardo.ai/docs/migrate-from-the-removebg-api-to-leonardoai.md>（updatedAt 2026-09-02）；<https://docs.leonardo.ai/docs/pro-upscaler-precise.md>；<https://docs.leonardo.ai/docs/pro-upscaler-creative.md>（注意：该页参数表把 model 误写为 `aurora-upscaler-precise`，示例请求中为 `aurora-upscaler-creative`）；<https://docs.leonardo.ai/docs/guide-to-concurrency-queue-and-rate-limit.md>；<https://docs.leonardo.ai/docs/how-to-upload-an-image-using-a-presigned-url.md>
- Clipdrop：<https://clipdrop.co/apis/docs/remove-background>、<https://clipdrop.co/apis/docs/image-upscaling>
- Replicate：<https://replicate.com/docs/reference/http.md>、<https://replicate.com/docs/topics/predictions/create-a-prediction.md>、`https://replicate.com/{nightmareai/real-esrgan,men1scus/birefnet,851-labs/background-remover}/llms.txt`
- fal：`https://fal.ai/models/{fal-ai/birefnet/v2,fal-ai/esrgan,fal-ai/clarity-upscaler}/llms.txt`、<https://docs.fal.ai/model-apis/model-endpoints/queue.md>、<https://fal.ai/docs/documentation/model-apis/inference/synchronous.md>

### 若只接入 1 家具名云厂商：推荐 **Stability AI**

理由：

1. 抠图与超分在**同一把 key、同一 Base URL、同一种请求格式（multipart）**下提供，适配器只需一个类。
2. **直接上传 multipart 文件**，不要求源图有公网 URL，也不需要预签名上传。这与自托管平台"源图在本地存储、通常没有公网地址"的现实最契合；Replicate 和 fal 依赖 URL 或 data URL，Leonardo 依赖 JSON Base64 或预签名 S3。
3. 抠图、Fast、Conservative 都是**同步二进制返回**，可直接复用 `video_erase.py` 中的流式限额写盘逻辑；只有 Creative 需要轮询，且协议简单（202 表示进行中，200 返回结果）。
4. **按次固定 credits**（5 / 2 / 40 / 60），与 D1"独立按次单价计入 `ai_usage_calls`"的计价模型天然匹配；Replicate 和 fal 按计算秒或 MP 计费，难以预先报价。
5. 文档权威完整：有 OpenAPI、限流、错误码，且官方站点可抓取。

代价：

- 无法精确表达 2 倍；
- Fast 与 Creative 的输入上限都是 1 MP；
- Conservative 与 Creative 必须带 prompt；
- 有公众人物等内容审核拦截（422/403）；
- Fast 的输出上限存在文档冲突。

若产品坚持"精确 2 倍或 4 倍加连续保真度"，**fal.ai**（clarity-upscaler 加 birefnet/v2）是语义上的次选，但需要解决图片 URL 的可达性与非固定计费问题。

---

## 3. 自托管开源方案的常见 HTTP 形态

### 3.1 rembg 自带 HTTP 服务（`rembg s`）

来源：<https://raw.githubusercontent.com/danielgatis/rembg/main/README.md> 与 `rembg/commands/s_command.py`（main 分支 HEAD `e5126449`），查证 2026-12-05。

- 启动方式：`rembg s --host 0.0.0.0 --port 7000 [--no-ui] [--threads N] [--max-sessions 8] [--allow-remote-models]`。服务基于 FastAPI，Swagger 文档挂在 `/api`（`docs_url="/api"`）。
- 端点：
  - `GET /api/remove?url=...&<params>`：服务端拉取远程 URL，自带 SSRF 校验与 IP 固定（pinning），最多跟随 5 次重定向。
  - `POST /api/remove`：multipart，文件字段名为 **`file`**（不是 `image`），其余参数走 Form（`bgc` 与 `extras` 走 Query）。
- 参数：
  - `model`：默认 `bria-rmbg`，可选 u2net、isnet-*、birefnet-general/portrait/dis/hrsod/massive/dynamic、ben3、sam 等；
  - `a`、`af`、`ab`、`ae`：alpha matting 开关及其阈值、腐蚀参数；
  - `om`：只返回蒙版；
  - `ppm`：蒙版后处理；
  - `dc`：边缘去污染（decontaminate）；
  - `vm`：ViTMatte 精修边缘，适合发丝；
  - `bgc`：背景色；
  - `extras`：JSON 字符串，只允许 `model_path, sam_model, sam_quant, sam_prompt, cc, cloth_category, vitmatte_model, putalpha, api_key, model, timeout, poll_timeout`。
- 响应：**同步二进制 `image/png`**。
- 上限：图片 50 MiB，加 1 MiB 表单开销，超出返回 413。
- **没有内置鉴权**（源码中没有 auth、bearer、token 相关逻辑；`api_key` 仅用于其云端后端 withoutbg/atlascloud）。对外暴露时需要反向代理加鉴权。
- SAM 点提示示例：`-x '{"sam_prompt":[{"type":"point","data":[724,740],"label":1}]}'`，使用**像素坐标**，`label` 为 1 表示前景点。这可作为将来 segment 能力的现成后端。
- 许可证提示：rembg 本身是 MIT，但**默认模型 `bria-rmbg`（RMBG-2.0）的 BRIA 许可证要求付费协议才能商用**（rembg README 原文，以及 HF API `briaai/RMBG-2.0` 的 `license: other / bria-rmbg-2.0`，且为 gated 模型）。商用部署应显式改用 `birefnet-*`（BiRefNet 为 MIT）。README 给出的人像建议是 `birefnet-portrait -dc`，发丝要求高时加 `-vm`。

### 3.2 BiRefNet / RMBG-2.0 常见部署方式

来源：<https://raw.githubusercontent.com/ZhengPeng7/BiRefNet/main/README.md>、<https://huggingface.co/api/models/briaai/RMBG-2.0>，查证 2026-12-05。

- BiRefNet 官方没有自带 HTTP 服务。README 推荐两条托管路径：fal 的 `fal-ai/birefnet/v2`，以及 HF 模型页的"Deploy"按钮（HF Inference Endpoints）。另外提供 HF Spaces Gradio demo、ONNX 导出与转换教程、`transformers` 一行加载。
- 权重系列：general、HR（2048）、HR-matting、matting、portrait、lite-2K、dynamic（256 到 2304）。README 还提到 BiRefNet-V2 已发布。
- 实际自托管中最省事的 HTTP 形态是 **rembg `s` 搭配 `-m birefnet-*`**（rembg 已内置 ONNX 版本）。其次是自写 FastAPI 或 Gradio 包装，**这类自写服务没有事实标准**。
- HF Inference Endpoints 的具体请求与响应格式本次**未核实**。

### 3.3 Real-ESRGAN 常见 HTTP 封装

来源：<https://raw.githubusercontent.com/xinntao/Real-ESRGAN/master/README.md>、AUTOMATIC1111 `modules/api/api.py` 与 `modules/api/models.py`（master 分支），查证 2026-12-05。

- Real-ESRGAN 官方**只有 CLI**（`inference_realesrgan.py`、`realesrgan-ncnn-vulkan` 可执行文件），**没有 HTTP 服务**。
- 官方模型提供 `RealESRGAN_x4plus` 与 `RealESRGAN_x2plus` 等。`--outscale` 支持任意倍率，实现方式是先用 x4 模型输出，再做 LANCZOS4 缩放，属于"廉价缩放"；ncnn 版本不支持 `outscale`。
- 常见封装及其参数形态：

| 封装 | 端点 / 请求形态 | 参数 | 返回 |
|---|---|---|---|
| Replicate cog（`nightmareai/real-esrgan`） | Replicate 预测 API | `image`、`scale`、`face_enhance` | URL |
| fal（`fal-ai/esrgan`） | JSON | `image_url`、`scale` 1 到 8、`model`、`tile`、`face` | 见第 2 节 |
| AUTOMATIC1111 WebUI | `POST /sdapi/v1/extra-single-image`，JSON | `image`（base64）、`resize_mode` 0/1、`upscaling_resize`（倍率，默认 2）、`upscaling_resize_w/h`、`upscaler_1`（名称取自 `GET /sdapi/v1/upscalers`）、`gfpgan_visibility`、`codeformer_visibility` | JSON `{image: base64}` |
| ComfyUI | 工作流 JSON 提交 `/prompt`，再查 `/history` 取 `/view` | 无固定参数 | 本次**未抓取，未核实** |

- **结论：超分没有事实标准 HTTP 协议**。OpenAI 官方 OpenAPI（<https://raw.githubusercontent.com/openai/openai-openapi/master/openapi.yaml>）的图片端点只有 `/images/edits`、`/images/generations`、`/images/variations`，**没有 upscale、remove-background 或 segment**。因此 `openai_compat` 网关下的这三个路径只能由平台自行约定。可借用的是 OpenAI 的响应外形 `ImagesResponse.data[].b64_json | url`。

---

## 4. 查证方式与未核实清单

- Context7 / WebFetch 在本会话中不可用，均改用 `curl` 直接抓取官方页面。请求中未携带任何仓库、用户信息或代码。
- **未核实**：
  - Photoroom 的全部内容（网络 TLS 失败）；
  - remove.bg 旧 API 的停服日期与新注册可用性；
  - Clipdrop credit 单价及能否自助开通；
  - Replicate 各模型的实际单价；
  - fal 的 `image_url` 是否接受 data URI，以及 birefnet/v2 的真实价格；
  - Stability Creative 的精确输出尺寸，Fast 输出上限（16 MP 还是 4 MP）；
  - Stability `CONTENT_FILTERED` 结果是否扣费；
  - HF Inference Endpoints 的请求格式；
  - ComfyUI API 形态。
- **文档冲突**：
  - Stability Fast 的输出上限：API 参考页写 16 MP，Pricing 页与 Release Notes 写 4 MP；
  - Conservative 页首摘要写"64×64 到 1 MP，输出 4K"，而 Validation Rules 写输入上限 9,437,184 px、输出为 4 MP。

---

## 推荐厂商组合与通用协议草案

### A. 推荐组合（供决策）

1. **具名云厂商（1 家）：Stability AI**，新建厂商 `stability`。
   - 抠图对应 `edit/remove-background`。
   - 超分子模型（model 名）建议做成可选项：`fast`（固定 4 倍，无保真度参数）、`conservative`（目标约 4 MP，creativity 0.2 到 0.5）、`creative`（异步，输入不超过 1 MP，creativity 0.1 到 0.5）。
   - 能力矩阵在受理阶段拒收不满足的组合（见 1.3 节）。
2. **自定义通用协议（2 个入口共用同一套线上协议）**：
   - `openai_compat`：用户自填 Base URL 的兼容网关；
   - 新增自托管厂商，例如 `self_hosted_image`（参照 `self_hosted_lipsync`，允许空密钥或 `none`，允许私网同源）。
   - 官方推荐的落地后端：抠图用 rembg `s` 加 `birefnet-portrait`（MIT），并在前面加一层薄代理把字段名 `file` 改成 `image`；超分用 Real-ESRGAN x2plus/x4plus 包装，或 SD 类"clarity"重绘封装（支持保真度）。
3. 次选具名厂商（暂不接入，留作扩展）：fal.ai，其精确倍率加保真度语义最好，但计费按秒或 MP，且需要 URL 输入。

### B. 通用协议草案（v1）

**Base URL 规范化**（与 `video_erase.py:118-129` 一致）：路径为空时补 `/v1`；以 `/v1` 结尾时直接拼资源路径；不允许带查询参数。

**鉴权**：`Authorization: Bearer <key>`。密钥为空或为 `none` 时不发送该头。

#### B.1 抠图

```
POST {base}/v1/images/remove-background
Content-Type: multipart/form-data
Accept: image/png | application/json

字段：
  image          file   必填  png/jpeg/webp
  model          string 可选  服务端模型名（如 birefnet-portrait）
  output_format  string 可选  png（默认）| webp       —— 必须保留 Alpha
  output         string 可选  rgba（默认）| mask       —— mask = 8 位灰度、与输入同尺寸
  options        string 可选  JSON 字符串，厂商扩展（如 {"refine_edges":true}）；平台只透传白名单键
```

语义要求：输出必须与输入**同宽高**；`rgba` 输出必须带 Alpha 通道。平台侧会校验尺寸与透明通道，不符合即判为失败。

#### B.2 超分

```
POST {base}/v1/images/upscale
Content-Type: multipart/form-data

字段：
  image          file    必填
  model          string  可选
  scale          int     必填  2 | 4                  —— 精确线性倍率
  fidelity       float   可选  0.0–1.0，默认 1.0        —— 1 = 最保守保真，0 = 最大创意重绘
  prompt         string  可选  生成式超分的引导词（服务端可忽略）
  seed           int     可选
  output_format  string  可选  png（默认）| jpeg | webp
  options        string  可选  JSON 扩展
```

语义要求：

- 输出尺寸必须等于 `round(w × scale) × round(h × scale)`，平台允许 ±1 px 误差，超出即判为失败，不做静默修正。
- 服务端不支持某个倍率或保真度时返回 `422 {error:{code:"unsupported_option"}}`，不得静默忽略。
- 非生成式后端（Real-ESRGAN）应在能力声明中写明 `fidelity: false`，平台据此隐藏或拒收保真度参数。

建议的后端映射（仅供部署方参考）：

- Real-ESRGAN：`scale=2` 用 x2plus，`scale=4` 用 x4plus；
- SD/clarity 类：去噪强度 = `(1 − fidelity) × 上限`，ControlNet 相似度 ≈ `fidelity`；
- 对照 Stability：creativity = `0.5 − k × fidelity`。

#### B.3 预留分割（本期不实现）

```
POST {base}/v1/images/segment
Content-Type: multipart/form-data

字段：
  image    file    必填
  prompts  string  必填  JSON 数组，坐标统一归一化到 [0,1]（与 LipSyncFaceBox 同约定）：
           [{"type":"point","x":0.42,"y":0.31,"label":1},
            {"type":"point","x":0.10,"y":0.90,"label":0},
            {"type":"box","x":0.2,"y":0.1,"w":0.5,"h":0.7}]
  output   string  可选  mask（默认，8 位灰度 PNG，与输入同尺寸）| rgba
  multimask bool   可选  默认 false；true 时 JSON 响应可返回多候选 + scores
  model    string  可选
```

rembg 的 `sam_prompt` 使用像素坐标格式 `{"type":"point","data":[x,y],"label":1}`，由适配器或薄代理负责换算。

#### B.4 三种同步响应（三个能力通用，由 `Accept` 与 `Content-Type` 判定）

1. **二进制**：`200`，`Content-Type: image/png | image/webp | image/jpeg | application/octet-stream`，响应体即图片。平台按 `content-length` 预检并流式计数限额写盘，写完后用嗅探结果验证真实格式。
2. **JSON Base64**（兼容 OpenAI 外形）：
   ```json
   {"data":[{"b64_json":"<base64 或 data:image/png;base64,...>","mime_type":"image/png","width":2560,"height":1440}]}
   ```
   兼容别名：顶层 `image_base64`、`image`，或 `result`/`output` 嵌套（沿用 `video_erase.py:_result_payload` 的展开规则）。
3. **JSON URL**：
   ```json
   {"data":[{"url":"https://cdn.example/x.png","mime_type":"image/png"}]}
   ```
   该 URL 必须通过 SSRF 守卫；**不跟随重定向**，**不附带服务鉴权头**；仅同源地址在 `allow_private` 下放行。

#### B.5 可选异步模式

- 提交返回 `202`（或 `200`），响应体为 `{"id":"...","status":"queued|running","status_url":"(可选)"}`。
- 轮询 `GET {base}/v1/images/tasks/{id}`，或使用 `status_url`。状态集合沿用 `video_erase.py:30-32`。终态为：
  - `succeeded`：附带 B.4 第 2 或第 3 种结果；
  - `failed`：附带 `{"error":{"code","message"}}`。
- 可选结果端点 `GET {base}/v1/images/tasks/{id}/content` 直接返回二进制。
- 可选取消 `DELETE {base}/v1/images/tasks/{id}`。
- 轮询间隔由服务端可选的 `retry_after`（秒）或 `Retry-After` 头给出，平台设下限（例如 1 秒；Stability 适配器需不少于 10 秒）。

#### B.6 错误约定

- 响应体：`{"error":{"code":"...","message":"..."}}`。
- 状态码映射与 `video_erase.py:_check_status` 对齐：

| 状态码 | 含义 |
|---|---|
| 400 / 422 | 参数错误或不支持的选项 |
| 401 / 403 | 认证失败或无权限 |
| 402 | 额度不足 |
| 413 | 请求过大 |
| 429 / 5xx | 暂时不可用 |
| 3xx | 直接拒绝 |

#### B.7 能力声明（可选，供连通测试与 UI 收敛选项）

```
GET {base}/v1/images/capabilities
→ {"remove_background":{"output":["rgba","mask"],"max_input_pixels":16777216},
   "upscale":{"scales":[2,4],"fidelity":true,"max_input_pixels":4194304,"max_output_pixels":16777216},
   "segment":{"prompts":["point","box"]}}
```

缺省时由平台按厂商和模型的静态能力矩阵兜底；自定义协议默认按"抠图可用、超分支持 2 和 4 倍、保真度可用、segment 未声明"处理。上述默认值属于设计假设，需要产品确认。

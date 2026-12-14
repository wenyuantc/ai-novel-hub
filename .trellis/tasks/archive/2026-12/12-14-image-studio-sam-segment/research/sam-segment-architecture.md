# Research：画布图像工坊 SAM 智能选区（点击 / 框选）架构与代码现状

- **任务来源**：`TODOS.md` 第 45 项（P3，依赖第 42 项图像工坊专业模型升级）
- **调研范围**：仓库内 `image_tool` 协议与适配器、三层协作安全与计量包装、画布能力探测与模型偏好表、前端 `CanvasImageStudioModal.tsx` 蒙版画布机制
- **日期**：2026-12-14

---

## 1. 通用图像后处理协议 v1 既有草案与适配器基础

### 1.1 协议预留草案
第 42 项调研文档 `.trellis/tasks/archive/2026-12/12-05-image-studio-pro-models/research/vendor-protocols.md:275-341` 已对 `segment` 端点和能力声明预留约定：

- **分割端点**：`POST {base}/v1/images/segment`（`Content-Type: multipart/form-data`）
  - `image`（file，必填）：源图文件（PNG / JPEG / WebP）
  - `prompts`（string，必填）：JSON 数组字符串，坐标统一归一化到 `[0, 1]`：
    - 正/负点击点：`{"type": "point", "x": 0.42, "y": 0.31, "label": 1}`（`label`: `1` = 正样本前景，`0` = 负样本背景）
    - 框选矩形：`{"type": "box", "x": 0.2, "y": 0.1, "w": 0.5, "h": 0.7}`（左上角与宽高均归一化至 `[0, 1]`）
  - `output`（string，可选）：默认 `"mask"`，返回与输入同尺寸的 8 位单通道灰度蒙版 PNG
  - `model`（string，可选）：服务端模型名
- **能力声明**：`GET {base}/v1/images/capabilities`
  - 返回 JSON 中可选包含 `"segment": {"prompts": ["point", "box"]}`。
  - 与抠图/超分（未提供能力声明时按 K3 默认开启）不同，`TODOS.md:517` 明确规定「能力声明（`/v1/images/capabilities`）增加 `segment`，未声明时界面不显示智能选区入口」，即 `segment` 必须经服务显式声明才在前端开放。

### 1.2 现有代码基座
- `backend/app/ai/providers/base.py:70-127, 237-250`：
  - `ImageToolOperation = Literal["remove_bg", "upscale"]`
  - `LLMProvider.remove_background` 与 `LLMProvider.upscale_image` 提供默认不支持实现（抛 `AIProviderError`）。
- `backend/app/ai/providers/image_tool/generic.py:86-274`：
  - `GenericImageToolClient` 由 `openai_compat`（`backend/app/ai/providers/openai_compat.py:259-268`）与 `self_hosted_image`（`backend/app/ai/providers/image_tool/self_hosted.py:28-52`）共用。
  - 已完整实现 SSRF `guard_target`、禁止跟随重定向（`follow_redirects=False`）、流式大小限额、同步二进制 / JSON Base64 / JSON URL / `202` 异步轮询（`GET {base}/v1/images/tasks/{id}` 及 `/content`）、非 2xx 按 `image_count=0` 计量、取得结果按 `image_count=1` 计量，以及零成本 `probe_capabilities()`（`404/405/501` 返回 `None`）。
- `backend/app/ai/providers/image_tool/stability.py`：
  - Stability AI v2beta 无点击/框选 SAM 分割端点，静态不支持 `segment`（`operations` 不含 `segment`）。
- `backend/app/services/ai_config_service.py:564-621`：
  - `_test_image_tool_config` 与 `_describe_image_tool_capabilities` 在模型连通测试中调用 `probe_capabilities()`，当前仅解析 `remove_background` 与 `upscale`，需同步补充 `segment` 能力摘要。

---

## 2. 三层安全/计量包装与同步 HTTP 调用模式

### 2.1 三层包装要求（`.trellis/spec/backend/ai-media-models.md:118-125`）
在 `LLMProvider` 新增 `segment_image` 默认不支持方法后，必须同步在三层包装中补齐同名方法，否则调用将落回基类默认报错：
1. `backend/app/services/collaboration_ai_guard.py:279-301`：`_BoundModelProvider`（`_check(model, "image_tool")` 与数据库异常映射）；
2. `backend/app/services/ai_dispatch.py:789-797`：`_GuardedProvider`（`self._call(..., model=model)`，取得可见性校验与发送租约）；
3. `backend/app/services/ai_usage_recording.py:185-190, 355-363`：`_MeteredProvider`（`record_operation` 对 `("image", "image_tool")` 在外呼前自动执行 `check_image_budget`，`observed_call` 对未自报用量的替身按 `GeneratedImage` 兜底 `image_count=1`）。

### 2.2 交互式同步 HTTP 调用范式
交互式智能选区发生在图像工坊编辑态（返回单通道蒙版叠加到画笔蒙版，不创建 `DramaCanvasResult` 节点结果行，也不入队 `drama.canvas` 后台任务）。可直接复用仓库已验证的同步 HTTP 受控外呼模式（参考 `backend/app/services/generated_media.py:39-49` 与 `backend/tests/test_image_tool_config_and_pricing.py:164-176`）：
- 短事务内完成作品权限校验、`project_ai_config.resolve_project_model(..., "image_tool", ...)` 与 `ai_dispatch.read_visibility_stamp`；
- 构造 `collaboration_ai_guard.for_http(...)` 并 `await db.rollback()` 释放事务和行锁；
- 通过 `guard.prepare_provider(..., usage_kind="drama.canvas_segment")` 获取三层包装后的 `BoundProvider` 并调用 `segment_image`。

---

## 3. 账本区分与计价契约

- 既有专有抠图与超分运行在 `drama.canvas` 后台任务中，`backend/tests/test_drama_canvas_image_tool.py:194` 已断言其 `AiUsageCall.kind == "drama.canvas"`（前端展示为「画布节点生成」）。
- 同步分割调用传入独立 `usage_kind="drama.canvas_segment"` 写入 `AiUsageCall`（`model_type="image_tool"`、`image_count=1`、`task_id=None`），复用 `ai_model_prices.image_price_nano`（「每次处理」单价），自动纳入个人与作品图片预算预检、协作者 `allow_owner_ai` 作者付费归属，以及账本摘要 `image_tool_count` 统计。
- 在 `frontend/src/components/aiUsage/usagePresentation.ts:59-68` 的 `USAGE_KIND_LABELS` 中补充 `'drama.canvas_segment': '画布智能选区分割'`，无需改动数据库 CHECK 约束即可在账本明细中与抠图、超分清晰区分。

---

## 4. 画布能力探测与模型偏好表评估（`TODOS.md:518`）

- 画布已建立按画布查询脱敏模型能力的接口范式：`GET /canvases/{cid}/video-enhance/capabilities`（`backend/app/plugins/drama/api/canvas.py:447-457`、`backend/app/plugins/drama/services/canvas_video_enhance.py:64-150`），支持本人配置与协作者 `allow_owner_ai` 作者默认回退且不暴露配置名、密钥或 Base URL。
- `DramaCanvasModelPreference`（`backend/app/plugins/drama/canvas_models.py:277-305`）历经 `0093`、`0096`、`0097`、`0099` 四次迁移已有 11 个外键列；每次加列均需 SQLite 重建表、降级数据守卫（参见 `backend/alembic/versions/0097_image_tool_model_type.py`）、`sqlite_restore.py` 结构双向校验及约 25 处 `APP_SCHEMA` 测试断言同步更新。
- 鉴于 `stability` 静态不支持 `segment`，仅通用协议（`self_hosted_image` / `openai_compat`）可能声明 `segment`：
  - 若采用零迁移方案，不给偏好表加列，工坊按需探测候选通用 `image_tool` 配置的 `/v1/images/capabilities` 并允许在支持 `segment` 的配置中切换（优先抠图子槽位若支持 > 默认配置若支持 > 首个支持配置）；
  - 若用户需要跨刷新持久化画布级分割模型偏好，则需评估新增迁移或可扩展槽位存储。该选择待在 PRD 规划中与用户确认（`Q2`）。

---

## 5. 前端图像工坊 `CanvasImageStudioModal.tsx` 蒙版栈改造点

- `frontend/src/plugins/drama/canvas/CanvasImageStudioModal.tsx:89-93, 153-163, 230-331, 602-717`：
  - 当前 `strokes: Stroke[]` 仅保存矢量画笔/橡皮轨迹，`redrawMask` 每次清空 `maskCanvasRef` 后仅重绘 `strokes`，且 `exportMaskDataUrl()` 在 `strokes.length === 0` 时直接返回 `null`（`:319`）。
  - 为满足「返回的蒙版叠加到现有画笔蒙版上，可继续用画笔或橡皮修补；分割失败或服务未实现时提示并保留手工蒙版；之后照常走羽化与内侧合成，模型仍收到硬边蒙版」，需将蒙版编辑历史升级为有序动作栈（如 `MaskEditItem = StrokeItem | SegmentMaskItem`），使智能选区光栅蒙版与画笔/橡皮擦按时间顺序合成：
    - 支持多轮智能选区叠加与后续画笔补涂/橡皮擦除；
    - 统一兼容「撤销」「反选区域」「清空」；
    - 纯智能选区（无手绘笔触）也可正常导出硬边 OpenAI 编辑蒙版 PNG（选区 `alpha=0`，保留区 `alpha=255`）；
    - 无缝衔接现有 `feather_px` CSS 模糊预览及服务端 `composite_feathered_inpaint`（`backend/app/plugins/drama/services/canvas_image_edit.py:460-486`）涂抹区内侧羽化合成。
  - `sourceResultId`（`:158-162`）与 `mediaObjectId` 在打开工坊时已冻结，智能选区请求可直接绑定该源图版本，避免切换/重跑产生错配。

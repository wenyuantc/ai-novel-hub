# Implementation Plan：画布图像工坊 SAM 智能选区（点击 / 框选）

> 依据：`prd.md` 与 `design.md`。零数据库迁移（保持 Alembic `0099`、单书备份 `v28`）。进入 Phase 2 后按阶段有序实施并逐段验证。

---

## 实施清单（按依赖顺序）

### Phase A：后端通用协议 v1 `segment`、单通道蒙版规整与三层包装
- [x] **A1. 提供方基类与选项**（`backend/app/ai/providers/base.py`、`backend/app/ai/providers/__init__.py`）
  - 扩展 `ImageToolOperation` 增加 `"segment"`；新增 `MAX_SEGMENT_PROMPTS = 32`、`SegmentPointPrompt`、`SegmentBoxPrompt`、`SegmentPrompt`、`SegmentOptions`（含严格有限数、禁 `bool`、`[0, 1]` 范围、非零面积校验）。
  - 在 `LLMProvider` 新增默认不支持的 `segment_image(image, model, *, options)` 并导出新类型。
- [x] **A2. 能力解析与蒙版规整**（`backend/app/ai/providers/image_tool/base.py`、`capabilities.py`、`__init__.py`）
  - `GENERIC_CAPABILITIES.operations` 补入 `"segment"`（Stability 保持不含 `"segment"`）；`plan_image_tool` 新增 `operation == "segment"` 分支与 `_OPERATION_LABELS["segment"] = "智能选区分割"`。
  - 新增 `SegmentDeclaredCapability` 与 `parse_segment_capability(declared)`（仅显式声明为有效，`404`/缺失/畸形均返回 `available=False`）。
  - 新增 `finalize_segment_mask(raw, plan)` 与可复用的 `verify_segment_mask_output(image, target_size)`（魔数嗅探、80MP 限额、精确同尺寸校验、单通道灰度校验拒收彩色图、二值硬边化 `0/255`、空选区报错、单通道 `L` PNG 编码 ≤10MB）。
  - 完善 `ImageToolHttp.status_error` 对 `segment` 的 `404/405/501` 与 `400/422` 错误文案映射。
- [x] **A3. 通用协议客户端与厂商接入**（`backend/app/ai/providers/image_tool/generic.py`、`self_hosted.py`、`openai_compat.py`）
  - 在 `GenericImageToolClient` 实现 `segment_image`：编码归一化 `prompts` JSON，向 `POST {base}/images/segment` 发送 `multipart/form-data`（`image`, `prompts`, `output="mask"`, 可选 `model`），复用 `_submit` / `_resolve` / `_materialize`（同步二进制 / JSON Base64 / JSON URL / `202` 异步轮询与 `/content`）及既有 `0/1` 次计量逻辑。
  - 在 `SelfHostedImageToolProvider` 与 `OpenAICompatProvider` 委托 `generic_client(...).segment_image(...)`；验证 `StabilityImageToolProvider` 继承默认不支持错误。
- [x] **A4. 三层安全/计量包装与连通测试摘要**
  - `backend/app/services/collaboration_ai_guard.py`（`_BoundModelProvider.segment_image`）
  - `backend/app/services/ai_dispatch.py`（`_GuardedProvider.segment_image`）
  - `backend/app/services/ai_usage_recording.py`（`_MeteredProvider.segment_image`）
  - `backend/app/services/ai_config_service.py`（`_describe_image_tool_capabilities` 补充解析并展示 `segment` 声明能力）
  - `backend/tests/helpers.py`（`FakeLLM` 增加 `segment_image` 委托 `_image_tool("segment", ...)`，仅放行 `openai_compat` / `self_hosted_image`，`stability` 与其他提供方走 `super().segment_image` 默认拒收）。

### Phase B：画布能力探测接口与同步分割接口
- [x] **B1. 公共源图加载抽离**（`backend/app/plugins/drama/services/canvas_image_edit.py`）
  - 抽离 `load_canvas_image_source(db, series, src, result_id)` 供 `start_image_edit` 与 `canvas_image_segment` 共享，保持现有校验行为逐字节一致。
- [x] **B2. Schema 与新服务**（`backend/app/plugins/drama/canvas_schemas.py`、`backend/app/plugins/drama/services/canvas_image_segment.py`、`backend/app/plugins/drama/api/canvas.py`）
  - 新增 `CanvasImageSegmentModelOut`、`CanvasImageSegmentCapabilitiesOut`、`CanvasSegmentPointPrompt`、`CanvasSegmentBoxPrompt`、`CanvasImageSegmentRequest`、`CanvasImageSegmentOut`。
  - 实现 `get_segment_capabilities`（D2 零迁移候选排序：抠图子槽位 > 默认 > 其余通用配置；无本人配置且 `allow_owner_ai` 时探测作者默认并脱敏；`db.rollback()` 后并发短超时探测 `/v1/images/capabilities`）。
  - 实现 `segment_node_image`（`EditorUser` + 写权限 + `ai.use` + 源图读取 + `resolve_project_model("image_tool")` + `expected_config_instance_key` 409 + 静态能力校验 + `db.rollback()` + `for_http` / `prepare_provider(..., usage_kind="drama.canvas_segment")` + 单通道蒙版复核 + 返回前复验授权/模型/可见性戳）。
  - 在 `api/canvas.py` 挂载 `GET /canvases/{cid}/image-segment/capabilities`（`Cache-Control: private, no-store`）与 `POST /canvases/{cid}/nodes/{nid}/segment-image`。

### Phase C：前端纯函数、主题色、API 客户端、账本文案与图像工坊 UI
- [x] **C1. 账本类型文案与画布 API / 类型**
  - `frontend/src/components/aiUsage/usagePresentation.ts`：`USAGE_KIND_LABELS` 新增 `'drama.canvas_segment': '画布智能选区分割'`。
  - `frontend/src/plugins/drama/canvas/types.ts` 与 `api.ts`：新增 `CanvasImageSegmentCapabilities`、`CanvasImageSegmentRequest`、`CanvasImageSegmentOut` 及 `canvasApi.imageSegmentCapabilities` / `canvasApi.segmentImage`（使用 `dramaWrite` 携带编辑器身份守卫头与 `signal`）。
- [x] **C2. 主题配色与纯函数模块**
  - `frontend/src/theme/palette.ts`：在浅色与暗色主题新增 `canvasSegment: CanvasSegmentPalette`。
  - 新建 `frontend/src/plugins/drama/canvas/imageSegment.ts`：坐标归一化、框选防微抖、提示栈增删/撤销/摘要、二值掩码提取、`hasMaskCoverage` 与能力辅助函数。
- [x] **C3. 图像工坊蒙版栈与智能选区交互**（`frontend/src/plugins/drama/canvas/CanvasImageStudioModal.tsx`、`CanvasPage.tsx`、`canvas.css`）
  - 将 `CanvasImageStudioModal.tsx` 蒙版历史升级为 `MaskAction[]` + 离屏二值覆盖画布合成（消除重叠透明度伪影，确保 `exportMaskDataUrl()` 输出 100% 硬边 `alpha ∈ {0, 255}` PNG，兼容纯智能选区、画笔/橡皮混编、撤销、反选、清空与羽化预览）。
  - 按需探测 `imageSegmentCapabilities`，未声明时隐藏入口；声明时展示点击选区（正/负点，支持右键 / Alt+左键快捷负样本）、框选选区、组合提示操作条、多模型下拉（`models.length > 1`）或「作者授权」标识、加载态与失败保留手工蒙版错误提示、SVG 提示标注叠加层。
  - `CanvasPage.tsx` 向 `CanvasImageStudioModal` 透传 `canvasId={cid}`。

### Phase D：自动化测试、全量门禁与规范/文档同步
- [x] **D1. 后端测试**
  - 扩展 `backend/tests/test_image_tool_providers.py`：覆盖 `segment` 请求体格式（点/框归一化 JSON）、同步三种响应与 `202` 异步轮询、单通道灰度/二值/彩色拒收/尺寸不符/空选区、404/422/SSRF/重定向与 0/1 次计量、`parse_segment_capability` 边界用例、`Stability` 拒收。
  - 扩展 `backend/tests/test_image_tool_config_and_pricing.py`：连通测试 `segment` 能力摘要、三层包装拦截错类型与预算、独立 `drama.canvas_segment` 账本计量。
  - 新增 `backend/tests/test_drama_canvas_image_segment.py`：覆盖能力探测优先级（抠图子槽位 > 默认 > 首个支持、跳过 Stability、未声明隐藏、探测超时降级、查看者不可用、协作者作者回退零泄露）、同步分割端到端（普通节点 / 引用节点 / 指定 `result_id` / 409 实例键变更 / 403 查看者 / 404 非成员 / 预算超限零出站 / 协作者作者付费 / 中途撤权阻断 / 账本 `kind="drama.canvas_segment"` 与抠图 `drama.canvas` 区分 / 叠加后 8px 羽化 `inpaint` 涂抹区外逐像素一致）。
- [x] **D2. 前端测试**
  - 新建 `frontend/src/plugins/drama/canvas/imageSegment.test.ts`：覆盖坐标归一化、拖拽选框、提示增删撤销、掩码提取、能力筛选与边界输入。
  - 扩展 `frontend/src/components/aiUsage/UsageLedgerViews.test.ts`（或 `usagePresentation.test.ts`）：验证 `drama.canvas_segment` 文案。
  - 运行 `noHardcodedColors.test.ts` 与前端全量 Vitest、lint、build（验证懒加载分包未被破坏）。
- [x] **D3. 文档与规范同步**
  - 更新 `.trellis/spec/backend/ai-media-models.md`、`.trellis/spec/backend/drama.md`、`.trellis/spec/backend/ai-usage.md`。
  - 同步根目录 `README.md` 与 `TODOS.md` 第 45 项（记录如实验证边界）。

---

## 验证命令（Windows PowerShell）

### 后端迭代验证
```powershell
uv run --directory backend ruff check .
uv run --directory backend pytest tests/test_image_tool_providers.py tests/test_image_tool_config_and_pricing.py tests/test_drama_canvas_image_segment.py tests/test_drama_canvas_image_tool.py tests/test_drama_canvas_m3.py tests/test_drama_canvas_models.py -q
```

### 前端全量门禁
```powershell
npm --prefix frontend run lint
npm --prefix frontend run build
npm --prefix frontend test -- --run
```

### 后端收口门禁
```powershell
uv run --directory backend ruff check .
uv run --directory backend pytest -n 4 --dist loadfile --durations=20
```

---

## 风险点与回滚点

| 风险文件 / 环节 | 潜在问题 | 防范 / 检查点 |
| --- | --- | --- |
| `collaboration_ai_guard.py` / `ai_dispatch.py` / `ai_usage_recording.py` | 任一层漏写 `segment_image` 导致调用回退基类报错或绕过围栏 | 三层同步补齐，并用真实绑定 + 撤权 + 预算用例核验 |
| `canvas_image_segment.py` 事务边界 | 外呼 HTTP 前未 `db.rollback()` 导致 SQLite 锁表或连接占用 | 探测与分割接口都在外呼前显式 `await db.rollback()`，外呼后重验授权 |
| `CanvasImageStudioModal.tsx` 蒙版双阶段合成 | `inverted` 与画笔/橡皮/SAM 混用时极性反转或非硬边 alpha 污染羽化 | 纯函数单测覆盖组合操作 + `exportMaskDataUrl` 仅产出 `alpha ∈ {0, 255}` |
| `frontend/src/theme/palette.ts` | 遗漏浅/暗任一主题字段或组件中写入硬编码色值 | 必跑 `noHardcodedColors.test.ts` 与 `tsc -b` |
| `CanvasPage.tsx` 静态依赖 | 误把重依赖带入主包 | `npm --prefix frontend run build` 检查产物 chunk |

回滚点：无数据库迁移，随时可通过 `git checkout` / `git revert` 无损回退。

---

## 启动前检查（`task.py start` 前）

- [x] `prd.md` 已通过 PRD 收敛检查（无未决 Open Questions、无重复事实、保留所有锚点与决策）。
- [x] `design.md` 与 `implement.md` 已落盘且与 `prd.md` 严格一致。
- [x] `implement.jsonl` 与 `check.jsonl` 已填写有效规范与调研清单。
- [x] 已获用户批准并经 `task.py start` 推进至 Phase 2/3 实施与验证收口。

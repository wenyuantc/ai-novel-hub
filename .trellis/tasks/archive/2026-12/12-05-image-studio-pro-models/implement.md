# Implement：图像工坊专业模型升级

> 执行前读：`implement.jsonl` 所列规范与 research，`prd.md`，`design.md`。
> 回归策略：中途切片只跑受影响测试 + 哨兵测试，全量门禁留到阶段 D 收口（项目记忆「精简回归策略」）。
> 每个阶段结束设审查关口（`trellis-check`），通过后再进入下一阶段。

## 阶段 A：后端模型类型、计价与适配器

1. [x] `schemas/ai_config.py`：`ModelType` 加 `image_tool`；`ProviderName` 加 `self_hosted_image`、`stability`；新增 `IMAGE_TOOL_ONLY_PROVIDERS`、`IMAGE_TOOL_PROVIDERS`；`check_model_provider` 两组判定；`check_video_endpoint` 增 image_tool Base URL 必填（openai_compat、self_hosted_image）；`MANUAL_MODEL_PROVIDERS`、`EMPTY_KEY_ALLOWED_PROVIDERS` 补充。
2. [x] `ai_config_service.py`：`MODEL_TYPE_LABELS["image_tool"]="图像后处理"`；`_test_image_tool_config`（零成本：解密、端点校验、构造、能力声明；通用协议可选读 `/v1/images/capabilities`）。
3. [x] `project_ai_config.py` 五处允许集合（`:39/227/577/694/860`）；`collaboration_ai_guard.py:291` 白名单，`_BoundModelProvider` 加 `remove_background` / `upscale_image`（`_check(model,"image_tool")`）；`ai_dispatch.py` guard 包装加同名方法；`ai_usage_recording._MeteredProvider` 加同名方法，`record_operation` 图片预算预检覆盖 image_tool。
4. [x] `ai/providers/base.py`：`RemoveBgOptions`、`UpscaleOptions`、`ImageToolCapabilities` 数据类与两个默认不支持方法。
5. [x] 新包 `ai/providers/image_tool/`：`base.py`（Base URL 规范化、multipart 发送、三种响应解析、异步轮询、流式限额下载、格式嗅探、错误映射、私网日志脱敏——优先复用/抽取 `video_erase.py` 中可共享的工具，避免复制粘贴）、`generic.py`（通用协议 v1，供 `openai_compat` 与 `self_hosted_image`）、`stability.py`（§2.5 能力矩阵、降采样、规整、creativity 映射、CONTENT_FILTERED / public_figure 映射、creative 轮询 ≥10s）；`OpenAICompatProvider` 的两个新方法委托到 generic 实现；`ai/providers/__init__.py` 注册 `self_hosted_image`、`stability`。
6. [x] 计价：`ai_usage_storage._price_measurement`(`:300`)、`_validate_rates`(`:389`)、`ai_usage_query`(`:154`) 扩为 `("image","image_tool")`；`UsageSummary` 增 `image_tool_count`，`image_count` 只统计 image。
7. [x] 迁移 `0097_image_tool_model_type.py`：rate_shape（`OR` 写法）、`ck_ai_usage_calls_model_type`、偏好表两列 + FK + 索引；降级证据守卫（design §8）；ORM `models/ai_usage.py`、`plugins/drama/canvas_models.py` 同步；`sqlite_restore.py` 增 `revision>=97` 正反校验；`exporter.APP_SCHEMA="0097"` 并批量更新约 25 个测试文件的 `"0096"` 断言（`grep -rln '"0096"' backend/tests`）。
8. [x] 测试（新增）：
   - `tests/test_image_tool_providers.py`：通用协议三种响应、异步轮询、404/405/422 映射、尺寸不符失败、无 Alpha 失败、重定向拒绝、私网/SSRF、超限下载、空 Key 不发头；Stability 各模型请求形态（mock HTTP）、降采样、规整、拒收组合、CONTENT_FILTERED。
   - `tests/test_image_tool_config_and_pricing.py`：类型×厂商白名单、Base URL 必填、连通测试零成本、单价设置与 `_price_measurement`、预算预检、账本 `image_tool_count`。
   - `tests/test_image_tool_migration.py`：0097 升/降级、守卫正反用例、`sqlite_restore` 校验、`_check_allows_literal` 不误伤 lip_sync。
   - FakeLLM（`tests/conftest.py`）补 `remove_background` / `upscale_image` 替身。

验证：
```bash
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile tests/test_image_tool_providers.py tests/test_image_tool_config_and_pricing.py tests/test_image_tool_migration.py tests/test_ai_config_model_type.py tests/test_ai_usage_storage.py tests/test_ai_usage_recording.py tests/test_ai_usage_migration.py tests/test_backup_sqlite_restore.py tests/test_collaboration_ai_config.py tests/test_drama_canvas_lip_sync.py
```
审查关口 A：`trellis-check`（重点：约束写法、包装链三层齐全、零成本连通测试、SSRF）。回滚点：本阶段为独立提交，可整体回退并 `alembic downgrade 0096`。

## 阶段 B：后端画布精修分叉、超分倍率与羽化

1. [x] `canvas_schemas.py`：`CanvasImageEditRequest` 增 `engine/scale/fidelity/feather_px` 与模式校验器；`CanvasModelKind`/`CanvasModels` 增 `image_remove_bg`、`image_upscale`。
2. [x] `services/canvas_models.py`：`SLOT_MODEL_TYPE` 映射；`resolve_canvas_model_id` 按 `edit_mode` 取 image_tool 子槽位，不回退图片主槽位。
3. [x] `services/canvas_image_edit.py`：`start_image_edit` 按 engine 分叉（模型解析、不读写节点 `settings.ai_config_id`、`preflight(...,"image_tool")`、`validate_image_tool_capability`）；`build_edit_prompt` 按 scale/fidelity 调整；`postprocess_upscale_2x` 泛化为 `postprocess_upscale(source, ai, scale)`（4096 上限、PNG→WebP 降级）；新增 `composite_feathered_inpaint`。
4. [x] `canvas_handler.py`：`admission_model_type_for`、`validate_and_claim`（类型等式、能力复核、预算、snapshot 新键）、`build_job`、`run._gen_one` 五处分叉（design §5.3）；确认 `canvas_character_sheet.py` 恒走 model。
5. [x] 测试：
   - 新增 `tests/test_drama_canvas_image_tool.py`：422 校验矩阵；tool 路径端到端（remove_bg 带 Alpha / 无 Alpha 失败；upscale 2x/4x、`effective_scale`、WebP 降级、超 10MB 失败）；未选模型报错；不写回节点 settings；重试 `admission_model_type_for` 返回 image_tool；协作者使用作者授权模型的计费归属；预算不足拒绝；查看者无权发起；源图忙碌保护照旧。
   - 羽化：`feather_px=0` 与现状逐像素一致；`>0` 时涂抹区外像素不变、边界过渡平滑；宽高比偏差 >4% 跳过并 `feather_applied=false`。
   - 回归：`test_drama_canvas_m3.py`（postprocess 签名更新，默认 engine=model 行为不变）、`test_drama_canvas_photo_studio.py`、`test_drama_canvas_models.py`（`EMPTY` 槽位与 0093 FK 排除名单）。

验证：
```bash
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile tests/test_drama_canvas_image_tool.py tests/test_drama_canvas_m3.py tests/test_drama_canvas_photo_studio.py tests/test_drama_canvas_models.py tests/test_drama_canvas_notes_and_comments.py tests/test_drama_canvas_transfer.py
```
审查关口 B：`trellis-check`（重点：默认行为零回归、节点 settings 不被污染、重试类型一致）。

## 阶段 C：前端

1. [x] 类型与配置：`api/types.ts`（`ModelType`、`ProviderName`）、`api/aiConfigs.ts`（标签、`PROVIDER_MODEL_TYPES`、`IMAGE_TOOL_HELP`）、`pages/AIConfigPage.tsx`（HINTS、颜色、手动厂商、Base URL 提示与必填）、`utils/aiConfigs.ts`（空 Key）。
2. [x] 计价与账本：`UsagePriceModal.tsx`（`image_tool: per_image 每次处理`）、`UsageLedgerViews.tsx`（行级「处理 N 次」、汇总分开）、`api/aiUsage.ts` 类型。
3. [x] 画布槽位：`canvasModels.ts`（子槽位常量、`slotModelType`、image_tool 子槽位解析）、`CanvasModelBar.tsx`（图片槽位旁「抠图/超分」Popover，configs 按 image_tool 过滤）。
4. [x] 画布类型：`plugins/drama/canvas/types.ts` 请求字段；前端能力矩阵（通用协议默认 / Stability 各模型）用于 UI 选项收敛。
5. [x] 任务取数：`useCanvasTasks.followTask` 返回 `{status,result}`、`trackSubmittedTask` 返回 Promise；`CanvasPage.handleSubmitImageEdit` 返回 `{out, completion}`（导演机位台与重打光调用方不受影响）；核实前端 `Task` 是否含 `result`，缺则补。
6. [x] 新组件 `ImageCompareSlider.tsx`（分割线拖拽/键盘、适应/100%/200% 缩放与同步平移、棋盘格透明背景取 palette）与 `CanvasImageCompareModal.tsx`。
7. [x] `CanvasImageStudioModal.tsx`：状态机（editing/running/compare/failed）、「后台运行并关闭」、引擎切换与 image_tool 模型选择（复用 `CanvasImageModelPicker`）、倍率/保真度/目标尺寸提示、羽化滑杆与模糊预览。
8. [x] `NodeDetails.tsx`：精修模式/专有引擎/未羽化标签；「对比源图」按钮（查看者可用，源图 404 提示）。
9. [x] 测试：更新 `kb.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`UsageLedgerViews.test.ts`；新增纯函数测试（对比缩放/裁切计算、目标尺寸与上限计算、能力矩阵、工坊状态机 reducer）；`noHardcodedColors` 零豁免。

验证：
```bash
cd frontend && npm run lint && npm run build && npm test
```
构建后确认新组件不进入入口主包（工坊与对比弹窗随画布懒加载分包），`@xyflow/react` 隔离不变。
审查关口 C：`trellis-check`（重点：迟到回调、卸载后不更新状态、只读权限、颜色守卫）。

## 阶段 D：文档、规范与收口

1. [x] README：AI 配置「图像后处理」类型与三类厂商、通用协议 v1 摘要与自托管薄代理说明、图像工坊引擎切换/倍率/保真度/羽化/分屏对比、计价「每次处理」。
2. [x] 规范（`trellis-update-spec`）：`backend/ai-media-models.md`（image_tool 提供方方法与包装链、通用协议、Stability 映射）、`backend/ai-usage.md`（image_tool 计价与汇总）、`backend/drama.md`（精修 engine 分叉、子槽位、羽化合成、对比入口）、`backend/project-transfer.md`（APP_SCHEMA 0097、VERSION 不变的依据）。
3. [x] `TODOS.md`：第 42 项更新状态与验证边界；新增 SAM 智能选区待办（协议已预留 `segment`）。
4. [x] 全量门禁：
```bash
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20
cd frontend && npm run lint && npm run build && npm test
```
5. [ ] 交付报告如实标注：真实 Stability / 自托管服务视觉效果、隔离 PostgreSQL 迁移复核（未配置 `AINOVEL_POSTGRES_TEST_URL` 时跳过）、真实浏览器手工走查未执行的部分。

## 风险文件与回滚点

- 高风险：`alembic/versions/0097_*.py`、`sqlite_restore.py`（约束写法）、`canvas_handler.py`（5 处分叉）、`useCanvasTasks.ts`（全局任务跟踪）。
- 回滚：阶段 A/B/C 各自独立提交；数据库回滚 `alembic downgrade 0096`（存在 image_tool 配置/价格/用量/偏好或活跃专有任务时守卫拒绝，需先清理）。

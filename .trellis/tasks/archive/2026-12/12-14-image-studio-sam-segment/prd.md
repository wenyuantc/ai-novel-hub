# 画布图像工坊 SAM 智能选区（点击 / 框选）

> 来源：`TODOS.md` 第 45 项（P3，依赖第 42 项）。技术设计见 `design.md`，执行计划见 `implement.md`，代码库调研见 `research/sam-segment-architecture.md`。

## Goal

当前画布图像工坊「局部涂抹重绘」仅支持手工画笔涂抹，面对复杂人物与物件轮廓耗时且易涂出边界。本任务在通用图像后处理协议 v1 中落地 `segment` 分割端点与能力探测，并在局部重绘页提供正 / 负点击与框选智能选区工具，让作者几秒内获得贴合主体轮廓的硬边蒙版并叠加至画笔蒙版，随后可继续用画笔 / 橡皮修补并按既有羽化与内侧合成链路提交局部重绘。

## Background（现状证据）

- 通用图像后处理协议 v1 已预留 `POST {base}/v1/images/segment` 与 `GET {base}/v1/images/capabilities` 的 `segment` 字段（`.trellis/tasks/archive/2026-12/12-05-image-studio-pro-models/research/vendor-protocols.md:275-341`）；当前 `GenericImageToolClient`（`backend/app/ai/providers/image_tool/generic.py:86-274`）仅实现 `remove_background`、`upscale_image` 与 `probe_capabilities()`，由 `openai_compat`（`backend/app/ai/providers/openai_compat.py:259-268`）与 `self_hosted_image`（`backend/app/ai/providers/image_tool/self_hosted.py:28-52`）共用；`StabilityImageToolProvider`（`backend/app/ai/providers/image_tool/stability.py`）无点击 / 框选分割接口。
- `LLMProvider`（`backend/app/ai/providers/base.py:70-127, 237-250`）的后处理方法必须同时在三层包装补齐：`collaboration_ai_guard._BoundModelProvider`（`:279-301`）、`ai_dispatch._GuardedProvider`（`:789-797`）、`ai_usage_recording._MeteredProvider`（`:185-190, 355-363`）。同步 HTTP 受控外呼模式已在 `backend/app/services/generated_media.py:39-49`、`backend/app/services/cover_service.py:160-197` 与 `backend/tests/test_image_tool_config_and_pricing.py:164-176` 验证。
- 现有专有抠图与超分运行于 `drama.canvas` 后台任务，`AiUsageCall.kind` 锁定为 `"drama.canvas"`（`backend/tests/test_drama_canvas_image_tool.py:194`）；账本任务类型文案托管于 `frontend/src/components/aiUsage/usagePresentation.ts:59-68`。
- `DramaCanvasModelPreference`（`backend/app/plugins/drama/canvas_models.py:277-305`）已历经 `0093`、`0096`、`0097`、`0099` 四次迁移扩至 11 个外键列，每次加列需联动迁移守卫、`backend/app/services/backups/sqlite_restore.py:80-198` 及约 25 处 `APP_SCHEMA` 断言。
- `CanvasImageStudioModal.tsx`（`frontend/src/plugins/drama/canvas/CanvasImageStudioModal.tsx:89-93, 153-163, 230-331, 602-717`）当前仅维护矢量 `strokes` 数组且 `strokes.length === 0` 时不导出蒙版；弹窗打开时已冻结 `sourceResultId` 与 `mediaObjectId`；服务端 `composite_feathered_inpaint`（`backend/app/plugins/drama/services/canvas_image_edit.py:460-486`）要求前端导出涂抹区 `alpha=0`、保留区 `alpha=255` 的硬边蒙版。

## Decisions

- **D1 智能选区组合触发与单次计费**（用户确认）：局部重绘页采用「先组合打点 / 框选，点击『识别选区』（或按回车）一次性请求并叠加」。用户可在图上连续标记多个正 / 负样本点与框选矩形（支持增删重调），点击识别后合并发送 **1 次** `POST {base}/v1/images/segment` 请求（按 `image_tool`「每次处理」仅计 **1 次**费用），返回的单通道蒙版直接作为可撤销的一步叠加到现有画笔蒙版动作栈中，随后可继续新一轮智能选区或用画笔 / 橡皮修补。
- **D2 零数据库迁移——不给偏好表加列，按能力声明自动匹配并支持工坊内切换**（用户确认）：保持数据库 schema `0099` 与单书备份 `v28` 不变，不在 `drama_canvas_model_preferences` 新增 `image_segment_config_id` 列。打开工坊局部重绘页时，后端自动对候选通用协议 `image_tool` 配置（`self_hosted_image` / `openai_compat`，跳过 `stability`；无本人配置且作品授权回退时探测作者默认 `image_tool` 并脱敏）零成本探测 `/v1/images/capabilities`：无任何配置声明 `segment` 时隐藏智能选区入口；存在声明 `segment` 的配置时按「画布抠图子槽位（若支持 `segment`）> 本人默认 `image_tool`（若支持 `segment`）> 首个支持 `segment` 的配置」自动预选，有多个支持配置时在局部重绘工具栏提供紧凑模型切换下拉。

## Requirements

- **R1 通用协议 v1 `segment` 端点与蒙版校验**：在 `GenericImageToolClient`（供 `openai_compat` 与 `self_hosted_image` 共用）落地 `POST {base}/v1/images/segment`（`multipart/form-data`：`image`、`prompts` 归一化 `[0, 1]` JSON 数组含正/负点与框选矩形、`output=mask`、可选 `model`），支持同步二进制 / JSON Base64 / JSON URL / `202` 异步轮询与既有 SSRF / 禁重定向 / 流式限额 / 错误脱敏规则；校验并规整为与源图同尺寸、非空、硬边 8 位单通道灰度蒙版 PNG，尺寸不符、非单通道灰度或空选区一律明确失败，不静默降级。
- **R2 提供方方法与三层安全/计量包装**：在 `LLMProvider` 新增 `segment_image` 默认不支持方法（`StabilityImageToolProvider` 等不支持厂商直接拒收），并在 `_BoundModelProvider`、`_GuardedProvider`、`_MeteredProvider` 三层完整穿透；同步分割接口复用 `collaboration_ai_guard.for_http` + `db.rollback()` 释放锁 + 外呼后复验权限 / 模型绑定 / 可见性戳，覆盖协作者撤权、降级与实例键防复用（`409 drama_model_changed`）。
- **R3 `segment` 能力探测与显隐**：解析 `/v1/images/capabilities` 中的 `segment` 声明（含支持的提示类型 `point` / `box`），同步更新模型连通测试摘要（`_describe_image_tool_capabilities`）；新增画布脱敏能力探测接口 `GET /canvases/{cid}/image-segment/capabilities`（遵循 D2 预选优先级，协作者使用作者授权回退时零泄露作者配置名 / 密钥 / 地址）；未声明 `segment`、404/405/501、仅配置 Stability、查看者或探测失败时界面不显示智能选区入口。
- **R4 计价、预算预检与账本区分**：沿用 `image_tool` 的「每次处理」计价口径（`per_image`）与发送前图片预算预检（超限零出站）；端点拦截与非 2xx 拒收计 0 次，服务返回结果即计 1 次（含后续解码或空选区校验失败）；写入独立 `AiUsageCall.kind = "drama.canvas_segment"`（前端展示「画布智能选区分割」），在账本明细中与既有抠图 / 超分（`drama.canvas`）区分，汇总计入 `image_tool_count`；协作者经作者授权调用时费用归属作者。
- **R5 工坊智能选区交互与蒙版融合**：在 `CanvasImageStudioModal.tsx` 局部重绘页按探测结果开放「点击选区（正 / 负点）」与「框选选区」工具（遵守 D1 组合标记 + 点击「识别选区」/ 回车单次请求）；将蒙版编辑历史升级为支持矢量笔触与光栅智能选区蒙版混编的有序动作栈与二值硬边覆盖合成，叠加后可继续用画笔 / 橡皮修补并统一支持撤销、反选、清空及纯智能选区无手绘笔触导出硬边蒙版，无缝衔接现有 0–64px 羽化预览与服务端内侧羽化合成；所有标记与选框配色托管于 `frontend/src/theme/palette.ts`（零硬编码色值）；分割失败或服务未实现时显示错误并完整保留既有手工蒙版与待发送提示，不静默降级。
- **R6 零迁移兼容与文档同步**：零数据库迁移（保持 Alembic `0099` 与单书备份 `v28`），既有抠图 / 超分 / 羽化 / 画布工作流零回归；交付时同步更新 `.trellis/spec/backend/ai-media-models.md`、`.trellis/spec/backend/drama.md`、`.trellis/spec/backend/ai-usage.md`、`README.md` 与 `TODOS.md` 第 45 项。

## Acceptance Criteria

- [x] AC1（R1/R2）：`httpx.MockTransport` 验证 `openai_compat` 与 `self_hosted_image` 向 `POST {base}/v1/images/segment` 发送归一化正/负点击点与框选矩形 JSON，覆盖同步二进制 / JSON Base64 / JSON URL / `202` 异步轮询及 `/content`、尺寸不符 / 彩色非灰度图 / 空选区 / 404 未实现 / 422 拒收、SSRF 与重定向拦截；`StabilityImageToolProvider` 与三层包装拦截错类型绑定、撤权与实例键 409。
- [x] AC2（R3）：`/v1/images/capabilities` 声明 `segment` 时，模型连通测试报告智能选区能力，画布探测接口按 D2 优先级返回可用列表与默认项且局部重绘页显示对应点击 / 框选工具；未声明 `segment`（含 404/405/501、畸形声明、仅 Stability 或查看者）时接口返回 `available=false` 且界面隐藏智能选区入口；协作者授权回退不暴露作者配置细节。
- [x] AC3（R4）：配置单价后执行一次智能选区分割，账本生成 1 条 `model_type="image_tool"`、`kind="drama.canvas_segment"`、`image_count=1` 记录，前端明细显示「画布智能选区分割 · 处理 1 次」且汇总 `image_tool_count` 加 1、`image_count` 不变；超预算时 400 拦截至零出站；服务返回 422/500 记 0 次；协作者用作者授权模型时计入作者账单。
- [x] AC4（R5）：对人物站在树林中的图片，先在人物身上标记 2 个正样本点、背景标记 1 个负样本点（或配合框选），点击「识别选区」发起 1 次分割请求并叠加贴合人物轮廓的蒙版；继续用画笔补涂遗漏区域（如佩剑）或橡皮修补，支持单步撤销、反选与清空；纯智能选区不手绘也可导出涂抹区 `alpha=0` 硬边蒙版；设置 8px 羽化提交局部重绘后，模型收到硬边蒙版且涂抹区外像素与原图逐像素一致；分割失败时提示错误且原有手工蒙版无损保留。
- [x] AC5（R6）：零迁移不改动 Alembic `0099` 与备份 `v28`，既有 `test_image_tool_*.py`、`test_drama_canvas_image_tool.py`、`test_drama_canvas_m3.py` 全部通过；后端 `ruff` + 相关/全量 pytest、前端 `lint` + `build`（工坊保持画布懒加载隔离）+ 全量 Vitest（含 `noHardcodedColors.test.ts`）全绿；规范、README 与 TODOS 同步完成。

## Out of Scope

- 平台内置本地 SAM / ONNX 权重下载与推理（沿用第 42 项外部 / 自托管通用协议 HTTP 接入方式）。
- Stability AI 分割（Stability v2beta 无 SAM 点击 / 框选分割端点）。
- 新增 `drama_canvas_model_preferences` 数据库列或 Alembic 迁移 `0100`（D2）。
- 每次点击自动触发实时分割预览的多轮自动计费模式（D1）。
- 多候选 `multimask` 候选切换 UI、视频多帧 SAM 目标追踪与时间线动态遮罩。
- 局部重绘蒙版或 SAM 提示点的服务端持久化及单书备份格式升版。

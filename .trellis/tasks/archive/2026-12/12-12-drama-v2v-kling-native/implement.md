# 子任务 1 执行计划：可灵原生视频接入、动态能力参数与 V2V 连线

> 前置条件：规划获用户明确批准后执行 `python3 ./.trellis/scripts/task.py start 12-12-drama-v2v-kling-native`，并先加载 `trellis-before-dev` 技能。

## 1. 顺序实施清单

### 第一步：核心 AI 适配层与配置开放（后端）
- [ ] 新增 `backend/app/ai/providers/kling_auth.py`，抽取 AK:SK HS256 JWT / Bearer Token 鉴权，并改造 `backend/app/ai/providers/lip_sync/kling.py` 复用之。
- [ ] 扩展 `backend/app/ai/providers/video/base.py`：`VideoRequest`、`VideoCapabilities`、`VideoProvider.validate()` 能力表硬拒逻辑。
- [ ] 新增 `backend/app/ai/providers/video/kling.py`（`KlingVideo`：T2V / I2V / Motion Control / Omni 4 端点自动路由、编码 `external_id` 无状态轮询、安全错误脱敏与 SSRF 防护），并在 `video/__init__.py` 注册 `"kling"`。
- [ ] 更新 `volcengine.py`、`minimax.py`、`aliyun_wan.py`、`openai_video.py` 声明完整 `VideoCapabilities` 并支持 `motion_ref`/`style_ref` 通道。
- [ ] 扩展 `backend/app/ai/video_job_inputs.py`（`VideoInputs` 支持 `video_role` 及 6 项原生参数，保持旧 JSON 向后兼容）。
- [ ] 更新 `backend/app/schemas/ai_config.py`（`kling` 开放 `video` + `lip_sync`）与 `backend/app/services/ai_config_service.py` / `video_probe_service.py`。

### 第二步：数据库迁移 `0098`、恢复校验与单书备份 `v28`
- [ ] 更新 `backend/app/plugins/drama/canvas_models.py`：`CANVAS_EDGE_ROLES` 与 `ck_drama_canvas_edges_role` 加入 `'motion_ref'`、`'style_ref'`。
- [ ] 新增 Alembic 迁移 `backend/alembic/versions/0098_drama_canvas_v2v_roles.py`（含 `_sqlite_fk_guard` 与降级非空保护）。
- [ ] 更新 `backend/app/services/backups/sqlite_restore.py` 补齐 `revision >= 98` 的 `ck_drama_canvas_edges_role` 双向校验。
- [ ] 更新 `backend/app/services/project_transfer/exporter.py`（`FORMAT_VERSION = 28`、`APP_SCHEMA = "0098"`）、`importer.py`（`_migrate_v27_to_v28`）及全库测试中的 `APP_SCHEMA` / `FORMAT_VERSION` 断言。

### 第三步：短剧画布服务、处理器、智能体与工作流
- [ ] 更新 `backend/app/plugins/drama/canvas_schemas.py`（`EdgeRole`、`CanvasCameraControlSettings`、`CanvasNodeSettings` 6 项原生参数、`CanvasVideoCapabilitiesOut`）。
- [ ] 更新 `backend/app/plugins/drama/services/canvas.py`（`validate_edge_role`、`validate_connection` 支持 `motion_ref`/`style_ref`）、`canvas_run.py`（`require_video_not_lip_sync_mode` 放行 V2V 角色 + 新增 `get_video_capabilities`）、`canvas_lip_sync_handler.py`（仅接受 `default` 源视频边）。
- [ ] 更新 `backend/app/plugins/drama/canvas_handler.py`（将 `assembled.video_nodes` + `video_role` + 6 项原生参数写入 `VideoInputs` 并前置 `provider.validate()`）、`canvas_fingerprint.py`（纳入 6 项新参数）。
- [ ] 更新 `backend/app/plugins/drama/api/canvas.py` 新增 `GET /canvases/{cid}/video/capabilities`。
- [ ] 更新 `backend/app/plugins/drama/agent_tools.py`（`AgentEdgeIn` / `AgentNodeSettings` Gemini Schema 兼容）与 `canvas_workflows.py`（新增内置「V2V 动作迁移流」）。
- [ ] 更新共享用例文件 `frontend/src/plugins/drama/canvas/connectionCases.json`（覆盖 `motion_ref`/`style_ref` 允许、跨类型拒绝、重复源视频拒绝等）。

### 第四步：前端配置页、画布连线与动态能力参数 UI
- [ ] 更新 `frontend/src/api/aiConfigs.ts`、`frontend/src/utils/aiConfigs.ts`、`frontend/src/pages/AIConfigPage.tsx` 为 `video` 类型开放「可灵 Kling」及型号/AK:SK 引导。
- [ ] 更新 `frontend/src/theme/palette.ts` 与 `frontend/src/plugins/drama/canvas/canvas.css` 托管 `motion_ref`/`style_ref` 语义色（零硬编码）。
- [ ] 更新 `frontend/src/plugins/drama/canvas/{types.ts,api.ts,model.ts,CanvasGraph.tsx,CanvasPage.tsx,CanvasNodes.tsx,NodeDetails.tsx,workflowPresets.ts}`：
  - 智能默认连线角色（普通生成模式默认 `motion_ref`，对口型模式默认 `default`）+ 连线角色标签切换；
  - `NodeDetails.tsx` 拉取 `/video/capabilities`，渲染动态原生参数表单、不兼容告警 + 一键清除不兼容参数 + 运行前拦截；
  - `cloneNodeSettings` 深拷贝 `camera_control` 并同步工作流预设。

### 第五步：自动化测试与质量门禁
- [ ] 后端新增 `backend/tests/test_kling_video_adapter_contract.py` 与 `backend/tests/test_drama_canvas_v2v_kling.py`（覆盖可灵 4 端点、JWT、编解码轮询、SSRF/脱敏、既有 3 厂商 V2V、能力硬拒、`0097 <-> 0098` 迁移与 `sqlite_restore`、`v28` 往返与旧版拦截、指纹过期、终端时间线去重、协作者权限与计费、Gemini Schema）。
- [ ] 更新前端单测 `model.test.ts`、`aiConfigs.test.ts`、`api.test.ts` 与新增 `videoCapabilities.test.ts`，通过 `noHardcodedColors.test.ts`。

## 2. 验证命令

```bash
# 后端专项与关联回归
cd backend && uv run ruff check .
cd backend && uv run pytest \
  tests/test_kling_video_adapter_contract.py \
  tests/test_video_adapters_contract.py \
  tests/test_lip_sync_adapters_contract.py \
  tests/test_drama_canvas_v2v_kling.py \
  tests/test_drama_canvas_lip_sync.py \
  tests/test_drama_canvas_ops.py \
  tests/test_drama_canvas_generation.py \
  tests/test_drama_canvas_transfer.py \
  tests/test_drama_canvas_m6_agent.py \
  tests/test_project_transfer.py

# 前端门禁
cd frontend && npm run lint && npm run build && npm test
```

## 3. 风险点与回滚点

- **风险点 1**：`lip_sync/kling.py` 抽离鉴权后须回归 `test_lip_sync_adapters_contract.py`，保证对口型契约零回归。
- **风险点 2**：`APP_SCHEMA` 从 `0097` 升至 `0098`、`FORMAT_VERSION` 从 `27` 升至 `28` 会触及约 25 个历史迁移/备份断言测试，需批量核对无遗漏。
- **回滚点**：执行 `alembic downgrade 0097` + 回退本子任务提交即可干净还原。

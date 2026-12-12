# 执行总计划：V2V 动作迁移、运镜笔刷与可灵原生接入（父任务）

> 说明：本父任务本身不直接作为代码实现目标，而是按序调度以下 3 个独立子任务，并在全部子任务完成后执行跨子项集成验收、规范/文档更新与归档。每个子任务在进入实施前均须先由用户明确确认规划并执行 `task.py start <child-dir>`。

## 1. 子任务执行顺序与里程碑门禁

- [ ] **阶段 1 — 子任务 1：[12-12-drama-v2v-kling-native](../12-12-drama-v2v-kling-native/implement.md)**
  - 启动：`python3 ./.trellis/scripts/task.py start 12-12-drama-v2v-kling-native`
  - 交付：可灵原生视频适配器（`video/kling.py` + `kling_auth.py`）、`VideoCapabilities`/`VideoRequest`/`VideoInputs` 扩展、既有 3 家厂商 V2V 角色映射、`0098` 迁移 + `sqlite_restore` + 单书备份 `v28`、`connectionCases.json` 与前后端 V2V 连线/动态能力参数 UI、`AIConfigPage` 开放可灵视频。
  - 退出门禁：子任务 1 后端 `ruff` + 专项与关联回归全绿、前端 `eslint` + `build` + Vitest + `noHardcodedColors` 全绿 → 提交工作 commit → 归档子任务 1。

- [ ] **阶段 2 — 子任务 2：[12-12-drama-motion-brush-modal](../12-12-drama-motion-brush-modal/implement.md)**
  - 启动：`python3 ./.trellis/scripts/task.py start 12-12-drama-motion-brush-modal`
  - 交付：`motion_brush` 严格 Schema、后端光栅化与贝塞尔重采样模块（`ai/providers/video/motion_brush.py`）、可灵 `dynamic_masks`/`static_mask` 映射与互斥校验、前端懒加载 `CanvasMotionBrushModal.tsx`（主体选区 + 贝塞尔轨迹 + 静止锁区 + `palette.ts` 托管色值 + 快捷键隔离）及画布指纹/备份 `v28` 往返测试。
  - 退出门禁：子任务 2 后端专项 + 前端单测 + 懒加载分包静态传递依赖审计全绿 → 提交工作 commit → 归档子任务 2。

- [ ] **阶段 3 — 子任务 3：[12-12-drama-video-enhance-upscale-interpolate](../12-12-drama-video-enhance-upscale-interpolate/implement.md)**
  - 启动：`python3 ./.trellis/scripts/task.py start 12-12-drama-video-enhance-upscale-interpolate`
  - 交付：`0099` 迁移（`video_tool` 类型/计价/用量/外部台账/画布视频子槽位）+ `sqlite_restore` 双向校验 + `APP_SCHEMA="0099"`、`ai/providers/video_tool/` 通用协议 v1 与自托管适配、`ffmpeg.interpolate_video_frames` 本地 `minterpolate` 引擎、`CanvasVideoEnhanceHandler`（`drama.canvas_video_enhance`）、前端 `AIConfigPage` / 计价页 / `CanvasModelBar` 视频子槽位 / 懒加载 `CanvasVideoEnhanceModal.tsx`。
  - 退出门禁：子任务 3 后端专项 + 迁移/恢复/计费回归 + 前端单测 + 懒加载分包静态审计全绿 → 提交工作 commit → 归档子任务 3。

- [ ] **阶段 4 — 跨子项集成验收与文档收尾（父任务收口）**
  - 运行全量后端与前端门禁：
    ```bash
    cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20
    cd frontend && npm run lint && npm run build && npm test
    ```
  - 静态审计 `frontend/dist/assets/` 确认 `CanvasMotionBrushModal`、`CanvasVideoEnhanceModal` 与 `@xyflow/react` 均严格懒加载隔离。
  - 同步更新规范与项目文档：
    - `.trellis/spec/backend/ai-media-models.md`（补充可灵原生视频、运动笔刷光栅化与 `video_tool` 通用协议 v1）
    - `.trellis/spec/backend/drama.md`（补充 V2V 连线角色、动态能力参数、运动笔刷与视频后期增强场景契约）
    - `.trellis/spec/backend/ai-usage.md`（补充 `video_tool` 按秒计价与汇总）
    - `.trellis/spec/backend/project-transfer.md`（更新单书备份 `v28` 与 `APP_SCHEMA = "0099"`）
    - `README.md`（按质量规范同步新增功能与限制边界）
    - `TODOS.md`（勾选并填写第 43 项交付状态与真实测试验证边界）
  - 执行 Phase 3.4 分批提交计划确认 → 归档父任务 → 记录开发日志。

## 2. 跨子项高风险文件与防回归关注点

- `backend/app/services/backups/sqlite_restore.py`（`0098` 边角色约束、`0099` `video_tool` 不破坏 `0095`/`0097` 检验逻辑）
- `backend/app/services/project_transfer/importer.py` & `exporter.py`（`v28` 版本门禁与 25+ 测试文件中的 `APP_SCHEMA` 断言同步）
- `backend/app/plugins/drama/services/canvas_fingerprint.py`（视频指纹、`lip_sync` 与 `video_enhance` 历史回切不误标过期）
- `backend/app/plugins/drama/agent_tools.py`（全工具保持 Gemini SDK JSON Schema 兼容）
- `frontend/src/plugins/drama/canvas/model.ts`（深拷贝新增嵌套视频配置 `camera_control`/`motion_brush`，确保撤销栈与 409 重放零串改）
- `frontend/src/theme/noHardcodedColors.test.ts`（全链路零豁免）

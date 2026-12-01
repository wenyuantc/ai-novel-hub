# 实施计划（#36 画布便签节点与音视频帧级审片批注）

> 执行与验证状态（2026-12-01）：Slice 1–6 已全部实现并完成前后端复核与文档同步。
> - 后端（宿主环境）：`uv run ruff check .` 通过；42 个受影响与核心回归测试文件（含全部 23 个版本断言测试、全部短剧画布专项、迁移 `0090`、单书备份 v23、协作批注与管理员回归）共 **540 passed, 9 skipped**（0 failed；9 skipped 为未配置隔离 PostgreSQL 库分支）。
> - 前端：`npm run lint`、`npm run build`（`react-flow__` 仅位于懒加载 `CanvasPage-*.js` / `style-*.js`，最大 chunk 1.2M）、`npm test`（**321 文件 / 2249 用例**全绿，含 `noHardcodedColors.test.ts`）。
> - 详细阶段 A 契约与交接见 [阶段 A 验证记录](research/backend-stage-a-verification.md)。未运行真实浏览器人工 E2E、隔离 PostgreSQL 实库及全库 8381 项历史回归；待用户确认提交与归档。

## 执行顺序（有序薄切片）

### Slice 1：数据库迁移 `0090`、数据模型与 SQLite 快照校验
- [x] `backend/app/plugins/drama/canvas_models.py`：
  - 扩展 `CANVAS_NODE_TYPES` 加入 `"note"`，新增 `CANVAS_NOTE_COLORS = CANVAS_GROUP_COLORS` 与 `CANVAS_COMMENT_TARGET_TYPES = ("canvas", "image", "video", "audio", "node")`；
  - 更新 `DramaCanvasNode` 的 `ck_drama_canvas_nodes_type` 约束加入 `'note'`；
  - 新增 `DramaCanvasComment` ORM 模型（含 `canvas_id`、`node_id`、`result_id`、`parent_id`、`target_type`、`anchor_x`、`anchor_y`、`timecode_ms`、`body`、`author_id`、`author_name`、`operation_id`、`resolved`、`resolved_by_id`、`resolved_by_name`、`resolved_at`、全部 CHECK 约束、唯一约束、复合索引与 `sqlite_autoincrement=True`）。
- [x] `backend/app/plugins/drama/models.py`：re-export `DramaCanvasComment`（及新增常量）。
- [x] `backend/alembic/versions/0090_drama_canvas_notes_and_comments.py`：
  - 复用 `0089` 同款 `_sqlite_fk_guard()`，更新 `drama_canvas_nodes` CHECK 约束并新建 `drama_canvas_comments` 表与索引；
  - `downgrade()` 实施 PostgreSQL `ACCESS EXCLUSIVE` 锁与有损数据拦截（存在批注记录或 `note` 节点时抛 `RuntimeError`），清空后可安全降级至 `0089`。
- [x] `backend/app/services/backups/sqlite_restore.py`：补充 `int(revision) >= 90` 对 `drama_canvas_comments` 表与必需列的完整性校验。

### Slice 2：后端 `note` 便签全链路隔离与 Schema/Ops/Agent 适配
- [x] `backend/app/plugins/drama/canvas_schemas.py`：
  - 扩展 `NodeType` 加入 `"note"`，拆分 `ResultKind = Literal["text", "image", "video", "audio", "script"]` 用于 `CanvasResultOut.kind`；
  - 定义 `NoteColor = GroupColor`，在 `CanvasNodeSettings` 新增 `title`（清洗控制字符+去首尾空白，≤100 字）与 `color`；
  - 更新 `validate_node_settings`：`note` 仅允许 `{"title", "color"}`，其他 5 类严格排除这两字段，并补未知类型 `ValueError`；
  - 新增审片批注请求/响应 Schema：`CommentTargetType`、`CanvasCommentCreate`、`CanvasCommentReplyCreate`、`CanvasCommentPatch`、`CanvasCommentReplyOut`、`CanvasCommentThreadOut`、`CanvasCommentListOut`。
- [x] `backend/app/plugins/drama/services/canvas.py`：
  - `validate_connection` 显式拒绝 `source.type == "note" or target.type == "note"`（统一中文提示）；
  - `OpSetCurrentResult` 显式拒绝 `node.type == "note"`；
  - `delete_canvas` 与 `OpDeleteNode` 在删除节点前显式清理关联 `DramaCanvasComment`（先删除回复，再删除顶层，避免违反画布锚点 CHECK 及自引用外键顺序异常）。
- [x] `backend/app/plugins/drama/services/canvas_run.py` 与 `canvas_fingerprint.py`：
  - `prepare_node_inputs`、`preview_node_inputs`、`start_run` 显式拒绝 `node.type == "note"`（400）；
  - `compute_canvas_stale_map` 对 `note` 恒返回 `(False, "")` 且不传递上下游过期。
- [x] `backend/app/plugins/drama/agent_tools.py`：
  - `_default_node_size` 补 `note: (260.0, 200.0)`；
  - `AgentNodeSettings` 补充 `title`/`color`，同步更新节点创建/更新工具描述；
  - `_resolve_run_order` 整组运行自动跳过 `note`，显式指定 `note` 运行时返回 400 拒绝。
- [x] `frontend/src/plugins/drama/canvas/connectionCases.json`：补充 `note` 节点连入与连出拒绝用例。

### Slice 3：后端审片批注服务、路由、删号匿名化与单书备份 v23
- [x] `backend/app/plugins/drama/services/canvas_comments.py`：
  - 实现 `_get_comment_canvas`（经 `project_access.resolve_access` 实时核验作品成员，非成员含管理员/已撤权统一 404）；
  - 实现 `list_comments`（支持 `status`/`target_type`/`node_id` 筛选、组装线程与嵌套回复列表、计算 `unresolved_count`/`total_count` 与 `result_outdated`）；
  - 实现 `create_comment`（单画布 ≤1000 条上限、按 `target_type` 严检节点类型/坐标/时间码/`result_id`、`operation_id` 幂等重放与冲突 409）；
  - 实现 `create_reply`（校验顶层父批注、继承 `node_id`/`target_type`、幂等去重）；
  - 实现 `patch_comment`（仅 `owner`/`editor` 可切换 `resolved`，`viewer` 403，记录 `resolved_by_id`/`resolved_by_name`/`resolved_at`）；
  - 实现 `delete_comment`（`owner` 可删任意、`editor` 仅删本人、`viewer` 403，删顶层时连同子回复清理）。
- [x] `backend/app/plugins/drama/api/canvas.py`：挂载 5 个审片批注路由（`GET/POST /canvases/{cid}/comments`、`POST /canvases/{cid}/comments/{comment_id}/replies`、`PATCH/DELETE /canvases/{cid}/comments/{comment_id}`）。
- [x] `backend/app/services/admin_service.py`：在 `delete_user` 删号事务中同步匿名化 `DramaCanvasComment` 的 `author_name`（清 `operation_id`）与 `resolved_by_name` 为 `"已注销用户"`。
- [x] `backend/app/plugins/drama/canvas_transfer.py`、`backend/app/services/project_transfer/exporter.py`、`backend/app/services/project_transfer/importer.py`：
  - 注册 `drama_canvas_comments` 的 `TableRule`（`fk={"canvas_id", "node_id", "parent_id"}`，`deferred={"parent_id"}`，`exclude={"result_id", "author_id", "resolved_by_id", "operation_id"}`）；
  - 扩展 `canvas_backup_state` 纳入批注表快照状态；
  - 扩展 `validate_canvas_backup` 严检批注归属、锚点、两层回复无环与上限；
  - 升级 `VERSION = 23`、`APP_SCHEMA = "0090"`，新增 `_migrate_v22_to_v23` 兼容旧备份并拒绝 `version < 23` 夹带 `note` 节点或非空 `drama_canvas_comments`。
- [x] 同步更新 23 个测试文件中的最新备份版本断言为 `(23, "0090")`（含画布备份专项文件）。

### Slice 4：前端主题配色、类型、API 与纯逻辑模块
- [x] `frontend/src/theme/palette.ts`：新增亮暗双主题 `canvasNotes`（6 语义色）、`minimap.nodes.note` 与 `canvasComments`（图钉/锚点/时间轴标记配色）。
- [x] `frontend/src/plugins/drama/canvas/types.ts` 与 `api.ts`：
  - 扩展 `NodeType` 加入 `'note'`、`NoteColor`、`CanvasNodeSettings`（`title`/`color`）；
  - 新增 `CanvasCommentTargetType`、`CanvasCommentReply`、`CanvasCommentThread`、`CanvasCommentList`、`CanvasCommentCreateRequest` 等类型及 `canvasApi` 的 5 个批注请求方法。
- [x] `frontend/src/plugins/drama/canvas/model.ts` 与 `layout.ts`：
  - `canAcceptIncoming`、`validateConnection`、`nodeTypeLabel`、`nodeDisplayTitle` 适配 `note`；
  - `estimateNodeSize`、`allowedTypesForPort`、`computeTopologicalLevels`、`extractWorkflowGraph`、`computeAutoLayout`（未分组 `note` 保持原位，组内 `note` 协同排布）适配 `note`。
- [x] `frontend/src/plugins/drama/canvas/comments.ts`：实现时间码毫秒格式化/解析、归一化坐标钳制、批注筛选与未解决统计、跳转定位动作决策、安全 Markdown 块/行内纯 AST 解析器（零 raw HTML，链接白名单 `https?://`）。

### Slice 5：前端便签节点、画布图钉、审片抽屉与图片/视频灯箱集成
- [x] `frontend/src/plugins/drama/canvas/CanvasNoteNode.tsx`：实现便签卡片节点（无连线端口、标题/安全 Markdown 预览与编辑切换、6 语义底色切换器、缩放调整尺寸、只读态兼容）。
- [x] `frontend/src/plugins/drama/canvas/CanvasCommentPins.tsx`：基于 `@xyflow/react` `ViewportPortal` + `useViewport` 实现画布自由坐标图钉层与打点输入浮窗。
- [x] `frontend/src/plugins/drama/canvas/CanvasCommentsDrawer.tsx`：实现审片批注抽屉（状态/类型筛选、未解决计数、嵌套回复展开与发表、标记已解决/重开、删除、一键跳转定位）。
- [x] `frontend/src/plugins/drama/canvas/CanvasVideoReviewModal.tsx`（`React.lazy` 懒加载）：实现视频帧级审片灯箱（原生 `<video ref>`、`pendingSeekMsRef` + `seekNonce` 精准 seek、`±40ms`/`±100ms` 微调、进度条批注标记点、冻结当前帧与可选画面局部打点、右侧视频批注线程与状态操作）。
- [x] `frontend/src/plugins/drama/canvas/CanvasToolbarOverlays.tsx`：升级 `ImageLightboxModal` 支持图片缩放同步的归一化 `[0, 1]` 局部锚点打点、图钉双向联动与图片批注侧栏。
- [x] `frontend/src/plugins/drama/canvas/CanvasNodes.tsx`、`CanvasAudioNode.tsx`、`CanvasMiniMap.tsx`、`CanvasGraph.tsx`、`CanvasContextMenu.tsx`、`NodeDetails.tsx`、`nodeContext.ts`、`CanvasPage.tsx`、`canvas.css`：
  - 注册 `note` 节点与小地图 `note` 图例；顶栏与菜单新增 `+ 便签`、`画布打点` 与「审片批注（带未解决计数）」入口（确保 `viewer` 可见且可用）；
  - `VideoCanvasNode` 与右键/详情新增「帧级审片」灯箱入口；`AudioCanvasNode` 新增「当前时间码批注」与外部 seek 联动；
  - `CanvasGraphHandle` 暴露 `focusPoint(x, y, zoom?)`；`CanvasPage` 串联抽屉/图钉/图片灯箱/视频灯箱/音频定位与快捷键守卫、只读查看者与撤权 404 防御；
  - `NodeDetails.tsx` 针对 `note` 展示专用便签详情视图并跳过 `/results` 和 `/inputs` 请求；
  - `canvas.css` 补全亮暗主题与 375px 响应式样式（严禁硬编码颜色）。

### Slice 6：测试补齐、规范文档同步与全量质量门禁
- [x] 后端测试（宿主环境 42 文件 540 passed / 9 skipped，0 failed）：
  - 新增 `backend/tests/test_drama_canvas_notes_and_comments.py`（41 项全过）；
  - 扩展 `backend/tests/test_drama_canvas_migration.py`（0090 升级、约束、有损降级拦截、SQLite 原生快照 0090 校验与恢复、清空后降级至 0089）；
  - 扩展 `backend/tests/test_drama_canvas_transfer.py`（v23 便签+多锚点/嵌套回复批注往返、导出并发快照、v22 及更早版本兼容与拒绝夹带 `note`/批注）；
  - 复跑 `backend/tests/test_drama_canvas_ops.py`、`test_drama_canvas_m6_agent.py`、`test_project_transfer.py`、`test_migrations.py` 及全部 23 个版本断言测试文件（含本机 TCP 监听用例全部通过）。
- [x] 前端测试：
  - 新增 `frontend/src/plugins/drama/canvas/comments.test.ts`、`commentController.test.ts`、`mediaReview.test.ts`；
  - 扩展 `model.test.ts`、`layout.test.ts`、`history.test.ts`、`api.test.ts`；
  - 运行 `noHardcodedColors.test.ts` 与全量 Vitest（321 文件 / 2249 用例全绿）、`eslint`、`tsc -b && vite build`（核实 `react-flow__` 未渗入主包）。
- [x] 文档同步：更新 `.trellis/spec/backend/drama.md`、`.trellis/spec/backend/project-transfer.md`、`.trellis/spec/backend/index.md`、`README.md` 与 `TODOS.md`。

## 验证命令

```bash
# 后端定向快速验证
cd backend && uv run ruff check . && uv run pytest \
  tests/test_drama_canvas_notes_and_comments.py \
  tests/test_drama_canvas_migration.py \
  tests/test_drama_canvas_ops.py \
  tests/test_drama_canvas_transfer.py \
  tests/test_drama_canvas_m6_agent.py \
  tests/test_project_transfer.py \
  tests/test_migrations.py -v

# 后端全量受影响与核心回归（如时间允许跑完整门禁）
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20

# 前端全量门禁与 chunk 隔离检查
cd frontend && npm run lint && npm run build && npm test
grep -l react-flow__ frontend/dist/assets/*.js
```

## 高风险文件与检查点

- `backend/alembic/versions/0090_drama_canvas_notes_and_comments.py` & `backend/app/services/backups/sqlite_restore.py`：必须通过 `test_migrations.py` 与 `test_drama_canvas_migration.py`。
- `backend/app/services/project_transfer/exporter.py` / `importer.py` & `backend/app/plugins/drama/canvas_transfer.py`：必须通过 `test_project_transfer.py` 三大反射测试与 22 个同步版本号的既有迁移测试。
- `backend/app/services/admin_service.py`：必须保持删号事务与 `User` 写屏障契约完好。
- `frontend/src/theme/palette.ts` & `frontend/src/plugins/drama/canvas/*.{ts,tsx,css}`：必须通过 `noHardcodedColors.test.ts`，亮暗主题无硬编码色值且 375px 无横向溢出。

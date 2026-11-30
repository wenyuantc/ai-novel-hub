# 实施清单：短剧无限画布对标 LibTV 全面升级

## 执行阶段划分

### 阶段 1：后端数据模型、迁移 `0088`、分组与工作流模板 API、单书备份 `v21`
1. **模型与 Schema**：
   - 修改 `backend/app/plugins/drama/canvas_models.py`：新增 `DramaCanvasGroup`、`DramaCanvasWorkflow`、`CANVAS_GROUP_COLORS`；`DramaCanvasNode` 新增 `group_id` 可空外键列。
   - 修改 `backend/app/plugins/drama/canvas_schemas.py`：新增分组 Schema（`CanvasGroupOut`、`OpAddGroup`、`OpUpdateGroup`、`OpDeleteGroup`）、扩展 `CanvasNodeOut`/`OpAddNode`/`OpUpdateNode`/`CanvasDetailOut`；新增工作流模板 Schema（`CanvasWorkflowGraph`、`CanvasWorkflowCreate`、`CanvasWorkflowPatch`、`CanvasWorkflowOut`）。
2. **Alembic 迁移与快照校验**：
   - 新增 `backend/alembic/versions/0088_drama_canvas_groups_workflows.py`（支持 SQLite & PostgreSQL 升级与有损降级保护）。
   - 修改 `backend/app/services/backups/sqlite_restore.py`：新增 `revision >= 88` 的新表与 `group_id` 列完整性校验。
3. **业务服务与 HTTP 路由**：
   - 修改 `backend/app/plugins/drama/services/canvas.py`：在 `build_canvas_detail`、`apply_ops`、`delete_canvas` 中完整支持分组增删改、成员 `group_id` 校验与解组清理。
   - 新增 `backend/app/plugins/drama/services/canvas_workflows.py`：个人工作流模板 CRUD、图合法性校验（复用 `validate_connection` 与 `validate_node_settings`）、100 条上限与跨用户 404 隔离。
   - 修改 `backend/app/plugins/drama/api/canvas.py`：注册 `/canvas-workflows` GET/POST/PATCH/DELETE 路由。
4. **单书备份 `v21` 与测试基线**：
   - 修改 `backend/app/services/project_transfer/exporter.py`（`VERSION = 21`, `APP_SCHEMA = "0088"`）。
   - 修改 `backend/app/services/project_transfer/importer.py`（新增 `_migrate_v20_to_v21`）。
   - 修改 `backend/app/plugins/drama/canvas_transfer.py` 与 `manifest.py`（注册 `drama_canvas_groups` 备份规则、校验与 `not_exported["drama_canvas_workflows"]`）。
   - 扩展后端单测：`test_drama_canvas_migration.py`（`0088` 迁移/约束/快照/降级）、`test_drama_canvas_ops.py`（分组 ops & 409）、新增 `test_drama_canvas_workflows.py`（模板 CRUD/校验/隔离/插件停用）、`test_drama_canvas_transfer.py`（`v21` 分组往返与 `v20` 兼容），更新既有 `(20, "0087")` 断言与跨用户隔离检查。
   - **阶段 1 门禁**：`cd backend && uv run ruff check . && env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest tests/test_drama_canvas_*.py tests/test_migrations.py -q`

### 阶段 2：前端纯逻辑引擎（类型、模型、排版、历史栈、工作流预设）
1. 修改 `frontend/src/plugins/drama/canvas/types.ts`、`api.ts`、`model.ts`、`controller.ts`：完整支持分组、`group_id`、工作流模板 API。
2. 新增 `frontend/src/plugins/drama/canvas/history.ts` + `history.test.ts`：跨自动保存会话级撤销/重做栈并整合进 `controller.ts`（同步扩展 `controller.test.ts` 与 `model.test.ts`）。
3. 新增 `frontend/src/plugins/drama/canvas/layout.ts` + `layout.test.ts`：DAG 自动排版、6 向对齐与等距分布、衍生防重叠坐标、端口合法类型过滤、分组包围盒、工作流抽取/插入与子图剪贴板、整组拓扑分层计划。
4. 新增 `frontend/src/plugins/drama/canvas/workflowPresets.ts`：3 套内置短剧工作流预设。
5. **阶段 2 门禁**：`cd frontend && npm test`

### 阶段 3：前端图形层、自定义连线/节点/分组、右键菜单与悬浮工具栏
1. 新增 `frontend/src/plugins/drama/canvas/CanvasEdge.tsx`：加宽热区、选中高亮、中点 `×` 删线、下游运行中流动虚线。
2. 新增 `frontend/src/plugins/drama/canvas/CanvasContextMenu.tsx`：画布/节点/分组/连线四级右键菜单 + 快捷新建浮层。
3. 新增 `frontend/src/plugins/drama/canvas/CanvasToolbarOverlays.tsx`：底部控制胶囊、顶部多选批量浮条、高清原图灯箱、快捷键速查 Modal、保存工作流模板 Modal。
4. 修改 `frontend/src/plugins/drama/canvas/nodeContext.ts`、`CanvasNodes.tsx`、`CanvasSources.tsx`：
   - 大热区端口 + `+` 按钮 + 拖线合法目标呼吸高亮；
   - `GroupCanvasNode`（改名/6 色/缩放/整组运行/存为模板/解组/删除）；
   - `NodeResizer` 持久化宽高、图片 `contain` + 灯箱按钮、底部上游计数/参数胶囊、内联补充提示词；
   - `CanvasSources` 增加「工作流模板」页签（内置预设 + 个人模板搜索/管理/拖拽或点击插入）。
5. 修改 `frontend/src/plugins/drama/canvas/CanvasGraph.tsx`、`CanvasPage.tsx`、`canvas.css`（及必要时 `palette.ts` 分组语义色）：
   - 修复 `onEdgesChange` 删线与 `onNodesChange` dimensions（修复 MiniMap 空白）；
   - 接入 Drop-to-Create、端点 Reconnect/拉断、空白双击、本地文件拖入上传、`Space` 临时平移、网格吸附、分组拖拽成员联动；
   - 落地**方案 A**（单击不弹右侧详情栏，按需展开）；
   - 落地整组拓扑分层执行器、完整快捷键与 `App.useApp().message` 轻提示；
   - 全部样式严守无写死颜色与明暗主题/375px 适配。
6. **阶段 3 门禁**：`cd frontend && npm run lint && npm run build && npm test` + 校验 `react-flow__` 分包隔离与 chunk < 1500 kB。

### 阶段 4：全量回归验证、浏览器实测与文档同步
1. 同步更新项目根目录 `README.md` 与 `.trellis/spec/backend/drama.md`。
2. 后端完整质量门禁：
   ```bash
   cd backend && uv run ruff check . && env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest -n 4 --dist loadfile --durations=20
   ```
3. 前端完整质量门禁：
   ```bash
   cd frontend && npm run lint && npm run build && npm test
   ```
4. 空白与格式检查：`git diff --check` 及新增文件检查。
5. 生成 Walkthrough 汇总成果与验证结果。

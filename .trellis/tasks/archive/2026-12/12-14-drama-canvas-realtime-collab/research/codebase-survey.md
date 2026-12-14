# 代码库调研：画布多人实时协同编辑（TODO #44）

> 调研日期：2026-12-14 · 对应待办：[TODOS.md 第 44 项](../../../../TODOS.md#44-画布多人实时协同编辑websocket-增量同步与在线光标p3)

## 1. 现有画布数据权威与乐观并发基线

- **数据库与单书备份基线**：当前最新 Alembic 迁移为 `backend/alembic/versions/0099_ai_config_video_tool.py`（`APP_SCHEMA = "0099"`，单书备份格式 `v28`）。画布状态持久化于 6 张关系表：`drama_canvases`（含整数 `revision`、`viewport`、`timeline`）、`drama_canvas_groups`、`drama_canvas_nodes`、`drama_canvas_edges`、`drama_canvas_results`、`drama_canvas_comments`（`backend/app/plugins/drama/services/canvas.py:552-677`）。
- **批量操作写入与乐观锁**：
  - 入口为 `POST /api/v1/plugins/drama/canvases/{cid}/ops` → `svc.apply_ops`（`backend/app/plugins/drama/api/canvas.py:133-136`、`backend/app/plugins/drama/services/canvas.py:709-972`）。
  - 支持 12 种 `CanvasOp`（分组增改删、节点增改删、边增改删含 `role`、`set_viewport`、`set_timeline`、`set_current_result`），单事务执行成功则 `canvas.revision += 1`；若 `canvas.revision != body.revision`，抛出 409 `ConflictError(..., extra={"code": "stale_revision", "canvas": current.model_dump(mode="json")})`。
- **旁路画布变更入口（房间广播源设计必须全覆盖）**：
  - **递增 `canvas.revision` 的入口**：
    - `PATCH /canvases/{cid}`（重命名，`backend/app/plugins/drama/services/canvas.py:496-517`）；
    - `POST /canvases/{cid}/nodes/{nid}/duplicate`、`extract-frame`、`generate-grid`、`split-grid`、`expand-shots`、`PATCH .../script-shots`（`backend/app/plugins/drama/api/canvas.py:289-363`）；
    - `edit-image` / `character-sheet`（在 `CanvasHandler.validate_and_claim` 写锁事务内修改 `settings` 或派生新节点并递增 `revision`）；
    - `stage3d-render` / `stage3d-render-video`（派生快照节点，`api/canvas.py:224-253`）；
    - `erase-video` / `enhance-video` / `lip-sync`（`new_node` 派生模式，`api/canvas.py:435-495`）；
    - 项目智能体 11 个 `drama_canvas_*` 提案确认执行（`backend/app/plugins/drama/agent_tools.py`）。
  - **不递增 `canvas.revision` 但改变画布可见状态的入口**：
    - 后台任务状态推进与完成（`drama.canvas`、`drama.canvas_export`、`drama.canvas_video_erase`、`drama.canvas_video_enhance`、`drama.canvas_lip_sync`）；
    - 节点本地媒体上传 `POST /canvases/{cid}/nodes/{nid}/upload`（`api/canvas.py:212-221`）；
    - 删除历史结果 `DELETE /canvas-results/{result_id}`（`api/canvas.py:206-209`、`services/canvas.py:984-1078`）；
    - 审片批注增改删（`/canvases/{cid}/comments*`，`api/canvas.py:138-174`）；
    - 删除画布 `DELETE /canvases/{cid}`（`api/canvas.py:113-116`、`services/canvas.py:520-540`）。
- **视口高频写放大隐患**：
  - 当前 `frontend/src/plugins/drama/canvas/CanvasGraph.tsx:915-938`（`onMoveEnd`）与 `CanvasPage.tsx:802-811`（`handleViewportCommit`）在编辑者每次平移/缩放结束时都会入队 `{ op: 'set_viewport' }`，服务端执行 `canvas.viewport = ...` 并令 `canvas.revision += 1`（`services/canvas.py:937-938, 963`）。
  - `<ReactFlow defaultViewport={canvas.viewport} ... />`（`CanvasGraph.tsx:1188`）仅在首次挂载时读取 `defaultViewport`，不会因远端 `viewport` 变更强行拉扯本地镜头；但多人同屏时若继续每次平移缩放都提交 `set_viewport` 递增全局 `revision`，会造成无意义的修订号风暴与额外重放开销。

## 2. 前端同步控制器、画布叠加层与工程门禁

- **同步控制器与三方合并重放**：
  - `CanvasSyncController`（`frontend/src/plugins/drama/canvas/controller.ts:53-469`）已实现框架无关的操作队列（默认 `debounceMs = 450`）、50 步会话级逆向撤销/重做栈（`history.ts`）、`mergeServerSnapshot` / `acceptServerCanvas` / `reconcileServerCanvas` 与 409 自动重放。
  - `replayOpsOnServer`（`frontend/src/plugins/drama/canvas/model.ts:1110-1375`）已支持对非冲突节点/分组/连线/纯音频追加进行无感重放（`canAutoReplay = true`）；仅同一节点的 `text` 或 `settings` 被双方改为不同值、或非纯追加式 `set_timeline` 并发改动时才进入 `CanvasConflictState` 交由用户选择。
- **世界坐标叠加层既有范式**：
  - `frontend/src/plugins/drama/canvas/CanvasCommentPins.tsx:57-92, 158-172` 使用 `@xyflow/react` 的 `<ViewportPortal>` + `useStore((state) => state.transform[2])`（仅订阅 `zoom`，画布平移零重渲染），通过 `scale(1 / Math.max(zoom, 0.2))` 维持恒定视觉尺寸。在线光标层与远端拖拽幽灵/软锁提示可直接沿用该渲染范式。
- **主题、分包与本地代理约束**：
  - **零硬编码色值门禁**：`frontend/src/theme/noHardcodedColors.test.ts` 强制全站组件与 CSS 禁止硬编码色值，所有协作者光标/头像/软锁语义色板必须集中声明于 `frontend/src/theme/palette.ts`（区分亮/暗两套主题）。
  - **懒加载分包隔离**：`frontend/vite.config.ts:29-48` 与既有验收门禁要求 `@xyflow/react` 严格留在懒加载的 `CanvasPage` chunk 中，不污染入口主包或 vendor chunk。
  - **Vite 开发代理 WebSocket 开关**：`frontend/vite.config.ts:12-25` 当前 `/api` 代理配置未设置 `ws: true`，新增 `/api/v1/...` WebSocket 通道时需同步开启 `ws: true` 以支持本地 `vite dev` 调试。

## 3. 认证、第 22 项协作者实时订阅安全契约与毫秒级撤权

- **认证与前端代次守卫**：
  - 登录态统一基于 Cookie `access_token`（兼容 `Authorization: Bearer`），经 `decode_access_token` 解析 `(user_id, token_version)` 并实时比对数据库 `user.token_version` 与 `user.is_active`（`backend/app/core/security.py:18-29, 70-80`、`backend/app/core/deps.py:70-78`）。
  - 前端长连接通过 `watchRequestGeneration`（`frontend/src/api/client.ts:44-48`）监听登出/账号切换，并通过 `useProjectStore.verifyAccess()` / `scopeVersion`（`frontend/src/stores/project.ts:128-160`、`PageScope.tsx:15-38`）完成作品降级（切只读）与撤权（立即卸载画布页）的权威状态刷新。
- **作品协作权限模型**：
  - `project_access.resolve_access`（`backend/app/services/project_access.py:42-120`）判定：`owner` 与 `accepted` 状态 `editor` 具备 `can_edit_content=True`，`viewer` 仅 `can_read=True`；协作者的 `authorization_version` 绑定 `sha256("{project_id}:{actor_id}:{invitation_id}:{revision}")`。
  - 既有第 36 项审片批注（`.trellis/spec/backend/drama.md:247`）限定仅 `owner` 与 `accepted collaborator` 可访问，非成员管理员（即使具有全局 `projects.read`/`projects.edit`）返回 404。
- **既有毫秒级撤权唤醒链路**：
  - `backend/app/api/v1/collaboration.py:44-71, 110-125` 的所有作品协作者邀请、改角色、撤权及接受/拒绝接口在提交后均调用 `engine.notify_collaboration_change(project_id, user_id)`（`backend/app/services/task_engine/engine.py:3622-3626`）。
  - 该调用同时触发本进程 `peer_wakes.member_changed(project_id, actor_id)` 与跨进程 `peer_wakes.collaboration(project_id, actor_id)`（`backend/app/services/task_engine/peer_wake.py:28-55, 117-124`），订阅协程可通过 `engine.peer_wakes.watch_member(project_id, actor_id)` 立即被唤醒并重查数据库。
  - 结合 `backend/app/services/task_engine/peer_stream.py:284-300` 的经验，还需叠加短周期数据库复验（兜底覆盖无通知直接改库、用户改密 `token_version` 递增、管理员停用账号、作品移入回收站、管理员停用 `drama` 插件等非协作接口引发的失权），并在出站消息投递前核验绑定态，确保失权后毫秒级断连且零泄露后续帧。
- **FastAPI WebSocket 路由与 ASGI 中间件关键陷阱**：
  1. `backend/app/main.py:296-298` 通过 `app.include_router(router, prefix="/api/v1", dependencies=[Depends(require_plugin(manifest.id))])` 统一挂载插件路由；而 `require_plugin`（`backend/app/plugins/deps.py:9-12`）依赖 `DbDep` → `get_db(request: Request)`（`backend/app/core/deps.py:29`），因参数注解为 `Request` 而非 `HTTPConnection`，若直接将 `@router.websocket` 挂在带该 `dependencies` 的 `canvas.router` 上，会在 WebSocket 握手期触发依赖解析报错。
  2. **严禁在长连接 WebSocket 生命周期内持久持有数据库 `AsyncSession`**（会耗尽连接池或触发 SQLite 锁竞争）：WebSocket 路由应独立注册或仅在握手鉴权、周期/唤醒重验、写操作执行时使用短生命周期 `async with sessionmaker() as db:` 并在操作后立即归还连接。
  3. 现有纯 ASGI 中间件核查：`PluginScope`（`plugins/deps.py:15-34`）、`RequestWorkerScope`（`request_worker.py:219-231`）、`UploadLimitMiddleware`（`upload_limit.py:31-33`）、`_BackupResponseHeaders`（`main.py:65`）均对 `scope["type"] != "http"` 安全透传，其中 `PluginScope` 仍为 WebSocket 正确绑定了 `use_registry(self.registry)`。

## 4. 第 25 项多进程 / 多实例部署与 Redis 现状

- **依赖现状**：`uvicorn[standard]>=0.30` 已自带 `websockets`（已在 `backend/.venv` 确认可导入）；`backend/pyproject.toml:6-32` 当前尚未声明 `redis` 依赖，`.venv` 中未安装 `redis`。
- **配置与编排现状**：`backend/app/core/config.py`、`.env.example` 与 `docker-compose.multi.yml` 已配置 `UVICORN_WORKERS` 与 `TASK_PEER_*`（同机 UDS / 跨实例私网 TCP），尚未引入 `REDIS_URL`。
- **房间总线抽象方向**：需定义统一的房间广播总线接口（如 `CanvasRoomBus`）：
  - 默认未配置 `REDIS_URL` 时使用零外部依赖的进程内广播实现（`InMemoryCanvasRoomBus`），满足默认单 worker SQLite/PostgreSQL 开箱即用；
  - 配置 `REDIS_URL` 时启用 `redis.asyncio` Pub/Sub（`RedisCanvasRoomBus`），在多 worker / 多实例部署下跨进程同步房间事件（增量变更、瞬态光标/拖拽/软锁、在线状态与权限复验提醒），并与既有 `TASK_PEER` 协作撤权唤醒形成互补保障。

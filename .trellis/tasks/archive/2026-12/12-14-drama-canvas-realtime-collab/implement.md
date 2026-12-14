# 实施计划：画布多人实时协同编辑（WebSocket 增量同步与在线光标）

> 对应需求：[prd.md](./prd.md) · 技术设计：[design.md](./design.md) · 代码库调研：[research/codebase-survey.md](./research/codebase-survey.md)

## 1. 有序实施切片（Slice 1–6）

### Slice 1：后端依赖、部署配置与房间同步总线
- [x] `backend/pyproject.toml` & `backend/uv.lock`：新增 `"redis>=5.0,<6"` 并同步虚拟环境锁文件。
- [x] `backend/app/core/config.py`：在 `Settings` 新增可选字段 `redis_url: str = Field(default="", repr=False)` 及 URL scheme 校验（仅允许空串、`redis://`、`rediss://`、`unix://`，拒绝含控制字符或空白，异常文案不回显密码）。
- [x] `.env.example` & `docker-compose.multi.yml`：补充可选 `REDIS_URL` 配置说明与多实例环境变量透传注释。
- [x] `backend/app/plugins/drama/services/canvas_collab_bus.py` [新增]：
  - 定义 `PresenceEntry` 与 `CanvasRoomBus` 协议；
  - 实现默认零外部依赖的 `InMemoryCanvasRoomBus`；
  - 实现基于 `redis.asyncio` 的 `RedisCanvasRoomBus`（房间按需订阅 `ainovel:drama:canvas:{cid}`、全局控制频道 `ainovel:drama:collab_control`、带 30s 新鲜度校验的 `ainovel:drama:canvas:{cid}:presence` Hash 快照、脱敏错误日志与断线自动重连恢复）。

### Slice 2：后端协同房间管理器、事务提交后发件箱与 WebSocket 安全端点
- [x] `backend/app/plugins/drama/manifest.py`、`backend/app/main.py`：
  - 将 `canvas_ws.router` 加入短剧 `MANIFEST.routers`；
  - `main.py` 按 `APIWebSocketRoute` 拆分挂载插件路由（HTTP 路由保持原 `Depends(require_plugin(manifest.id))`，WebSocket 路由不挂 HTTP `DbDep`），在 `lifespan` 启动与优雅停止 `CanvasCollabManager`，将其注册到 `app.state.canvas_collab` 与 `app.state.sessionmaker.info["canvas_collab"]`，并把 `TaskEngine` 协作重验通知桥接至协同管理器。
- [x] `backend/app/plugins/drama/services/canvas_collab.py` [新增]：
  - 实现 `CanvasCollabManager`：房间连接管理、稳定色槽分配、`user_id` 在线成员聚合、节点软锁生命周期与 30s TTL 自动清理、单帧大小（`<= 256 KiB`）与瞬态坐标/频率护栏；
  - 实现 SQLAlchemy `Session` 的 `after_commit` / `after_rollback` 事务发件箱与 `queue_canvas_broadcast(db, event)` 辅助函数。
- [x] `backend/app/plugins/drama/api/canvas_ws.py` [新增]：
  - 实现 `WS /api/v1/plugins/drama/canvases/{cid}/ws`：Origin CSWSH 防护（`1008`）、短会话鉴权（`drama` 插件启用态、`token_version`/`is_active`、`resolve_access` 仅放行 `owner` 与 `is_collaborator`，非成员与非成员管理员 `4404` 拒连）、`viewer` 仅允许 `ping`（拒绝一切写/光标/软锁上行帧）、运行期结合 `engine.peer_wakes.watch_member` + Bus 控制频道 + 2.0s 周期短会话复核 + 内容帧出站前核验，实现降级 `permission_changed` + `4403` 与撤权/失权零泄露 `4404`/`4401`/`4403` 断连。
- [x] 接入全量画布业务变更广播与 `X-Canvas-Client-Id`：
  - `backend/app/plugins/drama/api/canvas.py` & `services/canvas.py`：`apply_ops` 透传 `client_id` 并入队 `ops_committed`（附带 `stale_map`）；`update_canvas`、`delete_canvas`、`delete_result` 入队 `canvas_changed`；
  - `services/canvas_comments.py`、`services/canvas_media.py`、`services/canvas_storyboard.py`、`agent_tools.py` 及 5 个画布后台任务处理器（`canvas_handler.py`、`canvas_export_handler.py`、`canvas_video_erase_handler.py`、`canvas_video_enhance_handler.py`、`canvas_lip_sync_handler.py`）接入提交后脱敏 `canvas_changed` 广播。

### Slice 3：前端协同协议状态机、`CanvasSyncController` 增量前推与代理配置
- [x] `frontend/vite.config.ts`：为 `server.proxy['/api']` 添加 `ws: true`。
- [x] `frontend/src/theme/palette.ts`：在亮暗双主题 `ChartPalette` 新增 `canvasCollab`（8 组高对比席位配色与连接状态指示色）。
- [x] `frontend/src/plugins/drama/canvas/api.ts`：`applyOps` 经 `CanvasOpsRequest.client_id` 透传页面实例标识防自回声。
- [x] `frontend/src/plugins/drama/canvas/controller.ts`：实现 `applyRemoteOps`（防自回声、`inFlightOps` 在途缓冲、`from_revision === serverCanvas.revision` 内存前推 + `stale_map` 同步 + `replayOpsOnServer` 无感重放、版本缺口触发 `onRevisionGap`）。
- [x] `frontend/src/plugins/drama/canvas/collab.ts` [新增] & `useCanvasCollab.ts` [新增]：
  - 实现框架无关 `CanvasCollabClient`（WS URL 构造、心跳、指数退避重连、`welcome.revision` 幂等对齐、50ms 光标/拖拽节流、在线成员按 `user_id` 聚合、软锁/拖拽预览超时清理、`4401`/`4403`/`4404` 关闭码处置）；
  - 实现 `useCanvasCollab` React Hook（严格限定 `owner || isCollaborator` 启用，绑定 `watchRequestGeneration` 与 `useProjectStore.scopeVersion`/`verifyAccess`，降级立即切只读并重连只读通道，撤权立即停止并刷新撤下无权画面）。
- [x] 前端单元测试：新增 `frontend/src/plugins/drama/canvas/collab.test.ts`，扩展 `controller.test.ts` 覆盖增量前推、在途竞态、缺口回退与冲突兜底。

### Slice 4：前端顶栏在线头像、`<ViewportPortal>` 光标、拖拽预览与节点软锁 UI
- [x] `frontend/src/plugins/drama/canvas/CanvasCollabBar.tsx` [新增]：实现顶栏在线成员头像组（角色与「只读」标识、连接态、悬停展示编辑节点、点击聚焦定位）。
- [x] `frontend/src/plugins/drama/canvas/CanvasCollabCursors.tsx` [新增]：基于 `<ViewportPortal>` 与 `useStore((s) => s.transform[2])` 实现平移零重渲染的平滑光标与用户名铭牌层。
- [x] `frontend/src/plugins/drama/canvas/nodeContext.ts`、`CanvasGraph.tsx`、`CanvasNodes.tsx`、`CanvasNoteNode.tsx`、`CanvasScriptNode.tsx`、`CanvasAudioNode.tsx`、`CanvasStage3DNode.tsx`、`NodeDetails.tsx`、`CanvasPage.tsx`、`canvas.css`：
  - 集成指针光标上报、拖拽/缩放过程 50ms 实时预览上报与远端几何叠加（本地拖拽优先）；
  - 多人在线时拖动结束与连线变更即时冲刷，多人/协作者会话解耦 `onMoveEnd` `set_viewport` 提交；
  - 节点文本输入与详情面板聚焦/失焦上报 `node_focus`，渲染协作者专属色提示性软锁边框与「某某正在编辑」角标（零禁用控件）；
  - 响应 `canvas_changed` 联动刷新画布、任务状态、时间线导出、审片批注及画布删除导航；
  - `canvas.css` 补全亮暗主题与 375px 窄屏样式（零硬编码颜色）。

### Slice 5：全链路自动化测试与工程门禁
- [x] 新增后端专项测试 `backend/tests/test_drama_canvas_realtime_collab.py`，覆盖：
  - 双编辑者实时连接、顶栏在线列表、光标/拖拽预览/软锁转发与断连自动清除；
  - `apply_ops` 提交后广播 `ops_committed`（含 `client_id`、`from_revision -> revision`、`stale_map`）及事务回滚零广播；
  - 旁路变更（画布重命名/删除、审片批注、上传、后台任务状态）实时广播；
  - `viewer` 在线头像可见（带 `role="viewer"`）与上行写/光标/软锁帧全部被拒且零广播；
  - 非作品成员与非成员后台管理员握手返回 `4404`；跨站 `Origin` 握手被 `1008` 拦截；
  - 毫秒级撤权与降级：降级发送 `permission_changed` + `4403`，完全撤权/改密/停用账号/作品回收/停用 `drama` 插件后立即断连且**零泄露后续广播帧**；
  - 双实例 `RedisCanvasRoomBus`（使用内存模拟 Redis Pub/Sub + Hash 替身）：首连 `welcome` 跨实例互见在线状态、跨实例光标与增量同步、跨实例撤权即时踢人。
- [x] 运行全套前后端质量门禁，核查 `@xyflow/react` 懒加载 chunk 隔离与 `noHardcodedColors.test.ts`。

### Slice 6：规范文档与项目文档同步
- [x] 更新 `.trellis/spec/backend/drama.md`（补充无限画布多人实时协同契约章节）。
- [x] 更新 `.trellis/spec/backend/deployment-migrations.md`（补充 `REDIS_URL` 多实例画布协同配置与验证边界）。
- [x] 更新 `.trellis/spec/backend/index.md`、`.trellis/spec/frontend/index.md`、`README.md` 与 `TODOS.md` 第 44 项勾选状态与验收记录。

---

## 2. 验证命令

```powershell
# 1. 后端代码风格与新增协同专项测试
cd backend
uv run ruff check .
uv run pytest tests/test_drama_canvas_realtime_collab.py -v

# 2. 后端关联回归（画布 + 协作 + 插件 + 启动配置）
uv run pytest tests/test_drama_canvas_*.py tests/test_collaboration*.py tests/test_plugin*.py tests/test_config*.py -v

# 3. 后端全量 SQLite 回归门禁
uv run ruff check .
uv run pytest -n 4 --dist loadfile --durations=20

# 4. 前端全量质量门禁（lint + build + Vitest 含 noHardcodedColors）
cd ..\frontend
npm run lint
npm run build
npm test

# 5. 前端懒加载分包隔离检查（确认 react-flow__ 仅出现在画布与关系图懒加载 chunk 中，不进入 index 主包）
Select-String -Path dist\assets\*.js -Pattern 'react-flow__' -List | Select-Object Filename
```

---

## 3. 高风险文件与回滚检查点

1. **`backend/app/main.py` 与 `backend/app/plugins/manifest.py`**：新增 `ws_routers` 挂载及 `lifespan` 中的 `canvas_collab` 启停顺序须确保测试 fixture（不触发 lifespan 时懒初始化）与生产启动均不泄漏任务或连接。
2. **`backend/app/plugins/drama/services/canvas_collab.py`（SQLAlchemy Session 事件钩子）**：监听器挂载须幂等（避免 `create_app()` 多次调用重复注册导致重复广播），且须在 `after_commit` / `after_rollback` 彻底清空 `outbox`。
3. **`backend/app/plugins/drama/api/canvas_ws.py`（撤权零泄露与 SQLite 锁竞争）**：周期复核与发前核验须只开短只读会话，严禁在 WebSocket 任务中持长事务阻塞 SQLite 写入；必须在发包临界区验证失权后立即停止冲刷。
4. **`frontend/src/plugins/drama/canvas/controller.ts`**：`applyRemoteOps` 与 `flush()` 并发竞态是最易引入状态错位的位置，必须通过 `controller.test.ts` 锁死「在途请求期间到达远端增量 → 正确缓冲并在返回后对账」不变量。
5. **`frontend/src/theme/palette.ts` 与 `canvas.css`**：必须通过 `noHardcodedColors.test.ts` 零豁免检查，且不得将 `@xyflow/react` 静态导入泄露至入口包。

---

## 4. 进入 Phase 2 前置检查清单

- [x] `prd.md` 已完成无损收敛（无未决 Open Questions，所有 `file:line` 锚点与需求-验收映射齐全）
- [x] `design.md` 已明确接口边界、WebSocket 协议、安全关闭码矩阵、Redis 总线与前端合并状态机
- [x] `implement.md` 已拆解有序薄切片、验证命令与高风险回滚点
- [x] `implement.jsonl` 与 `check.jsonl` 已填充真实规范与调研条目并通过 `task.py validate`
- [x] 用户明确批准最终规划摘要后，再执行 `task.py start` 进入实施阶段

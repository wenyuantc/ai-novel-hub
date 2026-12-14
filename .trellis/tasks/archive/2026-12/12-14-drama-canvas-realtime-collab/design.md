# 技术设计：画布多人实时协同编辑（WebSocket 增量同步与在线光标）

> 对应需求：[prd.md](./prd.md) · 代码库调研：[research/codebase-survey.md](./research/codebase-survey.md)

## 1. 架构总览与文件改动边界

本方案坚持**零数据库表结构迁移**（保持 Alembic `0099` 与单书备份 `v28` 不变），以关系表 + `DramaCanvas.revision` 为唯一持久权威源，通过独立挂载的插件 WebSocket 房间、SQLAlchemy 事务提交后发件箱（Outbox）、可插拔房间广播总线（进程内内存 / Redis Pub/Sub）与前端无头协同状态机实现端到端低延迟协同与毫秒级安全撤权。

```text
backend/
├── pyproject.toml                                         [扩展] 新增 "redis>=5.0,<6" 异步客户端依赖
├── uv.lock                                                [同步] 锁定 redis 依赖版本
├── app/
│   ├── core/config.py                                     [扩展] Settings 新增可选脱敏字段 redis_url 及 scheme 校验
│   ├── main.py                                            [扩展] 拆分挂载 manifest.routers 中的 APIRoute 与 APIWebSocketRoute；
│   │                                                             lifespan 启停 CanvasCollabManager，注入 app.state.canvas_collab
│   │                                                             与 sessionmaker.info["canvas_collab"]，桥接协作变更唤醒
│   ├── plugins/
│   │   └── drama/
│   │       ├── manifest.py                                [扩展] 将 canvas_ws.router 加入 MANIFEST.routers
│   │       ├── canvas_schemas.py                          [扩展] CanvasOpsRequest 新增可选字段 client_id（防自回声）
│   │       ├── api/
│   │       │   ├── canvas.py                              [保持] 通过 CanvasOpsRequest.client_id 透传发起客户端标识
│   │       │   └── canvas_ws.py                           [新增] WS /api/v1/plugins/drama/canvases/{cid}/ws（Origin CSWSH 防护、
│   │       │                                                     短会话鉴权、只读查看者拦截、watch_member+周期+发前核验与撤权断连）
│   │       ├── services/
│   │       │   ├── canvas_collab_bus.py                   [新增] CanvasRoomBus 协议、InMemoryCanvasRoomBus、RedisCanvasRoomBus
│   │       │   ├── canvas_collab.py                       [新增] CanvasCollabManager、房间席位/软锁/节流护栏、
│   │       │   │                                                 SQLAlchemy Session after_commit/after_rollback 发件箱
│   │       │   ├── canvas.py                              [扩展] apply_ops/update_canvas/delete_canvas/delete_result 入队广播
│   │       │   ├── canvas_comments.py                     [扩展] 批注增改删入队 canvas_changed(reason="comments")
│   │       │   ├── canvas_media.py                        [扩展] 上传/3D渲染/复制/抽帧入队 canvas_changed
│   │       │   └── canvas_storyboard.py                   [扩展] 剧本分镜/宫格生图/切图/扩镜入队 canvas_changed
│   │       ├── agent_tools.py                             [扩展] 智能体提案写画布入队 canvas_changed
│   │       └── canvas*_handler.py (5 个处理器)             [扩展] 受理与终态落库入队脱敏 canvas_changed(reason="task")
└── tests/
    └── test_drama_canvas_realtime_collab.py               [新增] WebSocket 协议、增量同步、软锁、CSWSH、撤权/降级零泄露、
                                                                  断网重连及双实例 Redis 总线专项测试

frontend/
├── vite.config.ts                                         [扩展] server.proxy['/api'] 补充 ws: true
└── src/
    ├── theme/palette.ts                                   [扩展] 新增亮暗双主题 canvasCollab（8 席位色板 + 在线状态色）
    └── plugins/drama/canvas/
        ├── api.ts                                         [扩展] 写请求附带页面实例 X-Canvas-Client-Id
        ├── controller.ts                                  [扩展] 新增 applyRemoteOps（client_id 防回声、inFlight 缓冲、
        │                                                         revision 前推 + replayOpsOnServer 无感重放 + 缺口回调）
        ├── controller.test.ts                             [扩展] 补齐远端增量前推、在途竞态、缺口回退与同字段冲突单测
        ├── collab.ts                                      [新增] 框架无关 WebSocket 客户端、退避重连、50ms 瞬态节流、
        │                                                         成员去重聚合、拖拽/软锁超时清理与关闭码状态机
        ├── collab.test.ts                                 [新增] collab.ts 状态机、节流、降级/撤权与重连幂等单测
        ├── useCanvasCollab.ts                             [新增] React 生命周期 Hook（仅 owner||isCollaborator 启用，
        │                                                         绑定 watchRequestGeneration 与 useProjectStore.verifyAccess）
        ├── CanvasCollabBar.tsx                            [新增] 顶栏在线协作者头像组（角色/只读标识、连接态、点击聚焦）
        ├── CanvasCollabCursors.tsx                        [新增] <ViewportPortal> 仅订阅 zoom 的平滑光标与铭牌层
        ├── CanvasGraph.tsx                                [扩展] 指针坐标上报、50ms 拖拽/缩放预览上报与远端预览叠加、
        │                                                         接入 CanvasCollabCursors 与节点软锁映射
        ├── CanvasNodes.tsx / CanvasNoteNode.tsx /
        │   CanvasScriptNode.tsx / CanvasAudioNode.tsx /
        │   CanvasStage3DNode.tsx / NodeDetails.tsx        [扩展] 聚焦/失焦上报 node_focus；展示提示性软锁高亮边框与角标
        ├── CanvasPage.tsx                                 [扩展] 集成 useCanvasCollab、CanvasCollabBar、拖拽/连线即时冲刷、
        │                                                         多人/协作者视口 set_viewport 解耦、旁路事件联动刷新与删除导航
        └── canvas.css                                     [扩展] 协作者头像、光标、软锁与窄屏响应式样式（零硬编码颜色）

根目录与部署配置:
├── .env.example                                           [扩展] 补充可选 REDIS_URL 说明
├── docker-compose.multi.yml                               [扩展] 补充可选 REDIS_URL 传递与注释说明
└── README.md / TODOS.md / .trellis/spec/**                [同步] 更新功能说明、第 44 项验收记录与后端/前端规范
```

---

## 2. 后端核心设计

### 2.1 插件 WebSocket 挂载与零持久连接池占用

- `backend/app/main.py:296-298` 对 `manifest.routers` 附加了 `dependencies=[Depends(require_plugin(manifest.id))]`，其底层 `DbDep` 依赖 `Request`（不兼容 `WebSocket`）且会在长连接期间占用连接池会话。
- 在 `main.py` 挂载插件路由时按 `isinstance(route, APIWebSocketRoute)` 自动拆分为 HTTP 路由（保持原 `Depends(require_plugin(manifest.id))`）与 WebSocket 路由（不挂 HTTP `DbDep`），无需新增 `PluginManifest` 字段，保持插件清单文档一致性门禁零破坏：
  ```python
  for manifest in registry.all():
      dep = [Depends(require_plugin(manifest.id))]
      for router in manifest.routers:
          http_only, ws_only = APIRouter(), APIRouter()
          for route in router.routes:
              (ws_only if isinstance(route, APIWebSocketRoute) else http_only).routes.append(route)
          if http_only.routes:
              app.include_router(http_only, prefix="/api/v1", dependencies=dep)
          if ws_only.routes:
              app.include_router(ws_only, prefix="/api/v1")
  ```
- `canvas_ws.py` 不声明路由级 `DbDep`，所有数据库读取均通过 `websocket.app.state.sessionmaker()` 开启短生命周期事务并在 `async with` 退出后立即归还连接池。

### 2.2 握手安全、准入校验与毫秒级撤权零泄露

#### 2.2.1 握手阶段（`accept()` 之前校验 Origin，建连即核验身份与成员资格）

1. **CSWSH Origin 防护**：若请求头包含 `Origin` 且认证来源为 Cookie（未传 `Authorization: Bearer`），核对 `Origin` 的 `(scheme, hostname, port)` 是否匹配当前请求 `Host` / `X-Forwarded-Host`、`settings.public_base_url` 或 `settings.cors_origin_list` 之一；不匹配则直接以 `1008`（Policy Violation）拒连。
2. **短会话身份与准入核验**：开启 `async with sessionmaker() as db:`：
   - 核验 `require_enabled(db, "drama")`（未启用 → `4403`, `plugin_disabled`）；
   - 提取 `access_token` Cookie 或 `Bearer` Token，经 `decode_access_token` 解析 `(user_id, token_version)` 并查询 `User`，核验 `user.is_active` 与 `user.token_version == decoded_ver`（失败 → `4401`, `unauthorized`）；
   - 联表查询 `DramaCanvas` + `DramaSeries` 得到 `(series_id, project_id, revision)`，调用 `project_access.resolve_access(db, user.id, project_id, for_update=False)`；
   - **成员准入边界（D2）**：`if access.role != "owner" and not access.is_collaborator:` → 关闭 `4404`（`not_found`），确保非成员与非成员后台管理员无法连接且不暴露画布存在性；
   - 构建不可变绑定 `CanvasMemberBinding(connection_id, client_id, canvas_id, series_id, project_id, user_id, username, token_version, role, can_edit, authorization_version)`，随后立即释放 `db` 会话。

#### 2.2.2 运行期毫秒级撤权与零泄露保证

每个活动 WebSocket 连接运行三路并发协作协程（收包循环、发包循环、权限监视协程）：

1. **三路失权触发源**：
   - **本机与 `TASK_PEER` 实时唤醒**：协作者注册 `engine.peer_wakes.watch_member(project_id, user_id)`；`main.py` 同时将 `TaskEngine.notify_collaboration_change` 桥接至 `canvas_collab.notify_member_change(project_id, user_id)`。
   - **Redis 跨实例控制通道**：当配置 `REDIS_URL` 时，`notify_member_change` 额外向 `ainovel:drama:collab_control` 发布 `{kind: "member_recheck", project_id, user_id}`，使未配置 `TASK_PEER` 的多实例也能毫秒级唤醒。
   - **兜底周期短复核（2.0s）**：定时执行一次短生命周期只读查询，覆盖直接改库、用户改密（`token_version` 递增）、管理员停用账号、作品移入回收站、停用 `drama` 插件或画布被删。
2. **内容帧出站前门禁（零泄露核心）**：
   - 对于协作者（`binding.role != "owner"`），每当发包循环准备写出权威内容帧（`ops_committed` / `canvas_changed`）前，若距离上次核验已发生任意唤醒或尚未针对本次投递复验，先执行短只读 `_verify_binding(sessionmaker, binding)`；只有核验仍与原 `(token_version, role, authorization_version)` 一致才真正写出帧字节，否则立即丢弃待发帧并转入断连分支，保证**失权后零泄露后续帧**。
3. **分级关闭码矩阵**：

| 场景 | 下发控制帧 | WS Close Code | `reason` | 前端行为 |
| --- | --- | --- | --- | --- |
| 未登录 / Token 过期 / 改密停用 | 无 | `4401` | `unauthorized` | 停止重连，触发全局未登录态刷新 |
| 编辑者被降级为 `viewer` | `{type: "permission_changed", reason: "role_downgraded", role: "viewer", can_edit: false}` | `4403` | `role_downgraded` | 停止本地写冲刷、提示权限变更为只读、调用 `useProjectStore.verifyAccess()` 切换只读界面并以 `viewer` 重连 |
| `drama` 插件被停用 | 无 | `4403` | `plugin_disabled` | 停止重连，触发全局插件停用处理器 |
| 协作被撤权 / 作品回收 / 画布不存在 / 非成员管理员 | 无 | `4404` | `access_revoked` / `not_found` | 停止重连，调用 `useProjectStore.verifyAccess()` 卸载无权画布 |
| 非法跨站 `Origin` | 无 | `1008` | `origin_not_allowed` | 握手阶段拒绝，不建立会话 |

### 2.3 SQLAlchemy 提交后发件箱（Post-Commit Outbox）

为避免画布在事务回滚时发出幻影广播、同时统一覆盖 HTTP `/ops`、旁路端点、AI 智能体提案与后台任务处理器：

- `main.py` 将 `canvas_collab` 写入 `sessionmaker.configure(info={"canvas_collab": canvas_collab})`。
- `canvas_collab.py` 在模块初始化时以幂等方式注册 SQLAlchemy `Session` 监听器：
  - `queue_canvas_broadcast(db: AsyncSession, event: CanvasBroadcastEvent)` 将事件追加至 `db.sync_session.info.setdefault("_canvas_collab_outbox", [])`。
  - `after_commit(session)`：取出并清空 `_canvas_collab_outbox`，通过 `asyncio.get_running_loop().create_task(manager.publish_committed(events))` 异步发布（若广播异常仅记录脱敏告警日志，绝不反向影响已提交业务）。
  - `after_rollback(session)`：直接清空 `_canvas_collab_outbox`，零泄露未提交改动。
- **全量变更广播源清单**：
  - `services/canvas.py:apply_ops` → `ops_committed`（含 `from_revision`、`revision`、`actor_id`、`actor_name`、`client_id`、`ops`、`stale_map`）；
  - `services/canvas.py:update_canvas` → `canvas_changed(reason="canvas_meta", name=canvas.name)`；
  - `services/canvas.py:delete_canvas` → `canvas_changed(reason="deleted")`；
  - `services/canvas.py:delete_result` → `canvas_changed(reason="result", node_ids=[node.id])`；
  - `services/canvas_comments.py`（创建/回复/解决/删除）→ `canvas_changed(reason="comments")`；
  - `services/canvas_media.py` & `services/canvas_storyboard.py`（上传、3D 渲染、复制、抽帧、剧本分镜、宫格生图/切图/扩镜）→ `canvas_changed(reason="structure"|"result")`；
  - `agent_tools.py`（提案确认写画布/时间线）→ 复用 `apply_ops` 或显式 `queue_canvas_broadcast(db, canvas_changed(reason="structure"))`；
  - 5 个画布后台任务处理器（`canvas_handler` / `canvas_export_handler` / `canvas_video_erase_handler` / `canvas_video_enhance_handler` / `canvas_lip_sync_handler`）→ 受理与终态提交时 `queue_canvas_broadcast(db, canvas_changed(reason="task", node_ids=[...], task={id, kind, status}))`（仅公开状态元数据，绝不含提示词或凭据）。

### 2.4 房间同步总线（`InMemoryCanvasRoomBus` 与 `RedisCanvasRoomBus`）

```python
class CanvasRoomBus(Protocol):
    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    async def join_room(self, canvas_id: int, entry: PresenceEntry) -> list[PresenceEntry]: ...
    async def update_presence(self, canvas_id: int, entry: PresenceEntry) -> None: ...
    async def leave_room(self, canvas_id: int, connection_id: str) -> None: ...
    async def list_presence(self, canvas_id: int) -> list[PresenceEntry]: ...
    async def publish_room(self, canvas_id: int, envelope: dict[str, Any]) -> None: ...
    async def publish_member_recheck(self, project_id: int, user_id: int) -> None: ...
```

- **`InMemoryCanvasRoomBus`（默认 `REDIS_URL=""`）**：进程内字典维护每房间连接集合与 `PresenceEntry`（含 `connection_id`、`user_id`、`username`、`role`、`color_index`、`focus_node_id`、`focus_field`、`updated_at`），直接回调本进程订阅者，零外部依赖。
- **`RedisCanvasRoomBus`（配置 `REDIS_URL` 时启用）**：
  - 房间事件频道：`ainovel:drama:canvas:{canvas_id}`；全局权限唤醒频道：`ainovel:drama:collab_control`；
  - 房间在线与软锁快照 Hash：`ainovel:drama:canvas:{canvas_id}:presence`（field = `connection_id`，value = JSON 含 `updated_at` 与 `focus_node_id`/`focus_field`，TTL 刷新 60s，读取时过滤 `now - updated_at > 30s` 的失联进程僵尸项并惰性 `HDEL`）；
  - 每条跨实例 Pub/Sub 消息附带 `origin_instance_id`，接收端可按需跳过本地已直接投递的事件或统一由总线路由，避免重复投递；
  - 后台监听循环具备断线退避重连能力：Redis 重连后自动重新 `SUBSCRIBE` 当前活跃房间并重新写入本机所有活动连接的 Presence Hash，不踢断前端 WebSocket。
- **配置与脱敏**：`Settings.redis_url: str = Field(default="", repr=False)` 校验合法 `redis://` / `rediss://` / `unix://` scheme，异常与日志中只记录 `error_type` 或脱敏后的 `host:port`，绝不打印 Redis 密码。

---

## 3. WebSocket 帧协议与核心交互时序

### 3.1 帧格式规范（JSON，单帧 `<= 256 KiB`）

**Client → Server**：
- `{"type": "ping"}`（所有成员含 `viewer` 允许）
- `{"type": "cursor", "x": float | null, "y": float | null}`（仅 `can_edit`，坐标有限且 `|coord| <= 1_000_000`，客户端 50ms 节流、服务端 20ms/帧防洪）
- `{"type": "drag_preview", "nodes": [{"id": str, "x": float, "y": float, "width"?: float, "height"?: float}], "groups": [...]}`（仅 `can_edit`，每帧最多 200 项，空数组表示清除预览）
- `{"type": "node_focus", "node_id": str | null, "field"?: str | null}`（仅 `can_edit`，进入/离开节点编辑时上报提示性软锁）

**Server → Client**：
- `{"type": "pong", "ts": int}`
- `{"type": "welcome", "connection_id": str, "canvas_id": int, "revision": int, "role": "owner"|"editor"|"viewer", "can_edit": bool, "color_index": int, "members": [...], "locks": {...}}`
- `{"type": "presence_sync", "members": [...], "locks": {...}}`
- `{"type": "cursor_moved", "connection_id": str, "user_id": int, "username": str, "color_index": int, "x": float | null, "y": float | null}`
- `{"type": "drag_preview", "connection_id": str, "user_id": int, "username": str, "color_index": int, "nodes": [...], "groups": [...]}`
- `{"type": "ops_committed", "canvas_id": int, "from_revision": int, "revision": int, "actor_id": int, "actor_name": str, "client_id": str | null, "ops": [...], "stale_map": {...}}`
- `{"type": "canvas_changed", "canvas_id": int, "revision": int, "reason": "canvas_meta"|"structure"|"result"|"task"|"comments"|"deleted", "actor_id": int | null, "client_id": str | null, "node_ids": [...], "name"?: str, "task"?: {...}}`
- `{"type": "permission_changed", "reason": "role_downgraded", "role": "viewer", "can_edit": false}`
- `{"type": "error", "code": str, "detail": str}`

### 3.2 实时同步与毫秒级撤权时序

```mermaid
sequenceDiagram
    participant A as 编辑者 A (浏览器)
    participant API as FastAPI + Outbox
    participant Bus as CanvasRoomBus (内存/Redis)
    participant B as 编辑者 B (浏览器)

    A->>API: WS drag_preview (50ms 节流)
    API->>Bus: publish_room(drag_preview)
    Bus-->>B: drag_preview (<100ms 叠加预览位置)

    A->>API: POST /canvases/{cid}/ops (X-Canvas-Client-Id: A)
    API->>API: apply_ops 原子提交 revision N->N+1
    API->>Bus: after_commit -> publish_room(ops_committed)
    API-->>A: 200 CanvasDetailOut (revision N+1)
    Bus-->>B: 复验 B 权限 -> ops_committed (N->N+1)
    B->>B: applyRemoteOps 前推 serverCanvas + 无感重放 pendingOps

    Note over API,B: 作者在另一窗口将 B 降级为 viewer 或撤销权限
    API->>Bus: notify_collaboration_change -> watch_member + collab_control
    Bus-->>API: 立即唤醒 B 的 WS 权限监视协程
    API->>API: 短会话重查 resolve_access (发现降级/撤权)
    API-->>B: 降级发 permission_changed + close(4403) / 撤权直接 close(4404)
    B->>B: verifyAccess() -> 切只读重连或立即卸载画布（零泄露后续帧）
```

---

## 4. 前端核心设计

### 4.1 `CanvasSyncController.applyRemoteOps` 与竞态防护

在 `frontend/src/plugins/drama/canvas/controller.ts` 中新增 `applyRemoteOps(event, { localClientId, onRevisionGap })`：
1. **防自回声**：若 `event.client_id && event.client_id === localClientId`，直接忽略（由本端 `POST /ops` 响应结算，避免重复更新）。
2. **过期去重**：若 `event.revision <= this.serverCanvas.revision`，直接忽略。
3. **在途请求竞态缓冲**：若 `this.inFlightOps.length > 0`，将 `event` 暂存到 `bufferedRemoteEvents`；待本端 `flush()` 的 Promise 返回（成功或 409 重放完成）后再按序号排空处理，绝不在 HTTP 请求在途中篡改 `baseBeforeFlush`。
4. **连续增量前推与自动重放**：
   - 当 `event.from_revision === this.serverCanvas.revision`：
     - 基于 `applyOpsLocally(this.serverCanvas, event.ops, this.sources)` 计算 `nextServer`（并忽略远端 `set_viewport` 对本地视口的影响，覆写 `revision = event.revision` 与 `stale_map`）；
     - 若 `this.pendingOps.length === 0` 且 `this.conflict === null`：`this.serverCanvas = nextServer; this.localCanvas = nextServer; this.emit()`（零 HTTP 请求）；
     - 若有本地未提交 `pendingOps`：运行 `replayOpsOnServer(nextServer, this.pendingOps, prevServer, this.sources, this.limits)`：
       - `replay.canAutoReplay === true`：无感更新 `this.serverCanvas = nextServer`、`this.pendingOps = replay.validOps`、`this.recomputeLocal()`，不弹 409 冲突横幅；
       - `replay.canAutoReplay === false`：无缝转入 `CanvasConflictState`，完整保留本地草稿供用户抉择。
   - 当 `event.from_revision > this.serverCanvas.revision`（存在版本缺口）：立即调用 `onRevisionGap()` 触发 `refreshFromServerAsync()` 拉取完整画布快照执行 `mergeServerSnapshot`，保证最终幂等一致。

### 4.2 多人视口解耦与低延迟冲刷策略

- **视口解耦**：`CanvasPage.tsx` 的 `handleViewportCommit` 仅在「作品作者且当前房间无其他在线成员（`onlineMembers.length <= 1`）」时才入队 `set_viewport`；多人协同或协作者会话下仅在组件内维护本地视口（不触发 `POST /ops` 与 `revision += 1`）。
- **低延迟冲刷**：多人在线时，拖动结束（`onCommitPositions`）、调整尺寸结束（`handleResizeNode`）与连线增改删（`onConnectEdge` / `onReconnectEdge` / `onDeleteEdge`）以 `{ immediate: true }` 立即提交，配合拖动过程 50ms 瞬态 `drag_preview`，确保对方 300ms 内看到流畅移动与最终落库状态；连续文本输入维持防抖合批，避免每键一请求。

### 4.3 在线感知 UI 与主题配色契约

- **`frontend/src/theme/palette.ts`**：在 `ChartPalette` 新增 `canvasCollab`（亮暗双主题各 8 组高辨识席位色 `seats[0..7]` 及连接状态点色 `connected / reconnecting / offline`），所有新增组件与 `canvas.css` 仅通过 `usePalette()` 与内联 CSS 自定义属性消费色值，零硬编码字面量，严格通过 `noHardcodedColors.test.ts`。
- **`CanvasCollabBar.tsx`**：置于画布顶栏右侧状态区，展示在线成员头像组（自己排首位或明确标注「我」，其余成员按角色与席位色展示；`viewer` 显式展示「只读」角标；超 5 人折叠为 `+N` 气泡）；悬停显示角色及当前正在编辑的节点标题，点击活跃成员调用 `graphHandleRef.current.focusPoint(...)` 或 `focusNode(...)` 快速定位。
- **`CanvasCollabCursors.tsx`**：挂载于 `<ReactFlow>` 内部 `<ViewportPortal>`，仿照 `CanvasCommentPins.tsx` 仅订阅 `zoom = useStore((s) => s.transform[2])`，使用 `translate3d(x, y, 0) scale(1 / Math.max(zoom, 0.2))` 与短时 CSS `transition: transform 70ms linear` 实现平滑无抖动光标。
- **提示性软锁展示**：通过 `CanvasNodeActionContext` 向各节点卡片与 `NodeDetails` 透传 `nodeSoftLocks: Readonly<Record<string, CanvasSoftLockInfo[]>>` 与 `onNodeFocusChange(nodeId, field)`；被他人聚焦的节点外框叠加 `--collab-lock-color` 柔和边框与右上角「某某正在编辑」胶囊提示，不禁用任何输入控件。

---

## 5. 兼容性、权衡与运维回滚

- **向后兼容与零迁移**：不改动数据库表结构与单书备份 `v28`；不改动现有 HTTP `/ops` 请求/响应契约（新增请求头 `X-Canvas-Client-Id` 完全可选）。
- **优雅降级**：若部署层反向代理未开启 WebSocket 转发或网络受限，`useCanvasCollab` 在连接失败时仅在顶栏显示轻量「离线/重连中」状态指示，不弹出干扰错误窗，既有 HTTP `POST /ops` + 409 三方重放完整可用。
- **回滚策略**：前端单开关停用 `useCanvasCollab` 或后端移除 `ws_routers` 即可无损回滚至原有 HTTP 乐观锁模式，无任何数据库降级风险。
- **验证边界说明**：多实例 Redis Pub/Sub 将在自动化测试中使用独立双管理器 + 模拟 Redis Pub/Sub/Hash 替身完成端到端契约验收；真实外部 Redis 集群网络分区演练与真实多浏览器手工视觉走查在交付验收记录中如实标注。

# 画布多人实时协同编辑（WebSocket 增量同步与在线光标）

> 来源：[TODOS.md 第 44 项](../../../TODOS.md#44-画布多人实时协同编辑websocket-增量同步与在线光标p3) · 代码库调研：[research/codebase-survey.md](./research/codebase-survey.md)

## 1. 目标与用户价值

在短剧无限创作画布既有「`revision` 乐观锁 + 409 冲突重放/合并」防丢数据机制的基础上，补齐房间级多人实时同屏协同、在线状态与软锁感知、毫秒级权限安全闭环及多实例横向扩展能力：

1. **低延迟同屏同步**：多名协作者同时打开同一张短剧画布时，节点/分组拖拽与缩放、连线变更、文本与参数编辑、时间线改动、旁路媒体/智能体操作及后台任务与审片批注状态均实时同步到所有在线成员，避免频繁触发乐观锁 409 冲突提示。
2. **在线协同感知与幂等恢复**：画布顶栏展示当前在线协作者头像（区分角色与只读状态），画布内实时渲染他人世界坐标光标、拖拽实时预览与正在编辑节点的提示性软锁高亮；断网恢复后自动退避重连并与服务端 `revision` 幂等对齐。
3. **复用第 22 项实时订阅安全契约**：建连、收发与消息转发全程核验登录态与作品协作身份；非成员与非成员管理员拒绝接入；查看者仅接收只读广播；作者撤权或降级为查看者后毫秒级强制断连且零泄露后续帧，前端即时切换为只读模式或卸载无权画布。
4. **兼容第 25 项多进程 / 多实例部署模型**：单实例默认使用零外部依赖的进程内内存广播，多进程 / 多实例可配置 `REDIS_URL` 启用 Redis Pub/Sub 作为房间状态同步总线。

## 2. 已核实的代码库基线

完整调研见 [research/codebase-survey.md](./research/codebase-survey.md)，关键工程约束与锚点如下：

- **持久化与变更入口**：当前最新迁移为 `backend/alembic/versions/0099_ai_config_video_tool.py`（`APP_SCHEMA = "0099"`，单书备份 `v28`）。画布状态持久化于 6 张关系表，批量结构/内容写入入口为 `POST /api/v1/plugins/drama/canvases/{cid}/ops`（`backend/app/plugins/drama/api/canvas.py:133-136`、`backend/app/plugins/drama/services/canvas.py:709-972`），支持 12 种 `CanvasOp` 并原子递增 `DramaCanvas.revision`。此外存在重命名、删除、复制、抽帧、剧本分镜、宫格生图/切图/扩镜、3D 渲染、图像精修、角色三视图、视频擦除/增强/对口型、11 个 `drama_canvas_*` 智能体提案确认、后台任务状态流转、本地媒体上传、删除结果与审片批注等旁路变更入口。
- **视口写放大点**：当前 `frontend/src/plugins/drama/canvas/CanvasGraph.tsx:915-938`（`onMoveEnd`）与 `CanvasPage.tsx:802-811` 每次平移缩放结束都会入队 `set_viewport` 递增全局 `revision`；`<ReactFlow defaultViewport={canvas.viewport}>`（`CanvasGraph.tsx:1188`）仅首次挂载时读取视口。
- **前端控制器、叠加层与门禁**：`CanvasSyncController`（`frontend/src/plugins/drama/canvas/controller.ts:53-469`）与 `replayOpsOnServer`（`model.ts:1110-1375`）已支持防抖队列、50 步逆向撤销/重做与跨节点三方自动重放；`CanvasCommentPins.tsx:57-92, 158-172` 确立了 `<ViewportPortal>` + 仅订阅 `zoom` 的零平移重渲染世界坐标叠加层范式；`frontend/vite.config.ts:12-25` 当前 `/api` 代理尚未开启 `ws: true`；全站强制执行 `noHardcodedColors.test.ts`（所有颜色仅定义于 `frontend/src/theme/palette.ts`）与 `@xyflow/react` 懒加载 chunk 隔离。
- **认证、权限与撤权唤醒**：Web 会话通过 Cookie `access_token`（或 `Bearer`）经 `decode_access_token` 核验 `(user_id, token_version)` 与 `is_active`（`backend/app/core/security.py:18-29, 70-80`、`deps.py:70-78`）；作品访问经 `project_access.resolve_access`（`backend/app/services/project_access.py:42-120`）判定，第 36 项审片批注（`canvas_comments.py:44`、`useCanvasComments.ts:33`）将成员协作严格限定在 `owner` 与已接受邀请的协作者；全部作品协作写接口（`backend/app/api/v1/collaboration.py:44-71, 110-125`）提交后均调用 `engine.notify_collaboration_change(project_id, user_id)` 驱动本机与跨进程 `peer_wakes.watch_member`（`engine.py:3622-3626`、`peer_wake.py:28-55`）。
- **WebSocket 挂载与依赖约束**：`backend/app/main.py:296-298` 通过 `dependencies=[Depends(require_plugin(manifest.id))]` 挂载插件路由，而 `require_plugin` → `DbDep` 依赖 `Request`（非 `HTTPConnection`）且会在请求周期持有连接池 `AsyncSession`，因此 WebSocket 路由须独立挂载并在握手、复核、写入时仅使用短生命周期 `sessionmaker()`；`backend/pyproject.toml:6-32` 已随 `uvicorn[standard]` 具备 `websockets`，需新增 `redis` 异步客户端依赖。

## 3. 已确认的核心产品与架构决策

- **D1. 服务端 `revision` 权威 + WebSocket 双层同步 + 提示性软锁（零数据库迁移）**：
  - 保留现有 6 张关系表与整数 `DramaCanvas.revision` 作为唯一持久权威源（不引入 CRDT，零 Alembic 迁移，保持 `APP_SCHEMA = "0099"` 与单书备份 `v28`，无缝兼容全部 AI 导演工具与旁路接口）。
  - **瞬态感知层**（不落库、不涨 `revision`，约 50ms 节流）：转发在线光标世界坐标、节点/分组拖拽与缩放实时预览、节点聚焦状态。
  - **持久增量层**（事务提交后触发）：实时广播 `ops_committed` / `canvas_changed`，客户端即时前推 `serverCanvas` 并对非冲突本地 `pendingOps` 无感重放；同时在多人在线或非作者会话下解耦个人平移/缩放 `set_viewport` 对全局 `revision` 的高频递增。
  - **提示性软锁（Advisory Soft-Lock）**：编辑者聚焦编辑某节点或打开该节点详情时，向其他成员展示协作者专属色高亮边框与「某某正在编辑」角标，但不硬性禁用他人编辑控件；若双方仍同时将同一节点的同一文本/参数字段改为不同值，由既有三方冲突面板兜底保证零丢稿。
- **D2. 房间成员准入与查看者在线只读契约**：
  - 协同房间准入与第 36 项审片批注一致，**仅向作品 `owner` 与已接受邀请的协作者（`editor` / `viewer`）开放**；非作品成员（含非成员后台管理员）服务端拒绝握手、前端不发起建连，不暴露在在线成员头像栏中。
  - 查看者（`viewer`）加入房间后**显示在顶栏在线头像组并标注「只读」角标**，严格仅接收下行广播；服务端拒绝查看者除心跳 `ping` 外的一切上行帧，不广播查看者光标、拖拽与软锁。
- **D3. 可选 `REDIS_URL` 多实例总线与单任务交付**：
  - 新增可选环境变量 `REDIS_URL`：留空时使用零外部依赖的进程内广播 `InMemoryCanvasRoomBus`；配置后启用基于 `redis.asyncio` Pub/Sub + 在线成员 Hash TTL 快照的 `RedisCanvasRoomBus`，并与既有 `TASK_PEER` 成员变更唤醒双通道协同。
  - 采用单一内聚任务 `12-14-drama-canvas-realtime-collab` 端到端交付前后端协议与集成验证。

## 4. 功能需求规格

### R1. 画布房间级 WebSocket 端点与双层增量同步
- 新增画布协同 WebSocket 端点 `WS /api/v1/plugins/drama/canvases/{cid}/ws`（支持 `client_id` 标识单页实例），握手成功后下发 `welcome`（含 `connection_id`、当前 `revision`、本人角色与权限、在线成员列表及活跃节点软锁）。
- **瞬态帧转发**：编辑者/作者上行 `cursor`、`drag_preview`（拖拽/缩放中的节点与分组实时几何）、`node_focus`（当前聚焦节点与字段），服务端校验有限坐标与载荷上限（单帧 `<= 256 KiB`）并限速广播至同房间其他成员；断开连接或超时（拖拽预览 3s、软锁 30s）自动清理并同步房间状态。
- **持久权威广播**：通过 SQLAlchemy 事务 `after_commit` 发件箱（`after_rollback` 自动丢弃）保证所有真实提交的画布改动均实时推送且零幻影事件：
  - `POST /canvases/{cid}/ops` 提交后广播 `ops_committed`（含 `from_revision`、`revision`、`actor_id`、`actor_name`、`client_id`、`ops`、`stale_map`）；
  - 旁路变更（重命名、复制、抽帧、剧本分镜、宫格生图/切图/扩镜、3D 渲染、图像精修/角色三视图、视频擦除/增强/对口型、智能体提案执行、本地媒体上传、删除结果、后台任务受理/终态、成片导出、审片批注增改删、画布删除）提交后广播脱敏 `canvas_changed`（`reason`: `canvas_meta | structure | result | task | comments | deleted`）。
- 拖动结束、缩放结束与连线增改删在协同模式下及时冲刷，结合 50ms 瞬态拖拽预览确保同屏感知与画面同步端到端 `< 300ms`。

### R2. 握手安全、CSWSH 防护与毫秒级失权/降级零泄露闭环
- **CSWSH 防护**：握手时若携带 `Origin` 请求头，须校验其与当前 `Host`/`X-Forwarded-Host`、`settings.public_base_url` 或 `settings.cors_origin_list` 匹配，否则拒绝握手（`1008`）。
- **短会话核验与准入**：严禁在 WebSocket 长连接内持久占用数据库连接池会话；握手与每次重验均使用短生命周期 `sessionmaker()` 核验 `drama` 插件启用态、JWT `token_version` 与 `user.is_active`、画布活跃态及 `project_access.resolve_access`（仅放行 `owner` 或 `is_collaborator`，非成员与非成员管理员一律 `4404` 拒连）。
- **只读查看者上行封禁**：`viewer` 连接仅允许发送 `ping` 心跳帧，其他上行帧一律返回 `error (project_readonly)` 且绝不进入广播。
- **毫秒级失权与零泄露**：订阅协程同时挂接 `engine.peer_wakes.watch_member(project_id, user_id)`、`CanvasRoomBus` 跨实例权限控制通道与 2.0s 周期短会话复核，且向协作者下发业务内容帧（`ops_committed` / `canvas_changed`）前核验最新授权绑定：
  - `editor` 降级为 `viewer`：立即清除其光标与软锁，下发 `{type: "permission_changed", reason: "role_downgraded", role: "viewer", can_edit: false}` 后以 `4403` 关闭连接；前端立即停止写冲刷、调用 `useProjectStore.verifyAccess()` 切换至只读查看界面并以 `viewer` 身份重连只读通道。
  - 完全撤权、账号停用/改密、作品移入回收站、插件停用或画布删除：不发送任何后续业务内容帧，立即清除在线状态并以 `4404` / `4401` / `4403` 关闭连接；前端停止重连，立即刷新权限/鉴权状态并卸载无权画布或跳转登录/返回短剧页。

### R3. 前端增量无感前推、视口解耦与断网幂等重连
- `canvasApi` 写接口透传稳定页面实例标识头 `X-Canvas-Client-Id`，供服务端标记 `ops_committed.client_id` 防自回声。
- `CanvasSyncController` 新增 `applyRemoteOps`：忽略本端 `client_id` 的自回声；若 `inFlightOps` 在途则缓冲远端增量直至在途请求完成再统一对账；空闲时当 `from_revision === serverCanvas.revision` 直接在内存应用 `ops`、更新 `revision` 与 `stale_map`，并对本地 `pendingOps` 运行 `replayOpsOnServer` 自动无感重放（跨节点编辑不弹 409，仅同节点同字段并发冲突进入三方冲突面板）；发现 `from_revision > serverCanvas.revision` 缺口时自动触发 `GET /canvases/{cid}` 全量快照合并对齐。
- 多人在线（在线成员 `> 1`）或非作品作者会话下，`onMoveEnd` 不再自动提交 `set_viewport` 递增全局 `revision`，避免镜头平移干扰协作者修订号。
- 网络断开后按指数退避（500ms → 1s → 2s → 5s）自动重连，收到 `welcome` 时若 `welcome.revision > serverCanvas.revision` 自动调用 `refreshFromServerAsync()` 幂等对齐服务端最新状态并保留未提交本地草稿；WebSocket 不可用时平滑退化回既有 HTTP + 409 重放模式，不阻断编辑。

### R4. 在线协作者头像、实时光标、拖拽预览与提示性软锁 UI
- **顶栏在线成员栏（`CanvasCollabBar`）**：展示当前房间在线成员（按 `user_id` 去重聚合，角色优先级 `owner > editor > viewer`），显示专属席位色头像/首字母、「作者 / 编辑者 / 只读」标签、连接状态指示及悬停详情（正在编辑的节点名称；点击活跃编辑者可平滑聚焦其光标或编辑节点）。
- **画布世界坐标光标层（`CanvasCollabCursors`）**：基于 `@xyflow/react` `<ViewportPortal>` 与 `useStore((s) => s.transform[2])`（仅订阅 `zoom`，平移零重渲染）渲染他人平滑移动的箭头光标与用户名标签。
- **远端拖拽/缩放预览**：`CanvasGraph` 以 50ms 节流上报本地拖拽/缩放位置，并将他人 `drag_preview` 坐标无侵入叠加到未处于本端拖拽态的节点与分组上，松手或超时自动收敛至权威坐标。
- **节点提示性软锁**：编辑者聚焦节点输入框或打开 `NodeDetails` 时上报 `node_focus`；其他成员在对应节点卡片与详情栏顶部看到协作者专属色边框与「某某正在编辑」角标，控件保持可交互。
- **视觉与分包门禁**：新增亮暗双主题 `palette.canvasCollab`（8 组高对比席位配色），组件与 CSS 零硬编码颜色；所有新增组件位于懒加载 `CanvasPage` 分包内，不污染主包；桌面与 375px 窄屏均无横向溢出。

### R5. 单实例内存总线与多实例 Redis Pub/Sub 同步总线
- 抽象 `CanvasRoomBus` 接口，在 `Settings`、`docker-compose.multi.yml` 与 `.env.example` 新增可选 `REDIS_URL`（校验合法 `redis://`/`rediss://`/`unix://` scheme，配置字段与错误日志全链路脱敏不泄露密码）。
- 未配置 `REDIS_URL` 时默认使用 `InMemoryCanvasRoomBus`；配置后使用 `RedisCanvasRoomBus`：按房间按需订阅 `ainovel:drama:canvas:{cid}` 与全局控制频道 `ainovel:drama:collab_control`，结合带 30s 新鲜度过滤的 Redis Hash `ainovel:drama:canvas:{cid}:presence` 实现跨 worker / 跨实例首次建连即见全量在线成员与软锁，并在 Redis 闪断恢复后自动重订阅并重建本地成员登记。

## 5. 验收标准

| 编号 | 映射需求 | 可观测验收结果 |
| --- | --- | --- |
| **AC1** | R1, R3, R4 | 两名编辑者 A、B 同时打开同一张短剧画布，A 移动鼠标、拖动分组框/节点并新建连线时，B 在 300ms 内实时看到顶栏在线头像、A 的实时光标、拖拽过程与落库连线；A 与 B 同时编辑不同节点时不触发 409 冲突弹窗；A 发起节点生成任务/新增审片批注/重命名画布后，B 实时同步看到对应任务状态、批注更新与标题变更。 |
| **AC2** | R3, R4, D1 | A 聚焦编辑某节点文本或打开详情修改参数时，B 画面中该节点立即显示 A 的专属色软锁边框与「A 正在编辑」角标且不硬锁控件；若双方仍同时将同一节点同一文本/参数改为不同值，既有三方冲突面板准确触发且零丢稿；任一方断网后恢复连接，自动退避重连并与服务端最新 `revision` 幂等对齐，本地未提交改动不丢失。 |
| **AC3** | R2, D2 | 查看者建连后出现在顶栏在线头像栏并标注「只读」，实时接收编辑者画面与光标广播，但其上行光标/拖拽/软锁/写帧一律被服务端拒收且零广播；非作品成员（含非成员后台管理员）建连被 `4404` 拒绝且不出现在在线头像栏；非法跨站 `Origin` 握手被 `1008` 拒绝；作者将在线编辑者 B 降级为查看者后，B 毫秒级断开编辑连接、自动切换至只读界面并以只读身份重连；作者撤销 B 权限（或账号停用/改密/作品回收/停用 `drama` 插件）后，B 毫秒级断开、零泄露失权后的任何后续帧，并立即退出画布界面。 |
| **AC4** | R5, D3 | `REDIS_URL` 留空时单进程内存总线全功能正常；配置 `RedisCanvasRoomBus` 时，连接在不同应用实例/管理器的两名协作者在首次 `welcome` 即互见在线状态，并实时互通光标、拖拽预览、软锁、`ops_committed` / `canvas_changed` 增量及跨实例撤权踢人。 |
| **AC5** | 全局门禁 | 零数据库迁移（保持 `APP_SCHEMA = "0099"` 与单书备份 `v28`）；后端 `uv run ruff check .` 与新增协同/安全/Redis 总线专项及关联/全量 pytest 通过；前端 `npm run lint`、`npm run build`（`@xyflow/react` 保持懒加载分包隔离）、`noHardcodedColors.test.ts` 与全量 Vitest 通过；同步更新 `.trellis/spec/backend/drama.md`、`.trellis/spec/backend/deployment-migrations.md`、`.trellis/spec/backend/index.md`、`.trellis/spec/frontend/index.md`、`README.md` 与 `TODOS.md` 第 44 项。 |

## 6. 明确不在本期范围内（Out of Scope）

- 不改造小说正文章节编辑器（按 `TODOS.md:144`，小说正文协作不含同时实时共写）。
- 不引入实时语音通话、视频会议或屏幕共享流。
- 不引入 Yjs / CRDT 二进制文档层，不新增数据库表或 Alembic 迁移，不改变单书备份格式 `v28`。

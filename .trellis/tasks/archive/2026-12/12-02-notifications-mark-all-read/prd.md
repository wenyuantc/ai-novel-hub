# 站内通知增加全部标记已读按钮

## Goal

在工作台「站内通知」收件箱抽屉顶部标题「站内通知」右侧增加「全部标记已读」按钮，并新增服务端批量已读接口，使用户可以一键将当前账号跨所有分页的全部可见未读通知直接标为已读并立即刷新列表与铃铛未读角标。

## Confirmed Facts

- **前端抽屉与状态控制**：`frontend/src/components/notifications/NotificationInbox.tsx`
  - `Drawer` 宽度为 `min(440px, 100vw)`（行 90），目前 `title={view === 'settings' ? '通知偏好' : '站内通知'}`，`extra` 在 `!actorChanged` 时展示「通知偏好 / 返回收件箱」按钮（行 91–94）。
  - 列表采用游标分页（每页 `limit=20`，`before` 游标，行 43、47–49、113–119），通过 `useCollaborationFacts`（`frontend/src/components/collaboration/useCollaborationFacts.ts` 与 `factsController.ts`）管理 `count`（未读数）与 `list`（收件列表，变更后通过 `onSettled` 触发 `count.refresh`）。
  - 组件受 `actorChanged`（`409` `editor_actor_changed`）和 `blocked = list.busy || list.loading || list.stale` 约束，单条已读通过 `list.mutate(signal => api.read(item.id, signal), '已标为已读')` 写入（行 39–40、57–84）。
  - 样式位于 `frontend/src/components/notifications/notifications.css`（行 1–8）；主题规范要求零硬编码颜色（`frontend/src/theme/noHardcodedColors.test.ts`）。
- **前端接口层**：`frontend/src/api/notifications.ts`（行 20–39）的 `notificationsForActor` 封装携带 `editorActor` 请求头与 `AbortSignal`，已有单测 `frontend/src/api/notifications.test.ts`。`frontend/src/api/client.ts` 的 `request<void>` 已原生支持 `204` 空响应。
- **后端路由与服务**：
  - `backend/app/api/v1/notifications.py`（行 13–48）定义 `/api/v1/notifications` 路由，所有端点统一挂载 `Cache-Control: private, no-store` 依赖与 `EditorUser` 身份校验。
  - `backend/app/services/notification_service.py` 中 `_visible(db, user_id)`（行 174–180）统一校验 `recipient_id == user_id`、`suppressed.is_(False)` 与四类来源当前实时权限（行 41–110）；`mark_read`（行 247–276）在写前调用 `authorization_service.require_authenticated(db, user_id, write=True)` 获取写屏障与用户行锁并更新 `read_at`。
  - `Notification` 模型（`backend/app/models/notifications.py` 行 23–50）已有 `read_at` 列及 `(recipient_id, created_at, id)` 索引，无需新增表结构或 Alembic 迁移。
- **文档同步要求**：项目质量规范要求功能变更同步更新根目录 `README.md`（行 47、632–636）及对应开发规范 `.trellis/spec/backend/notifications.md`。

## Requirements

### R1. 前端「全部标记已读」按钮入口与交互状态

- 在 `frontend/src/components/notifications/NotificationInbox.tsx` 的抽屉头部，仅当 `view === 'list'`（收件箱列表视图）且 `!actorChanged` 时，在标题「站内通知」右侧紧邻位置展示「全部标记已读」按钮（采用 Ant Design `Button` `type="link"` `size="small"`，避免额外占用高度）。
- 点击后**无需二次确认弹窗**，直接发起批量已读写入请求并展示状态反馈文案（`'已全部标为已读'`）。
- 按钮禁用与加载状态规则：
  - 当 `blocked`（`list.busy || list.loading || list.stale`）、`!list.data` 或当前无未读通知时，按钮保持置灰禁用（`disabled`），其中「有未读」判定为 `(unread !== undefined && unread > 0) || hasUnreadOnPage`，保证首页全已读但后续分页仍有未读、或未读计数请求失败但当前页存在未读条目时仍可操作，而确定零未读或列表不可写时禁止点击。
  - 发起「全部标记已读」期间按钮显示独立 `loading` 态且禁止重复提交（不因单条「标为已读」而让「全部标记已读」转圈）。
- 适配桌面与 375px 窄屏：抽屉标题区使用 `flex-wrap: wrap` 合理间距与零硬编码颜色样式（`notifications.css`），确保 375px 宽度下不发生横向溢出且不遮挡「通知偏好」或关闭按钮。

### R2. 后端批量标记已读接口与权限/并发语义

- 在 `backend/app/api/v1/notifications.py` 新增 `POST /api/v1/notifications/read-all`（置于 `/{notification_id}/read` 之前，`status_code=204`），使用 `EditorUser` 与 `DbDep`，保留 `Cache-Control: private, no-store`。
- 在 `backend/app/services/notification_service.py` 新增 `mark_all_read(db, user_id)`：
  - 先执行 `await authorization_service.require_authenticated(db, user_id, write=True)` 完成认证写屏障、用户锁、停用/令牌版本及 `EditorActor` 一致性核验。
  - 执行单条原子 SQL `UPDATE`，仅将满足 `_visible(db, user_id)` 且 `Notification.read_at.is_(None)` 的行更新为 `read_at=func.now()`（保留已有 `read_at` 时间戳不被覆盖），随后提交事务。
  - 幂等性：当不存在未读通知或重复调用时正常返回 `204`，不报错。
  - 隔离性：不得修改其他用户的通知、被偏好抑制（`suppressed=True`）的行或因撤权/撤回/删除而不可见的源记录。

### R3. 前端 API、状态收敛与并发安全

- 在 `frontend/src/api/notifications.ts` 的 `notificationsForActor` 新增 `readAll: (signal: AbortSignal) => send<void>('/notifications/read-all', { method: 'POST', signal })`。
- 在 `NotificationInbox.tsx` 中通过 `list.mutate(signal => api.readAll(signal), '已全部标为已读')` 执行写入，自动继承 `FactsController` 的并发防重、409 `editor_actor_changed` 账号冻结、网络未知状态锁定与请求代次失效丢弃机制；变更完成后自动刷新当前页列表并经 `onSettled` 调用 `count.refresh()` 更新顶栏铃铛角标。
- 若批量已读执行期间后台有新通知在事务提交后才到达，后续列表与未读数刷新会展示新到达的未读通知而非强行伪造为 0。

### R4. 测试与文档同步

- 后端补充测试（SQLite `backend/tests/test_notifications.py` 与 PostgreSQL `backend/tests/test_notification_postgres.py`）：覆盖跨分页全量标为已读、保留旧 `read_at` 不变、重复幂等调用、他人账号隔离、被撤权/撤回/偏好抑制记录不受影响、以及多标签页 `editor_actor_changed` 拦截与路由清单回归。
- 前端补充测试（`frontend/src/api/notifications.test.ts` 与组件渲染测试）：覆盖 `readAll` 请求路径/方法/`AbortSignal`/`editorActor` 请求头与 `409 actorChanged` 冻结，以及 `NotificationInbox` 在列表/偏好/无未读/有未读/账号变更态下的按钮渲染与禁用状态。
- 同步更新 `README.md` 与 `.trellis/spec/backend/notifications.md`，保持项目文档与规范一致。

## Out of Scope

- 单条通知「标为未读」、多选勾选部分通知标记已读、删除或清空已读通知历史。
- 修改数据库表结构或新增 Alembic 迁移。
- 邮件、系统推送等站外通知通道。

## Acceptance Criteria

- [x] **AC1（入口展示与 375px 适配）**：打开「站内通知」抽屉列表视图且账号未变化时，标题「站内通知」右侧可见「全部标记已读」按钮；切换至「通知偏好」或出现 `actorChanged` 警示时不展示该按钮；桌面端与 375px 窄屏均无横向溢出或控件遮挡（SSR 渲染与样式已验，未运行真实浏览器实屏点击）。
- [x] **AC2（按钮可用性规则）**：收件箱无未读通知（`unread === 0` 且当前页无未读）、列表加载中、忙碌中或状态待刷新（`stale`）时，「全部标记已读」按钮置灰不可点击；存在可见未读通知（含未读位于下一页、当前页已读的场景）时可点击触发，请求进行中展示加载态并阻止重复请求。
- [x] **AC3（跨分页批量已读与角标刷新）**：点击「全部标记已读」无需二次确认，调用 `POST /api/v1/notifications/read-all` 返回 `204`，当前账号跨所有分页的可见未读通知均变为「已读」，抽屉展示 `'已全部标为已读'`，当前页列表与顶栏铃铛未读数立即同步刷新为最新服务端事实；已有已读通知的 `read_at` 不被覆写，重复调用保持幂等成功。
- [x] **AC4（权限与并发隔离）**：`read-all` 不影响其他用户的通知、偏好抑制记录或已撤权/撤回/失效的通知；携带过期 `X-Editor-Actor-*` 请求头触发 `409 editor_actor_changed` 并冻结收件箱；会话切换或卸载期间迟到响应不覆盖新状态。
- [x] **AC5（验证与文档门禁）**：后端 `uv run ruff check .` 与通知/RBAC/OpenAPI 定向回归（SQLite 通过，PG 因未配隔离库跳过）、前端 `npm run lint && npm run build && npm test`（333 文件 / 2468 用例通过）、`README.md` 与 `.trellis/spec/backend/notifications.md` 同步、以及空白检查全部通过。

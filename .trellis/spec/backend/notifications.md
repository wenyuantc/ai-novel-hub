# 站内通知

## 业务事件与接收人

| 事件 | 接收人 | 身份和生命周期 |
| --- | --- | --- |
| 作品或系列邀请 | 被邀请人 | 以待处理邀请 UUID 定位；接受、拒绝、撤回后退出收件箱。 |
| 后台任务成功或失败 | 任务发起人 | 按稳定任务 UUID 去重；显式重试有独立身份。打开时再次核对任务 ID 和 UUID。 |
| 一致性检查成功 | 发起人与作者，按人去重 | 仅在确认同一任务的成功运行后投递。零问题也有概要，打开时按作品 ID 和运行 ID 读取。检查失败走普通任务失败通知。 |
| 预算达到预警比例或额度 | 账号费用承担人或作品作者 | 账号按调用开始时所在的北京时间自然月计算；作品按币种累计。一次结算跨两档只通知最高一档。 |

收件、事件去重与业务写入共用事务。四类偏好默认开启。关闭期间发生的事件在重新开启后仍保持原投递决定。不同接收人的已读状态互相独立。

## 读取与跳转

用户身份来自登录会话。列表、未读数、单条／全部标记已读及打开操作均检查接收人和当前来源权限。协作者通知绑定原授权轮次，重新邀请后不能读到上一轮次的数据。查询先检查可见性再分页或计数，过期目标与不存在的通知统一返回 404。全部标记已读（`POST /api/v1/notifications/read-all`）仅在认证写屏障与当前可见条件下批量更新未读通知，保留既有已读时间戳，不修改被偏好抑制或已失效的通知记录且保持幂等。

工作台打开通知时使用服务端返回的目标类型构造应用内路由。目标业务接口独立检查当前权限。按运行 ID 打开检查概要只读取对应运行，不暴露其他人的任务详情。切换身份或发现授权变化时丢弃旧响应。

收件项对外使用 UUID。分页游标同时保存上一页末条的 UTC 微秒时间和内部序号，即使删除该条也能继续翻页。邀请跳转携带作用域和邀请 UUID，任务跳转携带任务 ID 和任务 UUID。预算深链的读取及修改都复验配置 UUID，检查深链的概要查询同时复验收件 UUID、作品和运行。这些身份用于防止旧地址在数据库恢复或资源重建后指向另一条数据。

## 迁移与备份

升级时从现有预算开支建立起点，已有邀请和已完成任务不产生未读。单书导入保留独立作品身份，个人收件、偏好与费用状态不随书迁移。回退含真实收件或偏好的实例前必须保留数据。

## 场景：全部标记已读契约

### 1. Scope / Trigger

- **Trigger**：用户在「站内通知」抽屉顶部点击「全部标记已读」按钮时，跨所有分页将当前账号有权查看的全部未读通知标为已读。

### 2. Signatures

- **Backend API**：`POST /api/v1/notifications/read-all`（`status_code=204`，`user: EditorUser`，`db: DbDep`，依赖 `_private` 设置 `Cache-Control: private, no-store`）。
- **Backend Service**：`notification_service.mark_all_read(db: AsyncSession, user_id: int) -> None`。
- **Frontend API**：`notificationsForActor(...).readAll(signal: AbortSignal): Promise<void>`。
- **Frontend Helper**：`canMarkAllNotificationsRead({ blocked, hasListData, unreadCount, items }): boolean`。

### 3. Contracts

- **Request Headers**：自动继承会话 Cookie 与 `X-Editor-Actor-Id`、`X-Editor-Actor-Created-At`。
- **Response**：`204 No Content`，无响应体；`Cache-Control: private, no-store`。
- **Atomicity**：服务端仅更新同时满足 `_visible(db, user_id)` 与 `Notification.read_at.is_(None)` 的行；前端通过 `FactsController.mutate` 串行提交，完成后自动刷新当前分页列表并经 `onSettled` 触发 `count.refresh()`。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 未登录 / Cookie 失效 | `401 Unauthorized` |
| 跨标签页换号导致 `X-Editor-Actor-*` 过期 | `409 Conflict`（`code="editor_actor_changed"`），前端冻结收件箱并隐藏操作按钮 |
| 零可见未读通知或重复调用 | `204 No Content`（幂等成功，不报错） |
| 列表处于加载中 / 忙碌 / `stale` 或无未读 | 前端按钮置灰禁用，阻止并发或无效提交 |

### 5. Good / Base / Bad Cases

- **Good**：3 条跨页未读 + 1 条既有已读（保留原 `read_at`），调用后 `unread-count` 变为 `0`，全部分页列表均展示「已读」。
- **Base**：零未读时按钮置灰；直接调用接口幂等返回 `204`。
- **Bad**：不能覆盖已有 `read_at`；不能修改其他账号、被偏好抑制（`suppressed=True`）或已撤权/撤回的不可见记录；不得在 `view === 'settings'` 或 `actorChanged` 时展示按钮。

### 6. Tests Required

- `backend/tests/test_notifications.py::test_mark_all_read_cross_page_idempotent_and_isolated`
- `backend/tests/test_notification_postgres.py::test_mark_all_read_across_pages_and_isolation`
- `frontend/src/api/notifications.test.ts`（`readAll` 请求方法/路径/headers/409 冻结与 `canMarkAllNotificationsRead` 边界）
- `frontend/src/components/notifications/NotificationInbox.test.ts`（列表/偏好/账号变化视图显隐、按钮禁用规则与 `api.readAll` 触发）

### 7. Wrong vs Correct

- **Wrong**：不加 `_visible(db, user_id)` 直接按 `recipient_id` 更新全部行，或不加 `read_at.is_(None)` 覆写既有 `read_at`，或在前端只循环调用当前页每条 `/read`。
- **Correct**：服务端在 `require_authenticated(..., write=True)` 写屏障后以单条 SQL `update(Notification).where(_visible(db, user_id), Notification.read_at.is_(None)).values(read_at=func.now())` 原子更新，前端走 `list.mutate(signal => api.readAll(signal), '已全部标为已读')`。

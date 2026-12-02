# 技术设计：站内通知增加全部标记已读按钮

## 1. 架构边界与总体流向

本次变更完全复用现有「站内通知」前后端架构（无新增数据库表或 Alembic 迁移，不改变事件投递与四类来源权限模型）：

```text
NotificationInbox (Drawer title 区域)
  └─ 点击「全部标记已读」
       └─ list.mutate(signal => api.readAll(signal), '已全部标为已读')
            ├─ POST /api/v1/notifications/read-all (携带 X-Editor-Actor-* + AbortSignal)
            │    └─ Backend: EditorUser -> authorization_service.require_authenticated(db, user.id, write=True)
            │         └─ UPDATE notifications SET read_at = NOW() WHERE _visible(db, user.id) AND read_at IS NULL
            │         └─ COMMIT -> 204 No Content (Cache-Control: private, no-store)
            ├─ FactsController 刷新当前分页 list.refresh()
            └─ onSettled 刷新未读计数 count.refresh()
```

## 2. 后端设计

### 2.1 路由契约（`backend/app/api/v1/notifications.py`）

- 新增端点：`@router.post("/read-all", status_code=204)`
  - 签名：`async def mark_all_read(user: EditorUser, db: DbDep):`
  - 放在 `@router.post("/{notification_id}/read")` 之前，避免路由顺序歧义（同时 `/{notification_id}/read` 使用 `UUID` 与双段路径本身也不会冲突）。
  - 路由所在 `router` 已统一挂载 `dependencies=[Depends(_private)]`，响应头自动携带 `Cache-Control: private, no-store`。
  - 返回 `204 No Content`（与单条 `POST /{notification_id}/read` 保持一致）。

### 2.2 服务层实现（`backend/app/services/notification_service.py`）

```python
async def mark_all_read(db: AsyncSession, user_id: int) -> None:
    await authorization_service.require_authenticated(db, user_id, write=True)
    await db.execute(
        update(Notification)
        .where(
            _visible(db, user_id),
            Notification.read_at.is_(None),
        )
        .values(read_at=func.now())
        .execution_options(synchronize_session=False)
    )
    await db.commit()
```

关键不变式：
1. **认证写屏障**：复用 `authorization_service.require_authenticated(db, user_id, write=True)`，持有授权门禁并升序锁定当前 `User` 行，校验停用、`token_version` 与 `editor_created_at`（跨标签页换号时返回 `409 editor_actor_changed`）。
2. **权限与可见性隔离**：复用 `_visible(db, user_id)`（限制 `recipient_id == user_id`、`suppressed.is_(False)` 与四类来源实时 `EXISTS` 条件），确保只更新当前用户此时有权看到的未读通知；若在并发窗口内某协作权限已被撤销，该 `UPDATE` 不会触及已失效记录。
3. **保留既有已读时间**：通过 `Notification.read_at.is_(None)` 过滤，避免覆写原本已读通知的历史 `read_at`，同时避免无谓行写锁。
4. **跨方言兼容**：`update(Notification).where(_visible(db, user_id), ...)` 与现有 `mark_read` 写法同构，SQLite（aiosqlite）与 PostgreSQL（asyncpg）均单句原子执行。

## 3. 前端设计

### 3.1 API 封装（`frontend/src/api/notifications.ts`）

- 在 `notificationsForActor` 返回对象中新增：
  - `readAll: (signal: AbortSignal) => send<void>('/notifications/read-all', { method: 'POST', signal })`
- 自动复用 `send<T>` 内的 `editorActor` 头注入与 `409 editor_actor_changed` -> `actorChanged()` 回调。

### 3.2 组件与状态联动（`frontend/src/components/notifications/NotificationInbox.tsx`）

1. **按钮位置与渲染条件**：
   - 抽屉 `title` 在 `view === 'settings'` 时仍为 `'通知偏好'`；在收件箱视图时渲染为：
     - 标题文本 `<span>站内通知</span>`
     - 当 `!actorChanged` 时紧邻其右侧渲染 `<Button type="link" size="small" className="notification-mark-all" loading={markingAll} disabled={markAllDisabled} onClick={() => void markAllRead()}>全部标记已读</Button>`。
2. **可用性（`markAllDisabled`）计算**：
   - `const hasUnreadOnPage = list.data?.items.some(item => item.read_at === null) ?? false`
   - `const hasUnread = (unread !== undefined && unread > 0) || hasUnreadOnPage`
   - `const markAllDisabled = blocked || !list.data || !hasUnread`
   - 边界覆盖：
     - 首次加载 / 刷新出错处于 `stale` / 正在执行单条或批量操作：`blocked || !list.data` 为 `true` -> 禁用；
     - 确定 0 未读且当前页全已读：`hasUnread` 为 `false` -> 禁用；
     - 当前页 20 条均为已读但第 2 页仍有未读（`unread > 0`）：`hasUnread` 为 `true` -> 可点击；
     - 未读数接口偶发失败（`unread === undefined`）但当前页看得到未读项（`hasUnreadOnPage === true`）：仍允许点击。
3. **执行与并发保护**：
   - `markingAll` 本地状态仅控制「全部标记已读」自身的 `loading` 指示器，防止与单条「标为已读」加载态混淆；`blocked` 仍统一拦截所有读写按钮并发。
   - 通过 `list.mutate(signal => api.readAll(signal), '已全部标为已读')` 发起写操作：
     - 保持当前分页游标 `before`（不强行跳回第 1 页），写成功后 `FactsController` 自动按当前页重新拉取并调用 `onSettled`（`count.refresh()`）更新顶栏未读徽标。
     - 若执行过程中在后台新提交了通知，随后的 `readPage` 与 `count.refresh` 会真实展示新通知及准确未读数。
4. **375px 窄屏与主题样式（`frontend/src/components/notifications/notifications.css`）**：
   - `.notification-drawer-title { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }`
   - `.notification-mark-all { padding-inline: 4px; height: auto; }`
   - 不写死任何颜色值，由 Ant Design Token 与现有主题 CSS 变量控制，确保亮暗主题与 `noHardcodedColors.test.ts` 通过。

## 4. 风险与回滚

- **风险**：几乎为零。新增端点为纯增量接口且复用既有 `_visible` 与写锁；前端 `FactsController` 处理所有竞争、卸载与账号切换失效分支。
- **回滚**：移除 `POST /notifications/read-all` 路由及对应前端按钮与 API 方法即可无损回退，无任何数据库状态需要回滚。

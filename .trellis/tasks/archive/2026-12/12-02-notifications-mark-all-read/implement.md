# 实施计划：站内通知增加全部标记已读按钮

## 执行清单

1. **前置规范读取（Phase 2.1）**
   - 加载 `trellis-before-dev`，核对 `.trellis/spec/backend/notifications.md`、`.trellis/spec/backend/quality-guidelines.md`、`.trellis/spec/frontend/component-guidelines.md`、`.trellis/spec/frontend/quality-guidelines.md`。
2. **后端服务与路由实现**
   - 在 `backend/app/services/notification_service.py` 新增 `mark_all_read(db: AsyncSession, user_id: int) -> None`。
   - 在 `backend/app/api/v1/notifications.py` 新增 `POST /read-all`（`status_code=204`）。
3. **前端 API 与抽屉 UI 实现**
   - 在 `frontend/src/api/notifications.ts` 为 `notificationsForActor` 新增 `readAll(signal)`。
   - 在 `frontend/src/components/notifications/NotificationInbox.tsx` 与 `notifications.css` 在抽屉列表标题「站内通知」右侧接入「全部标记已读」按钮及样式（禁用、loading、防重、375px 自适应）。
4. **前后端自动化测试**
   - 在 `backend/tests/test_notifications.py` 新增批量已读单元测试（跨分页全量标记、既有已读时间保留、重复幂等、跨用户与撤权/偏好抑制隔离、`editor_actor_changed` 409）。
   - 在 `backend/tests/test_notification_postgres.py` 补充 PostgreSQL 隔离库场景测试（如跨页批量已读与并发投递/撤权）。
   - 在 `frontend/src/api/notifications.test.ts` 新增 `readAll` 请求方法、路径、`signal`、请求头及 `409 actorChanged` 测试；新增或扩展 `NotificationInbox` 渲染单测（`frontend/src/components/notifications/NotificationInbox.test.ts`）验证标题按钮可见性、设置页隐藏、零未读禁用、跨页有未读可用与 `actorChanged` 隐藏。
5. **文档与规范同步**
   - 更新根目录 `README.md`「站内通知」使用说明。
   - 更新 `.trellis/spec/backend/notifications.md` 补充 `全部标记已读` 语义约定。
6. **质量门禁验证（Phase 2.2 & Phase 3）**
   - 后端：`cd backend && uv run ruff check .` 与受影响 `pytest`（含 `test_notifications.py`、`test_collaboration_notifications.py`、`test_task_notifications.py`、`test_budget_notifications.py`、`test_collaboration_route_inventory.py`，以及配置 PG 时运行 `test_notification_postgres.py`）。
   - 前端：`cd frontend && npm run lint && npm run build && npm test`。
   - 空白检查：`git diff --check`（及新增文件检查）。

## 回归与注意边界

- 仅修改本任务相关文件，严禁改动工作区中已有的短剧画布未提交变更。
- 遵循用户要求，按阶段汇报任务进度百分比。

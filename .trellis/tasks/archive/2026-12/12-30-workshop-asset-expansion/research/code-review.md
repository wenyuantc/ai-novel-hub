# 静态代码审查报告：创作工坊扩容（F-04 · `12-30-workshop-asset-expansion`）

- **审查基线**：`main @ d1953775` 上的全量未提交改动（`backend/` 38 个文件、`frontend/` 22 个文件）
- **参考契约**：[prd.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/tasks/12-30-workshop-asset-expansion/prd.md)、[design.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/tasks/12-30-workshop-asset-expansion/design.md)、[ui-design.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/tasks/12-30-workshop-asset-expansion/research/ui-design.md)、[implement.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/tasks/12-30-workshop-asset-expansion/implement.md) 及 `.trellis/spec/`
- **审查模式**：严格只读静态代码审查 + 现有自动化门禁运行验证（未修改任何 `backend/` 或 `frontend/` 源码）

---

## 一、可复现缺陷清单（P0–P3）

### [P1] 修正工坊加载个人画布工作流列表的接口路径为 `/plugins/drama/canvas-workflows`

- **位置**：[workshop.ts](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/api/workshop.ts#L49)（配套测试断言：[workshop.test.ts](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/api/workshop.test.ts#L69)）

当短剧插件启用且用户在 [ShareToWorkshopModal.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/workshop/ShareToWorkshopModal.tsx#L209-L212) 进入非 `prepareSource` 模式（管理员在创作工坊点击「发布官方内容 ▾ → 画布工作流」直发官方资源，或作者对已发布/被驳回的 `drama_workflow` 点击「提交更新」/「修改后重新提交」）时，`workshopApi.listDramaWorkflows()` 会请求 `GET /api/v1/drama/canvas-workflows`，而后端短剧画布工作流路由实际挂载在 `/api/v1/plugins/drama/canvas-workflows`（见 [canvas.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/plugins/drama/api/canvas.py#L96) 与规范 [drama.md](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/.trellis/spec/backend/drama.md#L131-L147)）。由于单测 [workshop.test.ts](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/api/workshop.test.ts#L69) 同样桩定了错误路径 `/api/v1/drama/canvas-workflows`，运行期真实请求必返 `404 Not Found`：管理员官方直发 `drama_workflow` 因无法载入任何工作流快照而使「发布」按钮永久禁用（主链路完全阻断），作者更新或重提 `drama_workflow` 也会在弹窗顶部报 `404` 错误且无法换选新版本源工作流。

```suggestion
  listDramaWorkflows: () => api.get<WorkshopDramaWorkflowBrief[]>('/plugins/drama/canvas-workflows'),
```

---

## 二、重点维度核查记录（已通过项）

1. **隐私脱敏、组件展开与多租户隔离（通过）**：
   - `POST /api/v1/workshop/prepare` 在 [workshop_assets.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/workshop_assets.py#L285-L310) 对 4 类资产均严格校验当前登录用户本人所有权（`Skill.owner_user_id == viewer.id` 使他人私有 Skill 与全局内置 Skill 均返回 `404`；组件、小说模板与画布工作流分别走本人归属查询）。
   - `sanitize_novel_template_snapshot`（[workshop_assets.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/workshop_assets.py#L57-L126)）在 `prepare` 与提交端 `_clean_content` 双端幂等执行：完整剥离 `ai_mode == "never"` 私密设定条目、`ai_hidden == True` 字段定义（级联清理空分类规则与条目字段快照）、`ai_hidden == True` 自定义文本字段、`ai_hidden_builtin_fields`（按类型重置安全默认值、保留职业阶段标识与顺序以维持挂接引用有效后清空隐藏列表）及全部 `image_ref`（`counts.images = 0`），并同步清洗引用型字段值、`ai_link_refs`、`organization.parent_ref`、`relationships`、`memberships`、`assignments` 与 `outlines[].plans[].character_refs`，最终重过 `NovelTemplateSnapshot.model_validate` 图完整性校验，空快照返回 `400`，导入后可正常通过 `POST /api/v1/novel-templates/{id}/projects` 创建新书。
   - `skill` 正文含 `{{>` 时仅用提交者本人组件库执行 `expand_strict` 并前置校验展开后 `<= 50,000` 字，错误精确映射行号返回 `400`，落库快照零 `{{>` 残留；非官方提交原样搬运内置 Skill 或 14 套内置画布预设（7 套前端预设指纹已逐一核验 + 7 套智能体预设）均被 `400` 拦截。
   - `drama_workflow` 经 `CanvasWorkflowGraph` 剥离 `ai_config_id` 与 `stage3d.actors[].character_id` 单剧绑定，校验 DAG 无环、连线角色与时长上限。
2. **导入冲突、锁序与计数幂等（通过）**：
   - `POST /api/v1/workshop/items/{id}/import` 在 [workshop_service.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/workshop_service.py#L531-L579) 先取 `authz.lock_users(db, viewer.id)` 用户写屏障，再锁 `WorkshopItem`（与 `submit` / `approve` / `delete_item` 的 `User -> WorkshopItem -> WorkshopSubmission` 锁序严格一致，无 PostgreSQL 反向死锁隐患，且在 SQLite 下串行化同账号并发导入）。
   - 配额守卫（Skill `100`、组件 `200`、工作流动态 `max_workflows_per_user`）与 `drama` 插件启用守卫（`409 feature_plugin_disabled`）均先于写入执行；同名/同 `slug` 默认返回 `409 workshop_import_conflict` 并携带不冲突建议值，`on_conflict="rename"` 下若用户显式传入的新名称/新 `slug` 仍冲突则继续返回 `409` 且零业务行写入、零 `WorkshopImport` 插入、零 `download_count` 递增；数据库唯一约束冲突由 `IntegrityError` 回滚兜底为 `409`。
3. **迁移 `0102` 与 PostgreSQL / SQLite 兼容性（通过）**：
   - [0102_workshop_asset_expansion.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/alembic/versions/0102_workshop_asset_expansion.py) 将两表 `kind` 拓宽为 `String(32)`、建立命名检查约束 `ck_workshop_items_kind` / `ck_workshop_submissions_kind` 与 `ix_workshop_items_kind`，保留全部外键与 `uq_workshop_pending_item` 条件唯一索引；`downgrade()` 在 PG `ACCESS EXCLUSIVE` 锁与 SQLite 写事务下检测非 `('style', 'prompt')` 记录并抛出 `RuntimeError` 硬拒有损降级。
   - [sqlite_restore.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/backups/sqlite_restore.py#L168-L189) 完成 `0101 <-> 0102` 双向列类型、CHECK 约束集合与索引校验；[exporter.py](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/backend/app/services/project_transfer/exporter.py#L46) 更新 `APP_SCHEMA = "0102"`（`VERSION = 30`），29 个存量导出测试断言同步一致。
4. **前端结构化视图、权限失活、包体积隔离与零硬编码颜色（除上述 P1 外通过）**：
   - 全站三处（`StudioNavigation.tsx`、`AppLayout.tsx`、`WorkshopPage.tsx`）已同步改名「创作工坊」；`WorkshopPage`、`WorkshopItemDrawer`、`ReviewPanel` 与 `ShareToWorkshopModal` 接入 `useAuthorizationCleanup` / `useAuthorizationScope`。
   - [WorkshopContent.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/workshop/WorkshopContent.tsx) 对 6 类资产均提供纯文本结构化视图（零裸 JSON、零 `dangerouslySetInnerHTML`），`novel_template` 包内 `ref` 全部映射为中文名称，`drama_workflow` 采用参数白名单且主包/工坊模块零 `plugins/drama` 或 React Flow / Three.js 依赖引入。
   - [WorkshopImportConflictModal.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/workshop/WorkshopImportConflictModal.tsx#L38-L44) 在连续 `409` 冲突时保留用户已编辑输入并提供一键填入新建议值按钮。
   - 已运行验证：`ruff check .`、`pytest tests/test_workshop_expansion.py tests/test_workshop.py tests/test_migrations.py -k upgrade_and_downgrade`、`npm run lint`、`tsc -b`、`vitest run`（含 `noHardcodedColors.test.ts` 零豁免）及新增未跟踪文件空白检查全部通过。

---

**Overall correctness**: `patch is incorrect`

`frontend/src/api/workshop.ts` 中的 `workshopApi.listDramaWorkflows` 请求了不存在的 `/api/v1/drama/canvas-workflows`（正确后端前缀为 `/api/v1/plugins/drama/canvas-workflows`），导致管理员官方直发 `drama_workflow` 因 404 无法载入源工作流而完全阻断，作者更新或重提 `drama_workflow` 时加载个人工作流下拉也会 404 报错。修正该接口路径及 `workshop.test.ts` 对应断言后补丁即可满足正确性要求。

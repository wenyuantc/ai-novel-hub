# 实例内创作工坊

> 来源任务：`10-26-prompt-workshop`（迁移 `0020`）、`12-30-workshop-asset-expansion`（迁移 `0102`，扩容 6 类资产）；模板、组件与风格落点见 [prompts-styles.md](./prompts-styles.md)，Skill 见 [skills-mcp.md](./skills-mcp.md)，小说模板见 [novel-templates.md](./novel-templates.md)，短剧画布工作流见 [drama.md](./drama.md)。

## 1. 范围 / 触发条件

修改实例内共享、预准备脱敏、审核、点赞或导入时适用。工坊是登录用户级资源，与项目无关，不登记项目备份注册表（单书备份 `exporter.VERSION` 保持 `30`，`APP_SCHEMA` 同步为 `"0102"`）；不调用中央云端。
实现位于 `app/models/workshop.py`、`app/schemas/workshop.py`、`app/services/workshop_assets.py`、`app/services/workshop_service.py`、`app/api/v1/workshop.py`。

## 2. 签名

所有 API 的共同前缀为 `/api/v1/workshop`，身份来自本实例认证依赖。

| 路径 | 方法 | 行为 |
|---|---|---|
| `/prepare` | POST | 从本人源资产预构建规范化分享快照，返回 `{kind, name, description, content, notices, byte_size}` |
| `/items` | GET | 浏览、筛选、排序、分页（每项附只读派生 `summary`） |
| `/items/{id}` | GET | 详情与当前用户的点赞、导入状态 |
| `/mine/items` | GET | 我的条目，包含下架条目 |
| `/submissions` | GET / POST | 我的提交历史 / 提交新条目或更新 |
| `/submissions/{id}` | GET | 作者或管理员读取提交快照 |
| `/submissions/{id}/withdraw` | POST | 撤回待审核提交 |
| `/items/{id}/hide`、`/items/{id}/unhide` | POST | 下架 / 恢复上架 |
| `/items/{id}/like` | POST / DELETE | 幂等点赞 / 取消点赞 |
| `/items/{id}/import` | POST | 导入到当前用户；接受可选 `{on_conflict: "fail"\|"rename", target_name?, target_slug?}` |
| `/admin/submissions` | GET | 管理员审核列表 |
| `/admin/submissions/{id}/approve`、`/reject` | POST | 通过 / 驳回 |
| `/admin/items` | POST | 管理员直接发布官方条目 |
| `/admin/items/{id}` | PATCH / DELETE | 仅改分类、标签 / 删除 |

迁移 `0020_prompt_workshop` 新增四张表，迁移 `0102_workshop_asset_expansion` 扩容类型列与约束：

- `workshop_items`：最新审核通过内容；`author_id → users SET NULL`；`0102` 将 `kind` 拓宽为 `String(32)`，新增命名约束 `ck_workshop_items_kind`（6 类枚举）与索引 `ix_workshop_items_kind`。
- `workshop_submissions`：提交快照与审核记录；`submitter_id → users CASCADE`、`item_id → workshop_items CASCADE`、审核人外键 SET NULL；`0102` 将 `kind` 拓宽为 `String(32)` 并新增 `ck_workshop_submissions_kind`，SQLite 重建时完整保留外键与 `uq_workshop_pending_item`。
- `workshop_likes`、`workshop_imports`：`(item_id, user_id)` 复合主键，外键 CASCADE。
- `uq_workshop_pending_item`：`item_id` 在 `status='pending'` 时唯一，SQLite / PostgreSQL 都声明条件。
- **0102 有损降级硬拒与恢复校验**：`0102.downgrade()` 在 PostgreSQL 上先对两表加 `ACCESS EXCLUSIVE` 锁，若 `workshop_items` 或 `workshop_submissions` 存在 `kind NOT IN ('style', 'prompt')` 记录则抛 `RuntimeError` 拒绝降级；`sqlite_restore._check_workshop_expansion` 双向校验 `revision >= 102` 与 `< 102` 的列宽、命名 `CHECK` 约束、表存在性及 `ix_workshop_items_kind` 索引。

## 3. 请求 / 响应契约

提交为 `{kind, item_id?, prompt_key?, name, description, category, tags, content, is_anonymous}`。
`kind` 为 `style | prompt | skill | prompt_component | novel_template | drama_workflow`；`content` 在 ORM 与 Schema 层为 `dict[str, Any]`，仅 `prompt` 允许且必须指定合法 `prompt_key`，其余五类须为 `null`。

- **四类新增资产的 `content` 规范与双端硬校验（`POST /prepare` 与提交端 `_clean_content` 共同执行）**：
  - `skill`：`{slug, skill_category, triggers, body, inputs, references}`。正文含 `{{>` 时使用**提交者本人**组件库执行 `expand_strict` 展开（先校验展开后长度 `<= 50000` 字，组件缺失或语法错返回 `400` + `errors` 行号明细），快照永不含 `{{>`；非官方投稿拒绝与 `app.skills.load_builtin()` 正文一致且无额外 `inputs`/`references` 的原样搬运（`400`）。
  - `prompt_component`：`{slug, content}`。`content` 去空白非空、`<= 20000` 字，禁止嵌套 `{{>`（`400`）。
  - `novel_template`：`{snapshot, counts, include_config}`。统一承载小说骨架模板与纯设定卡包；服务端 `sanitize_novel_template_snapshot` 幂等剔除所有 `ai_settings.ai_mode == "never"` 私密设定、`field_definitions` 与 `custom_text_fields` 中 `ai_hidden == True` 项、按 `HIDEABLE_BUILTIN_FIELDS` 清空保留条目的隐藏内建字段（`life_status -> "alive"`、`power_level -> None`、职业 `stages` 仅清空阶段 `description` 保留身份与顺序）并清空 `ai_hidden_builtin_fields`、剥离全部 `image_ref`（`counts.images = 0`），同步级联清理 `relationships`、`memberships`、`assignments`、`parent_ref`、`outlines[].plans[].character_refs`、`ai_link_refs`、`categories` 规则与引用型 `fields` 中的悬空 `ref`，最后重过 `NovelTemplateSnapshot.model_validate`；若脱敏后既无 `config` 又五维计数全为 `0` 则返回 `400`。`prepare` 预留 `4 KiB` 封装空间并在超 `1 MiB` 时提前 `400`，超 `500` 字说明截取前 `500` 字且不改原模板。
  - `drama_workflow`：`{graph, node_count, edge_count, group_count}`。`prepare`、`submit`/`publish` 与 `import` 均校验 `drama` 插件启用（停用返回 `409 feature_plugin_disabled`）；过 `CanvasWorkflowGraph`、`_validate_workflow_graph` 与节点时长校验，剥离 `ai_config_id` 与 `stage3d` 单剧 `character_id`；非官方投稿按忽略键/坐标/顺序的结构指纹拦截 7 套前端与 7 套智能体内置工作流预设（`400`）。
- **`POST /prepare` 归属隔离**：仅读取登录者本人私有源资产（他人资产或全局 Skill 一律 `404`），返回规范化 `content`、可读中文 `notices`（组件展开处数、脱敏剥离计数、3D 角色绑定剥离计数等）与紧凑 UTF-8 `byte_size`。
- **列表轻量摘要 `summary`**：`WorkshopItemOut` 附带派生 `WorkshopContentSummary`（覆盖 6 类资产的计数/标识/触发词/五维账本/节点类型分布等紧凑指标），详情与审核抽屉共用结构化正文视图。
- **审计字符统计**：`_approve` 递归统计 `content` 内所有字符串值长度（`_content_chars`），避免非纯字符串资产触发类型错误。
- **模板含组件引用**（`11-08-prompt-components`，见 [prompts-styles.md](./prompts-styles.md)「提示词组件」）：`_clean_content` 在 `prompt` 的 `system` / `user` 含 `{{>` 时取提交者本人组件展开并校验，写入快照的正文不含 `{{> }}`。

- 名称非空、≤100 字，说明 ≤500 字；每用户最多 20 个待审核提交，请求体整体 ≤1 MiB。
- 分类：`general | xuanhuan | wuxia | romance | scifi | suspense | history | urban | other`。
- 标签最多 5 个，每个 trim 后 1–12 字并去重；禁止引号、反斜线和换行，筛选时仍需转义 SQL LIKE 通配符。
- 浏览参数：`kind/category/tag/prompt_key/q/sort/page/page_size`；`sort=newest|likes|downloads`，`page_size≤50`；分页统一 `{items, total}`。
- 条目响应不提供真实作者 id；`is_mine` 表示归属。`author_name` 匿名时对其他普通用户为 null；具有workshop.read的当前账号另得author_username（其他管理权限不授予实名/隐藏内容读取），作者本人可见自己署名；账号删除后显示「已注销用户」。
- 管理员改元数据只接受 `category/tags`；驳回请求为 `{note}`，trim 后非空、≤500 字。

审核单状态：`pending | approved | rejected | cancelled`；已发布条目状态：`active | hidden`，`hidden_by=author|admin|null`。
更新只写提交快照，审核通过前旧内容继续在架。通过时替换正文、名称、说明、分类、标签和匿名选择，保留计数及原下架状态。
仅具有workshop.publish的提交自动通过并标官方；仅workshop.read或其他无关管理权仍走普通投稿审核；管理员不能通过审核接口改别人的正文。

导入风格每次都生成当前用户的新副本，重名通过现有命名工具处理。
导入模板先按当前 `TEMPLATES[key]` 重新校验，失败时用户覆盖和导入记录均不改变。
成功时保留导入前当前生效内容的版本；无覆盖或覆盖停用时，此内容为系统默认，停用覆盖自身正文也须保留。
导入后启用覆盖，每次导入都记录带「从工坊导入」备注的版本，即使正文相同也不能省略该版本。
导入四类新增资产在同一 `authz.lock_users(db, viewer.id)` 用户写屏障 + `WorkshopItem` 行锁事务内执行：
- 先验插件态与个人库配额（`skill <= 100` `skill_limit_reached`、`prompt_component <= 200` `component_limit_reached`、`drama_workflow` 需 `drama` 插件启用且 `< limits.max_workflows_per_user` `canvas_workflow_limit_reached`），并在导入时重新校验 `NovelTemplateSnapshot` 与 `CanvasWorkflowGraph` / 动态时长上限。
- 名称或标识冲突（`skill` / `prompt_component` 同时检测 `name` 与 `slug`；`novel_template` / `drama_workflow` 检测 `name`）：默认 `on_conflict="fail"` 或用户显式传入的 `target_name`/`target_slug` 仍冲突时，返回 `409`（`code="workshop_import_conflict"`，附 `kind`、`conflict_name`、`conflict_slug`、`suggested_name`、`suggested_slug`），**零业务行写入、零 `workshop_imports` 插入、零 `download_count` 递增**；`on_conflict="rename"` 自动或按用户提供的不冲突目标另存导入，返回对应 `skill_id`/`component_id`/`novel_template_id`/`workflow_id` 及 `imported_name`/`imported_slug`。

点赞记录增删与 `like_count` 原子更新在同一事务；首次导入记录插入与 `download_count + 1` 同事务。
重复导入仍执行复制或覆盖，计数只按用户加一次。删号级联清理行为记录，但历史计数不回退。

管理动作先按[RBAC](./rbac-quotas.md)共同runtime/gate/User屏障重验workshop.approve/reject/publish/update/hide/unhide/delete，各依赖workshop.read；普通作者/导入能力不扩大。其后领域锁顺序：提交 / 导入先锁当前用户再锁已有条目；审核已有条目更新时先锁条目再执行提交状态迁移。
删除先锁条目再级联删除提交，所以审核不能反过来先锁提交、再等条目，否则 PostgreSQL 上会形成锁顺序反转。

## 4. 校验与错误矩阵

| 条件 | 结果 |
|---|---|
| 未登录 | 401 |
| 普通用户调用管理员接口 | 403 |
| 非管理员读取他人的提交，或他人下架条目 | 404 |
| 对别人的条目提交更新、下架 | 404 |
| 作者恢复管理员下架条目 | 403 |
| 同条目已有 pending 更新，或重复审核 / 撤回已终结提交 | 409 |
| 四类新资产导入与本人库同名或同 `slug` | 409 `workshop_import_conflict`（附建议名称与 `slug`，零写入零加计数） |
| `drama` 插件停用时 `prepare` / 提交 / 导入 `drama_workflow` | 409 `feature_plugin_disabled`（历史条目浏览不受影响） |
| 个人 Skill / 组件 / 工作流库达上限 | 400（`skill_limit_reached` / `component_limit_reached` / `canvas_workflow_limit_reached`） |
| 内置预设风格/Skill/画布工作流原样提交，或与系统默认完全相同的模板 | 400（非官方投稿） |
| 模板校验失败、key 不存在、组件嵌套 `{{>`、脱敏后空模板或 `prepare`/提交超 1 MiB | 400；校验失败响应保留错误列表 |
| 分享的模板或 Skill 引用了提交者不存在的组件 | 400；`errors` 指向原文行号 |
| 非法枚举、空驳回原因、schema 元数据字段超长 | 422 |
| 风格 content 字段或模板段超长 | 400（服务层与模板校验） |
| 超过请求体限制 | 400（沿用 `UploadLimitMiddleware` 的上传限制响应） |

## 5. Good / Base / Bad 用例

- Good：A 提交 → 管理员通过 → B 点赞和导入；A 更新待审核时 B 仍读旧内容，通过后内容更新且计数保留。
- Base：B 重复导入风格得到两条副本，下载数仅增加一次；重复点赞仍只有一条记录。
- Bad：先覆盖模板再校验，校验报错后旧内容已经丢失；或把匿名作者 id 放进公共响应。

## 6. 必需的测试

`tests/test_workshop.py` 覆盖跨用户 404、普通用户管理接口 403、匿名不泄露作者、删除作者后保留条目与计数、提交级联删除。
同时覆盖审核旧版保留与 409、管理员官方标记、分类标签调整、下架归属与恢复、中文 / 通配符标签筛选与分页。
点赞 / 取消点赞必须检查记录与计数；重复和并发调用不得重复计数。
导入测试检查独立风格副本、模板启用、当前生效内容可恢复、同文导入版本、模板升级校验失败无写入。
迁移测试检查四张表、外键动作、部分唯一索引及 downgrade 不影响原用户数据。
`tests/test_workshop_expansion.py`（SQLite + 真实 PostgreSQL 16 双库参数化）覆盖 `0102` 升降级与有损降级硬拒、`sqlite_restore` 双向与缺表校验、`POST /prepare` 归属与 `notices`、四类新资产脱敏/展开/内置预设拦截、`novel_template` 脱敏导入后建书、审核/匿名/官方审计字符统计、并发导入序列化、`409 workshop_import_conflict` 零副作用与连续冲突改名、配额及 `drama` 插件停用守卫。
前端 `workshop.test.ts`、`utils/workshop.test.ts`、`workshopUI.test.ts`、`noHardcodedColors.test.ts` 覆盖全站改名「创作工坊」、6 类分类轨与官方发布 3 组下拉、Specimen 卡片、统一 `WorkshopContent` 结构化预览（包内 `ref` 映射中文名、`drama_workflow` 参数白名单且工坊 chunk 零 React Flow / Three.js 依赖泄漏）、`ShareToWorkshopModal` `prepare` 脱敏核对与合法分页选源（小说模板 `page_size <= 50`、画布工作流走 `/api/v1/plugins/drama/canvas-workflows`）、`409` 另存冲突弹窗及四处个人资产库分享入口。

## 7. 错误写法 vs 正确写法

```python
# 错误：每次请求都加计数，重试会重复累计。
item.download_count += 1

# 正确：只在首次插入用户导入记录时更新，且与导入写入同一事务。
if inserted:
    await db.execute(update(WorkshopItem).where(WorkshopItem.id == item_id).values(
        download_count=WorkshopItem.download_count + 1,
    ))
```

前端Browse按actor ID+workshop.read布尔重建：撤read时即使刷新500也立即撤下隐藏条目/匿名真名，不能仅reload保留旧data；个人分享区只按actor隔离，无关revision不清草稿。

```python
# 错误：把原文（含 `{{> ban }}`）写进快照——其他用户导入后引用的是他们并不存在的组件
prompt_service.ensure_valid(tpl, system, user)
return {"system": system, "user": user}
# 正确：用提交者的组件展开后校验，并保存展开结果
system, user = prompt_service.ensure_valid(tpl, system, user, contents)
```

禁止为了分享模板绕过现有沙箱校验，禁止在前端拼装真实作者署名，禁止在审核通过前覆盖已发布正文。

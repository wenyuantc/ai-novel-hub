# 需求文档（PRD）：创作工坊扩容（Skill、提示词组件、小说模板/设定卡与画布工作流 · F-04）

## 1. 目标与用户价值

当前实例内工坊（`WorkshopPage.tsx` / `workshop_service.py`）仅支持分享与导入 `style`（写作风格）和 `prompt`（提示词模板覆盖），而平台已成熟的四类高价值账号级创作资产——**`SKILL.md` 写作技能**、**提示词组件（`{{> slug }}`）**、**个人小说模板 / 设定卡包（`NovelTemplate`）** 与 **短剧画布工作流模板（`DramaCanvasWorkflow`）**——仍只能通过线下文件传递。

本任务将「提示词工坊」升级为完整的**「创作工坊」**，在保持既有审核状态流转、匿名投稿、上下架、点赞/下载原子计数与 RBAC 审计机制 100% 兼容的前提下，打通上述四类资产的**引用展开与隐私脱敏投稿、审核后台结构化预览、重名冲突可控的一键导入个人库**全链路闭环。

---

## 2. 已核实代码基线事实

1. **工坊存储与迁移约束**（`backend/app/models/workshop.py`、`0020_prompt_workshop.py`、`backend/app/schemas/workshop.py`、`backend/app/main.py:259`）：
   - `workshop_items`、`workshop_submissions`、`workshop_likes`、`workshop_imports` 均为实例级/账号级表，不属于单书项目表（不进入 `project_transfer/registry.py` 的 `RULES` 或 `NOT_EXPORTED`；单书备份 `exporter.VERSION` 保持 `30`，`exporter.APP_SCHEMA` 随最新迁移升级为 `"0102"`）。
   - `WorkshopContent.kind` 当前为 `String(8)`，必须通过 Alembic `0102` 迁移拓宽至 `String(32)` 并增加 `kind` 枚举 `CHECK` 约束、非旧类型存在时的有损 `downgrade` 硬拒及 `sqlite_restore.py` 双向结构校验。
   - `WorkshopContent.content` 在 SQLAlchemy 底层已为 `JSON` 列，仅 Pydantic `WorkshopSubmit.content` 旧写为 `dict[str, str]`；工坊提交请求体受 `UploadLimitMiddleware` 与 `MAX_BODY_BYTES`（`1 MiB`）约束。
2. **四类目标资产均已具备成熟的账号级表与校验基建**：
   - `skill`（`backend/app/models/skills_mcp.py`、`schemas/skill.py`、`services/skill_service.py`）：含 `slug`（`SLUG_RE`）、`name`、`description`、`category`、`triggers`（`<= 10`）、`body`（`<= 50,000` 字）、`inputs`（`list[SkillInputDef]` 自定义表单）及 `references`（`<= 20` 篇，单篇 `<= 100,000` 字）；每用户上限 `100` 个，`(owner_user_id, slug)` 唯一；离开本人时须经严格组件展开使正文不含 `{{> }}`。
   - `prompt_component`（`backend/app/models/prompt_components.py`、`schemas/prompt_component.py`、`services/prompt_component_service.py`）：含 `slug`、`name`、`description`、`content`（`<= 20,000` 字），禁止嵌套 `{{> }}`；每用户上限 `200` 个，`(user_id, slug)` 唯一。
   - `novel_template`（`backend/app/models/novel_templates.py`、`schemas/novel_template_snapshot.py`、`services/novel_template_service.py`）：严格白名单 `NovelTemplateSnapshot`（`ainovel.novel-template` v1），原生支持任意组合 `config`、`characters`、`world_settings`、`organizations`、`careers`、`outlines` 及字段/分类/关系定义，天然统一承载**小说骨架模板**与**纯世界观/职业/势力设定卡包**；私有快照可包含 `ai_settings.ai_mode == "never"` 的私密条目、`ai_hidden_builtin_fields`、`ai_hidden=True` 的自定义字段及外部二进制表 `novel_template_images`。
   - `drama_workflow`（`backend/app/plugins/drama/canvas_models.py`、`canvas_schemas.py`、`services/canvas_workflows.py`）：含 `name`、`description`、`graph`（`CanvasWorkflowGraph`：`nodes`、`edges`、`groups`，已含无环/连线角色校验与 `stage3d` 跨剧 `character_id` 剥离）；每用户上限受动态插件设置 `max_workflows_per_user`（默认 `100`）约束。
3. **审核、匿名与 RBAC 审计契约**（`backend/app/core/permissions.py:47-54`、`services/workshop_service.py`）：
   - 沿用 `workshop.read` / `approve` / `reject` / `publish` / `update` / `hide` / `unhide` / `delete` 权限集、`AuditOperation` 审计记录、匿名作者保护（仅本人与具备 `workshop.read` 的管理员可见真实用户名）、每用户最多 `20` 条 `pending` 投稿、`uq_workshop_pending_item` 唯一约束及防死锁加锁顺序（先锁 `User` -> 再锁 `WorkshopItem` -> 再更新 `WorkshopSubmission`）。

---

## 3. 功能需求

### R1 · 扩展 `WorkshopKind` 至 6 类资源与全入口投稿打通
1. `WorkshopKind` 扩展为：`style` | `prompt` | `skill` | `prompt_component` | `novel_template` | `drama_workflow`。
2. 导航与工坊页（`WorkshopPage.tsx`、`StudioNavigation.tsx`）统一升级名称为**「创作工坊」**（保留原路由 `/workshop`），支持按 6 类 `kind` 筛选、分类与标签过滤、关键词搜索及「最新分享 / 最多点赞 / 最多下载」排序；具备 `workshop.publish` 权限的管理员可直接发布任意类型的官方资源。
3. 在四处个人资产管理界面补充「分享到工坊」入口（同时在工坊页「我的分享」引导条补齐对应个人库直达链接）：
   - `SkillsPage.tsx`（仅本人私有 Skill 可分享；全局内置 Skill 不显示原样分享按钮，复制修改为个人 Skill 后可分享）；
   - `PromptComponentsPage.tsx`（个人提示词组件行/抽屉）；
   - `NovelTemplatesPage.tsx`（个人小说模板/设定卡包列表项）；
   - `CanvasSources.tsx` / 画布个人工作流模板管理区（个人已保存工作流模板，短剧插件启用时可见）。

### R2 · 投稿前服务端引用展开、隐私脱敏与内置防照搬校验
1. **来源预准备接口（`POST /api/v1/workshop/prepare`）与提交二次硬校验**：
   - 前端从个人资产发起分享时，调用 `POST /api/v1/workshop/prepare`（传入 `kind` 与 본인 `source_id`）由服务端读取本人私有资产，执行组件展开或隐私脱敏后返回可直接填入分享弹窗的规范化 `content` 与**脱敏/展开摘要（`prepare_notices`）**；管理员直接发布官方条目、作者修改重提或更新已发布条目时，`POST /api/v1/workshop/submissions` 与 `POST /api/v1/workshop/admin/items` 在服务端 `_clean_content` 中**再次执行完整校验与脱敏**，杜绝绕过前端提交未脱敏或非法 JSON。
2. **四类新增资产校验规则**：
   - **`skill`**：正文含 `{{> slug }}` 时以**提交者本人**组件库执行 `expand_strict` 严格展开（组件缺失或语法错误返回 `400` 并附行号明细），落库快照永不含 `{{> }}`；校验 `slug`、`skill_category`、`triggers`（`<= 10`）、非空 `body`（`<= 50,000` 字）、`inputs`（`check_input_defs`）与 `references`（`<= 20` 篇）；与系统内置 Skill（`load_builtin()`）完全一致的内容拒绝原样投稿（`400`）。
   - **`prompt_component`**：校验 `slug`、非空 `content`（`<= 20,000` 字），若含 `{{>` 则以 `400` 拒绝嵌套组件引用。
   - **`novel_template`（含纯设定卡包）**：
     - 自动剔除所有 `ai_settings.ai_mode == "never"` 的私密设定条目（角色/世界观/组织/职业），并同步清理指向被剔除 `ref` 的关系、组织成员、职业挂接、组织 `parent_ref`、细纲 `character_refs`、单向 `ai_link_refs` 及引用型自定义字段值；
     - 自动剔除 `field_definitions` 中 `ai_hidden == True` 的私密字段定义（含对应条目字段值与引用该字段的分类规则；若分类无剩余规则则一并移除）及 `custom_text_fields` 中 `ai_hidden == True` 的私密文本字段；
     - 对保留条目中列于 `ai_settings.ai_hidden_builtin_fields` 的内建字段清空为安全默认值（字符串置 `""`、`power_level` 置 `None`、`life_status` 置 `"alive"`、职业 `stages` 清空各阶段私密 `description` 并保留阶段名以维持挂接引用完整），随后将 `ai_hidden_builtin_fields` 置 `[]`；
     - 统一剥离二进制设定缩略图（所有 `image_ref = None`，`counts.images = 0`），重算 `counts` 并通过 `NovelTemplateSnapshot.model_validate` 完整图校验；若脱敏后既无 `config` 又无任何设定/章纲条目则返回 `400`；整体提交请求 `<= 1 MiB`。
   - **`drama_workflow`**：通过 `CanvasWorkflowGraph.model_validate`、`_validate_workflow_graph`（无环、节点/分组键唯一、连线角色合法）、节点时长硬上限校验，并对 `stage3d` 节点执行 `sanitize_stage3d_for_workflow` 剥离单剧 `character_id`；与前端/智能体内置预设工作流拓扑及参数完全一致时拒绝原样投稿（`400`）。

### R3 · 卡片摘要、详情抽屉与审核后台结构化预览
1. 列表卡片（`WorkshopItemCard`）展示资源类型标签与类型专属紧凑摘要（如 Skill 的触发词/输入项数/参考资料数、组件的 `{{> slug }}` 与字数、小说模板的角色/世界观/组织/职业/章纲计数、画布工作流的节点/连线/分组计数）。
2. 详情抽屉（`WorkshopItemDrawer`）与管理员审核面板（`ReviewPanel`）共用统一结构化内容视图（`WorkshopContent`），零原始大段 JSON 裸露：
   - `skill`：展示推荐标识/触发词、自定义输入表单定义表（名称/类型/必填/默认值/选项）、Markdown/纯文本工作流正文及可折叠参考资料列表；
   - `prompt_component`：展示推荐引用写法 `{{> slug }}` 与组件正文；
   - `novel_template`：展示立项配置概览（题材/核心前提/简介/风格摘要）及「角色 / 世界观 / 组织 / 职业 / 章纲」分栏结构化清单预览；
   - `drama_workflow`：展示节点类型分布、分组与有向连线拓扑清单（`源节点 -> 目标节点 [连线角色]`）及各节点标题/提示词/关键参数预览。

### R4 · 一键导入个人库与重名/重标识冲突可控交互
1. 保持既有 `style`（自动生成不重名副本）与 `prompt`（差异对比确认后覆盖并备份历史版本）行为零回归。
2. 对新增四类资产，`POST /api/v1/workshop/items/{id}/import` 支持冲突策略参数 `{ on_conflict: "fail" | "rename", target_name?: string, target_slug?: string }`（默认 `on_conflict = "fail"`）：
   - 先校验目标个人库配额（Skill `<= 100`、提示词组件 `<= 200`、画布工作流受 `max_workflows_per_user` 约束且要求短剧插件处于启用态）；
   - 检测目标个人库是否存在同名（`name`）或同标识（`slug`，适用于 `skill` 与 `prompt_component`）资源：
     - 无冲突时直接一步导入个人库；
     - 存在冲突且 `on_conflict == "fail"` 时，不写入任何业务记录、不递增 `download_count`，返回 `409`（`code = "workshop_import_conflict"`）并附带服务端计算好的不冲突建议值 `suggested_name` / `suggested_slug`；
     - 前端捕获该 `409` 后弹出清晰的冲突确认框，允许用户确认**「以建议新名称/新标识另存导入」**（可微调名称/标识后以 `on_conflict = "rename"` 提交）或**「跳过取消」**，绝不静默覆盖用户既有私有资产。
3. 导入成功后，首次导入原子写入 `WorkshopImport` 并 `download_count + 1`；详情抽屉提供直达对应个人库页面（`/skills`、`/prompt-components`、`/novel-templates` 等）的快捷链接；导入到个人小说模板库的模板可直接用于既有「从模板创建新书」流程。

### R5 · 视觉一致性与响应式约束
- 全程复用「知页」既有 `var(--color-*)` 与 Ant Design `theme.useToken()` 语义令牌，零新增硬编码色值（`noHardcodedColors.test.ts` 零豁免），桌面端与 `375px` 移动端抽屉/弹窗均无横向溢出。

---

## 4. 明确不在本次范围内（Out of Scope）

1. **将工坊导入的 `novel_template`（设定卡包）直接合并注入已有连载作品**（已由用户拍板采用方案 A：导入落点统一为个人「小说模板库」用于开新书，不引入跨书字段类型合并与已有作品同名角色合并）。
2. **在工坊内携带二进制图片/音视频附件**（小说模板配图与画布节点运行期媒体结果不进入工坊 JSON 快照，保持纯文本结构化资产 `<= 1 MiB`）。
3. **跨实例云端中心市场同步**（工坊仍为本实例内多用户共享与审核机制）。

---

## 5. 验收标准（Acceptance Criteria）

- **AC-1（迁移与恢复安全）**：Alembic `0102` 成功拓宽 `workshop_items.kind` 与 `workshop_submissions.kind` 并施加 6 类枚举约束；当存在任一新增 4 类工坊条目或投稿记录时，`downgrade` 在 SQLite 与 PostgreSQL 上均硬拒有损降级；无新类型记录时可无损降级回 `0101`；`sqlite_restore.py` 完成 `0101 <-> 0102` 双向快照校验，单书备份保持 `v30`（`APP_SCHEMA = "0102"`）。
- **AC-2（引用展开与隐私脱敏零泄露）**：分享含 `{{> slug }}` 的私有 `skill` 时，提交快照中的正文已严格展开为纯文本且保留 `inputs` 与 `references`（缺失组件报 `400`）；分享含 `ai_mode="never"` 私密角色、`ai_hidden` 内建/自定义字段及缩略图的 `novel_template` 时，提交快照与公开详情中 100% 不含上述私密数据与 `image_ref`，且脱敏后快照仍合法通过 `NovelTemplateSnapshot` 图校验；原样提交内置 Skill 或内置画布工作流被 `400` 拦截。
- **AC-3（审核、匿名与 RBAC 一致性）**：4 类新资产的普通用户投稿（`pending` -> 管理员 `approve`/`reject`、作者 `withdraw`、已发布条目提交更新在审核前保留旧版与计数）、匿名投稿身份隔离（普通用户不可见匿名作者真名，`workshop.read` 管理员可见 `author_username`）、`workshop.publish` 官方直发、上下架与删除审计日志均与既有工坊机制完全一致。
- **AC-4（结构化预览）**：工坊浏览卡片、详情抽屉与管理员审核抽屉对 `skill`、`prompt_component`、`novel_template`、`drama_workflow` 均渲染清晰的结构化视图（含输入项表、参考资料折叠、五类设定/章纲分级清单、画布节点与连线拓扑），无裸 JSON 堆砌。
- **AC-5（一键导入、重名冲突提示与配额守卫）**：无重名/重 `slug` 时一键导入对应个人库（导入后的小说模板可正常创建新书，导入的 Skill/组件/画布工作流在各自页面立即可用）；遇同名或同 `slug` 时默认返回 `409 workshop_import_conflict` 且不扣配额不加下载数，确认另存重命名导入后成功落库并首次原子 `+1` 下载计数；超出个人库上限或短剧插件停用时返回明确 `400`/`409` 错误提示。
- **AC-6（工程质量门禁）**：后端 `ruff check` 与 SQLite + PostgreSQL 测试全绿；前端 `eslint`、`vitest`（含 `noHardcodedColors.test.ts` 零豁免）与 `tsc -b && vite build` 全绿。

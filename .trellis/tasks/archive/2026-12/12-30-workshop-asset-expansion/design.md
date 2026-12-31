# 技术设计文档（Design）：创作工坊扩容（F-04）

## 1. 架构与数据模型变更

### 1.1 Alembic 迁移 `0102_workshop_asset_expansion.py` 与 `sqlite_restore.py`
- **表结构变更**：
  - 将 `workshop_items.kind` 与 `workshop_submissions.kind` 由 `sa.String(8)` 拓宽至 `sa.String(32)`。
  - 在两张表上新增命名检查约束 `ck_workshop_items_kind` 与 `ck_workshop_submissions_kind`：
    `kind IN ('style', 'prompt', 'skill', 'prompt_component', 'novel_template', 'drama_workflow')`。
  - 在 `workshop_items(kind)` 上补充索引 `ix_workshop_items_kind`（加速按类型筛选浏览）。
  - SQLite 使用 `batch_alter_table` 重建表时，完整保留 `uq_workshop_pending_item` 条件唯一索引（`WHERE status = 'pending'`）、既有全部外键（`author_id -> users.id ON DELETE SET NULL`、`item_id -> workshop_items.id ON DELETE CASCADE`、`submitter_id -> users.id ON DELETE CASCADE`、`reviewer_id -> users.id ON DELETE SET NULL`）与索引。
- **有损降级硬拒（`downgrade()`）**：
  - PostgreSQL 执行 `LOCK TABLE workshop_items, workshop_submissions IN ACCESS EXCLUSIVE MODE`；SQLite 在写事务中检查。
  - 若 `workshop_items` 或 `workshop_submissions` 中存在 `kind NOT IN ('style', 'prompt')` 的记录，立即抛出 `RuntimeError("存在扩容工坊资产或投稿记录，拒绝执行有损降级 0102 -> 0101")`。
  - 无新类型数据时安全恢复为 `String(8)` 并移除新增约束与 `ix_workshop_items_kind`。
- **整库备份与单书备份边界**：
  - `backend/app/services/backups/sqlite_restore.py` 增加 `revision >= 102` 的双向校验（检查两表 `kind` 列长度/`ck_workshop_*_kind` 约束与 `ix_workshop_items_kind` 索引在 `>= 102` 存在、`< 102` 不存在）。
  - 工坊四表均为账号/实例级资源（无 `project_id`），不注册进 `project_transfer/registry.py`；仅将 `backend/app/services/project_transfer/exporter.py` 的 `APP_SCHEMA` 由 `"0101"` 同步更新为 `"0102"`（`VERSION` 保持 `30`），并同步测试集中的 `(30, "0101") -> (30, "0102")` 断言。

---

## 2. 六类 `WorkshopKind` 的 `content` 规范化契约

`WorkshopContent.content` 在 ORM 层声明为 `Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)`，在 Pydantic Schema 层（`backend/app/schemas/workshop.py`）按 `kind` 严格校验结构，禁止多余未知键：

| `kind` | `prompt_key` | `content` 规范化 JSON 结构 | 投稿校验与脱敏/展开规则（`_clean_content`） |
| --- | --- | --- | --- |
| `style` | `None` | 既有 11 项风格字符串字典 | 保持既有 `style_service.FIELD_LIMITS` 与禁止原样分享 `PRESET_STYLES` |
| `prompt` | 必填合法模板 `key` | `{"system": str, "user": str}` | 保持既有本人 `{{> }}` 组件展开、`prompt_service.ensure_valid` 与禁止原样分享系统默认 |
| `skill` | `None` | `{"slug": str, "skill_category": str, "triggers": list[str], "body": str, "inputs": list[SkillInputDef], "references": list[{"title": str, "content": str}]}` | 1. 校验 `slug`（`check_slug`）、`skill_category`（`<=30`）、`triggers`（`normalize_triggers`，`<=10`）、`inputs`（`check_input_defs`）、`references`（`<=20` 篇，标题合法且每篇 `<=100,000` 字）；<br>2. `body` 非空且展开后 `<=50,000` 字：若含 `{{>`，读取**提交者本人**组件执行 `expand_strict`（错误映射行号返回 `400`），写入快照的正文不含 `{{>`；<br>3. 与 `app.skills.load_builtin()` 任一内置 Skill 内容一致时（非官方发布）返回 `400`「内置预设 Skill 不能原样分享到工坊，请修改后再提交」 |
| `prompt_component` | `None` | `{"slug": str, "content": str}` | 校验 `slug`（`check_slug`）、`content.strip()` 非空且 `<=20,000` 字；若 `has_refs(content)` 为真返回 `400`「组件内不能引用其他组件」 |
| `novel_template` | `None` | `{"snapshot": NovelTemplateSnapshot, "counts": {"characters": int, "world_settings": int, "organizations": int, "careers": int, "outlines": int, "images": 0}, "include_config": bool}` | 执行服务端幂等脱敏函数 `sanitize_novel_template_snapshot`（详见 §2.1），重验 `NovelTemplateSnapshot.model_validate`，重算 `counts`（`images=0`）；若 `snapshot.config is None` 且五类计数全为 `0` 则返回 `400`「脱敏后模板无可分享的公开内容」；紧凑序列化总请求体 `<= 1 MiB` |
| `drama_workflow` | `None` | `{"graph": CanvasWorkflowGraph, "node_count": int, "edge_count": int, "group_count": int}` | 1. `CanvasWorkflowGraph.model_validate` + `canvas_workflows._validate_workflow_graph` + 节点时长 `DRAMA_HARD_LIMITS` 校验；<br>2. 对所有 `stage3d` 节点执行 `sanitize_stage3d_for_workflow` 剥离项目私有 `character_id` 并校验 3D 场景 Schema；<br>3. 与内置画布预设工作流拓扑及节点配置完全相同时（非官方发布）返回 `400` |

### 2.1 `novel_template` 隐私脱敏算法（`sanitize_novel_template_snapshot`）
输入任意待提交 `snapshot` 字典，按以下确定性步骤生成零私密泄露的新 `NovelTemplateSnapshot` 并统计脱敏计数：
1. **剔除私密条目**：遍历 `characters`、`world_settings`、`organizations`、`careers`，凡 `entry.ai_settings.ai_mode == "never"` 的条目整条移除，记录被移除的 `removed_refs` 集合与 `stripped_private_entries` 数量。
2. **剔除私密自定义字段定义**：从 `field_definitions` 中移除 `ai_hidden == True` 的定义（记录 `removed_def_refs`），同步清理 `categories` 中 `definition_ref in removed_def_refs` 的规则（规则清空的分类整条移除）。
3. **清理保留条目内部私密字段与配图**：
   - 移除 `entry.fields` 中 `definition_ref in removed_def_refs` 的快照；对保留的引用型字段（`field_type == "reference"`），若 `value == {"entry_ref": r}` 且 `r in removed_refs`，将 `value` 置为 `None`；
   - 移除 `entry.custom_text_fields` 中 `ai_hidden == True` 的项；
   - 遍历 `entry.ai_settings.ai_hidden_builtin_fields`：按字段类型重置为安全默认值（字符串属性置 `""`，`organization.power_level` 置 `None`，`character.life_status` 置 `"alive"`，`career.stages` 将各阶段的 `description` 置 `""` 并保留阶段 `ref`/`name`/`position` 以保持职业阶段引用有效），随后将 `entry.ai_settings.ai_hidden_builtin_fields` 置为 `[]`；
   - 过滤 `entry.ai_link_refs = [r for r in entry.ai_link_refs if r not in removed_refs]`；
   - 若为 `TemplateOrganization` 且 `parent_ref in removed_refs`，将 `parent_ref` 置为 `None`；
   - 将 `entry.image_ref` 统一置为 `None`（计数 `stripped_images`）。
4. **清理跨实体关联与细纲引用**：
   - `relationships` 仅保留 `a_ref not in removed_refs and b_ref not in removed_refs`；
   - `memberships` 仅保留 `organization_ref not in removed_refs and character_ref not in removed_refs`；
   - `assignments` 仅保留 `character_ref not in removed_refs and career_ref not in removed_refs`；
   - `outlines[].plans[]` 中过滤 `character_refs = [r for r in plan.character_refs if r not in removed_refs]`。
5. **严格重验**：将清理后结构送入 `NovelTemplateSnapshot.model_validate` 校验图完整性，并返回 `(validated_snapshot, counts, SanitizationReport)`。

---

## 3. API 端点与导入冲突协议

共同前缀：`/api/v1/workshop`

### 3.1 新增：从本人资产预构建分享草稿
- **`POST /api/v1/workshop/prepare`**
  - 请求体：`WorkshopPrepareRequest { kind: Literal["skill", "prompt_component", "novel_template", "drama_workflow"], source_id: PositiveInt }`
  - 权限：登录用户；仅允许读取**当前用户本人拥有**的源资产（他人资产或全局 Skill 返回 `404`；其中 `drama_workflow` 若短剧插件被全站禁用返回 `409 feature_plugin_disabled`）。
  - 行为：在服务端完成 `skill` 组件严格展开（带参考资料与输入项拼装）或 `novel_template` 隐私脱敏与体积预检（若脱敏后 JSON 超出工坊 `1 MiB` 上限则提前返回清晰 `400` 提示精简模板范围）。
  - 响应体：`WorkshopPrepareOut { kind, name, description, content: dict[str, Any], notices: list[str], byte_size: int }`（`notices` 如：`["已自动展开 2 处提示词组件引用"]`、`["已自动剥离 1 个对 AI 隐藏的私密设定、3 项隐藏字段与 2 张设定配图"]`）。

### 3.2 扩展：浏览、详情与投稿
- `GET /api/v1/workshop/items`、`GET /api/v1/workshop/mine/items`、`GET /api/v1/workshop/items/{id}`、`POST /api/v1/workshop/submissions`、`POST /api/v1/workshop/admin/items`：
  - `kind` 支持全部 6 种类型。
  - **列表轻量摘要优化**：为避免列表页一次拉取 12~48 个 `novel_template` / 多参考资料 `skill` 导致数 MB 响应延迟，`WorkshopItemOut` 新增派生只读字段 `summary: WorkshopContentSummary`（服务端从 `content` 提取紧凑统计：如 `triggers`、`input_count`、`reference_count`、`slug`、`char_count`、`counts`、`node_count`/`edge_count`/`group_count`、`preview_text`），同时 `WorkshopItemOut.content` 保持完整结构以100% 兼容既有调用与单测（单条上限受 `1 MiB` 约束，默认 `page_size=12` 安全可控）。

### 3.3 扩展：一键导入与冲突解决方案（`POST /api/v1/workshop/items/{item_id}/import`）
- **请求体（可选，兼容无请求体空调用）**：
  ```python
  class WorkshopImportRequest(BaseModel):
      model_config = ConfigDict(extra="forbid")
      on_conflict: Literal["fail", "rename"] = "fail"
      target_name: str | None = Field(default=None, min_length=1, max_length=100)
      target_slug: str | None = Field(default=None, min_length=1, max_length=48)
  ```
- **各类型导入与重名/配额行为（均在 `User` 行锁 + `WorkshopItem` 行锁同一事务内执行）**：
  1. `style` / `prompt`：完全保持既有逻辑（`style` 自动重命名副本；`prompt` 校验模板并保存历史版本覆盖）。
  2. `skill`：
     - 先检查本人私有 Skill 数量 `< MAX_SKILLS_PER_OWNER (100)`，超限返回 `400`；
     - 目标 `name = target_name or item.name`、`slug = target_slug or item.content["slug"]`；
     - 检查本人私有 Skill 是否已占用 `slug` 或同名 `name`：
       - 若冲突且 `on_conflict == "fail"`（且用户未显式提供不冲突的 `target_name`/`target_slug`）：抛出 `409 ConflictError("个人技能库已存在同名或同标识的 Skill", extra={"code": "workshop_import_conflict", "kind": "skill", "conflict_slug": bool, "conflict_name": bool, "suggested_name": unique_skill_name, "suggested_slug": unique_skill_slug})`；
       - 若无冲突或 `on_conflict == "rename"`：自动采用建议的不冲突 `name` / `slug`（若用户显式传入 `target_name`/`target_slug` 仍冲突则继续返回 `409 workshop_import_conflict`），新建私有 `Skill`（含 `inputs`、`triggers`、`category`、`body`）与有序 `SkillReference` 行。
  3. `prompt_component`：
     - 先检查本人组件数 `< MAX_COMPONENTS (200)`；
     - 检查本人组件库 `slug` 或 `name` 冲突：`on_conflict == "fail"` 返回 `409 workshop_import_conflict`（带 `suggested_name` / `suggested_slug`），`on_conflict == "rename"` 以不冲突名称与标识新建 `PromptComponent`（`revision=1`）。
  4. `novel_template`：
     - 重新校验 `NovelTemplateSnapshot.model_validate(item.content["snapshot"])`；
     - 检查本人 `NovelTemplate` 是否存在同名 `name`：`on_conflict == "fail"` 返回 `409 workshop_import_conflict`（带 `suggested_name`），`on_conflict == "rename"` 以不冲突名称写入 `NovelTemplate(owner_id=viewer.id, name=..., description=item.description, snapshot=..., counts=..., source_title=f"创作工坊：{item.name}", revision=1)`（无图片行）。
  5. `drama_workflow`：
     - 检查 `drama` 插件当前已启用（未启用返回 `409`「短剧功能插件当前未启用，无法导入画布工作流」），并读取 `get_drama_settings(db)` 检查本人工作流数 `< limits.max_workflows_per_user`；
     - 重新校验 `CanvasWorkflowGraph` 与节点时长设置；
     - 检查本人 `DramaCanvasWorkflow` 是否存在同名 `name`：`on_conflict == "fail"` 返回 `409 workshop_import_conflict`（带 `suggested_name`），`on_conflict == "rename"` 以不冲突名称新建 `DramaCanvasWorkflow`。
- **响应体 `WorkshopImportOut`**：
  ```python
  class WorkshopImportOut(BaseModel):
      style_id: int | None = None
      prompt_key: str | None = None
      skill_id: int | None = None
      component_id: int | None = None
      novel_template_id: int | None = None
      workflow_id: int | None = None
      imported_name: str | None = None
      imported_slug: str | None = None
      download_count: int
      imported: bool = True
  ```
- **计数不变量**：仅当真正落库成功且首次写入 `(item_id, viewer.id)` 至 `workshop_imports` 时，才在同一事务将 `download_count + 1`；返回 `409 workshop_import_conflict` 或用户选择「跳过取消」时，零业务行写入、零下载数变化。

---

## 4. 前端交互与组件架构

1. **类型与工具层**（`frontend/src/api/types.ts`、`frontend/src/api/workshop.ts`、`frontend/src/utils/workshop.ts`）：
   - 扩展 `WorkshopKind` 联合类型、`WORKSHOP_KINDS` 映射、`WorkshopPrepareOut`、`WorkshopImportRequest`、`WorkshopImportConflict` 解析辅助纯函数。
2. **分享弹窗升级（`ShareToWorkshopModal.tsx`）**：
   - 支持两种进入模式：
     - **从个人资产发起**（传入 `prepareSource: { kind, sourceId }` 或预构建的 `initial`）：自动调用 `workshopApi.prepare` 加载已展开/已脱敏快照，在顶部展示醒目的脱敏/展开提示条（`notices`）与只读结构化快照核对摘要；允许修改工坊展示名称、分享说明、题材分类、标签与匿名开关；`skill` / `prompt_component` 允许微调推荐标识 `slug`。
     - **已发布条目更新 / 被驳回重提 / 管理员直发官方内容**：对于 `skill` / `prompt_component` 可直接在表单编辑或从个人库挑选载入；对于 `novel_template` / `drama_workflow` 支持从本人已有小说模板列表或个人画布工作流列表一键选择载入快照（更新时也可直接保留原快照仅改说明/元数据或换选新版本源资产）。
3. **结构化内容预览组件（`WorkshopContent.tsx`）**：
   - 同时服务于 `WorkshopItemDrawer.tsx`（浏览详情）与 `ReviewPanel.tsx`（投稿记录 & 管理员审核），按 6 种 `kind` 分别渲染可读性高的「知页」风格卡片/表格/折叠面板（严禁裸打印 JSON 字符串）。
4. **冲突另存弹窗（`WorkshopImportConflictModal` / 内嵌于 `WorkshopItemDrawer.tsx`）**：
   - 点击「导入到我的...」时，若无冲突则直接成功提示并展示「前往查看」链接；若收到 `409 workshop_import_conflict`，弹出轻量冲突处理对话框，展示冲突原因及服务端建议的新名称（与新 `slug`），支持用户直接编辑新名称/新标识后点击「另存导入」或点击「跳过取消」。
5. **四处个人库快捷分享按钮**：
   - `SkillsPage.tsx` / `SkillCard.tsx`（本人私有 Skill 增加「分享到工坊」操作）；
   - `PromptComponentsPage.tsx`（组件列表操作区增加「分享到工坊」）；
   - `NovelTemplatesPage.tsx`（模板列表项操作区增加「分享到工坊」）；
   - `frontend/src/plugins/drama/canvas/CanvasSources.tsx`（个人工作流模板卡片操作区增加「分享到工坊」）。

---

## 5. 关键权衡与回滚策略

- **为何投稿快照采用自包含 JSON 而非外键引用源资产行？**
  - 与现有 `style` / `prompt` 工坊契约完全一致：源资产被作者事后修改或删除不应影响已审核上架的公开工坊版本，审核员看到的提交快照必须与未来所有用户导入的内容逐字节一致，无需跨用户暴露任何私有表外键。
- **回滚考量**：
  - 代码回滚前若未产生 4 类新资产记录，可直接 `alembic downgrade 0101`；若已产生新类型工坊资产，有损降级守卫会主动拦截保护现场数据不丢失。

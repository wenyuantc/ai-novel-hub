# 项目备份与导入（`ainovel.project`）/ EPUB 导出

> 来源任务：`10-23-project-io-reader`（不涉及迁移）。表结构与外键见 [database-guidelines.md](./database-guidelines.md)，
> 知识库分块 / 检索单元写入点见 [retrieval.md](./retrieval.md)，风格表见 [prompts-styles.md](./prompts-styles.md)，
> 快照结构见 [outline.md](./outline.md)。

---

## 场景：表规则注册表——新增与项目相关的表 / 列必须登记

### 1. 范围 / 触发条件

任何**新增表**（直接或经外键间接引用 `projects`）、**给已登记表新增外键列或 JSON 列**、或改变 JSON 列内容结构（尤其是开始在 JSON 里存 id）的改动。

### 2. 签名

```python
# backend/app/services/project_transfer/rules.py
@dataclass(frozen=True)
class TableRule:
    table: str; model; scope: Callable[[int], ColumnElement[bool]]   # 选出属于项目 pid 的行
    option: "versions" | "snapshots" | "generation_logs" | "inspiration" | None = None   # None = 核心数据
    fill: dict[str, "project" | "user"]       # 不导出，导入时填新项目 id / 导入者 id
    fk: dict[str, str]                        # 列 → 被引用表（导入时按「旧 id → 新 id」改写）
    deferred: frozenset[str]                  # fk 中先插 null、全部插完再回填的列（自引用 / 互相引用）
    custom: tuple[str, ...]                   # 由 exporter / importer 专门处理（风格 ref、全局关系类型）
    exclude: tuple[str, ...]                  # 不导出，导入时取默认 / 重算（注释写理由）
    json_refs: dict[str, JsonRemap]           # 含 id 的 JSON 列 → 重映射函数（remap.py）
    json_plain: tuple[str, ...]               # 不含 id 的 JSON 列
    str_refs: dict[str, Callable]             # 含 id 的字符串列（analysis_changes.field_key）
# backend/app/services/project_transfer/registry.py
PROJECT_RULE: TableRule
RULES: tuple[TableRule, ...]   # 核心表按依赖顺序排列
transfer_catalog().rules      # 完整导入顺序，包含当前实例已登记插件的规则
NOT_EXPORTED = {"agent_conversations": 理由, "agent_messages": 理由, "agent_changes": 理由,
                "tasks": 理由, "kb_chunks": 理由, "retrieval_chunks": 理由}   # 智能体三张表是运行时数据，不跨实例迁移
```

### 3. 契约

- **注册表还被智能体撤销复用**（`app/services/agent/effects.py`，见 [agent.md](./agent.md)「效果快照与撤销」）：`scope` 用于差异快照，`RULES` 的顺序是撤销时重新插入的顺序、
  逆序是删除顺序，`deferred` 列先插 null 再回填。调整 RULES 顺序或 deferred 时要同时跑 `tests/test_agent_effects.py`。
- 列的处理方式互斥并覆盖整张表：`id`（导出原值，导入由数据库分配新 id）/ fill / fk / custom / exclude / 其余原样。
- 当前登记：`project_notes`、`world_settings`（aliases登记json_plain）、`characters`、`organizations`（`parent_id` deferred）、`organization_members`、`relationship_types`
  （本项目自定义 + 本项目关系用到的全局预置，后者带 `global: true`）、`relationships`（`pair_low/high` 由 a/b 重算）、`relationship_history`、
  `careers`、`career_stages`、`character_careers`、`career_history`、`outlines`、`chapters`（`plan_id` deferred，`style_id` → `style_ref`）、
  `chapter_plans`、`chapter_characters`、`foreshadows`、`foreshadow_characters`、`foreshadow_history`、`generation_logs`（可选；`ai_config_id` /
  `task_id` / `model_source` / `model_config_owner_id` / `log_instance_key` / `model_config_instance_key` 不导出，导入时来源置未知、日志实例键由服务端重新生成）、`chapter_versions`（可选）、`chapter_analyses`（`task_id` 不导出）、`analysis_changes`、`story_memories`、`kb_settings`、
  `kb_documents`（`status` / `chunk_count` 重算）、`setting_timelines`、`setting_field_definitions`、`setting_field_options`、`setting_categories`、`setting_category_rules`、`setting_reference_handles`、`setting_text_fields`、`setting_progressions`、`outline_snapshots`（可选）、`inspiration_sessions`（可选；`project_id` / `converted_project_id`
  指向本项目的改写为新项目，指向其他项目的置空）。
- **用户级表不登记、也不写进 `NOT_EXPORTED`**（`skills`、`skill_references`、`mcp_plugins`，迁移 `0019`，见 [skills-mcp.md](./skills-mcp.md)；
  同类的还有 `ai_configs`、`prompt_overrides`、`book_imports`）：反射测试只沿「引用方 → 被引用方」方向从 `projects` 扩散，这三张表只引用 `users` /
  `skills`，不在「与项目相关」的集合里；`test_registry_covers_all_project_tables` 同时断言 `NOT_EXPORTED ⊆ 与项目相关的表`，把它们写进去测试会直接失败。
  反过来 `agent_messages.skill_id` 指向 `skills`，但 `agent_messages` 本身已在 `NOT_EXPORTED` 中，备份不含 Skill 引用；`agent_conversations.mcp_plugin_ids`
  同样随会话不导出。Skill / 插件属于用户而非作品，跨实例迁移走 Skill 的 SKILL.md / zip 导出与 `mcpServers` JSON 导入。
- `novel_templates` 与 `novel_template_images` 也是私人用户资源，不纳入单书注册表；`novel_template_creation_receipts` 引用结果作品，属于 `NOT_EXPORTED`，避免单书迁移意外重放或重建用户级建书意图。整库原生备份保留三表，见[个人小说模板](./novel-templates.md)。
- `project_covers` 属于项目表，但登记在 `NOT_EXPORTED`：图片二进制通过顶层可选 `cover` 字段导出导入，见 [项目封面](./project-cover.md)。
- **JSON 内的 id**（`remap.py`；普通可选引用对应不上时置 null／去掉并汇总警告；字段选项／handle等核心引用缺失必须整笔拒绝）：
  | 列 | 处理 |
  |---|---|
  | `chapter_plans.character_ids` | 角色 id 列表，去掉对应不上的 |
  | `analysis_changes.target / before / after` | 递归改写 `ANALYSIS_ID_KEYS`（`character_id` / `a_id` / `b_id` → 角色、`relationship_id`、`type_id`、`career_id`、`stage_id`、`organization_id`、`foreshadow_id`）与 `character_ids` 列表；以 `writeback_service` 实际写入的键为准 |
  | `analysis_changes.field_key` | `char:{cid}:x`、`rel:{rid}:x`、`relpair:{low}:{high}`（改写后重新取 min/max）、`career:{cid}:{career_id}`、`org:{org_id}:{cid}`、`fs:{fid}:x`；对应不上 → 空串 |
  | `setting_timelines.baseline` / `setting_progressions.value` | `setting_payload` 按语义重映射嵌套角色、关系类型、职业阶段等 ID；`stage_id` 裸整数依据字段语义映射，不能将普通整数当 ID。事件来源须与同项目主体一致。 |
  | `setting_text_fields.base_value` / `setting_progressions.value` | 按字段类型重映射option_id／reference_handle_id，包含inactive／orphan；text／line的普通文字不递归改写。缺核心依赖拒绝，不能静默清空。 |
  | `chapter_analyses.foreshadow_candidates` | 每项 `ref_id`（伏笔 id） |
  | `projects.reading_progress` | `chapter_id` → 章节；对应不上 / 结构不对 → 整个进度清空为 `{}`（计入警告「阅读进度…」），`ratio` 限制在 [0, 1]。项目先于章节插入，所以 importer 的 `_project` 先跳过 `PROJECT_RULE.json_refs` 的列，全部表插入并回填后由 `_project_refs` 改写（显式写回 `updated_at`）；预览的 `_dry_run_missing` 也会检查项目行 |
  | `consistency_issues.evidence` | 每处证据的 `chapter_id` → 章节；对应不上（证据章节已删除）→ `chapter_id` 置 null，引句、偏移与 `text_hash` 原样保留，计入警告「一致性问题证据…」 |
  | `outline_snapshots.data` | outlines / plans 的 `id`、plans 的 `outline_id` / `character_ids`、links 的三个 id；快照里已不存在的大纲 / 细纲分配**大于导入时该表最大 id** 的新 id（同一旧 id 得到同一新 id），指向已不存在章节的 link 去掉 |
- 历史表的 `changes`（关系 / 职业 / 伏笔）、`changes_raw`、记忆的 `characters` 等都按**名称**记录，不含 id（`json_plain`）。
  以后若在这些 JSON 里存 id，必须把它移到 `json_refs` 并写重映射函数。

### 4. 必需的测试

`tests/test_project_transfer.py::test_registry_covers_all_project_tables`（沿外键扩散找出所有与项目相关的表，必须等于完整登记表中的 rules ∪ not_exported ∪ {projects}）、
`test_registry_handles_every_fk_and_json_column`（每个外键列在 fk / fill / custom / exclude 之一；每个 JSON 列恰好在 json_refs 或 json_plain 之一；
fk 声明的被引用表与模型一致）、`test_registry_import_order`（非 deferred 的外键只能引用排在前面的表）。

### 5. 错误写法

```python
class NewThing(TimestampMixin, Base):        # 新表引用 projects / characters，却没登记
    character_id = mapped_column(ForeignKey("characters.id", ondelete="CASCADE"))
# → 备份里丢数据；反射测试失败
```

---

## 备份格式 v19–v24 与导出

- `GET /projects/{pid}/backup?versions=1&snapshots=0&logs=0&inspiration=0` → `application/json` 附件，
  `书名-备份-YYYYMMDD.ainovel.json`（RFC 5987）。他人项目 404。
- 结构：`{format: "ainovel.project", version: 30（当前最新；v25–v30 见文末演进补充，v24 引入作品级社区插件 KV，v19 引入短剧文字，v20–v22 扩展画布与分组/角色连线/时间线，v23 增加便签与审片批注，详见 drama.md）, exported_at, app_schema: "0102"（仅供参考，新增迁移时同步 exporter.APP_SCHEMA）,
  options, styles: [{ref, preset_key, name, 全部风格字段}], pen_name: string|null, project: {…, default_style_ref}, thumbnails: [{ref, mime_type, data}], tables: {表名: [行]}}`。
  `kb_settings` 也是数组（0 或 1 行）；行里保留原 `id` 与外键原值，`project_id` / `user_id` 不导出，`created_at` / `updated_at` 原样导出。
- v19 的核心组包含短剧的 13 张文字资料表。已登记插件处于停用状态时，导出、导入和估算仍遍历它贡献的规则。导入为剧、集、素材和分镜分配新的 ID，同时重映射来源章节、小说角色、地点和剧内素材引用。同一集的非空来源章节 ID 必须唯一，多个已删除章节各自保留标题和顺序。小说地点在建联后重新分类时仍保留原关联。
- v23 / `0090` 在既有 5 张画布备份表之后登记 `drama_canvas_comments`，便签随 `drama_canvas_nodes` 保留 `text` 与 `settings.title/color`。批注导出所有根与回复、锚点、署名快照、解决状态及时间戳；排除 `result_id/result_id_snapshot/author_id/resolved_by_id/operation_id`，不把原实例的媒体版本与用户身份带到新书。重映射 `canvas_id/node_id/parent_id`，其中 `parent_id` 登记 `deferred`，实际导入采用先根后回复并直接映射父 ID，避免临时无锚点根违反 CHECK，保持原 `updated_at`。
- `validate_canvas_backup` 与运行时共用锚点形态校验：同画布归属、匹配节点类型、有限坐标、整数毫秒、严格两层回复和每画布 1000 条（含回复）上限。便签仅允许标题与底色，禁止 AI 参数、引用、连线、结果和时间线轨道。`canvas_backup_state` 纳入按行批注摘要，捕捉增删、正文／解决状态／匿名化以及不更新 `updated_at` 的外键 `SET NULL`，导出期间变化返回 409 `plugin_data_changed`。
- 合法 v1–v22 的备份逐级补 `drama_canvas_comments=[]`，无需重绑原成员。任何 `version < 23` 文件夹带 `note` 节点或非空批注表，在较早迁移可能删除资料前即返回 400；不能只改 version 制造旧版 fixture。导入后批注不绑定结果，`result_outdated=false`；保留历史署名但 ID 与幂等键为空。完整权限与迁移守护见 [画布便签与审片批注](./drama.md#场景画布便签节点与音视频帧级审片批注)。
- 0085 的剧集模型偏好按当前账号隔离。单书导入会使用新实例各自的模型选择，偏好表只随整库备份恢复。
- 0084 的资产图历史、原图与缩略图存于原部署，不随单书 v19 备份导出。导入保留各造型的文字提示词，允许在新实例重新生成。
- v18 及更早的备份逐级补空短剧表。旧版本中带有非空短剧数据、v19 缺少短剧表、角色没有唯一的默认造型、跨剧绑定素材或重复关联时，预览返回 400。导出前后比对剧、集的修订号和小说设定关联，变化时返回 409 `plugin_data_changed`。
- 每日写作统计、个人码字目标和计量起点属于本实例。导入创建新作品时保留原作建书时间，另用服务端导入时刻初始化该作品的计量起点。整库备份保留统计与目标。
- 执行者登记、租约配对、0067 的执行名额与 0068 的任务工作记录都属于实例。删除请求的 worker 也排除在作品字段之外。导入和导出只遍历作品表注册清单，额外传入 `tasks`、`task_workers`、`task_lease_store`、`task_execution_slots` 或 `task_work_records` 会提示已忽略。SQLite 整库恢复另用单主库原生快照，在全部旧进程停止后建立新一代租约，详见[整库备份](./admin-backups.md)。
- `0032/0033` 的笔记原文、世界观别名随核心资料备份；旧备份无笔记/别名可导入，别名默认[]。导入校验笔记标题/正文/revision与别名约束；提及为原文派生的有界内存缓存，无持久副本迁移。详见[全文提及与作品笔记](./mention-tracking.md)。
- 0024新增的Project生命周期/删除者/协调字段全部在PROJECT_RULE.exclude，导出不携带、导入总是正常作品；当时不因排除运行状态提升备份格式。备份独立流会话必须重新检查项目生命周期，不能因软删行仍存在就继续导出回收站正文；恶意备份注入删除/协调状态需回归测试。
- 可选顶层 `cover: {mime_type, data: base64} | null`；无封面字段的 v1 旧备份正常导入。封面只占核心组估算字节，计入 base64 编码后的大小。
- 被引用表因可选项未勾选而不导出时，外键导出为 null（如不导出生成记录时 `chapter_versions.generation_log_id`）。
- 导出：路由校验归属后 `db.close()`，生成器用自己的 session，按注册表逐表键集分页（每批 500 行），图片小批编码到受限暂存文件。完整生成并校验总大小、图片版本和授权后才发送响应；发送期间逐段复验原身份、作品状态及回收代次，回收后恢复不会使旧导出继续有效。逐段检查与发送之间存在窗口，已发送字节无法撤回；不持数据库锁等待网络客户端。结束前复核图片快照，成功、异常或断连均关闭暂存文件。
- 估算 `GET /projects/{pid}/backup/estimate` 返回五组大小（`core`、`versions`、`snapshots`、`generation_logs`、`inspiration`）及 `warnings: string[]`。大小按 `{rows, chars, bytes}` 表示，chars 为文本与 JSON 列的长度总和，bytes 粗估为 chars × 3 + rows × 150。书架下载前显示本书的提示。短剧只要存有图片历史（含失败记录）就提示造型图文件及历史留在原实例；停用插件后同样提示。

## 场景：导入

### 契约

- `POST /projects/import/preview`（multipart `file`）→ `ImportPreview {token, title, final_title, version, exported_at, app_schema, options,
  counts, styles: [{name, preset_key, action: preset|reuse|create|copy}], warnings, expires_in}`。预览仅写入加密暂存。
- `POST /projects/import`：JSON `{token, title?}`，或 multipart（`file` + 可选 `title`）直接导入 → 201 `ImportResult {project: ProjectOut, counts,
  warnings, task_id}`。成功后令牌失效；失败时令牌仍可用。
- 上传：`UploadLimitMiddleware` 规则 `POST /api/v1/projects/import(/preview)?`，上限 100MB + multipart 开销（detail `备份文件过大，上限为 100MB`），
  路由再 `read(MAX_BYTES + 1)` 兜底。解析在线程中进行。
- `0069` 将预览令牌摘要、所属用户、期限和文件密文分块存到数据库。各进程使用相同 `ENCRYPTION_KEY` 派生加密密钥，分块认证绑定令牌、用户、修订、长度与序号。加密原始上传字节，确认时复用原解析校验。份数与过期操作由配额行串行，每用户最多 2 份、全站 6 份，保留最新预览。有效期 600 秒。
- 确认在创建作品的事务中按同一令牌身份删除预览及分块。并发确认至多创建一个作品。失败回滚后，仍未过期且未被淘汰的令牌可以重试。过期、已用、他人或不存在均为 400「导入凭据已过期，请重新选择备份文件」。存储不可用返回受控 503。SQLite 冷恢复在新副本上清除全部预览。
- 校验（一律 400；文件内问题响应体带 `errors`，前 20 条）：

| 条件 | detail |
|---|---|
| 非 UTF-8 / 非 JSON / 非对象 | `备份文件不是 UTF-8 编码的 JSON` / `备份文件不是合法的 JSON：…` / `备份文件格式不正确：应为 JSON 对象` |
| format 不符 | `不是有效的项目备份文件（format 应为 ainovel.project）` |
| version 非整数或 < 1 / 大于当前 | `不支持的备份版本：N` / `备份来自更新的版本（vN，当前支持 v27），请升级后再导入` |
| 嵌套 > 40 层 | `备份文件嵌套层级过深（上限 40 层）` |
| 缺少 project / tables | `备份文件格式不正确：缺少 project` / `…缺少 tables` |
| 行字段缺失（NOT NULL 且无默认）/ 类型不符 / 超长 / id 重复 | `备份文件校验失败：…`，errors 如 `角色第 1 行缺少字段 name`、`角色第 1 行字段 name 超过长度上限 100` |
| 外键在文件内找不到 / 风格 ref 不在 styles | errors 如 `章节第 1 行的 outline_id 引用了不存在的大纲 #99999` |
| NaN / Infinity（`json.loads` 默认接受） | `备份文件不是合法的 JSON：不支持的数值 NaN` |
| 整数超出列范围（Integer ±2³¹、BigInteger ±2⁶³）/ 浮点非有限 | errors 如 `世界观第 1 行字段 sort 超出整数范围` |
| JSON 列结构与模型注解不符（`Mapped[list[str]]` → 字符串数组、`Mapped[dict]` → 对象；`Mapped[Any]` 不查） | errors 如 `项目第 1 行字段 tags 应为数组`、`角色第 1 行字段 aliases 应为字符串数组` |
| 枚举列取值不在 `importer.ENUM_COLUMNS`（对应 Out schema 的 `Literal`）中 / `wizard_progress` 不符合 `WizardProgress` | errors 如 `章节第 1 行字段 status 取值 weird 不合法`、`项目字段 wizard_progress 结构不正确` |

> 这几类值能写进库，但会让导入响应或之后的列表接口 500（Out schema 校验失败 / PG 溢出 / JSON 编码 NaN 失败），所以在预览阶段就拦下。
> 新增 `Literal` 取值的字符串列时同步登记 `ENUM_COLUMNS`。

- 导入（单事务）：风格 → 项目 → 按 transfer_catalog().rules 顺序插入 → deferred 回填（显式写回 `updated_at` 原值）→ 知识库 `kb_index_service.chunk_document`
  （从 text 重新分块 + 关键词检索单元，文档状态 `ready_keyword_only`，更新时间改回原值）→ `memory_service.index_memories`（保留钉住 / 屏蔽 / content_key）
  → 同事务 `materialize_project` 校验并重算时间线投影 → commit → 导入者有默认向量模型时 `kb_service.start_rebuild`（`task_id`，失败只记警告）。
- 风格：预设按 `preset_key`（缺失 → 复制为自定义风格 + 警告）；自定义风格在导入者库里有**名称与全部字段都相同**的 → 复用，否则新建
  （同名不同内容 → `名称（导入）`、`（导入2）`…）。
- 全局关系类型按 `(role_a, role_b)` 对应；找不到 → 新建为项目自定义类型 + 警告 `预置关系类型「A/B」在当前版本中不存在，已改为项目自定义类型`。
- 书名：请求 `title`（非空时）或备份书名；与导入者已有项目重名 → `（导入）`、`（导入2）`…（≤200 字）。
- 章节 `status = generating` 导入为 `draft`（没有对应任务）。
- 失败：插入阶段数据库报错 → 回滚，400 `导入失败：组织（organizations）第 a–b 行附近出错：…`，响应体带 `table` / `row_start` / `row_end`
  （每批 500 行 flush，行号精确到批）。
- v1 备份导入时以现有档案建立 `legacy_unverified` 基线，不重放不完整旧历史。v2 全量携带基线、字段、有效/失效事件及仅被历史引用的关系类型；校验来源与主体、JSON 引用和生命周期，失败整笔回滚。
- v3 新增11张规划/支线表，绑定代次和退役状态保留；项目 planning_revision 排除并在新作品重置为0。typed FK、detached角色与快照 planning_bindings 的unit/plan均重映射。v2升级清除其未定义的规划字段/表，不能将旧版本夹带内容视为合法v3。已建章plan角色导出以ChapterCharacter为权威且不修改源库；完整规则见[规划矩阵与支线](./planning.md)。
- v4新增三张字段核心表、JSON起始值及organization／career_entry时间线；v1–v3逐级转换，legacy文本成为原文JSON字符串，不按同名合并。旧格式夹带未来typed表／主体拒绝，测试真实旧版fixture也须移除新结构，不能只改version。fields_revision排除并在新作品重置，导入后validate_project_field_graph＋materialize_project同事务校验。完整合同见[自定义设定字段](./setting-fields.md)。
- v5新增四实体`setting_tags`和两张分类核心表。旧v1–v4仅允许缺失或规范空数组的未来标签／分类表，补空升级；非空、null或非法形状明确拒绝，不能静默清理。v5必须提供两张核心表，preview与写入后分别用纯分类图和数据库分类图校验，与字段图校验共同保留。字段定义／选项先于分类／规则插入，三条真FK均重映射；规则`deferred`为空，数据库延迟约束不代表可先插null违反CHECK。
- `PROJECT_RULE.exclude`同时排除`fields_revision/categories_revision`，新作品取默认值，不继承源运行代次。四实体标签与分类适用类型是`json_plain`，规则依赖不是普通可丢弃引用。完整规则、错误与测试见[自动分类契约](./setting-categories.md)。
- v6 保存四实体策略、共享／旧字段 `ai_hidden` 和核心表 `setting_ai_links`。两个端点在稳定句柄之后插入并重映射，校验项目、重复、自关联与每源上限。导入 v1–v5 保留存量模式；拒绝夹带非兼容新配置、丢失 v6 必需配置的文件。`ai_visibility_revision`、`ai_history_epoch` 不导出；原字段值仍保存在人工备份。见 [AI 可见性契约](./setting-ai-visibility.md)。
- 0038 不改变 v6 形状：只导出已在本书采用的投影及本书引用，`series_books`、`series_entry_uses` 明确排除，恢复作品不继承系列身份或授权。系列写同事务推进作品可见版本，导出结束仍按本书版本防止混合资料。见 [系列设定契约](./series-settings.md)。
- v7／0039新增核心`scenes`（含退场身份）、`planning_unit_characters`和Scene来源／覆盖列、演变`scene_id`、可选版本的`scene_snapshot`。历史JSON在所有实体映射建立后重映射Scene/unit/tag/全类型引用；缺核心引用、错所属章、重复活动顺序、正文／字数／结构投影矛盾均在预览拒绝。历史unit可已合法改挂到同章另一景，但不能引用另一章unit。纯校验入口`project_transfer/scenes.validate_scene_tables`，实际合同见[场景](./scenes.md)。
- v1–v6先拒绝非法夹带Scene、覆盖模式、Scene锚或结构历史，再为每个旧章逐字符建立一个初始Scene；旧版本snapshot保持null。不能只改version制造旧fixture。新作品内容版本从0开始；导出结束检查全部章内容及规划版本，混合快照中止而非交付伪完整JSON。Scene 迁移当时不改变卡片格式；卡片后续独立升级至 v7，不能把两种格式的版本机械绑定。
- v8／0040将 `scene_documents`、`scene_sections`、`scene_markers` 登记为核心数据，保留格式、活动与退场身份及来源链，按 Scene 与区块的外键映射导入并验证文档坐标、来源和投影。旧 v1–v7 补空结构，不能夹带不属于旧版的非空富文档表；待核对提案与执行收据属于运行态，不作为作品资料导入。完整契约与降级保护见[富文档](./rich-documents.md)。
- v9／0041为 `project_notes` 增加 `is_favorite`、`is_pinned`（通用 TableRule 自动导出，布尔类型由通用校验拒绝非 bool/null）。`_migrate_v8_to_v9` 为旧行补 false；v1–v8 的笔记行夹带任一标记字段时预览拒绝「旧版备份不支持笔记收藏与固定，请使用原始版本文件」。卡片版本不变。
- v10／0055 增加顶层作品当前 `pen_name` 文本；v1–v9 升级补 null，旧格式夹带非空笔名拒绝。恢复在导入者私人笔名库复用精确同名或创建并同事务关联；不迁移作者笔名库 ID，详见[笔名契约](./pen-names.md)。
- v11／0056 增加四类当前有效缩略图，含已采用共享图，不包含资源 UUID、系列身份或旧图；v1–v10 无图，旧格式夹带非空图片拒绝。图片按作品主体引用重映射，并复制为独立资源；验证和写入与作品恢复同事务。图片计入 100 MiB 备份上限，详见[缩略图契约](./setting-thumbnails.md)。
- v12／0058 增加核心表 `consistency_ledgers`（`task_id` 不导出，`facts` 为 `json_plain`）与 `consistency_issues`（`status_changed_by` 及三个运行引用 `first_run_id` / `last_seen_run_id` / `last_checked_run_id` 不导出，导入后为空）；`consistency_runs` 是任务运行态，登记在 `NOT_EXPORTED`。v1–v11 缺表或规范空数组补空，夹带非空一致性表拒绝「旧版备份不支持一致性检查资料，请使用原始版本文件」。预览用 `schemas.consistency.LedgerFact` / `IssueEvidence` 校验 JSON 结构，并拒绝同章重复台账、重复 `identity_key`、非正 `revision` / `schema_version`。新增指向 `chapters` 的外键同时要登记 `chapter_delete_guard._REVIEWED_FKS` 并补归属检查。
- v13／0059：`consistency_ledgers` 增加上一版三列 `prev_facts`（`json_plain`）/ `prev_source_hash` / `prev_text_hash`（须同时给出或同时为空）；新增 `consistency_impacts`（`actor_id`、`task_id` 不导出；`items[].chapter_id` 经 `remap.consistency_impact_items` 重映射、对应不上的影响项整项去掉；`uncovered` 的章节 id 与 `acknowledged` 的设定变化 id 经 `remap.consistency_impact_refs` 重映射、对应不上的去掉并告警；`changes` 为 `json_plain`）。`parse_backup` 用 `ImpactChange`／`ImpactItem` 校验结构、数量上限与重复章节。v1–v12 补空表导入；旧版本文件夹带影响表数据或非空 `prev_*` 时拒绝。
- v14／0060 在可选 `versions` 分组加入批次头和场景明细。旧版补空历史。导入按原词、替换词和命中坐标重放富文档，核对 `matches_revision` 后映射成新作品的修订基线。已删除或过期的目标保留冲突，批次内的章节序号区分同号同名的已删章节。原实例去重凭据与操作者不导出。见[全书搜索与批量修订](./book-search.md)。
- v15／0064 将连载目标、编辑与排期条目、冻结定稿、平台发布记录列入核心组。关闭 versions 时也能恢复实际发布正文。旧版补空表。登记重试所用的操作者和请求凭据仅用于源实例。导入规则与验收见[连载与存稿](./serialization.md)。
- v18／0075 加入 `story_calendars`、`chapter_story_dates`、`scene_story_dates`。只备份显式日期，恢复后按新书内的章景归属求继承值。月份标识在书内有效，问题证据保留历史日期并重映射场景引用。v17 及更早的合法备份导入后可从空历法开始登记。
- v17／0074 增加核心表 `annotation_threads` 和 `annotation_messages`。所有选项关闭时仍需往返已处理、已失效的讨论和全部回复，并保留历史署名、时间和发言顺序。导入重映射章、景和讨论，重新验证有效选区。新作品的权限由新书成员关系决定。v16 及更早的合法备份导入为空讨论列表。
- v16／0065 增加核心表 `scene_moves`，旧 v15 资料补空表。预览核对移动顺序、首条标识、场景和规划归属及保留的版本边界。作品独立恢复后，移动证据和结构快照重映射到新书。导出省略章节版本时，移动归属仍随作品保存，两侧版本序号清空。见[跨章移动](./scenes.md#8-跨章移动与-ai-拆并建议)。
- 格式升级：`importer.migrate(data, version)` 逐级升级；新增表时登记注册表、提升 `exporter.VERSION`、补上旧版本到新版本的转换步骤。
  例外：封面不进入通用表注册表，而是新增可选顶层字段，曾保持原格式版本；不能用此例外跳过其他新增表的格式迁移评估。

### 必需的测试

`tests/test_project_transfer.py`：往返（全部实体、同名角色 / 章节、导出 → 导入 → 再导出按行序号逐表比对，含时间戳；每种分析回写类型的
target / before / after / field_key；快照自洽且可恢复）、可选项、风格复用 / 加后缀 / 预设缺失复制 / 跨用户复制、全局关系类型降级、校验矩阵（含 `test_validation_rejects_values_that_break_reads`）、
中间件规则与分块传输拦截、插入失败整体回滚（项目 / 风格 / 角色计数不变）、令牌过期 / 他人 / 用后失效、multipart 直接导入与书名后缀、跨用户、
估算、导入后关键词检索（知识库 + 记忆，屏蔽不召回）、有向量模型时排队重建并变为 hybrid。

---

## 场景：社区插件数据与单书备份（0092 / v24）

### 1. 范围 / 触发条件

新增或修改 `community_plugin_sources`、`community_plugins`、`community_plugin_kv`，以及调整社区插件 KV 的备份规则时。

### 2. 签名

- 迁移：`0092_community_plugins.py`，父版本 `0091`。
- 模型：`CommunityPluginSource`、`CommunityPlugin`、`CommunityPluginKv`；KV 的 `plugin_id` 无安装表外键。
- 单书格式：`exporter.VERSION = 24`、`APP_SCHEMA = "0092"`；`importer.migrate` 为合法旧备份补空 KV 表。

### 3. 契约

- KV 的作品行必须满足 `scope='project' AND project_id IS NOT NULL AND user_id IS NULL`；用户行反之。
- 两个唯一索引分别按作用域约束 `(plugin_id, project_id, key)` 和 `(plugin_id, user_id, key)`，同时声明 SQLite / PostgreSQL 条件。
- 注册规则只选择当前作品的 `scope='project'` 行。`fill={"project_id": "project"}` 重绑定新书，`custom=("user_id",)` 明确处理空用户引用；`json_plain=("value_json",)` 保留插件 JSON 原值，`exclude=()`。
- 源、安装元数据、Token 和用户级 KV 不进入单书备份。导入不要求对应插件已安装，也不替作品行填入导入者 ID。`value_json` 可为显式 JSON `null`，缺少该字段仍拒绝；不能将 JSON `null` 当作 SQL `NULL`。
- SQLite 快照版本达到 `0092` 时，三表及全部核心列均需存在；`0091` 快照不要求新表。

### 4. 校验与错误矩阵

| 条件 | 结果 |
| --- | --- |
| v24 缺 KV 表、用户作用域、非空 `user_id`、同插件同作品重复键 | 备份预览返回 400，导入不留半书 |
| v1–v23 缺 KV 表或提供空数组 | 升级为空表后继续校验 |
| v1–v23 夹带非空 KV 表 | 返回 400，不能先清空再升级 |
| 0092 快照缺表或任一核心列 | `_snapshot_revision` 拒绝恢复 |
| 降级时三表任一非空或有 `community_plugin.*` 审计 | 写锁内抛出 `RuntimeError`，提示先备份 |

### 5. 正例 / 基线 / 反例

嵌套中文 JSON 往返后仍归新作品，插件 ID 和更新时间保留；合法旧备份恢复为空 KV。即使源实例存在同插件的用户级键，也不能将其导出或借备份绑定到新用户。

### 6. 必需测试

`tests/test_community_plugins_migration.py` 验证升级 / 空库降级、各表数据和审计阻断、唯一索引 / CHECK、卸载保留 KV、0091 / 0092 快照和每个缺列场景。`tests/test_project_transfer.py` 验证反射登记、仅作品级往返、用户行拒绝、重复键和旧版补空。

### 7. 错误与正确写法

错误：给 KV 的 `plugin_id` 建 `CASCADE` 外键；将 `user_id` 登记为 `fill={"user_id": "user"}`。两者分别造成卸载丢数据和导入后违反作用域约束。

正确：插件 ID 独立保存；作品导入只填新 `project_id`，`user_id` 保持 `NULL`。

---

## 场景：EPUB 导出（`epub_service`）

- `GET /projects/{pid}/export?format=epub&author=&include_synopsis=true&chapter_ids=…`：`author` ≤100 字（超长 422），缺省取用户名；
  章节选择与 TXT 一致（生成中的不导出）；正文为空的章节跳过，响应头 `X-Export-Warnings` = UTF-8 百分号编码的提示（多条以「；」分隔）；
  没有可导出章节 → 400。
- 结构：`mimetype`（第一个条目、`ZIP_STORED`）、`META-INF/container.xml`、`OEBPS/content.opf`（EPUB 3，`dc:identifier = urn:uuid:` +
  uuid5(项目 id + 导出时间)、title / creator / `zh-CN` / `dcterms:modified` / 每个类型标签一个 `dc:subject`（没有标签时用题材）/
  `dc:description`（简介，没有时用一句话设定））、`nav.xhtml`（`properties="nav"`）、`toc.ncx`（`playOrder` 连续、`dtb:depth` 1 或 2）、
  `title.xhtml`（书名 / 作者 / 类型标签）、`synopsis.xhtml`（可选，有简介时）、`vol-N.xhtml`、`ch-N.xhtml`、`style.css`。
  spine：扉页 → [简介页] → 每卷依次为卷标题页与该卷各章，`toc="ncx"`。manifest 与包内文件一一对应。
- 分卷（`group_volumes`）：章节经 `outline_id` 取大纲 `volume_no` / `volume_title`；没有关联大纲的章节归入前一章所在的卷；排在所有有卷章节之前的不归卷
  （作为顶层条目）；**只有一卷且没有卷名时视为不分卷**（不生成卷标题页、目录一层）。卷名已以「第…卷」开头时原样使用，否则 `第N卷 卷名`（1–99 用中文数字）。
- 正文：按换行切段，空行忽略；纯正文为 `<p>`，已保存的标题、列表、引用和行内格式按可读结构呈现，不包括作者区块或标记；全部文本 XML 转义并去掉 XML 1.0 不允许的字符（C0 控制字符除制表 / 换行 / 回车、代理区、U+FFFE/FFFF）。
  CSS：`p { text-indent: 2em; line-height: 1.6; margin: 0 0 .4em; }`，标题居中，不指定字体。
- 测试：`tests/test_epub.py`（结构、有卷 / 无卷、nav 与 ncx 层级、扉页与简介页开关、作者默认值与上限、控制字符、只导出选中章节、空章提示、跨用户、分卷规则）。

迁移 0077–0078 引入的登录凭据、第三方身份绑定和两步验证数据只随整库备份恢复，不写入单书 v18。迁移 0079 的本机 MCP 个人选择和远程插件具有相同的备份边界；程序和只读部署清单由部署者另行配置。迁移 0080 的功能插件开关属于全站配置，随整库备份恢复。该迁移沿用当时的单书 v18 格式。

迁移 0076 的全站词表与个人词表随整库恢复。单书 v18 仅更新导出元信息中的数据库版本；导入作品使用目标实例和新作者的词表。

## 单书备份与库外媒体

`media_objects` 有作品外键，必须登记在 `NOT_EXPORTED`。单书 JSON 的封面与设定缩略图继续使用原导出格式。保存在媒体目录或 S3 的图片、视频及其派生文件由部署者另行备份。[媒体文件存储](./media-storage.md)

## 备份版本演进补充（v25–v27 / `0094`–`0097`）

- v25 / `0094`：支持 `stage3d` 节点及 `settings.stage3d`（含 `animation` 轨道与同剧 `character_id` 重映射）；v1–v24 夹带 `stage3d` 节点或 `rendered` 结果拒绝导入。
- v26 / `0095`：支持视频节点 `video_mode`/`lip_sync` 参数与普通 `video -> video (ref_type is None)` 对口型源视频连线；v1–v25 夹带上述结构拒绝导入。
- v27 / `0096`（当前最新格式，`exporter.VERSION = 27`；`APP_SCHEMA` 自 `0097` 起为 `"0097"`，格式不变，见下节）：支持画布音频节点三模式扩展参数（`audio_mode`/`instrumental`/`style_tags`/`prompt_influence`/`loop` 及 `bgm`/`sfx` 小数 `duration_seconds`），导出剥离 `ai_config_id`；`drama_canvas_model_preferences`（含 `audio_bgm_config_id`/`audio_sfx_config_id`）及音频计价/用量表仍排除单书备份。`_migrate_v26_to_v27` 显式拒绝 v1–v26 旧版备份在节点 `settings` 中夹带任何新音频模式键。

## 场景：`0097` 只升 `APP_SCHEMA`，单书备份保持 v27

### 1. 范围 / 触发条件

迁移 `0097`（`0097_image_tool_model_type.py`，父版本 `0096`）新增 `image_tool` 模型类型的计价与用量约束，并在 `drama_canvas_model_preferences` 增加 `image_remove_bg_config_id`、`image_upscale_config_id` 两列（业务契约见 [短剧图像工坊](./drama.md#场景图像工坊专有抠图ai-超分蒙版羽化与分屏对比0097) 与 [AI 用量](./ai-usage.md#场景图像后处理按次计价迁移-0097)）。新增迁移但不改变单书格式时，按本节判断是否提升 `exporter.VERSION`，并同步整库恢复校验与降级守卫。

### 2. 签名

- `exporter.VERSION = 27`（不变），`exporter.APP_SCHEMA = "0097"`（仅供参考）；26 个测试文件的 `"0096"` 断言同步为 `"0097"`。
- `sqlite_restore._snapshot_revision`：新增 `_check_has_image_tool_rate_shape(ddl)` 与 `_preference_columns_linked(db, columns) -> (has_fks, has_indexes)`。
- `0097.downgrade()`：PostgreSQL 先 `LOCK TABLE ai_configs, ai_model_prices, ai_usage_calls, drama_canvas_model_preferences, tasks IN ACCESS EXCLUSIVE MODE`；SQLite 先 `UPDATE alembic_version SET version_num=version_num` 取得写锁；其他方言直接拒绝。

### 3. 契约

- **VERSION 保持 27 的依据**：`engine`、`scale`、`fidelity`、`feather_px` 只是单次请求参数，冻结在 `tasks.input.edit_spec` 与图片结果 `params`；`tasks` 属于 `NOT_EXPORTED`，`drama_canvas_results` 只导出 `kind IN ('text', 'script') AND status = 'ready'` 的行，图片结果及其 params 不进入单书备份；节点 `settings` 白名单不新增键；`drama_canvas_model_preferences` 登记在插件清单 `not_exported`；`ai_configs`、`ai_model_prices`、`ai_usage_calls` 属于账号或实例数据，本就不进单书备份。备份文件的结构没有变化，因此不提升 `VERSION`，也不在 `importer.migrate` 新增升级步骤；`APP_SCHEMA` 只同步为 `"0097"`。
- **整库 SQLite 恢复**：`revision >= 97` 时偏好表必须同时具有两列，每列有指向 `ai_configs.id`、`ON DELETE SET NULL` 的外键和单列索引；`ck_ai_model_prices_rate_shape` 含 `model_type = 'image_tool'` 等式子句；`ck_ai_usage_calls_model_type` 允许 `'image_tool'`。`revision < 97` 时上述两列都不能存在、两条约束都不能包含 `image_tool`。任何一侧不一致都拒绝恢复。
- **降级守卫**（取得写锁后再扫描）：存在 `ai_configs.model_type = 'image_tool'` 或 `provider IN ('self_hosted_image', 'stability')`、`ai_model_prices.model_type = 'image_tool'`、`ai_usage_calls.model_type = 'image_tool'`、偏好表两列任一非空，或 `tasks` 中 `kind = 'drama.canvas'`、状态为 `queued/running/paused` 且 `input.edit_spec.engine = 'tool'` 的任务时，抛 `RuntimeError` 拒绝降级。已完成任务与图片结果 params 中的新键对旧代码无害，不拦截。
- 降级成功时按反向顺序删除两列、索引与外键，再把两条 CHECK 恢复为 `0096` 原文；SQLite 重建通过 `_sqlite_fk_guard` 保留 `sqlite_sequence` 高水位并执行 `PRAGMA foreign_key_check`。

### 4. 校验与错误矩阵

| 条件 | 结果 |
| --- | --- |
| 0097 快照缺任一偏好列、外键不是 `SET NULL` 或缺单列索引 | `ValueError`：抠图/超分模型偏好列、外键或索引与迁移版本不一致 |
| 0096 快照却带有偏好列或 `image_tool` 约束 | `ValueError` 拒绝恢复 |
| 0097 快照的 rate_shape 或用量 CHECK 不含 `image_tool` | `ValueError`：图像后处理模型计费约束和迁移版本不一致 |
| 存在 image_tool 配置、单价、用量、非空偏好 | 降级 `RuntimeError`，提示先清理或备份 |
| 存在未结束的专有引擎精修任务 | 降级 `RuntimeError`，提示等待完成或取消 |
| 单书 v27 备份（0096 或 0097 实例导出） | 按 v27 导入；`app_schema` 只在预览中展示，不参与格式校验 |

### 5. 正例 / 基线 / 反例

- 正例：空库 `upgrade 0097 → downgrade 0096` 往返成功；只有生成模型引擎任务或已结束的专有任务时降级不受阻。
- 基线：0097 实例导出的单书备份为 `version=27`、`app_schema="0097"`，结构与 0096 导出相同，图片精修结果和画布模型选择都不随书迁移。
- 反例：只因新增迁移就把 `VERSION` 提到 28，会让同为 v27 结构的文件无法导入旧实例，而文件内容并无差异。

### 6. 必需测试

`tests/test_image_tool_migration.py`：升级形状与 ORM、`sqlite_restore` 一致（`test_migration_0097_upgrade_shape_matches_orm_and_restore`）、配置 / 单价 / 用量 / 偏好 / 活跃专有任务的降级守卫、已结束或生成模型引擎任务不拦截、`sqlite_restore` 版本双向不一致拒绝、OR 写法不影响 `lip_sync` 字面量检查。`tests/test_project_transfer.py` 等版本断言测试验证 `APP_SCHEMA = "0097"`、`VERSION = 27`。隔离 PostgreSQL 的迁移与锁表复核须配置 `AINOVEL_POSTGRES_TEST_URL` 后另行执行。

### 7. 错误与正确写法

错误：0097 只改 ORM 与迁移，不更新 `sqlite_restore`；0097 快照恢复后偏好列缺外键或 CHECK 仍是旧文本，运行时才出错。或者降级前不加锁就扫描证据，扫描与删列之间仍可能写入新数据。

正确：每次迁移改动约束或列时，`_snapshot_revision` 同步正反两向校验；降级先取得 PostgreSQL `ACCESS EXCLUSIVE` 或 SQLite 写锁，再扫描配置、单价、用量、偏好和活跃任务，全部为空才改表。

## 场景：v28（`0098`）与 `0099` 只升 `APP_SCHEMA`

- **v28 / `0098`（`0098_drama_canvas_v2v_roles.py`）**：`drama_canvas_edges.role` 扩展允许 `motion_ref` 与 `style_ref`，节点 `settings` 扩展支持 `camera_control`、`motion_strength`、`subject_refs`、`motion_brush`（单书导出剔除 `ai_config_id`）。提升 `exporter.VERSION = 28`，新增 `_migrate_v27_to_v28` 显式拒绝 v1–v27 备份夹带 V2V 边角色或新视频原生参数字段；`sqlite_restore._snapshot_revision` 双向校验 `revision >= 98` 的边角色 CHECK 约束。
- **`0099`（`0099_ai_config_video_tool.py`）保持 v28、升 `APP_SCHEMA = "0099"`**：`0099` 仅修改账号/实例/运行态表（`ai_external_jobs.kind` 增 `video_tool`、`ai_model_prices` 与 `ai_usage_calls` 计费约束、`drama_canvas_model_preferences` 增 `video_upscale_config_id` 与 `video_interpolate_config_id`），不改变任何单书备份表结构，故沿用 `VERSION = 28` 仅更新 `APP_SCHEMA = "0099"`。
- **`0099` 整库恢复与降级守卫**：`sqlite_restore._snapshot_revision` 在 `revision >= 99` 时校验两偏好列 + `SET NULL` 外键 + 单列索引、`ai_external_jobs.kind` 含 `'video_tool'`、`ck_ai_model_prices_rate_shape` 与 `ck_ai_usage_calls_model_type` 含 `'video_tool'`，`revision < 99` 反向拒绝；降级回 `0098` 前在 PG `ACCESS EXCLUSIVE` / SQLite 写锁内扫描 `ai_configs`、`ai_model_prices`、`ai_usage_calls`、`ai_external_jobs`、`drama_canvas_model_preferences` 与活跃 `drama.canvas_video_enhance` 任务，任一非空即抛出 `RuntimeError` 拒绝有损降级。
- **必需测试**：`test_drama_canvas_v2v_kling.py`（v28 往返、v27 拒绝与 `0098` 迁移）、`test_video_tool_migration.py`（`0099` 升级形状、全表降级守卫与 `sqlite_restore` 双向校验）、`test_project_transfer.py`（`VERSION = 29`、`APP_SCHEMA = "0100"`）。

## 场景：v29（`0100`）章节与定稿「作者的话」

- **表结构与注册表**：迁移 `0100_chapter_author_notes.py`（父版本 `0099`）原位为 `chapters` 增加 `author_note_before`、`author_note_after`、`author_note_revision >= 0`（约束 `ck_chapters_author_note_revision_nonnegative`），为 `serialization_editions` 增加 `author_note_before`、`author_note_after`（保留 `AUTOINCREMENT` 与 `sqlite_sequence` 高水位）。`chapters` 的 `TableRule.exclude` 排除 `author_note_revision`（导入新书重置为 `0`），前/后置作话随 `chapters` 与 `serialization_editions` 核心行自动往返。
- **格式升级与一致性守卫**：提升 `exporter.VERSION = 29`、`exporter.APP_SCHEMA = "0100"`。`ExportPlan` 与 `validate_export` 纳入全部章节 `author_note_revision`，流式导出期间仅修改作话返回 `409 author_notes_changed`。`importer.migrate` 在 `version < 29` 前置拦截阶段拒绝 `chapters` 夹带 `author_note_before`/`author_note_after`/`author_note_revision` 或 `serialization_editions` 夹带 `author_note_before`/`author_note_after` 的伪造旧备份（返回 `400`「旧版备份不支持章节作者的话，请使用原始版本文件」）；合法 `v1–v28` 经 `_migrate_v28_to_v29` 补齐空作话。`v29` 预览与 `validate_serialization_tables` 严格校验两表作话为字符串、无 `\x00`、码点长度 `<= 5000` 并校验向后兼容指纹（双空 4 元组 / 非空 6 元组）。
- **降级守卫与 `sqlite_restore` 双向校验**：`0100.downgrade()` 在 PostgreSQL `ACCESS EXCLUSIVE` 锁或 SQLite 写锁内检查 `chapters` 与 `serialization_editions` 是否存在任一非空作话，存在即抛 `RuntimeError` 拒绝有损降级；`sqlite_restore._snapshot_revision` 在 `revision >= 100` 与 `< 100` 双向核对两表作话列、`ck_chapters_author_note_revision_nonnegative` 表达式及 `serialization_editions` 的 `AUTOINCREMENT` 属性。
- **必需测试**：`tests/test_author_notes_and_typesetting.py`（`0100` 升降级、有损降级拦截、`sqlite_restore` 双向快照拒收、v29 往返与修订号重置、v28 迁移与伪造旧版夹带拒收、导出流中途改作话中止）及 `tests/test_project_transfer.py`。

## 场景：v30（`0101`）阅读器云端配音音色与章节分角

- **表结构与注册表**：迁移 `0101_reader_cloud_tts_audiobook.py`（父版本 `0100`）新增 5 张阅读器云端配音与有声书表。`RULES` 在 `chapters` 之后登记纯文本创作资产 `reader_tts_voices`（`fill=_P`）与 `reader_tts_chapter_cues`（`fill=_P`、`fk={"chapter_id": "chapters"}`、`exclude=("revision",)`、`json_plain=("cues",)`，并同步纳入 `agent/effects.py` 删章撤销与 `chapter_delete_guard.py`）；实例级模型偏好 `reader_tts_settings`、媒体句段缓存 `reader_tts_segments` 与有声书导出成品 `reader_audiobook_exports` 登记入 `NOT_EXPORTED`，并在备份估算中存在缓存或有声书记录时输出中文迁移提示。
- **格式升级与一致性守卫**：提升 `exporter.VERSION = 30`、`exporter.APP_SCHEMA = "0101"`。`ExportPlan` 纳入 `reader_tts_voices` 与 `reader_tts_chapter_cues` 内容摘要以防导出期间并发变更；`importer.migrate` 新增 `_migrate_v29_to_v30`，显式拒绝 `version < 30` 夹带 `reader_tts_voices` / `reader_tts_chapter_cues`，为合法 `v1–v29` 补空数组 `[]`；`_check_reader_tts` 校验角色不重复、`speed ∈ [0.5, 2.0]` 及分角格式。
- **降级守卫与 `sqlite_restore` 双向校验**：`0101.downgrade()` 在 PostgreSQL `ACCESS EXCLUSIVE` 表锁或 SQLite 写锁内扫描 5 张新表及未结束的 `reader.tts_synthesize` / `reader.audiobook_export` 任务，任一非空即抛出 `RuntimeError` 硬拒有损降级；`sqlite_restore._snapshot_revision` 对 `revision >= 101` 与 `< 101` 双向核对 5 张表结构、全部 CHECK 表达式及 `reader_tts_segments` / `reader_audiobook_exports` 的 `AUTOINCREMENT`。
- **必需测试**：`tests/test_reader_cloud_tts_audiobook.py`、`tests/test_project_transfer.py`、`tests/test_agent_effects.py`（`(30, "0102")` 冻结断言与全套备份/迁移/撤销回归）。

## 场景：`0102` 创作工坊扩容（只升 `APP_SCHEMA = "0102"`，保持 v30）

- **边界与理由**：迁移 `0102_workshop_asset_expansion.py`（父版本 `0101`）仅修改实例/账号级表 `workshop_items` 与 `workshop_submissions`（`kind` 拓宽 `String(32)`、新增 6 类命名 `CHECK` 约束与 `ix_workshop_items_kind`），不涉及任何单书表或 `project_transfer/registry.py`，故 `exporter.VERSION` 保持 `30`，仅将 `exporter.APP_SCHEMA` 同步为 `"0102"`，并同步 29 个存量导出测试文件的 `(30, "0102")` 断言。
- **降级守卫与 `sqlite_restore` 双向校验**：`0102.downgrade()` 在 PostgreSQL `ACCESS EXCLUSIVE` 锁或 SQLite 写事务内检查两表是否存在 `kind NOT IN ('style', 'prompt')` 记录，存在即抛 `RuntimeError` 硬拒有损降级；`sqlite_restore._check_workshop_expansion` 对 `revision >= 102` 与 `< 102` 双向校验列宽、命名 `CHECK` 约束、表存在性及 `ix_workshop_items_kind`。详见 [实例内创作工坊](./workshop.md)。

# 各网文平台一键排版复制与作者的话字段（F-02）

## Goal

打通网文连载工作台发书“最后一公里”：为每章提供独立的前置/后置「作者的话（作话）」字段（不计入正式正文字数、不混入 AI 前情提要上下文、独立纳入定稿快照与敏感词预检、完整覆盖 Alembic `0100` 迁移与单书备份 `v29`），并在连载抽屉内置主流网文平台（起点/阅文、番茄小说、晋江文学城、刺猬猫、海外 Webnovel 及自定义）无损排版预设转换与一键复制能力。

## Background & Repository Facts

1. **章节模型与正文字数/AI 隔离机制**（`backend/app/models/entities.py:591`、`backend/app/services/chapter_service.py:48`、`backend/app/services/context_builder.py`、`backend/app/services/rich_document_ai.py`）：
   - `Chapter.word_count`、`writing_stats` 手写统计、`ChapterVersion` 版本快照、`analysis_fingerprints`（章节分析过期判定）及所有 AI 提示词组装仅消费 `Chapter.content` 与场景富文档。
   - 在 `chapters` 新增 `author_note_before`、`author_note_after` 及独立乐观并发列 `author_note_revision >= 0`（不推进 `content_revision`），即可确保编辑作话不影响正式字数与码字统计、不使 `ChapterAnalysis` 变 `stale`、不进入任何 AI 上下文，且在章节 `status == "generating"` 期间仍可安全编辑作话。
2. **连载定稿快照与存量指纹兼容**（`backend/app/models/serialization.py:42`、`backend/app/services/serialization_snapshot.py:15`、`backend/app/services/project_transfer/serialization.py:124`）：
   - `serialization_editions` 冻结确认定稿时的章号、标题、正文、排版块与 64 位 SHA-256 `fingerprint`。
   - 为 100% 兼容现有数据库存量定稿行及 `v15–v28` 备份文件：当 `author_note_before == ""` 且 `author_note_after == ""` 时，`edition_fingerprint` 保持原 4 元组 `[chapter_no, title, content, blocks]` 哈希不变；任一作话非空时采用 6 元组 `[chapter_no, title, content, blocks, author_note_before, author_note_after]`，从而准确触发 `draft_changed` 提示且存量数据零指纹重算。
3. **两级敏感词表预检**（`backend/app/services/publication_term_matching.py:53`、`backend/app/services/serialization_preflight.py:18`）：
   - 现有反向 Aho-Corasick 匹配器 `hit_page` 扫描 `("title", title), ("content", content)` 并按 Unicode 码点分页返回命中偏移。扩展加入 `("author_note_before", ...)` 与 `("author_note_after", ...)` 后，定稿、登记发布以及一键复制前的实时预检可共用同一套词表引擎与定位核对交互。
4. **数据库迁移、整库恢复与单书备份基线**（`backend/alembic/versions/0099_ai_config_video_tool.py`、`backend/app/services/backups/sqlite_restore.py`、`backend/app/services/project_transfer/exporter.py:37`、`backend/app/services/project_transfer/registry.py:295`）：
   - 当前最新迁移为 `0099`，单书备份版本 `VERSION = 28`、`APP_SCHEMA = "0099"`。
   - 新增迁移 `0100` 须包含有损 `downgrade` 拦截守卫与 `sqlite_restore.py` 双向快照结构校验；`chapters` 的 `author_note_revision` 须列入 `TableRule.exclude`（与 `content_revision` 同理，导入新书重置为 `0`），并同步更新测试集中对 `VERSION` / `APP_SCHEMA` 的冻结断言。

## Requirements

- **R1 章节与定稿「作者的话」存储、迁移 `0100` 与备份 `v29`**：
  - `chapters` 表新增 `author_note_before: str`（上限 5,000 字符）、`author_note_after: str`（上限 5,000 字符）、`author_note_revision: int >= 0`；`serialization_editions` 表新增冻结列 `author_note_before: str`、`author_note_after: str`。
  - 新增受控人工保存接口 `PUT /api/v1/projects/{project_id}/chapters/{chapter_id}/author-notes`（携带 `expected_author_note_revision` 与 `expected_scene_id`，校验 `content.edit` 与项目写锁，冲突返回 `409 stale_author_note_revision`，记录审计），`ChapterOut` 与连载 `Draft` / `EditionOut` 同步返回前置/后置作话及 `author_note_revision`。
  - 提供 Alembic 迁移 `0100_chapter_author_notes.py`（存在非空作话时拒绝 `downgrade`，同步 `sqlite_restore.py` 校验）及单书备份 `v29`（`APP_SCHEMA = "0100"`，兼容 `v1–v28` 导入，拒绝 `version < 29` 夹带作话字段）。
- **R2 露出范围隔离与双入口编辑（已确认产品决策）**：
  - **章节编辑页（`ChapterEditorPage`）**：提供低干扰、默认不抢占正文焦点的「作者的话（前置 / 后置）」编辑区（展示各自独立作话字数与保存态，停顿自动保存或快捷键/按钮保存，离页未保存拦截，`viewer` / 只读代管模式只读）。
  - **连载工作台抽屉（`SerializationChapterDrawer` / `SerializationPublicationDrawer`）**：支持在确认定稿前直接在抽屉内查看/补充修改本章作话，定稿时冻结入 `SerializationEdition`；定稿 TXT 与发布记录导出（`_edition_document`）若存在非空前置/后置作话则以清晰分隔段附带导出。
  - **严格隔离**：作话**不进入**站内沉浸阅读器（`ReaderPage`）、**不进入**正式成书导出（EPUB 与组合文档导出）、**不计入** `Chapter.word_count` 与 `writing_stats` 手写统计、**不进入**任何 AI 上下文或章节分析指纹。
- **R3 多平台无损排版预设引擎与本地偏好记忆（已确认产品决策）**：
  - 前端纯函数无损排版引擎（输入定稿/草稿正文 `content` + 可选 `blocks`，在内存中转换生成目标平台纯文本，**绝不修改数据库原稿**）。
  - 内置 5 套主流网文平台预设 + 1 套自定义预设：
    1. **起点 / 阅文**（段首两全角空格 `\u3000\u3000`、段间无额外空行、中文弯引号 `“”‘’`、标准 `……` / `——`）；
    2. **番茄小说**（段首两全角空格 `\u3000\u3000`、段间空一行便于手机竖屏阅读、中文弯引号 `“”‘’`、标准 `……` / `——`）；
    3. **晋江文学城**（段首两全角空格 `\u3000\u3000`、段间无额外空行、中文弯引号 `“”‘’`、标准 `……` / `——`）；
    4. **刺猬猫 / 轻小说**（段首两全角空格 `\u3000\u3000`、段间空一行、直角引号 `「」『』`、标准 `……` / `——`）；
    5. **海外 Webnovel**（无全角段首缩进、段间空一行、英文直引号 `""''` 或保持原引号不强转中文弯引号、清理段尾空白）；
    6. **自定义规则**（独立开关：段首两全角空格缩进、段间空一行、引号规范化［保持原样 / 中文双引号 `“”‘’` / 直角引号 `「」『』`］、省略号与破折号标准化）。
  - 上次选用的预设与自定义规则按 `userId + projectId` 保存在浏览器 `localStorage`（登出或切换账号严格隔离）。
- **R4 敏感词全覆盖与一键复制预检门禁**：
  - `publication_term_matching.hit_page` 扩展按 `title` → `author_note_before` → `content` → `author_note_after` 四字段扫描并在预检界面清晰标明命中所属字段与上下文高亮。
  - 新增只读敏感词实时校验接口 `GET /api/v1/projects/{project_id}/serialization/chapters/{chapter_id}/editions/{edition_id}/preflight`（供一键复制前按当前最新两级词表实时核验该定稿）。
  - 在连载发布抽屉提供 **「复制章名」「复制排版正文」「复制前置作话 / 复制后置作话（或合并复制成稿作话）」** 一键复制组及转换后排版预览：
    - 点击任一复制按钮时，若该稿次尚未通过当前词表预检（或词表修订号已更新产生新命中），自动展示词条命中核对提示，支持核对后「确认仍复制」或返回修改草稿重新定稿；无命中或本稿次当前词表版本已确认放行后，零延迟直接写入剪贴板并反馈实际复制字数与排版规则名。

## Acceptance Criteria

- [ ] **AC-1 作话隔离性**：增删改前置/后置「作者的话」后，`Chapter.word_count` 不变、`writing_stats` 手写字数不变、`ChapterAnalysis` 状态不变为 `stale`、AI 上下文预览（`ContextPreviewPanel` / `context_builder`）与站内阅读器（`ReaderPage`）及 EPUB/组合文档导出均不含作话内容。
- [ ] **AC-2 迁移 `0100`、恢复与备份 `v29`**：`0099 <-> 0100` 升级与干净库降级通过；`chapters` 或 `serialization_editions` 含非空作话时 `downgrade` 硬拒报错；`sqlite_restore` 双向快照版本校验通过；单书备份 `v29` 完整往返保留章节与定稿作话（`author_note_revision` 重置为 `0`），合法 `v1–v28` 正常导入，伪造旧版本号夹带作话字段返回 `400`。
- [ ] **AC-3 定稿快照与敏感词四字段覆盖**：定稿完整冻结当次前/后置作话，仅改作话时 `draft_changed` 准确识别差异，双空作话定稿指纹与旧版完全一致；标题、正文、前置作话、后置作话任一命中两级敏感词表时，定稿、登记发布与一键复制前均准确拦截并定位展示命中片段。
- [ ] **AC-4 无损多平台排版与一键复制**：起点、番茄、晋江、刺猬猫、Webnovel 与自定义规则对缩进、段间空行、直角/双引号嵌套转换、省略号/破折号规范化完全无损且不篡改服务端原稿；浏览器按 `userId + projectId` 记忆排版偏好且切换账号隔离；复制章名/排版正文/作话交互顺畅。
- [ ] **AC-5 权限、构建与文档同步**：`owner`/`editor`（及具备 `projects.edit` 的代管入口按人工内容规则）可编辑作话，只读 `viewer` 不可改作话；连载复制遵守读取/导出权限边界；前后端 lint、type-check、测试、无硬编码颜色与构建分包门禁全绿，同步更新 `.trellis/spec/`、`README.md` 与 `TASKS.md` F-02 勾选状态。

## Out of Scope

- 不向站内沉浸阅读器（`ReaderPage`）或正式 EPUB / 组合文档导出注入「作者的话」。
- 不新增数据库表存储自定义排版规则（采用按用户+作品隔离的浏览器本地持久化）。
- 不对接外部网文平台自动发章写入接口。

# F-02 静态代码审查报告：各网文平台一键排版复制与作者的话字段

- **审查基线**：`main @ 3c87fd03` 工作区全量未提交改动（已跟踪修改 63 文件 + 新增未跟踪 12 业务/测试文件，共 75 个前后端业务、迁移与测试文件）
- **对照文档**：[prd.md](../prd.md)、[design.md](../design.md)、[ui-design.md](./ui-design.md)、[serialization.md](../../../../.trellis/spec/backend/serialization.md)、[project-transfer.md](../../../../.trellis/spec/backend/project-transfer.md)、[agent.md](../../../../.trellis/spec/backend/agent.md)、[frontend/quality-guidelines.md](../../../../.trellis/spec/frontend/quality-guidelines.md)
- **审查模式**：只读静态审查（未修改任何业务或测试源码）

---

## 一、核查通过维度（零缺陷项）

1. **Alembic `0100` 双库迁移与 `sqlite_restore` 双向快照校验**：
   - [0100_chapter_author_notes.py](../../../../backend/alembic/versions/0100_chapter_author_notes.py#L25-L65) 对 `chapters` 与 `serialization_editions` 均采用原位 `ADD/DROP COLUMN`（不重建父表，完整保留 `scenes` 子行及 `serialization_editions` 的 `AUTOINCREMENT` 高水位），双库约束名统一为 `ck_chapters_author_note_revision_nonnegative`；`downgrade()` 在 PostgreSQL `ACCESS EXCLUSIVE` 表锁与 SQLite 写锁内扫描两表非空作话并硬拒有损降级。
   - [sqlite_restore.py](../../../../backend/app/services/backups/sqlite_restore.py#L99-L118) 对 `revision >= 100` 与 `< 100` 执行列集合、命名 CHECK 表达式以及 `serialization_editions` `AUTOINCREMENT` 的双向校验，且兼容 `0064` 前尚无 `serialization_editions` 的旧快照。
2. **单书备份 `v29` 与并发流导出守卫**：
   - [exporter.py](../../../../backend/app/services/project_transfer/exporter.py#L37-L39) 升级至 `(29, "0100")` 并在 `ExportPlan` / `validate_export` 纳入 `author_note_revisions`，流式导出中途仅修改作话会准确中止并抛出 `409 author_notes_changed`。
   - [registry.py](../../../../backend/app/services/project_transfer/registry.py#L309-L310) 将 `author_note_revision` 列入 `chapters.exclude`（导入新书重置为 `0`）；[importer.py](../../../../backend/app/services/project_transfer/importer.py#L821-L837) 在 `version < 29` 前置拦截任何夹带作话或修订号键的伪造旧备份，并为合法 `v1–v28` 补空；[serialization.py](../../../../backend/app/services/project_transfer/serialization.py#L89-L135) 严格校验码点长度 `<= 5000`、禁 `\x00` 与向后兼容指纹。
3. **作话隔离性与并发 CAS**：
   - [chapter_service.py](../../../../backend/app/services/chapter_service.py#L375-L403) `update_author_notes` 经 `get_manual_chapter(..., "content.edit", for_update=True)`、`matches_chapter_identity` 与 `expected_author_note_revision` 保证原子 CAS，`generating` 状态可独立写入且完全不触碰 `content`、`word_count`、`content_revision`、`ChapterVersion`、`WritingDailyStat` 与 `ChapterAnalysis` 指纹。
   - [reader.py](../../../../backend/app/schemas/reader.py#L41-L50) 拆分 `ReaderChapterContent(ChapterBrief)` 彻底阻断 `ReaderPage` 响应泄漏作话；`context_builder`、智能体读写工具（`read_chapter` / `update_chapter_meta`）、`epub_service` 与整书 `export-document` 均不含作话；连载定稿/发布记录 `_edition_document` 仅在 `.strip()` 非空时附加分隔段，双空字节级零差异。
4. **四字段敏感词偏移、6 预设无损排版引擎与样式门禁**：
   - 后端 [chapter.py](../../../../backend/app/schemas/chapter.py#L93-L99) 入库统一 `\r\n` / `\r` 为 `\n`，[publication_term_matching.py](../../../../backend/app/services/publication_term_matching.py#L54-L66) 按 `title -> author_note_before -> content -> author_note_after` 计算 Unicode 码点区间，与前端 [SerializationManuscript.tsx](../../../../frontend/src/components/serialization/SerializationManuscript.tsx#L61-L97) / `MentionText`（`Array.from(text)` 码点切片）完全对齐。
   - [platformTypesetting.ts](../../../../frontend/src/utils/platformTypesetting.ts#L121-L290) 6 套预设规则、防二次缩进、场景分隔行豁免、按段双层嵌套引号转换（含 ASCII 撇号与弯单引号 `don’t` 保护）、`userId + projectId` 存储隔离、[clipboardCopy.ts](../../../../frontend/src/utils/clipboardCopy.ts) 三级降级（`clipboard` -> `execCommand` -> `ManualCopyModal`）以及 `canExport` / 跨账号放行缓存隔离均实现严密。
   - 新增与修改文件通过 `git diff --check` 与未跟踪文件 `--no-index --check` 空白检查，CSS 100% 复用 `var(--color-*)` / AntD token，零硬编码色值，`ChapterEditorPage` 卡片页头 `title` / `extra` 零增量。

---

## 二、发现的问题（P0–P3 分级）

### 1. [P1] Exclude `author_note_revision` and bridge legacy chapter effects in agent undo

- **关联改动位置**：[entities.py](../../../../backend/app/models/entities.py#L617-L620)、[registry.py](../../../../backend/app/services/project_transfer/registry.py#L309-L310)（受影响调用方：[effects.py](../../../../backend/app/services/agent/effects.py#L228-L230)、[effects.py](../../../../backend/app/services/agent/effects.py#L1134-L1193)、[effects.py](../../../../backend/app/services/agent/effects.py#L1218-L1244)）
- **严重度与复现条件**：当作品在升级 `0100` 前已存在涉及 `chapters` 表的已执行智能体变更（`AgentChange`，如 `update_chapter_meta` 改章名或 `update_chapter_plans` 增删细纲触发章号平移，当时已使用 `format_version == 7`），升级后执行 `POST /api/v1/projects/{pid}/agent/changes/{id}/undo` 或整轮撤销将 **100% 必现 `409 undo_conflict`（`章节：执行后已被修改`）**；升级后新建的章节类智能体变更在作者修改作话又改回原文后也会误报撤销/确认冲突。
- **原因说明**：`Chapter` 新增了非空列 `author_note_before`、`author_note_after` 与单调并发计数 `author_note_revision`，但复用同一注册表的 [effects.py](../../../../backend/app/services/agent/effects.py#L228-L230) 仅排除了 `content_revision` 与 `_CHAPTER_RUNTIME_FIELDS`：（1）升级前持久化的 `chapters` 效果 `after` 不含这三个新键，而 `_current()` 会查出 `{"author_note_before": "", "author_note_after": "", "author_note_revision": 0}`，`_validate()` 缺少像 `world_settings.aliases` / `setting_tags` 那样的旧快照桥接，导致 `current != expected_after` 恒成立；（2）`author_note_revision` 未像 `content_revision` 一样从 `_columns` / `_values` 排除并在删空章重插时按 `author_note_revision_floor` 保底，违背了 [agent.md](../../../../.trellis/spec/backend/agent.md#L413-L416) 中运行代次排除与历史效果兼容契约。

### 2. [P2] Wire `Ctrl/Cmd+S` and Save button in `ChapterEditorPage` to save dirty author notes

- **关联改动位置**：[ChapterEditorPage.tsx](../../../../frontend/src/pages/project/ChapterEditorPage.tsx#L185-L193)、[ChapterEditorPage.tsx](../../../../frontend/src/pages/project/ChapterEditorPage.tsx#L396-L419)、[ChapterEditorPage.tsx](../../../../frontend/src/pages/project/ChapterEditorPage.tsx#L1413-L1421)
- **严重度与复现条件**：在章节编辑页正文无未保存改动（`!autosave.dirty`）或章节处于 `generating`（`editorLocked === true`）时，作者展开底部「作者的话」输入内容，在 `1000ms` 防抖触发前（或作话自动保存因网络错误暂停后）按页面底部提示按下 `Ctrl/⌘ + S`（或点击顶栏「保存」），不会保存作者的话，反而在非锁定态弹出「没有需要保存的修改」。
- **原因说明**：页面已引入 `authorNotesDirty` 与 `authorNotesSaveRef` 并在 `openSerialization`（第 468–471 行）中串接了跳转前保存，但 `handleSave`（及 `Ctrl/Cmd + S` 全局快捷键监听与顶栏保存按钮 `disabled` 条件）仍只检查 `autosave.dirty` 并在 `editorLocked` 时直接提前返回，既未在仅作话有改动或正文生成期间调用 `authorNotesSaveRef.current?.()`，也与底部紧邻附笺展示的 `Ctrl/⌘ + S 保存` 文案、[prd.md](../prd.md#L26) R2 快捷键保存要求及 [component-guidelines.md](../../../../.trellis/spec/frontend/component-guidelines.md#L251-L252) 保存队列契约不一致。

### 3. [P2] Update inline author-note baseline on save in `SerializationChapterDrawer`

- **关联改动位置**：[SerializationChapterDrawer.tsx](../../../../frontend/src/components/serialization/SerializationChapterDrawer.tsx#L102-L105)、[SerializationChapterDrawer.tsx](../../../../frontend/src/components/serialization/SerializationChapterDrawer.tsx#L150-L191)、[SerializationChapterDrawer.tsx](../../../../frontend/src/components/serialization/SerializationChapterDrawer.tsx#L424-L429)
- **严重度与复现条件**：在连载抽屉「确认定稿」页签展开 `编辑本章作者的话` 修改并点击「保存作者的话」，接口返回 `200` 后，在后续 `GET .../serialization/chapters/{cid}`（`query.reload()`）尚未返回期间、或该刷新请求网络失败时，界面在弹出「作者的话已保存」的同时仍残留「请先保存作者的话再定稿」警告；此时若再次点击「保存作者的话」会直接触发 `409 stale_author_note_revision` 自冲突。
- **原因说明**：与维护了本地 `saved` 状态的 `AuthorNotesBar` 不同，`InlineDraftAuthorNotes` 直接从 `props.draft` 读取 `baseBefore` / `baseAfter` / `baseRevision` 并丢弃了 `chapterApi.saveAuthorNotes` 的响应对象，且在 `finally` 中立即将 `saving` 置回 `false`；在 `query.reload()` 完成前（或刷新失败后）`props.draft` 仍停留在旧值与旧 `author_note_revision`，导致 `dirty` 误判为 `true` 并携带过期 `expected_author_note_revision` 重新开放保存。应像 `AuthorNotesBar` 一样用保存响应立即更新本地已保存基线，并在 `query.loading`（或 `draft` 尚未同步最新 `author_note_revision`）期间保持「确认当前草稿为定稿」按钮禁用以防提交旧 `draft.fingerprint`。

---

## 三、总体正确性结论与收口提醒

- **Overall correctness**: `patch is incorrect`
- **结论依据**：迁移 `0100`、`sqlite_restore`、单书备份 `v29`、作话隔离、四字段敏感词预检及 6 预设无损排版核心链路实现扎实，但 `Chapter` 新增列未同步适配 `agent/effects.py` 会导致存量涉及章节的智能体变更升级后 100% 无法撤销（`[P1]`），同时编辑页 `Ctrl/Cmd+S` 与连载抽屉内联作话保存基线存在两处明确可复现的状态协同缺陷（`[P2]`），建议在进入 Phase 3（同步更新 `.trellis/spec/`、`README.md`、`TASKS.md` 并提交推送）前先行修复并补齐回归单测。

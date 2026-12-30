# 技术设计：各网文平台一键排版复制与作者的话字段（F-02）

## 1. 数据库 Schema 与迁移契约（Alembic `0100` + `sqlite_restore`）

### 1.1 ORM 与表结构变更
1. `Chapter`（`backend/app/models/entities.py`）：
   - `author_note_before: Mapped[str] = mapped_column(Text, default="", server_default="", nullable=False)`
   - `author_note_after: Mapped[str] = mapped_column(Text, default="", server_default="", nullable=False)`
   - `author_note_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)`
   - 新增检查约束：`CheckConstraint("author_note_revision >= 0", name="author_note_revision_nonnegative")`
2. `SerializationEdition`（`backend/app/models/serialization.py`）：
   - `author_note_before: Mapped[str] = mapped_column(Text, default="", server_default="", nullable=False)`
   - `author_note_after: Mapped[str] = mapped_column(Text, default="", server_default="", nullable=False)`

### 1.2 Alembic `0100_chapter_author_notes.py`
- `revision = "0100"`, `down_revision = "0099"`。
- `upgrade()`：
  - 使用 `_sqlite_fk_guard()`（保留 `sqlite_sequence` 高水位与外键一致性，`serialization_editions` 保持 `sqlite_autoincrement=True`）。
  - 为 `chapters` 添加 `author_note_before`、`author_note_after`、`author_note_revision` 及 `author_note_revision_nonnegative` 约束；为 `serialization_editions` 添加 `author_note_before`、`author_note_after`。
- `downgrade()`：
  - PostgreSQL 下先 `LOCK TABLE chapters, serialization_editions IN ACCESS EXCLUSIVE MODE`。
  - 扫描有损数据：
    - `SELECT 1 FROM chapters WHERE author_note_before <> '' OR author_note_after <> '' LIMIT 1` → 存在则 `raise RuntimeError("仍有章节包含作者的话，请先备份或清空后再降级")`。
    - `SELECT 1 FROM serialization_editions WHERE author_note_before <> '' OR author_note_after <> '' LIMIT 1` → 存在则 `raise RuntimeError("仍有章节定稿包含作者的话，请先备份或删除后再降级")`。
  - 无数据时安全移除新增约束与列。
- `backend/app/services/backups/sqlite_restore.py`：
  - 更新最新 schema 版本至 `"0100"` 并补齐 `0099 <-> 0100` 快照结构识别（核对 `chapters.author_note_before/after/revision` 与 `serialization_editions.author_note_before/after` 列存在性及命名 CHECK 约束，确保伪造版本快照双向拒收）。

---

## 2. 单书备份 `v29` 与存量兼容契约

- `backend/app/services/project_transfer/exporter.py`：`VERSION = 29`，`APP_SCHEMA = "0100"`。
- `backend/app/services/project_transfer/registry.py`：
  - `chapters` 的 `TableRule.exclude` 加入 `"author_note_revision"`（导入新作品时重置并发修订号为 `0`），`author_note_before` 与 `author_note_after` 作为核心标量列自动随行导出与导入。
  - `serialization_editions` 的 `author_note_before` 与 `author_note_after` 自动随行导出与导入。
- `backend/app/services/project_transfer/importer.py`：
  - 新增 `_migrate_v28_to_v29(data)`：
    - 在 `version < 29` 前置拦截中：若 `tables.chapters` 任一行含 `author_note_before` / `author_note_after` / `author_note_revision` 键（且非空或携带 v29 专属字段），或 `tables.serialization_editions` 任一行含 `author_note_before` / `author_note_after` 键，立即抛出 `BadRequestError("旧版备份不支持章节作者的话，请使用原始版本文件")`；
    - 合法 `v1–v28` 升级至 `v29` 时为 `chapters` 与 `serialization_editions` 缺省补齐 `author_note_before = ""`、`author_note_after = ""`。
- `backend/app/services/project_transfer/serialization.py`：
  - 校验 `author_note_before` / `author_note_after` 为字符串、长度 `<= 5000` 且不含 `\x00`，并调用升级后的 `edition_fingerprint(number, title, content, blocks, note_before, note_after)` 核对定稿指纹。
- `backend/app/services/novel_template_snapshot.py`：
  - 个人小说模板建书仅克隆骨架结构与空正文，确认新建 `Chapter` 使用默认空作话，不受影响。
- **历史测试冻结断言同步**：检索并同步 `backend/tests/` 中约 18–25 处对 `(exporter.VERSION, exporter.APP_SCHEMA) == (28, "0099")` 的固定版本断言至 `(29, "0100")`。

---

## 3. 后端业务与接口契约

### 3.1 章节「作者的话」读写与严格隔离
- **长度与清洗规范**：`MAX_AUTHOR_NOTE_LENGTH = 5000`（Unicode 码点），不允许 `\x00` 控制字符，统一换行符 `\r\n` / `\r` → `\n`，去除首尾纯空白行或保留内部换行（存储时仅规范化 `\r\n -> \n`，禁止带 `\x00`）。
- **读取扩展**：
  - `ChapterOut`（`backend/app/schemas/chapter.py`）：新增 `author_note_before: str = ""`、`author_note_after: str = ""`、`author_note_revision: int = 0`（`ChapterBrief` 列表接口保持精简不带大文本，仅可带可选布尔 `has_author_note: bool` 或不加，避免列表膨胀）。
- **独立乐观锁保存端点**：
  - `PUT /api/v1/projects/{project_id}/chapters/{chapter_id}/author-notes`
  - 请求体 `ChapterAuthorNotesUpdate`（`extra="forbid"`）：
    - `author_note_before: str = Field(max_length=5000, strict=True)`
    - `author_note_after: str = Field(max_length=5000, strict=True)`
    - `expected_author_note_revision: Revision`
    - `expected_scene_id: SceneId`
  - 响应体 `ChapterAuthorNotesOut`：
    - `chapter_id: int`
    - `author_note_before: str`
    - `author_note_after: str`
    - `author_note_revision: int`
    - `updated_at: datetime`
  - 并发与隔离语义：
    1. 通过 `get_manual_chapter(db, user_id, project_id, chapter_id, "content.edit", for_update=True)` 拿作品与章锁（`owner`、`editor` 及具备 `projects.edit` 的人工维护入口可用；`viewer` 返回 `403`；他人返回 `404`），并调用 `matches_chapter_identity(db, chapter_id, expected_scene_id)` 防 SQLite 章节 ID 复用。
    2. **允许在 `chapter.status == "generating"` 时保存作话**（仅当 `author_note_*` 与 `author_note_revision` 变更，绝不触碰 `content`、`content_revision`、`word_count`、`ChapterVersion`、`writing_stats`、`scenes`）。
    3. 若 `chapter.author_note_revision != body.expected_author_note_revision`，返回 `409 ConflictError("作者的话已在别处更新，请核对后重试", extra={"code": "stale_author_note_revision", "current_author_note_revision": chapter.author_note_revision, "author_note_before": chapter.author_note_before, "author_note_after": chapter.author_note_after})`（携带最新值方便前端一键比对/采用）。
    4. 内容实际变化时递增 `chapter.author_note_revision += 1` 并写入 `AuditOperation`（`chapter.update`）。

### 3.2 定稿指纹、敏感词四字段核对与复制前预检端点
1. **向后兼容指纹 `edition_fingerprint`**（`backend/app/services/serialization_snapshot.py`）：
   ```python
   def edition_fingerprint(
       chapter_no: int, title: str, content: str, blocks: list[dict] | None,
       author_note_before: str = "", author_note_after: str = "",
   ) -> str:
       items = [chapter_no, title, content, blocks]
       if author_note_before or author_note_after:
           items.extend([author_note_before, author_note_after])
       payload = json.dumps(items, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
       return hashlib.sha256(payload.encode()).hexdigest()
   ```
   - `FrozenDraft`、`Draft`、`EditionOut` 均扩展 `author_note_before: str`、`author_note_after: str`（`Draft` 另含 `author_note_revision: int` 供连载抽屉内直接编辑保存作话！）。
   - `finalize()` 写入 `SerializationEdition` 时一并冻结 `author_note_before=draft.author_note_before`、`author_note_after=draft.author_note_after`。
2. **四字段敏感词扫描**（`backend/app/services/publication_term_matching.py`）：
   - `hit_page(title, content, terms, offset, *, author_note_before="", author_note_after="")`：
     按阅读顺序扫描 `(("title", title), ("author_note_before", author_note_before), ("content", content), ("author_note_after", author_note_after))`；当作话为空串时零额外开销，`field` 枚举扩展为 `"title" | "author_note_before" | "content" | "author_note_after"`。
3. **一键复制前只读敏感词预检端点**（`backend/app/api/v1/serialization.py` & `serialization_read.py`）：
   - `GET /api/v1/projects/{project_id}/serialization/chapters/{chapter_id}/editions/{edition_id}/preflight?offset=0`
   - 权限：走 `workbench_read_snapshot`（`content.read`，作品 `owner` / `editor` / `viewer` 或人工 `projects.read` 可读；也可要求 `canExport` / `canRead`）。读取作品 `owner_id` 的当前有效词表 `effective_terms(reader, owner_id)`，对目标 `edition` 执行 `hit_page`：
   - 返回 `EditionPreflightOut`：`{edition_id, fingerprint, global_revision, personal_revision, passed: total == 0, total, offset, limit, hits}`（纯只读、零数据库写锁、毫秒级响应）。
   - 前端点击「一键复制章名 / 排版正文 / 作话」时：
     - 若内存已缓存同 `(edition.id, edition.fingerprint)` 最近核验通过或本会话作者明确点过「已知悉命中，继续复制」且服务端返回的 `(global_revision, personal_revision)` 未变，则直接同步/快速复制；
     - 若首次检出 `total > 0`（或词表修订号已更新产生新命中），立即在抽屉内展开词条命中核对卡片（高亮显示命中在标题、前置作话、正文还是后置作话），提供「去编辑器修改」与「我已核对，仍复制」两个明确出口！
4. **连载定稿导出 TXT / 发布记录导出附带作话**（`backend/app/services/serialization_read.py`）：
   - `_edition_document(edition, suffix)`：仅当 `edition.author_note_before.strip()` 非空时在标题与正文之间附加清晰分隔的作话段落（如 `【作者的话（前置）】\n...`），当 `edition.author_note_after.strip()` 非空时在正文末尾附加 `【作者的话（后置）】\n...`；双空时与原导出字节级 100% 一致！
   - `ReaderPage`、`epub_service.py`、`document_export`（整书组合导出）完全不读取作话字段，严守隔离决策。

---

## 4. 多平台无损排版预设引擎（`frontend/src/utils/platformTypesetting.ts`）

纯函数设计，零 DOM / 数据库副作用，可 100% 单元测试锁死：

### 4.1 段落提取与引号/标点状态机
1. **输入切段**：
   - 若 `blocks` 存在（富文本场景定稿）：按每个 `ReaderBlock` 为一个自然段提取纯文本（忽略富文本加粗斜体标记但保留文字，空段落过滤或保留显式场景分隔线 `***` / `---` 不加缩进）。
   - 若 `blocks` 为空：按换行切分并去除空行得到有序自然段列表，去除每段首尾半角/全角空白（含旧稿残存的不规则空格缩进，防止二次重复缩进 `\u3000\u3000\u3000\u3000`！）。
2. **标点标准化**（`normalizePunctuation: boolean`）：
   - 连续 3 个及以上英文点 `...` 或中文中点 `···` / 残缺省略号 `…`（连续多个）归一为标准双字符中文省略号 `……`；
   - 连续 2 个及以上半角连字符 `--` 或单破折号 `—`（非英文单词内连字符）归一为标准双字符中文破折号 `——`。
3. **引号配对转换状态机**（`quoteStyle: 'preserve' | 'curly_cn' | 'corner_cn' | 'straight_en'`）：
   - 支持双层嵌套配对：
     - `curly_cn`：外层 `“...”`（`\u201c...\u201d`），内层单引号/次级引号 `‘...’`（`\u2018...\u2019`）；可将直角引号 `「」` → `“”`、`『』` → `‘’` 以及成对直引号 `"..."` → `“...”` 准确互转（注意英文撇号如 `don't` / `It's` 字母间 `'` 绝不误转为中文单引号！）。
     - `corner_cn`：外层 `「...」`，内层 `『...』`；将 `“...”` / 成对 `"..."` → `「...」`，`‘...’` → `『...』`。
     - `straight_en`（Webnovel 模式）：`“”` / `「」` → `""`，`‘’` / `『』` → `''`。
     - `preserve`：原样保留。
4. **缩进与段间距合成**：
   - `indentTwoFullWidthSpaces: boolean`：普通正文自然段前冠以 `\u3000\u3000`（纯分隔符行如 `***` / `———` 不加缩进）。
   - `blankLineBetweenParagraphs: boolean`：`true` 时段间以 `\n\n` 连接，`false` 时以 `\n` 连接。
5. **内置预设矩阵**：
   | 预设 Key | 名称 | 段首 `\u3000\u3000` | 段间空行 | 引号风格 | 省略号/破折号标准化 |
   | --- | --- | :---: | :---: | --- | :---: |
   | `qidian` | 起点 / 阅文 | ✅ | ❌ (`\n`) | `curly_cn` (`“”`) | ✅ |
   | `fanqie` | 番茄小说 | ✅ | ✅ (`\n\n`) | `curly_cn` (`“”`) | ✅ |
   | `jinjiang` | 晋江文学城 | ✅ | ❌ (`\n`) | `curly_cn` (`“”`) | ✅ |
   | `ciweimao` | 刺猬猫 / 轻小说 | ✅ | ✅ (`\n\n`) | `corner_cn` (`「」`) | ✅ |
   | `webnovel` | 海外 Webnovel | ❌ | ✅ (`\n\n`) | `straight_en` (`""`) | ❌ |
   | `custom` | 自定义规则 | 用户可控 | 用户可控 | 用户可控 | 用户可控 |
6. **作话排版与复制**：
   - 作话文本清理段尾空白并统一 `\n`，默认不强加正文两全角空格缩进（网文平台作话框通常顶格分段），支持分别复制「前置作话」「后置作话」或在仅有一侧/两侧都有时一键复制成稿作话。
7. **本地存储隔离**：
   - 存储键 `ainovel:typesetting-prefs:v1:${userId}:${projectId}`，退出登录或无 `userId` 时回退内存态不跨账号混用。

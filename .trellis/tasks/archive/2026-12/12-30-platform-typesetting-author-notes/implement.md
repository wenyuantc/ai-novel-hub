# 实施计划：各网文平台一键排版复制与作者的话字段（F-02）

## 1. 模块职责与正交文件切分

| 轨道 | 负责文件 | 说明 |
| --- | --- | --- |
| **前端视觉与交互规范（Phase 1）** | `.trellis/tasks/12-30-platform-typesetting-author-notes/research/ui-design.md` | 由 `前端设计师` 设计：① 章节编辑页低干扰「作者的话（前置/后置）」折叠编辑区（不打断沉浸码字、清晰标注“不计入正文字数与 AI 上下文”）；② 连载章节/发布抽屉内的作话预览编辑、多平台排版预设切换器、排版预览与一键复制组 + 敏感词命中核对联动；`375px` 窄屏与只读态规范 |
| **后端迁移、备份、接口与测试（Phase 2 轨道 A）** | `backend/app/models/entities.py`<br>`backend/app/models/serialization.py`<br>`backend/alembic/versions/0100_chapter_author_notes.py`<br>`backend/app/services/backups/sqlite_restore.py`<br>`backend/app/schemas/chapter.py`<br>`backend/app/schemas/serialization.py`<br>`backend/app/services/chapter_service.py`<br>`backend/app/api/v1/chapters.py`<br>`backend/app/services/serialization_snapshot.py`<br>`backend/app/services/publication_term_matching.py`<br>`backend/app/services/serialization_preflight.py`<br>`backend/app/services/serialization_write.py`<br>`backend/app/services/serialization_read.py`<br>`backend/app/api/v1/serialization.py`<br>`backend/app/services/project_transfer/{exporter,importer,registry,serialization}.py`<br>`backend/tests/test_author_notes_and_typesetting.py` 及存量 `(28, "0099") -> (29, "0100")` 版本断言测试更新 | 落地 `0100` 迁移与有损降级守卫、`sqlite_restore` 双向校验、单书备份 `v29`、章节作话独立 CAS 接口、定稿作话快照与向后兼容指纹、四字段敏感词扫描、复制前只读预检端点与定稿导出附带作话 |
| **前端排版引擎、编辑器/连载抽屉与测试（Phase 2 轨道 B）** | `frontend/src/api/types.ts`<br>`frontend/src/api/chapters.ts`<br>`frontend/src/api/serialization.ts`<br>`frontend/src/utils/platformTypesetting.ts`<br>`frontend/src/utils/platformTypesetting.test.ts`<br>`frontend/src/components/chapter/AuthorNotesBar.tsx`（或编辑页子组件）<br>`frontend/src/pages/project/ChapterEditorPage.tsx`<br>`frontend/src/components/serialization/{SerializationChapterDrawer,SerializationManuscript,SerializationPreflightReview,SerializationPublicationDrawer,PlatformCopyPanel}.tsx`<br>`frontend/src/pages/project/serializationWorkbench.test.ts`（及新增专项单测） | 落地 6 预设无损排版纯函数与按账号+作品本地记忆、编辑器作话折叠区与保存/离页/409 冲突保护、连载抽屉作话展示编辑、敏感词四字段高亮、复制前实时预检与一键复制章名/排版正文/作话 |
| **规范与文档同步（Phase 3 收口）** | `.trellis/spec/backend/serialization.md`<br>`.trellis/spec/backend/project-transfer.md`<br>`.trellis/spec/backend/index.md` / `.trellis/spec/frontend/index.md`<br>`README.md`<br>`TASKS.md` | 同步 `0100` / `v29`、作话隔离契约、四字段敏感词预检与多平台一键排版复制文档，勾选 `TASKS.md` F-02 |

---

## 2. 有序执行步骤

1. **[Phase 1 · 视觉设计]** `前端设计师` 输出 `research/ui-design.md`（不改任何业务源码）。
2. **[Phase 1 · 规划门禁]** 提交最终规划摘要由用户审批，获批后运行 `task.py start 12-30-platform-typesetting-author-notes`。
3. **[Phase 2 · 编码落地]** `总控工程师` 按正交轨道并行推进后端（迁移 `0100` + 备份 `v29` + 作话/预检接口）与前端（无损排版引擎 + 编辑页作话区 + 连载抽屉一键复制），并补齐自动化单测与迁移测试。
4. **[Phase 2 · 静态审查]** `代码审查员` 执行 P0–P3 审查（重点核查：有损降级拦截、`sqlite_restore` 双向快照校验、备份 `v29` 夹带拒收、作话零混入 AI/字数/阅读器、敏感词四字段码点偏移高亮、剪贴板降级回退与请求代次竞态）。
5. **[Phase 3 · 规范同步与提交推送]** 原地修复审查发现（若有）、同步规范/README/TASKS、经用户确认分组提交计划后归档并按用户偏好收尾推送。

---

## 3. 验证命令与质量门禁

```bash
# 1. 后端静态检查、迁移/备份/连载/AI隔离回归
cd backend && uv run ruff check .
cd backend && uv run pytest tests/test_author_notes_and_typesetting.py tests/test_serialization*.py tests/test_project_transfer.py tests/test_migrations.py -q

# 2. 前端静态检查、排版引擎与连载工作台单测、零硬编码颜色与构建分包
cd frontend && npm run lint
cd frontend && npx vitest run src/theme/noHardcodedColors.test.ts src/utils/platformTypesetting.test.ts src/pages/project/serializationWorkbench.test.ts
cd frontend && npm run build
```

## 4. 关键风险与防呆要点

- **全库冻结版本断言遗漏风险**：升级 `exporter.VERSION = 29`、`APP_SCHEMA = "0100"` 时，必须先 `grep -rn '"0099"' backend/tests/` 与 `grep -rn '== 28' backend/tests/`，一次性同步所有备份版本冻结断言并跑过关联测试。
- **二次缩进污染风险**：原稿中部分段落若作者已手敲了半角空格或全角 `\u3000\u3000`，排版引擎切段时必须先 `trim` 掉段首旧空白再统一按预设添加 `\u3000\u3000`，绝不能叠成 4 个全角空格。
- **英文撇号误伤风险**：引号转换必须识别 ASCII 字母/数字内部的单撇号（如 `don't`、`90's`），不能将其当作左/右单引号转换成中文 `’` 或 `』`。
- **剪贴板兼容性**：优先使用 `navigator.clipboard.writeText`，在非安全上下文或权限受阻时提供安全的隐藏 `textarea` / 手动复制弹窗回退，绝不静默失败后伪报“已复制”。

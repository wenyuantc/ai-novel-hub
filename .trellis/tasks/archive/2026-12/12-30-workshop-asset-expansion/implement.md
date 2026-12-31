# 实施计划（Implement）：创作工坊扩容（Skill、提示词组件、小说模板/设定卡与画布工作流 · F-04）

## 1. 正交轨道与文件边界

| 轨道 | 负责文件 | 核心职责 |
| --- | --- | --- |
| **Phase 1 · 前端视觉与交互规范** | `.trellis/tasks/12-30-workshop-asset-expansion/research/ui-design.md` | 由 `前端设计师` 设计升级后的「创作工坊」6 类资产卡片摘要、结构化预览视图（Skill 输入项/参考资料、组件 `{{> slug }}`、小说模板五维设定/章纲分级清单、画布工作流拓扑）、投稿脱敏提示弹窗、重名冲突另存/跳过对话框及四处个人资产页分享入口（遵循知页规范、零硬编码色值、`375px` 窄屏适配） |
| **Phase 2 轨道 A · 后端迁移、脱敏校验与导入冲突（`codex`）** | `backend/alembic/versions/0102_workshop_asset_expansion.py`<br>`backend/app/services/backups/sqlite_restore.py`<br>`backend/app/services/project_transfer/exporter.py`（`APP_SCHEMA = "0102"`）及关联测试 `(30, "0101") -> (30, "0102")` 断言<br>`backend/app/models/workshop.py`<br>`backend/app/schemas/workshop.py`<br>`backend/app/services/workshop_assets.py`（新增：四类资产 `prepare`、组件严格展开、`novel_template` 隐私脱敏、内置防照搬与导入/冲突建议纯函数及落库）<br>`backend/app/services/workshop_service.py`<br>`backend/app/api/v1/workshop.py`<br>`backend/tests/test_workshop_expansion.py` & `backend/tests/test_migrations.py` | 落地 `0102` 迁移与有损降级硬拒、`sqlite_restore` 双向校验、`POST /workshop/prepare`、6 类 `_clean_content` 校验与脱敏、列表 `summary` 摘要、`POST /workshop/items/{id}/import` 的 `409 workshop_import_conflict` + `on_conflict="rename"` 与个人库配额/插件启用守卫及 SQLite + PG 双库自动化测试 |
| **Phase 2 轨道 B · 前端创作工坊 6 类视图、冲突弹窗与四处分享入口（严格使用 `antigravity`）** | `frontend/src/api/types.ts` & `frontend/src/api/workshop.ts`<br>`frontend/src/utils/workshop.ts`<br>`frontend/src/pages/WorkshopPage.tsx`、`frontend/src/components/StudioNavigation.tsx` & `frontend/src/components/AppLayout.tsx`<br>`frontend/src/components/workshop/{WorkshopItemCard,WorkshopContent,WorkshopItemDrawer,ReviewPanel,ShareToWorkshopModal}.tsx`（及冲突弹窗/辅助组件与 `workshopUI.test.ts`）<br>`frontend/src/pages/SkillsPage.tsx` & `frontend/src/components/skills/SkillCard.tsx`<br>`frontend/src/pages/PromptComponentsPage.tsx`<br>`frontend/src/pages/NovelTemplatesPage.tsx`<br>`frontend/src/plugins/drama/canvas/CanvasSources.tsx` | 落地「创作工坊」全站名称同步、6 类筛选与官方直发菜单、结构化卡片摘要与详情/审核预览、`ShareToWorkshopModal` 源资产预加载与脱敏摘要展示、导入 `409` 重名另存/跳过确认框、四处个人资产页「分享到工坊」快捷入口及 Vitest 单测（零硬编码色值、零画布重型依赖污染） |
| **Phase 3 · 规范与项目文档同步** | `.trellis/spec/backend/{workshop,novel-templates,skills-mcp,prompts-styles,drama,project-transfer,index}.md`<br>`.trellis/spec/frontend/index.md`<br>`README.md`<br>`TASKS.md` | 同步 `0102` / `APP_SCHEMA="0102"`、创作工坊 6 类资产脱敏与导入冲突契约，勾选 `TASKS.md` 中 `F-04` 子项 |

---

## 2. 有序执行清单

1. **[Phase 1 · 视觉规范]** 重置并交棒 `前端设计师` 产出 `research/ui-design.md`（严禁修改任何业务源码）。
2. **[Phase 1 · 审批门禁]** 运行 `task.py validate 12-30-workshop-asset-expansion`，向用户呈交 Phase 1 最终规划摘要；获用户明确批准后执行 `task.py start`。
3. **[Phase 2 · 并行编码]** 重置并交棒 `总控工程师` 按正交目录并行推进轨道 A（`codex`）与轨道 B（**严格使用 `antigravity`，禁用 `claude-code`**），严禁提前 `git commit` / `git push`。
4. **[Phase 2 · 静态审查]** 重置并交棒 `代码审查员` 执行只读 P0–P3 审查并写入 `research/code-review.md`（重点核查：`novel_template` 私密条目/隐藏字段/图片零残留与引用图完整性、`skill` 组件展开与内置拦截、`409` 冲突零副作用与并发锁序、`0102` 升降级与 `sqlite_restore`、零硬编码颜色）。
5. **[Phase 3 · 修复、规范同步与提交推送]** 原地修复审查发现（若有）、同步 `.trellis/spec/`、`README.md` 与 `TASKS.md`，独立验货后呈交分组提交计划，经用户确认后提交、归档、记录日志并推送 `origin/main`。

---

## 3. 验证命令与质量门禁

```bash
# 1. 后端静态检查与工坊扩容/迁移/关联回归测试（SQLite + PostgreSQL）
cd backend && uv run ruff check .
cd backend && uv run pytest tests/test_workshop_expansion.py tests/test_workshop.py tests/test_prompt_components.py tests/test_skills.py tests/test_novel_templates.py tests/test_drama_canvas_workflows.py tests/test_project_transfer.py -q

# 2. 前端静态检查、单测（含零硬编码色值）与生产构建
cd frontend && npm run lint
cd frontend && npx vitest run src/theme/noHardcodedColors.test.ts src/components/workshop/workshopUI.test.ts src/pages/PromptComponentsPage.test.ts src/api/novelTemplates.test.ts
cd frontend && npm run build
```

---

## 4. 风险点与防呆检查

- **`APP_SCHEMA = "0102"` 冻结断言同步**：新增 `0102` 迁移后，`exporter.APP_SCHEMA` 升级为 `"0102"`（`exporter.VERSION` 保持 `30`），须一次性同步 `backend/tests/` 中对 `(30, "0101")` 的精确元组断言。
- **`novel_template` 脱敏后的悬空引用风险**：剔除 `ai_mode == "never"` 的角色/组织/职业或 `ai_hidden == True` 的字段定义后，必须同步清洗 `relationships`、`memberships`、`assignments`、`parent_ref`、`plans[].character_refs`、`ai_link_refs`、`categories[].rules` 与引用型 `fields` 值，并最终通过 `NovelTemplateSnapshot.model_validate` 二次验证，严禁产生孤儿 `ref` 导致导入者建书时报错。
- **插件懒加载与主包体积隔离**：`WorkshopContent.tsx` 渲染 `drama_workflow` 拓扑预览时只使用纯数据类型与轻量表格/标签展示，**严禁在 `WorkshopPage` / `components/workshop/` 中静态引入 `plugins/drama/canvas/` 的 React Flow 或 Three.js 重型依赖**，避免污染主包与工坊 chunk 体积！

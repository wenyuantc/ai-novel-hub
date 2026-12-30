# 实施计划：全书节奏曲线与情绪/爽点可视化诊断看板（F-01）

## 1. 模块职责与文件边界（防冲突切分）

| 轨道 | 负责文件 | 说明 |
| --- | --- | --- |
| **前端视觉规范（Phase 1 设计）** | `.trellis/tasks/12-30-pacing-analysis-dashboard/research/ui-design.md` | 由 `前端设计师` 输出知页风格节奏看板布局、SVG 曲线与钩子色带视觉细节、`palette.ts` `pacingBoard` 明暗双套色值表、375px 窄屏适配与空态/只读态交互规范 |
| **后端趋势接口与测试（Phase 2 轨道 A）** | `backend/app/schemas/analysis.py`<br>`backend/app/services/analysis_service.py`<br>`backend/app/api/v1/analysis.py`<br>`backend/tests/test_analysis_trends.py` | 零迁移落地 `GET /api/v1/projects/{project_id}/analysis/trends` 及单元/集成测试（覆盖分卷/未归卷/起止章筛选、空章/未分析/过期/分析中四态、权限隔离 404/viewer 只读、FakeLLM 零调用断言） |
| **前端看板、导航与测试（Phase 2 轨道 B）** | `frontend/src/theme/palette.ts`<br>`frontend/src/api/types.ts`<br>`frontend/src/api/analysis.ts`<br>`frontend/src/utils/pacingDiagnostics.ts`<br>`frontend/src/utils/pacingDiagnostics.test.ts`<br>`frontend/src/components/pacing/*`<br>`frontend/src/pages/project/PacingPage.tsx`<br>`frontend/src/pages/project/PacingPage.test.ts`<br>`frontend/src/router.tsx`<br>`frontend/src/components/StudioNavigation.tsx`<br>`frontend/src/pages/project/ChaptersPanel.tsx` | 按 `design.md` 与 `research/ui-design.md` 实现配色、API、诊断纯函数、SVG 多维节奏曲线与钩子色带、异常区间高亮、单章速览抽屉、一键补跑联动、路由懒加载与侧栏/章节页双入口 |
| **文档与规范同步（Phase 3 收口）** | `.trellis/spec/backend/` 或前端规范索引<br>`README.md`<br>`TASKS.md` | 同步新增接口与节奏看板说明，勾选 `TASKS.md` 中 F-01 完成项 |

---

## 2. 有序执行清单

1. **[Phase 1 · 视觉设计]** `前端设计师` 产出 `research/ui-design.md`，锁定 `palette.pacingBoard` 色值与看板组件交互细节。
2. **[Phase 1 · 规划门禁]** 汇总规划摘要提交用户确认，获批后运行 `python3 ./.trellis/scripts/task.py start 12-30-pacing-analysis-dashboard` 切换至 `in_progress`。
3. **[Phase 2 · 编码实施]** 由 `总控工程师` 按锁定契约并行/分步落地后端趋势接口与前端节奏看板及配套自动化测试：
   - 后端先阅读 `.trellis/spec/backend/directory-structure.md`、`database-guidelines.md`、`error-handling.md`、`quality-guidelines.md`、`admin-projects.md`；
   - 前端先阅读 `.trellis/spec/frontend/component-guidelines.md`、`hook-guidelines.md`、`state-management.md`、`type-safety.md`、`quality-guidelines.md`。
4. **[Phase 2 · 静态审查]** 由 `代码审查员` 对全部 diff 执行 P0–P3 审查（重点核查权限隔离、私有任务 ID 防泄露、请求代次竞态、无硬编码颜色、主包懒加载隔离），发现问题原地修复复核。
5. **[Phase 2 · 质量验证]** 执行前后端 lint、type-check、测试与构建分包核验（必要时结合本地页面渲染抽检）。
6. **[Phase 3 · 规范与提交]** 更新 `.trellis/spec/`、`README.md`、`TASKS.md`，展示分组 commit 计划请用户确认后提交收尾。

---

## 3. 验证命令与质量门禁

```bash
# 1. 后端静态检查与定向回归
cd backend && uv run ruff check .
cd backend && uv run pytest tests/test_analysis_trends.py tests/test_analysis*.py tests/test_admin_projects.py -q

# 2. 前端静态检查、单测（含零硬编码色值门禁）与生产构建分包检查
cd frontend && npm run lint
cd frontend && npx vitest run src/theme/noHardcodedColors.test.ts src/utils/pacingDiagnostics.test.ts src/pages/project/PacingPage.test.ts
cd frontend && npm run build
```

## 4. 风险点与回滚锚点

- **主包体积风险**：`ChaptersPanel.tsx` 在入口 chunk 中，因此 `ChaptersPanel.tsx` **只能新增一个跳转按钮**（`navigate('/projects/' + pid + '/pacing')`），绝不可静态 `import` 任何 `components/pacing/*` 或 `PacingPage.tsx`。
- **非协作者管理员 404 风险**：`StudioNavigation.tsx` 中 `pacing` 必须挂在 `canViewUsage`（即 `canRead && (role === 'owner' || isCollaborator)`）条件下，且 `PacingPage.tsx` 内若非成员/纯代管管理员直接拼接 URL 访问，应优雅提示「当前管理模式不展示作品 AI 分析记录」而不发生未捕获崩溃。
- **跨章连续区间误判风险**：未分析章节与空章必须打断「连续低吸引力 / 连续无强钩子」的连续段计数，不能跨越中间 10 章未写章节把前后两章拼成“连续段”。

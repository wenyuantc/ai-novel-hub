# F-01 全书节奏曲线与情绪/爽点可视化诊断看板 — 静态代码审查报告

- **审查对象**：工作区未提交的 F-01 全量改动（9 个已跟踪修改文件 + 13 个新增业务/测试文件，基线 `main @ 5ca7641c`）
- **审查模式**：只读高信噪比静态审查（未修改任何业务代码）
- **对照基线**：`prd.md`、`design.md`、`research/ui-design.md`、`.trellis/spec/backend/{error-handling,admin-projects}.md`、`.trellis/spec/frontend/{quality-guidelines,component-guidelines,hook-guidelines}.md`

---

## 1. P0–P3 缺陷清单

### [P2] 一键补跑并发刷新任务与趋势列表导致快速结束任务卡在分析中

- **位置**：`frontend/src/pages/project/PacingPage.tsx:128-133`（关联 `frontend/src/components/pacing/usePacingTrends.ts:22-46`）
- **说明**：点击「补跑待分析」且 `queued > 0` 时，`analyze()` 以 `void useTasksStore.getState().refresh()` 并发发起活动任务查询（`GET /api/v1/tasks?active=true`），并立即同步调用 `refresh()` 重拉趋势（`GET /api/v1/projects/{pid}/analysis/trends`）。当排队的 `chapter.analyze` 任务快速进入终态（例如 `FakeLLM` / 本地联调验货，或线上 `build_job` 因模型密钥/端点异常在数毫秒内失败）且时序满足 $T_{\text{trends}} < T_{\text{done}} < T_{\text{tasks}}$ 时，`trends` 先读到 `status: "analyzing"`，随后才返回的 `/tasks?active=true` 读到空列表 `[]`；由于 `useTasksStore` 此前 `prev` 亦为 `[]`，`countFinished([], []) === 0` 不会推进 `version` 或改变 `active` 计数，导致看板及速览抽屉永久停留在该章「分析中」状态直至用户手动点击刷新。

```suggestion
        if (queued > 0) {
          message.success(`已排队 ${queued} 章分析`)
          await useTasksStore.getState().refresh()
        } else message.info('当前没有需要补跑的章节')
        if (mounted.current && canUseAINow()) refresh()
```

### [P3] 已分析章节清空正文后在明细表与速览中仍展示旧稿评分及字数

- **位置**：`frontend/src/components/pacing/PacingAlertsPanel.tsx:82-86`（关联 `backend/app/services/analysis_service.py:618-625`、`frontend/src/components/pacing/AnalysisPreviewDrawer.tsx:101-105`、`frontend/src/components/pacing/PacingViewport.tsx:41-42`）
- **说明**：当某章曾完成过分析（`latest.metrics` 为非空字典且含评分/钩子）、随后作者将其正文清空（`is_empty === true`、`word_count === 0`、`status === "stale"`）时，`computePacingOverview` 与 `PacingChart` 均已通过 `!item.is_empty` 将其排除出有效覆盖并渲染为「空章」断线占位，`statusLabel(item)` 也优先显示 `空章` 而非 `旧正文`；但后端 `_trend_item` 在 `is_empty` 为真时仍原样返回旧 `latest.metrics`，且前端 `PacingAlertsPanel` 明细行未检查 `item.is_empty` 直接渲染旧 `scores`、`conflict_level` 与 `strongest_hook`，悬停浮层与速览抽屉中的 `metrics?.words ?? item.word_count` 也会在标注「空章没有正文」的同时显示清空前的旧字数与段落指标（`test_incomplete_analyses_and_cleared_chapter` 因构造 `metrics=[]` 非字典意外绕过了该分支）。

---

## 2. 逐项合规与契约核验矩阵

| 核查维度 | 结论 | 核验事实 |
| --- | --- | --- |
| **零迁移 / 零备份升级 / 零模型调用** | 通过 | 无 Alembic 迁移或 `project_transfer` 变更；`project_trends` 仅读落库 `ChapterAnalysis` 或纯本地 `compute_metrics`，`test_trend_contract_and_five_states_without_llm` 断言 `len(fake_llm.calls) == 0`。 |
| **权限与跨租户 AI 隔离** | 通过 | `project_trends` 经 `require_project(..., "content.read")` + `_task_actor` 放行 `owner/editor/viewer`，对陌生人、已撤权协作者与非成员纯代管管理员统一返回 `404 {"detail": "分析结果不存在"}`（遵循 `.trellis/spec/backend/admin-projects.md`）；`_recheck_task_references` 在独立快照事务中复验账号状态、作品软删/删除中状态、成员邀请轮次（`invitation_id, revision`）与私有 `active_task_id`，跨作品错误 `outline_id` 被 `Outline.project_id == Chapter.project_id` 严格隔离。 |
| **422 参数校验与批量 SQL（零 N+1）** | 通过 | `volume_no`/`from_chapter_no`/`to_chapter_no` 均设 `ge=1`，`volume_no + unassigned` 互斥及 `from > to` 返回 `422` 中文 `detail`；SQL 监听测试证明 1 章与 20 章执行相同固定条数的批量 `SELECT`。 |
| **请求代次竞态与 `AbortController`** | 通过 | `PacingPage` 以 `${pid}:${identity}:${scopeVersion}` 为 `key`，切书、换号或撤权降级时彻底销毁旧会话状态；`usePacingTrends` 与 `AnalysisPreviewDrawer` 建议懒加载均具备 `AbortController` + 请求票据 + `canReadNow()` 三重守卫，迟到 `401` 不污染新会话。 |
| **`viewer` 只读与无 AI 配置守卫** | 通过 | `viewer` 完全不挂载 `useAIConfigStore.load()` 及任何触发分析按钮，不重复绘制 `ProjectLayout` 顶栏只读提示；`canUseAI` 下 `useAIModelSource('text') === 'none'` 禁用分析动作并区分作者未配模型与协作者未获共享模型授权。 |
| **异常连续段断链与阈值计算** | 通过 | `detectPacingAlerts` 在原始有序章节数组上扫描，连续低吸引力与连续缺强钩子遇到 `is_empty`、`status === 'none'`、无旧分的首次 `analyzing` 或非数值评分均准确切断；对白偏离严格过滤 `< 200` 字短稿并按同方向合并。 |
| **零硬编码色值、无障碍与 `375px` 响应式** | 通过 | `palette.ts` 完整合入 `pacingBoard` 明暗各 38 个语义色，`noHardcodedColors.test.ts` 零豁免通过；SVG 画卷单一 `role="region"` 支持方向键/回车/空格/Esc 与单一动态定位浮层，呼吸动画遵守 `prefers-reduced-motion`；`.pacing-board` 基于 `@container` 在 `< 768px` / `<= 440px` 自适应折叠，无横向撑破风险。 |
| **构建分包、Lint、单测与空白门禁** | 通过 | 亲自执行 `git diff --check`、13 个新增文件 `git diff --no-index --check`、`npm run lint`、`npm run build`、`npm test`（345 个测试文件 / 2629 条用例全绿）；`PacingPage` 独立分包（`37 KB` JS / `11 KB` CSS），`ChaptersPanel.tsx` 零静态看板依赖。 |

---

## 3. Phase 3 收口提醒（非本阶段代码缺陷）

- 按 `prd.md` AC-6 与 `.trellis/spec/frontend/quality-guidelines.md`「功能变更必须同步 README」要求，进入 Phase 3 提交收口前需同步更新 `.trellis/spec/`、`README.md` 与 `TASKS.md` 中 F-01 状态。

---

## 4. 总体正确性结论

**Overall correctness**: `patch is incorrect`

补丁整体架构、多租户安全隔离、批量查询、SVG 双主题可视化与响应式实现质量扎实，前端构建与 2629 条测试全绿；但 `PacingPage.tsx` 一键补跑后的任务列表刷新与趋势刷新存在未串行等待的竞态（`[P2]`），在任务快速完成或快速失败时会使页面卡在「分析中」无法自动收敛，建议修复并补齐清空正文旧稿展示守卫（`[P3]`）后进入浏览器实测与 Phase 3 收口。

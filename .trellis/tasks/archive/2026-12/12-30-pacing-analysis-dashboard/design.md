# 技术设计：全书节奏曲线与情绪/爽点可视化诊断看板（F-01）

## 1. 架构与模块边界

本功能遵循项目分层规范（`api/v1` → `services` → `models`；前端 `api/` → `utils/` 纯函数 → `components/pacing/` + `pages/project/PacingPage.tsx`），零数据库迁移、零备份改动、零模型调用。

### 后端边界
- `backend/app/schemas/analysis.py`：新增趋势查询响应模型 `AnalysisTrendHook`、`AnalysisTrendVolume`、`AnalysisTrendSummary`、`AnalysisTrendItem`、`ProjectAnalysisTrendsOut`。
- `backend/app/services/analysis_service.py`：新增 `project_trends(db, user_id, project_id, *, volume_no=None, unassigned=False, from_chapter_no=None, to_chapter_no=None) -> ProjectAnalysisTrendsOut`。
- `backend/app/api/v1/analysis.py`：新增路由 `GET /projects/{project_id}/analysis/trends`（参数校验后委托 `analysis_service.project_trends`）。

### 前端边界
- `frontend/src/theme/palette.ts`：在 `ChartPalette` 新增 `pacingBoard` 明暗双套语义色（多维曲线补充色、5 类钩子色阶与无钩子底色、3 类异常高亮带、5 类章节节点状态描边/填充）。
- `frontend/src/api/types.ts` & `frontend/src/api/analysis.ts`：镜像后端趋势类型，扩展 `analysisApi.trends(pid, query, signal)`。
- `frontend/src/utils/pacingDiagnostics.ts`：纯函数层（零 React 依赖，可 100% 单测覆盖），负责：
  - 趋势筛选参数解析与 URL SearchParams 双向序列化；
  - 汇总指标计算（已分析率、均值、强钩子率）；
  - 三类异常区间检测（连续低吸引力段、连续缺强钩子段、对白占比偏离章/段）；
  - SVG 坐标投影、折线分段（未分析/空章自动断线，过期章标注）与钩子色带布局计算。
- `frontend/src/components/pacing/`：看板子组件（趋势 SVG 主图 + 钩子色带、异常预警面板、单章分析只读速览抽屉）。
- `frontend/src/pages/project/PacingPage.tsx`：路由页面容器，处理请求代次防串页（`useProjectAccess` + `useLoader` / `AbortController`）、`useTasksStore` 任务监听刷新、`analyzePending` 与单章 `analyze` 触发。
- `frontend/src/router.tsx`、`frontend/src/components/StudioNavigation.tsx`、`frontend/src/pages/project/ChaptersPanel.tsx`：注册 `/projects/:pid/pacing` 懒加载路由、左侧「写作与校验」导航项与章节页顶栏快捷跳转按钮。

---

## 2. 数据流与接口契约

### 2.1 `GET /api/v1/projects/{project_id}/analysis/trends`

**Query 参数**：
- `volume_no: int | None = Query(default=None, ge=1)`：筛选指定卷号；与 `unassigned=true` 同时传入时返回 `422`（或 `BadRequestError` -> 统一用 Pydantic/FastAPI `422` 校验）。
- `unassigned: bool = Query(default=False)`：仅看 `outline_id IS NULL`（或关联大纲不存在）的未归卷章节。
- `from_chapter_no: int | None = Query(default=None, ge=1)`：起始章号（含）。
- `to_chapter_no: int | None = Query(default=None, ge=1)`：截止章号（含）；若 `from_chapter_no > to_chapter_no` 返回 `422`。

**权限与并发安全契约**：
1. 调用 `await require_project(db, user_id, project_id, "content.read")` 与 `actor_id = await _task_actor(db, user_id, project_id)`：
   - `owner`、`editor`、`viewer` 放行；
   - 非成员、已撤权协作者、纯代管非协作者管理员一律抛出 `NotFoundError("分析结果不存在")`（HTTP `404`）。
2. 查询全书章节 `Chapter` 左外连接 `Outline`（按 `Chapter.chapter_no, Chapter.id` 排序）：
   - 先基于全书章节聚合 `volumes: list[AnalysisTrendVolume]`（按 `volume_no` 升序，卷名取该卷首个非空 `volume_title` 或 `""`，统计该卷总章数）与 `unassigned_chapter_count: int`。
   - 再按 `volume_no` / `unassigned` / `from_chapter_no` / `to_chapter_no` 过滤目标章节列表 `filtered_chapters`。
3. 批量调用既有 `latest_analyses(db, ids)`、`_active_tasks(db, ids, actor_id)`、`analysis_fingerprints(db, filtered_chapters)` 及 `_recheck_task_references(db, actor_id, project_id, ..., active_only=True)`（保证同一快照核验 `active_task_id` 与成员轮次，严禁 N+1 查询）。
4. 逐章构造 `AnalysisTrendItem`：
   - `chapter_id`, `chapter_no`, `title`, `word_count`, `chapter_status` (`draft|generating|done`), `volume_no`, `volume_title`
   - `is_empty`: `not bool(chapter.content.strip())`
   - `status`: `"analyzing" | "none" | "analyzed" | "stale"`（复用 `_state` 同一判定逻辑）
   - `latest_analysis_id`: `int | None`, `analyzed_at`: `datetime | None`, `active_task_id`: `int | None`
   - `scores`: `dict[str, float | None] | None`（有分析时返回 `{overall, pacing, engagement, coherence}`）
   - `metrics`: `dict[str, Any] | None`：
     - 若有最新分析：返回 `latest.metrics`；
     - 若无分析但 `not is_empty`：调用纯本地函数 `compute_metrics(chapter.content)` 提供客观文本指标（字数、段落数、平均段长、对白占比，零模型开销！），并通过 `metrics_source: "analysis" | "live" | None` 标明来源，让尚未跑 AI 分析的作品也能立即查看客观字数/对白占比曲线！
   - `hook_count`: `int`（有分析时 `len(hooks)`，否则 `0`）
   - `strongest_hook`: `AnalysisTrendHook | None`（按 `strength` 降序取第一条 `{type, strength, text}`）
   - `hooks`: `list[AnalysisTrendHook]`（本章全部钩子，上限已在落库时截断为 `<=20`）
   - `conflict_level`: `int | None`（取 `latest.conflict.get("level")`）
   - `conflict_types`: `list[str]`（取 `latest.conflict.get("types")`）
   - `emotion`: `dict[str, str] | None`（取 `latest.emotion`，含 `tone/start/middle/end`）
   - `summary`: `str`（取 `latest.summary`；无分析时 `""`）
   - `suggestion_count`: `int`（取 `len(latest.suggestions)`，供速览提示，点击速览抽屉如需完整 `suggestions`/`plot_points`/`changes` 可按 `latest_analysis_id` 懒加载既有 `GET /analyses/{analysis_id}`）。
5. 计算 `summary: AnalysisTrendSummary`：
   - `total_chapters`, `empty_chapters`, `analyzed_chapters`, `stale_chapters`, `analyzing_chapters`, `unanalyzed_chapters`（非空且 `status == "none"`）, `pending_analyze_chapters`（非空且 `status in ("none", "stale")` — 即待补跑章数）。

---

## 3. 前端诊断规则与交互状态机

### 3.1 异常区间诊断口径（`pacingDiagnostics.ts`）
支持默认阈值与页面内非持久化微调（遵循「状态管理规范」：局部诊断筛选项放组件本地状态，不进全局 Zustand store）：
- **规则 A · 连续吸引力低谷（`low_engagement_streak`）**：
  - 在有序章节序列中（仅考察拥有 `scores.engagement` 数值的已分析/过期章节；遇到未分析/空章自动切断连续计数，避免跨未分析黑洞误拼连续区间），当连续 `>= minStreak`（默认 `3`）章 `engagement < minEngagement`（默认 `6.0`）时产出一条区间预警，记录起止章号、`chapter_ids`、区间最低分与均分，以及是否包含 `stale` 章节。
- **规则 B · 连续缺乏强钩子（`weak_hook_streak`）**：
  - 在拥有分析记录的连续章节中，当连续 `>= minStreak`（默认 `3`）章均不存在 `strength >= strongHookMin`（默认 `7`）的章末钩子时产出区间预警，记录起止章号、各章最高钩子强度与类型。
- **规则 C · 对白占比极端偏离（`dialogue_ratio_outlier`）**：
  - 对所有非空且 `word_count >= 200`（过滤极短几十字草稿噪点）的章节（含 `metrics_source = "analysis" | "live"`），若 `dialogue_ratio < lowDialogueRatio`（默认 `0.10`）标为「描写/叙述过密（对白偏少）」，若 `dialogue_ratio > highDialogueRatio`（默认 `0.75`）标为「纯对白灌水风险（对白偏多）」，相邻同方向章节合并为区间卡片展示。

### 3.2 任务联动与请求代次保护
- 页面按 `${pid}:${actorId ?? ''}:${authorizationVersion ?? 'owner'}` 键控，切书或撤权/降级后自动重建状态，绝不残留上一本书或旧权限的抽屉与数据。
- 订阅 `useTasksStore((s) => s.version)` 与本项目的 `active` `chapter.analyze` / `chapter.batch` 任务数：当任务完成推进 `tasksVersion` 时自动静默重拉 `trends`；若当前打开了某章速览抽屉且该章新分析完成，同步刷新抽屉详情。
- 一键补跑按钮（仅 `canUseAI` 可见）：调用 `analysisApi.analyzePending(pid)`，若 `queued > 0` 则提示已排队章数并触发 `useTasksStore.getState().refresh()`；无可用 AI 配置时（复用 `useHasAIConfig` + `aiModelSource`）给出清晰引导（跳转 `/settings/ai` 或提示作者未授权共享模型）。

---

## 4. 兼容性、性能与回滚

- **无状态/零迁移回滚**：无任何数据库 DDL 或数据写入变更，代码回退即可 100% 无损回滚。
- **大数据量性能（500–1000 章长篇）**：
  - 后端共 4 条固定批量 SQL（作品权限、`Chapter + Outline`、`latest_analyses` 子查询、`_active_tasks` + `_recheck_task_references`），无循环单章查询；`trends` 不传输重型 `changes_raw` / `foreshadow_candidates` / 完整 `suggestions`。
  - 前端 SVG 支持超过宽屏密度阈值时横向平滑滚动或自适应采样间距（在 `research/ui-design.md` 由前端设计师细化视觉密度方案），并确保 `PacingPage` 完全处于懒加载 chunk。

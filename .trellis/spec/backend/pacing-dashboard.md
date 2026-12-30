# 全书节奏曲线与情绪/爽点可视化诊断看板（跨层契约）

## 1. 范围 / 触发条件

适用于作品级章节分析趋势聚合接口 `GET /api/v1/projects/{project_id}/analysis/trends` 及前端「节奏看板」工作区（`/projects/:pid/pacing`）。本能力完全基于已落库的 `chapter_analyses` 与纯本地文本指标计算，**零数据库迁移、零备份格式升级、零额外 LLM 调用**。

修改章节分析结构、作品协作者/代管管理员读取边界、前端 `ChartPalette` 色板或 `ChaptersPanel.tsx` 主包入口时，须核对本契约。

---

## 2. 签名

### 后端
- 路由（`backend/app/api/v1/analysis.py`）：
  - `GET /api/v1/projects/{project_id}/analysis/trends?volume_no=&unassigned=&from_chapter_no=&to_chapter_no=` → `ProjectAnalysisTrendsOut`
- 服务（`backend/app/services/analysis_service.py`）：
  - `async def project_trends(db: AsyncSession, user_id: int, project_id: int, *, volume_no: int | None = None, unassigned: bool = False, from_chapter_no: int | None = None, to_chapter_no: int | None = None) -> ProjectAnalysisTrendsOut`
- 模型（`backend/app/schemas/analysis.py`）：
  - `MetricsSource = Literal["analysis", "live"]`
  - `AnalysisTrendHook`、`AnalysisTrendVolume`、`AnalysisTrendSummary`、`AnalysisTrendItem`、`ProjectAnalysisTrendsOut`

### 前端
- API（`frontend/src/api/analysis.ts`、`frontend/src/api/types.ts`）：
  - `analysisApi.trends(pid, query?, signal?, isCurrent?) → Promise<ProjectAnalysisTrends>`
  - `analysisApi.get(aid, signal?, isCurrent?) → Promise<Analysis>`（速览抽屉按需懒加载修改建议）
- 纯函数诊断与几何（`frontend/src/utils/pacingDiagnostics.ts`）：
  - `parsePacingQuery` / `serializePacingQuery`、`computePacingOverview`、`detectPacingAlerts`、`pacingLayout`、`volumeBoundaries`、`hookBand`、`pacingSegments`
- 主题色板（`frontend/src/theme/palette.ts`）：
  - `ChartPalette.pacingBoard: PacingBoardPalette`（浅/暗各 38 个书墨语义色，全站零硬编码色值，不动既有 `series`）
- 页面与钩子：
  - `frontend/src/pages/project/PacingPage.tsx`（经 `router.tsx` `lazyPage` 独立分包）
  - `frontend/src/components/pacing/usePacingTrends.ts`（`usePacingTrends`、`isPacingAccessDenied`、`submitPendingAnalysis`）

---

## 3. 跨层契约

### 3.1 趋势聚合查询与投影口径
- **分卷与筛选解耦**：`Chapter` 按 `(Chapter.chapter_no, Chapter.id)` 排序，左外连接 `Outline` 时强制限定 `Outline.project_id == Chapter.project_id` 防止跨书误关联。`volumes`（按 `volume_no` 升序，卷名取该卷首个非空 `volume_title`）与 `unassigned_chapter_count` 始终按**全书**统计，不受当前 `volume_no` / `unassigned` / 起止章过滤裁剪；`summary` 与 `items` 仅覆盖当前筛选范围。
- **固定批量 SQL（零 N+1）**：先读取章节与大纲，再对筛选后章节批量调用 `latest_analyses`、`_active_tasks`、`analysis_fingerprints`，最后**无论筛选结果是否为空**都调用 `_recheck_task_references(..., active_only=True)` 在新事务快照中复验用户有效性、作品删除/删除中状态、成员邀请轮次（`invitation_id, revision`）与私有 `active_task_id`。
- **空章与本地指标兜底**：
  - `is_empty = not bool((chapter.content or "").strip())`。
  - **`is_empty == True` 时优先置 `metrics = None`、`metrics_source = None`**（即使曾有历史 `latest.metrics` 也不透出旧稿字数/对白指标）；非空且有非空 `latest.metrics` 字典时返回 `metrics_source = "analysis"`；非空且无有效分析指标时调用纯本地 `compute_metrics(chapter.content)` 返回 `metrics_source = "live"`。
- **前端口径一致**：
  - `computePacingOverview` 以 `items.filter(hasAnalysis)` 作为非空已覆盖集合（排除 `is_empty` 空章，同时保留带旧分且正在重跑分析的章节），保证 `stale <= covered <= nonEmpty`。
  - `item.is_empty === true` 时，`PacingChart`、`PacingAlertsPanel` 明细行、`PacingViewport`（`ChapterTip`）与 `AnalysisPreviewDrawer` 均统一按空章呈现（`0 字`、评分/冲突/钩子为 `—` 且不发 `analysisApi.get` 拉取旧建议）。

### 3.2 权限、双入口与懒加载分包
- **读取边界**：`owner`、`editor`、`viewer` 均可读取 `GET /analysis/trends`；陌生人、已撤权协作者与非协作者纯代管管理员统一返回 `404 {"detail": "分析结果不存在"}`（遵守 [管理员作品管理](./admin-projects.md) AI 记录隔离规则）。
- **私有任务隔离**：`active_task_id` 仅对任务发起本人且同授权轮次可见；他人查看同一章时 `active_task_id = null` 且 `status` 回退为实际最新分析态。
- **双入口与主包守卫**：左侧导航「写作与校验」分组中 `节奏看板` 挂在 `canViewUsage`（`canRead && (role === 'owner' || isCollaborator)`）下；`ChaptersPanel.tsx` 同守卫展示快捷跳转按钮，**严禁静态 import 任何 `components/pacing/*` 或 `PacingPage`**；`PacingPage` 仅经 `router.tsx` `lazyPage` 独立分包。
- **纯代管管理员直链与 `viewer` 只读**：`PacingPage` 在 `!access.canRead || (access.role !== 'owner' && !access.isCollaborator)` 时直接渲染克制 `Result` 提示且不发 `trends` 请求；`viewer` 完全隐藏补跑与单章分析入口、不挂载 `useAIConfigStore.load()`、不重复渲染全局只读横幅。

### 3.3 诊断规则、URL 深链与快速任务刷新防竞态
- **URL 深链**：`?volume=N`、`?unassigned=true`、`?from=N&to=M`（`volume` 与 `unassigned` 互斥，逆序起止章归一化为正序）。
- **三类异常预警**（均在原始有序 `items` 上扫描）：连续低吸引力段（默认连续 `3` 章 `< 6.0`）、连续缺强钩子段（默认连续 `3` 章最高强度 `< 7`）、对白占比偏离（默认非空且 `>= 200` 字章节 `< 10%` 或 `> 75%` 按同方向合并）；前两类遇到空章、未分析章、无旧分首次分析中或非数值评分强制断链。
- **一键补跑防竞态（`submitPendingAnalysis`）**：`analysisApi.analyzePending(pid)` 返回 `queued > 0` 后，必须先 `await useTasksStore.getState().refresh()` 等待活动任务快照落定，再在 `isCurrent()` 守卫下调用 `refreshTrends()`。防止任务毫秒级完成或失败且 `trends` 先于任务终态返回 `analyzing`、`/tasks?active=true` 随后返回 `[]` 导致 `countFinished([], []) === 0` 使页面永久卡在「分析中」。

---

## 4. 校验与错误矩阵

| 条件 | 结果 |
| --- | --- |
| 未登录或会话失效 | `401` |
| 陌生人、已撤权协作者、非协作者纯代管管理员访问 `/analysis/trends` 或作品已软删 | `404 {"detail": "分析结果不存在"}` |
| 作品正在删除（快照复验捕获 `deletion_started_at`） | `409`（`code = project_deleting`） |
| `volume_no` 与 `unassigned=true` 同传、`from_chapter_no > to_chapter_no` 或参数 `<= 0` | `422`（中文 `detail`） |
| `viewer` 打开 `/projects/:pid/pacing` | 只读浏览图表、预警与速览抽屉，不显示任何分析触发入口 |
| `canUseAI` 但无可用对话模型（`useAIModelSource('text') === 'none'`） | 禁用补跑/单章分析，区分作者未配模型（给 `/settings/ai` 链接）与协作者未获共享授权提示 |

---

## 5. 正例 / 基准 / 反例

- **正例**：50 章含 2 卷与未归卷章节，既有已分析、旧正文、分析中、未分析非空（本地测算对白与段长）与空章；`owner` 查看全书一屏尽览，`editor` 与 `viewer` 不看到 `owner` 的私有 `active_task_id`；`owner` 触发一键补跑后等待任务快照落定再刷新趋势，任务终态自动收敛。
- **基准**：全部未分析但含正文的书仍渲染客观文风轨（标注 `本地实时测算`）及对白偏离检测；300+ 章在「适中」模式启用固定 Y 轴横滚，在「全览」模式支持拖拽刷选起止章。
- **反例**：`ChaptersPanel.tsx` 静态引入 `PacingChart` 污染主包；在 `PacingPage.css` 或 SVG 内写死 `#hex`/`rgba(...)`；`analyzePending` 后以 `void useTasksStore.getState().refresh()` 与 `refresh()` 并发触发导致快速任务卡死；对已清空正文的旧分析章节返回旧 `latest.metrics` 或在明细/浮层/抽屉渲染旧字数与旧评分。

---

## 6. 必需测试

- 后端 `backend/tests/test_analysis_trends.py`：
  - 五态契约、`volumes` 全书统计与 `FakeLLM` 零调用；
  - `volume_no` / `unassigned` / 起止章组合筛选与 422 校验；
  - SQL 监听断言 1 章与 20 章查询语句数恒定（零 N+1）且隔离跨书 `outline_id`；
  - 含真实非空历史 `metrics` 的章节清空正文后返回 `is_empty=True`、`status="stale"`、`metrics=None`、`metrics_source=None`；
  - `owner` / `editor` / `viewer` / 陌生人 / 纯代管管理员 / 撤权 / 并发降级（`_recheck_task_references`）/ 空结果删除生命周期测试。
- 前端：
  - `frontend/src/utils/pacingDiagnostics.test.ts`：深链解析序列化、覆盖率（含清空旧稿与重跑分析中）、三类异常断链与阈值、折线实虚分段、布局与分卷界、钩子色带；
  - `frontend/src/pages/project/PacingPage.test.ts`：`analysisApi.trends` 契约与失活 401 隔离、四角色双入口权限、代管管理员无请求守卫、`viewer` 只读态、清空旧稿三处界面（明细行/浮层/速览抽屉）零旧指标泄露、`submitPendingAnalysis` 串行刷新时序与失活拦截；
  - `frontend/src/theme/noHardcodedColors.test.ts`：零豁免通过；
  - `npm run build` 核验 `PacingPage-*.js` 独立成 chunk 且 `pacing-board` 未进入 `index-*.js`。

---

## 7. 错误写法 vs 正确写法

### 一键补跑后的任务与趋势刷新

错误（快速终态任务可能卡死在「分析中」）：

```ts
if (queued > 0) {
  message.success(`已排队 ${queued} 章分析`)
  void useTasksStore.getState().refresh()
}
refresh()
```

正确（先等待活动任务列表快照落定，再在作用域有效时刷新趋势）：

```ts
await submitPendingAnalysis({
  analyzePending: () => analysisApi.analyzePending(pid),
  refreshTasks: () => useTasksStore.getState().refresh(),
  refreshTrends: refresh,
  isCurrent: () => mounted.current && canUseAINow(),
  onQueued: (queued) => message.success(`已排队 ${queued} 章分析`),
  onEmpty: () => message.info('当前没有需要补跑的章节'),
})
```

### 已分析章节清空正文后的指标投影

错误（空章继续透出清空前的旧 `latest.metrics`）：

```python
if latest and isinstance(latest.metrics, dict) and latest.metrics:
    metrics, metrics_source = latest.metrics, "analysis"
elif not is_empty:
    metrics, metrics_source = compute_metrics(chapter.content), "live"
```

正确（`is_empty` 优先置空，避免空章混入旧稿字数与对白指标）：

```python
if is_empty:
    metrics, metrics_source = None, None
elif latest and isinstance(latest.metrics, dict) and latest.metrics:
    metrics, metrics_source = latest.metrics, "analysis"
else:
    metrics, metrics_source = compute_metrics(chapter.content), "live"
```

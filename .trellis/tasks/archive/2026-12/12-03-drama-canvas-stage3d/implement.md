# Implementation Plan: 轻量 WebGL 3D 导演台节点（`stage3d`）

## Phase 1: 数据库迁移、媒体暂存上传与后端核心契约

- [ ] **1.1 Alembic 迁移 `0094` 与快照恢复守卫**
  - 新增 `backend/alembic/versions/0094_drama_canvas_stage3d.py`：
    - 扩展 `drama_canvas_nodes` 的 `ck_drama_canvas_nodes_type`（含 `'stage3d'`）与 `drama_canvas_results` 的 `ck_drama_canvas_results_source`（含 `'rendered'`）；
    - SQLite 重建 `drama_canvas_results` 在 `upgrade()` 与 `downgrade()` 均显式传入 `table_kwargs={"sqlite_autoincrement": True}`（参照 `0089_drama_canvas_libtv_parity.py:75-78`），配合 `_sqlite_fk_guard()` 保护双向外键与 `sqlite_sequence` 高水位；
    - PostgreSQL `downgrade()` 锁定 `drama_canvas_nodes, drama_canvas_results IN ACCESS EXCLUSIVE MODE`，存在 `stage3d` 或 `rendered` 记录时抛 `RuntimeError` 拒绝有损降级。
  - 更新 `backend/app/plugins/drama/canvas_models.py`：`CANVAS_NODE_TYPES` 加入 `"stage3d"`、`CANVAS_RESULT_SOURCES` 加入 `"rendered"` 及对应 `CheckConstraint`。
  - 更新 `backend/app/services/backups/sqlite_restore.py`：新增双向一致性校验（`int(revision) >= 94` 与 `ck_drama_canvas_nodes_type` 含 `'stage3d'`、`ck_drama_canvas_results_source` 含 `'rendered'` 且 `drama_canvas_results` 含 `AUTOINCREMENT` 一一对应）。
- [ ] **1.2 两阶段暂存上传基础能力与 `stage3d` 严格 Schema**
  - 更新 `backend/app/media/service.py`：新增 `store_staged(...)`（调用 `_publish(..., staged=True)` 返回 `(MediaObject, expected_rows)`），供 `stage3d-render` 实现锁外 IO + 业务写锁内 `promote_staged` 原子晋升 + 崩溃级零孤儿清理。
  - 新增 `backend/app/plugins/drama/services/canvas_stage3d.py`：定义 `Stage3DActor`（含 16 关节三自由度肩部 `l/r_shoulder_yaw`）、`Stage3DProp`、`Stage3DCamera`、`Stage3DSettings`、`Stage3DSpatialSummary`、`Stage3DRenderMetaIn`、默认布景工厂、`strip_stage3d_series_bindings`、`compute_stage3d_camera_fingerprint`、`build_stage3d_spatial_prompt`、`resolve_upstream_spatial_prompt`。
  - 更新 `backend/app/plugins/drama/canvas_schemas.py`：`NodeType`、`ResultSource`、`CanvasNodeSettings`（`stage3d` 节点配置 + `image` 节点可选 `inject_spatial_prompt: bool | None`）、`validate_node_settings`、`CanvasSourceCharacterOut`、`CanvasSourcesOut`、`CanvasStage3DRenderOut`。
- [ ] **1.3 连线、输入汇集、机位独立过期追踪、复制与渲染落盘接口**
  - 更新 `frontend/src/plugins/drama/canvas/connectionCases.json` 与 `backend/app/plugins/drama/services/canvas.py`：`stage3d` 连线规则（`output_kind == "image"`、禁止入边、允许连出至 `image`/`video`）及 `apply_ops` 同剧 `character_id` 校验。
  - 更新 `backend/app/plugins/drama/services/canvas_refs.py`：`list_series_sources` 新增返回 `characters` 列表。
  - 更新 `backend/app/plugins/drama/services/canvas_media.py`（含 line 598 `duplicate_node` 支持 `stage3d` 节点与媒体副本复制）、`backend/app/plugins/drama/api/canvas.py`、`backend/app/plugins/drama/manifest.py`：
    - 新增 `POST /canvases/{cid}/nodes/{nid}/stage3d-render`（`file: UploadFile` + `meta: str = Form(..., max_length=32768)` + 安全的 422 JSON/Schema 错误转换）及 `manifest.py` `upload_limits` 声明（10MB）；
    - `save_stage3d_render` 实施“短读预检 → 锁外 `store_staged` → `episodes.py:29` 写锁内全量重验（权限/插件/归属/权威机位/场景指纹 409 防错配/动态配额）+ `promote_staged` + 原子写结果/派生 `image` 节点 + `finally: discard_staged`”。
  - 更新 `backend/app/plugins/drama/services/canvas_run.py` 与 `backend/app/plugins/drama/services/canvas_fingerprint.py`：
    - 显式归一化 `stage3d` 上游图像输出与派生 `image` 节点空间提示词（共用 `resolve_upstream_spatial_prompt`），纳入 `FingerprintUpstream.spatial_prompt`；
    - 拒绝 `stage3d` 与派生 `source="rendered"` 机位参考 `image` 节点的显式 `/run`（400 明确引导）；
    - 实现派生 `image` 节点按自身 `(camera_id, channel)` 独立过期判定，不盲目继承父 `stage3d` 当前结果（其他机位）的 stale。
- [ ] **1.4 工作流模板、智能体分层解耦与单书备份 `v25`**
  - 更新 `backend/app/plugins/drama/services/canvas_workflows.py`：保存模板前强制剥离 `stage3d` 内 `character_id`。
  - 更新 `backend/app/plugins/drama/agent_tools.py`：
    - `drama_canvas_get` 返回 `stage3d` 紧凑摘要（遵守 `<= 7200` 字符预算）；
    - `AgentNodeSettings` 仅新增轻量字符串枚举 `stage3d_preset`（严禁塞入 `version: Literal[1]` 或 `character_id`，保持 Gemini SDK Schema 与 `references._MODELS` 兼容）；
    - `_resolve_workflow_as_build` 解耦为内部构建模型 `_InternalWorkflowGraph`，个人已保存模板中的完整 `stage3d` 场景绕过 `AgentNodeSettings` 无损还原；
    - `_BUILTIN_WORKFLOWS`（现有 4 套 → 新增第 5 套 `stage3d_director_shot`）同步扩展 `CanvasApplyWorkflowArgs.preset_id` Literal；
    - `drama_canvas_run_nodes` 自动跳过 `stage3d` 与 `source="rendered"` 派生机位参考节点。
  - 更新 `backend/app/services/project_transfer/exporter.py`（`VERSION = 25`, `APP_SCHEMA = "0094"`）、`importer.py`（`version < 25` 原始版本前置拦截 `stage3d`/`rendered` + `_migrate_v24_to_v25`）与 `backend/app/plugins/drama/canvas_transfer.py`（`validate_canvas_backup` 严检与同剧校验；仅在 `remap_node_settings` 单次重映射 `character_id`，`remap_node_row` 不二次映射）。
  - 同步更新全库现存备份导出版本断言测试（检索全部 `(24, "0092")` / `== 24` / `== "0092"` 当前导出断言，包含 `test_mention_compat.py`、`test_project_cover.py` 等约 25 个文件；**保留**固定历史旧版导入样例不改）。

### Phase 1 Validation
```bash
cd backend && uv run ruff check .
cd backend && uv run pytest -n 4 --dist loadfile tests/test_drama_canvas_*.py tests/test_project_transfer.py tests/test_migrations.py tests/test_backup_sqlite_restore.py tests/test_c7_migration_connection_contract.py
```

---

## Phase 2: 前端主题配色、纯逻辑层与 Three.js 3D 引擎层

- [ ] **2.1 依赖与主题配色（全量主题化）**
  - 在 `frontend/` 安装 `three` 与 `@types/three`（devDependency），保持 `vite.config.ts` 不将 `three` 归入首屏全局 vendor group。
  - 更新 `frontend/src/theme/palette.ts`：新增亮/暗两套 `CanvasStage3DPalette`（舞台背景、地板/网格、选中高亮、8 档角色语义色、道具色、机位视锥线、TransformControls 轴与辅助色）及 `minimap.nodes.stage3d`。
- [ ] **2.2 纯逻辑层与画布协议适配（零 `three` 依赖）**
  - 新增 `frontend/src/plugins/drama/canvas/stage3d/types.ts`、`presets.ts`（8 套影视动作预设含三自由度肩部、镜像函数、7 套机位模板、9 类场景道具与 7 类手持道具定义、默认示例/空白场景工厂）、`schema.ts`（深拷贝、清洗、`stripStage3DCharacterBindings`、焦段↔FOV 换算、与后端同源的 `computeStage3DCameraFingerprint`）、`spatialSummary.ts`（统一相机观察空间投影与中文字段生成）。
  - 更新 `frontend/src/plugins/drama/canvas/types.ts`、`api.ts`（新增 `uploadStage3DRender`）、`model.ts`（`outputKind`/`canAcceptIncoming`/`validateConnection`/`cloneNodeSettings`/`cloneCanvasOp`）、`history.ts`、`layout.ts`（更新 `extractWorkflowGraph` 白名单支持 `stage3d` 剥离 `character_id` 与 `image.inject_spatial_prompt`；更新 `computeTopologicalLevels` 跳过 `stage3d` 与 `source === 'rendered'` 派生机位参考节点）、`controller.ts`、`workflowPresets.ts`（现有 5 套 → 新增第 6 套 `preset-stage3d-director`「3D 空间导演构图流」）。
- [ ] **2.3 懒加载 Three.js 3D 引擎与线性深度离屏渲染器**
  - 新增 `frontend/src/plugins/drama/canvas/stage3d/sceneBuilder.ts`：程序化 16 关节人偶（`Euler('YXZ')` 含三自由度肩部、面部朝向标识、左右手道具挂点）、9 类场景道具、3D 命名机位视锥体标记、主题色热更新与完整 dispose 工具。
  - 新增 `frontend/src/plugins/drama/canvas/stage3d/offscreenRender.ts`：无 UI 干扰的离屏 `Clay` 与线性 `Depth`（相机观察空间沿光轴动态 `[near, far]`、空场景/背向/穿模安全回退、自定义线性灰度着色器 + 临时关闭 toneMapping + `finally` 还原）PNG 渲染与可取消 `Blob` 导出。
  - 新增 `frontend/src/plugins/drama/canvas/stage3d/Stage3DViewport.tsx`：兼容 React 18 StrictMode 的 WebGL 视口组件（`OrbitControls` + 主题化 `TransformControls` 平移/旋转/缩放 Gizmo + 网格吸附 + 射线选中 + 自由视角/机位视角切换 + `16:9`/`9:16`/`1:1` 电影裁切框与三分线 + `webglcontextlost`/`restored` 恢复与幂等清理）。

---

## Phase 3: 3D 导演台 UI 与画布全入口集成

- [ ] **3.1 3D 导演台编辑器弹窗（条件挂载懒加载入口）**
  - 新增 `frontend/src/plugins/drama/canvas/stage3d/CanvasStage3DModal.tsx` 与 `CanvasStage3DModal.css`：
    - 打开时捕获 `baseScene/baseRevision`，保存前校验远端目标节点是否变更（冲突时明确提供覆盖 / 放弃载入最新 / 另存新节点选项，杜绝静默覆盖）；
    - 渲染前自动先落盘未保存布景，以已保存快照计算 `rendered_scene_fingerprint` 再渲染上传；上传前后严格以 `reconcileServerCanvas(res.canvas, baseBeforeRequest)` 双参合并，批量多机位派生逐项更新基线；
    - 完整 UI：顶栏工具与保存、左侧角色/道具/机位列表、中央视口与角色浮标、右侧属性/8 动作预设与镜像/16 关节滑块（含肩部三自由度）/焦段画幅/双通道单机位与批量派生出图及进度条；
    - Viewer 只读模式完整门控。
- [ ] **3.2 画布节点卡片与全入口集成**
  - 新增 `frontend/src/plugins/drama/canvas/CanvasStage3DNode.tsx` 并注册至 `CanvasNodes.tsx` / `CanvasGraph.tsx`。
  - 更新 `CanvasPage.tsx`（严格条件挂载 `{stage3dModalNodeId && <Suspense ...><CanvasStage3DModal ... /></Suspense>}`、`shortcutsBlocked` 屏蔽）、`CanvasToolbarOverlays.tsx`、`CanvasContextMenu.tsx`、`CanvasMiniMap.tsx`、`NodeDetails.tsx`（`stage3d` 与派生 `image` 节点的空间注入开关、历史切换、一键回跳父 3D 导演台重渲对应机位）、`canvas.css`。

---

## Phase 4: 自动化测试、依赖图审计、真实浏览器验收与文档同步

- [ ] **4.1 后端专项测试（新增 `backend/tests/test_drama_canvas_stage3d.py`）**
  - 迁移 `0094` 与恢复：SQLite 升级/降级保留 `drama_canvas_results` `AUTOINCREMENT` 历史高水位（如已删高水位 99 后新插入为 100）、双向外键与批注引用完整、中途失败整体回滚、非空拒绝降级；`sqlite_restore.py` 覆盖合法 0094、缺命名 CHECK、注释伪装关键字、0094 结构误标 0093 等拒绝用例；
  - Schema 与安全：16 关节边界、bool/NaN/Inf、超限角色/道具/机位、跨剧 `character_id` 400、multipart `meta` 非法 JSON / 超长 / 额外字段安全 422、viewer 403；
  - 并发与暂存：`save_stage3d_render` 并发争抢最后 1 个结果/节点配额槽位、上传期间删机位/撤权/修改场景触发 409 `stage3d_scene_changed`、阶段 C 失败零残留 `ready` 孤儿媒体（验证 `pending` 被 `discard_staged` 标记 `deleting`）；
  - 运行、空间提示词与机位独立过期：连线一致性（`connectionCases.json`）、`stage3d` 与派生机位 `image` 节点跳过批量运行及显式 `/run` 400（覆盖父无图与父当前 A / 派生 B 两类场景）、空间提示词注入三级优先级与断边/删父回退、切换开关触发下游 `is_stale`、仅改机位 A 不误标机位 B 过期；
  - 工作流、智能体与备份 `v25`：跨剧模板剥离 `character_id`、个人复杂 3D 模板经 `drama_canvas_apply_workflow` 预览+确认无损还原、`test_drama_canvas_m6_agent.py` Gemini 声明测试全绿、单书备份 `v25` 往返与新旧 `character_id` 数值交叠（`1->2, 2->3`）防二次映射、旧版 `v1–v24` 夹带 `stage3d`/`rendered` 拦截。
- [ ] **4.2 前端专项测试、静态依赖图与颜色审计**
  - 新增 `frontend/src/plugins/drama/canvas/stage3d/stage3d.test.ts`：覆盖 8 动作预设与三自由度肩部镜像、焦段↔FOV、观察空间 Depth `[near, far]` 边界（空场景/全在后方/穿模）、空间投影摘要、与后端一致的规范化指纹、深拷贝隔离、模板剥离 `character_id`、以及 Three.js 零硬编码色静态扫描（禁 `0x...`/`new THREE.Color('...')`/`setRGB(...)`）。
  - 更新 `model.test.ts`、`layout.test.ts`、`history.test.ts`、`controller.test.ts`（含双参 `reconcileServerCanvas` 在途编辑/批量派生/409 及弹窗基线防覆盖）、`api.test.ts`，确保 `noHardcodedColors.test.ts` 全绿（零豁免）。
  - 执行 `cd frontend && npm run build`，审计入口 chunk 与 `CanvasPage-*.js` 的完整静态 `import` 依赖图，证明不含 `three` 所在 chunk（`grep -l "WebGLRenderer"` 仅作为辅助定位）。
- [ ] **4.3 真实浏览器可执行验收清单**
  - 打开普通短剧画布（Network 面板确认零 3D chunk 请求）→ 新建 `stage3d` 节点并打开 3D 导演台（确认此时才按需拉取 3D chunk）；
  - 反复开关弹窗（覆盖 StrictMode 双挂载/卸载）、拖拽与取消拖拽 Gizmo、网格吸附开关、切换亮暗主题验证视口与 Gizmo 同步变色；
  - 摆放一高一矮两角色绑定剧内角色持剑对峙 + 场景道具，套用动作预设与单关节滑块（含肩部三轴），保存后刷新与撤销/重做验证；
  - 保存越肩与低仰拍双机位，分别离屏渲染 Clay 与 Depth PNG，验证真实图片尺寸（`1280×720` / `720×1280` / `1024×1024`）及非全黑/全白像素层次；验证导出中途关闭弹窗不报错、模拟 `WEBGL_lose_context` 展示友好降级提示；
  - 批量派生两个机位节点接入下游生图节点，验证「输入预览」参考图与空间提示词注入、切换开关生效及机位独立过期。
- [ ] **4.4 文档与规范同步**
  - 同步更新 `.trellis/spec/backend/drama.md`、根目录 `README.md` 与 `TODOS.md` 第 39 项交付记录及验证边界。

### Final Verification Gates
```bash
# 1. Backend lint & comprehensive SQLite regression (including all version assertions, migrations & restore)
cd backend && uv run ruff check .
cd backend && uv run pytest -n 4 --dist loadfile \
  tests/test_drama_*.py \
  tests/test_project_transfer.py \
  tests/test_*transfer*.py \
  tests/test_migrations.py \
  tests/test_backup_sqlite_restore.py \
  tests/test_c7_migration_connection_contract.py \
  tests/test_mention_compat.py \
  tests/test_project_cover.py \
  tests/test_reader.py \
  tests/test_agent_api.py \
  tests/test_setting_ai_visibility_formats.py \
  tests/test_pen_names.py \
  tests/test_kb_index_claims.py \
  tests/test_setting_fields_categories_roundtrip.py \
  tests/test_notes.py

# 2. Optional isolated PostgreSQL migration gate (when AINOVEL_POSTGRES_TEST_URL is configured)
# cd backend && AINOVEL_POSTGRES_TEST_URL=... uv run pytest -n 0 tests/test_drama_canvas_stage3d.py tests/test_drama_canvas_migration.py

# 3. Frontend lint, build, tests & static chunk dependency audit
cd frontend && npm run lint && npm run build && npm test
python3 -c '
import pathlib, re
assets = pathlib.Path("frontend/dist/assets")
js_files = {p.name: p.read_text(errors="ignore") for p in assets.glob("*.js")}
three_chunks = {n for n, t in js_files.items() if "WebGLRenderer" in t}
def deps(name, seen=None):
    seen = seen or set()
    if name in seen or name not in js_files: return seen
    seen.add(name)
    for m in re.findall(r"""(?:from|import)\s*["'\'']\./([^"'\'']+\.js)["'\'']""", js_files[name]):
        deps(m, seen)
    return seen
entries = [n for n in js_files if n.startswith(("index-", "CanvasPage-"))]
print("three_chunks:", three_chunks)
for e in entries:
    hit = deps(e) & three_chunks
    print(e, "transitive three hits:", hit)
    assert not hit, f"{e} statically imports three chunk: {hit}"
'
```

## Risky Files & Rollback Points

| 风险点 | 影响文件 | 防护与回滚策略 |
| --- | --- | --- |
| SQLite `batch_alter_table` 重建结果表丢失 `AUTOINCREMENT` | `0094_drama_canvas_stage3d.py` | 升/降级显式传 `table_kwargs={"sqlite_autoincrement": True}` + `_sqlite_fk_guard()` + 历史高水位复用测试 |
| 媒体存储提前 commit 造成并发超配额或崩溃孤儿文件 | `media/service.py`, `canvas_media.py` | 新增 `store_staged` 锁外传输 + 写锁内全量重验与 `promote_staged` 原子晋升 + `finally: discard_staged` |
| 并发改场景导致旧渲染图被标新指纹或弹窗草稿静默覆盖 | `CanvasStage3DModal.tsx`, `canvas_media.py` | 打开弹窗记 `baseScene/baseRevision`；先保存再渲染并携带 `rendered_scene_fingerprint`，锁内不匹配返 409 |
| 派生多机位 `image` 节点被整组运行误重绘或误继承父舞台其他机位 stale | `layout.ts`, `agent_tools.py`, `canvas_run.py`, `canvas_fingerprint.py` | 派生 `source="rendered"` 节点跳过批量运行、显式 `/run` 400 引导、按自身 `(camera_id, channel)` 独立判 stale |
| LLM `AgentNodeSettings` 触发 Gemini 非文本 `const` 或 `character_id` 保留键冲突 | `agent_tools.py` | LLM 仅暴露字符串 `stage3d_preset`，数据库个人模板走内部模型解耦还原 + 跑 Gemini 声明测试 |
| 备份升 `v25` 破坏既有断言或二次重映射 `character_id` | `exporter.py`, `importer.py`, `canvas_transfer.py` | 仅 `remap_node_settings` 映射一次（加新旧 ID 交叠用例），同步全部现存版本断言并跑完整回归 |
| `three` 静态泄漏入主包/画布或硬编码材质色 | `CanvasPage.tsx`, `stage3d/*`, `palette.ts` | 条件挂载 + 静态传递依赖图审计脚本 + Three.js 专属零硬编码色静态测试 |

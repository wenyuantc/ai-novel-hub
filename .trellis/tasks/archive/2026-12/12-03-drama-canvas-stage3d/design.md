# Technical Design: 轻量 WebGL 3D 导演台节点（`stage3d`）

## 1. Architecture Overview & Module Boundaries

`stage3d` 采用 **「画布节点轻量摘要 + 条件挂载的独立懒加载 Three.js 3D 模态工作台 + 两阶段暂存媒体上传与服务端权威校验」** 分层架构，避免在 React Flow 画布内挂载多个 WebGL 上下文导致 GPU 资源耗尽或首屏包体积膨胀。

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Frontend (React 18 StrictMode + React Flow)                             │
│                                                                         │
│  CanvasPage / CanvasNodes (zero `three` import, static dep tree clean)  │
│   ├─ CanvasStage3DNode.tsx   (thumbnail, camera/actor badges, open btn) │
│   └─ {stage3dNodeId && <Suspense>                                       │
│         <CanvasStage3DModal />  (React.lazy, separate async chunk)      │
│      </Suspense>}                                                       │
│         ▼                                                               │
│  stage3d/                                                               │
│   ├─ types.ts / schema.ts / presets.ts  (pure TS, zero `three` import)  │
│   ├─ spatialSummary.ts                  (shared camera projection)      │
│   ├─ sceneBuilder.ts                    (procedural rig + props + cams) │
│   ├─ offscreenRender.ts                 (WebGL Clay + linear Depth PNG) │
│   ├─ Stage3DViewport.tsx                (Orbit + TransformControls)     │
│   └─ CanvasStage3DModal.tsx             (3D studio UI + baseScene guard)│
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
        1. Ops (JSON scene)     │     2. Render Upload (PNG + Form meta)
        POST /canvases/{cid}/ops│     POST /canvases/{cid}/nodes/{nid}/stage3d-render
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Backend (FastAPI + SQLAlchemy + Alembic 0094)                           │
│                                                                         │
│  media/service.py        (+ store_staged -> pending, promote_staged)    │
│  canvas_models.py        (type += 'stage3d', result.source += 'rendered')│
│  canvas_stage3d.py       (strict Pydantic, fingerprints, spatial prompt)│
│  canvas_schemas.py       (validate_node_settings, image override flag)  │
│  services/canvas_media.py (save_stage3d_render: lock-free IO + lock CAS)│
│  services/canvas.py       (validate_connection: output_kind == 'image') │
│  services/canvas_run.py   (stage3d normalization + spatial prompt)      │
│  services/canvas_fingerprint.py (per-camera stale + spatial prompt FP)  │
│  services/canvas_refs.py  (sources.characters list)                     │
│  canvas_transfer.py + importer/exporter (v25 backup + single remap)     │
│  agent_tools.py           (LLM preset enum vs internal full-scene graph)│
└─────────────────────────────────────────────────────────────────────────┘
```

### 关键边界不变量
1. **严格懒加载与条件挂载边界**：`stage3d/types.ts`、`presets.ts`、`schema.ts`、`spatialSummary.ts` 不导入 `three`，可供 `model.ts`、`history.ts`、`layout.ts`、`CanvasNodes.tsx`、`NodeDetails.tsx` 与 Node 环境 Vitest 直接引用；**只有** `stage3d/sceneBuilder.ts`、`stage3d/offscreenRender.ts`、`stage3d/Stage3DViewport.tsx`、`stage3d/CanvasStage3DModal.tsx` 允许导入 `three`。`CanvasPage.tsx` 严格参照现有懒加载弹窗（`CanvasPage.tsx:2845`）仅在 `stage3dModalNodeId !== null` 时条件挂载 `<Suspense><CanvasStage3DModal ... /></Suspense>`，杜绝 `open={false}` 常驻预加载。
2. **颜色全主题化边界**：3D 视口背景、网格、灯光、地面、选中态、8 档角色语义色（`cobalt`/`vermilion`/`emerald`/`amber`/`violet`/`teal`/`rose`/`slate`）、道具色、视锥体线与 `TransformControls` 轴/辅助色全部声明在 `frontend/src/theme/palette.ts`（`ChartPalette.stage3d`）中；除 `noHardcodedColors.test.ts`（CSS 颜色）外，在 `stage3d.test.ts` 中增加针对 `stage3d/**/*.{ts,tsx}` 的静态颜色守卫，禁止 `0x[0-9a-fA-F]{6}`、字面色名 `new THREE.Color('...')` 与硬编码 `setRGB(...)`。
3. **修订号与渲染分离**：
   - 保存 3D 场景 JSON 走 `POST /canvases/{cid}/ops`（`update_node.settings`），递增 `canvas.revision`，纳入本地撤销/重做栈与 409 冲突重放。
   - 渲染并保存到本 `stage3d` 节点（`output_mode="current_node"`）仅写 `DramaCanvasResult` 与 `current_result_id`，**不递增** `canvas.revision`。
   - 渲染并派生独立 `image` 节点（`output_mode="new_node"`）在单一写锁事务内创建新 `image` 节点 + `reference` 边 + `DramaCanvasResult` 并递增 `canvas.revision`。

---

## 2. Data Model & Schema Contract

### 2.1 Database Migration `0094_drama_canvas_stage3d.py`

- `revision = "0094"`，`down_revision = "0093"`。
- **变更内容**（不新增表、不新增列，仅扩展两处命名 `CHECK` 约束）：
  1. `drama_canvas_nodes`: `ck_drama_canvas_nodes_type` 扩展为：
     `type IN ('text','image','video','audio','script','note','stage3d')`
  2. `drama_canvas_results`: `ck_drama_canvas_results_source` 扩展为：
     `source IN ('generated','uploaded','extracted','edited','rendered')`
- **SQLite `AUTOINCREMENT` 强制保留与双向外键安全（修正审核 #1）**：
  - `drama_canvas_results` 在 `canvas_models.py:158` 声明了 `sqlite_autoincrement=True`；`0090` 仅重建了节点表，因此 `0094` 重建结果表时**必须**参照 `0089_drama_canvas_libtv_parity.py:75-78`：
    - `drama_canvas_nodes`：`sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}`
    - `drama_canvas_results`：`sqlite_autoinc = {"recreate": "always", "table_kwargs": {"sqlite_autoincrement": True}} if dialect == "sqlite" else {}`（`upgrade()` 与 `downgrade()` 均须传入！）。
  - 复用 `_sqlite_fk_guard()` 在重建期间处理外键开关、恢复 `sqlite_sequence` 高水位并在结束时执行 `PRAGMA foreign_key_check`；保证重建后 `drama_canvas_results` 既保留 `AUTOINCREMENT` 又保持历史高水位不复用已删 ID。
- **PostgreSQL 锁与防有损降级守卫**：
  - `downgrade()` 在 PostgreSQL 上执行 `LOCK TABLE drama_canvas_nodes, drama_canvas_results IN ACCESS EXCLUSIVE MODE`。
  - 若存在 `drama_canvas_nodes.type = 'stage3d'` 或 `drama_canvas_results.source = 'rendered'`，立即 `raise RuntimeError(...)` 拒绝有损降级。
- **整库 SQLite 快照恢复守卫（修正审核 #11）**：
  - 在 `backend/app/services/backups/sqlite_restore.py` 中对 `sqlite_schema` 建表 DDL 提取命名约束 `ck_drama_canvas_nodes_type` 与 `ck_drama_canvas_results_source` 的枚举集合（同时验证 `drama_canvas_results` DDL 包含 `AUTOINCREMENT`）：
    - 双向一致性检查：`has_stage3d_type_check == (int(revision) >= 94)` 且 `has_rendered_source_check == (int(revision) >= 94)`；
    - 拒绝缺失命名约束、仅在注释/默认值中出现关键字、或 0094 结构被错误标记为 `0093` 的快照。

### 2.2 紧凑 3D 场景描述 Schema（`backend/app/plugins/drama/services/canvas_stage3d.py`）

存储于 `DramaCanvasNode.settings`（仅 `node.type == "stage3d"` 允许包含 `stage3d` 字段且仅允许键集 `{"stage3d"}`）：

```json
{
  "stage3d": {
    "version": 1,
    "active_camera_id": "cam-1",
    "inject_spatial_prompt": true,
    "grid_snap": true,
    "actors": [
      {
        "id": "actor-1",
        "name": "陆沉",
        "character_id": 12,
        "color": "cobalt",
        "position": [-1.2, 0.0, 0.0],
        "rotation_y": 90.0,
        "height_scale": 1.08,
        "pose_preset": "sword_slash",
        "joints": {
          "head_pitch": 0.0, "head_yaw": 5.0,
          "torso_pitch": 8.0, "torso_yaw": -10.0,
          "l_shoulder_pitch": -30.0, "l_shoulder_roll": 20.0, "l_shoulder_yaw": 10.0,
          "l_elbow_pitch": -45.0,
          "r_shoulder_pitch": -75.0, "r_shoulder_roll": -15.0, "r_shoulder_yaw": -25.0,
          "r_elbow_pitch": -35.0,
          "l_hip_pitch": -18.0, "l_hip_roll": 6.0, "l_knee_pitch": 22.0,
          "r_hip_pitch": 20.0, "r_hip_roll": -6.0, "r_knee_pitch": 18.0
        },
        "left_hand_prop": "none",
        "right_hand_prop": "sword"
      }
    ],
    "props": [
      {
        "id": "prop-1",
        "kind": "pillar",
        "name": "石柱",
        "position": [0.0, 0.0, -3.5],
        "rotation": [0.0, 0.0, 0.0],
        "scale": [0.8, 3.6, 0.8]
      }
    ],
    "cameras": [
      {
        "id": "cam-1",
        "name": "越肩机位",
        "position": [-2.8, 1.65, 1.8],
        "target": [0.9, 1.35, -0.2],
        "focal_mm": 50,
        "aspect_ratio": "16:9"
      }
    ]
  }
}
```

#### 严格校验规则（Pydantic `StrictModel`，拒绝 bool/NaN/Inf）
- `version`: `Literal[1] = 1`
- `inject_spatial_prompt`: `bool = True`
- `grid_snap`: `bool = True`
- `actors`: 最多 **12** 个；`id` 1–48 字符且组内唯一；`name` 清理控制字符后 1–40 字符；`character_id: PositiveId | None = None`；`color` ∈ 8 语义色枚举；`position` 3 元有限浮标 `x,z ∈ [-50, 50]`、`y ∈ [-5, 20]`；`rotation_y ∈ [-360, 360]`；`height_scale ∈ [0.6, 1.4]`；`pose_preset` ∈ 9 枚举（`custom` + 8 预设）；`left_hand_prop` / `right_hand_prop` ∈ `{"none","sword","spear","dagger","pistol","shield","fan","cup"}`。
- **`joints` 三自由度肩部对齐（修正审核 #19）**：全部 16 个关节角均为有限浮点，统一约定旋转顺序 `Euler('YXZ')`（先偏航 yaw、再俯仰 pitch、再侧摆 roll），限位如下：
  - `head_pitch ∈ [-45, 45]`、`head_yaw ∈ [-80, 80]`
  - `torso_pitch ∈ [-45, 70]`、`torso_yaw ∈ [-60, 60]`
  - `l_shoulder_pitch` / `r_shoulder_pitch ∈ [-180, 90]`、`l_shoulder_roll` / `r_shoulder_roll ∈ [-15, 165]`（左正右负对称或统一解剖学外展正向，左右镜像时交换左右侧并翻转 `yaw` 与 `roll` 符号）、`l_shoulder_yaw` / `r_shoulder_yaw ∈ [-90, 90]`
  - `l_elbow_pitch` / `r_elbow_pitch ∈ [-150, 10]`
  - `l_hip_pitch` / `r_hip_pitch ∈ [-120, 45]`、`l_hip_roll` / `r_hip_roll ∈ [-45, 60]`
  - `l_knee_pitch` / `r_knee_pitch ∈ [0, 150]`
- `props`: 最多 **48** 个；`id` 1–48 字符且组内唯一；`kind` ∈ `{"floor","wall","pillar","table","chair","doorway","window","stairs","box"}`；`name` 1–40 字符；`position` 3 元 `[-50, 50]`；`rotation` 3 元 `[-360, 360]`；`scale` 3 元 `[0.1, 30.0]`。
- `cameras`: **1–12** 个（至少 1 个默认机位）；`id` 1–48 字符且组内唯一；`name` 1–40 字符；`position` / `target` 3 元 `[-80, 80]` 且 `dist(position, target) >= 0.05`；`focal_mm ∈ [16, 200]`；`aspect_ratio ∈ {"16:9", "9:16", "1:1"}`。
- `active_camera_id`: 必须存在于 `cameras` 中（未填时补首个机位 ID，显式传不存在 ID 返回 422）。
- **`image` 节点设置扩展（修正审核 #7）**：在 `CanvasNodeSettings` 为 `image` 节点白名单新增可选字段 `inject_spatial_prompt: bool | None = None`，支持通过 `ops` 修改、本地撤销/重做、工作流模板保存与单书备份保留。
- **跨剧角色绑定校验**：在 `apply_ops` 处理 `stage3d` 节点增改时，校验所有非空 `character_id` 必须属于当前 `DramaSeries`（不在同剧返回 400）；若保存后原剧内角色被删，读取不报错并在前端平滑提示「已解绑角色」但保留名称。

### 2.3 `canvas-sources` 数据扩展

在 `backend/app/plugins/drama/services/canvas_refs.py` 与 `CanvasSourcesOut` 中新增 `characters: list[CanvasSourceCharacterOut]`（`{id, name, default_look_id, media_object_id}`），向后兼容现有 `looks`/`scenes`/`props`/`shots`/`episodes`/`chapters`。

---

## 3. API Contracts, Two-Phase Staged Upload & Concurrency

### 3.1 媒体层新增 `store_staged`（修正审核 #2、#9）

`backend/app/media/service.py` 现有 `_publish(..., staged=True)`、`promote_staged`（line 351）与 `discard_staged`（line 380）已为两阶段无锁暂存建好基建。新增公共函数：
```python
async def store_staged(
    db: AsyncSession, *, owner_id: int, scope: str, kind: str, mime: str,
    source: AsyncIterator[bytes], max_bytes: int, project_id: int | None = None,
    plugin_id: str | None = None, origin: str = "upload", object_id: str | None = None,
    duration_ms: int | None = None, write_guard: Callable[[AsyncSession], Awaitable[None]] | None = None,
) -> tuple[MediaObject, int]:
```
- 内部调用 `_prepare`（流式读取与魔数/尺寸校验）、生成缩略图后以 `_publish(..., staged=True)` 预留并无锁写入存储（对象保持 `status='pending'`），返回 `(root_row, expected_rows)`。
- **崩溃与异常一致性契约**：
  - 正常异常路径：外层 `finally` 调用 `discard_staged(sessionmaker, [root_id], ...)` 立即将未晋升的 `pending` 原件及缩略图置为 `deleting`；
  - 进程突发崩溃窗口：由于在最终业务事务提交前对象仍保持 `status='pending'`（从未提前提交为 `ready`），超出宽限期后由既有 `media/cleanup.py` 自动回收，实现**崩溃级零孤儿媒体**，同时慢速文件 IO 期间绝不占用业务写锁。

### 3.2 离屏渲染落盘接口（修正审核 #2、#3、#13）

`POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render`
- **权限**：`EditorUser` + `content.edit`；要求 `drama` 插件启用，前端经 `dramaWrite` 发送附带 `X-Editor-Actor-Id`。
- **Upload Limit**：在 `backend/app/plugins/drama/manifest.py` 登记 `("POST", "/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render", MAX_COVER_BYTES + MULTIPART_OVERHEAD, "3D 渲染参考图过大，上限为 10MB")`。
- **请求参数绑定（FastAPI `Form` 显式绑定 + 安全 422）**：
  - `file: UploadFile`（离屏 PNG/JPEG/WebP，经 `validate_image` 校验与 10MB 限额）
  - `meta: str = Form(..., max_length=32768)`（硬上限 32KB；服务端解析 `json.loads` + `Stage3DRenderMetaIn.model_validate`，捕获 `json.JSONDecodeError` / `ValidationError` 统一转为安全的 422 响应，绝不落入 500 兜底）
- **`Stage3DRenderMetaIn`（严格字段，拒绝 extra/bool/NaN/Inf）**：
  - `camera_id: str`
  - `channel: Literal["clay", "depth"]`
  - `output_mode: Literal["current_node", "new_node"] = "current_node"`
  - `rendered_scene_fingerprint: str`（**必填**，由前端基于“已保存后的权威 `stage3d` 场景”按与后端一致的规范化算法计算；或随 `expected_revision` 一起绑定渲染快照！）
  - `expected_revision: Revision | None = None`
  - `spatial_summary: Stage3DSpatialSummary`（结构化对象：镜头俯仰标签、可见角色列表含屏幕左右/景深层级/色名/角色名/动作/手持道具；后端严检字符长度、清理控制字符并由服务端统一组装引导语）
  - `target_x: FiniteFloat | None = None`、`target_y: FiniteFloat | None = None`（仅 `new_node` 时使用）
- **响应格式（201 `CanvasStage3DRenderOut`）**：
  - `{ canvas: CanvasDetailOut, node: CanvasNodeOut, result: CanvasResultOut }`
- **服务端完整两阶段锁序流程**：
  1. **阶段 A（短读前置预检 → `db.rollback()` 释放读快照）**：读取并预检 `drama` 启用态、用户写权限、画布与节点归属、`node.type == "stage3d"`、`node.ref_type is None`、`camera_id` 存在、`rendered_scene_fingerprint` 与当前服务端权威指纹一致（不一致立即返回 `409 code="stage3d_scene_changed"`，不上传文件），预检动态配额，解析并 `validate_image` 校验图片字节。
  2. **阶段 B（锁外暂存传输）**：调用 `media_service.store_staged(..., write_guard=pre_store_guard)` 将原图与缩略图写入存储（`status="pending"`），立即提取标量 `media_id = root.id` 与 `expected_rows`。
  3. **阶段 C（单一业务写锁事务内全量重验 + 原子晋升与落盘）**：
     - 复用 `episodes.py:29` 的既有授权写锁链（`get_canvas_node(..., write=True)` 锁 `Project` + 验证 `content.edit` 与 `drama` 插件启用态）；
     - 锁内重读 `canvas`、`node` 及动态配额 `get_drama_settings(db)`：
       - 重验节点存在、归属未变、`node.type == "stage3d"`、`node.ref_type is None`；
       - 重验 `expected_revision`（若提供）与当前 `canvas.revision` 一致；
       - 从当前 DB 中 `node.settings["stage3d"]` 查出权威 `camera`（**机位名、焦段、画幅一律取自服务端权威机位对象，不信任客户端自报**），重新计算 `authoritative_fp = compute_stage3d_camera_fingerprint(stage3d, camera_id, channel)`：若与 `meta.rendered_scene_fingerprint` 不一致，抛出 `409 code="stage3d_scene_changed"`（彻底杜绝将 S1 旧图错误标为 S2 有效！）；
       - 锁内重验节点空闲状态与动态配额（`current_node` 核验结果数 `< max_results_per_node`；`new_node` 核验画布节点数 `< max_nodes_per_canvas`）；
     - 调用 `media_service.promote_staged(db, [media_id], owner_id=owner_user_id, project_id=series.project_id, expected_rows=expected_rows)` 原子转 `ready`；
     - 写入业务记录：
       - `current_node`：新增 `DramaCanvasResult(node_id=node.id, kind="image", media_object_id=media_id, status="ready", source="rendered", params={...})` 并更新 `node.current_result_id`（不递增 `canvas.revision`）；
       - `new_node`：同事务新增 `DramaCanvasNode(type="image", x=..., y=..., width=280, text="", settings={"aspect_ratio": camera.aspect_ratio})`，新增 `DramaCanvasEdge(source_id=node.id, target_id=new_node.id, role="reference")`，新增 `DramaCanvasResult(node_id=new_node.id, kind="image", media_object_id=media_id, status="ready", source="rendered", params={..., "from_node_id": node.id, "inject_spatial_prompt": bool(stage3d.inject_spatial_prompt)})`，设置 `new_node.current_result_id`，递增 `canvas.revision += 1`；
     - `commit()` 返回完整 `CanvasStage3DRenderOut`。
  4. **`finally` 兜底**：若阶段 C 未提交成功，调用 `discard_staged` 立即将残留 `pending` 置为 `deleting`。

### 3.3 前端保存→渲染→上传顺序与 `reconcileServerCanvas` 双参契约（修正审核 #3、#4、#5）

1. **编辑器基线冲突保护**：
   - 打开 `CanvasStage3DModal` 时捕获打开时刻的 `baseScene = cloneStage3DSettings(node.settings.stage3d)` 与 `baseRevision = serverCanvas.revision`。
   - 点击「保存布景」或触发渲染前自动保存时：比对画布当前 `localCanvas` / `serverCanvas` 中目标 `stage3d` 节点的场景指纹与 `baseScene` 指纹：
     - 若远端未改动目标节点：经 `controller.enqueueOps([update_node])` + `controller.flushNow()` 落盘并刷新 `baseScene`/`baseRevision`；
     - 若远端在弹窗打开期间改动了同一 `stage3d` 节点：停止直接覆盖，弹出清晰冲突选项（「以我的布景覆盖」「放弃本地草稿并载入最新布景」「将我的布景另存为新 3D 节点」）。
2. **先保存再渲染**：点击「渲染出图」时，若弹窗草稿有未保存修改，必须先等待保存落盘成功取得最新权威 `stage3d` 场景和 `revision`，基于该已保存快照计算 `rendered_scene_fingerprint`（与后端规范化 JSON + SHA256 前 24 位同源算法）并离屏渲染后上传。
3. **双参 `reconcileServerCanvas`**：每次调用 `stage3d-render` 前捕获 `const baseBeforeRequest = controller.getSnapshot().serverCanvas`（与 `CanvasPage.tsx:1925` 完全一致），请求成功后调用 `controller.reconcileServerCanvas(res.canvas, baseBeforeRequest)`；批量多机位派生时，逐个机位顺序执行并在每个机位请求前重新捕获最新的 `baseBeforeRequest`、成功后立即合并，若中途遇到 `409` 或网络错误停止后续并保留已完成机位节点与清晰错误提示。

---

## 4. DAG Connection, Derived Node Semantics, Prompt Injection & Per-Camera Stale

### 4.1 连线规则（前后端共享 `connectionCases.json`）
- `output_kind(node)`: `node.type == "stage3d"` → `"image"`
- `canAcceptIncoming(node)`: `node.type == "stage3d"` → `False`（禁止任何节点连入 `stage3d`）
- 允许连出：`stage3d -> image`（`default` / `reference`）、`stage3d -> video`（`default` / `reference` / `first_frame` / `last_frame`）。
- 禁止连出：`stage3d -> text` / `script` / `audio` / `note` / `stage3d`。

### 4.2 派生机位参考节点的运行语义（修正审核 #6）
- 识别规则：`is_stage3d_rendered_snapshot(node, current_result)` 为真当且仅当 `node.type == "image"`、`node.ref_type is None` 且 `current_result is not None and current_result.source == "rendered"`。
- **拓扑/整组/智能体批量运行**：前端 `layout.ts:computeTopologicalLevels` 与后端 `agent_tools.py:_preview_run_nodes` / `_op_run_nodes` 均跳过：
  1. `node.type == "stage3d"`
  2. `is_stage3d_rendered_snapshot(node, current_result)`（派生机位参考图直接作为已就绪参考输入提供给其右侧下游 `image` / `video` 节点，绝不被误重新生成而错读父舞台其他机位结果或覆写自身构图！）。
- **显式单节点 `/run`**：
  - `stage3d` 节点返回 `400`（“3D 导演台节点请打开 3D 编辑器离屏渲染参考图，不支持直接 AI 生成”）；
  - 派生机位参考 `image` 节点返回 `400`（“该节点为 3D 机位构图参考快照，请在其右侧连接新的图片或视频节点生成成图，或使用图像编辑工坊/重打光/重新渲染该机位”）；
  - 派生机位参考 `image` 节点仍完全支持图像编辑工坊（如 Relight / Inpaint / Upscale）、存回素材库、历史回切与局部审片批注，也支持从节点详情点击「在 3D 导演台重渲此机位」直接回到父 `stage3d` 对应机位重新出图更新。

### 4.3 空间语义提示词解析、归一化与指纹契约（修正审核 #7）
- 抽取后端唯一共享解析函数 `canvas_stage3d.resolve_upstream_spatial_prompt(node, current_result, parent_stage3d_node)`，同时被 `canvas_run.py` 与 `canvas_fingerprint.py` 调用（`canvas_handler.py:609` 已复用 `prepare_node_inputs` 自动生效）：
  - **显式归一化 `stage3d` 输出**：
    - `canvas_run.py:load_upstream_snapshots` 中扩展 `elif up.type in ("image", "stage3d"):`；
    - `canvas_fingerprint.py:_effective_output` 中扩展 `if node.type in ("image", "stage3d", "audio", "video"):`（其中 `stage3d` 对外 `out_kind = "image"`）。
  - **注入开关唯一优先级**：
    1. 上游是 `stage3d` 节点：`enabled = bool(stage3d_settings.get("inject_spatial_prompt", True))`；
    2. 上游是 `image` 节点且 `current_result.source == "rendered"`：
       - 若 `node.settings.get("inject_spatial_prompt") is not None` → 使用本 `image` 节点显式开关值；
       - 否则若存在入边来源 `stage3d` 节点（匹配 `current_result.params.get("from_node_id")` 且该父节点仍在画布）→ 继承父 `stage3d` 节点的 `inject_spatial_prompt`；
       - 否则（断边或父 `stage3d` 已删除）→ 回退渲染快照 `bool(current_result.params.get("inject_spatial_prompt", True))`。
  - **规范化引导词与指纹耦合**：
    - `enabled == True` 且 `params.get("spatial_summary")` 合法时，调用 `build_stage3d_spatial_prompt(params)` 生成稳定规范化的中文空间构图引导段；`enabled == False` 时返回 `""`。
    - `UpstreamNodeSnapshot` 与 `FingerprintUpstream` 均新增字段 `spatial_prompt: str = ""`；`assemble_inputs` 将非空 `spatial_prompt` 拼入下游 `image` / `video` 提示词并展示在「输入预览」，`compute_input_fingerprint` 将每个上游的 `spatial_prompt` 纳入哈希——确保**即使渲染媒体 UUID 未变，切换空间注入开关也会立刻触发下游 `is_stale=True`**。

### 4.4 机位级独立过期追踪（修正审核 #10）
- **`stage3d` 自身过期**：对 `stage3d` 节点及其 `current_result`（`source == "rendered"`），计算 `compute_stage3d_camera_fingerprint(node.settings["stage3d"], params["camera_id"], params["channel"])`（只包含公共舞台 `actors` + `props` + 目标 `camera_id` 对应机位参数 + `channel`，**不包含** `grid_snap`、`active_camera_id`、`inject_spatial_prompt` 或其他机位），与 `params["scene_fingerprint"]` 不一致或机位已删时标 `is_stale=True`。
- **派生 `image` 节点机位独立过期**：对 `image` 节点且 `current_result.source == "rendered"`：
  - 若存在连自 `from_node_id`（`stage3d`）的入边，**仅按本派生结果自身的 `(params["camera_id"], params["channel"])` 对照父 `stage3d` 最新设置重算指纹**；指纹变化则标 `is_stale=True`（“上游 3D 舞台该机位布景已变更，建议重新渲染”）；
  - **关键规则**：若该机位指纹未变（例如父舞台仅修改了另一个机位 A 的角度导致父舞台当前图 A 过期，而机位 B 与公共布景均未变），**绝不**通过整节点 `any_upstream_stale` 误标派生机位 B 节点及其下游过期！
- **下游 AI 节点过期**：下游 `image` / `video` 节点按自身 `input_fingerprint`（含上游 `media_object_id` 与最终生效 `spatial_prompt`）以及直接上游的 `stale_map` 正常传递过期状态。

---

## 5. Single-Book Transfer `v25`, Workflows & Agent Tools

### 5.1 单书备份 `v25`（修正审核 #12）
- `exporter.py`: `VERSION = 25`, `APP_SCHEMA = "0094"`。
- `importer.py`:
  - 在 `migrate()` 的原始版本前置检查段（line 728）增加 `if version < 25:` 拦截任何夹带 `drama_canvas_nodes[].type == "stage3d"` 或 `drama_canvas_results[].source == "rendered"` 的旧版备份，再执行 `24: _migrate_v24_to_v25`；兼容合法 `v1–v24`。
- `canvas_transfer.py`:
  - `validate_canvas_backup`: 校验 `stage3d` 无 `ref_type`/`ref_id`、禁入 `timeline`、经 `validate_node_settings("stage3d", cleaned)` 严检，校验每个非空 `actor.character_id` 若存在于导出 `drama_characters` 表则必须同属 `canvas_series[cid]`（跨剧立即 400 拒绝）。
  - **单次唯一重映射契约**：`character_id` 重映射**仅在 `remap_node_settings` 执行一次**（深拷贝 `stage3d`，通过 `ctx.maps.get("drama_characters", {}).get(old_id)` 替换，未找到则置 `None` 保留 `name`）；`remap_node_row` 绝不再次重映射 `stage3d` 内的 `character_id`，杜绝新旧 ID 数值交叠（如 `1->2, 2->3`）时的二次映射错绑。
  - `drama_canvas_results` 导出继续仅保留 `kind IN ('text','script') AND status='ready'`，排除媒体结果与文件。

### 5.2 跨剧工作流模板与智能体分层模型（修正审核 #8、#20）
- **前端模板提取**：更新 `frontend/src/plugins/drama/canvas/layout.ts:630` 的 `extractWorkflowGraph` 白名单：
  - `normalizedType === 'stage3d'` 时深拷贝 `settings.stage3d` 并调用 `stripStage3DCharacterBindings` 将全部 `actors[].character_id` 置 `null`；
  - `normalizedType === 'image'` 时保留 `settings.inject_spatial_prompt`（若定义）。
- **后端模板保存**：`canvas_workflows.py:create_workflow` 对 `stage3d` 节点强制调用 `strip_stage3d_series_bindings`，确保任何来源提交的跨剧模板都不残留单剧 `character_id`。
- **智能体 LLM 参数模型 vs 内部模板执行分层**：
  - LLM 侧 `AgentNodeSettings`（`agent_tools.py:729`）**严禁**嵌入完整 `Stage3DSettings`（避免 `version: Literal[1]` 触发 `gemini.py:72` 拒审非文本 `const`，避免 `character_id` 触发 `references.py:37` 误判为小说 `Character`）。仅新增纯字符串枚举字段：
    `stage3d_preset: Literal["empty", "duel_confrontation", "dialogue_two_shot", "over_shoulder"] | None = None`。
  - 在 `drama_canvas_build_graph` 中，当 `node.type == "stage3d"` 时按 `settings.stage3d_preset`（默认 `"duel_confrontation"`）经工厂函数展开为合法 `{"stage3d": ...}` 写入 ops；
  - 在 `drama_canvas_apply_workflow` 中，引入内部执行结构 `_InternalWorkflowGraph`（不经过 LLM `AgentNodeSettings`），对个人已保存 `DramaCanvasWorkflow.graph` 中的 `stage3d` 节点直接经 `validate_node_settings("stage3d", raw)` 校验并无损保留完整角色姿态、道具与机位后转换为 `add_node` ops，同时保持 Gemini 工具声明测试 `test_drama_canvas_m6_agent.py:296` 100% 通过！
- **两端内置预设清单明确对齐**：
  - 前端 `frontend/src/plugins/drama/canvas/workflowPresets.ts`（现有 5 套）新增第 6 套 `id: "preset-stage3d-director"`（「3D 空间导演构图流」：`stage3d` + `text` 提示词 → `image` 首帧 → `video` 镜头）；
  - 后端 `backend/app/plugins/drama/agent_tools.py:88` `_BUILTIN_WORKFLOWS`（现有 4 套）新增第 5 套 `stage3d_director_shot`，同步扩展 line 1129 的 `CanvasApplyWorkflowArgs.preset_id` Literal。

---

## 6. Three.js 3D Engine, Linear Depth & Lifecycle Design

### 6.1 程序化关节人偶与场景道具（`stage3d/sceneBuilder.ts`）
- 右手系 `Y-up`，`1 unit = 1m`，标准身高 `1.72m`（脚底精准落于 `y = 0`）。
- 骨骼层级（`THREE.Group`，所有旋转关节使用 `Euler('YXZ')`，完整支持肩部三自由度）：
  - `pelvis` → `torso(pitch, yaw)` → `neck` → `head(pitch, yaw)`（带明确正面目镜/鼻梁朝向标识）
  - `torso` → `lShoulder(pitch, roll, yaw)` → `lElbow(pitch)` → `lHand(+left_hand_prop)`；`rShoulder(pitch, roll, yaw)` → `rElbow(pitch)` → `rHand(+right_hand_prop)`
  - `pelvis` → `lHip(pitch, roll)` → `lKnee(pitch)` → `lFoot`；`rHip(pitch, roll)` → `rKnee(pitch)` → `rFoot`
- 9 类场景道具（`floor`/`wall`/`pillar`/`table`/`chair`/`doorway`/`window`/`stairs`/`box`）与 7 类手持道具（`sword`/`spear`/`dagger`/`pistol`/`shield`/`fan`/`cup`）均为纯 Three.js 轻量组合几何体，全部材质色从 `palette.stage3d` 读取并支持主题热更新。
- 选中物体挂载 `TransformControls`（从 `three/examples/jsm/controls/TransformControls.js` 导入，辅助轴颜色通过遍历子材质显式绑定至 `palette.stage3d`），拖动开始时禁用 `OrbitControls`，拖动结束提交不可变状态快照并支持模态框内撤销/重做；`grid_snap` 开启时应用 `0.25m` 平移吸附与 `15°` 旋转吸附。

### 6.2 统一相机投影、Depth 线性深度算法与空间摘要（修正审核 #15）
- **等效焦段换算**（35mm 全画幅底片高 `24mm`）：
  $$\text{vFOV} = 2 \cdot \arctan\left(\frac{24}{2 \cdot f_{\text{mm}}}\right) \cdot \frac{180}{\pi}$$
- **离屏尺寸**：`16:9` → `1280×720`、`9:16` → `720×1280`、`1:1` → `1024×1024`。
- **相机观察空间（View Space）线性 Depth 算法**（统一用于 `offscreenRender.ts` 与单元测试）：
  1. 参与深度计算的有效实体：场景内全部角色素模与实心场景道具（含 `floor` 平台，排除辅助网格、Gizmo、相机视锥体与名称浮标）；
  2. 将每个有效实体的世界包围盒 8 个角点变换至目标相机观察空间（`viewPos = worldPos.applyMatrix4(camera.matrixWorldInverse)`），沿相机光轴正前方取正深度 `d = -viewPos.z`；
  3. 仅收集 `d > 0.05` 且位于相机前方/视锥相交的顶点深度区间 `[dMin, dMax]`；
  4. **边界安全回退**：若场景为空或全部物体位于相机后方（无有效 `d > 0.05` 顶点），回退至安全区间 `[near=0.5, far=30.0]`；若相机穿入物体内部，钳位 `near = Math.max(0.1, dMin * 0.85)`、`far = Math.max(near + 2.0, dMax * 1.15)`，严格保证有限的 `0 < near < far`；
  5. **线性灰度着色**：使用自定义 `ShaderMaterial`（在片元着色器中直接按 `vViewDepth = -mvPosition.z` 计算 `t = 1.0 - clamp((vViewDepth - uNear) / (uFar - uNear), 0.0, 1.0)` 并输出 `vec4(t, t, t, 1.0)`），背景清屏为纯黑（`0.0`），离屏期间临时设置 `renderer.toneMapping = THREE.NoToneMapping` 与线性输出，渲染后在 `finally` 中完整恢复原 `toneMapping`、`overrideMaterial` 与背景，避免非线性深度缓冲或 sRGB/ACES 色调映射扭曲深度梯度。
- **空间摘要共用相机矩阵**：`spatialSummary.ts` 使用同一套 `camera.matrixWorldInverse` 与投影矩阵将角色质心（胸口）投影到 NDC `[-1, 1]`，仅对视锥内可见角色按屏幕左/中/右与前景/中景/后景生成稳定摘要（纯数学函数可在 Node Vitest 100% 覆盖）。

### 6.3 React 18 StrictMode 生命周期与资源清理契约（修正审核 #18）
- `Stage3DViewport.tsx` 将所有可变 WebGL 资源（`WebGLRenderer`、`OrbitControls`、`TransformControls`、`ResizeObserver`、`rafId`、DOM 事件监听器、离屏导出 `AbortController`/代次令牌）集中在单一 `useEffect` 创建的控制器实例内，清理函数保证**幂等释放**（取消 RAF、解绑 `webglcontextlost`/`webglcontextrestored`/pointer 监听、`controls.dispose()`、递归 `geometry.dispose()` + `material.dispose()`、`renderer.dispose()` + 从容器移除 canvas）。
- StrictMode 双重 mount/unmount 不泄漏 WebGL Context；弹窗关闭时递增导出代次并中断 `canvas.toBlob` 后的上传回调，绝不在已卸载组件上更新状态或发起意外上传。
- 监听 `webglcontextlost`（调用 `event.preventDefault()` 并切换至友好恢复/降级提示）与 `webglcontextrestored`（自动重建场景状态）。

---

## 7. Security, Verification Boundaries & Rollback

- **权限与身份**：写接口（`ops`、`stage3d-render`）严格走 `EditorUser` + `content.edit` 写锁 + `X-Editor-Actor-Id`；viewer 仅可只读进入 3D 导演台观察与切换机位，所有编辑/保存/渲染控件禁用。
- **删除与忙碌保护**：节点删除经 `discard_result_media` 标记清理历史渲染媒体；`require_nodes_idle(..., include_edit_sources=True)` 覆盖 `stage3d` 与派生节点正在被精修/重打光引用时的 409 保护。
- **回滚策略**：迁移 `0094` 与业务功能按 Phase 分步提交；若需回退 `0094`，先清理 `stage3d` 节点与 `source='rendered'` 结果后执行 `alembic downgrade 0093`，防有损守卫保证绝不静默丢数据。

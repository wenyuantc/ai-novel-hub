# 技术设计：短剧画布顶部多类型模型动态切换

## 1. 架构概览与边界

沿用短剧分集工作台 `DramaEpisodeModelPreference` 的成熟安全模型，将画布级模型偏好作为「操作账号 × 画布」维度的独立表与独立 REST 资源，与画布结构修订号（`drama_canvases.revision`）完全解耦——切换个人模型偏好不会递增画布 `revision`、不会触发多人画布结构冲突，也不进入单书备份与个人工作流模板。

```
CanvasPage (Top Toolbar)
  ├── CanvasModelBar (4 类: text / image / video / audio)
  │     └── useCanvasModelSettings(cid) <-> GET/PATCH /plugins/drama/canvases/{cid}/models
  │                                               └── services/canvas_models.py <-> drama_canvas_model_preferences
  ├── executeNodeRun (单跑/整组/多选/过期/智能体) ──▶ resolveCanvasTaskModel ──▶ POST /nodes/{nid}/run
  ├── handleGenerateGrid (2x2/3x3 宫格)          ──▶ resolveCanvasTaskModel ──▶ POST /nodes/{nid}/generate-grid
  ├── Image Modals (Studio/DirectorRig/Lighting/Sheet) ──▶ CanvasImageModelPicker + resolveImageRequestModel
  │                                                          ──▶ POST /edit-image | /character-sheet
  ├── CanvasVideoEraseModal (external_api)       ──▶ node > canvas(video) > default
  └── NodeDetailsPanel                           ──▶ previewInputs(effectiveId) + 占位提示跟随画布模型
```

## 2. 数据库与迁移设计

### 2.1 ORM 模型 (`backend/app/plugins/drama/canvas_models.py`)

```python
class DramaCanvasModelPreference(Base):
    """操作账号在当前画布选择的四类默认模型，不进入画布 revision 与单书备份。"""

    __tablename__ = "drama_canvas_model_preferences"
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True)
    text_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    image_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    video_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    audio_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
```

同步在 `backend/app/plugins/drama/models.py` 末尾 re-export `DramaCanvasModelPreference`，确保 `Base.metadata` 与反射测试自动发现该表。

### 2.2 Alembic 迁移 (`backend/alembic/versions/0093_drama_canvas_model_preferences.py`)

- `revision = "0093"`，`down_revision = "0092"`。
- `upgrade()`：创建 `drama_canvas_model_preferences` 表、复合主键 `pk_drama_canvas_model_preferences`、6 个具名外键约束与 5 个二级索引（`user_id`、`text_config_id`、`image_config_id`、`video_config_id`、`audio_config_id`）。
- `downgrade()`：
  - PostgreSQL 先执行 `LOCK TABLE drama_canvas_model_preferences IN ACCESS EXCLUSIVE MODE`。
  - 查询任意非空 `text_config_id / image_config_id / video_config_id / audio_config_id`，若存在则抛出 `RuntimeError("仍有短剧画布模型偏好，请先清除选择或备份后再降级")`。
  - 全空时 `op.drop_table("drama_canvas_model_preferences")`。

### 2.3 备份与恢复兼容

- `backend/app/plugins/drama/manifest.py`：`not_exported` 增加：
  `"drama_canvas_model_preferences": "每个操作账号在画布选用的模型配置仅适用于当前实例"`。
- `backend/app/services/backups/sqlite_restore.py`：在 `_snapshot_revision` 开头新增 `int(revision) >= 93` 对 `drama_canvas_model_preferences` 表及 6 列完整性的校验。
- 单书导出格式保持 `VERSION = 24`、`APP_SCHEMA = "0092"` 不变（与 `0091` 非导出表迁移保持一致）。

## 3. 后端接口与服务契约

### 3.1 Schema (`backend/app/plugins/drama/canvas_schemas.py`)

```python
CanvasModelKind = Literal["text", "image", "video", "audio"]

class CanvasModels(StrictModel):
    text: ConfigId | None = None
    image: ConfigId | None = None
    video: ConfigId | None = None
    audio: ConfigId | None = None

class CanvasModelsPatch(CanvasModels):
    expected_instances: dict[CanvasModelKind, str] = Field(default_factory=dict)

    @field_validator("expected_instances")
    @classmethod
    def identities(cls, value: dict[CanvasModelKind, str]):
        if any(str(UUID(key)) != key for key in value.values()):
            raise ValueError("模型配置身份无效")
        return value

class CanvasModelsOut(CanvasModels):
    instances: dict[CanvasModelKind, str | None] = Field(default_factory=dict)
```

### 3.2 服务 (`backend/app/plugins/drama/services/canvas_models.py`)

- `read_models(db, actor, cid) -> CanvasModelsOut`：
  - 调用 `await canvas_svc.get_canvas(db, actor, cid, write=False)`（成员/查看者可读，陌生人 404）。
  - 读取 `DramaCanvasModelPreference(cid, actor)`，查询 `AIConfig(user_id=actor, id IN ids)`；仅保留 `model_type == kind` 的有效项，其余投影为 `None`，并填充 `instances`。
- `update_models(db, actor, cid, patch) -> CanvasModelsOut`：
  - 调用 `await canvas_svc.get_canvas(db, actor, cid, write=True)`（要求 `content.edit` 并持作品写锁串行化同用户多设备并发局部更新）。
  - 调用 `await lock_config_owner(db, actor, write=False)`（与配置删除/改类共用账号级锁）。
  - 校验 `changes = patch.model_dump(exclude_unset=True, exclude={"expected_instances"})`：
    - 非空值不在本人配置中 → 404 `"模型配置不存在"`；
    - `model_type != kind` → 400 `"请选择与用途匹配的模型类型"`；
    - `expected_instances.get(kind)` 不匹配 `instance_key` → 409 `code="drama_model_changed"`。
  - 清理历史已改类列；四列全空则删除行；提交并返回最新 `CanvasModelsOut`。
- `resolve_canvas_model_id(db, canvas_id, actor_id, model_type) -> int | None`：
  - `model_type` 不在 `("text", "image", "video", "audio")` 时返回 `None`。
  - 读取偏好行对应列 `cfg_id`；若非空则查询 `AIConfig` 校验 `user_id == actor_id and model_type == model_type`，匹配返回 `cfg_id`，否则返回 `None`。

### 3.3 路由 (`backend/app/plugins/drama/api/canvas.py`)

- `GET /canvases/{cid}/models` (`user: EditorUser`, `response.headers["Cache-Control"] = "private, no-store"`)
- `PATCH /canvases/{cid}/models` (`user: EditorUser`, `response.headers["Cache-Control"] = "private, no-store"`)

### 3.4 任务与预览回退规则矩阵

| 后端入口 | `ai_config_id` 传入形态 | 写入节点 `settings` | 实际执行/预览使用的 `ai_config_id` |
| --- | --- | --- | --- |
| `canvas_run.preview_node_inputs` | query 有值 | 不适用 | `query.ai_config_id` |
| `canvas_run.preview_node_inputs` | query 为空 | 不适用 | `node.settings.ai_config_id` → `resolve_canvas_model_id` → `None`（仅 `can_use_ai` 时） |
| `canvas_run.start_run` | 显式 `int` | 不修改节点 | `body.ai_config_id` |
| `canvas_run.start_run` | 显式 `null` | 不修改节点 | `None`（强制走系统/作者默认，避免前端显示默认时后端静默切到其他设备改过的画布偏好） |
| `canvas_run.start_run` | 字段省略 | 不修改节点 | `node.settings.ai_config_id` → `resolve_canvas_model_id` → `None` |
| `canvas_storyboard.generate_grid_node` | 显式 `int` | 新宫格节点写 `ai_config_id` | `body.ai_config_id` |
| `canvas_storyboard.generate_grid_node` | 省略或 `null` | **不写入**新宫格节点 | 若省略：`start_run` 省略传入 → 走画布图片偏好；若显式 `null`：走默认 |
| `canvas_image_edit` / `canvas_character_sheet` | 显式 `int` | 写入 `new_node_settings` & `apply_node_settings` | `body.ai_config_id` |
| `canvas_image_edit` / `canvas_character_sheet` | 显式 `null` | `new_node_settings` 不写；`apply_node_settings["ai_config_id"] = None`（清旧节点绑定） | `resolve_canvas_model_id(..., "image")` → `None`（且核验 `expected_config_instance_key`！） |
| `canvas_image_edit` / `canvas_character_sheet` | 字段省略 | 仅当源节点原绑定非空时沿用复制到 `new_node_settings` | `src.settings.ai_config_id` → `resolve_canvas_model_id(..., "image")` → `None` |

> **多设备防误扣费说明**：以上所有任务入口均在锁外 `preflight_project_model` 后核验 `body.expected_config_instance_key == model.binding.config_instance_key`，不匹配直接返回 409 `drama_model_changed`，确保用户界面看到的模型与真实计费模型严格一致。

## 4. 前端设计

### 4.1 新增文件

1. `frontend/src/plugins/drama/canvas/canvasModels.ts`（纯函数模块，易单元测试）：
   - `CANVAS_MODEL_TYPES = ['text', 'image', 'video', 'audio'] as const`
   - `CanvasModelType`、`CanvasModelIds`、`CanvasModelBinding`
   - `confirmCanvasModel(prefs, type, catalog)`：严格校验 `(id, model_type, instance_key)`
   - `resolveCanvasTaskModel(type, nodeAiConfigId, binding, catalog)`：统一计算优先级（`node > canvas > default`）与就绪守卫
   - `resolveCanvasPreviewConfigId(type, nodeAiConfigId, values)`：返回用于预览/弹窗继承的有效配置 ID
2. `frontend/src/plugins/drama/canvas/useCanvasModelSettings.ts`：
   - 镜像 `useEpisodeModelSettings.ts`，针对 4 类画布模型，调用 `canvasApi.getModels` / `canvasApi.setModel`（经 `dramaActorRequest` / `dramaWrite` 携带身份头）。
   - 跨设备目录失配自动 `loadCatalog(true)` + `reloadPrefs()` 一次；支持返回 `values / ready / saving / unavailable / error / reload / change / binding`。
3. `frontend/src/plugins/drama/canvas/CanvasModelBar.tsx`：
   - 紧凑工具栏模型条，展示 4 个槽位（`文本模型`、`图片模型`、`视频模型`、`音频 / 配音`）+ 刷新按钮 + `/settings/ai` 快捷入口 + 保存状态指示 + 错误重载提示。
   - 针对无配置、作者默认回退（`useAIModelSource`）、失配槽位（`重新读取` / `清除`）均提供紧凑且无遮挡的交互态，不破坏工具栏单行/双行高度。

### 4.2 现有文件改造

- `frontend/src/plugins/drama/canvas/api.ts`：新增 `getModels(canvasId, isCurrent)`、`setModel(canvasId, type, id, isCurrent, expectedInstance)`；`runNode` 显式保留 `ai_config_id: null` 与 `undefined` 的语义区分。
- `frontend/src/plugins/drama/canvas/lighting.ts`：
  - `resolveSelectedImageModel(selectedId, imageConfigs, canvasImageConfigId?)` 增加画布回退层。
  - `resolveImageRequestModel(req, nodeAiConfigId, aiConfigs, canvasImageConfigId?)` 在 `req.ai_config_id === null` 时依据画布图片模型解析 `expected_config_instance_key`（仍保留 `ai_config_id: null` 给后端，不固化到节点）。
- `frontend/src/plugins/drama/canvas/CanvasImageModelPicker.tsx`：新增可选 `canvasImageConfigId?: number | null`，留空时 placeholder 展示 `跟随画布模型：xxx（model）`。
- `CanvasImageStudioModal.tsx` / `CanvasDirectorRigModal.tsx` / `CanvasLightingModal.tsx` / `CanvasCharacterSheetModal.tsx`：透传 `canvasImageConfigId` 给 `CanvasImageModelPicker` 与 `resolveSelectedImageModel`。
- `CanvasVideoEraseModal.tsx`：新增可选 `canvasVideoConfigId?: number | null`，在自动选择 `openai_compat` 视频配置时排在节点绑定之后、系统默认之前。
- `NodeDetails.tsx`：新增可选 `canvasModelConfigId?: number | null`，传入 `previewInputs` 并在占位文案展示 `跟随画布模型：xxx`。
- `CanvasPage.tsx`：
  - 挂载 `useCanvasModelSettings(cid, capabilities.canEdit && capabilities.canUseAI, canUseAINow)`。
  - 在顶部工具栏渲染 `<CanvasModelBar />`（位于信息区与节点创建区之间的顶部区域，宽屏融合对齐、窄屏自然换行）。
  - 更新 `executeNodeRun`、`handleGenerateGrid`、`handleSubmitImageEdit`、`handleSubmitCharacterSheet`、弹窗 props、以及 `NodeDetailsPanel` props。
- `canvas.css`：新增 `.drama-canvas-model-bar` 等样式，全部使用 `var(--color-*)` / `var(--radius-*)`，无任何硬编码颜色。

## 5. 风险与回滚点

- **风险 1**：单书备份反射测试 `test_registry_covers_all_project_tables` 会在任何新增项目关联表未登记时失败。
  - **对策**：同步登记 `MANIFEST.not_exported["drama_canvas_model_preferences"]` 并跑 `test_project_transfer.py`。
- **风险 2**：现有 `test_drama_canvas_photo_studio.py` 验证了 `ai_config_id` 省略/显式 `id`/显式 `None` 三种语义。
  - **对策**：严格保持既有契约（无画布偏好时行为 100% 等价），并补充有画布偏好场景的新用例。
- **风险 3**：偏好未加载完成或失配期间点击「运行」或「宫格生图」可能误用默认模型。
  - **对策**：`resolveCanvasTaskModel` 严格守卫 `ready` 与 `configFor(type) !== undefined`，未确认时阻断发起并轻提示用户。
- **回滚策略**：数据库 `0093` 迁移独立且支持无损 `downgrade("0092")`；前后端改动集中在 `drama` 插件与 `sqlite_restore.py`，按提交可干净回滚。

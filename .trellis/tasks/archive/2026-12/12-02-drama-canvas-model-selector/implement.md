# 实施计划：短剧画布顶部多类型模型动态切换

## 1. 实施步骤清单

### 阶段 A：后端数据模型、迁移与偏好接口
- [x] **A1**：在 `backend/app/plugins/drama/canvas_models.py` 新增 `DramaCanvasModelPreference`，并在 `backend/app/plugins/drama/models.py` re-export。
- [x] **A2**：新建迁移 `backend/alembic/versions/0093_drama_canvas_model_preferences.py`（`down_revision = "0092"`，建表、外键、索引及无损降级保护）。
- [x] **A3**：更新 `backend/app/plugins/drama/manifest.py`（`not_exported` 登记 `drama_canvas_model_preferences`）与 `backend/app/services/backups/sqlite_restore.py`（校验 `revision >= 93` 快照结构）。
- [x] **A4**：在 `backend/app/plugins/drama/canvas_schemas.py` 新增 `CanvasModelKind`、`CanvasModels`、`CanvasModelsPatch`、`CanvasModelsOut`。
- [x] **A5**：新建 `backend/app/plugins/drama/services/canvas_models.py`（`read_models`、`update_models`、`resolve_canvas_model_id`），并在 `backend/app/plugins/drama/api/canvas.py` 注册 `GET/PATCH /canvases/{cid}/models`。

### 阶段 B：后端画布任务与输入预览联动
- [x] **B1**：更新 `backend/app/plugins/drama/services/canvas_run.py`：`preview_node_inputs` 与 `start_run` 按优先级接入 `resolve_canvas_model_id`（区分显式 `null` 与字段省略）。
- [x] **B2**：更新 `backend/app/plugins/drama/services/canvas_storyboard.py`：`generate_grid_node` 在未显式传入 `ai_config_id` 时不写死宫格节点 `settings.ai_config_id`，`auto_run` 透传语义给 `start_run`。
- [x] **B3**：更新 `backend/app/plugins/drama/services/canvas_image_edit.py` 与 `backend/app/plugins/drama/services/canvas_character_sheet.py`：未单独指定或显式清空单节点模型时动态回退画布图片模型（不固化到节点 `settings`）并严格核验 `expected_config_instance_key`。

### 阶段 C：前端 Hook、顶部模型条与全链路联动
- [x] **C1**：更新 `frontend/src/plugins/drama/canvas/api.ts`，新增 `getModels` / `setModel`。
- [x] **C2**：新建 `frontend/src/plugins/drama/canvas/canvasModels.ts`（纯函数与类型）与 `frontend/src/plugins/drama/canvas/useCanvasModelSettings.ts`。
- [x] **C3**：新建 `frontend/src/plugins/drama/canvas/CanvasModelBar.tsx` 并在 `frontend/src/plugins/drama/canvas/canvas.css` 补充完全基于 CSS 变量的响应式样式。
- [x] **C4**：更新 `lighting.ts`、`CanvasImageModelPicker.tsx`、`CanvasImageStudioModal.tsx`、`CanvasDirectorRigModal.tsx`、`CanvasLightingModal.tsx`、`CanvasCharacterSheetModal.tsx`、`CanvasVideoEraseModal.tsx`、`NodeDetails.tsx` 与 `CanvasPage.tsx`，完成所有任务创建与输入预览路径联动。

### 阶段 D：测试与质量验证
- [x] **D1**：新增后端测试 `backend/tests/test_drama_canvas_models.py`（覆盖 4 类偏好读写、多设备并发、协作者/查看者/陌生人权限、400/404/409、改类/删配置自动清理、单书备份排除、`0093` 迁移与 SQLite 快照恢复及无损降级、以及 `run`/`inputs`/`generate-grid`/`edit-image`/`character-sheet` 全链路画布偏好与优先级联动）。
- [x] **D2**：新增前端测试 `frontend/src/plugins/drama/canvas/canvasModels.test.ts` 与 `CanvasModelBar.test.ts`（覆盖 `confirmCanvasModel`、`resolveCanvasTaskModel`、`resolveSelectedImageModel`、`resolveImageRequestModel`、顶部 4 类选择器渲染/保存锁/失配警告），并更新 `lighting.test.ts` / `api.test.ts`。
- [x] **D3**：运行全量相关后端测试、前端测试、主题守卫、lint 与 build。
- [x] **D4**：同步更新 `.trellis/spec/backend/drama.md` 与根目录 `README.md`，整理提交计划请用户确认。

## 2. 验证命令

```bash
# 后端测试
cd backend && pytest tests/test_drama_canvas_models.py tests/test_drama_canvas_generation.py tests/test_drama_canvas_m1.py tests/test_drama_canvas_m2.py tests/test_drama_canvas_m3.py tests/test_drama_canvas_m4.py tests/test_drama_canvas_m5.py tests/test_drama_canvas_m6_agent.py tests/test_drama_canvas_photo_studio.py tests/test_drama_canvas_migration.py tests/test_drama_canvas_transfer.py tests/test_drama_canvas_subtitles_and_erase.py tests/test_drama_canvas_notes_and_comments.py tests/test_drama_episode_models.py tests/test_project_transfer.py

# 后端静态检查（如配置 ruff）
cd backend && ruff check app/plugins/drama app/services/backups/sqlite_restore.py alembic/versions/0093_drama_canvas_model_preferences.py tests/test_drama_canvas_models.py

# 前端测试、主题守卫、类型与构建
cd frontend && npm test -- src/plugins/drama/canvas/ src/theme/noHardcodedColors.test.ts
cd frontend && npm run lint && npm run build
```

## 3. 风险文件与检查门禁

- 关键敏感文件：`backend/app/services/backups/sqlite_restore.py`、`backend/app/plugins/drama/manifest.py`、`backend/app/plugins/drama/services/canvas_image_edit.py`、`backend/app/plugins/drama/services/canvas_character_sheet.py`、`frontend/src/plugins/drama/canvas/CanvasPage.tsx`。
- 必须确保 `react-flow__` 仍仅位于懒加载 `CanvasPage-*.js` chunk，`noHardcodedColors.test.ts` 零报错。

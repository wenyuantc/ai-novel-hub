# Codebase Analysis: `stage3d` 3D Director Stage Node (Verified)

## 1. Backend Architecture & Verified Touchpoints

- **Models (`backend/app/plugins/drama/canvas_models.py`)**:
  - `CANVAS_NODE_TYPES = ("text", "image", "video", "audio", "script", "note")` -> add `"stage3d"`.
  - `CANVAS_RESULT_SOURCES = ("generated", "uploaded", "extracted", "edited")` -> add `"rendered"`.
  - `DramaCanvasResult` explicitly sets `{"sqlite_autoincrement": True}` (line 158).
  - Latest Alembic migration: `0093_drama_canvas_model_preferences.py`. Next migration: `0094_drama_canvas_stage3d.py`.
  - **CRITICAL SQLite migration detail**: `0090_drama_canvas_notes_and_comments.py` only rebuilt `drama_canvas_nodes`. Rebuilding `drama_canvas_results` MUST follow `0089_drama_canvas_libtv_parity.py:75-78` and explicitly pass `table_kwargs={"sqlite_autoincrement": True}` on both `upgrade()` and `downgrade()`, otherwise SQLite drops `AUTOINCREMENT` and reuses historical IDs even if `sqlite_sequence` is restored.
- **SQLite Snapshot Restore (`backend/app/services/backups/sqlite_restore.py`)**:
  - Uses bidirectional version/structure checks (`(has_structure) != (int(revision) >= N)`). For `0094`, inspect exact `ck_drama_canvas_nodes_type` (`'stage3d'`) and `ck_drama_canvas_results_source` (`'rendered'`) CHECK definitions in `sqlite_schema` DDL rather than naive substring matching.
- **Media Storage & Concurrency (`backend/app/media/service.py`, `services/canvas_media.py`, `services/episodes.py`)**:
  - `media.service.store` calls `_publish(..., staged=False)`, which executes `await db.commit()` at lines 213 and 233 — releasing any outer transaction lock!
  - `media.service` ALREADY supports two-phase staged upload (`_publish(..., staged=True)` + `promote_staged` at line 351 + `discard_staged` at line 380). Adding `store_staged(...)` lets `save_stage3d_render` do image validation, thumbnail generation, and file IO lock-free (`status='pending'`), then acquire the single business write lock (`episodes.py:29` authz lock chain), re-verify permissions / project / node / camera / rendered scene baseline / dynamic quotas, atomically call `promote_staged` + create `DramaCanvasResult` (and optional derived `image` node + `reference` edge), and commit once! Unpromoted pending rows on crash are cleaned by `media/cleanup.py`.
  - `duplicate_node` lives in `backend/app/plugins/drama/services/canvas_media.py:598` (not `canvas.py`).
  - `manifest.py:49-54` enforces `upload_limits` before multipart parsing; register `POST /plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render` with `MAX_COVER_BYTES + MULTIPART_OVERHEAD`.
  - FastAPI multipart text metadata must use `Form(..., max_length=...)` (matching `app/api/v1/setting_images.py:57`), with explicit error conversion from `JSONDecodeError`/`ValidationError` to safe 422.
- **Connection, Input Assembly & Stale Fingerprint (`services/canvas.py`, `services/canvas_run.py`, `services/canvas_fingerprint.py`, `canvas_handler.py`)**:
  - `canvas_run.py:377` checks `elif up.type == "image":` and `canvas_fingerprint.py:108` checks `if node.type in ("image", "audio", "video"):` with `effective_text = ""`. Therefore `stage3d` does NOT "naturally" flow as an upstream image or carry spatial prompt text — both `load_upstream_snapshots` and `_effective_output` must explicitly normalize `stage3d` (`out_kind="image"`) and share a single spatial prompt resolver covering `stage3d` and `source="rendered"` derived `image` nodes!
  - `canvas_handler.py:609` reuses `prepare_node_inputs` / `assemble_inputs`, so fixing the shared input layer automatically covers real execution.
  - `canvas_fingerprint.py:175,237` propagates node-level `any_upstream_stale`; derived `image` nodes (`source="rendered"`) must evaluate staleness solely against their own `(camera_id, channel)` on the parent `stage3d` node and MUST NOT blindly inherit the parent `stage3d`'s `current_result` staleness (which may belong to a different camera).
- **Single-Book Transfer (`exporter.py`, `importer.py`, `canvas_transfer.py`, `registry.py`)**:
  - `manifest.py:37` registers `TRANSFER_RULES` (`drama_characters`) before `CANVAS_TRANSFER_RULES` (`drama_canvas_nodes`), and `registry.py:650` preserves declaration order — character ID mapping is already populated before canvas nodes import.
  - `importer.py:1774` runs `json_refs` (`remap_node_settings`) first and `importer.py:1890` runs `row_remap` (`remap_node_row`) second: `character_id` remapping MUST happen ONLY once in `remap_node_settings` to avoid double-remapping when old/new IDs overlap!
  - `importer.py:728` inspects raw backup before migration steps: add `if version < 25:` check rejecting `type == "stage3d"` or `source == "rendered"`.
  - Backup version assertions `(24, "0092")` exist across ~25 backend test files (including `test_mention_compat.py`, `test_project_cover.py`, etc.).
- **Agent Tools & Workflows (`agent_tools.py`, `canvas_workflows.py`, `gemini.py`, `references.py`)**:
  - `AgentNodeSettings` (`agent_tools.py:729`) is validated for Gemini SDK (`gemini.py:72` rejects non-string `const`, e.g. `Literal[1]`) and `references.py:37` maps any field named `character_id` to novel `Character`!
  - `_resolve_workflow_as_build` (`agent_tools.py:1148-1210`) currently funnels BOTH built-in and saved DB workflows through `AgentNodeSettings`. Must decouple: keep LLM-facing `AgentNodeSettings` minimal (only `stage3d_preset` string enum), while DB personal workflows validate full `stage3d` settings via internal model and instantiate directly into ops.
  - Backend `_BUILTIN_WORKFLOWS` (`agent_tools.py:88`) currently has **4** presets (`preset_id` Literal at line 1129); frontend `workflowPresets.ts` currently has **5** presets.

## 2. Frontend Architecture & Verified Touchpoints

- **Controller & Concurrency (`frontend/src/plugins/drama/canvas/controller.ts`, `CanvasPage.tsx`)**:
  - `reconcileServerCanvas(fresh: CanvasDetail, baseBeforeRequest: CanvasDetail)` (`controller.ts:418`) requires TWO arguments; capture `baseBeforeRequest` before each external request (matching `CanvasPage.tsx:1925`).
  - `controller.ts:174,260` commits queued ops against latest server revision — modal drafts MUST record `baseScene/baseRevision` at open time and detect remote changes to the same `stage3d` node before committing to avoid silent overwrite.
- **Workflow Extraction & Topology (`frontend/src/plugins/drama/canvas/layout.ts`)**:
  - Workflow extraction function is `extractWorkflowGraph` (`layout.ts:630`, NOT `buildWorkflowFromSelection`), which explicitly whitelists settings fields and must be updated for `stage3d` (stripping `character_id`) and `image.inject_spatial_prompt`.
  - `computeTopologicalLevels` (`layout.ts:769`) currently filters `n.ref_type == null && n.type !== 'note'`; must also skip `n.type === 'stage3d'` and derived `image` nodes whose `current_result?.source === 'rendered'`.
- **Lazy Loading, StrictMode & Color Guard (`vite.config.ts`, `main.tsx`, `noHardcodedColors.test.ts`, `CanvasPage.tsx`)**:
  - `CanvasPage.tsx:2845` conditionally mounts lazy modals (`{target && <Suspense>...</Suspense>}`); `CanvasStage3DModal` MUST follow conditional mounting so `three` is never fetched while closed.
  - `main.tsx:10` enables `<StrictMode>`, and `vite.config.ts:50` runs Vitest in `environment: 'node'` (`*.test.ts` only). Need explicit browser verification for StrictMode mount/unmount, Controls lifecycle, `webglcontextlost`, and real Clay/Depth PNG pixels.
  - `noHardcodedColors.test.ts:17` only regex-matches CSS colors (`#hex`, `rgb()`, `hsl()`); add a Three.js static guard in `stage3d.test.ts` banning `0x[0-9a-fA-F]{6}`, named color strings in `THREE.Color`, and hardcoded `setRGB()`.

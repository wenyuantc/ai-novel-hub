# Codebase Integration Research: Community Plugins (GitHub Source)

## 1. Existing Feature Plugin Framework

- **Backend Registry & Lifecycle**:
  - `backend/app/plugins/builtins.py`: `REGISTERED` tuple of built-in `PluginManifest` (`drama`).
  - `backend/app/plugins/manifest.py`: `PluginManifest` dataclass (note: `backend/tests/test_plugin_docs_consistency.py` enforces exact 1:1 field sync with `frontend/src/components/developerDocs/pluginContent.ts` `BACKEND_MANIFEST_FIELDS`!).
  - `backend/app/plugins/state.py`: `feature_plugin_states` persistence, `enabled_ids()`, `set_enabled()` with `authz.require(db, actor, "plugins.update", write=True)`, optimistic `revision`, and `AuditOperation`.
  - `backend/app/plugins/settings.py` & `backend/app/plugins/settings_schema.py`: `PluginSettingsSchema` (`integer`/`boolean`/`string`/`select`), sparse JSON overrides in `feature_plugin_settings` (`0091`), `get_admin_settings`, `update_admin_settings`, `get_public_settings`.
  - `backend/app/api/v1/admin_plugins.py` & `backend/app/api/v1/plugin_settings.py`: admin & runtime settings routes.
- **Auth Config & Frontend Discovery**:
  - `backend/app/api/v1/auth.py::auth_config` -> `AuthConfigOut` (`backend/app/schemas/auth.py`): currently returns `registration_enabled`, `mcp_enabled`, `enabled_plugins`.
  - `frontend/src/stores/auth.ts`: `useAuthStore` polls `authApi.config` every 30s and on tab visibility return via `PublicConfigController`.
  - `frontend/src/components/StudioNavigation.tsx`: calls `withPluginNav(groups, PLUGINS, enabledPlugins, projectId)` from `frontend/src/plugins/registry.tsx`.
  - `frontend/src/router.tsx`: mounts `pluginRoutes(PLUGINS, 'global')` under `AppLayout` and `pluginRoutes(PLUGINS, 'project')` under `ProjectLayout`, plus `admin/plugins` (`AdminPluginsPage`, `AdminPluginSettingsPage`).

## 2. Security, Storage, Backup & Transfer Constraints

- **RBAC (`backend/app/core/permissions.py`)**:
  - `plugins.read` and `plugins.update` (`dangerous=True`, requires `plugins.read`) are already granted exclusively to `super_admin` in `BUILTIN_ROLES`. Reusing them avoids breaking existing role seed/downgrade invariants while keeping community plugin installation/uninstallation strictly admin-only.
- **SSRF & Secret Encryption**:
  - `backend/app/ai/endpoint_guard.py::ensure_endpoint_allowed` blocks loopback/private/link-local/multicast IPs.
  - `app.state.cipher` (`SecretCipher` / Fernet) encrypts sensitive tokens (e.g., GitHub PAT) at rest; tokens must never be returned in API responses, error messages, or audit summaries.
  - `backend/app/core/config.py`: `media_dir` (`MEDIA_DIR`) is shared across multi-instance nodes in `docker-compose.multi.yml`.
- **Migrations & SQLite Snapshot Restore**:
  - Latest Alembic migration is `0091_feature_plugin_settings.py`. Next migration is `0092`.
  - `backend/app/services/backups/sqlite_restore.py::_snapshot_revision` strictly validates table and column presence against `int(revision)`. Migration `0092` MUST register matching checks for all newly added tables.
- **Project Transfer Reflection Gate**:
  - `backend/app/services/project_transfer/registry.py` + `tests/test_project_transfer.py::test_registry_*` fail if ANY ORM table with a foreign key to `projects` is omitted from `TableRule` or `NOT_EXPORTED`, or has unregistered JSON/FK columns.
  - `community_plugin_kv` references `projects.id` (nullable, `ON DELETE CASCADE`) and must be registered in `project_transfer/registry.py` (with `json_plain=("value_json",)` and `fill={"project_id": "project"}`, exporting only `scope='project'` rows automatically since queries filter by `project_id == pid`).
- **Audit Log Strict Schema**:
  - `backend/app/schemas/audit.py` enforces `Literal` enums for `AuditAction` and `AuditTargetType`, synced with `backend/app/services/audit_writer.py` and `frontend/src/api/auditLogs.ts`.

## 3. Domain Read/Write & AI Invocation Reuse Points

- **Project Access Control**: `backend/app/services/project_access.py::require_project` enforces `content.read`, `content.edit`, and `ai.use` across owners, accepted collaborators (viewer vs editor + `allow_owner_ai`), and admins.
- **Domain Read**: `backend/app/services/open_api/` already projects clean, safe DTOs for projects, chapters, characters, world settings, outlines, organizations, and relationships.
- **Domain Write**:
  - Chapters: `backend/app/services/chapter_service.py` enforces `content.edit`, active-task conflict checks, optimistic revision checks, and automatic `ChapterVersion` snapshot creation on content update.
  - Characters & World Settings: `backend/app/services/story_service.py` enforces `content.edit`, project lifecycle checks, and field validation.
- **Host AI Text Invocation**:
  - Pattern in `backend/app/services/story_calendar_ai.py` + `project_ai_config.resolve_project_model` + `ai_config_service` + `ai_usage_recording.record_operation` + `quota_service` allows synchronous text completion bound to the current actor's (or authorized owner's) configured text model, with full budget/quota enforcement and `ai_usage_calls` accounting.

## 4. Browser Sandbox Security Invariant

- Using `<iframe sandbox="allow-scripts allow-forms allow-downloads">` **without** `allow-same-origin` isolates the plugin in an opaque `null` origin (zero access to parent DOM, cookies, JWT, or `localStorage`).
- Because opaque-origin iframes omit cookies on subresource loads (`./app.js`, `./style.css`), serving assets through a short-lived HMAC-signed bundle URL `/api/v1/community-plugins/bundle/{token}/{asset_path:path}` (bound strictly to `plugin_id + version + exp`, still verifying live DB enabled status, plus `Access-Control-Allow-Origin: *` for ES modules and strict `Content-Security-Policy` with default `connect-src 'none'`) allows relative JS/CSS/ESM loading while maintaining total isolation and preventing unauthenticated asset enumeration.
- Host <-> Plugin RPC uses a dedicated `MessageChannel` (`port1`/`port2`) established only after verifying `event.source === iframe.contentWindow`.

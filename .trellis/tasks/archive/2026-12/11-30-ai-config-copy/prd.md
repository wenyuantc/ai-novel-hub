# 模型配置增加复制功能

## Goal

在「模型配置」页面（`/settings/ai`）为已有配置增加「复制」功能：点击「复制」后弹出创建配置弹窗并预填源配置参数，支持按需修改后创建为一条新的独立模型配置；对于已加密存储的 API Key，在用户未重填新 Key 时由服务端安全复用，明文密钥不返回前端。

## Confirmed Facts

- 前端页面位于 `frontend/src/pages/AIConfigPage.tsx`（行 112–604），接口封装位于 `frontend/src/api/aiConfigs.ts`（行 13–22），类型定义位于 `frontend/src/api/types.ts`（行 347–387）。
- 后端路由位于 `backend/app/api/v1/ai_configs.py`（行 26–36），Schema 位于 `backend/app/schemas/ai_config.py`（行 63–128），业务逻辑位于 `backend/app/services/ai_config_service.py`（行 95–174、425–457），模型实体 `AIConfig` 位于 `backend/app/models/entities.py`（行 165–191）。
- 每条 `AIConfig` 创建时生成独立 `id` 与不可复用 `instance_key`（UUID4）；默认配置 `is_default` 按 `(user_id, model_type)` 唯一；单价 `AiModelPrice` 按 `config_instance_key` 独立关联，测试记录与视频探针按配置 `id` 独立存在。
- `api_key` 在服务端经 `SecretCipher` 加密存入 `api_key_enc`，`AIConfigOut` 仅返回 `api_key_masked`（解密失败时为 `"（解密失败）"`）；`POST /api/v1/ai-configs/models` 已支持通过 `config_id` 在 `api_key` 留空时回退读取本人已保存配置的加密 Key。
- `AIConfig.name` 与 `AIConfigCreate.name` 长度上限均为 100 字符（`backend/app/schemas/ai_config.py:64`、`frontend/src/pages/AIConfigPage.tsx:441`）；项目同类复制命名习惯如 `style_service.py:67` 的 `（副本）`。

## Requirements

### R1. 列表操作入口与弹窗触发

- 在 `frontend/src/pages/AIConfigPage.tsx` 表格操作列为每条模型配置新增「复制」按钮，点击后不直接创建，而是打开配置弹窗进入复制模式（标题「复制配置」，确认按钮文案「创建」）。
- 区分三种弹窗模式：新增（`create`）、编辑（`edit`）、复制（`copy`），避免复用 `editing` 状态导致误走更新接口。

### R2. 复制弹窗字段预填与交互

- 打开复制弹窗时，基于源配置预填以下表单字段：
  - `name`：源名称附加 `（副本）` 后缀，超过 100 字符上限时按安全长度截断后再拼接后缀，并允许用户手动修改。
  - `model_type`、`provider`、`base_url`、`model`：沿用源配置。
  - `thinking_level`、`context_window_k`、`max_output_k`：沿用源配置（非文本模型在提交时保持后端/前端现有的清空规则）。
  - `is_default`：默认不勾选（`false`），避免复制后意外覆盖源配置的默认地位；若用户切换到一个尚无任何配置的 `model_type` 或主动勾选，则按创建规则成为默认。
  - `api_key`：输入框留空；若源配置已有正常掩码，提示留空将复用原配置 Key（展示原掩码）且填写则覆盖；若源配置掩码为 `（解密失败）`，提示原 Key 无法复用、需要重新填写；若源配置原本无 Key（本地 `openai_compat`），提示可留空或按需填写。
- 复制弹窗内切换 `model_type` / `provider` 的联动规则与新增/编辑保持一致；点击「获取模型」时，若 `api_key` 留空且源配置有效，允许传入源配置 ID 作为 `config_id` 由后端借用其已保存 Key 拉取模型列表。

### R3. 服务端安全复用源配置 API Key 创建新配置

- `POST /api/v1/ai-configs`（`AIConfigCreate`）新增可选正整数字段 `source_config_id`（`gt=0`，默认 `None`）。
- 当 `source_config_id` 非空时：
  - 先获取配置写屏障 `_lock_authenticated_config_writer(db, user_id)`，再经 `get_config(db, user_id, data.source_config_id)` 校验源配置存在且属于当前用户（不存在或属于他人一律返回 404 `"模型配置不存在"`）。
  - 若请求中同时提供了非空 `api_key`（strip 后非空），优先使用新提供的 `api_key`；否则解密 `source.api_key_enc` 作为新配置的 Key 明文并重新加密写入新记录。
  - 若源配置密钥解密失败且未提供新 `api_key`，抛出 `BadRequestError`（400）提示重新填写 API Key。
  - 若最终解析得到的有效 Key 为空且目标 `provider != "openai_compat"`，抛出 `BadRequestError`（400）拒绝创建无 Key 的非本地兼容配置。
- 复制创建的新配置必须生成全新的 `id` 与 `instance_key`，不得影响源配置的任何字段、默认标记、单价、连通性结果或探针状态；响应仍只返回 `api_key_masked`，明文 API Key 始终不离开服务端。

### R4. 文档同步

- 同步更新项目根目录 `README.md` 中「模型接入」相关使用说明，补充模型配置支持复制创建与安全沿用原配置 Key 的能力边界（符合项目质量规范）。

## Out of Scope

- 复制时同步复制源配置的模型单价（`AiModelPrice`）、历史连通性测试结果或视频探针测试结果。
- 跨账号共享、导入/导出或批量复制模型配置。

## Acceptance Criteria

- [x] **AC1（R1）**：模型配置列表每行操作列包含「复制」按钮，点击后打开「复制配置」弹窗（确认按钮为「创建」），不会直接调用创建接口。
- [x] **AC2（R2）**：复制弹窗正确预填源配置的 `model_type`、`provider`、`base_url`、`model`、`thinking_level`、`context_window_k`、`max_output_k` 及带 `（副本）` 后缀（且不超过 100 字符）的 `name`，且 `is_default` 默认未勾选；弹窗内可修改所有字段，留空 `api_key` 时点击「获取模型」能借助源配置 ID 拉取列表。
- [x] **AC3（R3）**：提交创建时，未填新 `api_key` 会在服务端安全复用本人源配置 Key 创建新配置（新 `id`、新 `instance_key`），填写新 `api_key` 则覆盖为新 Key，响应仅含 `api_key_masked`；访问他人或已删除的 `source_config_id` 返回 404，源 Key 损坏或切至非 `openai_compat` 且有效 Key 为空时返回 400，原配置保持不变。
- [x] **AC4（R4 & Quality Gates）**：后端 `ruff` 与 `pytest`、前端 `npm run lint && npm run build && npm test`、根目录 `README.md` 同步及 `git diff --check` 全部通过。

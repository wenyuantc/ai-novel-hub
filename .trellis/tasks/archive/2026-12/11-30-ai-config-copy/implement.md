# 实施计划：模型配置增加复制功能

## 1. 实施前准备

1. 加载 `trellis-before-dev` 技能并阅读 `.trellis/spec/backend/quality-guidelines.md`、`.trellis/spec/backend/error-handling.md`、`.trellis/spec/frontend/component-guidelines.md`、`.trellis/spec/frontend/type-safety.md`、`.trellis/spec/frontend/quality-guidelines.md`。
2. 复核 `backend/app/schemas/ai_config.py`、`backend/app/services/ai_config_service.py`、`frontend/src/pages/AIConfigPage.tsx` 与 `frontend/src/api/types.ts`。

## 2. 有序实施清单

### Step 1：后端 Schema、Service 与单元测试
- [x] `backend/app/schemas/ai_config.py`：`AIConfigCreate` 增加 `source_config_id: int | None = Field(default=None, gt=0)`。
- [x] `backend/app/services/ai_config_service.py`：更新 `create_config`，在 `_lock_authenticated_config_writer` 后处理 `source_config_id`（`get_config` 归属校验、Key 回退解密、错误状态 400 防护、新 Key 优先覆盖、生成独立 `instance_key`）。
- [x] `backend/tests/test_ai_configs.py`：补充复制创建测试（复用原 Key、覆盖新 Key、生成独立 `id` 与 `instance_key`、不抢占原默认且可主动设为默认、跨用户/不存在 404、损坏密文 400、源空 Key 切非 `openai_compat` 400）。

### Step 2：前端类型、纯逻辑模块、页面 UI 与单测
- [x] `frontend/src/api/types.ts`：`AIConfigCreate` 增加 `source_config_id?: number | null`，`AIConfigUpdate` 保持不包含 `source_config_id`。
- [x] `frontend/src/utils/aiConfigs.ts`（新建）与 `frontend/src/utils/aiConfigs.test.ts`（新建）：实现并测试 `copyConfigName`（100 字符安全截断）、`buildCopyFormValues`、`isApiKeyRequired`、`buildCreateConfigPayload`、`copyApiKeyHint` 等纯函数。
- [x] `frontend/src/pages/AIConfigPage.tsx`：
  - 将弹窗状态重构为显式 `ConfigModalState`（create / edit / copy）。
  - 表格操作列增加「复制」按钮并打开复制弹窗。
  - 弹窗标题与主按钮按模式展示（新增/复制标题区分，确认按钮「创建」/「保存」），处理复制提示、表单字段预填、API Key 复用提示与规则、`handleFetchModels` 借用源配置 ID，以及提交创建后刷新列表。
- [x] `frontend/src/pages/AIConfigPage.test.ts`（新建）：利用 SSR 渲染验证表格「复制」操作按钮及列表关键展示正确渲染且无固定宽度溢出。

### Step 3：文档同步与全量质量门禁
- [x] 更新项目根目录 `README.md`「模型接入」小节，补充「模型配置」支持复制创建与原 Key 复用说明。
- [x] 核对是否需补充或同步 `.trellis/spec/frontend/component-guidelines.md` / 后端 spec。
- [x] 运行全量前后端检查与 `git diff --check` / `git diff --cached --check`。

## 3. 验证命令

```bash
# 后端局部与全量验证
cd backend && uv run ruff check . && uv run pytest tests/test_ai_configs.py tests/test_ai_config_params.py tests/test_ai_config_model_type.py
cd backend && uv run pytest -n 4 --dist loadfile --durations=20

# 前端全量门禁
cd frontend && npm run lint && npm run build && npm test

# 空白检查
git diff --check
```

## 4. 评审门禁与回滚点

- **关键检查项**：
  - `AIConfigOut` 绝对不返回明文 `api_key`，仅返回 `api_key_masked`；跨用户 `source_config_id` 必须返回 404。
  - 复制创建生成全新 `id` 与 `instance_key`，不影响原配置的默认状态、单价与测试结果。
  - 前端 `npm run lint && npm run build && npm test` 与后端 `ruff` / `pytest` 全部零错误通过，`README.md` 已同步更新。
- **回滚点**：单任务代码与文档变动集中，无 Alembic 迁移，可整批回退。

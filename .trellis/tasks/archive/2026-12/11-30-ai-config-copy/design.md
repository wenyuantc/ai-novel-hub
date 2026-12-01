# 技术设计：模型配置增加复制功能

## 1. 架构与边界

本任务横跨后端 Schema/Service 与前端页面/类型/工具层，不涉及数据库表结构迁移（复用现有 `ai_configs` 表与 `POST /api/v1/ai-configs` 接口）。

- **后端改动范围**：
  - `backend/app/schemas/ai_config.py`：`AIConfigCreate` 增加 `source_config_id: int | None = Field(default=None, gt=0)`。
  - `backend/app/services/ai_config_service.py`：`create_config` 在写屏障内按 `source_config_id` 校验归属、安全解析与复用源配置加密 Key。
  - `backend/tests/test_ai_configs.py`（或新增/扩展测试）：覆盖同用户复用 Key、新 Key 覆盖、跨用户/不存在 404、源 Key 解密失败 400、空 Key 切非 `openai_compat` 400、独立 `instance_key` 与不抢占默认等用例。
- **前端改动范围**：
  - `frontend/src/api/types.ts`：`AIConfigCreate` 增加 `source_config_id?: number | null`，同时将 `AIConfigUpdate` 保持为 `Partial<Omit<AIConfigCreate, 'source_config_id'>>`，避免 PATCH 类型污染。
  - `frontend/src/utils/aiConfigs.ts`（新增纯函数模块 + `aiConfigs.test.ts`）：抽离复制名称生成（含 100 字符上限截断）、复制表单初始值构建、复制模式 API Key 校验规则与请求体组装，使纯逻辑可在 Node Vitest 环境中直接单测。
  - `frontend/src/pages/AIConfigPage.tsx`：引入显式弹窗状态 `ConfigModalState`（`'create' | 'edit' | 'copy'`），在表格操作列增加「复制」按钮，接入复制预填、提示文案、「获取模型」借用源 `config_id` 与创建提交逻辑；新增 `frontend/src/pages/AIConfigPage.test.ts` 验证表格与操作列渲染。
- **文档与规范**：
  - `README.md`：「模型接入」章节同步补充配置复制说明。

## 2. 数据流与契约

```text
[列表行 点击「复制」]
  └─> setModalState({ mode: 'copy', source })
  └─> buildCopyFormValues(source) 预填 Form（name=copyConfigName(source.name), is_default=false, api_key=''）

[弹窗内点击「获取模型」]
  └─> listModels({ provider, base_url, api_key: key || null, config_id: modalKeyConfigId(modalState) })
      (edit 与 copy 均携带源 ID，后端在 api_key 为空时回退读取本人已保存 Key)

[弹窗内点击「创建」]
  └─> buildCreatePayload(values, copySource)
      ├─ 新填 api_key 非空 -> 发送 { ...body, api_key: key }
      ├─ api_key 为空且 copySource 存在 -> 发送 { ...body, api_key: '', source_config_id: copySource.id }
      └─ 普通新增 -> 发送 { ...body, api_key: key }

[POST /api/v1/ai-configs -> ai_config_service.create_config]
  1. _lock_authenticated_config_writer(db, user_id)
  2. 若 data.source_config_id is not None:
     source = await get_config(db, user_id, data.source_config_id)  # 非本人/不存在 -> 404
  3. 解析 api_key_plain:
     - data.api_key.strip() 非空 -> 直接采用
     - 否则若 source 不为 None -> cipher.decrypt(source.api_key_enc)（ValueError -> 400）
     - 否则 -> ""
  4. 若 source 不为 None 且 api_key_plain == "" 且 data.provider != "openai_compat":
     -> BadRequestError("请输入 API Key")
  5. is_default = data.is_default or (当前 user + data.model_type 尚无任何配置)
  6. 若 is_default 为真 -> _clear_default(...)
  7. 新建 AIConfig（新 id、新 uuid4 instance_key、cipher.encrypt(api_key_plain)）并提交返回 to_out(cfg, cipher)
```

## 3. 边界与兼容性设计

1. **命名与长度边界**：
   - `copyConfigName(name, maxLen = 100)` 使用 `'（副本）'` 后缀（4 个字符）。按 `Array.from(baseName)` 计算字符数，先 `trim()`，若超过 `100 - 4 = 96` 字符则截取前 96 个码点再拼接 `'（副本）'`，确保既符合前端 `maxLength={100}` 又符合后端 `Field(min_length=1, max_length=100)`。
2. **源配置并发删除或修改**：
   - 弹窗打开时 `modalState` 持有打开瞬间的 `source` 快照；若提交前源配置已被其他标签页删除且用户留空 `api_key`，后端 `get_config` 返回 404 `"模型配置不存在"`，前端 `message.error(errorMessage(err))` 提示并保留弹窗表单，用户可直接补填 API Key 创建或取消关闭。
   - 即使提供了新 `api_key`，只要请求携带了 `source_config_id`，后端仍执行归属检查（防止利用字段探测他人配置 ID）；前端在用户明确新填 `api_key` 时无需传 `source_config_id`，这样即便源配置刚被删除也能凭新 Key 顺利创建。
3. **源配置 Key 状态分支**：
   - **正常掩码（如 `sk-***1234`）**：`api_key` 框留空不报错，extra 提示「留空将复用原配置 Key（当前：sk-***1234）；填写则使用新 Key」。
   - **为空（本地无鉴权 `openai_compat`）**：若保持 `openai_compat` 可留空；若在复制弹窗内切换到其他要求 Key 的 `provider`，前端表单校验要求填写 API Key（后端同样拦截）。
   - **解密失败（`（解密失败）`）**：前端 extra 显示 warning 提示无法复用原 Key；若 `provider !== 'openai_compat'` 强制要求填写新 Key，即使在 `openai_compat` 下留空也会被明确提示（前端不在密钥损坏时盲目传 `source_config_id` 后静默丢 Key——或者传 `source_config_id` 让后端明确拒绝对损坏密钥的复用，或者前端提示留空时不传 `source_config_id` 仅当作为无 Key 本地模型。稳妥做法：密钥为 `（解密失败）` 时提示“原配置 API Key 解密失败，无法复用，请重新填写”，表单将 `api_key` 设为必填（除非用户在 `openai_compat` 且明确留空用于无鉴权本地服务，不发送 `source_config_id`））。
4. **并发与表格布局**：
   - `AIConfigPage` 表格操作列增加「复制」后适当放宽列宽（`width: 240`）或保留 `Space size={0} wrap`，保持现有 `scroll={{ x: 960 }}` 以确保窄屏表内横向滚动而不撑破页面。
   - 提交中 `saving` 为 `true` 时禁用确定按钮并阻止重复提交（`confirmLoading={saving}`，`maskClosable={!saving}`）。

## 4. 风险与回滚

- **主要风险**：
  1. 复制已有配置后，用户在复制弹窗中切换了 `model_type` 或 `provider` 导致表单联动状态遗留（如切出文本类型或切入非 `openai_compat` 时 API Key 校验规则未随 `provider` 更新）。缓解：通过单元测试覆盖不同 `provider`/`model_type`/`api_key_masked` 组合的校验逻辑，并在表单规则中依赖当前 `provider`。
  2. `source_config_id` 被跨用户探测。缓解：后端必须在写屏障内调用 `get_config(db, user_id, data.source_config_id)`，严格保持与其他端点一致的 404 隔离语义。
- **回滚方式**：无数据库迁移，前后端改动均局限在 AI 配置域内，直接回退对应提交即可。

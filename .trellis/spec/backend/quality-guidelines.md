# 质量规范

> 后端开发的代码质量标准。

---

## 概述

两道门禁都在 `backend/` 下运行，变更完成前必须全部通过
（`README.md` 中也有说明）。未配置 PostgreSQL 测试连接串时，默认 SQLite 全量门禁为：

```bash
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20
```

Ruff 配置（`backend/pyproject.toml`）：

```toml
[tool.ruff]
line-length = 120
target-version = "py312"
extend-exclude = ["alembic/versions"]

[tool.ruff.lint]
select = ["E", "F", "W", "I", "B", "UP", "ASYNC"]
ignore = ["B008"]          # 默认参数中使用 FastAPI 的 Depends()/Query()

[tool.ruff.lint.isort]
known-third-party = ["alembic"]   # 否则本地的 alembic/ 目录会被识别为 first-party
```

Pytest 配置：`asyncio_mode = "auto"`、`asyncio_default_fixture_loop_scope = "function"`、
`pythonpath = ["."]`、`testpaths = ["tests"]`。异步测试直接写成 `async def test_...`，
无需标记（marker）。

macOS 终端若使用 `LC_ALL=C`，Alembic/ConfigParser 的显式 `encoding="locale"` 会以 ASCII 读取带中文注释的 alembic.ini，导致迁移测试在执行迁移前 UnicodeDecodeError。先核对 locale；可在本次命令使用 `env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest -n 4 --dist loadfile --durations=20`（配置 PostgreSQL 时改用 `-n 0`）。不要因此修改迁移、删除中文配置、过滤失败或跳过测试；Python UTF-8 模式不等同于显式 locale 编码已正确。

---

## 功能变更必须同步 README

**项目级约定，前后端及部署相关功能均适用：每次新增、修改或删除功能，完成实现与相应验证后，必须在同一轮变更中同步更新项目根目录的 [README.md](../../../README.md)，再报告完成或提交。** 防止代码已变化而功能说明、使用步骤或部署要求仍停留在旧版本。

| 变更类型 | README 必须同步的内容 |
| --- | --- |
| 新增功能 | 补充实际已实现的能力、入口 / 使用方式、前置条件及限制；按需更新功能概览和创作流程 |
| 修改功能 | 修订受影响的既有说明、操作步骤、参数 / 默认值、权限、接口示例及行为边界，不能只追加一条新功能介绍 |
| 删除功能 | 删除或改写对应能力、入口、使用步骤和示例，清理失效链接，不能继续宣称支持已移除的能力 |

以本轮实际实现为依据，只修改受影响章节；涉及模型、配置、依赖、部署、开放 API、导入导出或备份时，同步检查对应章节。不得将计划中或未验证的能力写成已实现，也不得仅更新 spec、任务记录或会话总结来代替 README 更新。

```text
错误：新增规划矩阵后只更新代码和 planning.md，README 仍只介绍大纲与章节。
正确：同步补充 README 的功能概览、创作流程及规划说明，并说明规划目标不等于已发生剧情。
```

完成 / 提交前逐项核对：

- [ ] 本轮新增、修改、删除的功能均已同步到根目录 README，没有过时或互相矛盾的描述。
- [ ] 使用入口、命令、环境变量、默认值、权限和限制与实际路由、schema、配置及依赖声明一致。
- [ ] 新增 / 删除章节后目录锚点与本地链接仍有效，示例没有真实凭据；文档差异通过空白检查。

---

## 禁止模式

- **在路由中执行 ORM 查询**（在 `app/api/v1/` 中使用 `select`、`db.get`、`db.execute`）。应经由 service。
- service 中的**未限定范围查询**：任何面向用户的读写，只要没有经过
  `get_owned_project` / `get_owned_chapter` / `AIConfig.user_id == user_id`。
- **在 service/路由中直接调用 `create_provider` 或 provider 类**。
  唯一出口是 `ai_config_service.build_provider(..., allow_private=...)`（SSRF 防护 + 重定向策略）。
- **带有名为 `timeout` 参数的异步函数**（ruff `ASYNC109`，通过 `ASYNC` 启用）。
  通过构造函数传入超时（`LLMProvider(api_key, base_url, timeout)`），换一个名字
  （`build_provider(..., request_timeout, ...)`、`build_chapter_job(..., ai_timeout=...)`），
  或者像 `ai_config_service.test_config` 那样用 `asyncio.timeout(...)` 包裹调用。
- **在事件循环上执行阻塞的 CPU 工作**：bcrypt 通过 `anyio.to_thread.run_sync` 运行
  （`auth_service.register` / `authenticate`）。任何新增的重型同步调用都应照此处理。
- 在 service 中**直接使用 `HTTPException` / 手工构造错误 `JSONResponse`** —— 应抛出 `AppError` 子类。窄例外：`api_key_service.authenticate_key` 的 429 使用携带 `Retry-After` 的 HTTPException，复用现有保留 headers 的处理器；详见 [平台开放接口](./open-api.md)，不扩大为普通业务异常的默认模式。
- **返回模型供应商凭据或默认暴露访问密钥**：绝不能把 `api_key` / `api_key_enc` / `password_hash` 放进普通 Out schema。平台签发 Key 的本人创建 / 主动 reveal 是用户明确要求的专用响应例外，必须 no-store、只读本人的密钥；列表 / 编辑 / 开放读取都不返回完整 Key，日志始终不记录密钥，见 [平台密钥契约](./open-api.md)。
- **在 service 中内联 prompt 文本** —— 提示词文本放在 `app/ai/prompts/templates/*.j2` 默认模板中，
  `build_*_messages` 只拼变量（见 [prompts-styles.md](./prompts-styles.md)；改默认模板要同步 `tests/prompt_legacy.py`）。
- **访问真实 DNS、真实 LLM API 或共享固定路径的测试**（`/tmp/test.db`、共享的
  `.env`）。见“测试要求”。

---

## 必需模式

- 应用工厂 + 依赖注入：所有共享对象都通过 `app/core/deps.py` 从 `app.state` 获取
  （`DbDep`、`SettingsDep`、`CipherDep`、`FactoryDep`、`SessionmakerDep`、`CurrentUser`）。
- 路由中通过 `SettingsDep` 读取配置（而不是 `get_settings()`），这样测试可以注入
  `make_settings(tmp_path, **overrides)`。
- 两阶段流式端点（prepare 阶段抛出异常，run 阶段产出事件）—— 见 `error-handling.md`。
- 迭代 provider 流时用 `contextlib.aclosing(...)` 包裹
  （`run_chapter_job`、`run_wizard_job`、`test_config`；引擎消费 runner 事件时同样如此）。
- 在 `finally` 中关闭 SDK 客户端（openai_compat/anthropic 中的 `await client.close()`）。
- 写入时去除用户字符串首尾空白（`data.title.strip()`），用 `_clean_base_url` 规范化 `base_url`
  （去掉末尾的 `/`，空值 → `None`）。

---

## 测试要求

### 执行策略与耗时

- 用 `uv sync --frozen --dev` 安装锁定的测试依赖；`pytest-xdist` 属于开发依赖，CI 与本地使用同一份 `uv.lock`。
- 开发迭代先按影响范围运行文件或用例，例如 `uv run pytest tests/test_auth.py -q`；修复失败时可用 `uv run pytest --lf --lfnf=none -q`。定向测试不能替代最终完整门禁。
- 代码定稿后执行一次完整门禁。代码、依赖、配置及测试环境未变化且已有完整通过记录时，复用该记录，不重复启动相同全量回归；记录实际命令、通过 / 跳过 / xfail 数量和耗时。
- 默认 SQLite 全量回归显式使用 `-n 4 --dist loadfile --durations=20`，同一文件内用例由同一个 worker 执行。资源不足时降为 `-n 2`，调试时用 `-n 0`；不要在全局 `addopts` 中强制并行，以便 PostgreSQL 和调试命令保留串行入口。
- 各 worker 必须收集到数量、顺序和 ID 完全一致的用例。参数化中的随机 UUID 等动态值需显式指定稳定 `ids`，无序参数集合需先排序；例如 `test_wizard_resume_identity.py` 的错误身份参数保留随机值，但用固定 ID 描述三个场景。
- `.github/workflows/python-package.yml` 执行上述 SQLite 并行门禁。当前工作流未配置 PostgreSQL 服务及测试连接串，相应跳过不代表 PostgreSQL 验证通过。
- 优化 fixture 前先比较相同用例集合的耗时与结果。保留每例独立应用 / 数据库、真实后台任务生命周期、断言和既有缓存清理；调整密码哈希成本必须限于测试且保留认证专项的真实配置，模板库必须保留原建表回调并逐例复制。尚未完整验证的实验不作为默认测试行为。

### 隔离（强制）

每个测试都拥有独立的应用，以及位于 pytest 按测试创建的 `tmp_path` 下的独立 SQLite 文件
（`backend/tests/helpers.py`）：

```python
def make_settings(tmp_path, **overrides) -> Settings:
    values = {
        # 每个测试独立的临时库文件（tmp_path 由 pytest 按测试单独创建）
        "database_url": f"sqlite+aiosqlite:///{tmp_path / 'test.db'}",
        ...
        "frontend_dist_dir": str(tmp_path / "no-dist"),
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)
```

`app` fixture（`backend/tests/conftest.py`）在该 engine 上执行 `Base.metadata.create_all`，
并在之后将其释放。绝不要使用固定的共享路径或共享数据库；
并发的 agent 会话会在同一份检出代码上并行运行测试套件。
`Settings(_env_file=None, ...)` 可确保开发者本地的 `.env` 不会影响测试。

`conftest.py` 会在导入 `app.main` **之前**在 `os.environ` 中设置 `JWT_SECRET`、`ENCRYPTION_KEY` 和 `FRONTEND_DIST_DIR`，
因为 `app.main` 在导入时就会构建默认应用。

模型流使用有界 producer 后，`Gate.reached` 只证明模型读取到了该节点。依赖“首片已发布”的快照、取消或重启测试应先等待真实 `TaskHub.text` 或对应发送事件，再执行原断言；不得用固定 sleep 代替同步。

等待后台任务集合清空时，不能假设每次 `await` 都会让出事件循环：Python 3.12 的 `asyncio.gather` 在任务全部完成时可同步返回，忙循环会阻止负责清理集合的 done callback 执行。协作复查统一使用 `tests.helpers.drain_collaboration_checks`，在 gather 后以 `await asyncio.sleep(0)` 让完成回调运行。对应回归用有超时的独立进程验证，避免事件循环被阻塞时连 `asyncio.timeout` 都无法生效。

全局注册的 handler 实例方法需要临时替换时，在 handler 类上打补丁并保留 `self` 参数。实例级方法补丁恢复时可能把原 bound method 留在实例 `__dict__`，遮蔽后续类级补丁；`blocking_outline` 与 PostgreSQL 锁顺序测试、管理任务取消与智能体撤权续跑测试的顺序回归覆盖此问题。

### 跨数据库方言的建模隔离

PG测试建库统一调用`tests.schema_helpers.create_isolated_schema(connection)`，每次以`Table.to_metadata`创建独立MetaData，不在ORM共享`Base.metadata`上运行PG create_all。PG的AddConstraint会修改Constraint创建规则，使后续SQLite漏建`use_alter`外键；独立tmp_path不能隔离进程内MetaData状态，`foreign_key_check`也发现不了根本没有创建的FK。

副本必须显式复用关系类型、写作风格、技能三组既有after_create回调；to_metadata不自动传播这些事件，不能只保证表存在。不要重置SQLAlchemy私有`_create_rule`或清缓存让测试变绿。`test_schema_isolation.py`比较PG DDL前后原metadata全部SQLite DDL、三组预置，验证真实plan FK、删大纲后细纲级联／章节关联SET NULL和正文保留；保留真实PG→SQLite测试顺序回归。

### PostgreSQL 隔离测试库与环境变量

PG 测试缺对应环境变量时 `skip`，变量指错库时直接 `ValueError`（不是 skip）。全量门禁要证明“0 skip”，必须按守卫给每类测试准备专用角色/库，不能把一个 URL 塞给所有变量：

| 环境变量 | 守卫要求（本机 127.0.0.1） |
|---|---|
| `AINOVEL_COLLAB_POSTGRES_TEST_URL` | 用户 `collab_test`、库 `collab_test`（`pg_support.collab_test_url` 的共用回落） |
| `AINOVEL_AGENT_POSTGRES_TEST_URL` / `AINOVEL_COLLAB_TASKS_POSTGRES_TEST_URL` / `AINOVEL_COLLAB_REVIEW_POSTGRES_TEST_URL` | 用户 `collab_test`，库分别为 `collab_agents` / `collab_tasks` / `collab_review`；**设了就必须是该库**，否则不设，回落共用 `collab_test` |
| `AINOVEL_FIELDS_POSTGRES_TEST_URL` 等字段类 | `field_test` / `fields_verify` |
| 场景 / 系列专用变量 | `scenes_test/scenes_verify`、`series_test/series_verify` |
| `AINOVEL_POSTGRES_TEST_URL` | 库 `ainovel_test` |

- 守卫只校验库名与用户；表都建在随机 schema 内、用后删除，几类测试可以放在同一个测试容器里的不同库。
- 配置 PostgreSQL 测试连接串时，当前默认执行 `uv run pytest -n 0 --durations=20`。同一数据库内的 advisory lock 不按 schema 隔离，多个 pytest 进程会因复用项目 / 用户 ID 而互相争锁；随机 schema 不足以支持并行。
- PostgreSQL 并行必须先为每个 worker 分配独立数据库，并满足既有库名 / 用户守卫；可使用不同端口的独立测试实例保持固定库名。当前夹具未自动完成这一分配，不能直接对共享测试 URL 添加 `-n 4`。
- 连接串含口令：写入 600 权限文件后 `export "VAR=$(cat file)"` 注入，不打印、不进日志。
- 真实备份测试（`test_ai_config_instance_migration_postgresql.py`）需要 PATH 中的 `pg_dump` / `pg_restore`，且主版本必须与服务端一致：PG16 服务端搭配 18.x 客户端时，`pg_restore` 会发出 `SET transaction_timeout` 而失败。macOS 上应把 `libpq@16` 的 bin 放在 PATH 最前，不能用默认的 `libpq`（18）。

### 迁移冻结结构契约

`tests/test_setting_fields_migration.py::_schema_0037_model_contract` 用当前 ORM 模型推导某个历史版本（0037）的冻结结构。之后的迁移给同一张表加列，必须在该函数里 `pop` 掉这些列，并注明来自哪个迁移。否则 `test_setting_ai_visibility_migration.py::test_0037_preserves_real_0036_rows_and_schema_then_safe_roundtrip` 会稳定失败，而迁移本身并没有错。已排除的列：`agent_conversations.summary_source`（0053）、`collaboration_invitation_id`（0054）。新增迁移给 0037 已有的表加列时，同步更新这里，修改范围只限这个测试函数，不要去动迁移。

### 应用工厂与路由处理器寿命

路由处理器使用模块级函数，通过 `Request.app.state` 取得当前实例资源和缓存，不在每次 `create_app` 时注册捕获该 app 的闭包。FastAPI 的 callable 分类缓存会强持有处理器；捕获 app 会同时保留整个路由图、任务引擎和数据库 engine，关闭客户端／dispose 不能解除这条全局引用。实际例子见 `app/api/open/docs.py`。

修改应用工厂或动态安装路由时，保留独立实例、部署 `root_path` 和权限语义；对应回归在客户端及资源关闭后，以弱引用和窗口外 `gc.collect()` 验证实例可释放，不能先清框架缓存来让断言通过。`tests/test_open_api.py::test_open_docs_do_not_retain_closed_applications` 同时验证两实例的文档缓存、路由名称及回收。

此规则同样适用于 `/_test` 路由：带认证依赖的测试入口使用模块级处理器，持帧点放在 `request.app.state`；无参数、无依赖注入的响应工厂可通过 `tests/stream_helpers.py::mount_stream_response` 挂载，工厂仅由当前应用持有，不直接注册进 FastAPI。禁止用全局字典保存应用或持帧点。`tests/test_stream_route_lifecycle.py` 覆盖运行流、回放流、实体流的关闭回收，以及两应用、两路由和 `root_path` 的隔离。

完整测试中出现不同任务流随机超时时，先对照任务终态、订阅队列、事件循环延迟和 GC，再追踪已关闭实例的强引用根。单独重跑通过不能证明环境原因；GC 与流窗口重叠是时序证据，只有修复后的完整门禁才能验证整体结果，不靠放宽超时或删除断言结束诊断。

### 按测试覆盖配置

对 `settings_overrides` fixture 进行参数化：

```python
@pytest.mark.parametrize("settings_overrides", [{"registration_enabled": False}])
async def test_registration_disabled(client): ...
```

`make_settings` 默认 `auto_analyze_enabled=False`：否则 AI 生成 / 润色成功后会自动排队章节分析，额外消耗 FakeLLM 的预设输出、
改变任务数与排队顺序。自动分析相关测试用 `@pytest.mark.parametrize("settings_overrides", [{"auto_analyze_enabled": True}])` 显式开启。

### 假 LLM

`backend/tests/helpers.py` 中的 `FakeLLM` 通过 `create_app(settings, provider_factory=fake_llm.factory)` 注入。
`push("text")` 会拆分成 7 个字符一块；`push([..., AIProviderError(...)])` 会在流中途抛出异常；
`fake.calls` 记录 `provider/api_key/base_url/model/messages/max_tokens/thinking`，用于 prompt 和
参数断言。队列为空时产出 `["ok"]`。分片中可放 `Gate()`：流到达时置 `gate.reached`，`gate.release()` 后才继续，
用于取消 / 并发 / 排队测试；`fake.aborted` 记录未产出完就被关闭的流数量。`fake.models`（`{"id", "name"?}` 列表或一个
`AIProviderError`）驱动 `list_models()`；`fake.list_calls` 记录 `provider/api_key/base_url/timeout`。`embed(texts, model)` 返回 `fake_vector(text, fake.embed_dim)`（按字符二元组哈希的确定性向量，默认 64 维），
`fake.embed_calls` 记录 `provider/model/texts`，`fake.embed_error` 抛出一次（`embed_error_sticky=True` 时持续抛出）。知识库样例文件由
`tests/kb_fixtures.py` 现场生成（docx / epub 用 zipfile，pdf 用 pypdf），不提交二进制文件。

**并发 AI 任务的时序**：响应按模型调用顺序出队，不按任务匹配。同一用例里先后提交多个 AI 任务时，提交下一个之前先
`await gate.wait_reached()` 确认上一个已取走自己的响应，否则调度先后会让任务拿错响应。另外，向导等写入设定的任务
会改变作品的 AI 可见性快照，同作品在途的生成任务会按设计以 `scene_context_changed` 失效关闭；需要两者都成功时，
先等生成任务结束再提交向导，不要同时放行。先例：`test_user_quotas`、`test_resource_conflicts`（TODOS 第 20 项）。

### 不访问真实 DNS

`fake_dns` 为 `autouse=True`，并对 `app.ai.endpoint_guard._resolve` 做 monkeypatch：
未知主机 → `93.184.216.34`，`internal.example.test` → `10.0.0.5`，
`rebind.example.test` → 公网地址 + `127.0.0.1`，`metadata.example.test` → `169.254.169.254`，
`nxdomain.example.test` → `OSError`。新的 SSRF 测试可向 `FAKE_DNS` 添加主机，或在本地进行 monkeypatch。

### 辅助函数

`register`、`create_project`、`create_ai_config` 会断言预期状态码并返回 JSON；
`parse_sse(text)` 返回 `[(event, data)]`；`make_client()` 提供第二个拥有独立
cookie jar 的客户端，用于跨用户测试。

数据库任务终态不代表后台收尾已经结束：收据终态帧复核、历史裁剪和 hub 清理可能仍在执行。
检查内存资源释放时，先有界等待原 runner 退出，再保留 `has_cleanup_failure == False`、hub 不存在等严格断言；
用 gate 区分「已提交终态」与「执行体已退出」，不能把轮询到终态当成清理完成的屏障。

并发测试的 gate 必须对应实际锁边界。若要验证「撤权先提交，runner 恢复后拒绝」，应在已提交提案的事件交付后、下一次写门禁之前暂停；
不能只按 `_checkpoint` 等函数名选择暂停点，调用方可能已经持锁。若测试刻意持锁，应另启撤权协程验证其等待，再先释放 gate 后等待撤权完成，
不能在同一协程中先等待争抢该锁的请求、最后才释放 gate。所有人工暂停应有界，并保留原身份拒绝、提案作废和零新增副作用断言。

### 每个功能都需要

- 通过 HTTP 的正常路径测试（`httpx.AsyncClient` + `ASGITransport`）。
- 每个新增的归属路由都要有跨用户 404 测试（扩展 `test_cross_user_isolation` 的 `checks` 列表）。
- 对 `resp.json()["detail"]`（中文字符串）进行错误响应包断言。
- Schema 变更：`tests/test_migrations.py` 仍能通过。

---

## 场景：用户提供的 AI Base URL 的 SSRF 防护

### 1. 范围 / 触发条件

任何使用用户可控 `base_url` 发起出站模型请求的代码路径
（ai-config 测试、章节生成/润色、向导）。触发条件：新增 provider、新增 AI
端点，或修改 provider 的构造方式。

### 2. 签名

```python
# backend/app/ai/endpoint_guard.py
def is_blocked_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool
async def _resolve(host: str, port: int) -> list[str]          # 测试中会被 patch
async def ensure_endpoint_allowed(base_url: str | None) -> None  # 抛出 AIProviderError

# backend/app/services/ai_config_service.py —— 两个出口
async def build_provider(cfg: AIConfig, cipher: SecretCipher, factory: ProviderFactory,
                         request_timeout: float, *, allow_private: bool) -> LLMProvider
# POST /ai-configs/models：基于*未保存*的表单值构建 provider，因此它自行重复执行
# ensure_endpoint_allowed + follow_redirects —— 两个出口需保持同步。
async def list_models(db, cipher, factory, user_id, req: ModelListRequest, *, allow_private: bool)
```

环境变量：`ALLOW_PRIVATE_AI_ENDPOINTS` → `Settings.allow_private_ai_endpoints: bool = False`；
路由传入 `allow_private=settings.allow_private_ai_endpoints`。

### 3. 契约

- 空值/`None` 的 `base_url` → 使用厂商默认地址，不做检查。
- scheme 必须为 `http`/`https` 且带有主机名，否则返回 `"Base URL 格式不正确，应以 http:// 或 https:// 开头"`。
- IP 字面量直接检查；主机名通过 `getaddrinfo` 解析；**每一个**地址
  都必须是公网地址。拦截条件：在解包 IPv4 映射的 IPv6 之后，`not ip.is_global or ip.is_multicast`；
  IPv6 zone id（`%eth0`）会被去除。
- `build_provider` 设置 `provider.follow_redirects = allow_private`；三个 provider 会把它传给
  各自的 HTTP 客户端：
  - openai：`http_client=DefaultAsyncHttpxClient(follow_redirects=self.follow_redirects)`
  - anthropic：`http_client=DefaultAsyncHttpxClient(follow_redirects=self.follow_redirects)`
  - gemini：`types.HttpOptions(..., async_client_args={"follow_redirects": self.follow_redirects})`
- 残余风险（记录在模块 docstring 中）：检查与连接之间存在 DNS 重绑定窗口。
  更强的隔离必须通过网络层的出站规则实现。

### 4. 校验与错误矩阵

| 输入 | `allow_private=False` | `allow_private=True` |
|-------|----------------------|----------------------|
| `None` / `""` | 允许 | 允许 |
| `https://api.example.com/v1`（公网） | 允许，关闭重定向 | 允许，开启重定向 |
| `http://127.0.0.1:11434/v1`、`localhost`、`[::1]`、`10.x`、`169.254.169.254`、`100.64.x`、`::ffff:10.0.0.1` | 包含 `ALLOW_PRIVATE_AI_ENDPOINTS` 的 `AIProviderError` | 允许 |
| 同时解析到公网**和**私网的主机 | 拒绝 | 允许 |
| `ftp://...`、`api.example.com/v1`、`http://:80` | `格式不正确` | 不检查 |
| 无法解析的主机 | `无法解析 Base URL 的域名：<host>` | 不检查 |

各端点的表现：

| 端点 | 被拦截时的结果 |
|----------|---------------------|
| `POST /ai-configs/{id}/test` | **200** `{"ok": false, "message": "...ALLOW_PRIVATE_AI_ENDPOINTS..."}` |
| `POST /chapters/{id}/generate|polish`、`POST /projects/{id}/wizard/{kind}` | **400** JSON `detail`（创建任务时，不建任务、不抢占章节） |

两种情况下 provider factory 都不会被调用（`fake_llm.calls == []`）。

### 5. 正常 / 基础 / 错误用例

- 正常：OpenAI 兼容中转 `https://api.example.com/v1/` → 保存为 `https://api.example.com/v1`，测试通过。
- 基础：自托管的 Ollama `http://127.0.0.1:11434/v1` 仅在 `ALLOW_PRIVATE_AI_ENDPOINTS=true` 时可用
  （提示文本为 `PRIVATE_BLOCKED_HINT`）。
- 错误：公网主机 302 重定向到 `169.254.169.254` —— 之所以被拦截，仅仅是因为禁用了重定向；
  新增的 provider 如果忘记处理 `follow_redirects`，就会重新打开 SSRF 漏洞。
- 另一个出口：MCP 插件（`app/services/mcp/client.py`）复用 `ensure_endpoint_allowed` 与同一个 `ALLOW_PRIVATE_AI_ENDPOINTS` 开关，但规则更严：保存时校验、
  连接前校验、每个 HTTP 请求前（httpx `event_hooks`）再校验，并且**任何模式下都不跟随重定向**（`follow_redirects=False` + `max_redirects=0`，
  因为 MCP SDK 自己按 `max_redirects` 跟随同源重定向）。见 [skills-mcp.md](./skills-mcp.md)。

### 6. 必需测试（`backend/tests/test_endpoint_guard.py`）

- `test_blocked_addresses` / `test_public_addresses_allowed` —— `is_blocked_ip` 真值表，含 IPv4 映射的 IPv6。
- `test_private_urls_rejected` —— `match="ALLOW_PRIVATE_AI_ENDPOINTS"`，包括混合解析的主机。
- `test_malformed_urls_rejected`（`格式不正确`）、`test_unresolvable_host_rejected`（`无法解析`）。
- `test_build_provider_sets_redirect_policy` —— 拦截模式下 `follow_redirects is False`，允许模式下为 `True`。
- `test_build_provider_rejects_private_by_default` —— `BadRequestError`。
- `test_connectivity_test_reports_blocked_endpoint` —— 200，`ok is False`，`fake_llm.calls == []`。
- `test_wizard_rejects_private_endpoint` —— 400，detail 中提及该环境变量，不调用 LLM。
- `test_private_endpoint_allowed_when_enabled` —— 启用覆盖配置时 `ok is True`，base_url 原样传递。

### 7. 错误写法 vs 正确写法

错误写法：

```python
provider = create_provider(cfg.provider, cipher.decrypt(cfg.api_key_enc), cfg.base_url)
async for piece in provider.generate_stream(...): ...
```

正确写法：

```python
cfg = await ai_config_service.resolve_config(db, user_id, req.ai_config_id)
provider = await ai_config_service.build_provider(cfg, cipher, factory, ai_timeout, allow_private=allow_private)
```

---

## 场景：认证与密钥环境契约

### 1. 范围 / 触发条件

登录 cookie、JWT、注册开关以及 API key 加密。触发条件：修改
`app/core/config.py`、`app/core/security.py`、`app/api/v1/auth.py`、`app/core/deps.py`、
`.env.example`，或修改 AI 配置的序列化方式。

### 2. 签名

```python
# backend/app/core/config.py
class Settings(BaseSettings):
    jwt_secret: str = Field(min_length=16)
    encryption_key: str                          # 校验为合法的 Fernet key
    registration_enabled: bool = True
    cookie_secure: bool = False
    access_token_expire_minutes: int = Field(default=60 * 24 * 7, gt=0)

# backend/app/core/security.py
ACCESS_TOKEN_COOKIE = "access_token"; JWT_ALGORITHM = "HS256"
def create_access_token(user_id: int, secret: str, expire_minutes: int) -> str
def decode_access_token(token: str, secret: str) -> int | None
class SecretCipher: encrypt(str) -> str; decrypt(str) -> str  # InvalidToken 时抛出 ValueError
def mask_secret(secret: str) -> str
```

### 3. 契约

- 环境变量：`JWT_SECRET`（必填，>= 16 个字符）、`ENCRYPTION_KEY`（必填，合法的 Fernet key）、
  `REGISTRATION_ENABLED`（默认 `true`）、`COOKIE_SECURE`（默认 `false`；在 HTTPS 后设置为 `true`）、
  `ACCESS_TOKEN_EXPIRE_MINUTES`（默认 10080）。密钥缺失/非法时会在构造 `Settings()` 时失败，
  即在启动时失败（fail-fast），并提示如何生成 Fernet key。
- 注册/登录时设置的 cookie（`auth._set_auth_cookie`）：

```python
response.set_cookie(
    key=ACCESS_TOKEN_COOKIE, value=token, max_age=settings.access_token_expire_minutes * 60,
    httponly=True, secure=settings.cookie_secure, samesite="lax", path="/",
)
```

  登出时使用相同属性删除该 cookie，并返回 204。
- 认证解析（`deps._extract_token`）：优先读取 cookie，其次读取 `Authorization: Bearer <token>`。
  任何解码失败 → `None` → 401 `未登录或登录已过期`。
- JWT payload 为 `{"sub": str(user_id), "iat", "exp"}`，HS256。
- `GET /auth/config` → `{"registration_enabled": bool, "mcp_enabled": bool, "enabled_plugins": list[str]}`（`mcp_enabled` 见 [auth-admin.md](./auth-admin.md)）；注册关闭时注册 → 403 `注册已关闭，请联系管理员`。
- 以下 API key 加密与掩码规则针对 **AI 模型供应商配置**。平台签发的访问 Key 另有“加密密文 + 摘要索引、本人主动再次显示”的 [独立契约](./open-api.md)。供应商 API key 仅以 `api_key_enc = cipher.encrypt(api_key.strip())` 的形式存储；响应中携带
  由 `mask_secret` 生成的 `api_key_masked`：

```python
if len(secret) >= 12: return f"{secret[:3]}***{secret[-4:]}"   # sk-abcdefgh1234 -> sk-***1234
if len(secret) >= 8:  return f"***{secret[-4:]}"               # abcdefgh -> ***efgh
return "***"                                                    # "" -> ""
```

- PATCH 时省略 `api_key` 或传 `""` 会保留已存储的 key。
- POST `/ai-configs`（`AIConfigCreate`）支持可选 `source_config_id: int | None = Field(default=None, gt=0)` 用于复制配置：在 `_lock_authenticated_config_writer` 内先经 `get_config(db, user_id, source_config_id)` 校验归属（不存在或属他人 → 404）；提供非空 `api_key` 时优先采用，留空则经 `cipher.decrypt(source.api_key_enc)` 还原并重新加密写入新实例（独立 `id` 与 `instance_key`）。源密文解密失败 → 400 `"源配置 API Key 解密失败，请重新填写 API Key"`；有效密钥为空且 `provider != "openai_compat"` → 400 `"请输入 API Key"`。
- 轮换 `ENCRYPTION_KEY` 会导致已存储的 key 无法解密：列表显示 `（解密失败）`，
  生成时返回 400 `API Key 解密失败，请检查 ENCRYPTION_KEY 是否被更换`。

### 4. 校验与错误矩阵

| 条件 | 结果 |
|-----------|--------|
| `ENCRYPTION_KEY` 缺失 / 不是 Fernet key | 启动时抛出 `ValidationError`（消息中提及 `ENCRYPTION_KEY`） |
| `JWT_SECRET` 缺失或少于 16 个字符 | 启动时抛出 `ValidationError` |
| 用户名少于 3 个、多于 32 个字符或包含空白；密码少于 6 个字符或超过 72 字节 | 422 |
| 用户名重复（含并发竞争） | 409 `用户名已存在` |
| 密码错误 / 用户不存在 | 401 `用户名或密码错误`（相同消息） |
| cookie 无效/过期 | 401 `未登录或登录已过期` |
| 注册已关闭 | 403 |

### 5. 正常 / 基础 / 错误用例

- 正常：注册 → `Set-Cookie: access_token=...; HttpOnly; SameSite=lax; Path=/`，默认不带 `Secure`。
- 基础：`COOKIE_SECURE=true` → 带有 `Secure` 属性。
- 错误：在 `AIConfigOut` 中返回 `api_key`，或在调试 provider 时把解密后的 key 写进日志。

### 6. 必需测试

- `backend/tests/test_config_security.py` —— `ENCRYPTION_KEY` 缺失/非法以及 `JWT_SECRET` 缺失时
  抛出 `ValidationError`；cipher 加解密往返；`test_mask_secret` 表
  （`sk-abcdefgh1234 → sk-***1234`、`abcdefgh → ***efgh`、`abc → ***`、`"" → ""`）。
- `backend/tests/test_auth.py` —— `test_cookie_attributes`（`httponly`、`samesite=lax`、不带 `secure`）、
  `test_cookie_secure_flag`、`test_registration_disabled`、`test_duplicate_username`、
  `test_invalid_token_rejected`、`test_register_login_logout_me`（登出后 cookie 被清除，`/me` 返回 401）。
- `backend/tests/test_ai_configs.py::test_api_key_masked_and_encrypted` —— `api_key_masked == "sk-***1234"`，
  `"api_key" not in cfg`，数据库中的值 != 明文且可解密还原；`test_update_keeps_key_when_omitted`；
  复制创建覆盖 `test_copy_config_reuses_source_key_and_preserves_original`、`test_copy_config_overrides_key_when_provided`、
  `test_copy_config_rejects_other_user_or_missing_source`、`test_copy_config_handles_corrupted_or_empty_source_key`。

### 7. 错误写法 vs 正确写法

错误写法：

```python
class AIConfigOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    api_key_enc: str            # 泄露密文；若有人“修复”它，就会泄露明文
```

正确写法（`ai_config_service.to_out`）：

```python
masked = mask_secret(cipher.decrypt(cfg.api_key_enc))
return AIConfigOut(id=cfg.id, ..., api_key_masked=masked, ...)
```

---

## 场景：AI 配置模型参数（思考 / 上下文 / 最大输出）

### 1. 范围 / 触发条件
涉及 `ai_configs.thinking_level|context_window_k|max_output_k`、某个 provider 的 `generate_stream`
/ `list_models`，或章节/向导任务调用 provider 的方式。

### 2. 签名
```python
ThinkingLevel = Literal["off", "low", "medium", "high", "xhigh", "max"]  # base.py + schemas（保持同步）
LLMProvider.generate_stream(messages, model, *, temperature=None, max_tokens=None, thinking="off")
LLMProvider.list_models() -> list[ModelInfo]                      # ModelInfo = {id, name}
ai_config_service.max_output_tokens(cfg) -> int | None           # max_output_k * 1000
ai_config_service.context_char_budget(cfg, default) -> int        # 取代 CONTEXT_CHAR_BUDGET
```

### 3. 契约
- K = 1000 个 token（不是 1024）：厂商所说的“64K 输出”上限即 64000。
- `thinking="off"` 时**不**发送任何 thinking 参数。绝不要发送 `{"type": "disabled"}` —— 较新的 Claude
  模型（Opus 5.5、Sonnet 5.5、Fable）会以 400 拒绝它。
- low…max：OpenAI 使用 `reasoning_effort=lvl`（原样透传；不支持的等级由上游报错）；
  Claude 4.6+ 使用 `thinking={"type":"adaptive"}` + `output_config={"effort":lvl}`（4.6 没有 `xhigh` →
  按 `high` 发送）；Claude ≤4.5 / 3.x 使用 `budget_tokens` 2048/8192/16384/24576/27648，并要求
  `max_tokens ≥ budget+4096`（max 设有上限，以满足 Opus 4.1 的 32000 输出限制）；
  Gemini 1/2 使用 `thinking_budget` 2048/8192/16384/24576/-1（动态）；Gemini 3+ 使用 `thinking_level`，
  xhigh/max → HIGH。
- provider 只产出回答文本（Anthropic 使用 `text_stream`，Gemini 使用 `chunk.text`，跳过思考内容）。
- 连通性测试始终使用 `thinking="off", max_tokens=16`。
- 上下文预算：`(context_window_k − (max_output_k or 8)) × 1000 − 4000`，1 个字符 ≈ 1 个 token，下限 1000；
  未设置 → 使用全局默认值。

### 4. 校验与错误矩阵
| 输入 | 结果 |
|---|---|
| `context_window_k` ∉ 1..2000、`max_output_k` ∉ 1..256、未知等级 | 422 |
| 创建时 `max_output_k ≥ context_window_k` | 422 |
| PATCH 后合并的值违反该规则 | 400 `最大输出必须小于上下文大小` |
| `/models` provider 报错 / 超时 / 私有 URL | 400，附中文 detail |
| `/models` 使用其他用户的 `config_id` | 404 |

### 5–7. 测试
`backend/tests/test_ai_config_params.py` 覆盖上述所有行以及映射表。错误写法：新增生成调用点时
遗漏 `max_tokens=job.max_tokens, thinking=job.thinking`。

## 代码评审清单

- [ ] 在 `backend/` 中 `uv run ruff check .` 和按上述 SQLite 并行 / PostgreSQL 串行策略执行的完整 pytest 门禁均通过，并如实记录跳过项。
- [ ] `app/api/v1/` 中没有 ORM 查询；新的 service 入口接收 `user_id` 并校验归属（他人资源返回 404）。
- [ ] 人工项目管理员例外仅通过 `get_manageable_project` 及明确的人工子资源入口；AI/任务/日志/私有配置继续严格归属，跨用户记忆保存不排队所有者向量任务，见 [admin-projects.md](./admin-projects.md)。
- [ ] 新增的归属路由已加入 `test_cross_user_isolation`。
- [ ] AI 调用经由 `build_provider(..., allow_private=settings.allow_private_ai_endpoints)`；新 provider 遵守 `follow_redirects`。
- [ ] 后台任务：校验放在 `validate_and_claim` 中（不 commit），运行逻辑在 `build_job`/`run` 中使用独立 session；runner 事件仅限 `delta`/`continue`（仅整章生成）/`done`/`error`。同步 SSE（改写）：校验放在 `prepare_*`，请求 session 在 `sse_response` 之前关闭。
- [ ] 测试中引擎真实运行：用 `Gate` 控制阻塞，`wait_task` / `stream_task` 等待结束，不用长 sleep。
- [ ] AI 生成的字符串按列长度截断；内容变更时重新计算 `word_count`。
- [ ] 错误为带中文 `detail` 的 `AppError` 子类；未经 `describe_error` 处理的 SDK 原始文本不得外露。
- [ ] 普通响应和日志中没有密钥；已审查 Out schema。平台 Key 的本人创建 / reveal 专用响应遵守 open-api.md，列表、编辑及对外读取仍不得含完整 Key。
- [ ] 模型变更附带 Alembic revision；`test_migrations.py` 通过。
- [ ] 测试使用 `tmp_path`、`FakeLLM` 和 `fake_dns`；不访问网络，不使用固定临时路径。

## 视频模型

视频厂商查询与下载须覆盖重定向、私有地址、凭据作用域和流式大小限制。厂商提交成功到厂商编号持久化的间隙须有恢复用例，验证此时不会重复发起付费请求。详见[媒体模型契约](./ai-media-models.md)。

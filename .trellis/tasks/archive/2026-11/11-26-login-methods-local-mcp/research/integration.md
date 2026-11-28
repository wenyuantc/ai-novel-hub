# 账号与本机插件联合验收

2026-11-26 在从 0076 迁移至 0079 的隔离 PostgreSQL 16 库运行两个独立 Uvicorn 进程。部署清单登记仓库示例 `backend/examples/manuscript_stats_mcp.py`，两台服务使用同一目录版本和固定命令。HTTP 请求直接进入现有前后端共用的公共 API，实际启动 stdio 进程。Linux DO 和 GitHub 的外部令牌交换与身份查询使用测试适配器；本地的授权状态、回调、数据库绑定、登录挑战和 Cookie 均走产品实现。

| 交叉场景 | 观测结果 |
| --- | --- |
| 账号与私人插件 | 原作者 ID 1 创建书稿 ID 2，启用目录项 `mystats` 得到私人插件 ID 1，重复启用仍为同一记录。在两个独立客户端分别经 Linux DO、GitHub 回调，第二步之前读取书和私人插件均为 401；分别用两枚恢复码后，两种入口都取得原用户 ID 1、原书 ID 2 和原私人插件 ID 1。 |
| 第二作者 | 独立登录用户不能读取作者的书及私人插件。该用户从同一部署目录启用插件得到自己的私人记录。 |
| 编辑协作者 | 另一独立用户接受该书的编辑邀请后可以读取作品，读取作者私人插件仍返回 404。其协作智能体会话即使提交自己的插件 ID 也收到 403，错误码为 `collaborator_mcp_unavailable`。 |
| 全站开关与多进程 | 原作者通过 A 刷新工具清单，通过 B 试用真实 `count_characters`，输入 `ab cd` 返回 `4`。A 的后台保存关闭全站 MCP 后，B 对已登记 stdio 插件以及该作者独立的远程插件调用均返回 403。恢复原设置后结束测试。 |
| 升级与兼容 | SQLite 和 PostgreSQL 均已完成 0076 → 0077 → 0078 → 0079 升级。旧用户 ID 1 在两库均保留密码登录能力。另在 SQLite 副本删除 ID 900 的最后一条远程插件后升级 0079，再建远程记录得到 ID 901，验证已删除记录的自增高水位得以保留。 |

截至 2026-11-26，两家第三方平台的真实账户授权和外部服务回包仍待测试应用验收；后续确认见下方收尾记录。此处远程插件验证全站关闭时的拒绝行为；本机示例的真实进程通过标准输入输出完成了调用。登录页面、密码／两步登录、人工恢复审计的独立证据见[登录子任务验收](../../11-26-oauth-two-step-login/research/verification.md)。

## 2026-11-28 收尾核对

2026-11-27 的提交 `7e17c0226623fcd6bcbd114838997d6c65d4aaec`（`chore(todos): 完成 Linux DO 和 GitHub 登录验收`）已将 TODO #32 的两家真实应用验收标记完成，提交说明确认两家真实授权测试通过。本次沿用该验收确认，不将 11 月 26 日的测试适配器记录改写为真实平台网络证据，也未重新进行第三方授权。两个子任务均已归档；原有两库、双进程、真实 stdio 与进程回收证据保留。

### 独立配置回退补验

隔离 SQLite + ASGI 环境分别对 GitHub、Linux DO 执行两例补验，均通过（6.03 秒）。OAuth 外部身份仍使用测试适配器，stdio 使用真实子进程。

- 清空对应平台凭据与回调配置后，入口列表隐藏该平台，开始授权返回 400，未完成回调返回错误；原账号密码登录和真实字符计数调用仍成功（`ab cd` → `4`）。
- 清空本机目录配置后，目录为空，已有本机调用返回 400；恢复 OAuth 配置后仍登录原用户，远程插件配置可读取。恢复目录后真实 stdio 调用再次成功。
- 后台关闭全站 MCP 后，本机与远程调用均返回 403，原登录会话仍有效。

此补验验证独立配置拒绝、恢复与全站开关，不代表重新执行生产部署、两库迁移或真实远程服务调用。原 PostgreSQL 双进程、远程兼容和迁移证据沿用前述记录。补验脚本保存在 [test_independent_switches.py](test_independent_switches.py)，以 backend 的 conftest 与 asyncio auto 模式运行。

本轮回归共 24 项通过，三条命令退出码均为 0（在 `backend/` 执行）：

```sh
env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 .venv/bin/pytest -q tests/test_oauth.py tests/test_mcp_settings_gate.py tests/test_managed_stdio_workflow.py
# 20 passed in 16.65s
env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 .venv/bin/pytest -q tests/test_mcp_catalog.py
# 2 passed in 2.47s
env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 PYTHONPATH=. .venv/bin/pytest -c pyproject.toml -p tests.conftest -q ../.trellis/tasks/archive/2026-11/11-26-login-methods-local-mcp/research/test_independent_switches.py
# 2 passed in 6.03s；原运行脚本位于 /tmp/test_login_mcp_closeout_20261128.py，内容相同
```

补验启动出现 dotenv 第 19 行解析警告及前端静态目录未找到提示，未影响上述 API 检查。此次仅做收尾定向验证，未重跑全量套件；历史全量结果见 [后端回归](backend-regression.md)。未发现需要新增到 spec 的产品契约。

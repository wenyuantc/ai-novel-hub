# 全量门禁中两项 Agent 等待超时的独立复验

2026-11-28，在当前短剧媒体工作区复验；未修改产品、测试、8 秒等待上限或跳过条件。

首轮全量日志 `/tmp/ainovel-short-drama-media-final-backend.log` 中，
`test_agent_revocation_e4ie.py::test_paused_without_pending_changes_fails_and_keeps_executed_effects`
的 `model_off`、`reinvite` 两例均在 `_paused_turn` 的 `wait_task(..., within=8.0)` 超时。
最后读到的任务状态为 `running`，阶段为 `调用工具：update_project`。此时测试尚未执行撤权步骤，
日志没有给出导致任务未能在截止时间前暂停的具体原因。

用原测试节点串行运行两轮，再按项目全量门禁相同的 `-n 4 --dist loadfile` 单独运行一轮：

| 轮次 | 参数 | 原始结果 | model_off 调用耗时 | reinvite 调用耗时 |
| --- | --- | --- | --- | --- |
| 1 | `-n 0 -q --durations=2` | `2 passed in 4.62s` | 2.02s | 1.77s |
| 2 | `-n 0 -q --durations=2` | `2 passed in 4.74s` | 2.16s | 1.77s |
| 3 | `-n 4 --dist loadfile -q --durations=2` | `2 passed in 9.79s` | 1.93s | 1.74s |

完整命令的两个节点均为：

```sh
'tests/test_agent_revocation_e4ie.py::test_paused_without_pending_changes_fails_and_keeps_executed_effects[model_off]'
'tests/test_agent_revocation_e4ie.py::test_paused_without_pending_changes_fails_and_keeps_executed_effects[reinvite]'
```

环境前缀为 `env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest`。
第二、三轮输出分别保存在 `/tmp/ainovel-media-agent-timeout-repro-round2.log` 和
`/tmp/ainovel-media-agent-timeout-repro-round3-n4.log`。

三轮隔离复验未重现原失败；这证明当前代码可在原有等待限制内完成这两个场景，尚不能单独证明
首轮失败由同时进行的 Docker 构建、前端测试或其他资源竞争引起，也不能排除整文件执行顺序的影响。
因此不据此调整超时或测试断言；最终结论仍以修正其他明确失败后、仅运行后端的完整门禁为准。

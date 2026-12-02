"""社区插件审计的动作、目标配对和最小安全摘要契约。"""

import json

import pytest
from pydantic import ValidationError

from app.models import User
from app.schemas.audit import AuditLogFilters, AuditSummary
from app.services.audit_writer import AuditOperation
from tests.helpers import register

ACTION_TARGETS = [
    ("community_plugin.source_create", "community_plugin_source"),
    ("community_plugin.source_update", "community_plugin_source"),
    ("community_plugin.source_delete", "community_plugin_source"),
    ("community_plugin.install", "community_plugin"),
    ("community_plugin.update", "community_plugin"),
    ("community_plugin.uninstall", "community_plugin"),
    ("community_plugin.enable", "community_plugin"),
    ("community_plugin.disable", "community_plugin"),
]


@pytest.mark.parametrize(("action", "target_type"), ACTION_TARGETS)
async def test_community_actions_write_and_read_with_filters(app, make_client, action, target_type):
    client = make_client()
    actor = await register(client, "plugin_manager")
    async with app.state.sessionmaker() as db:
        user = await db.get(User, actor["id"])
        user.is_admin = True
        await db.commit()
        async with AuditOperation(db, user, action, target_type) as audit:
            audit.values["target_label"] = "社区插件测试目标"
            audit.summary.affected_count = 1
            await audit.commit()
            log_id = audit.row.id

    filters = AuditLogFilters(action=action, target_type=target_type)
    response = await client.get("/api/v1/admin/audit-logs", params=filters.model_dump(exclude_none=True))
    assert response.status_code == 200, response.text
    assert response.json()["total"] == 1
    assert response.json()["items"][0]["action"] == action
    assert response.json()["items"][0]["target_type"] == target_type
    detail = await client.get(f"/api/v1/admin/audit-logs/{log_id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["summary"]["affected_count"] == 1
    assert "plugin_settings_changes" not in audit.row.summary


@pytest.mark.parametrize(("action", "target_type"), ACTION_TARGETS)
def test_community_actions_reject_mismatched_targets(action, target_type):
    wrong_type = "community_plugin" if target_type == "community_plugin_source" else "community_plugin_source"
    for target in (wrong_type, "feature_plugin", "user"):
        audit = AuditOperation(None, 1, action, target)
        with pytest.raises(ValueError, match="社区插件.*目标"):
            audit._event("success")


@pytest.mark.parametrize("target_type", ["community_plugin", "community_plugin_source"])
def test_community_targets_reject_other_actions(target_type):
    audit = AuditOperation(None, 1, "feature_plugin.enable", target_type)
    with pytest.raises(ValueError, match="社区插件.*目标"):
        audit._event("success")


@pytest.mark.parametrize("target_type", ["community_plugin", "community_plugin_source", "user"])
def test_unknown_community_action_cannot_bypass_target_checks(target_type):
    audit = AuditOperation(None, 1, "community_plugin.unknown", target_type)
    with pytest.raises(ValueError, match="社区插件.*目标"):
        audit._event("success")


@pytest.mark.parametrize("field", ["token", "token_encrypted", "github_token", "repo", "manifest_json", "body"])
def test_community_summary_rejects_credentials_and_free_text(field):
    with pytest.raises(ValidationError):
        AuditSummary.model_validate({field: "ghp_secret-must-not-be-recorded"})


def test_community_summary_is_bounded_and_rejects_unrelated_fields():
    with pytest.raises(ValidationError):
        AuditSummary(changed_fields=["token"])
    with pytest.raises(ValidationError):
        AuditSummary(affected_ids=list(range(101)))
    audit = AuditOperation(None, 1, "community_plugin.install", "community_plugin")
    audit.summary = AuditSummary(changed_fields=["name"], affected_count=2, affected_ids=[1, 2])
    assert audit._event("success").summary["affected_ids"] == [1, 2]
    # 不让本动作借用其他模块的摘要字段开辟额外载荷通道。
    audit.summary = AuditSummary(chapter_count=1)
    with pytest.raises(ValueError, match="社区插件.*摘要"):
        audit._event("success")
    audit.summary = AuditSummary(plugin_settings_changes=[{
        "key": "token", "before": "ghp_secret-before", "after": "ghp_secret-after", "reset_to_default": False,
    }])
    with pytest.raises(ValueError):
        audit._event("success")


def test_community_failure_summary_cannot_include_uncommitted_values():
    audit = AuditOperation(None, 1, "community_plugin.update", "community_plugin")
    audit.summary = AuditSummary(changed_fields=["name"], affected_count=1)
    failure = audit._failure_event(RuntimeError("ghp_secret-must-not-be-recorded"))
    assert failure.result == "failure"
    assert failure.summary["changed_fields"] == []
    assert failure.summary["affected_count"] is None
    assert "ghp_secret" not in json.dumps(failure.summary)
    assert failure.error_message == "操作因系统错误失败"

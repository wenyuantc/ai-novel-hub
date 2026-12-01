"""声明式插件设置的权限、原子更新、版本与共享数据库读取契约。"""

import asyncio
import multiprocessing
from dataclasses import replace
from datetime import UTC, datetime

import pytest
from fastapi import APIRouter
from pydantic import ValidationError
from sqlalchemy import select

from app.main import create_app
from app.models import AdminAuditLog, FeaturePluginSetting
from app.plugins.manifest import PluginManifest
from app.plugins.registry import PluginRegistry, use_registry
from app.plugins.settings import defaults_of, get_values, merge_effective
from app.plugins.settings_schema import (
    PluginSettingField,
    PluginSettingGroup,
    PluginSettingOption,
    PluginSettingsSchema,
)
from app.schemas.audit import AuditSummary
from app.services.audit_writer import AuditOperation
from tests.conftest import _new_client
from tests.helpers import make_settings, register
from tests.plugins.sample_plugin import SAMPLE
from tests.rbac_helpers import assign_roles, create_role


def _cross(values):
    return "下限不能高于上限" if values["minimum"] > values["maximum"] else None


GROUP = PluginSettingGroup("limits", "限额", "即时生效")
MINIMUM = PluginSettingField("minimum", "limits", "下限", "至少", "integer", 2, min_value=0, max_value=20)
MAXIMUM = replace(MINIMUM, key="maximum", label="上限", default=10)
PRIVATE = PluginSettingField("private", "limits", "内部开关", "仅管理端", "boolean", False, public=False)
TEXT = PluginSettingField("title", "limits", "标题", "短文本", "string", "默认", max_length=20)
SELECT = PluginSettingField(
    "mode", "limits", "模式", "枚举", "select", "a",
    options=(PluginSettingOption("a", "甲"), PluginSettingOption("b", "乙")),
)
SCHEMA = PluginSettingsSchema((GROUP,), (MINIMUM, MAXIMUM, PRIVATE, TEXT, SELECT), _cross)
WITH_SETTINGS = replace(SAMPLE, settings_schema=SCHEMA)
BARE = PluginManifest("bare", "无设置插件", "空设置", "1")
ADMIN = "/api/v1/admin/plugins/example/settings"
PUBLIC = "/api/v1/plugins/example/settings"


@pytest.fixture
def settings_overrides(monkeypatch):
    monkeypatch.setattr("app.plugins.builtins.REGISTERED", (WITH_SETTINGS, BARE))
    return {}


async def _save(admin, revision=0, **changes):
    return await admin.patch(ADMIN, json={"revision": revision, "changes": changes})


def _items(response):
    return {item["key"]: item for item in response.json()["items"]}


@pytest.mark.parametrize("schema", [
    replace(SCHEMA, groups=()),
    replace(SCHEMA, fields=()),
    replace(SCHEMA, groups=(GROUP, GROUP)),
    replace(SCHEMA, groups=(replace(GROUP, key="Bad"),)),
    replace(SCHEMA, fields=(MINIMUM, MINIMUM)),
    replace(SCHEMA, fields=(replace(MINIMUM, key="Bad"),)),
    replace(SCHEMA, fields=(replace(MINIMUM, group="missing"),)),
    replace(SCHEMA, fields=(replace(MINIMUM, default=True),)),
    replace(SCHEMA, fields=(replace(MINIMUM, min_value=True),)),
    replace(SCHEMA, fields=(replace(MINIMUM, max_value=1),)),
    replace(SCHEMA, fields=(replace(PRIVATE, default=1),)),
    replace(SCHEMA, fields=(replace(TEXT, max_length=1),)),
    replace(SCHEMA, fields=(replace(TEXT, max_length=True),)),
    replace(SCHEMA, fields=(replace(SELECT, options=()),)),
    replace(SCHEMA, fields=(replace(SELECT, options=(SELECT.options[0], SELECT.options[0])),)),
    replace(SCHEMA, fields=(replace(SELECT, default="missing"),)),
    replace(SCHEMA, validator=lambda _: "默认配置非法"),
])
def test_registry_rejects_invalid_settings(schema):
    with pytest.raises(ValueError):
        PluginRegistry((replace(SAMPLE, settings_schema=schema),))


def test_registry_runs_default_validator_and_reserves_settings_route():
    seen = []
    schema = replace(SCHEMA, validator=lambda defaults: seen.append(defaults.copy()))
    PluginRegistry((replace(SAMPLE, settings_schema=schema),))
    assert seen == [defaults_of(SCHEMA)]
    for path in ("/settings", "/settings/"):
        router = APIRouter(prefix="/plugins/example")

        async def read():
            return {}

        router.get(path)(read)
        with pytest.raises(ValueError, match="框架设置"):
            PluginRegistry((replace(SAMPLE, routers=(router,)),))


def test_upgrade_residue_is_ignored_and_invalid_combinations_fall_back():
    values, clean = merge_effective(SCHEMA, {"unknown": 3, "minimum": True, "maximum": 11, "private": "yes"})
    assert values == {**defaults_of(SCHEMA), "maximum": 11}
    assert clean == {"maximum": 11}
    assert merge_effective(SCHEMA, {"minimum": 15}) == (defaults_of(SCHEMA), {})
    assert merge_effective(SCHEMA, ["not an object"]) == (defaults_of(SCHEMA), {})


async def test_admin_schema_sparse_overrides_noop_reset_and_audit(app, system_admin):
    listing = await system_admin.get("/api/v1/admin/plugins")
    assert [item["has_settings"] for item in listing.json()["items"]] == [True, False]
    initial = await system_admin.get(ADMIN)
    assert initial.status_code == 200 and initial.headers["cache-control"] == "no-store"
    assert initial.json()["revision"] == 0 and initial.json()["updated_at"] is None
    assert initial.json()["groups"] == [{"key": "limits", "label": "限额", "description": "即时生效"}]
    assert _items(initial)["minimum"]["default_value"] == 2
    assert not _items(initial)["minimum"]["overridden"]
    assert (await _save(system_admin)).json() == initial.json()
    assert (await _save(system_admin, minimum=2)).json() == initial.json()
    saved = await _save(system_admin, minimum=3, maximum=12, private=True, title="新标题", mode="b")
    assert saved.status_code == 200 and saved.headers["cache-control"] == "no-store"
    assert saved.json()["revision"] == 1 and saved.json()["updated_at"].endswith("Z")
    assert _items(saved)["minimum"]["value"] == 3 and _items(saved)["private"]["value"] is True
    assert (await _save(system_admin, 1, minimum=3)).json() == saved.json()
    stale = await _save(system_admin, maximum=13)
    assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
    restored = await _save(system_admin, 1, minimum=None, private=False)
    assert restored.status_code == 200 and restored.json()["revision"] == 2
    assert _items(restored)["minimum"]["value"] == 2 and not _items(restored)["minimum"]["overridden"]
    async with app.state.sessionmaker() as db:
        row = await db.get(FeaturePluginSetting, "example")
        assert row.values == {"maximum": 12, "title": "新标题", "mode": "b"}
        logs = list(await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action == "feature_plugin.settings_update",
        ).order_by(AdminAuditLog.id)))
        assert len(logs) == 2 and row.last_operation_id == logs[-1].operation_id
        assert all(log.result == "success" and log.target_label == "示例" for log in logs)
        assert logs[-1].summary["plugin_settings_changes"] == [
            {"key": "minimum", "before": 3, "after": 2, "reset_to_default": True},
            {"key": "private", "before": True, "after": False, "reset_to_default": True},
        ]
    # 设置写入不需要启用，也不会影响独立的启停版本。
    assert (await system_admin.get("/api/v1/admin/plugins")).json()["items"][0]["revision"] == 0


@pytest.mark.parametrize("changes", [
    {"minimum": True}, {"minimum": "3"}, {"minimum": 1.5}, {"minimum": -1}, {"minimum": 21},
    {"private": 1}, {"title": "x" * 21}, {"mode": "unknown"}, {"unknown": 1}, {"minimum": 15},
    {"maximum": 12, "minimum": False},
])
async def test_invalid_batch_has_no_partial_writes(app, system_admin, changes):
    response = await system_admin.patch(ADMIN, json={"revision": 0, "changes": changes})
    assert response.status_code in (400, 422), response.text
    assert response.headers["cache-control"] == "no-store"
    assert (await system_admin.get(ADMIN)).json()["revision"] == 0
    async with app.state.sessionmaker() as db:
        assert await db.get(FeaturePluginSetting, "example") is None
        assert await db.scalar(select(AdminAuditLog.id).where(
            AdminAuditLog.action == "feature_plugin.settings_update",
        )) is None


async def test_permissions_public_isolation_disabled_and_unknown(client, system_admin):
    anonymous = await client.get(PUBLIC)
    assert anonymous.status_code == 401 and anonymous.headers["cache-control"] == "no-store"
    user = await register(client)
    assert (await client.get(ADMIN)).status_code == 403
    role = await create_role(system_admin, "插件设置只读", ["plugins.read"])
    await assign_roles(system_admin, user["id"], [role["id"]])
    assert (await client.get(ADMIN)).status_code == 200
    assert (await _save(client, minimum=3)).status_code == 403
    disabled = await client.get(PUBLIC)
    assert disabled.status_code == 403 and disabled.json()["code"] == "plugin_disabled"
    assert disabled.headers["cache-control"] == "no-store"
    missing = await client.get("/api/v1/plugins/missing/settings")
    assert missing.status_code == 404 and missing.headers["cache-control"] == "no-store"
    unsupported = await system_admin.get("/api/v1/admin/plugins/bare/settings")
    assert unsupported.status_code == 404 and unsupported.json()["code"] == "plugin_settings_not_supported"
    assert (await system_admin.patch("/api/v1/admin/plugins/bare/settings", json={
        "revision": 0, "changes": {},
    })).status_code == 404
    assert (await _save(system_admin, minimum=3, private=True)).status_code == 200
    enabled = await system_admin.patch("/api/v1/admin/plugins/example", json={"revision": 0, "enabled": True})
    assert enabled.status_code == 200 and enabled.headers["cache-control"] == "no-store"
    public = await client.get(PUBLIC)
    assert public.status_code == 200 and public.headers["cache-control"] == "no-store"
    assert public.json() == {"plugin_id": "example", "revision": 1, "values": {
        "minimum": 3, "maximum": 10, "title": "默认", "mode": "a",
    }}
    assert (await system_admin.patch("/api/v1/admin/plugins/bare", json={
        "revision": 0, "enabled": True,
    })).status_code == 200
    assert (await client.get("/api/v1/plugins/bare/settings")).json() == {
        "plugin_id": "bare", "revision": 0, "values": {},
    }
    assert (await system_admin.patch("/api/v1/admin/plugins/example", json={
        "revision": 1, "enabled": False,
    })).status_code == 200
    assert (await system_admin.get(ADMIN)).json()["revision"] == 1


async def test_concurrent_first_write_and_audit_failure_rolls_back(app, client, system_admin, monkeypatch):
    user = await register(client, "插件参数管理员")
    role = await create_role(system_admin, "配置插件", ["plugins.read", "plugins.update"])
    await assign_roles(system_admin, user["id"], [role["id"]])
    results = await asyncio.gather(_save(system_admin, minimum=3), _save(client, minimum=4))
    assert sorted(result.status_code for result in results) == [200, 409]
    baseline = await system_admin.get(ADMIN)
    event = AuditOperation._event

    def fail(self, result, **kwargs):
        if self.values["action"] == "feature_plugin.settings_update" and result == "success":
            raise RuntimeError("模拟审计错误")
        return event(self, result, **kwargs)

    monkeypatch.setattr(AuditOperation, "_event", fail)
    assert (await _save(system_admin, 1, maximum=19)).status_code == 500
    assert (await system_admin.get(ADMIN)).json() == baseline.json()
    async with app.state.sessionmaker() as db:
        logs = list(await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action == "feature_plugin.settings_update",
        ).order_by(AdminAuditLog.id)))
        assert [log.result for log in logs] == ["success", "failure"]
        assert logs[-1].summary.get("plugin_settings_changes", []) == []


async def test_reads_refresh_even_when_identity_map_holds_old_row(app, system_admin):
    assert (await _save(system_admin, minimum=3)).status_code == 200
    with use_registry(app.state.feature_plugins):
        async with app.state.sessionmaker() as db:
            row = await db.get(FeaturePluginSetting, "example")
            assert row.values == {"minimum": 3}
            assert (await _save(system_admin, 1, minimum=4)).status_code == 200
            assert (await get_values(db, "example"))["minimum"] == 4
            assert row.values == {"minimum": 4}


async def test_invalid_persisted_overrides_do_not_break_read_or_noop(app, system_admin):
    async with app.state.sessionmaker() as db:
        db.add(FeaturePluginSetting(
            plugin_id="example", values={"minimum": True, "removed": 3}, revision=1, updated_at=datetime.now(UTC),
        ))
        await db.commit()
    loaded = await system_admin.get(ADMIN)
    assert loaded.status_code == 200 and _items(loaded)["minimum"]["value"] == 2
    assert (await _save(system_admin, 1)).json() == loaded.json()
    assert (await _save(system_admin, 1, maximum=12)).json()["revision"] == 2
    async with app.state.sessionmaker() as db:
        assert (await db.get(FeaturePluginSetting, "example")).values == {"maximum": 12}


def test_plugin_audit_summary_is_bounded_and_action_specific():
    for change in ({"key": "Bad", "before": 1, "after": 2, "reset_to_default": False},
                   {"key": "minimum", "before": 1.2, "after": 2, "reset_to_default": False},
                   {"key": "minimum", "before": 1, "after": "x" * 2001, "reset_to_default": False}):
        with pytest.raises(ValidationError):
            AuditSummary(plugin_settings_changes=[change])
    audit = AuditOperation(None, None, "feature_plugin.enable", "feature_plugin")
    audit.summary = AuditSummary(plugin_settings_changes=[{
        "key": "minimum", "before": 1, "after": 2, "reset_to_default": False,
    }])
    with pytest.raises(ValueError, match="插件设置变更"):
        audit._event("success")
    audit.summary = AuditSummary()
    assert "plugin_settings_changes" not in audit._event("success").summary


def _settings_peer(tmp_path, cookies, pipe):
    async def serve():
        application = create_app(make_settings(tmp_path), extra_plugins=(WITH_SETTINGS,), start_task_engine=False)
        try:
            async with _new_client(application) as client:
                client.cookies.update(cookies)
                while await asyncio.to_thread(pipe.recv):
                    response = await client.get(PUBLIC)
                    pipe.send((response.status_code, response.json()))
        finally:
            await application.state.engine.dispose()

    try:
        asyncio.run(serve())
    finally:
        pipe.close()


async def test_next_http_request_in_another_process_sees_saved_values(tmp_path, system_admin):
    assert (await system_admin.patch("/api/v1/admin/plugins/example", json={
        "revision": 0, "enabled": True,
    })).status_code == 200
    context = multiprocessing.get_context("spawn")
    parent, child = context.Pipe()
    peer = context.Process(target=_settings_peer, args=(tmp_path, dict(system_admin.cookies), child))
    peer.start()
    child.close()

    async def probe():
        parent.send(True)
        assert await asyncio.to_thread(parent.poll, 30), "对端没有返回插件设置"
        return parent.recv()

    try:
        status, data = await probe()
        assert status == 200 and data["revision"] == 0, data
        assert (await _save(system_admin, minimum=4)).status_code == 200
        status, data = await probe()
        assert status == 200 and data["values"]["minimum"] == 4 and data["revision"] == 1
        assert (await _save(system_admin, 1, minimum=None)).status_code == 200
        status, data = await probe()
        assert status == 200 and data["values"]["minimum"] == 2 and data["revision"] == 2
        parent.send(False)
        await asyncio.to_thread(peer.join, 10)
        assert peer.exitcode == 0
    finally:
        if peer.is_alive():
            peer.kill()
            await asyncio.to_thread(peer.join)
        parent.close()
        peer.close()


async def test_internal_reads_resolve_application_registry_without_overriding_empty_context(app, system_admin):
    from app.core.errors import NotFoundError
    from app.plugins.registry import EMPTY

    assert (await _save(system_admin, minimum=4)).status_code == 200
    async with app.state.sessionmaker() as db:
        # 普通服务调用未进入 HTTP/后台任务的 ContextVar，仍读取本应用的真实持久覆盖。
        assert (await get_values(db, "example"))["minimum"] == 4
        with use_registry(EMPTY), pytest.raises(NotFoundError):
            await get_values(db, "example")
        db.info.pop("feature_plugins")
        with pytest.raises(NotFoundError):
            await get_values(db, "example")
        with use_registry(app.state.feature_plugins):
            assert (await get_values(db, "example"))["minimum"] == 4

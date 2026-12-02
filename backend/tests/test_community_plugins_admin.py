"""社区插件 Slice 2：离线管理闭环、清单/归档安全与 GitHub 出站边界。"""

import asyncio
import hashlib
import io
import json
import stat
import zipfile
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, get_args

import httpx
import pytest
from sqlalchemy import select

from app.ai import endpoint_guard
from app.community_plugins.archive import publish_archive, remove_plugin_directory
from app.community_plugins.github_client import GitHubArchive, HttpGitHubClient
from app.community_plugins.manifest import parse_plugin_manifest, parse_registry
from app.core.errors import AppError
from app.main import create_app
from app.models import AdminAuditLog, CommunityPlugin, CommunityPluginKv, CommunityPluginSource, FeaturePluginSetting
from app.schemas.audit import AuditField, AuditSummary
from app.services.audit_writer import AuditOperation
from tests.helpers import make_settings, register
from tests.rbac_helpers import assign_roles, create_role

URL = "/api/v1/admin/community-plugins"
PLUGIN_ID = "rhythm_test"
SECRET = "ghp_community-test-token-never-echo"
COMMIT = "a" * 40
SETTINGS_SCHEMA = {
    "groups": [{"key": "general", "label": "通用", "description": "插件参数"}],
    "fields": [
        {
            "key": "words", "group": "general", "label": "字数", "description": "目标字数",
            "value_type": "integer", "default": 3000, "min_value": 500, "max_value": 10000, "public": True,
        },
        {
            "key": "private_flag", "group": "general", "label": "内部开关", "description": "不公开",
            "value_type": "boolean", "default": False, "public": False,
        },
    ],
}


def _manifest(plugin_id=PLUGIN_ID, version="1.0.0", **changes):
    data = {
        "schema_version": 1, "id": plugin_id, "name": "节奏测试", "description": "离线社区插件",
        "version": version, "author": "community", "homepage": "https://github.com/owner/plugin",
        "runtime": "sandbox_iframe", "entry": "index.html", "remote": None,
        "pages": {
            "global": [],
            "project": [{
                "path": f"{plugin_id}/dashboard", "entry": "index.html",
                "nav": {"group": "社区扩展", "label": "节奏", "icon": "chart"},
            }],
        },
        "permissions": ["chapters:read", "settings:read", "kv:read", "kv:write"],
        "csp_connect_src": [], "settings_schema": deepcopy(SETTINGS_SCHEMA),
    }
    data.update(changes)
    return data


def _zip(entries, *, compression=zipfile.ZIP_DEFLATED):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=compression) as archive:
        for name, value in entries:
            archive.writestr(name, value)
    return output.getvalue()


def _package(plugin_id=PLUGIN_ID, version="1.0.0", *, prefix="", manifest=None, extra=()):
    data = manifest if manifest is not None else _manifest(plugin_id, version)
    return _zip([
        (prefix + "plugin.json", json.dumps(data)),
        (prefix + "index.html", f"<!doctype html><title>{version}</title>"),
        *extra,
    ])


def _registry(package=None, **entry_changes):
    entry = {
        "id": PLUGIN_ID, "name": "节奏测试", "description": "社区插件", "version": "1.0.0",
        "author": "community", "repo": "owner/plugin", "ref": "v1.0.0", "asset_name": "plugin.zip",
        "permissions": ["chapters:read", "settings:read", "kv:read", "kv:write"], "tags": ["分析", "统计"],
    }
    if package is not None:
        entry["sha256"] = hashlib.sha256(package).hexdigest()
    entry.update(entry_changes)
    return {"schema_version": 1, "name": "离线插件市场", "plugins": [entry]}


@dataclass
class FakeGitHub:
    package: bytes = field(default_factory=_package)
    index: dict[str, Any] = field(default_factory=_registry)
    error: Exception | None = None
    calls: list[tuple] = field(default_factory=list)
    reached: asyncio.Event | None = None
    released: asyncio.Event | None = None

    async def _before(self):
        if self.reached is not None:
            self.reached.set()
        if self.released is not None:
            await self.released.wait()
        if self.error is not None:
            raise self.error

    async def fetch_registry(self, repo, branch, index_path, *, token=None):
        self.calls.append(("registry", repo, branch, index_path, token))
        await self._before()
        return deepcopy(self.index)

    async def fetch_plugin_archive(self, repo, ref=None, *, asset_name=None, token=None):
        self.calls.append(("archive", repo, ref, asset_name, token))
        await self._before()
        return GitHubArchive(self.package, ref or "v1.0.0", COMMIT)


@pytest.fixture
def github(app):
    fake = FakeGitHub()
    app.state.community_plugin_github = fake
    return fake


async def _source(admin, **changes):
    body = {"name": "测试市场", "repo": "owner/market", **changes}
    response = await admin.post(URL + "/sources", json=body)
    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


async def _install(admin, **changes):
    response = await admin.post(URL + "/install", json={"github_repo": "owner/plugin", **changes})
    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


async def _row(app):
    async with app.state.sessionmaker() as db:
        row = await db.get(CommunityPlugin, PLUGIN_ID)
        assert row is not None
        return row


def _stored_dir(app, row):
    return Path(app.state.settings.media_dir) / "community_plugins" / row.storage_relpath


async def test_factory_accepts_offline_github_dependency(tmp_path):
    fake = FakeGitHub()
    application = create_app(make_settings(tmp_path), community_plugin_github=fake, start_task_engine=False)
    try:
        assert application.state.community_plugin_github is fake
    finally:
        await application.state.engine.dispose()


async def test_all_management_write_endpoints_require_update_permission(client, system_admin, github):
    source = await _source(system_admin)
    installed = await _install(system_admin)
    user = await register(client)
    operations = [
        ("post", "/sources", {"json": {"name": "新源", "repo": "owner/another"}}),
        ("patch", f"/sources/{source['id']}", {"json": {"revision": source["revision"], "name": "改名"}}),
        ("delete", f"/sources/{source['id']}", {"params": {"revision": source["revision"]}}),
        ("post", f"/sources/{source['id']}/sync", {"json": {"revision": source["revision"]}}),
        ("post", "/install", {"json": {"github_repo": "owner/another"}}),
        ("post", f"/{PLUGIN_ID}/update", {"json": {"revision": installed["revision"]}}),
        ("patch", f"/{PLUGIN_ID}", {"json": {"revision": installed["revision"], "enabled": True}}),
        ("delete", f"/{PLUGIN_ID}", {"params": {"revision": installed["revision"], "purge_data": True}}),
    ]
    for read_only in (False, True):
        if read_only:
            role = await create_role(system_admin, "社区插件只读", ["plugins.read"])
            await assign_roles(system_admin, user["id"], [role["id"]])
        for method, path, kwargs in operations:
            response = await client.request(method, URL + path, **kwargs)
            assert response.status_code == 403, (method, path, response.text)
            assert response.headers["cache-control"] == "no-store"
        expected = 200 if read_only else 403
        assert (await client.get(URL)).status_code == expected
        assert (await client.get(URL + "/sources")).status_code == expected
    assert len(github.calls) == 1  # 拒绝的写入不会触发任何网络请求。


async def test_source_crud_encrypts_preserves_clears_token_and_never_echoes(app, system_admin, github):
    source = await _source(system_admin, token=SECRET)
    source_url = f"{URL}/sources/{source['id']}"
    assert source["has_token"] is True and source["revision"] == 1
    assert "token" not in source and "token_encrypted" not in source
    async with app.state.sessionmaker() as db:
        saved = await db.get(CommunityPluginSource, source["id"])
        encrypted = saved.token_encrypted
        assert encrypted != SECRET and app.state.cipher.decrypt(encrypted) == SECRET
    renamed = await system_admin.patch(source_url, json={"revision": 1, "name": "改过名称"})
    assert renamed.status_code == 200 and renamed.json()["revision"] == 2
    assert renamed.json()["has_token"] is True
    async with app.state.sessionmaker() as db:
        assert (await db.get(CommunityPluginSource, source["id"])).token_encrypted == encrypted
    for revision, token in ((2, ""), (3, SECRET + "-new"), (4, None)):
        response = await system_admin.patch(source_url, json={"revision": revision, "token": token})
        assert response.status_code == 200, response.text
        assert response.json()["revision"] == revision + 1
        assert response.json()["has_token"] is bool(token)
        assert SECRET not in response.text and encrypted not in response.text
    listing = await system_admin.get(URL + "/sources")
    assert listing.status_code == 200 and listing.json()["items"][0]["name"] == "改过名称"
    assert SECRET not in listing.text and encrypted not in listing.text
    stale = await system_admin.patch(source_url, json={"revision": 1, "name": "旧提交"})
    assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
    duplicate = await system_admin.post(URL + "/sources", json={"name": "重复源", "repo": "owner/market"})
    assert duplicate.status_code == 409
    assert (await system_admin.delete(source_url, params={"revision": 4})).status_code == 409
    assert (await system_admin.delete(source_url, params={"revision": 5})).status_code == 204
    assert (await system_admin.get(URL + "/sources")).json()["items"] == []


async def test_source_sync_success_failure_redaction_and_revisions(app, system_admin, github, caplog):
    source = await _source(system_admin, token=SECRET)
    source_url = f"{URL}/sources/{source['id']}"
    synced = await system_admin.post(source_url + "/sync", json={"revision": 1})
    assert synced.status_code == 200, synced.text
    assert synced.json()["revision"] == 2 and synced.json()["last_synced_at"] is not None
    assert synced.json()["cached_index"][0]["id"] == PLUGIN_ID
    assert github.calls[-1] == ("registry", "owner/market", "main", "registry.json", SECRET)
    stale = await system_admin.post(source_url + "/sync", json={"revision": 1})
    assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
    github.error = RuntimeError(f"upstream rejected Authorization: Bearer {SECRET}")
    failed = await system_admin.post(source_url + "/sync", json={"revision": 2})
    assert failed.status_code == 400 and failed.headers["cache-control"] == "no-store"
    listing = await system_admin.get(URL + "/sources")
    current = listing.json()["items"][0]
    assert current["revision"] == 3 and current["last_error"]
    assert current["cached_index"][0]["id"] == PLUGIN_ID
    assert SECRET not in failed.text + listing.text + caplog.text
    async with app.state.sessionmaker() as db:
        logs = list(await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action == "community_plugin.source_update",
        ).order_by(AdminAuditLog.id)))
        assert [log.result for log in logs] == ["success", "failure"]
        assert SECRET not in json.dumps([log.summary for log in logs])
        assert SECRET not in (logs[-1].error_message or "")


async def test_market_install_checks_digest_keeps_source_and_detaches_on_source_delete(app, system_admin, github):
    github.index = _registry(github.package)
    source = await _source(system_admin, token=SECRET)
    synced = await system_admin.post(f"{URL}/sources/{source['id']}/sync", json={"revision": 1})
    assert synced.status_code == 200
    installed = await system_admin.post(URL + "/install", json={
        "source_id": source["id"], "entry_id": PLUGIN_ID, "enable_after_install": True,
    })
    assert installed.status_code == 201, installed.text
    data = installed.json()
    assert data["id"] == PLUGIN_ID and data["enabled"] is True and data["revision"] == 1
    assert data["source_id"] == source["id"] and data["github_ref"] == "v1.0.0"
    assert data["permissions"] == _manifest()["permissions"] and data["has_settings"] is True
    assert SECRET not in installed.text and "token_encrypted" not in installed.text
    assert github.calls[-1] == ("archive", "owner/plugin", "v1.0.0", "plugin.zip", SECRET)
    row = await _row(app)
    assert row.package_sha256 == hashlib.sha256(github.package).hexdigest()
    assert _stored_dir(app, row).joinpath("index.html").is_file()
    removed = await system_admin.delete(f"{URL}/sources/{source['id']}", params={"revision": 2})
    assert removed.status_code == 204
    assert (await _row(app)).source_id is None
    assert len((await system_admin.get(URL)).json()["items"]) == 1


async def test_market_digest_mismatch_or_manifest_identity_rejects_without_publishing(app, system_admin, github):
    source = await _source(system_admin)
    github.index = _registry(sha256="0" * 64)
    assert (await system_admin.post(f"{URL}/sources/{source['id']}/sync", json={"revision": 1})).status_code == 200
    request = {"source_id": source["id"], "entry_id": PLUGIN_ID}
    mismatch = await system_admin.post(URL + "/install", json=request)
    assert mismatch.status_code == 400
    assert (await system_admin.get(URL)).json()["items"] == []
    github.index = _registry()
    github.package = _package("other_plugin")
    assert (await system_admin.post(f"{URL}/sources/{source['id']}/sync", json={"revision": 2})).status_code == 200
    wrong_id = await system_admin.post(URL + "/install", json=request)
    assert wrong_id.status_code == 400
    assert (await system_admin.get(URL)).json()["items"] == []
    root = Path(app.state.settings.media_dir) / "community_plugins"
    assert not list(root.glob("*/*/index.html"))
    async with app.state.sessionmaker() as db:
        failures = list(await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action == "community_plugin.install", AdminAuditLog.result == "failure",
        )))
        assert len(failures) == 2


async def test_direct_install_normalizes_repo_encrypts_token_and_rejects_duplicates(app, system_admin, github):
    installed = await _install(system_admin, github_repo="https://github.com/owner/plugin", token=SECRET)
    assert installed["github_repo"] == "owner/plugin" and installed["enabled"] is False
    assert installed["has_token"] is True
    row = await _row(app)
    assert app.state.cipher.decrypt(row.token_encrypted) == SECRET
    listing = await system_admin.get(URL)
    assert listing.json()["items"][0]["id"] == PLUGIN_ID
    assert SECRET not in listing.text and row.token_encrypted not in listing.text
    assert (await system_admin.post(URL + "/install", json={"github_repo": "owner/plugin"})).status_code == 409
    assert _stored_dir(app, row).joinpath("index.html").is_file()
    github.package = _package("drama")
    conflict = await system_admin.post(URL + "/install", json={"github_repo": "owner/drama"})
    assert conflict.status_code in (400, 409)
    assert (await system_admin.get(URL)).json()["items"][0]["id"] == PLUGIN_ID


async def test_version_update_switching_identity_guard_and_old_directory_cleanup(app, system_admin, github):
    installed = await _install(system_admin, token=SECRET)
    original = await _row(app)
    original_dir = _stored_dir(app, original)
    github.package = _package(version="2.0.0")
    updated = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={
        "revision": installed["revision"], "github_ref": "v2.0.0",
    })
    assert updated.status_code == 200, updated.text
    assert updated.json()["version"] == "2.0.0" and updated.json()["revision"] == 2
    current = await _row(app)
    current_dir = _stored_dir(app, current)
    assert current_dir != original_dir and current_dir.joinpath("index.html").is_file()
    assert not original_dir.exists()
    assert github.calls[-1][-1] == SECRET and current.token_encrypted == original.token_encrypted
    github.package = _package("foreign_plugin", "3.0.0")
    wrong_id = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": 2})
    assert wrong_id.status_code == 400
    assert (await _row(app)).version == "2.0.0" and current_dir.is_dir()
    github.package = _package(version="1.0.0")
    switched = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={
        "revision": 2, "github_ref": "v1.0.0", "token": None,
    })
    assert switched.status_code == 200 and switched.json()["version"] == "1.0.0"
    assert switched.json()["has_token"] is False and not current_dir.exists()
    assert (await _row(app)).token_encrypted is None


async def test_source_bound_update_uses_fresh_catalog_version_checksum_and_token(app, system_admin, github):
    github.index = _registry(github.package)
    source = await _source(system_admin, token=SECRET)
    endpoint = f"{URL}/sources/{source['id']}/sync"
    assert (await system_admin.post(endpoint, json={"revision": 1})).status_code == 200
    installed = await system_admin.post(URL + "/install", json={"source_id": source["id"], "entry_id": PLUGIN_ID})
    assert installed.status_code == 201
    github.package = _package(version="2.0.0")
    github.index = _registry(github.package, version="2.0.0", ref="v2.0.0")
    assert (await system_admin.post(endpoint, json={"revision": 2})).status_code == 200
    updated = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": 1})
    assert updated.status_code == 200, updated.text
    assert updated.json()["version"] == "2.0.0" and updated.json()["github_ref"] == "v2.0.0"
    assert github.calls[-1] == ("archive", "owner/plugin", "v2.0.0", "plugin.zip", SECRET)
    assert (await _row(app)).package_sha256 == hashlib.sha256(github.package).hexdigest()


async def test_same_digest_update_and_failed_update_never_delete_live_directory(app, system_admin, github, monkeypatch):
    await _install(system_admin)
    original_dir = _stored_dir(app, await _row(app))
    updated = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": 1})
    assert updated.status_code == 200, updated.text
    current = await _row(app)
    assert _stored_dir(app, current) == original_dir and original_dir.joinpath("index.html").is_file()
    event = AuditOperation._event

    def fail(self, result, **kwargs):
        if result == "success" and self.values["action"] == "community_plugin.update":
            raise RuntimeError("模拟相同归档更新提交失败")
        return event(self, result, **kwargs)

    monkeypatch.setattr(AuditOperation, "_event", fail)
    failed = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": current.revision})
    assert failed.status_code == 500
    assert original_dir.joinpath("index.html").is_file()
    assert (await _row(app)).revision == current.revision


async def test_enable_disable_stale_revisions_and_strict_request_models(system_admin, github):
    installed = await _install(system_admin)
    endpoint = f"{URL}/{PLUGIN_ID}"
    enabled = await system_admin.patch(endpoint, json={"revision": installed["revision"], "enabled": True})
    assert enabled.status_code == 200 and enabled.json()["revision"] == 2 and enabled.json()["enabled"] is True
    stale = await system_admin.patch(endpoint, json={"revision": 1, "enabled": False})
    assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
    assert (await system_admin.post(endpoint + "/update", json={"revision": 1})).status_code == 409
    assert (await system_admin.delete(endpoint, params={"revision": 1})).status_code == 409
    disabled = await system_admin.patch(endpoint, json={"revision": 2, "enabled": False})
    assert disabled.status_code == 200 and disabled.json()["revision"] == 3
    for body in (
        {"revision": 3, "enabled": "true"}, {"revision": True, "enabled": True},
        {"revision": -1, "enabled": True}, {"revision": 3, "enabled": True, "extra": SECRET},
    ):
        invalid = await system_admin.patch(endpoint, json=body)
        assert invalid.status_code == 422 and invalid.headers["cache-control"] == "no-store"
        assert SECRET not in invalid.text
    for body in (
        {"github_repo": "owner/plugin", "extra": 1},
        {"source_id": 1, "entry_id": PLUGIN_ID, "github_repo": "owner/plugin"},
        {"github_repo": "owner/plugin", "enable_after_install": "yes"},
        {"github_repo": "https://evil.test/owner/plugin"},
    ):
        invalid = await system_admin.post(URL + "/install", json=body)
        assert invalid.status_code == 422, invalid.text
    assert (await system_admin.delete(endpoint)).status_code == 422


async def test_uninstall_retains_data_reinstall_restores_and_explicit_purge_clears(app, system_admin, github):
    installed = await _install(system_admin, enable_after_install=True)
    admin_settings = f"/api/v1/admin/plugins/{PLUGIN_ID}/settings"
    public_settings = f"/api/v1/plugins/{PLUGIN_ID}/settings"
    saved = await system_admin.patch(admin_settings, json={"revision": 0, "changes": {"words": 4500}})
    assert saved.status_code == 200, saved.text
    owner = (await system_admin.get("/api/v1/auth/me")).json()["id"]
    async with app.state.sessionmaker() as db:
        db.add(CommunityPluginKv(
            plugin_id=PLUGIN_ID, scope="user", user_id=owner, project_id=None, key="history",
            value_json={"result": "保留的分析结果"}, size_bytes=50,
        ))
        await db.commit()
    previous_dir = _stored_dir(app, await _row(app))
    removed = await system_admin.delete(f"{URL}/{PLUGIN_ID}", params={"revision": installed["revision"]})
    assert removed.status_code == 204 and not previous_dir.exists()
    assert (await system_admin.get(public_settings)).status_code == 404
    async with app.state.sessionmaker() as db:
        assert await db.get(CommunityPlugin, PLUGIN_ID) is None
        assert (await db.get(FeaturePluginSetting, PLUGIN_ID)).values == {"words": 4500}
        assert await db.scalar(select(CommunityPluginKv.value_json)) == {"result": "保留的分析结果"}
    reinstalled = await _install(system_admin, enable_after_install=True)
    assert (await system_admin.get(public_settings)).json()["values"]["words"] == 4500
    assert (await system_admin.get(admin_settings)).json()["revision"] == 1
    purged = await system_admin.delete(f"{URL}/{PLUGIN_ID}", params={
        "revision": reinstalled["revision"], "purge_data": True,
    })
    assert purged.status_code == 204
    async with app.state.sessionmaker() as db:
        assert await db.get(FeaturePluginSetting, PLUGIN_ID) is None
        assert await db.scalar(select(CommunityPluginKv.id)) is None


async def test_community_settings_admin_runtime_visibility_and_management_audits(app, client, system_admin, github):
    source = await _source(system_admin, token=SECRET)
    assert (await system_admin.patch(f"{URL}/sources/{source['id']}", json={
        "revision": 1, "name": "审计市场",
    })).status_code == 200
    installed = await _install(system_admin)
    await register(client)
    admin_settings = f"/api/v1/admin/plugins/{PLUGIN_ID}/settings"
    public_settings = f"/api/v1/plugins/{PLUGIN_ID}/settings"
    initial = await system_admin.get(admin_settings)
    assert initial.status_code == 200 and initial.json()["revision"] == 0
    assert (await client.get(admin_settings)).status_code == 403
    disabled = await client.get(public_settings)
    assert disabled.status_code == 403 and disabled.json()["code"] == "plugin_disabled"
    saved = await system_admin.patch(admin_settings, json={
        "revision": 0, "changes": {"words": 4000, "private_flag": True},
    })
    assert saved.status_code == 200 and saved.json()["revision"] == 1
    stale = await system_admin.patch(admin_settings, json={"revision": 0, "changes": {"words": 5000}})
    assert stale.status_code == 409
    enabled = await system_admin.patch(f"{URL}/{PLUGIN_ID}", json={"revision": installed["revision"], "enabled": True})
    assert enabled.status_code == 200
    public = await client.get(public_settings)
    assert public.status_code == 200 and public.headers["cache-control"] == "no-store"
    assert public.json() == {"plugin_id": PLUGIN_ID, "revision": 1, "values": {"words": 4000}}
    github.package = _package(version="2.0.0")
    updated = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": 2})
    assert updated.status_code == 200
    assert (await system_admin.patch(f"{URL}/{PLUGIN_ID}", json={"revision": 3, "enabled": False})).status_code == 200
    assert (await client.get(public_settings)).json()["code"] == "plugin_disabled"
    assert (await system_admin.delete(f"{URL}/{PLUGIN_ID}", params={"revision": 4})).status_code == 204
    assert (await system_admin.delete(f"{URL}/sources/{source['id']}", params={"revision": 2})).status_code == 204
    async with app.state.sessionmaker() as db:
        rows = list(await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action.like("community_plugin.%"),
        ).order_by(AdminAuditLog.id)))
        assert [row.action for row in rows] == [
            "community_plugin.source_create", "community_plugin.source_update", "community_plugin.install",
            "community_plugin.enable", "community_plugin.update", "community_plugin.disable",
            "community_plugin.uninstall", "community_plugin.source_delete",
        ]
        allowed = {"changed_fields", "affected_count", "affected_ids", "ids_truncated"}
        for row in rows:
            summary = AuditSummary.model_validate(row.summary, strict=True)
            assert row.result == "success" and set(summary.model_dump(exclude_defaults=True)) <= allowed
            assert set(row.summary.get("changed_fields", [])) <= set(get_args(AuditField))
        assert SECRET not in json.dumps([row.summary for row in rows])
        setting_audit = await db.scalar(select(AdminAuditLog).where(
            AdminAuditLog.action == "feature_plugin.settings_update",
        ))
        assert setting_audit.result == "success" and setting_audit.summary["affected_count"] == 2


async def test_source_network_has_no_write_lock_and_rechecks_revision(system_admin, github):
    source = await _source(system_admin)
    source_url = f"{URL}/sources/{source['id']}"
    github.reached, github.released = asyncio.Event(), asyncio.Event()
    pending = asyncio.create_task(system_admin.post(source_url + "/sync", json={"revision": 1}))
    try:
        await asyncio.wait_for(github.reached.wait(), 5)
        changed = await asyncio.wait_for(system_admin.patch(source_url, json={"revision": 1, "branch": "next"}), 5)
        assert changed.status_code == 200, changed.text
        github.released.set()
        stale = await asyncio.wait_for(pending, 5)
        assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
        current = (await system_admin.get(URL + "/sources")).json()["items"][0]
        assert current["branch"] == "next" and current["revision"] == 2 and current["cached_index"] is None
    finally:
        github.released.set()
        if not pending.done():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)


async def test_update_rechecks_revision_after_download_and_preserves_current_package(app, system_admin, github):
    await _install(system_admin)
    original = await _row(app)
    github.package = _package(version="2.0.0")
    github.reached, github.released = asyncio.Event(), asyncio.Event()
    endpoint = f"{URL}/{PLUGIN_ID}"
    pending = asyncio.create_task(system_admin.post(endpoint + "/update", json={"revision": 1}))
    try:
        await asyncio.wait_for(github.reached.wait(), 5)
        changed = await asyncio.wait_for(system_admin.patch(endpoint, json={"revision": 1, "enabled": True}), 5)
        assert changed.status_code == 200, changed.text
        github.released.set()
        stale = await asyncio.wait_for(pending, 5)
        assert stale.status_code == 409 and stale.json()["code"] == "stale_revision"
        current = await _row(app)
        assert current.version == "1.0.0" and current.enabled is True
        assert _stored_dir(app, original).joinpath("index.html").is_file()
        assert len(list(_stored_dir(app, original).parent.iterdir())) == 1
    finally:
        github.released.set()
        if not pending.done():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)


async def test_update_audit_failure_rolls_back_database_and_new_files(app, system_admin, github, monkeypatch, caplog):
    await _install(system_admin)
    before = await _row(app)
    github.package = _package(version="2.0.0")
    event = AuditOperation._event

    def fail(self, result, **kwargs):
        if result == "success" and self.values["action"] == "community_plugin.update":
            raise RuntimeError(SECRET)
        return event(self, result, **kwargs)

    monkeypatch.setattr(AuditOperation, "_event", fail)
    response = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": 1})
    assert response.status_code == 500 and SECRET not in response.text + caplog.text
    current = await _row(app)
    assert current.version == before.version and current.storage_relpath == before.storage_relpath
    assert _stored_dir(app, current).joinpath("index.html").is_file()
    assert len(list(_stored_dir(app, current).parent.iterdir())) == 1


async def test_install_and_update_upstream_errors_never_echo_credentials(app, system_admin, github, caplog):
    github.error = RuntimeError(f"request failed with token={SECRET}")
    failed = await system_admin.post(URL + "/install", json={"github_repo": "owner/plugin", "token": SECRET})
    assert failed.status_code == 400 and SECRET not in failed.text + caplog.text
    github.error = None
    await _install(system_admin, token=SECRET)
    github.error = RuntimeError(f"request failed with token={SECRET}")
    failed = await system_admin.post(f"{URL}/{PLUGIN_ID}/update", json={"revision": 1})
    assert failed.status_code == 400 and SECRET not in failed.text + caplog.text
    async with app.state.sessionmaker() as db:
        failures = list(await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action.in_(["community_plugin.install", "community_plugin.update"]),
            AdminAuditLog.result == "failure",
        ).order_by(AdminAuditLog.id)))
        assert [row.action for row in failures] == ["community_plugin.install", "community_plugin.update"]
        assert SECRET not in json.dumps([row.summary for row in failures])
        assert all(SECRET not in (row.error_message or "") for row in failures)


async def test_community_plugin_without_settings_still_obeys_enable_guard(system_admin, github):
    github.package = _package(manifest=_manifest(settings_schema=None))
    installed = await _install(system_admin)
    assert installed["has_settings"] is False
    admin = await system_admin.get(f"/api/v1/admin/plugins/{PLUGIN_ID}/settings")
    assert admin.status_code == 404 and admin.json()["code"] == "plugin_settings_not_supported"
    public = f"/api/v1/plugins/{PLUGIN_ID}/settings"
    assert (await system_admin.get(public)).json()["code"] == "plugin_disabled"
    assert (await system_admin.patch(f"{URL}/{PLUGIN_ID}", json={"revision": 1, "enabled": True})).status_code == 200
    assert (await system_admin.get(public)).json() == {"plugin_id": PLUGIN_ID, "revision": 0, "values": {}}


async def test_install_rejects_csp_hostname_resolving_to_private_network(app, system_admin, github, monkeypatch):
    github.package = _package(manifest=_manifest(csp_connect_src=["https://private.example.com"]))

    async def private_dns(host, port):
        assert host == "private.example.com"
        return ["10.0.0.1"]

    monkeypatch.setattr(endpoint_guard, "_resolve", private_dns)
    response = await system_admin.post(URL + "/install", json={"github_repo": "owner/plugin"})
    assert response.status_code == 400, response.text
    assert (await system_admin.get(URL)).json()["items"] == []
    root = Path(app.state.settings.media_dir) / "community_plugins"
    assert not list(root.glob("*/*/index.html"))
    staging = root / ".staging"
    assert not staging.exists() or not list(staging.iterdir())


@pytest.mark.parametrize(("key", "value"), [
    ("schema_version", 2), ("schema_version", True), ("id", "Bad"), ("id", "a"), ("id", "a" * 33),
    ("name", ""), ("name", "x" * 51), ("description", "x" * 301), ("version", ""), ("version", "x" * 33),
    ("author", "x" * 101), ("homepage", "http://example.com"), ("runtime", "python"),
    ("entry", "../index.html"), ("entry", "/index.html"), ("entry", "a\\index.html"),
    ("permissions", ["admin:all"]), ("permissions", ["kv:read", "kv:read"]), ("unknown", "not allowed"),
])
def test_manifest_strict_types_lengths_paths_and_permission_allowlist(key, value):
    with pytest.raises(AppError):
        parse_plugin_manifest(_manifest(**{key: value}))


@pytest.mark.parametrize("remote", [{}, {"url": "https://example.com"}, "", False])
def test_manifest_rejects_any_non_null_remote_with_clear_host_message(remote):
    with pytest.raises(AppError, match="当前宿主版本暂不支持 L3 远程后端插件"):
        parse_plugin_manifest(_manifest(remote=remote))


@pytest.mark.parametrize("origin", [
    "http://example.com", "https://*.example.com", "https://example.com/path", "https://example.com?token=x",
    "https://example.com#fragment", "https://user:pass@example.com", "https://127.0.0.1",
    "https://10.1.2.3", "https://[::1]", "https://localhost", "https://service.local",
    "https://example.com:0", "https://example.com:65536",
])
def test_manifest_rejects_non_public_or_non_origin_csp_destinations(origin):
    with pytest.raises(AppError):
        parse_plugin_manifest(_manifest(csp_connect_src=[origin]))


@pytest.mark.parametrize("path", ["foreign/dashboard", f"{PLUGIN_ID}//dashboard", f"{PLUGIN_ID}/../dashboard"])
def test_manifest_rejects_invalid_page_route(path):
    manifest = _manifest()
    manifest["pages"]["project"][0]["path"] = path
    with pytest.raises(AppError):
        parse_plugin_manifest(manifest)


def test_manifest_defaults_declared_entries_icons_duplicates_and_settings_schema():
    manifest = _manifest(csp_connect_src=["https://api.example.com:8443"])
    manifest.pop("entry")
    parsed = parse_plugin_manifest(json.dumps(manifest).encode())
    assert parsed.entry == "index.html" and parsed.csp_connect_src == ["https://api.example.com:8443"]
    invalid = _manifest()
    invalid["pages"]["project"].append(deepcopy(invalid["pages"]["project"][0]))
    with pytest.raises(AppError):
        parse_plugin_manifest(invalid)
    invalid = _manifest()
    invalid["pages"]["project"][0]["nav"]["icon"] = "untrusted-html"
    with pytest.raises(AppError):
        parse_plugin_manifest(invalid)
    for change in ({"default": True}, {"min_value": 4000}, {"key": "Bad"}, {"unexpected": 1}):
        invalid = _manifest()
        invalid["settings_schema"]["fields"][0].update(change)
        with pytest.raises(AppError):
            parse_plugin_manifest(invalid)


@pytest.mark.parametrize(("key", "value"), [
    ("id", "Bad"), ("name", ""), ("description", "x" * 301), ("version", ""), ("author", "x" * 101),
    ("repo", "https://evil.test/owner/repo"), ("repo", "owner/repo/extra"), ("ref", "../secret"),
    ("asset_name", "../plugin.zip"), ("sha256", "f" * 63), ("sha256", "z" * 64),
    ("permissions", ["admin:all"]), ("tags", [False]), ("unexpected", SECRET),
])
def test_registry_strict_entries(key, value):
    with pytest.raises(AppError):
        parse_registry(_registry(**{key: value}))


def test_registry_rejects_duplicates_overflow_schema_and_unknown_fields():
    valid = _registry(_package())
    assert parse_registry(json.dumps(valid)).plugins[0].id == PLUGIN_ID
    entries = [{**valid["plugins"][0], "id": f"plugin_{number}"} for number in range(201)]
    assert len(parse_registry({**valid, "plugins": entries[:200]}).plugins) == 200
    for invalid in (
        {**valid, "schema_version": True}, {**valid, "extra": 1},
        {**valid, "plugins": valid["plugins"] * 2}, {**valid, "plugins": entries},
    ):
        with pytest.raises(AppError):
            parse_registry(invalid)


@pytest.mark.parametrize("prefix", ["", "repository/", "dist/", "repository/dist/"])
def test_archive_supported_layouts_hash_and_immutable_reuse(tmp_path, prefix):
    raw = _package(prefix=prefix)
    published = publish_archive(raw, tmp_path)
    assert published.package_sha256 == hashlib.sha256(raw).hexdigest()
    assert published.created is True and published.manifest.id == PLUGIN_ID
    directory = tmp_path / "community_plugins" / published.storage_relpath
    assert directory.joinpath("plugin.json").is_file() and directory.joinpath("index.html").is_file()
    assert published.storage_relpath.startswith(PLUGIN_ID + "/1.0.0-")
    assert published.storage_relpath.endswith(published.package_sha256[:12])
    repeated = publish_archive(raw, tmp_path)
    assert repeated.storage_relpath == published.storage_relpath and repeated.created is False
    assert not list((tmp_path / "community_plugins" / ".staging").iterdir())
    remove_plugin_directory(tmp_path, published.storage_relpath)
    assert not directory.exists()


@pytest.mark.parametrize("bad_path", ["../outside", "/absolute", "a/../../outside", "a\\outside", "C:/outside"])
def test_archive_rejects_traversal_paths_without_leaving_files(tmp_path, bad_path):
    package = _package(extra=[(bad_path, "unexpected")])
    with pytest.raises(AppError):
        publish_archive(package, tmp_path)
    assert not (tmp_path / "outside").exists()
    assert not list((tmp_path / "community_plugins").glob("*/*/index.html"))


def test_archive_rejects_symlinks_missing_entry_and_ambiguous_manifests(tmp_path):
    symlink = zipfile.ZipInfo("linked.html")
    symlink.create_system = 3
    symlink.external_attr = (stat.S_IFLNK | 0o777) << 16
    data = _zip([("plugin.json", json.dumps(_manifest())), ("index.html", "ok"), (symlink, "../../secret")])
    with pytest.raises(AppError):
        publish_archive(data, tmp_path)
    manifest = _manifest()
    manifest["pages"]["project"][0]["entry"] = "missing.html"
    with pytest.raises(AppError):
        publish_archive(_package(manifest=manifest), tmp_path)
    ambiguous = _package(extra=[("dist/plugin.json", json.dumps(_manifest())), ("dist/index.html", "other")])
    with pytest.raises(AppError):
        publish_archive(ambiguous, tmp_path)


@pytest.mark.parametrize("limit", ["compressed", "expanded", "files"])
def test_archive_rejects_zip_size_and_count_limits(tmp_path, limit):
    entries = [("plugin.json", json.dumps(_manifest())), ("index.html", "ok")]
    if limit == "compressed":
        raw = _zip([*entries, ("large.bin", b"x" * (20 * 1024 * 1024))], compression=zipfile.ZIP_STORED)
    elif limit == "expanded":
        raw = _zip([*entries, ("large.bin", b"x" * (50 * 1024 * 1024))])
    else:
        raw = _zip([*entries, *((f"file-{number}.txt", "x") for number in range(499))])
    with pytest.raises(AppError):
        publish_archive(raw, tmp_path)
    assert not list((tmp_path / "community_plugins").glob("*/*/index.html"))


def test_archive_removal_enforces_version_directory_boundary_and_rejects_symlink(tmp_path):
    published = publish_archive(_package(), tmp_path)
    root = tmp_path / "community_plugins"
    outside = tmp_path / "outside"
    outside.mkdir()
    outside.joinpath("preserved.txt").write_text("不可删除")
    for path in ("", ".", ".staging", PLUGIN_ID, "../outside", str(outside), f"{PLUGIN_ID}/../../outside"):
        with pytest.raises(AppError):
            remove_plugin_directory(tmp_path, path)
    link = root / PLUGIN_ID / "link"
    link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(AppError):
        remove_plugin_directory(tmp_path, f"{PLUGIN_ID}/link")
    assert outside.joinpath("preserved.txt").read_text() == "不可删除"
    assert (root / published.storage_relpath / "index.html").is_file()


async def test_http_github_release_zip_asset_and_zipball_fallback_are_offline():
    raw = _package()
    calls = []

    def release(request):
        calls.append(request)
        if request.url.path.endswith("/releases/latest"):
            return httpx.Response(200, json={
                "id": 12, "tag_name": "v1.0.0", "target_commitish": COMMIT,
                "assets": [
                    {"name": "other.zip", "browser_download_url": "https://github.com/owner/plugin/wrong.zip"},
                    {"name": "plugin.zip", "browser_download_url": "https://github.com/owner/plugin/package.zip"},
                ],
            })
        if request.url.path == "/owner/plugin/package.zip":
            return httpx.Response(200, content=raw)
        raise AssertionError(str(request.url))

    fetched = await HttpGitHubClient(transport=httpx.MockTransport(release)).fetch_plugin_archive(
        "owner/plugin", asset_name="plugin.zip", token=SECRET,
    )
    assert fetched.data == raw and fetched.resolved_ref == "v1.0.0" and fetched.resolved_sha == COMMIT
    assert len(calls) == 2 and all(request.headers.get("authorization") for request in calls)
    calls.clear()

    def fallback(request):
        calls.append(request)
        if request.url.path.endswith("/releases/tags/main"):
            return httpx.Response(404)
        if request.url.path.endswith("/commits/main"):
            return httpx.Response(200, json={"sha": COMMIT})
        if request.url.path.endswith("/zipball/" + COMMIT):
            return httpx.Response(302, headers={"location": "https://codeload.github.com/owner/plugin/legacy.zip"})
        if request.url.host == "codeload.github.com":
            assert "authorization" not in request.headers
            return httpx.Response(200, content=raw)
        raise AssertionError(str(request.url))

    fetched = await HttpGitHubClient(transport=httpx.MockTransport(fallback)).fetch_plugin_archive(
        "owner/plugin", "main", token=SECRET,
    )
    assert fetched.data == raw and fetched.resolved_ref == "main" and fetched.resolved_sha == COMMIT
    assert len(calls) == 4


async def test_http_github_release_without_zip_falls_back_but_auth_error_does_not():
    raw = _package()
    calls = []

    def transport(request):
        calls.append(request.url.path)
        if request.url.path.endswith("/releases/latest"):
            return httpx.Response(200, json={"tag_name": "v1", "assets": [{"name": "source.tar.gz"}]})
        if request.url.path.endswith("/commits/HEAD"):
            return httpx.Response(200, json={"sha": COMMIT})
        if request.url.path.endswith("/zipball/" + COMMIT):
            return httpx.Response(200, content=raw)
        raise AssertionError(str(request.url))

    fetched = await HttpGitHubClient(transport=httpx.MockTransport(transport)).fetch_plugin_archive("owner/plugin")
    assert fetched.data == raw and fetched.resolved_ref == "HEAD"
    calls.clear()

    def denied(request):
        calls.append(request.url.path)
        return httpx.Response(401, text=SECRET)

    with pytest.raises(AppError) as failure:
        await HttpGitHubClient(transport=httpx.MockTransport(denied)).fetch_plugin_archive("owner/plugin", token=SECRET)
    assert len(calls) == 1 and SECRET not in str(failure.value)


@pytest.mark.parametrize("repo", [
    "https://evil.test/owner/plugin", "https://github.com.evil.test/owner/plugin",
    "https://user:password@github.com/owner/plugin", "http://github.com/owner/plugin", "owner/plugin/extra",
])
async def test_http_github_rejects_invalid_initial_repository_before_network(repo):
    requests = []

    def transport(request):
        requests.append(request)
        return httpx.Response(200, json={})

    with pytest.raises(AppError):
        await HttpGitHubClient(transport=httpx.MockTransport(transport)).fetch_plugin_archive(repo, token=SECRET)
    assert requests == []


@pytest.mark.parametrize("destination", [
    "https://evil.test/leak", "https://github.com.evil.test/leak", "http://github.com/leak",
    "https://127.0.0.1/leak", "https://github.com:8443/leak", "https://user:pass@github.com/leak",
])
async def test_http_github_rejects_unauthorized_redirect_target(destination):
    requests = []

    def transport(request):
        requests.append(request)
        return httpx.Response(302, headers={"location": destination})

    with pytest.raises(AppError) as failure:
        await HttpGitHubClient(transport=httpx.MockTransport(transport)).fetch_registry(
            "owner/market", "main", "registry.json", token=SECRET,
        )
    assert len(requests) == 1 and SECRET not in str(failure.value)


async def test_http_github_cross_host_redirect_drops_authorization_permanently_and_limits_hops():
    calls = []
    urls = ["https://objects.githubusercontent.com/package", "https://raw.githubusercontent.com/again"]

    def transport(request):
        calls.append(request)
        if len(calls) <= len(urls):
            return httpx.Response(302, headers={"location": urls[len(calls) - 1]})
        return httpx.Response(200, json=_registry())

    result = await HttpGitHubClient(transport=httpx.MockTransport(transport)).fetch_registry(
        "owner/market", "main", "registry.json", token=SECRET,
    )
    assert result["plugins"][0]["id"] == PLUGIN_ID
    assert calls[0].headers["authorization"] == "Bearer " + SECRET
    assert all("authorization" not in request.headers for request in calls[1:])
    calls.clear()

    def loop(request):
        calls.append(request)
        return httpx.Response(302, headers={"location": f"https://raw.githubusercontent.com/loop/{len(calls)}"})

    with pytest.raises(AppError):
        await HttpGitHubClient(transport=httpx.MockTransport(loop)).fetch_registry(
            "owner/market", "main", "registry.json", token=SECRET,
        )
    assert len(calls) == 4


async def test_http_github_checks_dns_on_every_redirect_and_redacts_transport_errors(monkeypatch, caplog):
    calls = []
    resolved = []

    async def dns(host, port):
        resolved.append(host)
        return ["127.0.0.1"] if host == "objects.githubusercontent.com" else ["93.184.216.34"]

    monkeypatch.setattr(endpoint_guard, "_resolve", dns)

    def redirect(request):
        calls.append(request)
        return httpx.Response(302, headers={"location": "https://objects.githubusercontent.com/private"})

    with pytest.raises(AppError):
        await HttpGitHubClient(transport=httpx.MockTransport(redirect)).fetch_registry(
            "owner/market", "main", "registry.json", token=SECRET,
        )
    assert len(calls) == 1 and resolved == ["raw.githubusercontent.com", "objects.githubusercontent.com"]

    def broken(request):
        raise httpx.ConnectError(f"Authorization Bearer {SECRET}", request=request)

    with pytest.raises(AppError) as failure:
        await HttpGitHubClient(transport=httpx.MockTransport(broken)).fetch_registry(
            "owner/market", "main", "registry.json", token=SECRET,
        )
    assert SECRET not in str(failure.value) + caplog.text

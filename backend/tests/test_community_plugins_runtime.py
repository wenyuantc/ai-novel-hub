"""社区插件 Slice 3：静态包授权、领域权限、双作用域存储及真实用量链路。"""

import asyncio
import hashlib
import json
import time
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import delete, func, select

from app.ai.providers.base import AIProviderError
from app.community_plugins.manifest import PLUGIN_PERMISSIONS, parse_plugin_manifest
from app.models import AIConfig, AiUsageCall, Chapter, ChapterVersion, CommunityPlugin, CommunityPluginKv, UserQuota
from app.services import ai_usage_storage
from tests.helpers import Gate, create_ai_config, create_project, register
from tests.test_collaboration_cover_ai import _invite

ROOT = "/api/v1/community-plugins"
PLUGIN_ID = "runtime_test"
URL = f"{ROOT}/{PLUGIN_ID}"
HTML = '<!doctype html><script type="module" src="./app.js"></script><link rel="stylesheet" href="./style.css">'
JS = 'export const greeting = "你好";'
CSS = "body { color: rebeccapurple; }"
PUBLIC_FIELDS = {"id", "name", "description", "version", "pages", "permissions", "has_settings"}
DEFAULT_CSP = (
    "default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline' blob:; "
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
    "connect-src 'none'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
)
READ_ACTIONS = (
    ("project.get", "project:read"), ("chapters.list", "chapters:read"), ("chapters.get", "chapters:read"),
    ("characters.list", "characters:read"), ("world.list", "world:read"), ("outlines.list", "outlines:read"),
    ("organizations.list", "organizations:read"), ("relationships.list", "relationships:read"),
)
WRITE_ACTIONS = (
    ("chapters.create", "chapters:write"), ("chapters.update", "chapters:write"),
    ("characters.create", "characters:write"), ("characters.update", "characters:write"),
    ("world.create", "world:write"), ("world.update", "world:write"),
)


def _manifest(plugin_id=PLUGIN_ID, **changes):
    data = {
        "schema_version": 1, "id": plugin_id, "name": "运行时测试", "description": "离线插件",
        "version": "1.0.0", "runtime": "sandbox_iframe", "entry": "index.html",
        "pages": {
            "global": [{"path": f"{plugin_id}/global", "entry": "index.html"}],
            "project": [{"path": f"{plugin_id}/dashboard", "entry": "project.html"}],
        },
        "permissions": sorted(PLUGIN_PERMISSIONS), "csp_connect_src": [],
        "settings_schema": {
            "groups": [{"key": "general", "label": "通用"}],
            "fields": [{
                "key": "words", "group": "general", "label": "字数", "value_type": "integer",
                "default": 3000, "min_value": 500, "max_value": 10000, "public": True,
            }],
        },
    }
    data.update(changes)
    return parse_plugin_manifest(data).model_dump(mode="json", by_alias=True)


async def _install(app, plugin_id=PLUGIN_ID, *, enabled=True, **changes):
    """只预置已通过清单边界的安装状态；运行时请求仍走真实 HTTP/service。"""
    manifest = _manifest(plugin_id, **changes)
    digest = hashlib.sha256(plugin_id.encode()).hexdigest()
    relative = f"{plugin_id}/1.0.0-{digest[:12]}"
    directory = Path(app.state.settings.media_dir) / "community_plugins" / relative
    directory.mkdir(parents=True)
    for name, body in {
        "index.html": HTML, "project.html": "<!doctype html><title>作品页</title>", "app.js": JS, "style.css": CSS,
    }.items():
        (directory / name).write_text(body, encoding="utf-8")
    async with app.state.sessionmaker() as db:
        db.add(CommunityPlugin(
            plugin_id=plugin_id, name=manifest["name"], description=manifest["description"],
            version=manifest["version"],
            github_repo="owner/plugin", github_ref="v1.0.0", package_sha256=digest,
            token_encrypted=app.state.cipher.encrypt("ghp_never_public"), manifest_json=manifest,
            storage_relpath=relative, enabled=enabled, revision=1,
        ))
        await db.commit()
    return directory


async def _change_plugin(app, **changes):
    async with app.state.sessionmaker() as db:
        plugin = await db.get(CommunityPlugin, PLUGIN_ID)
        for key, value in changes.items():
            setattr(plugin, key, value)
        await db.commit()


async def _permissions(app, permissions):
    async with app.state.sessionmaker() as db:
        plugin = await db.get(CommunityPlugin, PLUGIN_ID)
        manifest = deepcopy(plugin.manifest_json)
        manifest["permissions"] = permissions
        plugin.manifest_json = manifest
        await db.commit()


def _no_store(response):
    assert response.headers["cache-control"] == "no-store"


async def _launch(client, **body):
    response = await client.post(URL + "/launch", json=body)
    assert response.status_code == 200, response.text
    _no_store(response)
    return response.json()


async def _host(client, project_id, action, *, write=False, **params):
    response = await client.post(URL + ("/host/write" if write else "/host/read"), json={
        "action": action, "project_id": project_id, "params": params,
    })
    _no_store(response)
    return response


async def _created(client, path, **body):
    response = await client.post(path, json=body)
    assert response.status_code == 201, response.text
    return response.json()


@pytest.fixture
async def runtime(app, client):
    directory = await _install(app)
    actor = await register(client)
    project = await create_project(client)
    return actor, project, directory


async def test_public_config_is_enabled_only_and_projects_explicit_fields(app, client):
    assert (await client.get("/api/v1/auth/config")).json()["community_plugins"] == []
    await _install(app)
    await _install(app, "disabled_plugin", enabled=False)
    response = await client.get("/api/v1/auth/config")
    assert response.status_code == 200, response.text
    _no_store(response)
    public, = response.json()["community_plugins"]
    assert set(public) == PUBLIC_FIELDS
    assert public["id"] == PLUGIN_ID and public["has_settings"] is True
    assert public["pages"] == _manifest()["pages"]
    assert public["permissions"] == sorted(PLUGIN_PERMISSIONS)
    for private in ("ghp_never_public", "token_encrypted", "storage_relpath", "github_repo", "settings_schema"):
        assert private not in response.text
    await _change_plugin(app, enabled=False)
    assert (await client.get("/api/v1/auth/config")).json()["community_plugins"] == []


async def test_launch_selects_scope_page_entry_and_reports_project_capabilities(runtime, client, make_client):
    _, project, _ = runtime
    global_page = await _launch(client)
    assert global_page["plugin_id"] == PLUGIN_ID and global_page["version"] == "1.0.0"
    assert global_page["launch_url"].endswith("/index.html")
    assert global_page["project_capabilities"] is None
    assert global_page["permissions"] == sorted(PLUGIN_PERMISSIONS)
    assert global_page["csp_connect_src"] == [] and global_page["has_settings"] is True
    launched = await _launch(client, project_id=project["id"], page_path=f"{PLUGIN_ID}/dashboard")
    assert launched["launch_url"].endswith("/project.html")
    assert launched["project_capabilities"] == {"can_read": True, "can_edit_content": True, "can_use_ai": True}
    viewer = make_client()
    await register(viewer, "plugin-viewer")
    await _invite(client, viewer, f"/api/v1/projects/{project['id']}", "plugin-viewer", role="viewer")
    readonly = await _launch(viewer, project_id=project["id"])
    assert readonly["project_capabilities"] == {"can_read": True, "can_edit_content": False, "can_use_ai": False}
    for body in (
        {"page_path": f"{PLUGIN_ID}/missing"},
        {"page_path": f"{PLUGIN_ID}/dashboard"},
        {"project_id": project["id"], "page_path": f"{PLUGIN_ID}/global"},
    ):
        rejected = await client.post(URL + "/launch", json=body)
        assert rejected.status_code == 404, rejected.text


@pytest.mark.parametrize("origins", [[], ["https://api.example.com", "https://data.example.com:8443"]])
async def test_bundle_anonymous_html_js_css_have_exact_sandbox_headers(app, client, make_client, origins):
    await _install(app, csp_connect_src=origins)
    await register(client)
    launched = await _launch(client)
    base = launched["launch_url"].rsplit("/", 1)[0]
    anonymous = make_client()
    assert not anonymous.cookies
    csp = DEFAULT_CSP.replace("connect-src 'none'", "connect-src " + " ".join(origins)) if origins else DEFAULT_CSP
    for path, expected, mime in (("index.html", HTML, "text/html"), ("app.js", JS, "javascript"),
                                 ("style.css", CSS, "text/css")):
        response = await anonymous.get(base + "/" + path, headers={"Origin": "null"})
        assert response.status_code == 200, response.text
        assert response.text == expected
        assert mime in response.headers["content-type"]
        assert response.headers["content-security-policy"] == csp
        assert response.headers["access-control-allow-origin"] == "*"
        assert "access-control-allow-credentials" not in response.headers
        assert "set-cookie" not in response.headers
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["referrer-policy"] == "no-referrer"
        _no_store(response)


async def test_bundle_rejects_modified_expired_and_wrong_secret_tokens(runtime, app, client, monkeypatch):
    from app.community_plugins import bundle_service

    good = (await _launch(client))["launch_url"]
    base, token, entry = good.rsplit("/", 2)
    tampered = ("A" if token[0] != "A" else "B") + token[1:]
    assert (await client.get(f"{base}/{tampered}/{entry}")).status_code == 403
    now = time.time()
    with monkeypatch.context() as patch:
        patch.setattr(bundle_service.time, "time", lambda: now - 1801)
        expired = (await _launch(client))["launch_url"]
    assert (await client.get(expired)).status_code == 403
    with monkeypatch.context() as patch:
        patch.setattr(app.state.settings, "jwt_secret", "different-jwt-secret-0123456789abcdef")
        assert (await client.get(good)).status_code == 403


@pytest.mark.parametrize("settings_overrides", [{"cors_origins": "https://client.example.com"}])
async def test_bundle_cors_remains_anonymous_under_global_credentialed_cors(runtime, client):
    url = (await _launch(client))["launch_url"]
    assert client.cookies
    response = await client.get(url, headers={"Origin": "https://client.example.com"})
    assert response.status_code == 200, response.text
    assert response.headers["access-control-allow-origin"] == "*"
    assert "access-control-allow-credentials" not in response.headers
    assert response.headers["content-security-policy"] == DEFAULT_CSP


@pytest.mark.parametrize("mutation", ["disable", "uninstall", "version", "digest"])
async def test_old_bundle_tokens_immediately_follow_live_installation_state(runtime, app, client, mutation):
    url = (await _launch(client))["launch_url"]
    assert (await client.get(url)).status_code == 200
    if mutation == "uninstall":
        async with app.state.sessionmaker() as db:
            await db.execute(delete(CommunityPlugin).where(CommunityPlugin.plugin_id == PLUGIN_ID))
            await db.commit()
    else:
        await _change_plugin(app, **{
            "disable": {"enabled": False}, "version": {"version": "2.0.0"}, "digest": {"package_sha256": "f" * 64},
        }[mutation])
    response = await client.get(url)
    assert response.status_code == (404 if mutation == "uninstall" else 403), response.text


async def test_bundle_rejects_encoded_traversal_absolute_paths_and_all_symlinks(runtime, app, client, tmp_path):
    _, _, directory = runtime
    launch = await _launch(client)
    base = launch["launch_url"].rsplit("/", 1)[0]
    secret = tmp_path / "outside.txt"
    secret.write_text("private-file-sentinel", encoding="utf-8")
    (directory / "link.txt").symlink_to(secret)
    (directory / "inside-link.js").symlink_to(directory / "app.js")
    (directory / "linked-dir").symlink_to(tmp_path, target_is_directory=True)
    for asset in (
        "%2e%2e/outside.txt", "%2e%2e/%2e%2e/outside.txt", "%2fetc/passwd", "a%5c..%5coutside.txt",
        "link.txt", "inside-link.js", "linked-dir/outside.txt", "missing.js",
    ):
        response = await client.get(base + "/" + asset)
        assert response.status_code == 404, (asset, response.text)
        assert "private-file-sentinel" not in response.text
    original = directory.parent
    displaced = original.with_name(original.name + "-moved")
    original.rename(displaced)
    original.symlink_to(displaced, target_is_directory=True)
    try:
        assert (await client.get(launch["launch_url"])).status_code == 404
    finally:
        original.unlink()
        displaced.rename(original)


async def test_all_non_bundle_runtime_routes_require_login_and_disable_is_live(runtime, app, client, make_client):
    _, project, _ = runtime
    calls = [
        ("POST", "/launch", {"json": {}}), ("GET", "/kv", {"params": {"scope": "user"}}),
        ("GET", "/kv/test", {"params": {"scope": "user"}}),
        ("PUT", "/kv/test", {"params": {"scope": "user"}, "json": {"value": None}}),
        ("DELETE", "/kv/test", {"params": {"scope": "user"}}),
        ("POST", "/host/read", {"json": {"action": "project.get", "project_id": project["id"]}}),
        ("POST", "/host/write", {"json": {
            "action": "chapters.create", "project_id": project["id"], "params": {"title": "新章"},
        }}),
        ("POST", "/host/ai/complete", {"json": {"messages": [{"role": "user", "content": "测试"}]}}),
    ]
    anonymous = make_client()
    for method, suffix, kwargs in calls:
        denied = await anonymous.request(method, URL + suffix, **kwargs)
        assert denied.status_code == 401, (suffix, denied.text)
        _no_store(denied)
    await _change_plugin(app, enabled=False)
    for method, suffix, kwargs in calls:
        denied = await client.request(method, URL + suffix, **kwargs)
        assert denied.status_code == 403, (suffix, denied.text)
        assert denied.json()["code"] == "plugin_disabled"
        _no_store(denied)
    async with app.state.sessionmaker() as db:
        await db.execute(delete(CommunityPlugin).where(CommunityPlugin.plugin_id == PLUGIN_ID))
        await db.commit()
    for method, suffix, kwargs in calls:
        missing = await client.request(method, URL + suffix, **kwargs)
        assert missing.status_code == 404, (suffix, missing.text)
        _no_store(missing)


async def test_kv_project_user_plugin_isolation_and_explicit_json_null(runtime, app, client, make_client):
    actor, project, _ = runtime
    other_project = await create_project(client, title="另一本书")
    other = make_client()
    second = await register(other, "kv-second")
    await _install(app, "another_plugin")
    scopes = [
        (client, URL, {"scope": "project", "project_id": project["id"]}, {"标记": "作品"}),
        (client, URL, {"scope": "project", "project_id": other_project["id"]}, {"标记": "另书"}),
        (client, URL, {"scope": "user"}, None),
        (other, URL, {"scope": "user"}, ["另一用户"]),
        (client, f"{ROOT}/another_plugin", {"scope": "user"}, {"标记": "另一插件"}),
    ]
    for requester, root, scope, value in scopes:
        response = await requester.put(root + "/kv/same:key-1", params=scope, json={"value": value})
        assert response.status_code == 200, response.text
        assert response.json() == {"key": "same:key-1", "value": value}
        _no_store(response)
    for requester, root, scope, value in scopes:
        read = await requester.get(root + "/kv/same:key-1", params=scope)
        assert read.status_code == 200, read.text
        assert read.json() == {"key": "same:key-1", "value": value}
        assert (await requester.get(root + "/kv", params=scope)).json() == {"items": [read.json()]}
    async with app.state.sessionmaker() as db:
        rows = list(await db.scalars(select(CommunityPluginKv)))
        assert len(rows) == 5
        assert {(row.project_id, row.user_id) for row in rows if row.scope == "project"} == {
            (project["id"], None), (other_project["id"], None),
        }
        assert {row.user_id for row in rows if row.scope == "user"} == {actor["id"], second["id"]}
        null_row = next(row for row in rows if row.plugin_id == PLUGIN_ID and row.user_id == actor["id"])
        assert null_row.value_json is None and null_row.size_bytes == 4
    deleted = await client.delete(URL + "/kv/same:key-1", params={"scope": "user"})
    assert deleted.status_code == 204
    _no_store(deleted)
    assert (await client.get(URL + "/kv/same:key-1", params={"scope": "user"})).status_code == 404
    assert (await other.get(URL + "/kv/same:key-1", params={"scope": "user"})).json()["value"] == ["另一用户"]


async def test_kv_viewer_may_read_project_but_cannot_write_or_delete(runtime, app, client, make_client):
    _, project, _ = runtime
    params = {"scope": "project", "project_id": project["id"]}
    assert (await client.put(URL + "/kv/shared", params=params, json={"value": "原值"})).status_code == 200
    viewer = make_client()
    await register(viewer, "kv-viewer")
    await _invite(client, viewer, f"/api/v1/projects/{project['id']}", "kv-viewer", role="viewer")
    assert (await viewer.get(URL + "/kv/shared", params=params)).json()["value"] == "原值"
    assert len((await viewer.get(URL + "/kv", params=params)).json()["items"]) == 1
    assert (await viewer.put(URL + "/kv/shared", params=params, json={"value": "越权"})).status_code == 403
    assert (await viewer.delete(URL + "/kv/shared", params=params)).status_code == 403
    outsider = make_client()
    await register(outsider, "kv-outsider")
    assert (await outsider.get(URL + "/kv/shared", params=params)).status_code == 404
    assert (await outsider.put(URL + "/kv/shared", params=params, json={"value": 1})).status_code == 404
    assert (await client.get(URL + "/kv/shared", params=params)).json()["value"] == "原值"


async def test_kv_read_list_write_delete_each_require_declared_permission(runtime, app, client):
    params = {"scope": "user"}
    assert (await client.put(URL + "/kv/key", params=params, json={"value": 1})).status_code == 200
    await _permissions(app, ["kv:write"])
    for suffix in ("/kv", "/kv/key"):
        response = await client.get(URL + suffix, params=params)
        assert response.status_code == 403 and response.json()["code"] == "plugin_permission_denied"
    await _permissions(app, ["kv:read"])
    for method, kwargs in (("PUT", {"json": {"value": 2}}), ("DELETE", {})):
        response = await client.request(method, URL + "/kv/key", params=params, **kwargs)
        assert response.status_code == 403 and response.json()["code"] == "plugin_permission_denied"
    assert (await client.get(URL + "/kv/key", params=params)).json()["value"] == 1


async def test_kv_validates_scope_target_key_and_required_value(runtime, client):
    _, project, _ = runtime
    for query in ({}, {"scope": "other"}, {"scope": "project"},
                  {"scope": "user", "project_id": project["id"]}):
        response = await client.put(URL + "/kv/key", params=query, json={"value": 1})
        assert response.status_code in {400, 422}, response.text
    for key in ("bad%20key", "x" * 129, "中文", "bad%5ckey"):
        response = await client.put(URL + "/kv/" + key, params={"scope": "user"}, json={"value": 1})
        assert response.status_code in {400, 422}, response.text
    missing = await client.put(URL + "/kv/key", params={"scope": "user"}, json={})
    assert missing.status_code == 422


async def test_kv_64kb_limit_counts_utf8_bytes_and_accepts_exact_boundary(runtime, client):
    params = {"scope": "user"}
    exact = "x" * (65536 - 2)  # JSON 字符串两侧的引号也占字节。
    assert (await client.put(URL + "/kv/boundary", params=params, json={"value": exact})).status_code == 200
    for value in (exact + "x", "中" * 21845):
        response = await client.put(URL + "/kv/boundary", params=params, json={"value": value})
        assert response.status_code == 400, response.text
    assert (await client.get(URL + "/kv/boundary", params=params)).json()["value"] == exact


async def _seed_kv(app, user_id, values):
    async with app.state.sessionmaker() as db:
        for key, value in values:
            size = len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            db.add(CommunityPluginKv(
                plugin_id=PLUGIN_ID, scope="user", user_id=user_id, project_id=None,
                key=key, value_json=value, size_bytes=size,
            ))
        await db.commit()


async def test_kv_200_key_quota_allows_overwrite_and_delete_releases_capacity(runtime, app, client):
    actor, _, _ = runtime
    await _seed_kv(app, actor["id"], [(f"key-{i:03}", i) for i in range(200)])
    params = {"scope": "user"}
    assert len((await client.get(URL + "/kv", params=params)).json()["items"]) == 200
    assert (await client.put(URL + "/kv/overflow", params=params, json={"value": 1})).status_code == 400
    assert (await client.put(URL + "/kv/key-000", params=params, json={"value": None})).status_code == 200
    assert (await client.delete(URL + "/kv/key-001", params=params)).status_code == 204
    assert (await client.put(URL + "/kv/overflow", params=params, json={"value": 1})).status_code == 200
    assert len((await client.get(URL + "/kv", params=params)).json()["items"]) == 200


async def test_kv_2mb_quota_is_per_target_and_replacement_subtracts_old_size(runtime, app, client):
    actor, project, _ = runtime
    value = "x" * 65534
    await _seed_kv(app, actor["id"], [(f"chunk-{i}", value) for i in range(32)])
    params = {"scope": "user"}
    overflow = await client.put(URL + "/kv/overflow", params=params, json={"value": None})
    assert overflow.status_code == 400
    assert (await client.put(URL + "/kv/chunk-0", params=params, json={"value": value})).status_code == 200
    assert (await client.put(URL + "/kv/chunk-0", params=params, json={"value": None})).status_code == 200
    assert (await client.put(URL + "/kv/overflow", params=params, json={"value": "x" * 65530})).status_code == 200
    rejected = await client.put(URL + "/kv/overflow", params=params, json={"value": value})
    assert rejected.status_code == 400
    project_write = await client.put(URL + "/kv/independent", params={
        "scope": "project", "project_id": project["id"],
    }, json={"value": value})
    assert project_write.status_code == 200, project_write.text


async def test_concurrent_kv_inserts_cannot_exceed_200_keys(runtime, app, client):
    actor, _, _ = runtime
    await _seed_kv(app, actor["id"], [(f"key-{i}", i) for i in range(199)])
    responses = await asyncio.gather(*[
        client.put(URL + f"/kv/race-{index}", params={"scope": "user"}, json={"value": index})
        for index in range(2)
    ])
    assert sorted(response.status_code for response in responses) == [200, 400]
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(CommunityPluginKv)) == 200


async def test_host_read_all_eight_actions_return_clean_project_scoped_data(runtime, app, client):
    _, project, _ = runtime
    pid = project["id"]
    base = f"/api/v1/projects/{pid}"
    chapter = await _created(client, base + "/chapters", title="启航", content="原始章节正文")
    first = await _created(client, base + "/characters", name="林舟", profile="舰长")
    second = await _created(client, base + "/characters", name="苏晚")
    world = await _created(client, base + "/world", title="联邦", content="十二星系")
    outline = await _created(client, base + "/outlines", title="出发", summary="飞船离港")
    organization = await _created(client, base + "/organizations", name="舰队")
    relation = await _created(client, base + "/relationships", a_id=first["id"], b_id=second["id"], role_a="搭档")
    expected_ids = {
        "chapters.list": [chapter["id"]], "characters.list": [first["id"], second["id"]],
        "world.list": [world["id"]], "outlines.list": [outline["id"]],
        "organizations.list": [organization["id"]], "relationships.list": [relation["id"]],
    }
    # 私有模型配置在当前用户下存在，领域投影不得顺手返回。
    await create_ai_config(client)
    for action, _ in READ_ACTIONS:
        params = {"chapter_id": chapter["id"]} if action == "chapters.get" else {}
        response = await _host(client, pid, action, **params)
        assert response.status_code == 200, (action, response.text)
        data = response.json()
        if action == "project.get":
            assert data["id"] == pid and data["title"] == project["title"]
        elif action == "chapters.get":
            assert data["id"] == chapter["id"] and data["content"] == "原始章节正文"
            assert data["content_revision"] == chapter["content_revision"]
        else:
            assert sorted(row["id"] for row in data) == sorted(expected_ids[action])
            assert all(row["project_id"] == pid for row in data)
        if action == "chapters.list":
            expected_fields = {"id", "chapter_no", "title", "status", "word_count", "content_revision", "updated_at"}
            assert expected_fields <= set(data[0])
            assert "content" not in data[0]
        for private in ("api_key", "token_encrypted", "password_hash", "prompt_override", "ai_config_id", "style_id"):
            assert private not in response.text, (action, private, response.text)


@pytest.mark.parametrize(("action", "permission"), READ_ACTIONS)
async def test_host_read_each_action_requires_its_manifest_permission(runtime, app, client, action, permission):
    _, project, _ = runtime
    await _permissions(app, sorted(PLUGIN_PERMISSIONS - {permission}))
    response = await _host(client, project["id"], action, **({"chapter_id": 1} if action == "chapters.get" else {}))
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "plugin_permission_denied"


async def test_host_read_other_users_projects_and_cross_project_chapter_ids_are_404(runtime, client, make_client):
    _, project, _ = runtime
    second = await create_project(client, title="另一本书")
    chapter = await _created(client, f"/api/v1/projects/{second['id']}/chapters", content="另一作品私有正文")
    denied = await _host(client, project["id"], "chapters.get", chapter_id=chapter["id"])
    assert denied.status_code == 404
    outsider = make_client()
    await register(outsider, "host-outsider")
    for action, _ in READ_ACTIONS:
        rejected = await _host(outsider, second["id"], action,
                               **({"chapter_id": chapter["id"]} if action == "chapters.get" else {}))
        assert rejected.status_code == 404, (action, rejected.text)
        assert "另一作品私有正文" not in rejected.text


async def test_host_write_six_actions_and_chapter_snapshot_cas_are_atomic(runtime, app, client):
    _, project, _ = runtime
    pid = project["id"]
    response = await _host(client, pid, "chapters.create", write=True, title="新章", content="第一份旧稿")
    assert response.status_code == 200, response.text
    chapter = response.json()
    cid = chapter["id"]
    async with app.state.sessionmaker() as db:
        await db.execute(delete(ChapterVersion).where(ChapterVersion.chapter_id == cid))
        await db.commit()
    updated = await _host(client, pid, "chapters.update", write=True, chapter_id=cid,
                          content="通过插件更新后的新稿", expected_content_revision=chapter["content_revision"])
    assert updated.status_code == 200, updated.text
    assert updated.json()["content"] == "通过插件更新后的新稿"
    assert updated.json()["content_revision"] > chapter["content_revision"]
    async with app.state.sessionmaker() as db:
        versions = list(await db.scalars(select(ChapterVersion).where(
            ChapterVersion.chapter_id == cid,
        ).order_by(ChapterVersion.seq)))
        assert any(version.content == "第一份旧稿" for version in versions)
        assert any(version.content == "通过插件更新后的新稿" for version in versions)
        assert all(version.scene_snapshot is not None for version in versions)
        before = [(version.id, version.content) for version in versions]
    stale = await _host(client, pid, "chapters.update", write=True, chapter_id=cid,
                        content="迟到的覆盖", expected_content_revision=chapter["content_revision"])
    assert stale.status_code == 409, stale.text
    missing_revision = await _host(client, pid, "chapters.update", write=True, chapter_id=cid, content="无版本的覆盖")
    assert missing_revision.status_code in {400, 422}
    async with app.state.sessionmaker() as db:
        assert (await db.get(Chapter, cid)).content == "通过插件更新后的新稿"
        versions = list(await db.scalars(select(ChapterVersion).where(
            ChapterVersion.chapter_id == cid,
        ).order_by(ChapterVersion.seq)))
        assert [(version.id, version.content) for version in versions] == before
    for domain, create, update in (
        ("characters", {"name": "林舟", "profile": "旧设定"}, {"profile": "新设定"}),
        ("world", {"title": "联邦", "content": "旧世界"}, {"content": "新世界"}),
    ):
        created = await _host(client, pid, domain + ".create", write=True, **create)
        assert created.status_code == 200, created.text
        changed = await _host(client, pid, domain + ".update", write=True, id=created.json()["id"],
                              edit_mode="baseline", expected_revision=1, **update)
        assert changed.status_code == 200, changed.text
        for field, value in update.items():
            assert changed.json()[field] == value


@pytest.mark.parametrize(("action", "permission"), WRITE_ACTIONS)
async def test_host_write_each_action_requires_its_manifest_permission(runtime, app, client, action, permission):
    _, project, _ = runtime
    await _permissions(app, sorted(PLUGIN_PERMISSIONS - {permission}))
    response = await _host(client, project["id"], action, write=True)
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "plugin_permission_denied"


async def test_host_write_viewer_denied_editor_allowed_and_cross_project_targets_404(runtime, client, make_client):
    _, project, _ = runtime
    base = f"/api/v1/projects/{project['id']}"
    viewer = make_client()
    await register(viewer, "write-viewer")
    await _invite(client, viewer, base, "write-viewer", role="viewer")
    for action, _ in WRITE_ACTIONS:
        denied = await _host(viewer, project["id"], action, write=True)
        assert denied.status_code == 403, (action, denied.text)
    editor = make_client()
    await register(editor, "write-editor")
    await _invite(client, editor, base, "write-editor")
    assert (await _host(editor, project["id"], "chapters.create", write=True, title="协作新章")).status_code == 200
    assert (await _host(editor, project["id"], "characters.create", write=True, name="协作角色")).status_code == 200
    assert (await _host(editor, project["id"], "world.create", write=True, title="协作世界")).status_code == 200
    other_project = await create_project(client, title="不能错改这本书")
    other_base = f"/api/v1/projects/{other_project['id']}"
    entities = [
        ("chapters", await _created(client, other_base + "/chapters", content="不可覆盖")),
        ("characters", await _created(client, other_base + "/characters", name="他书角色")),
        ("world", await _created(client, other_base + "/world", title="他书世界")),
    ]
    for domain, row in entities:
        params = (
            {"chapter_id": row["id"], "content": "错写", "expected_content_revision": row["content_revision"]}
            if domain == "chapters" else {"id": row["id"], "name" if domain == "characters" else "title": "错写"}
        )
        response = await _host(client, project["id"], domain + ".update", write=True, **params)
        assert response.status_code == 404, response.text


async def test_host_actions_reject_unknown_fields_and_missing_project(runtime, client):
    _, project, _ = runtime
    for path, payload in (
        ("/host/read", {"action": "project.get"}),
        ("/host/write", {"action": "chapters.create"}),
        ("/host/read", {"action": "secrets.dump", "project_id": project["id"]}),
        ("/host/write", {"action": "projects.delete", "project_id": project["id"]}),
        ("/host/write", {"action": "chapters.create", "project_id": project["id"], "params": {"unknown": True}}),
    ):
        response = await client.post(URL + path, json=payload)
        assert response.status_code in {400, 422}, response.text
        _no_store(response)


@pytest.mark.parametrize("project_scope", [False, True])
async def test_host_ai_complete_records_real_usage_with_actor_and_scope(runtime, app, client, fake_llm, project_scope):
    actor, project, _ = runtime
    config = await create_ai_config(client, model="community-model")
    messages = [{"role": "system", "content": "你是写作助手"}, {"role": "user", "content": "给出章节建议"}]
    body = {"messages": messages, "temperature": 0.7, "max_tokens": 128}
    if project_scope:
        body.update(project_id=project["id"], ai_config_id=config["id"])
    fake_llm.push("这是社区插件的 AI 建议。")
    response = await client.post(URL + "/host/ai/complete", json=body)
    assert response.status_code == 200, response.text
    _no_store(response)
    assert response.json()["text"] == "这是社区插件的 AI 建议。"
    assert isinstance(response.json()["usage"], dict)
    call, = fake_llm.calls
    assert call["messages"] == messages and call["model"] == "community-model" and call["max_tokens"] == 128
    async with app.state.sessionmaker() as db:
        record = (await db.scalars(select(AiUsageCall))).one()
        assert record.kind == "community_plugin.ai" and record.status == "succeeded"
        assert record.actor_id == record.payer_id == actor["id"]
        assert record.project_id == (project["id"] if project_scope else None)
        assert record.config_instance_key == (await db.get(AIConfig, config["id"])).instance_key
    assert "sk-test" not in response.text and "api_key" not in response.text


async def test_host_ai_requires_manifest_permission_and_project_ai_access(runtime, app, client, make_client, fake_llm):
    _, project, _ = runtime
    await create_ai_config(client)
    body = {"messages": [{"role": "user", "content": "测试"}], "project_id": project["id"]}
    await _permissions(app, ["project:read"])
    denied = await client.post(URL + "/host/ai/complete", json=body)
    assert denied.status_code == 403 and denied.json()["code"] == "plugin_permission_denied"
    await _permissions(app, ["ai:invoke"])
    viewer = make_client()
    await register(viewer, "ai-viewer")
    await _invite(client, viewer, f"/api/v1/projects/{project['id']}", "ai-viewer", role="viewer")
    assert (await viewer.post(URL + "/host/ai/complete", json=body)).status_code == 403
    outsider = make_client()
    await register(outsider, "ai-outsider")
    assert (await outsider.post(URL + "/host/ai/complete", json=body)).status_code == 404
    assert not fake_llm.calls


@pytest.mark.parametrize("changes", [
    {"messages": []}, {"messages": [{"role": "user", "content": "x"}] * 21},
    {"messages": [{"role": "tool", "content": "x"}]}, {"messages": [{"role": "user", "content": 1}]},
    {"temperature": -0.1}, {"temperature": 2.1}, {"temperature": True},
    {"max_tokens": 0}, {"max_tokens": 8193}, {"max_tokens": True},
    {"project_id": True}, {"ai_config_id": True}, {"unknown": "unsafe"},
])
async def test_host_ai_rejects_unbounded_or_wrongly_typed_parameters(runtime, client, fake_llm, changes):
    response = await client.post(URL + "/host/ai/complete", json={
        "messages": [{"role": "user", "content": "测试"}], **changes,
    })
    assert response.status_code == 422, response.text
    _no_store(response)
    assert not fake_llm.calls


@pytest.mark.parametrize("settings_overrides", [{"context_char_budget": 2000}])
async def test_host_ai_message_budget_uses_runtime_settings(runtime, client, fake_llm):
    await create_ai_config(client)
    response = await client.post(URL + "/host/ai/complete", json={
        "messages": [{"role": "user", "content": "字" * 4001}],
    })
    assert response.status_code == 400, response.text
    assert not fake_llm.calls


async def test_host_ai_global_config_must_be_owned_text_and_ssrf_safe(runtime, app, client, make_client, fake_llm):
    own = await create_ai_config(client)
    other = make_client()
    await register(other, "config-outsider")
    foreign = await create_ai_config(other)
    image = await create_ai_config(client, model_type="image", model="image-model")
    body = {"messages": [{"role": "user", "content": "测试"}]}
    for config_id in (foreign["id"], image["id"]):
        response = await client.post(URL + "/host/ai/complete", json={**body, "ai_config_id": config_id})
        assert response.status_code in {400, 404}, response.text
    async with app.state.sessionmaker() as db:
        (await db.get(AIConfig, own["id"])).base_url = "http://127.0.0.1:9000/v1"
        await db.commit()
    response = await client.post(URL + "/host/ai/complete", json={**body, "ai_config_id": own["id"]})
    assert response.status_code == 400, response.text
    assert not fake_llm.calls


@pytest.mark.parametrize("project_scope", [False, True])
async def test_host_ai_budget_guard_prevents_provider_dispatch(runtime, app, client, fake_llm, project_scope):
    actor, project, _ = runtime
    config = await create_ai_config(client)
    async with app.state.sessionmaker() as db:
        row = await db.get(AIConfig, config["id"])
        await ai_usage_storage.set_price(db, row, currency="CNY", input_price_nano=1_000_000_000,
                                         output_price_nano=1_000_000_000)
        target = {"project_id": project["id"]} if project_scope else {"user_id": actor["id"]}
        await ai_usage_storage.set_budget(db, currency="CNY", limit_nano=1, threshold_percent=90, **target)
        await db.commit()
    body = {"messages": [{"role": "user", "content": "这次调用必定超过极小预算"}], "ai_config_id": config["id"]}
    if project_scope:
        body["project_id"] = project["id"]
    response = await client.post(URL + "/host/ai/complete", json=body)
    assert response.status_code == 400, response.text
    assert "预算" in response.text
    assert not fake_llm.calls


@pytest.mark.parametrize("priced", [True, False])
async def test_host_ai_exhausted_other_currency_budget_does_not_block_call(runtime, app, client, fake_llm, priced):
    actor, _, _ = runtime
    config = await create_ai_config(client)
    async with app.state.sessionmaker() as db:
        row = await db.get(AIConfig, config["id"])
        await ai_usage_storage.set_price(db, row, currency="CNY", input_price_nano=1_000_000_000,
                                         output_price_nano=1_000_000_000)
        identity = ai_usage_storage.UsageCallIdentity(
            actor_id=actor["id"], payer_id=actor["id"], provider=row.provider, model=row.model,
            model_type="text", kind="community_plugin.ai", config_instance_key=row.instance_key,
        )
        call_id = str(uuid4())
        now = datetime.now(UTC)
        await ai_usage_storage.reserve_call(db, identity, call_id=call_id, started_at=now)
        await ai_usage_storage.finish_call(
            db, call_id, status="succeeded", sent=True, finished_at=now,
            measurement=ai_usage_storage.UsageMeasurement(input_tokens=1, output_tokens=1),
        )
        await ai_usage_storage.set_budget(
            db, user_id=actor["id"], currency="CNY", limit_nano=1, threshold_percent=90,
        )
        if priced:
            await ai_usage_storage.set_price(db, row, currency="USD", input_price_nano=1_000_000_000,
                                             output_price_nano=1_000_000_000)
        else:
            await ai_usage_storage.delete_price(db, row)
        await db.commit()
    fake_llm.push("不同币种或缺价调用仍可返回")
    response = await client.post(URL + "/host/ai/complete", json={
        "messages": [{"role": "user", "content": "测试预算币种边界"}],
    })
    assert response.status_code == 200, response.text
    assert response.json()["text"] == "不同币种或缺价调用仍可返回"
    assert len(fake_llm.calls) == 1


async def test_host_ai_zero_user_quota_blocks_call_before_dispatch(runtime, app, client, fake_llm):
    actor, _, _ = runtime
    await create_ai_config(client)
    async with app.state.sessionmaker() as db:
        db.add(UserQuota(user_id=actor["id"], project_mode="inherit", task_mode="limited", task_value=0, revision=1))
        await db.commit()
    response = await client.post(URL + "/host/ai/complete", json={
        "messages": [{"role": "user", "content": "配额为零不能发送"}],
    })
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "quota_exceeded"
    assert not fake_llm.calls


async def test_host_ai_failure_is_metered_and_does_not_echo_provider_secrets(runtime, app, client, fake_llm):
    await create_ai_config(client)
    fake_llm.push(AIProviderError("upstream secret sk-test-sensitive-value"))
    response = await client.post(URL + "/host/ai/complete", json={
        "messages": [{"role": "user", "content": "测试失败计量"}],
    })
    assert response.status_code == 400, response.text
    assert "sk-test-sensitive-value" not in response.text
    async with app.state.sessionmaker() as db:
        record = (await db.scalars(select(AiUsageCall))).one()
        assert record.kind == "community_plugin.ai" and record.status == "failed"


async def test_host_ai_disabling_inflight_plugin_withholds_result(runtime, app, client, fake_llm):
    await create_ai_config(client)
    gate = Gate()
    fake_llm.push([gate, "不应下发的失效插件结果"])
    pending = asyncio.create_task(client.post(URL + "/host/ai/complete", json={
        "messages": [{"role": "user", "content": "测试实时状态"}],
    }))
    try:
        await gate.wait_reached()
        await _change_plugin(app, enabled=False)
    finally:
        gate.release()
    response = await pending
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "plugin_disabled"
    assert "不应下发的失效插件结果" not in response.text

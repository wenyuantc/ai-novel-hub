"""参考社区插件活样本：真实目录经生产安装、启用和 Bundle 路由加载。"""

import io
import json
import zipfile
from pathlib import Path

import pytest

from app.community_plugins.manifest import parse_plugin_manifest, parse_registry
from tests.helpers import create_project, register
from tests.test_community_plugins_admin import FakeGitHub

SAMPLE = Path(__file__).resolve().parents[2] / "docs/examples/community-plugin-sample"
ADMIN = "/api/v1/admin/community-plugins"
RUNTIME = "/api/v1/community-plugins"


def test_sample_manifest_and_registry_describe_the_same_plugin():
    manifest = parse_plugin_manifest((SAMPLE / "plugin.json").read_bytes())
    registry = parse_registry((SAMPLE / "registry.json").read_bytes())
    entry, = registry.plugins
    assert (entry.id, entry.version, entry.name, entry.permissions) == (
        manifest.id, manifest.version, manifest.name, manifest.permissions,
    )
    assert manifest.runtime == "sandbox_iframe" and manifest.remote is None
    assert manifest.csp_connect_src == []
    assert manifest.pages.global_ and manifest.pages.project
    assert manifest.settings_schema is not None
    assert {"project:read", "chapters:read", "chapters:write", "kv:read", "kv:write", "ai:invoke"} <= set(
        manifest.permissions,
    )


@pytest.mark.parametrize(("mode", "prefix"), [("repo", ""), ("source", "sample/")], ids=["repo-root", "source-topdir"])
async def test_sample_zip_installs_enables_and_serves_real_assets(app, client, system_admin, make_client, mode, prefix):
    manifest = parse_plugin_manifest((SAMPLE / "plugin.json").read_bytes())
    index = json.loads((SAMPLE / "registry.json").read_text(encoding="utf-8"))
    entry, = parse_registry(index).plugins
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(SAMPLE.rglob("*")):
            if path.is_file():
                archive.write(path, prefix + path.relative_to(SAMPLE).as_posix())
    github = FakeGitHub(package=buffer.getvalue(), index=index)
    app.state.community_plugin_github = github
    if mode == "source":
        response = await system_admin.post(ADMIN + "/sources", json={"name": "示例源", "repo": "example/market"})
        assert response.status_code == 201, response.text
        source = response.json()
        response = await system_admin.post(
            ADMIN + f"/sources/{source['id']}/sync", json={"revision": source["revision"]},
        )
        assert response.status_code == 200, response.text
        body = {"source_id": source["id"], "entry_id": entry.id}
    else:
        body = {"github_repo": entry.repo, "github_ref": entry.ref}
    response = await system_admin.post(ADMIN + "/install", json=body)
    assert response.status_code == 201, response.text
    installed = response.json()
    assert installed["id"] == manifest.id and not installed["enabled"]
    response = await system_admin.patch(ADMIN + f"/{manifest.id}", json={
        "enabled": True, "revision": installed["revision"],
    })
    assert response.status_code == 200, response.text
    await register(client)
    project = await create_project(client)
    anonymous = make_client()
    for project_id, page in ((None, manifest.pages.global_[0]), (project["id"], manifest.pages.project[0])):
        response = await client.post(RUNTIME + f"/{manifest.id}/launch", json={
            "project_id": project_id, "page_path": page.path,
        })
        assert response.status_code == 200, response.text
        base = response.json()["launch_url"].rsplit("/", 1)[0]
        for name in ("index.html", "ainovel-sdk.js", "app.js"):
            asset = await anonymous.get(base + "/" + name, headers={"Origin": "null"})
            assert asset.status_code == 200, asset.text
            assert asset.content == (SAMPLE / name).read_bytes()
            assert "connect-src 'none'" in asset.headers["content-security-policy"]
            assert asset.headers["access-control-allow-origin"] == "*"
            assert asset.headers["cache-control"] == "no-store"
            assert "set-cookie" not in asset.headers
    assert any(call[0] == "archive" and call[1] == entry.repo for call in github.calls)

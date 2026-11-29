"""插件可声明解析前请求体限制，且规则不能越出所属插件。"""

from dataclasses import replace

import pytest
from fastapi import APIRouter, Request

from app.plugins import load
from app.plugins.registry import PluginRegistry
from tests.plugins.sample_plugin import SAMPLE

router = APIRouter(prefix="/plugins/example")
calls = []


@router.post("/uploads/{item}")
async def upload(item: str, request: Request):
    calls.append(item)
    return {"length": len(await request.body())}


@pytest.fixture
def settings_overrides(monkeypatch):
    calls.clear()
    manifest = replace(SAMPLE, routers=(router,), upload_limits=((
        "POST", "/plugins/example/uploads/{item}", 4, "上传内容超过测试上限",
    ),))
    monkeypatch.setattr("app.plugins.builtins.REGISTERED", (manifest,))
    return {}


@pytest.mark.parametrize("path", ["/outside/{id}", "/plugins/example2/upload", "/plugins/example/upload|/outside",
                                  "/plugins/example/{id.*}/upload", "/plugins/example/{id"])
def test_upload_rules_reject_invalid_or_foreign_paths(path):
    with pytest.raises(ValueError, match="上传"):
        load((replace(SAMPLE, upload_limits=(("POST", path, 4, "超限"),)),))


def test_empty_registry_does_not_add_upload_rules():
    assert PluginRegistry(()).upload_limits == []


async def test_oversized_request_is_rejected_before_route(client, system_admin):
    changed = await system_admin.patch("/api/v1/admin/plugins/example", json={"revision": 0, "enabled": True})
    assert changed.is_success, changed.text
    path = "/api/v1/plugins/example/uploads/a"
    too_large = await client.post(path, content=b"12345")
    assert too_large.status_code == 400 and "测试上限" in too_large.text
    assert not calls
    accepted = await client.post(path, content=b"1234")
    assert accepted.status_code == 200 and accepted.json() == {"length": 4}
    assert calls == ["a"]

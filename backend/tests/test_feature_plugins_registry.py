from dataclasses import replace
from types import SimpleNamespace

import pytest
from fastapi import APIRouter

from app.plugins import load
from app.plugins.registry import PluginRegistry
from tests.plugins.sample_plugin import SAMPLE, Handler


def test_registry_isolated_and_reverse_lookup(monkeypatch):
    monkeypatch.setattr("app.plugins.builtins.REGISTERED", ())
    registry = load((SAMPLE,))
    assert registry.get("example") == SAMPLE
    assert registry.plugin_of_kind("example.render") == "example"
    assert not load().all()


@pytest.mark.parametrize(
    "manifests, error",
    [
        ((SAMPLE, SAMPLE), "example"),
        ((replace(SAMPLE, id="ABC"),), "ABC"),
        ((replace(SAMPLE, name=" " * 50 + "A"),), "元数据"),
        ((replace(SAMPLE, version=" " * 32 + "v"),), "元数据"),
        ((replace(SAMPLE, id="wizard", routers=(), task_handlers=(
            type("WizardHandler", (), {"kinds": ("wizard.future",)})(),)),), "wizard.future"),
        ((replace(SAMPLE, routers=(APIRouter(prefix="/plugins/example2"),)),), "example2"),
        ((replace(SAMPLE, task_handlers=(Handler(), Handler())),), "example.render"),
        (
            (replace(SAMPLE, task_handlers=(type("Handler", (), {"kinds": ("chapter.generate",)})(),)),),
            "chapter.generate",
        ),
    ],
)
def test_invalid_manifest_fails_startup(manifests, error):
    with pytest.raises(ValueError, match=error):
        load(manifests)


def test_nested_http_routes_are_supported_and_plain_routes_rejected():
    router = APIRouter(prefix="/plugins/example")
    nested = APIRouter(prefix="/nested")

    async def read():
        return {}

    nested.get("/read")(read)
    router.include_router(nested)
    assert load((replace(SAMPLE, routers=(router,)),)).get("example")
    router.add_route("/plain", read)
    with pytest.raises(ValueError, match="FastAPI"):
        load((replace(SAMPLE, routers=(router,)),))


@pytest.mark.parametrize("scope", [None, {}, {"workspace_id": True}, {"workspace_id": "3"},
                                    {"workspace_id": 0}, {"workspace_id": 2**63},
                                    {"private_input": 3}, {"workspace_id": {"secret": "hidden"}}])
def test_plugin_scope_rejects_non_public_or_invalid_values(scope):
    class ScopedHandler(Handler):
        @staticmethod
        def scope_out(task):
            return scope

    registry = PluginRegistry((replace(SAMPLE, task_handlers=(ScopedHandler(),)),))
    assert registry.task_scope(SimpleNamespace(kind="example.render")) is None


def test_plugin_scope_uses_registered_handler_and_tolerates_unavailable_history():
    class ScopedHandler(Handler):
        @staticmethod
        def scope_out(task):
            return {"workspace_id": 3}

    registry = PluginRegistry((replace(SAMPLE, task_handlers=(ScopedHandler(),)),))
    assert registry.task_scope(SimpleNamespace(kind="example.render")) == {"workspace_id": 3}
    assert registry.task_scope(SimpleNamespace(kind="unknown.render")) is None
    assert PluginRegistry((SAMPLE,)).task_scope(SimpleNamespace(kind="example.render")) is None

    class BrokenHandler(Handler):
        @staticmethod
        def scope_out(task):
            raise ValueError("历史输入损坏")

    broken = PluginRegistry((replace(SAMPLE, task_handlers=(BrokenHandler(),)),))
    assert broken.task_scope(SimpleNamespace(kind="example.render")) is None

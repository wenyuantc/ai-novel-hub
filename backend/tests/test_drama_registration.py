from app.plugins import load
from tests.helpers import create_project, register


def test_drama_registers_text_image_video_and_merge_tasks():
    registry = load()
    manifest = registry.get("drama")
    assert manifest is not None
    kinds = {kind for handler in manifest.task_handlers for kind in handler.kinds}
    assert kinds == {
        "drama.rewrite", "drama.extract", "drama.storyboard", "drama.prompts", "drama.image", "drama.video",
        "drama.merge", "drama.canvas", "drama.canvas_export", "drama.canvas_video_erase",
        "drama.canvas_lip_sync", "drama.canvas_video_enhance",
    }
    assert all(registry.plugin_of_kind(kind) == "drama" for kind in kinds)
    assert registry.handler("drama.video").admission_model_type == "video"
    lip_sync_handler = registry.handler("drama.canvas_lip_sync")
    assert lip_sync_handler.admission_model_type == "lip_sync"
    assert lip_sync_handler.admission_preflight_aware is True
    assert lip_sync_handler.resume_after_interrupt is True
    assert lip_sync_handler.atomic_finalization is True
    assert lip_sync_handler.abort_status_aware is True
    assert lip_sync_handler.collaboration_execution_ready is True
    assert lip_sync_handler.execution_identity_aware is True
    assert registry.handler("drama.merge").non_ai_admission is True
    assert registry.handler("drama.canvas_export").non_ai_admission is True
    erase_handler = registry.handler("drama.canvas_video_erase")
    assert erase_handler.non_ai_admission is True
    assert erase_handler.atomic_finalization is True
    assert erase_handler.collaboration_execution_ready is True
    assert erase_handler.execution_identity_aware is True
    enhance_handler = registry.handler("drama.canvas_video_enhance")
    assert enhance_handler.non_ai_admission is True
    assert enhance_handler.atomic_finalization is True
    assert enhance_handler.abort_status_aware is True
    assert enhance_handler.collaboration_execution_ready is True
    assert enhance_handler.execution_identity_aware is True
    assert {
        "drama_asset_images", "drama_shot_videos", "drama_exports", "drama_canvas_exports",
    } <= manifest.not_exported.keys()
    assert len(manifest.agent_tools) == 11


async def test_drama_switch_preserves_series(client, system_admin):
    await register(client)
    project = await create_project(client)
    admin_url = "/api/v1/admin/plugins"
    series_url = f"/api/v1/plugins/drama/projects/{project['id']}/series"

    listing = await system_admin.get(admin_url)
    assert listing.is_success
    plugin = next(item for item in listing.json()["items"] if item["id"] == "drama")
    assert plugin["enabled"] is False
    assert plugin["revision"] == 0

    async def switch(revision: int, enabled: bool):
        response = await system_admin.patch(
            f"{admin_url}/drama", json={"revision": revision, "enabled": enabled}
        )
        assert response.is_success, response.text
        config = (await client.get("/api/v1/auth/config")).json()
        assert ("drama" in config["enabled_plugins"]) is enabled

    async def assert_disabled():
        response = await client.get(series_url)
        assert response.status_code == 403
        assert response.json()["code"] == "plugin_disabled"

    await assert_disabled()
    await switch(0, True)
    assert (await client.get(series_url)).json() == []
    created = await client.post(series_url, json={"title": "灯下书"})
    assert created.status_code == 201, created.text
    await switch(1, False)
    await assert_disabled()
    await switch(2, True)
    listing = (await client.get(series_url)).json()
    assert [(item["id"], item["title"]) for item in listing] == [(created.json()["id"], "灯下书")]

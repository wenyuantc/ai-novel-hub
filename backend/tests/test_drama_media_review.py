"""独立审核回归：同名前缀、媒体归属损坏与导出中的输入版本。"""

import shutil

import pytest
from sqlalchemy import select

from app.media import service
from app.models import Task
from app.models.media import MediaObject
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaShot, DramaShotLook
from app.plugins.drama.services.references import resolve
from app.plugins.drama.video_models import DramaShotVideo
from tests.test_drama_asset_media import png
from tests.test_drama_media_exports import export_project as export_project
from tests.test_drama_media_exports import settings_overrides as settings_overrides

BASE = "/api/v1/plugins/drama"
pytestmark = pytest.mark.skipif(
    not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="需要 FFmpeg 与 FFprobe",
)


@pytest.mark.parametrize("prompt,has_default", [("@阿禾走入雨中。", True), ("@阿禾·夜行走入雨中。", False)])
async def test_default_reference_matches_longest_character_without_prefix_fallback(
    app, client, export_project, prompt, has_default,
):
    target = export_project
    looks = []
    for name in ("阿", "阿禾"):
        created = await client.post(f"{BASE}/series/{target['series_id']}/characters", json={"name": name})
        assert created.status_code == 201, created.text
        lid = created.json()["looks"][0]["id"]
        uploaded = await client.post(f"{BASE}/assets/look/{lid}/images/upload",
                                     files={"file": ("look.png", png(), "image/png")})
        assert uploaded.status_code == 201, uploaded.text
        looks.append(lid)
    async with app.state.sessionmaker() as db:
        shot = await db.get(DramaShot, target["shots"][0])
        shot.video_prompt = prompt
        await db.flush()
        result = await resolve(db, shot, max_images=1)
        assert [item["owner_id"] for item in result["references"]] == ([looks[1]] if has_default else [])
        assert result["dropped"] == []


async def test_missing_long_character_does_not_rewrite_as_short_character(app, client, export_project):
    target = export_project
    lids = []
    for name in ("阿", "阿禾"):
        created = await client.post(f"{BASE}/series/{target['series_id']}/characters", json={"name": name})
        assert created.status_code == 201, created.text
        lids.append(created.json()["looks"][0]["id"])
    uploaded = await client.post(f"{BASE}/assets/look/{lids[0]}/images/upload",
                                 files={"file": ("look.png", png(), "image/png")})
    assert uploaded.status_code == 201, uploaded.text
    async with app.state.sessionmaker() as db:
        shot = await db.get(DramaShot, target["shots"][0])
        shot.video_prompt = "@阿禾走入雨中。"
        db.add(DramaShotLook(shot_id=shot.id, look_id=lids[0]))
        await db.flush()
        result = await resolve(db, shot, max_images=2)
        assert [item["owner_id"] for item in result["references"]] == [lids[0]]
        assert result["missing"][0]["owner_id"] == lids[1]
        assert result["prompt"] == shot.video_prompt


@pytest.mark.parametrize("kind", ["image", "video"])
async def test_corrupt_export_cannot_delete_another_business_media(app, client, export_project, kind):
    target = export_project
    character = (await client.post(f"{BASE}/series/{target['series_id']}/characters", json={"name": "参考角色"})).json()
    lid = character["looks"][0]["id"]
    uploaded = await client.post(f"{BASE}/assets/look/{lid}/images/upload",
                                 files={"file": ("look.png", png(), "image/png")})
    assert uploaded.status_code == 201, uploaded.text
    media_id = uploaded.json()["media_object_id"]
    if kind == "video":
        async with app.state.sessionmaker() as db:
            media_id = (await db.get(DramaShotVideo, target["versions"][0])).media_object_id
    async with app.state.sessionmaker.begin() as db:
        record = DramaExport(episode_id=target["episode_id"], status="ready", shot_video_ids=target["versions"],
                             media_object_id=media_id, duration_ms=1000)
        db.add(record)
        await db.flush()
        record_id = record.id
    denied = await client.delete(f"{BASE}/exports/{record_id}")
    assert denied.status_code == 409 and "归属异常" in denied.text, denied.text
    assert (await client.get(f"/api/v1/media/{media_id}")).status_code == 200


@pytest.mark.parametrize("task_status,export_status,blocked", [
    ("queued", "pending", True), ("running", "processing", True),
    ("failed", "failed", False), ("succeeded", "ready", False),
])
async def test_video_delete_preserves_active_export_input_only(
    app, client, export_project, paused_task_dispatch, task_status, export_status, blocked,
):
    target = export_project
    async with app.state.sessionmaker() as db:
        version = await db.get(DramaShotVideo, target["versions"][0])
        media_id = version.media_object_id
        copied = None
        if export_status == "ready":
            # 已完成成片拥有自己的文件，删除输入后应仍可读取成片。
            original = await db.get(MediaObject, media_id)
            copied = await service.copy(db, original, owner_id=target["owner"], project_id=target["project_id"],
                                        scope="project", plugin_id="drama")
        task = Task(user_id=target["owner"], project_id=target["project_id"], kind="drama.merge", status=task_status)
        db.add(task)
        await db.flush()
        record = DramaExport(episode_id=target["episode_id"], task_id=task.id, status=export_status,
                             shot_video_ids=[version.id], params={"object_ids": [media_id]})
        if copied is not None:
            record.media_object_id, record.duration_ms = copied.id, 600
        db.add(record)
        await db.commit()
    response = await client.delete(f"{BASE}/shot-videos/{target['versions'][0]}")
    assert response.status_code == (409 if blocked else 204), response.text
    if blocked:
        assert "先取消" in response.text
    async with app.state.sessionmaker() as db:
        assert (await db.get(DramaShotVideo, target["versions"][0]) is not None) == blocked
        obj = await db.get(MediaObject, media_id)
        assert (obj.deleted_at is None) == blocked
        if export_status == "ready":
            saved = await db.scalar(select(DramaExport).where(DramaExport.task_id == task.id))
            assert (await client.get(f"/api/v1/media/{saved.media_object_id}")).is_success

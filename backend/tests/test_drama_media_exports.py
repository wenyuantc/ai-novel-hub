"""经真实任务入口导出成片，验证本地编码、版本快照和协作边界。"""

import asyncio
import shutil
from contextlib import aclosing, asynccontextmanager
from io import BytesIO

import pytest
from PIL import Image
from sqlalchemy import select

from app.media import ffmpeg, locations, service
from app.media.backends import S3Backend
from app.models import Task
from app.models.media import MediaObject, MediaStorageLocation
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaEpisode, DramaSeries, DramaShot
from app.plugins.drama.services.exports import file_chunks
from app.plugins.drama.video_models import DramaShotVideo
from tests.helpers import create_project, register, task_params, wait_task
from tests.test_media_backends import FakeS3
from tests.test_media_ffmpeg import clip

BASE = "/api/v1/plugins/drama"
pytestmark = pytest.mark.skipif(
    not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="需要 FFmpeg 与 FFprobe",
)


@pytest.fixture
def settings_overrides(tmp_path):
    return {"media_dir": str(tmp_path / "media")}


@pytest.fixture
async def export_project(app, client, system_admin, tmp_path):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("需要 FFmpeg 与 FFprobe")
    owner = (await register(client, "export-owner"))["id"]
    project_id = (await create_project(client))["id"]
    assert (await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})).is_success
    async with app.state.sessionmaker() as db:
        series = DramaSeries(project_id=project_id, title="测试成片")
        db.add(series)
        await db.flush()
        episode = DramaEpisode(series_id=series.id, number=1, title="第一集", resolution="480p")
        db.add(episode)
        await db.flush()
        shots = [
            DramaShot(episode_id=episode.id, position=10 * i, title=color)
            for i, color in enumerate(("red", "blue"), 1)
        ]
        db.add_all(shots)
        await db.commit()
        versions = []
        for i, shot in enumerate(shots):
            path = tmp_path / f"source-{i}.mp4"
            await clip(path, color=shot.title, size="160x90", rate=24, sound=i == 1)
            async with aclosing(file_chunks(path)) as chunks:
                media = await service.store(
                    db, owner_id=owner, project_id=project_id, scope="project", plugin_id="drama", kind="video",
                    mime="video/mp4", source=chunks, max_bytes=1_000_000, origin="generation",
                )
            row = DramaShotVideo(shot_id=shot.id, status="ready", media_object_id=media.id,
                                 duration_ms=600, is_selected=True, params={})
            db.add(row)
            await db.commit()
            versions.append(row.id)
        return {"owner": owner, "project_id": project_id, "series_id": series.id, "episode_id": episode.id,
                "shots": [shot.id for shot in shots], "versions": versions}


async def submit(client, target, shot_ids=None):
    return await client.post(f"{BASE}/episodes/{target['episode_id']}/tasks", json={
        "kind": "drama.merge", "shot_ids": target["shots"] if shot_ids is None else shot_ids,
    })


async def exported(client, target):
    response = await submit(client, target)
    assert response.status_code == 202, response.text
    task = await wait_task(client, response.json(), within=30)
    assert task["status"] == "succeeded", task
    records = await client.get(f"{BASE}/episodes/{target['episode_id']}/exports")
    assert records.is_success, records.text
    return task, records.json()[0]


async def test_export_uses_requested_order_real_codec_and_download(app, client, export_project, tmp_path):
    target = export_project
    response = await submit(client, target, target["shots"][::-1])
    assert response.status_code == 202, response.text
    final = await wait_task(client, response.json(), within=30)
    assert final["status"] == "succeeded", final
    records = (await client.get(f"{BASE}/episodes/{target['episode_id']}/exports")).json()
    record, = records
    assert record["status"] == "ready" and record["shot_video_ids"] == target["versions"][::-1]
    assert 1100 <= record["duration_ms"] <= 1500
    fetched = await client.get(f"/api/v1/media/{record['media_object_id']}", params={"download": 1})
    assert fetched.status_code == 200 and "attachment" in fetched.headers["content-disposition"]
    path = tmp_path / "download.mp4"
    await asyncio.to_thread(path.write_bytes, fetched.content)
    for at, channel in ((0.1, 2), (1.0, 0)):
        poster = tmp_path / f"poster-{at}.jpg"
        await ffmpeg.extract_poster(path, poster, at=at)
        image = Image.open(BytesIO(await asyncio.to_thread(poster.read_bytes)))
        pixel = image.getpixel((image.width // 2, image.height // 2))
        assert pixel[channel] > 180
    async with app.state.sessionmaker() as db:
        task = await db.get(Task, final["id"])
        assert task.serial_key == "drama.merge" and "_project_model" not in task.input
    assert (await client.delete(f"{BASE}/exports/{record['id']}")).status_code == 204
    assert (await client.get(f"/api/v1/media/{record['media_object_id']}")).status_code == 404


async def test_missing_selected_version_and_missing_ffmpeg_refuse_admission(app, client, export_project, monkeypatch):
    target = export_project
    monkeypatch.setattr(app.state.settings, "ffmpeg_bin", "/no-such-ffmpeg")
    absent = await submit(client, target)
    assert absent.status_code == 400 and "FFmpeg" in absent.text, absent.text
    monkeypatch.setattr(app.state.settings, "ffmpeg_bin", "")
    async with app.state.sessionmaker() as db:
        (await db.get(DramaShotVideo, target["versions"][0])).is_selected = False
        await db.commit()
    missing = await submit(client, target)
    assert missing.status_code == 400 and "没有选定" in missing.text, missing.text
    async with app.state.sessionmaker() as db:
        assert not list(await db.scalars(select(DramaExport)))


async def test_failure_cleans_temporary_files_and_saves_readable_reason(client, export_project, monkeypatch):
    directories = []
    original = ffmpeg.temporary_directory

    @asynccontextmanager
    async def track(**kwargs):
        async with original(**kwargs) as directory:
            directories.append(directory)
            yield directory

    async def fail(*args, **kwargs):
        raise ffmpeg.FfmpegError("测试视频编码失败")

    monkeypatch.setattr(ffmpeg, "temporary_directory", track)
    monkeypatch.setattr(ffmpeg, "concat", fail)
    response = await submit(client, export_project)
    assert response.status_code == 202, response.text
    final = await wait_task(client, response.json(), within=20)
    assert final["status"] == "failed" and "测试视频编码失败" in final["error"], final
    record, = (await client.get(f"{BASE}/episodes/{export_project['episode_id']}/exports")).json()
    assert record["status"] == "failed" and record["media_object_id"] is None
    assert "测试视频编码失败" in record["error_message"]
    assert directories
    assert not any(await asyncio.gather(*(asyncio.to_thread(path.exists) for path in directories)))


async def test_editor_without_ai_model_exports_viewer_only_reads(app, client, make_client, export_project):
    target = export_project
    guests = []
    for role in ("editor", "viewer"):
        guest = make_client()
        name = f"export-{role}"
        await register(guest, name)
        invitation = await client.post(f"/api/v1/projects/{target['project_id']}/collaborators", json={
            "username": name, "role": role, "allow_owner_ai": False,
        })
        assert invitation.status_code == 201, invitation.text
        member = invitation.json()
        accepted = await guest.post(
            f"/api/v1/collaboration/invitations/project/{member['invitation_id']}/accept",
            json={"expected_revision": member["revision"]},
        )
        assert accepted.is_success, accepted.text
        guests.append(guest)
    editor, viewer = guests
    denied = await submit(viewer, target)
    assert denied.status_code == 403, denied.text
    _, record = await exported(editor, target)
    assert (await viewer.get(f"{BASE}/episodes/{target['episode_id']}/exports")).is_success
    assert (await viewer.get(f"/api/v1/media/{record['media_object_id']}")).is_success
    assert (await viewer.delete(f"{BASE}/exports/{record['id']}")).status_code == 403


async def test_cancel_before_claim_releases_export_row(app, client, export_project, paused_task_dispatch):
    response = await submit(client, export_project)
    assert response.status_code == 202, response.text
    task = response.json()
    cancelled = await client.post(f"/api/v1/tasks/{task['id']}/cancel", params=task_params(task))
    assert cancelled.is_success, cancelled.text
    record, = (await client.get(f"{BASE}/episodes/{export_project['episode_id']}/exports")).json()
    assert record["status"] == "failed" and record["media_object_id"] is None
    async with app.state.sessionmaker() as db:
        assert not list(await db.scalars(select(MediaObject.id).where(MediaObject.source == "drama_export")))


async def test_new_export_snapshots_new_selected_version(app, client, export_project):
    target = export_project
    _, first = await exported(client, target)
    async with app.state.sessionmaker() as db:
        old = await db.get(DramaShotVideo, target["versions"][0])
        original = await db.get(MediaObject, old.media_object_id)
        copy = await service.copy(db, original, owner_id=target["owner"], project_id=target["project_id"],
                                  plugin_id="drama", scope="project")
        old.is_selected = False
        await db.flush()
        new = DramaShotVideo(shot_id=old.shot_id, media_object_id=copy.id, duration_ms=600,
                             status="ready", is_selected=True, params={})
        db.add(new)
        await db.commit()
        new_id = new.id
    _, second = await exported(client, target)
    assert first["shot_video_ids"] == target["versions"]
    assert second["shot_video_ids"] == [new_id, target["versions"][1]]
    assert first["media_object_id"] != second["media_object_id"]


async def test_exports_read_and_write_through_s3_backend(app, client, export_project, monkeypatch):
    target = export_project
    fake = FakeS3()
    monkeypatch.setattr(S3Backend, "_client", lambda self: fake)
    async with app.state.sessionmaker() as db:
        existing = list(await db.scalars(select(MediaObject).where(MediaObject.project_id == target["project_id"])))
        data = []
        for obj in existing:
            async with aclosing(await service.open_range(db, obj)) as chunks:
                data.append(b"".join([part async for part in chunks]))
        local = await db.scalar(select(MediaStorageLocation).where(MediaStorageLocation.state == "active"))
        local.state = "readonly"
        await db.flush()
        destination = MediaStorageLocation(
            kind="s3", state="active", configuration={"endpoint": "https://s3.test", "region": "us-east-1",
                                                       "bucket": "media", "prefix": "files"},
            secrets_enc={"access_key": app.state.cipher.encrypt("test-access"),
                         "secret_key": app.state.cipher.encrypt("test-secret")},
        )
        db.add(destination)
        await db.flush()
        backend = locations.backend_for(db, destination)
        for obj, content in zip(existing, data, strict=True):
            async def chunks(blob=content):
                yield blob
            await backend.put(obj.storage_key, chunks())
            obj.location_id, obj.volume_id = destination.id, None
        await db.commit()
        location_id = destination.id
    _, record = await exported(client, target)
    async with app.state.sessionmaker() as db:
        obj = await db.get(MediaObject, record["media_object_id"])
        assert obj.location_id == location_id and obj.volume_id is None
    response = await client.get(f"/api/v1/media/{record['media_object_id']}")
    assert response.is_success and response.content[4:8] == b"ftyp"


async def test_publication_ack_failure_cleans_unlinked_media(app, client, export_project, monkeypatch):
    from app.core.errors import ConflictError

    original = service.store
    stored_ids = []

    async def lose_ack(db, **kwargs):
        stored = await original(db, **kwargs)
        stored_ids.append(stored.id)
        raise ConflictError("成片写入确认丢失")

    monkeypatch.setattr(service, "store", lose_ack)
    response = await submit(client, export_project)
    assert response.status_code == 202, response.text
    final = await wait_task(client, response.json(), within=30)
    assert final["status"] == "failed" and stored_ids, final
    record, = (await client.get(f"{BASE}/episodes/{export_project['episode_id']}/exports")).json()
    assert record["status"] == "failed" and record["media_object_id"] is None
    assert (await client.get(f"/api/v1/media/{stored_ids[0]}")).status_code == 404


async def test_duplicate_failure_cleanup_preserves_committed_export(app, client, export_project):
    from app.plugins.drama.merge_handler import MergeHandler

    task, record = await exported(client, export_project)
    async with app.state.sessionmaker() as db:
        finished = await db.get(Task, task["id"])
        await MergeHandler().finalize_failure(db, finished)
        await db.commit()
    assert (await client.get(f"/api/v1/media/{record['media_object_id']}")).is_success

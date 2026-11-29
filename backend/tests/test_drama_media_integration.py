"""媒体迁移、父级清理和旧模型实例拒绝的跨模块契约。"""

import asyncio
import sqlite3
import threading
import time
from contextlib import closing

import pytest
from alembic import command
from sqlalchemy import CheckConstraint, UniqueConstraint, delete, inspect, select

from app.models import AIConfig, Task, User
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.models import DramaEpisode, DramaShot
from app.plugins.drama.services.shots import replace_shots
from app.plugins.drama.transfer import backup_notice
from app.plugins.drama.video_models import DramaShotVideo
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from tests.test_drama_assets import BASE
from tests.test_drama_assets import library as library
from tests.test_drama_media_exports import export_project as export_project
from tests.test_drama_media_exports import exported
from tests.test_drama_media_exports import settings_overrides as settings_overrides
from tests.test_drama_transfer import _seed_native
from tests.test_project_transfer import _backup, _import
from tests.test_task_worker_migration import migration_db as migration_db


async def test_media_migration_shape_and_native_restore(migration_db, tmp_path):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0086")

    def schema(conn):
        view = inspect(conn)
        for cls in (DramaShotVideo, DramaExport):
            table = cls.__table__
            assert {c["name"]: (c["type"].compile(conn.dialect), c["nullable"])
                    for c in view.get_columns(table.name)} == {
                c.name: (c.type.compile(conn.dialect), c.nullable) for c in table.columns
            }
            assert {c["name"] for c in view.get_check_constraints(table.name)} == {
                c.name for c in table.constraints if isinstance(c, CheckConstraint)
            }
            assert {c["name"] for c in view.get_unique_constraints(table.name)} == {
                c.name for c in table.constraints if isinstance(c, UniqueConstraint)
            }
            assert {c["name"] for c in view.get_indexes(table.name) if not c.get("duplicates_constraint")} == {
                i.name for i in table.indexes
            }
            assert {f["name"]: f["options"].get("ondelete") for f in view.get_foreign_keys(table.name)} == {
                f.name: f.ondelete for f in table.foreign_key_constraints
            }

    async with engine.begin() as db:
        await db.run_sync(schema)
        await _seed_native(db)
        await db.execute(DramaShotVideo.__table__.insert().values(id=1, shot_id=1, status="failed",
                                                                 error_message="保留的失败版本"))
        await db.execute(DramaExport.__table__.insert().values(id=1, episode_id=1, status="failed",
                                                              error_message="保留的成片失败"))
    with pytest.raises(RuntimeError, match="短剧视频或成片"):
        await asyncio.to_thread(command.downgrade, cfg, "0085")
    if engine.dialect.name == "sqlite":
        source, copy = tmp_path / "snapshot.db", tmp_path / "restored.db"
        await asyncio.to_thread(snapshot_database, str(engine.url), source,
                                deadline=time.monotonic() + 60, stop_event=threading.Event())
        assert await asyncio.to_thread(restore_sqlite_snapshot, source, copy) == "0086"
        with closing(sqlite3.connect(copy)) as db:
            assert db.execute("SELECT error_message FROM drama_shot_videos").fetchone() == ("保留的失败版本",)
            assert db.execute("SELECT error_message FROM drama_exports").fetchone() == ("保留的成片失败",)
        with closing(sqlite3.connect(source)) as db:
            db.execute("DROP TABLE drama_exports")
        with pytest.raises(ValueError, match="短剧视频与成片"):
            await asyncio.to_thread(restore_sqlite_snapshot, source, tmp_path / "invalid.db")
    async with engine.begin() as db:
        await db.execute(delete(DramaExport))
        await db.execute(delete(DramaShotVideo))
    await asyncio.to_thread(command.downgrade, cfg, "0085")


@pytest.mark.parametrize("kind", ["text", "image", "video"])
async def test_old_config_instance_cannot_save_or_queue_after_id_reuse(app, client, library, kind):
    sid, eid, _ = library
    created = await client.post("/api/v1/ai-configs", json={
        "name": "用户看到的旧模型", "provider": "openai_compat", "model": "old-model", "model_type": kind,
        "base_url": "https://models.example.test/v1", "api_key": "synthetic",
    })
    assert created.status_code == 201, created.text
    old = created.json()
    path = f"{BASE}/episodes/{eid}/models"
    selected = await client.patch(path, json={kind: old["id"], "expected_instances": {kind: old["instance_key"]}})
    assert selected.is_success, selected.text
    assert selected.json()["instances"][kind] == old["instance_key"]
    assert (await client.delete(f"/api/v1/ai-configs/{old['id']}")).is_success
    async with app.state.sessionmaker.begin() as db:
        owner = await db.scalar(select(User.id).where(User.username == "alice"))
        db.add(AIConfig(id=old["id"], user_id=owner, name="同整数ID的新配置", provider="openai_compat",
                        model="replacement-model", model_type=kind, base_url="https://models.example.test/v1",
                        api_key_enc=app.state.cipher.encrypt("synthetic")))
    stale = await client.patch(path, json={kind: old["id"], "expected_instances": {kind: old["instance_key"]}})
    assert stale.status_code == 409 and stale.json()["code"] == "drama_model_changed", stale.text
    common = {"ai_config_id": old["id"], "expected_config_instance_key": old["instance_key"]}
    if kind == "text":
        payload = {**common, "kind": "drama.rewrite"}
    elif kind == "image":
        character = (await client.post(f"{BASE}/series/{sid}/characters", json={"name": "主角"})).json()
        payload = {**common, "kind": "drama.image", "targets": [{"type": "look", "id": character["looks"][0]["id"]}]}
    else:
        shot = (await client.post(f"{BASE}/episodes/{eid}/shots", json={"video_prompt": "镜头"})).json()
        payload = {**common, "kind": "drama.video", "shot_ids": [shot["id"]]}
    denied = await client.post(f"{BASE}/episodes/{eid}/tasks", json=payload)
    assert denied.status_code == 409 and denied.json()["code"] == "drama_model_changed", denied.text
    assert (await client.get(path)).json()[kind] is None
    async with app.state.sessionmaker() as db:
        assert not list(await db.scalars(select(Task).where(Task.kind.like("drama.%"))))


@pytest.mark.parametrize("parent", ["shot", "episode", "series", "replace"])
async def test_parent_delete_marks_videos_and_preserves_independent_export(app, client, export_project, parent):
    target = export_project
    task, export = await exported(client, target)
    assert task["plugin_scope"] == {"episode_id": target["episode_id"], "series_id": target["series_id"]}
    video_objects = []
    async with app.state.sessionmaker() as db:
        rows = list(await db.scalars(select(DramaShotVideo).where(DramaShotVideo.id.in_(target["versions"]))))
        video_objects = [row.media_object_id for row in rows]
    if parent == "shot":
        result = await client.delete(f"{BASE}/shots/{target['shots'][0]}", params={"revision": 0})
    elif parent == "episode":
        result = await client.delete(f"{BASE}/episodes/{target['episode_id']}", params={"revision": 0})
    elif parent == "series":
        result = await client.delete(f"{BASE}/series/{target['series_id']}", params={"revision": 0})
    else:
        from app.plugins.drama.models import DramaSeries

        async with app.state.sessionmaker.begin() as db:
            series = await db.get(DramaSeries, target["series_id"])
            episode = await db.get(DramaEpisode, target["episode_id"])
            await replace_shots(db, series, episode, [{"title": "新镜头"}])
        result = None
    assert result is None or result.status_code == 204, result.text if result else ""
    assert (await client.get(f"/api/v1/media/{video_objects[0]}")).status_code == 404
    if parent != "shot":
        assert (await client.get(f"/api/v1/media/{video_objects[1]}")).status_code == 404
    expected = 404 if parent in {"episode", "series"} else 200
    assert (await client.get(f"/api/v1/media/{export['media_object_id']}")).status_code == expected


async def test_parent_delete_rejects_active_media_task(app, client, export_project):
    target = export_project
    async with app.state.sessionmaker.begin() as db:
        db.add(Task(user_id=target["owner"], project_id=target["project_id"], kind="drama.video", status="queued",
                    input={"request": {"episode_id": target["episode_id"], "series_id": target["series_id"],
                                       "shot_ids": [target["shots"][0]]}}))
    denied = await client.delete(f"{BASE}/shots/{target['shots'][0]}", params={"revision": 0})
    assert denied.status_code == 409 and "先取消" in denied.text
    async with app.state.sessionmaker() as db:
        assert await db.get(DramaShot, target["shots"][0]) is not None


async def test_single_book_backup_excludes_media_and_import_keeps_text(app, client, export_project):
    target = export_project
    await exported(client, target)
    async with app.state.sessionmaker() as db:
        notice = await backup_notice(db, target["project_id"])
    assert "图片与视频" in notice and "不包含在备份" in notice
    backup = await _backup(client, target["project_id"])
    assert {"drama_shot_videos", "drama_exports", "drama_asset_images", "media_objects"}.isdisjoint(backup["tables"])
    copied = (await _import(client, backup))["project"]["id"]
    series = (await client.get(f"{BASE}/projects/{copied}/series")).json()[0]
    episode = (await client.get(f"{BASE}/series/{series['id']}/episodes")).json()[0]
    shots = (await client.get(f"{BASE}/episodes/{episode['id']}/shots")).json()
    assert [shot["title"] for shot in shots] == ["red", "blue"]
    assert (await client.get(f"{BASE}/episodes/{episode['id']}/videos")).json() == []
    assert (await client.get(f"{BASE}/episodes/{episode['id']}/exports")).json() == []

"""章节作话的独立写入、数据库与单书备份边界，以及连载稿件全链路。"""

import asyncio
import hashlib
import io
import json
import shutil
import sqlite3
from contextlib import aclosing, closing
from copy import deepcopy
from zipfile import ZipFile

import pytest
from alembic import command
from docx import Document
from sqlalchemy import inspect, select, text
from sqlalchemy.exc import IntegrityError

from app.core.errors import ConflictError
from app.models import AdminAuditLog, Base, Chapter, ChapterAnalysis, ChapterVersion, Project, Scene
from app.models.writing_stats import WritingDailyStat
from app.schemas.transfer import BackupOptions
from app.services import analysis_service, context_builder
from app.services.agent import effects
from app.services.backups.sqlite_restore import _snapshot_revision
from app.services.project_transfer import exporter
from app.services.publication_term_matching import hit_page
from app.services.serialization_snapshot import edition_fingerprint
from tests.helpers import create_project, register
from tests.test_project_transfer import API, _backup, _import, _preview_raw, _without_author_notes
from tests.test_scenes import setup_scene
from tests.test_serialization_concurrency import settings_overrides as settings_overrides
from tests.test_serialization_concurrency import successful, together
from tests.test_serialization_preflight import add_collaborator, review, set_terms
from tests.test_serialization_write import confirmation, preview, registration, setup_workbench
from tests.test_setting_fields_migration import _config
from tests.test_task_worker_migration import migration_db as migration_db

BEFORE = "开篇寄语🙂"
AFTER = "卷末致谢🌙"
NOTE_FIELDS = {"author_note_before", "author_note_after"}
NOTE_CHECK = "ck_chapters_author_note_revision_nonnegative"


def _notes(scene_id, revision=0, before=BEFORE, after=AFTER):
    return {
        "expected_scene_id": scene_id, "expected_author_note_revision": revision,
        "author_note_before": before, "author_note_after": after,
    }


async def test_notes_isolated_from_text_analysis_stats_context_reader_and_book_exports(app, client):
    project, chapter, url, scene = await setup_scene(client, "林间有微光。")
    pid, cid = project["id"], chapter["id"]
    base = f"{API}/{pid}"
    next_chapter = successful(await client.post(f"{base}/chapters", json={"title": "第二章"}))
    async with app.state.sessionmaker.begin() as db:
        db.add(ChapterAnalysis(
            project_id=pid, chapter_id=cid, chapter_no=1,
            content_hash=analysis_service.content_hash(chapter["content"]), summary="微光",
        ))

    async def body_state():
        async with app.state.sessionmaker() as db:
            row = await db.get(Chapter, cid)
            return (
                row.content, row.word_count, row.content_revision,
                (await db.execute(select(WritingDailyStat.__table__))).all(),
                (await db.execute(select(ChapterVersion.__table__))).all(),
                (await db.execute(select(Scene.__table__).order_by(Scene.id))).all(),
                (await db.execute(select(ChapterAnalysis.__table__))).all(),
            )

    original = await body_state()
    assert all(original[3:])
    for revision, pair in enumerate(((BEFORE, ""), (BEFORE, AFTER), ("改前", "改后"), ("", ""))):
        saved = successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], revision, *pair)))
        assert saved["author_note_revision"] == revision + 1
        detail = successful(await client.get(url))
        assert (detail["author_note_before"], detail["author_note_after"]) == pair
        assert detail["author_note_revision"] == revision + 1
        assert detail["updated_at"] == saved["updated_at"]
        assert await body_state() == original
        history = successful(await client.get(f"/api/v1/chapters/{cid}/analyses"))
        assert len(history) == 1 and history[0]["stale"] is False
        if pair != (BEFORE, AFTER):
            continue
        brief = successful(await client.get(f"{base}/chapters"))[0]
        assert NOTE_FIELDS.isdisjoint(brief) and "author_note_revision" not in brief
        reader = successful(await client.get(f"{base}/reader/chapters/{cid}"))
        assert reader["chapter"]["content"] == chapter["content"]
        assert NOTE_FIELDS.isdisjoint(reader["chapter"]) and "author_note_revision" not in reader["chapter"]
        async with app.state.sessionmaker() as db:
            book = await db.get(Project, pid)
            context = await context_builder.build_chapter_context(
                db, book, await db.get(Chapter, next_chapter["id"]), 8000, actor_user_id=book.user_id,
            )
        epub = await client.get(f"{base}/export?format=epub")
        assert epub.is_success
        with ZipFile(io.BytesIO(epub.content)) as archive:
            ebook = b"".join(archive.read(name) for name in archive.namelist()).decode(errors="ignore")
        document = await client.post(f"{base}/export-document", json={"format": "txt"})
        assert document.is_success, document.text
        for output in (context, ebook, document.text, json.dumps(reader, ensure_ascii=False)):
            assert chapter["content"] in output
            assert BEFORE not in output and AFTER not in output


async def test_notes_cas_roles_identity_and_generating(app, client, make_client, system_admin):
    base, _entry, url, scene = await setup_workbench(client)
    path = f"{url}/author-notes"
    body = _notes(scene["id"], before="甲\r\n乙\r丙")
    editor, viewer, outsider = make_client(), make_client(), make_client()
    await add_collaborator(client, editor, base, "editor")
    await add_collaborator(client, viewer, base, "viewer")
    await register(outsider, "other-author")
    assert (await viewer.put(path, json=body)).status_code == 403
    assert (await outsider.put(path, json=body)).status_code == 404
    saved = successful(await client.put(path, json=body))
    assert set(saved) == NOTE_FIELDS | {"chapter_id", "author_note_revision", "updated_at"}
    assert saved["author_note_before"] == "甲\n乙\n丙" and saved["author_note_revision"] == 1
    assert successful(await editor.put(path, json=body | {"expected_author_note_revision": 1})) == saved
    stale = await editor.put(path, json=body)
    assert stale.status_code == 409
    assert stale.json()["code"] == "stale_author_note_revision"
    assert stale.json()["current_author_note_revision"] == 1
    assert {key: stale.json()[key] for key in NOTE_FIELDS} == {key: saved[key] for key in NOTE_FIELDS}
    replaced = await client.put(path, json=body | {"expected_scene_id": scene["id"] + 1})
    assert replaced.status_code == 409 and replaced.json()["code"] == "stale_chapter_identity"
    assert NOTE_FIELDS.isdisjoint(replaced.json())

    async with app.state.sessionmaker.begin() as db:
        (await db.get(Chapter, saved["chapter_id"])).status = "generating"
    edited = successful(await editor.put(path, json=_notes(scene["id"], 1)))
    assert edited["author_note_revision"] == 2
    managed = _notes(scene["id"], 2, "人工维护")
    assert successful(await system_admin.put(path, json=managed))["author_note_revision"] == 3
    successful(await system_admin.put(path, json=managed | {"expected_author_note_revision": 3}))
    assert successful(await client.get(url))["status"] == "generating"
    async with app.state.sessionmaker() as db:
        log = (await db.scalars(select(AdminAuditLog).where(
            AdminAuditLog.action == "chapter.update", AdminAuditLog.chapter_id == saved["chapter_id"],
        ))).one()
        assert log.result == "success" and "作者的话" in log.target_label
        assert "人工维护" not in json.dumps(log.summary, ensure_ascii=False)


async def test_two_concurrent_note_writes_have_one_winner(app, client):
    _, _, url, scene = await setup_scene(client)
    path = f"{url}/author-notes"
    responses = await together(
        app, client.put(path, json=_notes(scene["id"], before="甲")),
        client.put(path, json=_notes(scene["id"], before="乙")),
    )
    saved, stale = sorted(responses, key=lambda r: r.status_code)
    assert (saved.status_code, stale.status_code) == (200, 409)
    assert stale.json()["code"] == "stale_author_note_revision"
    latest = successful(await client.get(url))
    assert latest["author_note_revision"] == stale.json()["current_author_note_revision"] == 1
    assert latest["author_note_before"] == saved.json()["author_note_before"] == stale.json()["author_note_before"]


async def test_notes_strict_request_and_unicode_limits(client):
    _, _, url, scene = await setup_scene(client)
    path = f"{url}/author-notes"
    body = _notes(scene["id"])
    invalid = [
        {"content": "正文"}, {"expected_scene_id": 0}, {"expected_scene_id": True},
        *({"expected_author_note_revision": v} for v in (-1, True, "0", 2**31)),
        *({k: v} for k in NOTE_FIELDS for v in (42, None, "甲\x00乙", "🙂" * 5001, "甲" * 4999 + "\r\n")),
    ]
    for change in invalid:
        assert (await client.put(path, json=body | change)).status_code == 422
    for key in body:
        assert (await client.put(path, json={k: v for k, v in body.items() if k != key})).status_code == 422
    full = "🙂" * 5000
    saved = successful(await client.put(path, json=_notes(scene["id"], 0, full, full)))
    assert saved["author_note_before"] == saved["author_note_after"] == full


def _stored_chapter_effects(before, after, *, legacy):
    delta = json.loads(json.dumps(effects.diff(before, after)))
    chapter, = (item for item in delta if item["table"] == "chapters")
    assert chapter["format_version"] == 7
    for row in (chapter["before"], chapter["after"]):
        if row is not None:
            assert "author_note_revision" not in row
            if legacy:
                for key in NOTE_FIELDS:
                    row.pop(key)
    if legacy:
        chapter.pop("author_note_revision_floor", None)
    return delta


@pytest.mark.parametrize("later_notes", [False, True])
async def test_undo_pre_0100_chapter_update_preserves_later_notes(app, client, later_notes):
    project, chapter, url, scene = await setup_scene(client)
    pid = project["id"]
    async with app.state.sessionmaker.begin() as db:
        before = await effects.snapshot(db, pid)
        (await db.get(Chapter, chapter["id"])).title = "智能体改名"
        delta = _stored_chapter_effects(before, await effects.snapshot(db, pid), legacy=True)
    if later_notes:
        successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"])))
    async with app.state.sessionmaker.begin() as db:
        await effects.undo(db, pid, delta)
    restored = successful(await client.get(url))
    assert restored["title"] == chapter["title"]
    expected = (BEFORE, AFTER, 1) if later_notes else ("", "", 0)
    assert (restored["author_note_before"], restored["author_note_after"], restored["author_note_revision"]) == expected


@pytest.mark.parametrize("notes", [("", ""), (BEFORE, ""), ("", AFTER)])
async def test_undo_pre_0100_chapter_create_protects_later_notes(app, client, notes):
    await register(client)
    pid = (await create_project(client))["id"]
    async with app.state.sessionmaker() as db:
        before = await effects.snapshot(db, pid)
    chapter = successful(await client.post(f"{API}/{pid}/chapters", json={"title": "智能体新章"}))
    url = f"{API}/{pid}/chapters/{chapter['id']}"
    async with app.state.sessionmaker() as db:
        delta = _stored_chapter_effects(before, await effects.snapshot(db, pid), legacy=True)
    if any(notes):
        scene = successful(await client.get(f"{url}/scenes"))["items"][0]
        successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], 0, *notes)))
        with pytest.raises(ConflictError) as exc:
            async with app.state.sessionmaker.begin() as db:
                await effects.undo(db, pid, delta)
        assert exc.value.status_code == 409 and exc.value.extra["code"] == "undo_conflict"
        current = successful(await client.get(url))
        assert (current["author_note_before"], current["author_note_after"]) == notes
    else:
        async with app.state.sessionmaker.begin() as db:
            await effects.undo(db, pid, delta)
        assert (await client.get(url)).status_code == 404


async def test_undo_chapter_update_compares_note_text_without_rewinding_revision(app, client):
    project, chapter, url, scene = await setup_scene(client)
    pid, key = project["id"], str(chapter["id"])
    path = f"{url}/author-notes"
    successful(await client.put(path, json=_notes(scene["id"])))
    async with app.state.sessionmaker.begin() as db:
        before = await effects.snapshot(db, pid)
        (await db.get(Chapter, chapter["id"])).title = "智能体改名"
        after = await effects.snapshot(db, pid)
        assert "author_note_revision" not in before["chapters"][key]
        delta = _stored_chapter_effects(before, after, legacy=False)
        # 旧运行体残留的行内修订号也不能产生差异或进入效果。
        before["chapters"][key]["author_note_revision"] = 1
        after["chapters"][key]["author_note_revision"] = 2
        assert effects.diff(before, after) == delta
    successful(await client.put(path, json=_notes(scene["id"], 1, "临时编辑", "")))
    with pytest.raises(ConflictError) as exc:
        async with app.state.sessionmaker.begin() as db:
            await effects.undo(db, pid, delta)
    assert exc.value.extra["code"] == "undo_conflict"
    successful(await client.put(path, json=_notes(scene["id"], 2)))
    async with app.state.sessionmaker.begin() as db:
        await effects.undo(db, pid, delta)
    restored = successful(await client.get(url))
    assert restored["title"] == chapter["title"]
    assert (restored["author_note_before"], restored["author_note_after"]) == (BEFORE, AFTER)
    assert restored["author_note_revision"] == 3


@pytest.mark.parametrize("legacy", [False, True])
async def test_undo_deleted_empty_chapter_restores_note_revision_floor(app, client, legacy):
    project, chapter, url, scene = await setup_scene(client, "")
    pid, cid = project["id"], chapter["id"]
    if not legacy:
        successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"])))
        successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], 1, "", AFTER)))
    async with app.state.sessionmaker.begin() as db:
        before = await effects.snapshot(db, pid)
        await db.delete(await db.get(Chapter, cid))
        delta = _stored_chapter_effects(before, await effects.snapshot(db, pid), legacy=legacy)
    if not legacy:
        deleted = next(item for item in delta if item["table"] == "chapters")
        assert deleted["author_note_revision_floor"] == 2
    async with app.state.sessionmaker.begin() as db:
        await effects.undo(db, pid, delta)
    restored = successful(await client.get(url))
    assert restored["author_note_before"] == ""
    assert restored["author_note_after"] == ("" if legacy else AFTER)
    assert restored["author_note_revision"] == (0 if legacy else 2)
    if not legacy:
        stale = await client.put(f"{url}/author-notes", json=_notes(scene["id"]))
        assert stale.status_code == 409 and stale.json()["code"] == "stale_author_note_revision"


def _check_shape(db):
    inspector = inspect(db)
    for table in ("chapters", "serialization_editions"):
        expected = Base.metadata.tables[table]
        columns = {c["name"]: c for c in inspector.get_columns(table)}
        assert columns.keys() == set(expected.columns.keys())
        for name in (k for k in columns if k.startswith("author_note_")):
            column = expected.c[name]
            assert columns[name]["type"].compile(db.dialect) == column.type.compile(db.dialect)
            assert columns[name]["nullable"] is column.nullable is False
            assert columns[name]["default"] is not None
    constraints = {c["name"] for c in inspector.get_check_constraints("chapters")}
    assert NOTE_CHECK in constraints and NOTE_CHECK in {c.name for c in Chapter.__table__.constraints}


async def test_0100_upgrade_preserves_children_sequence_and_guards_both_tables(migration_db):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0099")
    async with engine.begin() as db:
        await db.execute(text("INSERT INTO users(id,username,password_hash) VALUES(1,'notes','x')"))
        await db.execute(text("INSERT INTO projects(id,user_id,title,genre,premise,style,status) "
                              "VALUES(1,1,'旧书','','','','writing')"))
        await db.execute(text("INSERT INTO chapters(id,project_id,chapter_no,title,content,status,word_count) "
                              "VALUES(1,1,1,'旧章','原文','done',2)"))
        await db.execute(text("INSERT INTO scenes(id,chapter_id,title,content,sort) VALUES(1,1,'第一景','原文',0)"))
        await db.execute(text(
            "INSERT INTO serialization_entries(id,project_id,chapter_id,stage) VALUES(1,1,1,'final')"
        ))
        await db.execute(text(
            "INSERT INTO serialization_editions(id,entry_id,seq,chapter_no_at_confirmation,title,content,fingerprint) "
            "VALUES(1,1,1,1,'旧章','定稿',:digest),(99,1,2,1,'旧章','已删稿',:digest)"
        ), {"digest": "a" * 64})
        await db.execute(text("DELETE FROM serialization_editions WHERE id=99"))
        await db.execute(text("INSERT INTO serialization_publications(project_id,edition_id,channel,published_at) "
                              "VALUES(1,1,'平台',CURRENT_TIMESTAMP)"))

    async def preserved(db):
        assert await db.scalar(text("SELECT content FROM scenes WHERE chapter_id=1")) == "原文"
        assert await db.scalar(text("SELECT edition_id FROM serialization_publications")) == 1
        if db.dialect.name == "sqlite":
            assert await db.scalar(text("SELECT seq FROM sqlite_sequence WHERE name='serialization_editions'")) == 99
            assert not (await db.exec_driver_sql("PRAGMA foreign_key_check")).all()

    await asyncio.to_thread(command.upgrade, cfg, "0100")
    async with engine.connect() as db:
        await db.run_sync(_check_shape)
        await preserved(db)
        assert (await db.execute(text(
            "SELECT author_note_before,author_note_after,author_note_revision FROM chapters"
        ))).one() == ("", "", 0)
        assert (await db.execute(text(
            "SELECT author_note_before,author_note_after FROM serialization_editions"
        ))).one() == ("", "")
    with pytest.raises(IntegrityError):
        async with engine.begin() as db:
            await db.execute(text("UPDATE chapters SET author_note_revision=-1"))
    for table, col in (("chapters", "author_note_before"), ("serialization_editions", "author_note_after")):
        async with engine.begin() as db:
            await db.execute(text(f"UPDATE {table} SET {col}=' '"))
        with pytest.raises(RuntimeError, match=table):
            await asyncio.to_thread(command.downgrade, cfg, "0099")
        async with engine.begin() as db:
            assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0100"
            assert await db.scalar(text(f"SELECT {col} FROM {table}")) == " "
            await db.execute(text(f"UPDATE {table} SET {col}=''"))

    await asyncio.to_thread(command.downgrade, cfg, "0099")
    async with engine.connect() as db:
        assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0099"
        for table in ("chapters", "serialization_editions"):
            columns = await db.run_sync(lambda conn, name=table: inspect(conn).get_columns(name))
            assert not any(col["name"].startswith("author_note_") for col in columns)
        checks = await db.run_sync(lambda conn: inspect(conn).get_check_constraints("chapters"))
        assert NOTE_CHECK not in {c["name"] for c in checks}
        await preserved(db)


def test_snapshot_revision_rejects_partial_upgrades_and_false_version_labels(tmp_path):
    path = tmp_path / "source.db"
    config = _config(path)
    command.upgrade(config, "0099")
    assert _snapshot_revision(path) == "0099"

    def reject(sql, message="作者的话", *, ddl=False):
        damaged = tmp_path / "damaged.db"
        shutil.copyfile(path, damaged)
        with closing(sqlite3.connect(damaged)) as db, db:
            if ddl:
                db.execute("PRAGMA writable_schema=ON")
            db.execute(sql)
        with pytest.raises(ValueError, match=message):
            _snapshot_revision(damaged)

    for table in ("chapters", "serialization_editions"):
        reject(f"ALTER TABLE {table} ADD COLUMN author_note_after TEXT")
    reject("ALTER TABLE chapters ADD COLUMN author_note_revision INTEGER")
    command.upgrade(config, "0100")
    assert _snapshot_revision(path) == "0100"
    reject("UPDATE alembic_version SET version_num='0099'")
    for table in ("chapters", "serialization_editions"):
        for col in NOTE_FIELDS:
            reject(f"ALTER TABLE {table} DROP COLUMN {col}")
    reject("ALTER TABLE chapters DROP COLUMN author_note_revision")
    reject(f"UPDATE sqlite_schema SET sql=replace(sql,'{NOTE_CHECK}','wrong_name') WHERE name='chapters'", ddl=True)
    reject("UPDATE sqlite_schema SET sql=replace(sql, 'author_note_revision >= 0', '1 = 1') "
           "WHERE name='chapters'", ddl=True)
    reject("UPDATE sqlite_schema SET sql=replace(sql,'AUTOINCREMENT','') WHERE name='serialization_editions'",
           "AUTOINCREMENT", ddl=True)
    command.downgrade(config, "0099")
    assert _snapshot_revision(path) == "0099"


async def test_backup_v29_roundtrip_preserves_distinct_draft_and_edition_notes(client):
    project, chapter, url, scene = await setup_scene(client)
    base = f"{API}/{project['id']}/serialization/chapters/{chapter['id']}"
    successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"])))
    successful(await client.post(f"{base}/editions", json=confirmation(await preview(client, base))))
    successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], 1, "草稿前", "草稿后")))
    backup = await _backup(client, project["id"])
    assert (backup["version"], backup["app_schema"]) == (29, "0100")
    row, = backup["tables"]["chapters"]
    assert "author_note_revision" not in row
    row["author_note_revision"] = 99
    pid = (await _import(client, backup))["project"]["id"]
    copied, = successful(await client.get(f"{API}/{pid}/chapters"))
    detail = await preview(client, f"{API}/{pid}/serialization/chapters/{copied['id']}")
    draft, frozen = detail["draft"], detail["edition"]
    assert (draft["author_note_before"], draft["author_note_after"], draft["author_note_revision"]) == (
        "草稿前", "草稿后", 0,
    )
    assert (frozen["author_note_before"], frozen["author_note_after"]) == (BEFORE, AFTER)
    assert detail["draft_changed"] is True


async def test_v28_upgrade_legacy_key_rejection_and_invalid_v29_preview(client):
    project, chapter, _, _ = await setup_scene(client)
    entry = f"{API}/{project['id']}/serialization/chapters/{chapter['id']}"
    original = await preview(client, entry)
    successful(await client.post(f"{entry}/editions", json=confirmation(original)))
    current = await _backup(client, project["id"])
    old = _without_author_notes(deepcopy(current))
    old.update(version=28, app_schema="0099")
    migrated = await _import(client, old)
    assert migrated["preview"]["version"] == 28
    tables = (await _backup(client, migrated["project"]["id"]))["tables"]
    assert tables["serialization_editions"][0]["fingerprint"] == original["draft"]["fingerprint"]
    for table in ("chapters", "serialization_editions"):
        assert all(tables[table][0][field] == "" for field in NOTE_FIELDS)
        for field in NOTE_FIELDS | ({"author_note_revision"} if table == "chapters" else set()):
            for version in (1, 28):
                forged = deepcopy(old)
                forged["version"] = version
                forged["tables"][table][0][field] = 0 if field == "author_note_revision" else ""
                result = await _preview_raw(client, json.dumps(forged).encode())
                assert result.status_code == 400
                assert result.json()["detail"] == "旧版备份不支持章节作者的话，请使用原始版本文件"
        for field in NOTE_FIELDS:
            for value in (0, None, "x\x00y", "🙂" * 5001):
                invalid = deepcopy(current)
                invalid["tables"][table][0][field] = value
                result = await _preview_raw(client, json.dumps(invalid).encode())
                assert result.status_code == 400
                assert any(field in error for error in result.json()["errors"])
    current["tables"]["serialization_editions"][0]["author_note_after"] = "篡改定稿"
    result = await _preview_raw(client, json.dumps(current).encode())
    assert result.status_code == 400 and "指纹" in result.json()["detail"]


async def test_export_stream_aborts_if_only_author_notes_changed(app, client):
    project, _, url, scene = await setup_scene(client)
    async with app.state.sessionmaker() as db:
        owner = (await db.get(Project, project["id"])).user_id
        plan = await exporter.prepare_export(db, owner, project["id"], BackupOptions())
    async with aclosing(exporter.stream_export(app.state.sessionmaker, plan)) as stream:
        async for chunk in stream:
            if chunk.endswith(b'"serialization_editions":['):
                break
        else:
            pytest.fail("缺少定稿表")
        successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"])))
        with pytest.raises(ConflictError, match="作者的话已变化"):
            async for chunk in stream:
                assert chunk != b"}}"


def test_fingerprint_matches_legacy_bytes_and_distinguishes_each_note():
    original = [7, "风起", "🙂风", [{"start": 0, "end": 2, "bold": True}]]

    def fingerprint(fields):
        return hashlib.sha256(json.dumps(
            fields, ensure_ascii=False, separators=(",", ":"), sort_keys=True,
        ).encode()).hexdigest()

    assert edition_fingerprint(*original) == edition_fingerprint(*original, "", "") == fingerprint(original)
    for pair in ((BEFORE, ""), ("", AFTER), (" ", ""), (BEFORE, AFTER)):
        assert edition_fingerprint(*original, *pair) == fingerprint([*original, *pair])


def test_hit_page_orders_fields_and_paginates_across_notes():
    args = ("甲" * 49, "🙂甲", ["甲"])
    kwargs = {"author_note_before": "🙂甲甲", "author_note_after": "甲"}
    total, first = hit_page(*args, 0, **kwargs)
    assert total == 53 and len(first) == 50
    assert first[-1]["field"] == "author_note_before" and first[-1]["start"] == 1
    total, rest = hit_page(*args, 50, **kwargs)
    assert total == 53
    assert [(hit["field"], hit["start"]) for hit in rest] == [
        ("author_note_before", 2), ("content", 1), ("author_note_after", 0),
    ]


async def test_four_field_preflight_follows_frozen_edition_and_owner_even_after_deletion(
    client, make_client, system_admin,
):
    workbench, entry, url, scene = await setup_workbench(client, "🙂正文")
    viewer, outsider = make_client(), make_client()
    await add_collaborator(client, viewer, workbench, "viewer")
    await register(outsider, "preflight-guest")
    await set_terms(viewer, ["🙂"])
    await set_terms(system_admin, ["第一", "正文"], site=True)
    await set_terms(client, ["前言", "后记"])
    before = await preview(client, entry)
    successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], 0, "🙂前言", "🌙🙂后记")))
    stale = await client.post(f"{entry}/editions", json=confirmation(before))
    assert stale.status_code == 409 and stale.json()["code"] == "stale_serialization_draft"
    draft = await preview(client, entry)
    body = confirmation(draft)
    assert draft["draft"]["content_revision"] == before["draft"]["content_revision"]
    assert draft["draft"]["fingerprint"] != before["draft"]["fingerprint"]
    expected_hits = [
        {"field": "title", "term": "第一", "start": 0, "end": 2, "context": "第一章"},
        {"field": "author_note_before", "term": "前言", "start": 1, "end": 3, "context": "🙂前言"},
        {"field": "content", "term": "正文", "start": 1, "end": 3, "context": "🙂正文"},
        {"field": "author_note_after", "term": "后记", "start": 2, "end": 4, "context": "🌙🙂后记"},
    ]
    finalize = f"{entry}/editions"
    page = review(await client.post(finalize, json=body))
    assert page["hits"] == expected_hits
    edition = successful(await client.post(finalize, json=body | {"confirmation_token": page["confirmation_token"]}))
    frozen_path = f"{finalize}/{edition['id']}/preflight"
    assert not (await preview(client, entry))["draft_changed"]
    successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], 1)))
    changed = await preview(client, entry)
    assert changed["draft_changed"] and changed["draft"]["author_note_revision"] == 2
    assert changed["edition"]["author_note_before"] == "🙂前言" and changed["draft"]["author_note_before"] == BEFORE
    expected = {
        "edition_id": edition["id"], "fingerprint": draft["draft"]["fingerprint"],
        "global_revision": 1, "personal_revision": 1, "passed": False,
        "total": 4, "offset": 0, "limit": 50, "hits": expected_hits,
    }
    assert successful(await viewer.get(frozen_path)) == expected
    publish = f"{entry}/publications"
    payload = registration(edition["id"], 1)
    page = review(await client.post(publish, json=payload))
    assert page["hits"] == expected_hits
    receipt = successful(await client.post(publish, json=payload | {"confirmation_token": page["confirmation_token"]}))
    publication = f"{workbench}/publications/{receipt['id']}"
    other_id = (await create_project(client, title="另一本"))["id"]
    for path in (frozen_path, f"{publication}/preflight"):
        assert successful(await viewer.get(path)) == expected
        assert successful(await client.get(path, params={"offset": 2})) == expected | {
            "offset": 2, "hits": expected_hits[2:],
        }
        assert successful(await client.get(f"{path}?offset=50")) == expected | {"offset": 50, "hits": []}
        assert (await client.get(f"{path}?offset=-1")).status_code == 422
        assert (await outsider.get(path)).status_code == 404
        assert (await client.get(path.replace(workbench, f"{API}/{other_id}/serialization"))).status_code == 404

    assert (await client.delete(url)).status_code == 204
    historical = await preview(client, publication)
    assert historical["publication"]["chapter_id"] is None and historical["draft"] is None
    assert historical["edition"]["author_note_after"] == "🌙🙂后记"
    assert (await client.get(frozen_path)).status_code == 404
    assert successful(await viewer.get(f"{publication}/preflight")) == expected
    assert (await outsider.get(f"{publication}/preflight")).status_code == 404
    await set_terms(client, [], 1)
    await set_terms(system_admin, [], 1, site=True)
    assert successful(await client.get(f"{publication}/preflight")) == expected | {
        "global_revision": 2, "personal_revision": 2, "passed": True, "total": 0, "hits": [],
    }


@pytest.mark.parametrize("before,after", [("", ""), (BEFORE, AFTER), ("  ", AFTER), (BEFORE, "")])
async def test_edition_and_publication_exports_keep_only_frozen_nonblank_notes(client, before, after):
    workbench, entry, url, scene = await setup_workbench(client, "正文🙂")
    saved = successful(await client.put(f"{url}/author-notes", json=_notes(scene["id"], 0, before, after)))
    edition = successful(await client.post(f"{entry}/editions", json=confirmation(await preview(client, entry))))
    publication = successful(await client.post(f"{entry}/publications", json=registration(edition["id"], 1)))
    current = _notes(scene["id"], saved["author_note_revision"], "新版", "")
    successful(await client.put(f"{url}/author-notes", json=current))
    nodes = ["第一章"]
    if before.strip():
        nodes.extend(["【作者的话（前置）】", before])
    nodes.append("正文🙂")
    if after.strip():
        nodes.extend(["【作者的话（后置）】", after])
    plain = "\n\n".join(nodes) + "\n"
    draft_export = await client.get(f"{entry}/editions/{edition['id']}/export")
    assert draft_export.is_success and draft_export.content == plain.encode()
    assert (await client.delete(url)).status_code == 204
    path = f"{workbench}/publications/{publication['id']}/export"
    for fmt in ("txt", "md", "docx"):
        response = await client.get(path, params={"format": fmt})
        assert response.is_success
        if fmt == "docx":
            assert [p.text for p in Document(io.BytesIO(response.content)).paragraphs] == nodes
        elif fmt == "md":
            assert response.text == "## " + plain.replace("【作者的话", "### 【作者的话")
        else:
            assert response.content == plain.encode()

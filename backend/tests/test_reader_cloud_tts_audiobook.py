"""阅读器 F-03。假音频沿用测试工厂的真实发送门禁，媒体和任务均落库。"""

import asyncio
import hashlib
import io
import json
import re
import shutil
import sqlite3
import wave
from contextlib import closing
from copy import deepcopy
from pathlib import Path

import pytest
from alembic import command
from sqlalchemy import func, inspect, select, text

from app.ai.providers.base import GeneratedAudio
from app.core.errors import BadRequestError, ConflictError
from app.media import ffmpeg as ff
from app.models import (
    AIConfig,
    AiUsageCall,
    Base,
    Chapter,
    ReaderTtsChapterCue,
    ReaderTtsSegment,
    ReaderTtsSetting,
    ReaderTtsVoice,
    Task,
)
from app.models.media import MediaObject, MediaStorageSettings
from app.schemas.reader import ReaderBlock
from app.schemas.transfer import BackupOptions
from app.services import ai_usage_storage as usage
from app.services import reader_cloud_tts_service as cloud
from app.services import reader_script_service as script
from app.services.agent import effects
from app.services.backups.sqlite_restore import _snapshot_revision
from app.services.project_transfer import exporter, importer
from tests.helpers import Gate, create_ai_config, create_project, register, stream_task, task_params, wait_task
from tests.test_agent_access_e4ia import _revoke, _set_role
from tests.test_agent_handler_e4ib import _invite
from tests.test_author_notes_and_typesetting import _notes
from tests.test_project_transfer import _backup, _import
from tests.test_reader import _chapter
from tests.test_rich_document_api import add_section, save_payload
from tests.test_scenes import setup_scene
from tests.test_serialization_concurrency import settings_overrides as settings_overrides
from tests.test_setting_fields_migration import _config
from tests.test_task_worker_migration import migration_db as migration_db

FFMPEG = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="需要 FFmpeg 和 FFprobe 进行真实编码及书签验证",
)


def wav(ms=150):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", ""))
        audio.writeframes(bytes(ms * 16))
    return buf.getvalue()


def ok(response, status=200):
    assert response.status_code == status, response.text
    return response.json()


async def setup(client, fake_llm, text="雨停了。林夏轻声说：“你好！”"):
    owner = await register(client)
    pid = (await create_project(client))["id"]
    config = await create_ai_config(client, model_type="audio", model="tts-test", name="私有模型名称")
    chapter = await _chapter(client, pid, 1, text)
    base = f"/api/v1/projects/{pid}/reader"
    url = f"{base}/chapters/{chapter['id']}/cloud-tts"
    fake_llm.audios.extend([GeneratedAudio(wav(), "audio/wav", 150)] * 30)
    return owner, config, pid, chapter["id"], base, url


async def synth(client, url):
    response = ok(await client.post(url + "/synthesize", json={}), 202)
    if task := response["task"]:
        done = await wait_task(client, task, within=15)
        assert done["status"] == "succeeded", done
    return response


async def test_config_plan_preview_incremental(app, client, fake_llm):
    owner, cfg, pid, cid, base, url = await setup(client, fake_llm)
    config = base + "/cloud-tts/config"
    body = {"expected_revision": 0, "audio_config_id": cfg["id"], "voices": [{"speaker": "林夏", "voice_id": "nova"}]}
    saved = ok(await client.put(config, json=body))
    assert saved["settings"]["revision"] == 1 and saved["effective_audio_source"] == "own"
    assert ok(await client.put(config, json=body), 409)["code"] == "stale_revision"
    plan = ok(await client.get(url))
    assert plan["roles"] == ["@narrator", "林夏"]
    assert [s["text"] for s in plan["segments"]] == ["雨停了。", "林夏轻声说：", "“你好！”"]
    assert plan["segments"][-1]["emotion"] == "whisper"
    assert (await synth(client, url))["missing_segments"] == 3
    assert len(fake_llm.audio_calls) == 3
    cached = ok(await client.get(url))
    assert cached["cached_segments"] == 3 and cached["total_cached_duration_ms"] == 450
    assert (await synth(client, url))["already_cached"]
    preview = {"text": "“你好！”", "voice_id": "nova", "emotion": "whisper"}
    hit = ok(await client.post(url + "/preview", json=preview))
    assert hit["cached"] and hit["media_object_id"] == cached["segments"][2]["media_object_id"]
    assert len(fake_llm.audio_calls) == 3
    body["expected_revision"] = 1
    body["voices"][0]["voice_id"] = "echo"
    ok(await client.put(config, json=body))
    assert (await synth(client, url))["missing_segments"] == 1
    changed = ok(await client.get(url))
    assert cached["segments"][:2] == changed["segments"][:2]
    assert len(fake_llm.audio_calls) == 4
    assert fake_llm.audio_calls[-1]["options"].voice == "echo"
    preview["text"] = "试听"
    assert not ok(await client.post(url + "/preview", json=preview))["cached"]
    assert len(fake_llm.audio_calls) == 5
    async with app.state.sessionmaker() as db:
        calls = list(await db.scalars(select(AiUsageCall)))
        assert len(calls) == 5
        assert all(c.kind == "reader.cloud_tts" and c.chapter_id == cid for c in calls)
        assert all(c.status == "succeeded" and c.audio_calls == 1 and c.audio_duration_ms == 150 for c in calls)
        assert sorted(c.audio_chars for c in calls) == sorted(len(c["text"]) for c in fake_llm.audio_calls)


async def test_editor_preserves_owner_audio_preference_and_cached_chapter(app, client, make_client, fake_llm):
    _, default, pid, _, base, url = await setup(client, fake_llm)
    chosen = await create_ai_config(client, model_type="audio", model="tts-book", name="本书专用")
    assert default["is_default"] and not chosen["is_default"]
    config = base + "/cloud-tts/config"
    ok(await client.put(config, json={"expected_revision": 0, "audio_config_id": chosen["id"], "voices": []}))
    await synth(client, url)
    original = ok(await client.get(url))["segments"]
    assert [call["model"] for call in fake_llm.audio_calls] == [chosen["model"]] * len(original)

    editor = make_client()
    member = await register(editor, "voice-editor")
    await _invite(client, editor, pid, "voice-editor", allow_owner_ai=True)
    saved = ok(await editor.put(config, json={
        "expected_revision": 1, "audio_config_id": None, "sentence_pause_ms": 350,
        "voices": [{"speaker": "下章角色", "voice_id": "nova"}],
    }))
    assert saved["settings"]["audio_config_id"] is None and saved["settings"]["revision"] == 2
    assert saved["effective_audio_source"] == "owner" and saved["effective_model"] == default["model"]
    async with app.state.sessionmaker() as db:
        row = await db.get(ReaderTtsSetting, pid)
        assert row.audio_config_id == chosen["id"] and row.sentence_pause_ms == 350
        choice = await cloud.selection(db, member["id"], pid)
        assert choice.shared and choice.cache_model == (default["provider"], default["model"])
    owner_view = ok(await client.get(config))
    assert owner_view["settings"]["audio_config_id"] == chosen["id"]
    assert owner_view["voices"][0]["speaker"] == "下章角色"
    for listener in (client, editor):
        assert ok(await listener.get(url))["segments"] == original
        assert (await synth(listener, url))["already_cached"]
    assert len(fake_llm.audio_calls) == len(original)


async def test_editor_cannot_set_project_audio_config_even_with_own_model(app, client, make_client, fake_llm):
    _, owner_cfg, pid, _, base, _ = await setup(client, fake_llm)
    config = base + "/cloud-tts/config"
    ok(await client.put(config, json={"expected_revision": 0, "audio_config_id": owner_cfg["id"], "voices": []}))
    editor = make_client()
    await register(editor, "model-editor")
    own = await create_ai_config(editor, model_type="audio", model="tts-editor")
    await _invite(client, editor, pid, "model-editor", allow_owner_ai=True)
    for config_id in (own["id"], owner_cfg["id"]):
        denied = ok(await editor.put(config, json={
            "expected_revision": 1, "audio_config_id": config_id, "sentence_pause_ms": 700, "voices": [],
        }), 403)
        assert denied["detail"] == "仅作品所有者可修改作品默认音频模型"
    async with app.state.sessionmaker() as db:
        row = await db.get(ReaderTtsSetting, pid)
        assert (row.audio_config_id, row.revision, row.sentence_pause_ms) == (owner_cfg["id"], 1, 220)


async def test_legacy_foreign_audio_preference_is_ignored_even_after_revocation(app, client, make_client, fake_llm):
    owner, default, pid, _, base, _ = await setup(client, fake_llm)
    editor, viewer = make_client(), make_client()
    member = await register(editor, "former-editor")
    invitation = await _invite(client, editor, pid, "former-editor")
    listener = await register(viewer, "cache-viewer")
    await _invite(client, viewer, pid, "cache-viewer", role="viewer")
    personal = await create_ai_config(editor, model_type="audio", model="personal-default")
    foreign = await create_ai_config(editor, model_type="audio", model="private-voice", name="协作者私人音频")
    async with app.state.sessionmaker.begin() as db:
        db.add(ReaderTtsSetting(project_id=pid, audio_config_id=foreign["id"]))

    config = ok(await editor.get(base + "/cloud-tts/config"))
    assert config["settings"]["audio_config_id"] is None and config["effective_model"] == personal["model"]
    async with app.state.sessionmaker() as db:
        explicit = await cloud.selection(db, member["id"], pid, requested=foreign["id"])
        assert explicit.config_id == foreign["id"] and explicit.settings.audio_config_id is None
    await _revoke(client, pid, member["id"], invitation["revision"])
    async with app.state.sessionmaker() as db:
        for actor in (owner["id"], listener["id"]):
            choice = await cloud.selection(db, actor, pid)
            assert choice.settings.audio_config_id is None
            assert choice.cache_model == (default["provider"], default["model"])
        await db.delete(await db.get(AIConfig, default["id"]))
        await db.commit()
        assert (await cloud.selection(db, listener["id"], pid)).cache_model is None


@FFMPEG
async def test_viewer_cached_export(app, client, make_client, fake_llm):
    _, cfg, pid, cid, base, url = await setup(client, fake_llm)
    viewer = make_client()
    await register(viewer, "viewer")
    await _invite(client, viewer, pid, "viewer", role="viewer")
    await synth(client, url)
    plan = ok(await viewer.get(url))
    assert plan["cached_segments"] == 3
    books = base + "/audiobooks"
    response = ok(await viewer.post(books, json={"chapter_ids": [cid], "format": "m4b"}), 202)
    task = response["task"]
    events = await stream_task(viewer, task)
    done = await wait_task(viewer, task)
    assert done["status"] == "succeeded", (done, events)
    assert events[-1][0] == "done", events
    (row,) = ok(await viewer.get(books))
    assert row["has_srt"] and row["has_lrc"] and row["status"] == "succeeded"
    assert len(fake_llm.audio_calls) == 3
    path = f"{books}/{row['id']}"
    for fmt in ("srt", "lrc"):
        res = await viewer.get(path + "/subtitles", params={"format": fmt})
        assert res.status_code == 200 and "【林夏】" in res.text
        assert res.headers["cache-control"] == "private, no-store"
    assert (await viewer.delete(path)).status_code == 204
    async with app.state.sessionmaker() as db:
        assert (await db.get(MediaObject, row["audio_object_id"])).status == "deleting"


def test_script_golden_vectors():
    content = "🙂雨落。\r\n \r林夏压低了声音说：\n“别怕……\n「我在！」”他回头。"
    paragraphs = script.reader_paragraphs(content)
    assert [p.start for p in paragraphs] == [0, 8, 18, 24]
    parts = script.build_reader_script(paragraphs)
    assert [(p.text, p.speaker, p.emotion) for p in parts] == [
        ("🙂雨落。", None, "neutral"),
        ("林夏压低了声音说：", None, "neutral"),
        ("“别怕……", "林夏", "whisper"),
        ("「我在！」”", "林夏", "whisper"),
        ("他回头。", None, "neutral"),
    ]
    assert all(content[p.start : p.end] == p.text for p in parts)
    blocks = [ReaderBlock(kind="paragraph", start=i, end=j, runs=[]) for i, j in [(0, 2), (2, 4), (4, 6)]]
    assert [p.text for p in script.reader_paragraphs(content, blocks)] == ["🙂雨", "落。"]
    assert list(script.short_sentences("😀" * 120 + "“真的？！……”下一句；再见。")) == [
        "😀" * 120,
        "“真的？！……”",
        "下一句；",
        "再见。",
    ]
    for text_, expected in [
        ("“你好！”小红笑着说。", ("小红", "happy")),
        ("她说：“我并不害怕。”", (None, "neutral")),
        ("小王对小张怒吼：“走！”", ("小王", "angry")),
        ("“你来？”张明说：“好。”", (None, "neutral")),
    ]:
        line = next(p for p in script.build_reader_script(script.reader_paragraphs(text_)) if p.kind == "dialogue")
        assert (line.speaker, line.emotion) == expected
    assert script.segment_hash("openai_compat", "tts-test", "nova", "whisper", 1.001, " “你好！” ") == (
        "78468d5143b2da9a0deb7c67e58d3be8d83824cd8ffa539f6974bc8ff6567a32"
    )


async def test_rich_reader_excludes_private_notes(client):
    content = "章题\n正文🙂。"
    project, chapter, url, scene = await setup_scene(client, content)
    document_url = f"{url}/scenes/{scene['id']}/document"
    draft = save_payload(ok(await client.get(document_url)))
    add_section(draft)
    draft["document"]["sections"][0].update(title="私有标题", content="秘密内容")
    draft["document"]["formatting"] = {
        "version": 1,
        "boundaries": [],
        "inline": [],
        "blocks": [
            {"kind": "heading", "start": 0, "end": 2, "level": 1},
        ],
    }
    ok(await client.put(document_url, json=draft))
    ok(await client.put(url + "/author-notes", json=_notes(scene["id"])))
    plan = ok(await client.get(f"/api/v1/projects/{project['id']}/reader/chapters/{chapter['id']}/cloud-tts"))
    assert [(s["paragraph_start"], s["text"]) for s in plan["segments"]] == [(0, "章题"), (3, "正文🙂。")]
    assert plan["content_hash"] == hashlib.sha256(content.encode()).hexdigest()


async def test_cues_cas_stale_and_one_sentence_edit(client, fake_llm):
    _, _, pid, cid, base, url = await setup(client, fake_llm)
    before = ok(await client.get(url))
    body = {
        "content_hash": before["content_hash"],
        "expected_revision": 0,
        "cues": [
            {"start": before["cues"][0]["start"], "speaker": "明月", "emotion": "sad", "source": "manual"},
        ],
    }
    assert ok(await client.put(url + "/cues", json=body))["segments"][-1]["role"] == "明月"
    assert ok(await client.put(url + "/cues", json=body), 409)["code"] == "stale_revision"
    await synth(client, url)
    saved = ok(await client.get(url))
    ok(
        await client.patch(
            f"/api/v1/projects/{pid}/chapters/{cid}",
            json={
                "content": "天晴了。林夏轻声说：“你好！”",
                "expected_content_revision": 0,
            },
        )
    )
    current = ok(await client.get(url))
    assert current["cues_stale"] and current["cues"][0]["source"] == "rule"
    assert current["segments"][-1]["role"] == "林夏"
    assert current["cached_segments"] == 1
    assert ok(await client.put(url + "/cues", json=body), 409)["code"] == "reader_casting_content_changed"
    assert (
        ok(await client.post(url + "/synthesize", json={"content_hash": before["content_hash"]}), 409)["code"]
        == "reader_casting_content_changed"
    )
    body.update(content_hash=current["content_hash"], expected_revision=1)
    ok(await client.put(url + "/cues", json=body))
    assert (await synth(client, url))["missing_segments"] == 1
    assert len(fake_llm.audio_calls) == 4 and fake_llm.audio_calls[-1]["text"] == "天晴了。"
    assert ok(await client.get(url))["segments"][1:] == saved["segments"][1:]
    await _chapter(client, pid, 3, "")
    await _chapter(client, pid, 2, "天晴了。")
    summary = ok(await client.get(base + "/cloud-tts/chapters-summary"))
    assert [(c["chapter_no"], c["cached_segments"]) for c in summary] == [(1, 3), (2, 1)]


async def test_readonly_permissions_redaction_and_cache_fallback(app, client, fake_llm, make_client, system_admin):
    _, cfg, pid, cid, base, url = await setup(client, fake_llm)
    viewer, nobody = make_client(), make_client()
    await register(viewer, "reader-viewer")
    await register(nobody, "nobody")
    await _invite(client, viewer, pid, "reader-viewer", role="viewer")
    config = base + "/cloud-tts/config"
    body = {"expected_revision": 0, "voices": [], "audio_config_id": cfg["id"]}
    ok(await client.put(config, json=body))
    plan = ok(await viewer.get(url))
    for user in (viewer, system_admin):
        data = ok(await user.get(config))
        assert not data["audio_configs"] and data["effective_audio_source"] == "none"
        assert not data["owner_audio_available"] and data["settings"]["audio_config_id"] is None
        assert all(data[k] is None for k in ("effective_provider", "effective_model", "effective_config_label"))
        assert {c["provider"] for c in data["voice_catalog"]} == {"openai_compat", "minimax", "elevenlabs"}
        for response in [
            await user.put(config, json=body),
            await user.put(url + "/cues", json={"content_hash": plan["content_hash"], "cues": []}),
            await user.post(url + "/preview", json={"text": "测试", "voice_id": "nova"}),
            await user.post(url + "/synthesize", json={}),
        ]:
            assert response.status_code in (403, 404)
    assert (await nobody.get(url)).status_code == (await nobody.get(config)).status_code == 404
    for fill, status in ((False, 400), (True, 403)):
        res = await viewer.post(
            base + "/audiobooks",
            json={
                "chapter_ids": [cid],
                "format": "mp3",
                "synthesize_missing": fill,
            },
        )
        assert res.status_code == status
    assert not fake_llm.audio_calls
    await synth(client, url)
    cached = ok(await viewer.get(url))
    assert cached["cached_segments"] == 3 and cached["active_task"] is None
    assert "tts-test" not in json.dumps(cached)
    oid = cached["segments"][0]["media_object_id"]
    audio = await viewer.get(f"/api/v1/media/{oid}", headers={"Range": "bytes=0-3"})
    assert audio.status_code == 206 and audio.content == b"RIFF"
    assert (await nobody.get(f"/api/v1/media/{oid}")).status_code == 404
    async with app.state.sessionmaker.begin() as db:
        await db.delete(await db.get(AIConfig, cfg["id"]))
    assert ok(await viewer.get(url))["segments"] == cached["segments"]
    assert len(fake_llm.audio_calls) == 3


@pytest.mark.parametrize("change", ["revoke", "viewer"])
async def test_running_editor_loses_grant_mid_sentence(app, client, make_client, fake_llm, change):
    _, _, pid, _, base, url = await setup(client, fake_llm)
    editor = make_client()
    user = await register(editor, "tts-editor")
    member = await _invite(client, editor, pid, "tts-editor", allow_owner_ai=True)
    data = ok(await editor.get(base + "/cloud-tts/config"))
    assert data["owner_audio_available"] and data["effective_audio_source"] == "owner"
    gate = Gate()
    fake_llm.audio_after_gates.extend([None, gate])
    task = ok(await editor.post(url + "/synthesize", json={}), 202)["task"]
    try:
        await gate.wait_reached()
        live = ok(await editor.get(url))
        assert live["cached_segments"] == 1 and live["active_task"]["id"] == task["id"]
        assert ok(await client.get(url))["active_task"] is None
        duplicate = ok(await editor.post(url + "/synthesize", json={}), 202)
        assert duplicate["task"]["task_key"] == task["task_key"]
        if change == "viewer":
            await _set_role(client, pid, user["id"], member["revision"], "viewer")
        else:
            await _revoke(client, pid, user["id"], member["revision"])
    finally:
        gate.release()
    async with asyncio.timeout(10):
        while True:
            async with app.state.sessionmaker() as db:
                row = await db.get(Task, task["id"])
                if row.status in ("failed", "cancelled"):
                    break
            await asyncio.sleep(0.02)
    assert len(fake_llm.audio_calls) == 2
    assert ok(await client.get(url))["cached_segments"] == 1


@pytest.mark.parametrize("limit", ["quota", "budget"])
async def test_preflight_no_provider_or_media_leaks(app, client, fake_llm, limit, monkeypatch):
    owner, config, _, cid, base, url = await setup(client, fake_llm)
    monkeypatch.setattr(ff, "require_available", lambda **kw: None)
    async with app.state.sessionmaker.begin() as db:
        if limit == "quota":
            (await db.get(MediaStorageSettings, 1)).default_quota_bytes = 1
        else:
            await usage.set_budget(
                db, user_id=owner["id"], currency="CNY", limit_nano=usage.amount_to_nano("1"), threshold_percent=80
            )
            await usage.set_price(
                db,
                await db.get(AIConfig, config["id"]),
                currency="CNY",
                audio_call_price_nano=usage.amount_to_nano("2"),
            )
    for res in [
        await client.post(url + "/preview", json={"text": "好", "voice_id": "alloy"}),
        await client.post(url + "/synthesize", json={}),
        await client.post(base + "/audiobooks", json={"chapter_ids": [cid], "format": "mp3"}),
    ]:
        if limit == "quota":
            assert ok(res, 409)["code"] == "media_quota_exceeded"
        else:
            assert "预算" in ok(res, 400)["detail"]
    assert not fake_llm.audio_calls
    async with app.state.sessionmaker() as db:
        for model in (ReaderTtsSegment, MediaObject, AiUsageCall, Task):
            assert not await db.scalar(select(func.count()).select_from(model))


async def test_preview_race_cleans_losing_upload(app, client, fake_llm):
    _, _, _, _, _, url = await setup(client, fake_llm)
    gate = Gate()
    fake_llm.audio_after_gates.append(gate)
    body = {"text": "并发试听", "voice_id": "nova"}
    first = asyncio.create_task(client.post(url + "/preview", json=body))
    try:
        await gate.wait_reached()
        winner = ok(await client.post(url + "/preview", json=body))
    finally:
        gate.release()
    loser = ok(await first)
    assert not winner["cached"] and loser["cached"]
    assert winner["media_object_id"] == loser["media_object_id"]
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(ReaderTtsSegment)) == 1
        assert sorted(await db.scalars(select(MediaObject.status))) == ["deleting", "ready"]


@FFMPEG
async def test_export_fills_missing_once_natural_order_and_mp3_reuse(app, client, fake_llm):
    _, _, pid, cid, base, url = await setup(client, fake_llm, "你好。")
    second = (await _chapter(client, pid, 2, "你好。新的一天。"))["id"]
    params = {"chapter_ids": [second, cid], "format": "m4b", "title": "夜雨", "include_speaker_in_subtitles": False}
    for fmt in ["m4b", "mp3"]:
        result = ok(await client.post(base + "/audiobooks", json=params | {"format": fmt}), 202)
        done = await wait_task(client, result["task"], within=15)
        assert done["status"] == "succeeded", done
        row = ok(await client.get(base + "/audiobooks"))[0]
        assert row["chapter_ids"] == [cid, second]
        assert row["chapter_marks"][1]["start_ms"] == 1150
        assert abs(row["duration_ms"] - 1670) < 70
        assert len(fake_llm.audio_calls) == 2
        res = await client.get(f"/api/v1/media/{row['audio_object_id']}?download=1")
        assert res.status_code == 200 and res.headers["content-disposition"].startswith("attachment")
        assert f"audiobook.{fmt}" in res.headers["content-disposition"]
        assert (b"ftypM4B " in res.content[:16]) == (fmt == "m4b")
    assert (await synth(client, url))["already_cached"]


async def test_cancel_queued_export(app, client, fake_llm, paused_task_dispatch, monkeypatch):
    _, _, _, cid, base, _ = await setup(client, fake_llm)
    monkeypatch.setattr(ff, "require_available", lambda **kwargs: None)
    response = ok(await client.post(base + "/audiobooks", json={"chapter_ids": [cid], "format": "mp3"}), 202)
    path = f"{base}/audiobooks/{response['export']['id']}"
    assert (await client.delete(path)).status_code == 409
    assert (await client.get(path + "/subtitles?format=srt")).status_code == 400
    task = response["task"]
    ok(await client.post(f"/api/v1/tasks/{task['id']}/cancel", params=task_params(task)))
    (row,) = ok(await client.get(base + "/audiobooks"))
    assert row["status"] == "cancelled" and row["error_detail"]
    assert not fake_llm.audio_calls


TABLES = {
    "reader_tts_voices",
    "reader_tts_chapter_cues",
    "reader_tts_settings",
    "reader_tts_segments",
    "reader_audiobook_exports",
}


def _verify_schema(connection):
    inspector = inspect(connection)
    for name in TABLES:
        model = Base.metadata.tables[name]
        assert {c["name"]: c["nullable"] for c in inspector.get_columns(name)} == {
            c.name: c.nullable for c in model.columns
        }
        assert {i["name"] for i in inspector.get_indexes(name) if not i.get("duplicates_constraint")} == {
            i.name for i in model.indexes
        }
        assert {(fk["name"], fk["options"]["ondelete"]) for fk in inspector.get_foreign_keys(name)} == {
            (fk.name, fk.ondelete) for fk in model.foreign_key_constraints
        }
        actual = {c["name"] for c in inspector.get_check_constraints(name)}
        assert actual == {c.name for c in model.constraints if c.name.startswith("ck_")}
        assert {c["name"] for c in inspector.get_unique_constraints(name)} == {
            c.name for c in model.constraints if c.name.startswith("uq_")
        }


async def test_0101_migration_round_trip_and_downgrade_guards(migration_db):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0100")
    await asyncio.to_thread(command.upgrade, cfg, "0101")
    async with engine.begin() as db:
        await db.run_sync(_verify_schema)
        await db.execute(text("INSERT INTO users(id,username,password_hash) VALUES(1,'reader','x')"))
        await db.execute(
            text(
                "INSERT INTO projects(id,user_id,title,genre,premise,style,status) VALUES(1,1,'书','','','','writing')"
            )
        )
        await db.execute(
            text(
                "INSERT INTO chapters(id,project_id,chapter_no,title,content,status,word_count) "
                "VALUES(1,1,1,'第一章','你好','done',2)"
            )
        )
        await db.execute(
            MediaObject.__table__.insert().values(
                id="audio",
                location_id=await db.scalar(text("SELECT id FROM media_storage_locations")),
                storage_key="audio",
                scope="project",
                project_id=1,
                owner_user_id=1,
                kind="audio",
                mime="audio/wav",
            )
        )
    rows = {
        "reader_tts_voices": {"speaker": "甲", "voice_id": "nova"},
        "reader_tts_chapter_cues": {"chapter_id": 1, "content_hash": "f" * 64},
        "reader_tts_settings": {},
        "reader_tts_segments": {
            "segment_hash": "a" * 64,
            "media_object_id": "audio",
            "mime_type": "audio/wav",
            "duration_ms": 10,
            "char_count": 5,
            "provider": "minimax",
            "model": "a",
            "voice_id": "x",
        },
        "reader_audiobook_exports": {"title": "测试", "format": "m4b", "chapter_ids": [1]},
    }
    for table, values in rows.items():
        async with engine.begin() as db:
            await db.execute(Base.metadata.tables[table].insert().values(project_id=1, **values))
        with pytest.raises(RuntimeError, match=table):
            await asyncio.to_thread(command.downgrade, cfg, "0100")
        async with engine.begin() as db:
            assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0101"
            await db.execute(Base.metadata.tables[table].delete())
    for kind in ("reader.tts_synthesize", "reader.audiobook_export"):
        for status in ("queued", "running", "paused"):
            async with engine.begin() as db:
                await db.execute(Task.__table__.insert().values(user_id=1, project_id=1, kind=kind, status=status))
            with pytest.raises(RuntimeError, match="未结束"):
                await asyncio.to_thread(command.downgrade, cfg, "0100")
            async with engine.begin() as db:
                await db.execute(Task.__table__.update().values(status="succeeded"))
    await asyncio.to_thread(command.downgrade, cfg, "0100")
    async with engine.connect() as db:
        assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0100"
        assert not TABLES.intersection(await db.run_sync(lambda conn: inspect(conn).get_table_names()))


def test_sqlite_0101_snapshot_version_and_constraints(tmp_path):
    path = tmp_path / "original.db"
    cfg = _config(path)

    def reject(sql, message):
        broken = tmp_path / "broken.db"
        shutil.copyfile(path, broken)
        with closing(sqlite3.connect(broken)) as db, db:
            db.execute("PRAGMA writable_schema=ON")
            db.execute(sql)
        with pytest.raises(ValueError, match=message):
            _snapshot_revision(broken)

    command.upgrade(cfg, "0100")
    assert _snapshot_revision(path) == "0100"
    reject("UPDATE alembic_version SET version_num='0101'", "云端配音")
    for table in TABLES:
        reject(f"CREATE TABLE {table}(id INTEGER)", table)
    command.upgrade(cfg, "0101")
    assert _snapshot_revision(path) == "0101"
    reject("UPDATE alembic_version SET version_num='0100'", "云端配音")
    for table in TABLES:
        reject(f"UPDATE sqlite_schema SET sql=replace(sql,'ck_{table}_','other_') WHERE name='{table}'", table)
    for table in ("reader_tts_segments", "reader_audiobook_exports"):
        reject(f"UPDATE sqlite_schema SET sql=replace(sql,'AUTOINCREMENT','') WHERE name='{table}'", "AUTOINCREMENT")
    reject(
        "UPDATE sqlite_schema SET sql=replace(sql,'duration_ms > 0','1 = 1') WHERE name='reader_tts_segments'",
        "duration_ms",
    )
    command.downgrade(cfg, "0100")
    assert _snapshot_revision(path) == "0100"


async def test_backup_v30_voices_cues_only_and_legacy_rejection(app, client, fake_llm):
    owner, cfg, pid, cid, base, url = await setup(client, fake_llm)
    config = {
        "expected_revision": 0,
        "audio_config_id": cfg["id"],
        "sentence_pause_ms": 320,
        "voices": [{"speaker": "阿云", "voice_id": "nova", "voice_label": "小云", "speed": 1.14}],
    }
    ok(await client.put(base + "/cloud-tts/config", json=config))
    plan = ok(await client.get(url))
    cue = {"start": plan["cues"][0]["start"], "speaker": "阿云", "emotion": "happy", "source": "ai"}
    ok(await client.put(url + "/cues", json={"content_hash": plan["content_hash"], "cues": [cue]}))
    await synth(client, url)
    estimate = ok(await client.get(f"/api/v1/projects/{pid}/backup/estimate"))
    assert "云端朗读音频缓存与有声书文件保存在原部署实例，导入后保留角色音色与分角配置" in estimate["warnings"]
    data = await _backup(client, pid)
    assert (data["version"], data["app_schema"]) == (30, "0101")
    included = {"reader_tts_voices", "reader_tts_chapter_cues"}
    assert TABLES.intersection(data["tables"]) == included
    (old_cue,) = data["tables"]["reader_tts_chapter_cues"]
    assert "revision" not in old_cue and old_cue["chapter_id"] == cid
    old_cue["revision"] = 98
    imported = (await _import(client, data))["project"]["id"]
    copy = await _backup(client, imported)
    (new_chapter,) = copy["tables"]["chapters"]
    assert new_chapter["id"] != cid
    copied_base = f"/api/v1/projects/{imported}/reader"
    copied = ok(await client.get(f"{copied_base}/chapters/{new_chapter['id']}/cloud-tts"))
    assert copied["cues_revision"] == 0 and copied["cached_segments"] == 0
    assert copied["cues"][0]["speaker"] == "阿云" and copied["segments"][-1]["voice_id"] == "nova"
    assert ok(await client.get(copied_base + "/cloud-tts/config"))["settings"]["revision"] == 0
    for table in included:
        forged = deepcopy(data)
        forged["version"] = 29
        forged["tables"].pop(next(iter(included - {table})))
        with pytest.raises(BadRequestError, match="旧版备份不支持云端朗读"):
            importer.parse_backup(json.dumps(forged).encode())
    for version in range(1, 30):
        migrated = importer.migrate({"tables": {}}, version)
        assert all(migrated["tables"][t] == [] for t in included)
    for model in (ReaderTtsVoice, ReaderTtsChapterCue):
        async with app.state.sessionmaker() as db:
            snapshot = await exporter.prepare_export(db, owner["id"], pid, BackupOptions())
        async with app.state.sessionmaker.begin() as db:
            row = await db.scalar(select(model).where(model.project_id == pid))
            if model is ReaderTtsVoice:
                row.voice_label = "已修改"
            else:
                row.revision += 1
        async with app.state.sessionmaker() as db:
            with pytest.raises(ConflictError, match="云端配音"):
                await exporter.validate_export(db, snapshot)


async def test_agent_undo_deleted_chapter_cues(app, client):
    project, chapter, _, _ = await setup_scene(client, "")
    pid, cid = project["id"], chapter["id"]
    async with app.state.sessionmaker.begin() as db:
        db.add(ReaderTtsChapterCue(project_id=pid, chapter_id=cid, content_hash="a" * 64, cues=[], revision=5))
        await db.flush()
        before = await effects.snapshot(db, pid)
        await db.delete(await db.get(Chapter, cid))
        await db.flush()
        delta = effects.diff(before, await effects.snapshot(db, pid))
    (cue,) = [item for item in delta if item["table"] == "reader_tts_chapter_cues"]
    assert "revision" not in cue["before"]
    async with app.state.sessionmaker.begin() as db:
        await effects.undo(db, pid, delta)
    async with app.state.sessionmaker() as db:
        restored = await db.scalar(select(ReaderTtsChapterCue).where(ReaderTtsChapterCue.chapter_id == cid))
        assert restored.revision == 0 and restored.content_hash == "a" * 64


def test_ffmetadata_and_subtitles():
    raw = "a\\b=c;d#e\r\n[CHAPTER]"
    escaped = r"a\\b\=c\;d\#e [CHAPTER]"
    assert ff.escape_ffmetadata(raw) == escaped
    marks = [ff.AudiobookChapterMark(3, 1, raw, 0, 7505000)]
    assert ff.build_ffmetadata("书#名", marks) == (
        ";FFMETADATA1\ntitle=书\\#名\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=7505000\ntitle=" + escaped + "\n"
    )
    entries = [
        ff.AudiobookSubtitleEntry(0, 1001, "开场。", "@narrator"),
        ff.AudiobookSubtitleEntry(1430, 2540, "“来了！”", "@dialogue"),
        ff.AudiobookSubtitleEntry(7504200, 7505000, "“好。”", "林夏"),
    ]
    srt = ff.build_srt_subtitles(entries)
    assert srt.startswith("1\n00:00:00,000 --> 00:00:01,001\n开场。\n\n2\n")
    assert "02:05:04,200 --> 02:05:05,000\n【林夏】“好。”" in srt
    assert "@" not in srt
    assert "【" not in ff.build_srt_subtitles(entries, include_speaker=False)
    lrc = ff.build_lrc_subtitles(entries, book_title="书名", chapters=marks)
    assert lrc.startswith("[ti:书名]\n") and "[125:04.20]【林夏】“好。”" in lrc
    assert "【林夏】" not in ff.build_lrc_subtitles(entries, book_title="书名", chapters=marks, include_speaker=False)


@pytest.mark.parametrize("fmt", ["mp3", "m4b"])
async def test_render_commands_encoder_fallback_and_errors(monkeypatch, tmp_path, fmt):
    commands = []
    chapter = ff.AudiobookChapterAudio(
        1,
        1,
        "含;#=书名",
        [
            ff.AudiobookSegment(tmp_path / "声音 1.wav", "你好", 0),
            ff.AudiobookSegment(tmp_path / "声音 2.wav", "再见", 1),
        ],
    )
    target = tmp_path / f"book.{fmt}"
    encoders = b" A..... libshine MP3 (codec mp3)\n"
    metadata = {
        "format": {"duration": "0.780"},
        "streams": [{"codec_type": "audio"}],
        "chapters": [{"start_time": "0.0", "end_time": "0.780", "tags": {"title": chapter.title}}],
    }

    async def fake_run(name, args, **kwargs):
        if name == "ffprobe":
            assert "-show_chapters" in args and "-show_entries" in args
            return json.dumps(metadata).encode()
        if "-encoders" in args:
            return encoders
        commands.append(args)
        if "concat" not in args:
            assert ["-ar", "44100", "-ac", "1"] == args[args.index("-ar") : args.index("-ar") + 4]
            assert "pcm_s16le" in args
            ff._silence(Path(args[-1]), 6615)
            return b""
        assert args[args.index("-safe") + 1] == "1"
        listing = Path(args[args.index("-i") + 1])
        assert await asyncio.to_thread(listing.read_text) == "file '0.wav'\nfile '1.wav'\nfile '2.wav'\n"
        assert ff._wav_frames(listing.parent / "1.wav") == 21168
        if fmt == "m4b":
            assert "-map_metadata" in args and "aac" in args and "mp4" in args
            assert r"title=含\;\#\=书名" in (listing.parent / "meta.txt").read_text()
        else:
            assert "libshine" in args
        return b""

    monkeypatch.setattr(ff, "_run", fake_run)

    async def render():
        return await ff.render_audiobook([chapter], target, book_title="恶意\n[CHAPTER]", output_format=fmt)

    result = await render()
    assert result.entries[1].start_ms == 630 and result.duration_ms == 780
    assert all("-vn" in c and "libx264" not in c and chapter.title not in c for c in commands)
    assert not list(tmp_path.glob("reader-audio-*"))
    if fmt == "mp3":
        encoders += b" A....D libmp3lame MPEG\n"
        assert await ff._mp3_encoder(None) == "libmp3lame"
        encoders = b""
        with pytest.raises(ff.FfmpegError, match="MP3 编码器"):
            await render()
    else:
        metadata["chapters"] = []
        with pytest.raises(ff.FfmpegError, match="书签"):
            await render()
        metadata["streams"] = [{"codec_type": "video"}]
        with pytest.raises(ff.FfmpegError, match="音轨"):
            await render()
    with pytest.raises(ff.FfmpegError, match="缺少"):
        await ff.render_audiobook([], target, book_title="空", output_format=fmt)


@FFMPEG
@pytest.mark.parametrize("fmt", ["mp3", "m4b"])
async def test_real_mp3_and_m4b_bookmarks_and_alignment(tmp_path, fmt):
    path = tmp_path / "示例 音频.wav"
    path.write_bytes(wav(200))
    books = [
        ff.AudiobookChapterAudio(
            10,
            1,
            "第一章;雨#夜=\\",
            [
                ff.AudiobookSegment(path, "第一句", 0),
                ff.AudiobookSegment(path, "“第二句”", 0, "林夏"),
                ff.AudiobookSegment(path, "第三句", 12),
            ],
        ),
    ]
    if fmt == "m4b":
        books.append(ff.AudiobookChapterAudio(20, 2, "第二章 云开", [ff.AudiobookSegment(path, "晴了", 0)]))
    target = tmp_path / f"out.{fmt}"
    result = await ff.render_audiobook(books, target, output_format=fmt, book_title="测试书")
    probed = await ff.probe_audiobook_metadata(target)
    assert {s["codec_name"] for s in probed["streams"] if s["codec_type"] == "audio"} == (
        {"aac"} if fmt == "m4b" else {"mp3"}
    )
    if fmt == "m4b":
        assert [(mark["title"], mark["start_ms"], mark["end_ms"]) for mark in probed["chapters"]] == [
            (books[0].title, 0, 2300),
            (books[1].title, 2300, 2500),
        ]
    else:
        assert probed["chapters"] == []
    times = [(0, 200), (420, 620), (1100, 1300)] + ([(2300, 2500)] if fmt == "m4b" else [])
    assert [(entry.start_ms, entry.end_ms) for entry in result.entries] == times
    assert result.duration_ms == probed["duration_ms"] and abs(result.duration_ms - times[-1][1]) < 75
    srt = ff.build_srt_subtitles(result.entries)
    lrc = ff.build_lrc_subtitles(result.entries, book_title="测试", chapters=result.chapter_marks)
    starts = [
        60000 * int(m) + 1000 * int(s) + 10 * int(cs)
        for m, s, cs in re.findall(
            r"\[(\d+):(\d+)\.(\d+)\]",
            lrc,
        )
    ]
    assert starts == [begin for begin, _ in times]
    assert all(f"【{book.title}】" in lrc for book in books)
    assert [int(s) * 1000 + int(ms) for s, ms in re.findall(r"00:00:(\d+),(\d+)", srt)] == [
        t for pair in times for t in pair
    ]


async def test_fallback_duration_and_provider_failure(monkeypatch, app, client, fake_llm):
    _, _, _, cid, base, url = await setup(client, fake_llm)
    monkeypatch.setattr(ff, "require_available", lambda **kw: None)

    async def unavailable(*args, **kwargs):
        raise ff.FfmpegError("未找到 FFprobe")

    monkeypatch.setattr(ff, "probe_audio_duration", unavailable)
    fake_llm.audios = [GeneratedAudio(wav(180), "audio/wav"), GeneratedAudio(b"ID3" + bytes(1500), "audio/mpeg")]
    for index, expected in enumerate((180, 94)):
        res = ok(await client.post(url + "/preview", json={"text": f"测试{index}", "voice_id": "nova"}))
        assert res["duration_ms"] == expected
    created = ok(await client.post(base + "/audiobooks", json={"chapter_ids": [cid], "format": "mp3"}), 202)
    assert (await wait_task(client, created["task"]))["status"] == "failed"
    (failed,) = ok(await client.get(base + "/audiobooks"))
    assert failed["status"] == "failed" and failed["error_detail"] and not failed["audio_object_id"]


@FFMPEG
async def test_failed_publication_recycles_finished_audio(client, app, fake_llm, monkeypatch):
    from app.services.task_engine.handlers.reader_tts import ReaderHandler

    _, _, _, cid, base, url = await setup(client, fake_llm, text="一句话。")
    await synth(client, url)

    async def reject(self, *args, **kwargs):
        raise ConflictError("模拟终态前撤权")

    monkeypatch.setattr(ReaderHandler, "verify_finalization", reject)
    created = ok(await client.post(base + "/audiobooks", json={"chapter_ids": [cid], "format": "mp3"}), 202)
    assert (await wait_task(client, created["task"]))["status"] == "failed"
    (row,) = ok(await client.get(base + "/audiobooks"))
    assert row["status"] == "failed" and row["audio_object_id"] is None
    async with app.state.sessionmaker() as db:
        objects = {obj.source: obj.status for obj in await db.scalars(select(MediaObject))}
        assert objects == {"reader.cloud_tts": "ready", "reader.audiobook_export": "deleting"}


async def test_editor_shared_model_meter_and_stream(app, client, fake_llm, make_client):
    owner, _, pid, cid, _, url = await setup(client, fake_llm, text="甲。乙。")
    editor = make_client()
    actor = await register(editor, "narrator")
    await _invite(client, editor, pid, "narrator", allow_owner_ai=True)
    task = ok(await editor.post(url + "/synthesize", json={}), 202)["task"]
    events = await stream_task(editor, task)
    assert events[-1][0] == "done", events
    async with app.state.sessionmaker() as db:
        calls = list(await db.scalars(select(AiUsageCall)))
        assert len(calls) == 2
        for call in calls:
            assert call.kind == "reader.cloud_tts" and call.chapter_id == cid
            assert call.actor_id == actor["id"] and call.payer_id == owner["id"] and call.author_paid
    assert (await synth(client, url))["already_cached"] and len(fake_llm.audio_calls) == 2


async def test_budget_counts_missing_distinct_sentences(app, client, fake_llm):
    owner, config, _, _, _, url = await setup(client, fake_llm, text="重复。重复。第二句。")
    async with app.state.sessionmaker.begin() as db:
        await usage.set_budget(db, user_id=owner["id"], currency="CNY", limit_nano=usage.amount_to_nano("1"),
                               threshold_percent=80)
        await usage.set_price(db, await db.get(AIConfig, config["id"]), currency="CNY",
                              audio_call_price_nano=usage.amount_to_nano("0.6"))
    assert "预算" in ok(await client.post(url + "/synthesize", json={}), 400)["detail"]
    assert not fake_llm.audio_calls


async def test_cancel_running_preserves_first_segment(client, fake_llm):
    _, _, _, _, _, url = await setup(client, fake_llm)
    gate = Gate()
    fake_llm.audio_after_gates.extend([None, gate])
    task = ok(await client.post(url + "/synthesize", json={}), 202)["task"]
    try:
        await gate.wait_reached()
        ok(await client.post(f"/api/v1/tasks/{task['id']}/cancel", params=task_params(task)))
        assert (await wait_task(client, task))["status"] == "cancelled"
    finally:
        gate.release()
    assert len(fake_llm.audio_calls) == 2
    assert ok(await client.get(url))["cached_segments"] == 1
    assert (await synth(client, url))["missing_segments"] == 2


@FFMPEG
async def test_audiobook_list_hides_other_users_task_identity(client, fake_llm, make_client):
    _, _, pid, cid, base, url = await setup(client, fake_llm, text="甲。乙。")
    await synth(client, url)
    created = ok(await client.post(base + "/audiobooks", json={"chapter_ids": [cid], "format": "mp3"}), 202)
    assert (await wait_task(client, created["task"]))["status"] == "succeeded"

    viewer = make_client()
    await register(viewer, "reader_view")
    await _invite(client, viewer, pid, "reader_view", role="viewer")

    (owner_row,) = ok(await client.get(base + "/audiobooks"))
    (viewer_row,) = ok(await viewer.get(base + "/audiobooks"))
    assert owner_row["task_id"] == created["task"]["id"] and owner_row["task_key"] == created["task"]["task_key"]
    assert viewer_row["task_id"] is None and viewer_row["task_key"] is None
    assert viewer_row["audio_object_id"] == owner_row["audio_object_id"]

"""短剧画布四类模型偏好（文本/图片/视频/音频）：权限、并发、失效、迁移 0093、快照与全链路任务优先级。"""

import asyncio
import json
import sqlite3
import threading
import time
from contextlib import closing
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import delete, inspect, select

from app.ai.providers.base import GeneratedAudio, GeneratedImage
from app.models import AIConfig, User
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasModelPreference
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_generation import _enable_drama, _png_bytes
from tests.test_drama_canvas_m4 import _make_wav_bytes
from tests.test_drama_episode_models import share
from tests.test_drama_transfer import _seed_native
from tests.test_project_transfer import _backup, _import
from tests.test_serialization_concurrency import settings_overrides as settings_overrides
from tests.test_task_worker_migration import migration_db as migration_db

EMPTY = {
    "text": None,
    "image": None,
    "video": None,
    "audio": None,
    "audio_bgm": None,
    "audio_sfx": None,
    "lip_sync": None,
    "image_remove_bg": None,
    "image_upscale": None,
    "video_upscale": None,
    "video_interpolate": None,
}


def _model_values(response):
    result = response.json()
    assert set(result) == {*EMPTY, "instances"}
    assert set(result["instances"]) == set(EMPTY)
    for kind in EMPTY:
        assert (result["instances"][kind] is None) == (result[kind] is None)
    return {kind: result[kind] for kind in EMPTY}


async def _add_config(db, uid: int, kind: str) -> tuple[int, str]:
    row = AIConfig(user_id=uid, name=kind, provider="openai_compat", model=kind, model_type=kind, api_key_enc="unused")
    db.add(row)
    await db.flush()
    return row.id, row.instance_key


async def test_canvas_models_private_per_user_and_canvas(app, client, make_client, system_admin):
    await _enable_drama(system_admin)
    await register(client, "alice")
    pid = (await create_project(client, title="画布模型测试作品"))["id"]
    sid = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "第一季"})).json()["id"]
    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "主画布"})).json()["id"]
    path = f"{BASE}/canvases/{cid}/models"

    initial = await client.get(path)
    assert initial.status_code == 200 and _model_values(initial) == EMPTY
    assert "no-store" in initial.headers["cache-control"]

    editor, viewer, stranger = make_client(), make_client(), make_client()
    uid = await share(client, editor, pid, "canvas-model-editor", "editor")
    await share(client, viewer, pid, "canvas-model-viewer", "viewer")
    await register(stranger, "canvas-model-stranger")

    async with app.state.sessionmaker.begin() as db:
        author = await db.scalar(select(User.id).where(User.username == "alice"))
        text_id, text_key = await _add_config(db, author, "text")
        image_id, _ = await _add_config(db, author, "image")
        video_id, _ = await _add_config(db, author, "video")
        audio_id, _ = await _add_config(db, author, "audio")
        lip_sync_id, _ = await _add_config(db, author, "lip_sync")
        editor_text_id, _ = await _add_config(db, uid, "text")
        editor_audio_id, _ = await _add_config(db, uid, "audio")

    saved = {**EMPTY, "text": text_id, "image": image_id, "video": video_id, "audio": audio_id, "lip_sync": lip_sync_id}
    patched = await client.patch(path, json=saved)
    assert patched.is_success and _model_values(patched) == saved
    assert "no-store" in patched.headers["cache-control"]
    assert patched.json()["instances"]["text"] == text_key

    # 同账号第二设备可见相同偏好，并支持并发修改不同槽位互不覆盖
    device = make_client()
    assert (await device.post("/api/v1/auth/login", json={"username": "alice", "password": "secret123"})).is_success
    assert _model_values(await device.get(path)) == saved
    assert _model_values(await client.patch(path, json=EMPTY)) == EMPTY
    r1, r2 = await asyncio.gather(
        device.patch(path, json={"text": text_id}),
        client.patch(path, json={"audio": audio_id}),
    )
    assert r1.is_success and r2.is_success, (r1.text, r2.text)
    assert _model_values(
        await client.patch(path, json={"image": image_id, "video": video_id, "lip_sync": lip_sync_id})
    ) == saved

    # 同剧第二张画布与协作者之间严格隔离
    second_cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "第二画布"})).json()["id"]
    assert _model_values(await client.get(f"{BASE}/canvases/{second_cid}/models")) == EMPTY
    assert _model_values(await editor.get(path)) == EMPTY
    assert _model_values(
        await editor.patch(path, json={"text": editor_text_id, "audio": editor_audio_id})
    ) == {**EMPTY, "text": editor_text_id, "audio": editor_audio_id}
    assert _model_values(await client.get(path)) == saved

    # 查看者可读空、不可写；陌生人读写均 404
    assert _model_values(await viewer.get(path)) == EMPTY
    assert (await viewer.patch(path, json={"text": None})).status_code in (403, 404)
    assert (await stranger.get(path)).status_code == 404
    assert (await stranger.patch(path, json={"text": None})).status_code == 404

    # 校验他人配置 404、错误类型 400、布尔值/非法 UUID 422、实例不匹配 409
    assert (await client.patch(path, json={"text": editor_text_id})).status_code == 404
    assert (await client.patch(path, json={"audio": video_id})).status_code == 400
    assert (await client.patch(path, json={"image": True})).status_code == 422
    bad_uuid = await client.patch(
        path, json={"text": text_id, "expected_instances": {"text": "not-a-uuid"}}
    )
    assert bad_uuid.status_code == 422
    stale_inst = await client.patch(
        path,
        json={"text": text_id, "expected_instances": {"text": str(uuid4())}},
    )
    assert stale_inst.status_code == 409 and stale_inst.json()["code"] == "drama_model_changed"
    assert _model_values(await client.get(path)) == saved

    # 跨标签页账号头不匹配 409
    mismatch = {"X-Editor-Actor-Id": str(uid)}
    assert (await client.get(path, headers=mismatch)).status_code == 409
    assert (await client.patch(path, json={"text": None}, headers=mismatch)).status_code == 409

    # 单项清空保留其余四项；改类自动投影为空；删除触发 SET NULL
    assert _model_values(await client.patch(path, json={"image": None})) == {**saved, "image": None}
    async with app.state.sessionmaker.begin() as db:
        (await db.get(AIConfig, video_id)).model_type = "image"
    assert _model_values(await client.get(path)) == {
        **EMPTY, "text": text_id, "audio": audio_id, "lip_sync": lip_sync_id
    }
    assert (await client.delete(f"/api/v1/ai-configs/{text_id}")).is_success
    assert _model_values(await client.get(path)) == {**EMPTY, "audio": audio_id, "lip_sync": lip_sync_id}

    # 单书备份排除个人画布模型偏好
    backup = await _backup(client, pid)
    assert "drama_canvas_model_preferences" not in backup["tables"]
    copied = (await _import(client, backup))["project"]["id"]
    sid2 = (await client.get(f"{BASE}/projects/{copied}/series")).json()[0]["id"]
    cid2 = (await client.get(f"{BASE}/series/{sid2}/canvases")).json()[0]["id"]
    assert _model_values(await client.get(f"{BASE}/canvases/{cid2}/models")) == EMPTY


async def test_canvas_models_migration_0093_and_snapshot_restore(migration_db, tmp_path):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0092")
    await asyncio.to_thread(command.upgrade, cfg, "0093")
    table = DramaCanvasModelPreference.__table__
    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
        await _seed_native(db)

        def _check_shape(conn):
            view = inspect(conn)
            assert view.get_pk_constraint(table.name)["constrained_columns"] == ["canvas_id", "user_id"]
            # 0093 冻结 4 类模型偏好外键（lip_sync 由 0095 新增，audio_bgm/audio_sfx 由 0096 新增，
            # image_remove_bg/image_upscale 由 0097 新增）
            later_fks = {
                "fk_drama_canvas_model_preferences_lip_sync_config_id_ai_configs",
                "fk_drama_canvas_model_preferences_audio_bgm_config_id_ai_configs",
                "fk_drama_canvas_model_preferences_audio_sfx_config_id_ai_configs",
                "fk_drama_canvas_model_preferences_image_remove_bg_config_id_ai_configs",
                "fk_drama_canvas_model_preferences_image_upscale_config_id_ai_configs",
                "fk_drama_canvas_model_preferences_video_upscale_config_id_ai_configs",
                "fk_drama_canvas_model_preferences_video_interpolate_config_id_ai_configs",
            }
            expected_0093_fks = {
                k.name: k.ondelete
                for k in table.foreign_key_constraints
                if k.name not in later_fks
            }
            actual_0093_fks = {k["name"]: k["options"].get("ondelete") for k in view.get_foreign_keys(table.name)}
            assert actual_0093_fks == expected_0093_fks

        await db.run_sync(_check_shape)
        await db.execute(User.__table__.insert().values(id=2, username="editor", password_hash="synthetic"))
        await db.execute(DramaCanvas.__table__.insert().values(id=1, series_id=1, name="迁移画布"))
        await db.execute(
            AIConfig.__table__.insert().values(
                id=1, user_id=1, name="audio-cfg", provider="openai_compat", model="tts-1",
                model_type="audio", api_key_enc="unused",
            )
        )
        await db.execute(table.insert().values(canvas_id=1, user_id=1, audio_config_id=1))
        await db.execute(table.insert().values(canvas_id=1, user_id=2))
        await db.execute(delete(User).where(User.id == 2))
        assert (await db.scalars(select(table.c.user_id))).all() == [1]

    if engine.dialect.name == "sqlite":
        snapshot, restored = tmp_path / "snapshot-0093", tmp_path / "restored-0093.db"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, restored) == "0093"
        with closing(sqlite3.connect(restored)) as conn:
            assert conn.execute(
                "SELECT canvas_id,user_id,audio_config_id FROM drama_canvas_model_preferences"
            ).fetchall() == [(1, 1, 1)]
        with closing(sqlite3.connect(snapshot)) as conn:
            conn.execute("DROP TABLE drama_canvas_model_preferences")
        with pytest.raises(ValueError, match="短剧画布模型偏好"):
            await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "broken-0093.db")

    # 有非空偏好时拒绝有损降级
    with pytest.raises(RuntimeError, match="画布模型偏好"):
        await asyncio.to_thread(command.downgrade, cfg, "0092")

    # 删除配置置空外键，删除画布级联清除后可干净降级至 0092
    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
        await db.execute(delete(AIConfig).where(AIConfig.id == 1))
        assert (await db.execute(select(table.c.audio_config_id))).one() == (None,)
        await db.execute(delete(DramaCanvas).where(DramaCanvas.id == 1))
        assert not (await db.scalars(select(table.c.user_id))).all()
    await asyncio.to_thread(command.downgrade, cfg, "0092")


async def test_canvas_models_end_to_end_task_and_preview_precedence(app, client, system_admin, fake_llm):
    await _enable_drama(system_admin)
    await register(client, "canvas-model-director")
    pid = (await create_project(client, title="模型联动短剧"))["id"]

    # 创建每类 2 套模型：默认 vs 备选（其中默认图片用 dall-e-3 限 0 参考图，备选用 gemini 支持多参考图）
    txt_default = await create_ai_config(
        client, name="默认文本", model_type="text", model="gpt-4o-mini", is_default=True
    )
    txt_alt = await create_ai_config(
        client, name="备选文本", model_type="text", model="gpt-4o-pro", is_default=False
    )
    img_default = await create_ai_config(
        client, name="默认图片", model_type="image", model="dall-e-3", is_default=True
    )
    img_alt = await create_ai_config(
        client,
        name="备选图片",
        provider="gemini",
        model_type="image",
        model="gemini-2.5-flash-image",
        is_default=False,
    )
    await create_ai_config(client, name="默认音频", model_type="audio", model="tts-1", is_default=True)
    aud_alt = await create_ai_config(
        client, name="备选音频", model_type="audio", model="tts-1-hd", is_default=False
    )

    sid = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "第一季"})).json()["id"]
    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "模型切换画布"})).json()["id"]

    # 在画布顶部全部切换到备选模型
    set_res = await client.patch(
        f"{BASE}/canvases/{cid}/models",
        json={"text": txt_alt["id"], "image": img_alt["id"], "audio": aud_alt["id"]},
    )
    assert set_res.is_success, set_res.text

    n_text_canvas = str(uuid4())
    n_text_pinned = str(uuid4())
    n_script = str(uuid4())
    n_img_canvas = str(uuid4())
    n_img_pinned = str(uuid4())
    n_audio = str(uuid4())

    ops_res = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": n_text_canvas, "type": "text", "x": 0, "y": 0, "text": "写一段雨夜开场"},
                {
                    "op": "add_node", "id": n_text_pinned, "type": "text", "x": 0, "y": 140,
                    "text": "单独绑定默认文本", "settings": {"ai_config_id": txt_default["id"]},
                },
                {"op": "add_node", "id": n_script, "type": "script", "x": 0, "y": 280, "text": "拆分为两镜剧本"},
                {"op": "add_node", "id": n_img_canvas, "type": "image", "x": 300, "y": 0, "text": "霓虹古巷人物"},
                {
                    "op": "add_node", "id": n_img_pinned, "type": "image", "x": 300, "y": 200,
                    "text": "单节点绑定 dall-e-3",
                    "settings": {"ai_config_id": img_default["id"], "aspect_ratio": "1:1"},
                },
                {"op": "add_node", "id": n_audio, "type": "audio", "x": 600, "y": 0, "text": "今夜风雪很大"},
            ],
        },
    )
    assert ops_res.is_success, ops_res.text

    # 1. 输入预览：未绑定节点跟随画布备选图片模型（gemini 支持参考图），单节点绑定仍优先（dall-e-3 限 0）
    prev_canvas = (await client.get(f"{BASE}/canvases/{cid}/nodes/{n_img_canvas}/inputs")).json()
    prev_pinned = (await client.get(f"{BASE}/canvases/{cid}/nodes/{n_img_pinned}/inputs")).json()
    assert prev_canvas["max_reference_images"] is not None and prev_canvas["max_reference_images"] > 0
    assert prev_pinned["max_reference_images"] == 0

    # 2. 文本节点运行：省略 ai_config_id 跟随画布备选文本；单节点绑定仍优先；显式 ai_config_id=None 强制走默认
    fake_llm.push("跟随画布结果")
    fake_llm.push("单节点绑定结果")
    fake_llm.push("显式默认结果")
    t1 = (await client.post(f"{BASE}/canvases/{cid}/nodes/{n_text_canvas}/run", json={})).json()
    assert (await wait_task(client, t1))["status"] == "succeeded"
    t2 = (await client.post(f"{BASE}/canvases/{cid}/nodes/{n_text_pinned}/run", json={})).json()
    assert (await wait_task(client, t2))["status"] == "succeeded"
    t3 = (await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_text_canvas}/run",
        json={"ai_config_id": None, "expected_config_instance_key": txt_default["instance_key"]},
    )).json()
    assert (await wait_task(client, t3))["status"] == "succeeded"
    assert [c["model"] for c in fake_llm.calls[:3]] == ["gpt-4o-pro", "gpt-4o-mini", "gpt-4o-mini"]

    # 3. 音频节点运行：省略 ai_config_id 跟随画布备选音频模型 tts-1-hd
    fake_llm.audios.append(GeneratedAudio(data=_make_wav_bytes(0.4), mime_type="audio/wav"))
    t_aud = (await client.post(f"{BASE}/canvases/{cid}/nodes/{n_audio}/run", json={})).json()
    assert (await wait_task(client, t_aud))["status"] == "succeeded"
    assert fake_llm.audio_calls[-1]["model"] == "tts-1-hd"

    # 4. 脚本节点拆镜 + 2×2 宫格生成：均动态跟随画布模型且宫格节点不固化 ai_config_id
    shots_payload = json.dumps(
        {
            "shots": [
                {
                    "index": 1,
                    "title": "镜一",
                    "shot_size": "中景",
                    "camera_move": "推",
                    "visual_prompt": "雪夜剑客",
                    "video_prompt": "推镜",
                    "dialogue": "",
                    "duration_seconds": 5,
                },
                {
                    "index": 2,
                    "title": "镜二",
                    "shot_size": "特写",
                    "camera_move": "定",
                    "visual_prompt": "寒光剑锋",
                    "video_prompt": "固定",
                    "dialogue": "",
                    "duration_seconds": 4,
                },
            ]
        },
        ensure_ascii=False,
    )
    fake_llm.push(shots_payload)
    t_script = (await client.post(f"{BASE}/canvases/{cid}/nodes/{n_script}/run", json={})).json()
    assert (await wait_task(client, t_script, within=15))["status"] == "succeeded"
    assert fake_llm.calls[-1]["model"] == "gpt-4o-pro"

    fake_llm.images.append(GeneratedImage(data=_png_bytes(320, 180, (20, 60, 120)), mime_type="image/png"))
    grid_res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_script}/generate-grid",
        json={"cols": 2, "rows": 2, "expected_config_instance_key": img_alt["instance_key"], "auto_run": True},
    )
    assert grid_res.is_success, grid_res.text
    grid_out = grid_res.json()
    assert (await wait_task(client, (grid_out["task_id"], grid_out["task_key"]), within=15))["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["model"] == "gemini-2.5-flash-image"
    grid_node = next(n for n in grid_out["canvas"]["nodes"] if n["id"] == grid_out["grid_node_id"])
    assert "ai_config_id" not in grid_node["settings"]

    # 5. edit-image 与 character-sheet：显式 ai_config_id=None 回退画布备选图片模型，不固化节点且核验 instance_key
    fake_llm.images.append(GeneratedImage(data=_png_bytes(320, 180, (90, 30, 30)), mime_type="image/png"))
    t_img = (await client.post(f"{BASE}/canvases/{cid}/nodes/{n_img_canvas}/run", json={})).json()
    assert (await wait_task(client, t_img, within=15))["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["model"] == "gemini-2.5-flash-image"

    # 错误 instance_key 必须 409 拒绝
    bad_sheet = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img_canvas}/character-sheet",
        json={
            "sheet_type": "turnaround_3view",
            "ai_config_id": None,
            "expected_config_instance_key": img_default["instance_key"],
        },
    )
    assert bad_sheet.status_code == 409 and bad_sheet.json()["code"] == "drama_model_changed"

    # 携带正确画布模型 instance_key 执行成功且派生节点不写死 ai_config_id
    fake_llm.images.append(GeneratedImage(data=_png_bytes(480, 270, (40, 120, 80)), mime_type="image/png"))
    sheet_res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img_canvas}/character-sheet",
        json={
            "sheet_type": "turnaround_3view",
            "ai_config_id": None,
            "expected_config_instance_key": img_alt["instance_key"],
        },
    )
    assert sheet_res.is_success, sheet_res.text
    sheet_out = sheet_res.json()
    assert (await wait_task(client, sheet_out["task"], within=15))["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["model"] == "gemini-2.5-flash-image"
    sheet_node = next(n for n in sheet_out["canvas"]["nodes"] if n["id"] == sheet_out["node_id"])
    assert "ai_config_id" not in sheet_node["settings"]

    # 单节点原绑定了 dall-e-3，经 edit-image 传入 ai_config_id=None 后清空单节点绑定并按画布备选模型 gemini 重打光
    fake_llm.images.append(GeneratedImage(data=_png_bytes(320, 320, (120, 80, 20)), mime_type="image/png"))
    t_pinned = (await client.post(f"{BASE}/canvases/{cid}/nodes/{n_img_pinned}/run", json={})).json()
    assert (await wait_task(client, t_pinned, within=15))["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["model"] == "dall-e-3"

    fake_llm.images.append(GeneratedImage(data=_png_bytes(320, 320, (150, 90, 40)), mime_type="image/png"))
    edit_res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img_pinned}/edit-image",
        json={
            "mode": "upscale",
            "output_mode": "new_version",
            "ai_config_id": None,
            "expected_config_instance_key": img_alt["instance_key"],
        },
    )
    assert edit_res.is_success, edit_res.text
    edit_out = edit_res.json()
    assert (await wait_task(client, (edit_out["task_id"], edit_out["task_key"]), within=15))["status"] == "succeeded"
    assert fake_llm.image_calls[-1]["model"] == "gemini-2.5-flash-image"
    refreshed_pinned = next(n for n in edit_out["canvas"]["nodes"] if n["id"] == n_img_pinned)
    assert "ai_config_id" not in refreshed_pinned["settings"]

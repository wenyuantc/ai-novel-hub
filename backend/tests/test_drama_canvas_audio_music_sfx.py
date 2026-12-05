"""短剧画布三模式音频（TTS/BGM/SFX）、模式路由、冻结模式、字幕/对口型隔离、备份 v27 与 0096 迁移守卫测试。"""

import io
import json
import math
import struct
import wave
from copy import deepcopy
from uuid import uuid4

import pytest
from alembic import command
from pydantic import ValidationError
from sqlalchemy import text

from app.ai.providers.base import GeneratedAudio
from app.core.errors import BadRequestError
from app.plugins.drama.agent_tools import AgentNodeSettings
from app.plugins.drama.canvas_schemas import validate_node_settings
from app.plugins.drama.services.canvas_timeline import (
    _extract_upstream_dialogue_for_clip,
    collect_connected_audio_tracks,
)
from app.services.backups.sqlite_restore import _snapshot_revision
from app.services.project_transfer import exporter
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_consistency_migration import _engine
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_project_transfer import _backup, _import
from tests.test_setting_fields_migration import _config

BASE = "/api/v1/plugins/drama"


def _make_wav_bytes(duration_sec: float = 0.6, sample_rate: int = 8000) -> bytes:
    nframes = int(duration_sec * sample_rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        frames = bytearray()
        for i in range(nframes):
            amp = int(12000 * math.sin(2.0 * math.pi * 440.0 * i / sample_rate))
            frames.extend(struct.pack("<h", amp))
        wav.writeframes(bytes(frames))
    return buf.getvalue()


def test_audio_and_video_strict_settings_validation_and_gemini_schema():
    # 1) duration_seconds 拒绝 bool / 数字字符串 / NaN / Inf
    for bad in (True, False, "15", float("nan"), float("inf")):
        with pytest.raises((ValueError, ValidationError, BadRequestError)):
            validate_node_settings("audio", {"audio_mode": "bgm", "duration_seconds": bad})
        with pytest.raises((ValueError, ValidationError, BadRequestError)):
            validate_node_settings("video", {"duration_seconds": bad})

    # 2) video 严格整型，不接受小数
    with pytest.raises((ValueError, ValidationError, BadRequestError)):
        validate_node_settings("video", {"duration_seconds": 5.5})
    assert validate_node_settings("video", {"duration_seconds": 5})["duration_seconds"] == 5

    # 3) BGM: 3-300s、instrumental、style_tags，禁止 TTS/SFX 字段
    bgm = validate_node_settings(
        "audio",
        {"audio_mode": "bgm", "duration_seconds": 15.5, "instrumental": True, "style_tags": ["古风", "悬疑"]},
    )
    assert bgm == {"audio_mode": "bgm", "duration_seconds": 15.5, "instrumental": True, "style_tags": ["古风", "悬疑"]}
    for bad_bgm in (
        {"audio_mode": "bgm", "duration_seconds": 2.9},
        {"audio_mode": "bgm", "duration_seconds": 301},
        {"audio_mode": "bgm", "voice": "alloy"},
        {"audio_mode": "bgm", "prompt_influence": 0.5},
        {"audio_mode": "bgm", "loop": True},
    ):
        with pytest.raises((ValueError, ValidationError, BadRequestError)):
            validate_node_settings("audio", bad_bgm)

    # 4) SFX: 0.5-30s、prompt_influence 0-1、loop、style_tags，禁止 TTS/BGM 字段
    sfx = validate_node_settings(
        "audio",
        {"audio_mode": "sfx", "duration_seconds": 0.5, "prompt_influence": 0.7, "loop": True, "style_tags": ["雨声"]},
    )
    assert sfx["duration_seconds"] == 0.5 and sfx["loop"] is True
    for bad_sfx in (
        {"audio_mode": "sfx", "duration_seconds": 0.4},
        {"audio_mode": "sfx", "duration_seconds": 30.5},
        {"audio_mode": "sfx", "prompt_influence": 1.2},
        {"audio_mode": "sfx", "instrumental": True},
        {"audio_mode": "sfx", "speed": 1.1},
    ):
        with pytest.raises((ValueError, ValidationError, BadRequestError)):
            validate_node_settings("audio", bad_sfx)

    # 5) TTS: 禁止 duration_seconds / instrumental / style_tags / prompt_influence / loop
    for bad_tts in (
        {"duration_seconds": 5},
        {"audio_mode": "tts", "instrumental": True},
        {"audio_mode": "tts", "style_tags": ["古风"]},
        {"audio_mode": "tts", "loop": True},
    ):
        with pytest.raises((ValueError, ValidationError, BadRequestError)):
            validate_node_settings("audio", bad_tts)

    # 6) AgentNodeSettings JSON Schema 无 Gemini 不支持的 anyOf/prefixItems 复杂嵌套问题
    schema = AgentNodeSettings.model_json_schema()
    props = schema["properties"]
    for field in ("audio_mode", "instrumental", "style_tags", "prompt_influence", "loop", "duration_seconds"):
        assert field in props


async def test_canvas_audio_bgm_sfx_routing_freeze_lip_sync_subtitles_and_timeline(
    app, client, system_admin, fake_llm
):
    await _enable_drama(system_admin)
    await register(client)
    proj = await create_project(client, title="音乐音效联调")
    series = (await client.post(f"{BASE}/projects/{proj['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "声画画布"})).json()
    cid = canvas["id"]

    tts_cfg = await create_ai_config(client, name="主TTS", provider="openai_compat", model_type="audio", model="tts-1")
    bgm_cfg = await create_ai_config(
        client, name="配乐模型", provider="elevenlabs", model_type="audio", model="music_v1"
    )
    sfx_cfg = await create_ai_config(
        client, name="音效模型", provider="openai_compat", model_type="audio", model="sfx-v1"
    )
    ls_cfg = await create_ai_config(client, name="对口型", provider="kling", model_type="lip_sync", model="kling-ls")

    # 绑定画布模型偏好（含 audio_bgm / audio_sfx 子槽位）
    patched = await client.patch(
        f"{BASE}/canvases/{cid}/models",
        json={"audio": tts_cfg["id"], "audio_bgm": bgm_cfg["id"], "audio_sfx": sfx_cfg["id"], "lip_sync": ls_cfg["id"]},
    )
    assert patched.status_code == 200, patched.text
    models_body = patched.json()
    assert models_body["audio"] == tts_cfg["id"]
    assert models_body["audio_bgm"] == bgm_cfg["id"]
    assert models_body["audio_sfx"] == sfx_cfg["id"]

    bgm_id, sfx_id, tts_id, vid_id = (str(uuid4()) for _ in range(4))
    res = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": canvas["revision"],
            "ops": [
                {
                    "op": "add_node",
                    "id": bgm_id,
                    "type": "audio",
                    "x": 0,
                    "y": 0,
                    "text": "",
                    "settings": {
                        "audio_mode": "bgm",
                        "duration_seconds": 15,
                        "instrumental": True,
                        "style_tags": ["古风", "悬疑", "弦乐"],
                    },
                },
                {
                    "op": "add_node",
                    "id": sfx_id,
                    "type": "audio",
                    "x": 0,
                    "y": 240,
                    "text": "雨夜石板脚步声",
                    "settings": {
                        "audio_mode": "sfx",
                        "duration_seconds": 2.5,
                        "prompt_influence": 0.6,
                        "loop": True,
                    },
                },
                {
                    "op": "add_node",
                    "id": tts_id,
                    "type": "audio",
                    "x": 0,
                    "y": 480,
                    "text": "苏棠：今夜风紧，小心行事。",
                    "settings": {"audio_mode": "tts", "voice": "nova"},
                },
                {"op": "add_node", "id": vid_id, "type": "video", "x": 400, "y": 120, "text": "雨夜长廊"},
                {"op": "add_edge", "source_id": bgm_id, "target_id": vid_id, "role": "audio"},
            ],
        },
    )
    assert res.status_code == 200, res.text
    rev = res.json()["revision"]

    # 1) BGM 生成：仅靠 style_tags 也能生成，自动路由到 audio_bgm (music_v1)，结果冻结 audio_mode="bgm"
    fake_llm.audios.append(GeneratedAudio(data=_make_wav_bytes(1.0), mime_type="audio/wav", duration_ms=1000))
    run_bgm = await client.post(f"{BASE}/canvases/{cid}/nodes/{bgm_id}/run", json={})
    assert run_bgm.status_code == 202, run_bgm.text
    done_bgm = await wait_task(client, run_bgm.json())
    assert done_bgm["status"] == "succeeded", done_bgm
    assert fake_llm.music_calls and fake_llm.music_calls[0]["model"] == "music_v1"

    # 2) SFX 生成：路由到 audio_sfx (sfx-v1)，结果冻结 audio_mode="sfx" 与 loop=True
    fake_llm.audios.append(GeneratedAudio(data=_make_wav_bytes(0.8), mime_type="audio/wav", duration_ms=800))
    run_sfx = await client.post(f"{BASE}/canvases/{cid}/nodes/{sfx_id}/run", json={})
    assert run_sfx.status_code == 202, run_sfx.text
    done_sfx = await wait_task(client, run_sfx.json())
    assert done_sfx["status"] == "succeeded", done_sfx
    assert fake_llm.sfx_calls and fake_llm.sfx_calls[0]["model"] == "sfx-v1"

    # 3) 清除 audio_sfx 槽位后再跑 SFX：回退至主槽位 audio (tts-1)
    cleared = await client.patch(f"{BASE}/canvases/{cid}/models", json={"audio_sfx": None})
    assert cleared.status_code == 200 and cleared.json()["audio_sfx"] is None
    fake_llm.audios.append(GeneratedAudio(data=_make_wav_bytes(0.5), mime_type="audio/wav", duration_ms=500))
    run_sfx2 = await client.post(f"{BASE}/canvases/{cid}/nodes/{sfx_id}/run", json={})
    assert run_sfx2.status_code == 202, run_sfx2.text
    done_sfx2 = await wait_task(client, run_sfx2.json())
    assert done_sfx2["status"] == "succeeded"
    assert fake_llm.sfx_calls[-1]["model"] == "tts-1"

    # 4) 本地上传冻结当前节点模式（上传到 TTS 节点 -> audio_mode="tts"）
    up_tts = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{tts_id}/upload",
        files={"file": ("voice.wav", _make_wav_bytes(0.5), "audio/wav")},
    )
    assert up_tts.status_code == 201, up_tts.text
    assert up_tts.json()["params"]["audio_mode"] == "tts"

    # 5) 节点复制保留 BGM 参数不受视频时长约束误杀（15s > 视频最大时长）
    dup = await client.post(f"{BASE}/canvases/{cid}/nodes/{bgm_id}/duplicate", json={})
    assert dup.status_code == 201, dup.text
    rev = dup.json()["revision"]

    # 6) 切换 BGM 节点模式为 tts 但不重跑：触发 is_stale=True，但 current_result.params["audio_mode"] 仍冻结为 "bgm"
    upd = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": rev,
            "ops": [{"op": "update_node", "id": bgm_id, "settings": {"audio_mode": "tts", "voice": "alloy"}}],
        },
    )
    assert upd.status_code == 200, upd.text
    detail = upd.json()
    bgm_node = next(n for n in detail["nodes"] if n["id"] == bgm_id)
    assert bgm_node["is_stale"] is True
    assert bgm_node["current_result"]["params"]["audio_mode"] == "bgm"

    # 7) 字幕提取忽略冻结模式为 BGM 的直连音频节点，不把配乐提示词当台词
    from app.plugins.drama.canvas_models import DramaCanvasNode
    from app.plugins.drama.canvas_models import DramaCanvasResult as CanvasResModel
    from app.plugins.drama.canvas_schemas import CanvasDetailOut, TimelineClipIn
    from app.plugins.drama.services.canvas_timeline import ClipTimeRange

    detail_model = CanvasDetailOut.model_validate(detail)
    nodes_by_id = {n.id: n for n in detail_model.nodes}
    clip = TimelineClipIn(id="clip-1", node_id=vid_id)
    assert _extract_upstream_dialogue_for_clip(clip, 0, detail_model, nodes_by_id) is None

    # 8) collect_connected_audio_tracks 严格读取冻结模式（bgm 即使节点已切 tts 仍按 bgm 混音；sfx 保留冻结 loop）
    clip_range = ClipTimeRange(
        clip=clip,
        index=0,
        start_ms=0,
        end_ms=4000,
        duration_ms=4000,
        source_start_ms=0,
        source_end_ms=4000,
        transition_ms=0,
    )
    tracks, _ = collect_connected_audio_tracks([clip], [clip_range], detail_model)
    track_by_node = {t.node_id: t for t in tracks}
    assert track_by_node[bgm_id].track_type == "bgm"
    assert track_by_node[bgm_id].loop is True
    assert track_by_node[bgm_id].volume == 0.35
    assert track_by_node[sfx_id].track_type == "sfx"
    assert track_by_node[sfx_id].loop is True

    # 9) 对口型拒绝冻结模式为 bgm/sfx 的音频节点（即使 bgm 节点 settings 已切为 tts！）
    # 克隆一行独立 MediaObject 挂给视频节点以满足外键与唯一约束，随后验证对口型音频模式守卫
    from app.models.media import MediaObject

    existing_media_id = up_tts.json()["media_object_id"]
    vid_media_id = str(uuid4())
    async with app.state.sessionmaker() as db:
        src_media = await db.get(MediaObject, existing_media_id)
        assert src_media is not None
        db.add(
            MediaObject(
                id=vid_media_id,
                location_id=src_media.location_id,
                volume_id=src_media.volume_id,
                owner_user_id=src_media.owner_user_id,
                project_id=src_media.project_id,
                scope=src_media.scope,
                kind="video",
                mime="video/mp4",
                size_bytes=1024,
                sha256="0" * 64,
                storage_key=f"test/{vid_media_id}.mp4",
                status="ready",
                source="drama_canvas",
                plugin_id="drama",
            )
        )
        await db.flush()
        r = CanvasResModel(
            node_id=vid_id,
            kind="video",
            status="ready",
            source="uploaded",
            media_object_id=vid_media_id,
            duration_ms=4000,
            params={},
        )
        db.add(r)
        await db.flush()
        vnode = await db.get(DramaCanvasNode, vid_id)
        vnode.current_result_id = r.id
        await db.commit()

    ls_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={"audio_node_id": bgm_id, "output_mode": "new_version"},
    )
    assert ls_resp.status_code == 400, ls_resp.text
    assert ls_resp.json().get("code") == "lip_sync_audio_mode_invalid"


async def test_single_book_backup_v27_roundtrip_and_v26_smuggling_rejected(client, system_admin):
    await _enable_drama(system_admin)
    await register(client)
    proj = await create_project(client, title="音频备份作品")
    pid = proj["id"]
    cfg = await create_ai_config(client, name="bgm-el", provider="elevenlabs", model_type="audio", model="music_v1")
    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "第一季"})).json()
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "音频备份板"})).json()["id"]

    bgm_id = str(uuid4())
    op = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_node",
                    "id": bgm_id,
                    "type": "audio",
                    "x": 10,
                    "y": 20,
                    "text": "古风弦乐",
                    "settings": {
                        "audio_mode": "bgm",
                        "duration_seconds": 20,
                        "instrumental": True,
                        "style_tags": ["古风", "弦乐"],
                        "ai_config_id": cfg["id"],
                    },
                }
            ],
        },
    )
    assert op.status_code == 200, op.text

    backup = await _backup(client, pid)
    assert (backup["version"], backup["app_schema"]) == (exporter.VERSION, exporter.APP_SCHEMA)
    assert (backup["version"], backup["app_schema"]) == (27, "0097")

    # 往返导入保留音频设置且剥离 ai_config_id
    imported = await _import(client, backup)
    new_pid = imported["project"]["id"]
    new_series = (await client.get(f"{BASE}/projects/{new_pid}/series")).json()[0]
    new_canvas = (await client.get(f"{BASE}/series/{new_series['id']}/canvases")).json()[0]
    detail = (await client.get(f"{BASE}/canvases/{new_canvas['id']}")).json()
    assert len(detail["nodes"]) == 1
    st = detail["nodes"][0]["settings"]
    assert st["audio_mode"] == "bgm"
    assert st["duration_seconds"] == 20
    assert st["instrumental"] is True
    assert st["style_tags"] == ["古风", "弦乐"]
    assert "ai_config_id" not in st

    # 伪造 v26/0095 旧备份夹带新音频字段必须被显式拒绝
    smuggled = deepcopy(backup)
    smuggled["version"] = 26
    smuggled["app_schema"] = "0095"
    with pytest.raises(BadRequestError):
        parse_backup(json.dumps(smuggled).encode("utf-8"))


def _seed_minimal_canvas_for_migration(db):
    db.execute(text("INSERT INTO users(id,username,password_hash) VALUES (1,'u1','hash')"))
    db.execute(
        text(
            "INSERT INTO projects(id,user_id,title,genre,premise,style,status) "
            "VALUES (1,1,'P','','','','planning')"
        )
    )
    db.execute(
        text(
            "INSERT INTO drama_series(id,project_id,title,style,aspect_ratio) "
            "VALUES (1,1,'S','3d','16:9')"
        )
    )
    db.execute(
        text(
            "INSERT INTO drama_canvases(id,series_id,name,viewport,timeline,revision) "
            "VALUES (1,1,'C','{}','{}',0)"
        )
    )
    db.execute(
        text(
            "INSERT INTO drama_canvas_nodes(id,canvas_id,type,x,y,text,settings) "
            "VALUES ('n-aud',1,'audio',0,0,'','{}')"
        )
    )
    db.exec_driver_sql(
        "INSERT INTO ai_configs(id,user_id,name,provider,api_key_enc,model,model_type,is_default,instance_key) "
        f"VALUES (1,1,'BaseTxt','openai_compat','enc','gpt-4o','text',1,'{_UUID_TXT}')"
    )
    db.exec_driver_sql(
        "INSERT INTO ai_configs(id,user_id,name,provider,api_key_enc,model,model_type,is_default,instance_key) "
        f"VALUES (2,1,'BaseAud','minimax','enc','music-2.5','audio',1,'{_UUID_AUD}')"
    )


_UUID_EL = "11111111-1111-4111-8111-111111111111"
_UUID_AUD = "22222222-2222-4222-8222-222222222222"
_UUID_TXT = "33333333-3333-4333-8333-333333333333"
_UUID_MM = "44444444-4444-4444-8444-444444444444"
_UUID_CALL = "55555555-5555-4555-8555-555555555555"


@pytest.mark.parametrize(
    "case_name,sql_stmt",
    [
        (
            "ai_configs_elevenlabs",
            "INSERT INTO ai_configs(id,user_id,name,provider,api_key_enc,model,model_type,is_default,instance_key) "
            f"VALUES (10,1,'EL','elevenlabs','enc','music_v1','audio',0,'{_UUID_EL}')",
        ),
        (
            "ai_model_prices_audio",
            "INSERT INTO ai_model_prices("
            "config_instance_key,provider,model,model_type,currency,audio_second_price_nano) "
            f"VALUES ('{_UUID_AUD}','minimax','music-2.5','audio','CNY',1000)",
        ),
        (
            "ai_model_prices_off_peak_audio_json",
            "INSERT INTO ai_model_prices("
            "config_instance_key,provider,model,model_type,currency,input_price_nano,off_peak) "
            f"VALUES ('{_UUID_TXT}','openai','gpt-4o','text','CNY',1000,'{{\"audio_call_price_nano\":10}}')",
        ),
        (
            "ai_usage_calls_audio_metrics",
            "INSERT INTO ai_usage_calls(id,started_at,finished_at,actor_id,payer_id,provider,model,model_type,"
            "kind,status,sent,audio_chars,pricing_status) "
            f"VALUES ('{_UUID_CALL}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1,1,'minimax','speech-02','audio',"
            "'drama.canvas_node_audio','succeeded',1,120,'missing_price')",
        ),
        (
            "drama_canvas_model_preferences_audio_bgm",
            "INSERT INTO ai_configs(id,user_id,name,provider,api_key_enc,model,model_type,is_default,instance_key) "
            f"VALUES (11,1,'MM','minimax','enc','music-2.5','audio',0,'{_UUID_MM}');"
            "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,audio_bgm_config_id) VALUES (1,1,11)",
        ),
        (
            "drama_canvas_nodes_audio_mode",
            "UPDATE drama_canvas_nodes SET settings='{\"audio_mode\":\"bgm\",\"duration_seconds\":15}' "
            "WHERE id='n-aud'",
        ),
        (
            "drama_canvas_results_audio_mode",
            "INSERT INTO drama_canvas_results(id,node_id,kind,text,status,params,error_message,source) "
            "VALUES (1,'n-aud','audio','','pending','{\"audio_mode\":\"sfx\"}','','generated')",
        ),
        (
            "drama_canvas_workflows_audio_key",
            "INSERT INTO drama_canvas_workflows(id,owner_id,name,description,graph) "
            "VALUES (1,1,'WF','','{\"nodes\":[{\"type\":\"audio\",\"settings\":{\"audio_mode\":\"bgm\"}}]}')",
        ),
        (
            "tasks_input_audio_mode",
            "INSERT INTO tasks(id,user_id,project_id,kind,status,input,error) "
            "VALUES (1,1,1,'drama.canvas','pending','{\"audio_mode\":\"bgm\"}','')",
        ),
    ],
)
def test_migration_0096_downgrade_guards_all_8_tables(tmp_path, case_name, sql_stmt):
    path = tmp_path / f"mig-{case_name}.db"
    cfg = _config(path)
    command.upgrade(cfg, "0096")
    engine = _engine(path)
    try:
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            for stmt in sql_stmt.split(";"):
                if stmt.strip():
                    db.exec_driver_sql(stmt)
        with pytest.raises(RuntimeError):
            command.downgrade(cfg, "0095")
        # 降级失败后原子回滚，仍停留在 0096
        with engine.connect() as db:
            rev = db.scalar(text("SELECT version_num FROM alembic_version"))
            assert rev == "0096"
    finally:
        engine.dispose()


def test_migration_0096_clean_downgrade_strips_null_audio_keys_and_sqlite_restore(tmp_path):
    path = tmp_path / "mig-clean.db"
    cfg = _config(path)
    command.upgrade(cfg, "0096")
    engine = _engine(path)
    try:
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(
                f"INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,"
                f"input_price_nano,off_peak) VALUES ('{_UUID_TXT}','openai_compat','gpt-4o','text','CNY',100,"
                "'{\"input_price_nano\":50,\"audio_char_price_nano\":null,\"audio_second_price_nano\":null}')"
            )
            db.exec_driver_sql(
                f"INSERT INTO ai_usage_calls(id,started_at,finished_at,actor_id,payer_id,provider,model,model_type,"
                f"kind,status,sent,pending_price_schedule,pricing_status) VALUES ('{_UUID_CALL}',"
                f"CURRENT_TIMESTAMP,NULL,1,1,'openai_compat','gpt-4o','text','chapter.generate',"
                f"'pending',NULL,'{{\"currency\":\"CNY\",\"input_price_nano\":100,"
                f"\"audio_char_price_nano\":null,\"off_peak\":{{\"audio_second_price_nano\":null}}}}','pending')"
            )
            db.exec_driver_sql(
                "UPDATE drama_canvas_nodes SET settings='{\"voice\":\"alloy\"}' "
                "WHERE id='n-aud'"
            )
        # 0096 合法快照通过 sqlite_restore 校验
        assert _snapshot_revision(path) == "0096"

        # 干净降级到 0095 并剥离 JSON 中的 null 音频单价键
        command.downgrade(cfg, "0095")
        with engine.connect() as db:
            assert db.scalar(text("SELECT version_num FROM alembic_version")) == "0095"
            off_peak = json.loads(
                db.scalar(
                    text("SELECT off_peak FROM ai_model_prices WHERE config_instance_key=:k"),
                    {"k": _UUID_TXT},
                )
            )
            assert "audio_char_price_nano" not in off_peak and "audio_second_price_nano" not in off_peak
            schedule = json.loads(
                db.scalar(
                    text("SELECT pending_price_schedule FROM ai_usage_calls WHERE id=:k"),
                    {"k": _UUID_CALL},
                )
            )
            assert "audio_char_price_nano" not in schedule
            assert "audio_second_price_nano" not in schedule.get("off_peak", {})
            node_st = json.loads(
                db.scalar(text("SELECT settings FROM drama_canvas_nodes WHERE id='n-aud'"))
            )
            assert node_st == {"voice": "alloy"}

        # 反向测试：0095 版本号却被强行加上 0096 的音频列时 sqlite_restore 必须拒绝
        with engine.begin() as db:
            db.execute(text("ALTER TABLE drama_canvas_model_preferences ADD COLUMN audio_bgm_config_id INTEGER"))
        with pytest.raises(ValueError, match="配乐/音效模型偏好列"):
            _snapshot_revision(path)
    finally:
        engine.dispose()

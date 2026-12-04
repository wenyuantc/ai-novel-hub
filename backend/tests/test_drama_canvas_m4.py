"""短剧画布 M4（全局音频/TTS 模型配置、音频节点配音生成、本地上传与视频参考音轨）测试。"""

import io
import math
import struct
import wave
from uuid import uuid4

from sqlalchemy import select

from app.ai.providers.base import GeneratedAudio, ModelListUnsupportedError
from app.models.ai_usage import AiUsageCall
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama

BASE = "/api/v1/plugins/drama"


def _make_wav_bytes(duration_sec: float = 0.6, sample_rate: int = 8000, freq: float = 440.0) -> bytes:
    nframes = int(duration_sec * sample_rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        frames = bytearray()
        for i in range(nframes):
            amp = int(12000 * math.sin(2.0 * math.pi * freq * i / sample_rate))
            frames.extend(struct.pack("<h", amp))
        wav.writeframes(bytes(frames))
    return buf.getvalue()


async def _setup_series_and_canvas(client, system_admin):
    await _enable_drama(system_admin)
    await register(client)
    proj = await create_project(client, title="音频短剧测试")
    series = (await client.post(f"{BASE}/projects/{proj['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "音频画布"})).json()
    return proj, series, canvas


async def test_audio_model_config_matrix_and_connectivity(client, fake_llm):
    await register(client)
    # openai_compat 和 minimax 支持 audio
    oa = await create_ai_config(client, provider="openai_compat", model_type="audio", model="tts-1")
    assert oa["model_type"] == "audio" and oa["is_default"] is True
    mm = await create_ai_config(client, provider="minimax", model_type="audio", model="speech-02-hd")
    assert mm["model_type"] == "audio" and mm["provider"] == "minimax"

    # 不支持的提供方与组合被拦截
    for provider in ("anthropic", "gemini", "volcengine", "aliyun_wan"):
        res = await client.post(
            "/api/v1/ai-configs",
            json={"name": "bad", "provider": provider, "model": "tts", "model_type": "audio"},
        )
        assert res.status_code == 422, (provider, res.text)
    assert (
        await client.post(
            "/api/v1/ai-configs",
            json={"name": "bad-mm", "provider": "minimax", "model": "m", "model_type": "text"},
        )
    ).status_code == 422

    # 连通性测试：openai_compat 优先零扣费 /models；404/405/501 不支持列表时安全回退极短 TTS
    fake_llm.models = [{"id": "tts-1"}]
    tested_list = await client.post(f"/api/v1/ai-configs/{oa['id']}/test")
    assert tested_list.status_code == 200, tested_list.text
    assert tested_list.json()["ok"] is True
    assert "tts-1" in tested_list.json()["message"]
    assert not fake_llm.audio_calls

    fake_llm.models = ModelListUnsupportedError("not implemented")
    fake_llm.audios.append(GeneratedAudio(data=_make_wav_bytes(0.4), mime_type="audio/wav"))
    tested = await client.post(f"/api/v1/ai-configs/{oa['id']}/test")
    assert tested.status_code == 200, tested.text
    body = tested.json()
    assert body["ok"] is True
    assert "测试音频" in body["message"]
    assert fake_llm.audio_calls and fake_llm.audio_calls[0]["model"] == "tts-1"


async def test_audio_node_tts_generation_upload_and_video_binding(app, client, system_admin, fake_llm):
    _, _, canvas = await _setup_series_and_canvas(client, system_admin)
    await create_ai_config(client, provider="openai_compat", model_type="audio", model="tts-1")

    cid = canvas["id"]
    text_id = str(uuid4())
    audio_id = str(uuid4())
    video_id = str(uuid4())

    saved = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": canvas["revision"],
            "ops": [
                {
                    "op": "add_node",
                    "id": text_id,
                    "type": "text",
                    "x": 0,
                    "y": 0,
                    "text": "雨夜的霓虹映在湿漉漉的石板路上。",
                },
                {
                    "op": "add_node",
                    "id": audio_id,
                    "type": "audio",
                    "x": 360,
                    "y": 0,
                    "text": "",
                    "settings": {"voice": "alloy", "speed": 1.1, "emotion": "calm"},
                },
                {"op": "add_node", "id": video_id, "type": "video", "x": 740, "y": 0, "text": "缓慢推进的电影镜头"},
                {"op": "add_edge", "source_id": text_id, "target_id": audio_id, "role": "default"},
                {"op": "add_edge", "source_id": audio_id, "target_id": video_id, "role": "audio"},
            ],
        },
    )
    assert saved.status_code == 200, saved.text

    # 1. TTS 后台任务生成音频、波形与用量记录
    wav_data = _make_wav_bytes(0.75, freq=520.0)
    fake_llm.audios.append(GeneratedAudio(data=wav_data, mime_type="audio/wav"))
    run_res = await client.post(f"{BASE}/canvases/{cid}/nodes/{audio_id}/run", json={})
    assert run_res.status_code == 202, run_res.text
    done = await wait_task(client, run_res.json(), within=15)
    assert done["status"] == "succeeded", done

    assert len(fake_llm.audio_calls) == 1
    assert "雨夜的霓虹" in fake_llm.audio_calls[0]["text"]
    assert fake_llm.audio_calls[0]["options"].voice == "alloy"
    assert fake_llm.audio_calls[0]["options"].speed == 1.1
    assert fake_llm.audio_calls[0]["options"].emotion == "calm"

    detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    audio_node = next(n for n in detail["nodes"] if n["id"] == audio_id)
    cur = audio_node["current_result"]
    assert cur is not None and cur["status"] == "ready" and cur["kind"] == "audio"
    assert cur["duration_ms"] >= 500
    waveform = cur["params"].get("waveform")
    assert isinstance(waveform, list) and len(waveform) == 32
    assert all(0.0 <= v <= 1.0 for v in waveform)

    media_resp = await client.get(f"/api/v1/media/{cur['media_object_id']}")
    assert media_resp.status_code == 200 and media_resp.content == wav_data

    async with app.state.sessionmaker() as db:
        usage_rows = list(await db.scalars(select(AiUsageCall).where(AiUsageCall.model_type == "audio")))
        assert len(usage_rows) >= 1
        assert usage_rows[0].status == "succeeded"

    # 2. 下游视频节点预览输入可识别音频参考轨
    preview = await client.get(f"{BASE}/canvases/{cid}/nodes/{video_id}/inputs")
    assert preview.status_code == 200, preview.text
    pdata = preview.json()
    assert len(pdata["audio_nodes"]) == 1
    assert pdata["audio_nodes"][0]["media_object_id"] == cur["media_object_id"]
    assert pdata["audio_nodes"][0]["role"] == "audio"

    # 3. 本地上传 WAV 音频并生成波形
    uploaded_wav = _make_wav_bytes(0.5, freq=330.0)
    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{audio_id}/upload",
        files={"file": ("bgm.wav", uploaded_wav, "audio/wav")},
    )
    assert up.status_code == 201, up.text
    up_data = up.json()
    assert up_data["kind"] == "audio" and up_data["source"] == "uploaded"
    assert up_data["duration_ms"] >= 400
    assert isinstance(up_data["params"].get("waveform"), list) and len(up_data["params"]["waveform"]) == 32

    # 非法文件类型被拒绝
    bad_up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{audio_id}/upload",
        files={"file": ("bad.txt", b"not audio data", "text/plain")},
    )
    assert bad_up.status_code == 400

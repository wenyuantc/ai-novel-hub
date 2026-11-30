"""画布生成测试：纯函数排序截断、三类节点后台生成、历史切换、并发隔离、取消、失败、上限、用量与修订号不变。"""

import asyncio
import json
import shutil
from io import BytesIO
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from PIL import Image
from sqlalchemy import select

from app.ai.providers.base import AIProviderError, GeneratedImage
from app.ai.providers.video.base import VideoProvider
from app.models import AiUsageCall
from app.plugins.drama.canvas_models import DramaCanvasResult
from app.plugins.drama.services.canvas_run import UpstreamNodeSnapshot, assemble_inputs
from tests.helpers import Gate, create_ai_config, create_project, register, task_params, wait_task

BASE = "/api/v1/plugins/drama"


def _png_bytes(width: int, height: int, color: tuple[int, int, int]) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), color).save(buf, "PNG")
    return buf.getvalue()


async def _enable_drama(system_admin):
    resp = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert resp.is_success, resp.text


async def _make_sample_mp4(tmp_path: Path) -> bytes:
    ffmpeg_bin = shutil.which("ffmpeg")
    ffprobe_bin = shutil.which("ffprobe")
    if not ffmpeg_bin or not ffprobe_bin:
        pytest.skip("视频测试需要 FFmpeg 和 FFprobe")
    out = tmp_path / "sample.mp4"
    proc = await asyncio.create_subprocess_exec(
        ffmpeg_bin,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=160x90:r=12",
        "-t",
        "1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-y",
        str(out),
    )
    assert await proc.wait() == 0
    return await asyncio.to_thread(out.read_bytes)


def test_assemble_inputs_orders_top_to_bottom_left_to_right_and_truncates():
    upstreams = [
        UpstreamNodeSnapshot("n-br", "text", x=300, y=200, text="第四段"),
        UpstreamNodeSnapshot("n-tl", "text", x=10, y=10, text="第一段"),
        UpstreamNodeSnapshot("n-tr", "text", x=200, y=10, text="第二段"),
        UpstreamNodeSnapshot("n-bl", "text", x=10, y=200, text="第三段"),
        UpstreamNodeSnapshot("img-3", "image", x=300, y=50, media_object_id="m3"),
        UpstreamNodeSnapshot("img-1", "image", x=10, y=50, media_object_id="m1"),
        UpstreamNodeSnapshot("img-2", "image", x=150, y=50, media_object_id="m2"),
        UpstreamNodeSnapshot("img-empty", "image", x=50, y=300, media_object_id=None),
        UpstreamNodeSnapshot(
            "ref-dead", "image", x=60, y=300, ref_type="look", ref_deleted=True, ref_title="来源已删除"
        ),
    ]
    res = assemble_inputs("image", "补充镜头感", upstreams, max_reference_images=2)
    assert res.upstream_texts == ["第一段", "第二段", "第三段", "第四段"]
    assert res.prompt == "第一段\n\n第二段\n\n第三段\n\n第四段\n\n补充镜头感"
    assert [i["node_id"] for i in res.image_nodes] == ["img-1", "img-2"]
    assert [i["node_id"] for i in res.dropped_image_nodes] == ["img-3"]
    assert {u["node_id"] for u in res.unready_nodes} == {"img-empty", "ref-dead"}


async def test_text_image_generation_history_concurrency_and_usage(app, client, system_admin, fake_llm):
    await _enable_drama(system_admin)
    await register(client)
    project = await create_project(client)
    pid = project["id"]
    text_cfg = await create_ai_config(client, name="text-cfg", model_type="text", model="gpt-4o", is_default=True)
    img_cfg = await create_ai_config(client, name="img-cfg", model_type="image", model="gpt-image-1", is_default=True)
    dalle_cfg = await create_ai_config(
        client, name="dalle-cfg", model_type="image", model="dall-e-3", is_default=False
    )

    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "霓虹剧"})).json()
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "创作板"})).json()["id"]

    t1, t2, t_out = str(uuid4()), str(uuid4()), str(uuid4())
    img_ref, img_gen = str(uuid4()), str(uuid4())
    ops_resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": t2, "type": "text", "x": 100, "y": 200, "text": "后置描述：冷色调霓虹"},
                {"op": "add_node", "id": t1, "type": "text", "x": 100, "y": 20, "text": "前置描述：雨夜古巷"},
                {"op": "add_node", "id": t_out, "type": "text", "x": 400, "y": 100, "text": "扩写为细腻画面"},
                {"op": "add_node", "id": img_ref, "type": "image", "x": 400, "y": 300},
                {"op": "add_node", "id": img_gen, "type": "image", "x": 700, "y": 150, "text": "电影质感"},
                {"op": "add_edge", "source_id": t1, "target_id": t_out},
                {"op": "add_edge", "source_id": t2, "target_id": t_out},
                {"op": "add_edge", "source_id": t_out, "target_id": img_gen},
            ],
        },
    )
    assert ops_resp.status_code == 200 and ops_resp.json()["revision"] == 1

    # 1. 文本节点生成：验证上游拼接顺序、流式输出、结果写入、画布 revision 保持 1、AI 用量入账
    fake_llm.push("细雨斜织，青石巷口倒映着冷色调霓虹灯光。")
    run_text = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{t_out}/run",
        json={"ai_config_id": text_cfg["id"]},
    )
    assert run_text.status_code == 202, run_text.text
    done_text = await wait_task(client, run_text.json())
    assert done_text["status"] == "succeeded", done_text
    assert done_text["plugin_scope"] == {"series_id": series["id"], "canvas_id": cid}

    # 验证传给模型的上游顺序（t1 在 t2 之前）
    user_msg = fake_llm.calls[-1]["messages"][-1]["content"]
    material = json.loads(user_msg.split("\n", 2)[1])
    assert material["upstream_texts"] == ["前置描述：雨夜古巷", "后置描述：冷色调霓虹"]
    assert material["instruction"] == "扩写为细腻画面"

    canvas_after_text = (await client.get(f"{BASE}/canvases/{cid}")).json()
    assert canvas_after_text["revision"] == 1  # 生成不改画布修订号！
    t_out_node = next(n for n in canvas_after_text["nodes"] if n["id"] == t_out)
    assert t_out_node["current_result"]["text"] == "细雨斜织，青石巷口倒映着冷色调霓虹灯光。"

    # 2. 图片节点首次生成（无参考图）
    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (255, 0, 0)), "image/png"))
    run_img1 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_gen}/run",
        json={"ai_config_id": img_cfg["id"]},
    )
    assert run_img1.status_code == 202, run_img1.text
    done_img1 = await wait_task(client, run_img1.json())
    assert done_img1["status"] == "succeeded", done_img1
    assert "细雨斜织，青石巷口倒映着冷色调霓虹灯光。" in fake_llm.image_calls[-1]["prompt"]
    assert "电影质感" in fake_llm.image_calls[-1]["prompt"]
    assert fake_llm.image_calls[-1]["options"].references == ()
    img_hist1 = (await client.get(f"{BASE}/canvases/{cid}/nodes/{img_gen}/results")).json()
    first_result_id = img_hist1[0]["id"]

    # 3. 连入一个空图片节点 -> 上游未就绪被拒并指出节点 ID
    add_ref_edge = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 1, "ops": [{"op": "add_edge", "source_id": img_ref, "target_id": img_gen}]},
    )
    assert add_ref_edge.status_code == 200
    unready = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_gen}/run",
        json={"ai_config_id": img_cfg["id"]},
    )
    assert unready.status_code == 400
    assert unready.json()["code"] == "canvas_upstream_not_ready"
    assert unready.json()["node_id"] == img_ref

    # 4. 给 img_ref 上传参考图 -> 预览 dall-e-3 显示截断提示；用 gpt-image-1 重新生成携带参考图并保留两次历史
    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_ref}/upload",
        files={"file": ("ref.png", _png_bytes(160, 90, (0, 255, 0)), "image/png")},
    )
    assert up.status_code == 201, up.text
    preview_dalle = (
        await client.get(f"{BASE}/canvases/{cid}/nodes/{img_gen}/inputs?ai_config_id={dalle_cfg['id']}")
    ).json()
    assert preview_dalle["max_reference_images"] == 0
    assert len(preview_dalle["dropped_image_nodes"]) == 1
    assert preview_dalle["dropped_image_nodes"][0]["node_id"] == img_ref

    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (0, 0, 255)), "image/png"))
    run_img2 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_gen}/run",
        json={"ai_config_id": img_cfg["id"]},
    )
    assert run_img2.status_code == 202
    done_img2 = await wait_task(client, run_img2.json())
    assert done_img2["status"] == "succeeded"
    assert len(fake_llm.image_calls[-1]["options"].references) == 1
    history = (await client.get(f"{BASE}/canvases/{cid}/nodes/{img_gen}/results")).json()
    second_result_id = history[0]["id"]
    assert second_result_id != first_result_id
    assert [h["id"] for h in history] == [second_result_id, first_result_id]

    # 切换回第一次结果
    switched = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 2, "ops": [{"op": "set_current_result", "node_id": img_gen, "result_id": first_result_id}]},
    )
    assert switched.status_code == 200
    g_node = next(n for n in switched.json()["nodes"] if n["id"] == img_gen)
    assert g_node["current_result_id"] == first_result_id

    # 5. 同节点并发拒绝 + 不同节点可同时运行
    gate_a, gate_b = Gate(), Gate()
    fake_llm.push([gate_a, "并发文本A"])
    fake_llm.image_after_gates.append(gate_b)
    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (10, 20, 30)), "image/png"))

    task_a = (
        await client.post(f"{BASE}/canvases/{cid}/nodes/{t_out}/run", json={"ai_config_id": text_cfg["id"]})
    ).json()
    await gate_a.wait_reached()

    # 同一节点并发生成被拒
    dup_run = await client.post(f"{BASE}/canvases/{cid}/nodes/{t_out}/run", json={"ai_config_id": text_cfg["id"]})
    assert dup_run.status_code == 409

    # 不同节点同时运行允许
    task_b = (
        await client.post(f"{BASE}/canvases/{cid}/nodes/{img_gen}/run", json={"ai_config_id": img_cfg["id"]})
    ).json()
    await gate_b.wait_reached()
    gate_a.release()
    gate_b.release()
    assert (await wait_task(client, task_a))["status"] == "succeeded"
    assert (await wait_task(client, task_b))["status"] == "succeeded"

    # 6. 失败记录错误信息 + 动态模型类型重试成功
    fake_llm.images.append(AIProviderError("模拟上游生图限流"))
    fail_task = (
        await client.post(f"{BASE}/canvases/{cid}/nodes/{img_gen}/run", json={"ai_config_id": img_cfg["id"]})
    ).json()
    failed = await wait_task(client, fail_task)
    assert failed["status"] == "failed"
    latest_res = (await client.get(f"{BASE}/canvases/{cid}/nodes/{img_gen}/results")).json()[0]
    assert latest_res["status"] == "failed" and latest_res["error_message"]

    fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, (99, 88, 77)), "image/png"))
    retried = await client.post(f"/api/v1/tasks/{fail_task['id']}/retry", params=task_params(fail_task))
    assert retried.status_code == 202, retried.text
    assert (await wait_task(client, retried.json()))["status"] == "succeeded"

    # 7. 每节点结果上限（24 条）
    async with app.state.sessionmaker.begin() as db:
        cur_count = len((await db.scalars(select(DramaCanvasResult).where(DramaCanvasResult.node_id == t_out))).all())
        for idx in range(24 - cur_count):
            db.add(DramaCanvasResult(node_id=t_out, kind="text", text=f"填充{idx}", status="ready", source="generated"))
    over_limit = await client.post(f"{BASE}/canvases/{cid}/nodes/{t_out}/run", json={"ai_config_id": text_cfg["id"]})
    assert over_limit.status_code == 409 and over_limit.json()["code"] == "canvas_result_limit"

    # 8. AI 用量已记录（文本与图片调用均入账）
    async with app.state.sessionmaker() as db:
        usage_rows = list(await db.scalars(select(AiUsageCall).where(AiUsageCall.project_id == pid)))
    assert any(u.model_type == "text" for u in usage_rows)
    assert any(u.model_type == "image" for u in usage_rows)


async def test_video_node_generation_and_cancellation(app, client, system_admin, tmp_path, monkeypatch):
    await _enable_drama(system_admin)
    sample_mp4 = await _make_sample_mp4(tmp_path)
    await register(client, "canvas-video-author")
    project = await create_project(client)
    pid = project["id"]
    vid_cfg = await create_ai_config(client, name="vid-cfg", model_type="video", model="sora-2", is_default=True)
    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "视频剧"})).json()
    cid = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "视频板"})).json()["id"]

    t_id, img_id, v_id = str(uuid4()), str(uuid4()), str(uuid4())
    assert (
        await client.post(
            f"{BASE}/canvases/{cid}/ops",
            json={
                "revision": 0,
                "ops": [
                    {"op": "add_node", "id": t_id, "type": "text", "x": 0, "y": 0, "text": "清晨薄雾中的高铁站"},
                    {"op": "add_node", "id": img_id, "type": "image", "x": 0, "y": 120},
                    {
                        "op": "add_node",
                        "id": v_id,
                        "type": "video",
                        "x": 300,
                        "y": 60,
                        "settings": {"aspect_ratio": "16:9"},
                    },
                    {"op": "add_edge", "source_id": t_id, "target_id": v_id},
                    {"op": "add_edge", "source_id": img_id, "target_id": v_id},
                ],
            },
        )
    ).is_success
    assert (
        await client.post(
            f"{BASE}/canvases/{cid}/nodes/{img_id}/upload",
            files={"file": ("ref.png", _png_bytes(160, 90, (50, 100, 150)), "image/png")},
        )
    ).status_code == 201

    poll_mode = {"hold": False}
    submitted = []
    cancelled_remote = []
    polling_event = asyncio.Event()

    def respond(request: httpx.Request):
        if request.method == "POST":
            submitted.append(request.content)
            return httpx.Response(200, json={"id": f"canvas-vid-{len(submitted)}"})
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=sample_mp4)
        if request.method == "DELETE":
            cancelled_remote.append(request.url.path)
            return httpx.Response(200, json={})
        if poll_mode["hold"]:
            polling_event.set()
            return httpx.Response(200, json={"status": "in_progress", "progress": 30})
        return httpx.Response(200, json={"status": "completed", "seconds": 4})

    monkeypatch.setattr(VideoProvider, "_transport", httpx.MockTransport(respond))

    # 1. 视频生成成功：含海报帧、真实时长、修订号保持 1、视频用量入账
    run_v = await client.post(f"{BASE}/canvases/{cid}/nodes/{v_id}/run", json={"ai_config_id": vid_cfg["id"]})
    assert run_v.status_code == 202, run_v.text
    done_v = await wait_task(client, run_v.json())
    assert done_v["status"] == "succeeded", done_v.get("error")

    detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    assert detail["revision"] == 1
    v_node = next(n for n in detail["nodes"] if n["id"] == v_id)
    assert v_node["current_result"]["status"] == "ready"
    assert v_node["current_result"]["media_object_id"]
    assert v_node["current_result"]["poster_object_id"]
    assert v_node["current_result"]["duration_ms"] > 0
    # 媒体可读
    vid_resp = await client.get(f"/api/v1/media/{v_node['current_result']['media_object_id']}")
    assert vid_resp.status_code == 200
    poster_resp = await client.get(f"/api/v1/media/{v_node['current_result']['poster_object_id']}")
    assert poster_resp.status_code == 200

    async with app.state.sessionmaker() as db:
        v_usage = list(
            await db.scalars(
                select(AiUsageCall).where(AiUsageCall.project_id == pid, AiUsageCall.model_type == "video")
            )
        )
    assert len(v_usage) == 1 and v_usage[0].video_seconds == 4

    # 2. 生成中取消：远端取消调用 + 结果标记 cancelled + 保留旧的 current_result
    poll_mode["hold"] = True
    polling_event.clear()
    run_v2 = await client.post(f"{BASE}/canvases/{cid}/nodes/{v_id}/run", json={"ai_config_id": vid_cfg["id"]})
    assert run_v2.status_code == 202
    task2 = run_v2.json()
    await asyncio.wait_for(polling_event.wait(), timeout=5)
    cancel_resp = await client.post(f"/api/v1/tasks/{task2['id']}/cancel", params=task_params(task2))
    assert cancel_resp.is_success, cancel_resp.text
    ended = await wait_task(client, task2)
    assert ended["status"] == "cancelled"
    results = (await client.get(f"{BASE}/canvases/{cid}/nodes/{v_id}/results")).json()
    assert results[0]["status"] == "cancelled"
    assert results[1]["status"] == "ready"
    from app.models.ai_external_jobs import AiExternalJob

    async with app.state.sessionmaker() as db:
        ext_job = await db.get(AiExternalJob, results[0]["job_id"])
    assert ext_job is not None and ext_job.state == "cancelled"

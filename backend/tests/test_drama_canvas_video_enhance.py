"""短剧画布视频后期增强端到端测试：本地 FFmpeg minterpolate、云端 video_tool、防假冒复核、计费与权限。"""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
from sqlalchemy import func, select

from app.ai.providers.video_tool import SelfHostedVideoToolProvider
from app.ai.video_tool_job_inputs import staging_root
from app.media import cleanup, ffmpeg
from app.models.ai_external_jobs import AiExternalJob
from app.models.ai_usage import AiUsageCall
from tests.helpers import create_project, register, wait_task
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_generation import _enable_drama


async def _make_real_mp4(path: Path, *, width: int, height: int, fps: int, duration: float = 0.5) -> bytes:
    """用真实 FFmpeg 生成带时间变化图案的短测试视频（确保 minterpolate 与 FFprobe 完全真实）。"""
    exe = ffmpeg.binary("ffmpeg")
    proc = await asyncio.create_subprocess_exec(
        exe,
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size={width}x{height}:rate={fps}:duration={duration}",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, err = await proc.communicate()
    assert proc.returncode == 0, err.decode("utf-8", errors="replace")
    return await asyncio.to_thread(path.read_bytes)


async def _setup_video_node(client, system_admin, *, username: str, mp4_bytes: bytes) -> tuple[int, int, str, int]:
    await _enable_drama(system_admin)
    await register(client, username)
    pid = (await create_project(client, title=f"增强测试-{username}"))["id"]
    sid = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "第一季"})).json()["id"]
    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "画布"})).json()["id"]
    nid = str(uuid4())
    op_res = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [{"op": "add_node", "id": nid, "type": "video", "x": 100, "y": 100, "text": "源镜头"}],
        },
    )
    assert op_res.status_code == 200, op_res.text
    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/upload",
        files={"file": ("clip.mp4", mp4_bytes, "video/mp4")},
    )
    assert up.status_code == 201, up.text
    orig_result_id = up.json()["id"]
    return pid, cid, nid, orig_result_id


async def test_local_ffmpeg_minterpolate_60fps_no_ai_config_and_upscale_422(
    app, client, system_admin, tmp_path
):
    src_bytes = await _make_real_mp4(tmp_path / "src24.mp4", width=320, height=180, fps=24, duration=0.5)
    _, cid, nid, orig_result_id = await _setup_video_node(
        client, system_admin, username="enhance_local_editor", mp4_bytes=src_bytes
    )

    # 1. 无任何 AI 配置时查询能力：本地 FFmpeg 可用，云端 video_tool 不可用
    caps = await client.get(f"{BASE}/canvases/{cid}/video-enhance/capabilities")
    assert caps.status_code == 200, caps.text
    caps_data = caps.json()
    assert caps_data["local_ffmpeg_available"] is True
    assert caps_data["upscale_tool"]["available"] is False
    assert caps_data["interpolate_tool"]["available"] is False

    # 2. 硬性防假冒：operation="upscale", engine="local_ffmpeg" 必须 422 拒绝
    bad_fake_upscale = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "local_ffmpeg",
            "target_resolution": "1080p",
            "output_mode": "new_version",
        },
    )
    assert bad_fake_upscale.status_code == 422

    # 3. 发起本地 FFmpeg minterpolate 60fps 插帧（零 AI 配置、零计费）
    res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "interpolate",
            "engine": "local_ffmpeg",
            "target_fps": 60,
            "output_mode": "new_version",
        },
    )
    assert res.status_code == 202, res.text
    out = res.json()
    done = await wait_task(client, out["task"], within=60)
    assert done["status"] == "succeeded", done

    # 验证落地结果历史与原版本保留
    detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    node = next(n for n in detail["nodes"] if n["id"] == nid)
    assert node["current_result_id"] == out["result"]["id"]
    assert node["current_result_id"] != orig_result_id
    cur_res = node["current_result"]
    assert cur_res["source"] == "edited"
    assert cur_res["params"]["enhance_operation"] == "interpolate"
    assert cur_res["params"]["enhance_engine"] == "local_ffmpeg"
    assert cur_res["params"]["output_fps"] >= 55.0

    # 4. 真实下载落盘视频经 FFprobe 二次确认帧率确实达到 ~60fps
    media_resp = await client.get(f"/api/v1/media/{cur_res['media_object_id']}")
    assert media_resp.status_code == 200
    out_file = tmp_path / "verified_60fps.mp4"
    out_file.write_bytes(media_resp.content)
    meta = await ffmpeg.probe_video_metadata(out_file)
    assert meta.fps >= 55.0

    # 5. 对已经是 60fps 的当前版本再提交插帧 → 400 拒绝
    dup_interp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "interpolate",
            "engine": "local_ffmpeg",
            "target_fps": 60,
            "output_mode": "new_version",
        },
    )
    assert dup_interp.status_code == 400 and dup_interp.json()["code"] == "video_already_high_fps"

    # 6. 原 24fps 历史版本仍保留且可一键回切；零 AI 用量记录
    switch = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": detail["revision"],
            "ops": [{"op": "set_current_result", "node_id": nid, "result_id": orig_result_id}],
        },
    )
    assert switch.status_code == 200, switch.text
    async with app.state.sessionmaker() as db:
        assert (await db.scalar(select(func.count()).select_from(AiUsageCall))) == 0


async def test_cloud_video_tool_upscale_billing_fake_reject_cancel_and_staging_sweep(
    app, client, system_admin, tmp_path, monkeypatch
):
    app.state.settings.allow_private_ai_endpoints = True
    src_720 = await _make_real_mp4(tmp_path / "src720.mp4", width=1280, height=720, fps=24, duration=0.5)
    out_1080 = await _make_real_mp4(tmp_path / "out1080.mp4", width=1920, height=1080, fps=24, duration=1.0)
    pid, cid, nid, orig_result_id = await _setup_video_node(
        client, system_admin, username="enhance_cloud_user", mp4_bytes=src_720
    )

    # 创建视频生成主模型 + 视频后处理模型，并绑定画布 video_upscale 子槽位（确保与 video 主槽位严格隔离）
    vid_main = (
        await client.post(
            "/api/v1/ai-configs",
            json={
                "name": "主视频生成",
                "provider": "openai_compat",
                "base_url": "http://127.0.0.1:9991",
                "api_key": "k",
                "model": "vid-main",
                "model_type": "video",
            },
        )
    ).json()
    vt_cfg = (
        await client.post(
            "/api/v1/ai-configs",
            json={
                "name": "自托管 Real-ESRGAN",
                "provider": "self_hosted_video",
                "base_url": "http://127.0.0.1:8189",
                "api_key": "",
                "model": "realesrgan-video-v2",
                "model_type": "video_tool",
            },
        )
    ).json()

    # 试图把普通 video 模型绑定到 video_upscale 子槽位 → 400
    bad_slot = await client.patch(f"{BASE}/canvases/{cid}/models", json={"video_upscale": vid_main["id"]})
    assert bad_slot.status_code == 400

    # 正确绑定 video + video_upscale
    ok_slot = await client.patch(
        f"{BASE}/canvases/{cid}/models",
        json={
            "video": vid_main["id"],
            "video_upscale": vt_cfg["id"],
            "expected_instances": {"video_upscale": vt_cfg["instance_key"]},
        },
    )
    assert ok_slot.status_code == 200, ok_slot.text
    assert ok_slot.json()["video_upscale"] == vt_cfg["id"]

    # 配置单价 2 CNY/秒，并先设 1 CNY 账户预算验证预算预检拦截
    price_get = (await client.get(f"/api/v1/ai-configs/{vt_cfg['id']}/price")).json()
    price_put = await client.put(
        f"/api/v1/ai-configs/{vt_cfg['id']}/price",
        json={
            "expected_version": price_get["version"],
            "price": {"currency": "CNY", "per_video_second": "2"},
        },
    )
    assert price_put.status_code == 200, price_put.text

    budget_low = await client.put(
        "/api/v1/ai-usage/budgets/CNY",
        json={"limit": "1", "threshold_percent": 80},
    )
    assert budget_low.status_code == 200
    over_budget = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "video_tool",
            "target_resolution": "1080p",
            "fidelity": 0.7,
            "output_mode": "new_version",
        },
    )
    assert over_budget.status_code == 400 and "预算" in over_budget.json()["detail"]

    # 提高预算后正常发起 720p -> 1080p AI 超分
    await client.put("/api/v1/ai-usage/budgets/CNY", json={"limit": "50", "threshold_percent": 80})

    mode = {"behavior": "real_1080p", "polls": 0, "cancelled_ids": []}

    def mock_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST" and path == "/v1/videos/upscale":
            return httpx.Response(202, json={"task_id": f"vt-{mode['behavior']}"})
        if request.method == "GET" and path.startswith("/v1/videos/tasks/") and not path.endswith("/content"):
            mode["polls"] += 1
            if mode["behavior"] == "stall":
                return httpx.Response(200, json={"status": "processing", "progress": 20})
            return httpx.Response(200, json={"status": "succeeded", "duration": 2})
        if request.method == "GET" and path.endswith("/content"):
            content = out_1080 if mode["behavior"] == "real_1080p" else src_720
            return httpx.Response(200, content=content)
        if request.method == "DELETE" and path.startswith("/v1/videos/tasks/"):
            mode["cancelled_ids"].append(path.rsplit("/", 1)[-1])
            return httpx.Response(204)
        return httpx.Response(404)

    monkeypatch.setattr(SelfHostedVideoToolProvider, "_transport", httpx.MockTransport(mock_handler))

    res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "video_tool",
            "target_resolution": "1080p",
            "fidelity": 0.7,
            "output_mode": "new_version",
            "expected_config_instance_key": vt_cfg["instance_key"],
        },
    )
    assert res.status_code == 202, res.text
    out = res.json()
    done = await wait_task(client, out["task"], within=30)
    assert done["status"] == "succeeded", done

    detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    node = next(n for n in detail["nodes"] if n["id"] == nid)
    assert node["current_result_id"] == out["result"]["id"]
    assert node["current_result"]["params"]["output_resolution"] == "1920x1080"

    # 用量汇总：video_tool_seconds 单独汇总为 2 秒，与普通 video_seconds(0) 分离，费用 4 CNY
    usage = (await client.get("/api/v1/ai-usage", params={"project_id": pid})).json()
    assert usage["summary"]["video_tool_seconds"] == 2
    assert usage["summary"]["video_seconds"] == 0
    assert usage["summary"]["costs"][0]["amount"] == "4"

    # 切回原 720p 版本后，模拟服务冒充返回 720p 原视频 → FFprobe 必须判定失败且不替换节点结果
    sw = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": detail["revision"],
            "ops": [{"op": "set_current_result", "node_id": nid, "result_id": orig_result_id}],
        },
    )
    assert sw.status_code == 200, sw.text
    mode["behavior"] = "fake_720p"
    fake_res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "video_tool",
            "target_resolution": "1080p",
            "output_mode": "new_version",
        },
    )
    assert fake_res.status_code == 202, fake_res.text
    fake_done = await wait_task(client, fake_res.json()["task"], within=30)
    assert fake_done["status"] == "failed"
    assert "拒绝冒充成功" in (fake_done.get("error") or "")
    detail_after_fake = (await client.get(f"{BASE}/canvases/{cid}")).json()
    node_after_fake = next(n for n in detail_after_fake["nodes"] if n["id"] == nid)
    assert node_after_fake["current_result_id"] == orig_result_id

    # 运行中取消 → 触发远端 DELETE /v1/videos/tasks/{id}，并且运行中删除源节点/源结果返回 409
    mode["behavior"] = "stall"
    mode["polls"] = 0
    stall_res = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "video_tool",
            "target_resolution": "1080p",
            "output_mode": "new_node",
        },
    )
    assert stall_res.status_code == 202
    stall_out = stall_res.json()
    stall_task = stall_out["task"]
    target_nid = stall_out["node"]["id"]
    for _ in range(40):
        if mode["polls"] >= 1:
            break
        await asyncio.sleep(0.05)
    assert mode["polls"] >= 1

    # 忙碌 409 保护：删除源结果与删除目标节点均返回 409
    del_src_res = await client.delete(f"{BASE}/canvas-results/{orig_result_id}")
    assert del_src_res.status_code == 409
    del_target = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": stall_out["canvas"]["revision"],
            "ops": [{"op": "delete_node", "id": target_nid}],
        },
    )
    assert del_target.status_code == 409

    # 取消任务 → 触发远端 DELETE
    cancel_resp = await client.post(
        f"/api/v1/tasks/{stall_task['id']}/cancel",
        params={"task_key": stall_task["task_key"]},
    )
    assert cancel_resp.status_code == 200
    cancelled = await wait_task(client, stall_task, within=20)
    assert cancelled["status"] == "cancelled"
    assert "vt-stall" in mode["cancelled_ids"]

    # 残留 .tmp/video_tool_staging 目录由 media.cleanup.sweep 自动回收
    s_root = staging_root(app.state.settings.media_dir)
    orphan_dir = s_root / "orphan-job-exec"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    (orphan_dir / "meta.json").write_text(
        json.dumps(
            {"job_id": str(uuid4()), "created_at": (datetime.now(UTC) - timedelta(hours=5)).isoformat()}
        ),
        encoding="utf-8",
    )
    (orphan_dir / "video.mp4").write_bytes(b"temp")
    await cleanup.sweep(app.state.sessionmaker)
    assert not orphan_dir.exists()


async def test_video_enhance_collaborator_permissions_and_owner_fallback(
    app, client, make_client, system_admin, tmp_path, monkeypatch
):
    app.state.settings.allow_private_ai_endpoints = True
    src_720 = await _make_real_mp4(tmp_path / "collab720.mp4", width=1280, height=720, fps=24, duration=0.5)
    out_1080 = await _make_real_mp4(tmp_path / "collab1080.mp4", width=1920, height=1080, fps=24, duration=1.0)
    pid, cid, nid, _ = await _setup_video_node(
        client, system_admin, username="vt_owner", mp4_bytes=src_720
    )

    # 作者配置默认 video_tool
    await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "作者默认超分",
            "provider": "self_hosted_video",
            "base_url": "http://127.0.0.1:8190",
            "api_key": "",
            "model": "owner-secret-upscaler",
            "model_type": "video_tool",
            "is_default": True,
        },
    )

    viewer_client = make_client()
    await register(viewer_client, "vt_viewer")
    inv_v = (
        await client.post(
            f"/api/v1/projects/{pid}/collaborators",
            json={"username": "vt_viewer", "role": "viewer", "allow_owner_ai": False},
        )
    ).json()
    await viewer_client.post(
        f"/api/v1/collaboration/invitations/project/{inv_v['invitation_id']}/accept",
        json={"expected_revision": inv_v["revision"]},
    )

    # 查看者发起增强 → 403
    v_resp = await viewer_client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={"operation": "interpolate", "engine": "local_ffmpeg", "target_fps": 60, "output_mode": "new_version"},
    )
    assert v_resp.status_code == 403

    # 协作者编辑（未授权作者 AI）→ 云端超分 400 缺少模型；授权 allow_owner_ai 后能力脱敏且可回退执行
    editor_client = make_client()
    await register(editor_client, "vt_editor")
    inv_e = (
        await client.post(
            f"/api/v1/projects/{pid}/collaborators",
            json={"username": "vt_editor", "role": "editor", "allow_owner_ai": False},
        )
    ).json()
    await editor_client.post(
        f"/api/v1/collaboration/invitations/project/{inv_e['invitation_id']}/accept",
        json={"expected_revision": inv_e["revision"]},
    )

    denied_cloud = await editor_client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "video_tool",
            "target_resolution": "1080p",
            "output_mode": "new_node",
        },
    )
    assert denied_cloud.status_code == 400

    # 开启 allow_owner_ai
    members = (await client.get(f"/api/v1/projects/{pid}/collaborators")).json()
    ed_member = next(m for m in members if m["username"] == "vt_editor")
    upd = await client.patch(
        f"/api/v1/projects/{pid}/collaborators/{ed_member['user_id']}",
        json={"role": "editor", "allow_owner_ai": True, "expected_revision": ed_member["revision"]},
    )
    assert upd.status_code == 200, upd.text

    caps = (await editor_client.get(f"{BASE}/canvases/{cid}/video-enhance/capabilities")).json()
    assert caps["upscale_tool"]["available"] is True
    assert "owner-secret-upscaler" not in json.dumps(caps)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(202, json={"task_id": "collab-vt-1"})
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=out_1080)
        return httpx.Response(200, json={"status": "succeeded", "duration": 1})

    monkeypatch.setattr(SelfHostedVideoToolProvider, "_transport", httpx.MockTransport(handler))

    ok_cloud = await editor_client.post(
        f"{BASE}/canvases/{cid}/nodes/{nid}/enhance-video",
        json={
            "operation": "upscale",
            "engine": "video_tool",
            "target_resolution": "1080p",
            "output_mode": "new_node",
        },
    )
    assert ok_cloud.status_code == 202, ok_cloud.text
    done = await wait_task(editor_client, ok_cloud.json()["task"], within=30)
    assert done["status"] == "succeeded", done
    async with app.state.sessionmaker() as db:
        ext_job = await db.scalar(select(AiExternalJob).where(AiExternalJob.kind == "video_tool"))
        assert ext_job is not None and ext_job.state == "succeeded"

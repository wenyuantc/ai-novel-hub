"""短剧视频经真实 HTTP、执行引擎和媒体文件验证批量隔离、版本和取消。"""

import asyncio
import shutil
from pathlib import Path

import httpx
import pytest
from sqlalchemy import func, select

from app.ai.providers.video.base import VideoProvider
from app.models.ai_external_jobs import AiExternalJob
from app.plugins.drama.models import DramaEpisode, DramaSeries, DramaShot
from app.plugins.drama.video_models import DramaShotVideo
from tests.helpers import create_ai_config, create_project, register, task_params, wait_task

BASE = "/api/v1/plugins/drama"


@pytest.fixture
async def drama_video(app, client, system_admin, tmp_path, monkeypatch):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("视频工作流验证需要 FFmpeg 和 FFprobe")
    owner = await register(client, "drama-video-author")
    cfg = await create_ai_config(client, model_type="video", model="sora-2")
    project = await create_project(client)
    enabled = await system_admin.patch("/api/v1/admin/plugins/drama", json={"enabled": True, "revision": 0})
    assert enabled.status_code == 200, enabled.text
    async with app.state.sessionmaker() as db:
        series = DramaSeries(project_id=project["id"], title="风雪")
        db.add(series)
        await db.flush()
        episode = DramaEpisode(series_id=series.id, number=1, title="归来")
        db.add(episode)
        await db.flush()
        shots = [DramaShot(episode_id=episode.id, position=i * 10, title=f"镜头{i}",
                           video_prompt=f"镜头{i}：雪山上的风", duration_seconds=4) for i in range(1, 6)]
        db.add_all(shots)
        await db.commit()
    video_path = tmp_path / "model-output.mp4"
    proc = await asyncio.create_subprocess_exec(
        shutil.which("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=12",
        "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", str(video_path),
    )
    assert await proc.wait() == 0
    data = await asyncio.to_thread(Path.read_bytes, video_path)
    submitted = []

    def respond(request):
        if request.method == "POST":
            submitted.append(request.content)
            return httpx.Response(200, json={"id": f"video-{len(submitted)}"})
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=data)
        if request.method == "DELETE":
            return httpx.Response(200, json={})
        identifier = request.url.path.rsplit("/", 1)[-1]
        if identifier == "video-2":
            return httpx.Response(200, json={"status": "failed", "error": {"code": "moderation_blocked"}})
        return httpx.Response(200, json={"status": "completed", "seconds": 4})

    monkeypatch.setattr(VideoProvider, "_transport", httpx.MockTransport(respond))
    return {"owner": owner, "project": project, "config": cfg, "episode": episode.id,
            "shots": [shot.id for shot in shots], "submitted": submitted, "data": data}


async def begin(client, drama, shot_ids=None):
    return await client.post(f"{BASE}/episodes/{drama['episode']}/tasks", json={
        "kind": "drama.video", "shot_ids": shot_ids or drama["shots"], "ai_config_id": drama["config"]["id"],
    })


async def versions(client, drama):
    response = await client.get(f"{BASE}/episodes/{drama['episode']}/videos")
    assert response.status_code == 200, response.text
    return response.json()


async def test_batch_failure_isolated_and_versions_selected_deleted(app, client, drama_video):
    d = drama_video
    accepted = await begin(client, d)
    assert accepted.status_code == 202, accepted.text
    done = await wait_task(client, accepted.json(), within=40)
    assert done["status"] == "succeeded", done
    rows = await versions(client, d)
    assert len(rows) == 5 and sum(r["status"] == "ready" for r in rows) == 4, rows
    failed, = [r for r in rows if r["status"] == "failed"]
    assert "审核" in failed["error_message"]
    assert all(r["is_selected"] and r["duration_ms"] > 0 and r["poster_object_id"]
               for r in rows if r["status"] == "ready")
    assert len(d["submitted"]) == 5
    retried = await begin(client, d, [failed["shot_id"]])
    assert retried.status_code == 202, retried.text
    assert (await wait_task(client, retried.json(), within=30))["status"] == "succeeded"
    selected = next(r for r in await versions(client, d) if r["shot_id"] == failed["shot_id"] and r["is_selected"])
    original = selected["id"]
    repeat = await begin(client, d, [selected["shot_id"]])
    assert (await wait_task(client, repeat.json(), within=30))["status"] == "succeeded"
    rows = await versions(client, d)
    newest = max((r for r in rows if r["shot_id"] == selected["shot_id"]), key=lambda r: r["id"])
    assert not newest["is_selected"]
    changed = await client.patch(f"{BASE}/shot-videos/{newest['id']}", json={"is_selected": True})
    assert changed.status_code == 200 and changed.json()["is_selected"], changed.text
    assert sum(r["is_selected"] for r in await versions(client, d) if r["shot_id"] == selected["shot_id"]) == 1
    assert (await client.get(f"/api/v1/media/{newest['media_object_id']}")).content == d["data"]
    poster = await client.get(f"/api/v1/media/{newest['poster_object_id']}")
    assert poster.is_success and poster.headers["content-type"].startswith("image/jpeg")
    part = await client.get(f"/api/v1/media/{newest['media_object_id']}", headers={"Range": "bytes=3-19"})
    assert part.status_code == 206 and part.content == d["data"][3:20]
    assert (await client.delete(f"{BASE}/shot-videos/{newest['id']}")).status_code == 204
    assert (await client.get(f"/api/v1/media/{newest['media_object_id']}")).status_code == 404
    assert (await client.get(f"/api/v1/media/{newest['poster_object_id']}")).status_code == 404
    assert any(r["id"] == original and r["is_selected"] for r in await versions(client, d))
    async with app.state.sessionmaker() as db:
        jobs = list(await db.scalars(select(AiExternalJob)))
        assert len(jobs) == 7 and sum(row.state == "succeeded" for row in jobs) == 6


async def test_budget_checks_total_and_does_not_reserve_partial_versions(app, client, drama_video):
    d = drama_video
    cfg = f"/api/v1/ai-configs/{d['config']['id']}"
    version = (await client.get(cfg + "/price")).json()["version"]
    price = await client.put(cfg + "/price", json={
        "expected_version": version, "price": {"currency": "CNY", "per_video_second": "1"},
    })
    assert price.status_code == 200, price.text
    assert (await client.put("/api/v1/ai-usage/budgets/CNY", json={"limit": "19", "threshold_percent": 80})).is_success
    rejected = await begin(client, d)
    assert rejected.status_code == 400 and "预算" in rejected.text, rejected.text
    assert not d["submitted"] and await versions(client, d) == []
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(AiExternalJob)) == 0


async def test_cancel_queued_marks_versions_cancelled(client, drama_video, paused_task_dispatch):
    accepted = await begin(client, drama_video)
    assert accepted.status_code == 202, accepted.text
    rows = await versions(client, drama_video)
    assert len(rows) == 5 and all(r["status"] == "pending" for r in rows)
    blocked = await client.delete(f"{BASE}/shot-videos/{rows[0]['id']}")
    assert blocked.status_code == 409, blocked.text
    task = accepted.json()
    cancelled = await client.post(f"/api/v1/tasks/{task['id']}/cancel", params=task_params(task))
    assert cancelled.is_success, cancelled.text
    assert all(r["status"] == "cancelled" for r in await versions(client, drama_video))
    assert not drama_video["submitted"]


async def test_cross_project_shots_and_viewer_are_rejected(app, client, make_client, drama_video):
    d = drama_video
    viewer = make_client()
    user = await register(viewer, "drama-video-viewer")
    invite = await client.post(f"/api/v1/projects/{d['project']['id']}/collaborators", json={
        "username": user["username"], "role": "viewer", "allow_owner_ai": False,
    })
    assert invite.status_code == 201, invite.text
    item = invite.json()
    assert (await viewer.post(f"/api/v1/collaboration/invitations/project/{item['invitation_id']}/accept",
                              json={"expected_revision": item["revision"]})).is_success
    denied = await begin(viewer, d)
    assert denied.status_code in (403, 404), denied.text
    assert (await viewer.get(f"{BASE}/episodes/{d['episode']}/videos")).status_code == 200
    other = await create_project(client)
    async with app.state.sessionmaker() as db:
        series = DramaSeries(project_id=other["id"], title="别剧")
        db.add(series)
        await db.flush()
        episode = DramaEpisode(series_id=series.id, number=1, title="别集")
        db.add(episode)
        await db.flush()
        shot = DramaShot(episode_id=episode.id, position=10, title="别的镜头",
                         video_prompt="别的作品", duration_seconds=4)
        db.add(shot)
        await db.commit()
    refused = await begin(client, d, [shot.id])
    assert refused.status_code in (400, 404), refused.text
    assert await versions(client, d) == [] and not d["submitted"]


async def test_video_guard_supports_editor_stream_but_rejects_text_provider(
    app, client, make_client, drama_video, monkeypatch,
):
    from app.models.ai_usage import AiUsageCall
    from app.plugins.drama.video_handler import VideoHandler
    from app.services.collaboration_ai_guard import CollaborationSendBlocked
    from tests.helpers import parse_sse
    from tests.test_drama_task_guards import invite_editor

    d = drama_video
    editor, user = await invite_editor(client, make_client, d["project"]["id"], allow_owner_ai=True)
    original_run = VideoHandler.run
    checked = []

    async def verify_provider(self, job, ctx):
        with pytest.raises(CollaborationSendBlocked):
            await job.guard.prepare_provider(ctx.sessionmaker, ctx.factory, request_timeout=5)
        checked.append(True)
        async for event in original_run(self, job, ctx):
            yield event

    monkeypatch.setattr(VideoHandler, "run", verify_provider)
    accepted = await editor.post(f"{BASE}/episodes/{d['episode']}/tasks", json={
        "kind": "drama.video", "shot_ids": [d["shots"][0]],
    })
    assert accepted.status_code == 202, accepted.text
    done = await wait_task(editor, accepted.json(), within=30)
    assert done["status"] == "succeeded", done
    stream = await editor.get(f"/api/v1/tasks/{done['id']}/stream", params=task_params(done))
    assert stream.is_success, stream.text
    assert parse_sse(stream.text)[-1][0] == "done", stream.text
    assert checked == [True]
    async with app.state.sessionmaker() as db:
        usage = (await db.scalars(select(AiUsageCall).where(AiUsageCall.task_id == done["id"]))).one()
        assert (usage.kind, usage.actor_id, usage.payer_id, usage.video_seconds) == (
            "drama.video", user["id"], d["owner"]["id"], 4,
        )


async def test_version_limit_and_unknown_model_identity_reject_without_submission(app, client, drama_video):
    d = drama_video
    from uuid import uuid4

    wrong = await client.post(f"{BASE}/episodes/{d['episode']}/tasks", json={
        "kind": "drama.video", "shot_ids": [d["shots"][0]], "ai_config_id": d["config"]["id"],
        "expected_config_instance_key": str(uuid4()),
    })
    assert wrong.status_code == 409, wrong.text
    async with app.state.sessionmaker() as db:
        db.add_all(DramaShotVideo(shot_id=d["shots"][0], status="failed", params={}, error_message="旧版")
                   for _ in range(10))
        await db.commit()
    full = await begin(client, d, [d["shots"][0]])
    assert full.status_code == 409 and "10" in full.text, full.text
    assert not d["submitted"]


async def test_postprocess_retry_resumes_same_receipt_without_new_submission(app, client, drama_video, monkeypatch):
    from app.core.errors import BadRequestError
    from app.media import ffmpeg

    d = drama_video
    original = ffmpeg.extract_poster
    attempts = []

    async def transient(*args, **kwargs):
        attempts.append(True)
        if len(attempts) == 1:
            raise BadRequestError("临时海报处理失败")
        return await original(*args, **kwargs)

    monkeypatch.setattr(ffmpeg, "extract_poster", transient)
    first = await begin(client, d, [d["shots"][0]])
    assert first.status_code == 202, first.text
    failed = await wait_task(client, first.json(), within=30)
    assert failed["status"] == "failed" and "海报" in failed["error"], failed
    before, = await versions(client, d)
    assert before["status"] == "failed" and before["media_object_id"]
    resumed = await client.post(f"/api/v1/tasks/{failed['id']}/retry", params=task_params(failed))
    assert resumed.status_code == 202, resumed.text
    done = await wait_task(client, resumed.json(), within=30)
    assert done["status"] == "succeeded", done
    after, = await versions(client, d)
    assert (after["id"], after["media_object_id"], after["status"]) == (
        before["id"], before["media_object_id"], "ready",
    )
    assert len(d["submitted"]) == 1 and len(attempts) == 2
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(AiExternalJob)) == 1


@pytest.mark.parametrize("action", ["cancel", "restart"])
async def test_running_cancel_or_restart_keeps_original_vendor_receipt(
    app, second_app, client, drama_video, monkeypatch, action,
):
    from app.ai import external_jobs
    from app.models import Task

    d = drama_video
    requests, cancelled = [], []
    polled = asyncio.Event()
    finish = False

    def respond(request):
        if request.method == "POST":
            requests.append(request.content)
            return httpx.Response(200, json={"id": "stable-receipt"})
        if request.method == "DELETE":
            cancelled.append(True)
            return httpx.Response(200, json={})
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=d["data"])
        polled.set()
        return httpx.Response(200, json={"status": "completed", "seconds": 4} if finish else {
            "status": "in_progress", "progress": 51,
        })

    monkeypatch.setattr(VideoProvider, "_transport", httpx.MockTransport(respond))
    monkeypatch.setattr(external_jobs, "_POLL_INTERVAL", 0.01)
    first = await begin(client, d, [d["shots"][0]])
    assert first.status_code == 202, first.text
    task = first.json()
    await asyncio.wait_for(polled.wait(), 20)
    async with app.state.sessionmaker() as db:
        original = await db.get(Task, task["id"])
        identity = original.execution_key
        job_ids = original.input["external_job_ids"]
    version, = await versions(client, d)
    assert version["status"] == "generating"
    if action == "cancel":
        stopped = await client.post(f"/api/v1/tasks/{task['id']}/cancel", params=task_params(task))
        assert stopped.is_success, stopped.text
    else:
        await app.state.task_engine.stop()
        finish = True
        await second_app.state.task_engine.start()
    done = await wait_task(client, task, within=30)
    assert done["status"] == ("cancelled" if action == "cancel" else "succeeded"), done
    after, = await versions(client, d)
    assert after["id"] == version["id"]
    assert after["status"] == ("cancelled" if action == "cancel" else "ready")
    assert len(requests) == 1
    # OpenAI 兼容视频未声明远端取消协议，本地台账仍须终止等待。
    assert not cancelled
    async with app.state.sessionmaker() as db:
        record = await db.get(AiExternalJob, job_ids[0])
        assert record.external_id == "stable-receipt"
        assert record.state == ("cancelled" if action == "cancel" else "succeeded")
        if action == "restart":
            current = await db.get(Task, task["id"])
            assert current.input["external_job_ids"] == job_ids
            assert current.execution_key != identity

"""对口型（Lip-sync）4 类适配器协议契约、参数校验、双传输、SSRF/凭据隔离与暂存回收测试。"""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from app.ai.lip_sync_job_inputs import staging_root, sweep_orphan_lip_sync_staging
from app.ai.providers.base import AIProviderError
from app.ai.providers.lip_sync import (
    LipSyncFaceBox,
    LipSyncOptions,
    LipSyncPoll,
    LipSyncProvider,
    LipSyncRequest,
    LipSyncTransientError,
    build_lip_sync_provider,
    estimate_lip_sync_duration_seconds,
)
from app.models.ai_external_jobs import AiExternalJob


def test_estimate_lip_sync_duration_seconds_by_mode():
    # cut_off / silence 以源视频时长向上取整
    assert estimate_lip_sync_duration_seconds(4100, 12000, sync_mode="cut_off") == 5
    assert estimate_lip_sync_duration_seconds(4100, 12000, sync_mode="silence") == 5
    # loop / bounce 延展至对齐音频（含 start_ms 偏移）
    assert estimate_lip_sync_duration_seconds(4000, 9500, sync_mode="loop") == 10
    assert estimate_lip_sync_duration_seconds(4000, 6200, start_ms=2000, sync_mode="bounce") == 9
    # 边界兜底
    assert estimate_lip_sync_duration_seconds(None, None) == 1
    assert estimate_lip_sync_duration_seconds(2_000_000, None) == 1000


async def test_sync_adapter_official_root_segments_and_rejects_face_box(monkeypatch):
    captured: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            assert request.url == httpx.URL("https://api.sync.so/v2/generate")
            assert request.headers["x-api-key"] == "sync-secret"
            assert "authorization" not in {k.lower() for k in request.headers}
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"id": "sync-job-1"})
        if request.method == "GET" and request.url.path == "/v2/generate/sync-job-1":
            return httpx.Response(
                200,
                json={"status": "COMPLETED", "outputUrl": "https://cdn.example.com/out.mp4", "outputDuration": 6.2},
            )
        if request.method == "DELETE":
            return httpx.Response(200, json={})
        if request.url == httpx.URL("https://cdn.example.com/out.mp4"):
            # CDN 下载绝不能携带 x-api-key
            assert "x-api-key" not in {k.lower() for k in request.headers}
            return httpx.Response(200, content=b"mp4-bytes")
        raise AssertionError(f"unexpected request {request.method} {request.url}")

    monkeypatch.setattr(LipSyncProvider, "_transport", httpx.MockTransport(handler))
    provider = build_lip_sync_provider("sync", "sync-secret", None, allow_private=True)

    # Sync 不支持手动 face_box，严禁静默丢弃
    with pytest.raises(AIProviderError, match="人脸区域框"):
        await provider.submit(
            LipSyncRequest(
                model="lipsync-2",
                duration_seconds=8,
                video_url="https://media.example.com/v.mp4",
                audio_url="https://media.example.com/a.mp3",
                video_duration_ms=8000,
                options=LipSyncOptions(face_box=LipSyncFaceBox(0.1, 0.1, 0.3, 0.3)),
            )
        )

    # 验证官方根级 segments + audioInput.refId 精确 HTTP 载荷
    ext_id = await provider.submit(
        LipSyncRequest(
            model="lipsync-2",
            duration_seconds=8,
            video_url="https://media.example.com/v.mp4",
            audio_url="https://media.example.com/a.mp3",
            video_duration_ms=8000,
            options=LipSyncOptions(start_ms=1500, end_ms=5250, sync_mode="bounce"),
        )
    )
    assert ext_id == "sync-job-1"
    assert captured == [
        {
            "model": "lipsync-2",
            "input": [
                {"type": "video", "url": "https://media.example.com/v.mp4"},
                {"type": "audio", "url": "https://media.example.com/a.mp3", "refId": "audio_0"},
            ],
            "options": {"sync_mode": "bounce"},
            "segments": [
                {
                    "startTime": 1.5,
                    "endTime": 5.25,
                    "audioInput": {"refId": "audio_0"},
                }
            ],
        }
    ]
    poll = await provider.poll(ext_id)
    assert poll.state == "succeeded" and poll.duration_seconds == 7 and poll.result_url == "https://cdn.example.com/out.mp4"
    chunks = [chunk async for chunk in provider.download(poll)]
    assert b"".join(chunks) == b"mp4-bytes"
    await provider.cancel(ext_id)


async def test_kling_adapter_ak_sk_jwt_face_box_and_sync_mode_guard(monkeypatch):
    seen_headers: list[str] = []
    seen_bodies: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(request.headers.get("authorization", ""))
        if request.method == "POST":
            assert request.url == httpx.URL("https://api.klingai.com/v1/videos/lip-sync")
            seen_bodies.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"code": 0, "data": {"task_id": "kling-1"}})
        return httpx.Response(
            200,
            json={
                "code": 0,
                "data": {
                    "task_status": "succeed",
                    "task_result": {"videos": [{"url": "https://cdn.klingai.com/res.mp4", "duration": "4.2"}]},
                },
            },
        )

    monkeypatch.setattr(LipSyncProvider, "_transport", httpx.MockTransport(handler))
    provider = build_lip_sync_provider("kling", "my-ak:my-sk", None, allow_private=True)

    # 非默认 sync_mode 必须显式拒绝而非静默忽略
    with pytest.raises(AIProviderError, match="对齐模式"):
        await provider.submit(
            LipSyncRequest(
                model="kling-lip-sync",
                duration_seconds=5,
                video_url="https://media.example.com/v.mp4",
                audio_url="https://media.example.com/a.mp3",
                options=LipSyncOptions(sync_mode="loop"),
            )
        )

    ext_id = await provider.submit(
        LipSyncRequest(
            model="kling-lip-sync",
            duration_seconds=5,
            video_url="https://media.example.com/v.mp4",
            audio_url="https://media.example.com/a.mp3",
            video_duration_ms=5000,
            options=LipSyncOptions(face_box=LipSyncFaceBox(0.2, 0.1, 0.4, 0.5), start_ms=500, end_ms=4000),
        )
    )
    assert ext_id == "kling-1"
    assert seen_headers[0].startswith("Bearer ") and seen_headers[0].count(".") == 2
    assert seen_bodies[0]["input"]["face_box"] == {"x": 0.2, "y": 0.1, "w": 0.4, "h": 0.5}
    assert seen_bodies[0]["input"]["face_center"] == {"x": 0.4, "y": 0.35}
    assert seen_bodies[0]["input"]["start_ms"] == 500 and seen_bodies[0]["input"]["end_ms"] == 4000
    poll = await provider.poll(ext_id)
    assert poll.state == "succeeded" and poll.duration_seconds == 5


async def test_self_hosted_and_openai_compat_multipart_and_no_auth(monkeypatch, tmp_path: Path):
    vfile = tmp_path / "src.mp4"
    afile = tmp_path / "line.mp3"
    vfile.write_bytes(b"fake-mp4-content")
    afile.write_bytes(b"fake-mp3-content")

    requests_seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        if request.method == "POST":
            assert "multipart/form-data" in request.headers["content-type"]
            assert b"fake-mp4-content" in request.content and b"fake-mp3-content" in request.content
            return httpx.Response(200, json={"task_id": "local-99"})
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=b"synced-video-data")
        return httpx.Response(200, json={"status": "succeeded", "duration": 3})

    monkeypatch.setattr(LipSyncProvider, "_transport", httpx.MockTransport(handler))
    for no_auth_key in ("", "none", "NONE"):
        requests_seen.clear()
        provider = build_lip_sync_provider(
            "self_hosted_lipsync", no_auth_key, "http://127.0.0.1:9000", allow_private=True
        )
        req = LipSyncRequest(
            model="musetalk-v1.5",
            duration_seconds=3,
            video_path=vfile,
            audio_path=afile,
            options=LipSyncOptions(face_box=LipSyncFaceBox(0.25, 0.25, 0.5, 0.5)),
        )
        assert provider.uses_multipart_upload(req) is True
        ext_id = await provider.submit(req)
        assert ext_id == "local-99"
        assert "authorization" not in {k.lower() for k in requests_seen[0].headers}
        poll = await provider.poll(ext_id)
        assert poll.state == "succeeded" and poll.external_id == "local-99"
        data = b"".join([chunk async for chunk in provider.download(poll)])
        assert data == b"synced-video-data"

    # openai_compat 无 URL 时自动回退 multipart，有 URL 时走 JSON
    compat = build_lip_sync_provider("openai_compat", "sk-test", "http://127.0.0.1:9100", allow_private=True)
    req_local = LipSyncRequest(model="lipsync-gw", duration_seconds=3, video_path=vfile, audio_path=afile)
    assert compat.uses_multipart_upload(req_local) is True
    assert await compat.submit(req_local) == "local-99"
    assert requests_seen[-1].headers["authorization"] == "Bearer sk-test"


async def test_lip_sync_error_sanitization_redirect_and_transient(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/redirect"):
            return httpx.Response(302, headers={"location": "http://169.254.169.254/latest"})
        if request.url.path.endswith("/limit"):
            return httpx.Response(429, json={"error": "rate_limit_secret_token_xyz"})
        return httpx.Response(400, json={"error": "no face detected in https://signed?token=SUPERSECRET"})

    monkeypatch.setattr(LipSyncProvider, "_transport", httpx.MockTransport(handler))
    provider = build_lip_sync_provider("openai_compat", "sk-secret", "https://gw.example.com", allow_private=True)

    with pytest.raises(AIProviderError, match="重定向"):
        await provider._api("GET", "redirect")
    with pytest.raises(LipSyncTransientError):
        await provider._api("GET", "limit")
    with pytest.raises(AIProviderError) as exc_info:
        await provider._api("GET", "bad")
    assert "SUPERSECRET" not in str(exc_info.value)
    assert "人脸" in str(exc_info.value)

    # 非私网模式下载内网 URL 必须被 SSRF 拦下（即使是 allow_private=True，第三方 CDN 也强检）
    public_provider = build_lip_sync_provider("sync", "key", None, allow_private=True)
    with pytest.raises(AIProviderError):
        async for _ in public_provider.download(LipSyncPoll("succeeded", 100, result_url="http://127.0.0.1/evil.mp4")):
            pass


async def test_sweep_orphan_lip_sync_staging(app, tmp_path: Path):
    root = staging_root(tmp_path)
    active_id = str(uuid4())
    done_id = str(uuid4())
    missing_id = str(uuid4())
    old_id = str(uuid4())

    async with app.state.sessionmaker() as db:
        db.add_all([
            AiExternalJob(
                id=active_id, config_id=1, config_instance_key=str(uuid4()), provider="self_hosted_lipsync",
                model="musetalk", kind="lip_sync", request={}, state="submitting",
            ),
            AiExternalJob(
                id=done_id, config_id=1, config_instance_key=str(uuid4()), provider="self_hosted_lipsync",
                model="musetalk", kind="lip_sync", request={}, state="failed",
            ),
        ])
        await db.commit()

    now = datetime.now(UTC)
    for jid, created in (
        (active_id, now),
        (done_id, now),
        (missing_id, now),
        (old_id, now - timedelta(hours=10)),
    ):
        d = root / f"{jid}-exec1"
        d.mkdir(parents=True)
        (d / "meta.json").write_text(json.dumps({"job_id": jid, "created_at": created.isoformat()}), "utf-8")
        (d / "video.mp4").write_bytes(b"123")

    async with app.state.sessionmaker() as db:
        removed = await sweep_orphan_lip_sync_staging(db, tmp_path, now=now)
    assert removed == 3
    assert (root / f"{active_id}-exec1").is_dir()
    assert not (root / f"{done_id}-exec1").exists()
    assert not (root / f"{missing_id}-exec1").exists()
    assert not (root / f"{old_id}-exec1").exists()

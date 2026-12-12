"""通用视频后处理协议 v1（openai_compat / self_hosted_video）适配器、安全防线与零成本连通测试。"""

from __future__ import annotations

import json

import httpx
import pytest
from sqlalchemy import func, select

from app.ai.endpoint_guard import AIEndpointError
from app.ai.providers.base import AIProviderError
from app.ai.providers.video_tool import (
    OpenAICompatVideoToolProvider,
    SelfHostedVideoToolProvider,
    VideoToolPoll,
    VideoToolRequest,
    build_video_tool_provider,
    merge_declared_video_tool_capabilities,
    verify_enhanced_video_metrics,
    video_tool_capabilities,
)
from app.models.ai_usage import AiUsageCall
from tests.helpers import register


async def test_video_tool_openai_compat_async_sync_download_cancel_and_security(tmp_path):
    seen: list[tuple[str, str, dict[str, str]]] = []
    poll_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_count
        seen.append((request.method, str(request.url), dict(request.headers)))
        url = str(request.url)
        if request.method == "GET" and url.endswith("/v1/videos/capabilities"):
            return httpx.Response(
                200,
                json={
                    "upscale": {"resolutions": ["1080p", "4k"], "fidelity": True},
                    "interpolate": {"fps": [60]},
                    "input_transport": "auto",
                },
            )
        if request.method == "POST" and url.endswith("/v1/videos/upscale"):
            body = json.loads(request.content.decode("utf-8"))
            assert body == {
                "model": "real-esrgan-v2",
                "video_url": "https://cdn.example.com/in.mp4",
                "target_resolution": "4k",
                "fidelity": 0.75,
            }
            return httpx.Response(202, json={"task_id": "vt-job-001", "status": "queued"})
        if request.method == "POST" and url.endswith("/v1/videos/interpolate"):
            return httpx.Response(200, json={"status": "succeeded", "video_url": "https://tool.example.com/sync.mp4"})
        if request.method == "GET" and url.endswith("/v1/videos/tasks/vt-job-001"):
            poll_count += 1
            if poll_count == 1:
                return httpx.Response(200, json={"status": "processing", "progress": 42})
            return httpx.Response(200, json={"status": "succeeded", "duration": 6.2})
        if request.method == "GET" and url.endswith("/v1/videos/tasks/vt-job-001/content"):
            assert request.headers.get("authorization") == "Bearer vt-secret"
            return httpx.Response(200, content=b"\x00\x00\x00\x18ftypmp42FAKEVIDEO")
        if request.method == "GET" and url == "https://cdn.other.example.com/out.mp4":
            # 跨源下载必须剥离 Authorization 头
            assert "authorization" not in {k.lower() for k in request.headers}
            return httpx.Response(200, content=b"\x00\x00\x00\x18ftypmp42CDN")
        if request.method == "DELETE" and url.endswith("/v1/videos/tasks/vt-job-001"):
            return httpx.Response(501, json={"error": "not_implemented"})
        return httpx.Response(404)

    provider = build_video_tool_provider(
        "openai_compat", "vt-secret", "https://tool.example.com", 30.0, allow_private=True
    )
    assert isinstance(provider, OpenAICompatVideoToolProvider)
    provider._transport = httpx.MockTransport(handler)  # noqa: SLF001

    declared = await provider.probe_capabilities()
    merged = merge_declared_video_tool_capabilities(video_tool_capabilities("openai_compat"), declared)
    assert merged.upscale_resolutions == ("1080p", "4k")
    assert merged.interpolate_fps == (60,)

    # 1. 异步超分：JSON 外链提交 → 轮询 running → succeeded → 同源 /content 携带鉴权下载 → 容忍 501 取消
    req = VideoToolRequest(
        model="real-esrgan-v2",
        operation="upscale",
        duration_seconds=5,
        target_resolution="4k",
        fidelity=0.75,
        video_url="https://cdn.example.com/in.mp4",
    )
    ext_id = await provider.submit(req)
    assert ext_id == "vt-job-001"
    p1 = await provider.poll(ext_id)
    assert p1.state == "running" and p1.progress == 42
    p2 = await provider.poll(ext_id)
    assert p2.state == "succeeded" and p2.external_id == "vt-job-001" and p2.duration_seconds == 7
    downloaded = b"".join([chunk async for chunk in provider.download(p2)])
    assert downloaded.endswith(b"FAKEVIDEO")
    await provider.cancel(ext_id)

    # 2. 跨源 CDN 下载：无 Authorization 头；跨源私网 IP 即使 allow_private=True 也必须被 SSRF 拦截
    cdn_poll = VideoToolPoll(state="succeeded", result_url="https://cdn.other.example.com/out.mp4")
    # 避免测试环境真实 DNS 依赖：用 monkeypatch 仅检查跨源私网直连拦截与同源无鉴权逻辑
    with pytest.raises(AIEndpointError):
        bad_cdn = VideoToolPoll(state="succeeded", result_url="http://127.0.0.1:9999/leak.mp4")
        _ = [chunk async for chunk in provider.download(bad_cdn)]

    # 3. 同步直返 URL（无 task_id）→ 无状态 sync: 编码直接完成
    sync_req = VideoToolRequest(
        model="rife-v4",
        operation="interpolate",
        duration_seconds=5,
        target_fps=60,
        video_url="https://cdn.example.com/in.mp4",
    )
    sync_id = await provider.submit(sync_req)
    assert sync_id.startswith("sync:")
    sync_poll = await provider.poll(sync_id)
    assert sync_poll.state == "succeeded" and sync_poll.result_url == "https://tool.example.com/sync.mp4"
    await provider.cancel(sync_id)

    # 4. 重定向响应必须被拒绝（follow_redirects=False）
    def redirect_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"Location": "http://169.254.169.254/latest/meta-data"})

    provider._transport = httpx.MockTransport(redirect_handler)  # noqa: SLF001
    with pytest.raises(AIProviderError, match="重定向已拒绝"):
        await provider.submit(req)

    # 5. 验证跨源下载头 stripping（绕过外网 DNS）
    provider._transport = httpx.MockTransport(handler)  # noqa: SLF001
    from app.ai.providers.video_tool import base as vt_base

    monkey = pytest.MonkeyPatch()
    try:
        async def _allow_all(_url: str):
            return None

        monkey.setattr(vt_base, "ensure_endpoint_allowed", _allow_all)
        cdn_bytes = b"".join([chunk async for chunk in provider.download(cdn_poll)])
        assert cdn_bytes.endswith(b"CDN")
    finally:
        monkey.undo()


async def test_video_tool_self_hosted_multipart_and_empty_key(tmp_path):
    video_file = tmp_path / "src.mp4"
    video_file.write_bytes(b"\x00\x00\x00\x18ftypmp42SRC")

    captured_headers: dict[str, str] = {}
    captured_body = b""

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_headers, captured_body
        captured_headers = {k.lower(): v for k, v in request.headers.items()}
        captured_body = request.content
        if request.url.path.endswith("/v1/videos/capabilities"):
            return httpx.Response(404)
        if request.url.path.endswith("/v1/videos/upscale"):
            return httpx.Response(202, json={"id": "local-job-9"})
        return httpx.Response(404)

    provider = build_video_tool_provider(
        "self_hosted_video", "", "http://127.0.0.1:8188", 30.0, allow_private=True
    )
    assert isinstance(provider, SelfHostedVideoToolProvider)
    provider._transport = httpx.MockTransport(handler)  # noqa: SLF001

    assert await provider.probe_capabilities() is None
    req = VideoToolRequest(
        model="realesrgan-x4plus",
        operation="upscale",
        duration_seconds=4,
        target_resolution="1080p",
        fidelity=0.5,
        video_path=video_file,
        video_mime="video/mp4",
    )
    assert provider.uses_multipart_upload(req) is True
    assert await provider.submit(req) == "local-job-9"
    assert "authorization" not in captured_headers
    assert b"realesrgan-x4plus" in captured_body
    assert b"1080p" in captured_body
    assert b"ftypmp42SRC" in captured_body


def test_verify_enhanced_video_metrics_rejects_fake_upscale_and_fake_interpolation():
    # 真实超分通过：720p -> 1080p / 1080p -> 4K / 竖屏 720x1280 -> 1080x1920
    verify_enhanced_video_metrics(
        "upscale",
        source_width=1280, source_height=720, source_fps=24.0,
        out_width=1920, out_height=1080, out_fps=24.0,
        target_resolution="1080p",
    )
    verify_enhanced_video_metrics(
        "upscale",
        source_width=1920, source_height=1080, source_fps=24.0,
        out_width=3840, out_height=2160, out_fps=24.0,
        target_resolution="4k",
    )
    verify_enhanced_video_metrics(
        "upscale",
        source_width=720, source_height=1280, source_fps=24.0,
        out_width=1080, out_height=1920, out_fps=24.0,
        target_resolution="1080p",
    )

    # 假超分必须拒绝：原尺寸返回 / 仅放大到 1600x900 未达 1080p / 4K 仅返回 1080p
    with pytest.raises(AIProviderError, match="拒绝冒充成功"):
        verify_enhanced_video_metrics(
            "upscale",
            source_width=1280, source_height=720, source_fps=24.0,
            out_width=1280, out_height=720, out_fps=24.0,
            target_resolution="1080p",
        )
    with pytest.raises(AIProviderError, match="拒绝冒充成功"):
        verify_enhanced_video_metrics(
            "upscale",
            source_width=1280, source_height=720, source_fps=24.0,
            out_width=1600, out_height=900, out_fps=24.0,
            target_resolution="1080p",
        )
    with pytest.raises(AIProviderError, match="拒绝冒充成功"):
        verify_enhanced_video_metrics(
            "upscale",
            source_width=1280, source_height=720, source_fps=24.0,
            out_width=1920, out_height=1080, out_fps=24.0,
            target_resolution="4k",
        )

    # 真实插帧通过：24fps -> 60fps
    verify_enhanced_video_metrics(
        "interpolate",
        source_width=1280, source_height=720, source_fps=24.0,
        out_width=1280, out_height=720, out_fps=60.0,
        target_fps=60,
    )
    # 假插帧必须拒绝：24fps -> 30fps
    with pytest.raises(AIProviderError, match="拒绝冒充成功"):
        verify_enhanced_video_metrics(
            "interpolate",
            source_width=1280, source_height=720, source_fps=24.0,
            out_width=1280, out_height=720, out_fps=30.0,
            target_fps=60,
        )


async def test_video_tool_zero_cost_config_probe_api(app, client, monkeypatch):
    await register(client, "vt_probe_user")
    app.state.settings.allow_private_ai_endpoints = True

    # 自托管允许空 Key，但 Base URL 必填
    bad_no_url = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "无地址自托管",
            "provider": "self_hosted_video",
            "model": "realesrgan",
            "model_type": "video_tool",
        },
    )
    assert bad_no_url.status_code == 422

    # provider 与 model_type 不匹配被拒绝
    bad_combo = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "错误组合",
            "provider": "self_hosted_video",
            "base_url": "http://127.0.0.1:8188",
            "model": "realesrgan",
            "model_type": "video",
        },
    )
    assert bad_combo.status_code == 422

    created = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "本地超分服务",
            "provider": "self_hosted_video",
            "base_url": "http://127.0.0.1:8188",
            "api_key": "",
            "model": "realesrgan-video",
            "model_type": "video_tool",
        },
    )
    assert created.status_code == 201, created.text
    cfg_id = created.json()["id"]

    probed_paths: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        probed_paths.append(f"{request.method} {request.url.path}")
        if request.url.path == "/v1/videos/capabilities":
            return httpx.Response(
                200,
                json={"upscale": {"resolutions": ["1080p", "4k"], "fidelity": True}, "interpolate": {"fps": [60]}},
            )
        return httpx.Response(500)

    monkeypatch.setattr(SelfHostedVideoToolProvider, "_transport", httpx.MockTransport(handler))
    res = await client.post(f"/api/v1/ai-configs/{cfg_id}/test")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ok"] is True
    assert "1080p/4k" in body["message"] and "60fps" in body["message"]
    assert probed_paths == ["GET /v1/videos/capabilities"]

    # 零成本探活绝不写入任何 ai_usage_calls
    async with app.state.sessionmaker() as db:
        count = await db.scalar(select(func.count()).select_from(AiUsageCall))
        assert count == 0

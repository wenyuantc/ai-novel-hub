"""可灵原生视频适配器与既有厂商 V2V 能力契约测试。

覆盖：
1. 可灵 AK:SK HS256 JWT 签发与直接 Bearer Token 鉴权（复用 kling_auth）；
2. 可灵 4 路由自动分发：T2V、I2V（camera_control / cfg_scale / mode / negative_prompt）、
   Motion Control（motion_ref + character_orientation）、Omni（style_ref / subject_binding）；
3. 编码 external_id (`route--raw_id`) 无状态轮询、状态映射、5xx 瞬时重试、禁止重定向与 SSRF 防护；
4. 互斥与能力表硬拒：camera_control 与尾帧/V2V 互斥、非法时长、subject_binding 缺图硬拒、
   openai_compat 硬拒 motion_ref/style_ref/camera_control；
5. Volcengine / MiniMax / Aliyun Wan 声明 supports_motion_ref / supports_style_ref 并放行 V2V 请求，
   同时 fail-closed 硬拒未声明的 camera_control。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json

import httpx
import pytest
from PIL import Image

from app.ai.providers.base import AIProviderError, ImageInput
from app.ai.providers.video import VideoPoll, VideoRequest, VideoTransientError, build_video_provider


def _jpeg_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (640, 360), color=(40, 85, 72)).save(buf, format="JPEG")
    return buf.getvalue()


def _verify_hs256_jwt(token: str, ak: str, sk: str) -> dict:
    parts = token.split(".")
    assert len(parts) == 3
    header_b64, payload_b64, sig_b64 = parts
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = base64.urlsafe_b64encode(
        hmac.new(sk.encode("utf-8"), signing_input, hashlib.sha256).digest()
    ).rstrip(b"=").decode("ascii")
    assert sig_b64 == expected_sig
    padded = payload_b64 + "=" * (-len(payload_b64) % 4)
    payload = json.loads(base64.urlsafe_b64decode(padded))
    assert payload["iss"] == ak
    assert payload["exp"] > payload["nbf"]
    return payload


async def test_kling_t2v_and_jwt_and_stateless_poll(monkeypatch):
    calls: list[httpx.Request] = []
    replies = iter([
        {"code": 0, "data": {"task_id": "t2v-1001"}},
        {"code": 0, "data": {"task_status": "submitted"}},
        {"code": 0, "data": {"task_status": "processing"}},
        {
            "code": 0,
            "data": {
                "task_status": "succeed",
                "task_result": {"videos": [{"url": "https://8.8.8.8/kling-out.mp4", "duration": "5.0"}]},
            },
        },
        {"code": 0, "data": {"task_status": "failed", "task_status_msg": "content_policy blocked"}},
    ])

    def respond(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return httpx.Response(200, json=next(replies))

    provider = build_video_provider("kling", "my_ak:my_secret_key", "https://8.8.8.8")
    monkeypatch.setattr(provider, "_transport", httpx.MockTransport(respond))

    req = VideoRequest(
        prompt="古街雨夜缓推镜头",
        model="kling-v2-6",
        duration_seconds=5,
        aspect_ratio="16:9",
        resolution="720p",
        camera_control={"preset": "simple", "zoom": 3.5, "pan": -2.0},
        motion_strength=0.65,
        quality_mode="pro",
        negative_prompt="blurry, watermark",
    )
    ext_id = await provider.submit(req)
    assert ext_id == "t2v--t2v-1001"
    assert calls[0].url.path == "/v1/videos/text2video"
    auth = calls[0].headers["Authorization"]
    assert auth.startswith("Bearer ")
    _verify_hs256_jwt(auth.removeprefix("Bearer "), "my_ak", "my_secret_key")

    body = json.loads(calls[0].content)
    assert body["model_name"] == "kling-v2-6"
    assert body["duration"] == "5"
    assert body["aspect_ratio"] == "16:9"
    assert body["mode"] == "pro"
    assert body["cfg_scale"] == 0.65
    assert body["negative_prompt"] == "blurry, watermark"
    assert body["camera_control"]["type"] == "simple"
    assert body["camera_control"]["config"]["zoom"] == 3.5
    assert body["camera_control"]["config"]["pan"] == -2.0

    # 新实例（模拟进程重启）凭 encoded external_id 即可无状态轮询正确端点
    restarted = build_video_provider("kling", "direct-bearer-token", "https://8.8.8.8")
    monkeypatch.setattr(restarted, "_transport", httpx.MockTransport(respond))
    p1 = await restarted.poll(ext_id)
    assert p1.state == "running"
    assert calls[1].url.path == "/v1/videos/text2video/t2v-1001"
    assert calls[1].headers["Authorization"] == "Bearer direct-bearer-token"

    p2 = await restarted.poll(ext_id)
    assert p2.state == "running"

    p3 = await restarted.poll(ext_id)
    assert p3.state == "succeeded" and p3.result_url == "https://8.8.8.8/kling-out.mp4" and p3.duration_seconds == 5

    p4 = await restarted.poll(ext_id)
    assert p4.state == "failed" and "审核" in (p4.error_message or "")


async def test_kling_i2v_and_first_last_frame_routing(monkeypatch):
    calls: list[httpx.Request] = []

    def respond(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return httpx.Response(200, json={"code": 0, "data": {"task_id": "i2v-99"}})

    provider = build_video_provider("kling", "bearer-tok", "https://8.8.8.8")
    monkeypatch.setattr(provider, "_transport", httpx.MockTransport(respond))
    img = ImageInput(_jpeg_bytes(), "image/jpeg")

    ext_id = await provider.submit(
        VideoRequest(
            prompt="角色抬头",
            model="kling-v2-1",
            duration_seconds=10,
            aspect_ratio="16:9",
            resolution="1080p",
            first_frame=img,
            last_frame=img,
        )
    )
    assert ext_id == "i2v--i2v-99"
    assert calls[0].url.path == "/v1/videos/image2video"
    body = json.loads(calls[0].content)
    assert body["image"] and body["image_tail"]
    assert body["mode"] == "pro"  # 1080p 自动提升为 pro 档位
    assert body["duration"] == "10"


async def test_kling_motion_control_and_omni_routes(monkeypatch):
    calls: list[httpx.Request] = []
    replies = iter([
        {"code": 0, "data": {"task_id": "mc-1"}},
        {"code": 0, "data": {"task_status": "succeed", "task_result": {"videos": [{"url": "https://8.8.8.8/mc.mp4"}]}}},
        {"code": 0, "data": {"task_id": "omni-1"}},
        {"code": 0, "data": {"task_status": "succeed", "task_result": {"videos": [{"url": "https://8.8.8.8/omni.mp4"}]}}},
    ])

    def respond(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return httpx.Response(200, json=next(replies))

    provider = build_video_provider("kling", "tok", "https://8.8.8.8")
    monkeypatch.setattr(provider, "_transport", httpx.MockTransport(respond))
    img = ImageInput(_jpeg_bytes(), "image/jpeg")

    # 1) Motion Control (motion_ref)
    mc_id = await provider.submit(
        VideoRequest(
            prompt="剑术转身",
            model="kling-v2-6",
            duration_seconds=5,
            aspect_ratio="16:9",
            resolution="720p",
            first_frame=img,
            video_urls=("https://8.8.8.8/ref-motion.mp4",),
            video_role="motion_ref",
            character_orientation="video",
        )
    )
    assert mc_id == "mc--mc-1"
    assert calls[0].url.path == "/v1/videos/motion-control"
    mc_body = json.loads(calls[0].content)
    assert mc_body["video_url"] == "https://8.8.8.8/ref-motion.mp4"
    assert mc_body["character_orientation"] == "video"
    assert mc_body["image_url"]
    assert (await provider.poll(mc_id)).state == "succeeded"
    assert calls[1].url.path == "/v1/videos/motion-control/mc-1"

    # 2) Omni (style_ref + subject_binding)
    omni_id = await provider.submit(
        VideoRequest(
            prompt="水墨风格重绘",
            model="kling-video-o1",
            duration_seconds=5,
            aspect_ratio="16:9",
            resolution="1080p",
            first_frame=img,
            images=(img,),
            video_urls=("https://8.8.8.8/style.mp4",),
            video_role="style_ref",
            subject_binding=True,
        )
    )
    assert omni_id == "omni--omni-1"
    assert calls[2].url.path == "/v1/videos/omni-video"
    omni_body = json.loads(calls[2].content)
    assert omni_body["video_list"][0]["video_url"] == "https://8.8.8.8/style.mp4"
    assert omni_body["video_list"][0]["refer_type"] == "base"
    assert len(omni_body["image_list"]) == 2
    assert omni_body["image_list"][0]["type"] == "first_frame"
    assert omni_body["image_list"][1]["type"] == "subject"
    assert (await provider.poll(omni_id)).state == "succeeded"
    assert calls[3].url.path == "/v1/videos/omni-video/omni-1"


async def test_kling_validation_mutual_exclusions_and_error_guards(monkeypatch):
    provider = build_video_provider("kling", "tok", "https://8.8.8.8")
    img = ImageInput(_jpeg_bytes(), "image/jpeg")

    # 1) 非法时长
    with pytest.raises(AIProviderError, match="时长"):
        provider.validate(VideoRequest("x", "kling-v2-6", 8, "16:9", "720p"))

    # 2) camera_control 与尾帧互斥
    with pytest.raises(AIProviderError, match="尾帧"):
        provider.validate(
            VideoRequest(
                "x",
                "kling-v2-6",
                5,
                "16:9",
                "720p",
                first_frame=img,
                last_frame=img,
                camera_control={"preset": "down_back"},
            )
        )

    # 3) camera_control 与 motion_ref 互斥
    with pytest.raises(AIProviderError, match="运镜"):
        provider.validate(
            VideoRequest(
                "x",
                "kling-v2-6",
                5,
                "16:9",
                "720p",
                first_frame=img,
                video_urls=("https://8.8.8.8/ref.mp4",),
                video_role="motion_ref",
                camera_control={"preset": "down_back"},
            )
        )

    # 4) subject_binding 缺参考图硬拒，motion_ref 缺首帧硬拒
    with pytest.raises(AIProviderError, match="主体"):
        provider.validate(VideoRequest("x", "kling-v2-6", 5, "16:9", "720p", subject_binding=True))
    with pytest.raises(AIProviderError, match="首帧"):
        provider.validate(
            VideoRequest(
                "x",
                "kling-v2-6",
                5,
                "16:9",
                "720p",
                video_urls=("https://8.8.8.8/ref.mp4",),
                video_role="motion_ref",
            )
        )

    # 5) 5xx 瞬时异常与禁止重定向、内网下载 SSRF 防护
    responses = iter([
        httpx.Response(503, text="upstream overloaded"),
        httpx.Response(302, headers={"Location": "http://127.0.0.1/evil"}),
    ])
    monkeypatch.setattr(provider, "_transport", httpx.MockTransport(lambda _: next(responses)))
    with pytest.raises(VideoTransientError):
        await provider.poll("t2v--123")
    with pytest.raises(AIProviderError, match="重定向"):
        await provider.poll("t2v--123")
    with pytest.raises(AIProviderError, match="内网"):
        _ = [c async for c in provider.download(VideoPoll("succeeded", result_url="http://127.0.0.1/out.mp4"))]


@pytest.mark.parametrize(
    "name,model,resolution",
    [
        ("volcengine", "doubao-seedance-2-0", "720p"),
        ("minimax", "MiniMax-H3", "768p"),
        ("aliyun_wan", "wan3.0-video", "720p"),
    ],
)
async def test_existing_v2v_providers_support_motion_and_style_ref_while_openai_rejects(
    name, model, resolution, monkeypatch
):
    calls: list[dict] = []

    def respond(req: httpx.Request) -> httpx.Response:
        calls.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "t1", "task_id": "t1", "output": {"task_id": "t1"}})

    provider = build_video_provider(name, "sec", "https://8.8.8.8")
    monkeypatch.setattr(provider, "_transport", httpx.MockTransport(respond))
    caps = provider.capabilities(model)
    assert caps.supports_motion_ref is True
    assert caps.supports_style_ref is True
    assert caps.supports_camera_control is False

    for role in ("motion_ref", "style_ref"):
        await provider.submit(
            VideoRequest(
                "动作迁移",
                model,
                5,
                "16:9",
                resolution,
                video_urls=("https://8.8.8.8/motion.mp4",),
                video_role=role,
            )
        )
    assert len(calls) == 2

    # 既有厂商不允许透传未声明的 camera_control（fail-closed）
    with pytest.raises(AIProviderError, match="运镜"):
        provider.validate(
            VideoRequest("x", model, 5, "16:9", resolution, camera_control={"preset": "down_back"})
        )

    # openai_compat 硬拒 motion_ref / style_ref / camera_control
    oai = build_video_provider("openai_compat", "sec", "https://8.8.8.8/v1")
    with pytest.raises(AIProviderError, match="参考视频|动作参考"):
        oai.validate(
            VideoRequest(
                "x", "sora-2", 4, "16:9", "720p", video_urls=("https://8.8.8.8/m.mp4",), video_role="motion_ref"
            )
        )
    with pytest.raises(AIProviderError, match="参考视频|视频重绘"):
        oai.validate(
            VideoRequest(
                "x", "sora-2", 4, "16:9", "720p", video_urls=("https://8.8.8.8/m.mp4",), video_role="style_ref"
            )
        )
    with pytest.raises(AIProviderError, match="运镜"):
        oai.validate(VideoRequest("x", "sora-2", 4, "16:9", "720p", camera_control={"preset": "down_back"}))

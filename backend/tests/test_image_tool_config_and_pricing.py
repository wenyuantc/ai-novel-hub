"""图像后处理 image_tool：类型 × 厂商白名单、零成本连通测试、按次计价、预算预检与账本独立计数。"""

from io import BytesIO

import httpx
import pytest
from PIL import Image
from sqlalchemy import func, select

from app.ai.providers import create_provider
from app.ai.providers.base import (
    ImageInput,
    ProcessedImage,
    SegmentOptions,
    SegmentPointPrompt,
    UpscaleOptions,
)
from app.ai.providers.image_tool import ImageToolHttp
from app.core.errors import BadRequestError
from app.models import AIConfig, User
from app.models.ai_usage import NANOS_PER_UNIT, AiUsageCall
from app.services import ai_dispatch, ai_usage_storage, collaboration_ai_guard, project_ai_config
from app.services.authorization_service import AuthenticatedActor
from tests.helpers import create_ai_config, create_project, register

_CONFIGS = "/api/v1/ai-configs"
_TOOL = {"model_type": "image_tool", "api_key": "", "base_url": "https://img.example.test", "model": "rmbg"}


def _png(width: int, height: int, mode: str = "RGB") -> bytes:
    buffer = BytesIO()
    Image.new(mode, (width, height), (1, 2, 3, 4)[: len(mode)]).save(buffer, format="PNG")
    return buffer.getvalue()


async def _post(client, **kw):
    return await client.post(_CONFIGS, json={"name": "后处理", **kw})


@pytest.mark.parametrize(("body", "message"), [
    ({**_TOOL, "provider": "anthropic", "api_key": "sk-x"}, "该提供方不支持图像后处理模型"),
    ({**_TOOL, "provider": "gemini", "api_key": "sk-x"}, "该提供方不支持图像后处理模型"),
    ({**_TOOL, "provider": "kling", "api_key": "sk-x"}, "可灵仅支持视频或对口型模型"),
    ({**_TOOL, "provider": "stability", "model_type": "image", "api_key": "sk-x"}, "该提供方仅支持图像后处理模型"),
    ({**_TOOL, "provider": "self_hosted_image", "model_type": "text"}, "该提供方仅支持图像后处理模型"),
    ({**_TOOL, "provider": "self_hosted_image", "base_url": None}, "自托管图像后处理服务的 Base URL"),
    ({**_TOOL, "provider": "openai_compat", "api_key": "sk-x", "base_url": None}, "兼容图像后处理接口的 Base URL"),
])
async def test_image_tool_type_provider_whitelist(client, body, message):
    await register(client)
    response = await _post(client, **body)
    assert response.status_code in (400, 422), response.text
    assert message in response.text


async def test_image_tool_key_rules_and_labels(client):
    await register(client)
    no_key = await _post(client, **{**_TOOL, "provider": "stability", "base_url": None, "model": "fast"})
    assert no_key.status_code == 400, no_key.text

    stability = await create_ai_config(
        client, provider="stability", model_type="image_tool", api_key="sk-stability-1234", base_url=None,
        model="conservative",
    )
    assert stability["model_type"] == "image_tool" and stability["base_url"] in (None, "")
    clear = await client.patch(f"{_CONFIGS}/{stability['id']}", json={"clear_api_key": True})
    assert clear.status_code == 400 and "自托管服务支持清空密钥" in clear.text

    for key in ("", "none"):
        hosted = await create_ai_config(client, provider="self_hosted_image", **{**_TOOL, "api_key": key})
        assert hosted["model_type"] == "image_tool"
    gateway = await create_ai_config(client, provider="openai_compat", **{**_TOOL, "api_key": "sk-gw-12345678"})
    cleared = await client.patch(f"{_CONFIGS}/{gateway['id']}", json={"clear_api_key": True})
    assert cleared.status_code == 200 and cleared.json()["api_key_masked"] == ""


async def test_image_tool_connectivity_test_never_processes_images(app, client, monkeypatch):
    await register(client)
    requests: list[httpx.Request] = []
    declared = {"remove_background": {}, "upscale": {"scales": [2, 4], "fidelity": True}}

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/v1/images/capabilities":
            return httpx.Response(200, json=declared)
        return httpx.Response(500)

    monkeypatch.setattr(ImageToolHttp, "_transport", httpx.MockTransport(respond))
    hosted = await create_ai_config(client, provider="self_hosted_image", **_TOOL)
    tested = (await client.post(f"{_CONFIGS}/{hosted['id']}/test")).json()
    assert tested["ok"] is True, tested
    assert "服务声明能力：抠图、超分 2/4x，可调保真度" in tested["message"] and "不触发计费处理" in tested["message"]
    assert [(r.method, r.url.path) for r in requests] == [("GET", "/v1/images/capabilities")]
    assert "authorization" not in requests[0].headers

    declared = None  # 未实现能力声明 → 404，按默认能力
    monkeypatch.setattr(ImageToolHttp, "_transport", httpx.MockTransport(lambda _r: httpx.Response(404)))
    tested = (await client.post(f"{_CONFIGS}/{hosted['id']}/test")).json()
    assert tested["ok"] is True and "未提供能力声明，按默认能力处理" in tested["message"]

    stability = await create_ai_config(
        client, provider="stability", model_type="image_tool", api_key="sk-stability-1234", base_url=None,
        model="fast",
    )
    requests.clear()
    monkeypatch.setattr(ImageToolHttp, "_transport", httpx.MockTransport(respond))
    tested = (await client.post(f"{_CONFIGS}/{stability['id']}/test")).json()
    assert tested["ok"] is True and "按模型静态能力处理：抠图、超分 2/4x，不支持保真度" in tested["message"]
    assert requests == []

    private = await create_ai_config(
        client, provider="self_hosted_image", **{**_TOOL, "base_url": "https://internal.example.test"},
    )
    tested = (await client.post(f"{_CONFIGS}/{private['id']}/test")).json()
    assert tested["ok"] is False and requests == []

    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(AiUsageCall)) == 0


@pytest.mark.parametrize("declared", [
    {"upscale": {"scales": 4, "fidelity": True}},
    {"upscale": {"scales": "24"}, "remove_background": []},
    {"upscale": None},
])
async def test_image_tool_connectivity_tolerates_malformed_declaration(client, monkeypatch, declared):
    await register(client)
    monkeypatch.setattr(
        ImageToolHttp, "_transport", httpx.MockTransport(lambda _r: httpx.Response(200, json=declared)),
    )
    hosted = await create_ai_config(client, provider="self_hosted_image", **_TOOL)
    response = await client.post(f"{_CONFIGS}/{hosted['id']}/test")
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True and "服务声明能力" in response.json()["message"]


async def test_image_tool_price_shape(app, client):
    await register(client)
    cfg = await create_ai_config(client, provider="self_hosted_image", **_TOOL)
    current = (await client.get(f"{_CONFIGS}/{cfg['id']}/price")).json()
    rejected = await client.put(f"{_CONFIGS}/{cfg['id']}/price", json={
        "expected_version": current["version"], "price": {"currency": "CNY", "per_video_second": "0.5"},
    })
    assert rejected.status_code in (400, 422), rejected.text
    priced = await client.put(f"{_CONFIGS}/{cfg['id']}/price", json={
        "expected_version": current["version"],
        "price": {
            "currency": "CNY", "per_image": "0.2",
            "off_peak": {"timezone": "Asia/Shanghai", "start": "00:00", "end": "08:00", "per_image": "0.1"},
        },
    })
    assert priced.status_code == 200, priced.text
    assert priced.json()["price"]["per_image"] == "0.2"
    assert priced.json()["price"]["off_peak"]["per_image"] == "0.1"


async def test_image_tool_metered_call_budget_and_ledger(app, client, fake_llm):
    user = await register(client)
    project = await create_project(client)
    cfg = await create_ai_config(client, provider="self_hosted_image", **_TOOL)
    async with app.state.sessionmaker() as db:
        row = await db.get(AIConfig, cfg["id"])
        await ai_usage_storage.set_price(db, row, currency="CNY", image_price_nano=NANOS_PER_UNIT // 5)
        await db.commit()

    async def bound_provider():
        async with app.state.sessionmaker() as db:
            actor = await db.get(User, user["id"])
            db.info["authenticated_actor"] = AuthenticatedActor(actor.id, actor.token_version)
            binding = await project_ai_config.resolve_project_model(
                db, actor.id, project["id"], "image_tool", cipher=app.state.cipher, config_id=cfg["id"],
                allow_private=False, for_update=True,
            )
            assert binding.model_type == "image_tool"
            stamp = await ai_dispatch.read_visibility_stamp(db, project["id"])
            guard = collaboration_ai_guard.for_http(
                db, actor.id, binding, stamp, cipher=app.state.cipher, allow_private=False,
            )
            maker = ai_dispatch.visibility_sessionmaker(db)
            await db.rollback()
            return await guard.prepare_provider(maker, fake_llm.factory, request_timeout=10, usage_kind="image.tool")

    result = ProcessedImage(data=_png(8, 8, "RGBA"), mime_type="image/png", width=8, height=8)
    fake_llm.image_tool_results = [result, result]
    source = ImageInput(data=_png(4, 4), mime_type="image/png")
    bound = await bound_provider()
    assert await bound.provider.remove_background(source, bound.model) is result
    bound = await bound_provider()
    assert await bound.provider.upscale_image(source, bound.model, options=UpscaleOptions(scale=2)) is result
    assert [call["operation"] for call in fake_llm.image_tool_calls] == ["remove_bg", "upscale"]

    async with app.state.sessionmaker() as db:
        calls = (await db.scalars(select(AiUsageCall).order_by(AiUsageCall.started_at))).all()
        assert [(c.model_type, c.kind, c.image_count, c.pricing_status, c.amount_nano) for c in calls] == [
            ("image_tool", "image.tool", 1, "priced", NANOS_PER_UNIT // 5),
        ] * 2

    page = (await client.get("/api/v1/ai-usage")).json()
    assert page["summary"]["image_tool_count"] == 2 and page["summary"]["image_count"] == 0

    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(db, project_id=project["id"], currency="CNY",
                                          limit_nano=NANOS_PER_UNIT // 2, threshold_percent=80)
        await db.commit()
    bound = await bound_provider()
    fake_llm.image_tool_results = [result]
    with pytest.raises(BadRequestError, match="预算"):
        await bound.provider.upscale_image(source, bound.model, options=UpscaleOptions(scale=2))
    assert len(fake_llm.image_tool_calls) == 2

    # 后处理绑定不能被挪用为图片生成：在触达厂商前即被拦截。
    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(db, project_id=project["id"], currency="CNY",
                                          limit_nano=100 * NANOS_PER_UNIT, threshold_percent=80)
        await db.commit()
    bound = await bound_provider()
    with pytest.raises(Exception) as blocked:
        await bound.provider.generate_image("x", bound.model)
    assert type(blocked.value).__name__ in ("CollaborationSendBlocked", "VisibilityPolicyError")
    assert fake_llm.image_calls == []


def test_image_tool_provider_registry():
    for name in ("self_hosted_image", "stability"):
        provider = create_provider(name, "", "https://img.example.test", 30)
        assert provider.uses_dispatch_hooks is True and provider.reports_model_usage is True
        assert provider.follow_redirects is False


async def test_image_tool_connectivity_reports_segment_capability(app, client, monkeypatch):
    await register(client)
    hosted = await create_ai_config(client, provider="self_hosted_image", **_TOOL)

    for declared, expected, forbidden in (
        ({"remove_background": {}, "segment": {"prompts": ["point", "box"]}}, "智能选区（点击/框选）", None),
        ({"segment": {"prompts": ["point"]}}, "智能选区（点击）", "框选"),
        ({"remove_background": {}}, "抠图", "智能选区"),
    ):
        monkeypatch.setattr(
            ImageToolHttp, "_transport", httpx.MockTransport(lambda _r, d=declared: httpx.Response(200, json=d)),
        )
        tested = (await client.post(f"{_CONFIGS}/{hosted['id']}/test")).json()
        assert tested["ok"] is True and expected in tested["message"], tested
        if forbidden:
            assert forbidden not in tested["message"], tested

    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(AiUsageCall)) == 0


async def test_image_tool_segment_metered_guard_and_budget(app, client, fake_llm):
    user = await register(client)
    project = await create_project(client)
    tool_cfg = await create_ai_config(client, provider="self_hosted_image", **_TOOL)
    img_cfg = await create_ai_config(
        client, name="img", provider="openai_compat", model_type="image",
        api_key="sk-img", base_url="https://img.example.test", model="gpt-image-1",
    )
    async with app.state.sessionmaker() as db:
        row = await db.get(AIConfig, tool_cfg["id"])
        await ai_usage_storage.set_price(db, row, currency="CNY", image_price_nano=NANOS_PER_UNIT // 4)
        await db.commit()

    async def bound_provider(model_type: str, config_id: int, *, usage_kind: str = "drama.canvas_segment"):
        async with app.state.sessionmaker() as db:
            actor = await db.get(User, user["id"])
            db.info["authenticated_actor"] = AuthenticatedActor(actor.id, actor.token_version)
            binding = await project_ai_config.resolve_project_model(
                db, actor.id, project["id"], model_type, cipher=app.state.cipher, config_id=config_id,
                allow_private=False, for_update=True,
            )
            stamp = await ai_dispatch.read_visibility_stamp(db, project["id"])
            guard = collaboration_ai_guard.for_http(
                db, actor.id, binding, stamp, cipher=app.state.cipher, allow_private=False,
            )
            maker = ai_dispatch.visibility_sessionmaker(db)
            await db.rollback()
            return await guard.prepare_provider(maker, fake_llm.factory, request_timeout=10, usage_kind=usage_kind)

    mask_buf = BytesIO()
    Image.new("L", (8, 8), 255).save(mask_buf, format="PNG")
    result = ProcessedImage(data=mask_buf.getvalue(), mime_type="image/png", width=8, height=8)
    opts = SegmentOptions(prompts=(SegmentPointPrompt(x=0.5, y=0.5, label=1),))
    source = ImageInput(data=_png(8, 8), mime_type="image/png")

    fake_llm.image_tool_results = [result]
    bound = await bound_provider("image_tool", tool_cfg["id"])
    assert await bound.provider.segment_image(source, bound.model, options=opts) is result
    assert fake_llm.image_tool_calls[-1]["operation"] == "segment"

    async with app.state.sessionmaker() as db:
        calls = (await db.scalars(select(AiUsageCall).where(AiUsageCall.kind == "drama.canvas_segment"))).all()
        assert [(c.model_type, c.kind, c.image_count, c.pricing_status, c.amount_nano) for c in calls] == [
            ("image_tool", "drama.canvas_segment", 1, "priced", NANOS_PER_UNIT // 4),
        ]

    # 预算超限：出站前拦截
    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(
            db, project_id=project["id"], currency="CNY", limit_nano=NANOS_PER_UNIT // 4, threshold_percent=80
        )
        await db.commit()
    bound = await bound_provider("image_tool", tool_cfg["id"])
    fake_llm.image_tool_results = [result]
    with pytest.raises(BadRequestError, match="预算"):
        await bound.provider.segment_image(source, bound.model, options=opts)
    assert len(fake_llm.image_tool_calls) == 1

    # 图片生成模型绑定不能挪用为智能选区分割
    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(
            db, project_id=project["id"], currency="CNY", limit_nano=100 * NANOS_PER_UNIT, threshold_percent=80
        )
        await db.commit()
    bound_img = await bound_provider("image", img_cfg["id"])
    with pytest.raises(Exception) as blocked:
        await bound_img.provider.segment_image(source, bound_img.model, options=opts)
    assert type(blocked.value).__name__ in ("CollaborationSendBlocked", "VisibilityPolicyError")
    assert len(fake_llm.image_tool_calls) == 1

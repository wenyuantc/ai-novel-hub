"""图像后处理适配器：通用协议 v1（openai_compat / self_hosted_image）与 Stability AI。"""

import base64
import json
from io import BytesIO

import httpx
import pytest
from PIL import Image

from app.ai.providers import create_provider
from app.ai.providers.base import (
    AIProviderError,
    ImageCapabilityError,
    ImageInput,
    ProcessedImage,
    RemoveBgOptions,
    SegmentBoxPrompt,
    SegmentOptions,
    SegmentPointPrompt,
    UpscaleOptions,
)
from app.ai.providers.image_tool import (
    GenericImageToolClient,
    ImageToolHttp,
    ImageToolPlan,
    SegmentDeclaredCapability,
    StabilityImageToolProvider,
    finalize_segment_mask,
    parse_segment_capability,
    upscale_target_size,
    validate_image_tool_capability,
)
from app.ai.providers.image_tool.stability import STABILITY_PROMPT, creativity_for
from app.ai.providers.usage import observe_model_usage
from app.core.errors import BadRequestError

BASE = "https://img.example.test"


def _png(width: int, height: int, mode: str = "RGB") -> bytes:
    color = (10, 120, 200, 128) if mode == "RGBA" else (10, 120, 200)
    buffer = BytesIO()
    Image.new(mode, (width, height), color).save(buffer, format="PNG")
    return buffer.getvalue()


def _source(width: int = 64, height: int = 48) -> ImageInput:
    return ImageInput(data=_png(width, height), mime_type="image/png")


def _size(data: bytes) -> tuple[int, int]:
    with Image.open(BytesIO(data)) as image:
        return image.size


def _uploaded_size(request: httpx.Request) -> tuple[int, int]:
    body = request.content
    start = body.index(b"\x89PNG") if b"\x89PNG" in body else body.index(b"RIFF")
    return _size(body[start:])


def _fields(request: httpx.Request) -> dict[str, str]:
    """解析 multipart 中的纯文本字段（图片字段除外）。"""
    boundary = request.headers["content-type"].split("boundary=")[1].encode()
    fields: dict[str, str] = {}
    for part in request.content.split(b"--" + boundary):
        head, _, value = part.partition(b"\r\n\r\n")
        if b"filename=" in head or b'name="' not in head:
            continue
        name = head.split(b'name="')[1].split(b'"')[0].decode()
        fields[name] = value.rstrip(b"\r\n").decode()
    return fields


def _image_response(data: bytes, mime: str = "image/png", **headers) -> httpx.Response:
    return httpx.Response(200, content=data, headers={"content-type": mime, **headers})


class Observer:
    def __init__(self):
        self.finished = []

    async def begin(self, attempt_id, started_at):
        pass

    async def finish(self, snapshot):
        self.finished.append(snapshot)


@pytest.fixture
def transport(monkeypatch):
    requests: list[httpx.Request] = []
    routes: dict = {}

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        handler = routes.get((request.method, request.url.path))
        if handler is None:
            return httpx.Response(599)
        return handler(request) if callable(handler) else handler

    monkeypatch.setattr(ImageToolHttp, "_transport", httpx.MockTransport(respond))
    monkeypatch.setattr(GenericImageToolClient, "poll_interval_seconds", 0.0)
    monkeypatch.setattr(StabilityImageToolProvider, "poll_interval_seconds", 0.0)
    return requests, routes


def _generic(provider="self_hosted_image", key="", base=BASE, *, allow_private=False):
    instance = create_provider(provider, key, base, 30)
    instance.follow_redirects = allow_private
    return instance


# ---------------------------------------------------------------- 通用协议 v1


@pytest.mark.parametrize("key", ["", "none", "NONE"])
async def test_generic_remove_bg_binary_without_auth_when_key_empty(transport, key):
    requests, routes = transport
    routes[("POST", "/v1/images/remove-background")] = _image_response(_png(64, 48, "RGBA"))
    observer = Observer()
    with observe_model_usage(observer):
        result = await _generic(key=key).remove_background(_source(), "rmbg-2.0")
    assert isinstance(result, ProcessedImage) and result.mime_type == "image/png"
    assert (result.width, result.height) == _size(result.data) == (64, 48)
    with Image.open(BytesIO(result.data)) as image:
        assert image.mode == "RGBA"
    [request] = requests
    assert "authorization" not in request.headers
    assert _fields(request) == {"output_format": "png", "output": "rgba", "model": "rmbg-2.0"}
    [usage] = observer.finished
    assert usage.status == "completed" and usage.image_count == 1


async def test_generic_upscale_b64_json_with_bearer_and_fields(transport):
    requests, routes = transport
    encoded = base64.b64encode(_png(128, 96)).decode()
    routes[("POST", "/v1/images/upscale")] = httpx.Response(200, json={"data": [{"b64_json": encoded}]})
    result = await _generic("openai_compat", "sk-x").upscale_image(
        _source(), "real-esrgan", options=UpscaleOptions(scale=2, fidelity=0.5, prompt=" 保留纹理 "),
    )
    assert (result.width, result.height, result.native_width, result.native_height) == (128, 96, 128, 96)
    [request] = requests
    assert request.headers["authorization"] == "Bearer sk-x"
    assert _fields(request) == {
        "scale": "2", "output_format": "webp", "model": "real-esrgan", "fidelity": "0.5", "prompt": "保留纹理",
    }


@pytest.mark.parametrize(("mode", "requested"), [("RGB", "webp"), ("RGBA", "png")])
async def test_generic_upscale_output_format_follows_source_alpha(transport, mode, requested):
    """4x 原生 PNG 可能超过下载上限：无透明通道请求 WebP，有透明通道保留 PNG；服务忽略该字段时平台照常规整。"""
    requests, routes = transport
    # 服务忽略 output_format 仍返回 PNG：平台按真实格式嗅探并编码，透明度随源图保留。
    routes[("POST", "/v1/images/upscale")] = _image_response(_png(256, 192, mode))
    source = ImageInput(data=_png(64, 48, mode), mime_type="image/png")
    result = await _generic().upscale_image(source, "", options=UpscaleOptions(scale=4))
    [request] = requests
    assert _fields(request) == {"scale": "4", "output_format": requested}
    assert (result.width, result.height) == (256, 192) and result.mime_type == "image/png"
    with Image.open(BytesIO(result.data)) as image:
        assert image.mode == ("RGBA" if mode == "RGBA" else "RGB")


async def test_generic_upscale_accepts_webp_native_result(transport):
    requests, routes = transport
    buffer = BytesIO()
    Image.new("RGB", (128, 96), (30, 60, 90)).save(buffer, format="WEBP", quality=90)
    routes[("POST", "/v1/images/upscale")] = _image_response(buffer.getvalue(), "image/webp")
    result = await _generic().upscale_image(_source(), "", options=UpscaleOptions(scale=2))
    assert _fields(requests[0])["output_format"] == "webp"
    assert (result.width, result.height, result.native_width, result.native_height) == (128, 96, 128, 96)
    assert result.mime_type in ("image/png", "image/webp") and _size(result.data) == (128, 96)


async def test_generic_url_result_downloads_without_auth_header(transport):
    requests, routes = transport
    routes[("POST", "/v1/images/upscale")] = httpx.Response(
        200, json={"data": [{"url": "https://cdn.example.test/out/1.png"}]},
    )
    routes[("GET", "/out/1.png")] = _image_response(_png(256, 192))
    result = await _generic(key="sk-y").upscale_image(_source(), "", options=UpscaleOptions(scale=4))
    assert (result.width, result.height) == (256, 192)
    submit, download = requests
    assert submit.headers["authorization"] == "Bearer sk-y" and "model" not in _fields(submit)
    assert download.url.host == "cdn.example.test" and "authorization" not in download.headers


async def test_generic_async_task_polls_then_reads_content(transport):
    requests, routes = transport
    routes[("POST", "/v1/images/remove-background")] = httpx.Response(202, json={"id": "job-1", "status": "queued"})
    polls = iter([{"status": "running"}, {"status": "succeeded"}])
    routes[("GET", "/v1/images/tasks/job-1")] = lambda _req: httpx.Response(200, json=next(polls))
    routes[("GET", "/v1/images/tasks/job-1/content")] = _image_response(_png(64, 48, "RGBA"), "image/webp")
    result = await _generic(key="k").remove_background(_source(), "m")
    assert (result.width, result.height) == (64, 48)
    assert [r.url.path for r in requests] == [
        "/v1/images/remove-background", "/v1/images/tasks/job-1", "/v1/images/tasks/job-1",
        "/v1/images/tasks/job-1/content",
    ]
    assert all(r.headers.get("authorization") == "Bearer k" for r in requests)


async def test_generic_async_failure_unsupported_maps_option_message(transport):
    _, routes = transport
    routes[("POST", "/v1/images/upscale")] = httpx.Response(202, json={"task_id": "t2"})
    routes[("GET", "/v1/images/tasks/t2")] = httpx.Response(
        200, json={"status": "failed", "error": {"code": "unsupported_scale"}},
    )
    with pytest.raises(AIProviderError, match="不支持所选超分选项"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=4))


@pytest.mark.parametrize(("operation", "status", "message"), [
    ("remove_bg", 404, "该服务未实现抠图接口"),
    ("upscale", 405, "该服务未实现超分接口"),
    ("upscale", 501, "该服务未实现超分接口"),
    ("upscale", 422, "该服务不支持所选超分选项"),
    ("remove_bg", 401, "认证失败"),
    ("upscale", 413, "上传大小上限"),
    ("upscale", 503, "暂时不可用或受到限流"),
    ("upscale", 302, "重定向"),
])
async def test_generic_status_mapping_records_zero_images(transport, operation, status, message):
    _, routes = transport
    path = "/v1/images/remove-background" if operation == "remove_bg" else "/v1/images/upscale"
    routes[("POST", path)] = httpx.Response(
        status, json={"error": {"message": "secret vendor detail sk-leak"}},
        headers={"location": "https://elsewhere.example.test/"} if status == 302 else {},
    )
    provider = _generic()
    observer = Observer()
    with observe_model_usage(observer), pytest.raises(AIProviderError, match=message) as caught:
        if operation == "remove_bg":
            await provider.remove_background(_source(), "m")
        else:
            await provider.upscale_image(_source(), "m", options=UpscaleOptions(scale=2))
    assert "sk-leak" not in str(caught.value)
    [usage] = observer.finished
    assert usage.status == "failed" and usage.image_count == 0


async def test_generic_rejects_size_mismatch_and_missing_alpha(transport):
    _, routes = transport
    routes[("POST", "/v1/images/upscale")] = _image_response(_png(192, 144))
    with pytest.raises(AIProviderError, match="与预期 128×96 不一致"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=2))
    routes[("POST", "/v1/images/remove-background")] = _image_response(_png(64, 48, "RGB"))
    observer = Observer()
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="未返回透明通道"):
        await _generic().remove_background(_source(), "m")
    # 服务已经处理并返回了结果：如实按一次计量。
    assert observer.finished[0].image_count == 1
    routes[("POST", "/v1/images/remove-background")] = _image_response(_png(60, 48, "RGBA"))
    with pytest.raises(AIProviderError, match="尺寸 60×48 与输入 64×48 不一致"):
        await _generic().remove_background(_source(), "m")


async def test_generic_rejects_download_redirect_and_oversize(transport, monkeypatch):
    _, routes = transport
    routes[("POST", "/v1/images/upscale")] = httpx.Response(200, json={"url": "https://cdn.example.test/r.png"})
    routes[("GET", "/r.png")] = httpx.Response(302, headers={"location": "https://cdn.example.test/other.png"})
    with pytest.raises(AIProviderError, match="重定向，已拒绝下载"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=2))
    routes[("GET", "/r.png")] = _image_response(_png(128, 96))
    monkeypatch.setattr(GenericImageToolClient, "max_download_bytes", 64)
    with pytest.raises(AIProviderError, match="超过大小限制"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=2))


async def test_generic_private_endpoints_need_deployment_switch(transport):
    requests, routes = transport
    private = "https://internal.example.test"
    with pytest.raises(AIProviderError, match="禁止访问本地或内网地址"):
        await _generic(base=private).remove_background(_source(), "m")
    assert requests == []
    routes[("POST", "/v1/images/remove-background")] = _image_response(_png(64, 48, "RGBA"))
    result = await _generic(base=private, allow_private=True).remove_background(_source(), "m")
    assert result.width == 64
    # 结果地址指向元数据服务：私网开关关闭时下载前拦截。
    routes[("POST", "/v1/images/upscale")] = httpx.Response(
        200, json={"url": "https://metadata.example.test/latest/meta-data"},
    )
    with pytest.raises(AIProviderError, match="禁止访问本地或内网地址"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=2))
    assert not any(r.url.host == "metadata.example.test" for r in requests)


async def test_generic_reported_result_counts_once_even_if_download_fails(transport):
    """服务已给出结果地址（或报告成功）即已处理：下载被拦截 / 失败仍按一次计量，不留成用量缺口。"""
    requests, routes = transport
    routes[("POST", "/v1/images/upscale")] = httpx.Response(
        200, json={"data": [{"url": "https://metadata.example.test/latest/meta-data"}]},
    )
    observer = Observer()
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="禁止访问本地或内网地址"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=2))
    assert observer.finished[-1].status == "failed" and observer.finished[-1].image_count == 1
    assert not any(r.url.host == "metadata.example.test" for r in requests)

    routes[("POST", "/v1/images/remove-background")] = httpx.Response(202, json={"id": "job-9"})
    routes[("GET", "/v1/images/tasks/job-9")] = httpx.Response(200, json={"status": "succeeded"})
    routes[("GET", "/v1/images/tasks/job-9/content")] = httpx.Response(404)
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="结果下载失败"):
        await _generic().remove_background(_source(), "m")
    assert observer.finished[-1].image_count == 1

    # 任务失败、未给出结果：保留未知用量（不臆测为 0 或 1）。
    routes[("GET", "/v1/images/tasks/job-9")] = httpx.Response(200, json={"status": "failed"})
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="任务失败"):
        await _generic().remove_background(_source(), "m")
    assert observer.finished[-1].image_count is None


async def test_generic_rejects_deeply_nested_json(transport):
    _, routes = transport
    routes[("POST", "/v1/images/upscale")] = httpx.Response(
        200, content=b"[" * 200_000, headers={"content-type": "application/json"},
    )
    with pytest.raises(AIProviderError, match="无法读取的响应"):
        await _generic().upscale_image(_source(), "m", options=UpscaleOptions(scale=2))


async def test_generic_requires_base_url_and_rejects_html(transport):
    with pytest.raises(AIProviderError, match="自托管图像后处理服务的 Base URL"):
        await _generic(base=None).remove_background(_source(), "m")
    with pytest.raises(AIProviderError, match="兼容图像后处理接口的 Base URL"):
        await _generic("openai_compat", "k", base=None).remove_background(_source(), "m")
    _, routes = transport
    routes[("POST", "/v1/images/remove-background")] = httpx.Response(
        200, text="<html>login</html>", headers={"content-type": "text/html"},
    )
    with pytest.raises(AIProviderError, match="无法读取的响应"):
        await _generic().remove_background(_source(), "m")


async def test_generic_output_capped_at_4096_long_edge(transport):
    _, routes = transport
    routes[("POST", "/v1/images/upscale")] = _image_response(_png(6000, 2000))
    result = await _generic().upscale_image(_source(3000, 1000), "m", options=UpscaleOptions(scale=2))
    assert (result.width, result.height) == _size(result.data) == upscale_target_size(3000, 1000, 2) == (4096, 1365)
    assert (result.native_width, result.native_height) == (6000, 2000)


async def test_generic_probe_capabilities(transport):
    _, routes = transport
    client = GenericImageToolClient("", BASE, 30, allow_private=False, provider="self_hosted_image")
    routes[("GET", "/v1/images/capabilities")] = httpx.Response(404)
    assert await client.probe_capabilities() is None
    routes[("GET", "/v1/images/capabilities")] = httpx.Response(200, json={"operations": ["remove_bg"]})
    assert await client.probe_capabilities() == {"operations": ["remove_bg"]}


# ---------------------------------------------------------------- Stability AI


def _stability(model_key="sk-stab"):
    return create_provider("stability", model_key, None, 30)


async def test_stability_remove_bg_request_shape(transport):
    requests, routes = transport
    routes[("POST", "/v2beta/stable-image/edit/remove-background")] = _image_response(
        _png(128, 96, "RGBA"), "image/png", **{"finish-reason": "SUCCESS"},
    )
    result = await _stability().remove_background(_source(128, 96), "", options=RemoveBgOptions())
    assert (result.width, result.height) == (128, 96)
    [request] = requests
    assert request.url.host == "api.stability.ai"
    assert request.headers["authorization"] == "Bearer sk-stab" and request.headers["accept"] == "image/*"
    assert _fields(request) == {"output_format": "png"}


async def test_stability_fast_downscales_input_and_normalizes(transport):
    requests, routes = transport

    def fast(request):
        width, height = _uploaded_size(request)
        return _image_response(_png(width * 4, height * 4))

    routes[("POST", "/v2beta/stable-image/upscale/fast")] = fast
    observer = Observer()
    with observe_model_usage(observer):
        result = await _stability().upscale_image(_source(1600, 800), "fast", options=UpscaleOptions(scale=2))
    [request] = requests
    assert _uploaded_size(request) == (1448, 724)
    assert _fields(request) == {"output_format": "png"}
    assert (result.width, result.height) == (3200, 1600) and result.input_downscaled
    assert (result.native_width, result.native_height) == (5792, 2896)
    assert observer.finished[0].image_count == 1


@pytest.mark.parametrize(("fidelity", "creativity"), [(None, "0.2"), (1.0, "0.2"), (0.0, "0.5"), (0.5, "0.35")])
async def test_stability_conservative_prompt_and_creativity(transport, fidelity, creativity):
    requests, routes = transport
    routes[("POST", "/v2beta/stable-image/upscale/conservative")] = _image_response(_png(2048, 2048))
    result = await _stability().upscale_image(
        _source(512, 512), "Conservative", options=UpscaleOptions(scale=4, fidelity=fidelity, prompt="清晰发丝"),
    )
    assert (result.width, result.height) == (2048, 2048)
    fields = _fields(requests[0])
    assert fields == {"output_format": "png", "prompt": f"{STABILITY_PROMPT}, 清晰发丝", "creativity": creativity}
    assert creativity_for("creative", 1.0) == 0.1 and creativity_for("fast", 1.0) is None


async def test_stability_creative_async_polls_results(transport):
    requests, routes = transport
    routes[("POST", "/v2beta/stable-image/upscale/creative")] = httpx.Response(200, json={"id": "gen-1"})
    polls = iter([
        httpx.Response(202, json={"id": "gen-1", "status": "in-progress"}),
        _image_response(_png(2048, 2048), **{"finish-reason": "SUCCESS"}),
    ])
    routes[("GET", "/v2beta/results/gen-1")] = lambda _req: next(polls)
    result = await _stability().upscale_image(_source(512, 512), "creative", options=UpscaleOptions(scale=4))
    assert (result.width, result.height) == (2048, 2048)
    submit, *rest = requests
    assert submit.headers["accept"] == "application/json"
    assert [r.url.path for r in rest] == ["/v2beta/results/gen-1"] * 2
    assert all(r.headers["accept"] == "image/*" for r in rest)


async def test_stability_content_filtered_and_public_figure(transport):
    _, routes = transport
    routes[("POST", "/v2beta/stable-image/upscale/fast")] = _image_response(
        _png(256, 192), **{"finish-reason": "CONTENT_FILTERED"},
    )
    observer = Observer()
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="内容过滤"):
        await _stability().upscale_image(_source(), "fast", options=UpscaleOptions(scale=2))
    assert observer.finished[0].image_count == 1
    routes[("POST", "/v2beta/stable-image/edit/remove-background")] = httpx.Response(
        422, json={"name": "public_figure", "errors": ["public figure detected"]},
    )
    with pytest.raises(AIProviderError, match="公众人物"):
        await _stability().remove_background(_source(128, 96), "")


async def test_stability_requires_key_and_known_upscale_model(transport):
    requests, _ = transport
    with pytest.raises(AIProviderError, match="需要 API Key"):
        await _stability("").remove_background(_source(128, 96), "")
    with pytest.raises(ImageCapabilityError, match="fast、conservative 或 creative"):
        await _stability().upscale_image(_source(), "sd3", options=UpscaleOptions(scale=2))
    assert requests == []


# ---------------------------------------------------------------- 受理期能力校验（阶段 B 入口）


@pytest.mark.parametrize(("provider", "model", "operation", "size", "kwargs", "message"), [
    ("stability", "fast", "upscale", (512, 512), {"scale": 2, "fidelity": 0.5}, "不支持调节保真度"),
    ("stability", "conservative", "upscale", (1024, 1024), {"scale": 4}, "最多输出约 4.2MP，无法达到 4096×4096"),
    ("stability", "conservative", "upscale", (1500, 500), {"scale": 2}, "宽高比超过 2.5:1"),
    ("stability", "conservative", "upscale", (4000, 3000), {"scale": 2}, "输入上限（约 9.4MP）"),
    ("stability", "", "upscale", (512, 512), {"scale": 2}, "fast、conservative 或 creative"),
    ("stability", "fast", "remove_bg", (40, 40), {}, "源图过小"),
    ("openai_compat", "m", "remove_bg", (512, 512), {"scale": 2}, "抠图不支持倍率"),
    ("self_hosted_image", "m", "upscale", (512, 512), {"scale": 3}, "倍率须为 2 或 4"),
    ("self_hosted_image", "m", "upscale", (4096, 1000), {"scale": 2}, "已达 4096 像素上限"),
    ("self_hosted_image", "m", "upscale", (512, 512), {"scale": 2, "fidelity": 1.5}, "0 至 1"),
    # 通用协议须严格输出 源图×倍率：4x 的原生输出超过 80MP 解码上限，受理即拒收而非计费后失败。
    ("self_hosted_image", "m", "upscale", (3000, 3000), {"scale": 4}, "原生输出过大，请改用 2x"),
])
def test_validate_capability_rejections(provider, model, operation, size, kwargs, message):
    with pytest.raises(BadRequestError, match=message) as caught:
        validate_image_tool_capability(provider, model, operation, width=size[0], height=size[1], **kwargs)
    assert caught.value.extra == {"code": "image_tool_capability"}


def test_validate_capability_plans():
    plan = validate_image_tool_capability("stability", "fast", "upscale", width=600, height=400, scale=2)
    assert (plan.target_width, plan.target_height, plan.effective_scale) == (1200, 800, 2.0)
    assert not plan.input_downscaled
    plan = validate_image_tool_capability("self_hosted_image", "m", "upscale", width=3000, height=1000, scale=4)
    assert (plan.target_width, plan.target_height) == (4096, 1365) and plan.effective_scale == pytest.approx(1.3653)
    plan = validate_image_tool_capability("stability", "sd3", "remove_bg", width=512, height=512)
    assert (plan.target_width, plan.target_height) == (512, 512)
    # 2x 时源图长边 <4096，原生输出最多约 67MP，不受解码上限影响。
    plan = validate_image_tool_capability("self_hosted_image", "m", "upscale", width=4000, height=4000, scale=2)
    assert (plan.expected_native_width, plan.target_width) == (8000, 4096)


# ---------------------------------------------------------------- 智能选区分割（segment）


def _mask_png(width: int, height: int, *, mode: str = "L", box: tuple[int, int, int, int] = (10, 8, 40, 32)) -> bytes:
    if mode == "L":
        img = Image.new("L", (width, height), 0)
        img.paste(255, box)
    elif mode == "RGB":
        img = Image.new("RGB", (width, height), (0, 0, 0))
        img.paste((240, 240, 240), box)
    elif mode == "RGBA":
        img = Image.new("RGBA", (width, height), (255, 255, 255, 0))
        img.paste((255, 255, 255, 255), box)
    else:
        raise ValueError(mode)
    buffer = BytesIO()
    img.save(buffer, format="PNG")
    return buffer.getvalue()


def _sample_segment_options() -> SegmentOptions:
    return SegmentOptions(
        prompts=(
            SegmentPointPrompt(x=0.5, y=0.4, label=1),
            SegmentPointPrompt(x=0.1, y=0.9, label=0),
            SegmentBoxPrompt(x=0.2, y=0.2, w=0.5, h=0.6),
        )
    )


@pytest.mark.parametrize("key", ["", "none", "NONE"])
async def test_generic_segment_binary_mask_and_fields(transport, key):
    requests, routes = transport
    routes[("POST", "/v1/images/segment")] = _image_response(_mask_png(64, 48, mode="L"))
    observer = Observer()
    with observe_model_usage(observer):
        result = await _generic(key=key).segment_image(_source(64, 48), "sam2", options=_sample_segment_options())
    assert isinstance(result, ProcessedImage) and result.mime_type == "image/png"
    assert (result.width, result.height) == _size(result.data) == (64, 48)
    with Image.open(BytesIO(result.data)) as mask:
        assert mask.mode == "L"
        assert set(mask.tobytes()) == {0, 255}
        assert mask.getpixel((20, 16)) == 255 and mask.getpixel((2, 2)) == 0
    [request] = requests
    assert "authorization" not in request.headers
    fields = _fields(request)
    assert fields["output"] == "mask" and fields["model"] == "sam2"
    assert json.loads(fields["prompts"]) == [
        {"type": "point", "x": 0.5, "y": 0.4, "label": 1},
        {"type": "point", "x": 0.1, "y": 0.9, "label": 0},
        {"type": "box", "x": 0.2, "y": 0.2, "w": 0.5, "h": 0.6},
    ]
    [usage] = observer.finished
    assert usage.status == "completed" and usage.image_count == 1


@pytest.mark.parametrize("mode", ["RGB", "RGBA"])
async def test_generic_segment_normalizes_grayscale_rgb_and_white_alpha_rgba(transport, mode):
    _, routes = transport
    routes[("POST", "/v1/images/segment")] = _image_response(_mask_png(64, 48, mode=mode))
    result = await _generic().segment_image(_source(64, 48), "", options=_sample_segment_options())
    with Image.open(BytesIO(result.data)) as mask:
        assert mask.mode == "L" and mask.size == (64, 48)
        assert set(mask.tobytes()) == {0, 255}
        assert mask.getpixel((20, 16)) == 255 and mask.getpixel((2, 2)) == 0


async def test_generic_segment_b64_json_url_and_async_polling(transport):
    requests, routes = transport
    encoded = base64.b64encode(_mask_png(64, 48, mode="L")).decode()
    routes[("POST", "/v1/images/segment")] = httpx.Response(200, json={"data": [{"b64_json": encoded}]})
    result = await _generic("openai_compat", "sk-seg").segment_image(
        _source(64, 48), "sam-h", options=_sample_segment_options()
    )
    assert (result.width, result.height) == (64, 48)
    assert requests[-1].headers["authorization"] == "Bearer sk-seg"

    requests.clear()
    routes[("POST", "/v1/images/segment")] = httpx.Response(
        200, json={"data": [{"url": "https://cdn.example.test/seg/mask.png"}]},
    )
    routes[("GET", "/seg/mask.png")] = _image_response(_mask_png(64, 48, mode="L"))
    result = await _generic(key="sk-y").segment_image(_source(64, 48), "", options=_sample_segment_options())
    assert (result.width, result.height) == (64, 48)
    submit, download = requests
    assert submit.headers["authorization"] == "Bearer sk-y" and "model" not in _fields(submit)
    assert download.url.host == "cdn.example.test" and "authorization" not in download.headers

    requests.clear()
    routes[("POST", "/v1/images/segment")] = httpx.Response(202, json={"id": "seg-job-1", "status": "queued"})
    polls = iter([{"status": "running"}, {"status": "succeeded"}])
    routes[("GET", "/v1/images/tasks/seg-job-1")] = lambda _req: httpx.Response(200, json=next(polls))
    routes[("GET", "/v1/images/tasks/seg-job-1/content")] = _image_response(_mask_png(64, 48, mode="L"))
    result = await _generic(key="sk-z").segment_image(_source(64, 48), "sam2", options=_sample_segment_options())
    assert (result.width, result.height) == (64, 48)
    assert [r.url.path for r in requests] == [
        "/v1/images/segment", "/v1/images/tasks/seg-job-1", "/v1/images/tasks/seg-job-1",
        "/v1/images/tasks/seg-job-1/content",
    ]


def test_finalize_segment_mask_downscaled_input_uses_nearest_hard_edge():
    plan = ImageToolPlan(
        operation="segment",
        source_width=128, source_height=96,
        input_width=64, input_height=48,
        target_width=128, target_height=96,
        expected_native_width=64, expected_native_height=48,
        exact_output=True,
    )
    result = finalize_segment_mask(_mask_png(64, 48, mode="L", box=(16, 12, 48, 36)), plan)
    assert (result.width, result.height, result.native_width, result.native_height) == (128, 96, 64, 48)
    assert result.input_downscaled is True
    with Image.open(BytesIO(result.data)) as mask:
        assert mask.mode == "L" and mask.size == (128, 96)
        assert set(mask.tobytes()) == {0, 255}
        assert mask.getpixel((64, 48)) == 255 and mask.getpixel((4, 4)) == 0


async def test_generic_segment_rejections_and_metering(transport):
    requests, routes = transport
    opts = _sample_segment_options()

    # 彩色非灰度图：服务已返回，按一次计量并报错
    color_img = _png(64, 48, "RGB")
    routes[("POST", "/v1/images/segment")] = _image_response(color_img)
    observer = Observer()
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="未返回单通道灰度蒙版"):
        await _generic().segment_image(_source(64, 48), "sam", options=opts)
    assert observer.finished[-1].image_count == 1

    # 尺寸不符
    routes[("POST", "/v1/images/segment")] = _image_response(_mask_png(60, 48, mode="L"))
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="尺寸 60×48 与输入 64×48 不一致"):
        await _generic().segment_image(_source(64, 48), "sam", options=opts)
    assert observer.finished[-1].image_count == 1

    # 全黑空蒙版
    empty = BytesIO()
    Image.new("L", (64, 48), 0).save(empty, format="PNG")
    routes[("POST", "/v1/images/segment")] = _image_response(empty.getvalue())
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="未识别到有效选区"):
        await _generic().segment_image(_source(64, 48), "sam", options=opts)
    assert observer.finished[-1].image_count == 1

    # 404/405/501/422/302 状态码：0 次计量
    for status, expected in (
        (404, "未实现智能选区分割接口"),
        (405, "未实现智能选区分割接口"),
        (501, "未实现智能选区分割接口"),
        (422, "拒绝了分割提示参数"),
        (302, "重定向"),
    ):
        routes[("POST", "/v1/images/segment")] = httpx.Response(
            status, headers={"location": "https://other.example.test/"} if status == 302 else {},
        )
        with observe_model_usage(observer), pytest.raises(AIProviderError, match=expected):
            await _generic().segment_image(_source(64, 48), "sam", options=opts)
        assert observer.finished[-1].image_count == 0

    # 异步 unsupported 错误映射
    routes[("POST", "/v1/images/segment")] = httpx.Response(202, json={"id": "seg-unsup"})
    routes[("GET", "/v1/images/tasks/seg-unsup")] = httpx.Response(
        200, json={"status": "failed", "error": {"code": "unsupported_box"}},
    )
    with pytest.raises(AIProviderError, match="不支持当前智能选区提示方式"):
        await _generic().segment_image(_source(64, 48), "sam", options=opts)

    # SSRF：私网地址出站前拦截（0 次请求）；结果下载指向元数据拦截（1 次计量）
    requests.clear()
    with pytest.raises(AIProviderError, match="禁止访问本地或内网地址"):
        await _generic(base="https://internal.example.test").segment_image(_source(64, 48), "sam", options=opts)
    assert requests == []
    routes[("POST", "/v1/images/segment")] = httpx.Response(
        200, json={"data": [{"url": "https://metadata.example.test/mask.png"}]},
    )
    with observe_model_usage(observer), pytest.raises(AIProviderError, match="禁止访问本地或内网地址"):
        await _generic().segment_image(_source(64, 48), "sam", options=opts)
    assert observer.finished[-1].image_count == 1
    assert not any(r.url.host == "metadata.example.test" for r in requests)


@pytest.mark.parametrize(("declared", "expected"), [
    (None, SegmentDeclaredCapability(available=False, prompts=())),
    ({}, SegmentDeclaredCapability(available=False, prompts=())),
    ({"segment": False}, SegmentDeclaredCapability(available=False, prompts=())),
    ({"segment": None}, SegmentDeclaredCapability(available=False, prompts=())),
    ({"segment": []}, SegmentDeclaredCapability(available=False, prompts=())),
    ({"segment": {"prompts": []}}, SegmentDeclaredCapability(available=False, prompts=())),
    ({"segment": {"prompts": ["lasso"]}}, SegmentDeclaredCapability(available=False, prompts=())),
    ({"segment": True}, SegmentDeclaredCapability(available=True, prompts=("point", "box"))),
    ({"segment": {}}, SegmentDeclaredCapability(available=True, prompts=("point", "box"))),
    ({"segment": {"prompts": ["point"]}}, SegmentDeclaredCapability(available=True, prompts=("point",))),
    (
        {"segment": {"prompts": ["box", "point", "box", "lasso"]}},
        SegmentDeclaredCapability(available=True, prompts=("box", "point")),
    ),
])
def test_parse_segment_capability_matrix(declared, expected):
    assert parse_segment_capability(declared) == expected


async def test_stability_and_invalid_segment_options_rejected(transport):
    requests, _ = transport
    with pytest.raises(AIProviderError, match="不支持智能选区分割"):
        await _stability().segment_image(_source(64, 48), "fast", options=_sample_segment_options())
    assert requests == []

    with pytest.raises(BadRequestError, match="不支持智能选区分割") as caught:
        validate_image_tool_capability("stability", "fast", "segment", width=512, height=512)
    assert caught.value.extra == {"code": "image_tool_capability"}

    with pytest.raises(ImageCapabilityError, match="1 至 32 条"):
        SegmentOptions(prompts=())
    with pytest.raises(ImageCapabilityError, match="1 至 32 条"):
        SegmentOptions(prompts=tuple(SegmentPointPrompt(x=0.5, y=0.5, label=1) for _ in range(33)))
    with pytest.raises(ImageCapabilityError, match="点击坐标或正负标记无效"):
        SegmentPointPrompt(x=0.5, y=0.5, label=2)  # type: ignore[arg-type]
    with pytest.raises(ImageCapabilityError, match="框选区域无效"):
        SegmentBoxPrompt(x=0.8, y=0.2, w=0.3, h=0.3)
    with pytest.raises(ImageCapabilityError, match="点击坐标或正负标记无效"):
        SegmentPointPrompt(x=1.2, y=0.5, label=1)

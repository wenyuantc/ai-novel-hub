"""通用图像后处理协议 v1（openai_compat 网关与 self_hosted_image 共用）。

- ``POST {base}/v1/images/remove-background``：image、model?、output_format=png、output=rgba；
- ``POST {base}/v1/images/upscale``：image、model?、scale(2|4)、fidelity?(0–1)、prompt?、
  output_format?（源图无透明通道请求 webp，有透明通道请求 png；服务可忽略）；
- ``POST {base}/v1/images/segment``：image、prompts（归一化 [0,1] 点/框 JSON 数组）、output=mask、model?；
- 响应：图片二进制 / JSON ``data[].b64_json`` / JSON ``data[].url``；可选异步 ``202 {id,status}``，
  轮询 ``GET {base}/v1/images/tasks/{id}``（或 ``status_url``），成功但无内联结果时读 ``…/{id}/content``。
"""

from __future__ import annotations

import asyncio
import json
from contextlib import AsyncExitStack

import httpx

from app.ai.providers.base import (
    AIProviderError,
    ImageCapabilityError,
    ImageInput,
    ProcessedImage,
    RemoveBgOptions,
    SegmentBoxPrompt,
    SegmentOptions,
    SegmentPointPrompt,
    SegmentPrompt,
    UpscaleOptions,
)
from app.ai.providers.image_tool.base import (
    ImageToolHttp,
    ImageToolPlan,
    auth_headers,
    decode_base64_image,
    finalize_remove_bg,
    finalize_segment_mask,
    finalize_upscale,
    image_size,
    prepare_input,
    retry_after_seconds,
    source_has_alpha,
)
from app.ai.providers.image_tool.capabilities import image_tool_plan
from app.ai.providers.private_http import (
    FAILURE_STATES,
    RUNNING_STATES,
    SUCCESS_STATES,
    private_http_logging,
    same_origin,
    versioned_base_url,
)
from app.ai.providers.usage import ModelAttempt, model_attempt
from app.ai.providers.video.base import http_url, task_id

_ACCEPT = "image/png, image/webp, image/jpeg, application/json"
_EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
_PROBE_BYTES = 256 * 1024
_INLINE_KEYS = ("b64_json", "image_base64", "image")
_URL_KEYS = ("url", "image_url")


def _format_number(value: float) -> str:
    return f"{value:.4f}".rstrip("0").rstrip(".") or "0"


def serialize_segment_prompts(prompts: tuple[SegmentPrompt, ...]) -> str:
    """把归一化 [0, 1] 点/框提示编码为通用协议 v1 的紧凑 JSON 字符串。"""
    items: list[dict[str, object]] = []
    for item in prompts:
        if isinstance(item, SegmentPointPrompt):
            items.append({
                "type": "point",
                "x": round(float(item.x), 6),
                "y": round(float(item.y), 6),
                "label": int(item.label),
            })
        elif isinstance(item, SegmentBoxPrompt):
            x = round(float(item.x), 6)
            y = round(float(item.y), 6)
            w = min(round(float(item.w), 6), round(max(0.0, 1.0 - x), 6))
            h = min(round(float(item.h), 6), round(max(0.0, 1.0 - y), 6))
            items.append({"type": "box", "x": x, "y": y, "w": w, "h": h})
        else:
            raise ImageCapabilityError("智能选区提示格式无效")
    return json.dumps(items, separators=(",", ":"))


def _result_payload(payload: dict) -> dict:
    for key in ("result", "output"):
        nested = payload.get(key)
        if isinstance(nested, dict):
            return payload | nested
    data = payload.get("data")
    if isinstance(data, list) and data and isinstance(data[0], dict):
        return payload | data[0]
    if isinstance(data, dict):
        return payload | data
    return payload


def _has_result(payload: dict) -> bool:
    return any(isinstance(payload.get(key), str) and payload.get(key) for key in (*_INLINE_KEYS, *_URL_KEYS))


def _failure_code(payload: dict) -> str:
    error = payload.get("error")
    if isinstance(error, dict):
        return " ".join(str(error.get(key) or "") for key in ("code", "type")).lower()
    return str(error or "").lower()


class GenericImageToolClient(ImageToolHttp):
    """单次调用的协议客户端；凭据只来自已绑定配置，绝不接受调用方传入的端点。"""

    poll_interval_seconds = 1.0

    def __init__(
        self, api_key: str, base_url: str | None, timeout: float, *, allow_private: bool,
        provider: str = "openai_compat",
    ) -> None:
        if not (base_url or "").strip():
            if provider == "self_hosted_image":
                raise AIProviderError("请填写自托管图像后处理服务的 Base URL")
            raise AIProviderError("请填写兼容图像后处理接口的 Base URL")
        super().__init__(
            api_key, versioned_base_url(base_url, label=self.label), timeout, allow_private=allow_private,
        )
        self.provider = provider

    def _plan(self, operation: str, image: ImageInput, model: str, *, scale=None, fidelity=None) -> ImageToolPlan:
        width, height = image_size(image.data)
        return image_tool_plan(
            self.provider, model, operation, width=width, height=height, scale=scale, fidelity=fidelity,
        )

    async def remove_background(
        self, image: ImageInput, model: str, *, options: RemoveBgOptions | None = None,
    ) -> ProcessedImage:
        options = options or RemoveBgOptions()
        if options.output_format != "png":
            raise ImageCapabilityError("抠图结果仅支持 PNG 输出")
        plan = await asyncio.to_thread(self._plan, "remove_bg", image, model)
        fields = {"output_format": "png", "output": "rgba"}
        if model.strip():
            fields["model"] = model.strip()
        return await self._process("remove_bg", "remove-background", image, fields, plan)

    async def upscale_image(self, image: ImageInput, model: str, *, options: UpscaleOptions) -> ProcessedImage:
        plan = await asyncio.to_thread(
            self._plan, "upscale", image, model, scale=options.scale, fidelity=options.fidelity,
        )
        # 1080p 的 4x 原生 PNG 可能超过下载上限：无透明通道时请求 WebP，有透明通道时保留 PNG。
        # 协议 v1 中 output_format 为可选字段，服务可忽略；平台照常嗅探真实格式并由 encode_output_image 规整。
        alpha = await asyncio.to_thread(source_has_alpha, image.data)
        fields = {"scale": str(plan.scale), "output_format": "png" if alpha else "webp"}
        if model.strip():
            fields["model"] = model.strip()
        if plan.fidelity is not None:
            fields["fidelity"] = _format_number(plan.fidelity)
        if options.prompt.strip():
            fields["prompt"] = options.prompt.strip()
        return await self._process("upscale", "upscale", image, fields, plan)

    async def segment_image(
        self, image: ImageInput, model: str, *, options: SegmentOptions,
    ) -> ProcessedImage:
        if options.output != "mask":
            raise ImageCapabilityError("智能选区仅支持单通道 mask 输出")
        plan = await asyncio.to_thread(self._plan, "segment", image, model)
        fields = {"prompts": serialize_segment_prompts(options.prompts), "output": "mask"}
        if model.strip():
            fields["model"] = model.strip()
        return await self._process("segment", "segment", image, fields, plan)

    async def _process(
        self, operation: str, endpoint: str, image: ImageInput, fields: dict[str, str], plan: ImageToolPlan,
    ) -> ProcessedImage:
        url = f"{self.base_url}/images/{endpoint}"
        data, mime = await asyncio.to_thread(prepare_input, image, plan)
        finalize = {
            "remove_bg": finalize_remove_bg,
            "upscale": finalize_upscale,
            "segment": finalize_segment_mask,
        }[operation]
        with private_http_logging():
            try:
                async with asyncio.timeout(self.timeout), self.client() as client:
                    # 端点校验在建立计量尝试之前：被拒绝的地址不留下发送记录。
                    await self.guard(url)
                    async with model_attempt() as attempt:
                        raw = await self._submit(client, attempt, operation, url, data, mime, fields)
                        # 服务已返回结果即视为一次计费处理；结果不合格仍如实记为失败的已计价调用。
                        attempt.set_usage(image_count=1)
                        return await asyncio.to_thread(finalize, raw, plan)
            except TimeoutError:
                raise AIProviderError(f"{self.label}等待超时，请稍后重试") from None
            except httpx.RequestError:
                # 不透传 RequestError：其中可能包含签名 URL 或密钥。
                raise AIProviderError(f"{self.label}网络连接失败") from None

    async def _submit(
        self, client: httpx.AsyncClient, attempt: ModelAttempt, operation: str, url: str, data: bytes, mime: str,
        fields: dict[str, str],
    ) -> bytes:
        headers = {**auth_headers(self.api_key), "Accept": _ACCEPT}
        files = {"image": (f"source.{_EXTENSIONS.get(mime, 'png')}", data, mime)}
        async with AsyncExitStack() as stack:
            response = await attempt.invoke(stack.enter_async_context(
                client.stream("POST", url, data=fields, files=files, headers=headers)
            ))
            attempt.mark_response()
            if not response.is_success:
                code = await self.error_code(response)
                # 服务明确拒绝（非 2xx）未产生处理结果，按 0 次计量。
                attempt.set_usage(image_count=0)
                raise self.status_error(operation, response.status_code, code)
            raw, payload = await self.read_image_or_json(response)
            accepted = response.status_code == 202
            last = response
        if raw is not None:
            return raw
        assert payload is not None
        return await self._resolve(client, attempt, operation, payload, last, accepted=accepted)

    async def _resolve(
        self, client: httpx.AsyncClient, attempt: ModelAttempt, operation: str, payload: dict,
        response: httpx.Response, *, accepted: bool,
    ) -> bytes:
        poll_url: str | None = None
        while True:
            payload = _result_payload(payload)
            state = str(payload.get("status") or payload.get("state") or "").lower()
            if not state and accepted:
                state = "queued"
            if state in FAILURE_STATES:
                if operation == "upscale" and "unsupported" in _failure_code(payload):
                    raise AIProviderError("该服务不支持所选超分选项，请调整倍率或保真度后重试")
                if operation == "segment" and "unsupported" in _failure_code(payload):
                    raise AIProviderError("该服务不支持当前智能选区提示方式，请检查服务能力声明")
                raise AIProviderError(f"{self.label}任务失败，请检查服务日志")
            if state not in RUNNING_STATES:
                if state and state not in SUCCESS_STATES:
                    raise AIProviderError(f"{self.label}返回了无法识别的任务状态")
                if state or _has_result(payload):
                    # 服务已报告成功或给出结果：之后的下载、解码或校验失败仍如实按一次计量。
                    attempt.set_usage(image_count=1)
                return await self._materialize(client, payload, poll_url)
            # 第一份收据定义轮询地址，后续响应无需重复返回任务号。
            if poll_url is None:
                poll_url = self._poll_url(payload)
            await asyncio.sleep(retry_after_seconds(response, payload, minimum=self.poll_interval_seconds))
            await self.guard(poll_url)
            headers = {**auth_headers(self.api_key), "Accept": _ACCEPT} if same_origin(self.base_url, poll_url) else {}
            async with client.stream("GET", poll_url, headers=headers) as polled:
                if not polled.is_success:
                    raise self.status_error(operation, polled.status_code, await self.error_code(polled))
                raw, body = await self.read_image_or_json(polled)
                response = polled
            if raw is not None:
                return raw
            assert body is not None
            payload, accepted = body, False

    def _poll_url(self, payload: dict) -> str:
        try:
            if isinstance(payload.get("status_url"), str):
                return http_url(payload["status_url"])
            identifier = task_id(payload.get("task_id") or payload.get("id"))
        except AIProviderError:
            raise AIProviderError(f"{self.label}返回了无效的任务编号或轮询地址") from None
        return f"{self.base_url}/images/tasks/{identifier}"

    async def _materialize(self, client: httpx.AsyncClient, payload: dict, poll_url: str | None) -> bytes:
        for key in _INLINE_KEYS:
            value = payload.get(key)
            if isinstance(value, str) and value:
                if key == "image" and value.startswith(("http://", "https://")):
                    return await self.download(client, value)
                return decode_base64_image(value, max_bytes=self.max_download_bytes)
        url = next((value for key in _URL_KEYS if isinstance(value := payload.get(key), str) and value), None)
        if isinstance(url, str) and url:
            return await self.download(client, url)
        if poll_url is not None:
            content_url = f"{poll_url.rstrip('/')}/content"
            await self.guard(content_url)
            headers = auth_headers(self.api_key) if same_origin(self.base_url, content_url) else {}
            async with client.stream("GET", content_url, headers=headers) as response:
                if not response.is_success:
                    raise AIProviderError(f"{self.label}的结果下载失败（HTTP {response.status_code}）")
                raw, _ = await self.read_image_or_json(response)
            if raw is not None:
                return raw
        raise AIProviderError(f"{self.label}未返回结果图片")

    async def probe_capabilities(self) -> dict | None:
        """零成本连通测试：读取可选 ``GET {base}/v1/images/capabilities``；未实现（404/405/501）时返回 None。"""
        url = f"{self.base_url}/images/capabilities"
        with private_http_logging():
            try:
                async with asyncio.timeout(self.timeout), self.client() as client:
                    await self.guard(url)
                    headers = {**auth_headers(self.api_key), "Accept": "application/json"}
                    async with client.stream("GET", url, headers=headers) as response:
                        if response.status_code in (404, 405, 501):
                            return None
                        if not response.is_success:
                            raise self.status_error("probe", response.status_code)
                        raw = await self.read_limited(response, _PROBE_BYTES)
            except TimeoutError:
                raise AIProviderError(f"{self.label}连接超时") from None
            except httpx.RequestError:
                raise AIProviderError(f"{self.label}网络连接失败") from None
        try:
            parsed = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            return None
        return parsed if isinstance(parsed, dict) else None

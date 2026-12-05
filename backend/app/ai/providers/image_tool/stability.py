"""Stability AI v2beta 图像后处理适配器：抠图 + fast / conservative / creative 超分（同一配置）。

- Bearer 鉴权、multipart、请求体 ≤10MiB；``Accept: image/*`` 时结果为二进制，``finish-reason`` 在响应头；
- fast 固定 4 倍、无强度旋钮；conservative / creative 约 4MP 输出，``creativity`` 由保真度线性映射；
- 平台 2x 由原生输出 Lanczos 下采样得到（K2），仍按一次计费；原生输出不足目标即受理拒收或运行失败；
- creative 为异步任务，轮询 ``GET /v2beta/results/{id}``（间隔不少于 10 秒）；
- ``200`` 但 ``finish_reason=CONTENT_FILTERED`` 判失败；``422 public_figure`` 映射为可读原因。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack

import httpx

from app.ai.providers.base import (
    AIProviderError,
    ChatMessage,
    ImageCapabilityError,
    ImageInput,
    LLMProvider,
    ProcessedImage,
    RemoveBgOptions,
    ThinkingLevel,
    UpscaleOptions,
)
from app.ai.providers.image_tool.base import (
    ImageToolHttp,
    ImageToolPlan,
    auth_headers,
    decode_base64_image,
    finalize_remove_bg,
    finalize_upscale,
    image_size,
    prepare_input,
)
from app.ai.providers.image_tool.capabilities import image_tool_plan, stability_model
from app.ai.providers.private_http import private_http_logging, versioned_base_url
from app.ai.providers.usage import ModelAttempt, model_attempt
from app.ai.providers.video.base import task_id

DEFAULT_BASE_URL = "https://api.stability.ai"
STABILITY_PROMPT = "high quality, detailed, faithful to the original"
_MAX_PROMPT_CHARS = 10_000
_EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
_UPSCALE_PATHS = {
    "fast": "stable-image/upscale/fast",
    "conservative": "stable-image/upscale/conservative",
    "creative": "stable-image/upscale/creative",
}
# creativity = 0.5 − k × fidelity（fidelity 为空按协议默认 1.0 最保真）。
_CREATIVITY_SLOPE = {"conservative": 0.3, "creative": 0.4}


def creativity_for(model: str, fidelity: float | None) -> float | None:
    slope = _CREATIVITY_SLOPE.get(model)
    if slope is None:
        return None
    value = 1.0 if fidelity is None else float(fidelity)
    return round(0.5 - slope * value, 4)


class _StabilityHttp(ImageToolHttp):
    label = "Stability AI"

    def status_error(self, operation: str, status: int, code: str = "") -> AIProviderError:
        if status == 401:
            return AIProviderError("Stability AI 认证失败，请检查 API Key")
        if status == 402:
            return AIProviderError("Stability AI 账户余额不足")
        if status == 403:
            return AIProviderError("Stability AI 内容审核拒绝了该图片")
        if status == 413:
            return AIProviderError("源图超过 Stability AI 10MiB 请求体上限")
        if status == 422 and "public_figure" in code:
            return AIProviderError("服务拒绝处理疑似公众人物图片")
        if status in (400, 422):
            return AIProviderError("Stability AI 拒绝了请求参数，请检查图片尺寸与所选模型")
        if status == 404:
            return AIProviderError("Stability AI 接口或任务不存在，请检查 Base URL 与模型名")
        return super().status_error(operation, status, code)


def _json_image(payload: dict | None) -> tuple[bytes, str]:
    if not isinstance(payload, dict):
        raise AIProviderError("Stability AI 未返回结果图片")
    encoded = payload.get("image")
    if not isinstance(encoded, str) or not encoded:
        raise AIProviderError("Stability AI 未返回结果图片")
    finish = payload.get("finish_reason")
    return decode_base64_image(encoded), finish if isinstance(finish, str) else ""


class StabilityImageToolProvider(LLMProvider):
    """仅支持图像后处理；文本、图片生成等方法沿用基类的不支持错误。"""

    uses_dispatch_hooks = True
    reports_model_usage = True
    # 由 build_provider 按部署的私网开关覆盖；请求本身永不跟随重定向。
    follow_redirects = False
    poll_interval_seconds = 10.0
    # 10MiB 请求体上限，预留 multipart 字段与边界开销。
    max_upload_bytes = 10 * 1024 * 1024 - 256 * 1024

    def generate_stream(
        self, messages: list[ChatMessage], model: str, *, temperature: float | None = None,
        max_tokens: int | None = None, thinking: ThinkingLevel = "off",
    ) -> AsyncIterator[str]:
        async def _unsupported() -> AsyncIterator[str]:
            raise AIProviderError("Stability AI 配置仅支持图像后处理（抠图 / 超分），不支持文本生成")
            yield  # pragma: no cover

        return _unsupported()

    def _root(self) -> str:
        base = (self.base_url or DEFAULT_BASE_URL).strip()
        return versioned_base_url(base, version="/v2beta", label="Stability AI")

    def _http(self) -> _StabilityHttp:
        if not (self.api_key or "").strip():
            raise AIProviderError("Stability AI 需要 API Key")
        return _StabilityHttp(self.api_key, self._root(), self.timeout, allow_private=self.follow_redirects)

    def ensure_configured(self) -> None:
        """零成本校验：密钥非空、接口地址合法；不发任何请求。"""
        self._http()

    @staticmethod
    def _plan(operation: str, image: ImageInput, model: str, *, scale=None, fidelity=None) -> ImageToolPlan:
        width, height = image_size(image.data)
        return image_tool_plan(
            "stability", model, operation, width=width, height=height, scale=scale, fidelity=fidelity,
        )

    async def remove_background(
        self, image: ImageInput, model: str, *, options: RemoveBgOptions | None = None,
    ) -> ProcessedImage:
        options = options or RemoveBgOptions()
        if options.output_format != "png":
            raise ImageCapabilityError("抠图结果仅支持 PNG 输出")
        plan = await asyncio.to_thread(self._plan, "remove_bg", image, model)
        return await self._run(
            "remove_bg", "stable-image/edit/remove-background", image, {"output_format": "png"}, plan,
        )

    async def upscale_image(self, image: ImageInput, model: str, *, options: UpscaleOptions) -> ProcessedImage:
        plan = await asyncio.to_thread(
            self._plan, "upscale", image, model, scale=options.scale, fidelity=options.fidelity,
        )
        name = stability_model(model)
        assert name is not None  # 规划已拒绝未知模型名
        fields = {"output_format": "png"}
        if name in _CREATIVITY_SLOPE:
            extra = (options.prompt or "").strip()
            prompt = f"{STABILITY_PROMPT}, {extra}" if extra else STABILITY_PROMPT
            if len(prompt) > _MAX_PROMPT_CHARS:
                raise ImageCapabilityError("超分补充描述过长，请精简后重试")
            fields["prompt"] = prompt
            fields["creativity"] = f"{creativity_for(name, plan.fidelity):.4f}".rstrip("0").rstrip(".")
        return await self._run("upscale", _UPSCALE_PATHS[name], image, fields, plan, async_job=name == "creative")

    async def _run(
        self, operation: str, path: str, image: ImageInput, fields: dict[str, str], plan: ImageToolPlan, *,
        async_job: bool = False,
    ) -> ProcessedImage:
        http = self._http()
        url = f"{http.base_url}/{path}"
        data, mime = await asyncio.to_thread(prepare_input, image, plan, max_upload_bytes=self.max_upload_bytes)
        finalize = finalize_remove_bg if operation == "remove_bg" else finalize_upscale
        with private_http_logging():
            try:
                async with asyncio.timeout(self.timeout), http.client() as client:
                    await http.guard(url)
                    async with model_attempt() as attempt:
                        raw, finish = await self._submit(
                            http, client, attempt, operation, url, data, mime, fields, async_job=async_job,
                        )
                        attempt.set_usage(image_count=1)
                        if finish.strip().upper() == "CONTENT_FILTERED":
                            raise AIProviderError("结果被服务内容过滤，请调整图片后重试")
                        return await asyncio.to_thread(finalize, raw, plan)
            except TimeoutError:
                raise AIProviderError("Stability AI 等待超时，请稍后重试") from None
            except httpx.RequestError:
                raise AIProviderError("Stability AI 网络连接失败") from None

    async def _submit(
        self, http: _StabilityHttp, client: httpx.AsyncClient, attempt: ModelAttempt, operation: str, url: str,
        data: bytes, mime: str, fields: dict[str, str], *, async_job: bool,
    ) -> tuple[bytes, str]:
        headers = {**auth_headers(self.api_key), "Accept": "application/json" if async_job else "image/*"}
        files = {"image": (f"source.{_EXTENSIONS.get(mime, 'png')}", data, mime)}
        async with AsyncExitStack() as stack:
            response = await attempt.invoke(stack.enter_async_context(
                client.stream("POST", url, data=fields, files=files, headers=headers)
            ))
            attempt.mark_response()
            if not response.is_success:
                code = await http.error_code(response)
                # Stability 失败不扣费：明确的错误响应按 0 次计量。
                attempt.set_usage(image_count=0)
                raise http.status_error(operation, response.status_code, code)
            raw, payload = await http.read_image_or_json(response)
            finish = response.headers.get("finish-reason", "")
        if async_job:
            return await self._wait_result(http, client, payload)
        if raw is not None:
            return raw, finish
        return _json_image(payload)

    async def _wait_result(
        self, http: _StabilityHttp, client: httpx.AsyncClient, payload: dict | None,
    ) -> tuple[bytes, str]:
        try:
            identifier = task_id(payload.get("id") if isinstance(payload, dict) else None)
        except AIProviderError:
            raise AIProviderError("Stability AI 返回了无效的任务编号") from None
        poll_url = f"{http.base_url}/results/{identifier}"
        headers = {**auth_headers(self.api_key), "Accept": "image/*"}
        while True:
            # 官方要求轮询间隔不短于 10 秒，否则可能被限流。
            await asyncio.sleep(self.poll_interval_seconds)
            await http.guard(poll_url)
            async with client.stream("GET", poll_url, headers=headers) as response:
                if response.status_code == 202:
                    await http.read_limited(response, 64 * 1024)
                    continue
                if not response.is_success:
                    raise http.status_error("upscale", response.status_code, await http.error_code(response))
                raw, body = await http.read_image_or_json(response)
                finish = response.headers.get("finish-reason", "")
            if raw is not None:
                return raw, finish
            if isinstance(body, dict) and str(body.get("status") or "").lower() in ("in-progress", "in_progress"):
                continue
            return _json_image(body)

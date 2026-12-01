"""独立视频擦除协议：受限上传、蒙版、同步结果与异步轮询。"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import math
import os
from abc import ABC, abstractmethod
from collections.abc import Sequence
from contextvars import ContextVar
from io import BytesIO
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from PIL import Image, ImageDraw, UnidentifiedImageError

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.ai.providers.base import AIProviderError
from app.ai.providers.dispatch_hooks import model_client_event_hooks
from app.ai.providers.video.base import http_url, task_id
from app.media import ffmpeg
from app.media import service as media_service

_RUNNING_STATES = frozenset({"queued", "pending", "running", "in_progress", "processing"})
_SUCCESS_STATES = frozenset({"succeeded", "completed", "success", "done"})
_FAILURE_STATES = frozenset({"failed", "error", "expired", "cancelled", "canceled"})
_VIDEO_MIMES = frozenset({"video/mp4", "video/webm"})
_BLOCK_SIZE = 64 * 1024
_MAX_MASK_DATA_URL = 4_000_000
_private_http_logging: ContextVar[bool] = ContextVar("video_erase_private_http_logging", default=False)


class _PrivateHttpLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # HTTPX INFO 含完整签名 URL；httpcore DEBUG 可含鉴权头及远端响应头。
        # 仅屏蔽当前擦除操作的库日志，保留其他并行任务的 HTTP 诊断。
        return not _private_http_logging.get()


_private_http_log_filter = _PrivateHttpLogFilter()
# 父 logger 的 filter 不会作用于子 logger，逐一覆盖锁定依赖实际使用的名字。
for _logger_name in (
    "httpx", "httpcore.connection", "httpcore.http11", "httpcore.http2", "httpcore.proxy", "httpcore.socks",
):
    logging.getLogger(_logger_name).addFilter(_private_http_log_filter)


def _pixel_regions(width: int, height: int, regions: Sequence) -> list[dict[str, int]]:
    if (type(width) is not int or type(height) is not int or width < 4 or height < 4
            or width > 16384 or height > 16384 or width * height > 64 * 1024 * 1024):
        raise AIProviderError("视频擦除画面尺寸无效或过大")
    try:
        return ffmpeg.video_region_pixels(width, height, regions)
    except ffmpeg.FfmpegError:
        raise AIProviderError("视频擦除区域须为有效的归一化矩形，且数量为 1 至 8 个") from None


def build_binary_mask_png(
    width: int, height: int, regions: Sequence, mask_data_url: str | None = None,
) -> bytes:
    """白色表示擦除，黑色表示保留；按同一组像素边界生成 PNG 和区域元数据。"""
    pixels = _pixel_regions(width, height, regions)
    if mask_data_url is not None:
        if (not isinstance(mask_data_url, str) or len(mask_data_url) > _MAX_MASK_DATA_URL
                or not mask_data_url.startswith("data:image/png;base64,")):
            raise AIProviderError("擦除蒙版须为有效的 PNG 数据")
        try:
            raw = base64.b64decode(mask_data_url.split(",", 1)[1], validate=True)
            with Image.open(BytesIO(raw)) as source:
                if (source.format != "PNG" or source.width * source.height > 64 * 1024 * 1024
                        or source.width < 1 or source.height < 1):
                    raise ValueError
                rgba = source.convert("RGBA")
                background = Image.new("RGBA", rgba.size, (0, 0, 0, 255))
                background.alpha_composite(rgba)
                image = background.convert("L").resize((width, height), Image.Resampling.NEAREST)
                image = image.point(lambda value: 255 if value >= 128 else 0)
        except (binascii.Error, OSError, ValueError, UnidentifiedImageError,
                Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise AIProviderError("擦除蒙版须为有效的 PNG 数据") from None
    else:
        image = Image.new("L", (width, height), 0)
        draw = ImageDraw.Draw(image)
        for item in pixels:
            x, y, w, h = (item[key] for key in ("x", "y", "w", "h"))
            draw.rectangle((x, y, x + w - 1, y + h - 1), fill=255)
    result = BytesIO()
    image.save(result, format="PNG")
    return result.getvalue()


class VideoEraseProvider(ABC):
    @abstractmethod
    async def erase(
        self, source: Path, out: Path, regions: Sequence, *, width: int, height: int,
        mask_data_url: str | None = None, start_ms: int | None = None, end_ms: int | None = None,
        settings=None,
    ) -> int: ...


class HttpVideoEraseProvider(VideoEraseProvider):
    # 与画布视频上传上限一致，独立协议不反向依赖插件层。
    max_download_bytes = 200 * 1024 * 1024
    poll_interval_seconds = 1.0
    _transport: httpx.AsyncBaseTransport | None = None

    def __init__(
        self, api_key: str, base_url: str, model: str = "", timeout: float = 300.0, *,
        allow_private: bool = False, deployment_endpoint: bool = False,
    ):
        if not math.isfinite(timeout) or not 0 < timeout <= 3600:
            raise AIProviderError("视频擦除等待时间须在 0 至 3600 秒之间")
        endpoint = http_url(base_url)
        parsed = urlsplit(endpoint)
        if not deployment_endpoint:
            if parsed.query:
                raise AIProviderError("视频擦除模型接口地址不能包含查询参数")
            endpoint = endpoint.rstrip("/")
            path = parsed.path.rstrip("/")
            if not path:
                endpoint += "/v1/videos/erase"
            elif path.endswith("/v1"):
                endpoint += "/videos/erase"
        self.base_url = endpoint
        self.api_key = api_key
        self.model = model
        self.timeout = timeout
        self.allow_private = allow_private

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=self.timeout, follow_redirects=False, trust_env=False,
            event_hooks=model_client_event_hooks(), transport=self._transport,
        )

    def _same_origin(self, url: str) -> bool:
        original, target = httpx.URL(self.base_url), httpx.URL(url)
        return (original.scheme, original.host, original.port) == (target.scheme, target.host, target.port)

    async def _guard(self, url: str, *, api_request: bool) -> None:
        # 外部下载地址始终校验；私网开关只放行已配置服务与其同源轮询。
        if not (api_request and self._same_origin(url) and self.allow_private):
            try:
                await ensure_endpoint_allowed(url)
            except AIProviderError:
                raise AIProviderError("视频擦除服务地址未通过安全校验，禁止访问本地或内网地址") from None

    @staticmethod
    def _check_status(response: httpx.Response) -> None:
        if response.is_success:
            return
        if response.is_redirect:
            raise AIProviderError("视频擦除服务重定向已拒绝，请检查接口地址")
        if response.status_code in (401, 403):
            raise AIProviderError("视频擦除服务认证失败，请检查密钥与模型权限")
        if response.status_code == 402:
            raise AIProviderError("视频擦除服务额度不足")
        if response.status_code == 429 or response.status_code >= 500:
            raise AIProviderError("视频擦除服务暂时不可用或受到限流")
        raise AIProviderError("视频擦除服务拒绝了请求，请检查接口与参数")

    async def _write_video_response(self, response: httpx.Response, out: Path) -> None:
        length = response.headers.get("content-length", "")
        if length.isdigit() and int(length) > self.max_download_bytes:
            raise AIProviderError("擦除结果视频超过大小限制")
        total = 0
        with await asyncio.to_thread(out.open, "wb") as target:
            async for chunk in response.aiter_bytes(chunk_size=_BLOCK_SIZE):
                total += len(chunk)
                if total > self.max_download_bytes:
                    raise AIProviderError("擦除结果视频超过大小限制")
                await asyncio.to_thread(target.write, chunk)
        if total == 0:
            raise AIProviderError("视频擦除服务返回了空视频")

    async def _read_response(self, response: httpx.Response, out: Path) -> dict | None:
        self._check_status(response)
        mime = response.headers.get("content-type", "").partition(";")[0].strip().lower()
        if mime in _VIDEO_MIMES or mime == "application/octet-stream":
            await self._write_video_response(response, out)
            return None
        # JSON 中可能携带 Base64 视频，但同样有严格总量上限。
        limit = self.max_download_bytes * 4 // 3 + 1024 * 1024
        raw = bytearray()
        async for chunk in response.aiter_bytes(chunk_size=_BLOCK_SIZE):
            raw.extend(chunk)
            if len(raw) > limit:
                raise AIProviderError("视频擦除响应超过大小限制")
        try:
            payload = json.loads(raw)
        except (ValueError, UnicodeError):
            raise AIProviderError("视频擦除服务返回了无法读取的响应") from None
        if not isinstance(payload, dict):
            raise AIProviderError("视频擦除服务返回了无法读取的响应")
        return payload

    @staticmethod
    def _result_payload(payload: dict) -> dict:
        for key in ("result", "data", "output"):
            nested = payload.get(key)
            if isinstance(nested, dict):
                return payload | nested
        return payload

    def _poll_url(self, payload: dict) -> str:
        identifier = task_id(payload.get("task_id") or payload.get("id"))
        if isinstance(payload.get("status_url"), str):
            return http_url(payload["status_url"])
        prefix = payload.get("poll_url") or self.base_url
        url = httpx.URL(http_url(prefix))
        if url.path.rstrip("/").split("/")[-1] != identifier:
            url = url.copy_with(path=f"{url.path.rstrip('/')}/{identifier}")
        return str(url)

    async def _download(self, client: httpx.AsyncClient, url: str, out: Path) -> None:
        target = http_url(url)
        await self._guard(target, api_request=False)
        # 下载地址可能属于 CDN；绝不复制服务端认证头。
        async with client.stream("GET", target, headers={}) as response:
            self._check_status(response)
            await self._write_video_response(response, out)

    async def _materialize(self, client: httpx.AsyncClient, payload: dict, out: Path) -> None:
        value = payload.get("video_url") or payload.get("url")
        if isinstance(value, str) and value:
            await self._download(client, value, out)
            return
        encoded = payload.get("video_base64")
        if not isinstance(encoded, str) or not encoded:
            raise AIProviderError("视频擦除服务未返回结果视频")
        if encoded.startswith("data:"):
            header, separator, encoded = encoded.partition(",")
            if not separator or header not in ("data:video/mp4;base64", "data:video/webm;base64"):
                raise AIProviderError("视频擦除服务返回了无效的 Base64 视频")
        if len(encoded) > ((self.max_download_bytes + 2) // 3) * 4:
            raise AIProviderError("擦除结果视频超过大小限制")
        try:
            raw = await asyncio.to_thread(base64.b64decode, encoded, validate=True)
        except (binascii.Error, ValueError):
            raise AIProviderError("视频擦除服务返回了无效的 Base64 视频") from None
        if not raw or len(raw) > self.max_download_bytes:
            raise AIProviderError("擦除结果视频为空或超过大小限制")
        await asyncio.to_thread(out.write_bytes, raw)

    async def _perform(
        self, client: httpx.AsyncClient, source: Path, out: Path, regions: Sequence, *,
        width: int, height: int, mask_data_url: str | None, start_ms: int | None, end_ms: int | None,
    ) -> None:
        size = (await asyncio.to_thread(source.stat)).st_size
        if not 0 < size <= self.max_download_bytes:
            raise AIProviderError("源视频为空或超过视频擦除大小限制")
        mask = await asyncio.to_thread(build_binary_mask_png, width, height, regions, mask_data_url)
        data = {"model": self.model, "regions": json.dumps(_pixel_regions(width, height, regions))}
        for key, value in (("start_ms", start_ms), ("end_ms", end_ms)):
            if value is not None:
                data[key] = str(value)
        await self._guard(self.base_url, api_request=True)
        with await asyncio.to_thread(source.open, "rb") as video:
            head = await asyncio.to_thread(video.read, 512)
            mime = media_service._sniff(head)
            if mime not in _VIDEO_MIMES:
                raise AIProviderError("源视频格式无效，须为 MP4 或 WebM")
            await asyncio.to_thread(video.seek, 0)
            extension = "mp4" if mime == "video/mp4" else "webm"
            files = {"video": (f"source.{extension}", video, mime), "mask": ("mask.png", mask, "image/png")}
            headers = {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}
            async with client.stream("POST", self.base_url, data=data, files=files, headers=headers) as response:
                payload = await self._read_response(response, out)
        poll_url = None
        while payload is not None:
            payload = self._result_payload(payload)
            state = str(payload.get("status") or payload.get("state") or "").lower()
            if state in _FAILURE_STATES:
                raise AIProviderError("视频擦除任务失败，请检查厂商控制台")
            if state not in _RUNNING_STATES:
                if state and state not in _SUCCESS_STATES:
                    raise AIProviderError("视频擦除服务返回了无法识别的任务状态")
                await self._materialize(client, payload, out)
                break
            # 第一份收据定义轮询地址，后续响应无需重复返回任务号。
            if poll_url is None:
                poll_url = self._poll_url(payload)
            await asyncio.sleep(self.poll_interval_seconds)
            await self._guard(poll_url, api_request=True)
            headers = (
                {"Authorization": f"Bearer {self.api_key}"} if self.api_key and self._same_origin(poll_url) else {}
            )
            async with client.stream("GET", poll_url, headers=headers) as response:
                payload = await self._read_response(response, out)

    async def erase(
        self, source: Path, out: Path, regions: Sequence, *, width: int, height: int,
        mask_data_url: str | None = None, start_ms: int | None = None, end_ms: int | None = None,
        settings=None,
    ) -> int:
        source, out = Path(source), Path(out)
        partial = out.with_name(f".{out.name}.{uuid4().hex}.part")
        log_token = _private_http_logging.set(True)
        try:
            async with asyncio.timeout(self.timeout), self._client() as client:
                await self._perform(
                    client, source, partial, regions, width=width, height=height,
                    mask_data_url=mask_data_url, start_ms=start_ms, end_ms=end_ms,
                )
                with await asyncio.to_thread(partial.open, "rb") as result:
                    head = await asyncio.to_thread(result.read, 512)
                if media_service._sniff(head) not in _VIDEO_MIMES:
                    raise AIProviderError("视频擦除服务返回的文件不是有效的 MP4 或 WebM 视频")
                duration_ms = await ffmpeg.probe_duration(partial, settings=settings)
                await asyncio.to_thread(os.replace, partial, out)
                return duration_ms
        except TimeoutError:
            raise AIProviderError("视频擦除任务等待超时，请检查厂商任务状态后重试") from None
        except httpx.RequestError:
            # 不透传 RequestError，里面可能包含签名 URL 或供应商密钥。
            raise AIProviderError("视频擦除服务网络连接失败") from None
        finally:
            try:
                await asyncio.shield(asyncio.to_thread(partial.unlink, missing_ok=True))
            finally:
                _private_http_logging.reset(log_token)

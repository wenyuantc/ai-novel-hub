"""通用视频后处理协议 v1 基类：能力校验、外链/流式上传、轮询、安全下载与零成本探活。"""

from __future__ import annotations

import json
import math
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.ai.providers.base import AIProviderError
from app.ai.providers.dispatch_hooks import model_client_event_hooks
from app.ai.providers.lip_sync.base import mime_extension
from app.ai.providers.private_http import (
    FAILURE_STATES,
    RUNNING_STATES,
    SUCCESS_STATES,
    private_http_logging,
    same_origin,
    versioned_base_url,
)
from app.ai.providers.video.base import VideoTransientError, http_url, task_id
from app.ai.providers.video_tool.capabilities import (
    MAX_VIDEO_TOOL_DOWNLOAD_BYTES,
    VIDEO_TOOL_INTERPOLATE_FPS,
    VIDEO_TOOL_OPERATIONS,
    VIDEO_TOOL_RESOLUTIONS,
    VideoToolCapabilities,
    VideoToolOperation,
    VideoToolResolution,
)

_PROBE_MAX_BYTES = 256 * 1024
_SYNC_PREFIX = "sync:"


@dataclass(frozen=True)
class VideoToolRequest:
    """单次视频后处理出站请求（支持公网签名外链或受控暂存文件流式上传）。"""

    model: str
    operation: VideoToolOperation
    duration_seconds: int
    target_resolution: VideoToolResolution | None = None
    target_fps: int | None = None
    fidelity: float | None = None
    video_url: str | None = None
    video_path: Path | None = None
    video_mime: str = "video/mp4"
    source_width: int | None = None
    source_height: int | None = None
    source_fps: float | None = None


@dataclass(frozen=True)
class VideoToolPoll:
    state: Literal["running", "succeeded", "failed"]
    progress: int | None = None
    result_url: str | None = None
    error_message: str | None = None
    duration_seconds: int | None = None
    external_id: str | None = None
    mime_type: str = "video/mp4"


class VideoToolTransientError(VideoTransientError):
    """短暂传输或限流故障；轮询可安全重试，绝不自动重发提交。"""


def safe_video_tool_failure(code: object, status: int | None = None) -> str:
    """投影脱敏后的可读错误，绝不回显远端原始响应、签名链接或密钥。"""
    value = str(code).lower()
    if any(key in value for key in ("policy", "sensitive", "moderation", "safety", "审核")):
        return "视频后处理未通过服务内容审核"
    if status in (401, 403):
        return "视频后处理服务认证失败，请检查密钥与权限"
    if status == 402 or any(key in value for key in ("quota", "balance", "credit", "余额")):
        return "视频后处理服务额度不足"
    if "unsupported" in value:
        return "该视频后处理服务不支持所选参数，请调整分辨率、帧率或保真度后重试"
    if status in (400, 422) or "invalid" in value:
        return "视频后处理服务拒绝了请求参数，请检查模型名称与源视频格式"
    if status == 404:
        return "视频后处理服务未找到对应接口、模型或任务，请检查配置"
    if "expir" in value or "timeout" in value:
        return "视频后处理任务已超时"
    if "cancel" in value:
        return "视频后处理任务已取消"
    return "视频后处理服务执行失败，请检查服务日志与配置"


def _extract_result_url(payload: dict) -> str | None:
    containers: list[dict] = [payload]
    for key in ("result", "output", "data"):
        nested = payload.get(key)
        if isinstance(nested, dict):
            containers.append(nested)
        elif isinstance(nested, list) and nested and isinstance(nested[0], dict):
            containers.append(nested[0])
    for item in containers:
        for key in ("video_url", "result_url", "url"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _extract_duration_seconds(payload: dict) -> int | None:
    for container in (payload, payload.get("result"), payload.get("output"), payload.get("data")):
        if not isinstance(container, dict):
            continue
        raw = container.get("duration") or container.get("seconds") or container.get("duration_seconds")
        if raw is not None:
            try:
                seconds = math.ceil(float(raw))
            except (TypeError, ValueError, OverflowError):
                continue
            if seconds > 0:
                return seconds
    return None


def _extract_progress(payload: dict) -> int | None:
    raw = payload.get("progress")
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)) and math.isfinite(raw):
        val = int(round(raw * 100)) if 0 < raw < 1 else int(round(raw))
        return max(0, min(100, val))
    return None


def poll_video_tool_result(
    payload: dict,
    *,
    content_id: str | None = None,
) -> VideoToolPoll:
    raw_status = payload.get("status") or payload.get("state")
    if raw_status is None and isinstance(payload.get("data"), dict):
        raw_status = payload["data"].get("status") or payload["data"].get("state")
    state = str(raw_status or "").strip().lower()
    url = _extract_result_url(payload)
    if state in SUCCESS_STATES or (not state and url):
        if not content_id and not url:
            raise AIProviderError("视频后处理服务未返回结果视频地址")
        return VideoToolPoll(
            state="succeeded",
            progress=100,
            result_url=url,
            duration_seconds=_extract_duration_seconds(payload),
            external_id=None if url else content_id,
        )
    if state in RUNNING_STATES:
        return VideoToolPoll(state="running", progress=_extract_progress(payload))
    if state in FAILURE_STATES:
        err = payload.get("error") or payload.get("message") or state
        return VideoToolPoll(state="failed", error_message=safe_video_tool_failure(err))
    raise AIProviderError("视频后处理服务返回了无法识别的任务状态")


def format_fidelity(value: float) -> str:
    return f"{value:.4f}".rstrip("0").rstrip(".") or "0"


class VideoToolProvider(ABC):
    label = "视频后处理服务"
    max_download_bytes = MAX_VIDEO_TOOL_DOWNLOAD_BYTES
    _transport: httpx.AsyncBaseTransport | None = None

    def __init__(self, api_key: str, base_url: str | None, timeout: float, *, allow_private: bool):
        if not (base_url or "").strip():
            raise AIProviderError(self._missing_base_url_message())
        self.base_url = versioned_base_url(base_url, label=self.label)
        if urlsplit(self.base_url).query:
            raise AIProviderError("视频后处理服务 Base URL 不能带查询参数")
        self.api_key = api_key
        self.timeout = timeout
        self.allow_private = allow_private

    @staticmethod
    def _missing_base_url_message() -> str:
        return "请填写视频后处理服务的 Base URL"

    @staticmethod
    @abstractmethod
    def capabilities(model: str) -> VideoToolCapabilities: ...

    def uses_multipart_upload(self, request: VideoToolRequest) -> bool:
        cap = self.capabilities(request.model)
        if cap.input_transport == "multipart_upload":
            return True
        if cap.input_transport == "auto":
            return not bool(request.video_url)
        return False

    def validate(self, request: VideoToolRequest) -> None:
        cap = self.capabilities(request.model)
        if not request.model.strip():
            raise AIProviderError("视频后处理模型名称不能为空")
        if request.operation not in VIDEO_TOOL_OPERATIONS or request.operation not in cap.operations:
            raise AIProviderError("当前视频后处理服务不支持所选处理操作")
        if type(request.duration_seconds) is not int or not 1 <= request.duration_seconds <= cap.max_video_seconds:
            raise AIProviderError(f"视频时长须在 1 至 {cap.max_video_seconds} 秒之间")
        if request.operation == "upscale":
            if request.target_resolution not in VIDEO_TOOL_RESOLUTIONS:
                raise AIProviderError("AI 超分仅支持 1080p 或 4K 目标分辨率")
            if request.target_resolution not in cap.upscale_resolutions:
                raise AIProviderError(f"当前视频后处理服务不支持 {request.target_resolution.upper()} 超分")
            if request.fidelity is not None:
                if (
                    isinstance(request.fidelity, bool)
                    or not isinstance(request.fidelity, (int, float))
                    or not math.isfinite(request.fidelity)
                    or not 0.0 <= float(request.fidelity) <= 1.0
                ):
                    raise AIProviderError("超分保真度须在 0 到 1 之间")
                if not cap.supports_fidelity:
                    raise AIProviderError("当前视频后处理服务不支持调节保真度")
        else:
            if request.target_fps not in VIDEO_TOOL_INTERPOLATE_FPS or request.target_fps not in cap.interpolate_fps:
                raise AIProviderError("当前视频后处理服务仅支持 60fps 插帧")
        if cap.input_transport == "signed_url":
            if not request.video_url:
                raise AIProviderError("当前视频后处理服务需要公网视频外链，请配置 PUBLIC_BASE_URL 或 S3 存储")
            http_url(request.video_url)
        elif cap.input_transport == "multipart_upload":
            if request.video_path is None:
                raise AIProviderError("缺少待上传的源视频文件")
        else:
            if request.video_url:
                http_url(request.video_url)
            elif request.video_path is None:
                raise AIProviderError("缺少源视频输入")

    def _headers(self) -> dict[str, str]:
        raw = self.api_key.strip()
        if not raw or raw.lower() == "none":
            return {}
        return {"Authorization": f"Bearer {raw}"}

    def _client(self, *, use_dispatch_hooks: bool = True) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=self.timeout,
            follow_redirects=False,
            trust_env=False,
            event_hooks=model_client_event_hooks() if use_dispatch_hooks else None,
            transport=self._transport,
        )

    @staticmethod
    def _status(response: httpx.Response, code: object = None) -> None:
        if response.is_success:
            return
        if response.is_redirect:
            raise AIProviderError("视频后处理服务重定向已拒绝，请检查接口地址")
        if response.status_code in (408, 425, 429) or response.status_code >= 500:
            raise VideoToolTransientError("视频后处理服务暂时不可用或受到限流")
        raise AIProviderError(safe_video_tool_failure(code, response.status_code))

    async def _guard_url(self, url: str, *, same_service_origin: bool) -> None:
        # 非同源地址（如第三方 CDN 下载）即使 allow_private=True 也必须通过 SSRF 校验。
        if not same_service_origin or not self.allow_private:
            await ensure_endpoint_allowed(url)

    def _endpoint_for(self, operation: VideoToolOperation) -> str:
        return "videos/upscale" if operation == "upscale" else "videos/interpolate"

    def _fields_for(self, request: VideoToolRequest) -> dict[str, str]:
        fields: dict[str, str] = {"model": request.model.strip()}
        if request.operation == "upscale":
            assert request.target_resolution is not None
            fields["target_resolution"] = request.target_resolution
            if request.fidelity is not None:
                fields["fidelity"] = format_fidelity(float(request.fidelity))
        else:
            assert request.target_fps is not None
            fields["target_fps"] = str(request.target_fps)
        return fields

    def _json_body_for(self, request: VideoToolRequest) -> dict[str, object]:
        assert request.video_url is not None
        body: dict[str, object] = {
            "model": request.model.strip(),
            "video_url": request.video_url,
        }
        if request.operation == "upscale":
            assert request.target_resolution is not None
            body["target_resolution"] = request.target_resolution
            if request.fidelity is not None:
                body["fidelity"] = round(float(request.fidelity), 4)
        else:
            assert request.target_fps is not None
            body["target_fps"] = int(request.target_fps)
        return body

    @staticmethod
    def _extract_submitted_id(payload: dict) -> str:
        raw_id = payload.get("task_id") or payload.get("id")
        if raw_id is None and isinstance(payload.get("data"), dict):
            raw_id = payload["data"].get("task_id") or payload["data"].get("id")
        if raw_id is not None and str(raw_id).strip():
            return task_id(raw_id)
        # 兼容直接同步返回结果 URL 的轻代理服务，将地址编码为无状态外部任务号。
        url = _extract_result_url(payload)
        if url:
            safe_url = http_url(url)
            encoded = f"{_SYNC_PREFIX}{safe_url}"
            if len(encoded) > 512:
                raise AIProviderError("视频后处理服务同步返回的结果地址过长，请改为返回异步 task_id")
            return encoded
        raise AIProviderError("视频后处理服务未返回任务编号或结果视频地址")

    async def _api(
        self,
        method: str,
        path: str,
        *,
        discard: bool = False,
        tolerate_not_implemented: bool = False,
        headers: dict[str, str] | None = None,
        use_dispatch_hooks: bool = True,
        **kwargs,
    ) -> dict:
        url = f"{self.base_url}/{path.lstrip('/')}"
        await self._guard_url(url, same_service_origin=True)
        with private_http_logging():
            try:
                async with self._client(use_dispatch_hooks=use_dispatch_hooks) as client:
                    response = await client.request(
                        method, url, headers=self._headers() | (headers or {}), **kwargs
                    )
            except httpx.RequestError as exc:
                raise VideoToolTransientError("视频后处理服务网络连接失败") from exc
        if tolerate_not_implemented and response.status_code in (404, 405, 501):
            return {}
        try:
            payload = response.json()
        except ValueError:
            payload = None
        self._status(response, payload)
        if discard:
            return {}
        if not isinstance(payload, dict):
            raise AIProviderError("视频后处理服务返回了无法读取的响应")
        return payload

    async def _api_multipart(
        self,
        path: str,
        *,
        video_path: Path,
        video_mime: str,
        fields: dict[str, str],
        use_dispatch_hooks: bool = False,
    ) -> dict:
        """从受控临时文件句柄流式发起 multipart/form-data 上传，避免整文件常驻内存。"""
        url = f"{self.base_url}/{path.lstrip('/')}"
        await self._guard_url(url, same_service_origin=True)
        video_name = f"source{mime_extension(video_mime, '.mp4')}"
        with private_http_logging():
            try:
                with ExitStack() as stack:
                    video_fh = stack.enter_context(video_path.open("rb"))
                    files: dict[str, tuple] = {key: (None, value) for key, value in fields.items()}
                    files["video"] = (video_name, video_fh, video_mime or "video/mp4")
                    async with self._client(use_dispatch_hooks=use_dispatch_hooks) as client:
                        response = await client.post(url, headers=self._headers(), files=files)
            except httpx.RequestError as exc:
                raise VideoToolTransientError("视频后处理服务文件上传连接失败") from exc
        try:
            payload = response.json()
        except ValueError:
            payload = None
        self._status(response, payload)
        if not isinstance(payload, dict):
            raise AIProviderError("视频后处理服务返回了无法读取的响应")
        return payload

    async def submit(self, request: VideoToolRequest) -> str:
        self.validate(request)
        endpoint = self._endpoint_for(request.operation)
        if self.uses_multipart_upload(request):
            assert request.video_path is not None
            payload = await self._api_multipart(
                endpoint,
                video_path=request.video_path,
                video_mime=request.video_mime,
                fields=self._fields_for(request),
                use_dispatch_hooks=False,
            )
        else:
            payload = await self._api("POST", endpoint, json=self._json_body_for(request))
        return self._extract_submitted_id(payload)

    async def poll(self, external_id: str) -> VideoToolPoll:
        if isinstance(external_id, str) and external_id.startswith(_SYNC_PREFIX):
            url = http_url(external_id[len(_SYNC_PREFIX) :])
            return VideoToolPoll(state="succeeded", progress=100, result_url=url)
        tid = task_id(external_id)
        payload = await self._api("GET", f"videos/tasks/{tid}")
        return poll_video_tool_result(payload, content_id=tid)

    async def cancel(self, external_id: str) -> None:
        if isinstance(external_id, str) and external_id.startswith(_SYNC_PREFIX):
            return None
        await self._api(
            "DELETE",
            f"videos/tasks/{task_id(external_id)}",
            discard=True,
            tolerate_not_implemented=True,
        )

    def _download_target(self, poll: VideoToolPoll) -> tuple[str, bool]:
        if poll.result_url:
            url = http_url(poll.result_url)
            return url, same_origin(self.base_url, url)
        return f"{self.base_url}/videos/tasks/{task_id(poll.external_id)}/content", True

    async def download(self, poll: VideoToolPoll) -> AsyncIterator[bytes]:
        url, is_same_origin = self._download_target(poll)
        await self._guard_url(url, same_service_origin=is_same_origin)
        headers = self._headers() if is_same_origin else {}
        with private_http_logging():
            try:
                async with self._client() as client, client.stream("GET", url, headers=headers) as response:
                    self._status(response)
                    length = response.headers.get("content-length")
                    if length and length.isdigit() and int(length) > self.max_download_bytes:
                        raise AIProviderError("视频后处理结果文件超过大小限制")
                    total = 0
                    async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                        total += len(chunk)
                        if total > self.max_download_bytes:
                            raise AIProviderError("视频后处理结果文件超过大小限制")
                        yield chunk
            except httpx.RequestError as exc:
                raise VideoToolTransientError("视频后处理结果视频下载中断") from exc

    async def probe_capabilities(self) -> dict | None:
        """零成本探活：读取可选 GET {base}/videos/capabilities；404/405/501 返回 None。"""
        url = f"{self.base_url}/videos/capabilities"
        await self._guard_url(url, same_service_origin=True)
        with private_http_logging():
            try:
                async with self._client(use_dispatch_hooks=False) as client:
                    async with client.stream(
                        "GET", url, headers=self._headers() | {"Accept": "application/json"}
                    ) as response:
                        if response.status_code in (404, 405, 501):
                            return None
                        if not response.is_success:
                            self._status(response)
                        buf = bytearray()
                        async for chunk in response.aiter_bytes(chunk_size=16 * 1024):
                            buf.extend(chunk)
                            if len(buf) > _PROBE_MAX_BYTES:
                                raise AIProviderError("视频后处理能力声明响应过大")
            except httpx.RequestError as exc:
                raise AIProviderError("视频后处理服务网络连接失败") from exc
        try:
            parsed = json.loads(bytes(buf))
        except (ValueError, UnicodeError, RecursionError):
            return None
        return parsed if isinstance(parsed, dict) else None

"""独立对口型（Lip-sync）协议：统一参数、能力校验、双媒体传输与安全下载。"""

from __future__ import annotations

import math
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.ai.providers.base import AIProviderError
from app.ai.providers.dispatch_hooks import model_client_event_hooks
from app.ai.providers.video.base import VideoTransientError, http_url, task_id
from app.models.ai_usage import MAX_VIDEO_SECONDS

LipSyncSyncMode = Literal["cut_off", "loop", "bounce", "silence"]
LIP_SYNC_SYNC_MODES: tuple[LipSyncSyncMode, ...] = ("cut_off", "loop", "bounce", "silence")
LipSyncTransport = Literal["signed_url", "multipart_upload", "auto"]

MAX_LIP_SYNC_VIDEO_BYTES = 200 * 1024 * 1024
MAX_LIP_SYNC_AUDIO_BYTES = 50 * 1024 * 1024
MAX_LIP_SYNC_DOWNLOAD_BYTES = 1024**3


@dataclass(frozen=True)
class LipSyncFaceBox:
    """归一化人脸/角色区域矩形（坐标位于 [0, 1] 画面空间）。"""

    x: float
    y: float
    w: float
    h: float

    def validate(self) -> None:
        values = (self.x, self.y, self.w, self.h)
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in values):
            raise AIProviderError("人脸区域坐标须为有效有限数字")
        if not (0.0 <= self.x < 1.0 and 0.0 <= self.y < 1.0 and 0.0 < self.w <= 1.0 and 0.0 < self.h <= 1.0):
            raise AIProviderError("人脸区域坐标须位于 [0, 1] 画面范围内")
        if self.x + self.w > 1.0001 or self.y + self.h > 1.0001:
            raise AIProviderError("人脸区域不能超出视频画面边界")

    def to_dict(self) -> dict[str, float]:
        self.validate()
        w = min(float(self.w), 1.0 - float(self.x))
        h = min(float(self.h), 1.0 - float(self.y))
        return {
            "x": round(float(self.x), 6),
            "y": round(float(self.y), 6),
            "w": round(w, 6),
            "h": round(h, 6),
        }


@dataclass(frozen=True)
class LipSyncOptions:
    """对口型处理选项：可选人脸框、毫秒时间窗与音视频时长对齐策略。"""

    face_box: LipSyncFaceBox | None = None
    start_ms: int | None = None
    end_ms: int | None = None
    sync_mode: LipSyncSyncMode = "cut_off"


@dataclass(frozen=True)
class LipSyncRequest:
    """单次对口型出站请求（含服务端冻结的预计计费秒数与 URL/本地文件双载荷）。"""

    model: str
    duration_seconds: int
    video_url: str | None = None
    audio_url: str | None = None
    video_path: Path | None = None
    audio_path: Path | None = None
    video_mime: str = "video/mp4"
    audio_mime: str = "audio/mpeg"
    video_duration_ms: int | None = None
    audio_duration_ms: int | None = None
    options: LipSyncOptions = field(default_factory=LipSyncOptions)


@dataclass(frozen=True)
class LipSyncCapabilities:
    """对口型适配器能力矩阵；禁止静默丢弃用户选项，越界即在受理/提交前拒绝。"""

    input_transport: LipSyncTransport
    supports_face_box: bool
    supports_time_range: bool
    supports_sync_mode: bool
    supported_sync_modes: tuple[LipSyncSyncMode, ...] = ("cut_off",)
    can_cancel: bool = False
    max_video_seconds: int = 300
    max_video_bytes: int = MAX_LIP_SYNC_VIDEO_BYTES
    max_audio_bytes: int = MAX_LIP_SYNC_AUDIO_BYTES


@dataclass(frozen=True)
class LipSyncPoll:
    state: Literal["running", "succeeded", "failed"]
    progress: int | None = None
    result_url: str | None = None
    error_message: str | None = None
    duration_seconds: int | None = None
    external_id: str | None = None
    mime_type: str = "video/mp4"


class LipSyncTransientError(VideoTransientError):
    """短暂传输/限流故障；查询可安全重试，绝不用于自动重发提交。"""


def estimate_lip_sync_duration_seconds(
    video_duration_ms: int | None,
    audio_duration_ms: int | None,
    *,
    start_ms: int | None = None,
    end_ms: int | None = None,
    sync_mode: LipSyncSyncMode = "cut_off",
) -> int:
    """服务端权威预计输出秒数（用于预算预检与冻结报价，绝不信任客户端估算）。"""
    video_ms = video_duration_ms if isinstance(video_duration_ms, int) and video_duration_ms > 0 else 0
    audio_ms = audio_duration_ms if isinstance(audio_duration_ms, int) and audio_duration_ms > 0 else 0
    offset_ms = start_ms if isinstance(start_ms, int) and start_ms > 0 else 0
    if video_ms <= 0 and end_ms is not None and end_ms > 0:
        video_ms = end_ms
    if sync_mode in ("loop", "bounce") and audio_ms > 0:
        total_ms = max(video_ms, offset_ms + audio_ms)
    else:
        total_ms = video_ms if video_ms > 0 else max(audio_ms, 1000)
    seconds = (max(1, total_ms) + 999) // 1000
    return max(1, min(MAX_VIDEO_SECONDS, seconds))


def safe_lip_sync_failure(code: object, status: int | None = None) -> str:
    """投影安全可读错误，绝不回显厂商原始响应、签名链接或密钥。"""
    value = str(code).lower()
    if any(key in value for key in ("policy", "sensitive", "inspection", "moderation", "safety", "审核")):
        return "对口型视频未通过厂商内容审核"
    if any(key in value for key in ("no face", "face not", "face_not", "detect face", "无人脸", "人脸")):
        return "对口型服务未能检测到清晰说话人脸，请调整人脸选区或更换镜头"
    if status in (401, 403):
        return "对口型服务认证失败，请检查密钥与模型权限"
    if status == 402 or any(key in value for key in ("quota", "balance", "credit", "余额")):
        return "对口型服务额度不足"
    if status in (400, 422) or "invalid" in value:
        return "对口型服务拒绝了参数，请检查模型、源音视频、人脸框或时间区间"
    if status == 404:
        return "对口型服务未找到接口、模型或任务，请检查配置"
    if "expir" in value or "timeout" in value:
        return "厂商对口型任务已超时"
    if "cancel" in value:
        return "厂商对口型任务已取消"
    return "对口型服务处理失败，请检查模型配置及厂商控制台"


def poll_lip_sync_result(
    status: object,
    *,
    url: str | None = None,
    error: object = None,
    duration: object = None,
    progress: object = None,
    content_id: str | None = None,
) -> LipSyncPoll:
    state = str(status).lower()
    if state in ("succeeded", "succeed", "completed", "success", "done"):
        if not content_id and not (isinstance(url, str) and url.strip()):
            raise AIProviderError("对口型服务未返回结果视频地址")
        try:
            seconds = math.ceil(float(duration)) if duration is not None else 0
        except (TypeError, ValueError, OverflowError):
            seconds = 0
        return LipSyncPoll(
            state="succeeded",
            progress=100,
            result_url=url.strip() if isinstance(url, str) and url.strip() else None,
            duration_seconds=seconds if seconds > 0 else None,
            external_id=content_id,
        )
    if state in ("queued", "pending", "submitted", "running", "in_progress", "processing"):
        pct = progress if type(progress) is int and 0 <= progress <= 100 else None
        return LipSyncPoll(state="running", progress=pct)
    if state in ("failed", "error", "rejected", "expired", "cancelled", "canceled", "unknown"):
        return LipSyncPoll(state="failed", error_message=safe_lip_sync_failure(error or state))
    raise AIProviderError("对口型服务返回了无法识别的任务状态")


def mime_extension(mime: str, default: str) -> str:
    mapping = {
        "video/mp4": ".mp4",
        "video/webm": ".webm",
        "video/quicktime": ".mov",
        "audio/mpeg": ".mp3",
        "audio/mp3": ".mp3",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/webm": ".webm",
        "audio/mp4": ".m4a",
        "audio/aac": ".aac",
        "audio/ogg": ".ogg",
    }
    return mapping.get((mime or "").partition(";")[0].strip().lower(), default)


class LipSyncProvider(ABC):
    default_base = ""
    version_path = ""
    max_download_bytes = MAX_LIP_SYNC_DOWNLOAD_BYTES
    _transport: httpx.AsyncBaseTransport | None = None

    def __init__(self, api_key: str, base_url: str | None, timeout: float, *, allow_private: bool):
        if not base_url and not self.default_base:
            raise AIProviderError("请填写对口型服务的 Base URL")
        base = http_url(base_url or self.default_base).rstrip("/")
        if urlsplit(base).query:
            raise AIProviderError("对口型服务 Base URL 不能带查询参数")
        if not urlsplit(base).path.strip("/"):
            base += self.version_path
        self.base_url = base
        self.api_key = api_key
        self.timeout = timeout
        self.allow_private = allow_private

    @staticmethod
    @abstractmethod
    def capabilities(model: str) -> LipSyncCapabilities: ...

    def uses_multipart_upload(self, request: LipSyncRequest) -> bool:
        """判断本次提交是否会上传本地音视频文件体（供外部任务调度切换短租约上传守卫）。"""
        cap = self.capabilities(request.model)
        if cap.input_transport == "multipart_upload":
            return True
        if cap.input_transport == "auto":
            return not (request.video_url and request.audio_url)
        return False

    def validate(self, request: LipSyncRequest) -> None:
        cap = self.capabilities(request.model)
        if not request.model.strip():
            raise AIProviderError("对口型模型名称不能为空")
        if type(request.duration_seconds) is not int or not 1 <= request.duration_seconds <= cap.max_video_seconds:
            raise AIProviderError(f"对口型视频时长须在 1 至 {cap.max_video_seconds} 秒之间")
        opts = request.options
        if opts.sync_mode not in LIP_SYNC_SYNC_MODES:
            raise AIProviderError("不支持的对口型音画对齐模式")
        if opts.sync_mode not in cap.supported_sync_modes:
            raise AIProviderError(f"当前对口型服务不支持「{opts.sync_mode}」音画对齐模式")
        if opts.face_box is not None:
            opts.face_box.validate()
            if not cap.supports_face_box:
                raise AIProviderError("当前对口型服务不支持手动指定人脸区域框，请清除选区或切换支持人脸框的服务")
        if opts.start_ms is not None or opts.end_ms is not None:
            if not cap.supports_time_range:
                raise AIProviderError("当前对口型服务不支持指定时间起止区间")
            start = opts.start_ms or 0
            if type(start) is not int or start < 0:
                raise AIProviderError("对口型开始时间无效")
            if opts.end_ms is not None:
                if type(opts.end_ms) is not int or opts.end_ms <= start:
                    raise AIProviderError("对口型结束时间必须大于开始时间")
            if request.video_duration_ms is not None and request.video_duration_ms > 0:
                if start >= request.video_duration_ms:
                    raise AIProviderError("对口型开始时间不能超出源视频总时长")
                if opts.end_ms is not None and opts.end_ms > request.video_duration_ms + 500:
                    raise AIProviderError("对口型结束时间不能超出源视频总时长")
        if cap.input_transport == "signed_url":
            if not request.video_url or not request.audio_url:
                raise AIProviderError("当前对口型服务需要公网音视频链接，请配置 PUBLIC_BASE_URL 或 S3 存储")
            http_url(request.video_url)
            http_url(request.audio_url)
        elif cap.input_transport == "multipart_upload":
            if request.video_path is None or request.audio_path is None:
                raise AIProviderError("缺少待上传的源视频或目标音频文件")
        else:
            has_urls = bool(request.video_url and request.audio_url)
            has_files = request.video_path is not None and request.audio_path is not None
            if not has_urls and not has_files:
                raise AIProviderError("缺少源视频或目标音频输入")
            if has_urls:
                http_url(request.video_url or "")
                http_url(request.audio_url or "")

    def _client(self, *, use_dispatch_hooks: bool = True) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=self.timeout,
            follow_redirects=False,
            trust_env=False,
            event_hooks=model_client_event_hooks() if use_dispatch_hooks else None,
            transport=self._transport,
        )

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"}

    @staticmethod
    def _status(response: httpx.Response, code: object = None) -> None:
        if response.is_success:
            return
        if response.is_redirect:
            raise AIProviderError("对口型服务重定向已拒绝，请检查接口地址")
        if response.status_code in (408, 425, 429) or response.status_code >= 500:
            raise LipSyncTransientError("对口型服务暂时不可用或受到限流")
        raise AIProviderError(safe_lip_sync_failure(code, response.status_code))

    async def _api(
        self,
        method: str,
        path: str,
        *,
        discard: bool = False,
        headers: dict[str, str] | None = None,
        use_dispatch_hooks: bool = True,
        **kwargs,
    ) -> dict:
        url = f"{self.base_url}/{path.lstrip('/')}"
        if not self.allow_private:
            await ensure_endpoint_allowed(url)
        try:
            async with self._client(use_dispatch_hooks=use_dispatch_hooks) as client:
                response = await client.request(
                    method, url, headers=self._headers() | (headers or {}), **kwargs
                )
        except httpx.RequestError as exc:
            raise LipSyncTransientError("对口型服务网络连接失败") from exc
        try:
            payload = response.json()
        except ValueError:
            payload = None
        self._status(response, payload)
        if discard:
            return {}
        if not isinstance(payload, dict):
            raise AIProviderError("对口型服务返回了无法读取的响应")
        return payload

    async def _api_multipart(
        self,
        path: str,
        *,
        video_path: Path,
        audio_path: Path,
        video_mime: str,
        audio_mime: str,
        fields: dict[str, str],
        use_dispatch_hooks: bool = False,
    ) -> dict:
        """从受控临时文件句柄流式发起 multipart/form-data 上传，避免整文件常驻内存。"""
        url = f"{self.base_url}/{path.lstrip('/')}"
        if not self.allow_private:
            await ensure_endpoint_allowed(url)
        video_name = f"source{mime_extension(video_mime, '.mp4')}"
        audio_name = f"audio{mime_extension(audio_mime, '.mp3')}"
        try:
            with ExitStack() as stack:
                video_fh = stack.enter_context(video_path.open("rb"))
                audio_fh = stack.enter_context(audio_path.open("rb"))
                files: dict[str, tuple] = {key: (None, value) for key, value in fields.items()}
                files["video"] = (video_name, video_fh, video_mime or "video/mp4")
                files["audio"] = (audio_name, audio_fh, audio_mime or "audio/mpeg")
                async with self._client(use_dispatch_hooks=use_dispatch_hooks) as client:
                    response = await client.post(url, headers=self._headers(), files=files)
        except httpx.RequestError as exc:
            raise LipSyncTransientError("对口型服务文件上传连接失败") from exc
        try:
            payload = response.json()
        except ValueError:
            payload = None
        self._status(response, payload)
        if not isinstance(payload, dict):
            raise AIProviderError("对口型服务返回了无法读取的响应")
        return payload

    @abstractmethod
    async def submit(self, request: LipSyncRequest) -> str: ...

    @abstractmethod
    async def poll(self, external_id: str) -> LipSyncPoll: ...

    async def cancel(self, external_id: str) -> None:
        return None

    def _download_target(self, poll: LipSyncPoll) -> tuple[str, bool]:
        return http_url(poll.result_url or ""), False

    async def download(self, poll: LipSyncPoll) -> AsyncIterator[bytes]:
        url, authenticated = self._download_target(poll)
        # 第三方 CDN 始终强制 SSRF 校验且绝不附带模型凭据；仅同源受控接口允许在 allow_private=True 下下载。
        if not authenticated or not self.allow_private:
            await ensure_endpoint_allowed(url)
        headers = self._headers() if authenticated else {}
        try:
            async with self._client() as client, client.stream("GET", url, headers=headers) as response:
                self._status(response)
                length = response.headers.get("content-length")
                if length and length.isdigit() and int(length) > self.max_download_bytes:
                    raise AIProviderError("对口型结果视频超过大小限制")
                total = 0
                async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                    total += len(chunk)
                    if total > self.max_download_bytes:
                        raise AIProviderError("对口型结果视频超过大小限制")
                    yield chunk
        except httpx.RequestError as exc:
            raise LipSyncTransientError("对口型结果视频下载中断") from exc


__all__ = [
    "LIP_SYNC_SYNC_MODES",
    "MAX_LIP_SYNC_AUDIO_BYTES",
    "MAX_LIP_SYNC_DOWNLOAD_BYTES",
    "MAX_LIP_SYNC_VIDEO_BYTES",
    "LipSyncCapabilities",
    "LipSyncFaceBox",
    "LipSyncOptions",
    "LipSyncPoll",
    "LipSyncProvider",
    "LipSyncRequest",
    "LipSyncSyncMode",
    "LipSyncTransientError",
    "LipSyncTransport",
    "estimate_lip_sync_duration_seconds",
    "http_url",
    "poll_lip_sync_result",
    "safe_lip_sync_failure",
    "task_id",
]

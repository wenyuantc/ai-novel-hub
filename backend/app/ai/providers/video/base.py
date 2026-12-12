"""短视频生成协议。只在提交时传素材，轮询与下载仅需外部任务号或结果地址。"""

from __future__ import annotations

import base64
import math
import re
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from dataclasses import dataclass
from io import BytesIO
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import urlsplit

import httpx
from PIL import Image

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.ai.providers.base import AIProviderError
from app.ai.providers.dispatch_hooks import model_client_event_hooks

if TYPE_CHECKING:
    from app.ai.providers.base import ImageInput

RATIOS = ("16:9", "9:16", "1:1", "4:3", "3:4")
VideoRole = Literal["motion_ref", "style_ref"]
VideoQualityMode = Literal["std", "pro"]
CharacterOrientation = Literal["video", "image"]
CAMERA_PRESETS = ("simple", "down_back", "forward_up", "right_turn_forward", "left_turn_forward")
CAMERA_AXES = ("horizontal", "vertical", "pan", "tilt", "roll", "zoom")


def has_active_camera_control(camera_control: dict[str, Any] | None) -> bool:
    """判断运镜控制配置是否处于启用态（空对象或 preset='none' 视为关闭）。"""
    if not isinstance(camera_control, dict) or not camera_control:
        return False
    preset = camera_control.get("preset")
    return preset is not None and preset != "none"


def has_active_motion_brush(motion_brush: dict[str, Any] | None) -> bool:
    """判断首帧运动轨迹笔刷配置是否处于启用态。"""
    if not isinstance(motion_brush, dict) or not motion_brush:
        return False
    regions = motion_brush.get("regions")
    return isinstance(regions, list) and len(regions) > 0


@dataclass(frozen=True)
class VideoRequest:
    prompt: str
    model: str
    duration_seconds: int
    aspect_ratio: str
    resolution: str
    images: tuple[ImageInput, ...] = ()
    first_frame: ImageInput | None = None
    last_frame: ImageInput | None = None
    generate_audio: bool = True
    video_urls: tuple[str, ...] = ()
    audio_urls: tuple[str, ...] = ()
    video_role: VideoRole | None = None
    camera_control: dict[str, Any] | None = None
    motion_strength: float | None = None
    quality_mode: VideoQualityMode | None = None
    negative_prompt: str = ""
    character_orientation: CharacterOrientation | None = None
    subject_binding: bool = False
    motion_brush: dict[str, Any] | None = None


@dataclass(frozen=True)
class VideoCapabilities:
    max_images: int
    durations: tuple[int, int]
    resolutions: tuple[str, ...]
    aspect_ratios: tuple[str, ...]
    can_cancel: bool
    max_videos: int = 0
    max_audios: int = 0
    supports_first_frame: bool = True
    supports_last_frame: bool = False
    allowed_durations: tuple[int, ...] | None = None
    supports_motion_ref: bool = False
    supports_style_ref: bool = False
    supports_camera_control: bool = False
    camera_presets: tuple[str, ...] = ()
    supports_motion_strength: bool = False
    supports_quality_mode: bool = False
    supports_negative_prompt: bool = False
    supports_character_orientation: bool = False
    supports_subject_binding: bool = False
    supports_motion_brush: bool = False

    def effective_durations(self) -> tuple[int, ...]:
        if self.allowed_durations is not None:
            return self.allowed_durations
        return tuple(range(self.durations[0], self.durations[1] + 1))


@dataclass(frozen=True)
class VideoPoll:
    state: Literal["running", "succeeded", "failed"]
    progress: int | None = None
    result_url: str | None = None
    error_message: str | None = None
    duration_seconds: int | None = None
    external_id: str | None = None
    mime_type: str = "video/mp4"


class VideoTransientError(AIProviderError):
    """短暂传输/限流故障。仅可安全重试查询。"""


def task_id(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,254}", value):
        raise AIProviderError("视频服务返回了无效任务编号")
    return value


def http_url(value: str) -> str:
    try:
        url = httpx.URL(value)
        if url.scheme in ("https", "http") and url.host and not url.userinfo and not url.fragment:
            return str(url)
    except (httpx.InvalidURL, TypeError):
        pass
    raise AIProviderError("视频服务地址须为有效的 HTTP 或 HTTPS 地址")


def safe_failure(code: object, status: int | None = None) -> str:
    # 厂商消息可能回显提示词、签名链接或 key；只投影已知错误类别。
    value = str(code).lower()
    if any(key in value for key in ("policy", "sensitive", "inspection", "moderation", "safety", "审核")):
        return "视频未通过厂商内容审核"
    if status in (401, 403):
        return "视频服务认证失败，请检查密钥与模型权限"
    if status == 402 or any(key in value for key in ("quota", "balance", "credit", "余额")):
        return "视频服务额度不足"
    if status in (400, 422) or "invalid" in value:
        return "视频服务拒绝了参数，请检查模型、参考素材、时长和画幅"
    if status == 404:
        return "视频服务未找到接口、模型或任务，请检查配置"
    if "expir" in value or "timeout" in value:
        return "厂商视频任务已超时"
    if "cancel" in value:
        return "厂商视频任务已取消"
    return "视频服务生成失败，请检查模型配置及厂商控制台"


def poll_result(status: object, *, url=None, error=None, duration=None, progress=None, content_id=None) -> VideoPoll:
    state = str(status).lower()
    if state in ("succeeded", "completed"):
        if not content_id and not isinstance(url, str):
            raise AIProviderError("视频服务未返回下载地址")
        try:
            seconds = math.ceil(float(duration))
        except (TypeError, ValueError, OverflowError):
            seconds = 0
        return VideoPoll(
            "succeeded", 100, url, duration_seconds=seconds if seconds > 0 else None, external_id=content_id
        )
    if state in ("queued", "pending", "running", "in_progress"):
        return VideoPoll("running", progress if type(progress) is int and 0 <= progress <= 100 else None)
    if state in ("failed", "expired", "cancelled", "canceled", "unknown"):
        return VideoPoll("failed", error_message=safe_failure(error or state))
    raise AIProviderError("视频服务返回了无法识别的任务状态")


def _image_data_url(item: ImageInput) -> str:
    encoded = base64.b64encode(item.data).decode("ascii")
    return f"data:{item.mime_type};base64,{encoded}"


def reference_urls(request: VideoRequest):
    for item in request.images:
        yield "image", _image_data_url(item)
    for url in request.video_urls:
        yield "video", http_url(url)
    for url in request.audio_urls:
        yield "audio", http_url(url)


def media_entries(request: VideoRequest):
    """按语义角色依次产出 (role, kind, url)：首帧、尾帧、参考图、参考视频、参考音频。"""
    if request.first_frame is not None:
        yield "first_frame", "image", _image_data_url(request.first_frame)
    if request.last_frame is not None:
        yield "last_frame", "image", _image_data_url(request.last_frame)
    for kind, url in reference_urls(request):
        yield f"reference_{kind}", kind, url


def content_items(request: VideoRequest) -> list[dict]:
    items = [{"type": "text", "text": request.prompt}]
    for role, kind, url in media_entries(request):
        field = f"{kind}_url"
        items.append({"type": field, field: {"url": url}, "role": role})
    return items


class VideoProvider(ABC):
    default_base = ""
    version_path = ""
    max_download_bytes = 1024**3
    reference_image_limits: tuple[int, int, float] | None = None
    _transport: httpx.AsyncBaseTransport | None = None

    def __init__(self, api_key: str, base_url: str | None, timeout: float, *, allow_private: bool):
        if not base_url and not self.default_base:
            raise AIProviderError("请填写视频服务的 Base URL")
        base = http_url(base_url or self.default_base).rstrip("/")
        if urlsplit(base).query:
            raise AIProviderError("视频服务 Base URL 不能带查询参数")
        if not urlsplit(base).path.strip("/"):
            base += self.version_path
        self.base_url = base
        self.api_key = api_key
        self.timeout = timeout
        self.allow_private = allow_private

    @staticmethod
    @abstractmethod
    def capabilities(model: str) -> VideoCapabilities: ...

    def validate(self, request: VideoRequest) -> None:
        cap = self.capabilities(request.model)
        if not request.model.strip() or not request.prompt.strip():
            raise AIProviderError("视频模型和提示词均不能为空")
        if (
            type(request.duration_seconds) is not int
            or not cap.durations[0] <= request.duration_seconds <= cap.durations[1]
        ):
            raise AIProviderError(f"视频时长须在 {cap.durations[0]} 至 {cap.durations[1]} 秒之间")
        if cap.allowed_durations is not None and request.duration_seconds not in cap.allowed_durations:
            allowed_label = "、".join(str(sec) for sec in cap.allowed_durations)
            raise AIProviderError(f"该视频模型的时长仅支持 {allowed_label} 秒")
        if request.aspect_ratio not in cap.aspect_ratios or request.resolution.lower() not in cap.resolutions:
            raise AIProviderError("该模型不支持所选视频画幅或分辨率")
        if request.first_frame is not None and not cap.supports_first_frame:
            raise AIProviderError("该视频模型不支持首帧控制")
        if request.last_frame is not None and not cap.supports_last_frame:
            raise AIProviderError("该视频模型不支持尾帧控制，请换用支持首尾帧的视频模型")
        all_images: list[ImageInput] = []
        if request.first_frame is not None:
            all_images.append(request.first_frame)
        if request.last_frame is not None:
            all_images.append(request.last_frame)
        all_images.extend(request.images)
        if len(all_images) > cap.max_images:
            raise AIProviderError(f"该模型最多支持 {cap.max_images} 张参考图（含首尾帧）")
        if self.reference_image_limits:
            min_edge, max_edge, max_ratio = self.reference_image_limits
            for reference in all_images:
                try:
                    with Image.open(BytesIO(reference.data)) as image:
                        shortest, longest = sorted(image.size)
                except (OSError, ValueError, Image.DecompressionBombError) as exc:
                    raise AIProviderError("无法读取视频参考图") from exc
                if shortest < min_edge or longest > max_edge or longest > max_ratio * shortest:
                    raise AIProviderError(
                        f"该视频模型要求参考图每边为 {min_edge} 至 {max_edge} 像素，长短边比例不超过 {max_ratio:g}:1"
                    )
        if len(request.video_urls) > cap.max_videos or len(request.audio_urls) > cap.max_audios:
            raise AIProviderError("参考视频或参考音频的数量超过该模型上限")
        for url in (*request.video_urls, *request.audio_urls):
            http_url(url)
        if request.video_role is not None:
            if request.video_role not in ("motion_ref", "style_ref"):
                raise AIProviderError("不支持的参考视频角色类型")
            if not request.video_urls:
                raise AIProviderError("指定参考视频角色时必须提供参考视频")
            if request.video_role == "motion_ref" and not cap.supports_motion_ref:
                raise AIProviderError("当前视频模型不支持动作迁移参考（motion_ref），请切换可灵或支持参考视频的模型")
            if request.video_role == "style_ref" and not cap.supports_style_ref:
                raise AIProviderError("当前视频模型不支持视频重绘参考（style_ref），请切换可灵或支持参考视频的模型")
        if has_active_camera_control(request.camera_control):
            if not cap.supports_camera_control:
                raise AIProviderError("当前视频模型不支持原生运镜控制，请清除运镜设置或切换可灵模型")
            cam = request.camera_control or {}
            preset = cam.get("preset")
            if preset not in cap.camera_presets:
                raise AIProviderError("当前视频模型不支持所选运镜预设")
            if preset == "simple":
                has_non_zero = False
                for axis in CAMERA_AXES:
                    val = cam.get(axis, 0.0)
                    if val is None:
                        continue
                    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
                        raise AIProviderError("运镜轴参数必须为有限数字")
                    if not -10.0 <= float(val) <= 10.0:
                        raise AIProviderError("自定义运镜轴参数必须在 -10 到 10 之间")
                    if float(val) != 0.0:
                        has_non_zero = True
                if not has_non_zero:
                    raise AIProviderError("自定义运镜（simple）至少需要设置一个非零运镜轴")
        if request.motion_strength is not None:
            if not cap.supports_motion_strength:
                raise AIProviderError("当前视频模型不支持运动幅度 / 自由度调节，请清除该参数或切换可灵模型")
            if (
                isinstance(request.motion_strength, bool)
                or not isinstance(request.motion_strength, (int, float))
                or not math.isfinite(request.motion_strength)
                or not 0.0 <= float(request.motion_strength) <= 1.0
            ):
                raise AIProviderError("运动幅度 / 自由度必须在 0 到 1 之间")
        if request.quality_mode is not None:
            if not cap.supports_quality_mode:
                raise AIProviderError("当前视频模型不支持标准 / 高品质档位切换，请清除该参数或切换可灵模型")
            if request.quality_mode not in ("std", "pro"):
                raise AIProviderError("视频品质档位仅支持 std 或 pro")
        if request.negative_prompt.strip():
            if not cap.supports_negative_prompt:
                raise AIProviderError("当前视频模型不支持负向提示词，请清空负向提示词或切换可灵模型")
        if request.character_orientation is not None:
            if not cap.supports_character_orientation:
                raise AIProviderError("当前视频模型不支持动作朝向对齐参数，请清除该参数或切换可灵模型")
            if request.character_orientation not in ("video", "image"):
                raise AIProviderError("动作朝向对齐仅支持 video 或 image")
            if request.video_role != "motion_ref":
                raise AIProviderError("动作朝向对齐参数仅在动作迁移（motion_ref）模式下生效")
        if request.subject_binding and not cap.supports_subject_binding:
            raise AIProviderError("当前视频模型不支持多图主体一致性绑定，请关闭该开关或切换可灵模型")
        if has_active_motion_brush(request.motion_brush) and not cap.supports_motion_brush:
            raise AIProviderError("当前视频模型不支持首帧运动轨迹笔刷，请清除笔刷或换用支持运动笔刷的可灵模型")

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=self.timeout,
            follow_redirects=False,
            trust_env=False,
            event_hooks=model_client_event_hooks(),
            transport=self._transport,
        )

    def _headers(self):
        return {"Authorization": f"Bearer {self.api_key}"}

    @staticmethod
    def _status(response: httpx.Response, code=None) -> None:
        if response.is_success:
            return
        if response.is_redirect:
            raise AIProviderError("视频服务重定向已拒绝，请检查接口地址")
        if response.status_code in (408, 425, 429) or response.status_code >= 500:
            raise VideoTransientError("视频服务暂时不可用或受到限流")
        raise AIProviderError(safe_failure(code, response.status_code))

    async def _api(self, method: str, path: str, *, discard=False, headers=None, **kwargs) -> dict:
        url = f"{self.base_url}/{path}"
        if not self.allow_private:
            await ensure_endpoint_allowed(url)
        try:
            async with self._client() as client:
                response = await client.request(method, url, headers=self._headers() | (headers or {}), **kwargs)
        except httpx.RequestError as exc:
            raise VideoTransientError("视频服务网络连接失败") from exc
        try:
            payload = response.json()
        except ValueError:
            payload = None
        self._status(response, payload)
        if discard:
            return {}
        if not isinstance(payload, dict):
            raise AIProviderError("视频服务返回了无法读取的响应")
        return payload

    @abstractmethod
    async def submit(self, request: VideoRequest) -> str: ...

    @abstractmethod
    async def poll(self, external_id: str) -> VideoPoll: ...

    async def cancel(self, external_id: str) -> None:
        """没有取消协议的服务仅在本地停止等待。"""
        return None

    def _download_target(self, poll: VideoPoll) -> tuple[str, bool]:
        return http_url(poll.result_url or ""), False

    async def download(self, poll: VideoPoll) -> AsyncIterator[bytes]:
        url, authenticated = self._download_target(poll)
        if not authenticated or not self.allow_private:
            await ensure_endpoint_allowed(url)
        headers = self._headers() if authenticated else {}
        try:
            async with self._client() as client, client.stream("GET", url, headers=headers) as response:
                self._status(response)
                length = response.headers.get("content-length")
                if length and length.isdigit() and int(length) > self.max_download_bytes:
                    raise AIProviderError("结果视频超过大小限制")
                total = 0
                async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                    total += len(chunk)
                    if total > self.max_download_bytes:
                        raise AIProviderError("结果视频超过大小限制")
                    yield chunk
        except httpx.RequestError as exc:
            raise VideoTransientError("结果视频下载中断") from exc

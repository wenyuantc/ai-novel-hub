"""可灵（Kling）原生视频适配：支持 T2V、I2V（含首尾帧与运镜）、Motion Control 与 Omni 多参考/重绘。"""

from __future__ import annotations

import base64
from typing import Any

from app.ai.providers.base import AIProviderError, ImageInput
from app.ai.providers.kling_auth import kling_auth_headers

from .base import (
    CAMERA_AXES,
    CAMERA_PRESETS,
    VideoCapabilities,
    VideoPoll,
    VideoProvider,
    VideoRequest,
    has_active_camera_control,
    has_active_motion_brush,
    http_url,
    poll_result,
    safe_failure,
    task_id,
)
from .motion_brush import compile_kling_motion_brush

_KLING_RATIOS = ("16:9", "9:16", "1:1")
_KLING_RESOLUTIONS = ("720p", "1080p")

_ROUTE_PATHS: dict[str, str] = {
    "t2v": "videos/text2video",
    "i2v": "videos/image2video",
    "mc": "videos/motion-control",
    "omni": "videos/omni-video",
}

_STATUS_MAP: dict[str, str] = {
    "submitted": "pending",
    "processing": "running",
    "succeed": "succeeded",
    "succeeded": "succeeded",
    "failed": "failed",
}


def _is_omni_model(model: str) -> bool:
    name = model.strip().lower()
    return "omni" in name or "-o1" in name or "video-o" in name


def _image_b64(item: ImageInput) -> str:
    return base64.b64encode(item.data).decode("ascii")


def _kling_camera_payload(camera_control: dict[str, Any]) -> dict[str, Any]:
    preset = str(camera_control.get("preset") or "")
    if preset == "simple":
        return {
            "type": "simple",
            "config": {axis: round(float(camera_control.get(axis) or 0.0), 2) for axis in CAMERA_AXES},
        }
    return {"type": preset}


class KlingVideo(VideoProvider):
    default_base = "https://api.klingai.com"
    version_path = "/v1"
    reference_image_limits = (300, 8192, 2.5)

    @staticmethod
    def capabilities(model: str) -> VideoCapabilities:
        cleaned = (model or "").strip().lower()
        if not cleaned or not cleaned.startswith("kling"):
            raise AIProviderError(
                "请填写有效的可灵视频模型名称（如 kling-v2-6、kling-v2-1、kling-v1-6、kling-video-o1）"
            )
        if _is_omni_model(cleaned):
            return VideoCapabilities(
                max_images=7,
                durations=(3, 15),
                resolutions=_KLING_RESOLUTIONS,
                aspect_ratios=_KLING_RATIOS,
                can_cancel=False,
                max_videos=1,
                max_audios=0,
                supports_first_frame=True,
                supports_last_frame=True,
                allowed_durations=(3, 5, 10, 15),
                supports_motion_ref=True,
                supports_style_ref=True,
                supports_camera_control=True,
                camera_presets=CAMERA_PRESETS,
                supports_motion_strength=True,
                supports_quality_mode=True,
                supports_negative_prompt=True,
                supports_character_orientation=True,
                supports_subject_binding=True,
                supports_motion_brush=False,
            )
        return VideoCapabilities(
            max_images=4,
            durations=(5, 10),
            resolutions=_KLING_RESOLUTIONS,
            aspect_ratios=_KLING_RATIOS,
            can_cancel=False,
            max_videos=1,
            max_audios=0,
            supports_first_frame=True,
            supports_last_frame=True,
            allowed_durations=(5, 10),
            supports_motion_ref=True,
            supports_style_ref=True,
            supports_camera_control=True,
            camera_presets=CAMERA_PRESETS,
            supports_motion_strength=True,
            supports_quality_mode=True,
            supports_negative_prompt=True,
            supports_character_orientation=True,
            supports_subject_binding=True,
            supports_motion_brush=True,
        )

    def _headers(self) -> dict[str, str]:
        return kling_auth_headers(self.api_key)

    @staticmethod
    def _route(request: VideoRequest) -> str:
        if request.video_role == "motion_ref":
            return "mc"
        if (
            request.video_role == "style_ref"
            or request.subject_binding
            or len(request.images) >= 2
            or (request.first_frame is not None and len(request.images) >= 1)
            or (request.video_urls and request.video_role is None)
        ):
            return "omni"
        if request.first_frame is not None or request.last_frame is not None or len(request.images) == 1:
            return "i2v"
        return "t2v"

    def validate(self, request: VideoRequest) -> None:
        super().validate(request)
        route = self._route(request)
        cam_active = has_active_camera_control(request.camera_control)
        brush_active = has_active_motion_brush(request.motion_brush)
        if brush_active:
            if request.first_frame is None:
                raise AIProviderError("使用运动笔刷前请先为视频节点连接首帧图片")
            if request.last_frame is not None:
                raise AIProviderError("运动笔刷与尾帧控制互斥，请移除尾帧连线或清除运动笔刷")
            if request.video_urls or request.video_role is not None:
                raise AIProviderError("运动笔刷与 V2V 参考视频互斥，请断开参考视频或清除运动笔刷")
            if cam_active:
                raise AIProviderError("运动笔刷与原生镜头运镜控制互斥，请二选一")
            if request.subject_binding or request.images:
                raise AIProviderError("运动笔刷仅适用于单首帧图生视频模式，不支持同时开启主体绑定或多参考图")
            # 提前校验光栅化与轨迹合法性（fail-closed，在出站前拦截异常笔刷数据）
            compile_kling_motion_brush(request.motion_brush or {}, request.first_frame)
        if route == "mc":
            primary = request.first_frame or (request.images[0] if request.images else None)
            if primary is None:
                raise AIProviderError("可灵动作迁移（motion_ref）需要同时连接参考视频与目标角色首帧图（或参考图）")
            if request.last_frame is not None:
                raise AIProviderError("动作迁移模式不支持同时指定尾帧")
            if cam_active:
                raise AIProviderError("动作迁移模式由参考视频驱动运镜，不支持同时设置原生运镜控制")
            extra_images = len(request.images) if request.first_frame is not None else max(0, len(request.images) - 1)
            if extra_images > 0:
                raise AIProviderError("可灵动作迁移仅支持 1 张目标角色首帧图")
        elif route == "omni":
            if cam_active:
                raise AIProviderError("视频重绘或多参考主体绑定模式不支持同时设置原生运镜控制")
            if request.subject_binding and not (request.first_frame or request.images):
                raise AIProviderError("开启主体一致性绑定时，请至少连接 1 张角色或主体参考图")
        elif route == "i2v":
            primary = request.first_frame or (request.images[0] if request.images else None)
            if request.last_frame is not None and primary is None:
                raise AIProviderError("可灵图生视频指定尾帧时必须同时提供首帧图片")
            if request.last_frame is not None and cam_active:
                raise AIProviderError("可灵首尾帧模式不支持同时启用原生运镜控制，请移除尾帧或关闭运镜")

    @staticmethod
    def _effective_mode(request: VideoRequest) -> str:
        if request.quality_mode in ("std", "pro"):
            return request.quality_mode
        return "pro" if request.resolution.lower() == "1080p" else "std"

    def _build_payload(self, route: str, request: VideoRequest) -> dict[str, Any]:
        mode = self._effective_mode(request)
        if route == "mc":
            primary = request.first_frame or request.images[0]
            payload: dict[str, Any] = {
                "model_name": request.model,
                "prompt": request.prompt,
                "image_url": _image_b64(primary),
                "video_url": http_url(request.video_urls[0]),
                "character_orientation": request.character_orientation or "video",
                "mode": mode,
                "keep_original_sound": "yes" if request.generate_audio else "no",
            }
            return payload

        if route == "omni":
            image_list: list[dict[str, Any]] = []
            if request.first_frame is not None:
                image_list.append({"image_url": _image_b64(request.first_frame), "type": "first_frame"})
            if request.last_frame is not None:
                image_list.append({"image_url": _image_b64(request.last_frame), "type": "end_frame"})
            for img in request.images:
                entry: dict[str, Any] = {"image_url": _image_b64(img)}
                if request.subject_binding:
                    entry["type"] = "subject"
                image_list.append(entry)
            payload = {
                "model_name": request.model,
                "prompt": request.prompt,
                "aspect_ratio": request.aspect_ratio,
                "duration": str(request.duration_seconds),
                "mode": mode,
            }
            if image_list:
                payload["image_list"] = image_list
            if request.video_urls:
                refer_type = "base" if request.video_role == "style_ref" else "feature"
                payload["video_list"] = [
                    {
                        "video_url": http_url(url),
                        "refer_type": refer_type,
                        "keep_original_sound": "yes" if request.generate_audio else "no",
                    }
                    for url in request.video_urls
                ]
            if request.negative_prompt.strip():
                payload["negative_prompt"] = request.negative_prompt.strip()
            if request.motion_strength is not None:
                payload["cfg_scale"] = round(float(request.motion_strength), 2)
            return payload

        if route == "i2v":
            primary = request.first_frame or request.images[0]
            payload = {
                "model_name": request.model,
                "image": _image_b64(primary),
                "prompt": request.prompt,
                "duration": str(request.duration_seconds),
                "mode": mode,
            }
            if request.last_frame is not None:
                payload["image_tail"] = _image_b64(request.last_frame)
            if request.negative_prompt.strip():
                payload["negative_prompt"] = request.negative_prompt.strip()
            if request.motion_strength is not None:
                payload["cfg_scale"] = round(float(request.motion_strength), 2)
            if has_active_camera_control(request.camera_control):
                payload["camera_control"] = _kling_camera_payload(request.camera_control or {})
            if has_active_motion_brush(request.motion_brush) and request.first_frame is not None:
                dynamic_masks, static_mask = compile_kling_motion_brush(request.motion_brush or {}, request.first_frame)
                payload["dynamic_masks"] = dynamic_masks
                if static_mask is not None:
                    payload["static_mask"] = static_mask
            return payload

        # t2v
        payload = {
            "model_name": request.model,
            "prompt": request.prompt,
            "aspect_ratio": request.aspect_ratio,
            "duration": str(request.duration_seconds),
            "mode": mode,
        }
        if request.negative_prompt.strip():
            payload["negative_prompt"] = request.negative_prompt.strip()
        if request.motion_strength is not None:
            payload["cfg_scale"] = round(float(request.motion_strength), 2)
        if has_active_camera_control(request.camera_control):
            payload["camera_control"] = _kling_camera_payload(request.camera_control or {})
        return payload

    async def submit(self, request: VideoRequest) -> str:
        self.validate(request)
        route = self._route(request)
        path = _ROUTE_PATHS[route]
        response = await self._api("POST", path, json=self._build_payload(route, request))
        if response.get("code") not in (None, 0):
            raise AIProviderError(safe_failure(response.get("message") or response.get("code")))
        data = response.get("data") if isinstance(response.get("data"), dict) else response
        raw_id = task_id(data.get("task_id") or data.get("id"))
        return task_id(f"{route}--{raw_id}")

    async def poll(self, external_id: str) -> VideoPoll:
        validated = task_id(external_id)
        prefix, sep, raw_id = validated.partition("--")
        if sep and prefix in _ROUTE_PATHS:
            path = f"{_ROUTE_PATHS[prefix]}/{task_id(raw_id)}"
        else:
            path = f"{_ROUTE_PATHS['t2v']}/{validated}"
        response = await self._api("GET", path)
        if response.get("code") not in (None, 0):
            raise AIProviderError(safe_failure(response.get("message") or response.get("code")))
        data = response.get("data") if isinstance(response.get("data"), dict) else response
        result = data.get("task_result") if isinstance(data.get("task_result"), dict) else {}
        videos = result.get("videos") if isinstance(result.get("videos"), list) else []
        first = videos[0] if videos and isinstance(videos[0], dict) else {}
        raw_status = str(data.get("task_status") or data.get("status") or "").lower()
        normalized_status = _STATUS_MAP.get(raw_status, raw_status)
        return poll_result(
            normalized_status,
            url=first.get("url") or data.get("video_url"),
            duration=first.get("duration") or data.get("duration"),
            progress=data.get("progress"),
            error=data.get("task_status_msg") or data.get("error"),
        )

"""视频后处理（video_tool）能力矩阵与输出真实性复核。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from app.ai.providers.base import AIProviderError
from app.models.ai_usage import MAX_VIDEO_SECONDS

VideoToolOperation = Literal["upscale", "interpolate"]
VideoToolResolution = Literal["1080p", "4k"]
VideoToolTransport = Literal["signed_url", "multipart_upload", "auto"]

VIDEO_TOOL_OPERATIONS: tuple[VideoToolOperation, ...] = ("upscale", "interpolate")
VIDEO_TOOL_RESOLUTIONS: tuple[VideoToolResolution, ...] = ("1080p", "4k")
VIDEO_TOOL_INTERPOLATE_FPS: tuple[int, ...] = (60,)

MAX_VIDEO_TOOL_INPUT_BYTES = 200 * 1024 * 1024
MAX_VIDEO_TOOL_DOWNLOAD_BYTES = 1024**3


@dataclass(frozen=True)
class VideoToolCapabilities:
    """视频后处理适配器能力矩阵；越界选项在受理/提交前直接拒绝，绝不静默降级。"""

    operations: tuple[VideoToolOperation, ...] = VIDEO_TOOL_OPERATIONS
    upscale_resolutions: tuple[VideoToolResolution, ...] = VIDEO_TOOL_RESOLUTIONS
    interpolate_fps: tuple[int, ...] = VIDEO_TOOL_INTERPOLATE_FPS
    supports_fidelity: bool = True
    input_transport: VideoToolTransport = "auto"
    can_cancel: bool = True
    max_video_seconds: int = 300
    max_video_bytes: int = MAX_VIDEO_TOOL_INPUT_BYTES


def video_tool_capabilities(provider: str, model: str = "") -> VideoToolCapabilities:
    _ = model
    if provider == "self_hosted_video":
        return VideoToolCapabilities(
            operations=VIDEO_TOOL_OPERATIONS,
            upscale_resolutions=VIDEO_TOOL_RESOLUTIONS,
            interpolate_fps=VIDEO_TOOL_INTERPOLATE_FPS,
            supports_fidelity=True,
            input_transport="multipart_upload",
            can_cancel=True,
            max_video_seconds=300,
            max_video_bytes=MAX_VIDEO_TOOL_INPUT_BYTES,
        )
    if provider == "openai_compat":
        return VideoToolCapabilities(
            operations=VIDEO_TOOL_OPERATIONS,
            upscale_resolutions=VIDEO_TOOL_RESOLUTIONS,
            interpolate_fps=VIDEO_TOOL_INTERPOLATE_FPS,
            supports_fidelity=True,
            input_transport="auto",
            can_cancel=True,
            max_video_seconds=300,
            max_video_bytes=MAX_VIDEO_TOOL_INPUT_BYTES,
        )
    raise AIProviderError("不支持的视频后处理服务提供方")


def merge_declared_video_tool_capabilities(
    static: VideoToolCapabilities,
    declared: dict | None,
) -> VideoToolCapabilities:
    """合并远端 GET /v1/videos/capabilities 声明；畸形字段安全回退静态默认能力。"""
    if not isinstance(declared, dict):
        return static
    ops: list[VideoToolOperation] = []
    upscale_resolutions = static.upscale_resolutions
    supports_fidelity = static.supports_fidelity
    upscale_raw = declared.get("upscale")
    if isinstance(upscale_raw, dict):
        ops.append("upscale")
        raw_res = upscale_raw.get("resolutions")
        if isinstance(raw_res, list):
            parsed_res = tuple(
                item for item in raw_res if isinstance(item, str) and item in VIDEO_TOOL_RESOLUTIONS
            )
            if parsed_res:
                upscale_resolutions = parsed_res  # type: ignore[assignment]
        if isinstance(upscale_raw.get("fidelity"), bool):
            supports_fidelity = upscale_raw["fidelity"]
    interpolate_fps = static.interpolate_fps
    interp_raw = declared.get("interpolate")
    if isinstance(interp_raw, dict):
        ops.append("interpolate")
        raw_fps = interp_raw.get("fps")
        if isinstance(raw_fps, list):
            parsed_fps = tuple(
                item for item in raw_fps if type(item) is int and item in VIDEO_TOOL_INTERPOLATE_FPS
            )
            if parsed_fps:
                interpolate_fps = parsed_fps
    effective_ops: tuple[VideoToolOperation, ...] = tuple(ops) if ops else static.operations
    transport = static.input_transport
    raw_transport = declared.get("input_transport")
    if raw_transport in ("signed_url", "multipart_upload", "auto"):
        transport = raw_transport
    can_cancel = declared.get("can_cancel") if isinstance(declared.get("can_cancel"), bool) else static.can_cancel
    max_seconds = static.max_video_seconds
    raw_max_sec = declared.get("max_video_seconds")
    if type(raw_max_sec) is int and 1 <= raw_max_sec <= MAX_VIDEO_SECONDS:
        max_seconds = raw_max_sec
    return VideoToolCapabilities(
        operations=effective_ops,
        upscale_resolutions=upscale_resolutions,
        interpolate_fps=interpolate_fps,
        supports_fidelity=supports_fidelity,
        input_transport=transport,
        can_cancel=can_cancel,
        max_video_seconds=max_seconds,
        max_video_bytes=static.max_video_bytes,
    )


def resolution_thresholds(target_resolution: VideoToolResolution) -> tuple[int, int]:
    """目标档位的长/短边最低验收阈值（允许约 90% 宽高比容差）。"""
    if target_resolution == "4k":
        return 3600, 2000
    return 1800, 1000


def resolution_meets_target(width: int, height: int, target_resolution: VideoToolResolution) -> bool:
    if width <= 0 or height <= 0:
        return False
    long_edge = max(width, height)
    short_edge = min(width, height)
    min_long, min_short = resolution_thresholds(target_resolution)
    return long_edge >= min_long or short_edge >= min_short


def verify_enhanced_video_metrics(
    operation: VideoToolOperation,
    *,
    source_width: int,
    source_height: int,
    source_fps: float,
    out_width: int,
    out_height: int,
    out_fps: float,
    target_resolution: VideoToolResolution | None = None,
    target_fps: int | None = None,
) -> None:
    """FFprobe 真实性复核：严防假超分（未放大或未达档位）与假插帧（未提升帧率）。"""
    if operation == "upscale":
        if target_resolution not in VIDEO_TOOL_RESOLUTIONS:
            raise AIProviderError("缺少有效的超分目标分辨率")
        src_long, src_short = max(source_width, source_height), min(source_width, source_height)
        out_long, out_short = max(out_width, out_height), min(out_width, out_height)
        if (
            out_long < src_long
            or out_short < src_short
            or (out_long <= src_long and out_short <= src_short)
            or not resolution_meets_target(out_width, out_height, target_resolution)
        ):
            raise AIProviderError(
                f"视频超分输出结果分辨率（{out_width}×{out_height}）未严格高于源视频"
                f"（{source_width}×{source_height}）或未达到 {target_resolution.upper()} 档位要求，已拒绝冒充成功"
            )
        return
    if operation == "interpolate":
        expected = target_fps or 60
        min_fps = max(float(source_fps) + 1.0, float(expected) - 5.0)
        if out_fps < min_fps:
            raise AIProviderError(
                f"视频插帧输出结果帧率（{out_fps:.1f}fps）未达到目标 {expected}fps 要求"
                f"（源视频 {source_fps:.1f}fps），已拒绝冒充成功"
            )
        return
    raise AIProviderError("不支持的视频后处理操作")

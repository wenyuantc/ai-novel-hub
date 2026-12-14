"""图像后处理（专有抠图 / AI 超分）共用部分：能力规划、图片解码规整编码与安全 HTTP 收发。

平台约定：
- 超分目标尺寸 = 源图 × 倍率，长边上限 4096px；超限按比例收敛并记录实际倍率；
- 专有路径不做向上插值冒充 AI 放大：原生输出不足目标像素 90% 即在受理阶段拒收或运行时失败；
- 抠图结果必须带透明通道且与源图同尺寸；
- 编码：带透明通道 → PNG；否则先 PNG，超过 10MB 改 WebP(quality 92)，仍超限明确失败。
"""

from __future__ import annotations

import base64
import binascii
import json
import math
from collections.abc import Mapping
from dataclasses import dataclass
from io import BytesIO

import httpx
from PIL import Image, ImageChops, UnidentifiedImageError

from app.ai.images import MAX_COVER_BYTES, sniff_image
from app.ai.providers.base import (
    AIProviderError,
    GeneratedImage,
    ImageCapabilityError,
    ImageInput,
    ImageToolCapabilities,
    ImageToolOperation,
    ProcessedImage,
)
from app.ai.providers.dispatch_hooks import model_client_event_hooks
from app.ai.providers.private_http import guard_target
from app.ai.providers.video.base import http_url

MAX_OUTPUT_LONG_EDGE = 4096
MAX_RESULT_BYTES = MAX_COVER_BYTES
# 原生结果在规整与重新编码前允许更大（4 倍超分的 PNG 常超过 10MB），但仍严格限额防止耗尽内存。
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
MAX_DECODE_PIXELS = 80_000_000
MAX_SOURCE_SIDE = 16384
NATIVE_OUTPUT_TOLERANCE = 0.9
WEBP_FALLBACK_QUALITY = 92
_ERROR_BODY_BYTES = 64 * 1024
_BLOCK_SIZE = 64 * 1024
_IMAGE_RESPONSE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "application/octet-stream"})
_OPERATION_LABELS = {"remove_bg": "抠图", "upscale": "超分", "segment": "智能选区分割"}
_GRAYSCALE_CHANNEL_TOLERANCE = 8


@dataclass(frozen=True)
class ImageToolPlan:
    """一次图像后处理的确定性规划：受理时用于能力校验，执行时由适配器按同一规则复算。"""

    operation: ImageToolOperation
    source_width: int
    source_height: int
    input_width: int
    input_height: int
    target_width: int
    target_height: int
    expected_native_width: int
    expected_native_height: int
    scale: int | None = None
    fidelity: float | None = None
    exact_output: bool = True

    @property
    def input_downscaled(self) -> bool:
        return (self.input_width, self.input_height) != (self.source_width, self.source_height)

    @property
    def effective_scale(self) -> float | None:
        if self.operation != "upscale":
            return None
        return round(max(self.target_width / self.source_width, self.target_height / self.source_height), 4)


def upscale_target_size(
    width: int, height: int, scale: int, *, max_long_edge: int = MAX_OUTPUT_LONG_EDGE,
) -> tuple[int, int]:
    """源图 × 倍率，长边不超过上限；超限时按比例收敛（不改变宽高比）。"""
    if width < 1 or height < 1 or scale < 1:
        raise ImageCapabilityError("源图尺寸或倍率无效")
    factor = min(float(scale), max_long_edge / max(width, height))
    return max(1, round(width * factor)), max(1, round(height * factor))


def _fit_within(width: int, height: int, *, max_pixels: int | None, max_side: int | None) -> tuple[int, int]:
    factor = 1.0
    if max_pixels is not None and width * height > max_pixels:
        factor = min(factor, math.sqrt(max_pixels / (width * height)))
    if max_side is not None and max(width, height) > max_side:
        factor = min(factor, max_side / max(width, height))
    if factor >= 1.0:
        return width, height
    fitted_w, fitted_h = max(1, math.floor(width * factor)), max(1, math.floor(height * factor))
    # 浮点舍入可能仍超出一像素，逐步收紧直到满足上限。
    while (max_pixels is not None and fitted_w * fitted_h > max_pixels) or (
        max_side is not None and max(fitted_w, fitted_h) > max_side
    ):
        fitted_w, fitted_h = max(1, fitted_w - 1), max(1, fitted_h - 1)
    return fitted_w, fitted_h


def _megapixels(pixels: int) -> str:
    return f"{pixels / 1_000_000:.1f}".rstrip("0").rstrip(".")


def plan_image_tool(
    capabilities: ImageToolCapabilities,
    operation: str,
    *,
    width: int,
    height: int,
    scale: int | None = None,
    fidelity: float | None = None,
) -> ImageToolPlan:
    """按能力声明规划一次处理；任何无法满足的选项都抛 ImageCapabilityError（可直接展示，不含厂商私有信息）。"""
    if (type(width) is not int or type(height) is not int or not 1 <= width <= MAX_SOURCE_SIDE
            or not 1 <= height <= MAX_SOURCE_SIDE or width * height > MAX_DECODE_PIXELS):
        raise ImageCapabilityError("源图尺寸无效或过大，无法进行图像后处理")
    if operation not in ("remove_bg", "upscale", "segment"):
        raise ImageCapabilityError("不支持的图像后处理操作")
    label = _OPERATION_LABELS[operation]
    if operation not in capabilities.operations:
        if operation == "segment":
            raise ImageCapabilityError("所选图像后处理模型不支持智能选区分割，请更换支持 segment 能力的服务")
        raise ImageCapabilityError(f"所选图像后处理模型不支持{label}，请更换模型或改用图片生成模型重绘")
    if operation in ("remove_bg", "segment"):
        if scale is not None or fidelity is not None:
            raise ImageCapabilityError(f"{label}不支持倍率或保真度参数")
        if (min(width, height) < capabilities.remove_bg_min_input_side
                or width * height < capabilities.remove_bg_min_input_pixels):
            raise ImageCapabilityError(
                f"源图过小（每边至少 {capabilities.remove_bg_min_input_side} 像素），该服务无法{label}"
            )
        input_w, input_h = _fit_within(width, height, max_pixels=capabilities.remove_bg_max_input_pixels, max_side=None)
        return ImageToolPlan(
            operation=operation, source_width=width, source_height=height, input_width=input_w,
            input_height=input_h, target_width=width, target_height=height,
            expected_native_width=input_w, expected_native_height=input_h,
            exact_output=True if operation == "segment" else capabilities.exact_output,
        )

    if type(scale) is not int or scale not in (2, 4):
        raise ImageCapabilityError("超分倍率须为 2 或 4")
    if scale not in capabilities.scales:
        raise ImageCapabilityError(f"所选图像后处理模型不支持 {scale} 倍超分")
    if fidelity is not None:
        if isinstance(fidelity, bool) or not isinstance(fidelity, int | float) or not math.isfinite(fidelity) or not (
            0.0 <= float(fidelity) <= 1.0
        ):
            raise ImageCapabilityError("保真度须为 0 至 1 之间的数值")
        if not capabilities.supports_fidelity:
            raise ImageCapabilityError("所选超分模型不支持调节保真度，请将保真度恢复为默认或更换模型")
        fidelity = float(fidelity)
    if min(width, height) < capabilities.min_input_side or width * height < capabilities.min_input_pixels:
        raise ImageCapabilityError(f"源图过小（每边至少 {capabilities.min_input_side} 像素），该服务无法超分")
    max_ratio = capabilities.max_aspect_ratio
    if max_ratio is not None and max(width, height) / min(width, height) > max_ratio:
        raise ImageCapabilityError(
            f"源图宽高比超过 {capabilities.max_aspect_ratio:g}:1，所选超分模型无法处理，请裁剪后重试或更换模型"
        )
    input_w, input_h = _fit_within(
        width, height, max_pixels=capabilities.max_input_pixels, max_side=capabilities.max_input_side,
    )
    if (input_w, input_h) != (width, height) and capabilities.oversize_input == "reject":
        limit = capabilities.max_input_pixels
        hint = f"（约 {_megapixels(limit)}MP）" if limit else ""
        raise ImageCapabilityError(f"源图超过所选超分模型的输入上限{hint}，请先缩小图片或更换模型")
    if min(input_w, input_h) < capabilities.min_input_side:
        raise ImageCapabilityError("源图宽高比过于极端，缩小到服务输入上限后过小，无法超分")
    target_w, target_h = upscale_target_size(width, height, scale, max_long_edge=capabilities.max_output_long_edge)
    if max(target_w, target_h) <= max(width, height):
        raise ImageCapabilityError(
            f"源图长边已达 {capabilities.max_output_long_edge} 像素上限，无法继续放大"
        )
    if capabilities.native_scale is not None:
        native_w, native_h = input_w * capabilities.native_scale, input_h * capabilities.native_scale
    elif capabilities.max_native_output_pixels is not None:
        ratio = math.sqrt(capabilities.max_native_output_pixels / (input_w * input_h))
        native_w, native_h = max(1, math.floor(input_w * ratio)), max(1, math.floor(input_h * ratio))
    else:
        native_w, native_h = round(input_w * scale), round(input_h * scale)
    if native_w * native_h > MAX_DECODE_PIXELS:
        # 原生输出超过解码上限必然在服务计费后失败，受理阶段即拒收（2x 时长边 <4096 的源图不会触发）。
        raise ImageCapabilityError("所选倍率下服务原生输出过大，请改用 2x 或先缩小源图")
    if native_w * native_h < NATIVE_OUTPUT_TOLERANCE * target_w * target_h:
        if capabilities.max_native_output_pixels is not None:
            raise ImageCapabilityError(
                f"所选超分模型最多输出约 {_megapixels(capabilities.max_native_output_pixels)}MP，"
                f"无法达到 {target_w}×{target_h}，请改用 2x 或更换为 fast 等模型"
            )
        raise ImageCapabilityError("所选超分模型的输出尺寸不足以达到目标倍率，请降低倍率或更换模型")
    return ImageToolPlan(
        operation="upscale", source_width=width, source_height=height, input_width=input_w, input_height=input_h,
        target_width=target_w, target_height=target_h, expected_native_width=native_w,
        expected_native_height=native_h, scale=scale, fidelity=fidelity, exact_output=capabilities.exact_output,
    )


def image_size(data: bytes) -> tuple[int, int]:
    """只读文件头取得宽高；格式必须是 PNG / JPEG / WebP。"""
    if not isinstance(data, bytes | bytearray) or sniff_image(bytes(data[:16])) is None:
        raise ImageCapabilityError("源图须为 PNG、JPEG 或 WebP 图片")
    try:
        with Image.open(BytesIO(data)) as image:
            return image.size
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise ImageCapabilityError("源图无法解析，请更换图片") from None


def open_image(data: bytes, *, label: str = "图像后处理服务返回的图片") -> Image.Image:
    """按文件头校验真实格式，先检查像素上限再解码，拒绝 HTML/JSON 伪装与解压炸弹。"""
    if sniff_image(bytes(data[:16])) is None:
        raise AIProviderError(f"{label}不是有效的 PNG、JPEG 或 WebP 图片")
    try:
        image = Image.open(BytesIO(data))
        width, height = image.size
        if width < 1 or height < 1 or width * height > MAX_DECODE_PIXELS:
            image.close()
            raise AIProviderError(f"{label}尺寸无效或过大")
        image.load()
        return image
    except AIProviderError:
        raise
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise AIProviderError(f"{label}无法解析") from None


def has_alpha(image: Image.Image) -> bool:
    return image.mode in ("RGBA", "LA", "PA", "RGBa", "La") or (
        image.mode == "P" and "transparency" in image.info
    )


def source_has_alpha(data: bytes) -> bool:
    """只读文件头判断源图是否带透明通道（PNG tRNS / RGBA、WebP Alpha），不解码像素。"""
    try:
        with Image.open(BytesIO(data)) as image:
            return has_alpha(image)
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise ImageCapabilityError("源图无法解析，请更换图片") from None


def resize_lanczos(image: Image.Image, size: tuple[int, int]) -> Image.Image:
    """Lanczos 缩放；带透明通道时先预乘 Alpha，避免透明区颜色渗入边缘。"""
    if image.size == size:
        return image
    if has_alpha(image):
        return image.convert("RGBA").convert("RGBa").resize(size, Image.Resampling.LANCZOS).convert("RGBA")
    return image.convert("RGB").resize(size, Image.Resampling.LANCZOS)


def encode_output_image(
    image: Image.Image, *, max_bytes: int = MAX_RESULT_BYTES, too_large: str = "处理结果超过 10MB，请改用 2x",
) -> tuple[bytes, str]:
    """带透明通道 → PNG；否则先 PNG，超限改 WebP(quality 92)，仍超限明确失败。"""
    alpha = has_alpha(image)
    converted = image.convert("RGBA" if alpha else "RGB")
    buffer = BytesIO()
    converted.save(buffer, format="PNG")
    if buffer.tell() <= max_bytes:
        return buffer.getvalue(), "image/png"
    if alpha:
        raise AIProviderError(too_large)
    buffer = BytesIO()
    converted.save(buffer, format="WEBP", quality=WEBP_FALLBACK_QUALITY)
    if buffer.tell() <= max_bytes:
        return buffer.getvalue(), "image/webp"
    raise AIProviderError(too_large)


def prepare_input(
    image: ImageInput, plan: ImageToolPlan, *, max_upload_bytes: int | None = None,
) -> tuple[bytes, str]:
    """需要时按规划等比缩小输入；超出上传体积上限时改用 WebP 重新编码。"""
    data, mime = image.data, sniff_image(image.data[:16]) or image.mime_type
    if plan.input_downscaled:
        with open_image(data, label="源图") as source:
            resized = resize_lanczos(source, (plan.input_width, plan.input_height))
            buffer = BytesIO()
            resized.convert("RGBA" if has_alpha(resized) else "RGB").save(buffer, format="PNG")
            data, mime = buffer.getvalue(), "image/png"
    if max_upload_bytes is not None and len(data) > max_upload_bytes:
        with open_image(data, label="源图") as source:
            buffer = BytesIO()
            source.convert("RGBA" if has_alpha(source) else "RGB").save(
                buffer, format="WEBP", quality=WEBP_FALLBACK_QUALITY,
            )
        if buffer.tell() > max_upload_bytes:
            raise AIProviderError("源图超过图像后处理服务的上传大小上限")
        data, mime = buffer.getvalue(), "image/webp"
    return data, mime


def finalize_remove_bg(raw: bytes, plan: ImageToolPlan) -> ProcessedImage:
    """抠图结果必须带透明通道；规整回源图尺寸后编码为 PNG。"""
    with open_image(raw) as result:
        if not has_alpha(result):
            raise AIProviderError("抠图服务未返回透明通道，请检查服务的输出格式（须为 RGBA PNG/WebP）")
        native_w, native_h = result.size
        expected = (plan.expected_native_width, plan.expected_native_height)
        if plan.exact_output and (native_w, native_h) != expected:
            raise AIProviderError(
                f"抠图服务返回的图片尺寸 {native_w}×{native_h} 与输入 {expected[0]}×{expected[1]} 不一致"
            )
        if not plan.exact_output and abs(native_w / native_h - expected[0] / expected[1]) > 0.02 * (
            expected[0] / expected[1]
        ):
            raise AIProviderError("抠图服务返回的图片宽高比与源图不一致")
        normalized = resize_lanczos(result.convert("RGBA"), (plan.target_width, plan.target_height))
        data, mime = encode_output_image(normalized, too_large="抠图结果超过 10MB，无法保存")
    return ProcessedImage(
        data=data, mime_type=mime, width=plan.target_width, height=plan.target_height,
        native_width=native_w, native_height=native_h, input_downscaled=plan.input_downscaled,
    )


def finalize_upscale(raw: bytes, plan: ImageToolPlan) -> ProcessedImage:
    """严格校验（通用协议）或估算（目标像素型服务）原生输出，再 Lanczos 规整到平台目标尺寸。"""
    with open_image(raw) as result:
        native_w, native_h = result.size
        if plan.exact_output:
            if (abs(native_w - plan.expected_native_width) > 1 or abs(native_h - plan.expected_native_height) > 1):
                raise AIProviderError(
                    f"超分服务返回的图片尺寸 {native_w}×{native_h} 与预期 "
                    f"{plan.expected_native_width}×{plan.expected_native_height} 不一致"
                )
        elif native_w * native_h < NATIVE_OUTPUT_TOLERANCE * plan.target_width * plan.target_height:
            raise AIProviderError("超分服务返回的图片尺寸不足，无法达到目标倍率")
        normalized = resize_lanczos(result, (plan.target_width, plan.target_height))
        data, mime = encode_output_image(normalized, too_large="超分结果超过 10MB，请改用 2x")
    return ProcessedImage(
        data=data, mime_type=mime, width=plan.target_width, height=plan.target_height,
        native_width=native_w, native_height=native_h, input_downscaled=plan.input_downscaled,
    )


def extract_binary_segment_mask(result: Image.Image) -> Image.Image:
    """从单通道/灰度/Alpha 蒙版提取硬边 8 位二值 ``L`` 蒙版（255=选中，0=未选），拒收彩色非灰度图与空选区。"""
    if result.mode in ("1", "L"):
        gray = result.convert("L")
    elif result.mode == "LA":
        l_band, a_band = result.getchannel("L"), result.getchannel("A")
        l_lo, l_hi = l_band.getextrema()
        a_lo, a_hi = a_band.getextrema()
        if l_lo != l_hi:
            gray = l_band
        elif a_lo != a_hi:
            gray = a_band
        else:
            gray = ImageChops.multiply(l_band, a_band)
    else:
        alpha_present = has_alpha(result)
        rgba = result.convert("RGBA")
        r_band, g_band, b_band, a_band = rgba.split()
        max_diff = max(
            ImageChops.difference(r_band, g_band).getextrema()[1],
            ImageChops.difference(g_band, b_band).getextrema()[1],
        )
        if max_diff > _GRAYSCALE_CHANNEL_TOLERANCE:
            raise AIProviderError("智能选区服务未返回单通道灰度蒙版")
        r_lo, r_hi = r_band.getextrema()
        a_lo, a_hi = a_band.getextrema()
        if alpha_present and a_lo != a_hi and r_lo == r_hi:
            gray = a_band
        else:
            gray = rgba.convert("L")
    binary = gray.point(lambda value: 255 if value >= 128 else 0, mode="L")
    if binary.getextrema()[1] < 255:
        raise AIProviderError("未识别到有效选区，请调整正负样本点或框选范围后重试")
    return binary


def _encode_mask_png(mask: Image.Image) -> bytes:
    buffer = BytesIO()
    mask.convert("L").save(buffer, format="PNG", optimize=True)
    if buffer.tell() > MAX_RESULT_BYTES:
        raise AIProviderError("智能选区蒙版超过 10MB，无法处理")
    return buffer.getvalue()


def finalize_segment_mask(raw: bytes, plan: ImageToolPlan) -> ProcessedImage:
    """智能选区蒙版校验与规整：严格同尺寸、单通道灰度、二值硬边、非空，编码为 8 位单通道 L PNG。"""
    with open_image(raw, label="智能选区服务返回的蒙版") as result:
        native_w, native_h = result.size
        expected = (plan.expected_native_width, plan.expected_native_height)
        if (native_w, native_h) != expected:
            raise AIProviderError(
                f"智能选区服务返回的蒙版尺寸 {native_w}×{native_h} 与输入 {expected[0]}×{expected[1]} 不一致"
            )
        binary = extract_binary_segment_mask(result)
        if binary.size != (plan.target_width, plan.target_height):
            binary = binary.resize((plan.target_width, plan.target_height), Image.Resampling.NEAREST)
        data = _encode_mask_png(binary)
    return ProcessedImage(
        data=data, mime_type="image/png", width=plan.target_width, height=plan.target_height,
        native_width=native_w, native_height=native_h, input_downscaled=plan.input_downscaled,
    )


def verify_segment_mask_output(image: GeneratedImage, target_size: tuple[int, int]) -> tuple[bytes, bool]:
    """画布侧二次复核（含测试替身）：确认 ≤10MB、精确同尺寸、单通道灰度非空，返回标准 L 模式硬边 PNG。"""
    data = bytes(image.data)
    if len(data) > MAX_RESULT_BYTES:
        raise AIProviderError("智能选区蒙版超过 10MB，无法处理")
    with open_image(data, label="智能选区服务返回的蒙版") as result:
        if result.size != tuple(target_size):
            raise AIProviderError(
                f"智能选区服务返回的蒙版尺寸 {result.size[0]}×{result.size[1]} 与预期 "
                f"{target_size[0]}×{target_size[1]} 不一致"
            )
        encoded = _encode_mask_png(extract_binary_segment_mask(result))
    return encoded, bool(getattr(image, "input_downscaled", False))


def decode_base64_image(value: str, *, max_bytes: int = MAX_DOWNLOAD_BYTES) -> bytes:
    cleaned = value.strip()
    if cleaned.startswith("data:"):
        header, separator, cleaned = cleaned.partition(",")
        if not separator or not header.startswith("data:image/") or not header.endswith(";base64"):
            raise AIProviderError("图像后处理服务返回了无效的 Base64 图片")
    if not cleaned or len(cleaned) > ((max_bytes + 2) // 3) * 4:
        raise AIProviderError("图像后处理结果为空或超过大小限制")
    try:
        raw = base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError):
        raise AIProviderError("图像后处理服务返回了无效的 Base64 图片") from None
    if not raw or len(raw) > max_bytes:
        raise AIProviderError("图像后处理结果为空或超过大小限制")
    return raw


def auth_headers(api_key: str) -> dict[str, str]:
    raw = (api_key or "").strip()
    if not raw or raw.lower() == "none":
        return {}
    return {"Authorization": f"Bearer {raw}"}


def retry_after_seconds(response: httpx.Response, payload: Mapping | None, *, minimum: float) -> float:
    """服务端可通过 Retry-After 头或 retry_after 字段建议轮询间隔；不低于下限且不超过 30 秒。"""
    candidates: list[float] = []
    header = response.headers.get("retry-after", "").strip()
    if header.isascii() and header.isdecimal():
        candidates.append(float(header))
    value = payload.get("retry_after") if isinstance(payload, Mapping) else None
    if isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value):
        candidates.append(float(value))
    suggested = max(candidates) if candidates else minimum
    return min(max(suggested, minimum), max(minimum, 30.0))


class ImageToolHttp:
    """一次后处理操作的 HTTP 收发：禁止跟随重定向、每次请求经 SSRF 校验、流式限额读取、错误不回显厂商响应。"""

    label = "图像后处理服务"
    max_download_bytes = MAX_DOWNLOAD_BYTES
    _transport: httpx.AsyncBaseTransport | None = None

    def __init__(self, api_key: str, base_url: str, timeout: float, *, allow_private: bool) -> None:
        if not math.isfinite(timeout) or not 0 < timeout <= 3600:
            raise AIProviderError("图像后处理等待时间须在 0 至 3600 秒之间")
        self.api_key = api_key or ""
        self.base_url = base_url
        self.timeout = timeout
        self.allow_private = allow_private

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=self.timeout, follow_redirects=False, trust_env=False,
            event_hooks=model_client_event_hooks(), transport=self._transport,
        )

    async def guard(self, url: str) -> None:
        await guard_target(self.base_url, url, api_request=True, allow_private=self.allow_private, label=self.label)

    async def read_limited(self, response: httpx.Response, limit: int) -> bytes:
        length = response.headers.get("content-length", "").strip()
        if length.isascii() and length.isdecimal() and int(length) > limit:
            raise AIProviderError(f"{self.label}的响应超过大小限制")
        body = bytearray()
        async for chunk in response.aiter_bytes(chunk_size=_BLOCK_SIZE):
            body.extend(chunk)
            if len(body) > limit:
                raise AIProviderError(f"{self.label}的响应超过大小限制")
        return bytes(body)

    async def error_code(self, response: httpx.Response) -> str:
        """读取有限的错误体，仅提取用于分类的错误代码；不把原文展示给用户。"""
        try:
            raw = await self.read_limited(response, _ERROR_BODY_BYTES)
        except AIProviderError:
            return ""
        try:
            parsed = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            return ""
        parts: list[str] = []
        if isinstance(parsed, dict):
            error = parsed.get("error")
            if isinstance(error, dict):
                parts.extend(str(error.get(key) or "") for key in ("code", "type"))
            elif isinstance(error, str):
                parts.append(error)
            parts.append(str(parsed.get("name") or ""))
            errors = parsed.get("errors")
            if isinstance(errors, list):
                parts.extend(str(item) for item in errors[:5] if isinstance(item, str))
        return " ".join(parts).lower()

    def status_error(self, operation: str, status: int, code: str = "") -> AIProviderError:
        label = _OPERATION_LABELS.get(operation, "处理")
        if 300 <= status < 400:
            return AIProviderError(f"{self.label}发生重定向，已拒绝，请检查接口地址")
        if status in (401, 403):
            return AIProviderError(f"{self.label}认证失败，请检查密钥与模型权限")
        if status == 402:
            return AIProviderError(f"{self.label}额度不足")
        if status in (404, 405, 501):
            return AIProviderError(f"该服务未实现{label}接口，请确认服务支持通用图像后处理协议")
        if status == 413:
            return AIProviderError("源图超过图像后处理服务的上传大小上限")
        if status == 429 or status >= 500:
            return AIProviderError(f"{self.label}暂时不可用或受到限流，请稍后重试")
        if status in (400, 422):
            if operation == "upscale":
                return AIProviderError("该服务不支持所选超分选项，请调整倍率或保真度后重试")
            if operation == "remove_bg":
                return AIProviderError(f"{self.label}拒绝了抠图请求，请检查图片格式与尺寸")
            if operation == "segment":
                return AIProviderError("智能选区服务拒绝了分割提示参数，请检查点击或框选区域后重试")
        return AIProviderError(f"{self.label}拒绝了请求")

    async def read_image_or_json(self, response: httpx.Response) -> tuple[bytes | None, dict | None]:
        """成功响应：图片二进制直接返回字节；JSON 返回对象；其他类型（HTML 等）拒收。"""
        mime = response.headers.get("content-type", "").partition(";")[0].strip().lower()
        if mime in _IMAGE_RESPONSE_MIMES or mime.startswith("image/"):
            raw = await self.read_limited(response, self.max_download_bytes)
            if not raw:
                raise AIProviderError(f"{self.label}返回了空图片")
            return raw, None
        if mime == "application/json" or mime.endswith("+json") or not mime:
            raw = await self.read_limited(response, self.max_download_bytes * 4 // 3 + 1024 * 1024)
            try:
                payload = json.loads(raw)
            except (ValueError, UnicodeError, RecursionError):
                # 深层嵌套 JSON 会触发 RecursionError，同样按无法读取的响应拒收。
                raise AIProviderError(f"{self.label}返回了无法读取的响应") from None
            if not isinstance(payload, dict):
                raise AIProviderError(f"{self.label}返回了无法读取的响应")
            return None, payload
        raise AIProviderError(f"{self.label}返回了无法读取的响应")

    async def download(self, client: httpx.AsyncClient, url: str) -> bytes:
        """结果地址可能属于第三方 CDN：经 SSRF 校验、不跟随重定向、绝不复制服务鉴权头。"""
        try:
            target = http_url(url)
        except AIProviderError:
            raise AIProviderError(f"{self.label}返回的结果地址无效") from None
        await self.guard(target)
        async with client.stream("GET", target, headers={}) as response:
            if response.is_redirect:
                raise AIProviderError(f"{self.label}的结果地址发生重定向，已拒绝下载")
            if not response.is_success:
                raise AIProviderError(f"{self.label}的结果下载失败（HTTP {response.status_code}）")
            raw = await self.read_limited(response, self.max_download_bytes)
        if not raw:
            raise AIProviderError(f"{self.label}返回了空图片")
        return raw

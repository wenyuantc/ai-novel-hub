"""画布图像精修工坊、3D 导演机位台与电影重打光服务：Inpaint（含羽化）/Outpaint/3D 机位/电影布光/AI 超分/透明抠图。

抠图与超分可选两种引擎：``model`` 由图片生成模型重绘后做 Pillow 后处理（历史行为），``tool`` 调用专有图像后处理
模型（``model_type="image_tool"``）；引擎只作为单次请求参数冻结在任务 ``edit_spec`` 与结果 params 中。
"""

import asyncio
import base64
import math
from collections import deque
from contextlib import aclosing
from io import BytesIO
from typing import Any

from PIL import Image, ImageChops, ImageFilter, ImageStat
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.images import MAX_COVER_BYTES, sniff_image
from app.ai.providers.base import AIProviderError, GeneratedImage, ImageCapabilityError, ImageInput
from app.ai.providers.image_tool import (
    ImageToolPlan,
    encode_output_image,
    has_alpha,
    image_size,
    open_image,
    resize_lanczos,
    upscale_target_size,
    validate_image_tool_capability,
)
from app.ai.providers.image_tool.capabilities import GENERIC_PROVIDERS, stability_model
from app.core.errors import BadRequestError, ConflictError
from app.media import service
from app.models import Task
from app.plugins.drama.canvas_models import DramaCanvasResult
from app.plugins.drama.canvas_schemas import CanvasImageEditOut, CanvasImageEditRequest
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services import canvas_lighting, canvas_models, canvas_refs, canvas_run, videos
from app.services import authorization_service as authz
from app.services import project_access, project_ai_config, task_service
from app.services.task_engine.admission import prepare_task_admission

_MAX_MASK_BYTES = 2 * 1024 * 1024
# 可切换专有图像后处理引擎的精修模式；其余模式（含角色设定表）恒走图片生成模型。
TOOL_ENGINE_MODES = frozenset({"upscale", "remove_bg"})
MAX_FEATHER_PX = 64
# 羽化合成要求模型输出与源图宽高比偏差不超过 4%，否则跳过合成并保留模型输出。
FEATHER_RATIO_TOLERANCE = 0.04
# 向内羽化后保留的重绘权重低于涂抹面积此比例时（细笔触遇大半径），逐级减半羽化半径，避免静默丢失重绘内容。
_FEATHER_MIN_COVERAGE = 0.25

SUPPORTED_ASPECT_RATIOS: dict[str, float] = {
    "1:1": 1.0,
    "16:9": 16.0 / 9.0,
    "9:16": 9.0 / 16.0,
    "4:3": 4.0 / 3.0,
    "3:4": 3.0 / 4.0,
}

_MODE_LABELS = {
    "inpaint": "局部重绘",
    "outpaint": "画幅扩图",
    "camera_angle": "3D机位重拍",
    "upscale": "2x超清放大",
    "remove_bg": "透明抠图",
    "lighting": "电影重打光",
}

_SHOT_SIZE_LABELS = {
    "extreme_wide": "大远景（Extreme Wide Shot，展现宏大环境与空间纵深）",
    "wide": "全景（Wide Shot，完整呈现人物全身与周边环境）",
    "medium": "中景（Medium Shot，腰部以上构图，兼顾神态与动作）",
    "close_up": "近景特写（Close-Up，肩部以上突出表情与情绪张力）",
    "extreme_close_up": "大特写（Extreme Close-Up，聚焦眼神或关键细节）",
}

_FOCAL_LABELS = {
    "24mm": "24mm 广角电影镜头（强透视空间感）",
    "35mm": "35mm 人文叙事电影镜头（自然空间关系）",
    "50mm": "50mm 标准定焦镜头（真实人眼透视）",
    "85mm": "85mm 人像长焦镜头（奶油虚化与压缩景深）",
}


def decode_mask_data_url(mask_data_url: str) -> bytes:
    """解析前端传来的 PNG 蒙版 Data URL 或纯 Base64，并做体积与格式校验。"""
    raw = mask_data_url.strip()
    if "," in raw and raw.lower().startswith("data:"):
        raw = raw.split(",", 1)[1]
    try:
        decoded = base64.b64decode(raw, validate=True)
    except Exception as exc:  # noqa: BLE001
        raise BadRequestError("蒙版图片 Base64 编码无效") from exc
    if not decoded or len(decoded) > _MAX_MASK_BYTES:
        raise BadRequestError("蒙版图片为空或超过 2MB 体积限制")
    try:
        with Image.open(BytesIO(decoded)) as opened:
            img = opened.convert("RGBA")
            if max(img.size) > 1536:
                img.thumbnail((1536, 1536), Image.Resampling.NEAREST)
            buf = BytesIO()
            img.save(buf, format="PNG")
            return buf.getvalue()
    except Exception as exc:  # noqa: BLE001
        raise BadRequestError("无法读取蒙版 PNG 文件") from exc


def validate_and_align_mask(source_bytes: bytes, mask_bytes: bytes) -> tuple[bytes, bytes]:
    """将源图与涂抹蒙版统一为尺寸一致的 RGBA PNG，并验证蒙版存在有效透明重绘区域。"""
    with Image.open(BytesIO(source_bytes)) as src_open:
        src = src_open.convert("RGBA")
        if max(src.size) > 2048:
            src.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
        w, h = src.size

    with Image.open(BytesIO(mask_bytes)) as mask_open:
        mask = mask_open.convert("RGBA")
        if mask.size != (w, h):
            mask = mask.resize((w, h), Image.Resampling.NEAREST)
        alpha_band = mask.getchannel("A")
        min_alpha, _ = alpha_band.getextrema()
        if min_alpha >= 250:
            raise BadRequestError("请先在图片上涂抹需要重绘的区域")

    src_buf = BytesIO()
    mask_buf = BytesIO()
    src.save(src_buf, format="PNG")
    mask.save(mask_buf, format="PNG")
    return src_buf.getvalue(), mask_buf.getvalue()


def prepare_outpaint_canvas(
    source_bytes: bytes,
    *,
    pad_left: float = 0.0,
    pad_right: float = 0.0,
    pad_top: float = 0.0,
    pad_bottom: float = 0.0,
) -> tuple[bytes, bytes]:
    """按四向扩图比例生成透明扩画画布与对应外扩蒙版（原图区 alpha=255 保护，外扩区 alpha=0 重绘）。"""
    if pad_left <= 0 and pad_right <= 0 and pad_top <= 0 and pad_bottom <= 0:
        raise BadRequestError("请至少设置一个方向的扩图比例")
    with Image.open(BytesIO(source_bytes)) as src_open:
        src = src_open.convert("RGBA")
        w, h = src.size
        left_px = int(round(w * pad_left))
        right_px = int(round(w * pad_right))
        top_px = int(round(h * pad_top))
        bottom_px = int(round(h * pad_bottom))
        new_w = w + left_px + right_px
        new_h = h + top_px + bottom_px
        scale = min(1.0, 2048.0 / max(new_w, new_h))
        if scale < 1.0:
            w = max(16, int(round(w * scale)))
            h = max(16, int(round(h * scale)))
            left_px = int(round(left_px * scale))
            right_px = int(round(right_px * scale))
            top_px = int(round(top_px * scale))
            bottom_px = int(round(bottom_px * scale))
            new_w = w + left_px + right_px
            new_h = h + top_px + bottom_px
            src = src.resize((w, h), Image.Resampling.LANCZOS)

        canvas = Image.new("RGBA", (new_w, new_h), (0, 0, 0, 0))
        canvas.paste(src, (left_px, top_px))

        mask = Image.new("RGBA", (new_w, new_h), (0, 0, 0, 0))
        keep_block = Image.new("RGBA", (w, h), (255, 255, 255, 255))
        mask.paste(keep_block, (left_px, top_px))

        c_buf, m_buf = BytesIO(), BytesIO()
        canvas.save(c_buf, format="PNG")
        mask.save(m_buf, format="PNG")
        return c_buf.getvalue(), m_buf.getvalue()


def _describe_yaw(yaw: float) -> str:
    y = ((yaw + 180.0) % 360.0) - 180.0
    if -20 <= y <= 20:
        return f"正面平拍机位（偏航角 {y:+.0f}°）"
    if 20 < y <= 65:
        return f"右前 45° 3/4 侧面机位（偏航角 {y:+.0f}°）"
    if 65 < y <= 115:
        return f"右侧 90° 纯侧拍机位（偏航角 {y:+.0f}°）"
    if 115 < y < 160:
        return f"右后方过肩/侧背机位（偏航角 {y:+.0f}°）"
    if -65 <= y < -20:
        return f"左前 45° 3/4 侧面机位（偏航角 {y:+.0f}°）"
    if -115 <= y < -65:
        return f"左侧 90° 纯侧拍机位（偏航角 {y:+.0f}°）"
    if -160 < y < -115:
        return f"左后方过肩/侧背机位（偏航角 {y:+.0f}°）"
    return f"正背面跟拍机位（偏航角 {y:+.0f}°）"


def _describe_pitch(pitch: float) -> str:
    if pitch <= -22:
        return f"剧烈低角度仰拍（俯仰角 {pitch:+.0f}°，强化人物气场与高耸空间）"
    if pitch <= -8:
        return f"轻度低机位仰拍（俯仰角 {pitch:+.0f}°）"
    if pitch < 10:
        return f"视线齐平机位（俯仰角 {pitch:+.0f}°）"
    if pitch < 30:
        return f"轻度高机位俯拍（俯仰角 {pitch:+.0f}°）"
    return f"高角度鸟瞰俯拍（俯仰角 {pitch:+.0f}°，展现全局站位与调度）"


def infer_aspect_ratio_from_size(width: int, height: int, *, rel_tol: float = 0.04) -> str | None:
    """根据实际像素宽高比匹配标准画幅（误差容忍默认 4%）；非标准画幅返回 None。"""
    if width <= 0 or height <= 0:
        return None
    actual = width / height
    best_key: str | None = None
    best_err = rel_tol + 1.0
    for key, target in SUPPORTED_ASPECT_RATIOS.items():
        err = abs(actual - target) / target
        if err <= rel_tol and err < best_err:
            best_key = key
            best_err = err
    return best_key


def infer_aspect_ratio_from_bytes(image_bytes: bytes, *, rel_tol: float = 0.04) -> tuple[str | None, int, int]:
    """读取图片真实像素尺寸并推断最接近的标准画幅比例。"""
    with Image.open(BytesIO(image_bytes)) as opened:
        w, h = opened.size
    return infer_aspect_ratio_from_size(w, h, rel_tol=rel_tol), w, h


def build_camera_angle_prompt(
    *,
    yaw: float,
    pitch: float,
    shot_size: str,
    focal: str,
    keep_subject: bool = True,
    extra_prompt: str = "",
    lighting: dict[str, Any] | None = None,
) -> str:
    """将 3D 导演机位台参数（及可选叠加的电影布光方案）组装为专业摄影调度提示词。"""
    yaw_desc = _describe_yaw(yaw)
    pitch_desc = _describe_pitch(pitch)
    size_desc = _SHOT_SIZE_LABELS.get(shot_size, _SHOT_SIZE_LABELS["medium"])
    focal_desc = _FOCAL_LABELS.get(focal, _FOCAL_LABELS["50mm"])
    if keep_subject:
        if lighting is not None:
            consistency = (
                "严格保持参考图中人物面容特征、发型、服饰细节、道具以及场景空间结构完全一致，"
                "按目标虚拟摄像机机位重新构图，并严格按照下方电影布光方案重塑画面光影。"
            )
        else:
            consistency = (
                "严格保持参考图中人物面容特征、发型、服饰细节、道具以及场景环境与光影色调完全一致，"
                "仅改变虚拟摄像机的拍摄机位与构图。"
            )
    else:
        consistency = "在保留核心画面风格与场景基调的前提下，按目标机位重新构图拍摄。"
    parts = [
        "【3D 导演机位重拍】",
        consistency,
        f"机位方位：{yaw_desc}；俯仰高度：{pitch_desc}。",
        f"景别构图：{size_desc}；镜头焦段：{focal_desc}。",
    ]
    if lighting is not None:
        parts.append(canvas_lighting.build_lighting_prompt(lighting, relight=False))
    cleaned = extra_prompt.strip()
    if cleaned:
        parts.append(f"导演补充要求：{cleaned}")
    return "\n".join(parts)


def build_edit_prompt(mode: str, user_prompt: str, params: dict[str, Any]) -> str:
    cleaned = user_prompt.strip()
    if mode == "inpaint":
        if not cleaned:
            raise BadRequestError("局部重绘请填写重绘描述词")
        return f"请仅在蒙版透明标记区域内进行局部重绘，严格保持未涂抹区域的构图、主体与光影自然衔接：{cleaned}"
    if mode == "outpaint":
        hint = cleaned or "自然延续原图场景环境、透视线条、光影氛围与材质质感"
        return f"请将原图向透明外扩边缘无缝延展补全画面，保持原图区域像素与风格完全一致：{hint}"
    if mode == "camera_angle":
        return build_camera_angle_prompt(
            yaw=float(params.get("yaw", 0.0)),
            pitch=float(params.get("pitch", 0.0)),
            shot_size=str(params.get("shot_size", "medium")),
            focal=str(params.get("focal", "50mm")),
            keep_subject=bool(params.get("keep_subject", True)),
            extra_prompt=cleaned,
            lighting=params.get("lighting") if isinstance(params.get("lighting"), dict) else None,
        )
    if mode == "lighting":
        lighting = params.get("lighting")
        if not isinstance(lighting, dict):
            raise BadRequestError("电影重打光缺少布光参数")
        return canvas_lighting.build_lighting_prompt(lighting, relight=True, extra_prompt=cleaned)
    if mode == "upscale":
        extra = f"额外增强要求：{cleaned}" if cleaned else ""
        scale = params.get("scale", 2)
        return (
            f"请对参考图片进行 {scale} 倍超清画质重绘放大，{_upscale_fidelity_text(params.get('fidelity'))}，"
            f"显著提升发丝、布料纹理、材质与边缘锐度，消除模糊与压缩伪影。{extra}"
        )
    if mode == "remove_bg":
        extra = f"主体说明：{cleaned}" if cleaned else ""
        return (
            "请精准提取参考图中的核心前景主体，保留完整边缘发丝与服饰细节，"
            f"将所有背景完全替换为纯色单一背景（纯白或透明背景，无地面阴影与杂物），便于无缝透明抠图。{extra}"
        )
    raise BadRequestError("不支持的图像精修模式")


def _upscale_fidelity_text(fidelity: Any) -> str:
    """生成模型引擎的保真度措辞：高保真（含默认）严格忠实原图，低保真允许重绘补充纹理细节。"""
    if fidelity is None or float(fidelity) >= 0.7:
        return "严格忠实保留原图构图、人物面容、服饰与光影"
    if float(fidelity) >= 0.3:
        return "忠实保留原图构图、人物面容与服饰，可适度重绘补充纹理与材质细节"
    return "保留原图构图与主体身份，允许大胆重绘并补充丰富的纹理与细节"


def edit_engine(edit_spec: Any) -> str:
    """读取冻结精修参数中的处理引擎；历史任务缺省为 model。非法组合显式拒收。"""
    if not isinstance(edit_spec, dict):
        return "model"
    engine = edit_spec.get("engine", "model")
    if engine not in ("model", "tool"):
        raise BadRequestError("图像精修处理引擎无效")
    if engine == "tool" and edit_spec.get("mode") not in TOOL_ENGINE_MODES:
        raise BadRequestError("仅超清放大与透明抠图支持图像后处理引擎")
    return engine


def upscale_options(edit_spec: dict[str, Any]) -> tuple[int, float | None]:
    """读取冻结的超分倍率与保真度；历史任务缺省 2 倍、服务默认保真度。"""
    scale = edit_spec.get("scale", 2)
    fidelity = edit_spec.get("fidelity")
    if type(scale) is not int or scale not in (2, 4):
        raise BadRequestError("超分倍率须为 2 或 4")
    if fidelity is not None and (
        type(fidelity) not in (int, float) or not math.isfinite(fidelity) or not 0.0 <= fidelity <= 1.0
    ):
        raise BadRequestError("超分保真度须为 0 至 1 之间的数值")
    return scale, (float(fidelity) if fidelity is not None else None)


def feather_radius(edit_spec: dict[str, Any]) -> int:
    value = edit_spec.get("feather_px", 0)
    if type(value) is not int or not 0 <= value <= MAX_FEATHER_PX:
        raise BadRequestError(f"蒙版羽化半径须为 0 至 {MAX_FEATHER_PX} 像素")
    return value


def source_size(edit_spec: dict[str, Any], *, required: bool) -> tuple[int, int] | None:
    """受理时从源图文件头读取并冻结的宽高；专有引擎必需，生成模型引擎的历史任务可缺省。"""
    width, height = edit_spec.get("source_width"), edit_spec.get("source_height")
    if type(width) is int and type(height) is int and width > 0 and height > 0:
        return width, height
    if required or width is not None or height is not None:
        raise BadRequestError("图像精修参数缺少有效的源图尺寸")
    return None


def _tool_accepts_prompt(provider: str, model: str) -> bool:
    """超分服务是否接收补充描述：通用协议 v1 的 prompt 为可选字段（按协议发送）；Stability 仅 conservative/creative。"""
    if provider in GENERIC_PROVIDERS:
        return True
    return provider == "stability" and stability_model(model) in ("conservative", "creative")


def tool_plan(provider: str, model: str, edit_spec: dict[str, Any]) -> ImageToolPlan:
    """按冻结参数对专有图像后处理模型做显式能力校验（不满足即 400），返回含目标尺寸的规划。

    补充描述同样不允许静默丢弃：抠图不接收描述，不接收描述的超分模型（如 Stability fast）显式拒收。
    """
    mode = str(edit_spec.get("mode") or "")
    width, height = source_size(edit_spec, required=True)
    scale, fidelity = upscale_options(edit_spec) if mode == "upscale" else (None, None)
    plan = validate_image_tool_capability(
        provider, model, mode, width=width, height=height, scale=scale, fidelity=fidelity
    )
    tool_prompt = edit_spec.get("tool_prompt")
    if isinstance(tool_prompt, str) and tool_prompt.strip():
        if mode == "remove_bg":
            raise BadRequestError("专有抠图不使用描述词，请清空后再提交", extra={"code": "image_tool_capability"})
        if not _tool_accepts_prompt(provider, model):
            raise BadRequestError("所选超分模型不支持补充描述", extra={"code": "image_tool_capability"})
    return plan


def edit_result_params(edit_spec: dict[str, Any], plan: ImageToolPlan | None) -> dict[str, Any]:
    """精修结果 params 中的单次请求参数快照（引擎、倍率、保真度、实际倍率、羽化半径），供历史标签与对比使用。"""
    mode = edit_spec.get("mode")
    params: dict[str, Any] = {}
    if mode in TOOL_ENGINE_MODES:
        params["engine"] = edit_engine(edit_spec)
    if mode == "upscale":
        scale, fidelity = upscale_options(edit_spec)
        params["scale"] = scale
        if fidelity is not None:
            params["fidelity"] = fidelity
        if plan is not None:
            params["effective_scale"] = plan.effective_scale
        elif (size := source_size(edit_spec, required=False)) is not None:
            target_w, target_h = upscale_target_size(*size, scale)
            params["effective_scale"] = round(max(target_w / size[0], target_h / size[1]), 4)
    if mode == "inpaint" and (feather := feather_radius(edit_spec)):
        params["feather_px"] = feather
    return params


def postprocess_upscale(source_bytes: bytes, ai_bytes: bytes, scale: int = 2) -> tuple[bytes, str]:
    """生成模型引擎：把重绘输出规整到「源图 × 倍率」（长边 ≤4096），不足 Lanczos 补足、超出收敛。

    带透明通道输出 PNG；否则先 PNG，超过 10MB 改 WebP，仍超限明确失败（AIProviderError）。
    """
    width, height = image_size(source_bytes)
    target = upscale_target_size(width, height, scale)
    with open_image(ai_bytes, label="图片模型返回的放大结果") as result:
        return encode_output_image(resize_lanczos(result, target), too_large="超分结果超过 10MB，请改用 2x")


def verify_tool_output(
    image: GeneratedImage, mode: str, target_size: tuple[int, int]
) -> tuple[bytes, str, dict[str, Any]]:
    """专有引擎结果只复核、不再规整：抠图须带透明通道且与源图同尺寸，超分须等于受理时规划的目标尺寸。"""
    data = bytes(image.data)
    if len(data) > MAX_COVER_BYTES:
        raise AIProviderError("图像后处理结果超过 10MB，无法保存")
    with open_image(data, label="图像后处理服务返回的图片") as result:
        if mode == "remove_bg" and not has_alpha(result):
            raise AIProviderError("抠图服务未返回透明通道，请检查服务的输出格式（须为 RGBA PNG/WebP）")
        size = result.size
    # open_image 已按文件头校验真实格式，此处以嗅探结果为准，不信任服务声明的 MIME。
    mime = sniff_image(data[:16]) or image.mime_type
    if size != tuple(target_size):
        raise AIProviderError(
            f"图像后处理结果尺寸 {size[0]}×{size[1]} 与预期 {target_size[0]}×{target_size[1]} 不一致"
        )
    native_w, native_h = getattr(image, "native_width", None), getattr(image, "native_height", None)
    native = [native_w, native_h] if type(native_w) is int and type(native_h) is int else list(size)
    return data, mime, {"native_size": native, "input_downscaled": bool(getattr(image, "input_downscaled", False))}


def _inward_feather_weight(painted: Image.Image, feather_px: int) -> tuple[Image.Image, int]:
    """向涂抹区内部羽化的合成权重：涂抹区外恒为 0，边界处≈0，向内约 feather_px 处达到 255。

    细笔触遇大半径时向内羽化会吃掉整段笔触；此时逐级减半半径，返回实际生效的半径。
    """
    total = ImageStat.Stat(painted).sum[0]
    half = Image.new("L", painted.size, 127)
    radius = float(feather_px)
    while True:
        blurred = painted.filter(ImageFilter.GaussianBlur(radius / 2))
        # 2·(g − 127) 截断到 [0, 255]：边界（g≈128）≈0，深处（g=255）为 255；再与硬涂抹区相乘保证区外为 0。
        weight = ImageChops.multiply(ImageChops.subtract(blurred, half, scale=0.5), painted)
        if radius <= 1 or ImageStat.Stat(weight).sum[0] >= total * _FEATHER_MIN_COVERAGE:
            return weight, max(1, round(radius))
        radius /= 2


def composite_feathered_inpaint(
    source_bytes: bytes, mask_bytes: bytes, output_bytes: bytes, feather_px: int
) -> tuple[bytes, str, int] | None:
    """局部重绘羽化合成：模型仍收到硬蒙版；返回后按源图尺寸合成，涂抹区外像素与源图逐像素一致。

    返回 ``(图片, MIME, 实际羽化半径)``；模型输出与源图宽高比偏差超过 4% 时返回 None（跳过合成）。
    """
    with open_image(source_bytes, label="源图") as src_open, open_image(
        output_bytes, label="局部重绘结果"
    ) as out_open:
        src_w, src_h = src_open.size
        out_w, out_h = out_open.size
        if abs(out_w / out_h - src_w / src_h) / (src_w / src_h) > FEATHER_RATIO_TOLERANCE:
            return None
        mode = "RGBA" if has_alpha(src_open) else "RGB"
        source = src_open.convert(mode)
        output = resize_lanczos(out_open, (src_w, src_h)).convert(mode)
    with Image.open(BytesIO(mask_bytes)) as mask_open:
        # 前端蒙版涂抹区 alpha=0：反相得到涂抹强度（255=重绘）。最近邻缩放保持与发给模型的蒙版同一涂抹区。
        painted = ImageChops.invert(mask_open.convert("RGBA").getchannel("A"))
    if painted.size != (src_w, src_h):
        painted = painted.resize((src_w, src_h), Image.Resampling.NEAREST)
    weight, radius = _inward_feather_weight(painted, feather_px)
    data, mime = encode_output_image(
        Image.composite(output, source, weight), too_large="局部重绘结果超过 10MB，无法保存"
    )
    return data, mime, radius


def postprocess_remove_bg_alpha(ai_bytes: bytes, *, tolerance: int = 44) -> bytes:
    """若模型未直接返回透明 PNG，则以四角背景色从边界泛洪抠除背景并柔和边缘，输出带 Alpha 通道 PNG。"""
    with Image.open(BytesIO(ai_bytes)) as opened:
        rgba = opened.convert("RGBA")
        w, h = rgba.size
        alpha_hist = rgba.getchannel("A").histogram()
        transparent_pixels = sum(alpha_hist[:240])
        if transparent_pixels >= int(w * h * 0.02):
            buf = BytesIO()
            rgba.save(buf, format="PNG")
            return buf.getvalue()

        px = rgba.load()
        corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
        bg_r = sum(c[0] for c in corners) // 4
        bg_g = sum(c[1] for c in corners) // 4
        bg_b = sum(c[2] for c in corners) // 4

        def _is_bg(x: int, y: int) -> bool:
            r, g, b, _ = px[x, y]
            return abs(r - bg_r) + abs(g - bg_g) + abs(b - bg_b) <= tolerance * 3

        visited = bytearray(w * h)
        removed = bytearray(w * h)
        q: deque[tuple[int, int]] = deque()
        for x in range(w):
            for y in (0, h - 1):
                idx = y * w + x
                if not visited[idx] and _is_bg(x, y):
                    visited[idx] = 1
                    q.append((x, y))
        for y in range(h):
            for x in (0, w - 1):
                idx = y * w + x
                if not visited[idx] and _is_bg(x, y):
                    visited[idx] = 1
                    q.append((x, y))

        while q:
            cx, cy = q.popleft()
            cidx = cy * w + cx
            removed[cidx] = 1
            r, g, b, _ = px[cx, cy]
            px[cx, cy] = (r, g, b, 0)
            for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                if 0 <= nx < w and 0 <= ny < h:
                    nidx = ny * w + nx
                    if not visited[nidx] and _is_bg(nx, ny):
                        visited[nidx] = 1
                        q.append((nx, ny))

        # 对紧邻透明区的 1px 边缘柔和羽化，减少锯齿
        for y in range(1, h - 1):
            row_off = y * w
            for x in range(1, w - 1):
                idx = row_off + x
                if removed[idx]:
                    continue
                if removed[idx - 1] or removed[idx + 1] or removed[idx - w] or removed[idx + w]:
                    r, g, b, a = px[x, y]
                    px[x, y] = (r, g, b, min(a, 176))

        buf = BytesIO()
        rgba.save(buf, format="PNG")
        return buf.getvalue()


def prepare_provider_inputs(
    source_bytes: bytes,
    edit_spec: dict[str, Any],
    *,
    source_mime: str = "image/png",
) -> tuple[tuple[ImageInput, ...], ImageInput | None]:
    """根据精修模式准备传给图片提供方的 references 与可选 mask。"""
    mode = edit_spec["mode"]
    if mode == "inpaint":
        mask_b64 = edit_spec.get("mask_b64")
        if not mask_b64:
            raise BadRequestError("局部重绘缺少涂抹蒙版")
        src_png, mask_png = validate_and_align_mask(source_bytes, base64.b64decode(mask_b64))
        return (ImageInput(src_png, "image/png"),), ImageInput(mask_png, "image/png")
    if mode == "outpaint":
        canvas_png, mask_png = prepare_outpaint_canvas(
            source_bytes,
            pad_left=float(edit_spec.get("pad_left", 0.0)),
            pad_right=float(edit_spec.get("pad_right", 0.0)),
            pad_top=float(edit_spec.get("pad_top", 0.0)),
            pad_bottom=float(edit_spec.get("pad_bottom", 0.0)),
        )
        return (ImageInput(canvas_png, "image/png"),), ImageInput(mask_png, "image/png")
    return (ImageInput(source_bytes, source_mime or "image/png"),), None


async def load_canvas_image_source(
    db: AsyncSession,
    series,
    src,
    result_id: int | None,
) -> tuple[str, int | None, bytes, str]:
    """读取画布图片节点或引用节点的冻结源图字节与真实 MIME（体积 ≤ MAX_COVER_BYTES）。"""
    source_object_id: str | None = None
    from_result_id: int | None = None
    if src.ref_type is not None:
        if result_id is not None:
            raise BadRequestError("引用节点不支持选择画布历史结果")
        refs = await canvas_refs.resolve_nodes(db, series, [src])
        ref = refs.get(src.id)
        if ref is None or ref.deleted or not ref.media_object_id:
            raise BadRequestError("该引用节点尚无可用图片，无法进行精修")
        source_object_id = ref.media_object_id
    else:
        rid = result_id if result_id is not None else src.current_result_id
        if rid is None:
            raise BadRequestError("该图片节点尚无已完成图片，无法进行精修")
        res = await db.get(DramaCanvasResult, rid, populate_existing=True)
        if res is None or res.node_id != src.id or res.status != "ready" or not res.media_object_id:
            raise BadRequestError("所选图片结果未完成，无法进行精修")
        source_object_id = res.media_object_id
        from_result_id = res.id

    src_obj = await videos.require_object(db, series.project_id, source_object_id, "image")
    src_bytes = bytearray()
    async with aclosing(await service.open_range(db, src_obj)) as chunks:
        async for chunk in chunks:
            src_bytes.extend(chunk)
            if len(src_bytes) > MAX_COVER_BYTES:
                raise BadRequestError("源图片体积超限")
    raw = bytes(src_bytes)
    mime = sniff_image(raw[:16]) or src_obj.mime or "image/png"
    return source_object_id, from_result_id, raw, mime


async def start_image_edit(
    db: AsyncSession,
    engine,
    actor_id: int,
    canvas_id: int,
    node_id: str,
    body: CanvasImageEditRequest,
) -> CanvasImageEditOut:
    """只读收集并锁外预检后，通过中央单一受理事务原子创建派生节点/写布光参数并入队图像精修任务。"""
    actor = authz.actor_snapshot(db, actor_id)
    if not isinstance(actor, authz.AuthenticatedActor) or db.new or db.dirty or db.deleted:
        raise ConflictError("原认证身份无法验证", extra={"code": "task_actor_unavailable"})

    # 阶段 1：短只读事务收集源图、静态校验并释放事务，绝不在 create_task 前写库或提交
    series, canvas, src = await canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=True)
    if src.type != "image":
        raise BadRequestError("仅图片节点支持图像精修、电影重打光与导演机位重拍")
    await project_access.require_project(db, actor_id, series.project_id, "ai.use")

    source_object_id, from_result_id, src_bytes, _ = await load_canvas_image_source(
        db, series, src, body.result_id
    )

    output_mode = "new_node" if src.ref_type is not None else body.output_mode
    lighting_dict = body.lighting.model_dump(mode="json") if body.lighting is not None else None
    use_tool = body.engine == "tool"
    edit_spec: dict[str, Any] = {
        "mode": body.mode,
        "source_object_id": source_object_id,
        "from_node_id": src.id,
        "source_media_node_id": src.id,
        "from_result_id": from_result_id,
        "from_ref_type": src.ref_type,
        "from_ref_id": src.ref_id,
        "output_mode": output_mode,
    }
    if body.mode == "inpaint":
        if not body.mask_data_url:
            raise BadRequestError("局部重绘必须上传涂抹蒙版")
        mask_png = await asyncio.to_thread(decode_mask_data_url, body.mask_data_url)
        await asyncio.to_thread(validate_and_align_mask, bytes(src_bytes), mask_png)
        edit_spec["mask_b64"] = base64.b64encode(mask_png).decode("ascii")
    elif body.mode == "outpaint":
        await asyncio.to_thread(
            prepare_outpaint_canvas,
            bytes(src_bytes),
            pad_left=body.pad_left,
            pad_right=body.pad_right,
            pad_top=body.pad_top,
            pad_bottom=body.pad_bottom,
        )
        edit_spec.update(
            pad_left=body.pad_left,
            pad_right=body.pad_right,
            pad_top=body.pad_top,
            pad_bottom=body.pad_bottom,
        )
    elif body.mode == "camera_angle":
        edit_spec.update(
            yaw=body.yaw,
            pitch=body.pitch,
            shot_size=body.shot_size,
            focal=body.focal,
            keep_subject=body.keep_subject,
        )
        if lighting_dict is not None:
            edit_spec["lighting"] = lighting_dict
    elif body.mode == "lighting":
        if lighting_dict is None:
            raise BadRequestError("电影重打光必须提供布光参数")
        edit_spec["lighting"] = lighting_dict
    if body.mode == "inpaint" and body.feather_px > 0:
        edit_spec["feather_px"] = body.feather_px
    if body.mode in TOOL_ENGINE_MODES:
        edit_spec["engine"] = body.engine
    if body.mode == "upscale" or use_tool:
        try:
            src_w, src_h = await asyncio.to_thread(image_size, bytes(src_bytes))
        except ImageCapabilityError as exc:
            raise BadRequestError(str(exc)) from None
        edit_spec.update(source_width=src_w, source_height=src_h)
    if body.mode == "upscale":
        edit_spec["scale"] = body.scale
        if body.fidelity is not None:
            edit_spec["fidelity"] = body.fidelity
        target_w, target_h = upscale_target_size(src_w, src_h, body.scale)
        if max(target_w, target_h) <= max(src_w, src_h):
            raise BadRequestError("源图长边已达 4096 像素上限，无法继续放大")
    if use_tool and body.prompt.strip():
        # 专有服务只接收用户补充描述（如 Stability conservative/creative 的 prompt），不发送模型重绘提示词。
        edit_spec["tool_prompt"] = body.prompt.strip()

    resolved_aspect_ratio: str | None = body.aspect_ratio
    if body.mode == "lighting" and resolved_aspect_ratio is None:
        inferred, src_w, src_h = await asyncio.to_thread(infer_aspect_ratio_from_bytes, bytes(src_bytes))
        if inferred is None:
            raise BadRequestError(
                f"源图片尺寸（{src_w}×{src_h}）不符合标准画幅比例，请在重打光面板中显式选择目标画幅"
            )
        resolved_aspect_ratio = inferred

    prompt = build_edit_prompt(body.mode, body.prompt, edit_spec)
    edit_spec["prompt"] = prompt
    if resolved_aspect_ratio is not None:
        edit_spec["aspect_ratio"] = resolved_aspect_ratio

    has_explicit_model = "ai_config_id" in body.model_fields_set
    if use_tool:
        # 专有图像后处理模型：显式选择 → 画布抠图/超分子槽位 → 账号默认（协作者可回退作者授权模型）。
        # 绝不读取或写回图片节点 settings.ai_config_id，避免把 image_tool 配置固化到图片节点、污染后续普通生成。
        pinned_ai_config_id = None
        ai_config_id = body.ai_config_id if has_explicit_model else None
        if ai_config_id is None:
            ai_config_id = await canvas_models.resolve_canvas_model_id(
                db, canvas.id, actor_id, "image_tool", edit_mode=body.mode
            )
    else:
        pinned_ai_config_id = body.ai_config_id if has_explicit_model else (src.settings or {}).get("ai_config_id")
        ai_config_id = pinned_ai_config_id
        if ai_config_id is None:
            ai_config_id = await canvas_models.resolve_canvas_model_id(db, canvas.id, actor_id, "image")
    mode_label = f"{body.scale}x超清放大" if body.mode == "upscale" else _MODE_LABELS.get(body.mode, "图像精修")
    if body.mode == "lighting" and not body.prompt.strip() and lighting_dict is not None:
        node_summary = canvas_lighting.describe_lighting(lighting_dict)
        edit_spec["new_node_text"] = f"【{mode_label}】{node_summary}"[:4000]
    else:
        edit_spec["new_node_text"] = f"【{mode_label}】{body.prompt.strip()}"[:4000]

    new_node_settings: dict[str, Any] = {}
    if resolved_aspect_ratio is not None:
        new_node_settings["aspect_ratio"] = resolved_aspect_ratio
    if pinned_ai_config_id is not None:
        new_node_settings["ai_config_id"] = pinned_ai_config_id
    if lighting_dict is not None:
        new_node_settings["lighting"] = lighting_dict
    edit_spec["new_node_settings"] = new_node_settings
    apply_node_settings: dict[str, Any] = {}
    if lighting_dict is not None:
        apply_node_settings["lighting"] = lighting_dict
    if has_explicit_model and not use_tool:
        apply_node_settings["ai_config_id"] = body.ai_config_id
    if apply_node_settings:
        edit_spec["apply_node_settings"] = apply_node_settings

    project_id = series.project_id
    series_id = series.id
    src_id = src.id
    await db.rollback()

    # 阶段 2：锁外模型预检、模型×参考图×画幅能力预检与中央受理证明
    params = {
        "project_id": project_id,
        "series_id": series_id,
        "canvas_id": canvas_id,
        "node_id": src_id,
        "node_type": "image",
        "ai_config_id": ai_config_id,
        "expected_config_instance_key": body.expected_config_instance_key,
        "count": 1,
        "edit_spec": edit_spec,
    }
    ctx = engine.ctx
    model = await project_ai_config.preflight_project_model(
        ctx.sessionmaker,
        actor,
        project_id,
        "image_tool" if use_tool else "image",
        config_id=ai_config_id,
        cipher=ctx.cipher,
        allow_private=ctx.settings.allow_private_ai_endpoints,
        for_task_admission=True,
    )
    if (
        body.expected_config_instance_key is not None
        and model.binding.config_instance_key != body.expected_config_instance_key
    ):
        raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
    if use_tool:
        tool_plan(model.config.provider, model.config.model, edit_spec)
    else:
        canvas_run.validate_image_model_capability(
            model.config.provider,
            model.config.model,
            has_references=True,
            has_mask=body.mode in ("inpaint", "outpaint"),
            aspect_ratio=resolved_aspect_ratio,
        )
    proof = await prepare_task_admission(ctx, actor, canvas_run.KIND, params, model_preflight=model)

    # 阶段 3：中央单一受理事务原子创建派生节点/写节点参数并入队
    task_out = await task_service.create_task(db, engine, actor_id, canvas_run.KIND, params, admission=proof)

    # 阶段 4：读取实际目标节点与最新画布快照返回（含完整 task）
    task_row = await db.get(Task, task_out.id)
    target_node_id = (
        task_row.input.get("target_node_id")
        if task_row is not None and isinstance(task_row.input, dict)
        else None
    ) or src_id
    updated_canvas = await canvas_svc.read_canvas(db, actor_id, canvas_id)
    return CanvasImageEditOut(
        node_id=target_node_id,
        task_id=task_out.id,
        task_key=task_out.task_key,
        mode=body.mode,
        task=task_out,
        canvas=updated_canvas,
    )

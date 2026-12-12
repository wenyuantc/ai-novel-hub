"""首帧运动轨迹笔刷：三次贝塞尔弧长均匀采样与二值 PNG 蒙版光栅化（与前端 motionBrush.ts 共享黄金公式）。"""

from __future__ import annotations

import base64
import math
from collections.abc import Sequence
from io import BytesIO
from typing import Any

from PIL import Image, ImageDraw

from app.ai.providers.base import AIProviderError, ImageInput

BEZIER_SUBSTEPS = 32
DEFAULT_TRAJECTORY_SAMPLES = 24
MAX_TRAJECTORY_SAMPLES = 77
MAX_RASTER_EDGE = 8192
MAX_RASTER_PIXELS = 67_108_864


def _round_half_up(value: float) -> int:
    """与 JavaScript Math.round 对非负数保持完全一致的四舍五入（避免 Python 银行家舍入分歧）。"""
    return int(math.floor(value + 0.5))


def _clamp01(value: float) -> float:
    if value < 0.0:
        return 0.0
    if value > 1.0:
        return 1.0
    return value


def _cubic_bezier(
    p0: tuple[float, float],
    c1: tuple[float, float],
    c2: tuple[float, float],
    p1: tuple[float, float],
    t: float,
) -> tuple[float, float]:
    mt = 1.0 - t
    mt2 = mt * mt
    t2 = t * t
    w0 = mt2 * mt
    w1 = 3.0 * mt2 * t
    w2 = 3.0 * mt * t2
    w3 = t2 * t
    return (
        w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p1[0],
        w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p1[1],
    )


def sample_bezier_normalized(
    trajectory: Sequence[dict[str, Any]],
    *,
    num_samples: int = DEFAULT_TRAJECTORY_SAMPLES,
) -> list[tuple[float, float]]:
    """按分段弦长近似弧长对三次贝塞尔路径做均匀重采样，返回 [0, 1] 归一化点列。"""
    if len(trajectory) < 2:
        raise AIProviderError("运动轨迹至少需要 2 个控制点")
    n = max(2, min(MAX_TRAJECTORY_SAMPLES, int(num_samples)))

    dense: list[tuple[float, float]] = []
    for idx in range(len(trajectory) - 1):
        pt0 = trajectory[idx]
        pt1 = trajectory[idx + 1]
        p0 = (_clamp01(float(pt0["x"])), _clamp01(float(pt0["y"])))
        p1 = (_clamp01(float(pt1["x"])), _clamp01(float(pt1["y"])))
        raw_out = pt0.get("cp_out")
        raw_in = pt1.get("cp_in")
        c1 = (_clamp01(float(raw_out[0])), _clamp01(float(raw_out[1]))) if raw_out is not None else p0
        c2 = (_clamp01(float(raw_in[0])), _clamp01(float(raw_in[1]))) if raw_in is not None else p1
        start_k = 0 if idx == 0 else 1
        for k in range(start_k, BEZIER_SUBSTEPS + 1):
            t = k / BEZIER_SUBSTEPS
            bx, by = _cubic_bezier(p0, c1, c2, p1, t)
            dense.append((_clamp01(bx), _clamp01(by)))

    cum: list[float] = [0.0]
    for i in range(1, len(dense)):
        dx = dense[i][0] - dense[i - 1][0]
        dy = dense[i][1] - dense[i - 1][1]
        cum.append(cum[-1] + math.hypot(dx, dy))

    total_len = cum[-1]
    if total_len <= 1e-9:
        return [dense[0], dense[-1]]

    sampled: list[tuple[float, float]] = [dense[0]]
    seg = 0
    last_idx = len(dense) - 1
    for i in range(1, n - 1):
        target = total_len * i / (n - 1)
        while seg < last_idx - 1 and cum[seg + 1] < target:
            seg += 1
        seg_len = cum[seg + 1] - cum[seg]
        if seg_len <= 1e-12:
            sampled.append(dense[seg])
        else:
            frac = (target - cum[seg]) / seg_len
            x = dense[seg][0] + (dense[seg + 1][0] - dense[seg][0]) * frac
            y = dense[seg][1] + (dense[seg + 1][1] - dense[seg][1]) * frac
            sampled.append((_clamp01(x), _clamp01(y)))
    sampled.append(dense[-1])
    return sampled


def sample_bezier_pixels(
    trajectory: Sequence[dict[str, Any]],
    width: int,
    height: int,
    *,
    num_samples: int = DEFAULT_TRAJECTORY_SAMPLES,
) -> list[dict[str, int]]:
    """将贝塞尔曲线采样并映射至首帧像素坐标系 [0, width-1] × [0, height-1]，去重相邻重合点。"""
    if width < 2 or height < 2:
        raise AIProviderError("首帧图片尺寸过小，无法计算运动笔刷轨迹")
    norm_pts = sample_bezier_normalized(trajectory, num_samples=num_samples)
    max_x = width - 1
    max_y = height - 1
    pixels: list[dict[str, int]] = []
    for nx, ny in norm_pts:
        px = min(max_x, max(0, _round_half_up(nx * max_x)))
        py = min(max_y, max(0, _round_half_up(ny * max_y)))
        if not pixels or pixels[-1]["x"] != px or pixels[-1]["y"] != py:
            pixels.append({"x": px, "y": py})
    if len(pixels) == 1:
        # 至少保留首尾两点，满足协议最小轨迹长度
        pixels.append(dict(pixels[0]))
    return pixels


def read_safe_image_size(image_bytes: bytes) -> tuple[int, int]:
    """安全读取首帧自然宽高并防护解压炸弹。"""
    try:
        with Image.open(BytesIO(image_bytes)) as img:
            width, height = img.size
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise AIProviderError("无法读取首帧图片尺寸，不能生成运动笔刷蒙版") from exc
    if (
        width < 2
        or height < 2
        or width > MAX_RASTER_EDGE
        or height > MAX_RASTER_EDGE
        or width * height > MAX_RASTER_PIXELS
    ):
        raise AIProviderError(f"首帧图片尺寸超出运动笔刷光栅化安全范围（最大 {MAX_RASTER_EDGE}×{MAX_RASTER_EDGE}）")
    return width, height


def rasterize_strokes_png_b64(
    strokes: Sequence[dict[str, Any]],
    width: int,
    height: int,
) -> tuple[str, int]:
    """将归一化笔刷路径光栅化为同分辨率黑白二值 PNG（白=有效区，黑=背景），返回 (base64, 白色像素数)。"""
    canvas = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(canvas)
    min_dim = min(width, height)
    max_x = width - 1
    max_y = height - 1

    for stroke in strokes:
        radius_norm = float(stroke.get("radius", 0.04))
        pts = stroke.get("points") or []
        if not pts:
            continue
        r_px = max(1, _round_half_up(radius_norm * min_dim))
        px_pts = [
            (
                min(max_x, max(0, _round_half_up(_clamp01(float(p[0])) * max_x))),
                min(max_y, max(0, _round_half_up(_clamp01(float(p[1])) * max_y))),
            )
            for p in pts
        ]
        for x, y in px_pts:
            draw.ellipse((x - r_px, y - r_px, x + r_px, y + r_px), fill=255)
        for i in range(1, len(px_pts)):
            draw.line((px_pts[i - 1], px_pts[i]), fill=255, width=r_px * 2 + 1)

    nonzero = sum(canvas.histogram()[1:])
    buf = BytesIO()
    canvas.save(buf, format="PNG", optimize=True)
    return base64.b64encode(buf.getvalue()).decode("ascii"), nonzero


def compile_kling_motion_brush(
    motion_brush: dict[str, Any],
    first_frame: ImageInput,
    *,
    num_samples: int = DEFAULT_TRAJECTORY_SAMPLES,
) -> tuple[list[dict[str, Any]], str | None]:
    """将节点归一化 motion_brush 编译为可灵 image2video 的 dynamic_masks 与可选 static_mask。"""
    regions = motion_brush.get("regions") if isinstance(motion_brush, dict) else None
    if not isinstance(regions, list) or not (1 <= len(regions) <= 6):
        raise AIProviderError("运动笔刷至少需要 1 组、至多 6 组有效运动主体区域")

    width, height = read_safe_image_size(first_frame.data)
    dynamic_masks: list[dict[str, Any]] = []
    for idx, region in enumerate(regions, start=1):
        if not isinstance(region, dict):
            raise AIProviderError(f"第 {idx} 组运动笔刷数据无效")
        strokes = region.get("mask_strokes")
        trajectory = region.get("trajectory")
        if not isinstance(strokes, list) or not strokes:
            raise AIProviderError(f"第 {idx} 组运动区域缺少涂抹选区")
        if not isinstance(trajectory, list) or len(trajectory) < 2:
            raise AIProviderError(f"第 {idx} 组运动区域至少需要 2 个轨迹控制点")
        mask_b64, nonzero = rasterize_strokes_png_b64(strokes, width, height)
        if nonzero <= 0:
            raise AIProviderError(f"第 {idx} 组运动区域蒙版为空，请重新涂抹主体区域")
        trajectories = sample_bezier_pixels(trajectory, width, height, num_samples=num_samples)
        dynamic_masks.append({"mask": mask_b64, "trajectories": trajectories})

    static_mask_b64: str | None = None
    static_strokes = motion_brush.get("static_strokes") if isinstance(motion_brush, dict) else None
    if isinstance(static_strokes, list) and static_strokes:
        b64, nonzero = rasterize_strokes_png_b64(static_strokes, width, height)
        if nonzero > 0:
            static_mask_b64 = b64
    return dynamic_masks, static_mask_b64

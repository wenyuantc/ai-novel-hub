"""短剧画布专业电影布光引擎：5 套经典布光预设、中文摘要与中英文摄影重打光/生图提示词构建。"""

from __future__ import annotations

from typing import Any

from app.plugins.drama.canvas_schemas import CanvasLightingSettings

# 5 套内置电影经典布光预设（与前端 lighting.ts 同源对齐）
LIGHTING_PRESETS: dict[str, dict[str, Any]] = {
    "rembrandt": {
        "label": "伦勃朗光",
        "description": "45° 高位暖侧光在暗面眼下形成经典三角受光区，塑造厚重电影立体感",
        "preset": "rembrandt",
        "contrast_ratio": "4:1",
        "ambient_kelvin": 5000,
        "key": {"enabled": True, "azimuth": 45.0, "elevation": 45.0, "intensity": 90, "kelvin": 4200, "gel": "none"},
        "fill": {"enabled": True, "azimuth": -55.0, "elevation": 15.0, "intensity": 25, "kelvin": 5600, "gel": "none"},
        "rim": {"enabled": True, "azimuth": -145.0, "elevation": 40.0, "intensity": 35, "kelvin": 5200, "gel": "none"},
        "keep_subject": True,
    },
    "butterfly": {
        "label": "蝴蝶光",
        "description": "正前上方主光配合正下柔光板补光，鼻下呈蝴蝶形柔和阴影，突出人物精致五官",
        "preset": "butterfly",
        "contrast_ratio": "2:1",
        "ambient_kelvin": 5400,
        "key": {"enabled": True, "azimuth": 0.0, "elevation": 55.0, "intensity": 90, "kelvin": 5200, "gel": "none"},
        "fill": {"enabled": True, "azimuth": 0.0, "elevation": -15.0, "intensity": 50, "kelvin": 5400, "gel": "none"},
        "rim": {"enabled": True, "azimuth": 180.0, "elevation": 45.0, "intensity": 45, "kelvin": 5600, "gel": "none"},
        "keep_subject": True,
    },
    "cyber_neon": {
        "label": "赛博双色霓虹",
        "description": "右侧洋红霓虹主光叠加左侧冷青蓝轮廓光，打造高对比赛博朋克都市夜景氛围",
        "preset": "cyber_neon",
        "contrast_ratio": "8:1",
        "ambient_kelvin": 7200,
        "key": {"enabled": True, "azimuth": 70.0, "elevation": 20.0, "intensity": 90, "kelvin": 3200, "gel": "magenta"},
        "fill": {
            "enabled": True,
            "azimuth": -45.0,
            "elevation": 0.0,
            "intensity": 20,
            "kelvin": 7600,
            "gel": "cool_blue",
        },
        "rim": {"enabled": True, "azimuth": -115.0, "elevation": 30.0, "intensity": 95, "kelvin": 8000, "gel": "cyan"},
        "keep_subject": True,
    },
    "golden_hour": {
        "label": "黄金时刻逆光",
        "description": "低角度暖金逆光勾勒发丝与肩部边缘光晕，温柔暖调贯穿画面",
        "preset": "golden_hour",
        "contrast_ratio": "4:1",
        "ambient_kelvin": 3800,
        "key": {"enabled": True, "azimuth": 35.0, "elevation": 20.0, "intensity": 75, "kelvin": 3200, "gel": "none"},
        "fill": {"enabled": True, "azimuth": -40.0, "elevation": 10.0, "intensity": 40, "kelvin": 4800, "gel": "none"},
        "rim": {
            "enabled": True,
            "azimuth": -150.0,
            "elevation": 18.0,
            "intensity": 100,
            "kelvin": 2800,
            "gel": "warm_amber",
        },
        "keep_subject": True,
    },
    "low_key": {
        "label": "低调悬疑",
        "description": "单侧强硬侧光关闭补光，辅以冷蓝背侧勾边，保留大面积深邃暗部与悬疑张力",
        "preset": "low_key",
        "contrast_ratio": "16:1",
        "ambient_kelvin": 6800,
        "key": {"enabled": True, "azimuth": 85.0, "elevation": 30.0, "intensity": 95, "kelvin": 5800, "gel": "none"},
        "fill": {"enabled": False, "azimuth": -50.0, "elevation": 15.0, "intensity": 0, "kelvin": 5600, "gel": "none"},
        "rim": {
            "enabled": True,
            "azimuth": -130.0,
            "elevation": 50.0,
            "intensity": 65,
            "kelvin": 7800,
            "gel": "cool_blue",
        },
        "keep_subject": True,
    },
}

_PRESET_LABELS = {
    "rembrandt": "伦勃朗光（Rembrandt Lighting）",
    "butterfly": "蝴蝶光（Butterfly / Paramount Lighting）",
    "cyber_neon": "赛博双色霓虹光（Cyberpunk Dual-Tone Neon Lighting）",
    "golden_hour": "黄金时刻逆光（Golden Hour Backlight）",
    "low_key": "低调悬疑光（Low-Key Chiaroscuro Lighting）",
    "custom": "自定义电影三点布光",
}

_CONTRAST_DESCRIPTIONS = {
    "1:1": "1:1 柔和平光（High-Key Soft Even Lighting，几乎无硬阴影，暗部通透明亮）",
    "2:1": "2:1 自然电影光比（Natural Cinematic Ratio，柔和自然明暗过渡）",
    "4:1": "4:1 经典戏剧光比（Classic Dramatic Ratio，受光面与背光面层次鲜明）",
    "8:1": "8:1 高反差强对比（High-Contrast Dramatic Ratio，亮暗分割锐利、深沉阴影）",
    "16:1": "16:1 极暗低调悬疑光比（Extreme Low-Key Ratio，大面积浓重阴影与锐利边缘高光）",
}

_GEL_DESCRIPTIONS = {
    "none": "",
    "warm_amber": "叠加暖琥珀色电影色纸（Warm Amber Gel）",
    "cool_blue": "叠加冷蓝色电影色纸（Cool Steel Blue Gel）",
    "cyan": "叠加赛博青色霓虹滤片（Cyber Cyan Neon Gel）",
    "magenta": "叠加赛博洋红霓虹滤片（Cyber Magenta Neon Gel）",
    "red": "叠加绯红色戏剧滤片（Crimson Red Dramatic Gel）",
    "emerald": "叠加翡翠绿电影氛围滤片（Emerald Green Cinema Gel）",
}


def _describe_azimuth(azimuth: float) -> str:
    a = ((azimuth + 180.0) % 360.0) - 180.0
    if -20.0 <= a <= 20.0:
        return f"正前方正面方向（方位角 {a:+.0f}°）"
    if 20.0 < a <= 65.0:
        return f"右前 45° 侧顺光方向（方位角 {a:+.0f}°）"
    if 65.0 < a <= 115.0:
        return f"右侧 90° 纯侧光方向（方位角 {a:+.0f}°）"
    if 115.0 < a < 160.0:
        return f"右后方侧逆光方向（方位角 {a:+.0f}°）"
    if -65.0 <= a < -20.0:
        return f"左前 45° 侧顺光方向（方位角 {a:+.0f}°）"
    if -115.0 <= a < -65.0:
        return f"左侧 90° 纯侧光方向（方位角 {a:+.0f}°）"
    if -160.0 < a < -115.0:
        return f"左后方侧逆光方向（方位角 {a:+.0f}°）"
    return f"正后方纯逆光方向（方位角 {a:+.0f}°）"


def _describe_elevation(elevation: float) -> str:
    if elevation <= -10.0:
        return f"低角度底光自下而上照射（俯仰角 {elevation:+.0f}°）"
    if elevation < 15.0:
        return f"视线齐平平光高度（俯仰角 {elevation:+.0f}°）"
    if elevation < 50.0:
        return f"高位斜射电影高度（俯仰角 {elevation:+.0f}°）"
    return f"高顶光自上而下压光（俯仰角 {elevation:+.0f}°）"


def _describe_kelvin(kelvin: int) -> str:
    if kelvin <= 3000:
        return f"深暖橙烛光/钨丝色温（{kelvin}K Warm Tungsten Orange）"
    if kelvin <= 3800:
        return f"暖橙黄金色温（{kelvin}K Warm Amber Orange）"
    if kelvin <= 4800:
        return f"柔和暖白色温（{kelvin}K Soft Warm White）"
    if kelvin <= 6000:
        return f"标准自然日光色温（{kelvin}K Neutral Daylight）"
    if kelvin <= 7000:
        return f"微冷晴空蓝白色温（{kelvin}K Cool Sky Blue-White）"
    return f"冰冷幽蓝色温（{kelvin}K Cold Ice Blue）"


def _normalize_lighting(raw: CanvasLightingSettings | dict[str, Any]) -> CanvasLightingSettings:
    if isinstance(raw, CanvasLightingSettings):
        return raw
    return CanvasLightingSettings.model_validate(raw)


def describe_lighting(raw: CanvasLightingSettings | dict[str, Any]) -> str:
    """将结构化布光参数格式化为简明中文摄影摘要。"""
    cfg = _normalize_lighting(raw)
    preset_short = {
        "rembrandt": "伦勃朗光",
        "butterfly": "蝴蝶光",
        "cyber_neon": "赛博双色霓虹",
        "golden_hour": "黄金时刻逆光",
        "low_key": "低调悬疑",
        "custom": "自定义布光",
    }[cfg.preset]
    active: list[str] = []
    for label, src in (("主光", cfg.key), ("补光", cfg.fill), ("轮廓光", cfg.rim)):
        if not src.enabled or src.intensity <= 0:
            continue
        az = ((src.azimuth + 180.0) % 360.0) - 180.0
        side = (
            "正面"
            if abs(az) <= 20
            else "右侧"
            if 20 < az <= 115
            else "右后"
            if 115 < az < 160
            else "左侧"
            if -115 <= az < -20
            else "左后"
            if -160 < az < -115
            else "正背"
        )
        tone = (
            "暖橙"
            if src.kelvin <= 3800
            else "暖白"
            if src.kelvin <= 4800
            else "日光"
            if src.kelvin <= 6000
            else "冷蓝"
        )
        active.append(f"{side}{tone}{label}({src.kelvin}K/{src.intensity}%)")
    return f"{preset_short} · {' + '.join(active)} · 光比 {cfg.contrast_ratio}"


def build_lighting_prompt(
    raw: CanvasLightingSettings | dict[str, Any],
    *,
    relight: bool = True,
    extra_prompt: str = "",
) -> str:
    """将结构化电影布光参数组装为摄影级重打光或生图光影提示词。"""
    cfg = _normalize_lighting(raw)
    preset_label = _PRESET_LABELS[cfg.preset]
    contrast_desc = _CONTRAST_DESCRIPTIONS[cfg.contrast_ratio]
    ambient_desc = _describe_kelvin(cfg.ambient_kelvin)

    lines: list[str] = []
    if relight:
        lines.append("【电影级重打光 Relight】")
        if cfg.keep_subject:
            lines.append(
                "严格保持参考图中人物的面容五官、发型、表情、姿态、服装细节、景别构图与场景空间结构完全一致，"
                "绝不改变人物身份或画面构图，仅按照以下专业电影布光方案重新塑造受光方向、阴影落点、色温冷暖与高光质感。"
            )
        else:
            lines.append("在保留参考图主体与核心场景构图的前提下，按以下电影布光方案重新渲染整体光影氛围。")
    else:
        lines.append("【电影布光控制】")

    lines.append(f"布光风格：{preset_label}；画面明暗光比：{contrast_desc}；环境基调色温：{ambient_desc}。")

    for role_label, role_en, src in (
        ("主光（Key Light）", "主塑形光源，决定人物面部主要受光面与主投影方向", cfg.key),
        ("补光（Fill Light）", "控制暗部阴影深度与柔化过渡", cfg.fill),
        ("轮廓光（Rim / Back Light）", "勾勒发丝、肩部与人物轮廓边缘高光，分离主体与背景", cfg.rim),
    ):
        if not src.enabled or src.intensity <= 0:
            lines.append(f"- {role_label}：关闭（不额外补射该方向光线，保留自然暗部阴影）。")
            continue
        gel = _GEL_DESCRIPTIONS.get(src.gel, "")
        gel_part = f"，{gel}" if gel else ""
        lines.append(
            f"- {role_label}（{role_en}）：来自{_describe_azimuth(src.azimuth)}，"
            f"{_describe_elevation(src.elevation)}，光强 {src.intensity}%，"
            f"色温{_describe_kelvin(src.kelvin)}{gel_part}。"
        )

    cleaned = extra_prompt.strip()
    if cleaned:
        lines.append(f"摄影指导补充要求：{cleaned}")
    return "\n".join(lines)

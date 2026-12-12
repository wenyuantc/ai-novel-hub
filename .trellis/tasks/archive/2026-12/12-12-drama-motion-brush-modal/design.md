# 子任务 2 技术设计：首帧运动轨迹笔刷弹窗与动态蒙版提交

## 1. 数据结构设计（分辨率无关、轻量且备份友好）

将运动笔刷数据作为纯 JSON 存入 `DramaCanvasNode.settings["motion_brush"]`（而非在节点 settings 中嵌入 Base64 PNG），彻底消除画布 `ops` 膨胀、跨分辨率失真与单书备份体积暴涨问题：

```json
{
  "regions": [
    {
      "id": "r1",
      "color_index": 0,
      "mask_strokes": [
        { "radius": 0.045, "points": [[0.22, 0.41], [0.25, 0.44], [0.29, 0.46]] }
      ],
      "trajectory": [
        { "x": 0.25, "y": 0.44, "cp_out": [0.35, 0.38] },
        { "x": 0.62, "y": 0.36, "cp_in": [0.50, 0.34] }
      ]
    }
  ],
  "static_strokes": [
    { "radius": 0.06, "points": [[0.78, 0.20], [0.85, 0.25]] }
  ]
}
```

### 1.1 严格校验上限（`canvas_schemas.py` & `motionBrush.ts` 双向一致）
- `regions`：长度 `1..6`（匹配可灵 `dynamic_masks` 上限 6），`id` 唯一（1–32 字符），`color_index ∈ {0,1,2,3,4,5}`；
- `mask_strokes`：每组 `1..64` 笔，每笔 `points` `1..256` 点，`radius ∈ [0.005, 0.25]`；
- `trajectory`：每组 `2..16` 个控制点，每个坐标严格为 `[0.0, 1.0]` 有限浮点数（`Field(strict=True, allow_inf_nan=False)`）；
- `static_strokes`：`0..64` 笔；
- 全节点 `motion_brush` 总坐标点数上限 `4000`，防止极端涂抹造成 OOM 或慢渲染。

## 2. 后端光栅化与贝塞尔采样（`backend/app/ai/providers/video/motion_brush.py`）

### 2.1 三次贝塞尔曲线采样算法（跨语言黄金向量锁死）
- 相邻两个路径点 `P0 -> P1`：
  - `C1 = P0.cp_out ?? P0`，`C2 = P1.cp_in ?? P1`；
  - 对每段计算分段弦长累加表，最终整条轨迹均匀重采样为固定点数 `N`（默认 `24` 点，起止点严格保真），满足可灵 API 轨迹点密度要求（单条轨迹 ≤77 点，典型 10–30 点）；
  - 坐标映射：`px = min(width - 1, max(0, round(x * (width - 1))))`，`py = min(height - 1, max(0, round(y * (height - 1))))`；去重连续相同像素点并保证至少保留首尾 2 点。
- 在前后端（`motion_brush.py` 与 `motionBrush.ts`）使用同一套公式并编写黄金测试向量，确保前端光点预览路径与后端发给可灵的像素路径 100% 一致。

### 2.2 蒙版光栅化
- 从首帧 `ImageInput` 解析安全尺寸 `(width, height)`（复用 Pillow `DecompressionBomb` 防护，上限 `8192×8192`）；
- 创建 `Image.new("L", (width, height), 0)`，对每笔 `mask_strokes` 按 `r_px = max(1, round(radius * min(width, height)))` 绘制实心圆端点与等宽连线（`fill=255`）；
- 校验每组蒙版非全黑（至少包含 1 个有效像素），编码为紧凑 1-bit/8-bit PNG Base64 字符串或 `data:image/png;base64,...`（按可灵官方要求：纯 Base64 字符串或 URL；在 `KlingVideo` 适配层统一规范化）。

### 2.3 互斥与能力校验矩阵（`KlingVideo.validate` & `canvas_handler.py`）
- 启用 `motion_brush` 时：
  1. 必须 `cap.supports_motion_brush is True`（否则 400「当前视频模型不支持首帧运动笔刷，请换用支持运动笔刷的可灵模型」）；
  2. 必须连接就绪的 `first_frame` 首帧图（否则 400「使用运动笔刷前请先为视频节点连接首帧图片」）；
  3. 不得同时连接 `last_frame`、`motion_ref` 或 `style_ref`（否则 400 明确指出互斥项）；
  4. 不得同时开启非空 `camera_control`（可灵 `image2video` 官方约束 `camera_control` 与 `dynamic_masks` 互斥；显式提示用户二选一，零静默丢参）。

## 3. 前端组件与状态架构

- 新增纯逻辑模块 `frontend/src/plugins/drama/canvas/motionBrush.ts`：
  - 数据结构深拷贝（`cloneMotionBrushSettings`）、归一化坐标换算、三次贝塞尔采样（与 Python 同公式）、画笔简化（Douglas-Peucker 或最小步距采样防抖，控制点数在安全阈值内）、校验摘要生成。
- 新增懒加载弹窗 `frontend/src/plugins/drama/canvas/CanvasMotionBrushModal.tsx`（及 `CanvasMotionBrushModal.css`）：
  - 在 `CanvasPage.tsx` 中使用 `React.lazy(() => import('./CanvasMotionBrushModal'))` 条件挂载；
  - 渲染分层：底层 `<img>`（读取鉴权媒体 URL）→ 中层 `<canvas>`（高 DPI 缩放渲染各组半透明选区与静止斜纹遮罩）→ 顶层 `<svg>`（贝塞尔曲线、控制柄连线、方向箭头与 `requestAnimationFrame` 循环运动光点预览）；
  - 主题颜色全部读取 `useTheme()` + `palette.ts` 的 `canvasMotionBrush`（含 `regions: [6 colors]`, `staticFill`, `staticStroke`, `handleFill`, `handleStroke`, `playheadDot`），零硬编码色值；
  - 快捷键隔离：弹窗开启期间 `CanvasPage` `keydown` 与 `<CanvasGraph shortcutsBlocked>` 均屏蔽画布级快捷键，弹窗内支持 `Ctrl/Cmd+Z` 撤销局部笔画。
- `model.ts` / `history.ts` / `controller.ts`：在 `cloneNodeSettings` 中调用 `cloneMotionBrushSettings`，确保撤销栈与 409 重放完全隔离。

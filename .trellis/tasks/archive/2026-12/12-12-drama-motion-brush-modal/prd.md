# 子任务 2：首帧运动轨迹笔刷弹窗与动态蒙版提交

> 父任务：[12-12-drama-canvas-v2v-motion-kling](../12-12-drama-canvas-v2v-motion-kling/prd.md) · 显式前置依赖：[子任务 1（12-12-drama-v2v-kling-native）](../12-12-drama-v2v-kling-native/prd.md)

## 1. 目标与用户价值

为支持运动笔刷（Motion Brush）的视频生成模型（首期为可灵 I2V 型号）提供专业级可视化首帧交互绘制弹窗：
- 创作者直接在视频节点的上游首帧图上用笔刷涂抹 1–6 个独立运动主体区域，并为每个主体绘制可调节的三次贝塞尔运动轨迹与可选静止锁定区域（背景不动）；
- 所有区域与轨迹以轻量、分辨率无关的归一化坐标 `[0, 1]` 持久化到节点设置，天然支持 50 步撤销重做、工作流模板复用与单书备份 `v28` 往返；
- 生成提交时由服务端按首帧真实像素分辨率光栅化为二值蒙版并均匀采样轨迹坐标，精准映射至可灵 `dynamic_masks` / `static_mask` 协议；不支持运动笔刷的模型前后端一律显式拦截、保留草稿不丢失。

## 2. 需求清单

### R1. 归一化运动笔刷数据契约与严格校验（零新数据库迁移）
- 扩展视频节点 `CanvasNodeSettings` 新增 `motion_brush: CanvasMotionBrushSettings`：
  - `regions`（1–6 组动态运动主体）：每组含 `id`、`color_index`（`0..5`）、`mask_strokes`（1–64 笔归一化画笔路径，每笔含 `points: [[x, y], ...]` 与 `radius ∈ [0.005, 0.25]`）、`trajectory`（2–16 个贝塞尔路径锚点 `{x, y, cp_in?: [x, y], cp_out?: [x, y]}`）；
  - `static_strokes`（可选，0–64 笔静止锁区涂抹路径，用于固定背景/静止物体）。
- 全部坐标严格校验为 `[0, 1]` 有限浮点数（`Field(strict=True, allow_inf_nan=False)`，拒绝 `bool`/NaN/Inf/越界）；单节点 JSON 总点数设合理上限（如 ≤2000 点），杜绝超大载荷污染画布 `ops` 与备份。
- 复用子任务 1 升级的 `v28` 单书备份（`_migrate_v27_to_v28` 已拒绝 `<28` 旧版夹带 `motion_brush`），零新增 Alembic 迁移。
- 将 `motion_brush` 纳入 `canvas_fingerprint.py`（修改任一区域/轨迹/静止区或替换上游首帧图即标 `is_stale=True`）。

### R2. 后端蒙版光栅化、贝塞尔重采样与可灵协议映射
- 新增纯函数模块 `backend/app/ai/providers/video/motion_brush.py`：
  - 按首帧图片真实 `(width, height)`（经安全内存与尺寸上限校验）将每组 `mask_strokes` 光栅化为黑白二值 PNG（白=运动区域，黑=非区域），将 `static_strokes` 光栅化为 `static_mask` 二值 PNG；
  - 将三次贝塞尔曲线按弧长近似均匀采样为规范化轨迹点列表（如 16–32 点），并按首帧像素宽高转换为整数 `{x, y}` 像素坐标（严格钳制在 `[0, width-1] × [0, height-1]`）。
- 在 `VideoInputs` / `VideoRequest` 新增可选 `motion_brush` 并在 `KlingVideo`（`video/kling.py`）实现校验与提交：
  - 启用 `motion_brush` 时：`validate()` 强制校验模型 `supports_motion_brush == True`、必须存在 `first_frame` 首帧图、且不得与官方互斥项（`last_frame`、`motion_ref`、`style_ref`、`camera_control` 等）同时启用，否则返回明确可读中文 400 错误，零静默丢参；
  - 提交至 `POST /v1/videos/image2video` 时自动附带 `dynamic_masks: [{mask, trajectories}]`（1–6 组）与可选 `static_mask`。
  - 其他不支持 `supports_motion_brush` 的视频厂商（火山 / MiniMax / 万相 / OpenAI 兼容）在 `VideoProvider.validate()` 统一硬拒绝。

### R3. 前端懒加载首帧运动轨迹笔刷弹窗（`CanvasMotionBrushModal.tsx`）
- 独立 `React.lazy` 懒加载分包，静态传递依赖审计证实绝不进入 `index-*.js` 与 `CanvasPage-*.js`。
- **入口与前置检查**：视频节点详情面板与快捷菜单提供「运镜 / 运动笔刷」按钮；若节点未连接就绪的 `first_frame` 首帧图，给出清晰引导（提示先连入首帧图）；查看者可只读查看已绘轨迹（或禁用保存）。
- **交互画板能力**：
  - 底图：按真实比例自适应渲染首帧图片，叠加高清 2D Canvas 蒙版层 + SVG 贝塞尔矢量轨迹层；
  - 工具模式：① **主体区域画笔**（支持新增/切换 1–6 号主体组、调画笔半径、擦除当前组区域）；② **贝塞尔路径工具**（点击添加控制点、拖拽调节入/出控制柄 `cp_in`/`cp_out`、支持直线段与平滑贝塞尔段、带方向箭头与「播放轨迹光点预览」动画）；③ **静止锁定画笔**（半透明网格/纹理标注背景静止区）；
  - 弹窗内局部撤销/重做、删除单组主体、清空全部；
  - 打开弹窗时在 `CanvasPage` 全局 `keydown` 与 `<CanvasGraph shortcutsBlocked>` 双层屏蔽画布快捷键；
  - 所有 6 组主体色、静止区色、路径描边与手柄色全部托管于 `frontend/src/theme/palette.ts`（`canvasMotionBrush`，分浅/暗两套），通过 `noHardcodedColors.test.ts` 零豁免检查。
- **保存与模型不兼容联动**：点击「应用到节点」通过画布 `ops` 写入 `settings.motion_brush`（深拷贝隔离，支持画布 `Ctrl/Cmd+Z` 撤销与 409 重放）；在视频节点卡片与详情区展示「运动笔刷：N 组轨迹（含/不含静止区）」徽标；切换至不支持运动笔刷的模型时保留笔刷数据不丢失，但提示不兼容并提供一键清除与提交拦截。

## 3. 验收标准

1. **端到端绘制与可灵协议载荷验证**：在连入首帧图的视频节点打开 `CanvasMotionBrushModal`，绘制 2 组不同颜色的主体选区 + 三次贝塞尔曲线路径 + 1 处静止锁区并保存；发起可灵 I2V 生成时，后端将归一化笔刷准确光栅化为与首帧同尺寸的黑白 PNG 并生成像素轨迹点，出站 `POST /v1/videos/image2video` JSON 中的 `dynamic_masks`（长度 2）与 `static_mask` 结构完全符合契约。
2. **互斥与能力硬拦截**：同时配置 `motion_brush` 与 `last_frame`（或 `camera_control` / `motion_ref`），或将顶部视频模型切为不支持笔刷的厂商（火山 / OpenAI 兼容等）时，草稿保留但运行被前后端明确 400 阻断，零出站请求。
3. **撤销、409 重放、指纹与备份**：修改笔刷路径后 `is_stale=True`；画布撤销/重做与 409 冲突重放不串改嵌套 `motion_brush`；单书备份 `v28` 导出导入无损保留 `motion_brush`，`<28` 旧版备份夹带被拒。
4. **前端性能与主题红线**：静态依赖审计证实 `CanvasMotionBrushModal` 与绘制算法仅在独立懒加载 chunk 内；`noHardcodedColors.test.ts`、`eslint`、`tsc -b && vite build` 与 Vitest 全绿。

## 4. 不在本子任务范围内

- AI 自动分割选区（如 SAM 点击抠取主体蒙版，属于 TODO #45 后续扩展；本期通过手绘选区画笔完成主体区域标记）。
- 视频后期 AI 超分与插帧提帧率（由子任务 3 交付）。

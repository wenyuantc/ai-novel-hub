# 子任务 2 执行计划：首帧运动轨迹笔刷弹窗与动态蒙版提交

> 前置条件：子任务 1 已合并并通过门禁；启动 `python3 ./.trellis/scripts/task.py start 12-12-drama-motion-brush-modal` 并加载 `trellis-before-dev`。

## 1. 顺序实施清单

### 第一步：Schema、光栅化与可灵协议映射（后端）
- [ ] 在 `backend/app/plugins/drama/canvas_schemas.py` 新增 `CanvasMotionBrushStroke`、`CanvasMotionBrushPoint`、`CanvasMotionBrushRegion`、`CanvasMotionBrushSettings`，并纳入 `CanvasNodeSettings` 视频节点白名单校验。
- [ ] 新增 `backend/app/ai/providers/video/motion_brush.py`：实现三次贝塞尔重采样、像素坐标映射与 Pillow 二值蒙版光栅化（含内存与全黑防护）。
- [ ] 扩展 `backend/app/ai/providers/video/base.py`（`VideoRequest.motion_brush` 与基类 `validate()` 对不支持笔刷厂商的硬拦截）及 `backend/app/ai/video_job_inputs.py`（`VideoInputs.motion_brush` 透传）。
- [ ] 扩展 `backend/app/ai/providers/video/kling.py`：在 `validate()` 校验笔刷与 `first_frame` 必需项及 `last_frame`/`camera_control`/`motion_ref`/`style_ref` 互斥规则；在 `submit()` 将 `motion_brush` 光栅化序列化为 `dynamic_masks` + `static_mask` 发往 `POST /v1/videos/image2video`。
- [ ] 更新 `backend/app/plugins/drama/canvas_handler.py`（透传 `settings.motion_brush` 到 `VideoInputs`）与 `canvas_fingerprint.py`（`_STALE_RELEVANT_SETTINGS` 新增 `"motion_brush"`）。
- [ ] 复核 `backend/app/services/project_transfer/importer.py`（`_migrate_v27_to_v28` 拦截旧版夹带 `motion_brush`）与 `canvas_transfer.py`（`v28` 无损往返校验）。

### 第二步：前端纯逻辑、主题配色与懒加载弹窗
- [ ] 在 `frontend/src/theme/palette.ts` 新增 `CanvasMotionBrushPalette`（浅/暗双套 6 组主体色 + 静止锁区 + 手柄 + 预览光点）。
- [ ] 新增 `frontend/src/plugins/drama/canvas/motionBrush.ts`（深拷贝、贝塞尔采样与 Python 黄金向量一致、笔画点抽稀、校验与摘要）。
- [ ] 更新 `frontend/src/plugins/drama/canvas/{types.ts,model.ts}`：`CanvasNodeSettings.motion_brush` 类型与 `cloneNodeSettings` 深拷贝隔离。
- [ ] 新增懒加载组件 `frontend/src/plugins/drama/canvas/CanvasMotionBrushModal.tsx` 与 `CanvasMotionBrushModal.css`（底图 + 蒙版 Canvas + 贝塞尔 SVG 编辑 + 轨迹光点播放预览 + 局部撤销/重做 + 只读模式）。
- [ ] 在 `CanvasPage.tsx`（条件 `React.lazy` 挂载 + 双层快捷键隔离）、`NodeDetails.tsx`（入口按钮、已绘轨迹徽标、缺首帧图引导、不兼容模型保留草稿告警与一键清除）与 `CanvasNodes.tsx`（笔刷状态徽标）接入。

### 第三步：自动化测试与静态分包审计
- [ ] 后端新增 `backend/tests/test_video_motion_brush.py`（Schema 边界、贝塞尔黄金向量、蒙版光栅化像素校验、可灵 `dynamic_masks`/`static_mask` 载荷合同测试、互斥与非支持厂商硬拦截、画布指纹过期与 `v28` 备份往返）。
- [ ] 前端新增 `frontend/src/plugins/drama/canvas/motionBrush.test.ts`（与后端一致的贝塞尔黄金向量、抽稀、深拷贝隔离、撤销/409 重放、能力不兼容守卫），通过 `noHardcodedColors.test.ts`。
- [ ] 运行 `npm run build` 并对 `frontend/dist/assets/` 执行静态传递依赖审计，确认 `CanvasMotionBrushModal` 零进入 `index-*.js` 与 `CanvasPage-*.js`。

## 2. 验证命令

```bash
cd backend && uv run ruff check .
cd backend && uv run pytest \
  tests/test_video_motion_brush.py \
  tests/test_kling_video_adapter_contract.py \
  tests/test_drama_canvas_v2v_kling.py \
  tests/test_drama_canvas_transfer.py \
  tests/test_project_transfer.py

cd frontend && npm run lint && npm run build && npm test
```

## 3. 风险点与回滚点

- **风险点 1**：Canvas 在高 DPI（`devicePixelRatio`）及图片缩放留白区域下的鼠标坐标换算误差会导致蒙版与轨迹错位，须以首帧图自然宽高盒（`object-fit: contain` 内容矩形）作为唯一归一化坐标系并编写纯函数单测。
- **风险点 2**：前端与后端贝塞尔采样公式不一致会导致预览与出站偏移，须用同一组黄金测试用例双端锁死。
- **回滚点**：本子任务零数据库迁移，直接回退提交即可无损还原。

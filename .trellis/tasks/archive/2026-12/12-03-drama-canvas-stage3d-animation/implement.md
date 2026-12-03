# 实施计划：3D 导演台关键帧时间轴、打斗动画与 AI 对话搭景系统

## 执行顺序与分片清单

### Phase 1：后端 3D 动画引擎、跨语言确定性数值规范、定制搭景与节拍编译器
1. 新增 `backend/app/plugins/drama/services/canvas_stage3d_anim.py`：
   - 定义 `Stage3DAnimation` 全量严格模型、10 套动作片段、6 套运镜预设、2 套动画舞台预设（`sword_clash_anim`、`chase_dodge_anim`）；
   - 实现跨语言零漂移纯函数：`quantize_milli`（精确半偶、零容差）、`expected_frame_count` 与 `sample_frame_timestamps`（纯整数半上公式）、`apply_easing`、`lerp_angle_deg`（正模最短角弧）、边界安全机位投影（保证落在 `[-80, 80]^3`）、`evaluate_stage3d_at_time`、`compute_stage3d_frame_fingerprint`、`compute_stage3d_animation_fingerprint`；
   - 定义 LLM 友好且 Gemini 兼容的声明式 Spec 与显式增量 `patch` 操作模型（`AgentStage3DActorOp` / `AgentStage3DPropOp` / `AgentStage3DCameraOp`、`drama_character_id`、`prop_kind`、`actor_index`，严禁整数 `Literal`）；
   - 实现统一编译入口 `compile_stage3d_design`（支持 `replace` 全量语义站位/景别解算与 `patch` 保 ID 逐字段更新及删对象清轨道）与 `compile_stage3d_choreography`（含同角色重叠节拍校验与单轨 32 帧严格预算检查）。
2. 更新 `backend/app/plugins/drama/services/canvas_stage3d.py`：
   - `Stage3DSettings` 新增可选 `animation` 字段及引用完整性校验，序列化时当 `animation is None` 省略该键以保持旧静态结构洁净；
   - 扩展 `Stage3DPresetKey`、`Stage3DRenderMetaIn`（`time_ms`、`frame_label`）、`is_stage3d_rendered_video`、`build_stage3d_spatial_prompt`（时刻标签）、`summarize_stage3d_for_agent`（含索引与紧凑动画摘要）。

### Phase 2：后端前置上传限额、逐帧校验 FFmpeg MP4 管道、TOCTOU 写锁防线与派生生命周期
3. 更新 `backend/app/plugins/drama/manifest.py`：
   - 在 `upload_limits` 登记 `("POST", "/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render-video", MAX_STAGE3D_VIDEO_BUNDLE_BYTES + MULTIPART_OVERHEAD, ...)`，在 multipart 解析前拦截超大请求。
4. 更新 `backend/app/media/ffmpeg.py`：
   - 新增 `encode_image_sequence_to_mp4(frame_pattern, output_path, *, fps, width, height, settings=None, deadline=120.0)`，调用硬化 `_run`，输出 H.264 `yuv420p` `+faststart` MP4。
5. 更新 `backend/app/plugins/drama/services/canvas_media.py` 与 `backend/app/plugins/drama/api/canvas.py`：
   - 扩展 `save_stage3d_render` 支持 `time_ms`/`frame_label` 时刻求值指纹；
   - 实现 `parse_s3df_frame_bundle`（校验头部、帧数、**逐帧** Pillow 尺寸/像素数/完整性、单帧 ≤ 2MB、同编码格式、零尾随数据）；
   - 实现 `save_stage3d_video_render`（阶段 A 短读 + FFmpeg 预检 + `client_request_id` 幂等查重 → 阶段 B 锁外解析 + 断连可取消 FFmpeg 编码 + `probe_duration` + `extract_poster` + 双 `store_staged` 累加 `video_rows + poster_rows` → 阶段 C 断连复检 + 单写锁全量重验 + `promote_staged(expected_rows=video_rows+poster_rows)` + 建/更新派生 `video` 节点与连线 → `finally` 失败清理双根及缩略图零孤儿）；
   - 在 `duplicate_node` 中对复制的派生 `rendered` 节点显式剥离 `from_node_id`/指纹/渲染标识并转为独立 `"uploaded"` 副本；
   - 注册路由 `POST /canvases/{cid}/nodes/{nid}/stage3d-render-video`（传入 `Request` 供断连检测）。
6. 更新 `backend/app/plugins/drama/services/canvas_fingerprint.py`、`canvas_run.py` 与 `canvas_handler.py`：
   - `canvas_fingerprint.py` 支持派生 `video` 按 `(camera_id, channel, fps)` 独立 `is_stale`，以及带 `time_ms` 派生 `image` 按时刻独立 `is_stale`；
   - 在 `canvas_run.py`（`/run`、`/run-group`、`/run-stale`）与 `canvas_handler.py` 任务受理写锁内统一复验 `is_stage3d_rendered_snapshot` / `is_stage3d_rendered_video`，彻底堵死普通运行、Agent 运行与重试的 TOCTOU 竞态。

### Phase 3：项目智能体 `drama_canvas_design_stage3d`、`PageContext` 与 AI 导演升级
7. 更新 `backend/app/schemas/agent.py` 与 `backend/app/services/agent/context.py`：
   - `PageContext` 新增 `drama_stage3d_node_id: str | None`；`context.py` 校验节点归属与 `type=='stage3d'` 后注入 `safe_page["drama_stage3d_node_id"]` 及带对象索引的紧凑 `drama_stage3d_summary`。
8. 更新 `backend/app/plugins/drama/agent_tools.py` 与 `backend/app/ai/prompts/templates/agent.system.system.j2`：
   - 新增 `drama_canvas_design_stage3d`（`kind="small"`，`extra_id_keys={"canvas_id", "node_id", "drama_character_id"}`，`preview` 返回 `stage3d_draft`）；保持 `runner.py:485` 全部 `drama_canvas_*` 走提案确认契约不变；
   - `AgentNodeSettings` 同步接入 `stage3d_scene_spec` 与 `stage3d_choreography`（`build_graph`/`update_nodes` 同步将 `drama_character_id` 加入 `extra_id_keys`）；
   - `drama_canvas_get(view="sources")` 补充 `characters` 列表；`drama_canvas_run_nodes` 跳过/拒绝 3D 派生视频节点；
   - 新增内置工作流 `stage3d_fight_anim_shot`；同步更新系统提示词与工具描述。

### Phase 4：前端纯 TS 同构引擎、主题配色与基础适配
9. 更新 `frontend/src/theme/palette.ts`：
   - 扩展 `CanvasStage3DPalette`（`LIGHT`/`DARK`）纳入时间轴与悬浮 AI 搭景面板全部颜色 Token。
10. 新增 `frontend/src/plugins/drama/canvas/stage3d/animation.ts`（零 `three`）并更新 `types.ts`、`presets.ts`、`schema.ts`：
    - 修正 `quantizeMilli` 去除半值容差歧义，统一毫单位清洗避免已保存场景误报脏态；
    - 实现与后端逐公式一致的整数帧数/时间戳、正模 `lerpAngleDeg`、边界安全机位投影、10 套动作片段、6 套运镜、2 套动画舞台预设、三级指纹与 `packS3dfFrameBundle`；
    - 删角色/机位级联清理动画轨道并保证深拷贝隔离。
11. 更新 `frontend/src/api/types.ts`、`frontend/src/components/AIConfigSelect.tsx`（增加可选 `size="small"` 紧凑样式兼容）、`frontend/src/plugins/drama/canvas/{types,api,model,workflowPresets,NodeDetails,CanvasStage3DNode}.*` 与 `frontend/src/utils/agent.ts`：
    - `PageContext` 补充 `drama_stage3d_node_id`；`toolLabel` 补充 `drama_canvas_design_stage3d`；
    - `api.ts` 新增 `renderStage3DVideo`（支持 `AbortSignal`）及 `renderStage3D` 的 `time_ms`/`frame_label`；
    - `workflowPresets.ts` 新增 `preset-stage3d-fight-anim`；`NodeDetails.tsx` 适配派生 3D 预演视频节点提示、能力提示与重渲入口。

### Phase 5：前端 Three.js 零分配播放、时间轴工作区、能力感知建链与悬浮 AI 搭景面板
12. 更新 `frontend/src/plugins/drama/canvas/stage3d/sceneBuilder.ts` 与 `offscreenRender.ts`：
    - 缓存 `ActorRigRefs`，实现 `applyStage3DEvaluatedPose` 原地更新通路；
    - `renderStage3DAnimationFrames` 复用单 `WebGLRenderer`，对 Depth 通道先遍历**全部 `frameCount` 个导出时刻**计算全局稳定 `[uNear, uFar]`，支持进度回调与 `AbortSignal` 取消，并在 `finally` 完整清理与 `forceContextLoss()`。
13. 新增 `frontend/src/plugins/drama/canvas/stage3d/Stage3DTimeline.tsx`、`Stage3DAgentDock.tsx`（含可测纯状态机 `agentDockState.ts`）并更新 `Stage3DViewport.tsx`、`CanvasStage3DModal.tsx`、`CanvasStage3DModal.css`、`CanvasPage.tsx`：
    - `Stage3DViewport` 拆分结构重建 effect 与 imperative RAF 动画更新通路，播放中 detach/禁用 `TransformControls`，暂停后恢复；
    - `Stage3DTimeline` 实现底部可折叠时间轴、快捷键、动作/运镜插入与关键帧拖拽；
    - `Stage3DAgentDock` 复用 `useAgentConversation` 完整状态/轮询/撤权恢复协议，集成显眼紧凑的 `AIConfigSelect`，实现 `draftEpoch` + 只读 `previewDraft` 隔离、一次性版本绑定自动确认（严禁 409 自动重试）、两阶段状态（场景已应用 vs 轮次终态）与可验证单步撤回；
    - 导出交互实现 MP4 导出（带断连重读核对 + `client_request_id` 幂等重试）与关键帧采样（配额预检、按视频模型真实能力适配首尾帧或首帧模式、滚动 `revision` 与批次复用）。

### Phase 6：全链路测试、有向分包审计与文档同步
14. 后端测试：新增 `backend/tests/test_drama_canvas_stage3d_animation.py`，覆盖：
    - 跨语言黄金数值与指纹向量（含 `0.0005000000001`、`700ms × 15fps`、跨 `±180°`、边界 `±80m` 机位外推）；
    - `manifest.py` 50MiB 上传前置拦截（有 `Content-Length` 与 chunked）、`S3DF` 第 2 帧超大炸弹/异尺寸/截断/混合编码/尾随字节拦截；
    - 真实媒体服务与 FFmpeg 下 3 行（视频 + 海报 + 缩略图）原子 `promote_staged`、失败/断连取消零孤儿、幂等键防重复建节点；
    - 派生 `video` 入时间线、写锁受理 TOCTOU 竞态阻断、复制/擦除转独立视频、按机位/时刻独立 `is_stale`；
    - `drama_canvas_design_stage3d` 的 `replace` / 显式 `patch` 保 ID / 节拍重叠与 32 帧超限报错 / 同剧 `drama_character_id` 与 `references.py` 兼容 / Gemini 无整数 `Literal` 守卫 / 确认后继续总结、再次提案、续跑失败状态机 / `stage3d_fight_anim_shot` 与 v25 备份回归。
15. 前端测试：扩展 `stage3d.test.ts`、`model.test.ts`、`history.test.ts`、`api.test.ts`、`agent.test.ts`：
    - 跨语言黄金指纹与插值一致性、`S3DF` 打包、能力感知建链 ops（支持/不支持 `last_frame`）、配额预检与滚动 revision、`agentDockState` 状态机单测（一次性消费、409 转人工、`draftEpoch` 竞态、两阶段终态、单步撤回校验、失权停止）；
    - 将 `stage3d.test.ts` 的 Three 零硬编码色扫描改为自动遍历 `stage3d/` 全目录；
    - 静态构建后运行有向传递可达性审计（`index-*.js` 与 `CanvasPage-*.js` 不可达 `three` / `CanvasStage3DModal` / `Stage3DTimeline` / `Stage3DAgentDock`）。
16. 同步更新 `.trellis/spec/backend/drama.md` 与 `README.md`，并在最终交付说明中明确列出需在真实浏览器中完成的 GPU WebGL 交互手测清单。

---

## 验证命令清单

```bash
# 1. 后端 Lint 与定向 + 回归测试
cd backend && uv run ruff check .
cd backend && uv run pytest tests/test_drama_canvas_stage3d_animation.py tests/test_drama_canvas_stage3d.py tests/test_drama_canvas_ai_director.py tests/test_drama_canvas_m6_agent.py tests/test_drama_canvas_transfer.py -v

# 2. 前端 Lint、构建、全量测试与有向传递分包审计
cd frontend && npm run lint && npm run build && npm test

# 3. 空白符与 Diff 卫生检查
git diff --check
```

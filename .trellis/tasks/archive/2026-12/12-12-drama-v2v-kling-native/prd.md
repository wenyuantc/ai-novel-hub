# 子任务 1：可灵原生视频接入、动态能力参数与 V2V 动作迁移/重绘连线

> 父任务：[12-12-drama-canvas-v2v-motion-kling](../12-12-drama-canvas-v2v-motion-kling/prd.md) · 前置依赖：无（首个交付物）

## 1. 目标与用户价值

为短剧无限创作画布打通「参考视频驱动生成（V2V）」与「可灵（Kling）原生视频引擎 + 能力表驱动参数控制」核心闭环：
- 创作者可将任意普通视频节点（上传视频、AI 视频或 3D 导演台导出的预演动画视频）连入下游视频节点，指定 `motion_ref`（动作迁移参考）或 `style_ref`（视频重绘源），搭配目标角色首帧图或参考图精准复刻动作节奏与画面风格；
- 创作者可在「模型配置」中直接添加 `kling` 视频配置（`AK:SK` JWT 或 Bearer Token），在画布中按当前生效视频模型的能力表动态调节运镜预设、6 轴运镜参数、运动幅度、标准/高画质档位、动作朝向与主体一致性绑定；
- 既有火山 Seedance / MiniMax / 阿里万相自动接入 `motion_ref`/`style_ref` 与统一能力表，不支持的参数前后端一律显式拒收、零静默丢参。

## 2. 需求清单

### R1. 可灵原生视频适配器与厂商配置开放
- 抽取可灵 `AK:SK` HS256 JWT / Bearer Token 鉴权模块供 `video/kling.py` 与既有 `lip_sync/kling.py` 共用。
- 在 `backend/app/schemas/ai_config.py` 将 `kling` 从 `LIP_SYNC_ONLY_PROVIDERS` 移出，同时允许 `model_type IN ("video", "lip_sync")`；同步更新前端 `aiConfigs.ts`、`AIConfigPage.tsx`（含可灵常见型号示例与 AK:SK 提示）与 `video_probe_service.py` 兼容。
- 实现 `backend/app/ai/providers/video/kling.py`（`KlingVideo`），按输入自动路由并严格校验 4 类官方原生端点：
  - **T2V** `POST /v1/videos/text2video`（文本 + 运镜 `camera_control` + `cfg_scale`/`mode`/`negative_prompt`）
  - **I2V** `POST /v1/videos/image2video`（首帧/尾帧 + 运镜 `camera_control` + `cfg_scale`/`mode`/`negative_prompt`；同时预留 `motion_brush` 扩展钩子给子任务 2）
  - **Motion Control** `POST /v1/videos/motion-control`（`motion_ref` 参考视频 + 首帧角色图 + `character_orientation: "video"|"image"`）
  - **Omni / 多参考** `POST /v1/videos/omni-video`（`style_ref` 视频重绘或开启多参考图主体一致性绑定 `subject_binding`）
- 轮询路由与 `ai_external_jobs` 单字符串 `external_id` 无缝兼容（含重启自动续等）。

### R2. 统一视频能力表与原生参数协议
- 扩展 `VideoCapabilities`、`VideoRequest`、`VideoInputs`（`backend/app/ai/providers/video/base.py`、`backend/app/ai/video_job_inputs.py`）：
  - `VideoRequest` 新增 `video_role: Literal["motion_ref", "style_ref"] | None`、`camera_control`、`motion_strength`、`quality_mode`、`negative_prompt`、`character_orientation`、`subject_binding`。
  - `VideoCapabilities` 新增 `supports_motion_ref`、`supports_style_ref`、`supports_camera_control`、`camera_presets`、`supports_motion_strength`、`supports_quality_mode`、`supports_negative_prompt`、`supports_character_orientation`、`supports_subject_binding`、`supports_motion_brush`、`allowed_durations`。
- 将 `motion_ref` / `style_ref` 映射接入既有 `VolcengineVideo`、`MiniMaxVideo`、`WanVideo`（依托已有 `max_videos > 0` 通道并在 `validate()` 显式校验不支持的参数）；`OpenAIVideo` 明确声明不支持并在 `validate()` 拒收。
- 新增脱敏接口 `GET /api/v1/plugins/drama/canvases/{cid}/video/capabilities?ai_config_id=<id?>`（遵循协作者授权脱敏规则，不泄露配置名与密钥；保持 `/stage3d/video-capabilities` 向后兼容）。

### R3. 画布 V2V 连线规则、迁移 `0098` 与单书备份 `v28`
- 数据库迁移 `0098_drama_canvas_v2v_roles.py` 扩展 `drama_canvas_edges.ck_drama_canvas_edges_role` 新增 `'motion_ref'`、`'style_ref'`；降级回 `0097` 前加锁扫描并拦截现存 `motion_ref`/`style_ref` 边、`kling` 视频配置、含 V2V 设置的节点/工作流；`sqlite_restore.py` 补充 `revision >= 98` 双向 CHECK 校验。
- 同步更新 `frontend/src/plugins/drama/canvas/connectionCases.json`、`backend/app/plugins/drama/services/canvas.py` 与 `frontend/src/plugins/drama/canvas/model.ts`：
  - `video(普通) -> video(普通)` 允许角色 `default`（对口型源）、`motion_ref`（动作迁移参考）、`style_ref`（视频重绘源），同一目标节点至多 1 条普通视频入边；
  - 拖线智能默认：目标视频节点为 `lip_sync` 模式默认 `default`，普通生成模式默认 `motion_ref`；点击连线标签可随时在 3 种角色间切换；
  - `canvas_run.require_video_not_lip_sync_mode` 放行 `motion_ref` / `style_ref` 边进入普通视频生成，继续拦截 `video_mode == "lip_sync"` 与 `role == "default"` 上游视频边；
  - 允许 `motion_ref` / `style_ref` 与 `first_frame` / `reference` 图片与 `audio` 共存，并写入 `canvas_handler.py` `VideoInputs`。
- `canvas_schemas.py`、`canvas_fingerprint.py`、`agent_tools.py`、`canvas_workflows.py` 同步支持新边角色与 6 项原生视频参数，通过 Gemini SDK JSON Schema 校验；新增内置工作流模板「V2V 动作迁移流」（参考视频 `motion_ref` + 角色首帧 `first_frame` → 视频节点）。
- 单书备份升级至 `v28`（`APP_SCHEMA = "0098"`），`_migrate_v27_to_v28` 拒绝 `<28` 旧版夹带 `motion_ref`/`style_ref` 边或 V2V/可灵原生设置（含预留 `motion_brush` 键名）。

### R4. 前端画布 V2V 连线与动态能力参数 UI
- 连线标签与颜色托管于 `frontend/src/theme/palette.ts`（零硬编码），支持 `动作参考`（`motion_ref`）、`视频重绘`（`style_ref`）、`对口型源`（`default`）角色展示与一键切换。
- `NodeDetails.tsx` 视频节点面板根据 `/video/capabilities` 动态展示原生控制区（运镜预设 + 6 轴滑杆、运动幅度、`std`/`pro` 档位、动作朝向对齐、主体一致性绑定、负向提示词）。
- 切换不兼容顶部/节点视频模型时：**保留**已填参数草稿不丢失，以明确告警列出不兼容项并提供「一键清除不兼容参数」按钮，运行按钮前置提示并在后端 fail-closed 拦截。

## 3. 验收标准

1. **核心 V2V 动作迁移示例**：将一段上传/已有参考视频以默认 `motion_ref` 连入下游视频节点，同时连入角色首帧图（`first_frame`），选用可灵配置生成时，外部请求准确发往 `POST /v1/videos/motion-control` 并携带首帧图与参考视频签名外链；轮询通过编码 `external_id` 精确命中 `GET /v1/videos/motion-control/{id}` 并落地结果与海报；时间线自动收集排除源动作视频仅保留成片。
2. **可灵 4 端点与既有 3 厂商映射**：`httpx.MockTransport` 合同测试覆盖可灵 T2V、I2V（含首尾帧与 `camera_control`）、Motion Control、Omni（`style_ref` + 多参考图 `subject_binding`）、AK:SK JWT 签名、错误脱敏与 SSRF 重定向拦截；火山/MiniMax/万相 `motion_ref`/`style_ref` 映射与 OpenAI 兼容硬拒全绿。
3. **能力不兼容与零静默丢参**：配置了运镜预设或 `motion_ref` 的视频节点切换到不支持该能力的模型后，草稿保留、前端显示不兼容告警与一键清除，直接发起运行返回可读 400 且零外部请求、零用量扣费。
4. **过期追踪、迁移与备份**：修改上游参考视频、更改连线角色或微调 `camera_control`/`motion_strength` 后下游自动标 `is_stale=True`；`0097 <-> 0098` 升降级、非空降级拒收、`sqlite_restore` 双向校验、`v28` 单书备份往返与 `<28` 拦截、Agent 工具 Gemini Schema 兼容全部通过。
5. **前端门禁**：`connectionCases.json` 前后端测试 100% 对齐，深拷贝隔离（撤销栈与 409 重放不串改 `camera_control`），`npm run lint`、`npm run build`、`noHardcodedColors.test.ts` 与 Vitest 全绿。

## 4. 不在本子任务范围内

- 首帧运动轨迹笔刷可视化绘制弹窗与蒙版光栅化（由子任务 2 交付；本子任务仅在 `VideoCapabilities` 与 `v28` 备份中预留能力字段/旧版拦截，不暴露未就绪笔刷入口）。
- 视频 AI 超分、插帧提帧率与 `video_tool` 模型类型（由子任务 3 交付）。

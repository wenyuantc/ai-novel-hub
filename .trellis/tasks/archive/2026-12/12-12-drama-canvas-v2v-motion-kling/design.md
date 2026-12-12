# 技术架构设计：V2V 动作迁移、运镜笔刷与可灵原生接入（父任务总设计）

## 1. 架构全景与跨层边界

本特性覆盖四个垂直层次，按 3 个独立子任务渐进交付，避免单次巨型 PR 带来的迁移与回归风险：

```mermaid
flowchart LR
  subgraph CanvasUI["前端画布（懒加载分包隔离）"]
    EdgeUI["V2V 连线角色 Pill<br/>motion_ref / style_ref / default"]
    NodeUI["NodeDetails 动态能力参数<br/>运镜/幅度/档位/主体绑定"]
    BrushModal["CanvasMotionBrushModal<br/>(子任务2 独立 lazy chunk)"]
    EnhanceModal["CanvasVideoEnhanceModal<br/>(子任务3 独立 lazy chunk)"]
    ModelBar["CanvasModelBar<br/>视频槽位 + 超分/插帧子槽位"]
  end

  subgraph DramaPlugin["后端短剧插件 (backend/app/plugins/drama)"]
    DAG["canvas.py & connectionCases.json<br/>DAG 连线与角色规则"]
    Run["canvas_run.py & canvas_handler.py<br/>V2V 汇集 / 能力预检 / 指纹"]
    EnhanceSvc["canvas_video_enhance.py<br/>& canvas_video_enhance_handler.py"]
  end

  subgraph CoreAI["后端核心 AI & 媒体层"]
    VideoAdapters["ai/providers/video/<br/>kling + volcengine/minimax/wan/openai"]
    BrushRaster["ai/providers/video/motion_brush.py<br/>光栅化 + 贝塞尔重采样"]
    VideoTool["ai/providers/video_tool/<br/>通用协议 v1 + self_hosted_video"]
    FFmpeg["media/ffmpeg.py<br/>interpolate_video_frames (minterpolate)"]
    ExtJobs["ai/external_jobs.py<br/>kind: video | lip_sync | video_tool"]
  end

  EdgeUI --> DAG
  NodeUI --> Run
  BrushModal --> Run
  Run --> VideoAdapters
  VideoAdapters --> BrushRaster
  VideoAdapters --> ExtJobs
  ModelBar --> EnhanceSvc
  EnhanceModal --> EnhanceSvc
  EnhanceSvc --> FFmpeg
  EnhanceSvc --> VideoTool
  VideoTool --> ExtJobs
```

## 2. 跨子任务共享契约

### 2.1 数据库迁移与单书备份演进（双阶段线性升级）

| 阶段 | 迁移号 | 涉及表与约束 | `sqlite_restore.py` | 单书备份格式 | `APP_SCHEMA` |
| --- | --- | --- | --- | --- | --- |
| 当前基线 | `0097` | `image_tool` | `>= 97` | `v27` | `"0097"` |
| 子任务 1 | `0098` | `drama_canvas_edges.ck_drama_canvas_edges_role` 新增 `'motion_ref'`, `'style_ref'` | `>= 98` 双向检验 `ck_drama_canvas_edges_role` | 升级至 **`v28`**（支持 V2V 边角色 + 新视频 `settings` 含 `motion_brush` 预留校验） | `"0098"` |
| 子任务 2 | 无新迁移 | 复用 `drama_canvas_nodes.settings` JSON (`motion_brush`) | 无新增 | 保持 **`v28`**（补全 `motion_brush` 校验与 `<28` 旧版拒绝） | `"0098"` |
| 子任务 3 | `0099` | `ai_external_jobs.kind`、`ai_model_prices.rate_shape`、`ai_usage_calls.(model_type,video_seconds,price_video_nano)` 新增 `'video_tool'`；`drama_canvas_model_preferences` 新增 `video_upscale_config_id`、`video_interpolate_config_id` | `>= 99` 双向检验上述约束与 2 列 | 保持 **`v28`**（私人模型偏好整表排除单书备份） | `"0099"` |

> [!IMPORTANT]
> **迁移 `0099` 的 `ck_ai_model_prices_rate_shape` 关键陷阱（已从 `sqlite_restore.py:210-259` 核实）**：
> `sqlite_restore.py` 通过提取 CHECK 表达式中**第一个** `model_type IN (...)` 来验证 `lip_sync`（`revision >= 95`）。因此在 `0099` 中必须沿用 `0097` 的 `(model_type = 'image' OR model_type = 'image_tool')` 写法，并把 `video_tool` 放入既有视频分支 `model_type IN ('video', 'lip_sync', 'video_tool')`，确保 `lip_sync` 与 `video_tool` 共享同一 `IN` 子句且不破坏 `>=95`/`>=97` 快照校验。

### 2.2 视频节点 `settings` 统一契约（前后端严格同构）

视频节点（`node.type == "video"`）在既有 `aspect_ratio`、`duration_seconds`、`resolution`、`ai_config_id`、`generate_audio`、`video_mode`、`lip_sync` 基础上，新增以下纯数据字段（**严禁存储节点 UUID、媒体 UUID 或模型实例密钥**，天然兼容 50 步撤销、工作流模板与单书备份 `v28`）：

- **子任务 1 新增**：
  - `camera_control`: `{ preset: "none" | "simple" | "down_back" | "forward_up" | "right_turn_forward" | "left_turn_forward", horizontal?: float[-10,10], vertical?: float[-10,10], pan?: float[-10,10], tilt?: float[-10,10], roll?: float[-10,10], zoom?: float[-10,10] }`
  - `motion_strength`: `float[0.0, 1.0]`（严格有限浮点数，拒绝 bool/NaN/Inf；可灵映射到 `cfg_scale` 或运动幅度语义）
  - `video_quality_mode`: `"std" | "pro"`（可灵标准/高品质档位）
  - `negative_prompt`: `str`（去控制字符后 ≤2000 字）
  - `character_orientation`: `"video" | "image"`（动作迁移空间朝向对齐）
  - `subject_binding`: `bool`（开启多参考图/主体一致性绑定模式）
- **子任务 2 新增**：
  - `motion_brush`: `{ regions: [{ id, color_index(0..5), mask_strokes: [{ points: [[x,y],...], radius }], trajectory: [{ x, y, cp_in?: [x,y], cp_out?: [x,y] }] }] (1..6 组), static_strokes?: [{ points: [[x,y],...], radius }] }`

### 2.3 安全与一致性不变量（全部子任务共用）

1. **零静默丢参（Fail-Closed Capability Gate）**：前后端共享静态能力矩阵；任何不支持的 V2V 角色、运镜参数、运动笔刷或超分/插帧选项，在受理阶段与适配器 `validate()` 均返回可读中文 400/422 错误，零出站、零扣费。
2. **SSRF 与凭据脱敏**：所有新外部 HTTP 适配器（`KlingVideo`、`GenericVideoToolClient`）强制 `follow_redirects=False`、`trust_env=False`、每次提交/轮询/下载走 `ensure_endpoint_allowed` / `guard_target`、非同源结果下载绝不透传 `Authorization` 头、`private_http_logging()` 屏蔽日志、错误消息仅投影分类码。
3. **协作者权限与计费围栏**：视频生成与云端 `video_tool` 全程经 `project_ai_config.preflight_project_model` + `AiExternalJob` + `check_video_budget` 按秒预检/结算；本地 FFmpeg `minterpolate` 仅需 `content.edit`、不消耗 AI 额度且走 `non_ai_admission=True` + `execution_identity_aware=True` + `atomic_finalization=True`。
4. **前端主题与分包红线**：所有新增颜色（V2V 边角色色、6 组笔刷主体色、静止区遮罩色、路径箭头色）统一注册到 `frontend/src/theme/palette.ts`（通过 `noHardcodedColors.test.ts`）；`CanvasMotionBrushModal` 与 `CanvasVideoEnhanceModal` 均通过 `React.lazy` 条件加载为独立 chunk，静态传递依赖审计证实不进入 `index-*.js` 与 `CanvasPage-*.js`。

## 3. 兼容与回滚策略

- **向后兼容**：既有画布边角色、`video_mode="lip_sync"`、单书备份 `v1..v27`、旧版 `VideoInputs`（无新字段时全部按 `None`/空默认处理）保持 100% 兼容。
- **独立回滚点**：每个子任务独立形成可验证的提交批次与迁移回滚边界：
  - 子任务 3 回滚：`alembic downgrade 0098`（有 `video_tool` 配置/单价/用量/偏好/活跃任务时拒绝有损降级）。
  - 子任务 2 回滚：纯前后端代码回退，零数据库迁移回滚成本。
  - 子任务 1 回滚：`alembic downgrade 0097`（有 `motion_ref`/`style_ref` 边或 `kling` 视频配置时拒绝有损降级）。

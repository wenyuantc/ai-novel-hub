# 视频到视频（V2V）动作迁移、运镜笔刷与可灵原生接入（父任务）

> 来源：[TODOS.md 第 43 项](../../../../TODOS.md#43-视频到视频v2v动作迁移运镜笔刷与可灵原生接入p3) · 代码库调研：[research/codebase-and-kling-api.md](./research/codebase-and-kling-api.md)

## 1. 目标与用户价值

为短剧无限创作画布补齐专业影视级可控视频生成与后期画质增强闭环，让导演能够在同一张画布中完成「参考视频动作驱动 / 视频重绘 → 运镜与首帧轨迹笔刷精控 → 成片级 1080p/4K 超分与 60fps 插帧」的全流程：

1. **V2V 动作迁移与视频重绘**：通过画布 DAG 连线将真实参考视频或 3D 预演动画视频作为 `motion_ref`（动作迁移参考）或 `style_ref`（视频重绘源）接入下游视频节点，与目标角色首帧图/参考图协同生成。
2. **可灵（Kling）原生视频驱动与统一能力表**：新增 `kling` 原生视频适配器，并基于统一视频能力表动态开放原生参数（运镜预设与 6 轴微调、运动幅度/引导强度、`std`/`pro` 档位、主体一致性绑定、负向提示词等），同时把 V2V 参考视频角色与能力表同步覆盖既有火山 Seedance / MiniMax / 阿里万相。
3. **首帧运动轨迹笔刷弹窗**：为支持运动笔刷的视频模型提供可视化首帧主体选区涂抹、三次贝塞尔运动轨迹绘制与静止区锁定能力，序列化为分辨率无关的归一化坐标提交模型。
4. **视频后期增强（AI 超分与插帧提帧率）**：引入独立 `video_tool` 模型类型（通用协议 v1 + 自托管、按秒计费、`ai_external_jobs` 断线续等与画布视频子槽位），提供 720p→1080p/4K AI 超分与 24/30fps→60fps 插帧（支持本地 FFmpeg `minterpolate` 免费轻量引擎与专有云端双引擎）。

## 2. 已核实的代码库事实

- **可灵配置与鉴权基础**：`kling` 已在 `backend/app/schemas/ai_config.py:9`、`frontend/src/api/aiConfigs.ts:31` 登记（当前仅开放 `lip_sync`），`backend/app/ai/providers/lip_sync/kling.py:27-60` 已实现 `AK:SK` HS256 JWT / Bearer Token 鉴权与 `https://api.klingai.com/v1` 默认地址；`ai_configs` 表（`backend/app/models/entities.py:165-191`）无数据库层 `provider`/`model_type` CHECK 约束。
- **视频协议层基础**：`VideoRequest`（`backend/app/ai/providers/video/base.py:28-55`）与 `VideoInputs`（`backend/app/ai/video_job_inputs.py:19-102`）已预留 `video_urls`/`video_ids` 及外链签发，`VolcengineVideo`（3/5/10）、`MiniMaxVideo`（3）、`WanVideo`（5）已声明 `max_videos > 0` 并映射为 `reference_video`，但画布层尚未注入上游参考视频。
- **连线、迁移与备份基线**：`DramaCanvasEdge.role`（`backend/app/plugins/drama/canvas_models.py:125-128`）数据库 CHECK 仅允许 5 种角色；`video -> video` 当前仅支持 `default`（对口型源视频），且 `canvas_run.require_video_not_lip_sync_mode`（`canvas_run.py:669-694`）拦截所有带上游普通视频边的普通视频生成。当前最新 Alembic 迁移为 `0097`（`APP_SCHEMA = "0097"`），单书备份格式为 `v27`。
- **后处理与全站契约基线**：`backend/app/services/backups/sqlite_restore.py:210-259` 校验 `ck_ai_model_prices_rate_shape` 时读取第一个 `model_type IN (...)` 子句（第 42 项迁移 `0097` 已显式记录该约束）；前后端全站强制遵循「零静默丢参能力拒收」、「`noHardcodedColors.test.ts` 零硬编码色值（仅 `palette.ts` + CSS 变量）」、「弹窗独立 `React.lazy` 分包不污染主包/画布主分包」。

## 3. 已确认的核心产品决策

1. **交付结构**：采用父子任务树拆为 3 个可独立规划、实现、验收与归档的子任务，由本父任务统筹全局需求、共享契约、最小迁移演进与最终集成收口。
2. **厂商与能力范围**：本期仅新增 `kling` 一家原生视频厂商，完整覆盖 T2V / I2V（运镜预设与 6 轴微调、运动幅度、`std`/`pro` 档位、运动笔刷）+ Motion Control（`motion_ref` 动作迁移与朝向对齐）+ Omni/多参考（`style_ref` 视频重绘与主体一致性绑定）；同时打通既有 `volcengine` / `minimax` / `aliyun_wan` 的 `motion_ref`/`style_ref` 通道与统一能力表。
3. **视频后期增强架构**：新增独立 `AIConfig.model_type = "video_tool"`（支持 `openai_compat` 通用视频后处理协议 v1 与 `self_hosted_video` 自托管服务），按秒计费、走 `ai_external_jobs` 异步台账、纳入双预算预检与协作者 `allow_owner_ai` 围栏，画布顶栏「视频」槽位旁增加「超分 / 插帧」子槽位 Popover。插帧支持本地 FFmpeg `minterpolate` 免费轻量引擎与专有 `video_tool` 双引擎；AI 超分仅走专有 `video_tool` 引擎，严禁普通 FFmpeg 缩放冒充 AI 超分。
4. **连线默认与能力不兼容交互**：`video -> video` 拖线时按目标节点模式自动默认角色（普通生成模式默认 `motion_ref`，`lip_sync` 模式默认 `default`），可随时点击连线标签切换 `动作参考 / 视频重绘 / 对口型源`；切换不兼容视频模型时保留节点已保存的高级参数草稿不静默清空，右侧面板动态展示能力提示与「一键清除不兼容参数」按钮，运行前双端 fail-closed 拦截（零静默丢参）。

## 4. 子任务地图与依赖顺序

| 序号 | 子任务目录 | 独立交付物 | 数据库/备份演进 | 显式前置依赖 |
| --- | --- | --- | --- | --- |
| 子任务 1 | [12-12-drama-v2v-kling-native](../12-12-drama-v2v-kling-native/prd.md) | 可灵原生视频适配器（T2V/I2V/Motion Control/Omni）、统一视频能力表与原生参数 UI、V2V `motion_ref`/`style_ref` 连线与运行闭环 | Alembic `0098`（扩展 `drama_canvas_edges.role` CHECK）+ 单书备份 `v28`（`APP_SCHEMA = "0098"`） | 无（首个实施） |
| 子任务 2 | [12-12-drama-motion-brush-modal](../12-12-drama-motion-brush-modal/prd.md) | 懒加载首帧运动轨迹笔刷弹窗（1–6 组主体选区 + 三次贝塞尔轨迹 + 静止锁区）、归一化数据结构与后端光栅化→可灵 `dynamic_masks`/`static_mask` 映射 | 零迁移（复用 `v28` 视频节点 `settings.motion_brush` 校验与旧版拦截） | 依赖子任务 1（依赖 `KlingVideo`、`VideoCapabilities.supports_motion_brush` 与 `/video/capabilities`） |
| 子任务 3 | [12-12-drama-video-enhance-upscale-interpolate](../12-12-drama-video-enhance-upscale-interpolate/prd.md) | 独立 `video_tool` 模型类型、通用视频后处理协议 v1 + 自托管适配、按秒计费与画布视频子槽位、本地 FFmpeg `minterpolate` 插帧与 `CanvasVideoEnhanceModal` | Alembic `0099`（扩展 `ai_external_jobs`/`ai_model_prices`/`ai_usage_calls`/`drama_canvas_model_preferences`）+ `APP_SCHEMA = "0099"`（单书备份保持 `v28`） | 迁移顺序承接子任务 1（`0098 -> 0099`）；与子任务 2 业务独立 |

## 5. 跨子项集成验收标准

1. **核心 V2V 动作迁移闭环（TODO #43 验收示例）**：在画布中拖入或上传一段人物挥手参考视频节点，以默认 `motion_ref` 角色连入下游视频节点，并连入目标角色首帧图（`first_frame`），选中可灵视频模型发起生成后，外部请求准确路由至可灵 Motion Control 端点携带首帧图与参考视频外链；生成就绪后时间线自动收集排除源参考视频、仅保留终端视频；修改上游参考视频或动作参数后下游立即标记 `is_stale`。
2. **能力表与零静默丢参**：在可灵模型上配置运镜预设与首帧运动轨迹笔刷后，将顶部视频模型切为不支持笔刷/运镜的模型（如 OpenAI 兼容或火山），节点参数草稿完整保留、属性面板展示明确不兼容原因与一键清除按钮、强行发起运行在服务端返回明确 400 可读能力错误且零出站、零扣费。
3. **全链路与后期增强衔接**：对 V2V / 运动笔刷产出的 720p 视频节点发起「AI 超分（1080p/4K，走 `video_tool`）」或「本地 FFmpeg `minterpolate` 60fps 插帧」，生成 `source="edited"` 新版本并保留原视频历史可随时回切；运行中删除源/目标节点或结果返回 409；若任务中断，云端 `video_tool` 任务按 `ai_external_jobs` 自动续等，取消触发远端取消。
4. **安全、迁移、备份与门禁**：
   - `0097 <-> 0098 <-> 0099` 升降级幂等、非空数据拒绝有损降级、`sqlite_restore.py` 双向校验全绿；单书备份 `v28` 无损往返 `motion_ref`/`style_ref`、原生视频参数与 `motion_brush`，拒绝 `<28` 旧版夹带；
   - 全站协作者授权围栏（`allow_owner_ai`、撤权中断、查看者只读 403、非成员 404）与 SSRF 防护（禁止重定向、非同源剥离鉴权头、流式限额、错误脱敏）全覆盖；
   - 后端 `ruff check .` 与全量 pytest（SQLite + PG 契约脚本）通过；前端 `eslint`、`tsc -b && vite build`、`noHardcodedColors.test.ts`、懒加载分包静态传递依赖审计与全量 Vitest 通过；
   - 完成全部 3 个子任务后同步更新 `.trellis/spec/backend/{ai-media-models,drama,ai-usage,project-transfer}.md`、根目录 `README.md` 与 `TODOS.md` 第 43 项。

## 6. 明确不在本期范围内（Out of Scope）

- 不新增除可灵（`kling`）外的其他第三方原生视频生成厂商（如 Runway / Vidu / Veo / PixVerse / Luma）。
- 不新增独立云端专有视频超分/插帧厂商 SDK（如 Topaz Cloud / Runway 专有接口）；云端超分/插帧通过「通用视频后处理协议 v1（`openai_compat` + `self_hosted_video`）」统一接入，本地 Real-ESRGAN Video / RIFE 等服务可经薄代理接入。
- 严禁使用普通 FFmpeg 缩放/锐化冒充 AI 视频超分。
- 不做视频节点内时间轴分段关键帧轨迹编辑或 3D 摄像机路径双向同步（运镜笔刷聚焦首帧 2D 主体选区 + 三次贝塞尔路径 + 静止锁区）。
- 不包含外部真实云端账号（可灵 / 自托管视频增强服务）的付费视觉主观效果验收（在最终验收记录中如实注明验证边界，与第 37–42 项一致）。

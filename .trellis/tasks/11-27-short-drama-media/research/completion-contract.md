# 完整媒体交付的协作接口

2026-11-28 续做，现有造型生图与模型偏好已合并。以下是实现期间各部分共用的边界；最终以通过集成验证的代码为准。

- 素材图统一沿用 `/assets/{type}/{id}/images`，`type=look|scene|prop`，上传和小说带入沿用设计地址；生图任务允许多个目标，单目标失败不阻断其余。
- 视频任务：`POST /episodes/{eid}/tasks`，`{kind:'drama.video', shot_ids:number[], ai_config_id?:number|null}`。
- 参考预览：`GET /shots/{id}/references?ai_config_id=...`，响应 `{references: Reference[], missing: Missing[], dropped: Reference[], prompt:string, max_reference_images:number}`。Reference 含 `image_id, media_object_id, name, number, owner_type, owner_id`；Missing 含 `owner_type, owner_id, name`。编号从 1 开始，替换提示词与实际生成一致。
- 视频列表：`GET /shots/{id}/videos` 和 `GET /episodes/{eid}/videos` 返回视频版本数组。每项含 `id, shot_id, status, media_object_id, poster_object_id, duration_ms, params, error_message, is_selected, created_at`。选用与删除沿用设计 `/shot-videos/{id}`。
- 导出任务：同一任务入口，`{kind:'drama.merge', shot_ids:number[]}`；无需 AI 模型。列表 `/episodes/{eid}/exports`，删除 `/exports/{id}`。每项含 `id, episode_id, status, shot_video_ids, media_object_id, duration_ms, error_message, created_at`。
- 模型与表：视频模型定义在 `video_models.py`（类 `DramaShotVideo`），导出模型在 `export_models.py`（类 `DramaExport`）。均通过插件 models 模块导入注册；新迁移 `0086` 由主会话统一编写。
- 主会话负责共享入口的组装：`manifest.py`、`api/tasks.py`、`services/task_start.py`、模型注册、迁移、媒体生命周期、单书/整库备份规则与规范记录。实现者提供需要的 import、router、handler 和参数类名。
- 各实现者负责各自新增模块与专项测试，不提交 Git。不同实现者同时工作，保留他人的改动。

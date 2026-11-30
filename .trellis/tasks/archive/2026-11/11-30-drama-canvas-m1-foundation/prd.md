# M1 PRD：统一底座（0089 / v22）、视频首尾帧、抽尾帧续拍、上游标脏与多候选图

## 验收标准
1. Alembic `0089` 一次性完成 Schema 扩展（`drama_canvas_nodes.type` 含 `audio`/`script`、`drama_canvas_edges.role`、`drama_canvas_results.kind/source` 扩展、`drama_canvases.timeline`、`drama_canvas_exports`），支持安全降级校验与 SQLite/PG 双引擎；单书备份升级 `v22`（schema `0089`）兼容 `v21` 导入并校验往返。
2. `VideoRequest` / 4 家视频提供方支持显式 `first_frame` / `last_frame`（Volcengine/MiniMax/Wan 支持首尾帧，OpenAI Sora 仅首帧并在传尾帧时明确提示）；连线支持 `role`（`default`/`first_frame`/`last_frame`/`reference`/`audio`）切换。
3. `POST /canvases/{cid}/nodes/{nid}/extract-frame` 支持从就绪视频抽取尾帧/首帧/指定时刻帧生成图片节点，并可一步派生下游视频节点（自动 `first_frame` 连线）及可选文本推演下一镜提示词。
4. `GET /canvases/{cid}` 返回节点 `is_stale` / `stale_reason`（基于上游内容指纹 + DAG 传递），前端展示琥珀色过期徽标并支持顶栏一键重跑全部过期节点。
5. 图片节点支持 `count: 1 | 2 | 4` 并发生成（按张数预检计费预算、共享 `batch_id`、单节点上限提升至 24），前端卡片展示同批次多候选 2×2 择优对比与一键选定。

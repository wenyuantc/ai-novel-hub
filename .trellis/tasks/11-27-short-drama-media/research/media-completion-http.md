# 媒体制作的独立 HTTP 验收

2026-11-28，在本任务独立工作区启动正式 FastAPI、后台任务引擎和前端；SQLite、本地媒体目录、账户及模型服务均隔离。正式图片 SDK 与 OpenAI 兼容视频适配器通过真实 HTTP 请求访问受控服务，返回可解码图片和真实 H.264/AAC 片段。这里验证完整协议、持久化和访问控制，不评价商业模型画质。

浏览器用的集 1 保留给主会话。HTTP 完整验收使用另建的集 3，未修改集 1 分镜及视频。正确浏览器地址为 `/projects/1/features/drama/1/episodes/1`。

## 执行与结果

| 命令（均在仓库根目录） | 退出码 | 时间 | 结果 |
| --- | --- | --- | --- |
| `backend/.venv/bin/python /tmp/ainovel-media-completion-cdv_pu89/restart_app.py` | 0 | 未单独计时 | 以当前代码重启；隔离库从 0085 升级至 0086；健康检查 200 |
| `backend/.venv/bin/python /tmp/ainovel-media-completion-cdv_pu89/prepare_images.py` | 0 | 约 0.74 秒（已有第一张图） | 两套造型图片 ready；场景、道具通过正式上传接口 ready |
| `backend/.venv/bin/python /tmp/ainovel-media-completion-cdv_pu89/verify_http.py` | 0 | 61.95 秒 | 以下视频、导出与权限场景全部通过 |
| `backend/.venv/bin/python /tmp/ainovel-media-completion-cdv_pu89/verify_backup.py` | 0 | 0.71 秒 | 单书备份导出、预览、导入与媒体排除通过 |
| `backend/.venv/bin/python /tmp/ainovel-media-completion-cdv_pu89/run_cleanup.py` | 0 | 清理 0.093 秒 | 调用未修改的媒体清理器，实际视频和海报文件从 2 个变为 0 个 |

## 可核实的观察

- 造型 1、2 使用正式生图任务；第二套造型的请求含参考图片。场景 1、道具 1 通过图片上传接口保存，列表及正式媒体地址可读取。
- 服务端参考预览返回 1 张将使用的图和 2 张被丢弃的图，替换提示词含 `@图片1茶馆`。本次 OpenAI 兼容视频模型的能力上限是 1 张；预览和实际提交均遵循该上限。
- 五条分镜一次受理；最终 4 条 ready、1 条 failed，失败原因是「视频未通过厂商内容审核」。对该分镜单独重试后，保留旧失败版本并新增成功版本，共 6 个版本、5 个 ready。
- 为第一条分镜改用备选视频模型重新生成，得到版本 14。选用后同分镜只有版本 14 为选定状态。厂商事件日志记录了备选模型名 `sora-2-pro-e2e`。
- 按第五、第一、第三条分镜的顺序导出；成片 2 的 `shot_video_ids` 为 `[12, 14, 13]`，包含新选定版本 14。正式下载得到 106,862 字节 MP4；FFprobe 测得 12.034 秒、1280×720、H.264 视频与 AAC 音轨。
- 查看者读取成片为 200，`Range: bytes=0-31` 返回 206 和 32 字节；查看者生成视频或导出均被拒；匿名读取为 404。
- 本轮成功视频 6 次、每次 4 秒，按 CNY 0.25/秒计入用量，即 24 秒、CNY 6。连同修复前跑过的视频，本次查询的项目视频用量累计为成功 12 次、48 秒、CNY 12；没有把前一轮重复算作本轮验收次数。
- 删除未选用的旧视频版本后，视频和海报地址立即返回 404。另取一个未选用旧版本，确认删除前真实文件存在；调用现有媒体清理器后，视频和海报实际文件均消失，清理失败数为 0。
- 停用插件后旧成片地址为 404；重新启用后为 200，下载字节与停用前一致。
- 将作品预算设为 CNY 0.01 后，新视频受理直接返回 400 和预算提示；受控厂商的提交数没有增加。验后预算恢复为 CNY 10,000。
- 单书备份提示明确排除图片和视频。导出没有 `drama_asset_images`、`drama_shot_videos`、`drama_exports`、`drama_episode_model_preferences` 四张表。导入后重新导出逐项比较：1 部剧、3 集、1 个角色、2 套造型、1 个场景、1 个道具、15 条分镜的文字、提示词和制作设置一致。导入项目素材图片均为空，视频及成片列表为空，三类个人模型偏好为空，读取接口正常。

## 修复复测与边界

初次真实导出在 90% 后被中央任务事务门禁拒绝。实现者补齐 finalizer 的 flush 后，重启并从五条分镜生成开始完整重跑，结果如上。首次图片材料投影曾将模型身份字段传给不接受该字段的文本 schema；修复后上述正式生图通过。

临时脚本的首次任务轮询漏带 `task_key`，以及备份检查未考虑新增 `instances` 字段，均修正了脚本后再验证，没有修改产品以迁就测试。

现有媒体后台清理周期是 600 秒。首次仅等待 45 秒的物理删除检查超时属于验证方法与周期不符，不能宣称后台会在 45 秒内自动清理。最终物理删除证据来自对同一隔离库调用未修改的 `app.media.cleanup.sweep`；访问拒绝仍是删除请求提交后立即生效。

日志、原始结果和可重跑脚本保留在 `/tmp/ainovel-media-completion-cdv_pu89/`：`provider-events.jsonl`、`http-verify.log`、`http-results.json`、`backup-verify.log`、`backup-results.json`、`cleanup-verify.log`、`physical-delete-results.json`。临时账户 Cookie 和测试密钥只在该临时目录，不写入仓库。浏览器展示、375px 布局、容器内 FFmpeg、跨实例 S3 和 PostgreSQL 场景不由本记录证明。

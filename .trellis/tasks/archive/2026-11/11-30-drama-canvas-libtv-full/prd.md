# 短剧无限画布全功能对标 LibTV（父任务 PRD）

## 确认决策（用户已批准）
1. 音频生成（M4）：`model_type="audio"`，支持 OpenAI 兼容 TTS (`/v1/audio/speech`) + MiniMax T2A + 本地音频上传。
2. 图像精修（M3）：局部重绘/扩图/3D 导演机位/AI 放大复用已配置 `openai_compat` / `gemini` 图片模型，辅以 Pillow 精确缩放与透明通道抠图。
3. 项目智能体操控画布（M6）：遵循全站安全契约，读直出、写/任务走提案确认（支持小改动自动确认）。
4. 分阶段交付：1 父任务 + 6 独立可验收子任务（M1 → M6），M1 一次性落地 Alembic `0089` + 单书备份 `v22`。

## 子任务清单与依赖顺序
1. `11-30-drama-canvas-m1-foundation`：0089/v22 底座 + 视频首尾帧 + 抽尾帧续拍 + 标脏传递 + 1/2/4 候选生图。
2. `11-30-drama-canvas-m2-storyboard`：脚本/9 宫格分镜节点 + 3×3 自动切图展开 + 画布↔剧集/资产双向回写。
3. `11-30-drama-canvas-m3-image-studio`：局部涂抹重绘 + 画幅扩图 + 3D 导演机位台 + 放大/抠图。
4. `11-30-drama-canvas-m4-audio`：全站 `audio` 模型配置 + TTS/波形音频节点 + 视频参考音轨接入。
5. `11-30-drama-canvas-m5-timeline`：画布时间线剪辑轨 + 浏览器多轨预览 + FFmpeg `drama.canvas_export` 混流成片。
6. `11-30-drama-canvas-m6-agent`：项目智能体感知当前画布上下文 + 7 个白名单画布工具 + 确认后画布实时同步。

# 完整媒体交付：最终 Docker 验证

2026-11-28 22:59（Asia/Shanghai），在产品代码冻结后，从完整工作区重新构建同一镜像标签。构建包含前端 `tsc -b && vite build`、锁定依赖安装与后端代码复制；未修改产品源码或启动部署服务。

## 镜像与运行环境

- 标签：`ainovel-drama-media-check:local`。
- 本地镜像 ID（SHA256）：`sha256:6e6d81433ddaf1a03b67d0cb934a90342193398f92677ff2f829e315c56ef580`。
- 架构：`arm64`。
- 创建时间：`2026-11-28T22:59:13.94163344+08:00`。
- FFmpeg / FFprobe：`5.1.9-0+deb12u1`，包含 `libx264` 与 AAC 编码支持。
- 完整构建日志：`/tmp/ainovel-drama-media-final-build.log`。
- 容器冒烟输出：`/tmp/ainovel-drama-media-docker-smoke.log`。

上述 SHA256 是本地构建镜像 ID，不是远端仓库发布摘要。

## 执行命令与结果

在仓库根目录运行，以下命令均退出 `0`：

```sh
docker build -t ainovel-drama-media-check:local . > /tmp/ainovel-drama-media-final-build.log 2>&1
docker image inspect ainovel-drama-media-check:local --format '{{.Id}} {{.Created}} {{.Architecture}}'
docker run --rm ainovel-drama-media-check:local ffmpeg -version
docker run --rm ainovel-drama-media-check:local ffprobe -version
docker run --rm -i ainovel-drama-media-check:local python < /tmp/ainovel-drama-media-docker-smoke.py > /tmp/ainovel-drama-media-docker-smoke.log 2>&1
```

容器内实际导入 `app.media.ffmpeg` 并调用其正式封装，生成两段 0.6 秒视频：第一段红色、160×90、24fps；第二段蓝色、90×160、15fps。两段都没有音轨，封装补静音、统一尺寸和帧率后拼接为 H.264 + AAC，再探测时长并抽取海报。实际输出：

```json
{"container_concat":"passed","duration_ms":1274,"poster_bytes":3284,"width":320,"height":180,"frame_rate":"30/1","video_codec":"h264","audio_codec":"aac"}
```

断言成片时长在 1100–1500ms 内，分辨率为 320×180、帧率 30fps、视频 H.264、音频 AAC，且海报文件非空。所有输入和输出均在容器临时目录中生成并清理，无真实用户素材、模型请求或密钥。

## 冒烟脚本

以下是 `/tmp/ainovel-drama-media-docker-smoke.py` 的内容，保留于此以便重新执行：

```python
import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from app.media import ffmpeg


async def verify():
    with TemporaryDirectory() as root:
        folder = Path(root)
        first, second, output, poster = (
            folder / name for name in ("a.mp4", "b.mp4", "merged.mp4", "poster.jpg")
        )
        for path, color, size, rate in (
            (first, "red", "160x90", "24"), (second, "blue", "90x160", "15"),
        ):
            await ffmpeg._run("ffmpeg", [
                "-y", "-f", "lavfi", "-i", f"color=c={color}:s={size}:r={rate}:d=0.6",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
            ])
        await ffmpeg.concat([first, second], output, width=320, height=180)
        duration = await ffmpeg.probe_duration(output)
        await ffmpeg.extract_poster(output, poster)
        details = json.loads(await ffmpeg._run("ffprobe", [
            "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate",
            "-of", "json", str(output),
        ]))
        video = next(s for s in details["streams"] if s["codec_type"] == "video")
        audio = next(s for s in details["streams"] if s["codec_type"] == "audio")
        assert 1100 <= duration <= 1500 and poster.stat().st_size > 0
        assert (video["width"], video["height"], video["r_frame_rate"]) == (320, 180, "30/1")
        assert video["codec_name"] == "h264" and audio["codec_name"] == "aac"
        print(json.dumps({
            "container_concat": "passed", "duration_ms": duration,
            "poster_bytes": poster.stat().st_size,
            "width": video["width"], "height": video["height"],
            "frame_rate": video["r_frame_rate"],
            "video_codec": video["codec_name"], "audio_codec": audio["codec_name"],
        }))


asyncio.run(verify())
```

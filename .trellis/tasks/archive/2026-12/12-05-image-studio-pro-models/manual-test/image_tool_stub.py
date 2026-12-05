"""图像后处理「通用协议 v1」本地测试桩：仅用于手工走查平台流程，不是 AI 服务。

- 抠图：装了 rembg 时用 rembg（`uv pip install "rembg[cpu]"`，首次运行会下载模型）；
  否则按四边背景色做色距软抠图（带半透明过渡），足以验证带 Alpha、同尺寸、计费与对比流程。
- 超分：Lanczos 放大 + 轻微锐化，按 scale(2|4) 输出精确尺寸；不是 AI 细节重建。

运行（在 backend/ 目录，复用后端虚拟环境）：
    uv run python ../.trellis/tasks/12-05-image-studio-pro-models/manual-test/image_tool_stub.py

环境变量：
    STUB_PORT=9100        监听端口（只绑定 127.0.0.1）
    STUB_MODE=normal      normal | async | no_alpha | reject
        async     首次返回 202 + 任务号，轮询第 2 次才成功（验证异步轮询）
        no_alpha  抠图返回不带透明通道的图片（验证「服务未返回透明通道」失败）
        reject    超分一律 422 unsupported_option（验证不支持选项的报错）
    STUB_DELAY=1.5        每次处理前的等待秒数（便于观察工坊里的进度与「后台运行并关闭」）
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import uuid

import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse, Response
from PIL import Image, ImageFilter

MODE = os.environ.get("STUB_MODE", "normal").strip().lower()
DELAY = float(os.environ.get("STUB_DELAY", "1.5"))
PORT = int(os.environ.get("STUB_PORT", "9100"))

app = FastAPI(title="image-tool-stub")
_tasks: dict[str, dict] = {}

try:  # 可选：更真实的抠图效果
    from rembg import remove as _rembg_remove  # type: ignore
except Exception:  # noqa: BLE001
    _rembg_remove = None


def _encode(img: Image.Image, fmt: str) -> tuple[bytes, str]:
    buf = io.BytesIO()
    if fmt == "webp":
        img.save(buf, "WEBP", quality=92)
        return buf.getvalue(), "image/webp"
    img.save(buf, "PNG")
    return buf.getvalue(), "image/png"


def _soft_remove_bg(img: Image.Image) -> Image.Image:
    """以四边像素的平均色为背景，按色距做软 Alpha（距离 30 以内全透明，90 以上全不透明）。"""
    rgb = img.convert("RGB")
    w, h = rgb.size
    px = rgb.load()
    border = [px[x, 0] for x in range(w)] + [px[x, h - 1] for x in range(w)]
    border += [px[0, y] for y in range(h)] + [px[w - 1, y] for y in range(h)]
    bg = tuple(sum(c[i] for c in border) // len(border) for i in range(3))
    alpha = Image.new("L", (w, h))
    ap = alpha.load()
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            d = ((r - bg[0]) ** 2 + (g - bg[1]) ** 2 + (b - bg[2]) ** 2) ** 0.5
            ap[x, y] = max(0, min(255, int((d - 30) * 255 / 60)))
    out = rgb.convert("RGBA")
    out.putalpha(alpha.filter(ImageFilter.GaussianBlur(0.8)))
    return out


def _remove_bg(data: bytes) -> tuple[bytes, str]:
    src = Image.open(io.BytesIO(data))
    src.load()
    if MODE == "no_alpha":
        return _encode(src.convert("RGB"), "png")
    if _rembg_remove is not None:
        out = _rembg_remove(src.convert("RGBA"))
    else:
        out = _soft_remove_bg(src)
    return _encode(out.convert("RGBA"), "png")


def _upscale(data: bytes, scale: int, output_format: str) -> tuple[bytes, str]:
    src = Image.open(io.BytesIO(data))
    src.load()
    mode = "RGBA" if "A" in src.getbands() else "RGB"
    img = src.convert(mode).resize((src.width * scale, src.height * scale), Image.Resampling.LANCZOS)
    img = img.filter(ImageFilter.UnsharpMask(radius=2, percent=60, threshold=2))
    fmt = "png" if mode == "RGBA" else ("webp" if output_format == "webp" else "png")
    return _encode(img, fmt)


async def _respond(result: tuple[bytes, str]):
    if MODE == "async":
        task_id = uuid.uuid4().hex
        _tasks[task_id] = {"polls": 0, "result": result}
        return JSONResponse({"id": task_id, "status": "queued"}, status_code=202)
    body, mime = result
    return Response(content=body, media_type=mime)


@app.post("/v1/images/remove-background")
async def remove_background(
    image: UploadFile = File(...),
    model: str | None = Form(None),
    output_format: str = Form("png"),
    output: str = Form("rgba"),
):
    data = await image.read()
    print(f"[stub] remove-background model={model!r} bytes={len(data)} mode={MODE}", flush=True)
    await asyncio.sleep(DELAY)
    return await _respond(await asyncio.to_thread(_remove_bg, data))


@app.post("/v1/images/upscale")
async def upscale(
    image: UploadFile = File(...),
    scale: int = Form(...),
    model: str | None = Form(None),
    fidelity: float | None = Form(None),
    prompt: str | None = Form(None),
    output_format: str = Form("png"),
):
    data = await image.read()
    print(
        f"[stub] upscale scale={scale} fidelity={fidelity} prompt={prompt!r} "
        f"output_format={output_format} bytes={len(data)} mode={MODE}",
        flush=True,
    )
    if MODE == "reject" or scale not in (2, 4):
        return JSONResponse({"error": {"code": "unsupported_option", "message": "unsupported"}}, status_code=422)
    await asyncio.sleep(DELAY)
    return await _respond(await asyncio.to_thread(_upscale, data, scale, output_format))


@app.get("/v1/images/tasks/{task_id}")
async def poll(task_id: str):
    task = _tasks.get(task_id)
    if task is None:
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404)
    task["polls"] += 1
    if task["polls"] < 2:
        return JSONResponse({"id": task_id, "status": "running"})
    body, _ = task["result"]
    return JSONResponse({"id": task_id, "status": "succeeded", "b64_json": base64.b64encode(body).decode()})


if __name__ == "__main__":
    engine = "rembg" if _rembg_remove is not None else "色距软抠图（未安装 rembg）"
    print(f"[stub] 通用协议 v1 测试桩 http://127.0.0.1:{PORT}  mode={MODE}  抠图={engine}", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")

"""画布媒体上传、存回资产/分镜与独立复制测试。"""

import asyncio
import shutil
from io import BytesIO
from pathlib import Path
from uuid import uuid4

import pytest
from PIL import Image

from app.ai.images import MAX_COVER_BYTES
from app.plugins.drama.models import DramaAssetImage
from app.plugins.drama.video_models import DramaShotVideo
from tests.helpers import create_project, register

BASE = "/api/v1/plugins/drama"


def _png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (128, 72), color).save(buf, "PNG")
    return buf.getvalue()


async def _make_sample_mp4(tmp_path: Path) -> bytes:
    ffmpeg_bin = shutil.which("ffmpeg")
    ffprobe_bin = shutil.which("ffprobe")
    if not ffmpeg_bin or not ffprobe_bin:
        pytest.skip("视频上传测试需要 FFmpeg 和 FFprobe")
    out = tmp_path / "upload.mp4"
    proc = await asyncio.create_subprocess_exec(
        ffmpeg_bin,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=green:s=160x90:r=12",
        "-t",
        "1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-y",
        str(out),
    )
    assert await proc.wait() == 0
    return await asyncio.to_thread(out.read_bytes)


async def _enable_drama(system_admin):
    resp = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert resp.is_success, resp.text


async def test_upload_promote_and_duplicate_independence(app, client, system_admin, tmp_path):
    await _enable_drama(system_admin)
    sample_mp4 = await _make_sample_mp4(tmp_path)
    await register(client)
    project = await create_project(client)
    pid = project["id"]

    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "主剧"})).json()
    other_series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "他剧"})).json()
    sid = series["id"]

    char = (await client.post(f"{BASE}/series/{sid}/characters", json={"name": "沈宁"})).json()
    look = char["looks"][0]
    scene = (await client.post(f"{BASE}/series/{sid}/scenes", json={"location": "天台"})).json()
    prop = (await client.post(f"{BASE}/series/{sid}/props", json={"name": "怀表"})).json()
    ep = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "第一集"})).json()
    shot = (
        await client.post(
            f"{BASE}/episodes/{ep['id']}/shots",
            json={"title": "天台对峙", "video_prompt": "推近怀表", "duration_seconds": 5},
        )
    ).json()
    other_prop = (await client.post(f"{BASE}/series/{other_series['id']}/props", json={"name": "别剧道具"})).json()

    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "媒体板"})).json()["id"]
    n_text, n_img, n_vid = str(uuid4()), str(uuid4()), str(uuid4())
    assert (
        await client.post(
            f"{BASE}/canvases/{cid}/ops",
            json={
                "revision": 0,
                "ops": [
                    {"op": "add_node", "id": n_text, "type": "text", "x": 0, "y": 0, "text": "说明"},
                    {"op": "add_node", "id": n_img, "type": "image", "x": 100, "y": 0},
                    {"op": "add_node", "id": n_vid, "type": "video", "x": 200, "y": 0},
                ],
            },
        )
    ).is_success

    # 1. 上传类型与大小校验
    bad_text_up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_text}/upload",
        files={"file": ("a.png", _png_bytes((1, 2, 3)), "image/png")},
    )
    assert bad_text_up.status_code == 400
    bad_mime = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img}/upload",
        files={"file": ("fake.png", b"not-an-image", "image/png")},
    )
    assert bad_mime.status_code == 400
    too_big_img = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img}/upload",
        files={"file": ("big.png", b"\x89PNG\r\n\x1a\n" + b"0" * (MAX_COVER_BYTES + 10), "image/png")},
    )
    assert too_big_img.status_code == 400
    bad_vid = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_vid}/upload",
        files={"file": ("fake.mp4", b"not-a-video", "video/mp4")},
    )
    assert bad_vid.status_code == 400

    # 2. 合法图片与视频上传
    up_img = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img}/upload",
        files={"file": ("look.png", _png_bytes((220, 40, 80)), "image/png")},
    )
    assert up_img.status_code == 201, up_img.text
    img_res = up_img.json()
    assert img_res["source"] == "uploaded" and img_res["status"] == "ready"

    up_vid = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_vid}/upload",
        files={"file": ("clip.mp4", sample_mp4, "video/mp4")},
    )
    assert up_vid.status_code == 201, up_vid.text
    vid_res = up_vid.json()
    assert vid_res["source"] == "uploaded" and vid_res["duration_ms"] > 0 and vid_res["poster_object_id"]

    # 3. 存回造型 / 场景 / 道具：可见且不自动选定；跨剧拒绝
    for target_type, target_id in (("look", look["id"]), ("scene", scene["id"]), ("prop", prop["id"])):
        promoted = await client.post(
            f"{BASE}/canvases/{cid}/nodes/{n_img}/promote",
            json={"target_type": target_type, "target_id": target_id},
        )
        assert promoted.status_code == 201, promoted.text
        body = promoted.json()
        assert body["media_object_id"] != img_res["media_object_id"]
        asset_list = (await client.get(f"{BASE}/assets/{target_type}/{target_id}/images")).json()
        assert len(asset_list) == 1
        assert asset_list[0]["id"] == body["asset_image_id"]
        assert asset_list[0]["is_selected"] is False

    # 跨剧目标被拒
    cross_promote = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img}/promote",
        json={"target_type": "prop", "target_id": other_prop["id"]},
    )
    assert cross_promote.status_code == 404

    # 4. 存回分镜视频：可见、不自动选定、时长保留、媒体独立
    promoted_vid = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_vid}/promote",
        json={"target_type": "shot", "target_id": shot["id"]},
    )
    assert promoted_vid.status_code == 201, promoted_vid.text
    pv = promoted_vid.json()
    assert pv["media_object_id"] != vid_res["media_object_id"]
    assert pv["poster_object_id"] != vid_res["poster_object_id"]
    shot_vids = (await client.get(f"{BASE}/shots/{shot['id']}/videos")).json()
    assert len(shot_vids) == 1
    assert shot_vids[0]["id"] == pv["shot_video_id"]
    assert shot_vids[0]["is_selected"] is False
    assert shot_vids[0]["duration_ms"] == vid_res["duration_ms"]

    # 5. 目标达到上限（10）时拒绝存回
    async with app.state.sessionmaker.begin() as db:
        for _ in range(9):
            db.add(
                DramaAssetImage(
                    series_id=sid,
                    owner_type="look",
                    owner_id=look["id"],
                    source="generated",
                    status="failed",
                    error_message="fill",
                )
            )
            db.add(DramaShotVideo(shot_id=shot["id"], status="failed", error_message="fill"))
    full_img = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_img}/promote",
        json={"target_type": "look", "target_id": look["id"]},
    )
    assert full_img.status_code == 409
    full_vid = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{n_vid}/promote",
        json={"target_type": "shot", "target_id": shot["id"]},
    )
    assert full_vid.status_code == 409

    # 6. 复制节点（独立媒体副本），随后删除原画布结果不影响已存回的资产图、分镜视频与副本节点
    dup_resp = await client.post(f"{BASE}/canvases/{cid}/nodes/{n_img}/duplicate", json={"x": 500, "y": 500})
    assert dup_resp.status_code == 201, dup_resp.text
    dup_node = next(n for n in dup_resp.json()["nodes"] if n["id"] not in {n_text, n_img, n_vid})
    dup_media_id = dup_node["current_result"]["media_object_id"]
    assert dup_media_id and dup_media_id != img_res["media_object_id"]

    assert (await client.delete(f"{BASE}/canvas-results/{img_res['id']}")).status_code == 204
    assert (await client.delete(f"{BASE}/canvas-results/{vid_res['id']}")).status_code == 204

    # 原画布媒体不可读，但已存回的资产图、分镜视频和复制节点仍可读
    assert (await client.get(f"/api/v1/media/{img_res['media_object_id']}")).status_code == 404
    assert (await client.get(f"/api/v1/media/{vid_res['media_object_id']}")).status_code == 404
    assert (await client.get(f"/api/v1/media/{dup_media_id}")).status_code == 200
    look_imgs = (await client.get(f"{BASE}/assets/look/{look['id']}/images")).json()
    ready_look = next(i for i in look_imgs if i["status"] == "ready")
    assert (await client.get(f"/api/v1/media/{ready_look['media_object_id']}")).status_code == 200
    assert (await client.get(f"/api/v1/media/{pv['media_object_id']}")).status_code == 200

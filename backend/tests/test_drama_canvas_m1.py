"""M1 专项测试：视频首尾帧协议（4 厂商）、连线角色与唯一性、上游标脏传递、多候选并发生成及抽尾帧续拍。"""

from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import pytest
from PIL import Image

from app.ai.providers.base import AIProviderError, GeneratedImage, ImageInput
from app.ai.providers.video import (
    MiniMaxVideo,
    OpenAIVideo,
    VideoRequest,
    VolcengineVideo,
    WanVideo,
)
from app.ai.providers.video.base import content_items, media_entries
from app.media import ffmpeg
from app.plugins.drama.canvas_models import DramaCanvasEdge, DramaCanvasNode, DramaCanvasResult
from app.plugins.drama.services import canvas as canvas_svc
from app.plugins.drama.services.canvas_fingerprint import (
    FingerprintUpstream,
    compute_canvas_stale_map,
    compute_input_fingerprint,
)
from app.plugins.drama.services.canvas_run import UpstreamNodeSnapshot, assemble_inputs
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama, _make_sample_mp4, _png_bytes

BASE = "/api/v1/plugins/drama"


def _make_jpeg(width: int = 512, height: int = 512, color: tuple[int, int, int] = (80, 120, 100)) -> ImageInput:
    buf = BytesIO()
    Image.new("RGB", (width, height), color=color).save(buf, format="JPEG")
    return ImageInput(buf.getvalue(), "image/jpeg")


def test_video_providers_first_and_last_frame_capabilities_and_payloads():
    first = _make_jpeg(color=(200, 40, 40))
    last = _make_jpeg(color=(40, 40, 200))
    ref = _make_jpeg(color=(40, 200, 40))

    req = VideoRequest(
        prompt="镜头缓慢推进",
        model="doubao-seedance-2.0",
        duration_seconds=5,
        aspect_ratio="16:9",
        resolution="720p",
        images=(ref,),
        first_frame=first,
        last_frame=last,
    )
    entries = list(media_entries(req))
    assert [role for role, _, _ in entries] == ["first_frame", "last_frame", "reference_image"]

    items = content_items(req)
    assert items[0]["type"] == "text"
    assert [item["role"] for item in items[1:]] == ["first_frame", "last_frame", "reference_image"]

    # Volcengine / MiniMax / Wan 3.0 均支持首尾帧校验
    VolcengineVideo("k", None, 30, allow_private=True).validate(req)
    MiniMaxVideo("k", None, 30, allow_private=True).validate(
        VideoRequest(
            prompt="镜头推进",
            model="minimax-h3",
            duration_seconds=5,
            aspect_ratio="16:9",
            resolution="768p",
            first_frame=first,
            last_frame=last,
        )
    )
    WanVideo("k", "https://dashscope.aliyuncs.com/api/v1", 30, allow_private=True).validate(
        VideoRequest(
            prompt="镜头推进",
            model="wan3.0-video",
            duration_seconds=5,
            aspect_ratio="16:9",
            resolution="720p",
            first_frame=first,
            last_frame=last,
        )
    )

    # OpenAI Sora 仅支持首帧，传入尾帧明确报错
    oa = OpenAIVideo("k", "https://api.example.com/v1", 30, allow_private=True)
    oa.validate(
        VideoRequest(
            prompt="镜头推进",
            model="sora-2",
            duration_seconds=4,
            aspect_ratio="16:9",
            resolution="720p",
            first_frame=first,
        )
    )
    with pytest.raises(AIProviderError, match="不支持尾帧"):
        oa.validate(
            VideoRequest(
                prompt="镜头推进",
                model="sora-2",
                duration_seconds=4,
                aspect_ratio="16:9",
                resolution="720p",
                first_frame=first,
                last_frame=last,
            )
        )


def test_edge_role_validation_and_first_last_frame_assembly():
    nodes = {
        "img1": SimpleNamespace(type="image", ref_type=None),
        "img2": SimpleNamespace(type="image", ref_type=None),
        "img3": SimpleNamespace(type="image", ref_type=None),
        "vid": SimpleNamespace(type="video", ref_type=None),
        "txt": SimpleNamespace(type="text", ref_type=None),
        "aud": SimpleNamespace(type="audio", ref_type=None),
    }
    edges: set[tuple[str, str]] = set()
    roles: dict[tuple[str, str], str] = {}

    # 允许 img1 -> vid (first_frame) 与 img2 -> vid (last_frame)
    assert canvas_svc.validate_connection(nodes, edges, "img1", "vid", role="first_frame", edge_roles=roles) is None
    edges.add(("img1", "vid"))
    roles[("img1", "vid")] = "first_frame"

    # 同一视频节点不能再接第二个 first_frame
    err = canvas_svc.validate_connection(nodes, edges, "img2", "vid", role="first_frame", edge_roles=roles)
    assert err is not None and "首帧" in err

    assert canvas_svc.validate_connection(nodes, edges, "img2", "vid", role="last_frame", edge_roles=roles) is None
    edges.add(("img2", "vid"))
    roles[("img2", "vid")] = "last_frame"

    assert canvas_svc.validate_connection(nodes, edges, "img3", "vid", role="reference", edge_roles=roles) is None
    assert canvas_svc.validate_connection(nodes, edges, "aud", "vid", role="audio", edge_roles=roles) is None
    assert canvas_svc.validate_connection(nodes, edges, "aud", "txt", role="default", edge_roles=roles) is not None

    # 装配时首尾帧优先占用配额，剩余给参考图
    assembled = assemble_inputs(
        "video",
        "镜头推进",
        [
            UpstreamNodeSnapshot("img1", "image", 0, 0, edge_role="first_frame", media_object_id="m1"),
            UpstreamNodeSnapshot("img2", "image", 0, 100, edge_role="last_frame", media_object_id="m2"),
            UpstreamNodeSnapshot("img3", "image", 0, 200, edge_role="reference", media_object_id="m3"),
            UpstreamNodeSnapshot("aud", "audio", 0, 300, edge_role="audio", media_object_id="a1"),
        ],
        max_reference_images=2,
    )
    assert assembled.first_frame_node is not None and assembled.first_frame_node["media_object_id"] == "m1"
    assert assembled.last_frame_node is not None and assembled.last_frame_node["media_object_id"] == "m2"
    assert assembled.image_nodes == []
    assert len(assembled.dropped_image_nodes) == 1
    assert len(assembled.audio_nodes) == 1 and assembled.audio_nodes[0]["media_object_id"] == "a1"
    assert len(assembled.input_fingerprint) == 24


def test_stale_fingerprint_and_transitive_dag_propagation():
    t_id = str(uuid4())
    i_id = str(uuid4())
    v_id = str(uuid4())

    fp_img_initial = compute_input_fingerprint(
        "image",
        "人物肖像",
        {"aspect_ratio": "16:9"},
        [FingerprintUpstream(node_id=t_id, edge_role="default", out_kind="text", text="古风少年")],
    )
    fp_vid_initial = compute_input_fingerprint(
        "video",
        "缓慢推镜",
        {"duration_seconds": 5},
        [FingerprintUpstream(node_id=i_id, edge_role="first_frame", out_kind="image", media_object_id="img-obj-1")],
    )

    n_txt = DramaCanvasNode(id=t_id, canvas_id=1, type="text", text="古风少年", settings={})
    n_img = DramaCanvasNode(
        id=i_id, canvas_id=1, type="image", text="人物肖像", settings={"aspect_ratio": "16:9"}, current_result_id=11
    )
    n_vid = DramaCanvasNode(
        id=v_id, canvas_id=1, type="video", text="缓慢推镜", settings={"duration_seconds": 5}, current_result_id=12
    )
    edges = [
        DramaCanvasEdge(canvas_id=1, source_id=t_id, target_id=i_id, role="default"),
        DramaCanvasEdge(canvas_id=1, source_id=i_id, target_id=v_id, role="first_frame"),
    ]
    results = {
        11: DramaCanvasResult(
            id=11,
            node_id=i_id,
            kind="image",
            status="ready",
            source="generated",
            media_object_id="img-obj-1",
            params={"input_fingerprint": fp_img_initial},
        ),
        12: DramaCanvasResult(
            id=12,
            node_id=v_id,
            kind="video",
            status="ready",
            source="generated",
            media_object_id="vid-obj-1",
            duration_ms=5000,
            params={"input_fingerprint": fp_vid_initial},
        ),
    }

    # 未改动前均不过期
    fresh_map = compute_canvas_stale_map([n_txt, n_img, n_vid], edges, results, {})
    assert fresh_map[i_id][0] is False
    assert fresh_map[v_id][0] is False

    # 修改上游文本后，img 直接过期，vid 经 DAG 传递也自动过期
    n_txt.text = "赛博朋克少女"
    stale_map = compute_canvas_stale_map([n_txt, n_img, n_vid], edges, results, {})
    assert stale_map[i_id][0] is True
    assert "已变更" in stale_map[i_id][1]
    assert stale_map[v_id][0] is True
    assert "上游链路" in stale_map[v_id][1]


async def test_m1_http_multicandidate_stale_edge_role_and_extract_frame(
    app, client, system_admin, fake_llm, tmp_path
):
    await _enable_drama(system_admin)
    await register(client, "m1-e2e-author")
    project = await create_project(client)
    pid = project["id"]
    img_cfg = await create_ai_config(client, name="img-cfg", model_type="image", model="gpt-image-1", is_default=True)
    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "M1剧"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "M1画布"})).json()
    cid = canvas["id"]

    t_id = str(uuid4())
    i_id = str(uuid4())
    v_id = str(uuid4())
    resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": t_id, "type": "text", "x": 0, "y": 0, "text": "山巅剑客"},
                {"op": "add_node", "id": i_id, "type": "image", "x": 300, "y": 0, "settings": {"candidate_count": 4}},
                {"op": "add_node", "id": v_id, "type": "video", "x": 620, "y": 0, "text": "拔剑出鞘"},
                {"op": "add_edge", "source_id": t_id, "target_id": i_id},
                {"op": "add_edge", "source_id": i_id, "target_id": v_id, "role": "first_frame"},
            ],
        },
    )
    assert resp.status_code == 200, resp.text
    detail = resp.json()
    assert any(
        e["source_id"] == i_id and e["target_id"] == v_id and e["role"] == "first_frame"
        for e in detail["edges"]
    )

    # 切换边角色为 last_frame 再切回 first_frame
    resp2 = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": detail["revision"],
            "ops": [{"op": "update_edge", "source_id": i_id, "target_id": v_id, "role": "last_frame"}],
        },
    )
    assert resp2.status_code == 200, resp2.text
    assert any(e["role"] == "last_frame" for e in resp2.json()["edges"])

    # 1. 四候选并发生成
    for c in ((200, 10, 10), (10, 200, 10), (10, 10, 200), (200, 200, 10)):
        fake_llm.images.append(GeneratedImage(_png_bytes(320, 180, c), "image/png"))
    run_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{i_id}/run",
        json={"ai_config_id": img_cfg["id"], "count": 4},
    )
    assert run_resp.status_code == 202, run_resp.text
    done = await wait_task(client, run_resp.json())
    assert done["status"] == "succeeded"

    after_gen = (await client.get(f"{BASE}/canvases/{cid}")).json()
    img_node = next(n for n in after_gen["nodes"] if n["id"] == i_id)
    assert img_node["result_count"] == 4
    assert len(img_node["batch_results"]) == 4
    assert img_node["is_stale"] is False

    # 2. 修改上游文本 → 图片节点自动标脏
    edit_txt = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": after_gen["revision"],
            "ops": [{"op": "update_node", "id": t_id, "text": "雪夜孤狼"}],
        },
    )
    assert edit_txt.status_code == 200, edit_txt.text
    stale_img = next(n for n in edit_txt.json()["nodes"] if n["id"] == i_id)
    assert stale_img["is_stale"] is True

    # 3. 上传视频并抽尾帧续拍下一镜（需环境有 ffmpeg）
    try:
        ffmpeg.require_available()
    except Exception:
        return
    sample_mp4 = await _make_sample_mp4(tmp_path)
    up = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{v_id}/upload",
        files={"file": ("shot1.mp4", sample_mp4, "video/mp4")},
    )
    assert up.status_code == 201, up.text
    ext = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{v_id}/extract-frame",
        json={"position": "last", "spawn_next_video": True, "predict_next_prompt": True},
    )
    assert ext.status_code == 201, ext.text
    ext_data = ext.json()
    assert ext_data["image_node_id"] and ext_data["video_node_id"]
    assert "承接上镜尾帧续拍" in ext_data["predicted_prompt"]
    assert any(
        e["source_id"] == ext_data["image_node_id"]
        and e["target_id"] == ext_data["video_node_id"]
        and e["role"] == "first_frame"
        for e in ext_data["canvas"]["edges"]
    )

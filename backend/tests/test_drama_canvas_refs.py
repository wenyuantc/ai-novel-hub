"""画布引用节点测试：实时跟随源素材、来源删除标记、同剧校验、只读限制与素材侧栏数据源。"""

from io import BytesIO
from uuid import uuid4

from PIL import Image

from app.media import service as media_service
from app.plugins.drama.video_models import DramaShotVideo
from tests.helpers import create_project, register

BASE = "/api/v1/plugins/drama"


def _png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, "PNG")
    return buf.getvalue()


async def _enable_drama(system_admin):
    resp = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert resp.is_success, resp.text


async def test_canvas_reference_nodes_live_follow_deletion_and_readonly(app, client, system_admin):
    await _enable_drama(system_admin)
    user = await register(client)
    project = await create_project(client)
    pid = project["id"]

    series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "本剧"})).json()
    other_series = (await client.post(f"{BASE}/projects/{pid}/series", json={"title": "他剧"})).json()
    sid, other_sid = series["id"], other_series["id"]

    # 在本剧建角色造型、场景、道具、集与分镜
    char = (await client.post(f"{BASE}/series/{sid}/characters", json={"name": "林清"})).json()
    look = char["looks"][0]
    scene = (
        await client.post(
            f"{BASE}/series/{sid}/scenes",
            json={"location": "雨巷", "time_of_day": "夜晚", "image_prompt": "湿润青石板"},
        )
    ).json()
    prop = (
        await client.post(
            f"{BASE}/series/{sid}/props",
            json={"name": "油纸伞", "category": "手持", "image_prompt": "竹骨红伞"},
        )
    ).json()
    ep = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "第一集"})).json()
    shot = (
        await client.post(
            f"{BASE}/episodes/{ep['id']}/shots",
            json={"title": "雨中回眸", "video_prompt": "缓慢推进，林清撑伞回望", "duration_seconds": 5},
        )
    ).json()

    # 在他剧建一个道具
    other_prop = (await client.post(f"{BASE}/series/{other_sid}/props", json={"name": "他剧道具"})).json()

    # 为造型上传第一张图（自动选定）
    img1 = (
        await client.post(
            f"{BASE}/assets/look/{look['id']}/images/upload",
            files={"file": ("a.png", _png_bytes((200, 30, 30)), "image/png")},
        )
    ).json()
    # 为分镜写入一个已选定视频
    async with app.state.sessionmaker() as db:
        async def _vid_chunks():
            yield b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41" + b"\x00" * 32

        vid_obj = await media_service.store(
            db,
            owner_id=user["id"],
            scope="project",
            project_id=pid,
            plugin_id="drama",
            kind="video",
            mime="video/mp4",
            source=_vid_chunks(),
            max_bytes=1024 * 1024,
            origin="upload",
        )
        sv = DramaShotVideo(
            shot_id=shot["id"],
            status="ready",
            media_object_id=vid_obj.id,
            duration_ms=4200,
            is_selected=True,
        )
        db.add(sv)
        await db.commit()

    cid = (await client.post(f"{BASE}/series/{sid}/canvases", json={"name": "引用板"})).json()["id"]

    # 1. 引用他剧素材被拒
    cross = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_node",
                    "id": str(uuid4()),
                    "type": "image",
                    "ref_type": "prop",
                    "ref_id": other_prop["id"],
                }
            ],
        },
    )
    assert cross.status_code == 400 and cross.json()["code"] == "canvas_ref_invalid"

    # 2. 拖入造型、场景、道具、分镜
    n_look, n_scene, n_prop, n_shot = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
    added = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": n_look, "type": "image", "ref_type": "look", "ref_id": look["id"]},
                {"op": "add_node", "id": n_scene, "type": "image", "ref_type": "scene", "ref_id": scene["id"]},
                {"op": "add_node", "id": n_prop, "type": "image", "ref_type": "prop", "ref_id": prop["id"]},
                {"op": "add_node", "id": n_shot, "type": "video", "ref_type": "shot", "ref_id": shot["id"]},
            ],
        },
    )
    assert added.status_code == 200, added.text
    nodes = {n["id"]: n for n in added.json()["nodes"]}
    assert nodes[n_look]["reference"]["media_object_id"] == img1["media_object_id"]
    assert nodes[n_look]["reference"]["deleted"] is False
    assert nodes[n_look]["reference"]["title"] == f"林清·{look['name']}"
    assert nodes[n_scene]["reference"]["title"] == "雨巷（夜晚）"
    assert nodes[n_prop]["reference"]["title"] == "油纸伞"
    assert nodes[n_shot]["reference"]["prompt"] == "缓慢推进，林清撑伞回望"
    assert nodes[n_shot]["reference"]["media_object_id"] == vid_obj.id
    assert nodes[n_shot]["reference"]["duration_ms"] == 4200

    # 3. 资产页上传第二张图并切换选定，画布实时读到新图（D19）
    img2 = (
        await client.post(
            f"{BASE}/assets/look/{look['id']}/images/upload",
            files={"file": ("b.png", _png_bytes((30, 200, 30)), "image/png")},
        )
    ).json()
    switched = await client.patch(f"{BASE}/asset-images/{img2['id']}", json={"is_selected": True})
    assert switched.is_success
    refreshed = {n["id"]: n for n in (await client.get(f"{BASE}/canvases/{cid}")).json()["nodes"]}
    assert refreshed[n_look]["reference"]["media_object_id"] == img2["media_object_id"]

    # 4. 引用节点内容只读（改 text/settings 被拒，改坐标允许）
    bad_edit = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 1, "ops": [{"op": "update_node", "id": n_look, "text": "试图改写"}]},
    )
    assert bad_edit.status_code == 400 and bad_edit.json()["code"] == "canvas_ref_readonly"

    ok_move = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={"revision": 1, "ops": [{"op": "update_node", "id": n_look, "x": 180, "y": 240}]},
    )
    assert ok_move.status_code == 200

    # 5. 来源被删除后，节点保留并标记为来源已删除
    del_prop = await client.delete(f"{BASE}/props/{prop['id']}?revision={prop['revision']}")
    assert del_prop.status_code == 204
    after_del = {n["id"]: n for n in (await client.get(f"{BASE}/canvases/{cid}")).json()["nodes"]}
    assert after_del[n_prop]["reference"]["deleted"] is True
    assert after_del[n_prop]["reference"]["title"] == "来源已删除"

    # 6. 素材侧栏数据源包含本剧全部有效造型、场景、道具与分镜
    sources = (await client.get(f"{BASE}/series/{sid}/canvas-sources")).json()
    assert len(sources["looks"]) == 1 and sources["looks"][0]["media_object_id"] == img2["media_object_id"]
    assert len(sources["scenes"]) == 1 and sources["scenes"][0]["id"] == scene["id"]
    assert sources["props"] == []
    assert len(sources["shots"]) == 1 and sources["shots"][0]["media_object_id"] == vid_obj.id

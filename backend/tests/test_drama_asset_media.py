"""图片任务、上传与参考图使用真实的业务受理/媒体路径。"""

from io import BytesIO

import pytest
from PIL import Image
from sqlalchemy import select

from app.ai.providers.base import GeneratedImage, ImageCapabilityError
from app.models import AiUsageCall, Character, Task
from app.plugins.drama.models import (
    DramaCharacter,
    DramaEpisode,
    DramaLook,
    DramaProp,
    DramaScene,
    DramaSeries,
    DramaShot,
    DramaShotLook,
    DramaShotProp,
)
from app.plugins.drama.services.references import replace_mentions, resolve
from tests.helpers import Gate, create_ai_config, create_project, register, task_params, wait_task
from tests.test_drama_image_task import target as target

BASE = "/api/v1/plugins/drama"


def png(*, square=False):
    output = BytesIO()
    Image.new("RGB", (96, 96) if square else (160, 90), "#665599").save(output, "PNG")
    return output.getvalue()


@pytest.fixture
async def media_targets(app, target):
    sid, lid = target
    async with app.state.sessionmaker() as db:
        episode = DramaEpisode(series_id=sid, number=1, title="第一集")
        scene = DramaScene(series_id=sid, location="山门", description="木门和青石台阶")
        prop = DramaProp(series_id=sid, name="铜铃", description="青铜雕花")
        look = await db.get(DramaLook, lid)
        second = DramaLook(character_id=look.character_id, name="礼服")
        db.add_all([episode, scene, prop, second])
        await db.flush()
        shot = DramaShot(
            episode_id=episode.id,
            position=10,
            title="山门相遇",
            scene_id=scene.id,
            video_prompt="@小溪・礼服 手持 @铜铃 ，站在 @山门 。@小溪转头。",
        )
        db.add(shot)
        await db.flush()
        db.add_all(
            [
                DramaShotLook(shot_id=shot.id, look_id=lid),
                DramaShotLook(shot_id=shot.id, look_id=second.id),
                DramaShotProp(shot_id=shot.id, prop_id=prop.id),
            ]
        )
        await db.commit()
        return {
            "sid": sid,
            "lid": lid,
            "other": second.id,
            "scene": scene.id,
            "prop": prop.id,
            "eid": episode.id,
            "shot": shot.id,
        }


async def upload(client, kind, identifier, *, square=False):
    return await client.post(
        f"{BASE}/assets/{kind}/{identifier}/images/upload",
        files={"file": ("素材.png", png(square=square), "image/png")},
    )


async def test_scene_and_prop_upload_select_delete_and_library(client, media_targets):
    scene = media_targets["scene"]
    first = await upload(client, "scene", scene)
    assert first.status_code == 201, first.text
    assert first.json()["source"] == "uploaded" and first.json()["is_selected"]
    second = await upload(client, "scene", scene)
    assert second.status_code == 201 and not second.json()["is_selected"], second.text
    prop = await upload(client, "prop", media_targets["prop"], square=True)
    assert prop.status_code == 201 and prop.json()["owner_type"] == "prop", prop.text
    rows = (await client.get(f"{BASE}/series/{media_targets['sid']}/assets")).json()
    assert rows["scenes"][0]["selected_image"]["id"] == first.json()["id"]
    assert rows["props"][0]["image_count"] == 1
    path = f"{BASE}/asset-images/{second.json()['id']}"
    assert (await client.patch(path, json={"is_selected": True})).json()["is_selected"]
    assert (await client.delete(path)).status_code == 204
    assert (await client.get(f"/api/v1/media/{second.json()['media_object_id']}")).status_code == 404
    (remaining,) = (await client.get(f"{BASE}/assets/scene/{scene}/images")).json()
    assert remaining["id"] == first.json()["id"] and remaining["is_selected"]
    invalid = await client.post(
        f"{BASE}/assets/scene/{scene}/images/upload", files={"file": ("x.png", b"not an image", "image/png")}
    )
    assert invalid.status_code == 400
    wrong = await client.post(
        f"{BASE}/assets/scene/{scene}/images/upload", files={"file": ("x.jpg", png(), "image/jpeg")}
    )
    assert wrong.status_code == 400


async def test_import_novel_thumbnail_then_reference_default_generation(app, client, media_targets, fake_llm):
    from app.services import setting_image_service
    from app.services.setting_image_codec import normalize_image_async

    async with app.state.sessionmaker() as db:
        series = await db.get(DramaSeries, media_targets["sid"])
        look = await db.get(DramaLook, media_targets["lid"])
        character = await db.get(DramaCharacter, look.character_id)
        novel = Character(project_id=series.project_id, name=character.name, ai_mode="always")
        db.add(novel)
        await db.flush()
        character.novel_character_id = novel.id
        image = await normalize_image_async(png(), "image/png")
        await setting_image_service.set_book_image_without_commit(db, series.project_id, "character", novel.id, image)
        await db.commit()
    copied = await client.post(f"{BASE}/assets/look/{media_targets['lid']}/images/from-novel")
    assert copied.status_code == 201, copied.text
    assert copied.json()["source"] == "novel"
    fake_llm.images.append(GeneratedImage(png(), "image/png"))
    task = await client.post(
        f"{BASE}/series/{media_targets['sid']}/tasks",
        json={
            "kind": "drama.image",
            "targets": [{"type": "look", "id": media_targets["lid"]}],
        },
    )
    assert task.status_code == 202, task.text
    assert (await wait_task(client, task.json(), within=20))["status"] == "succeeded"
    assert fake_llm.image_calls[0]["options"].references
    latest, _ = (await client.get(f"{BASE}/assets/look/{media_targets['lid']}/images")).json()
    assert latest["reference_image_ids"] == [copied.json()["id"]]


async def test_batch_images_keep_successes_after_middle_failure(client, app, media_targets, fake_llm):
    fake_llm.images.extend(
        [
            GeneratedImage(png(), "image/png"),
            ImageCapabilityError("该场景模型暂不可用"),
            GeneratedImage(png(square=True), "image/png"),
        ]
    )
    targets = [
        {"type": "look", "id": media_targets["lid"]},
        {"type": "scene", "id": media_targets["scene"]},
        {"type": "prop", "id": media_targets["prop"]},
    ]
    task = await client.post(
        f"{BASE}/series/{media_targets['sid']}/tasks",
        json={
            "kind": "drama.image",
            "targets": targets,
        },
    )
    assert task.status_code == 202, task.text
    final = await wait_task(client, task.json(), within=30)
    assert final["status"] == "succeeded", final
    async with app.state.sessionmaker() as db:
        saved = await db.get(Task, final["id"])
        assert saved.result["succeeded"] == 2 and saved.result["failed"] == 1
    assert len(fake_llm.image_calls) == 3
    assert fake_llm.image_calls[-1]["options"].aspect_ratio == "1:1"
    for item, state in zip(targets, ("ready", "failed", "ready"), strict=True):
        (row,) = (await client.get(f"{BASE}/assets/{item['type']}/{item['id']}/images")).json()
        assert row["status"] == state
    async with app.state.sessionmaker() as db:
        assert len(list(await db.scalars(select(AiUsageCall).where(AiUsageCall.task_id == final["id"])))) == 3


async def test_references_order_missing_limit_mentions_and_preview(app, client, media_targets):
    for kind, key in (("scene", "scene"), ("look", "lid"), ("prop", "prop")):
        result = await upload(client, kind, media_targets[key])
        assert result.status_code == 201, result.text
    async with app.state.sessionmaker() as db:
        shot = await db.get(DramaShot, media_targets["shot"])
        limited = await resolve(db, shot, max_images=2)
        assert [ref["owner_type"] for ref in limited["references"]] == ["scene", "look"]
        assert limited["missing"] == [{"owner_type": "look", "owner_id": media_targets["other"], "name": "小溪·礼服"}]
        assert [ref["owner_type"] for ref in limited["dropped"]] == ["prop"]
        assert "@图片2小溪·雨衣转头" in limited["prompt"]
        assert "@小溪・礼服" in limited["prompt"]  # 缺图造型不能退化为默认脸。
    config = await create_ai_config(client, name="视频", model_type="video", model="sora-2")
    response = await client.get(
        f"{BASE}/shots/{media_targets['shot']}/references", params={"ai_config_id": config["id"]}
    )
    assert response.is_success, response.text
    assert response.json()["max_reference_images"] >= 0


def test_mentions_longest_separator_and_idempotence():
    aliases = {"阿宁": (1, "阿宁·常服"), "阿宁·常服": (1, "阿宁·常服"), "阿宁·礼服": (2, "阿宁·礼服")}
    prompt = "@阿宁·礼服 与 @阿宁・常服 ，@阿宁•礼服，@阿宁。"
    actual = replace_mentions(prompt, aliases)
    assert actual == "@图片2阿宁·礼服 与 @图片1阿宁·常服 ，@图片2阿宁·礼服，@图片1阿宁·常服。"
    assert replace_mentions(actual, aliases) == actual
    assert replace_mentions("@阿宁·失图 @阿宁·礼服 @阿宁", aliases | {"阿宁·失图": None}) == (
        "@阿宁·失图 @图片2阿宁·礼服 @图片1阿宁·常服"
    )


async def test_batch_cancel_does_not_send_remaining_targets(client, app, media_targets, fake_llm):
    gate = Gate()
    fake_llm.image_after_gates.append(gate)
    fake_llm.images.extend([GeneratedImage(png(), "image/png"), GeneratedImage(png(), "image/png")])
    submitted = await client.post(
        f"{BASE}/series/{media_targets['sid']}/tasks",
        json={
            "kind": "drama.image",
            "targets": [{"type": "look", "id": media_targets["lid"]}, {"type": "scene", "id": media_targets["scene"]}],
        },
    )
    assert submitted.status_code == 202, submitted.text
    try:
        await gate.wait_reached(15)
        duplicate = await client.post(
            f"{BASE}/series/{media_targets['sid']}/tasks",
            json={
                "kind": "drama.image",
                "targets": [{"type": "scene", "id": media_targets["scene"]}],
            },
        )
        assert duplicate.status_code == 409
        cancelled = await client.post(
            f"/api/v1/tasks/{submitted.json()['id']}/cancel", params=task_params(submitted.json())
        )
        assert cancelled.is_success, cancelled.text
    finally:
        gate.release()
    assert (await wait_task(client, submitted.json(), within=20))["status"] == "cancelled"
    assert len(fake_llm.image_calls) == 1
    for kind, identifier in (("look", media_targets["lid"]), ("scene", media_targets["scene"])):
        (row,) = (await client.get(f"{BASE}/assets/{kind}/{identifier}/images")).json()
        assert row["status"] == "failed" and row["media_object_id"] is None


async def test_upload_viewer_hidden_resource_and_batch_budget(app, client, make_client, media_targets):
    series = (await client.get(f"{BASE}/series/{media_targets['sid']}")).json()
    viewer = make_client()
    await register(viewer, "image-media-viewer")
    assert (await upload(viewer, "scene", media_targets["scene"])).status_code == 404
    invitation = (
        await client.post(
            f"/api/v1/projects/{series['project_id']}/collaborators",
            json={
                "username": "image-media-viewer",
                "role": "viewer",
            },
        )
    ).json()
    accepted = await viewer.post(
        f"/api/v1/collaboration/invitations/project/{invitation['invitation_id']}/accept",
        json={"expected_revision": invitation["revision"]},
    )
    assert accepted.is_success, accepted.text
    assert (await upload(viewer, "scene", media_targets["scene"])).status_code == 403
    configs = (await client.get("/api/v1/ai-configs")).json()
    config_id = configs[0]["id"]
    price_url = f"/api/v1/ai-configs/{config_id}/price"
    version = (await client.get(price_url)).json()["version"]
    assert (
        await client.put(price_url, json={"expected_version": version, "price": {"currency": "CNY", "per_image": "1"}})
    ).is_success
    budget = await client.put(
        f"/api/v1/projects/{series['project_id']}/ai-usage/budgets/CNY", json={"limit": "1.5", "threshold_percent": 80}
    )
    assert budget.is_success, budget.text
    submitted = await client.post(
        f"{BASE}/series/{media_targets['sid']}/tasks",
        json={
            "kind": "drama.image",
            "targets": [{"type": "look", "id": media_targets["lid"]}, {"type": "scene", "id": media_targets["scene"]}],
        },
    )
    assert submitted.status_code == 400 and "预算" in submitted.text
    assert (await client.get(f"{BASE}/assets/scene/{media_targets['scene']}/images")).json() == []


async def test_readonly_reference_preview_never_resolves_private_models(
    client,
    make_client,
    system_admin,
    media_targets,
    monkeypatch,
):
    from app.services import project_ai_config

    for kind, key in (("scene", "scene"), ("look", "lid")):
        response = await upload(client, kind, media_targets[key])
        assert response.status_code == 201, response.text
    series = (await client.get(f"{BASE}/series/{media_targets['sid']}")).json()
    viewer = make_client()
    await register(viewer, "reference-viewer")
    url = f"{BASE}/shots/{media_targets['shot']}/references"
    assert (await viewer.get(url)).status_code == 404
    invitation = (
        await client.post(
            f"/api/v1/projects/{series['project_id']}/collaborators",
            json={
                "username": "reference-viewer",
                "role": "viewer",
            },
        )
    ).json()
    accepted = await viewer.post(
        f"/api/v1/collaboration/invitations/project/{invitation['invitation_id']}/accept",
        json={"expected_revision": invitation["revision"]},
    )
    assert accepted.is_success, accepted.text
    read = await viewer.get(url)
    assert read.status_code == 200, read.text
    data = read.json()
    assert data["max_reference_images"] is None and data["dropped"] == []
    assert [item["owner_type"] for item in data["references"]] == ["scene", "look"]
    assert "@图片1山门" in data["prompt"] and data["missing"]

    async def no_private_models(*args, **kwargs):
        raise AssertionError("只读参考预览不可解析或查看任何私人模型")

    monkeypatch.setattr(project_ai_config, "resolve_project_model", no_private_models)
    private_config = (await client.get("/api/v1/ai-configs")).json()[0]["id"]
    for actor in (viewer, system_admin):
        for config_id in (private_config, 99999999):
            result = await actor.get(url, params={"ai_config_id": config_id})
            assert result.status_code == 200 and result.json() == data, result.text
    other_book = await create_project(client, title="未共享作品")
    other_series = (await client.post(f"{BASE}/projects/{other_book['id']}/series", json={"title": "另一部剧"})).json()
    other_episode = (
        await client.post(f"{BASE}/series/{other_series['id']}/episodes", json={"title": "别书第一集"})
    ).json()
    other_shot = (await client.post(f"{BASE}/episodes/{other_episode['id']}/shots", json={"title": "别书镜头"})).json()
    assert (
        await viewer.get(f"{BASE}/shots/{other_shot['id']}/references", params={"ai_config_id": private_config})
    ).status_code == 404
    rejected = await viewer.post(
        f"{BASE}/episodes/{media_targets['eid']}/tasks",
        json={
            "kind": "drama.video",
            "shot_ids": [media_targets["shot"]],
            "ai_config_id": private_config,
        },
    )
    assert rejected.status_code == 403, rejected.text

"""素材与批量任务读取持久配额，降额不破坏已预留版本。"""

import pytest
from pydantic import ValidationError
from sqlalchemy import func, select

from app.ai.providers.base import GeneratedImage
from app.core.errors import BadRequestError
from app.models import Task
from app.plugins.drama.image_handler import ImageStart
from app.plugins.drama.models import DramaAssetImage, DramaProp, DramaShot
from app.plugins.drama.services import task_start
from app.plugins.drama.services.task_material import StartDramaTask
from app.plugins.drama.settings import DRAMA_HARD_LIMITS
from app.plugins.drama.video_models import DramaShotVideo
from app.plugins.drama.video_schemas import VideoStart
from tests.helpers import Gate, create_ai_config, task_params, wait_task
from tests.test_drama_asset_media import media_targets as media_targets
from tests.test_drama_asset_media import png, upload
from tests.test_drama_image_task import target as target
from tests.test_drama_videos import begin, versions
from tests.test_drama_videos import drama_video as drama_video

BASE = "/api/v1/plugins/drama"
SETTINGS = "/api/v1/admin/plugins/drama/settings"


async def configure(admin, **changes):
    current = await admin.get(SETTINGS)
    assert current.status_code == 200, current.text
    saved = await admin.patch(SETTINGS, json={"revision": current.json()["revision"], "changes": changes})
    assert saved.status_code == 200, saved.text


@pytest.mark.parametrize("kind,key", [("look", "lid"), ("scene", "scene"), ("prop", "prop")])
async def test_asset_upload_history_limit_keeps_existing_rows_editable(
    app, client, system_admin, media_targets, kind, key,
):
    identifier = media_targets[key]
    async with app.state.sessionmaker() as db:
        db.add_all(DramaAssetImage(
            series_id=media_targets["sid"], owner_type=kind, owner_id=identifier,
            source="generated", status="failed", error_message="保留的历史记录",
        ) for _ in range(10))
        await db.commit()
    await configure(system_admin, max_images_per_asset=11)
    added = await upload(client, kind, identifier, square=kind == "prop")
    assert added.status_code == 201, added.text
    await configure(system_admin, max_images_per_asset=1)
    history = await client.get(f"{BASE}/assets/{kind}/{identifier}/images")
    assert history.status_code == 200 and len(history.json()) == 11, history.text
    selected = await client.patch(f"{BASE}/asset-images/{added.json()['id']}", json={"is_selected": True})
    assert selected.status_code == 200, selected.text
    rejected = await upload(client, kind, identifier, square=kind == "prop")
    assert rejected.status_code == 409 and "1 张" in rejected.text, rejected.text
    removed = await client.delete(f"{BASE}/asset-images/{added.json()['id']}")
    assert removed.status_code == 204, removed.text
    assert len((await client.get(f"{BASE}/assets/{kind}/{identifier}/images")).json()) == 10


async def test_reserved_image_can_finish_after_limit_is_reduced(
    app, client, system_admin, media_targets, fake_llm,
):
    async with app.state.sessionmaker() as db:
        db.add_all(DramaAssetImage(
            series_id=media_targets["sid"], owner_type="scene", owner_id=media_targets["scene"],
            source="generated", status="failed", error_message="旧记录",
        ) for _ in range(10))
        await db.commit()
    await configure(system_admin, max_images_per_asset=11)
    gate = Gate()
    fake_llm.image_after_gates.append(gate)
    fake_llm.images.append(GeneratedImage(png(), "image/png"))
    submitted = await client.post(f"{BASE}/series/{media_targets['sid']}/tasks", json={
        "kind": "drama.image", "targets": [{"type": "scene", "id": media_targets["scene"]}],
    })
    assert submitted.status_code == 202, submitted.text
    try:
        await gate.wait_reached(15)
        await configure(system_admin, max_images_per_asset=1)
    finally:
        gate.release()
    done = await wait_task(client, submitted.json(), within=20)
    assert done["status"] == "succeeded", done
    history = (await client.get(f"{BASE}/assets/scene/{media_targets['scene']}/images")).json()
    assert len(history) == 11 and history[0]["status"] == "ready"


@pytest.mark.parametrize("kind,key,ceiling", [
    ("drama.image", "targets", DRAMA_HARD_LIMITS.max_batch_image_targets),
    ("drama.prompts", "targets", DRAMA_HARD_LIMITS.max_batch_prompt_targets),
    ("drama.video", "shot_ids", DRAMA_HARD_LIMITS.max_batch_video_shots),
])
def test_batch_request_models_use_safety_ceiling(kind, key, ceiling):
    model = {"drama.image": ImageStart, "drama.prompts": StartDramaTask, "drama.video": VideoStart}[kind]
    items = list(range(1, ceiling + 1)) if key == "shot_ids" else [
        {"type": "prop", "id": value} for value in range(1, ceiling + 1)
    ]
    assert len(getattr(model.model_validate({"kind": kind, key: items}), key)) == ceiling
    overflow = ceiling + 1 if key == "shot_ids" else {"type": "prop", "id": ceiling + 1}
    with pytest.raises(ValidationError):
        model.model_validate({"kind": kind, key: [*items, overflow]})


@pytest.mark.parametrize("kind,setting,count", [
    ("drama.image", "max_batch_image_targets", 31),
    ("drama.prompts", "max_batch_prompt_targets", 201),
    ("drama.video", "max_batch_video_shots", 126),
])
async def test_larger_batch_limits_are_admitted_without_restart(
    app, client, system_admin, media_targets, paused_task_dispatch, kind, setting, count,
):
    config = await create_ai_config(
        client, model_type="video" if kind == "drama.video" else "image" if kind == "drama.image" else "text",
        model="sora-2" if kind == "drama.video" else "test-model",
    )
    async with app.state.sessionmaker() as db:
        if kind == "drama.video":
            rows = [DramaShot(
                episode_id=media_targets["eid"], position=(index + 2) * 10,
                title=f"新增镜头{index}", video_prompt="雪山上的风", duration_seconds=8,
            ) for index in range(count)]
        else:
            rows = [DramaProp(series_id=media_targets["sid"], name=f"道具{index}") for index in range(count)]
        db.add_all(rows)
        await db.commit()
        ids = [row.id for row in rows]
    await configure(system_admin, **{setting: count})
    payload = {"kind": kind, "ai_config_id": config["id"]}
    payload.update({"shot_ids": ids} if kind == "drama.video" else {
        "targets": [{"type": "prop", "id": value} for value in ids],
    })
    location = f"episodes/{media_targets['eid']}" if kind == "drama.video" else f"series/{media_targets['sid']}"
    if kind == "drama.video":
        price_url = f"/api/v1/ai-configs/{config['id']}/price"
        version = (await client.get(price_url)).json()["version"]
        priced = await client.put(price_url, json={
            "expected_version": version, "price": {"currency": "CNY", "per_video_second": "1"},
        })
        assert priced.is_success, priced.text
        budget_url = "/api/v1/ai-usage/budgets/CNY"
        assert (await client.put(budget_url, json={"limit": "1007", "threshold_percent": 80})).is_success
        unaffordable = await client.post(f"{BASE}/{location}/tasks", json=payload)
        assert unaffordable.status_code == 400 and "预算" in unaffordable.text, unaffordable.text
        async with app.state.sessionmaker() as db:
            assert await db.scalar(select(func.count()).select_from(DramaShotVideo)) == 0
        assert (await client.put(budget_url, json={"limit": "1008", "threshold_percent": 80})).is_success
    submitted = await client.post(f"{BASE}/{location}/tasks", json=payload)
    assert submitted.status_code == 202, submitted.text
    async with app.state.sessionmaker() as db:
        task = await db.get(Task, submitted.json()["id"])
        assert task.status == "queued"
        if kind == "drama.image":
            assert await db.scalar(select(func.count()).select_from(DramaAssetImage)) == count
        elif kind == "drama.video":
            assert await db.scalar(select(func.count()).select_from(DramaShotVideo)) == count


@pytest.mark.parametrize("kind,setting", [
    ("drama.image", "max_batch_image_targets"),
    ("drama.prompts", "max_batch_prompt_targets"),
    ("drama.video", "max_batch_video_shots"),
])
@pytest.mark.parametrize("change_during_admission", [False, True])
async def test_batch_limits_reject_before_partial_reservations(
    app, client, system_admin, media_targets, paused_task_dispatch, monkeypatch,
    kind, setting, change_during_admission,
):
    config = await create_ai_config(
        client, model_type="video" if kind == "drama.video" else "image" if kind == "drama.image" else "text",
        model="sora-2" if kind == "drama.video" else "test-model",
    )
    async with app.state.sessionmaker() as db:
        first = await db.get(DramaShot, media_targets["shot"])
        first.duration_seconds = 4
        second = DramaShot(
            episode_id=media_targets["eid"], position=20, title="镜头2", video_prompt="雪山", duration_seconds=4,
        )
        db.add(second)
        await db.commit()
        shot_ids = [first.id, second.id]
    await configure(system_admin, **{setting: 2 if change_during_admission else 1})
    if change_during_admission:
        original = task_start.prepare_task_admission

        async def lower_before_claim(*args, **kwargs):
            await configure(system_admin, **{setting: 1})
            return await original(*args, **kwargs)

        monkeypatch.setattr(task_start, "prepare_task_admission", lower_before_claim)
    payload = {"kind": kind, "ai_config_id": config["id"]}
    payload.update({"shot_ids": shot_ids} if kind == "drama.video" else {"targets": [
        {"type": "scene", "id": media_targets["scene"]}, {"type": "prop", "id": media_targets["prop"]},
    ]})
    location = f"episodes/{media_targets['eid']}" if kind == "drama.video" else f"series/{media_targets['sid']}"
    rejected = await client.post(f"{BASE}/{location}/tasks", json=payload)
    assert rejected.status_code == 400 and "最多 1 项" in rejected.text, rejected.text
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(Task)) == 0
        assert await db.scalar(select(func.count()).select_from(DramaAssetImage)) == 0
        assert await db.scalar(select(func.count()).select_from(DramaShotVideo)) == 0


async def test_video_retry_reuses_reserved_version_after_limit_reduction(
    app, client, system_admin, drama_video, monkeypatch,
):
    from app.media import ffmpeg

    d = drama_video
    async with app.state.sessionmaker() as db:
        db.add_all(DramaShotVideo(
            shot_id=d["shots"][0], status="failed", params={}, error_message="旧版",
        ) for _ in range(10))
        await db.commit()
    await configure(system_admin, max_videos_per_shot=11)
    original = ffmpeg.extract_poster
    attempts = []

    async def transient(*args, **kwargs):
        attempts.append(True)
        if len(attempts) == 1:
            raise BadRequestError("临时海报处理失败")
        return await original(*args, **kwargs)

    monkeypatch.setattr(ffmpeg, "extract_poster", transient)
    first = await begin(client, d, [d["shots"][0]])
    assert first.status_code == 202, first.text
    failed = await wait_task(client, first.json(), within=30)
    assert failed["status"] == "failed", failed
    before = max(await versions(client, d), key=lambda row: row["id"])
    await configure(system_admin, max_videos_per_shot=1)
    resumed = await client.post(f"/api/v1/tasks/{failed['id']}/retry", params=task_params(failed))
    assert resumed.status_code == 202, resumed.text
    done = await wait_task(client, resumed.json(), within=30)
    assert done["status"] == "succeeded", done
    history = await versions(client, d)
    after = max(history, key=lambda row: row["id"])
    assert len(history) == 11 and (after["id"], after["status"]) == (before["id"], "ready")
    assert len(d["submitted"]) == 1
    selected = await client.patch(f"{BASE}/shot-videos/{after['id']}", json={"is_selected": True})
    assert selected.status_code == 200, selected.text
    rejected = await begin(client, d, [d["shots"][0]])
    assert rejected.status_code == 409 and "1 个视频版本" in rejected.text, rejected.text
    assert (await client.delete(f"{BASE}/shot-videos/{after['id']}")).status_code == 204

"""短剧声明、运行时容量、降额兼容与文字任务的真实 HTTP 回归。"""

import json
from dataclasses import asdict

import pytest

from app.core.errors import BadRequestError
from app.plugins.drama.models import DramaEpisode, DramaSeries, DramaShot
from app.plugins.drama.prompts import parse_output
from app.plugins.drama.services.episodes import get_episode
from app.plugins.drama.services.shots import replace_shots
from app.plugins.drama.settings import DRAMA_HARD_LIMITS, DRAMA_SETTINGS_SCHEMA, DramaSettings
from app.plugins.registry import use_registry
from tests.helpers import create_ai_config
from tests.test_drama_episodes import BASE, setup_series
from tests.test_drama_workflow import generate

SETTINGS = "/api/v1/admin/plugins/drama/settings"


async def configure(admin, **changes):
    current = await admin.get(SETTINGS)
    assert current.is_success, current.text
    saved = await admin.patch(SETTINGS, json={"revision": current.json()["revision"], "changes": changes})
    assert saved.is_success, saved.text
    return saved.json()


def test_eighteen_setting_defaults_ranges_and_groups():
    expected = {
        "max_series_per_project": (20, 1, 200),
        "max_episodes_per_series": (200, 1, 2000),
        "max_source_chapters_per_episode": (20, 1, 200),
        "max_episode_source_chars": (60_000, 1000, 500_000),
        "max_shots_per_episode": (200, 1, 2000),
        "shot_duration_min_seconds": (2, 1, 60),
        "shot_duration_max_seconds": (30, 1, 300),
        "max_images_per_asset": (10, 1, 200),
        "max_videos_per_shot": (10, 1, 200),
        "max_batch_image_targets": (30, 1, 200),
        "max_batch_video_shots": (30, 1, 200),
        "max_batch_prompt_targets": (200, 1, 1000),
        "max_canvases_per_series": (10, 1, 500),
        "max_nodes_per_canvas": (300, 10, 2000),
        "max_groups_per_canvas": (50, 1, 500),
        "max_results_per_node": (24, 1, 200),
        "max_comments_per_canvas": (1000, 10, 10_000),
        "max_workflows_per_user": (100, 1, 1000),
    }
    assert [group.key for group in DRAMA_SETTINGS_SCHEMA.groups] == ["series_story", "assets_batch", "canvas"]
    assert {field.key: (field.default, field.min_value, field.max_value)
            for field in DRAMA_SETTINGS_SCHEMA.fields} == expected
    assert asdict(DramaSettings()) == {key: values[0] for key, values in expected.items()}
    assert asdict(DRAMA_HARD_LIMITS) == {
        key: values[1] if key == "shot_duration_min_seconds" else values[2] for key, values in expected.items()
    }


async def test_series_capacity_raised_above_default_then_lowered_preserves_edit(app, client, system_admin):
    pid, sid = await setup_series(client, system_admin)
    async with app.state.sessionmaker() as db:
        db.add_all(DramaSeries(project_id=pid, title=f"旧剧{i}", sort=i + 2) for i in range(19))
        await db.commit()
    url = f"{BASE}/projects/{pid}/series"
    denied = await client.post(url, json={"title": "第21部"})
    assert denied.status_code == 400 and "20" in denied.json()["detail"]
    await configure(system_admin, max_series_per_project=21)
    created = await client.post(url, json={"title": "第21部"})
    assert created.status_code == 201, created.text
    await configure(system_admin, max_series_per_project=1)
    assert len((await client.get(url)).json()) == 21
    edited = await client.patch(f"{BASE}/series/{sid}", json={"revision": 0, "title": "照常编辑"})
    assert edited.is_success, edited.text
    denied = await client.post(url, json={"title": "新剧"})
    assert denied.status_code == 400 and "1 部剧" in denied.json()["detail"]


async def test_episode_capacity_raised_and_lowered_allows_existing_edit(app, client, system_admin):
    _, sid = await setup_series(client, system_admin)
    async with app.state.sessionmaker() as db:
        db.add_all(DramaEpisode(series_id=sid, title=f"旧集{i}", number=i) for i in range(1, 201))
        await db.commit()
    url = f"{BASE}/series/{sid}/episodes"
    denied = await client.post(url, json={"title": "第201集"})
    assert denied.status_code == 400 and "200" in denied.json()["detail"]
    await configure(system_admin, max_episodes_per_series=201)
    created = await client.post(url, json={"title": "第201集"})
    assert created.status_code == 201, created.text
    await configure(system_admin, max_episodes_per_series=1)
    episode = created.json()
    edited = await client.patch(f"{BASE}/episodes/{episode['id']}", json={"revision": 0, "title": "存量"})
    assert edited.is_success, edited.text
    assert len((await client.get(url)).json()) == 201
    assert (await client.post(url, json={"title": "新增"})).status_code == 400


async def test_source_chapter_count_and_source_text_use_live_settings(client, system_admin):
    pid, sid = await setup_series(client, system_admin)
    chapters = []
    for i in range(21):
        response = await client.post(f"/api/v1/projects/{pid}/chapters", json={"title": f"章{i}", "chapter_no": i + 1})
        assert response.is_success, response.text
        chapters.append(response.json()["id"])
    url = f"{BASE}/series/{sid}/episodes"
    body = {"title": "连续来源", "chapter_ids": chapters}
    denied = await client.post(url, json=body)
    assert denied.status_code == 400 and "20" in denied.json()["detail"]
    await configure(system_admin, max_source_chapters_per_episode=21, max_episode_source_chars=61_000)
    created = await client.post(url, json={**body, "source_text": "字" * 60_001})
    assert created.status_code == 201, created.text
    ep = created.json()
    await configure(system_admin, max_source_chapters_per_episode=1, max_episode_source_chars=1000)
    eurl = f"{BASE}/episodes/{ep['id']}"
    assert len((await client.get(eurl)).json()["chapter_ids"]) == 21
    # 完整表单带回原文、缩短存量内容均可保存；继续增长会被新额度拒绝。
    for changes in ({"title": "改标题", "source_text": ep["source_text"]}, {"source_text": "改" * 2000}):
        edited = await client.patch(eurl, json={"revision": ep["revision"], **changes})
        assert edited.is_success, edited.text
        ep = edited.json()
    denied = await client.patch(eurl, json={"revision": ep["revision"], "source_text": "增" * 2001})
    assert denied.status_code == 400 and "1000" in denied.json()["detail"]
    denied = await client.post(url, json={"title": "超限原文", "source_text": "字" * 1001})
    assert denied.status_code == 400 and "1000" in denied.json()["detail"]


async def test_shot_count_duration_and_sorting_preserve_data_after_lowering(app, client, system_admin):
    _, sid = await setup_series(client, system_admin)
    episode = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "分镜"})).json()
    eid = episode["id"]
    async with app.state.sessionmaker() as db:
        db.add_all(DramaShot(episode_id=eid, title=f"镜{i}", position=i * 10) for i in range(1, 201))
        await db.commit()
    url = f"{BASE}/episodes/{eid}/shots"
    assert (await client.post(url, json={})).status_code == 400
    await configure(system_admin, max_shots_per_episode=201, shot_duration_min_seconds=1, shot_duration_max_seconds=60)
    created = await client.post(url, json={"duration_seconds": 45})
    assert created.status_code == 201, created.text
    shot = created.json()
    await configure(system_admin, max_shots_per_episode=1, shot_duration_min_seconds=2, shot_duration_max_seconds=30)
    assert len((await client.get(url)).json()) == 201
    surl = f"{BASE}/shots/{shot['id']}"
    edited = await client.patch(surl, json={"revision": shot["revision"], "title": "仍可编辑", "duration_seconds": 45})
    assert edited.is_success, edited.text
    shot = edited.json()
    denied = await client.patch(surl, json={"revision": shot["revision"], "duration_seconds": 46})
    assert denied.status_code == 400 and "2 至 30" in denied.json()["detail"]
    assert (await client.post(url, json={"duration_seconds": 5})).status_code == 400
    ids = [item["id"] for item in (await client.get(url)).json()]
    current = (await client.get(f"{BASE}/episodes/{eid}")).json()["revision"]
    reordered = await client.put(url + "/order", json={"revision": current, "shot_ids": ids[::-1]})
    assert reordered.is_success, reordered.text
    assert [item["id"] for item in reordered.json()] == ids[::-1]


async def test_shot_minimum_and_maximum_apply_to_new_writes(client, system_admin):
    _, sid = await setup_series(client, system_admin)
    episode = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "时长"})).json()
    url = f"{BASE}/episodes/{episode['id']}/shots"
    assert (await client.post(url, json={"duration_seconds": 1})).status_code == 400
    await configure(system_admin, shot_duration_min_seconds=1, shot_duration_max_seconds=300)
    for duration in (1, 300):
        created = await client.post(url, json={"duration_seconds": duration})
        assert created.status_code == 201, created.text
    for duration in (0, 301, True):
        assert (await client.post(url, json={"duration_seconds": duration})).status_code == 422
    await configure(system_admin, shot_duration_min_seconds=10, shot_duration_max_seconds=10)
    denied = await client.post(url, json={"duration_seconds": 9})
    assert denied.status_code == 400 and "10 至 10" in denied.json()["detail"]
    assert (await client.post(url, json={"duration_seconds": 10})).status_code == 201


async def test_replace_shots_can_keep_over_limit_data_but_cannot_grow(app, client, system_admin):
    _, sid = await setup_series(client, system_admin)
    episode = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "替换"})).json()
    eid = episode["id"]
    await configure(system_admin, shot_duration_max_seconds=60)
    for duration in (45, 5):
        assert (await client.post(f"{BASE}/episodes/{eid}/shots", json={"duration_seconds": duration})).is_success
    await configure(system_admin, max_shots_per_episode=1, shot_duration_max_seconds=30)
    rows = (await client.get(f"{BASE}/episodes/{eid}/shots")).json()
    incoming = [{key: value for key, value in row.items() if key not in {"id", "episode_id", "position", "revision"}}
                for row in rows]
    actor = (await client.get("/api/v1/auth/me")).json()["id"]
    with use_registry(app.state.feature_plugins):
        async with app.state.sessionmaker() as db:
            series, row = await get_episode(db, actor, eid, "content.edit")
            await replace_shots(db, series, row, incoming)
            await db.commit()
    assert len((await client.get(f"{BASE}/episodes/{eid}/shots")).json()) == 2
    with use_registry(app.state.feature_plugins):
        async with app.state.sessionmaker() as db:
            series, row = await get_episode(db, actor, eid, "content.edit")
            with pytest.raises(BadRequestError, match="最多 1"):
                await replace_shots(db, series, row, incoming + [{"duration_seconds": 5}])
            await db.rollback()


def test_ai_output_uses_dynamic_duration_range_and_shot_capacity():
    shot = {"title": "长镜", "description": "雨一直下", "shot_size": "全景", "duration_seconds": 45}
    raw = json.dumps({"shots": [shot]})
    with pytest.raises(ValueError, match="2 至 30"):
        parse_output("drama.storyboard", raw)
    cfg = DramaSettings(shot_duration_min_seconds=40, shot_duration_max_seconds=60, max_shots_per_episode=1)
    assert parse_output("drama.storyboard", raw, cfg=cfg)["shots"][0]["duration_seconds"] == 45
    with pytest.raises(ValueError, match="最多 1"):
        parse_output("drama.storyboard", json.dumps({"shots": [shot, shot]}), cfg=cfg)


async def test_storyboard_task_accepts_duration_above_old_ceiling(client, system_admin, fake_llm):
    _, sid = await setup_series(client, system_admin)
    await create_ai_config(client)
    episode = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "长镜头"})).json()
    url = f"{BASE}/episodes/{episode['id']}"
    patched = await client.patch(url, json={"revision": 0, "script": "## S01 | 内景 · 工作室 | 夜\n人物静静等待。"})
    assert patched.is_success, patched.text
    await configure(system_admin, shot_duration_max_seconds=60)
    await generate(client, fake_llm, url, "storyboard", {"shots": [{
        "title": "等待", "description": "人物静静等待", "shot_size": "全景", "duration_seconds": 45,
    }]})
    assert (await client.get(url + "/shots")).json()[0]["duration_seconds"] == 45

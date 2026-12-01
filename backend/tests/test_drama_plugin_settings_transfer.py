"""日常配额与离线备份的安全封顶互不混用。"""

import json
from copy import deepcopy
from typing import Any
from uuid import uuid4

import pytest

from app.core.errors import BadRequestError
from app.plugins.drama.canvas_transfer import CANVAS_TRANSFER_RULES
from app.plugins.drama.settings import DRAMA_HARD_LIMITS, DramaSettings
from app.plugins.drama.transfer import TRANSFER_RULES, validate_backup
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_project, register
from tests.test_project_transfer import _backup, _import

BASE = "/api/v1/plugins/drama"
ADMIN = "/api/v1/admin/plugins/drama/settings"


def _tables() -> dict[str, list[dict[str, Any]]]:
    tables = {rule.table: [] for rule in (*TRANSFER_RULES, *CANVAS_TRANSFER_RULES)}
    tables["drama_series"] = [{"id": 1, "title": "剧"}]
    tables["drama_episodes"] = [{"id": 1, "series_id": 1, "number": 1, "title": "集"}]
    tables["drama_canvases"] = [{"id": 1, "series_id": 1, "name": "画布"}]
    tables["drama_canvas_nodes"] = [{"id": str(uuid4()), "canvas_id": 1, "type": "text"}]
    return tables


def _capacity(tables: dict[str, list[dict[str, Any]]], key: str, count: int) -> None:
    if key == "max_series_per_project":
        tables["drama_series"] = [{"id": i, "title": f"剧{i}"} for i in range(1, count + 1)]
    elif key == "max_episodes_per_series":
        tables["drama_episodes"] = [
            {"id": i, "series_id": 1, "number": i, "title": f"集{i}"} for i in range(1, count + 1)
        ]
    elif key == "max_source_chapters_per_episode":
        tables["drama_episode_sources"] = [
            {"id": i, "episode_id": 1, "chapter_id": None, "chapter_title": "已删除的来源章", "sort": i}
            for i in range(count)
        ]
    elif key == "max_episode_source_chars":
        tables["drama_episodes"][0]["source_text"] = "文" * count
    elif key == "max_shots_per_episode":
        tables["drama_shots"] = [
            {"id": i, "episode_id": 1, "position": i, "title": f"镜{i}"} for i in range(1, count + 1)
        ]
    elif key == "max_canvases_per_series":
        tables["drama_canvases"] = [
            {"id": i, "series_id": 1, "name": f"画布{i}"} for i in range(1, count + 1)
        ]
    elif key == "max_nodes_per_canvas":
        tables["drama_canvas_nodes"] = [
            {"id": str(uuid4()), "canvas_id": 1, "type": "text"} for _ in range(count)
        ]
    elif key == "max_groups_per_canvas":
        tables["drama_canvas_groups"] = [
            {"id": str(uuid4()), "canvas_id": 1, "title": "分组", "width": 100, "height": 100}
            for _ in range(count)
        ]
    elif key == "max_results_per_node":
        tables["drama_canvas_results"] = [
            {"id": i, "node_id": tables["drama_canvas_nodes"][0]["id"], "kind": "text", "status": "ready"}
            for i in range(1, count + 1)
        ]
    elif key == "max_comments_per_canvas":
        tables["drama_canvas_comments"] = [
            {
                "id": i, "canvas_id": 1, "target_type": "canvas", "body": "审片意见", "author_name": "作者",
                "anchor_x": 0, "anchor_y": 0,
            }
            for i in range(1, count + 1)
        ]
    else:
        raise AssertionError(f"测试遗漏了配额 {key}")


@pytest.mark.parametrize("key", [
    "max_series_per_project", "max_episodes_per_series", "max_source_chapters_per_episode",
    "max_episode_source_chars", "max_shots_per_episode", "max_canvases_per_series",
    "max_nodes_per_canvas", "max_groups_per_canvas", "max_results_per_node", "max_comments_per_canvas",
])
def test_backup_accepts_hard_ceiling_and_rejects_next_value(key):
    """覆盖每个实际进入单书备份的容量，且纯函数调用不需要数据库。"""
    tables = _tables()
    _capacity(tables, key, getattr(DramaSettings(), key) + 1)
    validate_backup(tables)
    _capacity(tables, key, getattr(DRAMA_HARD_LIMITS, key))
    validate_backup(tables)
    _capacity(tables, key, getattr(DRAMA_HARD_LIMITS, key) + 1)
    with pytest.raises(BadRequestError, match="超过上限"):
        validate_backup(tables)


@pytest.mark.parametrize("seconds,valid", [(0, False), (1, True), (31, True), (300, True), (301, False)])
def test_backup_duration_uses_safe_range(seconds, valid):
    tables = _tables()
    tables["drama_shots"] = [{"id": 1, "episode_id": 1, "position": 1, "duration_seconds": seconds}]
    if valid:
        validate_backup(tables)
    else:
        with pytest.raises(BadRequestError, match="分镜时长"):
            validate_backup(tables)


async def test_high_quota_backup_imports_at_defaults_without_copying_instance_settings(client, system_admin):
    enabled = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 0, "enabled": True})
    assert enabled.status_code == 200, enabled.text
    changed = await system_admin.patch(ADMIN, json={"revision": 0, "changes": {
        "max_canvases_per_series": 15, "shot_duration_min_seconds": 1, "shot_duration_max_seconds": 60,
    }})
    assert changed.status_code == 200, changed.text
    await register(client)
    pid = (await create_project(client))["id"]
    created = await client.post(f"{BASE}/projects/{pid}/series", json={"title": "高配额实例作品"})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    episode = await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "第一集"})
    assert episode.status_code == 201, episode.text
    shot = await client.post(f"{BASE}/episodes/{episode.json()['id']}/shots", json={
        "title": "长镜头", "duration_seconds": 45,
    })
    assert shot.status_code == 201, shot.text
    for i in range(12):
        canvas = await client.post(f"{BASE}/series/{sid}/canvases", json={"name": f"画布{i}"})
        assert canvas.status_code == 201, canvas.text
    exported = await _backup(client, pid)
    assert "feature_plugin_settings" not in exported["tables"]
    reset = await system_admin.patch(ADMIN, json={"revision": changed.json()["revision"], "changes": {
        "max_canvases_per_series": None, "shot_duration_min_seconds": None, "shot_duration_max_seconds": None,
    }})
    assert reset.status_code == 200, reset.text

    # 导入走正式预览/确认接口，重映射和实际写库也须允许超过日常配额的合法存量。
    imported_pid = (await _import(client, exported))["project"]["id"]
    series = (await client.get(f"{BASE}/projects/{imported_pid}/series")).json()[0]
    canvases = (await client.get(f"{BASE}/series/{series['id']}/canvases")).json()
    assert len(canvases) == 12
    detail = await client.get(f"{BASE}/canvases/{canvases[0]['id']}")
    assert detail.status_code == 200, detail.text
    renamed = await client.patch(f"{BASE}/canvases/{canvases[0]['id']}", json={
        "revision": detail.json()["revision"], "name": "降额后仍可编辑",
    })
    assert renamed.status_code == 200, renamed.text
    blocked = await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "禁止继续新增"})
    assert blocked.status_code == 400, blocked.text
    assert "10" in blocked.json()["detail"]
    after = (await system_admin.get(ADMIN)).json()
    assert after["revision"] == reset.json()["revision"]
    assert all(not item["overridden"] for item in after["items"])

    # parse_backup 同样必须拦截超安全封顶的数据，不依赖运行时实例设置。
    invalid = deepcopy(exported)
    original = invalid["tables"]["drama_canvases"][0]
    invalid["tables"]["drama_canvases"] = [
        {**original, "id": i} for i in range(1, DRAMA_HARD_LIMITS.max_canvases_per_series + 2)
    ]
    with pytest.raises(BadRequestError, match="画布数量超过上限"):
        parse_backup(json.dumps(invalid).encode())

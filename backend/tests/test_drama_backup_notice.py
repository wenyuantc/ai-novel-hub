import pytest
from sqlalchemy import delete

from app.plugins.drama import models as m
from tests.helpers import create_project
from tests.test_drama_look_images import looks as looks


@pytest.mark.parametrize("kind", ["look", "scene", "prop", "video", "export"])
async def test_backup_warns_about_media_history_even_without_selected_file(app, client, looks, system_admin, kind):
    _, pid, series_id, look_id, _ = looks
    other = await create_project(client)
    endpoint = f"/api/v1/projects/{pid}/backup/estimate"
    assert (await client.get(endpoint)).json()["warnings"] == []
    async with app.state.sessionmaker.begin() as db:
        if kind in {"video", "export"}:
            episode = m.DramaEpisode(series_id=series_id, number=1, title="含媒体历史的集")
            db.add(episode)
            await db.flush()
            if kind == "video":
                shot = m.DramaShot(episode_id=episode.id, position=10, title="失败的视频")
                db.add(shot)
                await db.flush()
                history = m.DramaShotVideo(shot_id=shot.id, status="failed")
            else:
                history = m.DramaExport(episode_id=episode.id, status="failed")
        else:
            owner_id = look_id
            if kind in {"scene", "prop"}:
                owner = (m.DramaScene(series_id=series_id, location="雨巷") if kind == "scene"
                         else m.DramaProp(series_id=series_id, name="灯笼"))
                db.add(owner)
                await db.flush()
                owner_id = owner.id
            history = m.DramaAssetImage(series_id=series_id, owner_type=kind, owner_id=owner_id, status="failed")
        db.add(history)
        await db.flush()
        model, history_id = type(history), history.id
    disabled = await system_admin.patch("/api/v1/admin/plugins/drama", json={"revision": 1, "enabled": False})
    assert disabled.is_success, disabled.text
    response = await client.get(endpoint)
    assert response.is_success, response.text
    (notice,) = response.json()["warnings"]
    assert all(phrase in notice for phrase in (
        "短剧文字素材", "当前提示词随备份保存", "图片与视频文件", "图片历史（含选定记录）", "分镜视频版本及成片",
        "不包含在备份中",
    ))
    other_estimate = await client.get(f"/api/v1/projects/{other['id']}/backup/estimate")
    assert other_estimate.json()["warnings"] == []
    async with app.state.sessionmaker.begin() as db:
        await db.execute(delete(model).where(model.id == history_id))
    assert (await client.get(endpoint)).json()["warnings"] == []

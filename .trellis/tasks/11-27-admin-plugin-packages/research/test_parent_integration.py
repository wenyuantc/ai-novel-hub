"""admin-plugin-packages 父任务跨子任务集成验收测试（当前 main 基线）。

覆盖：
1. AC1 & AC8：从 0079 升级至 head（0089）后，`drama` 默认停用、核心小说与 MCP 插件不受影响。
2. AC2–AC6：双独立进程共享数据库与本地媒体目录，联动验证插件启停传播、短剧文字/画布/媒体存储、
   单书 v22 导出与媒体排除提醒、停用隔离与恢复、作品回收站恢复与彻底删除物理清理。
"""

import asyncio
import multiprocessing
from contextlib import AsyncExitStack
from io import BytesIO
from pathlib import Path
from uuid import uuid4

from alembic import command
from PIL import Image
from sqlalchemy import func, select, text

from app.main import create_app
from app.models import Chapter, Project, User
from app.models.media import MediaObject
from app.plugins.drama import canvas_models as cm
from app.plugins.drama import models as m
from app.plugins.drama.export_models import DramaExport
from app.plugins.drama.manifest import MANIFEST as DRAMA_MANIFEST
from app.plugins.drama.video_models import DramaShotVideo
from app.plugins.registry import use_registry
from app.services import authorization_service
from app.services.agent.tools import list_tools_for_db
from tests.conftest import _new_client
from tests.helpers import create_project, make_settings, purge_trashed_project, register
from tests.test_project_transfer import _backup
from tests.test_task_worker_migration import migration_db as migration_db

DRAMA = "/api/v1/plugins/drama"
ADMIN_PLUGINS = "/api/v1/admin/plugins"
RECYCLE = "/api/v1/admin/recycle-bin/projects"


def _png_bytes(color: tuple[int, int, int] = (40, 120, 200)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, "PNG")
    return buf.getvalue()


def _peer_process(tmp_path: Path, pipe) -> None:
    """独立操作系统进程：与主进程共享数据库与媒体目录，验证跨进程启停与媒体读取。"""

    async def serve() -> None:
        app = create_app(make_settings(tmp_path), start_task_engine=False)
        try:
            await authorization_service.initialize(app.state.sessionmaker)
            await app.state.system_settings.load()
            await app.state.task_engine.request_worker.start()
            async with _new_client(app) as client:
                while command_msg := await asyncio.to_thread(pipe.recv):
                    action = command_msg["action"]
                    if action == "login":
                        resp = await client.post(
                            "/api/v1/auth/login",
                            json={"username": command_msg["username"], "password": command_msg["password"]},
                        )
                        pipe.send((resp.status_code, resp.json()))
                    elif action == "probe":
                        cfg = await client.get("/api/v1/auth/config")
                        series = await client.get(f"{DRAMA}/projects/{command_msg['pid']}/series")
                        chapter = await client.get(
                            f"/api/v1/projects/{command_msg['pid']}/chapters/{command_msg['cid']}"
                        )
                        mcp = await client.get("/api/v1/mcp-plugins")
                        results = {
                            "enabled_plugins": cfg.json()["enabled_plugins"],
                            "series_status": series.status_code,
                            "series_body": series.json(),
                            "chapter_status": chapter.status_code,
                            "mcp_status": mcp.status_code,
                        }
                        if command_msg.get("canvas_id"):
                            canvas = await client.get(f"{DRAMA}/canvases/{command_msg['canvas_id']}")
                            results["canvas_status"] = canvas.status_code
                            results["canvas_body"] = canvas.json()
                        for key, oid in command_msg.get("media_ids", {}).items():
                            full = await client.get(f"/api/v1/media/{oid}")
                            ranged = await client.get(
                                f"/api/v1/media/{oid}", headers={"Range": "bytes=0-15"}
                            )
                            results[f"media_{key}_status"] = full.status_code
                            results[f"media_{key}_len"] = len(full.content)
                            results[f"media_{key}_range_status"] = ranged.status_code
                            results[f"media_{key}_range_header"] = ranged.headers.get("content-range")
                            results[f"media_{key}_range_len"] = len(ranged.content)
                        pipe.send(results)
        finally:
            await app.state.task_engine.request_worker.stop()
            await app.state.system_settings.close()
            await app.state.engine.dispose()

    try:
        asyncio.run(serve())
    finally:
        pipe.close()


async def test_upgrade_0079_to_head_defaults_drama_disabled_and_keeps_core_healthy(migration_db, tmp_path):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, config=cfg, revision="0079")
    async with engine.begin() as conn:
        uid = await conn.scalar(
            User.__table__.insert()
            .values(username="legacy-author", password_hash="unused", is_admin=True)
            .returning(User.id)
        )
        pid = await conn.scalar(
            Project.__table__.insert().values(user_id=uid, title="升级前旧书").returning(Project.id)
        )
        await conn.execute(
            Chapter.__table__.insert().values(project_id=pid, chapter_no=1, title="第一章", content="旧正文")
        )

    await asyncio.to_thread(command.upgrade, config=cfg, revision="head")
    db_url = str(engine.url)
    await engine.dispose()

    app = create_app(make_settings(tmp_path, database_url=db_url), start_task_engine=False)
    async with AsyncExitStack() as stack:
        stack.push_async_callback(app.state.engine.dispose)
        stack.push_async_callback(app.state.system_settings.close)
        await authorization_service.initialize(app.state.sessionmaker)
        await app.state.system_settings.load()
        await app.state.task_engine.request_worker.start()
        stack.push_async_callback(app.state.task_engine.request_worker.stop)

        async with _new_client(app) as client:
            await register(client, "upgraded-admin")
            async with app.state.sessionmaker.begin() as db:
                await db.execute(text("UPDATE users SET is_admin = 1 WHERE username = 'upgraded-admin'"))

            cfg_resp = await client.get("/api/v1/auth/config")
            assert cfg_resp.status_code == 200
            assert cfg_resp.json()["enabled_plugins"] == []
            assert cfg_resp.json()["mcp_enabled"] is True

            plugins_resp = await client.get(ADMIN_PLUGINS)
            assert plugins_resp.status_code == 200
            items = plugins_resp.json()["items"]
            assert [(p["id"], p["enabled"], p["revision"]) for p in items] == [("drama", False, 0)]

            async with _new_client(app) as author:
                await register(author, "new-author")
                proj = await create_project(author, title="升级后新书")
                denied = await author.get(f"{DRAMA}/projects/{proj['id']}/series")
                assert denied.status_code == 403 and denied.json()["code"] == "plugin_disabled"
                chapters = await author.get(f"/api/v1/projects/{proj['id']}/chapters")
                assert chapters.status_code == 200
                mcp = await author.get("/api/v1/mcp-plugins")
                assert mcp.status_code == 200


async def test_cross_child_two_processes_drama_media_canvas_backup_and_purge(app, client, system_admin, tmp_path):
    user = await register(client, "drama-owner", "secret123")
    proj = await create_project(client, title="跨子任务集成作品")
    pid = proj["id"]
    chapter = (
        await client.post(
            f"/api/v1/projects/{pid}/chapters",
            json={"title": "雨夜渡口", "content": "林雾站在渡口木桩边，铜铃在风里作响。"},
        )
    ).json()
    cid = chapter["id"]
    novel_char = (
        await client.post(
            f"/api/v1/projects/{pid}/characters",
            json={"name": "林雾", "appearance": "青布斗笠，左袖微湿"},
        )
    ).json()
    novel_place = (
        await client.post(
            f"/api/v1/projects/{pid}/world",
            json={"title": "渡口", "category": "place", "content": "青石板老渡口"},
        )
    ).json()

    ctx = multiprocessing.get_context("spawn")
    parent_pipe, child_pipe = ctx.Pipe()
    peer = ctx.Process(target=_peer_process, args=(tmp_path, child_pipe))
    peer.start()
    child_pipe.close()

    def ask_peer(payload: dict):
        parent_pipe.send(payload)
        assert parent_pipe.poll(30), "对端进程未响应"
        return parent_pipe.recv()

    try:
        login_status, login_body = ask_peer(
            {"action": "login", "username": user["username"], "password": "secret123"}
        )
        assert login_status == 200, login_body

        # 1. 默认停用状态：对端进程看得到 core 与 MCP，看不到 drama
        before = ask_peer({"action": "probe", "pid": pid, "cid": cid})
        assert before["enabled_plugins"] == []
        assert before["series_status"] == 403 and before["series_body"]["code"] == "plugin_disabled"
        assert before["chapter_status"] == 200
        assert before["mcp_status"] == 200

        # 2. 进程 A 启用 drama，进程 B 立即感知并可用
        en = await system_admin.patch(f"{ADMIN_PLUGINS}/drama", json={"revision": 0, "enabled": True})
        assert en.status_code == 200 and en.json()["enabled"] is True

        # 3. 建立短剧、分集、关联小说设定、素材图、画布与画布上传媒体
        series = (await client.post(f"{DRAMA}/projects/{pid}/series", json={"title": "雨夜渡口剧"})).json()
        sid = series["id"]
        ep = (
            await client.post(f"{DRAMA}/series/{sid}/episodes", json={"title": "第一集", "chapter_ids": [cid]})
        ).json()
        ep_save = await client.patch(
            f"{DRAMA}/episodes/{ep['id']}",
            json={"revision": ep["revision"], "script": "## S01 | 外景 · 渡口 | 夜\n林雾：船还没来。"},
        )
        assert ep_save.status_code == 200
        drama_char = (
            await client.post(
                f"{DRAMA}/series/{sid}/characters",
                json={"name": "林雾", "novel_character_id": novel_char["id"]},
            )
        ).json()
        look = drama_char["looks"][0]
        await client.post(
            f"{DRAMA}/series/{sid}/scenes",
            json={"location": "渡口", "novel_world_setting_id": novel_place["id"]},
        )
        look_upload = await client.post(
            f"{DRAMA}/assets/look/{look['id']}/images/upload",
            files={"file": ("look.png", _png_bytes((200, 80, 40)), "image/png")},
        )
        assert look_upload.status_code == 201, look_upload.text
        look_media_id = look_upload.json()["media_object_id"]

        canvas = (await client.post(f"{DRAMA}/series/{sid}/canvases", json={"name": "集成画布"})).json()
        canvas_id = canvas["id"]
        n_look, n_img = str(uuid4()), str(uuid4())
        ops = await client.post(
            f"{DRAMA}/canvases/{canvas_id}/ops",
            json={
                "revision": canvas["revision"],
                "ops": [
                    {
                        "op": "add_node",
                        "id": n_look,
                        "type": "image",
                        "x": 20,
                        "y": 40,
                        "ref_type": "look",
                        "ref_id": look["id"],
                    },
                    {"op": "add_node", "id": n_img, "type": "image", "x": 320, "y": 40, "text": "雨夜氛围"},
                    {"op": "add_edge", "source_id": n_look, "target_id": n_img, "role": "reference"},
                ],
            },
        )
        assert ops.status_code == 200, ops.text
        canvas_upload = await client.post(
            f"{DRAMA}/canvases/{canvas_id}/nodes/{n_img}/upload",
            files={"file": ("frame.png", _png_bytes((30, 180, 90)), "image/png")},
        )
        assert canvas_upload.status_code == 201, canvas_upload.text
        canvas_media_id = canvas_upload.json()["media_object_id"]

        media_ids = {"look": look_media_id, "canvas": canvas_media_id}
        enabled_peer = ask_peer(
            {"action": "probe", "pid": pid, "cid": cid, "canvas_id": canvas_id, "media_ids": media_ids}
        )
        assert enabled_peer["enabled_plugins"] == ["drama"]
        assert enabled_peer["series_status"] == 200 and len(enabled_peer["series_body"]) == 1
        assert enabled_peer["canvas_status"] == 200 and len(enabled_peer["canvas_body"]["nodes"]) == 2
        assert enabled_peer["media_look_status"] == 200 and enabled_peer["media_look_len"] > 0
        assert enabled_peer["media_look_range_status"] == 206
        assert enabled_peer["media_look_range_len"] == 16
        assert enabled_peer["media_canvas_status"] == 200 and enabled_peer["media_canvas_len"] > 0
        assert enabled_peer["media_canvas_range_status"] == 206

        with use_registry(app.state.task_engine.feature_plugins):
            async with app.state.sessionmaker() as db:
                enabled_tools = {t.name for t in await list_tools_for_db(db)}
                assert {"drama_canvas_list", "drama_canvas_get", "drama_canvas_build_graph"}.issubset(enabled_tools)

        # 4. 单书备份 v22 校验：含警告提示且结构表完整、媒体排除
        estimate = await client.get(f"/api/v1/projects/{pid}/backup/estimate")
        assert estimate.status_code == 200
        assert any("不包含在备份中" in w for w in estimate.json()["warnings"])
        backup = await _backup(client, pid)
        assert (backup["version"], backup["app_schema"]) == (22, "0089")
        for rule in DRAMA_MANIFEST.transfer_rules:
            assert rule.table in backup["tables"]
        excluded_tables = {
            "drama_asset_images",
            "drama_shot_videos",
            "drama_exports",
            "drama_canvas_exports",
            "media_objects",
        }
        assert excluded_tables.isdisjoint(backup["tables"])

        # 5. 进程 A 停用 drama：进程 B 下一次剧/画布与媒体访问均被拒，智能体工具隐藏，核心功能正常
        dis = await system_admin.patch(f"{ADMIN_PLUGINS}/drama", json={"revision": 1, "enabled": False})
        assert dis.status_code == 200 and dis.json()["enabled"] is False

        disabled_peer = ask_peer(
            {"action": "probe", "pid": pid, "cid": cid, "canvas_id": canvas_id, "media_ids": media_ids}
        )
        assert disabled_peer["enabled_plugins"] == []
        assert disabled_peer["series_status"] == 403 and disabled_peer["series_body"]["code"] == "plugin_disabled"
        assert disabled_peer["canvas_status"] == 403 and disabled_peer["canvas_body"]["code"] == "plugin_disabled"
        assert disabled_peer["media_look_status"] == 404
        assert disabled_peer["media_canvas_status"] == 404
        assert disabled_peer["chapter_status"] == 200
        assert disabled_peer["mcp_status"] == 200

        with use_registry(app.state.task_engine.feature_plugins):
            async with app.state.sessionmaker() as db:
                tool_names = {t.name for t in await list_tools_for_db(db)}
                assert not any(name.startswith("drama_canvas_") for name in tool_names)

        # 6. 重新启用：原有剧集、画布与媒体全部恢复可读
        re_en = await system_admin.patch(f"{ADMIN_PLUGINS}/drama", json={"revision": 2, "enabled": True})
        assert re_en.status_code == 200 and re_en.json()["enabled"] is True

        restored_peer = ask_peer(
            {"action": "probe", "pid": pid, "cid": cid, "canvas_id": canvas_id, "media_ids": media_ids}
        )
        assert restored_peer["enabled_plugins"] == ["drama"]
        assert restored_peer["series_status"] == 200 and restored_peer["series_body"][0]["title"] == "雨夜渡口剧"
        assert restored_peer["canvas_status"] == 200 and len(restored_peer["canvas_body"]["nodes"]) == 2
        assert restored_peer["media_look_status"] == 200
        assert restored_peer["media_canvas_status"] == 200

        # 7. 回收站软删 → 恢复 → 彻底删除并校验数据库与磁盘媒体清理
        assert (await client.delete(f"/api/v1/projects/{pid}")).status_code == 204
        probe_payload = {"action": "probe", "pid": pid, "cid": cid, "canvas_id": canvas_id, "media_ids": media_ids}
        trashed_peer = ask_peer(probe_payload)
        assert trashed_peer["series_status"] == 404
        assert trashed_peer["media_look_status"] == 404
        assert trashed_peer["media_canvas_status"] == 404

        recycled = next(row for row in (await system_admin.get(RECYCLE)).json()["items"] if row["id"] == pid)
        restore_resp = await system_admin.post(
            f"{RECYCLE}/{pid}/restore", json={"deleted_at": recycled["deleted_at"], "confirm": True}
        )
        assert restore_resp.status_code == 204
        after_restore = ask_peer(probe_payload)
        assert after_restore["series_status"] == 200
        assert after_restore["media_look_status"] == 200
        assert after_restore["media_canvas_status"] == 200

        assert (await client.delete(f"/api/v1/projects/{pid}")).status_code == 204
        await purge_trashed_project(system_admin, pid)

        media_files = [
            p for p in (tmp_path / "media").rglob("*") if p.is_file() and p.name != ".volume-id"
        ]
        assert media_files == [], media_files
        async with app.state.sessionmaker() as db:
            assert await db.scalar(select(func.count()).select_from(MediaObject)) == 0
            for rule in DRAMA_MANIFEST.transfer_rules:
                assert await db.scalar(select(func.count()).select_from(rule.model)) == 0, rule.table
            non_exported_models = (
                m.DramaAssetImage,
                m.DramaEpisodeModelPreference,
                DramaShotVideo,
                DramaExport,
                cm.DramaCanvasExport,
            )
            for model in non_exported_models:
                assert await db.scalar(select(func.count()).select_from(model)) == 0, model.__tablename__
    finally:
        try:
            parent_pipe.send(None)
        except BrokenPipeError:
            pass
        await asyncio.to_thread(peer.join, 10)
        if peer.is_alive():
            peer.kill()
            await asyncio.to_thread(peer.join)
        parent_pipe.close()
        peer.close()

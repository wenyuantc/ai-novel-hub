"""隔离 PostgreSQL 专项：AI 导演闭环（REPEATABLE READ 预览回滚、唯一导出冲突、两阶段暂存并发与清理）。"""

import asyncio
import os
import shutil
from uuid import uuid4

import pytest
from sqlalchemy import func, select
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.schema import CreateSchema, DropSchema

from app.media import locations as media_locations
from app.models import Base
from app.models.media import MediaObject
from app.plugins.drama.canvas_models import DramaCanvasExport
from app.plugins.drama.models import DramaAssetImage
from app.services.agent.transactions import AgentAuditCoordinator
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.schema_helpers import create_isolated_schema
from tests.test_agent_runtime import call, change_action
from tests.test_drama_canvas_ai_director import (
    _add_ready_canvas_media,
    _confirm_all_in_turn,
    _setup_series_and_canvas,
)
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_drama_canvas_m5 import _make_mp4_file

HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


@pytest.fixture
async def settings_overrides(monkeypatch):
    raw = os.getenv("AINOVEL_POSTGRES_TEST_URL")
    if not raw:
        pytest.skip("缺少隔离 PostgreSQL 测试库 AINOVEL_POSTGRES_TEST_URL")
    url = make_url(raw)
    if (
        url.drivername != "postgresql+asyncpg"
        or url.host not in {"127.0.0.1", "localhost", "::1"}
        or url.database != "ainovel_test"
        or url.query
    ):
        raise ValueError("AINOVEL_POSTGRES_TEST_URL 必须指向本机专用 ainovel_test 测试库")
    schema = f"drama_director_{uuid4().hex}"
    admin_engine = create_async_engine(url)
    try:
        async with admin_engine.begin() as conn:
            await conn.execute(CreateSchema(schema))
        try:
            def make_scoped_engine(database_url):
                assert make_url(database_url) == url
                return create_async_engine(url, connect_args={"server_settings": {"search_path": schema}})

            monkeypatch.setattr("app.main.create_engine", make_scoped_engine)
            monkeypatch.setattr(Base.metadata, "create_all", create_isolated_schema)
            yield {"database_url": raw}
        finally:
            async with admin_engine.begin() as conn:
                await conn.execute(DropSchema(schema, cascade=True))
    finally:
        await admin_engine.dispose()


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_postgresql_ai_director_savepoint_export_and_lock_free_staged_sync(
    app, client, make_client, system_admin, fake_llm, monkeypatch, tmp_path
):
    await _enable_drama(system_admin)
    await register(client, "pg-dir-owner")
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="PG导演剧")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]
    mp4_bytes = _make_mp4_file(tmp_path / "pg.mp4", duration_sec=0.8, color="navy")
    nodes = await _add_ready_canvas_media(app, client, cid, video_bytes=mp4_bytes)

    client_b = make_client()
    await register(client_b, "pg-dir-other")
    proj_b = await create_project(client_b, title="PG并发作品B")

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "PG闭环"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"

    # 1. PG REPEATABLE READ 下：set_timeline -> export 预览 SAVEPOINT 零残留 -> 确认执行与投影验签
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_set_timeline",
                {"canvas_id": cid, "auto_collect_videos": True, "auto_collect_audios": True},
                "pg-tl",
            )
        ]
    )
    fake_llm.push_tools([call("drama_canvas_export", {"canvas_id": cid, "resolution": "480p"}, "pg-exp")])
    fake_llm.push_tools([("text", {"text": "PG 导出完成。"})])
    m1 = await client.post(f"{conv_url}/messages", json={"content": "排时间线并导出"})
    t1 = m1.json()["task"]
    await wait_task(client, t1, statuses=("paused",))
    await _confirm_all_in_turn(client, agent_base, conv_url, t1)

    await wait_task(client, t1, statuses=("paused",))
    async with app.state.sessionmaker() as db:
        assert int(await db.scalar(select(func.count()).select_from(DramaCanvasExport)) or 0) == 0

    exp_res = (await _confirm_all_in_turn(client, agent_base, conv_url, t1))[0]
    export_task = exp_res["result"]["task"]
    assert export_task["task_key"] == exp_res["result"]["task_key"]
    assert (await wait_task(client, export_task, within=30))["status"] == "succeeded"
    await wait_task(client, t1)

    # 2. PG 下两阶段无锁暂存：慢拷贝不阻塞跨项目写 + 根提交失败零 pending 残留 + 正常确认成功
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [{"node_id": nodes["img1"], "dest_type": "look", "dest_id": env["look"]["id"]}],
                },
                "pg-sync",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "PG 资产已入库。"})])
    m2 = await client.post(f"{conv_url}/messages", json={"content": "同步造型图"})
    t2 = m2.json()["task"]
    await wait_task(client, t2, statuses=("paused",))
    sync_ch = next(c for c in (await client.get(conv_url)).json()["changes"] if c["status"] == "proposed")

    # 根提交失败 -> pending 回收为 deleting
    orig_commit = AgentAuditCoordinator.commit

    async def _fail_commit(self, db, sessionmaker):
        await db.rollback()
        raise RuntimeError("PG模拟提交失败")

    monkeypatch.setattr(AgentAuditCoordinator, "commit", _fail_commit)
    with pytest.raises(RuntimeError, match="PG模拟提交失败"):
        await client.post(f"{agent_base}/changes/{sync_ch['id']}/confirm", json=change_action(sync_ch))
    monkeypatch.setattr(AgentAuditCoordinator, "commit", orig_commit)

    async with app.state.sessionmaker() as db:
        pending_cnt = int(
            await db.scalar(select(func.count()).select_from(MediaObject).where(MediaObject.status == "pending")) or 0
        )
        assert pending_cnt == 0

    # 慢存储并发不阻塞跨项目写，放行后正常入库
    entered_put = asyncio.Event()
    release_put = asyncio.Event()
    orig_backend_for = media_locations.backend_for

    def _wrapped_backend(db, location):
        backend = orig_backend_for(db, location)
        orig_put = backend.put

        async def _slow_put(*args, **kwargs):
            entered_put.set()
            await asyncio.wait_for(release_put.wait(), timeout=10)
            return await orig_put(*args, **kwargs)

        backend.put = _slow_put
        return backend

    monkeypatch.setattr(media_locations, "backend_for", _wrapped_backend)
    confirm_future = asyncio.create_task(
        client.post(f"{agent_base}/changes/{sync_ch['id']}/confirm", json=change_action(sync_ch))
    )
    await asyncio.wait_for(entered_put.wait(), timeout=5)
    patch_b = await asyncio.wait_for(
        client_b.patch(f"/api/v1/projects/{proj_b['id']}", json={"title": "PG并发作品B-更新"}),
        timeout=3,
    )
    assert patch_b.status_code == 200
    release_put.set()
    ok = await confirm_future
    assert ok.status_code == 200 and ok.json()["status"] == "executed"
    await wait_task(client, t2)

    async with app.state.sessionmaker() as db:
        assert int(await db.scalar(select(func.count()).select_from(DramaAssetImage)) or 0) == 1
        pending_after = int(
            await db.scalar(select(func.count()).select_from(MediaObject).where(MediaObject.status == "pending")) or 0
        )
        assert pending_after == 0

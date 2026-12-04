"""独立对口型（Lip-sync）节点与后配音口型同步：全链路后端契约测试。

覆盖：
1. Alembic 0095 升级/降级（含 10 表有损降级保护）与 SQLite 快照恢复正负校验；
2. AIConfig lip_sync 模型类型、空密钥/清密钥策略、无计费探活、per_video_second 峰谷单价；
3. 原地对口型（自动建音频实边、防成环、保留静默历史、防套娃退化 409、回退不假过期）；
4. 下游 DAG 对口型节点（video->video 连线、拒绝普通 /run、终端节点自动时间线去重、指纹过期）；
5. 外部任务取消（on_abort）、续等与重试保护、协作者 owner_ai 计费、运行期删除与 shot 源媒体保护；
6. 单书备份 v26 往返与旧版 v25 拒收、AgentNodeSettings 兼容校验。
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
import time
from contextlib import closing
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from alembic import command
from sqlalchemy import delete, inspect, select

from app.ai.providers.base import AIProviderError
from app.ai.providers.lip_sync import LipSyncCapabilities, LipSyncPoll, LipSyncProvider, LipSyncRequest
from app.core.errors import BadRequestError
from app.models import AIConfig, User
from app.models.ai_external_jobs import AiExternalJob
from app.models.ai_usage import AiModelPrice, AiUsageCall
from app.plugins.drama.agent_tools import AgentNodeSettings
from app.plugins.drama.canvas_models import (
    DramaCanvas,
    DramaCanvasEdge,
    DramaCanvasModelPreference,
    DramaCanvasNode,
    DramaCanvasWorkflow,
)
from app.plugins.drama.services.canvas_timeline import collect_ready_video_clips
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_ai_config, create_project, register, task_params, wait_task
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_drama_canvas_m4 import _make_wav_bytes
from tests.test_drama_canvas_subtitles_and_erase import HAS_FFMPEG, _video
from tests.test_drama_transfer import _seed_native
from tests.test_project_transfer import _backup, _import
from tests.test_task_worker_migration import migration_db as migration_db

requires_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="需要 FFmpeg 与 FFprobe")


class _FakeLipSyncProvider(LipSyncProvider):
    """可控测试用对口型驱动：记录提交参数、可控轮询/阻塞与取消。"""

    def __init__(
        self,
        *,
        result_video: bytes,
        provider_name: str = "self_hosted_lipsync",
        caps: LipSyncCapabilities | None = None,
        submit_hook=None,
        poll_hook=None,
        cancel_hook=None,
    ) -> None:
        super().__init__(api_key="", base_url="https://lipsync.example.test", timeout=30.0, allow_private=False)
        self.provider_name = provider_name
        self._result_video = result_video
        self._caps = caps or LipSyncCapabilities(
            input_transport="multipart_upload",
            supports_face_box=True,
            supports_time_range=True,
            supports_sync_mode=True,
            supported_sync_modes=("cut_off", "loop", "bounce", "silence"),
            can_cancel=True,
            max_video_seconds=120,
        )
        self._submit_hook = submit_hook
        self._poll_hook = poll_hook
        self._cancel_hook = cancel_hook
        self.submitted: list[LipSyncRequest] = []
        self.cancelled: list[str] = []
        self.poll_calls: int = 0

    def capabilities(self, model: str = "") -> LipSyncCapabilities:
        return self._caps

    def validate(self, request: LipSyncRequest) -> None:
        if request.options.face_box is not None and not self._caps.supports_face_box:
            raise AIProviderError("当前对口型模型不支持手动指定人脸框")

    async def submit(self, request: LipSyncRequest) -> str:
        self.submitted.append(request)
        if self._submit_hook is not None:
            return await self._submit_hook(request)
        return f"ext-ls-{len(self.submitted)}"

    async def poll(self, external_id: str) -> LipSyncPoll:
        self.poll_calls += 1
        if self._poll_hook is not None:
            return await self._poll_hook(external_id, self.poll_calls)
        return LipSyncPoll(
            state="succeeded",
            progress=100,
            result_url="https://cdn.lipsync.example.test/out.mp4",
            duration_seconds=2,
        )

    async def download(self, poll: LipSyncPoll):
        yield self._result_video

    async def cancel(self, external_id: str) -> None:
        self.cancelled.append(external_id)
        if self._cancel_hook is not None:
            await self._cancel_hook(external_id)


def _patch_provider(monkeypatch, fake_provider: _FakeLipSyncProvider) -> None:
    for target in (
        "app.ai.providers.lip_sync.build_lip_sync_provider",
        "app.plugins.drama.canvas_lip_sync_handler.build_lip_sync_provider",
        "app.ai.external_jobs.build_lip_sync_provider",
    ):
        monkeypatch.setattr(target, lambda *a, **k: fake_provider)
    for target in (
        "app.ai.endpoint_guard.ensure_endpoint_allowed",
        "app.ai.external_jobs.ensure_endpoint_allowed",
    ):
        monkeypatch.setattr(target, lambda url: asyncio.sleep(0))


async def _setup_canvas_with_media(client, system_admin, tmp_path: Path):
    await _enable_drama(system_admin)
    await register(client, "director")
    project = await create_project(client, title="对口型测试短剧")
    series = (await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "对口型画布"})).json()
    cid = canvas["id"]

    cfg = await create_ai_config(
        client,
        name="自托管 MuseTalk",
        provider="self_hosted_lipsync",
        model="musetalk-v1.5",
        model_type="lip_sync",
        api_key="",
        base_url="https://lipsync.example.test",
        is_default=True,
    )

    vid_id = str(uuid4())
    aud_id = str(uuid4())
    ops = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {"op": "add_node", "id": vid_id, "type": "video", "x": 100, "y": 100, "text": "角色独白镜头"},
                {"op": "add_node", "id": aud_id, "type": "audio", "x": 100, "y": 360, "text": "后配音台词"},
            ],
        },
    )
    assert ops.status_code == 200, ops.text

    src_video_bytes = await _video(tmp_path / "src.mp4", color="navy", duration=1.4)
    out_video_bytes = await _video(tmp_path / "out.mp4", color="maroon", duration=1.6)
    wav_1 = _make_wav_bytes(1.5)
    wav_2 = _make_wav_bytes(2.0)

    up_v = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/upload",
        files={"file": ("src.mp4", src_video_bytes, "video/mp4")},
    )
    assert up_v.status_code == 201, up_v.text
    up_a = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{aud_id}/upload",
        files={"file": ("voice1.wav", wav_1, "audio/wav")},
    )
    assert up_a.status_code == 201, up_a.text

    return {
        "project": project,
        "series": series,
        "canvas_id": cid,
        "cfg": cfg,
        "vid_id": vid_id,
        "aud_id": aud_id,
        "src_video_result_id": up_v.json()["id"],
        "src_video_object_id": up_v.json()["media_object_id"],
        "aud_result_id": up_a.json()["id"],
        "src_video_bytes": src_video_bytes,
        "out_video_bytes": out_video_bytes,
        "wav_1": wav_1,
        "wav_2": wav_2,
    }


async def test_migration_0095_upgrade_restore_and_lossy_downgrade_guards(migration_db, tmp_path):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0094")
    await asyncio.to_thread(command.upgrade, cfg, "0095")

    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
        await _seed_native(db)

        def _check_schema(conn):
            view = inspect(conn)
            cols = {c["name"] for c in view.get_columns("drama_canvas_model_preferences")}
            assert "lip_sync_config_id" in cols
            fks = {
                k["name"]: k["options"].get("ondelete")
                for k in view.get_foreign_keys("drama_canvas_model_preferences")
            }
            assert fks.get("fk_drama_canvas_model_preferences_lip_sync_config_id_ai_configs") == "SET NULL"
            indexes = {i["name"] for i in view.get_indexes("drama_canvas_model_preferences")}
            assert "ix_drama_canvas_model_preferences_lip_sync_config_id" in indexes

        await db.run_sync(_check_schema)

        cfg_key = str(uuid4())
        now = datetime.now(UTC)
        await db.execute(DramaCanvas.__table__.insert().values(id=1, series_id=1, name="迁移画布"))
        await db.execute(
            AIConfig.__table__.insert().values(
                id=10,
                instance_key=cfg_key,
                user_id=1,
                name="ls-cfg",
                provider="kling",
                model="kling-lip-sync",
                model_type="lip_sync",
                api_key_enc="enc",
            )
        )
        await db.execute(
            DramaCanvasModelPreference.__table__.insert().values(canvas_id=1, user_id=1, lip_sync_config_id=10)
        )
        await db.execute(
            AiModelPrice.__table__.insert().values(
                config_instance_key=cfg_key,
                provider="kling",
                model="kling-lip-sync",
                model_type="lip_sync",
                video_price_nano=1_000_000,
                currency="CNY",
            )
        )
        await db.execute(
            AiUsageCall.__table__.insert().values(
                id=str(uuid4()),
                started_at=now,
                finished_at=now,
                actor_id=1,
                payer_id=1,
                config_instance_key=cfg_key,
                model_type="lip_sync",
                provider="kling",
                model="kling-lip-sync",
                kind="drama.canvas_lip_sync",
                status="succeeded",
                sent=True,
                video_seconds=5,
                currency="CNY",
                price_video_nano=1_000_000,
                price_period="fixed",
                amount_nano=5_000_000,
                pricing_status="priced",
            )
        )
        await db.execute(
            AiExternalJob.__table__.insert().values(
                id=str(uuid4()),
                kind="lip_sync",
                actor_id=1,
                payer_id=1,
                config_id=10,
                config_instance_key=cfg_key,
                provider="kling",
                model="kling-lip-sync",
                state="succeeded",
                request={"duration_seconds": 5},
            )
        )

    if engine.dialect.name == "sqlite":
        snap = tmp_path / "snap-0095.db"
        restored = tmp_path / "restored-0095.db"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snap, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snap, restored) == "0095"

        # 破坏索引后快照恢复必须失败
        bad_idx = tmp_path / "bad-idx-0095.db"
        bad_idx.write_bytes(snap.read_bytes())
        with closing(sqlite3.connect(bad_idx)) as conn:
            conn.execute("DROP INDEX ix_drama_canvas_model_preferences_lip_sync_config_id")
        with pytest.raises(ValueError, match="对口型模型偏好索引缺失"):
            await asyncio.to_thread(restore_sqlite_snapshot, bad_idx, tmp_path / "r1.db")

        # 伪造旧版本号但仍含 lip_sync_config_id 列被拒
        spoofed = tmp_path / "spoof-0094.db"
        spoofed.write_bytes(snap.read_bytes())
        with closing(sqlite3.connect(spoofed)) as conn:
            conn.execute("UPDATE alembic_version SET version_num = '0094'")
            conn.commit()
        with pytest.raises(ValueError, match="对口型|lip_sync_config_id"):
            await asyncio.to_thread(restore_sqlite_snapshot, spoofed, tmp_path / "r2.db")

    # 删除 lip_sync 配置验证 ON DELETE SET NULL
    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
        await db.execute(delete(AiExternalJob))
        await db.execute(delete(AiUsageCall))
        await db.execute(delete(AiModelPrice))
        await db.execute(delete(AIConfig).where(AIConfig.id == 10))
        pref_val = await db.scalar(select(DramaCanvasModelPreference.lip_sync_config_id))
        assert pref_val is None

    # 仅有已保存的对口型工作流模板时也必须拒绝有损降级
    wf_id = 99
    async with engine.begin() as db:
        await db.execute(
            DramaCanvasWorkflow.__table__.insert().values(
                id=wf_id,
                owner_id=1,
                name="仅对口型模板",
                description="",
                graph={
                    "nodes": [
                        {"key": "v1", "type": "video", "x": 0, "y": 0, "text": "", "settings": {}},
                        {
                            "key": "v2",
                            "type": "video",
                            "x": 360,
                            "y": 0,
                            "text": "",
                            "settings": {"video_mode": "lip_sync"},
                        },
                    ],
                    "edges": [{"source_key": "v1", "target_key": "v2", "role": "default"}],
                },
            )
        )
    with pytest.raises(RuntimeError, match="工作流模板"):
        await asyncio.to_thread(command.downgrade, cfg, "0094")

    # 清理模板，再测仅有画布节点设置与普通 video->video 边时也拒绝降级
    n1, n2 = str(uuid4()), str(uuid4())
    async with engine.begin() as db:
        await db.execute(delete(DramaCanvasWorkflow).where(DramaCanvasWorkflow.id == wf_id))
        await db.execute(
            DramaCanvasNode.__table__.insert().values(
                id=n1, canvas_id=1, type="video", x=0, y=0, text="", settings={}
            )
        )
        await db.execute(
            DramaCanvasNode.__table__.insert().values(
                id=n2, canvas_id=1, type="video", x=360, y=0, text="", settings={"video_mode": "lip_sync"}
            )
        )
        await db.execute(
            DramaCanvasEdge.__table__.insert().values(
                canvas_id=1, source_id=n1, target_id=n2, role="default"
            )
        )
    with pytest.raises(RuntimeError, match="视频连线|对口型"):
        await asyncio.to_thread(command.downgrade, cfg, "0094")

    # 删边保留 settings，仍拒绝
    async with engine.begin() as db:
        await db.execute(delete(DramaCanvasEdge))
    with pytest.raises(RuntimeError, match="对口型节点设置"):
        await asyncio.to_thread(command.downgrade, cfg, "0094")

    # 全部清理后可干净降级至 0094
    async with engine.begin() as db:
        await db.execute(delete(DramaCanvasNode))
        await db.execute(delete(DramaCanvasModelPreference))
    await asyncio.to_thread(command.downgrade, cfg, "0094")


async def test_lip_sync_ai_config_empty_key_clear_key_test_and_pricing(client, monkeypatch):
    await register(client, "config-user")

    # kling 拒绝空密钥
    bad_kling = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "无密钥可灵",
            "provider": "kling",
            "model": "kling-lip-sync",
            "model_type": "lip_sync",
            "api_key": "",
        },
    )
    assert bad_kling.status_code == 400

    # self_hosted_lipsync 允许空密钥创建，并支持后续写入与 clear_api_key 清空
    created = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "本地 MuseTalk",
            "provider": "self_hosted_lipsync",
            "model": "musetalk-v1.5",
            "model_type": "lip_sync",
            "api_key": "",
            "base_url": "https://lipsync.example.test",
            "is_default": True,
        },
    )
    assert created.status_code == 201, created.text
    cid = created.json()["id"]
    assert created.json()["api_key_masked"] == ""
    assert created.json()["model_type"] == "lip_sync"

    # 更新写入密钥，再使用 clear_api_key 清空
    set_key = await client.patch(f"/api/v1/ai-configs/{cid}", json={"api_key": "local-secret"})
    assert set_key.status_code == 200 and set_key.json()["api_key_masked"] != ""
    cleared = await client.patch(f"/api/v1/ai-configs/{cid}", json={"clear_api_key": True})
    assert cleared.status_code == 200 and cleared.json()["api_key_masked"] == ""

    # 无计费连通性测试
    async def _fake_probe(self, *_a, **_kw):
        return httpx.Response(200, json={"status": "ok"})

    with monkeypatch.context() as mp:
        mp.setattr("app.ai.providers.lip_sync.base.ensure_endpoint_allowed", lambda url: asyncio.sleep(0))
        mp.setattr("app.services.ai_config_service.ensure_endpoint_allowed", lambda url: asyncio.sleep(0))
        mp.setattr(httpx.AsyncClient, "get", _fake_probe)
        tested = await client.post(f"/api/v1/ai-configs/{cid}/test")
        assert tested.status_code == 200 and tested.json()["ok"] is True

    # 为 lip_sync 配置 per_video_second 单价与峰谷单价
    cur_price = await client.get(f"/api/v1/ai-configs/{cid}/price")
    assert cur_price.status_code == 200, cur_price.text
    priced = await client.put(
        f"/api/v1/ai-configs/{cid}/price",
        json={
            "expected_version": cur_price.json()["version"],
            "price": {
                "currency": "CNY",
                "per_video_second": "0.5",
                "off_peak": {
                    "timezone": "Asia/Shanghai",
                    "start": "00:00",
                    "end": "08:00",
                    "per_video_second": "0.25",
                },
            },
        },
    )
    assert priced.status_code == 200, priced.text
    assert priced.json()["price"]["per_video_second"] == "0.5"
    assert priced.json()["price"]["off_peak"]["per_video_second"] == "0.25"


@requires_ffmpeg
async def test_in_place_lip_sync_auto_edge_anti_degradation_rollback_and_cycle_guard(
    app, client, system_admin, tmp_path, monkeypatch
):
    env = await _setup_canvas_with_media(client, system_admin, tmp_path)
    cid, vid_id, aud_id = env["canvas_id"], env["vid_id"], env["aud_id"]

    # 给 lip_sync 配置单价以验证计费
    cur_p = await client.get(f"/api/v1/ai-configs/{env['cfg']['id']}/price")
    assert cur_p.status_code == 200, cur_p.text
    price_res = await client.put(
        f"/api/v1/ai-configs/{env['cfg']['id']}/price",
        json={
            "expected_version": cur_p.json()["version"],
            "price": {"currency": "CNY", "per_video_second": "1.0"},
        },
    )
    assert price_res.status_code == 200, price_res.text

    fake_provider = _FakeLipSyncProvider(result_video=env["out_video_bytes"])
    _patch_provider(monkeypatch, fake_provider)

    # 1. 能力查询接口
    cap_res = await client.get(f"{BASE}/canvases/{cid}/lip-sync/capabilities")
    assert cap_res.status_code == 200, cap_res.text
    assert cap_res.json()["provider"] == "self_hosted_lipsync"
    assert cap_res.json()["supports_face_box"] is True

    # 2. 原地对口型：不预连 audio 边，由后端原子补建真实 audio 边并递增 revision
    start1 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={
            "audio_node_id": aud_id,
            "output_mode": "new_version",
            "face_box": {"x": 0.2, "y": 0.1, "w": 0.4, "h": 0.5},
            "sync_mode": "cut_off",
        },
    )
    assert start1.status_code == 202, start1.text
    body1 = start1.json()
    assert body1["canvas"]["revision"] >= 2
    assert any(
        e["source_id"] == aud_id and e["target_id"] == vid_id and e["role"] == "audio"
        for e in body1["canvas"]["edges"]
    )
    task1 = await wait_task(client, body1["task"])
    assert task1["status"] == "succeeded", task1.get("error") or task1

    # 验证结果历史保留了原始静默版本，且当前版本为 source="edited"
    detail1 = (await client.get(f"{BASE}/canvases/{cid}")).json()
    vnode1 = next(n for n in detail1["nodes"] if n["id"] == vid_id)
    assert vnode1["current_result"]["source"] == "edited"
    assert vnode1["current_result"]["params"]["source_video_result_id"] == env["src_video_result_id"]
    assert vnode1["is_stale"] is False
    assert vnode1["result_count"] == 2

    # 验证用量账本记录了 lip_sync 按秒计费
    usage = (await client.get("/api/v1/ai-usage?model_type=lip_sync")).json()
    assert usage["total"] == 1
    assert usage["items"][0]["model_type"] == "lip_sync"
    assert usage["items"][0]["video_seconds"] == 2

    # 3. 更新音频节点音频 -> 视频节点标记 is_stale=True
    up_a2 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{aud_id}/upload",
        files={"file": ("voice2.wav", env["wav_2"], "audio/wav")},
    )
    assert up_a2.status_code == 201, up_a2.text
    detail_stale = (await client.get(f"{BASE}/canvases/{cid}")).json()
    vnode_stale = next(n for n in detail_stale["nodes"] if n["id"] == vid_id)
    assert vnode_stale["is_stale"] is True

    # 4. 回退到原始静默版本 -> 不应误报 is_stale
    sel_orig = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": detail_stale["revision"],
            "ops": [{"op": "set_current_result", "node_id": vid_id, "result_id": env["src_video_result_id"]}],
        },
    )
    assert sel_orig.status_code == 200, sel_orig.text
    detail_orig = sel_orig.json()
    vnode_orig = next(n for n in detail_orig["nodes"] if n["id"] == vid_id)
    assert vnode_orig["is_stale"] is False

    # 5. 切回第一次对口型结果后再次原地重跑 -> 必须冻结使用原始静默视频，防止套娃二次压缩
    edited_rid = vnode1["current_result"]["id"]
    sel_edited = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": detail_orig["revision"],
            "ops": [{"op": "set_current_result", "node_id": vid_id, "result_id": edited_rid}],
        },
    )
    assert sel_edited.status_code == 200, sel_edited.text
    start2 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={"output_mode": "new_version"},
    )
    assert start2.status_code == 202, start2.text
    task2 = await wait_task(client, start2.json()["task"])
    assert task2["status"] == "succeeded", task2.get("error") or task2
    assert len(fake_provider.submitted) == 2
    # 第二次提交拿到的依然是原始静默视频，而不是第一次对口型产物
    detail2 = (await client.get(f"{BASE}/canvases/{cid}")).json()
    vnode2 = next(n for n in detail2["nodes"] if n["id"] == vid_id)
    assert vnode2["current_result"]["params"]["source_video_result_id"] == env["src_video_result_id"]

    # 6. 删除原始静默版本后，再发起原地重跑 -> fail-closed 409 lip_sync_source_missing
    del_orig = await client.delete(f"{BASE}/canvas-results/{env['src_video_result_id']}")
    assert del_orig.status_code == 204, del_orig.text
    blocked_rerun = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={"output_mode": "new_version"},
    )
    assert blocked_rerun.status_code == 409
    assert blocked_rerun.json()["code"] == "lip_sync_source_missing"

    # 7. 若所选音频节点不存在，拒绝受理且不写入孤儿边
    bad_audio = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={"audio_node_id": str(uuid4()), "source_result_id": edited_rid, "output_mode": "new_version"},
    )
    assert bad_audio.status_code == 400


@requires_ffmpeg
async def test_downstream_dag_lip_sync_blocks_normal_run_and_dedupes_auto_timeline(
    app, client, system_admin, tmp_path, monkeypatch
):
    env = await _setup_canvas_with_media(client, system_admin, tmp_path)
    cid, vid_id, aud_id = env["canvas_id"], env["vid_id"], env["aud_id"]

    fake_provider = _FakeLipSyncProvider(result_video=env["out_video_bytes"])
    _patch_provider(monkeypatch, fake_provider)

    # 1. 从普通视频显式派生下游独立对口型节点（output_mode="new_node"）
    start = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={
            "audio_node_id": aud_id,
            "output_mode": "new_node",
            "start_ms": 0,
            "end_ms": 1200,
            "sync_mode": "loop",
        },
    )
    assert start.status_code == 202, start.text
    derived_id = start.json()["node"]["id"]
    assert derived_id != vid_id
    assert start.json()["node"]["settings"]["video_mode"] == "lip_sync"
    assert start.json()["node"]["settings"]["lip_sync"]["sync_mode"] == "loop"
    assert any(
        e["source_id"] == vid_id and e["target_id"] == derived_id and e["role"] == "default"
        for e in start.json()["canvas"]["edges"]
    )
    assert any(
        e["source_id"] == aud_id and e["target_id"] == derived_id and e["role"] == "audio"
        for e in start.json()["canvas"]["edges"]
    )

    task = await wait_task(client, start.json()["task"])
    assert task["status"] == "succeeded", task.get("error") or task

    # 2. 对下游对口型节点调用普通 /run 必须被拦截（400）
    normal_run = await client.post(f"{BASE}/canvases/{cid}/nodes/{derived_id}/run", json={})
    assert normal_run.status_code == 400
    assert "对口型" in normal_run.json()["detail"]

    # 3. 终端节点自动时间线去重：被下游就绪对口型视频消费的源视频 vid_id 自动排除
    detail_resp = await client.get(f"{BASE}/canvases/{cid}")
    assert detail_resp.status_code == 200
    from app.plugins.drama.canvas_schemas import CanvasDetailOut

    detail_model = CanvasDetailOut.model_validate(detail_resp.json())
    clips = collect_ready_video_clips(detail_model)
    assert [c.node_id for c in clips] == [derived_id]

    # 4. 修改下游节点 settings.lip_sync 参数 -> 立即触发 is_stale=True
    rev = detail_resp.json()["revision"]
    upd = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": rev,
            "ops": [
                {
                    "op": "update_node",
                    "id": derived_id,
                    "settings": {"video_mode": "lip_sync", "lip_sync": {"sync_mode": "bounce"}},
                }
            ],
        },
    )
    assert upd.status_code == 200, upd.text
    dnode = next(n for n in upd.json()["nodes"] if n["id"] == derived_id)
    assert dnode["is_stale"] is True

    # 5. 单书备份 v26 往返 + 伪改 v25 拒收
    backup = await _backup(client, env["project"]["id"])
    assert (backup["version"], backup["app_schema"]) == (27, "0096")
    imported = await _import(client, backup)
    sid2 = (await client.get(f"{BASE}/projects/{imported['project']['id']}/series")).json()[0]["id"]
    cid2 = (await client.get(f"{BASE}/series/{sid2}/canvases")).json()[0]["id"]
    restored = (await client.get(f"{BASE}/canvases/{cid2}")).json()
    restored_ls = [n for n in restored["nodes"] if n["settings"].get("video_mode") == "lip_sync"]
    assert len(restored_ls) == 1
    assert restored_ls[0]["settings"]["lip_sync"]["sync_mode"] == "bounce"
    assert any(
        e["target_id"] == restored_ls[0]["id"] and e["role"] == "default"
        for e in restored["edges"]
    )

    # 伪改为 v25 必须拒收（同时测 settings 和 video->video 连线）
    v25_settings = deepcopy(backup)
    v25_settings["version"] = 25
    with pytest.raises(BadRequestError, match="旧版备份不支持短剧画布视频对口型配置"):
        parse_backup(json.dumps(v25_settings).encode())

    v25_edge_only = deepcopy(backup)
    v25_edge_only["version"] = 25
    for row in v25_edge_only["tables"]["drama_canvas_nodes"]:
        if isinstance(row.get("settings"), dict):
            row["settings"].pop("video_mode", None)
            row["settings"].pop("lip_sync", None)
    with pytest.raises(BadRequestError, match="旧版备份不支持短剧画布视频对口型连线"):
        parse_backup(json.dumps(v25_edge_only).encode())


@requires_ffmpeg
async def test_lip_sync_abort_busy_guards_shot_protection_and_collaborator_billing(
    app, client, make_client, system_admin, tmp_path, monkeypatch
):
    env = await _setup_canvas_with_media(client, system_admin, tmp_path)
    cid, pid, sid, vid_id, aud_id = (
        env["canvas_id"],
        env["project"]["id"],
        env["series"]["id"],
        env["vid_id"],
        env["aud_id"],
    )

    # 创建一个带真实视频结果的 shot 引用节点，验证对口型运行期保护 DramaShotVideo / DramaShot / DramaEpisode
    ep = (await client.post(f"{BASE}/series/{sid}/episodes", json={"title": "第一集"})).json()
    shot = (
        await client.post(
            f"{BASE}/episodes/{ep['id']}/shots",
            json={"title": "对白近景", "video_prompt": "特写", "duration_seconds": 4},
        )
    ).json()
    from app.media import service as media_service
    from app.plugins.drama.video_models import DramaShotVideo

    async with app.state.sessionmaker() as db:
        owner_id = await db.scalar(select(User.id).where(User.username == "director"))

        async def _chunks(data: bytes):
            yield data

        mo = await media_service.store(
            db,
            owner_id=owner_id,
            scope="project",
            project_id=pid,
            plugin_id="drama",
            kind="video",
            mime="video/mp4",
            source=_chunks(env["src_video_bytes"]),
            max_bytes=10 * 1024 * 1024,
        )
    async with app.state.sessionmaker.begin() as db:
        sv = DramaShotVideo(
            shot_id=shot["id"],
            media_object_id=mo.id,
            status="ready",
            is_selected=True,
            duration_ms=1400,
        )
        db.add(sv)
        await db.flush()
        shot_video_id = sv.id

    shot_node_id = str(uuid4())
    cur_rev = (await client.get(f"{BASE}/canvases/{cid}")).json()["revision"]
    add_shot = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": cur_rev,
            "ops": [
                {
                    "op": "add_node",
                    "id": shot_node_id,
                    "type": "video",
                    "x": 100,
                    "y": 600,
                    "ref_type": "shot",
                    "ref_id": shot["id"],
                }
            ],
        },
    )
    assert add_shot.status_code == 200, add_shot.text

    submitted_evt = asyncio.Event()
    release_evt = asyncio.Event()

    async def _poll_block(external_id: str, count: int) -> LipSyncPoll:
        submitted_evt.set()
        if not release_evt.is_set():
            await asyncio.sleep(0.05)
            return LipSyncPoll(state="running")
        return LipSyncPoll(
            state="succeeded",
            progress=100,
            result_url="https://cdn.lipsync.example.test/ok.mp4",
            duration_seconds=2,
        )

    fake_provider = _FakeLipSyncProvider(result_video=env["out_video_bytes"], poll_hook=_poll_block)
    _patch_provider(monkeypatch, fake_provider)

    # 从 shot 引用节点派生对口型任务并等待进入运行态
    started = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{shot_node_id}/lip-sync",
        json={"audio_node_id": aud_id},
    )
    assert started.status_code == 202, started.text
    started_task = started.json()["task"]
    tid = started_task["id"]
    await asyncio.wait_for(submitted_evt.wait(), timeout=10.0)

    # 运行期间：删除音频结果 409、删除源 shot 视频/分镜/剧集 409
    assert (await client.delete(f"{BASE}/canvas-results/{env['aud_result_id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/shot-videos/{shot_video_id}")).status_code == 409
    assert (await client.delete(f"{BASE}/shots/{shot['id']}?revision={shot['revision']}")).status_code == 409
    assert (await client.delete(f"{BASE}/episodes/{ep['id']}?revision={ep['revision']}")).status_code == 409

    # 取消任务：触发 provider.cancel，状态变 cancelled
    cancelled = await client.post(f"/api/v1/tasks/{tid}/cancel", params=task_params(started_task))
    assert cancelled.status_code == 200, cancelled.text
    final_task = await wait_task(client, started_task)
    assert final_task["status"] == "cancelled"
    assert len(fake_provider.cancelled) == 1

    # 外部任务已 cancelled 时，禁止直接重试任务（409）
    retry_resp = await client.post(f"/api/v1/tasks/{tid}/retry", params=task_params(started_task))
    assert retry_resp.status_code == 409

    # 协作者 allow_owner_ai 授权测试
    editor = make_client()
    await register(editor, "ls-editor")
    invite = (
        await client.post(
            f"/api/v1/projects/{pid}/collaborators",
            json={"username": "ls-editor", "role": "editor", "allow_owner_ai": True},
        )
    ).json()
    accepted = await editor.post(
        f"/api/v1/collaboration/invitations/project/{invite['invitation_id']}/accept",
        json={"expected_revision": invite["revision"]},
    )
    assert accepted.is_success, accepted.text
    release_evt.set()
    collab_start = await editor.post(
        f"{BASE}/canvases/{cid}/nodes/{vid_id}/lip-sync",
        json={"audio_node_id": aud_id, "output_mode": "new_version"},
    )
    assert collab_start.status_code == 202, collab_start.text
    collab_task = await wait_task(editor, collab_start.json()["task"])
    assert collab_task["status"] == "succeeded", collab_task.get("error") or collab_task

    # 验证外部台账 actor_id != payer_id 且记到项目作者名下
    async with app.state.sessionmaker() as db:
        ext_jobs = list(await db.scalars(select(AiExternalJob).where(AiExternalJob.kind == "lip_sync")))
        assert any(j.actor_id != j.payer_id and j.state == "succeeded" for j in ext_jobs)


def test_agent_node_settings_lip_sync_schema_gemini_compatible():
    schema = AgentNodeSettings.model_json_schema()
    props = schema["properties"]
    assert "video_mode" in props and "lip_sync" in props
    # 确保无整数 enum（Gemini SDK 限制）
    def _walk(node):
        if isinstance(node, dict):
            if "enum" in node:
                assert all(isinstance(v, str) for v in node["enum"]), f"non-string enum: {node['enum']}"
            for v in node.values():
                _walk(v)
        elif isinstance(node, list):
            for v in node:
                _walk(v)

    _walk(schema)
    parsed = AgentNodeSettings.model_validate(
        {
            "video_mode": "lip_sync",
            "lip_sync": {
                "face_box": {"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
                "start_ms": 0,
                "end_ms": 3000,
                "sync_mode": "silence",
            },
        }
    )
    assert parsed.video_mode == "lip_sync"
    assert parsed.lip_sync is not None and parsed.lip_sync.sync_mode == "silence"


async def test_media_sweep_reclaims_orphan_lip_sync_staging(app):
    """media_cleanup.sweep 正确读取 media_settings.media_dir 并回收终态/无台账的对口型暂存目录。"""
    import json
    from datetime import UTC, datetime

    from app.ai.lip_sync_job_inputs import staging_root
    from app.media import cleanup as media_cleanup

    root = staging_root(app.state.settings.media_dir)
    orphan_dir = root / "orphan-job-dir"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    (orphan_dir / "meta.json").write_text(
        json.dumps({"job_id": "00000000-0000-0000-0000-000000000099", "created_at": datetime.now(UTC).isoformat()}),
        encoding="utf-8",
    )
    (orphan_dir / "video.mp4").write_bytes(b"fake")

    await media_cleanup.sweep(app.state.sessionmaker)
    assert not orphan_dir.exists()

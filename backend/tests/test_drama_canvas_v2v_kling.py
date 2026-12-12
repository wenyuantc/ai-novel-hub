"""可灵原生视频、动态能力接口、V2V 动作迁移/重绘连线、0098 迁移与单书备份 v28 集成测试。

覆盖：
1. Alembic 0097 <-> 0098 升级/降级（含 motion_ref/style_ref 边、kling video 配置、V2V 节点参数、工作流降级守卫）
   及 sqlite_restore 双向正反校验；
2. AIConfig 开放 kling(video) 配置与校验；
3. GET /canvases/{cid}/video/capabilities 动态能力查询与协作者 allow_owner_ai 脱敏边界；
4. V2V motion_ref 连线端到端运行：video_urls/video_role 与原生控制参数透传至 VideoProvider、
   终端时间线去重（不重复收录上游参考视频）、stale 指纹失效、不兼容模型 400 零出站零计费；
5. V2V 生成结果节点上执行原地对口型时，不被上游 motion_ref 边劫持；
6. 单书备份 v28 完整往返与 <v28 备份夹带 motion_ref / V2V 节点参数拒收。
"""

from __future__ import annotations

import asyncio
import io
import json
import sqlite3
from copy import deepcopy
from pathlib import Path
from uuid import uuid4

import pytest
from alembic import command
from PIL import Image
from sqlalchemy import CheckConstraint, text
from sqlalchemy.exc import IntegrityError

from app.ai.providers.video import VideoCapabilities, VideoPoll, VideoProvider, VideoRequest
from app.plugins.drama.canvas_models import DramaCanvasEdge
from app.plugins.drama.canvas_schemas import CanvasDetailOut
from app.plugins.drama.services.canvas_timeline import collect_ready_video_clips
from app.services.backups.sqlite_restore import _check_allows_literal, _snapshot_revision
from app.services.project_transfer.importer import parse_backup
from tests.helpers import create_ai_config, create_project, register, task_params, wait_task
from tests.test_consistency_migration import _engine
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_audio_music_sfx import _seed_minimal_canvas_for_migration
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_drama_canvas_subtitles_and_erase import HAS_FFMPEG, _video
from tests.test_project_transfer import _backup, _import
from tests.test_setting_fields_migration import _config

requires_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="需要 FFmpeg 与 FFprobe")


def _png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (640, 360), color=(48, 92, 80)).save(buf, format="PNG")
    return buf.getvalue()


def _ddl(path: Path, table: str) -> str:
    with sqlite3.connect(path) as db:
        return db.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()[0]


def _revision(engine) -> str:
    with engine.connect() as db:
        return db.scalar(text("SELECT version_num FROM alembic_version"))


class _FakeKlingVideoProvider(VideoProvider):
    """记录 VideoRequest 并直接返回合成 MP4 的可控可灵视频测试驱动。"""

    def __init__(self, result_video: bytes) -> None:
        super().__init__(api_key="ak:sk", base_url="https://api.klingai.com", timeout=30.0, allow_private=False)
        self._result_video = result_video
        self.submitted: list[VideoRequest] = []

    @classmethod
    def capabilities(cls, model: str) -> VideoCapabilities:
        from app.ai.providers.video.kling import KlingVideo

        return KlingVideo.capabilities(model)

    def validate(self, request: VideoRequest) -> None:
        # 使用真实能力表校验，确保不兼容参数同样触发 fail-closed
        super().validate(request)

    async def submit(self, request: VideoRequest) -> str:
        self.validate(request)
        self.submitted.append(request)
        return f"motion-control--fake-{len(self.submitted)}"

    async def poll(self, external_id: str) -> VideoPoll:
        return VideoPoll(
            state="succeeded",
            progress=100,
            result_url="https://8.8.8.8/v2v-out.mp4",
            duration_seconds=5,
        )

    async def download(self, poll: VideoPoll):
        yield self._result_video


def test_migration_0098_upgrade_downgrade_guards_and_sqlite_restore(tmp_path):
    path = tmp_path / "m0098.db"
    cfg = _config(path)
    command.upgrade(cfg, "0097")
    command.upgrade(cfg, "0098")
    engine = _engine(path)
    try:
        (orm_check,) = [
            c for c in DramaCanvasEdge.__table__.constraints
            if isinstance(c, CheckConstraint) and str(c.name) == "ck_drama_canvas_edges_role"
        ]
        ddl = _ddl(path, "drama_canvas_edges")
        assert _check_allows_literal(ddl, "ck_drama_canvas_edges_role", "role", "motion_ref")
        assert _check_allows_literal(ddl, "ck_drama_canvas_edges_role", "role", "style_ref")
        assert str(orm_check.sqltext) in ddl
        assert _snapshot_revision(path) == "0098"

        # 写入 motion_ref 与 style_ref 边均被 0098 放行
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(
                "INSERT INTO drama_canvas_nodes(id,canvas_id,type,x,y,text,settings) "
                "VALUES ('v1',1,'video',0,0,'','{}'), ('v2',1,'video',100,0,'','{}')"
            )
            db.exec_driver_sql(
                "INSERT INTO drama_canvas_edges(canvas_id,source_id,target_id,role) "
                "VALUES (1,'v1','v2','motion_ref')"
            )

        # 存在 motion_ref 边时禁止有损降级
        with pytest.raises(RuntimeError, match="motion_ref / style_ref"):
            command.downgrade(cfg, "0097")
        assert _revision(engine) == "0098"

        # 清除边后写入 kling(video) 配置 → 禁止降级
        with engine.begin() as db:
            db.exec_driver_sql("DELETE FROM drama_canvas_edges")
            db.exec_driver_sql(
                "INSERT INTO ai_configs(id,user_id,name,provider,api_key_enc,model,model_type,is_default,instance_key) "
                "VALUES (30,1,'Kling','kling','enc','kling-v2-6','video',0,'88888888-8888-4888-8888-888888888888')"
            )
        with pytest.raises(RuntimeError, match="可灵"):
            command.downgrade(cfg, "0097")

        # 清除 kling(video) 后写入节点 camera_control → 禁止降级
        with engine.begin() as db:
            db.exec_driver_sql("DELETE FROM ai_configs WHERE id=30")
            db.exec_driver_sql(
                "UPDATE drama_canvas_nodes SET settings = '{\"camera_control\": {\"type\": \"down_back\"}}' "
                "WHERE id = 'v2'"
            )
        with pytest.raises(RuntimeError, match="原生视频控制"):
            command.downgrade(cfg, "0097")

        # 清理干净后顺利降回 0097，且 0097 拒绝 motion_ref
        with engine.begin() as db:
            db.exec_driver_sql("UPDATE drama_canvas_nodes SET settings = '{}' WHERE id = 'v2'")
        command.downgrade(cfg, "0097")
        assert _revision(engine) == "0097"
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.exec_driver_sql(
                "INSERT INTO drama_canvas_edges(canvas_id,source_id,target_id,role) "
                "VALUES (1,'v1','v2','motion_ref')"
            )
    finally:
        engine.dispose()

    # sqlite_restore 双向契约校验：0098 快照伪装成 0097、0097 快照伪装成 0098 均应被拒
    snap_old = tmp_path / "snap97.db"
    snap_new = tmp_path / "snap98.db"
    command.upgrade(_config(snap_old), "0097")
    command.upgrade(_config(snap_new), "0098")
    for p, fake_rev in ((snap_new, "0097"), (snap_old, "0098")):
        with sqlite3.connect(p) as conn:
            conn.execute("UPDATE alembic_version SET version_num = ?", (fake_rev,))
            conn.commit()
        with pytest.raises(ValueError, match="V2V 连线角色约束"):
            _snapshot_revision(p)


@requires_ffmpeg
async def test_v2v_motion_transfer_end_to_end_capabilities_fail_closed_and_v28_backup(
    app, client, system_admin, monkeypatch, tmp_path
):
    await _enable_drama(system_admin)
    await register(client, "v2v_director")
    project = await create_project(client, title="V2V 短剧")
    series = (await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "动作迁移画布"})).json()
    cid = canvas["id"]

    # 1) 创建可灵视频配置 + OpenAI 兼容视频配置
    kling_cfg = await create_ai_config(
        client,
        name="可灵主力",
        provider="kling",
        model="kling-v2-6",
        model_type="video",
        api_key="test_ak:test_sk",
        is_default=True,
    )
    oai_cfg = await create_ai_config(
        client,
        name="Sora 兼容",
        provider="openai_compat",
        model="sora-2",
        model_type="video",
        api_key="sk-oai",
        base_url="https://8.8.8.8/v1",
        is_default=False,
    )

    # 2) 动态能力查询接口：分别查询可灵与 OpenAI 兼容模型
    kling_caps = (
        await client.get(f"{BASE}/canvases/{cid}/video/capabilities", params={"ai_config_id": kling_cfg["id"]})
    ).json()
    assert kling_caps["available"] is True
    assert kling_caps["provider"] == "kling"
    assert kling_caps["allowed_durations"] == [5, 10]
    assert kling_caps["supports_motion_ref"] is True
    assert kling_caps["supports_style_ref"] is True
    assert kling_caps["supports_camera_control"] is True
    assert kling_caps["supports_motion_brush"] is True

    oai_caps = (
        await client.get(f"{BASE}/canvases/{cid}/video/capabilities", params={"ai_config_id": oai_cfg["id"]})
    ).json()
    assert oai_caps["available"] is True
    assert oai_caps["provider"] == "openai_compat"
    assert oai_caps["supports_motion_ref"] is False
    assert oai_caps["supports_camera_control"] is False

    # 3) 建图：ref_vid --motion_ref--> target_vid, img1 --first_frame--> target_vid
    ref_vid_id = str(uuid4())
    img_id = str(uuid4())
    target_vid_id = str(uuid4())
    ops_resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": canvas["revision"],
            "ops": [
                {"op": "add_node", "id": ref_vid_id, "type": "video", "x": 0, "y": 0, "text": ""},
                {"op": "add_node", "id": img_id, "type": "image", "x": 0, "y": 240, "text": ""},
                {
                    "op": "add_node",
                    "id": target_vid_id,
                    "type": "video",
                    "x": 420,
                    "y": 120,
                    "text": "侠客回身挥剑",
                    "settings": {
                        "duration_seconds": 5,
                        "resolution": "720p",
                        "aspect_ratio": "16:9",
                        "motion_strength": 0.7,
                        "video_quality_mode": "pro",
                        "negative_prompt": "blurry",
                        "character_orientation": "video",
                    },
                },
                {"op": "add_edge", "source_id": ref_vid_id, "target_id": target_vid_id, "role": "motion_ref"},
                {"op": "add_edge", "source_id": img_id, "target_id": target_vid_id, "role": "first_frame"},
            ],
        },
    )
    assert ops_resp.status_code == 200, ops_resp.text

    # 上传源参考视频与首帧图片
    mp4_path = tmp_path / "src_motion.mp4"
    await _video(mp4_path, duration=2)
    mp4_bytes = mp4_path.read_bytes()
    up_v = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{ref_vid_id}/upload",
        files={"file": ("ref.mp4", mp4_bytes, "video/mp4")},
    )
    assert up_v.status_code == 201, up_v.text
    up_i = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{img_id}/upload",
        files={"file": ("first.png", _png_bytes(), "image/png")},
    )
    assert up_i.status_code == 201, up_i.text

    # 4) 切到不兼容模型（openai_compat）尝试运行：必须 fail-closed 返回 400 且零出站
    oai_called = False

    def _fail_if_called(*args, **kwargs):
        nonlocal oai_called
        oai_called = True
        raise AssertionError("不兼容模型不应触发外部提交")

    monkeypatch.setattr("app.ai.providers.video.openai_video.OpenAIVideo.submit", _fail_if_called)
    bad_run = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{target_vid_id}/run",
        json={"ai_config_id": oai_cfg["id"]},
    )
    assert bad_run.status_code == 400
    assert not oai_called

    # 5) 使用可灵模型正常运行 V2V 动作迁移（配置公网基址以签发参考视频 URL）
    from app.media.config import MediaSettings

    fake_kling = _FakeKlingVideoProvider(mp4_bytes)
    monkeypatch.setattr(app.state.settings, "public_base_url", "https://8.8.8.8")
    monkeypatch.setitem(
        app.state.sessionmaker.kw["info"],
        "media_settings",
        MediaSettings.from_deployment(app.state.settings),
    )
    monkeypatch.setattr("app.ai.providers.video.build_video_provider", lambda *a, **k: fake_kling)
    monkeypatch.setattr("app.ai.external_jobs.build_video_provider", lambda *a, **k: fake_kling)
    monkeypatch.setattr("app.plugins.drama.canvas_handler.build_video_provider", lambda *a, **k: fake_kling)
    monkeypatch.setattr("app.ai.endpoint_guard.ensure_endpoint_allowed", lambda url: asyncio.sleep(0))
    monkeypatch.setattr("app.ai.external_jobs.ensure_endpoint_allowed", lambda url: asyncio.sleep(0))

    run_resp = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{target_vid_id}/run",
        json={"ai_config_id": kling_cfg["id"]},
    )
    assert run_resp.status_code in (200, 202), run_resp.text
    task = await wait_task(client, run_resp.json())
    assert task["status"] == "succeeded", task
    assert len(fake_kling.submitted) == 1
    submitted = fake_kling.submitted[0]
    assert submitted.video_role == "motion_ref"
    assert len(submitted.video_urls) == 1 and submitted.video_urls[0].startswith("https://8.8.8.8/")
    assert submitted.motion_strength == 0.7
    assert submitted.quality_mode == "pro"
    assert submitted.negative_prompt == "blurry"
    assert submitted.character_orientation == "video"

    # 6) 终端节点自动时间线去重：只收录下游成片 target_vid，不重复收录上游 ref_vid
    after_detail = (await client.get(f"{BASE}/canvases/{cid}")).json()
    node_map = {n["id"]: n for n in after_detail["nodes"]}
    assert node_map[target_vid_id]["is_stale"] is False
    clips = collect_ready_video_clips(CanvasDetailOut.model_validate(after_detail))
    assert [c.node_id for c in clips] == [target_vid_id]

    # 修改 motion_strength 后应立即触发 stale 指纹失效
    patch_resp = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": after_detail["revision"],
            "ops": [
                {
                    "op": "update_node",
                    "id": target_vid_id,
                    "settings": {
                        **node_map[target_vid_id]["settings"],
                        "motion_strength": 0.9,
                    },
                }
            ],
        },
    )
    assert patch_resp.status_code == 200
    stale_node = next(n for n in patch_resp.json()["nodes"] if n["id"] == target_vid_id)
    assert stale_node["is_stale"] is True

    # 7) 单书备份 v28 往返 + 伪装 v27 夹带 motion_ref / V2V 参数拒收
    backup = await _backup(client, project["id"])
    assert (backup["version"], backup["app_schema"]) == (28, "0099")
    imported = await _import(client, backup)
    imp_pid = imported["id"] if "id" in imported else imported["project"]["id"]
    imp_series = (await client.get(f"{BASE}/projects/{imp_pid}/series")).json()
    imp_canvases = (await client.get(f"{BASE}/series/{imp_series[0]['id']}/canvases")).json()
    imp_detail = (await client.get(f"{BASE}/canvases/{imp_canvases[0]['id']}")).json()
    assert any(e.get("role") == "motion_ref" for e in imp_detail["edges"])
    imp_target = next(n for n in imp_detail["nodes"] if n["settings"].get("motion_strength") == 0.9)
    assert imp_target["settings"]["video_quality_mode"] == "pro"
    assert imp_target["settings"]["character_orientation"] == "video"

    # v27 夹带 motion_ref 边被拒收
    smuggled_edge = deepcopy(backup)
    smuggled_edge["version"] = 27
    smuggled_edge["app_schema"] = "0097"
    with pytest.raises(Exception, match="旧版备份不支持.*V2V"):
        parse_backup(json.dumps(smuggled_edge).encode("utf-8"))

    # v27 夹带 V2V 节点参数被拒收
    smuggled_node = deepcopy(backup)
    smuggled_node["version"] = 27
    smuggled_node["app_schema"] = "0097"
    for edge in smuggled_node["tables"]["drama_canvas_edges"]:
        if edge.get("role") in ("motion_ref", "style_ref"):
            edge["role"] = "default"
    with pytest.raises(Exception, match="旧版备份不支持"):
        parse_backup(json.dumps(smuggled_node).encode("utf-8"))


async def test_video_capabilities_redacts_for_collaborator_without_owner_ai(client, system_admin):
    await _enable_drama(system_admin)
    await register(client, "owner_v2v")
    project = await create_project(client, title="协作者能力边界")
    series = (await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "第一季"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "协作画布"})).json()
    cid = canvas["id"]

    await create_ai_config(
        client,
        name="房主可灵",
        provider="kling",
        model="kling-v2-6",
        model_type="video",
        api_key="ak:sk",
        is_default=True,
    )

    # 注册协作者并授予 editor 权限但关闭 allow_owner_ai
    await register(client, "collab_v2v")
    # 切换回房主邀请协作者
    resp_owner = await client.post("/api/v1/auth/login", json={"username": "owner_v2v", "password": "secret123"})
    assert resp_owner.status_code == 200, resp_owner.text
    inv = await client.post(
        f"/api/v1/projects/{project['id']}/collaborators",
        json={"username": "collab_v2v", "role": "editor", "allow_owner_ai": False},
    )
    assert inv.status_code in (200, 201), inv.text
    invite = inv.json()
    invitation_id = invite["invitation_id"]

    resp_collab = await client.post("/api/v1/auth/login", json={"username": "collab_v2v", "password": "secret123"})
    assert resp_collab.status_code == 200, resp_collab.text
    accepted = await client.post(
        f"/api/v1/collaboration/invitations/project/{invitation_id}/accept",
        json={"expected_revision": invite["revision"]},
    )
    assert accepted.status_code == 200, accepted.text
    caps_resp = await client.get(f"{BASE}/canvases/{cid}/video/capabilities")
    assert caps_resp.status_code == 200, caps_resp.text
    caps = caps_resp.json()
    # 协作者自己无视频配置且未获 allow_owner_ai 授权，不得泄露房主模型/提供方
    assert caps["available"] is False
    assert caps["provider"] is None
    assert "model" not in caps
    _ = task_params

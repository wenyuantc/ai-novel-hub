"""短剧 3D 导演台动画、S3DF FFmpeg 视频合成、派生视频生命周期、AI 自定义搭景与能力查询测试。"""

import io
import json
import shutil
import struct
from copy import deepcopy
from uuid import uuid4

import pytest
from PIL import Image
from sqlalchemy import select

from app.ai.providers.gemini import _gemini_schema
from app.core.errors import BadRequestError
from app.models.media import MediaObject
from app.plugins.drama.agent_tools import DRAMA_AGENT_TOOLS
from app.plugins.drama.manifest import MANIFEST as DRAMA_PLUGIN
from app.plugins.drama.services import canvas_media, canvas_stage3d, canvas_stage3d_anim
from tests.helpers import create_ai_config, wait_task
from tests.test_agent_runtime import call, change_action
from tests.test_drama_assets import BASE
from tests.test_drama_canvas_stage3d import _make_render_meta, _sample_png, _setup_series_and_canvas
from tests.test_project_transfer import _backup, _import


def _jpeg_bytes(width: int = 320, height: int = 256, rgb: tuple[int, int, int] = (72, 110, 180)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), rgb).save(buf, format="JPEG", quality=85)
    return buf.getvalue()


def _png_frame_bytes(width: int = 320, height: int = 256, rgb: tuple[int, int, int] = (72, 110, 180)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), rgb).save(buf, format="PNG")
    return buf.getvalue()


def _pack_s3df(frames: list[bytes], width: int, height: int, *, version: int = 1, trailing: bytes = b"") -> bytes:
    header = struct.pack(">4sIIII", b"S3DF", version, len(frames), width, height)
    chunks = [header]
    for frame in frames:
        chunks.append(struct.pack(">I", len(frame)))
        chunks.append(frame)
    if trailing:
        chunks.append(trailing)
    return b"".join(chunks)


def test_stage3d_animation_golden_vectors_and_boundary_math():
    """锁定跨语言黄金向量、正模最短角弧、边界安全机位投影与静态向后兼容序列化。"""
    # 1. IEEE 半偶数舍入（杜绝 epsilon 偏移）
    assert canvas_stage3d._bound_float(0.0005, -10.0, 10.0, "x") == 0.0
    assert canvas_stage3d._bound_float(0.0015, -10.0, 10.0, "x") == 0.002
    assert canvas_stage3d._bound_float(0.0005000000001, -10.0, 10.0, "x") == 0.001

    # 2. 纯整数帧数与半上舍入采样序列
    assert canvas_stage3d_anim.expected_frame_count(700, 15) == 11
    ts = canvas_stage3d_anim.sample_frame_timestamps(700, 15)
    assert len(ts) == 11
    assert ts[0] == 0 and ts[-1] == 700
    assert ts == sorted(ts)

    # 3. 正模最短角弧插值（±180° 跨越不绕 340° 远路）
    assert canvas_stage3d_anim.lerp_angle_deg(170.0, -170.0, 0.5) == 180.0
    assert canvas_stage3d_anim.lerp_angle_deg(-170.0, 170.0, 0.5) == -180.0 or (
        abs(canvas_stage3d_anim.lerp_angle_deg(-170.0, 170.0, 0.5)) == 180.0
    )

    # 4. [-80, 80]^3 边界安全机位投影（角点重合时不得越界且距目标 >= 0.05）
    proj = canvas_stage3d_anim.safe_project_camera_position([80.0, 0.0, 80.0], [80.0, 0.0, 80.0], [1.0, 0.0, 1.0])
    assert proj == [80.0, 0.0, 79.5]
    assert all(-80.0 <= v <= 80.0 for v in proj)

    # 5. 三级黄金指纹（与前端 stage3d.test.ts 字节级锁死）
    duel = canvas_stage3d.default_stage3d_settings("duel_confrontation")
    assert "animation" not in duel  # 静态场景不得写入 animation 键，保持 v25 零漂移
    assert canvas_stage3d.compute_stage3d_camera_fingerprint(duel, "cam-ots", "clay") == "233de44f1aedb82396f95739"

    clash = canvas_stage3d.default_stage3d_settings("sword_clash_anim")
    assert clash["animation"]["duration_ms"] == 3600
    assert clash["animation"]["fps"] == 24
    assert (
        canvas_stage3d_anim.compute_stage3d_frame_fingerprint(clash, "cam-ots", "clay", 0)
        == "c7ef0b7d069060f620c2f5d1"
    )
    assert (
        canvas_stage3d_anim.compute_stage3d_frame_fingerprint(clash, "cam-ots", "clay", 1800)
        == "621da99738be65d15ae25dd2"
    )
    assert (
        canvas_stage3d_anim.compute_stage3d_animation_fingerprint(clash, "cam-ots", "clay")
        == "6427da3aba2890fc53fd1a2e"
    )

    # 6. 时刻标签进入下游空间构图提示词（带 frame_label 与仅带 time_ms 两种模式）
    prompt_labeled = canvas_stage3d.build_stage3d_spatial_prompt(
        {
            "camera_name": "过肩镜头",
            "focal_mm": 50,
            "aspect_ratio": "16:9",
            "channel": "clay",
            "time_ms": 1800,
            "frame_label": "交锋帧",
            "spatial_summary": {"camera_angle_hint": "eye_level", "visible_actors": [], "prop_count": 1},
        }
    )
    assert "交锋帧" in prompt_labeled
    prompt_timed = canvas_stage3d.build_stage3d_spatial_prompt(
        {
            "camera_name": "过肩镜头",
            "focal_mm": 50,
            "aspect_ratio": "16:9",
            "channel": "clay",
            "time_ms": 1800,
            "spatial_summary": {"camera_angle_hint": "eye_level", "visible_actors": [], "prop_count": 1},
        }
    )
    assert "1.80s" in prompt_timed

    # 7. 全量 25 种 pose_preset（custom + 24 套电影动作预设）均具中文标签且关节角严格通过 Schema 校验
    from typing import get_args

    all_poses = get_args(canvas_stage3d.Stage3DPosePreset)
    assert len(all_poses) == 25
    for pose_key in all_poses:
        assert pose_key in canvas_stage3d._POSE_LABELS
        assert pose_key in canvas_stage3d_anim.POSE_PRESET_JOINTS
        canvas_stage3d.Stage3DJoints.model_validate(canvas_stage3d_anim.POSE_PRESET_JOINTS[pose_key])


def test_s3df_parser_security_and_manifest_upload_limit():
    """校验 S3DF 逐帧尺寸/格式/尾随字节/帧数安全防线及 manifest 50MiB 上传限额登记。"""
    f1 = _jpeg_bytes(320, 256, (90, 90, 120))
    f2 = _jpeg_bytes(320, 256, (120, 90, 90))
    w, h, ext, ok_frames = canvas_media.parse_s3df_frame_bundle(
        _pack_s3df([f1, f2], 320, 256), expected_count=2
    )
    assert (len(ok_frames), w, h, ext) == (2, 320, 256, "jpg")

    # 第 2 帧尺寸不一致 -> 拒绝
    bad_size_f2 = _jpeg_bytes(320, 260, (120, 90, 90))
    with pytest.raises(BadRequestError, match="尺寸"):
        canvas_media.parse_s3df_frame_bundle(_pack_s3df([f1, bad_size_f2], 320, 256), expected_count=2)

    # 第 2 帧截断损坏 -> 拒绝
    with pytest.raises(BadRequestError):
        canvas_media.parse_s3df_frame_bundle(_pack_s3df([f1, f2[:24]], 320, 256), expected_count=2)

    # JPEG 与 PNG 混编 -> 拒绝
    with pytest.raises(BadRequestError, match="一致"):
        canvas_media.parse_s3df_frame_bundle(
            _pack_s3df([f1, _png_frame_bytes(320, 256)], 320, 256), expected_count=2
        )

    # 尾随垃圾字节 -> 拒绝
    with pytest.raises(BadRequestError, match="多余字节"):
        canvas_media.parse_s3df_frame_bundle(
            _pack_s3df([f1, f2], 320, 256, trailing=b"junk"), expected_count=2
        )

    # 帧数与元信息不一致 -> 拒绝
    with pytest.raises(BadRequestError, match="帧数"):
        canvas_media.parse_s3df_frame_bundle(_pack_s3df([f1, f2], 320, 256), expected_count=3)

    # manifest 已注册 50MiB 预检上传限额规则
    matched_rules = [
        rule for rule in DRAMA_PLUGIN.upload_limits if rule[1].endswith("/stage3d-render-video")
    ]
    assert len(matched_rules) == 1
    assert matched_rules[0][0] == "POST"
    assert matched_rules[0][2] >= 50 * 1024 * 1024


def test_agent_stage3d_tools_gemini_schema_and_compiler_guards():
    """验证 drama_canvas_design_stage3d / build_graph / update_nodes 兼容 Gemini JSON Schema 与编舞边界守卫。"""
    target_names = {"drama_canvas_design_stage3d", "drama_canvas_build_graph", "drama_canvas_update_nodes"}
    for tool in DRAMA_AGENT_TOOLS:
        if tool.name not in target_names:
            continue
        raw = tool.schema.model_json_schema()
        sanitized = _gemini_schema(raw, tool_name=tool.name)
        assert isinstance(sanitized, dict)
        assert sanitized.get("type") == "object"

    # patch 保留既有角色 ID 与动画轨；编舞重叠节拍与超 32 关键帧均被明确拦截
    clash = canvas_stage3d.default_stage3d_settings("sword_clash_anim")
    orig_actor_id = clash["actors"][0]["id"]
    patched = canvas_stage3d_anim.compile_stage3d_design(
        clash,
        mode="patch",
        patch=canvas_stage3d_anim.AgentStage3DPatchSpec(
            actor_ops=[
                canvas_stage3d_anim.AgentStage3DActorOp(
                    op="update", index=0, name="林晚", right_hand_prop="spear"
                )
            ]
        ),
    )
    assert patched["actors"][0]["id"] == orig_actor_id
    assert patched["actors"][0]["name"] == "林晚"
    assert patched["actors"][0]["right_hand_prop"] == "spear"
    assert patched["animation"]["actor_tracks"][0]["actor_id"] == orig_actor_id

    # 重叠节拍拒绝
    with pytest.raises(ValueError, match="重叠"):
        canvas_stage3d_anim.compile_stage3d_design(
            clash,
            mode="patch",
            choreography=canvas_stage3d_anim.AgentStage3DChoreography(
                duration_ms=3000,
                fps=24,
                beats=[
                    canvas_stage3d_anim.AgentStage3DActionBeat(
                        actor_index=0, start_ms=0, end_ms=1500, action="dash_sprint"
                    ),
                    canvas_stage3d_anim.AgentStage3DActionBeat(
                        actor_index=0, start_ms=1000, end_ms=2200, action="draw_sword_slash"
                    ),
                ],
            ),
        )


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="需要本机 ffmpeg 执行真实 H.264 合成测试")
async def test_stage3d_video_render_ffmpeg_idempotency_lifecycle_and_stale(
    app, client, system_admin
):
    """端到端测试：S3DF 真实 FFmpeg 合成 MP4、3 行原子晋升、幂等、失败零残留、时间线兼容、AI 禁跑与复制脱离。"""
    pid, sid, cid, ch1, ch2 = await _setup_series_and_canvas(client, system_admin, title="3D动画合成作品")
    stage_id = str(uuid4())
    clash = canvas_stage3d.default_stage3d_settings("sword_clash_anim")
    clash["animation"]["duration_ms"] = 500
    clash["animation"]["fps"] = 24
    # 裁剪关键帧到 500ms 范围以保持快速确定性编码（12 帧）
    for tr in clash["animation"]["actor_tracks"]:
        tr["keyframes"] = [
            {**kf, "time_ms": min(500, round(kf["time_ms"] * 500 / 3600))} for kf in tr["keyframes"]
        ]
        # 去重同一时间戳
        dedup = {kf["time_ms"]: kf for kf in tr["keyframes"]}
        tr["keyframes"] = [dedup[t] for t in sorted(dedup)]
    for tr in clash["animation"]["camera_tracks"]:
        tr["keyframes"] = [
            {**kf, "time_ms": min(500, round(kf["time_ms"] * 500 / 3600))} for kf in tr["keyframes"]
        ]
        dedup = {kf["time_ms"]: kf for kf in tr["keyframes"]}
        tr["keyframes"] = [dedup[t] for t in sorted(dedup)]

    r_add = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [{"op": "add_node", "id": stage_id, "type": "stage3d", "settings": {"stage3d": clash}}],
        },
    )
    assert r_add.status_code == 200, r_add.text
    stage_node = next(n for n in r_add.json()["nodes"] if n["id"] == stage_id)
    saved_stage = stage_node["settings"]["stage3d"]
    rev = r_add.json()["revision"]

    anim_fp = canvas_stage3d_anim.compute_stage3d_animation_fingerprint(saved_stage, "cam-ots", "clay")
    assert anim_fp is not None
    frame_count = canvas_stage3d_anim.expected_frame_count(500, 24)
    assert frame_count == 12
    frames = [_jpeg_bytes(320, 256, (60 + i * 10, 90, 150)) for i in range(frame_count)]
    bundle = _pack_s3df(frames, 320, 256)

    req_id = f"req_{uuid4().hex[:16]}"
    meta = {
        "camera_id": "cam-ots",
        "channel": "clay",
        "fps": 24,
        "duration_ms": 500,
        "rendered_animation_fingerprint": anim_fp,
        "expected_revision": rev,
        "client_request_id": req_id,
    }

    # 1. 首次上传：真实 FFmpeg 合成 MP4，3 行 MediaObject 原子晋升（video + poster + poster thumb）
    r_vid = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render-video",
        data={"meta": json.dumps(meta)},
        files={"file": ("anim.s3df", bundle, "application/octet-stream")},
    )
    assert r_vid.status_code == 201, r_vid.text
    out = r_vid.json()
    vid_node = out["node"]
    vid_result = out["result"]
    assert vid_node["type"] == "video"
    assert vid_result["source"] == "rendered"
    assert vid_result["status"] == "ready"
    assert vid_result["media_object_id"]
    assert vid_result["poster_object_id"]
    assert vid_result["duration_ms"] >= 400
    assert vid_result["params"]["from_node_id"] == stage_id
    assert vid_result["params"]["client_request_id"] == req_id

    async with app.state.sessionmaker() as db:
        media_rows = (
            await db.scalars(select(MediaObject).where(MediaObject.project_id == pid))
        ).all()
        assert len(media_rows) == 3
        assert all(row.status == "ready" for row in media_rows)
        staged_rows = (
            await db.scalars(select(MediaObject).where(MediaObject.status == "staged"))
        ).all()
        assert staged_rows == []

    # 2. 幂等重放相同 client_request_id（不重复建视频节点，不新增媒体对象）
    r_idem = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render-video",
        data={"meta": json.dumps({**meta, "expected_revision": out["canvas"]["revision"]})},
        files={"file": ("anim.s3df", bundle, "application/octet-stream")},
    )
    assert r_idem.status_code == 201, r_idem.text
    assert r_idem.json()["node"]["id"] == vid_node["id"]
    assert r_idem.json()["result"]["id"] == vid_result["id"]
    assert len([n for n in r_idem.json()["canvas"]["nodes"] if n["type"] == "video"]) == 1

    # 3. 版本冲突失败路径（stale expected_revision）后零 staged 残留
    r_conflict = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render-video",
        data={"meta": json.dumps({**meta, "expected_revision": 0, "client_request_id": f"other_{uuid4().hex[:8]}"})},
        files={"file": ("anim.s3df", bundle, "application/octet-stream")},
    )
    assert r_conflict.status_code == 409
    async with app.state.sessionmaker() as db:
        staged_after = (
            await db.scalars(select(MediaObject).where(MediaObject.status == "staged"))
        ).all()
        assert staged_after == []

    # 4. 派生 3D 预演视频可直接加入多轨时间线
    r_tl = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": out["canvas"]["revision"],
            "ops": [
                {
                    "op": "set_timeline",
                    "timeline": {
                        "clips": [
                            {
                                "id": f"clip-{uuid4().hex[:8]}",
                                "node_id": vid_node["id"],
                                "trim_start_ms": 0,
                                "trim_end_ms": 500,
                            }
                        ],
                    },
                }
            ],
        },
    )
    assert r_tl.status_code == 200, r_tl.text
    rev_after_tl = r_tl.json()["revision"]

    # 5. 派生 3D 预演视频禁止直接 AI 运行（400）
    r_run = await client.post(f"{BASE}/canvases/{cid}/nodes/{vid_node['id']}/run", json={})
    assert r_run.status_code == 400
    assert "3D" in r_run.json()["detail"]

    # 6. 多时刻快照采样（t=0ms 与 t=500ms 独立指纹与独立过期）
    fp_t0 = canvas_stage3d_anim.compute_stage3d_frame_fingerprint(saved_stage, "cam-ots", "clay", 0)
    fp_t500 = canvas_stage3d_anim.compute_stage3d_frame_fingerprint(saved_stage, "cam-ots", "clay", 500)
    assert fp_t0 != fp_t500
    r_snap0 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        data={
            "meta": _make_render_meta(
                saved_stage,
                camera_id="cam-ots",
                output_mode="new_node",
                rendered_scene_fingerprint=fp_t0,
                expected_revision=rev_after_tl,
                time_ms=0,
                frame_label="起势帧",
            )
        },
        files={"file": ("t0.png", _sample_png(), "image/png")},
    )
    assert r_snap0.status_code == 201, r_snap0.text
    snap0_id = r_snap0.json()["node"]["id"]
    rev_cur = r_snap0.json()["canvas"]["revision"]

    r_snap500 = await client.post(
        f"{BASE}/canvases/{cid}/nodes/{stage_id}/stage3d-render",
        data={
            "meta": _make_render_meta(
                saved_stage,
                camera_id="cam-ots",
                output_mode="new_node",
                rendered_scene_fingerprint=fp_t500,
                expected_revision=rev_cur,
                time_ms=500,
                frame_label="收势帧",
            )
        },
        files={"file": ("t500.png", _sample_png(), "image/png")},
    )
    assert r_snap500.status_code == 201, r_snap500.text
    snap500_id = r_snap500.json()["node"]["id"]
    rev_cur = r_snap500.json()["canvas"]["revision"]

    # 仅修改 cam-low（无关机位）-> cam-ots 派生视频与两张快照均不过期
    mod_other_cam = deepcopy(saved_stage)
    for c in mod_other_cam["cameras"]:
        if c["id"] != "cam-ots":
            c["position"][0] += 1.5
    r_mod1 = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": rev_cur,
            "ops": [{"op": "update_node", "id": stage_id, "settings": {"stage3d": mod_other_cam}}],
        },
    )
    assert r_mod1.status_code == 200
    nodes_map = {n["id"]: n for n in r_mod1.json()["nodes"]}
    assert nodes_map[vid_node["id"]]["is_stale"] is False
    assert nodes_map[snap0_id]["is_stale"] is False
    assert nodes_map[snap500_id]["is_stale"] is False

    # 仅修改最后一个关键帧（t=500ms）位置 -> 派生动画视频与 t=500ms 快照过期，但 t=0ms 快照不过期！
    mod_end_kf = deepcopy(mod_other_cam)
    mod_end_kf["animation"]["actor_tracks"][0]["keyframes"][-1]["position"][0] += 1.2
    r_mod2 = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": r_mod1.json()["revision"],
            "ops": [{"op": "update_node", "id": stage_id, "settings": {"stage3d": mod_end_kf}}],
        },
    )
    assert r_mod2.status_code == 200
    nodes_map2 = {n["id"]: n for n in r_mod2.json()["nodes"]}
    assert nodes_map2[vid_node["id"]]["is_stale"] is True
    assert nodes_map2[snap500_id]["is_stale"] is True
    assert nodes_map2[snap0_id]["is_stale"] is False

    # 7. duplicate_node 复制派生 3D 视频 -> 脱离为独立 uploaded 副本（清除 from_node_id / animation_fingerprint）
    r_dup = await client.post(f"{BASE}/canvases/{cid}/nodes/{vid_node['id']}/duplicate")
    assert r_dup.status_code == 201, r_dup.text
    dup_canvas = r_dup.json()
    dup_node = next(n for n in dup_canvas["nodes"] if n["type"] == "video" and n["id"] != vid_node["id"])
    assert dup_node["current_result"]["source"] == "uploaded"
    assert "from_node_id" not in dup_node["current_result"]["params"]
    assert "animation_fingerprint" not in dup_node["current_result"]["params"]
    assert dup_node["is_stale"] is False


async def test_stage3d_video_capabilities_endpoint(client, system_admin):
    """验证视频模型能力探测接口在无配置、支持首尾帧（Seedance）与仅首帧（OpenAI 兼容）下的精确响应。"""
    pid, sid, cid, _, _ = await _setup_series_and_canvas(client, system_admin, title="视频能力探测作品")

    # 1. 无视频模型配置
    cap0 = (await client.get(f"{BASE}/canvases/{cid}/stage3d/video-capabilities")).json()
    assert cap0["available"] is False

    # 2. 绑定 OpenAI 兼容视频模型（不支持 last_frame）
    oa_cfg = await create_ai_config(
        client,
        name="Sora兼容",
        provider="openai_compat",
        model="sora-2",
        model_type="video",
        is_default=True,
    )
    r_bind1 = await client.patch(f"{BASE}/canvases/{cid}/models", json={"video": oa_cfg["id"]})
    assert r_bind1.status_code == 200
    cap_oa = (await client.get(f"{BASE}/canvases/{cid}/stage3d/video-capabilities")).json()
    assert cap_oa["available"] is True
    assert cap_oa["supports_first_frame"] is True
    assert cap_oa["supports_last_frame"] is False

    # 3. 切换为 Seedance / volcengine（支持 last_frame）
    sd_cfg = await create_ai_config(
        client,
        name="Seedance首尾帧",
        provider="volcengine",
        model="doubao-seedance-1-0-pro-250528",
        model_type="video",
    )
    r_bind2 = await client.patch(f"{BASE}/canvases/{cid}/models", json={"video": sd_cfg["id"]})
    assert r_bind2.status_code == 200
    cap_sd = (await client.get(f"{BASE}/canvases/{cid}/stage3d/video-capabilities")).json()
    assert cap_sd["available"] is True
    assert cap_sd["supports_last_frame"] is True


async def test_agent_design_stage3d_page_context_workflow_and_v25_backup(
    client, system_admin, fake_llm
):
    """验证 PageContext.drama_stage3d_node_id、drama_canvas_design_stage3d(replace/patch)、打斗模板与 v25 备份往返。"""
    pid, sid, cid, ch1, ch2 = await _setup_series_and_canvas(client, system_admin, title="AI3D搭景作品")
    await create_ai_config(client, name="文本主控", provider="openai_compat", model="gpt-4o-mini", is_default=True)

    # 创建初始 3D 导演台节点
    stage_id = str(uuid4())
    r_init = await client.post(
        f"{BASE}/canvases/{cid}/ops",
        json={
            "revision": 0,
            "ops": [
                {
                    "op": "add_node",
                    "id": stage_id,
                    "type": "stage3d",
                    "settings": {"stage3d": canvas_stage3d.default_stage3d_settings("duel_confrontation")},
                }
            ],
        },
    )
    assert r_init.status_code == 200

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "3D搭景会话"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"
    page_ctx = {
        "route": f"/projects/{pid}/drama/{sid}/canvas/{cid}",
        "drama_series_id": sid,
        "drama_canvas_id": cid,
        "drama_stage3d_node_id": stage_id,
        "selected_node_ids": [stage_id],
    }

    # 1. mode="replace" 定制角色站位/角色绑定/道具/机位 + 打斗编舞，验证预览含 stage3d_draft 且 before != after
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_design_stage3d",
                {
                    "canvas_id": cid,
                    "node_id": stage_id,
                    "mode": "replace",
                    "summary_note": "雨夜三侠对峙与冲刺斩击",
                    "scene": {
                        "actors": [
                            {
                                "name": "陆沉",
                                "drama_character_id": ch1["id"],
                                "zone_x": "left",
                                "zone_z": "foreground",
                                "facing": "right",
                                "pose_preset": "sword_slash",
                                "right_hand_prop": "sword",
                            },
                            {
                                "name": "萧寒",
                                "drama_character_id": ch2["id"],
                                "zone_x": "right",
                                "zone_z": "midground",
                                "facing": "left",
                                "pose_preset": "guard",
                                "right_hand_prop": "dagger",
                            },
                        ],
                        "props": [
                            {"prop_kind": "pillar", "name": "雨夜石柱", "zone_x": "center", "zone_z": "background"}
                        ],
                        "cameras": [
                            {
                                "name": "低角度过肩主位",
                                "shot_size": "medium",
                                "angle": "low_angle",
                                "focal_mm": 35,
                                "aspect_ratio": "16:9",
                            }
                        ],
                    },
                    "choreography": {
                        "duration_ms": 3200,
                        "fps": 24,
                        "camera_motion": "dolly_in",
                        "camera_intensity": 1.0,
                        "beats": [
                            {
                                "actor_index": 0,
                                "start_ms": 0,
                                "end_ms": 1400,
                                "action": "dash_sprint",
                                "move_dx": 1.2,
                            },
                            {
                                "actor_index": 0,
                                "start_ms": 1500,
                                "end_ms": 2800,
                                "action": "draw_sword_slash",
                            },
                        ],
                    },
                },
                "d1",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "已搭建雨夜双侠对峙与冲刺斩击 3D 场景。"})])

    t1_res = await client.post(
        f"{conv_url}/messages",
        json={"content": "搭一个雨夜双侠拔剑冲刺对打的 3D 场景", "page_context": page_ctx},
    )
    assert t1_res.status_code == 202
    t1_ref = t1_res.json()["task"]
    t1 = await wait_task(client, t1_ref, statuses=("paused", "succeeded", "failed"))
    assert t1["status"] == "paused", t1

    # 校验 PageContext.drama_stage3d_node_id 注入了 3D 舞台索引摘要
    sent_messages = json.dumps(fake_llm.tool_calls[0]["messages"], ensure_ascii=False)
    assert stage_id in sent_messages
    assert "高个剑客" in sent_messages

    conv_detail = (await client.get(conv_url)).json()
    assert len(conv_detail["changes"]) == 1
    ch = conv_detail["changes"][0]
    assert ch["tool_name"] == "drama_canvas_design_stage3d"
    assert ch["preview"]["stage3d_draft"]["animation"]["duration_ms"] == 3200
    assert ch["preview"]["diff"][0]["before"] != ch["preview"]["diff"][0]["after"]

    # 确认应用并等待后端续跑完结收尾总结（验证 confirm -> resume -> succeeded 两阶段状态机）
    c_ok = await client.post(f"{agent_base}/changes/{ch['id']}/confirm", json=change_action(ch))
    assert c_ok.status_code == 200, c_ok.text
    t1_done = await wait_task(client, t1_ref)
    assert t1_done["status"] == "succeeded", t1_done

    canvas_now = (await client.get(f"{BASE}/canvases/{cid}")).json()
    updated_stage = next(n for n in canvas_now["nodes"] if n["id"] == stage_id)["settings"]["stage3d"]
    assert updated_stage["actors"][0]["character_id"] == ch1["id"]
    assert updated_stage["actors"][1]["character_id"] == ch2["id"]
    assert updated_stage["animation"]["duration_ms"] == 3200
    assert len(updated_stage["animation"]["actor_tracks"]) == 1
    assert len(updated_stage["animation"]["camera_tracks"]) == 1
    preserved_actor_id = updated_stage["actors"][0]["id"]

    # 2. mode="patch" 增量追加道具并更新角色 1，验证角色 0 ID 与动画轨无损保留
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_design_stage3d",
                {
                    "canvas_id": cid,
                    "node_id": stage_id,
                    "mode": "patch",
                    "summary_note": "加一张茶桌并调整萧寒姿势",
                    "patch": {
                        "actor_ops": [{"op": "update", "index": 1, "pose_preset": "look_back"}],
                        "prop_ops": [
                            {
                                "op": "add",
                                "prop_kind": "table",
                                "name": "木方桌",
                                "zone_x": "center",
                                "zone_z": "midground",
                            }
                        ],
                    },
                },
                "d2",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "已补充木方桌并调整萧寒后撤闪避。"})])
    t2_res = await client.post(
        f"{conv_url}/messages",
        json={"content": "中间加张木桌，让萧寒后撤闪避", "page_context": page_ctx},
    )
    assert t2_res.status_code == 202
    t2_ref = t2_res.json()["task"]
    t2 = await wait_task(client, t2_ref, statuses=("paused", "succeeded", "failed"))
    assert t2["status"] == "paused", t2
    ch2_prop = next(c for c in (await client.get(conv_url)).json()["changes"] if c["status"] == "proposed")
    c2_ok = await client.post(f"{agent_base}/changes/{ch2_prop['id']}/confirm", json=change_action(ch2_prop))
    assert c2_ok.status_code == 200
    await wait_task(client, t2_ref)

    canvas_patched = (await client.get(f"{BASE}/canvases/{cid}")).json()
    patched_stage = next(n for n in canvas_patched["nodes"] if n["id"] == stage_id)["settings"]["stage3d"]
    assert patched_stage["actors"][0]["id"] == preserved_actor_id
    assert patched_stage["animation"]["actor_tracks"][0]["actor_id"] == preserved_actor_id
    assert any(p["kind"] == "table" for p in patched_stage["props"])

    # 3. 套用内置打斗动画工作流模板 stage3d_fight_anim_shot
    fake_llm.push_tools(
        [call("drama_canvas_apply_workflow", {"canvas_id": cid, "preset_id": "stage3d_fight_anim_shot"}, "w1")]
    )
    fake_llm.push_tools([("text", {"text": "已套用 3D 打斗动画分镜工作流。"})])
    t3_res = await client.post(
        f"{conv_url}/messages",
        json={"content": "再帮我套一个 3D 打斗动画模板", "page_context": page_ctx},
    )
    assert t3_res.status_code == 202
    t3_ref = t3_res.json()["task"]
    assert (await wait_task(client, t3_ref, statuses=("paused", "succeeded", "failed")))["status"] == "paused"
    ch3 = next(c for c in (await client.get(conv_url)).json()["changes"] if c["status"] == "proposed")
    assert (await client.post(f"{agent_base}/changes/{ch3['id']}/confirm", json=change_action(ch3))).status_code == 200
    await wait_task(client, t3_ref)

    canvas_wf = (await client.get(f"{BASE}/canvases/{cid}")).json()
    animated_nodes = [
        n for n in canvas_wf["nodes"] if n["type"] == "stage3d" and n["settings"]["stage3d"].get("animation")
    ]
    assert len(animated_nodes) >= 2

    # 4. 单书备份 v25（零版本升级）导出并导入 -> 无损保留 animation 轨道且正确重映射 character_id
    exported = await _backup(client, pid)
    assert (exported["version"], exported["app_schema"]) == (27, "0097")

    imported_pid = (await _import(client, exported, title="导入3D动画作品"))["project"]["id"]
    imp_series = (await client.get(f"{BASE}/projects/{imported_pid}/series")).json()[0]
    imp_sources = (await client.get(f"{BASE}/series/{imp_series['id']}/canvas-sources")).json()
    char_by_name = {c["name"]: c["id"] for c in imp_sources["characters"]}
    imp_cid = (await client.get(f"{BASE}/series/{imp_series['id']}/canvases")).json()[0]["id"]
    imp_canvas = (await client.get(f"{BASE}/canvases/{imp_cid}")).json()
    imp_custom = next(
        n
        for n in imp_canvas["nodes"]
        if n["type"] == "stage3d"
        and n["settings"]["stage3d"].get("animation", {}).get("duration_ms") == 3200
    )
    imp_stage = imp_custom["settings"]["stage3d"]
    assert imp_stage["actors"][0]["character_id"] == char_by_name["陆沉"]
    assert imp_stage["actors"][1]["character_id"] == char_by_name["萧寒"]
    assert len(imp_stage["animation"]["actor_tracks"]) == 1
    assert len(imp_stage["animation"]["camera_tracks"]) == 1

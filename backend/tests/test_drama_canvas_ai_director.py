"""AI 导演全链路闭环升级（TODOS #38）全面自动化测试（SQLite）：
1. drama_canvas_get 30 节点大画布 8000 字预算不截断、分视图分页、shots/duration_ms/script_shot_count 与便签脱敏；
2. drama_canvas_set_timeline 全序 6 排列不变性、零转场 transition_ms=0、自动音轨与告警、自动字幕、损坏旧时间线修复；
3. drama_canvas_export 预览零残留、活跃冲突 409、空时间线拒绝、两步顺序确认与同批 preview_changed、
   真实 FFmpeg MP4、物理文件缺失渲染失败、协作者 grant 与撤权、系统 drain；
4. drama_canvas_sync_assets 混合批量入库（不新建目标）、预览零拷贝、累计配额拦截、整集 replace 生命周期
   （含 drama.merge 冲突与回滚不误删旧媒体）、两阶段暂存故障注入零物理孤儿、慢存储跨项目无阻塞；
5. auto_execute=True 强制确认、禁止直接撤销 drama_canvas_*、混合轮次（2 核心 + 1 画布）整轮撤销与跳过提示；
6. 四阶段导演模式端到端闭环（建图 → 产媒体 → 排时间线 → 导出 MP4 → 资产入库）。
"""

import asyncio
import itertools
import json
import shutil
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from PIL import Image
from sqlalchemy import func, select, update

from app.media import cleanup as media_cleanup
from app.media import locations as media_locations
from app.media import service as media_service
from app.models import Task
from app.models.media import MediaObject
from app.plugins.drama import agent_tools
from app.plugins.drama.canvas_models import DramaCanvas, DramaCanvasExport, DramaCanvasResult
from app.plugins.drama.models import DramaAssetImage, DramaShot
from app.plugins.drama.services import canvas_export as canvas_export_svc
from app.plugins.drama.services import canvas_timeline
from app.plugins.drama.video_models import DramaShotVideo
from app.services.agent.transactions import AgentAuditCoordinator
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.test_agent_entries_e4id import _invite
from tests.test_agent_runtime import call, change_action
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_drama_canvas_m5 import _make_mp4_file, _make_wav_bytes
from tests.test_system_settings import save_settings

DRAMA_BASE = "/api/v1/plugins/drama"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def _png_bytes(color: tuple[int, int, int] = (32, 96, 160)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (128, 72), color).save(buf, "PNG")
    return buf.getvalue()


async def _setup_series_and_canvas(client, *, title: str = "AI导演短剧"):
    proj = await create_project(client, title=f"{title}作品")
    pid = proj["id"]
    series = (await client.post(f"{DRAMA_BASE}/projects/{pid}/series", json={"title": title})).json()
    sid = series["id"]
    char = (await client.post(f"{DRAMA_BASE}/series/{sid}/characters", json={"name": "林雾"})).json()
    look = char["looks"][0]
    scene = (
        await client.post(f"{DRAMA_BASE}/series/{sid}/scenes", json={"location": "雨夜天台", "time_of_day": "夜"})
    ).json()
    prop = (await client.post(f"{DRAMA_BASE}/series/{sid}/props", json={"name": "青铜怀表"})).json()
    ep = (await client.post(f"{DRAMA_BASE}/series/{sid}/episodes", json={"title": "第一集"})).json()
    shot = (
        await client.post(
            f"{DRAMA_BASE}/episodes/{ep['id']}/shots",
            json={"title": "雨夜远景", "video_prompt": "航拍霓虹雨夜", "duration_seconds": 5},
        )
    ).json()
    canvas = (await client.post(f"{DRAMA_BASE}/series/{sid}/canvases", json={"name": "导演主画布"})).json()
    return {
        "project": proj,
        "series": series,
        "character": char,
        "look": look,
        "scene": scene,
        "prop": prop,
        "episode": ep,
        "shot": shot,
        "canvas": canvas,
    }


async def _add_ready_canvas_media(
    app,
    client,
    cid: int,
    *,
    video_bytes: bytes | None = None,
    wav_bytes: bytes | None = None,
    with_script: bool = True,
) -> dict[str, str]:
    """在画布上快速铺好 2 个视频、2 个音频（1 直连 voiceover + 1 独立 bgm）、1 个图片与 1 个脚本拆镜节点。"""
    canvas = (await client.get(f"{DRAMA_BASE}/canvases/{cid}")).json()
    v1, v2, a_vo, a_bgm, img1, scr1 = (str(uuid4()) for _ in range(6))
    ops: list[dict] = [
        {
            "op": "add_node",
            "id": v1,
            "type": "video",
            "x": 100,
            "y": 20,
            "text": "镜头一开场",
            "settings": {"generate_audio": True},
        },
        {"op": "add_node", "id": v2, "type": "video", "x": 420, "y": 40, "text": "镜头二特写"},
        {"op": "add_node", "id": a_vo, "type": "audio", "x": 40, "y": 240, "text": "林雾：今夜的雨不会停。"},
        {"op": "add_node", "id": a_bgm, "type": "audio", "x": 420, "y": 260, "text": "悬疑低音配乐"},
        {"op": "add_node", "id": img1, "type": "image", "x": 100, "y": 420, "text": "角色定妆照"},
        {"op": "add_edge", "source_id": a_vo, "target_id": v1, "role": "audio"},
    ]
    if with_script:
        ops.append({"op": "add_node", "id": scr1, "type": "script", "x": 40, "y": 540, "text": "第一集雨夜对峙剧本"})
        ops.append({"op": "add_edge", "source_id": scr1, "target_id": v2, "role": "default"})
    res = await client.post(f"{DRAMA_BASE}/canvases/{cid}/ops", json={"revision": canvas["revision"], "ops": ops})
    assert res.status_code == 200, res.text

    # 上传真实图片、音频、视频（无 ffmpeg 时仅视频改由受控 stub 入库，保证单元测试跨环境稳健）
    up_img = await client.post(
        f"{DRAMA_BASE}/canvases/{cid}/nodes/{img1}/upload",
        files={"file": ("look.png", _png_bytes((50, 120, 200)), "image/png")},
    )
    assert up_img.status_code == 201, up_img.text

    wav = wav_bytes or _make_wav_bytes(0.6, freq=440.0)
    for aid in (a_vo, a_bgm):
        up_a = await client.post(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{aid}/upload",
            files={"file": (f"{aid[:6]}.wav", wav, "audio/wav")},
        )
        assert up_a.status_code == 201, up_a.text

    if video_bytes is not None:
        for vid in (v1, v2):
            up_v = await client.post(
                f"{DRAMA_BASE}/canvases/{cid}/nodes/{vid}/upload",
                files={"file": (f"{vid[:6]}.mp4", video_bytes, "video/mp4")},
            )
            assert up_v.status_code == 201, up_v.text

    if with_script:
        shots_res = await client.patch(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{scr1}/script-shots",
            json={
                "shots": [
                    {
                        "index": 1,
                        "title": "开场雨巷",
                        "shot_size": "远景",
                        "camera_move": "缓推",
                        "visual_prompt": "霓虹雨夜空镜",
                        "video_prompt": "镜头一开场",
                        "dialogue": "旁白：雨夜降临。",
                        "duration_seconds": 4,
                    },
                    {
                        "index": 2,
                        "title": "天台特写",
                        "shot_size": "特写",
                        "camera_move": "固定",
                        "visual_prompt": "林雾紧握怀表",
                        "video_prompt": "镜头二特写",
                        "dialogue": "林雾：时间到了。",
                        "duration_seconds": 5,
                    },
                ]
            },
        )
        assert shots_res.status_code == 200, shots_res.text

    return {"v1": v1, "v2": v2, "a_vo": a_vo, "a_bgm": a_bgm, "img1": img1, "scr1": scr1}


async def _confirm_all_in_turn(client, agent_base: str, conv_url: str, task_ref: dict) -> list[dict]:
    """逐条确认当前轮次全部 proposed 提案（自动处理 preview_changed 重刷）。"""
    detail = (await client.get(conv_url)).json()
    pending = [c for c in detail["changes"] if c["turn_task_id"] == task_ref["id"] and c["status"] == "proposed"]
    results = []
    for ch in pending:
        resp = await client.post(f"{agent_base}/changes/{ch['id']}/confirm", json=change_action(ch))
        if resp.status_code == 409 and resp.json().get("code") == "preview_changed":
            refreshed = resp.json()["change"]
            resp = await client.post(f"{agent_base}/changes/{ch['id']}/confirm", json=change_action(refreshed))
        assert resp.status_code == 200, resp.text
        results.append(resp.json())
    return results


# ---------------- 1. drama_canvas_get 预算、分视图、字段与便签脱敏 ----------------


async def test_drama_canvas_get_budget_views_pagination_and_note_redaction(app, client, system_admin):
    await _enable_drama(system_admin)
    user = await register(client)
    env = await _setup_series_and_canvas(client, title="大画布预算测试")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]

    # 构造 32 个含长文本的节点 + 1 条私有便签 + 1 个脚本节点（2 条分镜）
    secret_note_body = "绝密导演私有备注_DO_NOT_LEAK_BODY"
    secret_note_title = "绝密标题_DO_NOT_LEAK_TITLE"
    ops: list[dict] = []
    node_ids: list[str] = []
    for i in range(30):
        nid = str(uuid4())
        node_ids.append(nid)
        ops.append(
            {
                "op": "add_node",
                "id": nid,
                "type": "text",
                "x": (i % 6) * 320,
                "y": (i // 6) * 240,
                "text": f"镜头说明 #{i}：" + ("赛博雨夜分镜视觉描述" * 30),
            }
        )
    note_id = str(uuid4())
    script_id = str(uuid4())
    ops.append(
        {
            "op": "add_node",
            "id": note_id,
            "type": "note",
            "x": 0,
            "y": 1500,
            "text": secret_note_body,
            "settings": {"title": secret_note_title, "color": "rose"},
        }
    )
    ops.append({"op": "add_node", "id": script_id, "type": "script", "x": 320, "y": 1500, "text": "拆镜脚本"})
    for i in range(29):
        ops.append({"op": "add_edge", "source_id": node_ids[i], "target_id": node_ids[i + 1], "role": "default"})

    save_res = await client.post(f"{DRAMA_BASE}/canvases/{cid}/ops", json={"revision": 0, "ops": ops})
    assert save_res.status_code == 200, save_res.text
    assert (
        await client.patch(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{script_id}/script-shots",
            json={
                "shots": [
                    {
                        "index": 1,
                        "title": "镜1",
                        "visual_prompt": "画面1",
                        "video_prompt": "视频1",
                        "duration_seconds": 5,
                    },
                    {
                        "index": 2,
                        "title": "镜2",
                        "visual_prompt": "画面2",
                        "video_prompt": "视频2",
                        "duration_seconds": 5,
                    },
                ]
            },
        )
    ).status_code == 200

    async with app.state.sessionmaker() as db:
        ctx = SimpleNamespace(db=db, user_id=user["id"], project_id=pid, grant=None)
        summary = await agent_tools._op_get_canvas(ctx, agent_tools.CanvasGetArgs(canvas_id=cid))
        raw_summary = json.dumps(summary, ensure_ascii=False)
        assert len(raw_summary) <= 7500, f"summary 超过安全预算：{len(raw_summary)}"
        assert summary["total_nodes"] == 32
        assert "timeline" in summary
        assert "available_sources" in summary
        assert summary["available_sources"]["totals"]["shots"] == 1
        assert summary["available_sources"]["shots"][0]["id"] == env["shot"]["id"]
        assert secret_note_body not in raw_summary
        assert secret_note_title not in raw_summary

        # view="nodes" 分页完整读取 + 便签脱敏 + script_shot_count
        p1 = await agent_tools._op_get_canvas(
            ctx, agent_tools.CanvasGetArgs(canvas_id=cid, view="nodes", page=1, page_size=20)
        )
        p2 = await agent_tools._op_get_canvas(
            ctx, agent_tools.CanvasGetArgs(canvas_id=cid, view="nodes", page=2, page_size=20)
        )
        assert len(p1["nodes"]) == 20 and len(p2["nodes"]) == 12
        assert len(json.dumps(p1, ensure_ascii=False)) <= 7500
        all_nodes = p1["nodes"] + p2["nodes"]
        note_node = next(n for n in all_nodes if n["id"] == note_id)
        assert note_node["text"] == ""
        assert note_node["settings"] == {"color": "rose"}
        assert secret_note_body not in json.dumps(all_nodes, ensure_ascii=False)
        assert secret_note_title not in json.dumps(all_nodes, ensure_ascii=False)
        scr_node = next(n for n in all_nodes if n["id"] == script_id)
        assert scr_node["script_shot_count"] == 2

        # view="sources" & view="timeline"
        srcs = await agent_tools._op_get_canvas(
            ctx, agent_tools.CanvasGetArgs(canvas_id=cid, view="sources", page=1, page_size=10)
        )
        assert srcs["available_sources"]["totals"]["looks"] == 1
        assert srcs["available_sources"]["shots"][0]["id"] == env["shot"]["id"]
        tl = await agent_tools._op_get_canvas(ctx, agent_tools.CanvasGetArgs(canvas_id=cid, view="timeline"))
        assert tl["clip_count"] == 0 and tl["estimated_duration_ms"] == 0


# ---------------- 2. 时间线全序排列不变性、零转场、自动音轨/字幕与损坏旧时间线修复 ----------------


def test_timeline_total_order_permutation_invariance_and_zero_transition():
    from app.plugins.drama.canvas_schemas import (
        CanvasDetailOut,
        CanvasNodeOut,
        CanvasResultOut,
        CanvasViewport,
        TimelineClipIn,
    )

    now = datetime.now(UTC)

    def _vid_node(nid: str, x: float, y: float, duration_ms: int = 3000) -> CanvasNodeOut:
        res = CanvasResultOut(
            id=1,
            node_id=nid,
            kind="video",
            text="",
            media_object_id=f"m-{nid}",
            poster_object_id=None,
            duration_ms=duration_ms,
            job_id=None,
            task_id=None,
            status="ready",
            params={},
            error_message="",
            source="generated",
            created_at=now,
            updated_at=now,
        )
        return CanvasNodeOut(
            id=nid,
            canvas_id=1,
            group_id=None,
            type="video",
            x=x,
            y=y,
            width=280,
            height=260,
            ref_type=None,
            ref_id=None,
            text=nid,
            settings={},
            current_result_id=1,
            current_result=res,
            latest_result=res,
            result_count=1,
            reference=None,
            created_at=now,
            updated_at=now,
        )

    # 3 个跨 |Δy|>40 边界节点（旧比较器失传递性）在全部 6 种排列下顺序完全一致
    n_a = _vid_node("00000000-0000-4000-8000-00000000000a", 300.0, 0.0)
    n_b = _vid_node("00000000-0000-4000-8000-00000000000b", 100.0, 30.0)
    n_c = _vid_node("00000000-0000-4000-8000-00000000000c", 0.0, 60.0)
    orders = set()
    for perm in itertools.permutations([n_a, n_b, n_c]):
        detail = CanvasDetailOut(
            id=1,
            series_id=1,
            project_id=1,
            name="全序测试",
            viewport=CanvasViewport(),
            revision=1,
            groups=[],
            nodes=list(perm),
            edges=[],
            created_at=now,
            updated_at=now,
        )
        clips = canvas_timeline.collect_ready_video_clips(detail)
        orders.add(tuple(c.node_id for c in clips))
    assert orders == {(n_c.id, n_b.id, n_a.id)}

    # 零时长转场（transition="fade", transition_ms=0）不产生 xfade 重叠
    nodes_by_id = {n_a.id: n_a, n_b.id: n_b}
    clips_zero = [
        TimelineClipIn(id="c1", node_id=n_a.id, transition="cut", transition_ms=0),
        TimelineClipIn(id="c2", node_id=n_b.id, transition="fade", transition_ms=0),
    ]
    ranges_zero, total_zero = canvas_timeline.compute_clip_time_ranges(clips_zero, nodes_by_id)
    assert ranges_zero[1].transition_ms == 0
    assert total_zero == 6000

    clips_xfade = [
        TimelineClipIn(id="c1", node_id=n_a.id, transition="cut", transition_ms=400),
        TimelineClipIn(id="c2", node_id=n_b.id, transition="fade", transition_ms=400),
    ]
    ranges_xfade, total_xfade = canvas_timeline.compute_clip_time_ranges(clips_xfade, nodes_by_id)
    assert ranges_xfade[1].transition_ms == 400
    assert total_xfade == 5600


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_set_timeline_auto_audio_subtitles_repair_and_zero_transition_export(
    app, client, system_admin, fake_llm, tmp_path
):
    await _enable_drama(system_admin)
    await register(client)
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="时间线编排剧")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]

    mp4_bytes = _make_mp4_file(tmp_path / "clip.mp4", duration_sec=1.0, color="navy")
    nodes = await _add_ready_canvas_media(app, client, cid, video_bytes=mp4_bytes)

    # 先写入一条损坏的旧时间线（指向已删除节点），验证 drama_canvas_set_timeline 预览不崩溃并可平滑修复
    async with app.state.sessionmaker() as db:
        await db.execute(
            update(DramaCanvas)
            .where(DramaCanvas.id == cid)
            .values(
                timeline={
                    "clips": [{"id": "broken", "node_id": str(uuid4()), "transition": "cut"}],
                    "audio_tracks": [],
                    "subtitles": [],
                }
            )
        )
        await db.commit()

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "时间线导演"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"
    # 开启 auto_execute=True，验证新工具仍全部强制走确认卡片
    assert (await client.patch(conv_url, json={"auto_execute": True})).status_code == 200

    # 第 1 步：自动收集视频（transition="fade", transition_ms=0）+ 自动音轨（直连 voiceover + 独立 bgm）+ 自动字幕
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_set_timeline",
                {
                    "canvas_id": cid,
                    "auto_collect_videos": True,
                    "default_transition": "fade",
                    "default_transition_ms": 0,
                    "auto_collect_audios": True,
                    "auto_collect_subtitles": True,
                },
                "tl-1",
            )
        ]
    )
    # 确认后自动续跑第 2 步：提议 drama_canvas_export（不传 tracks，沿用刚确认的时间线）
    fake_llm.push_tools(
        [
            call("drama_canvas_export", {"canvas_id": cid, "resolution": "480p", "aspect_ratio": "16:9"}, "exp-1"),
        ]
    )
    fake_llm.push_tools([("text", {"text": "时间线编排与成片导出任务均已受理完成。"})])

    msg = await client.post(
        f"{conv_url}/messages",
        json={"content": "先帮我自动排时间线并挂音轨字幕，确认后导出 480p 成片"},
    )
    assert msg.status_code == 202, msg.text
    turn = msg.json()["task"]
    await wait_task(client, turn, statuses=("paused",))

    # 校验 auto_execute=True 下仍为 proposed，且包含损坏旧时间线告警与原生音轨混音告警
    detail = (await client.get(conv_url)).json()
    tl_change = next(c for c in detail["changes"] if c["tool_name"] == "drama_canvas_set_timeline")
    assert tl_change["status"] == "proposed"
    warnings_text = " ".join(tl_change["preview"]["warnings"])
    assert "失效条目" in warnings_text
    assert "原生音轨" in warnings_text

    # 确认 set_timeline -> 自动续跑 -> 停在 export proposed
    tl_exec = (await _confirm_all_in_turn(client, agent_base, conv_url, turn))[0]
    assert tl_exec["status"] == "executed"
    assert tl_exec["result"]["clip_count"] == 2
    assert tl_exec["result"]["audio_track_count"] == 2
    assert tl_exec["result"]["subtitle_count"] == 2

    canvas_after = (await client.get(f"{DRAMA_BASE}/canvases/{cid}")).json()
    saved_tl = canvas_after["timeline"]
    assert [c["node_id"] for c in saved_tl["clips"]] == [nodes["v1"], nodes["v2"]]
    assert saved_tl["clips"][1]["transition"] == "fade"
    assert saved_tl["clips"][1]["transition_ms"] == 0
    assert saved_tl["audio_tracks"][0]["node_id"] == nodes["a_vo"]
    assert saved_tl["audio_tracks"][0]["track_type"] == "voiceover"
    assert saved_tl["audio_tracks"][1]["node_id"] == nodes["a_bgm"]
    assert saved_tl["audio_tracks"][1]["track_type"] == "bgm"
    assert saved_tl["audio_tracks"][1]["volume"] == 0.5
    assert saved_tl["subtitles"][0]["speaker"] == "林雾"

    # 等待续跑生成 drama_canvas_export 提案并确认
    await wait_task(client, turn, statuses=("paused",))
    detail2 = (await client.get(conv_url)).json()
    exp_change = next(c for c in detail2["changes"] if c["tool_name"] == "drama_canvas_export")
    assert exp_change["status"] == "proposed"
    assert "不消耗 AI 模型额度" in " ".join(exp_change["preview"]["warnings"])

    # 验证预览 SAVEPOINT 回滚零残留：此时数据库不应有任何 DramaCanvasExport 行
    async with app.state.sessionmaker() as db:
        cnt_before = await db.scalar(
            select(func.count()).select_from(DramaCanvasExport).where(DramaCanvasExport.canvas_id == cid)
        )
        assert cnt_before == 0

    # 确认导出并等待真实 FFmpeg 渲染完成（验证 transition_ms=0 真实保留为 0！）
    captured_specs: list = []
    orig_render = canvas_export_svc.ffmpeg.render_timeline

    async def _spy_render(clip_specs, *args, **kwargs):
        captured_specs.extend(clip_specs)
        return await orig_render(clip_specs, *args, **kwargs)

    # 替换仅用于捕获 transition_ms 是否保留为 0，随后继续跑真实 FFmpeg
    canvas_export_svc.ffmpeg.render_timeline = _spy_render
    try:
        exp_exec = (await _confirm_all_in_turn(client, agent_base, conv_url, turn))[0]
        assert exp_exec["status"] == "executed"
        export_task = exp_exec["result"]["task"]
        assert export_task["kind"] == "drama.canvas_export"
        assert exp_exec["result"]["task_id"] == export_task["id"]
        assert exp_exec["result"]["task_key"] == export_task["task_key"]

        done_export = await wait_task(client, export_task, within=30)
        assert done_export["status"] == "succeeded", done_export
        await wait_task(client, turn, within=15)
    finally:
        canvas_export_svc.ffmpeg.render_timeline = orig_render

    assert len(captured_specs) == 2
    assert captured_specs[1].transition == "fade"
    assert captured_specs[1].transition_ms == 0

    exports_list = (await client.get(f"{DRAMA_BASE}/canvases/{cid}/exports")).json()
    assert len(exports_list) == 1
    assert exports_list[0]["status"] == "ready"
    assert exports_list[0]["task_id"] == export_task["id"]
    assert exports_list[0]["media_object_id"]


# ---------------- 3. 导出边界：空时间线、preview_changed、冲突、缺失文件、drain 与协作者 ----------------


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_canvas_export_edges_drain_conflict_missing_file_and_collaborator(
    app, client, make_client, system_admin, fake_llm, tmp_path
):
    await _enable_drama(system_admin)
    await register(client, "director-owner")
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="导出边界剧")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]
    mp4_bytes = _make_mp4_file(tmp_path / "edge.mp4", duration_sec=0.8, color="green")
    nodes = await _add_ready_canvas_media(app, client, cid, video_bytes=mp4_bytes)

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "边界测试"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"

    # 1. 空时间线直接调用 drama_canvas_export 应被拒绝（工具报错，不生成提案；scoped 脱敏回执 + 底层预览明细）
    fake_llm.push_tools([call("drama_canvas_export", {"canvas_id": cid}, "empty-exp")])
    fake_llm.push_tools([("text", {"text": "时间线为空，请先编排时间线。"})])
    m0 = await client.post(f"{conv_url}/messages", json={"content": "直接导出"})
    await wait_task(client, m0.json()["task"])
    d0 = (await client.get(conv_url)).json()
    assert d0["changes"] == []
    assert any('"error":' in m["content"] for m in d0["messages"] if m["role"] == "tool")
    owner_user = (await client.get("/api/v1/auth/me")).json()
    async with app.state.sessionmaker() as db:
        from app.core.errors import BadRequestError

        with pytest.raises(BadRequestError, match="drama_canvas_set_timeline"):
            await agent_tools._preview_export(
                SimpleNamespace(db=db, user_id=owner_user["id"], project_id=pid, grant=None),
                agent_tools.CanvasExportToolArgs(canvas_id=cid),
            )

    # 先写入非空时间线，测试同批提交 set_timeline + export 命中 preview_changed 刷新后再确认成功
    cur_canvas = (await client.get(f"{DRAMA_BASE}/canvases/{cid}")).json()
    assert (
        await client.post(
            f"{DRAMA_BASE}/canvases/{cid}/ops",
            json={
                "revision": cur_canvas["revision"],
                "ops": [{"op": "set_timeline", "timeline": {"clips": [{"id": "c0", "node_id": nodes["v1"]}]}}],
            },
        )
    ).status_code == 200

    fake_llm.push_tools(
        [
            call("drama_canvas_set_timeline", {"canvas_id": cid, "auto_collect_videos": True}, "b1"),
            call("drama_canvas_export", {"canvas_id": cid, "resolution": "480p"}, "b2"),
        ]
    )
    fake_llm.push_tools([("text", {"text": "已按刷新后的预览提交导出。"})])
    m1 = await client.post(f"{conv_url}/messages", json={"content": "重排并导出"})
    turn1 = m1.json()["task"]
    await wait_task(client, turn1, statuses=("paused",))
    pending1 = [c for c in (await client.get(conv_url)).json()["changes"] if c["status"] == "proposed"]
    assert [c["tool_name"] for c in pending1] == ["drama_canvas_set_timeline", "drama_canvas_export"]

    # 确认第一项递增 revision，第二项命中 409 preview_changed
    r1 = await client.post(f"{agent_base}/changes/{pending1[0]['id']}/confirm", json=change_action(pending1[0]))
    assert r1.status_code == 200
    r2_stale = await client.post(f"{agent_base}/changes/{pending1[1]['id']}/confirm", json=change_action(pending1[1]))
    assert r2_stale.status_code == 409 and r2_stale.json()["code"] == "preview_changed"
    refreshed_exp = r2_stale.json()["change"]

    # 2. 系统 drain 关闭受理时返回 503 且保留 proposed 提案
    await save_settings(system_admin, task_admission_closed=True)
    try:
        r2_drain = await client.post(
            f"{agent_base}/changes/{pending1[1]['id']}/confirm", json=change_action(refreshed_exp)
        )
        assert r2_drain.status_code == 503
        still_proposed = next(
            c for c in (await client.get(conv_url)).json()["changes"] if c["id"] == pending1[1]["id"]
        )
        assert still_proposed["status"] == "proposed"
    finally:
        await save_settings(system_admin, task_admission_closed=False)

    # 3. 物理文件缺失：删除底层存储文件后确认导出，预览通过但后台 FFmpeg 渲染阶段明确失败写回任务错误
    async with app.state.sessionmaker() as db:
        res_row = await db.scalar(select(DramaCanvasResult).where(DramaCanvasResult.node_id == nodes["v1"]))
        media_obj = await db.get(MediaObject, res_row.media_object_id)
        storage_path = Path(app.state.settings.media_dir) / media_obj.storage_key
        if storage_path.exists():
            storage_path.unlink()

    r2_ok = await client.post(
        f"{agent_base}/changes/{pending1[1]['id']}/confirm", json=change_action(refreshed_exp)
    )
    assert r2_ok.status_code == 200, r2_ok.text
    failed_task = await wait_task(client, r2_ok.json()["result"]["task"], within=20)
    assert failed_task["status"] == "failed"
    assert failed_task["error"]
    await wait_task(client, turn1)

    # 恢复 v1 的视频文件以便测试协作者场景
    assert (
        await client.post(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{nodes['v1']}/upload",
            files={"file": ("v1_restore.mp4", mp4_bytes, "video/mp4")},
        )
    ).status_code == 201

    # 4. 协作者（accepted editor）导出继承原轮次 grant，且撤权后确认被 409 拒绝
    editor_client = make_client()
    editor_user = await register(editor_client, "director-editor")
    member = await _invite(client, editor_client, pid, "director-editor", allow_owner_ai=True)
    editor_conv = (await editor_client.post(f"{agent_base}/conversations", json={"title": "协作导出"})).json()
    editor_conv_url = f"{agent_base}/conversations/{editor_conv['id']}"

    fake_llm.push_tools([call("drama_canvas_export", {"canvas_id": cid, "resolution": "480p"}, "ce-1")])
    fake_llm.push_tools([("text", {"text": "协作者导出已提交。"})])
    em1 = await editor_client.post(f"{editor_conv_url}/messages", json={"content": "协作者导出成片"})
    et1 = em1.json()["task"]
    await wait_task(editor_client, et1, statuses=("paused",))
    e_detail = (await editor_client.get(editor_conv_url)).json()
    e_change = next(c for c in e_detail["changes"] if c["status"] == "proposed")
    e_confirm = await editor_client.post(
        f"{agent_base}/changes/{e_change['id']}/confirm", json=change_action(e_change)
    )
    assert e_confirm.status_code == 200, e_confirm.text
    e_task = e_confirm.json()["result"]["task"]
    async with app.state.sessionmaker() as db:
        trow = await db.get(Task, e_task["id"])
        assert trow is not None and trow.input.get("_collaboration_grant") is not None
    assert (await wait_task(editor_client, e_task, within=30))["status"] == "succeeded"
    await wait_task(editor_client, et1)

    # 撤权后尝试确认新提案被 409 拒绝
    fake_llm.push_tools([call("drama_canvas_export", {"canvas_id": cid, "resolution": "480p"}, "ce-2")])
    em2 = await editor_client.post(f"{editor_conv_url}/messages", json={"content": "再导出一次"})
    et2 = em2.json()["task"]
    await wait_task(editor_client, et2, statuses=("paused",))
    e_detail2 = (await editor_client.get(editor_conv_url)).json()
    e_change2 = next(c for c in e_detail2["changes"] if c["status"] == "proposed")
    revoke_res = await client.delete(
        f"/api/v1/projects/{pid}/collaborators/{editor_user['id']}",
        params={"expected_revision": member["revision"]},
    )
    assert revoke_res.status_code in (200, 204), revoke_res.text
    denied = await editor_client.post(
        f"{agent_base}/changes/{e_change2['id']}/confirm", json=change_action(e_change2)
    )
    assert denied.status_code in (404, 409)


# ---------------- 4. drama_canvas_sync_assets 入库、配额、replace 生命周期与暂存故障注入 ----------------


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_sync_assets_batch_quotas_replace_lifecycle_and_two_phase_faults(
    app, client, system_admin, fake_llm, monkeypatch, tmp_path
):
    await _enable_drama(system_admin)
    await register(client)
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="入库闭环剧")
    other_series = (
        await client.post(f"{DRAMA_BASE}/projects/{env['project']['id']}/series", json={"title": "他剧"})
    ).json()
    other_prop = (
        await client.post(f"{DRAMA_BASE}/series/{other_series['id']}/props", json={"name": "别剧道具"})
    ).json()

    cid = env["canvas"]["id"]
    pid = env["project"]["id"]
    mp4_bytes = _make_mp4_file(tmp_path / "sync.mp4", duration_sec=0.8, color="purple")
    nodes = await _add_ready_canvas_media(app, client, cid, video_bytes=mp4_bytes)

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "资产入库"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"
    assert (await client.patch(conv_url, json={"auto_execute": True})).status_code == 200

    # 统计提案预览前的 MediaObject 总数（验证预览零拷贝！）
    async with app.state.sessionmaker() as db:
        media_before_preview = int(await db.scalar(select(func.count()).select_from(MediaObject)) or 0)

    # 1. 混合批量入库：look（默认 select=True）+ scene + prop + shot（默认 select=False）+ episode_shots（append）
    # 同时验证跨剧/不存在目标与同批 replace+shot 冲突被拒绝
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [{"node_id": nodes["img1"], "dest_type": "prop", "dest_id": other_prop["id"]}],
                },
                "bad-cross",
            ),
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [
                        {
                            "node_id": nodes["scr1"],
                            "dest_type": "episode_shots",
                            "dest_id": env["episode"]["id"],
                            "episode_mode": "replace",
                        },
                        {"node_id": nodes["v1"], "dest_type": "shot", "dest_id": env["shot"]["id"]},
                    ],
                },
                "bad-conflict",
            ),
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [
                        {"node_id": nodes["img1"], "dest_type": "look", "dest_id": env["look"]["id"]},
                        {"node_id": nodes["img1"], "dest_type": "scene", "dest_id": env["scene"]["id"]},
                        {"node_id": nodes["img1"], "dest_type": "prop", "dest_id": env["prop"]["id"], "select": False},
                        {"node_id": nodes["v1"], "dest_type": "shot", "dest_id": env["shot"]["id"]},
                        {
                            "node_id": nodes["scr1"],
                            "dest_type": "episode_shots",
                            "dest_id": env["episode"]["id"],
                            "episode_mode": "append",
                        },
                    ],
                },
                "good-sync",
            ),
        ]
    )
    fake_llm.push_tools([("text", {"text": "资产入库完成。"})])
    m1 = await client.post(f"{conv_url}/messages", json={"content": "把资产、视频和分镜批量入库"})
    turn1 = m1.json()["task"]
    await wait_task(client, turn1, statuses=("paused",))

    # 预览必须零物理拷贝！
    async with app.state.sessionmaker() as db:
        media_after_preview = int(await db.scalar(select(func.count()).select_from(MediaObject)) or 0)
        assert media_after_preview == media_before_preview

    d1 = (await client.get(conv_url)).json()
    sync_changes = [c for c in d1["changes"] if c["tool_name"] == "drama_canvas_sync_assets"]
    assert len(sync_changes) == 1 and sync_changes[0]["status"] == "proposed"
    tool_errors = " ".join(m["content"] for m in d1["messages"] if m["role"] == "tool")
    # 在 AI 可见性 scoped 模式下，底层异常向模型统一脱敏回执，同时直调预览返回明确中文提示
    assert '"error": "不存在"' in tool_errors
    assert '"error": "操作未完成，请检查允许的对象与输入"' in tool_errors
    owner_user = (await client.get("/api/v1/auth/me")).json()
    async with app.state.sessionmaker() as db:
        from app.core.errors import BadRequestError

        with pytest.raises(BadRequestError, match="同批次不能同时覆盖整集分镜并向该集旧分镜存回视频"):
            await agent_tools._preview_sync_assets(
                SimpleNamespace(db=db, user_id=owner_user["id"], project_id=pid, grant=None),
                agent_tools.CanvasSyncAssetsArgs(
                    canvas_id=cid,
                    items=[
                        {
                            "node_id": nodes["scr1"],
                            "dest_type": "episode_shots",
                            "dest_id": env["episode"]["id"],
                            "episode_mode": "replace",
                        },
                        {"node_id": nodes["v1"], "dest_type": "shot", "dest_id": env["shot"]["id"]},
                    ],
                ),
            )

    # 2. 故障注入 A：第二项拷贝（或派生缩略图上传）中途失败 -> 第一项已暂存媒体立即翻为 deleting，零物理孤儿
    orig_copy_staged = media_service.copy_staged
    call_counter = {"n": 0}

    async def _fail_on_second(db, *args, **kwargs):
        call_counter["n"] += 1
        if call_counter["n"] == 2:
            raise RuntimeError("模拟存储后端中途写入失败")
        return await orig_copy_staged(db, *args, **kwargs)

    monkeypatch.setattr(media_service, "copy_staged", _fail_on_second)
    with pytest.raises(RuntimeError, match="模拟存储后端中途写入失败"):
        await client.post(f"{agent_base}/changes/{sync_changes[0]['id']}/confirm", json=change_action(sync_changes[0]))
    monkeypatch.setattr(media_service, "copy_staged", orig_copy_staged)

    async with app.state.sessionmaker() as db:
        pending_left = int(
            await db.scalar(select(func.count()).select_from(MediaObject).where(MediaObject.status == "pending")) or 0
        )
        assert pending_left == 0
        deleting_rows = list(await db.scalars(select(MediaObject).where(MediaObject.status == "deleting")))
        assert len(deleting_rows) >= 1
        # sweep 回收后物理文件全部清除
        await media_cleanup.sweep(app.state.sessionmaker)
        for row in deleting_rows:
            assert not (Path(app.state.settings.media_dir) / row.storage_key).exists()

    # 3. 故障注入 B：业务根提交前发生异常（模拟外层回滚 / 根提交失败）-> 全部暂存媒体自动翻为 deleting，零孤儿
    orig_commit = AgentAuditCoordinator.commit

    async def _fail_commit(self, db, sessionmaker):
        await db.rollback()
        raise RuntimeError("模拟根提交失败")

    monkeypatch.setattr(AgentAuditCoordinator, "commit", _fail_commit)
    with pytest.raises(RuntimeError, match="模拟根提交失败"):
        await client.post(f"{agent_base}/changes/{sync_changes[0]['id']}/confirm", json=change_action(sync_changes[0]))
    monkeypatch.setattr(AgentAuditCoordinator, "commit", orig_commit)

    async with app.state.sessionmaker() as db:
        pending_cnt = int(
            await db.scalar(select(func.count()).select_from(MediaObject).where(MediaObject.status == "pending")) or 0
        )
        assert pending_cnt == 0
        assert int(await db.scalar(select(func.count()).select_from(DramaAssetImage)) or 0) == 0

    # 4. 故障注入 C：提交结果未知（数据库端已提交为 ready 但响应抛错）-> finally discard_staged 绝不误删！
    async def _commit_then_raise(self, db, sessionmaker):
        await orig_commit(self, db, sessionmaker)
        raise ConnectionResetError("模拟提交回执丢失")

    monkeypatch.setattr(AgentAuditCoordinator, "commit", _commit_then_raise)
    with pytest.raises(ConnectionResetError, match="模拟提交回执丢失"):
        await client.post(f"{agent_base}/changes/{sync_changes[0]['id']}/confirm", json=change_action(sync_changes[0]))
    monkeypatch.setattr(AgentAuditCoordinator, "commit", orig_commit)

    # 核对已提交的 3 张资产图、1 个分镜视频（含独立 media_object）及追加的 2 条分镜均完好无损且全为 ready！
    async with app.state.sessionmaker() as db:
        imgs = list(await db.scalars(select(DramaAssetImage).order_by(DramaAssetImage.id)))
        assert len(imgs) == 3
        by_owner = {(r.owner_type, r.owner_id): r for r in imgs}
        assert by_owner[("look", env["look"]["id"])].is_selected is True
        assert by_owner[("scene", env["scene"]["id"])].is_selected is True
        assert by_owner[("prop", env["prop"]["id"])].is_selected is False
        for r in imgs:
            m = await db.get(MediaObject, r.media_object_id)
            assert m is not None and m.status == "ready" and m.deleted_at is None

        shot_vids = list(await db.scalars(select(DramaShotVideo).where(DramaShotVideo.shot_id == env["shot"]["id"])))
        assert len(shot_vids) == 1 and shot_vids[0].is_selected is False
        vm = await db.get(MediaObject, shot_vids[0].media_object_id)
        assert vm is not None and vm.status == "ready" and vm.deleted_at is None
        old_shot_video_oid = shot_vids[0].media_object_id

        ep_shots = list(await db.scalars(select(DramaShot).where(DramaShot.episode_id == env["episode"]["id"])))
        assert len(ep_shots) == 3  # 原 1 条 + 追加 2 条

    # 手动继续该轮（因为提交回执异常跳过了 maybe_resume）
    await client.post(
        f"/api/v1/tasks/{turn1['id']}/resume", params={"task_key": turn1["task_key"]}
    )
    await wait_task(client, turn1)

    # 5. 整集 replace 生命周期校验：
    # 5a) 活跃 drama.merge 任务存在时，replace 预览被 409 拦截
    async with app.state.sessionmaker() as db:
        blocking_task = Task(
            user_id=owner_user["id"],
            project_id=pid,
            kind="drama.merge",
            title="占用合成",
            resource_key=f"drama.episode:{env['episode']['id']}:merge",
            status="running",
            input={
                "request": {
                    "project_id": pid,
                    "series_id": env["series"]["id"],
                    "episode_id": env["episode"]["id"],
                }
            },
        )
        db.add(blocking_task)
        await db.commit()
        blocking_id = blocking_task.id

    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [
                        {
                            "node_id": nodes["scr1"],
                            "dest_type": "episode_shots",
                            "dest_id": env["episode"]["id"],
                            "episode_mode": "replace",
                        }
                    ],
                },
                "rep-blocked",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "剧集正忙，稍后再替换。"})])
    mb = await client.post(f"{conv_url}/messages", json={"content": "覆盖替换第 1 集分镜"})
    await wait_task(client, mb.json()["task"])
    db_msgs = (await client.get(conv_url)).json()["messages"]
    assert any(
        "正在" in m["content"] or "活动" in m["content"] or "error" in m["content"]
        for m in db_msgs
        if m["role"] == "tool"
    )

    # 释放 drama.merge 后再次发起 replace 并确认 -> 旧分镜视频被标记 deleting！
    async with app.state.sessionmaker() as db:
        await db.execute(update(Task).where(Task.id == blocking_id).values(status="succeeded"))
        await db.commit()

    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [
                        {
                            "node_id": nodes["scr1"],
                            "dest_type": "episode_shots",
                            "dest_id": env["episode"]["id"],
                            "episode_mode": "replace",
                        }
                    ],
                },
                "rep-ok",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "已覆盖替换第 1 集分镜。"})])
    mr = await client.post(f"{conv_url}/messages", json={"content": "现在覆盖替换第 1 集分镜"})
    tr = mr.json()["task"]
    await wait_task(client, tr, statuses=("paused",))
    rep_exec = (await _confirm_all_in_turn(client, agent_base, conv_url, tr))[0]
    assert rep_exec["status"] == "executed"
    assert rep_exec["result"]["items"][0]["total_shots"] == 2
    await wait_task(client, tr)

    async with app.state.sessionmaker() as db:
        old_vm = await db.get(MediaObject, old_shot_video_oid)
        assert old_vm is not None and old_vm.status == "deleting" and old_vm.deleted_at is not None

    # 6. 累计配额拦截：把 max_images_per_asset 调成 2，同批往已有 1 张图的 look 再塞 2 张 -> 直接 409 拒绝
    cfg_resp = await system_admin.get("/api/v1/admin/plugins/drama/settings")
    assert cfg_resp.status_code == 200
    rev = cfg_resp.json()["revision"]
    upd_cfg = await system_admin.patch(
        "/api/v1/admin/plugins/drama/settings",
        json={"revision": rev, "changes": {"max_images_per_asset": 2}},
    )
    assert upd_cfg.status_code == 200, upd_cfg.text

    changes_before_quota = len((await client.get(conv_url)).json()["changes"])
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [
                        {"node_id": nodes["img1"], "dest_type": "look", "dest_id": env["look"]["id"]},
                        {"node_id": nodes["img1"], "dest_type": "look", "dest_id": env["look"]["id"]},
                    ],
                },
                "over-quota",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "超过配额上限。"})])
    mq = await client.post(f"{conv_url}/messages", json={"content": "往同一造型连续入库两张"})
    await wait_task(client, mq.json()["task"])
    dq = (await client.get(conv_url)).json()
    assert len(dq["changes"]) == changes_before_quota
    async with app.state.sessionmaker() as db:
        from app.core.errors import ConflictError

        with pytest.raises(ConflictError, match="最多保留 2 张图片"):
            await agent_tools._preview_sync_assets(
                SimpleNamespace(db=db, user_id=owner_user["id"], project_id=pid, grant=None),
                agent_tools.CanvasSyncAssetsArgs(
                    canvas_id=cid,
                    items=[
                        {"node_id": nodes["img1"], "dest_type": "look", "dest_id": env["look"]["id"]},
                        {"node_id": nodes["img1"], "dest_type": "look", "dest_id": env["look"]["id"]},
                    ],
                ),
            )


# ---------------- 5. 两阶段暂存慢存储不阻塞跨项目写操作 ----------------


async def test_sync_assets_slow_media_copy_does_not_block_other_project_writes(
    app, client, make_client, system_admin, fake_llm, monkeypatch
):
    await _enable_drama(system_admin)
    await register(client, "user-slow-a")
    await create_ai_config(client, model_type="text", model="director-llm")
    env_a = await _setup_series_and_canvas(client, title="慢存储作品A")
    cid_a = env_a["canvas"]["id"]
    pid_a = env_a["project"]["id"]
    nodes_a = await _add_ready_canvas_media(app, client, cid_a, video_bytes=None)

    # 另一个独立用户/作品 B
    client_b = make_client()
    await register(client_b, "user-fast-b")
    proj_b = await create_project(client_b, title="并发作品B")

    agent_base = f"/api/v1/projects/{pid_a}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "慢拷贝"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"

    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid_a,
                    "items": [{"node_id": nodes_a["img1"], "dest_type": "look", "dest_id": env_a["look"]["id"]}],
                },
                "slow-sync",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "同步完成。"})])
    m = await client.post(f"{conv_url}/messages", json={"content": "同步图片"})
    turn = m.json()["task"]
    await wait_task(client, turn, statuses=("paused",))
    ch = next(c for c in (await client.get(conv_url)).json()["changes"] if c["status"] == "proposed")

    # 在物理存储 backend.put 阶段人为卡住等待信号，验证作品 B 的写请求不被全局锁阻塞！
    entered_put = asyncio.Event()
    release_put = asyncio.Event()
    orig_backend_for = media_locations.backend_for

    def _wrapped_backend_for(db, location):
        backend = orig_backend_for(db, location)
        orig_put = backend.put

        async def _slow_put(*args, **kwargs):
            entered_put.set()
            await asyncio.wait_for(release_put.wait(), timeout=10)
            return await orig_put(*args, **kwargs)

        backend.put = _slow_put
        return backend

    monkeypatch.setattr(media_locations, "backend_for", _wrapped_backend_for)
    confirm_task = asyncio.create_task(
        client.post(f"{agent_base}/changes/{ch['id']}/confirm", json=change_action(ch))
    )
    await asyncio.wait_for(entered_put.wait(), timeout=5)

    # 此时 A 正在执行物理媒体拷贝，B 立即修改自己作品应毫秒级完成、绝不被 A 的全局门禁阻塞
    patch_b = await asyncio.wait_for(
        client_b.patch(f"/api/v1/projects/{proj_b['id']}", json={"title": "并发作品B-已更新"}),
        timeout=3,
    )
    assert patch_b.status_code == 200, patch_b.text
    assert patch_b.json()["title"] == "并发作品B-已更新"

    release_put.set()
    confirm_res = await confirm_task
    assert confirm_res.status_code == 200, confirm_res.text
    assert confirm_res.json()["status"] == "executed"
    await wait_task(client, turn)


# ---------------- 6. 混合轮次撤销一致性（2 核心 + 1 画布）与禁止直接撤销画布提案 ----------------


async def test_mixed_turn_undo_and_direct_canvas_undo_rejected(app, client, system_admin, fake_llm):
    await _enable_drama(system_admin)
    await register(client)
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="混合撤销测试")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "混合轮次"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"

    fake_llm.push_tools(
        [
            call("create_character", {"name": "临时角色甲", "profile": "测试"}, "ch-1"),
            call("create_character", {"name": "临时角色乙", "profile": "测试"}, "ch-2"),
            call(
                "drama_canvas_build_graph",
                {
                    "canvas_id": cid,
                    "nodes": [{"key": "n1", "type": "text", "text": "画布节点"}],
                    "edges": [],
                },
                "cv-1",
            ),
        ]
    )
    fake_llm.push_tools([("text", {"text": "已创建 2 个角色并编排 1 个画布节点。"})])

    m = await client.post(f"{conv_url}/messages", json={"content": "建两个角色并在画布加一个节点"})
    turn = m.json()["task"]
    await wait_task(client, turn, statuses=("paused",))
    executed = await _confirm_all_in_turn(client, agent_base, conv_url, turn)
    assert len(executed) == 3
    await wait_task(client, turn)

    canvas_change = next(c for c in executed if c["tool_name"] == "drama_canvas_build_graph")
    core_changes = [c for c in executed if not c["tool_name"].startswith("drama_canvas_")]
    assert len(core_changes) == 2

    # 1. 直接撤销画布提案必须被 400 拒绝
    direct_undo = await client.post(
        f"{agent_base}/changes/{canvas_change['id']}/undo", json=change_action(canvas_change)
    )
    assert direct_undo.status_code == 400
    assert "画布" in direct_undo.json()["detail"]

    # 2. 整轮撤销仅携带 2 项核心提案（对齐 snapshotAgentTurn）-> 撤销 2 角色、保留画布并提示跳过 1 项
    turn_undo = await client.post(
        f"{agent_base}/turns/{turn['id']}/undo",
        json={
            "task_key": turn["task_key"],
            "changes": [{"id": c["id"], **change_action(c)} for c in core_changes],
        },
    )
    assert turn_undo.status_code == 200, turn_undo.text
    undo_body = turn_undo.json()
    assert len(undo_body["changes"]) == 2
    assert all(c["status"] == "undone" for c in undo_body["changes"])
    assert undo_body["notice"] == "已跳过 1 项短剧画布操作（无法撤销）"

    # 验证角色已撤销而画布节点仍保留
    chars = (await client.get(f"/api/v1/projects/{pid}/characters")).json()
    assert not any(c["name"] in ("临时角色甲", "临时角色乙") for c in chars)
    board = (await client.get(f"{DRAMA_BASE}/canvases/{cid}")).json()
    assert len(board["nodes"]) == 1


# ---------------- 7. 四阶段 AI 导演端到端闭环（建图 → 产媒体 → 排时间线 → 导出 MP4 → 资产入库） ----------------


@pytest.mark.skipif(not HAS_FFMPEG, reason="需要本机安装 ffmpeg / ffprobe")
async def test_four_stage_ai_director_closed_loop_e2e(app, client, system_admin, fake_llm, tmp_path):
    await _enable_drama(system_admin)
    await register(client)
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="四阶段短剧闭环")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "全链路导演"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"

    # 阶段 1：建图（分组 + 图片 + 视频 + 音频 + 连线）
    fake_llm.push_tools(
        [
            call("drama_canvas_get", {"canvas_id": cid}, "s1-get"),
            call(
                "drama_canvas_build_graph",
                {
                    "canvas_id": cid,
                    "groups": [{"key": "act1", "title": "第一幕", "color": "blue"}],
                    "nodes": [
                        {"key": "img", "type": "image", "text": "雨夜主角造型图", "group_key": "act1"},
                        {"key": "vid", "type": "video", "text": "缓推开场镜头", "group_key": "act1"},
                        {"key": "aud", "type": "audio", "text": "林雾：出发吧。", "group_key": "act1"},
                    ],
                    "edges": [
                        {"from_key": "img", "to_key": "vid", "role": "first_frame"},
                        {"from_key": "aud", "to_key": "vid", "role": "audio"},
                    ],
                },
                "s1-build",
            ),
        ]
    )
    fake_llm.push_tools([("text", {"text": "阶段 1 完成，已建好第一幕工作流。"})])
    r1 = await client.post(
        f"{conv_url}/messages",
        json={
            "content": "按导演四阶段模式搭建第一幕画布",
            "page_context": {
                "route": f"/projects/{pid}/drama/{env['series']['id']}/canvas/{cid}",
                "drama_series_id": env["series"]["id"],
                "drama_canvas_id": cid,
            },
        },
    )
    t1 = r1.json()["task"]
    await wait_task(client, t1, statuses=("paused",))
    exec1 = (await _confirm_all_in_turn(client, agent_base, conv_url, t1))[0]
    created = exec1["result"]["created_nodes"]
    await wait_task(client, t1)

    # 阶段 2：为生成的节点填充已完成媒体（模拟节点生成完成后状态）
    mp4_bytes = _make_mp4_file(tmp_path / "e2e.mp4", duration_sec=0.9, color="teal")
    wav_bytes = _make_wav_bytes(0.7, freq=380.0)
    assert (
        await client.post(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{created['img']}/upload",
            files={"file": ("hero.png", _png_bytes((20, 80, 140)), "image/png")},
        )
    ).status_code == 201
    assert (
        await client.post(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{created['vid']}/upload",
            files={"file": ("shot.mp4", mp4_bytes, "video/mp4")},
        )
    ).status_code == 201
    assert (
        await client.post(
            f"{DRAMA_BASE}/canvases/{cid}/nodes/{created['aud']}/upload",
            files={"file": ("vo.wav", wav_bytes, "audio/wav")},
        )
    ).status_code == 201

    # 阶段 3 + 阶段 4：自动编排时间线 -> 确认 -> 自动续跑导出 MP4 -> 确认 -> 自动续跑资产入库 -> 确认
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_set_timeline",
                {
                    "canvas_id": cid,
                    "auto_collect_videos": True,
                    "auto_collect_audios": True,
                    "auto_collect_subtitles": True,
                },
                "s3-tl",
            )
        ]
    )
    fake_llm.push_tools([call("drama_canvas_export", {"canvas_id": cid, "resolution": "480p"}, "s3-exp")])
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_sync_assets",
                {
                    "canvas_id": cid,
                    "items": [
                        {"node_id": created["img"], "dest_type": "look", "dest_id": env["look"]["id"]},
                        {"node_id": created["vid"], "dest_type": "shot", "dest_id": env["shot"]["id"], "select": True},
                    ],
                },
                "s4-sync",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "全链路闭环完成：时间线已保存、成片已导出、造型图与分镜视频已入库！"})])

    r2 = await client.post(
        f"{conv_url}/messages",
        json={"content": "继续阶段 3 与阶段 4：排时间线、导出成片并把素材入库"},
    )
    t2 = r2.json()["task"]
    await wait_task(client, t2, statuses=("paused",))
    tl_res = (await _confirm_all_in_turn(client, agent_base, conv_url, t2))[0]
    assert tl_res["result"]["clip_count"] == 1

    await wait_task(client, t2, statuses=("paused",))
    exp_res = (await _confirm_all_in_turn(client, agent_base, conv_url, t2))[0]
    export_done = await wait_task(client, exp_res["result"]["task"], within=30)
    assert export_done["status"] == "succeeded", export_done

    await wait_task(client, t2, statuses=("paused",))
    sync_res = (await _confirm_all_in_turn(client, agent_base, conv_url, t2))[0]
    assert sync_res["result"]["synced_count"] == 2
    await wait_task(client, t2)

    # 终态校验：成片 MP4 就绪 + 造型主图已选定 + 分镜视频已选定
    exports_list = (await client.get(f"{DRAMA_BASE}/canvases/{cid}/exports")).json()
    assert len(exports_list) == 1 and exports_list[0]["status"] == "ready"
    async with app.state.sessionmaker() as db:
        look_img = await db.scalar(
            select(DramaAssetImage).where(
                DramaAssetImage.owner_type == "look",
                DramaAssetImage.owner_id == env["look"]["id"],
                DramaAssetImage.is_selected,
            )
        )
        shot_vid = await db.scalar(
            select(DramaShotVideo).where(
                DramaShotVideo.shot_id == env["shot"]["id"],
                DramaShotVideo.is_selected,
            )
        )
        assert look_img is not None
        assert shot_vid is not None
    # 确认系统提示词确实注入了四阶段导演指引
    sys_prompt = json.dumps(fake_llm.tool_calls[0]["messages"], ensure_ascii=False)
    assert "四阶段分步导演模式" in sys_prompt
    assert "drama_canvas_set_timeline" in sys_prompt
    assert "drama_canvas_export" in sys_prompt
    assert "drama_canvas_sync_assets" in sys_prompt


async def test_build_graph_edge_role_feedback_and_plugin_tool_rr_snapshot_closed(
    app, client, system_admin, fake_llm, monkeypatch
):
    """回归验证：
    1. script -> image 误用 role='reference' 时在 scoped 模式下返回明确中文参数校验错误，提示改用 role='default'；
    2. runner 在 get_tool_for_db 查询插件启用态后、yield _stage 写 tasks 前必须关闭只读事务快照，
       防止 PostgreSQL REPEATABLE READ 在 _lock_execution 时触发 40001（数据同时被其他操作修改）。
    """
    from app.services.agent import runner as agent_runner

    await _enable_drama(system_admin)
    await register(client)
    await create_ai_config(client, model_type="text", model="director-llm")
    env = await _setup_series_and_canvas(client, title="RR与连线角色回归剧")
    cid = env["canvas"]["id"]
    pid = env["project"]["id"]

    observed_dbs: list = []
    stage_in_tx: list[tuple[str, bool]] = []
    orig_get_tool = agent_runner.get_tool_for_db
    orig_stage = agent_runner._stage

    async def _wrapped_get_tool(db, name):
        observed_dbs.append(db)
        return await orig_get_tool(db, name)

    def _wrapped_stage(job, text):
        if observed_dbs and "drama_canvas_build_graph" in text:
            stage_in_tx.append((text, bool(observed_dbs[-1].in_transaction())))
        return orig_stage(job, text)

    monkeypatch.setattr(agent_runner, "get_tool_for_db", _wrapped_get_tool)
    monkeypatch.setattr(agent_runner, "_stage", _wrapped_stage)

    agent_base = f"/api/v1/projects/{pid}/agent"
    conv = (await client.post(f"{agent_base}/conversations", json={"title": "连线与RR回归"})).json()
    conv_url = f"{agent_base}/conversations/{conv['id']}"

    # 第一次误传 script -> image (role='reference')，第二次根据参数校验提示修正为 role='default'
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_build_graph",
                {
                    "canvas_id": cid,
                    "nodes": [
                        {"key": "scr", "type": "script", "text": "第一集分镜脚本"},
                        {"key": "img", "type": "image", "text": "首帧提示词"},
                    ],
                    "edges": [{"from_key": "scr", "to_key": "img", "role": "reference"}],
                },
                "bad-edge-role",
            )
        ]
    )
    fake_llm.push_tools(
        [
            call(
                "drama_canvas_build_graph",
                {
                    "canvas_id": cid,
                    "nodes": [
                        {"key": "scr", "type": "script", "text": "第一集分镜脚本"},
                        {"key": "img", "type": "image", "text": "首帧提示词"},
                    ],
                    "edges": [{"from_key": "scr", "to_key": "img", "role": "default"}],
                },
                "good-edge-role",
            )
        ]
    )
    fake_llm.push_tools([("text", {"text": "已按 default 连线角色完成建图。"})])

    r = await client.post(f"{conv_url}/messages", json={"content": "按分镜搭建画布"})
    turn = r.json()["task"]
    await wait_task(client, turn, statuses=("paused",))

    detail = (await client.get(conv_url)).json()
    tool_msgs = [m["content"] for m in detail["messages"] if m["role"] == "tool"]
    assert any("工具参数校验失败" in c and "role='default'" in c for c in tool_msgs), tool_msgs

    # 关键断言：每次进入插件工具 yield _stage 前，只读事务快照均已结束，避免 PG 40001
    assert stage_in_tx, "应捕获到 drama_canvas_build_graph 的 stage 事件"
    assert all(in_tx is False for _, in_tx in stage_in_tx), stage_in_tx

    executed = await _confirm_all_in_turn(client, agent_base, conv_url, turn)
    assert len(executed) == 1 and executed[0]["status"] == "executed"
    assert (await wait_task(client, turn))["status"] == "succeeded"

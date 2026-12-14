"""画布图像工坊 SAM 智能选区（点击 / 框选）：能力探测、零迁移优先级、脱敏作者回退、受控同步分割与羽化闭环。"""

import asyncio
import base64
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import func, select

from app.ai.providers.base import AIProviderError, GeneratedImage, ProcessedImage, SegmentBoxPrompt, SegmentPointPrompt
from app.ai.providers.image_tool import ImageToolHttp
from app.models import AIConfig
from app.models.ai_usage import NANOS_PER_UNIT, AiUsageCall
from app.plugins.drama.canvas_models import DramaCanvasResult
from app.plugins.drama.canvas_schemas import CanvasImageSegmentRequest
from app.services import ai_usage_storage
from tests.helpers import Gate, create_ai_config, create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama
from tests.test_drama_episode_models import share

BASE = "/api/v1/plugins/drama"
_GENERIC_TOOL = {
    "provider": "self_hosted_image",
    "model_type": "image_tool",
    "api_key": "",
    "base_url": "https://sam.example.test",
    "model": "sam2",
}


def _png(width: int, height: int, color=(40, 100, 160), mode: str = "RGB") -> bytes:
    buf = BytesIO()
    Image.new(mode, (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def _mask_processed(
    width: int,
    height: int,
    box: tuple[int, int, int, int] = (30, 15, 110, 75),
    *,
    downscaled: bool = False,
) -> ProcessedImage:
    mask = Image.new("L", (width, height), 0)
    mask.paste(255, box)
    buf = BytesIO()
    mask.save(buf, format="PNG")
    return ProcessedImage(
        data=buf.getvalue(),
        mime_type="image/png",
        width=width,
        height=height,
        native_width=width,
        native_height=height,
        input_downscaled=downscaled,
    )


def _decode_data_url(data_url: str) -> Image.Image:
    assert data_url.startswith("data:image/png;base64,")
    raw = base64.b64decode(data_url.split(",", 1)[1])
    img = Image.open(BytesIO(raw))
    img.load()
    return img


async def _canvas(client, system_admin, username: str):
    await _enable_drama(system_admin)
    user = await register(client, username)
    project = await create_project(client)
    series = (await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "选区剧"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "选区画布"})).json()
    return SimpleNamespace(user=user, pid=project["id"], sid=series["id"], cid=canvas["id"])


async def _add_image_node(
    client, env, width: int = 160, height: int = 90, color=(40, 100, 160)
) -> tuple[str, int, bytes]:
    node_id = str(uuid4())
    revision = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    added = await client.post(
        f"{BASE}/canvases/{env.cid}/ops",
        json={"revision": revision, "ops": [{"op": "add_node", "id": node_id, "type": "image", "x": 0, "y": 0}]},
    )
    assert added.status_code == 200, added.text
    source = _png(width, height, color)
    uploaded = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/upload",
        files={"file": ("src.png", source, "image/png")},
    )
    assert uploaded.status_code == 201, uploaded.text
    return node_id, uploaded.json()["id"], source


# ---------------- 请求 Schema 矩阵 ----------------


@pytest.mark.parametrize("payload", [
    {"prompts": []},
    {"prompts": [{"type": "point", "x": 0.5, "y": 0.5, "label": 1}] * 33},
    {"prompts": [{"type": "point", "x": -0.1, "y": 0.5, "label": 1}]},
    {"prompts": [{"type": "point", "x": 1.1, "y": 0.5, "label": 1}]},
    {"prompts": [{"type": "point", "x": True, "y": 0.5, "label": 1}]},
    {"prompts": [{"type": "point", "x": float("nan"), "y": 0.5, "label": 1}]},
    {"prompts": [{"type": "point", "x": 0.5, "y": 0.5, "label": 2}]},
    {"prompts": [{"type": "box", "x": 0.6, "y": 0.2, "w": 0.5, "h": 0.4}]},
    {"prompts": [{"type": "box", "x": 0.2, "y": 0.2, "w": 0.0, "h": 0.4}]},
])
def test_segment_request_schema_rejections(payload):
    with pytest.raises(ValidationError):
        CanvasImageSegmentRequest.model_validate(payload)


def test_segment_request_schema_accepts_mixed_prompts():
    parsed = CanvasImageSegmentRequest.model_validate({
        "prompts": [
            {"type": "point", "x": 0.5, "y": 0.4, "label": 1},
            {"type": "point", "x": 0.1, "y": 0.9, "label": 0},
            {"type": "box", "x": 0.2, "y": 0.1, "w": 0.6, "h": 0.8},
        ]
    })
    assert len(parsed.prompts) == 3


# ---------------- 零迁移能力探测、优先级、权限与作者回退脱敏 ----------------


async def test_segment_capabilities_priority_skips_stability_and_zero_usage(
    app, client, make_client, system_admin, monkeypatch
):
    env = await _canvas(client, system_admin, "seg-cap-owner")
    cap_path = f"{BASE}/canvases/{env.cid}/image-segment/capabilities"
    probes: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        probes.append(str(request.url))
        host = request.url.host
        if host == "sam-rmbg.example.test":
            return httpx.Response(200, json={"remove_background": {}, "segment": {"prompts": ["point", "box"]}})
        if host == "sam-default.example.test":
            return httpx.Response(200, json={"segment": {"prompts": ["point"]}})
        if host == "sam-legacy.example.test":
            return httpx.Response(404)
        if host == "sam-timeout.example.test":
            raise httpx.ReadTimeout("timeout", request=request)
        return httpx.Response(200, json={"remove_background": {}})

    monkeypatch.setattr(ImageToolHttp, "_transport", httpx.MockTransport(respond))

    # 无配置 → available=False，0 次探测
    empty = await client.get(cap_path)
    assert empty.status_code == 200 and empty.json()["available"] is False
    assert "no-store" in empty.headers["cache-control"]
    assert probes == []

    # 仅 Stability → 跳过出站探测
    await create_ai_config(
        client, name="stab-fast", provider="stability", model_type="image_tool",
        api_key="sk-stab-1234", base_url=None, model="fast", is_default=True,
    )
    only_stab = (await client.get(cap_path)).json()
    assert only_stab["available"] is False and probes == []

    # 多通用协议配置：未声明 / 404 / 超时被过滤，其余按「画布抠图子槽位 > 本人默认 > 其余」排序
    default_cfg = await create_ai_config(
        client, name="默认SAM", provider="openai_compat", model_type="image_tool",
        api_key="sk-def", base_url="https://sam-default.example.test", model="sam-point", is_default=True,
    )
    rmbg_cfg = await create_ai_config(
        client, name="抠图槽SAM", provider="self_hosted_image", model_type="image_tool",
        api_key="", base_url="https://sam-rmbg.example.test", model="sam2", is_default=False,
    )
    await create_ai_config(
        client, name="旧服务404", provider="self_hosted_image", model_type="image_tool",
        api_key="", base_url="https://sam-legacy.example.test", model="rmbg", is_default=False,
    )
    await create_ai_config(
        client, name="超时服务", provider="self_hosted_image", model_type="image_tool",
        api_key="", base_url="https://sam-timeout.example.test", model="rmbg", is_default=False,
    )

    # 未设画布子槽位时：is_default 排第一
    caps1 = (await client.get(cap_path)).json()
    assert caps1["available"] is True and caps1["using_owner_default"] is False
    assert caps1["default_config_id"] == default_cfg["id"]
    assert [m["id"] for m in caps1["models"]] == [default_cfg["id"], rmbg_cfg["id"]]
    assert caps1["prompts"] == ["point"]

    # 将 rmbg_cfg 选入画布 image_remove_bg 子槽位后：它自动升为默认最高优先级
    patched = await client.patch(f"{BASE}/canvases/{env.cid}/models", json={"image_remove_bg": rmbg_cfg["id"]})
    assert patched.status_code == 200, patched.text
    caps2 = (await client.get(cap_path)).json()
    assert caps2["default_config_id"] == rmbg_cfg["id"]
    assert [m["id"] for m in caps2["models"]] == [rmbg_cfg["id"], default_cfg["id"]]
    assert caps2["prompts"] == ["point", "box"]

    # 查看者返回 available=False（不探测），陌生人返回 404
    viewer, stranger = make_client(), make_client()
    await share(client, viewer, env.pid, "seg-cap-viewer", "viewer")
    await register(stranger, "seg-cap-stranger")
    probes.clear()
    viewer_resp = await viewer.get(cap_path)
    assert viewer_resp.status_code == 200 and viewer_resp.json()["available"] is False
    assert probes == []
    assert (await stranger.get(cap_path)).status_code == 404

    # 能力探测零用量记账
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(AiUsageCall)) == 0


async def test_segment_capabilities_collaborator_owner_fallback_sanitized(
    client, make_client, system_admin, monkeypatch
):
    env = await _canvas(client, system_admin, "seg-fb-owner")
    secret_name = "作者私有SAM配置名称SECRET"
    secret_model = "private-sam2-secret-model"
    secret_url = "https://owner-secret-sam.example.test"
    owner_cfg = await create_ai_config(
        client, name=secret_name, provider="self_hosted_image", model_type="image_tool",
        api_key="", base_url=secret_url, model=secret_model, is_default=True,
    )
    probes: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        probes.append(str(request.url))
        return httpx.Response(200, json={"segment": {"prompts": ["point", "box"]}})

    monkeypatch.setattr(ImageToolHttp, "_transport", httpx.MockTransport(respond))
    cap_path = f"{BASE}/canvases/{env.cid}/image-segment/capabilities"

    # 未开启 allow_owner_ai 的协作者（本人无 image_tool 配置）→ available=False 且零探测
    no_ai_editor = make_client()
    await share(client, no_ai_editor, env.pid, "seg-fb-noai", "editor")
    resp_denied = await no_ai_editor.get(cap_path)
    assert resp_denied.status_code == 200 and resp_denied.json()["available"] is False
    assert probes == []

    # 开启 allow_owner_ai 的协作者（本人无 image_tool 配置）→ 脱敏返回作者默认能力，零泄露作者配置细节
    allowed_editor = make_client()
    await register(allowed_editor, "seg-fb-ok")
    invite = (await client.post(
        f"/api/v1/projects/{env.pid}/collaborators",
        json={"username": "seg-fb-ok", "role": "editor", "allow_owner_ai": True},
    )).json()
    acc = await allowed_editor.post(
        f"/api/v1/collaboration/invitations/project/{invite['invitation_id']}/accept",
        json={"expected_revision": invite["revision"]},
    )
    assert acc.is_success, acc.text

    resp_ok = await allowed_editor.get(cap_path)
    assert resp_ok.status_code == 200, resp_ok.text
    body = resp_ok.json()
    assert body == {
        "available": True,
        "default_config_id": None,
        "using_owner_default": True,
        "prompts": ["point", "box"],
        "models": [],
    }
    raw_text = resp_ok.text
    for forbidden in (secret_name, secret_model, secret_url, str(owner_cfg["id"]), owner_cfg["instance_key"]):
        assert forbidden not in raw_text


# ---------------- 同步分割：普通节点 / 指定历史版本 / 引用节点 / 账本区分 ----------------


async def test_segment_node_pinned_ref_and_ledger_distinction(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "seg-e2e")
    tool_cfg = await create_ai_config(client, name="sam-tool", **_GENERIC_TOOL, is_default=True)
    async with app.state.sessionmaker() as db:
        cfg_row = await db.get(AIConfig, tool_cfg["id"])
        await ai_usage_storage.set_price(db, cfg_row, currency="CNY", image_price_nano=NANOS_PER_UNIT // 10)
        await db.commit()

    node_id, first_result_id, src1 = await _add_image_node(client, env, 160, 90, color=(40, 100, 160))
    # 上传第二个版本，使 current_result 与 first_result_id 不同
    src2 = _png(120, 80, color=(80, 40, 160))
    up2 = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/upload",
        files={"file": ("v2.png", src2, "image/png")},
    )
    assert up2.status_code == 201, up2.text
    second_result_id = up2.json()["id"]
    assert second_result_id != first_result_id

    rev_before = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    async with app.state.sessionmaker() as db:
        results_before = await db.scalar(select(func.count()).select_from(DramaCanvasResult))

    # 1) 对当前版本（120×80）执行同步智能选区
    fake_llm.image_tool_results.append(_mask_processed(120, 80, box=(20, 10, 90, 60), downscaled=True))
    seg_resp = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/segment-image",
        json={
            "prompts": [
                {"type": "point", "x": 0.5, "y": 0.5, "label": 1},
                {"type": "point", "x": 0.05, "y": 0.05, "label": 0},
                {"type": "box", "x": 0.15, "y": 0.1, "w": 0.65, "h": 0.7},
            ],
            "ai_config_id": tool_cfg["id"],
            "expected_config_instance_key": tool_cfg["instance_key"],
        },
    )
    assert seg_resp.status_code == 200, seg_resp.text
    seg_out = seg_resp.json()
    assert (seg_out["width"], seg_out["height"]) == (120, 80)
    assert seg_out["input_downscaled"] is True and seg_out["model_source"] == "actor"
    mask_im = _decode_data_url(seg_out["mask_data_url"])
    assert mask_im.mode == "L" and mask_im.size == (120, 80) and set(mask_im.tobytes()) == {0, 255}
    assert mask_im.getpixel((50, 35)) == 255 and mask_im.getpixel((5, 5)) == 0

    call = fake_llm.image_tool_calls[-1]
    assert call["operation"] == "segment" and call["image"].data == src2
    assert call["options"].prompts == (
        SegmentPointPrompt(x=0.5, y=0.5, label=1),
        SegmentPointPrompt(x=0.05, y=0.05, label=0),
        SegmentBoxPrompt(x=0.15, y=0.1, w=0.65, h=0.7),
    )

    # 节点 settings、current_result、结果表数量与画布 revision 均不被修改
    detail_after = (await client.get(f"{BASE}/canvases/{env.cid}")).json()
    assert detail_after["revision"] == rev_before
    node_after = next(n for n in detail_after["nodes"] if n["id"] == node_id)
    assert node_after["settings"] == {} and node_after["current_result"]["id"] == second_result_id
    async with app.state.sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(DramaCanvasResult)) == results_before

    # 2) 指定历史 result_id（160×90）
    fake_llm.image_tool_results.append(_mask_processed(160, 90, box=(40, 20, 120, 70)))
    pinned = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/segment-image",
        json={"result_id": first_result_id, "prompts": [{"type": "point", "x": 0.5, "y": 0.5, "label": 1}]},
    )
    assert pinned.status_code == 200, pinned.text
    assert (pinned.json()["width"], pinned.json()["height"]) == (160, 90)
    assert fake_llm.image_tool_calls[-1]["image"].data == src1

    # 3) 引用图片节点（角色定妆照）
    char = (await client.post(f"{BASE}/series/{env.sid}/characters", json={"name": "剑客"})).json()
    look_id = char["looks"][0]["id"]
    ref_png = _png(140, 100, color=(90, 90, 180))
    up_ref = await client.post(
        f"{BASE}/assets/look/{look_id}/images/upload",
        files={"file": ("look.png", ref_png, "image/png")},
    )
    assert up_ref.status_code == 201, up_ref.text
    ref_node_id = str(uuid4())
    cur_rev = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    add_ref = await client.post(
        f"{BASE}/canvases/{env.cid}/ops",
        json={
            "revision": cur_rev,
            "ops": [
                {
                    "op": "add_node", "id": ref_node_id, "type": "image",
                    "x": 300, "y": 0, "ref_type": "look", "ref_id": look_id,
                }
            ],
        },
    )
    assert add_ref.status_code == 200, add_ref.text
    fake_llm.image_tool_results.append(_mask_processed(140, 100, box=(30, 20, 110, 80)))
    ref_seg = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{ref_node_id}/segment-image",
        json={"prompts": [{"type": "box", "x": 0.2, "y": 0.2, "w": 0.6, "h": 0.6}]},
    )
    assert ref_seg.status_code == 200, ref_seg.text
    assert (ref_seg.json()["width"], ref_seg.json()["height"]) == (140, 100)
    assert fake_llm.image_tool_calls[-1]["image"].data == ref_png

    # 4) 账本区分：再跑一次专有抠图（drama.canvas），验证两者 kind 不同但同归 image_tool_count
    rgba_buf = BytesIO()
    Image.new("RGBA", (120, 80), (10, 20, 30, 128)).save(rgba_buf, format="PNG")
    fake_llm.image_tool_results.append(
        ProcessedImage(data=rgba_buf.getvalue(), mime_type="image/png", width=120, height=80)
    )
    rmbg = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/edit-image",
        json={"mode": "remove_bg", "engine": "tool", "ai_config_id": tool_cfg["id"]},
    )
    assert rmbg.status_code == 202, rmbg.text
    assert (await wait_task(client, rmbg.json()["task"], within=15))["status"] == "succeeded"

    async with app.state.sessionmaker() as db:
        calls = list(await db.scalars(select(AiUsageCall).where(AiUsageCall.model_type == "image_tool")))
    seg_calls = [c for c in calls if c.kind == "drama.canvas_segment"]
    rmbg_calls = [c for c in calls if c.kind == "drama.canvas"]
    assert len(seg_calls) == 3 and all(c.task_id is None and c.image_count == 1 for c in seg_calls)
    assert len(rmbg_calls) == 1 and rmbg_calls[0].task_id is not None and rmbg_calls[0].image_count == 1

    usage_all = (await client.get("/api/v1/ai-usage")).json()
    assert usage_all["summary"]["image_tool_count"] == 4 and usage_all["summary"]["image_count"] == 0
    usage_seg = (await client.get("/api/v1/ai-usage", params={"kind": "drama.canvas_segment"})).json()
    assert usage_seg["total"] == 3 and all(item["kind"] == "drama.canvas_segment" for item in usage_seg["items"])


# ---------------- 权限、冲突、预算、作者代付、中途撤权拦截 ----------------


async def test_segment_guards_budget_owner_paid_and_midflight_revocation(
    app, client, make_client, system_admin, fake_llm
):
    env = await _canvas(client, system_admin, "seg-guard-owner")
    tool_cfg = await create_ai_config(client, name="sam-guard", **_GENERIC_TOOL, is_default=True)
    stab_cfg = await create_ai_config(
        client, name="stab-fast", provider="stability", model_type="image_tool",
        api_key="sk-stab-9999", base_url=None, model="fast", is_default=False,
    )
    node_id, _, _ = await _add_image_node(client, env, 160, 90)
    seg_url = f"{BASE}/canvases/{env.cid}/nodes/{node_id}/segment-image"
    prompt_body = {"prompts": [{"type": "point", "x": 0.5, "y": 0.5, "label": 1}]}

    # 非图片节点 400
    text_id = str(uuid4())
    rev = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    await client.post(
        f"{BASE}/canvases/{env.cid}/ops",
        json={"revision": rev, "ops": [{"op": "add_node", "id": text_id, "type": "text", "x": 0, "y": 0}]},
    )
    non_img = await client.post(f"{BASE}/canvases/{env.cid}/nodes/{text_id}/segment-image", json=prompt_body)
    assert non_img.status_code == 400 and "仅图片节点" in non_img.json()["detail"]

    # Stability 静态拒绝，0 出站
    calls_before = len(fake_llm.image_tool_calls)
    bad_stab = await client.post(seg_url, json={**prompt_body, "ai_config_id": stab_cfg["id"]})
    assert bad_stab.status_code == 400 and bad_stab.json()["code"] == "image_tool_capability"
    assert len(fake_llm.image_tool_calls) == calls_before

    # 实例键冲突 409
    stale = await client.post(
        seg_url,
        json={**prompt_body, "ai_config_id": tool_cfg["id"], "expected_config_instance_key": str(uuid4())},
    )
    assert stale.status_code == 409 and stale.json()["code"] == "drama_model_changed"

    # 查看者 403，陌生人 404
    viewer, stranger = make_client(), make_client()
    await share(client, viewer, env.pid, "seg-guard-viewer", "viewer")
    await register(stranger, "seg-guard-stranger")
    assert (await viewer.post(seg_url, json=prompt_body)).status_code == 403
    assert (await stranger.post(seg_url, json=prompt_body)).status_code == 404

    # 预算不足：出站前拒绝
    async with app.state.sessionmaker() as db:
        cfg_row = await db.get(AIConfig, tool_cfg["id"])
        await ai_usage_storage.set_price(db, cfg_row, currency="CNY", image_price_nano=2 * NANOS_PER_UNIT)
        await ai_usage_storage.set_budget(
            db, project_id=env.pid, currency="CNY", limit_nano=NANOS_PER_UNIT, threshold_percent=80
        )
        await db.commit()
    over = await client.post(seg_url, json=prompt_body)
    assert over.status_code == 400 and "预算" in over.json()["detail"]
    assert len(fake_llm.image_tool_calls) == calls_before

    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(
            db, project_id=env.pid, currency="CNY", limit_nano=100 * NANOS_PER_UNIT, threshold_percent=80
        )
        await db.commit()

    # 上游 422 / 错误：返回 400 且无有效结果（0 计量）
    fake_llm.image_tool_results.append(AIProviderError("该服务不支持所选智能选区提示参数"))
    failed = await client.post(seg_url, json=prompt_body)
    assert failed.status_code == 400 and "不支持所选智能选区提示参数" in failed.json()["detail"]

    # 协作者使用作者授权模型：成功且费用归属作者
    editor = make_client()
    editor_user = await register(editor, "seg-guard-editor")
    invite = (await client.post(
        f"/api/v1/projects/{env.pid}/collaborators",
        json={"username": "seg-guard-editor", "role": "editor", "allow_owner_ai": True},
    )).json()
    acc = await editor.post(
        f"/api/v1/collaboration/invitations/project/{invite['invitation_id']}/accept",
        json={"expected_revision": invite["revision"]},
    )
    assert acc.is_success, acc.text

    fake_llm.image_tool_results.append(_mask_processed(160, 90))
    ok = await editor.post(seg_url, json=prompt_body)
    assert ok.status_code == 200 and ok.json()["model_source"] == "owner"
    async with app.state.sessionmaker() as db:
        owner_paid = list(
            await db.scalars(
                select(AiUsageCall).where(
                    AiUsageCall.kind == "drama.canvas_segment",
                    AiUsageCall.actor_id == editor_user["id"],
                )
            )
        )
    assert len(owner_paid) == 1
    assert (owner_paid[0].payer_id, owner_paid[0].project_id, owner_paid[0].image_count) == (
        env.user["id"], env.pid, 1
    )

    # 中途撤权：在外部推理返回前移除协作者，后端返回前复验拦截，绝不泄露蒙版
    gate = Gate()
    fake_llm.image_tool_after_gates.append(gate)
    fake_llm.image_tool_results.append(_mask_processed(160, 90))
    inflight = asyncio.create_task(editor.post(seg_url, json=prompt_body))
    await gate.wait_reached(10)
    members = (await client.get(f"/api/v1/projects/{env.pid}/collaborators")).json()
    editor_member = next(m for m in members if m["user_id"] == editor_user["id"])
    revoked = await client.delete(
        f"/api/v1/projects/{env.pid}/collaborators/{editor_user['id']}",
        params={"expected_revision": editor_member["revision"]},
    )
    assert revoked.status_code == 204, revoked.text
    gate.release()
    blocked_resp = await inflight
    assert blocked_resp.status_code in (403, 404), blocked_resp.text
    assert "mask_data_url" not in blocked_resp.text


# ---------------- 端到端闭环：SAM 选区 + 手绘补涂 + Inpaint 硬边羽化 ----------------


async def test_segment_mask_plus_brush_feeds_feathered_inpaint_end_to_end(app, client, system_admin, fake_llm):
    """验收闭环：SAM 识别人物区域 + 画笔补涂长剑，导出硬边 RGBA 蒙版送入 Inpaint(feather_px=8)，外区逐像素不变。"""
    env = await _canvas(client, system_admin, "seg-inpaint-loop")
    img_cfg = await create_ai_config(client, name="img", model_type="image", model="gpt-image-1", is_default=True)
    await create_ai_config(client, name="sam", **_GENERIC_TOOL, is_default=True)
    node_id, _, _ = await _add_image_node(client, env, 160, 90, color=(220, 30, 30))

    # 1. SAM 返回人物区域蒙版（40..100, 15..75）
    char_box = (40, 15, 100, 75)
    fake_llm.image_tool_results.append(_mask_processed(160, 90, box=char_box))
    seg = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/segment-image",
        json={"prompts": [{"type": "point", "x": 0.45, "y": 0.5, "label": 1}]},
    )
    assert seg.status_code == 200, seg.text
    sam_mask = _decode_data_url(seg.json()["mask_data_url"])
    assert sam_mask.mode == "L" and sam_mask.size == (160, 90)

    # 2. 模拟前端离屏二值覆盖画布：叠加上用户手绘长剑区域（100..130, 30..60），导出标准 Inpaint 硬边 RGBA 蒙版
    sword_box = (100, 30, 130, 60)
    combined_selected = sam_mask.copy()
    combined_selected.paste(255, sword_box)
    inpaint_rgba = Image.new("RGBA", (160, 90), (255, 255, 255, 255))
    sel_px = combined_selected.load()
    out_px = inpaint_rgba.load()
    for y in range(90):
        for x in range(160):
            if sel_px[x, y] >= 128:
                out_px[x, y] = (0, 0, 0, 0)  # alpha=0 待重绘
    mask_buf = BytesIO()
    inpaint_rgba.save(mask_buf, format="PNG")
    mask_data_url = "data:image/png;base64," + base64.b64encode(mask_buf.getvalue()).decode("ascii")

    # 3. 发起带 8px 向内羽化的 Inpaint 任务
    fake_llm.images.append(GeneratedImage(_png(160, 90, (20, 200, 40)), "image/png"))
    edit_resp = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/edit-image",
        json={
            "mode": "inpaint",
            "prompt": "换成黑色风衣与银色长剑",
            "mask_data_url": mask_data_url,
            "feather_px": 8,
            "ai_config_id": img_cfg["id"],
        },
    )
    assert edit_resp.status_code == 202, edit_resp.text
    task = await wait_task(client, edit_resp.json()["task"], within=15)
    assert task["status"] == "succeeded", task

    detail = (await client.get(f"{BASE}/canvases/{env.cid}")).json()
    node = next(n for n in detail["nodes"] if n["id"] == node_id)
    current = node["current_result"]
    assert current["params"]["feather_px"] == 8 and current["params"]["feather_applied"] is True
    media = await client.get(f"/api/v1/media/{current['media_object_id']}")
    assert media.status_code == 200
    merged = Image.open(BytesIO(media.content)).convert("RGB")
    assert merged.size == (160, 90)
    merged_px = merged.load()

    # 人物 + 长剑选区外的每一个像素必须与源图 (220, 30, 30) 逐像素一致
    for y in range(90):
        for x in range(160):
            if sel_px[x, y] < 128:
                assert merged_px[x, y] == (220, 30, 30), (x, y)
    # 人物中心与长剑中心已被重绘为绿色目标色
    assert merged_px[70, 45] == (20, 200, 40)
    assert merged_px[115, 45] == (20, 200, 40)

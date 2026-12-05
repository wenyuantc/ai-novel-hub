"""画布图像工坊专有后处理引擎（image_tool）、超分倍率/保真度与 Inpaint 蒙版羽化。

覆盖：请求参数矩阵、专有抠图/超分端到端、子槽位解析与不回退、节点 settings 不被污染、重试受理类型、
预算、查看者权限、源图忙碌保护、协作者作者付费归属、生成模型引擎倍率规整与羽化合成。
"""

import base64
import functools
import random
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import pytest
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import select

from app.ai.providers.base import (
    AIProviderError,
    GeneratedImage,
    ImageInput,
    ProcessedImage,
    RemoveBgOptions,
    UpscaleOptions,
)
from app.models import AIConfig, Task
from app.models.ai_usage import NANOS_PER_UNIT, AiUsageCall
from app.plugins.drama.canvas_handler import CanvasHandler, _finish_image
from app.plugins.drama.canvas_schemas import CanvasImageEditRequest
from app.plugins.drama.services import canvas_image_edit
from app.services import ai_usage_storage
from tests.helpers import Gate, create_ai_config, create_project, register, wait_task
from tests.test_drama_canvas_generation import _enable_drama

BASE = "/api/v1/plugins/drama"
_TOOL = {
    "provider": "self_hosted_image",
    "model_type": "image_tool",
    "api_key": "",
    "base_url": "https://img.example.test",
    "model": "rmbg",
}


def _png(width: int, height: int, color=(40, 100, 160), mode: str = "RGB") -> bytes:
    buffer = BytesIO()
    Image.new(mode, (width, height), color).save(buffer, format="PNG")
    return buffer.getvalue()


def _processed(width: int, height: int, *, mode: str = "RGB", native=None, downscaled=False) -> ProcessedImage:
    color = (10, 20, 30, 128) if mode == "RGBA" else (10, 20, 30)
    native_w, native_h = native or (width, height)
    return ProcessedImage(
        data=_png(width, height, color, mode), mime_type="image/png", width=width, height=height,
        native_width=native_w, native_height=native_h, input_downscaled=downscaled,
    )


def _mask_data_url(width: int, height: int, box: tuple[int, int, int, int]) -> str:
    mask = Image.new("RGBA", (width, height), (255, 255, 255, 255))
    mask.paste((0, 0, 0, 0), box)
    buffer = BytesIO()
    mask.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


async def _canvas(client, system_admin, username: str):
    await _enable_drama(system_admin)
    user = await register(client, username)
    project = await create_project(client)
    series = (await client.post(f"{BASE}/projects/{project['id']}/series", json={"title": "后处理剧"})).json()
    canvas = (await client.post(f"{BASE}/series/{series['id']}/canvases", json={"name": "后处理画布"})).json()
    return SimpleNamespace(user=user, pid=project["id"], cid=canvas["id"], revision=0)


async def _image_node(client, env, width: int, height: int, color=(40, 100, 160)) -> tuple[str, int, bytes]:
    node_id = str(uuid4())
    revision = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    added = await client.post(
        f"{BASE}/canvases/{env.cid}/ops",
        json={"revision": revision, "ops": [{"op": "add_node", "id": node_id, "type": "image", "x": 0, "y": 0}]},
    )
    assert added.status_code == 200, added.text
    source = _png(width, height, color)
    uploaded = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/upload", files={"file": ("src.png", source, "image/png")}
    )
    assert uploaded.status_code == 201, uploaded.text
    return node_id, uploaded.json()["id"], source


async def _edit(client, env, node_id: str, body: dict):
    return await client.post(f"{BASE}/canvases/{env.cid}/nodes/{node_id}/edit-image", json=body)


async def _node(client, env, node_id: str) -> dict:
    detail = (await client.get(f"{BASE}/canvases/{env.cid}")).json()
    return next(node for node in detail["nodes"] if node["id"] == node_id)


async def _run(client, response) -> dict:
    assert response.status_code == 202, response.text
    return await wait_task(client, response.json()["task"], within=15)


async def _media(client, object_id: str) -> Image.Image:
    response = await client.get(f"/api/v1/media/{object_id}")
    assert response.status_code == 200, response.text
    image = Image.open(BytesIO(response.content))
    image.load()
    return image


# ---------------- 请求参数矩阵 ----------------


@pytest.mark.parametrize(("body", "message"), [
    ({"mode": "inpaint", "engine": "tool"}, "仅超清放大与透明抠图支持图像后处理引擎"),
    ({"mode": "outpaint", "engine": "tool"}, "仅超清放大与透明抠图支持图像后处理引擎"),
    ({"mode": "remove_bg", "engine": "tool", "prompt": "保留人物"}, "专有抠图不使用描述词"),
    ({"mode": "remove_bg", "scale": 4}, "仅 AI 超分支持倍率与保真度参数"),
    ({"mode": "outpaint", "fidelity": 0.5}, "仅 AI 超分支持倍率与保真度参数"),
    ({"mode": "upscale", "feather_px": 8}, "仅局部重绘支持蒙版羽化"),
    ({"mode": "camera_angle", "feather_px": 1}, "仅局部重绘支持蒙版羽化"),
    ({"mode": "upscale", "scale": 3}, "scale"),
    ({"mode": "upscale", "fidelity": 1.5}, "fidelity"),
    ({"mode": "upscale", "fidelity": True}, "fidelity"),
    ({"mode": "inpaint", "feather_px": 65}, "feather_px"),
    ({"mode": "inpaint", "feather_px": True}, "feather_px"),
    ({"mode": "upscale", "engine": "remote"}, "engine"),
])
def test_image_edit_request_option_matrix(body, message):
    with pytest.raises(ValidationError) as exc:
        CanvasImageEditRequest.model_validate(body)
    assert message in str(exc.value)


def test_image_edit_request_defaults_are_accepted_for_every_mode():
    for mode in ("inpaint", "outpaint", "upscale", "remove_bg", "camera_angle"):
        parsed = CanvasImageEditRequest.model_validate({"mode": mode, "engine": "model", "scale": 2, "feather_px": 0})
        assert (parsed.engine, parsed.scale, parsed.fidelity, parsed.feather_px) == ("model", 2, None, 0)
    parsed = CanvasImageEditRequest.model_validate(
        {"mode": "upscale", "engine": "tool", "scale": 4, "fidelity": 1, "prompt": "加强发丝"}
    )
    assert (parsed.scale, parsed.fidelity) == (4, 1.0)
    assert CanvasImageEditRequest.model_validate({"mode": "inpaint", "feather_px": 64}).feather_px == 64


# ---------------- 专有抠图 ----------------


async def test_tool_remove_bg_end_to_end_keeps_node_settings(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "tool-rmbg")
    image_cfg = await create_ai_config(client, name="img", model_type="image", model="gpt-image-1", is_default=True)
    tool_cfg = await create_ai_config(client, name="rmbg", **_TOOL)
    node_id, _, source = await _image_node(client, env, 160, 90)
    revision = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    pinned = await client.post(f"{BASE}/canvases/{env.cid}/ops", json={
        "revision": revision,
        "ops": [{"op": "update_node", "id": node_id, "settings": {"ai_config_id": image_cfg["id"]}}],
    })
    assert pinned.status_code == 200, pinned.text

    # HTTP 层同样以 422 拒收无效组合
    invalid = await _edit(client, env, node_id, {"mode": "remove_bg", "engine": "tool", "prompt": "保留人物"})
    assert invalid.status_code == 422 and "专有抠图不使用描述词" in invalid.json()["detail"]

    fake_llm.image_tool_results.append(_processed(160, 90, mode="RGBA", native=(80, 45), downscaled=True))
    task = await _run(client, await _edit(
        client, env, node_id, {"mode": "remove_bg", "engine": "tool", "ai_config_id": tool_cfg["id"]}
    ))
    assert task["status"] == "succeeded", task
    assert fake_llm.image_calls == []
    call = fake_llm.image_tool_calls[-1]
    assert (call["operation"], call["provider"], call["model"]) == ("remove_bg", "self_hosted_image", "rmbg")
    assert call["image"].data == source and isinstance(call["options"], RemoveBgOptions)

    node = await _node(client, env, node_id)
    assert node["settings"]["ai_config_id"] == image_cfg["id"]
    current = node["current_result"]
    assert current["source"] == "edited" and current["status"] == "ready"
    params = current["params"]
    assert params["edit_mode"] == "remove_bg" and params["engine"] == "tool"
    assert (params["provider"], params["model"]) == ("self_hosted_image", "rmbg")
    assert params["native_size"] == [80, 45] and params["input_downscaled"] is True
    assert "scale" not in params and "feather_px" not in params
    stored = await _media(client, current["media_object_id"])
    assert stored.mode == "RGBA" and stored.size == (160, 90)

    async with app.state.sessionmaker() as db:
        calls = list(await db.scalars(select(AiUsageCall).where(AiUsageCall.model_type == "image_tool")))
        assert [(c.image_count, c.kind, c.project_id) for c in calls] == [(1, "drama.canvas", env.pid)]
        task_row = await db.get(Task, task["id"])
        assert CanvasHandler().admission_model_type_for(task_row.input) == "image_tool"

    # 无透明通道 / 尺寸不符：失败并给出原因，不回退泛洪抠图，不调用图片生成模型
    for result, reason in ((_processed(160, 90), "透明通道"), (_processed(158, 90, mode="RGBA"), "尺寸")):
        fake_llm.image_tool_results.append(result)
        failed = await _run(client, await _edit(
            client, env, node_id, {"mode": "remove_bg", "engine": "tool", "ai_config_id": tool_cfg["id"]}
        ))
        assert failed["status"] == "failed" and reason in failed["error"], failed
    assert fake_llm.image_calls == []
    node = await _node(client, env, node_id)
    assert node["current_result"]["id"] == current["id"]
    assert node["settings"]["ai_config_id"] == image_cfg["id"]

    # 派生新节点同样不写入 image_tool 配置
    fake_llm.image_tool_results.append(_processed(160, 90, mode="RGBA"))
    derived = await _edit(client, env, node_id, {
        "mode": "remove_bg", "engine": "tool", "ai_config_id": tool_cfg["id"], "output_mode": "new_node",
    })
    assert (await _run(client, derived))["status"] == "succeeded"
    derived_node = await _node(client, env, derived.json()["node_id"])
    assert "ai_config_id" not in derived_node["settings"]
    assert derived_node["current_result"]["params"]["engine"] == "tool"


# ---------------- 专有超分 ----------------


async def test_tool_upscale_scales_effective_scale_and_prompt_rules(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "tool-upscale")
    tool_cfg = await create_ai_config(client, name="esrgan", **{**_TOOL, "model": "realesrgan"})
    node_id, _, source = await _image_node(client, env, 160, 90)
    body = {"mode": "upscale", "engine": "tool", "ai_config_id": tool_cfg["id"]}

    fake_llm.image_tool_results.append(_processed(320, 180, native=(320, 180)))
    assert (await _run(client, await _edit(client, env, node_id, body)))["status"] == "succeeded"
    call = fake_llm.image_tool_calls[-1]
    assert call["operation"] == "upscale" and call["image"].data == source
    assert call["options"] == UpscaleOptions(scale=2, fidelity=None, prompt="")
    current = (await _node(client, env, node_id))["current_result"]
    params = current["params"]
    assert (params["engine"], params["scale"], params["effective_scale"]) == ("tool", 2, 2.0)
    assert "fidelity" not in params and params["native_size"] == [320, 180]
    assert (await _media(client, current["media_object_id"])).size == (320, 180)

    # 原生输出不符或超过 10MB：严格失败，不插值冒充
    oversized = ProcessedImage(data=_png(320, 180) + b"\0" * (10 * 1024 * 1024), mime_type="image/png")
    for result, reason in ((_processed(300, 180), "尺寸"), (oversized, "10MB")):
        fake_llm.image_tool_results.append(result)
        failed = await _run(client, await _edit(client, env, node_id, body))
        assert failed["status"] == "failed" and reason in failed["error"], failed

    # 720p 的 4x 受 4096 长边上限收敛，记录实际倍率；通用协议接收补充描述与保真度
    big_id, _, _ = await _image_node(client, env, 1280, 720)
    fake_llm.image_tool_results.append(_processed(4096, 2304))
    task = await _run(client, await _edit(
        client, env, big_id, {**body, "scale": 4, "fidelity": 0.6, "prompt": " 加强发丝 "}
    ))
    assert task["status"] == "succeeded", task
    assert fake_llm.image_tool_calls[-1]["options"] == UpscaleOptions(scale=4, fidelity=0.6, prompt="加强发丝")
    params = (await _node(client, env, big_id))["current_result"]["params"]
    assert (params["scale"], params["fidelity"], params["effective_scale"]) == (4, 0.6, 3.2)

    # Stability fast：不支持保真度，也不接收补充描述——受理时显式拒收
    fast = await create_ai_config(
        client, name="fast", provider="stability", model_type="image_tool", api_key="sk-stability-1234",
        base_url=None, model="fast",
    )
    calls_before = len(fake_llm.image_tool_calls)
    fast_body = {"mode": "upscale", "engine": "tool", "ai_config_id": fast["id"]}
    rejected = await _edit(client, env, node_id, {**fast_body, "fidelity": 0.5})
    assert rejected.status_code == 400 and "保真度" in rejected.json()["detail"]
    assert rejected.json()["code"] == "image_tool_capability"
    rejected = await _edit(client, env, node_id, {**fast_body, "prompt": "更锐利"})
    assert rejected.status_code == 400 and rejected.json()["detail"] == "所选超分模型不支持补充描述"
    assert len(fake_llm.image_tool_calls) == calls_before
    # 当前版本已是上一步的 320×180 结果，2x 目标为 640×360（fast 原生 4x 后下采样）
    fake_llm.image_tool_results.append(_processed(640, 360, native=(1280, 720)))
    fast_task = await _run(client, await _edit(client, env, node_id, fast_body))
    assert fast_task["status"] == "succeeded", fast_task.get("error")
    assert fake_llm.image_tool_calls[-1]["provider"] == "stability"

    # 源图长边已达上限：专有引擎在受理阶段拒收
    huge_id, _, _ = await _image_node(client, env, 4096, 64)
    rejected = await _edit(client, env, huge_id, body)
    assert rejected.status_code == 400 and "4096" in rejected.json()["detail"]


# ---------------- 模型解析：子槽位、不回退、未选模型 ----------------


async def test_tool_model_resolution_slots_and_missing(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "tool-slots")
    image_cfg = await create_ai_config(client, name="img", model_type="image", model="gpt-image-1", is_default=True)
    node_id, _, _ = await _image_node(client, env, 160, 90)
    models_path = f"{BASE}/canvases/{env.cid}/models"
    saved = await client.patch(models_path, json={"image": image_cfg["id"]})
    assert saved.status_code == 200, saved.text

    # 没有任何图像后处理配置：不回退图片主槽位或节点图片模型
    missing = await _edit(client, env, node_id, {"mode": "upscale", "engine": "tool"})
    assert missing.status_code == 400 and "图像后处理模型" in missing.json()["detail"]
    wrong_type = await _edit(
        client, env, node_id, {"mode": "upscale", "engine": "tool", "ai_config_id": image_cfg["id"]}
    )
    assert wrong_type.status_code == 400 and "不是图像后处理模型" in wrong_type.json()["detail"]
    bad_slot = await client.patch(models_path, json={"image_upscale": image_cfg["id"]})
    assert bad_slot.status_code == 400

    rmbg = await create_ai_config(client, name="rmbg", **{**_TOOL, "model": "rmbg-a"})
    esrgan = await create_ai_config(client, name="esrgan", **{**_TOOL, "model": "esrgan-b"})
    saved = await client.patch(models_path, json={
        "image_remove_bg": rmbg["id"], "image_upscale": esrgan["id"],
        "expected_instances": {"image_remove_bg": rmbg["instance_key"]},
    })
    assert saved.status_code == 200, saved.text
    out = saved.json()
    assert (out["image_remove_bg"], out["image_upscale"]) == (rmbg["id"], esrgan["id"])
    assert out["instances"]["image_upscale"] == esrgan["instance_key"]

    fake_llm.image_tool_results.extend([_processed(160, 90, mode="RGBA"), _processed(320, 180)])
    assert (await _run(client, await _edit(client, env, node_id, {"mode": "remove_bg", "engine": "tool"})))[
        "status"
    ] == "succeeded"
    assert fake_llm.image_tool_calls[-1]["model"] == "rmbg-a"
    assert (await _run(client, await _edit(client, env, node_id, {
        "mode": "upscale", "engine": "tool", "ai_config_id": None,
        "expected_config_instance_key": esrgan["instance_key"],
    })))["status"] == "succeeded"
    assert fake_llm.image_tool_calls[-1]["model"] == "esrgan-b"
    assert "ai_config_id" not in (await _node(client, env, node_id))["settings"]

    stale = await _edit(client, env, node_id, {
        "mode": "upscale", "engine": "tool", "expected_config_instance_key": rmbg["instance_key"],
    })
    assert stale.status_code == 409 and stale.json()["code"] == "drama_model_changed"

    # 删除配置后子槽位失效，不改用图片主槽位
    assert (await client.delete(f"/api/v1/ai-configs/{esrgan['id']}")).status_code == 204
    after = (await client.get(models_path)).json()
    assert after["image_upscale"] is None and after["image"] == image_cfg["id"]


# ---------------- 重试、预算、查看者与忙碌保护 ----------------


async def test_tool_retry_budget_viewer_and_busy(app, client, make_client, system_admin, fake_llm):
    from tests.test_drama_episode_models import share

    env = await _canvas(client, system_admin, "tool-guards")
    tool_cfg = await create_ai_config(client, name="esrgan", **_TOOL)
    node_id, source_result_id, _ = await _image_node(client, env, 160, 90)
    body = {"mode": "upscale", "engine": "tool", "ai_config_id": tool_cfg["id"]}

    # 失败任务重试沿用 image_tool 受理类型
    fake_llm.image_tool_results.append(AIProviderError("超分服务暂时不可用，请稍后重试"))
    failed = await _run(client, await _edit(client, env, node_id, body))
    assert failed["status"] == "failed" and failed["error"] == "超分服务暂时不可用，请稍后重试"
    async with app.state.sessionmaker() as db:
        row = await db.get(Task, failed["id"])
        assert CanvasHandler().admission_model_type_for(row.input) == "image_tool"
        assert row.input["edit_spec"]["engine"] == "tool"
    fake_llm.image_tool_results.append(_processed(320, 180))
    retried = await client.post(f"/api/v1/tasks/{failed['id']}/retry", params={"task_key": failed["task_key"]})
    assert retried.status_code == 202, retried.text
    assert (await wait_task(client, retried.json(), within=15))["status"] == "succeeded"
    assert (await _node(client, env, node_id))["current_result"]["params"]["engine"] == "tool"

    # 预算不足：受理前拒绝，不出站
    async with app.state.sessionmaker() as db:
        cfg_row = await db.get(AIConfig, tool_cfg["id"])
        await ai_usage_storage.set_price(db, cfg_row, currency="CNY", image_price_nano=2 * NANOS_PER_UNIT)
        await ai_usage_storage.set_budget(
            db, project_id=env.pid, currency="CNY", limit_nano=NANOS_PER_UNIT, threshold_percent=80
        )
        await db.commit()
    calls_before = len(fake_llm.image_tool_calls)
    over = await _edit(client, env, node_id, body)
    assert over.status_code == 400 and "预算" in over.json()["detail"]
    assert len(fake_llm.image_tool_calls) == calls_before
    async with app.state.sessionmaker() as db:
        await ai_usage_storage.set_budget(
            db, project_id=env.pid, currency="CNY", limit_nano=100 * NANOS_PER_UNIT, threshold_percent=80
        )
        await db.commit()

    # 查看者无权发起
    viewer = make_client()
    await share(client, viewer, env.pid, "tool-viewer", "viewer")
    denied = await _edit(viewer, env, node_id, body)
    assert denied.status_code == 403, denied.text

    # 源图忙碌保护：派生运行期间禁止删除源历史结果与源节点
    gate = Gate()
    fake_llm.image_tool_after_gates.append(gate)
    fake_llm.image_tool_results.append(_processed(320, 180))
    forked = await _edit(client, env, node_id, {**body, "result_id": source_result_id, "output_mode": "new_node"})
    assert forked.status_code == 202, forked.text
    await gate.wait_reached(10)
    revision = (await client.get(f"{BASE}/canvases/{env.cid}")).json()["revision"]
    busy_node = await client.post(
        f"{BASE}/canvases/{env.cid}/ops", json={"revision": revision, "ops": [{"op": "delete_node", "id": node_id}]}
    )
    assert busy_node.status_code == 409
    assert (await client.delete(f"{BASE}/canvas-results/{source_result_id}")).status_code == 409
    gate.release()
    assert (await wait_task(client, forked.json()["task"], within=15))["status"] == "succeeded"
    assert (await client.delete(f"{BASE}/canvas-results/{source_result_id}")).status_code == 204


async def test_tool_collaborator_uses_author_model_and_author_pays(app, client, make_client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "tool-owner")
    tool_cfg = await create_ai_config(client, name="rmbg", **_TOOL)
    async with app.state.sessionmaker() as db:
        cfg_row = await db.get(AIConfig, tool_cfg["id"])
        await ai_usage_storage.set_price(db, cfg_row, currency="CNY", image_price_nano=NANOS_PER_UNIT // 25)
        await db.commit()
    node_id, _, _ = await _image_node(client, env, 160, 90)

    editor = make_client()
    editor_user = await register(editor, "tool-editor")
    invite = (await client.post(
        f"/api/v1/projects/{env.pid}/collaborators",
        json={"username": "tool-editor", "role": "editor", "allow_owner_ai": True},
    )).json()
    accepted = await editor.post(
        f"/api/v1/collaboration/invitations/project/{invite['invitation_id']}/accept",
        json={"expected_revision": invite["revision"]},
    )
    assert accepted.is_success, accepted.text

    fake_llm.image_tool_results.append(_processed(160, 90, mode="RGBA"))
    task = await _run(editor, await _edit(editor, env, node_id, {"mode": "remove_bg", "engine": "tool"}))
    assert task["status"] == "succeeded", task
    assert fake_llm.image_tool_calls[-1]["model"] == "rmbg"
    async with app.state.sessionmaker() as db:
        calls = list(await db.scalars(select(AiUsageCall).where(AiUsageCall.model_type == "image_tool")))
    assert len(calls) == 1
    call = calls[0]
    assert (call.actor_id, call.payer_id, call.project_id) == (editor_user["id"], env.user["id"], env.pid)
    assert (call.image_count, call.amount_nano) == (1, NANOS_PER_UNIT // 25)


# ---------------- 生成模型引擎：倍率与提示词 ----------------


def test_model_engine_upscale_prompt_and_degrade(monkeypatch):
    default = canvas_image_edit.build_edit_prompt("upscale", "", {"mode": "upscale"})
    assert default == canvas_image_edit.build_edit_prompt("upscale", "", {"mode": "upscale", "scale": 2})
    assert default.startswith("请对参考图片进行 2 倍超清画质重绘放大，严格忠实保留原图构图、人物面容、服饰与光影，")
    loose = canvas_image_edit.build_edit_prompt("upscale", "", {"scale": 4, "fidelity": 0.1})
    assert "4 倍" in loose and "允许大胆重绘" in loose

    rng = random.Random(7)
    noise = Image.new("RGB", (48, 27))
    noise.putdata([tuple(rng.randrange(256) for _ in range(3)) for _ in range(48 * 27)])
    buffer = BytesIO()
    noise.save(buffer, format="PNG")
    source = buffer.getvalue()

    png, mime = canvas_image_edit.postprocess_upscale(source, source, 4)
    with Image.open(BytesIO(png)) as result:
        assert mime == "image/png" and result.size == (192, 108)
        webp = BytesIO()
        result.convert("RGB").save(webp, format="WEBP", quality=92)
    webp_size = webp.tell()
    assert webp_size < len(png)

    real = canvas_image_edit.encode_output_image
    monkeypatch.setattr(
        canvas_image_edit, "encode_output_image", functools.partial(real, max_bytes=(webp_size + len(png)) // 2)
    )
    data, mime = canvas_image_edit.postprocess_upscale(source, source, 4)
    assert mime == "image/webp" and data[8:12] == b"WEBP"
    monkeypatch.setattr(canvas_image_edit, "encode_output_image", functools.partial(real, max_bytes=webp_size - 1))
    with pytest.raises(AIProviderError, match="超分结果超过 10MB"):
        canvas_image_edit.postprocess_upscale(source, source, 4)


async def test_model_engine_upscale_4x_records_effective_scale(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "model-upscale")
    image_cfg = await create_ai_config(client, name="img", model_type="image", model="gpt-image-1", is_default=True)
    node_id, _, _ = await _image_node(client, env, 160, 90)
    fake_llm.images.append(GeneratedImage(_png(160, 90, (70, 70, 180)), "image/png"))
    task = await _run(client, await _edit(client, env, node_id, {
        "mode": "upscale", "scale": 4, "fidelity": 0.2, "ai_config_id": image_cfg["id"],
    }))
    assert task["status"] == "succeeded", task
    assert "4 倍" in fake_llm.image_calls[-1]["prompt"]
    assert fake_llm.image_tool_calls == []
    current = (await _node(client, env, node_id))["current_result"]
    params = current["params"]
    assert (params["engine"], params["scale"], params["fidelity"], params["effective_scale"]) == ("model", 4, 0.2, 4.0)
    assert (await _media(client, current["media_object_id"])).size == (640, 360)
    async with app.state.sessionmaker() as db:
        row = await db.get(Task, task["id"])
        assert CanvasHandler().admission_model_type_for(row.input) == "image"


# ---------------- Inpaint 羽化 ----------------


def _mask_png(width: int, height: int, box: tuple[int, int, int, int]) -> bytes:
    return base64.b64decode(_mask_data_url(width, height, box).split(",", 1)[1])


def test_feather_composite_keeps_outside_pixels_and_smooths_edge():
    source = _png(200, 200, (220, 30, 30))
    output = _png(200, 200, (30, 30, 220))
    box = (50, 50, 150, 150)
    data, mime, radius = canvas_image_edit.composite_feathered_inpaint(source, _mask_png(200, 200, box), output, 24)
    assert mime == "image/png" and radius == 24
    with Image.open(BytesIO(data)) as merged:
        assert merged.size == (200, 200)
        pixels = merged.convert("RGB").load()
    for y in range(200):
        for x in range(200):
            inside = box[0] <= x < box[2] and box[1] <= y < box[3]
            if not inside:
                assert pixels[x, y] == (220, 30, 30), (x, y)
    assert pixels[100, 100] == (30, 30, 220)
    row = [pixels[x, 100][2] for x in range(50, 101)]
    assert row == sorted(row) and row[0] < 60 and row[-1] == 220
    assert all(later - earlier <= 40 for earlier, later in zip(row, row[1:], strict=False))

    # 蒙版比源图小：最近邻放大后涂抹区外仍逐像素一致；模型输出尺寸不同但宽高比相符时缩放到源图尺寸
    data, _, _ = canvas_image_edit.composite_feathered_inpaint(
        source, _mask_png(100, 100, (25, 25, 75, 75)), _png(100, 100, (30, 30, 220)), 8
    )
    with Image.open(BytesIO(data)) as merged:
        pixels = merged.convert("RGB").load()
        assert merged.size == (200, 200) and pixels[10, 10] == (220, 30, 30) and pixels[49, 100] == (220, 30, 30)

    # 宽高比偏差 > 4%：跳过合成
    assert canvas_image_edit.composite_feathered_inpaint(source, _mask_png(200, 200, box), _png(200, 180), 24) is None

    # 细笔触遇大半径：逐级缩小半径，保留重绘内容
    data, _, radius = canvas_image_edit.composite_feathered_inpaint(
        source, _mask_png(200, 200, (40, 98, 160, 104)), output, 64
    )
    assert radius < 64
    with Image.open(BytesIO(data)) as merged:
        assert merged.convert("RGB").getpixel((100, 100))[2] > 60


def test_finish_image_feather_zero_is_identical_to_model_output():
    output = GeneratedImage(_png(160, 90, (1, 2, 3)), "image/png")
    job = SimpleNamespace(
        engine="model", feather_px=0, edit_source_bytes=_png(160, 90),
        mask=ImageInput(_mask_png(160, 90, (0, 0, 20, 20)), "image/png"), upscale_scale=2, tool_target_size=None,
    )
    assert _finish_image(job, "inpaint", output) == (output.data, "image/png", {})


async def test_inpaint_feather_http_applied_skipped_and_default(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "feather")
    image_cfg = await create_ai_config(client, name="img", model_type="image", model="gpt-image-1", is_default=True)
    node_id, _, _ = await _image_node(client, env, 160, 90, color=(220, 30, 30))
    body = {
        "mode": "inpaint", "prompt": "换成蓝色", "ai_config_id": image_cfg["id"],
        "mask_data_url": _mask_data_url(160, 90, (40, 20, 120, 70)),
    }

    # 羽化 0：与现状一致，保存模型原始输出
    plain_output = _png(160, 90, (30, 30, 220))
    fake_llm.images.append(GeneratedImage(plain_output, "image/png"))
    assert (await _run(client, await _edit(client, env, node_id, body)))["status"] == "succeeded"
    current = (await _node(client, env, node_id))["current_result"]
    assert "feather_px" not in current["params"] and "feather_applied" not in current["params"]
    assert (await client.get(f"/api/v1/media/{current['media_object_id']}")).content == plain_output

    # 羽化 24：本次源图为上一版本（蓝色）；涂抹区外逐像素保持源图，区内过渡到模型输出（绿色）
    fake_llm.images.append(GeneratedImage(_png(160, 90, (10, 200, 10)), "image/png"))
    assert (await _run(client, await _edit(client, env, node_id, {**body, "feather_px": 24})))["status"] == "succeeded"
    current = (await _node(client, env, node_id))["current_result"]
    assert current["params"]["feather_px"] == 24 and current["params"]["feather_applied"] is True
    merged = (await _media(client, current["media_object_id"])).convert("RGB")
    assert merged.size == (160, 90)
    for x, y in ((5, 5), (39, 45), (120, 45), (80, 19), (80, 70), (159, 89)):
        assert merged.getpixel((x, y)) == (30, 30, 220), (x, y)
    assert merged.getpixel((80, 45))[1] > 150
    assert merged.getpixel((41, 45))[1] < merged.getpixel((60, 45))[1] < merged.getpixel((80, 45))[1]

    # 宽高比偏差 > 4%：跳过合成并标注
    skewed = _png(160, 160, (10, 200, 10))
    fake_llm.images.append(GeneratedImage(skewed, "image/png"))
    assert (await _run(client, await _edit(client, env, node_id, {**body, "feather_px": 12})))["status"] == "succeeded"
    current = (await _node(client, env, node_id))["current_result"]
    assert current["params"]["feather_px"] == 12 and current["params"]["feather_applied"] is False
    assert (await client.get(f"/api/v1/media/{current['media_object_id']}")).content == skewed


async def test_character_sheet_and_other_modes_stay_on_model_engine(app, client, system_admin, fake_llm):
    env = await _canvas(client, system_admin, "sheet-model")
    await create_ai_config(client, name="img", model_type="image", model="gemini-2.5-flash-image",
                           provider="gemini", is_default=True)
    await create_ai_config(client, name="rmbg", **_TOOL)
    node_id, _, _ = await _image_node(client, env, 160, 90)
    fake_llm.images.append(GeneratedImage(_png(480, 270, (40, 120, 80)), "image/png"))
    sheet = await client.post(
        f"{BASE}/canvases/{env.cid}/nodes/{node_id}/character-sheet", json={"sheet_type": "turnaround_3view"}
    )
    assert sheet.status_code == 202, sheet.text
    assert (await wait_task(client, sheet.json()["task"], within=15))["status"] == "succeeded"
    assert fake_llm.image_tool_calls == []
    async with app.state.sessionmaker() as db:
        row = await db.get(Task, sheet.json()["task"]["id"])
        assert CanvasHandler().admission_model_type_for(row.input) == "image"
        assert "engine" not in row.input["edit_spec"]


from sqlalchemy import select, update

from app.ai.providers import AIProviderError
from app.models import AIConfig
from tests.helpers import create_ai_config, register


async def test_api_key_masked_and_encrypted(app, client):
    await register(client)
    cfg = await create_ai_config(client, api_key="sk-test-abcdefgh1234")
    assert cfg["api_key_masked"] == "sk-***1234"
    assert "api_key" not in cfg
    assert cfg["base_url"] == "https://api.example.com/v1"  # 去掉尾部斜杠
    assert cfg["is_default"] is True  # 首条自动默认

    async with app.state.sessionmaker() as db:
        row = await db.scalar(select(AIConfig).where(AIConfig.id == cfg["id"]))
        assert row.api_key_enc != "sk-test-abcdefgh1234"
        assert "sk-test" not in row.api_key_enc
        assert app.state.cipher.decrypt(row.api_key_enc) == "sk-test-abcdefgh1234"

    listed = (await client.get("/api/v1/ai-configs")).json()
    assert listed[0]["api_key_masked"] == "sk-***1234"
    assert "sk-test-abcdefgh1234" not in str(listed)


async def test_update_keeps_key_when_omitted(app, client):
    await register(client)
    cfg = await create_ai_config(client)
    resp = await client.patch(f"/api/v1/ai-configs/{cfg['id']}", json={"model": "gpt-other", "api_key": ""})
    assert resp.status_code == 200
    assert resp.json()["model"] == "gpt-other"
    assert resp.json()["api_key_masked"] == "sk-***1234"

    resp = await client.patch(f"/api/v1/ai-configs/{cfg['id']}", json={"api_key": "sk-new-key-xyz9876"})
    assert resp.json()["api_key_masked"] == "sk-***9876"


async def test_default_unique_per_user(client):
    await register(client)
    a = await create_ai_config(client, name="A")
    b = await create_ai_config(client, name="B", is_default=True)
    listed = {c["id"]: c for c in (await client.get("/api/v1/ai-configs")).json()}
    assert listed[b["id"]]["is_default"] is True
    assert listed[a["id"]]["is_default"] is False

    resp = await client.post(f"/api/v1/ai-configs/{a['id']}/default")
    assert resp.json()["is_default"] is True
    listed = {c["id"]: c for c in (await client.get("/api/v1/ai-configs")).json()}
    assert [c["is_default"] for c in listed.values()].count(True) == 1

    # 删除默认配置后自动提升另一条
    assert (await client.delete(f"/api/v1/ai-configs/{a['id']}")).status_code == 204
    listed = (await client.get("/api/v1/ai-configs")).json()
    assert len(listed) == 1 and listed[0]["is_default"] is True


async def test_connectivity_test(client, fake_llm):
    await register(client)
    cfg = await create_ai_config(client)
    fake_llm.push(["o", "k"])
    resp = await client.post(f"/api/v1/ai-configs/{cfg['id']}/test")
    body = resp.json()
    assert resp.status_code == 200
    assert body["ok"] is True
    assert "ok" in body["message"]
    call = fake_llm.calls[-1]
    assert call["api_key"] == "sk-test-abcdefgh1234"
    assert call["model"] == "gpt-test"
    assert call["base_url"] == "https://api.example.com/v1"

    fake_llm.push(AIProviderError("模型调用失败：401 Unauthorized"))
    body = (await client.post(f"/api/v1/ai-configs/{cfg['id']}/test")).json()
    assert body["ok"] is False
    assert "401" in body["message"]


async def test_ai_config_isolation(client, make_client):
    await register(client, "alice")
    cfg = await create_ai_config(client)
    bob = make_client()
    await register(bob, "bob")
    assert (await bob.get("/api/v1/ai-configs")).json() == []
    for method, url in [
        ("GET", f"/api/v1/ai-configs/{cfg['id']}"),
        ("PATCH", f"/api/v1/ai-configs/{cfg['id']}"),
        ("DELETE", f"/api/v1/ai-configs/{cfg['id']}"),
        ("POST", f"/api/v1/ai-configs/{cfg['id']}/test"),
        ("POST", f"/api/v1/ai-configs/{cfg['id']}/default"),
    ]:
        resp = await bob.request(method, url, json={} if method == "PATCH" else None)
        assert resp.status_code == 404, (method, url)


async def test_copy_config_reuses_source_key_and_preserves_original(app, client, fake_llm):
    await register(client)
    source = await create_ai_config(
        client,
        name="主力文本",
        api_key="sk-source-secret-9999",
        model="gpt-4o",
        thinking_level="medium",
        context_window_k=128,
        max_output_k=16,
    )
    resp = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "主力文本（副本）",
            "provider": "openai_compat",
            "base_url": "https://api.example.com/v1",
            "api_key": "",
            "source_config_id": source["id"],
            "model": "gpt-4o-mini",
            "model_type": "text",
            "is_default": False,
            "thinking_level": "high",
            "context_window_k": 128,
            "max_output_k": 16,
        },
    )
    assert resp.status_code == 201
    copied = resp.json()
    assert copied["id"] != source["id"]
    assert copied["instance_key"] != source["instance_key"]
    assert copied["api_key_masked"] == "sk-***9999"
    assert "api_key" not in copied
    assert copied["is_default"] is False
    assert copied["model"] == "gpt-4o-mini"
    assert copied["thinking_level"] == "high"

    # 原配置保持默认与原字段不变
    listed = {c["id"]: c for c in (await client.get("/api/v1/ai-configs")).json()}
    assert listed[source["id"]]["is_default"] is True
    assert listed[source["id"]]["model"] == "gpt-4o"

    # 复制后的配置在服务端可直接使用原 Key 进行连通性测试
    fake_llm.push(["o", "k"])
    test_resp = await client.post(f"/api/v1/ai-configs/{copied['id']}/test")
    assert test_resp.status_code == 200 and test_resp.json()["ok"] is True
    assert fake_llm.calls[-1]["api_key"] == "sk-source-secret-9999"
    assert fake_llm.calls[-1]["model"] == "gpt-4o-mini"

    async with app.state.sessionmaker() as db:
        rows = {
            row.id: row
            for row in (await db.scalars(select(AIConfig).where(AIConfig.id.in_([source["id"], copied["id"]])))).all()
        }
        assert app.state.cipher.decrypt(rows[copied["id"]].api_key_enc) == "sk-source-secret-9999"


async def test_copy_config_overrides_key_when_provided(client, fake_llm):
    await register(client)
    source = await create_ai_config(client, name="原配置", api_key="sk-source-secret-9999")
    resp = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "原配置（副本）",
            "provider": "openai_compat",
            "base_url": "https://api.example.com/v1",
            "api_key": "sk-override-new-1111",
            "source_config_id": source["id"],
            "model": "gpt-4.1",
            "model_type": "text",
            "is_default": False,
        },
    )
    assert resp.status_code == 201
    copied = resp.json()
    assert copied["api_key_masked"] == "sk-***1111"
    fake_llm.push(["o", "k"])
    await client.post(f"/api/v1/ai-configs/{copied['id']}/test")
    assert fake_llm.calls[-1]["api_key"] == "sk-override-new-1111"
    assert (await client.get(f"/api/v1/ai-configs/{source['id']}")).json()["api_key_masked"] == "sk-***9999"


async def test_copy_config_rejects_other_user_or_missing_source(client, make_client):
    await register(client, "alice")
    source = await create_ai_config(client, api_key="sk-alice-secret-1234")
    bob = make_client()
    await register(bob, "bob")

    for api_key in ("", "sk-bob-own-key-5678"):
        resp = await bob.post(
            "/api/v1/ai-configs",
            json={
                "name": "窃取",
                "provider": "openai_compat",
                "api_key": api_key,
                "source_config_id": source["id"],
                "model": "gpt-test",
            },
        )
        assert resp.status_code == 404

    missing = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "不存在",
            "provider": "openai_compat",
            "api_key": "",
            "source_config_id": 999999,
            "model": "gpt-test",
        },
    )
    assert missing.status_code == 404

    invalid = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "非法ID",
            "provider": "openai_compat",
            "api_key": "",
            "source_config_id": 0,
            "model": "gpt-test",
        },
    )
    assert invalid.status_code == 422


async def test_copy_config_handles_corrupted_or_empty_source_key(app, client):
    await register(client)
    local_cfg = await create_ai_config(client, name="本地Ollama", provider="openai_compat", api_key="", model="qwen2.5")
    # 本地兼容配置留空复用仍允许保持空 Key
    local_copy = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "本地Ollama（副本）",
            "provider": "openai_compat",
            "base_url": "https://api.example.com/v1",
            "api_key": "",
            "source_config_id": local_cfg["id"],
            "model": "qwen2.5:14b",
        },
    )
    assert local_copy.status_code == 201 and local_copy.json()["api_key_masked"] == ""

    # 源配置为空 Key 时切换至必须提供 Key 的提供方且留空应被拒绝
    switched = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "切Claude",
            "provider": "anthropic",
            "api_key": "",
            "source_config_id": local_cfg["id"],
            "model": "claude-sonnet-4-5",
        },
    )
    assert switched.status_code == 400 and "API Key" in switched.json()["detail"]

    # 源配置密文损坏：留空复用拒绝，重填新 Key 允许
    async with app.state.sessionmaker() as db:
        await db.execute(update(AIConfig).where(AIConfig.id == local_cfg["id"]).values(api_key_enc="broken-token"))
        await db.commit()

    broken = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "损坏复用",
            "provider": "openai_compat",
            "api_key": "",
            "source_config_id": local_cfg["id"],
            "model": "qwen2.5",
        },
    )
    assert broken.status_code == 400 and "解密失败" in broken.json()["detail"]

    recovered = await client.post(
        "/api/v1/ai-configs",
        json={
            "name": "填新Key恢复",
            "provider": "openai_compat",
            "api_key": "sk-recovered-9999",
            "source_config_id": local_cfg["id"],
            "model": "qwen2.5",
        },
    )
    assert recovered.status_code == 201 and recovered.json()["api_key_masked"] == "sk-***9999"

"""音频三单位计价、毫秒精度结算、统一 AudioCallContext、预算预检与隐私聚合测试。"""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.ai.providers.audio.payload import AudioCallContext, build_audio_call_context
from app.ai.providers.base import AudioOptions, MusicOptions, SfxOptions
from app.core.database import create_engine, create_sessionmaker
from app.core.errors import BadRequestError
from app.models import AIConfig, AiUsageCall, Base, Project, Task, User
from app.models.ai_usage import (
    MAX_AUDIO_CALLS,
    MAX_AUDIO_CHARS,
    MAX_AUDIO_DURATION_MS,
    MAX_RATE_NANO,
)
from app.services import ai_media_billing, ai_usage_query, ai_usage_recording
from app.services import ai_usage_storage as usage
from app.services.ai_usage_storage import OffPeakPrice, UsageCallIdentity, UsageMeasurement
from tests.helpers import create_ai_config, create_project, register

NOW = datetime(2026, 12, 4, 10, 0, 0, tzinfo=UTC)


@pytest.fixture
async def audio_usage_sessionmaker(tmp_path):
    engine = create_engine(f"sqlite+aiosqlite:///{tmp_path / 'audio_usage.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield create_sessionmaker(engine)
    finally:
        await engine.dispose()


async def _seed_audio(db):
    owner = User(username="owner_audio", password_hash="hash")
    editor = User(username="editor_audio", password_hash="hash")
    db.add_all((owner, editor))
    await db.flush()
    project = Project(user_id=owner.id, title="音频计价项目")
    text_cfg = AIConfig(
        user_id=owner.id, name="文本", provider="openai_compat", model="gpt-4o", model_type="text", api_key_enc="enc",
    )
    audio_cfg = AIConfig(
        user_id=owner.id, name="配乐", provider="elevenlabs", model="music_v1", model_type="audio", api_key_enc="enc",
    )
    db.add_all((project, text_cfg, audio_cfg))
    await db.flush()
    task = Task(user_id=owner.id, project_id=project.id, kind="drama.canvas_node_audio", input={})
    db.add(task)
    await db.flush()
    identity = UsageCallIdentity(
        actor_id=owner.id,
        payer_id=owner.id,
        project_id=project.id,
        chapter_id=None,
        task_id=task.id,
        task_key=task.statistics_key,
        config_instance_key=audio_cfg.instance_key,
        provider=audio_cfg.provider,
        model=audio_cfg.model,
        model_type="audio",
        kind=task.kind,
        actor_created_at=owner.created_at,
        payer_created_at=owner.created_at,
    )
    return owner, editor, project, text_cfg, audio_cfg, identity


async def test_audio_three_unit_mutual_exclusion_off_peak_and_legacy_version_fingerprint(
    audio_usage_sessionmaker,
):
    async with audio_usage_sessionmaker() as db:
        _, _, _, text_cfg, audio_cfg, _ = await _seed_audio(db)

        # 非音频模型禁止配置音频单价
        with pytest.raises(ValueError, match="计量单位"):
            await usage.set_price(db, text_cfg, currency="CNY", audio_char_price_nano=100)

        # 音频模型必须且只能配置 1 个计价单位
        with pytest.raises(ValueError, match="计量单位"):
            await usage.set_price(db, audio_cfg, currency="CNY")
        with pytest.raises(ValueError, match="计量单位"):
            await usage.set_price(
                db,
                audio_cfg,
                currency="CNY",
                audio_char_price_nano=usage.amount_to_nano("0.1"),
                audio_second_price_nano=usage.amount_to_nano("0.02"),
            )

        # 高峰与空闲必须使用相同计价单位
        with pytest.raises(ValueError, match="相同的计价单位"):
            await usage.set_price(
                db,
                audio_cfg,
                currency="CNY",
                audio_second_price_nano=usage.amount_to_nano("0.02"),
                off_peak=OffPeakPrice(
                    start="00:00",
                    end="06:00",
                    timezone="Asia/Shanghai",
                    audio_call_price_nano=usage.amount_to_nano("0.1"),
                ),
            )

        # 合法分时音频单价：高峰按秒 0.02，空闲按秒 0.01
        saved = await usage.set_price(
            db,
            audio_cfg,
            currency="CNY",
            audio_second_price_nano=usage.amount_to_nano("0.02"),
            off_peak=OffPeakPrice(
                start="00:00",
                end="06:00",
                timezone="Asia/Shanghai",
                audio_second_price_nano=usage.amount_to_nano("0.01"),
            ),
        )
        assert saved.audio_second_price_nano == usage.amount_to_nano("0.02")
        assert saved.off_peak is not None and saved.off_peak["audio_second_price_nano"] == usage.amount_to_nano("0.01")
        assert "audio_char_price_nano" not in saved.off_peak

        # 历史文本单价视图不含音频 null 键，SHA-256 version 保持稳定
        text_price = await usage.set_price(
            db,
            text_cfg,
            currency="USD",
            input_price_nano=usage.amount_to_nano("2.5"),
            output_price_nano=usage.amount_to_nano("10"),
        )
        view = ai_usage_query._price_view(text_cfg, text_price)
        dumped = view.price.model_dump(exclude_none=True)
        assert "per_1k_chars" not in dumped
        assert "per_audio_second" not in dumped
        assert "per_audio_call" not in dumped
        assert view.version


async def test_audio_millisecond_precision_overflow_and_failure_cancel_settlement(audio_usage_sessionmaker):
    # 1) 毫秒精度 + 三单位精确结算 + 最大合法乘积不溢出
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_duration_ms=15_500),
            audio_second_price_nano=usage.amount_to_nano("0.02"),
        )
        == usage.amount_to_nano("0.31")
    )
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_chars=1_500),
            audio_char_price_nano=usage.amount_to_nano("0.15"),
        )
        == usage.amount_to_nano("0.225")
    )
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_calls=2),
            audio_call_price_nano=usage.amount_to_nano("0.5"),
        )
        == usage.amount_to_nano("1")
    )
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_chars=MAX_AUDIO_CHARS),
            audio_char_price_nano=MAX_RATE_NANO,
        )
        is not None
    )
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_duration_ms=MAX_AUDIO_DURATION_MS),
            audio_second_price_nano=MAX_RATE_NANO,
        )
        is not None
    )
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_calls=MAX_AUDIO_CALLS),
            audio_call_price_nano=MAX_RATE_NANO,
        )
        is not None
    )
    # 越界一步被丢弃
    assert (
        usage.estimate_amount_nano(
            "audio",
            UsageMeasurement(audio_chars=MAX_AUDIO_CHARS + 1),
            audio_char_price_nano=MAX_RATE_NANO,
        )
        is None
    )

    # 2) 各类终态结算：not_sent / unconfirmed / 响应头后取消 / 缺时长
    async with audio_usage_sessionmaker() as db:
        _, _, _, _, audio_cfg, identity = await _seed_audio(db)

        # A. 按字符计价：缺时长仍正常 priced；响应头后取消保留 audio_chars 仍 priced
        await usage.set_price(db, audio_cfg, currency="CNY", audio_char_price_nano=usage.amount_to_nano("0.2"))
        c_no_dur, c_cancel_char, c_not_sent, c_unconf = (str(uuid4()) for _ in range(4))
        for cid in (c_no_dur, c_cancel_char, c_not_sent, c_unconf):
            await usage.reserve_call(db, identity, call_id=cid, started_at=NOW)
        await usage.finish_call(
            db,
            c_no_dur,
            status="succeeded",
            sent=True,
            measurement=UsageMeasurement(audio_chars=500, audio_duration_ms=None, audio_calls=1),
            finished_at=NOW + timedelta(seconds=1),
        )
        await usage.finish_call(
            db,
            c_cancel_char,
            status="cancelled",
            sent=True,
            measurement=UsageMeasurement(audio_chars=500, audio_duration_ms=None, audio_calls=None),
            finished_at=NOW + timedelta(seconds=1),
        )
        await usage.finish_call(
            db,
            c_not_sent,
            status="failed",
            sent=False,
            measurement=UsageMeasurement(audio_chars=500),
            finished_at=NOW,
        )
        await usage.finish_call(
            db,
            c_unconf,
            status="failed",
            sent=None,
            measurement=UsageMeasurement(audio_chars=500),
            finished_at=NOW,
        )

        # B. 切换为按秒计价：缺时长或响应头后取消均记 missing_usage
        await usage.set_price(db, audio_cfg, currency="CNY", audio_second_price_nano=usage.amount_to_nano("0.05"))
        c_sec_missing, c_sec_ok = str(uuid4()), str(uuid4())
        await usage.reserve_call(db, identity, call_id=c_sec_missing, started_at=NOW)
        await usage.reserve_call(db, identity, call_id=c_sec_ok, started_at=NOW)
        await usage.finish_call(
            db,
            c_sec_missing,
            status="cancelled",
            sent=True,
            measurement=UsageMeasurement(audio_chars=500, audio_duration_ms=None, audio_calls=None),
            finished_at=NOW + timedelta(seconds=1),
        )
        await usage.finish_call(
            db,
            c_sec_ok,
            status="succeeded",
            sent=True,
            measurement=UsageMeasurement(audio_chars=500, audio_duration_ms=12_400, audio_calls=1),
            finished_at=NOW + timedelta(seconds=2),
        )
        await db.commit()

    async with audio_usage_sessionmaker() as db:
        row_no_dur = await db.get(AiUsageCall, c_no_dur)
        assert row_no_dur.pricing_status == "priced"
        assert row_no_dur.amount_nano == usage.amount_to_nano("0.1")

        row_cancel = await db.get(AiUsageCall, c_cancel_char)
        assert row_cancel.pricing_status == "priced"
        assert row_cancel.amount_nano == usage.amount_to_nano("0.1")

        row_not_sent = await db.get(AiUsageCall, c_not_sent)
        assert row_not_sent.pricing_status == "not_sent"
        assert row_not_sent.amount_nano is None

        row_unconf = await db.get(AiUsageCall, c_unconf)
        assert row_unconf.pricing_status == "unconfirmed"
        assert row_unconf.amount_nano is None

        row_sec_miss = await db.get(AiUsageCall, c_sec_missing)
        assert row_sec_miss.pricing_status == "missing_usage"
        assert row_sec_miss.amount_nano is None

        row_sec_ok = await db.get(AiUsageCall, c_sec_ok)
        assert row_sec_ok.pricing_status == "priced"
        assert row_sec_ok.amount_nano == usage.amount_to_nano("0.62")


async def test_audio_budget_preflight_all_units_and_record_operation_fail_closed(audio_usage_sessionmaker):
    async with audio_usage_sessionmaker() as db:
        owner, _, _, _, audio_cfg, identity = await _seed_audio(db)
        await usage.set_budget(
            db,
            user_id=owner.id,
            currency="CNY",
            limit_nano=usage.amount_to_nano("1.0"),
            threshold_percent=80,
        )

        # 1) per_1k_chars 预检
        await usage.set_price(db, audio_cfg, currency="CNY", audio_char_price_nano=usage.amount_to_nano("0.5"))
        await ai_media_billing.check_audio_budget(db, identity, chars=2000, duration_seconds=None, now=NOW)
        with pytest.raises(BadRequestError, match="超过可用预算"):
            await ai_media_billing.check_audio_budget(db, identity, chars=2001, duration_seconds=None, now=NOW)

        # 2) per_audio_call 预检
        await usage.set_price(db, audio_cfg, currency="CNY", audio_call_price_nano=usage.amount_to_nano("1.5"))
        with pytest.raises(BadRequestError, match="超过可用预算"):
            await ai_media_billing.check_audio_budget(db, identity, chars=10, duration_seconds=None, now=NOW)

        # 3) per_audio_second + 显式 duration_seconds 预检
        await usage.set_price(db, audio_cfg, currency="CNY", audio_second_price_nano=usage.amount_to_nano("0.1"))
        await ai_media_billing.check_audio_budget(db, identity, chars=10, duration_seconds=10.0, now=NOW)
        with pytest.raises(BadRequestError, match="超过可用预算"):
            await ai_media_billing.check_audio_budget(db, identity, chars=10, duration_seconds=10.5, now=NOW)

        # 4) per_audio_second + duration_seconds=None：未耗尽预算放行，已耗尽 (>= limit) 拦截
        await ai_media_billing.check_audio_budget(db, identity, chars=10, duration_seconds=None, now=NOW)
        spent_id = str(uuid4())
        await usage.reserve_call(db, identity, call_id=spent_id, started_at=NOW)
        await usage.finish_call(
            db,
            spent_id,
            status="succeeded",
            sent=True,
            measurement=UsageMeasurement(audio_duration_ms=10_000, audio_calls=1),
            finished_at=NOW,
        )
        await db.commit()
        with pytest.raises(BadRequestError, match="预算已用尽"):
            await ai_media_billing.check_audio_budget(db, identity, chars=10, duration_seconds=None, now=NOW)

    # 5) record_operation 缺 audio_context 时 fail-closed（零发送）
    binding = ai_usage_recording.UsageBinding(sessionmaker=audio_usage_sessionmaker, identity=identity)
    with pytest.raises(RuntimeError, match="缺少计量上下文"):
        async with ai_usage_recording.record_operation(binding, audio_cfg.model, audio_context=None):
            pytest.fail("不应进入调用体")

    # 6) AudioCallContext 统一字符统计口径（TTS / BGM / SFX）
    tts_ctx = build_audio_call_context("tts", "  你好世界  ", options=AudioOptions())
    assert tts_ctx == AudioCallContext(mode="tts", chars=4, duration_seconds=None)
    bgm_ctx = build_audio_call_context(
        "bgm",
        "古风弦乐",
        options=MusicOptions(duration_seconds=15, style_tags=("古风", "悬疑"), instrumental=True),
    )
    assert bgm_ctx.mode == "bgm" and bgm_ctx.duration_seconds == 15 and bgm_ctx.chars > 4
    sfx_ctx = build_audio_call_context(
        "sfx",
        "",
        options=SfxOptions(duration_seconds=3.5, style_tags=("雨声",)),
    )
    assert sfx_ctx.mode == "sfx" and sfx_ctx.duration_seconds == 3.5 and sfx_ctx.chars > 0


async def test_audio_unknown_usage_calls_privacy_consistent_for_owner_and_collaborator(
    audio_usage_sessionmaker,
):
    async with audio_usage_sessionmaker() as db:
        owner, editor, project, _, audio_cfg, identity = await _seed_audio(db)
        await usage.set_price(db, audio_cfg, currency="CNY", audio_second_price_nano=usage.amount_to_nano("0.05"))
        collab_id = replace(identity, actor_id=editor.id, actor_created_at=editor.created_at)
        call_missing_dur = str(uuid4())
        call_all_unknown = str(uuid4())
        await usage.reserve_call(db, collab_id, call_id=call_missing_dur, started_at=NOW)
        await usage.reserve_call(db, collab_id, call_id=call_all_unknown, started_at=NOW)
        await usage.finish_call(
            db,
            call_missing_dur,
            status="succeeded",
            sent=True,
            measurement=UsageMeasurement(audio_chars=20, audio_duration_ms=None, audio_calls=1),
            finished_at=NOW,
        )
        await usage.finish_call(
            db,
            call_all_unknown,
            status="failed",
            sent=None,
            measurement=UsageMeasurement(),
            finished_at=NOW,
        )
        await db.commit()

    async with audio_usage_sessionmaker() as db:
        # 校验 call_missing_dur 在数据库确实落为 missing_usage，但不会经 unknown_usage_calls 向协作者泄露作者计价单位
        row_miss = await db.get(AiUsageCall, call_missing_dur)
        assert row_miss is not None and row_miss.pricing_status == "missing_usage"

        owner_visible = ai_usage_query._visible_calls(owner.id)
        editor_visible = ai_usage_query._visible_calls(editor.id)
        owner_row = (await db.execute(select(ai_usage_query._usage_summary(owner_visible)))).one()
        editor_row = (await db.execute(select(ai_usage_query._usage_summary(editor_visible)))).one()
        # 仅三项音频计量全空的调用计入 unknown_usage_calls，作者与协作者完全一致且不泄露单价单位
        assert owner_row.unknown_usage_calls == 1
        assert editor_row.unknown_usage_calls == 1
        assert owner_row.unpriced_calls == 2
        assert editor_row.unpriced_calls == 0


async def test_audio_pricing_api_validation_and_roundtrip(client):
    await register(client)
    await create_project(client, title="音频定价接口测试")
    audio_cfg = await create_ai_config(
        client,
        provider="elevenlabs",
        model_type="audio",
        model="music_v1",
        name="ElevenLabs 音乐",
    )

    init_price = (await client.get(f"/api/v1/ai-configs/{audio_cfg['id']}/price")).json()
    ver0 = init_price["version"]

    # 互斥校验：同时传两个单位返回 400/422
    bad_multi = await client.put(
        f"/api/v1/ai-configs/{audio_cfg['id']}/price",
        json={
            "expected_version": ver0,
            "price": {"currency": "USD", "per_1k_chars": "0.1", "per_audio_second": "0.02"},
        },
    )
    assert bad_multi.status_code in (400, 422)

    # 分时定价单位不一致返回 400/422
    bad_offpeak = await client.put(
        f"/api/v1/ai-configs/{audio_cfg['id']}/price",
        json={
            "expected_version": ver0,
            "price": {
                "currency": "USD",
                "per_audio_second": "0.02",
                "off_peak": {
                    "start": "00:00",
                    "end": "06:00",
                    "timezone": "Asia/Shanghai",
                    "per_audio_call": "0.1",
                },
            },
        },
    )
    assert bad_offpeak.status_code in (400, 422)

    # 合法 per_audio_second + 同单位 off_peak 保存与读取
    ok = await client.put(
        f"/api/v1/ai-configs/{audio_cfg['id']}/price",
        json={
            "expected_version": ver0,
            "price": {
                "currency": "USD",
                "per_audio_second": "0.025",
                "off_peak": {
                    "start": "00:00",
                    "end": "06:00",
                    "timezone": "Asia/Shanghai",
                    "per_audio_second": "0.015",
                },
            },
        },
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["price"]["currency"] == "USD"
    assert body["price"]["per_audio_second"] == "0.025"
    assert body["price"].get("per_1k_chars") is None
    assert body["price"].get("per_audio_call") is None
    assert body["price"]["off_peak"]["per_audio_second"] == "0.015"

    # 切换币种并切为 per_audio_call（显式关闭分时定价），验证旧字段清空
    ok_call = await client.put(
        f"/api/v1/ai-configs/{audio_cfg['id']}/price",
        json={
            "expected_version": body["version"],
            "price": {"currency": "CNY", "per_audio_call": "0.8", "off_peak": None},
        },
    )
    assert ok_call.status_code == 200, ok_call.text
    assert ok_call.json()["price"]["per_audio_call"] == "0.8"
    assert ok_call.json()["price"].get("per_audio_second") is None

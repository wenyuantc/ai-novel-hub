"""图片、视频、音频发起前的预算预检，以及外部视频成功时的单事务计量。"""

from dataclasses import asdict
from datetime import datetime
from decimal import Decimal

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError
from app.models.ai_usage import (
    MAX_AUDIO_CHARS,
    MAX_AUDIO_DURATION_MS,
    MAX_IMAGES,
    MAX_VIDEO_SECONDS,
    NANOS_PER_UNIT,
)
from app.services import ai_budget_notifications
from app.services import ai_usage_storage as storage
from app.services.ai_usage_query import budget_progress


async def _current_price(
    db: AsyncSession, identity: storage.UsageCallIdentity, now: datetime,
) -> storage.EffectiveUsagePrice | None:
    snapshot = await storage.price_snapshot(db, identity)
    return storage.price_at(snapshot, now) if snapshot is not None else None


async def _check_budget(
    db: AsyncSession, identity: storage.UsageCallIdentity, measurement: storage.UsageMeasurement,
    now: datetime, price: storage.EffectiveUsagePrice | None, *, count: int = 1,
) -> None:
    if price is None or identity.payer_id is None:
        return
    estimated = storage.estimate_amount_nano(
        identity.model_type,
        measurement,
        image_price_nano=price.image_price_nano,
        video_price_nano=price.video_price_nano,
        audio_char_price_nano=price.audio_char_price_nano,
        audio_second_price_nano=price.audio_second_price_nano,
        audio_call_price_nano=price.audio_call_price_nano,
    )
    if estimated is None:
        return
    budgets = await budget_progress(db, identity.payer_id, now=now)
    if identity.author_paid and identity.project_id is not None:
        budgets += await budget_progress(db, identity.payer_id, project_id=identity.project_id, now=now)
    estimate = Decimal(estimated) * count / NANOS_PER_UNIT
    for budget in budgets:
        if budget.currency == price.currency and Decimal(budget.spent) + estimate > Decimal(budget.limit):
            raise BadRequestError("预计生成费用超过可用预算")


async def check_audio_budget(
    db: AsyncSession,
    identity: storage.UsageCallIdentity,
    *,
    chars: int,
    calls: int = 1,
    duration_seconds: float | None,
    now: datetime,
) -> None:
    """音频发起前预算预检：字符/次/显式秒数精确预估；按秒价且未指定时长时仅拦截已达或超额预算。"""
    if type(calls) is not int or calls < 1:
        raise BadRequestError("音频调用次数无效")
    if type(chars) is not int or not 0 <= chars <= MAX_AUDIO_CHARS:
        raise BadRequestError("音频输入字符数无效")
    price = await _current_price(db, identity, now)
    if price is None or identity.payer_id is None:
        return
    if price.audio_char_price_nano is not None:
        await _check_budget(db, identity, storage.UsageMeasurement(audio_chars=chars), now, price)
        return
    if price.audio_call_price_nano is not None:
        await _check_budget(db, identity, storage.UsageMeasurement(audio_calls=1), now, price, count=calls)
        return
    if price.audio_second_price_nano is not None:
        if duration_seconds is not None:
            duration_ms = round(float(duration_seconds) * 1000)
            if not 1 <= duration_ms <= MAX_AUDIO_DURATION_MS:
                raise BadRequestError("音频目标时长超出允许范围")
            await _check_budget(
                db, identity, storage.UsageMeasurement(audio_duration_ms=duration_ms), now, price
            )
            return
        budgets = await budget_progress(db, identity.payer_id, now=now)
        if identity.author_paid and identity.project_id is not None:
            budgets += await budget_progress(db, identity.payer_id, project_id=identity.project_id, now=now)
        for budget in budgets:
            if budget.currency == price.currency and Decimal(budget.spent) >= Decimal(budget.limit):
                raise BadRequestError("当前可用预算已用尽，无法发起音频生成")


async def check_image_budget(
    db: AsyncSession, identity: storage.UsageCallIdentity, *, now: datetime, count: int = 1
) -> None:
    if type(count) is not int or not 1 <= count <= MAX_IMAGES:
        raise BadRequestError("图片数量无效")
    price = await _current_price(db, identity, now)
    await _check_budget(db, identity, storage.UsageMeasurement(image_count=count), now, price)


def _video_measurement(seconds: int) -> storage.UsageMeasurement:
    if type(seconds) is not int or not 1 <= seconds <= MAX_VIDEO_SECONDS:
        raise BadRequestError("视频时长无效")
    return storage.UsageMeasurement(video_seconds=seconds)


async def check_video_budget(
    db: AsyncSession, identity: storage.UsageCallIdentity, *, seconds: int, now: datetime,
) -> dict | None:
    """返回服务端冻结的本次报价，随台账保存，允许等待、跨档及重启后按原价结算。"""
    price = await _current_price(db, identity, now)
    await _check_budget(db, identity, _video_measurement(seconds), now, price)
    return asdict(price) if price is not None else None


async def check_video_batch_budget(
    db: AsyncSession, identity: storage.UsageCallIdentity, *, durations: list[int], now: datetime,
) -> None:
    """整批预算按总秒数预检；单条计量硬顶不限制整批总时长。"""
    if not durations:
        raise BadRequestError("视频时长无效")
    for seconds in durations:
        _video_measurement(seconds)
    price = await _current_price(db, identity, now)
    await _check_budget(db, identity, storage.UsageMeasurement(video_seconds=sum(durations)), now, price)


async def check_frozen_video_budget(
    db: AsyncSession, identity: storage.UsageCallIdentity, *, seconds: int, now: datetime, price: dict | None,
) -> None:
    """在真正发送前复核当前余额；同一笔任务的币种、档位与单价以冻结报价为准。"""
    await _check_budget(
        db, identity, _video_measurement(seconds), now,
        storage.EffectiveUsagePrice(**price) if price is not None else None,
    )


async def settle_video(
    db: AsyncSession, identity: storage.UsageCallIdentity, *, job_id: str, seconds: int | None,
    started_at: datetime, finished_at: datetime, price: dict | None,
) -> str:
    """台账 UUID 同时是调用 UUID，重复收尾时保留原记录，调用者提交。"""
    effective_price = storage.EffectiveUsagePrice(**price) if price is not None else None
    if effective_price is not None and identity.payer_id is not None:
        # reserve_call 的 INSERT 会对父表（含 tasks/chapters）取 FK FOR KEY SHARE 锁；
        # 先按账号 → 作品预锁结算范围，保持与全站 User → Project → Task/Chapter 锁序一致。
        # reserve_call 会按 Project.user_id == payer 核定 author_paid，有 project_id 时一并预锁。
        await ai_budget_notifications.lock_settlement_scopes(
            db,
            payer_id=identity.payer_id,
            project_id=identity.project_id,
            author_paid=identity.author_paid or identity.project_id is not None,
        )
    await storage.reserve_call(
        db, identity, call_id=job_id, started_at=started_at,
        price=effective_price, verify_identity=True,
    )
    await storage.finish_call(
        db, job_id, status="succeeded", sent=True, measurement=storage.UsageMeasurement(video_seconds=seconds),
        finished_at=finished_at,
    )
    return job_id

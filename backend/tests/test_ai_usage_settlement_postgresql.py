"""真实 PostgreSQL 上验证用量结算与任务写门禁 / 章节删除 / 自动分析并发无死锁。"""

import asyncio
import json
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from sqlalchemy import delete, select, text

from app.ai.providers.base import LLMProvider
from app.ai.providers.dispatch_hooks import current_dispatch_hooks
from app.ai.providers.usage import model_attempt
from app.models import AIConfig, AiUsageCall, Chapter, ChapterAnalysis, Notification, Task
from app.services import (
    ai_dispatch,
    ai_media_billing,
    ai_usage_recording,
    ai_usage_storage,
    authorization_service,
    collaboration_ai_guard,
    project_lifecycle,
)
from app.services.task_engine.execution_identity import from_queued_task, require_write_execution
from tests.helpers import create_ai_config, create_project, register, wait_task
from tests.schema_helpers import isolated_worker_database


@pytest.fixture
async def settings_overrides(monkeypatch):
    async with isolated_worker_database(monkeypatch, required=True) as overrides:
        yield {**overrides, "auto_analyze_enabled": True}


class _HookedStreamingProvider(LLMProvider):
    """走真实 dispatch_hooks 与 model_attempt 的流式替身，覆盖 coalesce_ready_text + 结算并发窗口。"""

    uses_dispatch_hooks = True
    reports_model_usage = True

    def __init__(self, responses: list[str], *, chunk_size: int = 120, delay: float = 0.01):
        super().__init__("sk-test", "https://api.deepseek.com/v1", 120.0)
        self._responses = list(responses)
        self._chunk_size = chunk_size
        self._delay = delay

    async def generate_stream(self, messages, model, *, temperature=None, max_tokens=None, thinking="off"):
        hooks = current_dispatch_hooks()
        payload = self._responses.pop(0)

        class _Req:
            pass

        class _Resp:
            is_redirect = False
            headers: dict[str, str] = {}

            def __init__(self, req):
                self.request = req

        async with model_attempt() as attempt:
            req = _Req()
            if hooks is not None:
                for callback in hooks.event_hooks["request"]:
                    await callback(req)
                resp = _Resp(req)
                for callback in hooks.event_hooks["response"]:
                    await callback(resp)
            attempt.mark_send_allowed()
            attempt.mark_response()
            for start in range(0, len(payload), self._chunk_size):
                await asyncio.sleep(self._delay)
                yield payload[start:start + self._chunk_size]
            attempt.set_usage(input_tokens=4486, output_tokens=5173)

    async def list_models(self):
        return []


def _analysis_payload(summary: str) -> str:
    return json.dumps(
        {
            "summary": summary,
            "plot_points": [{"title": "封府", "detail": "拆后廊木头顶死正门。"}],
            "hooks": ["后门木栅被人从里侧推开一条缝"],
            "conflict": "内外尸变威胁",
            "emotion": "紧张压抑",
            "character_changes": [],
            "relationship_changes": [],
            "career_changes": [],
            "organization_changes": [],
            "foreshadows": [],
            "scores": {"pacing": 8, "tension": 8, "character": 8, "writing": 8, "overall": 8},
            "suggestions": ["保持紧张感"],
            "padding": "正文细节" * 700,
        },
        ensure_ascii=False,
    )


async def test_finish_call_does_not_lock_parent_task_or_deadlock_with_write_execution(app, client):
    owner = await register(client)
    project = await create_project(client)
    chapter_res = await client.post(
        f"/api/v1/projects/{project['id']}/chapters",
        json={"chapter_no": 1, "title": "封府", "content": "正文内容" * 100},
    )
    assert chapter_res.status_code == 201, chapter_res.text
    chapter_id = chapter_res.json()["id"]
    cfg_out = await create_ai_config(client, model="deepseek-flash")
    for scope in ("", f"/projects/{project['id']}"):
        res = await client.put(f"/api/v1{scope}/ai-usage/budgets/CNY", json={"limit": "10", "threshold_percent": 80})
        assert res.status_code == 200, res.text

    maker = app.state.sessionmaker
    now = datetime.now(UTC)
    exec_key = str(uuid4())
    worker_key = app.state.task_engine.lease.worker_key
    call_id = str(uuid4())
    delete_call_id = str(uuid4())

    async with maker.begin() as db:
        cfg = await db.get(AIConfig, cfg_out["id"])
        await ai_usage_storage.set_price(
            db, cfg, currency="CNY", input_price_nano=2_000_000_000, output_price_nano=40_000_000,
        )
        task = Task(
            user_id=owner["id"], project_id=project["id"], chapter_id=chapter_id,
            kind="chapter.analyze", status="queued", queued_at=now,
            input={"request": {"chapter_id": chapter_id}, "chapter_id": chapter_id, "_task_actor_token_version": 0},
        )
        db.add(task)
        await db.flush()
        identity = from_queued_task(task, exec_key, worker_key=worker_key)
        task.status, task.execution_key, task.worker_key = "running", exec_key, worker_key
        await db.flush()
        usage_identity = ai_usage_storage.UsageCallIdentity(
            actor_id=owner["id"], payer_id=owner["id"], project_id=project["id"], chapter_id=chapter_id,
            task_id=task.id, task_key=task.statistics_key, config_instance_key=cfg.instance_key,
            author_paid=True, provider=cfg.provider, model=cfg.model, model_type=cfg.model_type,
            kind="chapter.analyze",
        )
        for cid in (call_id, delete_call_id):
            await ai_usage_storage.reserve_call(db, usage_identity, call_id=cid, started_at=now)

    measure = ai_usage_storage.UsageMeasurement(
        input_tokens=4486, output_tokens=5173, input_source="provider", output_source="provider",
    )

    # 1) finish_call 在提交前不得对父表 tasks 取任何冲突锁（原 SELECT ... FOR UPDATE 会触发 FK FOR KEY SHARE）。
    async with maker() as db_settle, maker() as db_probe:
        assert await ai_usage_storage.finish_call(
            db_settle, call_id, status="succeeded", sent=True, measurement=measure, finished_at=now, dispatched_at=now,
        )
        locked_task = await db_probe.scalar(
            text("SELECT id FROM tasks WHERE id = :tid FOR UPDATE NOWAIT"),
            {"tid": identity.task_id},
        )
        assert locked_task == identity.task_id
        await db_probe.rollback()
        await db_settle.rollback()

    # 2) finish_call 与 require_write_execution（User → Project → Task FOR UPDATE）同时并发无死锁。
    async with maker() as db_check:
        deadlocks_before = await db_check.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )

    barrier = asyncio.Barrier(2)

    async def settle_worker():
        async with maker.begin() as db:
            await barrier.wait()
            return await ai_usage_storage.finish_call(
                db, call_id, status="succeeded", sent=True, measurement=measure, finished_at=now, dispatched_at=now,
            )

    async def task_gate_worker():
        async with maker.begin() as db:
            await barrier.wait()
            await require_write_execution(db, identity)
            return True

    settled, gated = await asyncio.wait_for(asyncio.gather(settle_worker(), task_gate_worker()), timeout=10)
    assert settled is True and gated is True

    # 3) finish_call 与删章（User → Project → Chapter → ON DELETE SET NULL on ai_usage_calls）并发无死锁。
    barrier2 = asyncio.Barrier(2)

    async def settle_second():
        async with maker.begin() as db:
            await barrier2.wait()
            return await ai_usage_storage.finish_call(
                db, delete_call_id, status="succeeded", sent=True, measurement=measure,
                finished_at=now, dispatched_at=now,
            )

    async def delete_chapter():
        from app.services import authorization_service

        async with maker.begin() as db:
            await barrier2.wait()
            await authorization_service.require_authenticated(
                db, authorization_service.AuthenticatedActor(owner["id"], 0), write=True,
            )
            await project_lifecycle.lock_active(db, project["id"])
            await db.execute(delete(Chapter).where(Chapter.id == chapter_id))
            return True

    settled2, deleted = await asyncio.wait_for(asyncio.gather(settle_second(), delete_chapter()), timeout=10)
    assert settled2 is True and deleted is True

    async with maker() as db_check:
        deadlocks_after = await db_check.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )
        assert deadlocks_after == deadlocks_before
        call1 = await db_check.get(AiUsageCall, call_id)
        call2 = await db_check.get(AiUsageCall, delete_call_id)
        assert call1 is not None and call1.status == "succeeded" and call1.pricing_status == "priced"
        assert call2 is not None and call2.status == "succeeded" and call2.chapter_id is None


@pytest.mark.parametrize("fail_begin_after_pricing", [False, True])
async def test_auto_analyze_with_priced_streaming_model_succeeds_without_deadlock(
    app, client, monkeypatch, fail_begin_after_pricing,
):
    """复现线上：已配置单价的模型执行整章生成 → 自动章节分析（coalesce_ready_text + 预算结算）无死锁。"""
    owner = await register(client)
    project = await create_project(client, title="丧尸皇室")
    patch_res = await client.patch(f"/api/v1/projects/{project['id']}", json={"auto_analyze": True})
    assert patch_res.status_code == 200, patch_res.text

    cfg_out = await create_ai_config(client, model="deepseek-flash")
    for scope in ("", f"/projects/{project['id']}"):
        res = await client.put(f"/api/v1{scope}/ai-usage/budgets/CNY", json={"limit": "0.01", "threshold_percent": 80})
        assert res.status_code == 200, res.text

    maker = app.state.sessionmaker
    async with maker.begin() as db:
        cfg = await db.get(AIConfig, cfg_out["id"])
        await ai_usage_storage.set_price(
            db, cfg, currency="CNY",
            input_price_nano=2_000_000_000, output_price_nano=40_000_000, cached_input_price_nano=8_000_000_000,
        )

    chapter_res = await client.post(
        f"/api/v1/projects/{project['id']}/chapters",
        json={"chapter_no": 4, "title": "封府", "content": ""},
    )
    assert chapter_res.status_code == 201, chapter_res.text
    chapter_id = chapter_res.json()["id"]

    provider = _HookedStreamingProvider(
        ["三长两短，敲了三遍。\n\n" + "林夜上了门楼，组织封府。" * 80, _analysis_payload("林夜识破内侍并组织封府。")],
        chunk_size=120,
        delay=0.005,
    )
    custom_factory = lambda *args: provider  # noqa: E731
    monkeypatch.setattr(app.state, "provider_factory", custom_factory)
    monkeypatch.setattr(app.state.task_engine.ctx, "factory", custom_factory)
    monkeypatch.setattr(app.state.task_engine, "flush_interval", 0.05)
    monkeypatch.setattr(collaboration_ai_guard, "_trusted_factory", lambda _factory: True)
    monkeypatch.setattr(collaboration_ai_guard, "_trusted_provider", lambda _factory, _provider, _name: True)
    monkeypatch.setattr(ai_dispatch, "_chapter_factory_allowed", lambda _factory: True)
    monkeypatch.setattr(ai_dispatch, "_chapter_provider_allowed", lambda _factory, _name, _provider: True)

    if fail_begin_after_pricing:
        orig_begin = ai_usage_recording.UsageRecorder.begin

        async def fail_analysis_reserve(self, attempt_id, started_at):
            if self._binding.identity.kind == "chapter.analyze":
                async with self._binding.sessionmaker() as db:
                    self._prices[attempt_id] = await ai_usage_storage.price_snapshot(db, self._binding.identity)
                raise RuntimeError("simulated reserve failure after pricing")
            return await orig_begin(self, attempt_id, started_at)

        monkeypatch.setattr(ai_usage_recording.UsageRecorder, "begin", fail_analysis_reserve)

    async with maker() as db:
        deadlocks_before = await db.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )

    gen_res = await client.post(
        f"/api/v1/chapters/{chapter_id}/generate",
        json={"ai_config_id": cfg_out["id"], "target_words": 500, "auto_continue": False},
    )
    assert gen_res.status_code == 202, gen_res.text
    gen_task = await wait_task(client, gen_res.json(), within=20.0)
    assert gen_task["status"] == "succeeded", gen_task

    analyze_task = None
    for _ in range(100):
        tasks_res = await client.get("/api/v1/tasks", params={"project_id": project["id"], "kind": "chapter.analyze"})
        assert tasks_res.status_code == 200
        if tasks_res.json():
            analyze_task = tasks_res.json()[0]
            break
        await asyncio.sleep(0.05)
    assert analyze_task is not None, "整章生成成功后未自动排队章节分析任务"

    finished = await wait_task(client, analyze_task, within=20.0)
    assert finished["status"] == "succeeded", finished
    assert finished["error"] == ""

    async with maker() as db:
        deadlocks_after = await db.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )
        assert deadlocks_after == deadlocks_before
        analysis = await db.scalar(select(ChapterAnalysis).where(ChapterAnalysis.chapter_id == chapter_id))
        assert analysis is not None and analysis.summary == "林夜识破内侍并组织封府。"
        usage_call = await db.scalar(select(AiUsageCall).where(AiUsageCall.task_id == analyze_task["id"]))
        assert usage_call is not None and usage_call.status == "succeeded" and usage_call.pricing_status == "priced"
        assert usage_call.amount_nano == 9_178_920
        budget_notifs = list(await db.scalars(select(Notification).where(
            Notification.recipient_id == owner["id"], Notification.kind == "budget",
        )))
        # 生成消耗 0.00917892 元触发账号/作品两档 near，自动分析再消耗 0.00917892 元触发账号/作品两档 exceeded。
        assert {(n.variant, n.project_id) for n in budget_notifs} == {
            ("near", None), ("near", project["id"]), ("exceeded", None), ("exceeded", project["id"]),
        }


async def test_sent_false_race_mark_call_sent_same_tx_and_settle_video_no_deadlock(app, client, monkeypatch):
    """覆盖三类结算锁序边角：sent=False 并发 mark_call_sent、同事务 mark+finish、独立 settle_video。"""
    owner = await register(client)
    project = await create_project(client)
    chapters = []
    for chapter_no in (1, 2, 3):
        res = await client.post(
            f"/api/v1/projects/{project['id']}/chapters",
            json={"chapter_no": chapter_no, "title": f"第{chapter_no}章", "content": "正文内容" * 40},
        )
        assert res.status_code == 201, res.text
        chapters.append(res.json()["id"])
    ch1_id, ch2_id, ch3_id = chapters

    cfg_text_out = await create_ai_config(client, model="deepseek-flash")
    cfg_video_out = await create_ai_config(client, name="视频模型", model="sora", model_type="video")
    for scope in ("", f"/projects/{project['id']}"):
        res = await client.put(f"/api/v1{scope}/ai-usage/budgets/CNY", json={"limit": "10", "threshold_percent": 80})
        assert res.status_code == 200, res.text

    maker = app.state.sessionmaker
    now = datetime.now(UTC)
    exec_key = str(uuid4())
    worker_key = app.state.task_engine.lease.worker_key
    race_call_id = str(uuid4())
    same_tx_call_id = str(uuid4())
    video_job_id = str(uuid4())

    async with maker.begin() as db:
        cfg_text = await db.get(AIConfig, cfg_text_out["id"])
        cfg_video = await db.get(AIConfig, cfg_video_out["id"])
        await ai_usage_storage.set_price(
            db, cfg_text, currency="CNY", input_price_nano=2_000_000_000, output_price_nano=40_000_000,
        )
        await ai_usage_storage.set_price(db, cfg_video, currency="CNY", video_price_nano=1_000_000_000)
        task = Task(
            user_id=owner["id"], project_id=project["id"], chapter_id=ch2_id,
            kind="chapter.analyze", status="queued", queued_at=now,
            input={"request": {"chapter_id": ch2_id}, "chapter_id": ch2_id, "_task_actor_token_version": 0},
        )
        db.add(task)
        await db.flush()
        identity = from_queued_task(task, exec_key, worker_key=worker_key)
        task.status, task.execution_key, task.worker_key = "running", exec_key, worker_key
        await db.flush()

        for cid, ch_id in ((race_call_id, ch1_id), (same_tx_call_id, ch3_id)):
            await ai_usage_storage.reserve_call(
                db,
                ai_usage_storage.UsageCallIdentity(
                    actor_id=owner["id"], payer_id=owner["id"], project_id=project["id"], chapter_id=ch_id,
                    task_id=task.id, task_key=task.statistics_key, config_instance_key=cfg_text.instance_key,
                    author_paid=True, provider=cfg_text.provider, model=cfg_text.model,
                    model_type=cfg_text.model_type, kind="chapter.analyze",
                ),
                call_id=cid,
                started_at=now,
            )
        video_usage = ai_usage_storage.UsageCallIdentity(
            actor_id=owner["id"], payer_id=owner["id"], project_id=project["id"], chapter_id=ch2_id,
            task_id=task.id, task_key=task.statistics_key, config_instance_key=cfg_video.instance_key,
            author_paid=True, provider=cfg_video.provider, model=cfg_video.model,
            model_type=cfg_video.model_type, kind="drama.video",
        )
        frozen_video_price = await ai_media_billing.check_video_budget(db, video_usage, seconds=5, now=now)

    measure = ai_usage_storage.UsageMeasurement(
        input_tokens=1000, output_tokens=1000, input_source="provider", output_source="provider",
    )

    async with maker() as db_check:
        deadlocks_before = await db_check.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )

    # 1) finish_call(..., sent=False) 无锁预读后、取预算锁前并发 mark_call_sent 置 sent=True，同时删章无死锁。
    orig_lock_scopes = ai_usage_storage.ai_budget_notifications.lock_settlement_scopes
    preview_read = asyncio.Event()
    marked_sent = asyncio.Event()
    paused_once = False

    async def pause_before_first_scope_lock(*args, **kwargs):
        nonlocal paused_once
        if not paused_once:
            paused_once = True
            preview_read.set()
            await marked_sent.wait()
        return await orig_lock_scopes(*args, **kwargs)

    monkeypatch.setattr(
        ai_usage_storage.ai_budget_notifications, "lock_settlement_scopes", pause_before_first_scope_lock,
    )

    async def finish_unsent_worker():
        async with maker.begin() as db:
            return await ai_usage_storage.finish_call(
                db, race_call_id, status="failed", sent=False, measurement=measure, finished_at=now,
            )

    async def mark_sent_worker():
        await preview_read.wait()
        async with maker.begin() as db:
            ok = await ai_usage_storage.mark_call_sent(db, race_call_id, started_at=now)
        marked_sent.set()
        return ok

    async def delete_chapter_worker(chapter_id: int, wait_event: asyncio.Event):
        await wait_event.wait()
        async with maker.begin() as db:
            await authorization_service.require_authenticated(
                db, authorization_service.AuthenticatedActor(owner["id"], 0), write=True,
            )
            await project_lifecycle.lock_active(db, project["id"])
            await db.execute(delete(Chapter).where(Chapter.id == chapter_id))
            return True

    r_finish, r_mark, r_del1 = await asyncio.wait_for(
        asyncio.gather(finish_unsent_worker(), mark_sent_worker(), delete_chapter_worker(ch1_id, marked_sent)),
        timeout=10,
    )
    monkeypatch.setattr(ai_usage_storage.ai_budget_notifications, "lock_settlement_scopes", orig_lock_scopes)
    assert r_finish is True and r_mark is True and r_del1 is True

    # 2) 同事务先 mark_call_sent 再 finish_call，并发删章无死锁。
    same_tx_marked = asyncio.Event()

    async def same_tx_mark_then_finish():
        async with maker.begin() as db:
            assert await ai_usage_storage.mark_call_sent(db, same_tx_call_id, started_at=now)
            same_tx_marked.set()
            await asyncio.sleep(0.05)
            return await ai_usage_storage.finish_call(
                db, same_tx_call_id, status="succeeded", sent=True, measurement=measure, finished_at=now,
            )

    r_same_tx, r_del3 = await asyncio.wait_for(
        asyncio.gather(same_tx_mark_then_finish(), delete_chapter_worker(ch3_id, same_tx_marked)),
        timeout=10,
    )
    assert r_same_tx is True and r_del3 is True

    # 3) ai_media_billing.settle_video 独立事务结算（无外层预锁），并发 require_write_execution 无死锁。
    barrier = asyncio.Barrier(2)

    async def settle_video_worker():
        async with maker.begin() as db:
            await barrier.wait()
            return await ai_media_billing.settle_video(
                db, video_usage, job_id=video_job_id, seconds=5,
                started_at=now, finished_at=now, price=frozen_video_price,
            )

    async def gate_worker():
        async with maker.begin() as db:
            await barrier.wait()
            await require_write_execution(db, identity)
            return True

    r_video, r_gate = await asyncio.wait_for(asyncio.gather(settle_video_worker(), gate_worker()), timeout=10)
    assert r_video == video_job_id and r_gate is True

    async with maker() as db_check:
        deadlocks_after = await db_check.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )
        assert deadlocks_after == deadlocks_before
        race_call = await db_check.get(AiUsageCall, race_call_id)
        same_tx_call = await db_check.get(AiUsageCall, same_tx_call_id)
        video_call = await db_check.get(AiUsageCall, video_job_id)
        assert race_call is not None and (race_call.status, race_call.pricing_status, race_call.chapter_id) == (
            "failed", "priced", None,
        )
        assert same_tx_call is not None and (
            same_tx_call.status, same_tx_call.pricing_status, same_tx_call.chapter_id,
        ) == ("succeeded", "priced", None)
        assert video_call is not None and (
            video_call.status, video_call.pricing_status, video_call.amount_nano,
        ) == ("succeeded", "priced", 5_000_000_000)


@pytest.mark.parametrize("editor_registered_first", [False, True])
async def test_collaborator_author_paid_auto_analyze_with_priced_streaming_model_no_deadlock(
    app, client, make_client, monkeypatch, editor_registered_first,
):
    """协作者使用作者授权定价模型（actor_id != payer_id，正反 ID 序）执行整章生成 → 自动分析无死锁。"""
    editor_client = make_client()
    if editor_registered_first:
        editor = await register(editor_client, "pg-collab-editor")
        owner = await register(client, "pg-collab-owner")
        assert editor["id"] < owner["id"]
    else:
        owner = await register(client, "pg-collab-owner")
        editor = await register(editor_client, "pg-collab-editor")
        assert owner["id"] < editor["id"]

    project = await create_project(client, title="协作自动分析")
    patch_res = await client.patch(f"/api/v1/projects/{project['id']}", json={"auto_analyze": True})
    assert patch_res.status_code == 200, patch_res.text

    cfg_out = await create_ai_config(client, model="deepseek-flash")
    for scope in ("", f"/projects/{project['id']}"):
        res = await client.put(f"/api/v1{scope}/ai-usage/budgets/CNY", json={"limit": "0.01", "threshold_percent": 80})
        assert res.status_code == 200, res.text

    invite = await client.post(
        f"/api/v1/projects/{project['id']}/collaborators",
        json={"username": editor["username"], "role": "editor", "allow_owner_ai": True},
    )
    assert invite.status_code == 201, invite.text
    accepted = await editor_client.post(
        f"/api/v1/collaboration/invitations/project/{invite.json()['invitation_id']}/accept",
        json={"expected_revision": invite.json()["revision"]},
    )
    assert accepted.status_code == 200, accepted.text

    maker = app.state.sessionmaker
    async with maker.begin() as db:
        cfg = await db.get(AIConfig, cfg_out["id"])
        await ai_usage_storage.set_price(
            db, cfg, currency="CNY",
            input_price_nano=2_000_000_000, output_price_nano=40_000_000, cached_input_price_nano=8_000_000_000,
        )

    chapter_res = await client.post(
        f"/api/v1/projects/{project['id']}/chapters",
        json={"chapter_no": 4, "title": "封府", "content": ""},
    )
    assert chapter_res.status_code == 201, chapter_res.text
    chapter_id = chapter_res.json()["id"]

    provider = _HookedStreamingProvider(
        ["协作者生成的整章正文。\n\n" + "封府守夜，门闩落锁。" * 80, _analysis_payload("协作者自动分析成功。")],
        chunk_size=120,
        delay=0.005,
    )
    custom_factory = lambda *args: provider  # noqa: E731
    monkeypatch.setattr(app.state, "provider_factory", custom_factory)
    monkeypatch.setattr(app.state.task_engine.ctx, "factory", custom_factory)
    monkeypatch.setattr(app.state.task_engine, "flush_interval", 0.05)
    monkeypatch.setattr(collaboration_ai_guard, "_trusted_factory", lambda _factory: True)
    monkeypatch.setattr(collaboration_ai_guard, "_trusted_provider", lambda _factory, _provider, _name: True)
    monkeypatch.setattr(ai_dispatch, "_chapter_factory_allowed", lambda _factory: True)
    monkeypatch.setattr(ai_dispatch, "_chapter_provider_allowed", lambda _factory, _name, _provider: True)

    async with maker() as db:
        deadlocks_before = await db.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )

    gen_res = await editor_client.post(
        f"/api/v1/chapters/{chapter_id}/generate",
        json={"target_words": 500, "auto_continue": False},
    )
    assert gen_res.status_code == 202, gen_res.text
    gen_task = await wait_task(editor_client, gen_res.json(), within=20.0)
    assert gen_task["status"] == "succeeded", gen_task

    analyze_task = None
    for _ in range(100):
        tasks_res = await editor_client.get(
            "/api/v1/tasks", params={"project_id": project["id"], "kind": "chapter.analyze"},
        )
        assert tasks_res.status_code == 200
        if tasks_res.json():
            analyze_task = tasks_res.json()[0]
            break
        await asyncio.sleep(0.05)
    assert analyze_task is not None, "协作者整章生成成功后未自动排队章节分析任务"

    finished = await wait_task(editor_client, analyze_task, within=20.0)
    assert finished["status"] == "succeeded", finished
    assert finished["error"] == ""

    async with maker() as db:
        deadlocks_after = await db.scalar(
            text("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        )
        assert deadlocks_after == deadlocks_before
        analysis = await db.scalar(select(ChapterAnalysis).where(ChapterAnalysis.chapter_id == chapter_id))
        assert analysis is not None and analysis.summary == "协作者自动分析成功。"
        calls = list(await db.scalars(
            select(AiUsageCall).where(AiUsageCall.project_id == project["id"]).order_by(AiUsageCall.started_at)
        ))
        assert len(calls) == 2
        for call in calls:
            assert (call.actor_id, call.payer_id, call.author_paid, call.status, call.pricing_status) == (
                editor["id"], owner["id"], True, "succeeded", "priced",
            )
            assert call.amount_nano == 9_178_920
        owner_notifs = list(await db.scalars(select(Notification).where(
            Notification.recipient_id == owner["id"], Notification.kind == "budget",
        )))
        editor_notifs = list(await db.scalars(select(Notification).where(
            Notification.recipient_id == editor["id"], Notification.kind == "budget",
        )))
        assert {(n.variant, n.project_id) for n in owner_notifs} == {
            ("near", None), ("near", project["id"]), ("exceeded", None), ("exceeded", project["id"]),
        }
        assert editor_notifs == []

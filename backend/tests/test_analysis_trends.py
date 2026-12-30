"""全书分析趋势的只读聚合、筛选和私人任务可见性。"""

import pytest
from sqlalchemy import event

from app.models import Chapter, ChapterAnalysis, Outline, Project
from app.services import rich_document_ai
from app.services.analysis_service import compute_metrics, content_hash, project_trends
from tests.helpers import create_ai_config, create_project, register
from tests.rbac_helpers import assign_roles, create_role
from tests.test_analysis import _analyze
from tests.test_collaboration_planning_access import _collaborators
from tests.test_reader import _chapter

VOLUMES = [
    {"volume_no": 1, "volume_title": "赴约", "chapter_count": 2},
    {"volume_no": 2, "volume_title": "归途", "chapter_count": 2},
]
EMPTY_SUMMARY = {
    "total_chapters": 0, "empty_chapters": 0, "analyzed_chapters": 0, "stale_chapters": 0,
    "analyzing_chapters": 0, "unanalyzed_chapters": 0, "pending_analyze_chapters": 0,
}


async def _trends(client, base, **params):
    response = await client.get(f"{base}/analysis/trends", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def _analysis(chapter, **values):
    return ChapterAnalysis(
        project_id=chapter["project_id"], chapter_id=chapter["id"], chapter_no=chapter["chapter_no"],
        content_hash=content_hash(chapter["content"]), **values,
    )


async def _queue_analysis(client, chapter):
    await create_ai_config(client)
    response = await _analyze(client, chapter)
    assert response.status_code == 202, response.text
    assert response.json()["status"] == "queued"
    return response.json()["id"]


@pytest.fixture
async def trend_book(app, client, paused_task_dispatch):
    await register(client)
    pid = (await create_project(client))["id"]
    base = f"/api/v1/projects/{pid}"
    # 故意让大纲顺序、建章顺序与章号不同，且卷名可能来自筛选范围外的章节。
    async with app.state.sessionmaker() as db:
        outlines = {
            no: Outline(project_id=pid, chapter_no=no, volume_no=number, volume_title=title, title=f"大纲{no}")
            for no, number, title in [(4, 1, "另一卷名"), (1, 2, "  "), (3, 1, " 赴约 "), (5, 2, " 归途 ")]
        }
        db.add_all(outlines.values())
        await db.commit()

    ready = await _chapter(client, pid, 3, "身后传来熟悉的脚步声。", outline_id=outlines[3].id)
    empty = await _chapter(client, pid, 1, " \n\t ", outline_id=outlines[1].id)
    stale = await _chapter(client, pid, 4, "旧稿。", outline_id=outlines[4].id)
    live = await _chapter(client, pid, 2, "风停了。\n\n「有人吗？」")
    active = await _chapter(client, pid, 5, "天亮了。", outline_id=outlines[5].id)
    latest = _analysis(
        ready, summary="故人追至渡口。",
        scores={"overall": 8, "pacing": "7.5", "engagement": 9, "coherence": 7.5, "extra": 1},
        metrics=compute_metrics(ready["content"]),
        hooks=[
            {"type": "情感", "strength": 6, "text": "他停下脚步。"},
            {"type": "悬念", "strength": 9, "text": "来人是谁？"},
            {"type": "反转", "strength": 9, "text": "船已离岸。"},
        ],
        conflict={"level": 7, "types": ["人与人", "内心"]},
        emotion={"tone": "紧张", "start": "平静", "middle": "不安", "end": "悬疑"},
        suggestions=[{"text": "缩短开头"}, {"text": "补充对白"}],
    )
    previous = _analysis(stale, scores={"overall": 6.5}, metrics=compute_metrics(stale["content"]))
    async with app.state.sessionmaker() as db:
        db.add_all([_analysis(ready, summary="第一次分析"), latest, previous])
        await db.commit()
    edit = await client.patch(
        f"{base}/chapters/{stale['id']}", json={"content": "重新写过的正文。", "status": "done"},
    )
    assert edit.status_code == 200, edit.text
    task_id = await _queue_analysis(client, active)
    return base, [empty, live, ready, edit.json(), active], latest, previous, task_id


async def test_trend_contract_and_five_states_without_llm(client, trend_book, fake_llm):
    base, chapters, latest, previous, task_id = trend_book
    data = await _trends(client, base)
    assert len(fake_llm.calls) == 0
    assert set(data) == {"volumes", "unassigned_chapter_count", "summary", "items"}
    assert data["volumes"] == VOLUMES
    assert data["unassigned_chapter_count"] == 1
    assert data["summary"] == {
        "total_chapters": 5, "empty_chapters": 1, "analyzed_chapters": 1, "stale_chapters": 1,
        "analyzing_chapters": 1, "unanalyzed_chapters": 1, "pending_analyze_chapters": 2,
    }
    items = data["items"]
    assert [item["chapter_id"] for item in items] == [chapter["id"] for chapter in chapters]
    assert [(item["volume_no"], item["volume_title"]) for item in items] == [
        (2, "归途"), (None, ""), (1, "赴约"), (1, "另一卷名"), (2, "归途"),
    ]
    empty, live, ready, stale, active = items
    assert empty["is_empty"] and empty["status"] == "none"
    assert empty["metrics"] is empty["metrics_source"] is empty["scores"] is None
    assert not live["is_empty"] and live["status"] == "none"
    assert live["scores"] is live["analyzed_at"] is live["latest_analysis_id"] is None
    assert live["metrics_source"] == "live" and live["metrics"] == compute_metrics(chapters[1]["content"])
    assert live["hooks"] == [] and live["hook_count"] == 0 and live["strongest_hook"] is None
    assert ready == {
        "chapter_id": chapters[2]["id"], "chapter_no": 3, "title": "第3章", "chapter_status": "draft",
        "word_count": chapters[2]["word_count"], "volume_no": 1, "volume_title": "赴约", "is_empty": False,
        "status": "analyzed", "latest_analysis_id": latest.id, "analyzed_at": latest.created_at.isoformat(),
        "active_task_id": None,
        "scores": {"overall": 8.0, "pacing": 7.5, "engagement": 9.0, "coherence": 7.5},
        "metrics": latest.metrics, "metrics_source": "analysis",
        "hooks": latest.hooks, "hook_count": 3, "strongest_hook": latest.hooks[1],
        "conflict_level": 7, "conflict_types": ["人与人", "内心"], "emotion": latest.emotion,
        "summary": "故人追至渡口。", "suggestion_count": 2,
    }
    assert stale["status"] == "stale" and stale["latest_analysis_id"] == previous.id
    assert stale["chapter_status"] == "done" and stale["word_count"] == chapters[3]["word_count"]
    assert stale["scores"] == {"overall": 6.5, "pacing": None, "engagement": None, "coherence": None}
    assert stale["metrics_source"] == "analysis" and stale["metrics"] == previous.metrics
    assert stale["metrics"]["words"] != stale["word_count"]
    assert active["status"] == "analyzing" and active["active_task_id"] == task_id
    assert active["metrics_source"] == "live" and active["metrics"] == compute_metrics(chapters[4]["content"])


async def test_trend_filters_preserve_whole_book_volumes(client, trend_book):
    base, *_ = trend_book
    cases = [
        ({"volume_no": 1}, [3, 4], 1),
        ({"unassigned": True}, [2], 1),
        ({"from_chapter_no": 2, "to_chapter_no": 4}, [2, 3, 4], 2),
        ({"volume_no": 2, "to_chapter_no": 3}, [1], 0),
        ({"volume_no": 1, "from_chapter_no": 4}, [4], 1),
        ({"unassigned": True, "from_chapter_no": 3}, [], 0),
    ]
    for params, numbers, pending in cases:
        data = await _trends(client, base, **params)
        assert data["volumes"] == VOLUMES and data["unassigned_chapter_count"] == 1
        assert [item["chapter_no"] for item in data["items"]] == numbers, params
        assert data["summary"]["total_chapters"] == len(numbers)
        assert data["summary"]["pending_analyze_chapters"] == pending
        if not numbers:
            assert data["summary"] == EMPTY_SUMMARY


async def test_invalid_trend_filters(client):
    await register(client)
    url = "/api/v1/projects/999999/analysis/trends"
    for params, detail in [
        ({"volume_no": 1, "unassigned": True}, "分卷编号与未归卷筛选不能同时使用"),
        ({"from_chapter_no": 5, "to_chapter_no": 2}, "起始章号不能大于截止章号"),
    ]:
        response = await client.get(url, params=params)
        assert response.status_code == 422
        assert response.json()["detail"] == detail
    for name in ("volume_no", "from_chapter_no", "to_chapter_no"):
        response = await client.get(url, params={name: 0})
        assert response.status_code == 422 and name in response.json()["detail"]


async def test_trend_reads_are_batched_and_scoped_to_one_project(app, client):
    owner = await register(client)
    pid = (await create_project(client))["id"]
    other = (await create_project(client, title="另一本书"))["id"]
    async with app.state.sessionmaker() as db:
        foreign = Outline(project_id=other, title="他书大纲", volume_title="他书卷名")
        db.add(foreign)
        await db.flush()
        # 模拟旧数据中跨作品的错误关联，不能由此读取另一部作品的卷名或章节。
        db.add_all([Chapter(project_id=pid, outline_id=foreign.id), Chapter(project_id=other, outline_id=foreign.id)])
        await db.commit()

    async def read():
        statements = []

        def record(_conn, _cursor, statement, *_args):
            statements.append(statement.split()[0].upper())

        async with app.state.sessionmaker() as db:
            connection = (await db.connection()).sync_connection
            event.listen(connection, "before_cursor_execute", record)
            try:
                data = await project_trends(db, owner["id"], pid)
            finally:
                event.remove(connection, "before_cursor_execute", record)
        assert set(statements) == {"SELECT"}
        return data, len(statements)

    small, count = await read()
    assert small.volumes == [] and small.unassigned_chapter_count == 1
    assert len(small.items) == 1 and small.items[0].volume_title == ""
    async with app.state.sessionmaker() as db:
        db.add_all(Chapter(project_id=pid, chapter_no=no, content="正文", word_count=2) for no in range(2, 21))
        await db.commit()
    large, large_count = await read()
    assert len(large.items) == 20 and large_count == count


async def test_incomplete_analyses_and_cleared_chapter(app, client):
    await register(client)
    pid = (await create_project(client))["id"]
    base = f"/api/v1/projects/{pid}"
    chapter = await _chapter(client, pid, 1, "旧分析没有客观指标。")
    cleared = await _chapter(client, pid, 1, "后来被清空。")
    async with app.state.sessionmaker() as db:
        db.add_all([
            _analysis(
                chapter, scores=["旧格式"], metrics={}, suggestions={},
                hooks=[None, {"text": "  "}, {"text": " 低 ", "strength": 0},
                       {"text": "高", "strength": 11}, {"text": "未知", "strength": "?"}],
                conflict={"level": True, "types": ["内心", None, 2]}, emotion={"tone": "紧张", "end": 3},
            ),
            _analysis(
                cleared, scores={"overall": False, "pacing": "?"},
                metrics=compute_metrics(cleared["content"]), emotion=[], conflict=[],
            ),
        ])
        await db.commit()
    edit = await client.patch(f"{base}/chapters/{cleared['id']}", json={"content": " "})
    assert edit.status_code == 200, edit.text

    data = await _trends(client, base, from_chapter_no=1, to_chapter_no=1)
    first, second = data["items"]
    assert [first["chapter_id"], second["chapter_id"]] == [chapter["id"], cleared["id"]]
    assert first["scores"] is None and first["suggestion_count"] == 0
    assert first["metrics_source"] == "live" and first["metrics"] == compute_metrics(chapter["content"])
    assert first["hooks"] == [
        {"type": "其他", "text": "低", "strength": 1},
        {"type": "其他", "text": "高", "strength": 10},
        {"type": "其他", "text": "未知", "strength": 5},
    ]
    assert first["hook_count"] == 3 and first["strongest_hook"] == first["hooks"][1]
    assert first["conflict_level"] is None and first["conflict_types"] == ["内心"]
    assert first["emotion"] == {"tone": "紧张", "start": "", "middle": "", "end": "3"}
    assert second["is_empty"] is True and second["status"] == "stale"
    assert second["metrics"] is None and second["metrics_source"] is None
    assert second["emotion"] is None
    assert second["scores"] == {"overall": None, "pacing": None, "engagement": None, "coherence": None}
    assert data["summary"] == {
        **EMPTY_SUMMARY, "total_chapters": 2, "empty_chapters": 1, "analyzed_chapters": 1, "stale_chapters": 1,
    }


async def test_trend_access_and_private_active_task(
    app, client, make_client, system_admin, paused_task_dispatch, fake_llm,
):
    base, viewer, editor, stranger, users = await _collaborators(client, make_client)
    chapter = await _chapter(client, int(base.rsplit("/", 1)[-1]), 1)
    latest = _analysis(chapter, scores={"overall": 7})
    async with app.state.sessionmaker() as db:
        db.add(latest)
        await db.commit()
    task_id = await _queue_analysis(client, chapter)
    for actor, expected_task in [(client, task_id), (editor, None), (viewer, None)]:
        data = await _trends(actor, base)
        (item,) = data["items"]
        assert item["active_task_id"] == expected_task
        assert item["status"] == ("analyzing" if expected_task else "analyzed")
        assert item["latest_analysis_id"] == latest.id and item["scores"]["overall"] == 7
        assert data["summary"]["analyzing_chapters"] == int(expected_task is not None)
        assert data["summary"]["analyzed_chapters"] == int(expected_task is None)

    async def denied(actor):
        response = await actor.get(f"{base}/analysis/trends")
        assert response.status_code == 404 and response.json() == {"detail": "分析结果不存在"}

    await denied(stranger)
    role = await create_role(system_admin, "作品代管只读", ["projects.read"])
    await assign_roles(system_admin, users["stranger"]["id"], [role["id"]])
    assert (await stranger.get(base)).status_code == 200
    await denied(stranger)
    revoke = await client.delete(f"{base}/collaborators/{users['viewer']['id']}", params={"expected_revision": 2})
    assert revoke.status_code == 204, revoke.text
    await denied(viewer)
    assert len(fake_llm.calls) == 0


async def test_trends_recheck_editor_grant_after_read(client, make_client, paused_task_dispatch, monkeypatch):
    base, _, editor, _, users = await _collaborators(client, make_client)
    chapter = await _chapter(client, int(base.rsplit("/", 1)[-1]), 1)
    task_id = await _queue_analysis(editor, chapter)
    assert (await _trends(editor, base))["items"][0]["active_task_id"] == task_id
    original = rich_document_ai.analysis_fingerprints

    async def downgrade_after_read(db, chapters):
        fingerprints = await original(db, chapters)
        response = await client.patch(f"{base}/collaborators/{users['editor']['id']}", json={
            "expected_revision": 2, "role": "viewer",
        })
        assert response.status_code == 200, response.text
        return fingerprints

    monkeypatch.setattr(rich_document_ai, "analysis_fingerprints", downgrade_after_read)
    data = await _trends(editor, base)
    (item,) = data["items"]
    assert item["active_task_id"] is None and item["status"] == "none"
    assert data["summary"]["pending_analyze_chapters"] == 1


@pytest.mark.parametrize("filtered", [False, True], ids=["empty-book", "empty-selection"])
async def test_empty_trends_recheck_project_lifecycle(app, client, monkeypatch, filtered):
    await register(client)
    pid = (await create_project(client))["id"]
    base = f"/api/v1/projects/{pid}"
    params = {}
    if filtered:
        await _chapter(client, pid, 1)
        params = {"from_chapter_no": 2}
    assert await _trends(client, base, **params) == {
        "volumes": [], "unassigned_chapter_count": int(filtered), "summary": EMPTY_SUMMARY, "items": [],
    }
    original = rich_document_ai.analysis_fingerprints

    async def delete_after_read(db, chapters):
        fingerprints = await original(db, chapters)
        assert chapters == []
        # 在首轮权限校验后用独立事务改变作品生命周期，验证空结果也经过末次复验。
        async with app.state.sessionmaker() as writer:
            project = await writer.get(Project, pid)
            if filtered:
                project.deletion_started_at, project.deletion_token = project.created_at, "test-deletion-intent"
            else:
                project.deleted_at = project.created_at
            await writer.commit()
        return fingerprints

    monkeypatch.setattr(rich_document_ai, "analysis_fingerprints", delete_after_read)
    response = await client.get(f"{base}/analysis/trends", params=params)
    if filtered:
        assert response.status_code == 409 and response.json()["code"] == "project_deleting"
    else:
        assert response.status_code == 404 and response.json()["detail"] == "分析结果不存在"

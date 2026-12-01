"""短剧无限创作画布 0087 迁移与模型结构一致性、降级保护及快照恢复测试。"""

import asyncio
import sqlite3
import threading
import time
from contextlib import closing
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import CheckConstraint, UniqueConstraint, delete, inspect, text
from sqlalchemy.exc import IntegrityError

from app.models import Project, User
from app.plugins.drama import canvas_models as cm
from app.plugins.drama import models as m
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from tests.test_task_worker_migration import migration_db as migration_db

CANVAS_MODELS = (cm.DramaCanvas, cm.DramaCanvasNode, cm.DramaCanvasEdge, cm.DramaCanvasResult)
CANVAS_MODELS_0088 = (
    cm.DramaCanvas,
    cm.DramaCanvasGroup,
    cm.DramaCanvasNode,
    cm.DramaCanvasEdge,
    cm.DramaCanvasResult,
    cm.DramaCanvasWorkflow,
)
CANVAS_MODELS_0089 = (
    cm.DramaCanvas,
    cm.DramaCanvasGroup,
    cm.DramaCanvasNode,
    cm.DramaCanvasEdge,
    cm.DramaCanvasResult,
    cm.DramaCanvasWorkflow,
    cm.DramaCanvasExport,
)


async def test_drama_canvas_migration_roundtrip(migration_db, tmp_path):
    config, engine = migration_db
    await asyncio.to_thread(command.upgrade, config, "0087")

    def check_schema(connection):
        inspector = inspect(connection)
        for model_cls in CANVAS_MODELS:
            table = model_cls.__table__
            name = table.name
            expected_cols = {c.name: (c.type.compile(connection.dialect), c.nullable) for c in table.columns}
            expected_indexes = {i.name for i in table.indexes}
            expected_fks = {f.name: f.ondelete for f in table.foreign_key_constraints}
            expected_checks = {c.name for c in table.constraints if isinstance(c, CheckConstraint)}
            if name == "drama_canvases":
                expected_cols.pop("timeline", None)
            if name == "drama_canvas_edges":
                expected_cols.pop("role", None)
                expected_checks.discard("ck_drama_canvas_edges_role")
            if name == "drama_canvas_nodes":
                # 0088 新增的 group_id 列/索引/外键在 0087 中尚未存在
                expected_cols.pop("group_id", None)
                expected_indexes.discard("ix_drama_canvas_nodes_group_id")
                expected_fks.pop("fk_drama_canvas_nodes_group_id_drama_canvas_groups", None)
            assert {
                c["name"]: (c["type"].compile(connection.dialect), c["nullable"]) for c in inspector.get_columns(name)
            } == expected_cols
            assert inspector.get_pk_constraint(name)["constrained_columns"] == list(table.primary_key.columns.keys())
            assert {x["name"] for x in inspector.get_unique_constraints(name)} == {
                c.name for c in table.constraints if isinstance(c, UniqueConstraint)
            }
            assert {x["name"] for x in inspector.get_check_constraints(name)} == expected_checks
            assert {x["name"] for x in inspector.get_indexes(name) if not x.get("duplicates_constraint")} == (
                expected_indexes
            )
            assert {f["name"]: f["options"].get("ondelete") for f in inspector.get_foreign_keys(name)} == expected_fks

    node_a = str(uuid4())
    node_b = str(uuid4())
    async with engine.begin() as connection:
        await connection.run_sync(check_schema)
        await connection.execute(User.__table__.insert().values(id=1, username="canvas-author", password_hash="hash"))
        await connection.execute(Project.__table__.insert().values(id=1, user_id=1, title="画布作品"))
        await connection.execute(m.DramaSeries.__table__.insert().values(id=1, project_id=1, title="测试剧"))
        await connection.execute(text("INSERT INTO drama_canvases (id, series_id, name) VALUES (1, 1, '主画布')"))
        await connection.execute(
            cm.DramaCanvasNode.__table__.insert(),
            [
                {"id": node_a, "canvas_id": 1, "type": "text", "x": 10.0, "y": 20.0, "text": "雨夜街头"},
                {"id": node_b, "canvas_id": 1, "type": "text", "x": 200.0, "y": 40.0, "text": "扩写"},
            ],
        )
        await connection.execute(
            text("INSERT INTO drama_canvas_edges (canvas_id, source_id, target_id) VALUES (1, :s, :t)"),
            {"s": node_a, "t": node_b},
        )
        res = await connection.execute(
            cm.DramaCanvasResult.__table__.insert().values(
                node_id=node_b, kind="text", text="扩写结果", status="ready", source="generated"
            )
        )
        rid = res.inserted_primary_key[0]
        await connection.execute(
            cm.DramaCanvasNode.__table__.update()
            .where(cm.DramaCanvasNode.__table__.c.id == node_b)
            .values(current_result_id=rid)
        )

    # 自连与非法引用类型受约束拦截
    with pytest.raises(IntegrityError):
        async with engine.begin() as connection:
            await connection.execute(
                text("INSERT INTO drama_canvas_edges (canvas_id, source_id, target_id) VALUES (1, :s, :t)"),
                {"s": node_a, "t": node_a},
            )
    with pytest.raises(IntegrityError):
        async with engine.begin() as connection:
            await connection.execute(
                cm.DramaCanvasNode.__table__.insert().values(
                    id=str(uuid4()), canvas_id=1, type="text", ref_type="look", ref_id=1
                )
            )

    with pytest.raises(RuntimeError, match="仍有短剧画布"):
        await asyncio.to_thread(command.downgrade, config, "0086")

    if engine.dialect.name == "sqlite":
        snapshot = tmp_path / "drama-canvas.snapshot"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "restored.db") == "0087"
        with closing(sqlite3.connect(tmp_path / "restored.db")) as copy:
            assert copy.execute("SELECT name FROM drama_canvases").fetchall() == [("主画布",)]
            assert copy.execute("SELECT text FROM drama_canvas_results").fetchall() == [("扩写结果",)]
        with closing(sqlite3.connect(snapshot)) as conn:
            conn.execute("DROP TABLE drama_canvas_edges")
        with pytest.raises(ValueError, match="短剧画布表"):
            await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "incomplete.db")

    # 开启外键约束验证级联删除（含 current_result_id ↔ node_id 互相引用），清空后可安全降级到 0086
    async with engine.begin() as connection:
        if engine.dialect.name == "sqlite":
            await connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        await connection.execute(delete(cm.DramaCanvas))
    await asyncio.to_thread(command.downgrade, config, "0086")
    async with engine.connect() as connection:
        names = await connection.run_sync(lambda c: inspect(c).get_table_names())
        assert not ({"drama_canvases", "drama_canvas_nodes", "drama_canvas_edges", "drama_canvas_results"} & set(names))


async def test_drama_canvas_0088_migration_roundtrip(migration_db, tmp_path):
    config, engine = migration_db
    await asyncio.to_thread(command.upgrade, config, "0088")

    def check_schema(connection):
        inspector = inspect(connection)
        for model_cls in CANVAS_MODELS_0088:
            table = model_cls.__table__
            name = table.name
            expected_cols = {c.name: (c.type.compile(connection.dialect), c.nullable) for c in table.columns}
            expected_checks = {c.name for c in table.constraints if isinstance(c, CheckConstraint)}
            if name == "drama_canvases":
                expected_cols.pop("timeline", None)
            if name == "drama_canvas_edges":
                expected_cols.pop("role", None)
                expected_checks.discard("ck_drama_canvas_edges_role")
            assert {
                c["name"]: (c["type"].compile(connection.dialect), c["nullable"]) for c in inspector.get_columns(name)
            } == expected_cols
            assert inspector.get_pk_constraint(name)["constrained_columns"] == list(table.primary_key.columns.keys())
            assert {x["name"] for x in inspector.get_unique_constraints(name)} == {
                c.name for c in table.constraints if isinstance(c, UniqueConstraint)
            }
            assert {x["name"] for x in inspector.get_check_constraints(name)} == expected_checks
            assert {x["name"] for x in inspector.get_indexes(name) if not x.get("duplicates_constraint")} == {
                i.name for i in table.indexes
            }
            assert {f["name"]: f["options"].get("ondelete") for f in inspector.get_foreign_keys(name)} == {
                f.name: f.ondelete for f in table.foreign_key_constraints
            }

    gid = str(uuid4())
    nid = str(uuid4())
    async with engine.begin() as connection:
        await connection.run_sync(check_schema)
        await connection.execute(User.__table__.insert().values(id=1, username="group-author", password_hash="hash"))
        await connection.execute(Project.__table__.insert().values(id=1, user_id=1, title="分组作品"))
        await connection.execute(m.DramaSeries.__table__.insert().values(id=1, project_id=1, title="分组剧"))
        await connection.execute(text("INSERT INTO drama_canvases (id, series_id, name) VALUES (1, 1, '分组画布')"))
        await connection.execute(
            cm.DramaCanvasGroup.__table__.insert().values(
                id=gid, canvas_id=1, title="主镜头组", color="blue", x=10.0, y=20.0, width=480.0, height=320.0
            )
        )
        await connection.execute(
            cm.DramaCanvasNode.__table__.insert().values(
                id=nid, canvas_id=1, group_id=gid, type="text", x=30.0, y=60.0, text="组内提示词"
            )
        )
        await connection.execute(
            cm.DramaCanvasWorkflow.__table__.insert().values(
                owner_id=1, name="文生图模板", description="测试", graph={"nodes": [], "edges": [], "groups": []}
            )
        )

    # 非法分组颜色与非正尺寸受约束拦截
    with pytest.raises(IntegrityError):
        async with engine.begin() as connection:
            await connection.execute(
                cm.DramaCanvasGroup.__table__.insert().values(
                    id=str(uuid4()), canvas_id=1, title="非法色", color="neon", x=0, y=0, width=100, height=100
                )
            )
    with pytest.raises(IntegrityError):
        async with engine.begin() as connection:
            await connection.execute(
                cm.DramaCanvasGroup.__table__.insert().values(
                    id=str(uuid4()), canvas_id=1, title="零宽", color="default", x=0, y=0, width=0, height=100
                )
            )

    # 有分组或工作流数据时拒绝有损降级
    with pytest.raises(RuntimeError, match="分组或工作流"):
        await asyncio.to_thread(command.downgrade, config, "0087")

    if engine.dialect.name == "sqlite":
        snapshot = tmp_path / "drama-canvas-0088.snapshot"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "restored-0088.db") == "0088"
        with closing(sqlite3.connect(tmp_path / "restored-0088.db")) as copy:
            assert copy.execute("SELECT title, color FROM drama_canvas_groups").fetchall() == [("主镜头组", "blue")]
            assert copy.execute("SELECT name FROM drama_canvas_workflows").fetchall() == [("文生图模板",)]
        with closing(sqlite3.connect(snapshot)) as conn:
            conn.execute("DROP TABLE drama_canvas_workflows")
        with pytest.raises(ValueError, match="分组或工作流"):
            await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "bad-0088.db")

    # 删分组时节点 group_id SET NULL 保留节点；清空后可安全降级到 0087
    async with engine.begin() as connection:
        if engine.dialect.name == "sqlite":
            await connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        await connection.execute(delete(cm.DramaCanvasGroup))
        await connection.execute(delete(cm.DramaCanvasWorkflow))
        node_group = (
            await connection.execute(
                cm.DramaCanvasNode.__table__.select().where(cm.DramaCanvasNode.__table__.c.id == nid)
            )
        ).first()
        assert node_group is not None and node_group.group_id is None

    await asyncio.to_thread(command.downgrade, config, "0087")
    async with engine.connect() as connection:
        names = await connection.run_sync(lambda c: inspect(c).get_table_names())
        assert "drama_canvas_groups" not in names
        assert "drama_canvas_workflows" not in names
        node_cols = await connection.run_sync(
            lambda c: {col["name"] for col in inspect(c).get_columns("drama_canvas_nodes")}
        )
        assert "group_id" not in node_cols


async def test_drama_canvas_0089_migration_roundtrip(migration_db, tmp_path):
    config, engine = migration_db
    await asyncio.to_thread(command.upgrade, config, "0089")

    def check_schema(connection):
        inspector = inspect(connection)
        for model_cls in CANVAS_MODELS_0089:
            table = model_cls.__table__
            name = table.name
            assert {
                c["name"]: (c["type"].compile(connection.dialect), c["nullable"]) for c in inspector.get_columns(name)
            } == {c.name: (c.type.compile(connection.dialect), c.nullable) for c in table.columns}
            assert inspector.get_pk_constraint(name)["constrained_columns"] == list(table.primary_key.columns.keys())
            assert {x["name"] for x in inspector.get_unique_constraints(name)} == {
                c.name for c in table.constraints if isinstance(c, UniqueConstraint)
            }
            assert {x["name"] for x in inspector.get_check_constraints(name)} == {
                c.name for c in table.constraints if isinstance(c, CheckConstraint)
            }
            assert {x["name"] for x in inspector.get_indexes(name) if not x.get("duplicates_constraint")} == {
                i.name for i in table.indexes
            }
            assert {f["name"]: f["options"].get("ondelete") for f in inspector.get_foreign_keys(name)} == {
                f.name: f.ondelete for f in table.foreign_key_constraints
            }

    img_id = str(uuid4())
    vid_id = str(uuid4())
    script_id = str(uuid4())
    audio_id = str(uuid4())
    async with engine.begin() as connection:
        await connection.run_sync(check_schema)
        await connection.execute(User.__table__.insert().values(id=1, username="m1-author", password_hash="hash"))
        await connection.execute(Project.__table__.insert().values(id=1, user_id=1, title="LibTV作品"))
        await connection.execute(m.DramaSeries.__table__.insert().values(id=1, project_id=1, title="测试剧"))
        await connection.execute(
            cm.DramaCanvas.__table__.insert().values(id=1, series_id=1, name="主画布", timeline={"clips": []})
        )
        await connection.execute(
            cm.DramaCanvasNode.__table__.insert(),
            [
                {"id": img_id, "canvas_id": 1, "type": "image", "x": 0.0, "y": 0.0},
                {"id": vid_id, "canvas_id": 1, "type": "video", "x": 300.0, "y": 0.0},
                {"id": script_id, "canvas_id": 1, "type": "script", "x": 0.0, "y": 200.0},
                {"id": audio_id, "canvas_id": 1, "type": "audio", "x": 300.0, "y": 200.0},
            ],
        )
        await connection.execute(
            cm.DramaCanvasEdge.__table__.insert().values(
                canvas_id=1, source_id=img_id, target_id=vid_id, role="first_frame"
            )
        )
        await connection.execute(
            cm.DramaCanvasResult.__table__.insert().values(
                node_id=script_id, kind="script", text="分镜1", status="ready", source="generated"
            )
        )
        await connection.execute(
            cm.DramaCanvasExport.__table__.insert().values(
                canvas_id=1, status="pending", params={"clips": []}
            )
        )

    with pytest.raises(IntegrityError):
        async with engine.begin() as connection:
            await connection.execute(
                cm.DramaCanvasEdge.__table__.insert().values(
                    canvas_id=1, source_id=script_id, target_id=vid_id, role="invalid_role"
                )
            )

    with pytest.raises(RuntimeError, match="成片导出"):
        await asyncio.to_thread(command.downgrade, config, "0088")

    if engine.dialect.name == "sqlite":
        snapshot = tmp_path / "drama-canvas-0089.snapshot"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "restored-0089.db") == "0089"
        with closing(sqlite3.connect(snapshot)) as conn:
            conn.execute("DROP TABLE drama_canvas_exports")
        with pytest.raises(ValueError, match="成片导出表"):
            await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "bad-0089.db")

    async with engine.begin() as connection:
        if engine.dialect.name == "sqlite":
            await connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        await connection.execute(delete(cm.DramaCanvasExport))
        await connection.execute(delete(cm.DramaCanvasEdge))
        await connection.execute(delete(cm.DramaCanvasResult))
        await connection.execute(delete(cm.DramaCanvasNode))

    await asyncio.to_thread(command.downgrade, config, "0088")
    async with engine.connect() as connection:
        names = await connection.run_sync(lambda c: inspect(c).get_table_names())
        assert "drama_canvas_exports" not in names
        edge_cols = await connection.run_sync(
            lambda c: {col["name"] for col in inspect(c).get_columns("drama_canvas_edges")}
        )
        assert "role" not in edge_cols


async def test_drama_canvas_0090_migration_roundtrip(migration_db, tmp_path):
    """重建节点表保留历史 DAG；新 CHECK、两类降级守护和快照恢复均生效。"""
    config, engine = migration_db
    await asyncio.to_thread(command.upgrade, config, "0089")
    source_id, target_id, note_id = (str(uuid4()) for _ in range(3))
    async with engine.begin() as db:
        if engine.dialect.name == "sqlite":
            await db.exec_driver_sql("PRAGMA foreign_keys=ON")
        await db.execute(User.__table__.insert().values(id=1, username="review-author", password_hash="hash"))
        await db.execute(Project.__table__.insert().values(id=1, user_id=1, title="审片作品"))
        await db.execute(m.DramaSeries.__table__.insert().values(id=1, project_id=1, title="审片剧"))
        await db.execute(cm.DramaCanvas.__table__.insert().values(id=1, series_id=1, name="审片画布"))
        await db.execute(
            cm.DramaCanvasNode.__table__.insert(),
            [
                {"id": source_id, "canvas_id": 1, "type": "text", "text": "已有上游"},
                {"id": target_id, "canvas_id": 1, "type": "text", "text": "已有下游"},
            ],
        )
        result = await db.execute(
            cm.DramaCanvasResult.__table__.insert().values(
                node_id=target_id, kind="text", text="已有结果", status="ready"
            )
        )
        result_id = result.inserted_primary_key[0]
        await db.execute(
            cm.DramaCanvasNode.__table__.update()
            .where(cm.DramaCanvasNode.id == target_id).values(current_result_id=result_id)
        )
        await db.execute(
            cm.DramaCanvasEdge.__table__.insert().values(canvas_id=1, source_id=source_id, target_id=target_id)
        )

    await asyncio.to_thread(command.upgrade, config, "0090")

    def check_schema(connection):
        inspector = inspect(connection)
        for model in (*CANVAS_MODELS_0089, cm.DramaCanvasComment):
            table = model.__table__
            name = table.name
            assert {
                c["name"]: (c["type"].compile(connection.dialect), c["nullable"])
                for c in inspector.get_columns(name)
            } == {c.name: (c.type.compile(connection.dialect), c.nullable) for c in table.columns}
            assert inspector.get_pk_constraint(name)["constrained_columns"] == list(table.primary_key.columns.keys())
            assert {c["name"] for c in inspector.get_check_constraints(name)} == {
                c.name for c in table.constraints if isinstance(c, CheckConstraint)
            }
            assert {c["name"] for c in inspector.get_unique_constraints(name)} == {
                c.name for c in table.constraints if isinstance(c, UniqueConstraint)
            }
            assert {i["name"] for i in inspector.get_indexes(name) if not i.get("duplicates_constraint")} == {
                i.name for i in table.indexes
            }
            assert {f["name"]: f["options"].get("ondelete") for f in inspector.get_foreign_keys(name)} == {
                f.name: f.ondelete for f in table.foreign_key_constraints
            }

    async with engine.begin() as db:
        await db.run_sync(check_schema)
        assert await db.scalar(text("SELECT current_result_id FROM drama_canvas_nodes WHERE id=:id"),
                               {"id": target_id}) == result_id
        assert await db.scalar(text("SELECT count(*) FROM drama_canvas_edges")) == 1
        assert await db.scalar(text("SELECT text FROM drama_canvas_results WHERE id=:id"),
                               {"id": result_id}) == "已有结果"
        if engine.dialect.name == "sqlite":
            assert (await db.exec_driver_sql("PRAGMA foreign_key_check")).all() == []
        await db.execute(
            cm.DramaCanvasNode.__table__.insert().values(
                id=note_id, canvas_id=1, type="note", text="导演便签", settings={"title": "镜头", "color": "amber"}
            )
        )
        await db.execute(
            cm.DramaCanvasComment.__table__.insert().values(
                id=1, canvas_id=1, target_type="canvas", anchor_x=12.5, anchor_y=-8,
                body="画布批注", author_id=1, author_name="审片人", operation_id=str(uuid4())
            )
        )
        await db.execute(
            cm.DramaCanvasComment.__table__.insert().values(
                id=2, canvas_id=1, node_id=target_id, result_id=result_id, result_id_snapshot=result_id,
                target_type="node", body="已解决", author_id=1, author_name="审片人", resolved=True,
                resolved_by_id=1, resolved_by_name="导演"
            )
        )
        await db.execute(
            cm.DramaCanvasComment.__table__.insert().values(
                id=3, canvas_id=1, parent_id=1, target_type="canvas", body="回复", author_name="审片人"
            )
        )

    # 每个新增 CHECK 都单独证明会拒绝非法资料，而非仅比较约束名称。
    invalid_comments = [
        {"target_type": "other"},
        {"target_type": "node", "node_id": target_id, "anchor_x": 0.5},
        {"target_type": "node", "node_id": target_id, "timecode_ms": -1},
        {"target_type": "node", "node_id": target_id, "timecode_ms": 3600001},
        {"target_type": "canvas"},
        {"target_type": "canvas", "node_id": target_id, "anchor_x": 0, "anchor_y": 0},
        {"target_type": "node"},
        {"id": 30, "parent_id": 30, "target_type": "node", "node_id": target_id},
        {"parent_id": 1, "target_type": "canvas", "resolved": True},
        {"parent_id": 1, "target_type": "canvas", "anchor_x": 0, "anchor_y": 0},
        {"parent_id": 1, "target_type": "canvas", "timecode_ms": 1},
    ]
    for payload in invalid_comments:
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(
                    cm.DramaCanvasComment.__table__.insert().values(
                        **{"canvas_id": 1, "body": "无效", "author_name": "审片人", **payload}
                    )
                )
    with pytest.raises(IntegrityError):
        async with engine.begin() as db:
            await db.execute(
                cm.DramaCanvasResult.__table__.insert().values(node_id=note_id, kind="note", status="ready")
            )

    with pytest.raises(RuntimeError, match="审片批注"):
        await asyncio.to_thread(command.downgrade, config, "0089")

    if engine.dialect.name == "sqlite":
        snapshot = tmp_path / "drama-canvas-0090.snapshot"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        restored = tmp_path / "restored-0090.db"
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, restored) == "0090"
        with closing(sqlite3.connect(restored)) as copy:
            assert copy.execute("SELECT text FROM drama_canvas_nodes WHERE type='note'").fetchall() == [("导演便签",)]
            assert copy.execute("SELECT body, parent_id FROM drama_canvas_comments ORDER BY id").fetchall() == [
                ("画布批注", None), ("已解决", None), ("回复", 1)
            ]
            assert copy.execute("PRAGMA foreign_key_check").fetchall() == []
        # 两份独立损坏快照分别覆盖缺表与缺必需列。
        missing_table = tmp_path / "missing-comments.snapshot"
        missing_column = tmp_path / "missing-comment-column.snapshot"
        missing_table.write_bytes(snapshot.read_bytes())
        missing_column.write_bytes(snapshot.read_bytes())
        with closing(sqlite3.connect(missing_table)) as db:
            db.execute("DROP TABLE drama_canvas_comments")
            db.commit()
        with pytest.raises(ValueError, match="审片批注表和迁移版本"):
            await asyncio.to_thread(restore_sqlite_snapshot, missing_table, tmp_path / "bad-table.db")
        with closing(sqlite3.connect(missing_column)) as db:
            db.execute("ALTER TABLE drama_canvas_comments DROP COLUMN body")
            db.commit()
        with pytest.raises(ValueError, match="审片批注表不完整"):
            await asyncio.to_thread(restore_sqlite_snapshot, missing_column, tmp_path / "bad-column.db")

    async with engine.begin() as db:
        await db.execute(delete(cm.DramaCanvasComment).where(cm.DramaCanvasComment.parent_id.is_not(None)))
        await db.execute(delete(cm.DramaCanvasComment))
    with pytest.raises(RuntimeError, match="便签节点"):
        await asyncio.to_thread(command.downgrade, config, "0089")
    async with engine.begin() as db:
        await db.execute(delete(cm.DramaCanvasNode).where(cm.DramaCanvasNode.id == note_id))
    await asyncio.to_thread(command.downgrade, config, "0089")
    async with engine.connect() as db:
        assert not await db.run_sync(lambda c: inspect(c).has_table("drama_canvas_comments"))
        assert await db.scalar(text("SELECT count(*) FROM drama_canvas_nodes")) == 2
        assert await db.scalar(text("SELECT count(*) FROM drama_canvas_edges")) == 1
        assert await db.scalar(text("SELECT current_result_id FROM drama_canvas_nodes WHERE id=:id"),
                               {"id": target_id}) == result_id
    with pytest.raises(IntegrityError):
        async with engine.begin() as db:
            await db.execute(cm.DramaCanvasNode.__table__.insert().values(id=str(uuid4()), canvas_id=1, type="note"))

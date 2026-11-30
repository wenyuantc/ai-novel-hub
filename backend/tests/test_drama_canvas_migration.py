"""短剧无限创作画布 0087 迁移与模型结构一致性、降级保护及快照恢复测试。"""

import asyncio
import sqlite3
import threading
import time
from contextlib import closing
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import CheckConstraint, UniqueConstraint, delete, inspect
from sqlalchemy.exc import IntegrityError

from app.models import Project, User
from app.plugins.drama import canvas_models as cm
from app.plugins.drama import models as m
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from tests.test_task_worker_migration import migration_db as migration_db

CANVAS_MODELS = (cm.DramaCanvas, cm.DramaCanvasNode, cm.DramaCanvasEdge, cm.DramaCanvasResult)


async def test_drama_canvas_migration_roundtrip(migration_db, tmp_path):
    config, engine = migration_db
    await asyncio.to_thread(command.upgrade, config, "0087")

    def check_schema(connection):
        inspector = inspect(connection)
        for model_cls in CANVAS_MODELS:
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

    node_a = str(uuid4())
    node_b = str(uuid4())
    async with engine.begin() as connection:
        await connection.run_sync(check_schema)
        await connection.execute(User.__table__.insert().values(id=1, username="canvas-author", password_hash="hash"))
        await connection.execute(Project.__table__.insert().values(id=1, user_id=1, title="画布作品"))
        await connection.execute(m.DramaSeries.__table__.insert().values(id=1, project_id=1, title="测试剧"))
        await connection.execute(cm.DramaCanvas.__table__.insert().values(id=1, series_id=1, name="主画布"))
        await connection.execute(
            cm.DramaCanvasNode.__table__.insert(),
            [
                {"id": node_a, "canvas_id": 1, "type": "text", "x": 10.0, "y": 20.0, "text": "雨夜街头"},
                {"id": node_b, "canvas_id": 1, "type": "text", "x": 200.0, "y": 40.0, "text": "扩写"},
            ],
        )
        await connection.execute(
            cm.DramaCanvasEdge.__table__.insert().values(canvas_id=1, source_id=node_a, target_id=node_b)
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
                cm.DramaCanvasEdge.__table__.insert().values(canvas_id=1, source_id=node_a, target_id=node_a)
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

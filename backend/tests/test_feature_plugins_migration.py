import asyncio
import json
import sqlite3
import threading
import time
from contextlib import closing
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import delete, inspect, select, text

from app.models import AdminAuditLog, AuthorizationState, Role, Task
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import restore_sqlite_snapshot
from tests.test_task_worker_migration import migration_db as migration_db


async def test_feature_plugin_schema_and_role_roundtrip(migration_db):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0079")
    super_permissions = select(Role.permissions).where(Role.system_key == "super_admin")
    async with engine.connect() as db:
        before = await db.scalar(super_permissions)
        revision = await db.scalar(select(AuthorizationState.revision))
    await asyncio.to_thread(command.upgrade, cfg, "0080")
    async with engine.connect() as db:
        columns = await db.run_sync(lambda connection: inspect(connection).get_columns("feature_plugin_states"))
        assert {column["name"] for column in columns} == {
            "plugin_id",
            "enabled",
            "revision",
            "updated_at",
            "last_operation_id",
        }
        expected = before.copy()
        start = expected.index("settings.read")
        expected[start:start] = ["plugins.read", "plugins.update"]
        assert await db.scalar(super_permissions) == expected
        assert await db.scalar(select(AuthorizationState.revision)) == revision + 1
    await asyncio.to_thread(command.downgrade, cfg, "0079")
    async with engine.connect() as db:
        assert not await db.run_sync(lambda connection: inspect(connection).has_table("feature_plugin_states"))
        assert await db.scalar(super_permissions) == before


async def test_downgrade_refuses_plugin_authorization_or_audit_history(migration_db, tmp_path):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0080")
    async with engine.begin() as db:
        await db.execute(Role.__table__.insert().values(name="委派角色", permissions=["plugins.read"]))
    with pytest.raises(RuntimeError, match="仍有角色"):
        await asyncio.to_thread(command.downgrade, cfg, "0079")
    async with engine.begin() as db:
        await db.execute(delete(Role).where(Role.name == "委派角色"))
    for action, target, summary, error in (
        ("role.update", "role", {"rbac_change": {"permissions_before": ["plugins.read"]}}, "授权审计"),
        ("task.cancel_request", "task", {"task_kind": "sample.render"}, "任务取消审计"),
        ("feature_plugin.enable", "feature_plugin", {}, "管理操作日志"),
    ):
        async with engine.begin() as db:
            await db.execute(
                AdminAuditLog.__table__.insert().values(
                    operation_id=str(uuid4()),
                    action=action,
                    target_type=target,
                    actor_username="管理员",
                    result="success",
                    summary=summary,
                )
            )
        with pytest.raises(RuntimeError, match=error):
            await asyncio.to_thread(command.downgrade, cfg, "0079")
        async with engine.begin() as db:
            assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0080"
            assert await db.scalar(select(AdminAuditLog.action)) == action
            await db.execute(delete(AdminAuditLog))
    async with engine.begin() as db:
        await db.execute(
            text(
                "INSERT INTO feature_plugin_states (plugin_id,enabled,revision,updated_at) "
                "VALUES ('sample', false, 3, CURRENT_TIMESTAMP)"
            )
        )
    if engine.dialect.name == "sqlite":
        snapshot, restored = tmp_path / "snapshot", tmp_path / "restored.db"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event()
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, restored) == "0080"
        with closing(sqlite3.connect(restored)) as copy:
            assert copy.execute("SELECT plugin_id, enabled, revision FROM feature_plugin_states").fetchall() == [
                ("sample", 0, 3),
            ]
    with pytest.raises(RuntimeError, match="状态或修订"):
        await asyncio.to_thread(command.downgrade, cfg, "0079")
    async with engine.begin() as db:
        await db.execute(text("DELETE FROM feature_plugin_states"))
        uid = await db.scalar(text("INSERT INTO users(username,password_hash) VALUES ('tester','unused') RETURNING id"))
        await db.execute(
            Task.__table__.insert().values(user_id=uid, kind="sample.render", status="cancelled", input={})
        )
    with pytest.raises(RuntimeError, match="任务类型"):
        await asyncio.to_thread(command.downgrade, cfg, "0079")


async def test_plugin_settings_0091_roundtrip_preserves_shots_and_native_snapshot(migration_db, tmp_path):
    from sqlalchemy.exc import IntegrityError

    from app.models import FeaturePluginSetting
    from tests.test_drama_transfer import _seed_native

    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0090")
    async with engine.begin() as db:
        await _seed_native(db)
        await db.execute(text("INSERT INTO drama_props (id,series_id,name) VALUES (1,1,'道具')"))
        await db.execute(text("INSERT INTO drama_shot_props (shot_id,prop_id) VALUES (1,1)"))
        if engine.dialect.name == "sqlite":
            # 重建不能重用已经分配又删除的分镜 ID。
            await db.execute(text("INSERT INTO drama_shots (id,episode_id,position,title) VALUES (99,1,2048,'删除')"))
            await db.execute(text("DELETE FROM drama_shots WHERE id=99"))
    await asyncio.to_thread(command.upgrade, cfg, "0091")
    async with engine.begin() as db:
        columns = await db.run_sync(lambda connection: inspect(connection).get_columns("feature_plugin_settings"))
        assert {column["name"] for column in columns} == set(FeaturePluginSetting.__table__.columns.keys())
        assert {column["name"] for column in columns if column["nullable"]} == {"last_operation_id"}
        assert (await db.run_sync(lambda connection: inspect(connection).get_pk_constraint(
            "feature_plugin_settings",
        )))["constrained_columns"] == ["plugin_id"]
        assert await db.run_sync(lambda connection: inspect(connection).get_foreign_keys(
            "feature_plugin_settings",
        )) == []
        checks = await db.run_sync(lambda connection: inspect(connection).get_check_constraints(
            "feature_plugin_settings",
        ))
        assert {check["name"] for check in checks} == {"ck_feature_plugin_settings_positive_revision"}
        assert await db.scalar(text("SELECT COUNT(*) FROM drama_shot_props")) == 1
        assert await db.scalar(text("SELECT video_prompt FROM drama_shots WHERE id=1")) == "街景"
        if engine.dialect.name == "sqlite":
            assert await db.scalar(text("SELECT seq FROM sqlite_sequence WHERE name='drama_shots'")) == 99
        await db.execute(text("UPDATE drama_shots SET duration_seconds=300 WHERE id=1"))
    with pytest.raises(RuntimeError, match="旧版本时长范围"):
        await asyncio.to_thread(command.downgrade, cfg, "0090")
    async with engine.begin() as db:
        assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0091"
        assert await db.scalar(text("SELECT duration_seconds FROM drama_shots WHERE id=1")) == 300
        await db.execute(text("UPDATE drama_shots SET duration_seconds=1 WHERE id=1"))
    for duration in (0, 301):
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(text("UPDATE drama_shots SET duration_seconds=:duration WHERE id=1"), {
                    "duration": duration,
                })
    with pytest.raises(IntegrityError):
        async with engine.begin() as db:
            await db.execute(FeaturePluginSetting.__table__.insert().values(
                plugin_id="example", values={}, revision=0, updated_at=datetime.now(UTC),
            ))
    async with engine.begin() as db:
        await db.execute(text("UPDATE drama_shots SET duration_seconds=5 WHERE id=1"))
    if engine.dialect.name == "sqlite":
        from app.services.backups.sqlite_restore import _snapshot_revision

        async with engine.begin() as db:
            await db.execute(FeaturePluginSetting.__table__.insert().values(
                plugin_id="example", values={"max_canvases": 12}, revision=3, updated_at=datetime.now(UTC),
                last_operation_id=str(uuid4()),
            ))
        snapshot = tmp_path / "plugin-settings.snapshot"
        await asyncio.to_thread(
            snapshot_database, str(engine.url), snapshot, deadline=time.monotonic() + 60, stop_event=threading.Event(),
        )
        assert await asyncio.to_thread(restore_sqlite_snapshot, snapshot, tmp_path / "settings-restored.db") == "0091"
        with closing(sqlite3.connect(tmp_path / "settings-restored.db")) as copy:
            saved = copy.execute('SELECT "values",revision FROM feature_plugin_settings').fetchone()
            assert json.loads(saved[0]) == {"max_canvases": 12} and saved[1] == 3
        with closing(sqlite3.connect(snapshot)) as copy:
            copy.execute("UPDATE alembic_version SET version_num='0090'")
            copy.commit()
        with pytest.raises(ValueError, match="插件设置表与迁移版本不一致"):
            _snapshot_revision(snapshot)
        with closing(sqlite3.connect(snapshot)) as copy:
            copy.execute("UPDATE alembic_version SET version_num='0091'")
            copy.execute("ALTER TABLE feature_plugin_settings DROP COLUMN last_operation_id")
            copy.commit()
        with pytest.raises(ValueError, match="插件设置表不完整"):
            _snapshot_revision(snapshot)
        with closing(sqlite3.connect(snapshot)) as copy:
            copy.execute("DROP TABLE feature_plugin_settings")
            copy.commit()
        with pytest.raises(ValueError, match="插件设置表与迁移版本不一致"):
            _snapshot_revision(snapshot)
        async with engine.begin() as db:
            await db.execute(delete(FeaturePluginSetting))
    await asyncio.to_thread(command.downgrade, cfg, "0090")
    async with engine.connect() as db:
        assert not await db.run_sync(lambda connection: inspect(connection).has_table("feature_plugin_settings"))
        assert await db.scalar(text("SELECT COUNT(*) FROM drama_shot_props")) == 1
    with pytest.raises(IntegrityError):
        async with engine.begin() as db:
            await db.execute(text("UPDATE drama_shots SET duration_seconds=31 WHERE id=1"))


async def test_plugin_settings_0091_downgrade_refuses_saved_values_or_audit(migration_db):
    from app.models import FeaturePluginSetting

    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0091")
    async with engine.begin() as db:
        await db.execute(FeaturePluginSetting.__table__.insert().values(
            plugin_id="example", values={}, revision=1, updated_at=datetime.now(UTC),
        ))
    with pytest.raises(RuntimeError, match="插件设置数据或操作日志"):
        await asyncio.to_thread(command.downgrade, cfg, "0090")
    async with engine.begin() as db:
        assert await db.scalar(select(FeaturePluginSetting.revision)) == 1
        await db.execute(delete(FeaturePluginSetting))
        await db.execute(AdminAuditLog.__table__.insert().values(
            operation_id=str(uuid4()), action="feature_plugin.settings_update", target_type="feature_plugin",
            actor_username="管理员", result="success", summary={},
        ))
    with pytest.raises(RuntimeError, match="插件设置数据或操作日志"):
        await asyncio.to_thread(command.downgrade, cfg, "0090")
    async with engine.begin() as db:
        assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0091"
        assert await db.scalar(select(AdminAuditLog.action)) == "feature_plugin.settings_update"
        await db.execute(delete(AdminAuditLog))
    await asyncio.to_thread(command.downgrade, cfg, "0090")

"""社区插件 0092 结构、无损降级保护与整库快照校验。"""

import asyncio
import io
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import delete, event, inspect, select, text
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.exc import IntegrityError
from sqlalchemy.schema import CreateIndex

from app.models import AdminAuditLog, Project
from app.services.backups.database import snapshot_database
from app.services.backups.sqlite_restore import _snapshot_revision
from tests.test_task_worker_migration import migration_db as migration_db

TABLE_COLUMNS = {
    "community_plugin_sources": {
        "id", "name", "repo", "branch", "index_path", "token_encrypted", "enabled", "cached_index",
        "last_synced_at", "last_error", "revision", "created_at", "updated_at",
    },
    "community_plugins": {
        "plugin_id", "name", "description", "version", "author", "homepage", "source_id", "github_repo",
        "github_ref", "resolved_sha", "package_sha256", "token_encrypted", "manifest_json", "storage_relpath",
        "enabled", "revision", "installed_by_id", "installed_at", "updated_at", "last_operation_id",
    },
    "community_plugin_kv": {
        "id", "plugin_id", "scope", "project_id", "user_id", "key", "value_json", "size_bytes", "updated_at",
    },
}


@pytest.fixture
async def community_db(migration_db):
    cfg, engine = migration_db

    def enable_foreign_keys(connection, _record):
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    if engine.dialect.name == "sqlite":
        event.listen(engine.sync_engine, "connect", enable_foreign_keys)
    try:
        yield cfg, engine
    finally:
        if engine.dialect.name == "sqlite":
            event.remove(engine.sync_engine, "connect", enable_foreign_keys)


def _plugin_values(**changes):
    return {
        "plugin_id": "example", "name": "示例插件", "description": "社区插件", "version": "1.0.0",
        "github_repo": "author/example", "github_ref": "main", "package_sha256": "a" * 64,
        "manifest_json": {}, "storage_relpath": "example/1.0.0-aaaaaaaaaaaa", "revision": 1,
        **changes,
    }


def _kv_values(**changes):
    return {
        "plugin_id": "example", "scope": "project", "project_id": 1, "user_id": None, "key": "preferences",
        "value_json": {"theme": "dark"}, "size_bytes": 16, "updated_at": datetime.now(UTC), **changes,
    }


async def _seed_owner(db):
    await db.execute(text("INSERT INTO users(id,username,password_hash) VALUES (1,'author','unused')"))
    await db.execute(text("INSERT INTO users(id,username,password_hash) VALUES (2,'reader','unused')"))
    await db.execute(Project.__table__.insert(), [
        {"id": 1, "user_id": 1, "title": "作品一"}, {"id": 2, "user_id": 1, "title": "作品二"},
    ])


async def test_0092_upgrade_schema_defaults_and_empty_downgrade(community_db):
    from app.models import CommunityPlugin, CommunityPluginKv, CommunityPluginSource

    cfg, engine = community_db
    await asyncio.to_thread(command.upgrade, cfg, "0091")
    await asyncio.to_thread(command.upgrade, cfg, "0092")
    async with engine.begin() as db:
        for model in (CommunityPluginSource, CommunityPlugin, CommunityPluginKv):
            table = model.__table__
            columns = await db.run_sync(lambda connection, table=table: inspect(connection).get_columns(table.name))
            assert {column["name"] for column in columns} == TABLE_COLUMNS[table.name]
            for column in columns:
                expected = table.c[column["name"]]
                assert column["nullable"] == expected.nullable
                assert column["type"].compile(db.dialect) == expected.type.compile(db.dialect)
        unique = await db.run_sync(lambda connection: inspect(connection).get_unique_constraints(
            "community_plugin_sources",
        ))
        assert [(item["name"], item["column_names"]) for item in unique] == [
            ("uq_community_plugin_sources_target", ["repo", "branch", "index_path"]),
        ]
        indexes = await db.run_sync(lambda connection: inspect(connection).get_indexes("community_plugin_kv"))
        assert {item["name"] for item in indexes if item["unique"]} == {
            "uq_community_plugin_kv_project", "uq_community_plugin_kv_user",
        }
        foreign_keys = await db.run_sync(lambda connection: inspect(connection).get_foreign_keys(
            "community_plugin_kv",
        ))
        assert {
            tuple(fk["constrained_columns"]): (fk["referred_table"], fk["options"].get("ondelete"))
            for fk in foreign_keys
        } == {("project_id",): ("projects", "CASCADE"), ("user_id",): ("users", "CASCADE")}
        checks = await db.run_sync(lambda connection: inspect(connection).get_check_constraints("community_plugin_kv"))
        assert {item["name"] for item in checks} == {"ck_community_plugin_kv_scope"}
        await db.execute(CommunityPluginSource.__table__.insert().values(
            name="社区源", repo="author/registry", revision=1,
        ))
        source = (await db.execute(select(
            CommunityPluginSource.branch, CommunityPluginSource.index_path, CommunityPluginSource.enabled,
        ))).one()
        assert source == ("main", "registry.json", True)
        await db.execute(CommunityPlugin.__table__.insert().values(**_plugin_values()))
        assert (await db.execute(select(CommunityPlugin.author, CommunityPlugin.enabled))).one() == ("", False)
        await db.execute(delete(CommunityPlugin))
        await db.execute(delete(CommunityPluginSource))
    await asyncio.to_thread(command.downgrade, cfg, "0091")
    async with engine.connect() as db:
        assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0091"
        assert not set(TABLE_COLUMNS) & set(await db.run_sync(lambda connection: inspect(connection).get_table_names()))


async def test_0092_downgrade_refuses_each_table_and_community_audit(community_db):
    from app.models import CommunityPlugin, CommunityPluginKv, CommunityPluginSource

    cfg, engine = community_db
    await asyncio.to_thread(command.upgrade, cfg, "0092")
    async with engine.begin() as db:
        await _seed_owner(db)
    for table, values in (
        (CommunityPluginSource.__table__, {"name": "社区源", "repo": "author/registry", "revision": 1}),
        (CommunityPlugin.__table__, _plugin_values()),
        (CommunityPluginKv.__table__, _kv_values()),
    ):
        async with engine.begin() as db:
            await db.execute(table.insert().values(**values))
        with pytest.raises(RuntimeError, match="备份"):
            await asyncio.to_thread(command.downgrade, cfg, "0091")
        async with engine.begin() as db:
            assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0092"
            assert (await db.execute(select(table))).first() is not None
            await db.execute(table.delete())
    for action in ("community_plugin.install", "community_plugin.source_delete", "community_plugin.future_action"):
        async with engine.begin() as db:
            await db.execute(AdminAuditLog.__table__.insert().values(
                operation_id=str(uuid4()), action=action, target_type="community_plugin",
                actor_username="管理员", result="success", summary={},
            ))
        with pytest.raises(RuntimeError, match="备份"):
            await asyncio.to_thread(command.downgrade, cfg, "0091")
        async with engine.begin() as db:
            assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0092"
            assert await db.scalar(select(AdminAuditLog.action)) == action
            await db.execute(delete(AdminAuditLog))
    # 下划线为字面量，不得把名称相似但不属于该命名空间的历史记录误判为社区插件审计。
    async with engine.begin() as db:
        await db.execute(AdminAuditLog.__table__.insert().values(
            operation_id=str(uuid4()), action="communityXplugin.install", target_type="feature_plugin",
            actor_username="管理员", result="success", summary={},
        ))
    await asyncio.to_thread(command.downgrade, cfg, "0091")


async def test_0092_scope_indexes_revisions_and_uninstall_retains_kv(community_db):
    from app.models import CommunityPlugin, CommunityPluginKv, CommunityPluginSource

    cfg, engine = community_db
    await asyncio.to_thread(command.upgrade, cfg, "0092")
    async with engine.begin() as db:
        await _seed_owner(db)
        await db.execute(CommunityPluginSource.__table__.insert().values(
            id=1, name="社区源", repo="author/registry", revision=1,
        ))
        await db.execute(CommunityPlugin.__table__.insert().values(**_plugin_values(source_id=1, installed_by_id=2)))
        for changes in ({}, {"project_id": 2}, {"plugin_id": "another"}, {"key": "other"},
                        {"scope": "user", "project_id": None, "user_id": 1},
                        {"scope": "user", "project_id": None, "user_id": 2}):
            await db.execute(CommunityPluginKv.__table__.insert().values(**_kv_values(**changes)))
    for changes in ({}, {"scope": "user", "project_id": None, "user_id": 1}):
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(CommunityPluginKv.__table__.insert().values(**_kv_values(**changes)))
    for changes in (
        {"scope": "unknown"}, {"project_id": None}, {"user_id": 1},
        {"scope": "user", "project_id": None}, {"scope": "user", "user_id": 1},
        {"scope": "project", "project_id": None, "user_id": 1},
    ):
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(CommunityPluginKv.__table__.insert().values(**_kv_values(key="invalid", **changes)))
    for table, values in (
        (CommunityPluginSource.__table__, {"name": "非法源", "repo": "author/invalid", "revision": 0}),
        (CommunityPlugin.__table__, _plugin_values(plugin_id="invalid", revision=0)),
    ):
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(table.insert().values(**values))
    with pytest.raises(IntegrityError):
        async with engine.begin() as db:
            await db.execute(CommunityPluginSource.__table__.insert().values(
                name="重复源", repo="author/registry", revision=1,
            ))
    async with engine.begin() as db:
        await db.execute(delete(CommunityPluginSource))
        assert await db.scalar(select(CommunityPlugin.source_id)) is None
        await db.execute(text("DELETE FROM users WHERE id=2"))
        assert await db.scalar(select(CommunityPlugin.installed_by_id)) is None
        await db.execute(delete(CommunityPlugin))
        remaining = (await db.execute(select(CommunityPluginKv.scope, CommunityPluginKv.project_id))).all()
        assert len(remaining) == 5 and ("user", None) in remaining
        await db.execute(text("DELETE FROM projects WHERE id=1"))
        assert (await db.execute(select(CommunityPluginKv.scope, CommunityPluginKv.project_id))).all() == [
            ("project", 2), ("user", None),
        ]


@pytest.mark.parametrize("dialect", [sqlite.dialect(), postgresql.dialect()], ids=["sqlite", "postgresql"])
def test_community_kv_model_partial_index_ddl(dialect):
    from app.models import CommunityPluginKv

    assert not CommunityPluginKv.__table__.c.plugin_id.foreign_keys
    for index in CommunityPluginKv.__table__.indexes:
        sql = str(CreateIndex(index).compile(dialect=dialect))
        scope = "project" if index.name.endswith("project") else "user"
        assert f"WHERE scope = '{scope}'" in sql


@pytest.mark.parametrize("url", ["sqlite+aiosqlite://", "postgresql+asyncpg://"], ids=["sqlite", "postgresql"])
def test_0092_upgrade_compiles_for_both_dialects(tmp_path, url):
    from tests.test_setting_fields_migration import _config

    cfg = _config(tmp_path / "unused.db")
    cfg.set_main_option("sqlalchemy.url", url)
    output = io.StringIO()
    cfg.output_buffer = output
    command.upgrade(cfg, "0091:0092", sql=True)
    sql = output.getvalue()
    for table in TABLE_COLUMNS:
        assert f"CREATE TABLE {table}" in sql
    assert "WHERE scope = 'project'" in sql and "WHERE scope = 'user'" in sql


def _snapshot_without_column(source, destination, table, missing):
    shutil.copyfile(source, destination)
    with closing(sqlite3.connect(destination)) as db:
        # 空快照移除社区表间的外键声明，确保缺失被引用主键时也能直接检验列完整性。
        for name in reversed(TABLE_COLUMNS):
            db.execute(f"DROP TABLE {name}")
        for name, expected in TABLE_COLUMNS.items():
            columns = sorted(expected - ({missing} if name == table else set()))
            db.execute(f"CREATE TABLE {name} ({', '.join(f'\"{column}\" TEXT' for column in columns)})")
        db.commit()


async def test_snapshot_revision_0091_0092_requires_all_tables_and_columns(community_db, tmp_path):
    cfg, engine = community_db
    if engine.dialect.name != "sqlite":
        pytest.skip("SQLite 原生快照校验")
    await asyncio.to_thread(command.upgrade, cfg, "0091")
    previous = tmp_path / "0091.snapshot"
    current = tmp_path / "0092.snapshot"
    for revision, destination in (("0091", previous), ("0092", current)):
        if revision == "0092":
            await asyncio.to_thread(command.upgrade, cfg, revision)
        await asyncio.to_thread(
            snapshot_database, str(engine.url), destination,
            deadline=time.monotonic() + 60, stop_event=threading.Event(),
        )
        assert await asyncio.to_thread(_snapshot_revision, destination) == revision
    for table, columns in TABLE_COLUMNS.items():
        missing_table = tmp_path / f"missing-{table}.db"
        shutil.copyfile(current, missing_table)
        with closing(sqlite3.connect(missing_table)) as db:
            db.execute(f"DROP TABLE {table}")
            db.commit()
        with pytest.raises(ValueError, match="社区插件.*迁移版本不一致"):
            _snapshot_revision(missing_table)
        for column in sorted(columns):
            missing_column = tmp_path / f"missing-{table}-{column}.db"
            await asyncio.to_thread(_snapshot_without_column, current, missing_column, table, column)
            with pytest.raises(ValueError, match="社区插件.*不完整"):
                _snapshot_revision(missing_column)
    with closing(sqlite3.connect(current)) as db:
        db.execute("UPDATE alembic_version SET version_num='0091'")
        db.commit()
    with pytest.raises(ValueError, match="社区插件.*迁移版本不一致"):
        _snapshot_revision(current)

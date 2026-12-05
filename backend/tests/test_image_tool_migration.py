"""0097 图像后处理模型类型迁移：升级形状、降级有损守卫、整库恢复正反校验。"""

import importlib.util
import sqlite3
from pathlib import Path

import pytest
from alembic import command
from sqlalchemy import CheckConstraint, inspect, text
from sqlalchemy.exc import IntegrityError

from app.models.ai_usage import AiModelPrice, AiUsageCall
from app.plugins.drama.canvas_models import DramaCanvasModelPreference
from app.services.backups.sqlite_restore import (
    _check_allows_literal,
    _check_has_image_tool_rate_shape,
    _snapshot_revision,
)
from tests.test_consistency_migration import _engine
from tests.test_drama_canvas_audio_music_sfx import _UUID_TXT, _seed_minimal_canvas_for_migration
from tests.test_setting_fields_migration import _config

_UUID_TOOL = "66666666-6666-4666-8666-666666666666"
_UUID_CALL = "77777777-7777-4777-8777-777777777777"
_PREF_COLS = ("image_remove_bg_config_id", "image_upscale_config_id")
_TOOL_CONFIG = (
    "INSERT INTO ai_configs(id,user_id,name,provider,api_key_enc,model,model_type,is_default,instance_key) "
    f"VALUES (20,1,'Tool','self_hosted_image','enc','rmbg','image_tool',0,'{_UUID_TOOL}')"
)
_REVISION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0097_image_tool_model_type.py"


def _migration_module():
    spec = importlib.util.spec_from_file_location("migration_0097", _REVISION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _ddl(path, table):
    with sqlite3.connect(path) as db:
        return db.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()[0]


def _revision(engine):
    with engine.connect() as db:
        return db.scalar(text("SELECT version_num FROM alembic_version"))


def test_migration_0097_upgrade_shape_matches_orm_and_restore(tmp_path):
    path = tmp_path / "upgrade.db"
    cfg = _config(path)
    command.upgrade(cfg, "0096")
    command.upgrade(cfg, "0097")
    engine = _engine(path)
    try:
        view = inspect(engine)
        cols = {c["name"] for c in view.get_columns("drama_canvas_model_preferences")}
        assert set(_PREF_COLS) <= cols
        fks = {k["name"]: k["options"].get("ondelete") for k in view.get_foreign_keys("drama_canvas_model_preferences")}
        indexes = {i["name"]: i["column_names"] for i in view.get_indexes("drama_canvas_model_preferences")}
        orm_fks = {k.name: k.ondelete for k in DramaCanvasModelPreference.__table__.foreign_key_constraints}
        assert fks == orm_fks
        for col in _PREF_COLS:
            assert fks[f"fk_drama_canvas_model_preferences_{col}_ai_configs"] == "SET NULL"
            assert indexes[f"ix_drama_canvas_model_preferences_{col}"] == [col]

        # CHECK 文本与 ORM 一致（SQLite 原样保存建表 DDL）
        def _orm_check(table, suffix):
            (check,) = [
                c for c in table.constraints
                if isinstance(c, CheckConstraint) and str(c.name) in (suffix, f"ck_{table.name}_{suffix}")
            ]
            return str(check.sqltext)

        assert _orm_check(AiModelPrice.__table__, "rate_shape") in _ddl(path, "ai_model_prices")
        assert _orm_check(AiUsageCall.__table__, "model_type") in _ddl(path, "ai_usage_calls")

        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(_TOOL_CONFIG)
            db.exec_driver_sql(
                "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,image_price_nano) "
                f"VALUES ('{_UUID_TOOL}','self_hosted_image','rmbg','image_tool','CNY',1000)"
            )
            db.exec_driver_sql(
                "INSERT INTO ai_usage_calls(id,started_at,finished_at,actor_id,payer_id,provider,model,model_type,"
                "kind,status,sent,pricing_status) "
                f"VALUES ('{_UUID_CALL}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1,1,'self_hosted_image','rmbg',"
                "'image_tool','drama.canvas','succeeded',1,'missing_price')"
            )
            db.exec_driver_sql(
                "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,image_remove_bg_config_id,"
                "image_upscale_config_id) VALUES (1,1,20,20)"
            )
        # 图像后处理只能按次计价
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.exec_driver_sql(
                "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,input_price_nano) "
                f"VALUES ('{_UUID_TXT}','openai_compat','x','image_tool','CNY',1000)"
            )
        # 删除配置 → 偏好列置空
        with engine.begin() as db:
            db.exec_driver_sql("DELETE FROM ai_model_prices")
            db.exec_driver_sql("DELETE FROM ai_configs WHERE id=20")
            row = db.exec_driver_sql(
                "SELECT image_remove_bg_config_id, image_upscale_config_id FROM drama_canvas_model_preferences"
            ).one()
            assert tuple(row) == (None, None)
        assert _snapshot_revision(path) == "0097"
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    "case_name,sql_stmt,match",
    [
        ("ai_configs_image_tool", _TOOL_CONFIG, "图像后处理模型配置"),
        (
            "ai_model_prices_image_tool",
            "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,image_price_nano) "
            f"VALUES ('{_UUID_TXT}','openai_compat','up','image_tool','CNY',1000)",
            "图像后处理模型配置",
        ),
        (
            "ai_usage_calls_image_tool",
            "INSERT INTO ai_usage_calls(id,started_at,finished_at,actor_id,payer_id,provider,model,model_type,"
            "kind,status,sent,pricing_status) "
            f"VALUES ('{_UUID_CALL}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1,1,'openai_compat','up','image_tool',"
            "'drama.canvas','succeeded',1,'missing_price')",
            "图像后处理模型配置",
        ),
        (
            "preference_remove_bg",
            "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,image_remove_bg_config_id) VALUES (1,1,1)",
            "抠图/超分模型偏好",
        ),
        (
            "preference_upscale",
            "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,image_upscale_config_id) VALUES (1,1,1)",
            "抠图/超分模型偏好",
        ),
        *(
            (
                f"tasks_{status}_tool_engine",
                "INSERT INTO tasks(id,user_id,project_id,kind,status,input,error) "
                f"VALUES (1,1,1,'drama.canvas','{status}','{{\"edit_spec\":{{\"engine\":\"tool\"}}}}','')",
                "专有引擎任务",
            )
            for status in ("queued", "running", "paused")
        ),
    ],
)
def test_migration_0097_downgrade_guards(tmp_path, case_name, sql_stmt, match):
    path = tmp_path / f"guard-{case_name}.db"
    cfg = _config(path)
    command.upgrade(cfg, "0097")
    engine = _engine(path)
    try:
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(sql_stmt)
        with pytest.raises(RuntimeError, match=match):
            command.downgrade(cfg, "0096")
        assert _revision(engine) == "0097"
    finally:
        engine.dispose()


def test_migration_0097_clean_downgrade_ignores_finished_or_model_engine_tasks(tmp_path):
    path = tmp_path / "clean.db"
    cfg = _config(path)
    command.upgrade(cfg, "0097")
    engine = _engine(path)
    try:
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(
                "INSERT INTO tasks(id,user_id,project_id,kind,status,input,error) VALUES "
                "(1,1,1,'drama.canvas','succeeded','{\"edit_spec\":{\"engine\":\"tool\"}}',''),"
                "(2,1,1,'drama.canvas','queued','{\"edit_spec\":{\"engine\":\"model\"}}',''),"
                "(3,1,1,'drama.canvas','running','not-json',''),"
                "(4,1,1,'drama.canvas_lip_sync','queued','{\"edit_spec\":{\"engine\":\"tool\"}}','')"
            )
            db.exec_driver_sql(
                "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,image_config_id) VALUES (1,1,1)"
            )
        command.downgrade(cfg, "0096")
        assert _revision(engine) == "0096"
        view = inspect(engine)
        cols = {c["name"] for c in view.get_columns("drama_canvas_model_preferences")}
        assert not set(_PREF_COLS) & cols
        assert "image_tool" not in _ddl(path, "ai_model_prices")
        assert "image_tool" not in _ddl(path, "ai_usage_calls")
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.exec_driver_sql(
                "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,image_price_nano) "
                f"VALUES ('{_UUID_TXT}','openai_compat','x','image_tool','CNY',1000)"
            )
        assert _snapshot_revision(path) == "0096"
        command.upgrade(cfg, "0097")
        assert _snapshot_revision(path) == "0097"
    finally:
        engine.dispose()


def test_sqlite_restore_rejects_revision_mismatch_both_ways(tmp_path):
    new = tmp_path / "new.db"
    command.upgrade(_config(new), "0097")
    old = tmp_path / "old.db"
    command.upgrade(_config(old), "0096")
    for path, fake in ((new, "0096"), (old, "0097")):
        with sqlite3.connect(path) as db:
            db.execute("UPDATE alembic_version SET version_num=?", (fake,))
        with pytest.raises(ValueError, match="抠图/超分模型偏好列"):
            _snapshot_revision(path)


def test_rate_shape_or_form_keeps_lip_sync_literal_check():
    module = _migration_module()
    for shape, has_tool in ((module.NEW_RATE_SHAPE, True), (module.OLD_RATE_SHAPE, False)):
        ddl = f"CREATE TABLE ai_model_prices (x INT, CONSTRAINT ck_ai_model_prices_rate_shape CHECK ({shape}))"
        # 整库恢复只读第一个 model_type IN (...)：image_tool 子句不能抢在视频子句之前
        assert _check_allows_literal(ddl, "ck_ai_model_prices_rate_shape", "model_type", "lip_sync")
        assert not _check_allows_literal(ddl, "ck_ai_model_prices_rate_shape", "model_type", "image_tool")
        assert _check_has_image_tool_rate_shape(ddl) is has_tool
    calls = (
        f"CREATE TABLE ai_usage_calls (CONSTRAINT ck_ai_usage_calls_model_type CHECK ({module.NEW_CALL_MODEL_TYPES}))"
    )
    assert _check_allows_literal(calls, "ck_ai_usage_calls_model_type", "model_type", "image_tool")
    assert _check_allows_literal(calls, "ck_ai_usage_calls_model_type", "model_type", "lip_sync")

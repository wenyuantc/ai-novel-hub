"""0099 视频后处理模型类型迁移：升级形状、降级有损守卫、0095/0097/0099 整库恢复联检。"""

import importlib.util
import sqlite3
from pathlib import Path

import pytest
from alembic import command
from sqlalchemy import CheckConstraint, inspect, text
from sqlalchemy.exc import IntegrityError

from app.models.ai_external_jobs import AiExternalJob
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

_UUID_VTOOL = "88888888-8888-4888-8888-888888888888"
_UUID_JOB = "99999999-9999-4999-8999-999999999999"
_UUID_CALL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
_PREF_COLS = ("video_upscale_config_id", "video_interpolate_config_id")
_VTOOL_CONFIG = (
    "INSERT INTO ai_configs(id,user_id,name,provider,base_url,api_key_enc,model,model_type,is_default,instance_key) "
    f"VALUES (30,1,'VTool','self_hosted_video','http://127.0.0.1:8188','enc','esrgan','video_tool',0,'{_UUID_VTOOL}')"
)
_REVISION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0099_ai_config_video_tool.py"


def _migration_module():
    spec = importlib.util.spec_from_file_location("migration_0099", _REVISION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _ddl(path, table):
    with sqlite3.connect(path) as db:
        return db.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()[0]


def _revision(engine):
    with engine.connect() as db:
        return db.scalar(text("SELECT version_num FROM alembic_version"))


def test_migration_0099_upgrade_shape_matches_orm_and_restore(tmp_path):
    path = tmp_path / "upgrade-0099.db"
    cfg = _config(path)
    command.upgrade(cfg, "0098")
    command.upgrade(cfg, "0099")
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

        def _orm_check(table, suffix):
            (check,) = [
                c
                for c in table.constraints
                if isinstance(c, CheckConstraint) and str(c.name) in (suffix, f"ck_{table.name}_{suffix}")
            ]
            return str(check.sqltext)

        assert _orm_check(AiExternalJob.__table__, "kind") in _ddl(path, "ai_external_jobs")
        assert _orm_check(AiModelPrice.__table__, "rate_shape") in _ddl(path, "ai_model_prices")
        assert _orm_check(AiUsageCall.__table__, "model_type") in _ddl(path, "ai_usage_calls")
        assert _orm_check(AiUsageCall.__table__, "video_seconds") in _ddl(path, "ai_usage_calls")
        assert _orm_check(AiUsageCall.__table__, "price_video_nano") in _ddl(path, "ai_usage_calls")

        # 关键兼容性验证：0099 的 ck_ai_model_prices_rate_shape 必须同时通过 0095/0097/0099 三项解析
        price_ddl = _ddl(path, "ai_model_prices")
        assert _check_allows_literal(price_ddl, "ck_ai_model_prices_rate_shape", "model_type", "lip_sync")
        assert _check_allows_literal(price_ddl, "ck_ai_model_prices_rate_shape", "model_type", "video_tool")
        assert _check_has_image_tool_rate_shape(price_ddl)

        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(_VTOOL_CONFIG)
            db.exec_driver_sql(
                "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,video_price_nano) "
                f"VALUES ('{_UUID_VTOOL}','self_hosted_video','esrgan','video_tool','CNY',500000000)"
            )
            db.exec_driver_sql(
                "INSERT INTO ai_external_jobs(id,actor_id,payer_id,project_id,config_id,config_instance_key,"
                "provider,model,kind,request,state) "
                f"VALUES ('{_UUID_JOB}',1,1,1,30,'{_UUID_VTOOL}','self_hosted_video','esrgan',"
                "'video_tool','{}','created')"
            )
            db.exec_driver_sql(
                "INSERT INTO ai_usage_calls(id,started_at,finished_at,actor_id,payer_id,provider,model,model_type,"
                "kind,status,sent,video_seconds,price_video_nano,currency,amount_nano,pricing_status) "
                f"VALUES ('{_UUID_CALL}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1,1,'self_hosted_video','esrgan',"
                "'video_tool','drama.canvas_video_enhance','succeeded',1,5,500000000,'CNY',2500000000,'priced')"
            )
            db.exec_driver_sql(
                "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,video_upscale_config_id,"
                "video_interpolate_config_id) VALUES (1,1,30,30)"
            )

        # video_tool 只能按秒计价（禁止按张或按 token）
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.exec_driver_sql(
                "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,image_price_nano) "
                f"VALUES ('{_UUID_TXT}','openai_compat','up','video_tool','CNY',1000)"
            )

        # 删除 ai_configs → 两新偏好列自动置空
        with engine.begin() as db:
            db.exec_driver_sql("DELETE FROM ai_model_prices")
            db.exec_driver_sql("DELETE FROM ai_external_jobs")
            db.exec_driver_sql("DELETE FROM ai_configs WHERE id=30")
            row = db.exec_driver_sql(
                "SELECT video_upscale_config_id, video_interpolate_config_id FROM drama_canvas_model_preferences"
            ).one()
            assert tuple(row) == (None, None)

        assert _snapshot_revision(path) == "0099"
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    "case_name,sql_stmt,match",
    [
        ("ai_configs_video_tool", _VTOOL_CONFIG, "视频后处理模型配置"),
        (
            "ai_external_jobs_video_tool",
            "INSERT INTO ai_external_jobs(id,actor_id,payer_id,project_id,config_id,config_instance_key,"
            "provider,model,kind,request,state) "
            f"VALUES ('{_UUID_JOB}',1,1,1,1,'{_UUID_TXT}','openai_compat','up','video_tool','{{}}','created')",
            "外部任务",
        ),
        (
            "ai_model_prices_video_tool",
            "INSERT INTO ai_model_prices(config_instance_key,provider,model,model_type,currency,video_price_nano) "
            f"VALUES ('{_UUID_TXT}','openai_compat','up','video_tool','CNY',1000)",
            "单价",
        ),
        (
            "ai_usage_calls_video_tool",
            "INSERT INTO ai_usage_calls(id,started_at,finished_at,actor_id,payer_id,provider,model,model_type,"
            "kind,status,sent,pricing_status) "
            f"VALUES ('{_UUID_CALL}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1,1,'openai_compat','up','video_tool',"
            "'drama.canvas_video_enhance','succeeded',1,'missing_price')",
            "用量",
        ),
        (
            "preference_upscale",
            "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,video_upscale_config_id) VALUES (1,1,1)",
            "超分/插帧模型偏好",
        ),
        (
            "preference_interpolate",
            "INSERT INTO drama_canvas_model_preferences(canvas_id,user_id,video_interpolate_config_id) VALUES (1,1,1)",
            "超分/插帧模型偏好",
        ),
        *(
            (
                f"tasks_{status}_video_enhance",
                "INSERT INTO tasks(id,user_id,project_id,kind,status,input,error) "
                f"VALUES (1,1,1,'drama.canvas_video_enhance','{status}','{{}}','')",
                "视频后期增强任务",
            )
            for status in ("queued", "running", "paused")
        ),
    ],
)
def test_migration_0099_downgrade_guards(tmp_path, case_name, sql_stmt, match):
    path = tmp_path / f"guard-{case_name}.db"
    cfg = _config(path)
    command.upgrade(cfg, "0099")
    engine = _engine(path)
    try:
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(sql_stmt)
        with pytest.raises(RuntimeError, match=match):
            command.downgrade(cfg, "0098")
        assert _revision(engine) == "0099"
    finally:
        engine.dispose()


def test_migration_0099_clean_downgrade_and_sqlite_restore_joint_checks(tmp_path):
    # 1. 干净降级回 0098（忽略已终态的增强任务）
    path = tmp_path / "clean-0099.db"
    cfg = _config(path)
    command.upgrade(cfg, "0099")
    engine = _engine(path)
    try:
        with engine.begin() as db:
            _seed_minimal_canvas_for_migration(db)
            db.exec_driver_sql(
                "INSERT INTO tasks(id,user_id,project_id,kind,status,input,error) VALUES "
                "(1,1,1,'drama.canvas_video_enhance','succeeded','{}',''),"
                "(2,1,1,'drama.canvas_video_enhance','failed','{}','')"
            )
        command.downgrade(cfg, "0098")
        assert _revision(engine) == "0098"
        assert _snapshot_revision(path) == "0098"
        cols = {c["name"] for c in inspect(engine).get_columns("drama_canvas_model_preferences")}
        assert not (set(_PREF_COLS) & cols)
    finally:
        engine.dispose()

    # 2. 0095 / 0097 / 0098 / 0099 四个历史快照全部通过 sqlite_restore 校验
    for rev in ("0095", "0097", "0098", "0099"):
        snap = tmp_path / f"snap-{rev}.db"
        command.upgrade(_config(snap), rev)
        assert _snapshot_revision(snap) == rev

    # 3. 篡改版本号的跨版本快照必须被拒绝
    snap_0099 = tmp_path / "tamper-0099.db"
    snap_0098 = tmp_path / "tamper-0098.db"
    command.upgrade(_config(snap_0099), "0099")
    command.upgrade(_config(snap_0098), "0098")
    for p, fake_rev in ((snap_0099, "0098"), (snap_0098, "0099")):
        with sqlite3.connect(p) as conn:
            conn.execute("UPDATE alembic_version SET version_num=?", (fake_rev,))
            conn.commit()
        with pytest.raises(ValueError, match="迁移版本不一致"):
            _snapshot_revision(p)

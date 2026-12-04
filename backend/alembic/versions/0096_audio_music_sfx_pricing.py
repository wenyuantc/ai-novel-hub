"""音频计价（按千字符/按秒/按次）、音频用量计量与画布配乐/音效分模式偏好扩展。"""

import json
from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0096"
down_revision = "0095"
branch_labels = None
depends_on = None

MAX_RATE = 1_000_000_000_000_000
MAX_AUDIO_CHARS = 1_000_000
MAX_AUDIO_DURATION_MS = 1_800_000
MAX_AUDIO_CALLS = 1_000

_AUDIO_PRICE_KEYS = (
    "audio_char_price_nano",
    "audio_second_price_nano",
    "audio_call_price_nano",
)
_AUDIO_USAGE_PRICE_KEYS = (
    "price_audio_char_nano",
    "price_audio_second_nano",
    "price_audio_call_nano",
)
_AUDIO_NODE_KEYS = (
    "audio_mode",
    "duration_seconds",
    "instrumental",
    "style_tags",
    "prompt_influence",
    "loop",
)
_AUDIO_NON_TTS_OPTION_KEYS = (
    "duration_seconds",
    "instrumental",
    "style_tags",
    "prompt_influence",
    "loop",
)

_BASE_NON_VIDEO_RATE_SHAPE = (
    "(model_type = 'text' AND image_price_nano IS NULL "
    "AND (input_price_nano IS NOT NULL OR output_price_nano IS NOT NULL)) OR "
    "(model_type = 'embedding' AND input_price_nano IS NOT NULL "
    "AND output_price_nano IS NULL AND image_price_nano IS NULL) OR "
    "(model_type = 'image' AND image_price_nano IS NOT NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)"
)

OLD_RATE_SHAPE = (
    f"({_BASE_NON_VIDEO_RATE_SHAPE}) AND video_price_nano IS NULL OR "
    "(model_type IN ('video', 'lip_sync') AND video_price_nano IS NOT NULL AND image_price_nano IS NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)"
)

NEW_RATE_SHAPE = (
    f"((({_BASE_NON_VIDEO_RATE_SHAPE}) AND video_price_nano IS NULL) OR "
    "(model_type IN ('video', 'lip_sync') AND video_price_nano IS NOT NULL AND image_price_nano IS NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)) "
    "AND audio_char_price_nano IS NULL AND audio_second_price_nano IS NULL AND audio_call_price_nano IS NULL "
    "OR (model_type = 'audio' AND input_price_nano IS NULL AND output_price_nano IS NULL "
    "AND image_price_nano IS NULL AND video_price_nano IS NULL "
    "AND ((CASE WHEN audio_char_price_nano IS NOT NULL THEN 1 ELSE 0 END) "
    "+ (CASE WHEN audio_second_price_nano IS NOT NULL THEN 1 ELSE 0 END) "
    "+ (CASE WHEN audio_call_price_nano IS NOT NULL THEN 1 ELSE 0 END) = 1))"
)


@contextmanager
def _sqlite_fk_guard():
    """SQLite 重建父/子表前安全关闭外键检查，结束后恢复 sqlite_sequence 高水位并校验外键。"""
    bind = op.get_bind()
    if bind.dialect.name != "sqlite":
        yield
        return
    enabled = bind.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
    sequences: dict[str, int] = {}
    has_seq = bind.exec_driver_sql(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
    ).first()
    if has_seq:
        for name, seq in bind.exec_driver_sql("SELECT name, seq FROM sqlite_sequence").fetchall():
            sequences[name] = seq
    try:
        if enabled:
            with op.get_context().autocommit_block():
                bind.exec_driver_sql("PRAGMA foreign_keys=OFF")
        yield
        if has_seq:
            existing = set(sa.inspect(bind).get_table_names())
            for name, seq in sequences.items():
                if name not in existing:
                    continue
                result = bind.execute(
                    sa.text(
                        "UPDATE sqlite_sequence SET seq=CASE WHEN seq < :seq THEN :seq ELSE seq END WHERE name=:name"
                    ),
                    {"name": name, "seq": seq},
                )
                if result.rowcount == 0:
                    bind.execute(
                        sa.text("INSERT INTO sqlite_sequence(name, seq) VALUES (:name, :seq)"),
                        {"name": name, "seq": seq},
                    )
        if bind.exec_driver_sql("PRAGMA foreign_key_check").first() is not None:
            raise RuntimeError("音频音乐与计价 0096 迁移后外键校验失败")
    finally:
        if enabled:
            with op.get_context().autocommit_block():
                bind.exec_driver_sql("PRAGMA foreign_keys=ON")


def _usage_table_batch(name: str, inline_columns: tuple[str, ...]):
    """保留 SQLite 历史列级 CHECK 归属，避免后续回退 DROP COLUMN 报错。"""
    db = op.get_bind()
    if db.dialect.name != "sqlite":
        return op.batch_alter_table(name)
    table = sa.Table(name, sa.MetaData(), autoload_with=db)
    checks = {item.name: item for item in table.constraints if isinstance(item, sa.CheckConstraint)}
    for column in inline_columns:
        check = checks.get(f"ck_{name}_{column}")
        if check is not None:
            table.constraints.remove(check)
            table.c[column].constraints.add(sa.CheckConstraint(check.sqltext, name=op.f(check.name)))
    return op.batch_alter_table(name, copy_from=table, recreate="always")


def _decode_json(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


def _has_non_null_audio_price_keys(payload: dict | None) -> bool:
    if not isinstance(payload, dict):
        return False
    if any(payload.get(key) is not None for key in _AUDIO_PRICE_KEYS):
        return True
    nested = payload.get("off_peak")
    if isinstance(nested, dict) and any(nested.get(key) is not None for key in _AUDIO_PRICE_KEYS):
        return True
    return False


def _has_new_audio_result_params(params: dict | None) -> bool:
    if not isinstance(params, dict):
        return False
    mode = params.get("audio_mode")
    if mode is not None and mode != "tts":
        return True
    opts = params.get("audio_options")
    if isinstance(opts, dict) and any(key in opts for key in _AUDIO_NON_TTS_OPTION_KEYS):
        return True
    if params.get("loop") is not None:
        return True
    if params.get("provider") == "elevenlabs":
        return True
    return False


def _has_new_audio_task_input(payload: dict | None) -> bool:
    if not isinstance(payload, dict):
        return False
    mode = payload.get("audio_mode")
    if mode is not None and mode != "tts":
        return True
    opts = payload.get("audio_options")
    if isinstance(opts, dict) and any(key in opts for key in _AUDIO_NON_TTS_OPTION_KEYS):
        return True
    pm = payload.get("_project_model")
    if isinstance(pm, dict) and pm.get("provider") == "elevenlabs":
        return True
    return False


def upgrade():
    dialect = op.get_bind().dialect.name
    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}

    with _sqlite_fk_guard():
        with _usage_table_batch("ai_model_prices", ("cached_input_price_nano",)) as batch:
            for col in _AUDIO_PRICE_KEYS:
                batch.add_column(sa.Column(col, sa.BigInteger(), nullable=True))
                batch.create_check_constraint(op.f(f"ck_ai_model_prices_{col}"), f"{col} BETWEEN 0 AND {MAX_RATE}")
            batch.drop_constraint(op.f("ck_ai_model_prices_rate_shape"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_model_prices_rate_shape"), NEW_RATE_SHAPE)

        with _usage_table_batch(
            "ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")
        ) as batch:
            batch.add_column(sa.Column("audio_chars", sa.BigInteger(), nullable=True))
            batch.add_column(sa.Column("audio_duration_ms", sa.BigInteger(), nullable=True))
            batch.add_column(sa.Column("audio_calls", sa.BigInteger(), nullable=True))
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_audio_chars"),
                f"audio_chars IS NULL OR (model_type = 'audio' AND audio_chars BETWEEN 0 AND {MAX_AUDIO_CHARS})",
            )
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_audio_duration_ms"),
                "audio_duration_ms IS NULL OR "
                f"(model_type = 'audio' AND audio_duration_ms BETWEEN 0 AND {MAX_AUDIO_DURATION_MS})",
            )
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_audio_calls"),
                f"audio_calls IS NULL OR (model_type = 'audio' AND audio_calls BETWEEN 0 AND {MAX_AUDIO_CALLS})",
            )
            for col in _AUDIO_USAGE_PRICE_KEYS:
                batch.add_column(sa.Column(col, sa.BigInteger(), nullable=True))
                batch.create_check_constraint(
                    op.f(f"ck_ai_usage_calls_{col}"),
                    f"{col} IS NULL OR (model_type = 'audio' AND {col} BETWEEN 0 AND {MAX_RATE})",
                )

        with op.batch_alter_table("drama_canvas_model_preferences", **sqlite_rebuild) as batch:
            for col in ("audio_bgm_config_id", "audio_sfx_config_id"):
                batch.add_column(sa.Column(col, sa.Integer(), nullable=True))
                batch.create_foreign_key(
                    op.f(f"fk_drama_canvas_model_preferences_{col}_ai_configs"),
                    "ai_configs",
                    [col],
                    ["id"],
                    ondelete="SET NULL",
                )
                batch.create_index(
                    op.f(f"ix_drama_canvas_model_preferences_{col}"),
                    [col],
                    unique=False,
                )


def downgrade():
    db = op.get_bind()
    dialect = db.dialect.name
    if dialect == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE ai_configs, ai_model_prices, ai_usage_calls, drama_canvas_model_preferences, "
            "drama_canvas_nodes, drama_canvas_results, drama_canvas_workflows, tasks IN ACCESS EXCLUSIVE MODE"
        )
    elif dialect == "sqlite":
        db.execute(sa.text("UPDATE alembic_version SET version_num=version_num"))
    else:
        raise RuntimeError("音频音乐与计价 0096 降级不支持当前数据库")

    evidence = (
        "SELECT 1 FROM ai_configs WHERE provider = 'elevenlabs'",
        (
            "SELECT 1 FROM ai_model_prices WHERE model_type = 'audio' "
            "OR audio_char_price_nano IS NOT NULL "
            "OR audio_second_price_nano IS NOT NULL "
            "OR audio_call_price_nano IS NOT NULL"
        ),
        (
            "SELECT 1 FROM ai_usage_calls WHERE provider = 'elevenlabs' "
            "OR audio_chars IS NOT NULL "
            "OR audio_duration_ms IS NOT NULL "
            "OR audio_calls IS NOT NULL "
            "OR price_audio_char_nano IS NOT NULL "
            "OR price_audio_second_nano IS NOT NULL "
            "OR price_audio_call_nano IS NOT NULL"
        ),
        (
            "SELECT 1 FROM drama_canvas_model_preferences "
            "WHERE audio_bgm_config_id IS NOT NULL OR audio_sfx_config_id IS NOT NULL"
        ),
    )
    if any(db.exec_driver_sql(f"{query} LIMIT 1").first() for query in evidence):
        raise RuntimeError("仍有 ElevenLabs 配置、音频单价、音频计量或画布配乐/音效模型偏好数据，请先清理或备份后再降级")

    for (raw_off_peak,) in db.exec_driver_sql(
        "SELECT off_peak FROM ai_model_prices WHERE off_peak IS NOT NULL"
    ).fetchall():
        if _has_non_null_audio_price_keys(_decode_json(raw_off_peak)):
            raise RuntimeError("仍有音频分时单价配置数据，请先清理或备份后再降级")

    for (raw_schedule,) in db.exec_driver_sql(
        "SELECT pending_price_schedule FROM ai_usage_calls WHERE pending_price_schedule IS NOT NULL"
    ).fetchall():
        if _has_non_null_audio_price_keys(_decode_json(raw_schedule)):
            raise RuntimeError("仍有含音频计价规则的待结算调用快照，请先排空或备份后再降级")

    for (raw_settings,) in db.exec_driver_sql("SELECT settings FROM drama_canvas_nodes WHERE type = 'audio'").fetchall():
        settings = _decode_json(raw_settings)
        if settings and any(key in settings for key in _AUDIO_NODE_KEYS):
            raise RuntimeError("仍有短剧画布配乐/音效节点参数，请先清理或备份后再降级")

    for (raw_params,) in db.exec_driver_sql(
        "SELECT params FROM drama_canvas_results WHERE kind = 'audio'"
    ).fetchall():
        if _has_new_audio_result_params(_decode_json(raw_params)):
            raise RuntimeError("仍有短剧画布配乐/音效生成历史记录，请先清理或备份后再降级")

    for (raw_graph,) in db.exec_driver_sql("SELECT graph FROM drama_canvas_workflows").fetchall():
        graph = _decode_json(raw_graph)
        if not graph:
            continue
        nodes = graph.get("nodes") if isinstance(graph.get("nodes"), list) else []
        for item in nodes:
            if not isinstance(item, dict) or item.get("type") != "audio":
                continue
            node_settings = item.get("settings")
            if isinstance(node_settings, dict) and any(key in node_settings for key in _AUDIO_NODE_KEYS):
                raise RuntimeError("仍有包含配乐/音效参数的画布工作流模板，请先清理或备份后再降级")

    for (raw_input,) in db.exec_driver_sql("SELECT input FROM tasks WHERE kind = 'drama.canvas'").fetchall():
        if _has_new_audio_task_input(_decode_json(raw_input)):
            raise RuntimeError("仍有包含配乐/音效或 ElevenLabs 快照的画布任务记录，请先清理或备份后再降级")

    # 旧版（0095）价格数据类解包 JSON 时无法容忍未知键，即使值为 JSON null 也必须显式删除。
    if dialect == "sqlite":
        json_paths = ", ".join(f"'$.{key}'" for key in _AUDIO_PRICE_KEYS)
        pending_paths = ", ".join(
            [*(f"'$.{key}'" for key in _AUDIO_PRICE_KEYS), *(f"'$.off_peak.{key}'" for key in _AUDIO_PRICE_KEYS)]
        )
        op.execute(f"UPDATE ai_model_prices SET off_peak = json_remove(off_peak, {json_paths}) WHERE off_peak IS NOT NULL")
        op.execute(
            f"UPDATE ai_usage_calls SET pending_price_schedule = json_remove(pending_price_schedule, {pending_paths}) "
            "WHERE pending_price_schedule IS NOT NULL"
        )
    else:
        strip_top = " ".join(f"- '{key}'" for key in _AUDIO_PRICE_KEYS)
        strip_nested = " ".join(f"#- '{{off_peak,{key}}}'" for key in _AUDIO_PRICE_KEYS)
        op.execute(
            f"UPDATE ai_model_prices SET off_peak = CAST((CAST(off_peak AS jsonb) {strip_top}) AS json) "
            "WHERE off_peak IS NOT NULL"
        )
        op.execute(
            "UPDATE ai_usage_calls SET pending_price_schedule = "
            f"CAST((CAST(pending_price_schedule AS jsonb) {strip_top} {strip_nested}) AS json) "
            "WHERE pending_price_schedule IS NOT NULL"
        )

    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_model_preferences", **sqlite_rebuild) as batch:
            for col in ("audio_sfx_config_id", "audio_bgm_config_id"):
                batch.drop_index(op.f(f"ix_drama_canvas_model_preferences_{col}"))
                batch.drop_constraint(
                    op.f(f"fk_drama_canvas_model_preferences_{col}_ai_configs"),
                    type_="foreignkey",
                )
                batch.drop_column(col)

        with _usage_table_batch(
            "ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")
        ) as batch:
            for col in (*reversed(_AUDIO_USAGE_PRICE_KEYS), "audio_calls", "audio_duration_ms", "audio_chars"):
                batch.drop_constraint(op.f(f"ck_ai_usage_calls_{col}"), type_="check")
                batch.drop_column(col)

        with _usage_table_batch("ai_model_prices", ("cached_input_price_nano",)) as batch:
            batch.drop_constraint(op.f("ck_ai_model_prices_rate_shape"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_model_prices_rate_shape"), OLD_RATE_SHAPE)
            for col in reversed(_AUDIO_PRICE_KEYS):
                batch.drop_constraint(op.f(f"ck_ai_model_prices_{col}"), type_="check")
                batch.drop_column(col)

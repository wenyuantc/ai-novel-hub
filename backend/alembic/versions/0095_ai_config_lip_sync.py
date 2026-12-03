"""独立对口型（lip_sync）模型类型、外部任务、按秒计价与画布偏好扩展。"""

import json
from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0095"
down_revision = "0094"
branch_labels = None
depends_on = None

MAX_RATE = 1_000_000_000_000_000
MAX_VIDEO_SECONDS = 1_000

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
    "(model_type = 'video' AND video_price_nano IS NOT NULL AND image_price_nano IS NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)"
)
NEW_RATE_SHAPE = (
    f"({_BASE_NON_VIDEO_RATE_SHAPE}) AND video_price_nano IS NULL OR "
    "(model_type IN ('video', 'lip_sync') AND video_price_nano IS NOT NULL AND image_price_nano IS NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)"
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
            raise RuntimeError("对口型 0095 迁移后外键校验失败")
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


def upgrade():
    dialect = op.get_bind().dialect.name
    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}

    with _sqlite_fk_guard():
        with op.batch_alter_table("ai_external_jobs", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_ai_external_jobs_kind"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_external_jobs_kind"), "kind IN ('video', 'lip_sync')")

        with _usage_table_batch("ai_model_prices", ("cached_input_price_nano",)) as batch:
            batch.drop_constraint(op.f("ck_ai_model_prices_rate_shape"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_model_prices_rate_shape"), NEW_RATE_SHAPE)

        with _usage_table_batch(
            "ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")
        ) as batch:
            batch.drop_constraint(op.f("ck_ai_usage_calls_model_type"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_video_seconds"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_price_video_nano"), type_="check")
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_model_type"),
                "model_type IN ('text', 'embedding', 'image', 'video', 'audio', 'lip_sync')",
            )
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_video_seconds"),
                "video_seconds IS NULL OR "
                f"(model_type IN ('video', 'lip_sync') AND video_seconds BETWEEN 0 AND {MAX_VIDEO_SECONDS})",
            )
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_price_video_nano"),
                "price_video_nano IS NULL OR "
                f"(model_type IN ('video', 'lip_sync') AND price_video_nano BETWEEN 0 AND {MAX_RATE})",
            )

        with op.batch_alter_table("drama_canvas_model_preferences", **sqlite_rebuild) as batch:
            batch.add_column(sa.Column("lip_sync_config_id", sa.Integer(), nullable=True))
            batch.create_foreign_key(
                op.f("fk_drama_canvas_model_preferences_lip_sync_config_id_ai_configs"),
                "ai_configs",
                ["lip_sync_config_id"],
                ["id"],
                ondelete="SET NULL",
            )
            batch.create_index(
                op.f("ix_drama_canvas_model_preferences_lip_sync_config_id"),
                ["lip_sync_config_id"],
                unique=False,
            )


def downgrade():
    db = op.get_bind()
    dialect = db.dialect.name
    if dialect == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE ai_configs, ai_external_jobs, ai_model_prices, ai_usage_calls, "
            "drama_canvas_model_preferences, drama_canvas_nodes, drama_canvas_edges, "
            "drama_canvas_results, drama_canvas_workflows, tasks IN ACCESS EXCLUSIVE MODE"
        )

    evidence = (
        "SELECT 1 FROM ai_configs WHERE model_type = 'lip_sync'",
        "SELECT 1 FROM ai_external_jobs WHERE kind = 'lip_sync'",
        "SELECT 1 FROM ai_model_prices WHERE model_type = 'lip_sync'",
        "SELECT 1 FROM ai_usage_calls WHERE model_type = 'lip_sync'",
        "SELECT 1 FROM drama_canvas_model_preferences WHERE lip_sync_config_id IS NOT NULL",
        "SELECT 1 FROM tasks WHERE kind = 'drama.canvas_lip_sync'",
        (
            "SELECT 1 FROM drama_canvas_edges e "
            "JOIN drama_canvas_nodes s ON s.id = e.source_id "
            "JOIN drama_canvas_nodes t ON t.id = e.target_id "
            "WHERE s.type = 'video' AND s.ref_type IS NULL AND t.type = 'video' AND t.ref_type IS NULL"
        ),
    )
    if any(db.exec_driver_sql(f"{query} LIMIT 1").first() for query in evidence):
        raise RuntimeError("仍有对口型模型、任务、用量、画布偏好或视频连线数据，请先清理或备份后再降级")

    video_node_rows = db.exec_driver_sql("SELECT settings FROM drama_canvas_nodes WHERE type = 'video'").fetchall()
    for (raw_settings,) in video_node_rows:
        settings = _decode_json(raw_settings)
        if settings and ("video_mode" in settings or "lip_sync" in settings):
            raise RuntimeError("仍有短剧画布对口型节点设置，请先清理或备份后再降级")

    for (raw_params,) in db.exec_driver_sql(
        "SELECT params FROM drama_canvas_results WHERE kind = 'video' AND source = 'edited'"
    ).fetchall():
        params = _decode_json(raw_params)
        if params and params.get("fingerprint_kind") == "lip_sync":
            raise RuntimeError("仍有短剧画布对口型结果历史，请先清理或备份后再降级")

    for (raw_graph,) in db.exec_driver_sql("SELECT graph FROM drama_canvas_workflows").fetchall():
        graph = _decode_json(raw_graph)
        if not graph:
            continue
        nodes = graph.get("nodes") if isinstance(graph.get("nodes"), list) else []
        video_keys: set[str] = set()
        for item in nodes:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "video":
                if isinstance(item.get("key"), str):
                    video_keys.add(item["key"])
                node_settings = item.get("settings")
                if isinstance(node_settings, dict) and ("video_mode" in node_settings or "lip_sync" in node_settings):
                    raise RuntimeError("仍有包含对口型设置的画布工作流模板，请先清理或备份后再降级")
        edges = graph.get("edges") if isinstance(graph.get("edges"), list) else []
        for edge in edges:
            if (
                isinstance(edge, dict)
                and edge.get("source_key") in video_keys
                and edge.get("target_key") in video_keys
            ):
                raise RuntimeError("仍有包含视频连线的画布工作流模板，请先清理或备份后再降级")

    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_model_preferences", **sqlite_rebuild) as batch:
            batch.drop_index(op.f("ix_drama_canvas_model_preferences_lip_sync_config_id"))
            batch.drop_constraint(
                op.f("fk_drama_canvas_model_preferences_lip_sync_config_id_ai_configs"),
                type_="foreignkey",
            )
            batch.drop_column("lip_sync_config_id")

        with _usage_table_batch(
            "ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")
        ) as batch:
            batch.drop_constraint(op.f("ck_ai_usage_calls_model_type"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_video_seconds"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_price_video_nano"), type_="check")
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_model_type"),
                "model_type IN ('text', 'embedding', 'image', 'video', 'audio')",
            )
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_video_seconds"),
                f"video_seconds IS NULL OR (model_type = 'video' AND video_seconds BETWEEN 0 AND {MAX_VIDEO_SECONDS})",
            )
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_price_video_nano"),
                f"price_video_nano IS NULL OR (model_type = 'video' AND price_video_nano BETWEEN 0 AND {MAX_RATE})",
            )

        with _usage_table_batch("ai_model_prices", ("cached_input_price_nano",)) as batch:
            batch.drop_constraint(op.f("ck_ai_model_prices_rate_shape"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_model_prices_rate_shape"), OLD_RATE_SHAPE)

        with op.batch_alter_table("ai_external_jobs", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_ai_external_jobs_kind"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_external_jobs_kind"), "kind = 'video'")

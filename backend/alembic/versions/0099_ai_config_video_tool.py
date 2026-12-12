"""视频后处理模型类型 video_tool：外部任务、按秒计价、用量约束与画布超分/插帧模型偏好列。"""

import json
from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0099"
down_revision = "0098"
branch_labels = None
depends_on = None

MAX_RATE = 1_000_000_000_000_000
MAX_VIDEO_SECONDS = 1_000

_BASE_NON_VIDEO_WITH_IMAGE_TOOL = (
    "(model_type = 'text' AND image_price_nano IS NULL "
    "AND (input_price_nano IS NOT NULL OR output_price_nano IS NOT NULL)) OR "
    "(model_type = 'embedding' AND input_price_nano IS NOT NULL "
    "AND output_price_nano IS NULL AND image_price_nano IS NULL) OR "
    "((model_type = 'image' OR model_type = 'image_tool') AND image_price_nano IS NOT NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)"
)

_AUDIO_TAIL = (
    "AND audio_char_price_nano IS NULL AND audio_second_price_nano IS NULL AND audio_call_price_nano IS NULL "
    "OR (model_type = 'audio' AND input_price_nano IS NULL AND output_price_nano IS NULL "
    "AND image_price_nano IS NULL AND video_price_nano IS NULL "
    "AND ((CASE WHEN audio_char_price_nano IS NOT NULL THEN 1 ELSE 0 END) "
    "+ (CASE WHEN audio_second_price_nano IS NOT NULL THEN 1 ELSE 0 END) "
    "+ (CASE WHEN audio_call_price_nano IS NOT NULL THEN 1 ELSE 0 END) = 1))"
)

OLD_RATE_SHAPE = (
    f"((({_BASE_NON_VIDEO_WITH_IMAGE_TOOL}) AND video_price_nano IS NULL) OR "
    "(model_type IN ('video', 'lip_sync') AND video_price_nano IS NOT NULL AND image_price_nano IS NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)) "
    f"{_AUDIO_TAIL}"
)

# 沿用 0097 对 image/image_tool 的等号写法，仅扩展视频子句为 IN ('video', 'lip_sync', 'video_tool')，
# 确保 sqlite_restore 解析第一个 model_type IN (...) 时同时满足 >=95(lip_sync)、>=97(image_tool) 与 >=99(video_tool)。
NEW_RATE_SHAPE = (
    f"((({_BASE_NON_VIDEO_WITH_IMAGE_TOOL}) AND video_price_nano IS NULL) OR "
    "(model_type IN ('video', 'lip_sync', 'video_tool') AND video_price_nano IS NOT NULL AND image_price_nano IS NULL "
    "AND input_price_nano IS NULL AND output_price_nano IS NULL)) "
    f"{_AUDIO_TAIL}"
)

OLD_EXT_KIND = "kind IN ('video', 'lip_sync')"
NEW_EXT_KIND = "kind IN ('video', 'lip_sync', 'video_tool')"

OLD_CALL_MODEL_TYPES = "model_type IN ('text', 'embedding', 'image', 'video', 'audio', 'lip_sync', 'image_tool')"
NEW_CALL_MODEL_TYPES = (
    "model_type IN ('text', 'embedding', 'image', 'video', 'audio', 'lip_sync', 'image_tool', 'video_tool')"
)
OLD_CALL_VIDEO_SECONDS = (
    f"video_seconds IS NULL OR (model_type IN ('video', 'lip_sync') AND video_seconds BETWEEN 0 AND {MAX_VIDEO_SECONDS})"
)
NEW_CALL_VIDEO_SECONDS = (
    "video_seconds IS NULL OR "
    f"(model_type IN ('video', 'lip_sync', 'video_tool') AND video_seconds BETWEEN 0 AND {MAX_VIDEO_SECONDS})"
)
OLD_CALL_PRICE_VIDEO = (
    f"price_video_nano IS NULL OR (model_type IN ('video', 'lip_sync') AND price_video_nano BETWEEN 0 AND {MAX_RATE})"
)
NEW_CALL_PRICE_VIDEO = (
    "price_video_nano IS NULL OR "
    f"(model_type IN ('video', 'lip_sync', 'video_tool') AND price_video_nano BETWEEN 0 AND {MAX_RATE})"
)

_PREFERENCE_COLUMNS = ("video_upscale_config_id", "video_interpolate_config_id")
_ACTIVE_TASK_STATUSES = ("queued", "running", "paused")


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
            raise RuntimeError("视频后处理 0099 迁移后外键校验失败")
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
            batch.create_check_constraint(op.f("ck_ai_external_jobs_kind"), NEW_EXT_KIND)

        with _usage_table_batch("ai_model_prices", ("cached_input_price_nano",)) as batch:
            batch.drop_constraint(op.f("ck_ai_model_prices_rate_shape"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_model_prices_rate_shape"), NEW_RATE_SHAPE)

        with _usage_table_batch(
            "ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")
        ) as batch:
            batch.drop_constraint(op.f("ck_ai_usage_calls_model_type"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_video_seconds"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_price_video_nano"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_usage_calls_model_type"), NEW_CALL_MODEL_TYPES)
            batch.create_check_constraint(op.f("ck_ai_usage_calls_video_seconds"), NEW_CALL_VIDEO_SECONDS)
            batch.create_check_constraint(op.f("ck_ai_usage_calls_price_video_nano"), NEW_CALL_PRICE_VIDEO)

        with op.batch_alter_table("drama_canvas_model_preferences", **sqlite_rebuild) as batch:
            for col in _PREFERENCE_COLUMNS:
                batch.add_column(sa.Column(col, sa.Integer(), nullable=True))
                batch.create_foreign_key(
                    op.f(f"fk_drama_canvas_model_preferences_{col}_ai_configs"),
                    "ai_configs",
                    [col],
                    ["id"],
                    ondelete="SET NULL",
                )
                batch.create_index(op.f(f"ix_drama_canvas_model_preferences_{col}"), [col], unique=False)


def downgrade():
    db = op.get_bind()
    dialect = db.dialect.name
    if dialect == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE ai_configs, ai_external_jobs, ai_model_prices, ai_usage_calls, "
            "drama_canvas_model_preferences, tasks IN ACCESS EXCLUSIVE MODE"
        )
    elif dialect == "sqlite":
        db.execute(sa.text("UPDATE alembic_version SET version_num=version_num"))
    else:
        raise RuntimeError("视频后处理 0099 降级不支持当前数据库")

    evidence = (
        "SELECT 1 FROM ai_configs WHERE model_type = 'video_tool' OR provider = 'self_hosted_video'",
        "SELECT 1 FROM ai_external_jobs WHERE kind = 'video_tool'",
        "SELECT 1 FROM ai_model_prices WHERE model_type = 'video_tool'",
        "SELECT 1 FROM ai_usage_calls WHERE model_type = 'video_tool'",
        (
            "SELECT 1 FROM drama_canvas_model_preferences "
            "WHERE video_upscale_config_id IS NOT NULL OR video_interpolate_config_id IS NOT NULL"
        ),
    )
    if any(db.exec_driver_sql(f"{query} LIMIT 1").first() for query in evidence):
        raise RuntimeError(
            "仍有视频后处理模型配置、外部任务、单价、用量或画布超分/插帧模型偏好数据，请先清理或备份后再降级"
        )

    statuses = ", ".join(f"'{status}'" for status in _ACTIVE_TASK_STATUSES)
    for (raw_input,) in db.exec_driver_sql(
        f"SELECT input FROM tasks WHERE kind = 'drama.canvas_video_enhance' AND status IN ({statuses})"
    ).fetchall():
        parsed = _decode_json(raw_input)
        # 无论本地还是云端引擎，存在未结束的视频增强任务均禁止降级以免破坏运行态。
        if parsed is not None or raw_input is not None:
            raise RuntimeError("仍有未结束的视频后期增强任务，请等待完成或取消后再降级")

    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_model_preferences", **sqlite_rebuild) as batch:
            for col in reversed(_PREFERENCE_COLUMNS):
                batch.drop_index(op.f(f"ix_drama_canvas_model_preferences_{col}"))
                batch.drop_constraint(
                    op.f(f"fk_drama_canvas_model_preferences_{col}_ai_configs"),
                    type_="foreignkey",
                )
                batch.drop_column(col)

        with _usage_table_batch(
            "ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")
        ) as batch:
            batch.drop_constraint(op.f("ck_ai_usage_calls_model_type"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_video_seconds"), type_="check")
            batch.drop_constraint(op.f("ck_ai_usage_calls_price_video_nano"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_usage_calls_model_type"), OLD_CALL_MODEL_TYPES)
            batch.create_check_constraint(op.f("ck_ai_usage_calls_video_seconds"), OLD_CALL_VIDEO_SECONDS)
            batch.create_check_constraint(op.f("ck_ai_usage_calls_price_video_nano"), OLD_CALL_PRICE_VIDEO)

        with _usage_table_batch("ai_model_prices", ("cached_input_price_nano",)) as batch:
            batch.drop_constraint(op.f("ck_ai_model_prices_rate_shape"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_model_prices_rate_shape"), OLD_RATE_SHAPE)

        with op.batch_alter_table("ai_external_jobs", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_ai_external_jobs_kind"), type_="check")
            batch.create_check_constraint(op.f("ck_ai_external_jobs_kind"), OLD_EXT_KIND)

"""短剧无限创作画布 LibTV 全功能底座：节点/结果类型扩展、连线角色、时间线草稿与画布成片导出表。"""

from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0089"
down_revision = "0088"
branch_labels = None
depends_on = None


@contextmanager
def _sqlite_fk_guard():
    """SQLite 重建父表前安全关闭外键检查并在结束后恢复与校验。"""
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
            raise RuntimeError("短剧画布 0089 迁移后外键校验失败")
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
    return op.batch_alter_table(name, copy_from=table)


def upgrade():
    dialect = op.get_bind().dialect.name
    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    sqlite_autoinc = (
        {"recreate": "always", "table_kwargs": {"sqlite_autoincrement": True}} if dialect == "sqlite" else {}
    )

    with _sqlite_fk_guard():
        # 1. drama_canvases 新增 timeline JSON 字段保存画布时间线草稿
        op.add_column(
            "drama_canvases",
            sa.Column("timeline", sa.JSON(), server_default="{}", nullable=False),
        )

        # 2. drama_canvas_nodes 扩展 type 支持 audio / script
        with op.batch_alter_table("drama_canvas_nodes", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_nodes_type"), type_="check")
            batch.create_check_constraint("type", "type IN ('text','image','video','audio','script')")

        # 3. drama_canvas_edges 新增 role 列（首帧/尾帧/参考/音轨/默认）
        with op.batch_alter_table("drama_canvas_edges", **sqlite_rebuild) as batch:
            batch.add_column(sa.Column("role", sa.String(24), server_default="default", nullable=False))
            batch.create_check_constraint(
                "role",
                "role IN ('default','first_frame','last_frame','reference','audio')",
            )

        # 4. drama_canvas_results 扩展 kind、source 及媒体/时长就绪约束
        with op.batch_alter_table("drama_canvas_results", **sqlite_autoinc) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_results_kind"), type_="check")
            batch.drop_constraint(op.f("ck_drama_canvas_results_source"), type_="check")
            batch.drop_constraint(op.f("ck_drama_canvas_results_ready_media"), type_="check")
            batch.drop_constraint(op.f("ck_drama_canvas_results_ready_video_duration"), type_="check")
            batch.create_check_constraint("kind", "kind IN ('text','image','video','audio','script')")
            batch.create_check_constraint("source", "source IN ('generated','uploaded','extracted','edited')")
            batch.create_check_constraint(
                "ready_media",
                "kind IN ('text','script') OR status <> 'ready' OR media_object_id IS NOT NULL",
            )
            batch.create_check_constraint(
                "ready_video_duration",
                "kind NOT IN ('video','audio') OR status <> 'ready' OR (duration_ms IS NOT NULL AND duration_ms > 0)",
            )

        # 5. 新增 drama_canvas_exports 表保存画布时间线导出成片历史
        op.create_table(
            "drama_canvas_exports",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("canvas_id", sa.Integer(), nullable=False),
            sa.Column("task_id", sa.Integer(), nullable=True),
            sa.Column("status", sa.String(16), server_default="pending", nullable=False),
            sa.Column("params", sa.JSON(), server_default="{}", nullable=False),
            sa.Column("media_object_id", sa.String(36), nullable=True),
            sa.Column("duration_ms", sa.Integer(), nullable=True),
            sa.Column("error_message", sa.Text(), server_default="", nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.CheckConstraint(
                "status IN ('pending','processing','ready','failed')",
                name=op.f("ck_drama_canvas_exports_status"),
            ),
            sa.CheckConstraint(
                "duration_ms IS NULL OR duration_ms > 0",
                name=op.f("ck_drama_canvas_exports_duration"),
            ),
            sa.CheckConstraint(
                "status <> 'ready' OR (media_object_id IS NOT NULL AND duration_ms IS NOT NULL AND duration_ms > 0)",
                name=op.f("ck_drama_canvas_exports_ready_object"),
            ),
            sa.ForeignKeyConstraint(
                ["canvas_id"],
                ["drama_canvases.id"],
                ondelete="CASCADE",
                name=op.f("fk_drama_canvas_exports_canvas_id_drama_canvases"),
            ),
            sa.ForeignKeyConstraint(
                ["task_id"],
                ["tasks.id"],
                ondelete="SET NULL",
                name=op.f("fk_drama_canvas_exports_task_id_tasks"),
            ),
            sa.ForeignKeyConstraint(
                ["media_object_id"],
                ["media_objects.id"],
                ondelete="RESTRICT",
                name=op.f("fk_drama_canvas_exports_media_object_id_media_objects"),
            ),
            sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvas_exports")),
            sa.UniqueConstraint("media_object_id", name=op.f("uq_drama_canvas_exports_media_object_id")),
            sqlite_autoincrement=True,
        )
        op.create_index("ix_drama_canvas_exports_canvas_id", "drama_canvas_exports", ["canvas_id"])
        op.create_index("ix_drama_canvas_exports_task_id", "drama_canvas_exports", ["task_id"])

        # 6. ai_usage_calls 扩展 model_type 支持 audio（TTS 配音模型调用计量）
        with _usage_table_batch("ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")) as batch:
            batch.drop_constraint(op.f("ck_ai_usage_calls_model_type"), type_="check")
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_model_type"),
                "model_type IN ('text', 'embedding', 'image', 'video', 'audio')",
            )


def downgrade():
    db = op.get_bind()
    dialect = db.dialect.name
    if dialect == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE drama_canvases, drama_canvas_nodes, drama_canvas_edges, "
            "drama_canvas_results, drama_canvas_exports, ai_usage_calls IN ACCESS EXCLUSIVE MODE"
        )
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_exports LIMIT 1").first():
        raise RuntimeError("仍有短剧画布成片导出记录，请先备份或删除后再降级")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_nodes WHERE type IN ('audio','script') LIMIT 1").first():
        raise RuntimeError("仍有音频或脚本画布节点，请先备份后再降级")
    if db.exec_driver_sql(
        "SELECT 1 FROM drama_canvas_results WHERE kind IN ('audio','script') OR source IN ('extracted','edited') LIMIT 1"
    ).first():
        raise RuntimeError("仍有音频/脚本或抽帧/精修结果记录，请先备份后再降级")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_edges WHERE role <> 'default' LIMIT 1").first():
        raise RuntimeError("仍有首尾帧/参考/音轨角色连线，请先备份后再降级")
    if db.exec_driver_sql("SELECT 1 FROM ai_usage_calls WHERE model_type = 'audio' LIMIT 1").first():
        raise RuntimeError("仍有音频模型调用用量记录，请先备份或清理后再降级")

    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    sqlite_autoinc = (
        {"recreate": "always", "table_kwargs": {"sqlite_autoincrement": True}} if dialect == "sqlite" else {}
    )

    with _sqlite_fk_guard():
        with _usage_table_batch("ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano")) as batch:
            batch.drop_constraint(op.f("ck_ai_usage_calls_model_type"), type_="check")
            batch.create_check_constraint(
                op.f("ck_ai_usage_calls_model_type"),
                "model_type IN ('text', 'embedding', 'image', 'video')",
            )

        op.drop_table("drama_canvas_exports")

        with op.batch_alter_table("drama_canvas_results", **sqlite_autoinc) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_results_kind"), type_="check")
            batch.drop_constraint(op.f("ck_drama_canvas_results_source"), type_="check")
            batch.drop_constraint(op.f("ck_drama_canvas_results_ready_media"), type_="check")
            batch.drop_constraint(op.f("ck_drama_canvas_results_ready_video_duration"), type_="check")
            batch.create_check_constraint("kind", "kind IN ('text','image','video')")
            batch.create_check_constraint("source", "source IN ('generated','uploaded')")
            batch.create_check_constraint(
                "ready_media",
                "kind = 'text' OR status <> 'ready' OR media_object_id IS NOT NULL",
            )
            batch.create_check_constraint(
                "ready_video_duration",
                "kind <> 'video' OR status <> 'ready' OR (duration_ms IS NOT NULL AND duration_ms > 0)",
            )

        with op.batch_alter_table("drama_canvas_edges", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_edges_role"), type_="check")
            batch.drop_column("role")

        with op.batch_alter_table("drama_canvas_nodes", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_nodes_type"), type_="check")
            batch.create_check_constraint("type", "type IN ('text','image','video')")

        with op.batch_alter_table("drama_canvases", **sqlite_autoinc) as batch:
            batch.drop_column("timeline")

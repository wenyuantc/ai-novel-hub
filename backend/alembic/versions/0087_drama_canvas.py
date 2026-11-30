"""短剧无限创作画布：画布、节点、连线与结果历史表。"""

import sqlalchemy as sa
from alembic import op

revision = "0087"
down_revision = "0086"
branch_labels = None
depends_on = None


def upgrade():
    dialect = op.get_bind().dialect.name
    op.create_table(
        "drama_canvases",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("series_id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("viewport", sa.JSON(), server_default='{"x":0,"y":0,"zoom":1}', nullable=False),
        sa.Column("revision", sa.Integer(), server_default="0", nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("revision >= 0", name=op.f("ck_drama_canvases_revision")),
        sa.ForeignKeyConstraint(
            ["series_id"], ["drama_series.id"], ondelete="CASCADE", name=op.f("fk_drama_canvases_series_id_drama_series")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvases")),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_drama_canvases_series_id", "drama_canvases", ["series_id"])

    node_fks = [
        sa.ForeignKeyConstraint(
            ["canvas_id"],
            ["drama_canvases.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_nodes_canvas_id_drama_canvases"),
        ),
    ]
    if dialect == "sqlite":
        node_fks.append(
            sa.ForeignKeyConstraint(
                ["current_result_id"],
                ["drama_canvas_results.id"],
                ondelete="SET NULL",
                name=op.f("fk_drama_canvas_nodes_current_result_id_drama_canvas_results"),
            )
        )
    op.create_table(
        "drama_canvas_nodes",
        sa.Column("id", sa.String(36), nullable=False),
        sa.Column("canvas_id", sa.Integer(), nullable=False),
        sa.Column("type", sa.String(16), nullable=False),
        sa.Column("x", sa.Float(), server_default="0", nullable=False),
        sa.Column("y", sa.Float(), server_default="0", nullable=False),
        sa.Column("width", sa.Float(), nullable=True),
        sa.Column("height", sa.Float(), nullable=True),
        sa.Column("ref_type", sa.String(16), nullable=True),
        sa.Column("ref_id", sa.Integer(), nullable=True),
        sa.Column("text", sa.Text(), server_default="", nullable=False),
        sa.Column("settings", sa.JSON(), server_default="{}", nullable=False),
        sa.Column("current_result_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("type IN ('text','image','video')", name=op.f("ck_drama_canvas_nodes_type")),
        sa.CheckConstraint("(ref_type IS NULL) = (ref_id IS NULL)", name=op.f("ck_drama_canvas_nodes_ref_pair")),
        sa.CheckConstraint(
            "ref_type IS NULL OR ref_type IN ('look','scene','prop','shot')",
            name=op.f("ck_drama_canvas_nodes_ref_type"),
        ),
        sa.CheckConstraint("ref_id IS NULL OR ref_id >= 0", name=op.f("ck_drama_canvas_nodes_ref_id")),
        sa.CheckConstraint(
            "(ref_type IS NULL) OR (ref_type IN ('look','scene','prop') AND type = 'image') "
            "OR (ref_type = 'shot' AND type = 'video')",
            name=op.f("ck_drama_canvas_nodes_ref_node_type"),
        ),
        sa.CheckConstraint("width IS NULL OR width > 0", name=op.f("ck_drama_canvas_nodes_width")),
        sa.CheckConstraint("height IS NULL OR height > 0", name=op.f("ck_drama_canvas_nodes_height")),
        *node_fks,
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvas_nodes")),
    )
    op.create_index("ix_drama_canvas_nodes_canvas_id", "drama_canvas_nodes", ["canvas_id"])
    op.create_index("ix_drama_canvas_nodes_current_result_id", "drama_canvas_nodes", ["current_result_id"])

    op.create_table(
        "drama_canvas_edges",
        sa.Column("canvas_id", sa.Integer(), nullable=False),
        sa.Column("source_id", sa.String(36), nullable=False),
        sa.Column("target_id", sa.String(36), nullable=False),
        sa.CheckConstraint("source_id <> target_id", name=op.f("ck_drama_canvas_edges_no_self_loop")),
        sa.ForeignKeyConstraint(
            ["canvas_id"],
            ["drama_canvases.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_edges_canvas_id_drama_canvases"),
        ),
        sa.ForeignKeyConstraint(
            ["source_id"],
            ["drama_canvas_nodes.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_edges_source_id_drama_canvas_nodes"),
        ),
        sa.ForeignKeyConstraint(
            ["target_id"],
            ["drama_canvas_nodes.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_edges_target_id_drama_canvas_nodes"),
        ),
        sa.PrimaryKeyConstraint("canvas_id", "source_id", "target_id", name=op.f("pk_drama_canvas_edges")),
    )
    op.create_index("ix_drama_canvas_edges_source_id", "drama_canvas_edges", ["source_id"])
    op.create_index("ix_drama_canvas_edges_target_id", "drama_canvas_edges", ["target_id"])

    op.create_table(
        "drama_canvas_results",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("node_id", sa.String(36), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("text", sa.Text(), server_default="", nullable=False),
        sa.Column("media_object_id", sa.String(36), nullable=True),
        sa.Column("poster_object_id", sa.String(36), nullable=True),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("job_id", sa.String(36), nullable=True),
        sa.Column("task_id", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(16), server_default="pending", nullable=False),
        sa.Column("params", sa.JSON(), server_default="{}", nullable=False),
        sa.Column("error_message", sa.Text(), server_default="", nullable=False),
        sa.Column("source", sa.String(16), server_default="generated", nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("kind IN ('text','image','video')", name=op.f("ck_drama_canvas_results_kind")),
        sa.CheckConstraint(
            "status IN ('pending','generating','ready','failed','cancelled')",
            name=op.f("ck_drama_canvas_results_status"),
        ),
        sa.CheckConstraint("source IN ('generated','uploaded')", name=op.f("ck_drama_canvas_results_source")),
        sa.CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name=op.f("ck_drama_canvas_results_duration")),
        sa.CheckConstraint(
            "kind = 'text' OR status <> 'ready' OR media_object_id IS NOT NULL",
            name=op.f("ck_drama_canvas_results_ready_media"),
        ),
        sa.CheckConstraint(
            "kind <> 'video' OR status <> 'ready' OR (duration_ms IS NOT NULL AND duration_ms > 0)",
            name=op.f("ck_drama_canvas_results_ready_video_duration"),
        ),
        sa.ForeignKeyConstraint(
            ["node_id"],
            ["drama_canvas_nodes.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_results_node_id_drama_canvas_nodes"),
        ),
        sa.ForeignKeyConstraint(
            ["media_object_id"],
            ["media_objects.id"],
            ondelete="RESTRICT",
            name=op.f("fk_drama_canvas_results_media_object_id_media_objects"),
        ),
        sa.ForeignKeyConstraint(
            ["poster_object_id"],
            ["media_objects.id"],
            ondelete="RESTRICT",
            name=op.f("fk_drama_canvas_results_poster_object_id_media_objects"),
        ),
        sa.ForeignKeyConstraint(
            ["job_id"],
            ["ai_external_jobs.id"],
            ondelete="SET NULL",
            name=op.f("fk_drama_canvas_results_job_id_ai_external_jobs"),
        ),
        sa.ForeignKeyConstraint(
            ["task_id"], ["tasks.id"], ondelete="SET NULL", name=op.f("fk_drama_canvas_results_task_id_tasks")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvas_results")),
        sa.UniqueConstraint("media_object_id", name=op.f("uq_drama_canvas_results_media_object_id")),
        sa.UniqueConstraint("poster_object_id", name=op.f("uq_drama_canvas_results_poster_object_id")),
        sa.UniqueConstraint("job_id", name=op.f("uq_drama_canvas_results_job_id")),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_drama_canvas_results_node_id", "drama_canvas_results", ["node_id"])
    op.create_index("ix_drama_canvas_results_task_id", "drama_canvas_results", ["task_id"])

    if dialect != "sqlite":
        op.create_foreign_key(
            op.f("fk_drama_canvas_nodes_current_result_id_drama_canvas_results"),
            "drama_canvas_nodes",
            "drama_canvas_results",
            ["current_result_id"],
            ["id"],
            ondelete="SET NULL",
        )


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE drama_canvases, drama_canvas_nodes, drama_canvas_edges, drama_canvas_results "
            "IN ACCESS EXCLUSIVE MODE"
        )
    for table in ("drama_canvas_results", "drama_canvas_edges", "drama_canvas_nodes", "drama_canvases"):
        if db.exec_driver_sql(f"SELECT 1 FROM {table} LIMIT 1").first():
            raise RuntimeError("仍有短剧画布数据，请先备份并确认处置方式")
    if db.dialect.name != "sqlite":
        op.drop_constraint(
            op.f("fk_drama_canvas_nodes_current_result_id_drama_canvas_results"),
            "drama_canvas_nodes",
            type_="foreignkey",
        )
    op.drop_table("drama_canvas_results")
    op.drop_table("drama_canvas_edges")
    op.drop_table("drama_canvas_nodes")
    op.drop_table("drama_canvases")

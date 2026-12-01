"""短剧画布便签节点与独立审片批注。"""

from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0090"
down_revision = "0089"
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
            raise RuntimeError("短剧画布 0090 迁移后外键校验失败")
    finally:
        if enabled:
            with op.get_context().autocommit_block():
                bind.exec_driver_sql("PRAGMA foreign_keys=ON")



def upgrade():
    db = op.get_bind()
    sqlite_rebuild = {"recreate": "always"} if db.dialect.name == "sqlite" else {}
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_nodes", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_nodes_type"), type_="check")
            batch.create_check_constraint("type", "type IN ('text','image','video','audio','script','note')")
        op.create_table(
            "drama_canvas_comments",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("canvas_id", sa.Integer(), nullable=False),
            sa.Column("node_id", sa.String(36), nullable=True),
            sa.Column("result_id", sa.Integer(), nullable=True),
            sa.Column("result_id_snapshot", sa.Integer(), nullable=True),
            sa.Column("parent_id", sa.Integer(), nullable=True),
            sa.Column("target_type", sa.String(16), nullable=False),
            sa.Column("anchor_x", sa.Float(), nullable=True),
            sa.Column("anchor_y", sa.Float(), nullable=True),
            sa.Column("timecode_ms", sa.Integer(), nullable=True),
            sa.Column("body", sa.Text(), nullable=False),
            sa.Column("author_id", sa.Integer(), nullable=True),
            sa.Column("author_name", sa.String(64), nullable=False),
            sa.Column("operation_id", sa.String(36), nullable=True),
            sa.Column("resolved", sa.Boolean(), server_default=sa.false(), nullable=False),
            sa.Column("resolved_by_id", sa.Integer(), nullable=True),
            sa.Column("resolved_by_name", sa.String(64), nullable=True),
            sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.CheckConstraint(
                "target_type IN ('canvas','image','video','audio','node')",
                name=op.f("ck_drama_canvas_comments_target_type"),
            ),
            sa.CheckConstraint(
                "(anchor_x IS NULL) = (anchor_y IS NULL)", name=op.f("ck_drama_canvas_comments_anchor_pair")
            ),
            sa.CheckConstraint(
                "timecode_ms IS NULL OR (timecode_ms >= 0 AND timecode_ms <= 3600000)",
                name=op.f("ck_drama_canvas_comments_timecode"),
            ),
            sa.CheckConstraint(
                "parent_id IS NOT NULL OR target_type <> 'canvas' OR "
                "(node_id IS NULL AND anchor_x IS NOT NULL AND anchor_y IS NOT NULL AND timecode_ms IS NULL)",
                name=op.f("ck_drama_canvas_comments_canvas_anchor"),
            ),
            sa.CheckConstraint(
                "parent_id IS NOT NULL OR target_type = 'canvas' OR node_id IS NOT NULL",
                name=op.f("ck_drama_canvas_comments_node_required"),
            ),
            sa.CheckConstraint(
                "parent_id IS NULL OR parent_id <> id", name=op.f("ck_drama_canvas_comments_parent_not_self")
            ),
            sa.CheckConstraint(
                "parent_id IS NULL OR (anchor_x IS NULL AND anchor_y IS NULL AND timecode_ms IS NULL AND NOT resolved)",
                name=op.f("ck_drama_canvas_comments_reply_clean"),
            ),
            sa.ForeignKeyConstraint(
                ["canvas_id"], ["drama_canvases.id"], ondelete="CASCADE",
                name=op.f("fk_drama_canvas_comments_canvas_id_drama_canvases"),
            ),
            sa.ForeignKeyConstraint(
                ["node_id"], ["drama_canvas_nodes.id"], ondelete="CASCADE",
                name=op.f("fk_drama_canvas_comments_node_id_drama_canvas_nodes"),
            ),
            sa.ForeignKeyConstraint(
                ["result_id"], ["drama_canvas_results.id"], ondelete="SET NULL",
                name=op.f("fk_drama_canvas_comments_result_id_drama_canvas_results"),
            ),
            sa.ForeignKeyConstraint(
                ["parent_id"], ["drama_canvas_comments.id"], ondelete="CASCADE",
                name=op.f("fk_drama_canvas_comments_parent_id_drama_canvas_comments"),
            ),
            sa.ForeignKeyConstraint(
                ["author_id"], ["users.id"], ondelete="SET NULL",
                name=op.f("fk_drama_canvas_comments_author_id_users"),
            ),
            sa.ForeignKeyConstraint(
                ["resolved_by_id"], ["users.id"], ondelete="SET NULL",
                name=op.f("fk_drama_canvas_comments_resolved_by_id_users"),
            ),
            sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvas_comments")),
            sa.UniqueConstraint("author_id", "operation_id", name="uq_drama_canvas_comments_author_operation"),
            sqlite_autoincrement=True,
        )
        for column in ("canvas_id", "result_id", "parent_id", "author_id"):
            op.create_index(f"ix_drama_canvas_comments_{column}", "drama_canvas_comments", [column])
        op.create_index(
            "ix_drama_canvas_comments_canvas_parent", "drama_canvas_comments", ["canvas_id", "parent_id", "id"]
        )
        op.create_index("ix_drama_canvas_comments_node", "drama_canvas_comments", ["node_id", "id"])


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql("LOCK TABLE drama_canvas_nodes, drama_canvas_comments IN ACCESS EXCLUSIVE MODE")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_comments LIMIT 1").first():
        raise RuntimeError("仍有短剧画布审片批注记录，请先备份或删除后再降级")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_nodes WHERE type = 'note' LIMIT 1").first():
        raise RuntimeError("仍有短剧画布便签节点，请先备份后再降级")
    sqlite_rebuild = {"recreate": "always"} if db.dialect.name == "sqlite" else {}
    with _sqlite_fk_guard():
        op.drop_table("drama_canvas_comments")
        with op.batch_alter_table("drama_canvas_nodes", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_nodes_type"), type_="check")
            batch.create_check_constraint("type", "type IN ('text','image','video','audio','script')")

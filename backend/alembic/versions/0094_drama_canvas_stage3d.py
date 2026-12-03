"""短剧画布 3D 导演台节点（stage3d）与离屏渲染结果来源（rendered）。"""

from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0094"
down_revision = "0093"
branch_labels = None
depends_on = None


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
            raise RuntimeError("短剧画布 0094 迁移后外键校验失败")
    finally:
        if enabled:
            with op.get_context().autocommit_block():
                bind.exec_driver_sql("PRAGMA foreign_keys=ON")


def upgrade():
    dialect = op.get_bind().dialect.name
    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    sqlite_autoinc = (
        {"recreate": "always", "table_kwargs": {"sqlite_autoincrement": True}} if dialect == "sqlite" else {}
    )
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_nodes", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_nodes_type"), type_="check")
            batch.create_check_constraint(
                "type", "type IN ('text','image','video','audio','script','note','stage3d')"
            )
        with op.batch_alter_table("drama_canvas_results", **sqlite_autoinc) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_results_source"), type_="check")
            batch.create_check_constraint(
                "source", "source IN ('generated','uploaded','extracted','edited','rendered')"
            )


def downgrade():
    db = op.get_bind()
    dialect = db.dialect.name
    if dialect == "postgresql":
        db.exec_driver_sql("LOCK TABLE drama_canvas_nodes, drama_canvas_results IN ACCESS EXCLUSIVE MODE")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_nodes WHERE type = 'stage3d' LIMIT 1").first():
        raise RuntimeError("仍有短剧画布 3D 导演台节点（stage3d），请先备份或删除后再降级")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_results WHERE source = 'rendered' LIMIT 1").first():
        raise RuntimeError("仍有短剧画布 3D 离屏渲染结果（rendered），请先备份或删除后再降级")

    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    sqlite_autoinc = (
        {"recreate": "always", "table_kwargs": {"sqlite_autoincrement": True}} if dialect == "sqlite" else {}
    )
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_results", **sqlite_autoinc) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_results_source"), type_="check")
            batch.create_check_constraint("source", "source IN ('generated','uploaded','extracted','edited')")
        with op.batch_alter_table("drama_canvas_nodes", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_nodes_type"), type_="check")
            batch.create_check_constraint("type", "type IN ('text','image','video','audio','script','note')")

"""章节前后作话独立修订，连载定稿保留确认时的作话。"""

from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0100"
down_revision = "0099"
branch_labels = None
depends_on = None

_CHECK = "ck_chapters_author_note_revision_nonnegative"
_TABLES = ("chapters", "serialization_editions")


@contextmanager
def _sqlite_fk_guard():
    # env.py 统一管理事务和外键开关。两张父表均原位增删列，保留定稿 AUTOINCREMENT 及其高水位。
    db = op.get_bind()
    yield
    if db.dialect.name == "sqlite" and db.exec_driver_sql("PRAGMA foreign_key_check").first() is not None:
        raise RuntimeError("章节作者的话 0100 迁移后外键校验失败")


def upgrade() -> None:
    with _sqlite_fk_guard():
        for table in _TABLES:
            op.add_column(table, sa.Column("author_note_before", sa.Text(), nullable=False, server_default=""))
            op.add_column(table, sa.Column("author_note_after", sa.Text(), nullable=False, server_default=""))
        if op.get_bind().dialect.name == "sqlite":
            # 与 0039 的正文修订号一样使用列级 CHECK，降级时随列移除。
            op.execute(
                "ALTER TABLE chapters ADD COLUMN author_note_revision INTEGER NOT NULL DEFAULT '0'\n"
                f"CONSTRAINT {_CHECK} CHECK (author_note_revision >= 0)"
            )
        else:
            op.add_column(
                "chapters", sa.Column("author_note_revision", sa.Integer(), nullable=False, server_default="0")
            )
            op.create_check_constraint(op.f(_CHECK), "chapters", "author_note_revision >= 0")


def downgrade() -> None:
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql("LOCK TABLE chapters, serialization_editions IN ACCESS EXCLUSIVE MODE")
    elif db.dialect.name == "sqlite":
        db.execute(sa.text("UPDATE alembic_version SET version_num=version_num"))
    else:
        raise RuntimeError("章节作者的话 0100 降级不支持当前数据库")

    for table in _TABLES:
        if db.exec_driver_sql(
            f"SELECT 1 FROM {table} WHERE author_note_before <> '' OR author_note_after <> '' LIMIT 1"
        ).first() is not None:
            raise RuntimeError(f"{table} 仍有非空的作者的话，拒绝有损降级")

    with _sqlite_fk_guard():
        if db.dialect.name == "postgresql":
            op.drop_constraint(op.f(_CHECK), "chapters", type_="check")
        op.drop_column("chapters", "author_note_revision")
        for table in _TABLES:
            op.drop_column(table, "author_note_after")
            op.drop_column(table, "author_note_before")

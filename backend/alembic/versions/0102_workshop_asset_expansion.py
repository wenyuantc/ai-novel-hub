"""创作工坊支持六类资产。"""

import sqlalchemy as sa
from alembic import op

revision = "0102"
down_revision = "0101"
branch_labels = None
depends_on = None

_TABLES = ("workshop_items", "workshop_submissions")
_KIND_CHECK = "kind IN ('style', 'prompt', 'skill', 'prompt_component', 'novel_template', 'drama_workflow')"


def upgrade():
    # SQLite 的重建、外键检查均在 env.py 持有的同一个写事务内完成。
    for table in _TABLES:
        with op.batch_alter_table(table) as batch:
            batch.alter_column("kind", existing_type=sa.String(8), type_=sa.String(32), existing_nullable=False)
            batch.create_check_constraint(op.f(f"ck_{table}_kind"), _KIND_CHECK)
    op.create_index("ix_workshop_items_kind", "workshop_items", ["kind"])


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql("LOCK TABLE workshop_items, workshop_submissions IN ACCESS EXCLUSIVE MODE")
    for table in _TABLES:
        if db.exec_driver_sql(f"SELECT 1 FROM {table} WHERE kind NOT IN ('style', 'prompt') LIMIT 1").first():
            raise RuntimeError("存在扩容工坊资产或投稿记录，拒绝执行有损降级 0102 -> 0101")

    op.drop_index("ix_workshop_items_kind", table_name="workshop_items")
    for table in reversed(_TABLES):
        with op.batch_alter_table(table) as batch:
            batch.drop_constraint(op.f(f"ck_{table}_kind"), type_="check")
            batch.alter_column("kind", existing_type=sa.String(32), type_=sa.String(8), existing_nullable=False)

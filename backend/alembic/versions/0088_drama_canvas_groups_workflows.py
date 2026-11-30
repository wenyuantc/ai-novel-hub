"""短剧无限创作画布扩展：分组框表、节点分组归属与个人跨剧工作流模板表。"""

import sqlalchemy as sa
from alembic import op

revision = "0088"
down_revision = "0087"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "drama_canvas_groups",
        sa.Column("id", sa.String(36), nullable=False),
        sa.Column("canvas_id", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(100), server_default="新建分组", nullable=False),
        sa.Column("color", sa.String(24), server_default="default", nullable=False),
        sa.Column("x", sa.Float(), server_default="0", nullable=False),
        sa.Column("y", sa.Float(), server_default="0", nullable=False),
        sa.Column("width", sa.Float(), server_default="360", nullable=False),
        sa.Column("height", sa.Float(), server_default="260", nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint(
            "color IN ('default','blue','green','amber','purple','rose')",
            name=op.f("ck_drama_canvas_groups_color"),
        ),
        sa.CheckConstraint("width > 0", name=op.f("ck_drama_canvas_groups_width")),
        sa.CheckConstraint("height > 0", name=op.f("ck_drama_canvas_groups_height")),
        sa.ForeignKeyConstraint(
            ["canvas_id"],
            ["drama_canvases.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_groups_canvas_id_drama_canvases"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvas_groups")),
    )
    op.create_index("ix_drama_canvas_groups_canvas_id", "drama_canvas_groups", ["canvas_id"])

    with op.batch_alter_table("drama_canvas_nodes") as batch:
        batch.add_column(sa.Column("group_id", sa.String(36), nullable=True))
        batch.create_foreign_key(
            op.f("fk_drama_canvas_nodes_group_id_drama_canvas_groups"),
            "drama_canvas_groups",
            ["group_id"],
            ["id"],
            ondelete="SET NULL",
        )
        batch.create_index("ix_drama_canvas_nodes_group_id", ["group_id"])

    op.create_table(
        "drama_canvas_workflows",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("owner_id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("description", sa.Text(), server_default="", nullable=False),
        sa.Column("graph", sa.JSON(), server_default="{}", nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.ForeignKeyConstraint(
            ["owner_id"],
            ["users.id"],
            ondelete="CASCADE",
            name=op.f("fk_drama_canvas_workflows_owner_id_users"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_canvas_workflows")),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_drama_canvas_workflows_owner_id", "drama_canvas_workflows", ["owner_id"])


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE drama_canvas_groups, drama_canvas_nodes, drama_canvas_workflows IN ACCESS EXCLUSIVE MODE"
        )
    for table in ("drama_canvas_groups", "drama_canvas_workflows"):
        if db.exec_driver_sql(f"SELECT 1 FROM {table} LIMIT 1").first():
            raise RuntimeError("仍有短剧画布分组或工作流模板数据，请先备份并确认处置方式")
    if db.exec_driver_sql("SELECT 1 FROM drama_canvas_nodes WHERE group_id IS NOT NULL LIMIT 1").first():
        raise RuntimeError("仍有画布节点绑定分组，请先解组或备份后再降级")

    op.drop_table("drama_canvas_workflows")
    with op.batch_alter_table("drama_canvas_nodes") as batch:
        batch.drop_index("ix_drama_canvas_nodes_group_id")
        batch.drop_constraint(
            op.f("fk_drama_canvas_nodes_group_id_drama_canvas_groups"),
            type_="foreignkey",
        )
        batch.drop_column("group_id")
    op.drop_table("drama_canvas_groups")

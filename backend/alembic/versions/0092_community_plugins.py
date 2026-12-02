"""社区插件源、安装记录与卸载后保留的双作用域 KV。"""

import sqlalchemy as sa
from alembic import op

revision = "0092"
down_revision = "0091"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "community_plugin_sources",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("repo", sa.String(200), nullable=False),
        sa.Column("branch", sa.String(100), nullable=False, server_default="main"),
        sa.Column("index_path", sa.String(200), nullable=False, server_default="registry.json"),
        sa.Column("token_encrypted", sa.Text()),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("cached_index", sa.JSON()),
        sa.Column("last_synced_at", sa.DateTime(timezone=True)),
        sa.Column("last_error", sa.String(500)),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("repo", "branch", "index_path", name="uq_community_plugin_sources_target"),
        sa.CheckConstraint("revision >= 1", name="positive_revision"),
        sqlite_autoincrement=True,
    )
    op.create_table(
        "community_plugins",
        sa.Column("plugin_id", sa.String(32), primary_key=True),
        sa.Column("name", sa.String(50), nullable=False),
        sa.Column("description", sa.String(300), nullable=False),
        sa.Column("version", sa.String(32), nullable=False),
        sa.Column("author", sa.String(100), nullable=False, server_default=""),
        sa.Column("homepage", sa.String(500)),
        sa.Column("source_id", sa.Integer(), sa.ForeignKey("community_plugin_sources.id", ondelete="SET NULL")),
        sa.Column("github_repo", sa.String(200), nullable=False),
        sa.Column("github_ref", sa.String(120), nullable=False),
        sa.Column("resolved_sha", sa.String(64)),
        sa.Column("package_sha256", sa.String(64), nullable=False),
        sa.Column("token_encrypted", sa.Text()),
        sa.Column("manifest_json", sa.JSON(), nullable=False),
        sa.Column("storage_relpath", sa.String(255), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("installed_by_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("installed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("last_operation_id", sa.String(36)),
        sa.CheckConstraint("revision >= 1", name="positive_revision"),
    )
    op.create_table(
        "community_plugin_kv",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        # 不引用 community_plugins，默认卸载时保留 KV。
        sa.Column("plugin_id", sa.String(32), nullable=False),
        sa.Column("scope", sa.String(16), nullable=False),
        sa.Column("project_id", sa.Integer(), sa.ForeignKey("projects.id", ondelete="CASCADE")),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE")),
        sa.Column("key", sa.String(128), nullable=False),
        sa.Column("value_json", sa.JSON(), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "(scope = 'project' AND project_id IS NOT NULL AND user_id IS NULL) OR "
            "(scope = 'user' AND user_id IS NOT NULL AND project_id IS NULL)",
            name="scope",
        ),
        sqlite_autoincrement=True,
    )
    op.create_index(
        "uq_community_plugin_kv_project", "community_plugin_kv", ["plugin_id", "project_id", "key"], unique=True,
        sqlite_where=sa.text("scope = 'project'"), postgresql_where=sa.text("scope = 'project'"),
    )
    op.create_index(
        "uq_community_plugin_kv_user", "community_plugin_kv", ["plugin_id", "user_id", "key"], unique=True,
        sqlite_where=sa.text("scope = 'user'"), postgresql_where=sa.text("scope = 'user'"),
    )


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "sqlite":
        # 在读取任何待删除数据前获取写锁；迁移事务由 env.py 统一管理。
        db.exec_driver_sql("UPDATE alembic_version SET version_num=version_num")
    else:
        db.exec_driver_sql(
            "LOCK TABLE community_plugin_sources, community_plugins, community_plugin_kv, admin_audit_logs "
            "IN ACCESS EXCLUSIVE MODE"
        )
    for table in ("community_plugin_sources", "community_plugins", "community_plugin_kv"):
        if db.exec_driver_sql(f"SELECT 1 FROM {table} LIMIT 1").first():
            raise RuntimeError("已有社区插件数据，请先备份并确认处置方式")
    if db.execute(sa.text(
        "SELECT 1 FROM admin_audit_logs WHERE action LIKE :prefix ESCAPE '!' LIMIT 1"
    ), {"prefix": "community!_plugin.%"}).first():
        raise RuntimeError("已有社区插件操作日志，请先备份并确认处置方式")
    op.drop_table("community_plugin_kv")
    op.drop_table("community_plugins")
    op.drop_table("community_plugin_sources")

"""插件参数稀疏覆盖与短剧分镜时长的数据库安全护栏。"""

import sqlalchemy as sa
from alembic import op

revision = "0091"
down_revision = "0090"
branch_labels = None
depends_on = None


def _duration_constraint(lower: int, upper: int) -> None:
    db = op.get_bind()
    sequence = None
    sqlite = db.dialect.name == "sqlite"
    if sqlite:
        # env.py 在事务外关闭 FK，再持有 BEGIN IMMEDIATE；迁移不得自行提交或切换 FK。
        if db.exec_driver_sql("PRAGMA foreign_keys").scalar() != 0:
            raise RuntimeError("请通过迁移专用连接重建短剧分镜表")
        sequence = db.exec_driver_sql("SELECT seq FROM sqlite_sequence WHERE name='drama_shots'").scalar()
    with op.batch_alter_table(
        "drama_shots", recreate="always" if sqlite else "auto", table_kwargs={"sqlite_autoincrement": True},
    ) as batch:
        batch.drop_constraint(op.f("ck_drama_shots_duration"), type_="check")
        batch.create_check_constraint("duration", f"duration_seconds BETWEEN {lower} AND {upper}")
    if sqlite:
        if sequence is not None:
            result = db.execute(
                sa.text("UPDATE sqlite_sequence SET seq=MAX(seq,:seq) WHERE name='drama_shots'"), {"seq": sequence},
            )
            if result.rowcount == 0:
                db.execute(
                    sa.text("INSERT INTO sqlite_sequence(name,seq) VALUES ('drama_shots',:seq)"), {"seq": sequence},
                )
        if db.exec_driver_sql("PRAGMA foreign_key_check").first() is not None:
            raise RuntimeError("短剧分镜 0091 迁移后外键校验失败")


def upgrade():
    op.create_table(
        "feature_plugin_settings",
        sa.Column("plugin_id", sa.String(32), primary_key=True),
        sa.Column("values", sa.JSON(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_operation_id", sa.String(36)),
        sa.CheckConstraint("revision >= 1", name="positive_revision"),
    )
    _duration_constraint(1, 300)


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "sqlite":
        db.exec_driver_sql("UPDATE alembic_version SET version_num=version_num")
    else:
        db.exec_driver_sql(
            "LOCK TABLE feature_plugin_settings, admin_audit_logs, drama_shots IN ACCESS EXCLUSIVE MODE"
        )
    if (db.exec_driver_sql("SELECT 1 FROM feature_plugin_settings LIMIT 1").first()
            or db.exec_driver_sql(
                "SELECT 1 FROM admin_audit_logs WHERE action='feature_plugin.settings_update' LIMIT 1"
            ).first()):
        raise RuntimeError("已有功能插件设置数据或操作日志，请先备份并确认处置方式")
    if db.exec_driver_sql("SELECT 1 FROM drama_shots WHERE duration_seconds NOT BETWEEN 2 AND 30 LIMIT 1").first():
        raise RuntimeError("已有超出旧版本时长范围的分镜，请先备份并确认处置方式")
    _duration_constraint(2, 30)
    op.drop_table("feature_plugin_settings")

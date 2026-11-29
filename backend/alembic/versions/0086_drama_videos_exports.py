"""短剧分镜视频版本与成片导出记录。"""

import sqlalchemy as sa
from alembic import op

revision = "0086"
down_revision = "0085"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "drama_shot_videos",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("shot_id", sa.Integer(), nullable=False),
        sa.Column("job_id", sa.String(36), nullable=True),
        sa.Column("task_id", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(16), server_default="pending", nullable=False),
        sa.Column("media_object_id", sa.String(36), nullable=True),
        sa.Column("poster_object_id", sa.String(36), nullable=True),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("params", sa.JSON(), server_default="{}", nullable=False),
        sa.Column("error_message", sa.Text(), server_default="", nullable=False),
        sa.Column("is_selected", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("status IN ('pending','generating','ready','failed','cancelled')",
                           name=op.f("ck_drama_shot_videos_status")),
        sa.CheckConstraint("NOT is_selected OR status = 'ready'", name=op.f("ck_drama_shot_videos_selected_ready")),
        sa.CheckConstraint(
            "status <> 'ready' OR (media_object_id IS NOT NULL AND duration_ms IS NOT NULL AND duration_ms > 0)",
            name=op.f("ck_drama_shot_videos_ready_object"),
        ),
        sa.CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name=op.f("ck_drama_shot_videos_duration")),
        sa.ForeignKeyConstraint(["shot_id"], ["drama_shots.id"], ondelete="CASCADE",
                                name=op.f("fk_drama_shot_videos_shot_id_drama_shots")),
        sa.ForeignKeyConstraint(["job_id"], ["ai_external_jobs.id"], ondelete="SET NULL",
                                name=op.f("fk_drama_shot_videos_job_id_ai_external_jobs")),
        sa.ForeignKeyConstraint(["task_id"], ["tasks.id"], ondelete="SET NULL",
                                name=op.f("fk_drama_shot_videos_task_id_tasks")),
        sa.ForeignKeyConstraint(["media_object_id"], ["media_objects.id"], ondelete="RESTRICT",
                                name=op.f("fk_drama_shot_videos_media_object_id_media_objects")),
        sa.ForeignKeyConstraint(["poster_object_id"], ["media_objects.id"], ondelete="RESTRICT",
                                name=op.f("fk_drama_shot_videos_poster_object_id_media_objects")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_shot_videos")),
        sa.UniqueConstraint("job_id", name=op.f("uq_drama_shot_videos_job_id")),
        sa.UniqueConstraint("media_object_id", name=op.f("uq_drama_shot_videos_media_object_id")),
        sa.UniqueConstraint("poster_object_id", name=op.f("uq_drama_shot_videos_poster_object_id")),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_drama_shot_videos_shot_id", "drama_shot_videos", ["shot_id"])
    op.create_index("ix_drama_shot_videos_task_id", "drama_shot_videos", ["task_id"])
    op.create_index("uq_drama_shot_videos_selected", "drama_shot_videos", ["shot_id"], unique=True,
                    sqlite_where=sa.text("is_selected"), postgresql_where=sa.text("is_selected"))
    op.create_table(
        "drama_exports",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("episode_id", sa.Integer(), nullable=False),
        sa.Column("task_id", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(12), server_default="pending", nullable=False),
        sa.Column("shot_video_ids", sa.JSON(), server_default="[]", nullable=False),
        sa.Column("params", sa.JSON(), server_default="{}", nullable=False),
        sa.Column("media_object_id", sa.String(36), nullable=True),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("error_message", sa.Text(), server_default="", nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("status IN ('pending','processing','ready','failed')", name=op.f("ck_drama_exports_status")),
        sa.CheckConstraint("(status = 'ready') = (media_object_id IS NOT NULL)",
                           name=op.f("ck_drama_exports_ready_object")),
        sa.CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name=op.f("ck_drama_exports_duration")),
        sa.ForeignKeyConstraint(["episode_id"], ["drama_episodes.id"], ondelete="CASCADE",
                                name=op.f("fk_drama_exports_episode_id_drama_episodes")),
        sa.ForeignKeyConstraint(["task_id"], ["tasks.id"], ondelete="SET NULL",
                                name=op.f("fk_drama_exports_task_id_tasks")),
        sa.ForeignKeyConstraint(["media_object_id"], ["media_objects.id"], ondelete="RESTRICT",
                                name=op.f("fk_drama_exports_media_object_id_media_objects")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_drama_exports")),
        sa.UniqueConstraint("task_id", name=op.f("uq_drama_exports_task_id")),
        sa.UniqueConstraint("media_object_id", name=op.f("uq_drama_exports_media_object_id")),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_drama_exports_episode_id", "drama_exports", ["episode_id"])


def downgrade():
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql("LOCK TABLE drama_shot_videos, drama_exports IN ACCESS EXCLUSIVE MODE")
    for table in ("drama_exports", "drama_shot_videos"):
        if db.exec_driver_sql(f"SELECT 1 FROM {table} LIMIT 1").first():
            raise RuntimeError("仍有短剧视频或成片记录，请先备份并确认处置方式")
    op.drop_table("drama_exports")
    op.drop_table("drama_shot_videos")

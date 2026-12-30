"""阅读器作品配音、句段缓存与有声书。"""

import sqlalchemy as sa
from alembic import op

revision = "0101"
down_revision = "0100"
branch_labels = None
depends_on = None

_TABLES = ("reader_tts_voices", "reader_tts_chapter_cues", "reader_tts_settings",
           "reader_tts_segments", "reader_audiobook_exports")


def _timestamps():
    return [sa.Column(key, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())
            for key in ("created_at", "updated_at")]


def _project(*, primary=False):
    return sa.Column("project_id", sa.Integer(), sa.ForeignKey("projects.id", ondelete="CASCADE"),
                     nullable=False, primary_key=primary)


def upgrade() -> None:
    op.create_table(
        "reader_tts_voices",
        sa.Column("id", sa.Integer(), primary_key=True),
        _project(),
        sa.Column("speaker", sa.String(64), nullable=False),
        sa.Column("voice_id", sa.String(160), nullable=False),
        sa.Column("voice_label", sa.String(160), nullable=False, server_default=""),
        sa.Column("speed", sa.Float(), nullable=False, server_default="1.0"),
        sa.Column("emotion", sa.String(24), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("project_id", "speaker"),
        sa.CheckConstraint("speed >= 0.5 AND speed <= 2.0", name="speed"),
    )
    op.create_table(
        "reader_tts_chapter_cues",
        sa.Column("id", sa.Integer(), primary_key=True),
        _project(),
        sa.Column("chapter_id", sa.Integer(), sa.ForeignKey("chapters.id", ondelete="CASCADE"), nullable=False),
        sa.Column("content_hash", sa.String(64), nullable=False),
        sa.Column("cues", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="0"),
        *_timestamps(),
        sa.UniqueConstraint("chapter_id"),
        sa.CheckConstraint("revision >= 0", name="revision"),
    )
    op.create_table(
        "reader_tts_settings",
        _project(primary=True),
        sa.Column("audio_config_id", sa.Integer(), sa.ForeignKey("ai_configs.id", ondelete="SET NULL")),
        sa.Column("sentence_pause_ms", sa.Integer(), nullable=False, server_default="220"),
        sa.Column("paragraph_pause_ms", sa.Integer(), nullable=False, server_default="480"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="0"),
        _timestamps()[1],
        sa.CheckConstraint("sentence_pause_ms >= 0 AND sentence_pause_ms <= 2000", name="sentence_pause_ms"),
        sa.CheckConstraint("paragraph_pause_ms >= 0 AND paragraph_pause_ms <= 3000", name="paragraph_pause_ms"),
        sa.CheckConstraint("revision >= 0", name="revision"),
    )
    op.create_table(
        "reader_tts_segments",
        sa.Column("id", sa.Integer(), primary_key=True),
        _project(),
        sa.Column("chapter_id", sa.Integer(), sa.ForeignKey("chapters.id", ondelete="SET NULL")),
        sa.Column("segment_hash", sa.String(64), nullable=False),
        sa.Column("media_object_id", sa.String(36), sa.ForeignKey("media_objects.id", ondelete="CASCADE"), nullable=False),
        sa.Column("mime_type", sa.String(40), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=False),
        sa.Column("char_count", sa.Integer(), nullable=False),
        sa.Column("provider", sa.String(32), nullable=False),
        sa.Column("model", sa.String(200), nullable=False),
        sa.Column("voice_id", sa.String(160), nullable=False),
        _timestamps()[0],
        sa.UniqueConstraint("project_id", "segment_hash"),
        sa.CheckConstraint("duration_ms > 0", name="duration_ms"),
        sa.CheckConstraint("char_count > 0", name="char_count"),
        sqlite_autoincrement=True,
    )
    op.create_table(
        "reader_audiobook_exports",
        sa.Column("id", sa.Integer(), primary_key=True),
        _project(),
        sa.Column("created_by_user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("task_id", sa.Integer(), sa.ForeignKey("tasks.id", ondelete="SET NULL")),
        sa.Column("title", sa.String(240), nullable=False),
        sa.Column("format", sa.String(8), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="queued"),
        sa.Column("chapter_ids", sa.JSON(), nullable=False),
        sa.Column("chapter_marks", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("audio_object_id", sa.String(36), sa.ForeignKey("media_objects.id", ondelete="SET NULL")),
        sa.Column("duration_ms", sa.Integer()),
        sa.Column("include_speaker_in_subtitles", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("srt_text", sa.Text(), nullable=False, server_default=""),
        sa.Column("lrc_text", sa.Text(), nullable=False, server_default=""),
        sa.Column("error_detail", sa.String(500), nullable=False, server_default=""),
        *_timestamps(),
        sa.CheckConstraint("format IN ('mp3','m4b')", name="format"),
        sa.CheckConstraint("status IN ('queued','running','succeeded','failed','cancelled')", name="status"),
        sqlite_autoincrement=True,
    )
    for table, columns in {
        "reader_tts_chapter_cues": ("project_id",),
        "reader_tts_settings": ("audio_config_id",),
        "reader_tts_segments": ("chapter_id", "media_object_id"),
        "reader_audiobook_exports": ("project_id", "created_by_user_id", "task_id", "audio_object_id"),
    }.items():
        for column in columns:
            op.create_index(op.f(f"ix_{table}_{column}"), table, [column])


def downgrade() -> None:
    db = op.get_bind()
    if db.dialect.name == "postgresql":
        db.exec_driver_sql(f"LOCK TABLE tasks, {', '.join(_TABLES)} IN ACCESS EXCLUSIVE MODE")
    elif db.dialect.name == "sqlite":
        db.execute(sa.text("UPDATE alembic_version SET version_num=version_num"))
    else:
        raise RuntimeError("阅读器云端配音 0101 降级不支持当前数据库")
    for table in _TABLES:
        if db.exec_driver_sql(f"SELECT 1 FROM {table} LIMIT 1").first():
            raise RuntimeError(f"{table} 仍有云端配音或有声书数据，拒绝有损降级")
    if db.exec_driver_sql(
        "SELECT 1 FROM tasks WHERE kind IN ('reader.tts_synthesize','reader.audiobook_export') "
        "AND status IN ('queued','running','paused') LIMIT 1"
    ).first():
        raise RuntimeError("仍有未结束的阅读器语音合成或有声书导出任务，拒绝有损降级")
    for table in reversed(_TABLES):
        op.drop_table(table)

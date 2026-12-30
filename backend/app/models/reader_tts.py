"""作品的云端配音方案、按句复用的音频和有声书成品。"""

from datetime import datetime

from sqlalchemy import JSON, CheckConstraint, DateTime, ForeignKey, String, Text, UniqueConstraint, func, true
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class ReaderTtsVoice(TimestampMixin, Base):
    __tablename__ = "reader_tts_voices"
    __table_args__ = (
        UniqueConstraint("project_id", "speaker"),
        CheckConstraint("speed >= 0.5 AND speed <= 2.0", name="speed"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    speaker: Mapped[str] = mapped_column(String(64))
    voice_id: Mapped[str] = mapped_column(String(160))
    voice_label: Mapped[str] = mapped_column(String(160), default="", server_default="")
    speed: Mapped[float] = mapped_column(default=1.0, server_default="1.0")
    emotion: Mapped[str] = mapped_column(String(24), default="", server_default="")


class ReaderTtsChapterCue(TimestampMixin, Base):
    __tablename__ = "reader_tts_chapter_cues"
    __table_args__ = (CheckConstraint("revision >= 0", name="revision"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    chapter_id: Mapped[int] = mapped_column(ForeignKey("chapters.id", ondelete="CASCADE"), unique=True)
    content_hash: Mapped[str] = mapped_column(String(64))
    cues: Mapped[list[dict]] = mapped_column(JSON, default=list, server_default="[]")
    revision: Mapped[int] = mapped_column(default=0, server_default="0")


class ReaderTtsSetting(Base):
    __tablename__ = "reader_tts_settings"
    __table_args__ = (
        CheckConstraint("sentence_pause_ms >= 0 AND sentence_pause_ms <= 2000", name="sentence_pause_ms"),
        CheckConstraint("paragraph_pause_ms >= 0 AND paragraph_pause_ms <= 3000", name="paragraph_pause_ms"),
        CheckConstraint("revision >= 0", name="revision"),
    )

    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True)
    audio_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    sentence_pause_ms: Mapped[int] = mapped_column(default=220, server_default="220")
    paragraph_pause_ms: Mapped[int] = mapped_column(default=480, server_default="480")
    revision: Mapped[int] = mapped_column(default=0, server_default="0")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class ReaderTtsSegment(Base):
    __tablename__ = "reader_tts_segments"
    __table_args__ = (
        UniqueConstraint("project_id", "segment_hash"),
        CheckConstraint("duration_ms > 0", name="duration_ms"),
        CheckConstraint("char_count > 0", name="char_count"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    chapter_id: Mapped[int | None] = mapped_column(ForeignKey("chapters.id", ondelete="SET NULL"), index=True)
    segment_hash: Mapped[str] = mapped_column(String(64))
    media_object_id: Mapped[str] = mapped_column(ForeignKey("media_objects.id", ondelete="CASCADE"), index=True)
    mime_type: Mapped[str] = mapped_column(String(40))
    duration_ms: Mapped[int]
    char_count: Mapped[int]
    provider: Mapped[str] = mapped_column(String(32))
    model: Mapped[str] = mapped_column(String(200))
    voice_id: Mapped[str] = mapped_column(String(160))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ReaderAudiobookExport(TimestampMixin, Base):
    __tablename__ = "reader_audiobook_exports"
    __table_args__ = (
        CheckConstraint("format IN ('mp3','m4b')", name="format"),
        CheckConstraint("status IN ('queued','running','succeeded','failed','cancelled')", name="status"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    created_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    task_id: Mapped[int | None] = mapped_column(ForeignKey("tasks.id", ondelete="SET NULL"), index=True)
    title: Mapped[str] = mapped_column(String(240))
    format: Mapped[str] = mapped_column(String(8))
    status: Mapped[str] = mapped_column(String(16), default="queued", server_default="queued")
    chapter_ids: Mapped[list[int]] = mapped_column(JSON)
    chapter_marks: Mapped[list[dict]] = mapped_column(JSON, default=list, server_default="[]")
    audio_object_id: Mapped[str | None] = mapped_column(ForeignKey("media_objects.id", ondelete="SET NULL"), index=True)
    duration_ms: Mapped[int | None]
    include_speaker_in_subtitles: Mapped[bool] = mapped_column(default=True, server_default=true())
    srt_text: Mapped[str] = mapped_column(Text, default="", server_default="")
    lrc_text: Mapped[str] = mapped_column(Text, default="", server_default="")
    error_detail: Mapped[str] = mapped_column(String(500), default="", server_default="")

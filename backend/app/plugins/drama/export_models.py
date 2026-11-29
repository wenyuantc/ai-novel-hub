"""成片引用独立于分镜版本；视频快照不进入单书备份。"""

from sqlalchemy import JSON, CheckConstraint, ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class DramaExport(TimestampMixin, Base):
    __tablename__ = "drama_exports"
    __table_args__ = (
        CheckConstraint("status IN ('pending','processing','ready','failed')", name="status"),
        CheckConstraint("(status = 'ready') = (media_object_id IS NOT NULL)", name="ready_object"),
        CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name="duration"),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    episode_id: Mapped[int] = mapped_column(ForeignKey("drama_episodes.id", ondelete="CASCADE"), index=True)
    task_id: Mapped[int | None] = mapped_column(ForeignKey("tasks.id", ondelete="SET NULL"), unique=True)
    status: Mapped[str] = mapped_column(String(12), default="pending", server_default="pending")
    shot_video_ids: Mapped[list[int]] = mapped_column(JSON, default=list, server_default="[]")
    params: Mapped[dict] = mapped_column(JSON, default=dict, server_default="{}")
    media_object_id: Mapped[str | None] = mapped_column(
        ForeignKey("media_objects.id", ondelete="RESTRICT"), unique=True,
    )
    duration_ms: Mapped[int | None]
    error_message: Mapped[str] = mapped_column(Text, default="", server_default="")

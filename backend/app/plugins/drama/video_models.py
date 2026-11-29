"""分镜视频版本独立于任务历史保留，选择状态由数据库保证互斥。"""

from sqlalchemy import JSON, CheckConstraint, ForeignKey, Index, String, Text, false, text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class DramaShotVideo(TimestampMixin, Base):
    __tablename__ = "drama_shot_videos"
    __table_args__ = (
        CheckConstraint("status IN ('pending','generating','ready','failed','cancelled')", name="status"),
        CheckConstraint("NOT is_selected OR status = 'ready'", name="selected_ready"),
        CheckConstraint(
            "status <> 'ready' OR (media_object_id IS NOT NULL AND duration_ms IS NOT NULL AND duration_ms > 0)",
            name="ready_object",
        ),
        CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name="duration"),
        Index(
            "uq_drama_shot_videos_selected", "shot_id", unique=True,
            sqlite_where=text("is_selected"), postgresql_where=text("is_selected"),
        ),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    shot_id: Mapped[int] = mapped_column(ForeignKey("drama_shots.id", ondelete="CASCADE"), index=True)
    job_id: Mapped[str | None] = mapped_column(ForeignKey("ai_external_jobs.id", ondelete="SET NULL"), unique=True)
    task_id: Mapped[int | None] = mapped_column(ForeignKey("tasks.id", ondelete="SET NULL"), index=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", server_default="pending")
    media_object_id: Mapped[str | None] = mapped_column(
        ForeignKey("media_objects.id", ondelete="RESTRICT"), unique=True
    )
    poster_object_id: Mapped[str | None] = mapped_column(
        ForeignKey("media_objects.id", ondelete="RESTRICT"), unique=True
    )
    duration_ms: Mapped[int | None]
    params: Mapped[dict] = mapped_column(JSON, default=dict, server_default="{}")
    error_message: Mapped[str] = mapped_column(Text, default="", server_default="")
    is_selected: Mapped[bool] = mapped_column(default=False, server_default=false())

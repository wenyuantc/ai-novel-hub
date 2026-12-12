"""短剧无限创作画布的数据模型：结构（画布、节点、连线）与结果分表存储。"""

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    false,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin

CANVAS_NODE_TYPES = ("text", "image", "video", "audio", "script", "note", "stage3d")
CANVAS_REF_TYPES = ("look", "scene", "prop", "shot")
CANVAS_GROUP_COLORS = ("default", "blue", "green", "amber", "purple", "rose")
CANVAS_NOTE_COLORS = CANVAS_GROUP_COLORS
CANVAS_COMMENT_TARGET_TYPES = ("canvas", "image", "video", "audio", "node")
CANVAS_EDGE_ROLES = ("default", "first_frame", "last_frame", "reference", "audio", "motion_ref", "style_ref")
CANVAS_RESULT_STATUSES = ("pending", "generating", "ready", "failed", "cancelled")
CANVAS_RESULT_SOURCES = ("generated", "uploaded", "extracted", "edited", "rendered")
CANVAS_EXPORT_STATUSES = ("pending", "processing", "ready", "failed")


def _default_viewport() -> dict[str, float]:
    return {"x": 0.0, "y": 0.0, "zoom": 1.0}


class DramaCanvas(TimestampMixin, Base):
    """剧级创作画布；结构变更递增 revision，后台生成结果不改变 revision。"""

    __tablename__ = "drama_canvases"
    __table_args__ = (
        CheckConstraint("revision >= 0", name="revision"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    series_id: Mapped[int] = mapped_column(ForeignKey("drama_series.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(200))
    viewport: Mapped[dict[str, Any]] = mapped_column(
        JSON, default=_default_viewport, server_default='{"x":0,"y":0,"zoom":1}'
    )
    timeline: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, server_default="{}")
    revision: Mapped[int] = mapped_column(default=0, server_default="0")


class DramaCanvasGroup(TimestampMixin, Base):
    """画布分组框；用于模块化管理节点与整组运行，节点通过 group_id 归属。"""

    __tablename__ = "drama_canvas_groups"
    __table_args__ = (
        CheckConstraint(
            "color IN ('default','blue','green','amber','purple','rose')",
            name="color",
        ),
        CheckConstraint("width > 0", name="width"),
        CheckConstraint("height > 0", name="height"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), index=True)
    title: Mapped[str] = mapped_column(String(100), default="新建分组", server_default="新建分组")
    color: Mapped[str] = mapped_column(String(24), default="default", server_default="default")
    x: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    y: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    width: Mapped[float] = mapped_column(Float, default=360.0, server_default="360")
    height: Mapped[float] = mapped_column(Float, default=260.0, server_default="260")


class DramaCanvasNode(TimestampMixin, Base):
    """画布节点；客户端生成 UUID 作为主键，引用节点仅存来源指向。"""

    __tablename__ = "drama_canvas_nodes"
    __table_args__ = (
        CheckConstraint("type IN ('text','image','video','audio','script','note','stage3d')", name="type"),
        CheckConstraint("(ref_type IS NULL) = (ref_id IS NULL)", name="ref_pair"),
        CheckConstraint("ref_type IS NULL OR ref_type IN ('look','scene','prop','shot')", name="ref_type"),
        CheckConstraint("ref_id IS NULL OR ref_id >= 0", name="ref_id"),
        CheckConstraint(
            "(ref_type IS NULL) OR (ref_type IN ('look','scene','prop') AND type = 'image') "
            "OR (ref_type = 'shot' AND type = 'video')",
            name="ref_node_type",
        ),
        CheckConstraint("width IS NULL OR width > 0", name="width"),
        CheckConstraint("height IS NULL OR height > 0", name="height"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), index=True)
    group_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("drama_canvas_groups.id", ondelete="SET NULL"), index=True, nullable=True
    )
    type: Mapped[str] = mapped_column(String(16))
    x: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    y: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    width: Mapped[float | None] = mapped_column(Float, nullable=True)
    height: Mapped[float | None] = mapped_column(Float, nullable=True)
    ref_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    ref_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    text: Mapped[str] = mapped_column(Text, default="", server_default="")
    settings: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, server_default="{}")
    current_result_id: Mapped[int | None] = mapped_column(
        ForeignKey("drama_canvas_results.id", ondelete="SET NULL", use_alter=True), index=True, nullable=True
    )


class DramaCanvasEdge(Base):
    """节点连线：上游内容作为下游生成的输入；删除节点时级联删除。"""

    __tablename__ = "drama_canvas_edges"
    __table_args__ = (
        CheckConstraint("source_id <> target_id", name="no_self_loop"),
        CheckConstraint(
            "role IN ('default','first_frame','last_frame','reference','audio','motion_ref','style_ref')",
            name="role",
        ),
    )

    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), primary_key=True)
    source_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("drama_canvas_nodes.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    target_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("drama_canvas_nodes.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    role: Mapped[str] = mapped_column(String(24), default="default", server_default="default")


class DramaCanvasResult(TimestampMixin, Base):
    """画布节点生成、上传、抽帧或精修的结果历史；独立于画布修订号，每节点最多保留 24 条。"""

    __tablename__ = "drama_canvas_results"
    __table_args__ = (
        CheckConstraint("kind IN ('text','image','video','audio','script')", name="kind"),
        CheckConstraint("status IN ('pending','generating','ready','failed','cancelled')", name="status"),
        CheckConstraint("source IN ('generated','uploaded','extracted','edited','rendered')", name="source"),
        CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name="duration"),
        CheckConstraint(
            "kind IN ('text','script') OR status <> 'ready' OR media_object_id IS NOT NULL",
            name="ready_media",
        ),
        CheckConstraint(
            "kind NOT IN ('video','audio') OR status <> 'ready' OR (duration_ms IS NOT NULL AND duration_ms > 0)",
            name="ready_video_duration",
        ),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    node_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("drama_canvas_nodes.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(String(16))
    text: Mapped[str] = mapped_column(Text, default="", server_default="")
    media_object_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("media_objects.id", ondelete="RESTRICT"), unique=True
    )
    poster_object_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("media_objects.id", ondelete="RESTRICT"), unique=True
    )
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    job_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("ai_external_jobs.id", ondelete="SET NULL"), unique=True
    )
    task_id: Mapped[int | None] = mapped_column(ForeignKey("tasks.id", ondelete="SET NULL"), index=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", server_default="pending")
    params: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, server_default="{}")
    error_message: Mapped[str] = mapped_column(Text, default="", server_default="")
    source: Mapped[str] = mapped_column(String(16), default="generated", server_default="generated")


class DramaCanvasComment(TimestampMixin, Base):
    """独立于结构修订号的审片批注；仅允许顶层批注与一层回复。"""

    __tablename__ = "drama_canvas_comments"
    __table_args__ = (
        CheckConstraint("target_type IN ('canvas','image','video','audio','node')", name="target_type"),
        CheckConstraint("(anchor_x IS NULL) = (anchor_y IS NULL)", name="anchor_pair"),
        CheckConstraint("timecode_ms IS NULL OR (timecode_ms >= 0 AND timecode_ms <= 3600000)", name="timecode"),
        CheckConstraint(
            "parent_id IS NOT NULL OR target_type <> 'canvas' OR "
            "(node_id IS NULL AND anchor_x IS NOT NULL AND anchor_y IS NOT NULL AND timecode_ms IS NULL)",
            name="canvas_anchor",
        ),
        CheckConstraint("parent_id IS NOT NULL OR target_type = 'canvas' OR node_id IS NOT NULL", name="node_required"),
        CheckConstraint("parent_id IS NULL OR parent_id <> id", name="parent_not_self"),
        CheckConstraint(
            "parent_id IS NULL OR (anchor_x IS NULL AND anchor_y IS NULL AND timecode_ms IS NULL AND NOT resolved)",
            name="reply_clean",
        ),
        UniqueConstraint("author_id", "operation_id", name="uq_drama_canvas_comments_author_operation"),
        Index("ix_drama_canvas_comments_canvas_parent", "canvas_id", "parent_id", "id"),
        Index("ix_drama_canvas_comments_node", "node_id", "id"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), index=True)
    node_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("drama_canvas_nodes.id", ondelete="CASCADE"), nullable=True
    )
    result_id: Mapped[int | None] = mapped_column(
        ForeignKey("drama_canvas_results.id", ondelete="SET NULL"), index=True, nullable=True
    )
    # 媒体结果被删除后，仍可区别“曾绑定版本”与单书导入的无绑定状态。
    result_id_snapshot: Mapped[int | None] = mapped_column(Integer, nullable=True)
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("drama_canvas_comments.id", ondelete="CASCADE"), index=True, nullable=True
    )
    target_type: Mapped[str] = mapped_column(String(16))
    anchor_x: Mapped[float | None] = mapped_column(Float, nullable=True)
    anchor_y: Mapped[float | None] = mapped_column(Float, nullable=True)
    timecode_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    body: Mapped[str] = mapped_column(Text)
    author_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), index=True, nullable=True
    )
    author_name: Mapped[str] = mapped_column(String(64))
    operation_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    resolved: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false(), nullable=False)
    resolved_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    resolved_by_name: Mapped[str | None] = mapped_column(String(64), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class DramaCanvasWorkflow(TimestampMixin, Base):
    """个人跨剧复用的画布工作流模板（账号级资产，不随单书备份导出）。"""

    __tablename__ = "drama_canvas_workflows"
    __table_args__ = ({"sqlite_autoincrement": True},)

    id: Mapped[int] = mapped_column(primary_key=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    graph: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, server_default="{}")


class DramaCanvasExport(TimestampMixin, Base):
    """画布时间线多轨混流导出的成片历史记录（媒体对象归属本项目 drama 插件）。"""

    __tablename__ = "drama_canvas_exports"
    __table_args__ = (
        CheckConstraint("status IN ('pending','processing','ready','failed')", name="status"),
        CheckConstraint("duration_ms IS NULL OR duration_ms > 0", name="duration"),
        CheckConstraint(
            "status <> 'ready' OR (media_object_id IS NOT NULL AND duration_ms IS NOT NULL AND duration_ms > 0)",
            name="ready_object",
        ),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), index=True)
    task_id: Mapped[int | None] = mapped_column(ForeignKey("tasks.id", ondelete="SET NULL"), index=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", server_default="pending")
    params: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, server_default="{}")
    media_object_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("media_objects.id", ondelete="RESTRICT"), unique=True
    )
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    error_message: Mapped[str] = mapped_column(Text, default="", server_default="")


class DramaCanvasModelPreference(Base):
    """操作账号在当前画布选择的模型偏好（含配音/配乐/音效分模式槽位），不参与画布 revision 与单书备份。"""

    __tablename__ = "drama_canvas_model_preferences"
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True)
    text_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    image_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    video_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    audio_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    audio_bgm_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True
    )
    audio_sfx_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True
    )
    lip_sync_config_id: Mapped[int | None] = mapped_column(ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True)
    image_remove_bg_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True
    )
    image_upscale_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True
    )
    video_upscale_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True
    )
    video_interpolate_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("ai_configs.id", ondelete="SET NULL"), index=True
    )

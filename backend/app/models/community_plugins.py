from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    false,
    func,
    text,
    true,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class CommunityPluginSource(TimestampMixin, Base):
    __tablename__ = "community_plugin_sources"
    __table_args__ = (
        UniqueConstraint("repo", "branch", "index_path", name="uq_community_plugin_sources_target"),
        CheckConstraint("revision >= 1", name="positive_revision"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(80))
    repo: Mapped[str] = mapped_column(String(200))
    branch: Mapped[str] = mapped_column(String(100), server_default="main")
    index_path: Mapped[str] = mapped_column(String(200), server_default="registry.json")
    token_encrypted: Mapped[str | None] = mapped_column(Text)
    enabled: Mapped[bool] = mapped_column(Boolean, server_default=true())
    cached_index: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON)
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(String(500))
    revision: Mapped[int] = mapped_column(Integer)


class CommunityPlugin(Base):
    __tablename__ = "community_plugins"
    __table_args__ = (CheckConstraint("revision >= 1", name="positive_revision"),)

    plugin_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    name: Mapped[str] = mapped_column(String(50))
    description: Mapped[str] = mapped_column(String(300))
    version: Mapped[str] = mapped_column(String(32))
    author: Mapped[str] = mapped_column(String(100), server_default="")
    homepage: Mapped[str | None] = mapped_column(String(500))
    source_id: Mapped[int | None] = mapped_column(ForeignKey("community_plugin_sources.id", ondelete="SET NULL"))
    github_repo: Mapped[str] = mapped_column(String(200))
    github_ref: Mapped[str] = mapped_column(String(120))
    resolved_sha: Mapped[str | None] = mapped_column(String(64))
    package_sha256: Mapped[str] = mapped_column(String(64))
    token_encrypted: Mapped[str | None] = mapped_column(Text)
    manifest_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    storage_relpath: Mapped[str] = mapped_column(String(255))
    enabled: Mapped[bool] = mapped_column(Boolean, server_default=false())
    revision: Mapped[int] = mapped_column(Integer)
    installed_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    installed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(),
    )
    last_operation_id: Mapped[str | None] = mapped_column(String(36))


class CommunityPluginKv(Base):
    __tablename__ = "community_plugin_kv"
    __table_args__ = (
        CheckConstraint(
            "(scope = 'project' AND project_id IS NOT NULL AND user_id IS NULL) OR "
            "(scope = 'user' AND user_id IS NOT NULL AND project_id IS NULL)",
            name="scope",
        ),
        Index(
            "uq_community_plugin_kv_project", "plugin_id", "project_id", "key", unique=True,
            sqlite_where=text("scope = 'project'"), postgresql_where=text("scope = 'project'"),
        ),
        Index(
            "uq_community_plugin_kv_user", "plugin_id", "user_id", "key", unique=True,
            sqlite_where=text("scope = 'user'"), postgresql_where=text("scope = 'user'"),
        ),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # 卸载默认保留 KV；这里刻意不引用 community_plugins 的外键。
    plugin_id: Mapped[str] = mapped_column(String(32))
    scope: Mapped[str] = mapped_column(String(16))
    project_id: Mapped[int | None] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    key: Mapped[str] = mapped_column(String(128))
    value_json: Mapped[Any] = mapped_column(JSON, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(),
    )

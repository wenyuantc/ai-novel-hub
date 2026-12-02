"""社区插件管理请求与显式安全投影；凭据只允许进入请求。"""

from datetime import datetime
from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.community_plugins.manifest import normalize_repo, safe_relative_path, validate_ref
from app.schemas.community_plugin_public import CommunityPluginPublicOut as CommunityPluginPublicOut


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CommunitySourceCreate(_StrictModel):
    name: str = Field(min_length=1, max_length=80)
    repo: str = Field(min_length=1, max_length=250)
    branch: str = Field(default="main", min_length=1, max_length=100)
    index_path: str = Field(default="registry.json", min_length=1, max_length=200)
    enabled: bool = True
    token: str | None = Field(default=None, max_length=2000, repr=False)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("源名称不能为空")
        return value.strip()

    @field_validator("repo")
    @classmethod
    def clean_repo(cls, value: str) -> str:
        return normalize_repo(value)

    @field_validator("branch")
    @classmethod
    def clean_branch(cls, value: str) -> str:
        return validate_ref(value)

    @field_validator("index_path")
    @classmethod
    def clean_path(cls, value: str) -> str:
        return safe_relative_path(value)


class CommunitySourceUpdate(_StrictModel):
    revision: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=80)
    repo: str | None = Field(default=None, min_length=1, max_length=250)
    branch: str | None = Field(default=None, min_length=1, max_length=100)
    index_path: str | None = Field(default=None, min_length=1, max_length=200)
    enabled: bool | None = None
    token: str | None = Field(default=None, max_length=2000, repr=False)

    @model_validator(mode="after")
    def clean_update(self) -> Self:
        for key in self.model_fields_set - {"revision", "token"}:
            if getattr(self, key) is None:
                raise ValueError("源配置字段不能为 null")
        if self.name is not None:
            if not self.name.strip():
                raise ValueError("源名称不能为空")
            self.name = self.name.strip()
        if self.repo is not None:
            self.repo = normalize_repo(self.repo)
        if self.branch is not None:
            self.branch = validate_ref(self.branch)
        if self.index_path is not None:
            self.index_path = safe_relative_path(self.index_path)
        return self


class CommunityRevision(_StrictModel):
    revision: int = Field(ge=1)


class CommunityPluginInstall(_StrictModel):
    source_id: int | None = Field(default=None, ge=1)
    entry_id: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9_]{1,31}$")
    github_repo: str | None = Field(default=None, max_length=250)
    github_ref: str | None = Field(default=None, min_length=1, max_length=120)
    token: str | None = Field(default=None, max_length=2000, repr=False)
    enable_after_install: bool = False

    @model_validator(mode="after")
    def validate_origin(self) -> Self:
        if self.source_id is not None:
            if self.entry_id is None or self.github_repo is not None or self.github_ref is not None:
                raise ValueError("源安装需要 source_id 与 entry_id，不能同时指定 GitHub 仓库或版本")
            if "token" in self.model_fields_set:
                raise ValueError("源安装使用源中配置的访问凭据")
        elif self.github_repo is None or self.entry_id is not None:
            raise ValueError("请选择源条目，或指定 GitHub 仓库")
        if self.github_repo is not None:
            self.github_repo = normalize_repo(self.github_repo)
        if self.github_ref is not None:
            self.github_ref = validate_ref(self.github_ref)
        return self


class CommunityPluginUpdate(CommunityRevision):
    github_ref: str | None = Field(default=None, min_length=1, max_length=120)
    token: str | None = Field(default=None, max_length=2000, repr=False)

    @field_validator("github_ref")
    @classmethod
    def clean_ref(cls, value: str | None) -> str | None:
        return validate_ref(value) if value is not None else None


class CommunityPluginEnabled(CommunityRevision):
    enabled: bool


class CommunitySourceOut(_StrictModel):
    id: int
    name: str
    repo: str
    branch: str
    index_path: str
    enabled: bool
    has_token: bool
    cached_index: list[dict[str, Any]] | None
    last_synced_at: datetime | None
    last_error: str | None
    revision: int
    created_at: datetime
    updated_at: datetime


class CommunitySourceListOut(_StrictModel):
    items: list[CommunitySourceOut]


class CommunityPluginOut(_StrictModel):
    id: str
    name: str
    description: str
    version: str
    author: str
    homepage: str | None
    source_id: int | None
    github_repo: str
    github_ref: str
    resolved_sha: str | None
    package_sha256: str
    enabled: bool
    revision: int
    has_token: bool
    has_settings: bool
    permissions: list[str]
    csp_connect_src: list[str]
    manifest_json: dict[str, Any]
    installed_at: datetime
    updated_at: datetime


class CommunityPluginListOut(_StrictModel):
    items: list[CommunityPluginOut]


class CommunityLaunchIn(_StrictModel):
    project_id: int | None = Field(default=None, ge=1, le=2_147_483_647)
    page_path: str | None = Field(default=None, min_length=1, max_length=200)

    @field_validator("page_path")
    @classmethod
    def clean_path(cls, value: str | None) -> str | None:
        return safe_relative_path(value) if value is not None else None


class CommunityProjectCapabilities(_StrictModel):
    can_read: bool
    can_edit_content: bool
    can_use_ai: bool


class CommunityLaunchOut(_StrictModel):
    plugin_id: str
    version: str
    launch_url: str
    permissions: list[str]
    csp_connect_src: list[str]
    has_settings: bool
    project_capabilities: CommunityProjectCapabilities | None


class CommunityKvPutIn(_StrictModel):
    # Field(...) 区分遗漏字段与明确写入 JSON null。
    value: Any = Field(...)


class CommunityKvOut(_StrictModel):
    key: str
    value: Any


class CommunityKvListOut(_StrictModel):
    items: list[CommunityKvOut]


class CommunityHostReadIn(_StrictModel):
    action: Literal[
        "project.get", "chapters.list", "chapters.get", "characters.list", "world.list", "outlines.list",
        "organizations.list", "relationships.list",
    ]
    project_id: int = Field(ge=1, le=2_147_483_647)
    params: dict[str, Any] = Field(default_factory=dict)


class CommunityHostWriteIn(_StrictModel):
    action: Literal[
        "chapters.create", "chapters.update", "characters.create", "characters.update", "world.create", "world.update",
    ]
    project_id: int = Field(ge=1, le=2_147_483_647)
    params: dict[str, Any] = Field(default_factory=dict)


class CommunityAIMessage(_StrictModel):
    role: Literal["system", "user", "assistant"]
    content: str = Field(max_length=48_000)


class CommunityAICompleteIn(_StrictModel):
    messages: list[CommunityAIMessage] = Field(min_length=1, max_length=20)
    project_id: int | None = Field(default=None, ge=1, le=2_147_483_647)
    ai_config_id: int | None = Field(default=None, ge=1, le=2_147_483_647)
    temperature: float | None = Field(default=None, ge=0, le=2, allow_inf_nan=False)
    max_tokens: int | None = Field(default=None, ge=1, le=8192)

    @model_validator(mode="after")
    def bound_messages(self) -> Self:
        if sum(len(message.content) for message in self.messages) > 48_000:
            raise ValueError("消息总字符数不能超过 48000")
        return self

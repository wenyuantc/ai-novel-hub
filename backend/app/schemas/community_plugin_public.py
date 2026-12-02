"""公开配置使用的叶子 schema，不依赖插件服务、注册表或应用配置。"""

from pydantic import BaseModel, ConfigDict, Field, field_validator

NAV_ICONS = frozenset({
    "appstore", "chart", "book", "bulb", "tool", "edit", "cluster", "compass", "file", "robot",
})


def safe_relative_path(value: str) -> str:
    """跨平台路径均按正斜杠相对路径处理，不允许自动折叠危险段。"""
    if (type(value) is not str or not value or value.startswith("/") or "\\" in value
            or any(ord(char) < 32 for char in value) or any(char in value for char in (":", "?", "#"))
            or any(part in {"", ".", ".."} for part in value.split("/"))):
        raise ValueError("必须提供安全的相对路径")
    return value


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, serialize_by_alias=True)


class CommunityPluginNav(_StrictModel):
    group: str = Field(default="社区扩展", min_length=1, max_length=50)
    label: str = Field(min_length=1, max_length=50)
    icon: str = "appstore"

    @field_validator("icon")
    @classmethod
    def _icon(cls, value: str) -> str:
        if value not in NAV_ICONS:
            raise ValueError("插件导航图标不在白名单中")
        return value


class CommunityPluginPage(_StrictModel):
    path: str = Field(min_length=1, max_length=200)
    entry: str = Field(default="index.html", min_length=1, max_length=200)
    nav: CommunityPluginNav | None = None

    @field_validator("entry", "path")
    @classmethod
    def _path(cls, value: str) -> str:
        return safe_relative_path(value)


class CommunityPluginPages(_StrictModel):
    global_: list[CommunityPluginPage] = Field(default_factory=list, alias="global", max_length=100)
    project: list[CommunityPluginPage] = Field(default_factory=list, max_length=100)


class CommunityPluginPublicOut(_StrictModel):
    id: str
    name: str
    description: str
    version: str
    pages: CommunityPluginPages
    permissions: list[str]
    has_settings: bool

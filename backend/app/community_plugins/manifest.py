"""外部插件清单与市场目录的唯一解析边界。"""

import ipaddress
import json
import re
from dataclasses import asdict
from typing import Annotated, Any, Literal, Self
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from app.core.errors import BadRequestError
from app.plugins.settings_schema import (
    PluginSettingField,
    PluginSettingGroup,
    PluginSettingOption,
    PluginSettingsSchema,
    validate_settings_schema,
)
from app.schemas.community_plugin_public import NAV_ICONS as NAV_ICONS
from app.schemas.community_plugin_public import CommunityPluginNav as CommunityPluginNav
from app.schemas.community_plugin_public import CommunityPluginPage as CommunityPluginPage
from app.schemas.community_plugin_public import CommunityPluginPages, safe_relative_path

PLUGIN_ID_PATTERN = r"^[a-z][a-z0-9_]{1,31}$"
PLUGIN_PERMISSIONS = frozenset({
    "project:read", "chapters:read", "characters:read", "world:read", "outlines:read",
    "organizations:read", "relationships:read", "settings:read", "chapters:write",
    "characters:write", "world:write", "kv:read", "kv:write", "ai:invoke",
})
PluginId = Annotated[str, Field(pattern=PLUGIN_ID_PATTERN)]
PluginPermission = Literal[
    "project:read", "chapters:read", "characters:read", "world:read", "outlines:read",
    "organizations:read", "relationships:read", "settings:read", "chapters:write",
    "characters:write", "world:write", "kv:read", "kv:write", "ai:invoke",
]


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, serialize_by_alias=True)


def _nonempty_text(value: str) -> str:
    if not value.strip():
        raise ValueError("名称和版本不能为空")
    return value


def normalize_repo(value: str) -> str:
    """只接受 GitHub 仓库身份，拒绝凭据、任意 URL 与多余路径。"""
    if type(value) is not str or not value or value != value.strip():
        raise ValueError("GitHub 仓库格式应为 owner/repo")
    repo = value
    if "://" in repo:
        parts = urlsplit(repo)
        if (parts.scheme != "https" or parts.netloc.lower() != "github.com"
                or parts.query or parts.fragment):
            raise ValueError("仅支持 GitHub 官方 HTTPS 仓库地址")
        repo = parts.path.removeprefix("/").removesuffix("/")
    if repo.endswith(".git"):
        repo = repo[:-4]
    pieces = repo.split("/")
    if (len(pieces) != 2 or not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?", pieces[0])
            or not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", pieces[1]) or pieces[1] in {".", ".."}):
        raise ValueError("GitHub 仓库格式应为 owner/repo")
    return repo.lower()


def validate_ref(value: str) -> str:
    if (type(value) is not str or not 1 <= len(value) <= 120 or value != value.strip()
            or any(char.isspace() or ord(char) < 32 for char in value)
            or any(char in value for char in "~^:?*[\\") or ".." in value or "@{" in value
            or value.startswith(("/", "-")) or value.endswith(("/", "."))
            or any(not part or part.startswith(".") or part.endswith(".lock") for part in value.split("/"))):
        raise ValueError("GitHub 分支或版本引用格式无效")
    return value


class _SettingOption(_StrictModel):
    value: str
    label: str = Field(min_length=1, max_length=100)


class _SettingGroup(_StrictModel):
    key: str
    label: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=1000)


class _SettingField(_StrictModel):
    key: str
    group: str
    label: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=1000)
    value_type: Literal["integer", "boolean", "string", "select"]
    default: int | bool | str
    unit: str = Field(default="", max_length=100)
    min_value: int | None = None
    max_value: int | None = None
    max_length: int | None = None
    options: list[_SettingOption] = Field(default_factory=list, max_length=200)
    public: bool = True


class _SettingsSchema(_StrictModel):
    groups: list[_SettingGroup] = Field(min_length=1, max_length=100)
    fields: list[_SettingField] = Field(min_length=1, max_length=200)


def parse_settings_schema(data: dict[str, Any]) -> PluginSettingsSchema:
    """JSON 只能声明字段，不能携带 Python 校验器或任何可执行对象。"""
    try:
        model = _SettingsSchema.model_validate(data)
        schema = PluginSettingsSchema(
            groups=tuple(PluginSettingGroup(**group.model_dump()) for group in model.groups),
            fields=tuple(PluginSettingField(
                **field.model_dump(exclude={"options"}),
                options=tuple(PluginSettingOption(**option.model_dump()) for option in field.options),
            ) for field in model.fields),
        )
        validate_settings_schema(schema)
    except (ValidationError, ValueError, TypeError):
        raise BadRequestError("插件 settings_schema 定义无效") from None
    return schema


def _public_origin(value: str) -> str:
    parts = urlsplit(value)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None or parts.password is not None
            or parts.path or parts.query or parts.fragment or "*" in value or parts.netloc.endswith(":")
            or value != value.strip()
            or any(char.isspace() or ord(char) < 32 for char in value)):
        raise ValueError("外连地址必须为无通配符的公网 HTTPS 域名及可选端口")
    host = parts.hostname.lower()
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise ValueError("外连地址不允许 IP 地址")
    labels = host.split(".")
    if (len(host) > 253 or len(labels) < 2
            or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels)
            or not re.fullmatch(r"[a-z][a-z0-9-]{1,62}", labels[-1])
            or labels[-1] in {"localhost", "local", "internal", "lan", "home", "test", "invalid"}):
        raise ValueError("外连地址必须使用公网域名")
    try:
        port = parts.port
    except ValueError:
        raise ValueError("外连地址端口无效") from None
    if port is not None and port < 1:
        raise ValueError("外连地址端口无效")
    return f"https://{host}" + (f":{port}" if port is not None else "")


class CommunityPluginManifest(_StrictModel):
    schema_version: int = Field(ge=1, le=1)
    id: PluginId
    name: str = Field(min_length=1, max_length=50)
    description: str = Field(default="", max_length=300)
    version: str = Field(min_length=1, max_length=32)
    author: str = Field(default="", max_length=100)
    homepage: str | None = Field(default=None, max_length=500)
    runtime: Literal["sandbox_iframe"]
    remote: None = None
    entry: str = Field(default="index.html", min_length=1, max_length=200)
    pages: CommunityPluginPages = Field(default_factory=CommunityPluginPages)
    permissions: list[PluginPermission] = Field(default_factory=list, max_length=len(PLUGIN_PERMISSIONS))
    csp_connect_src: list[str] = Field(default_factory=list, max_length=50)
    settings_schema: dict[str, Any] | None = None

    @field_validator("remote", mode="before")
    @classmethod
    def _remote(cls, value: Any) -> None:
        if value is not None:
            raise ValueError("当前宿主版本暂不支持 L3 远程后端插件")
        return None

    _nonempty = field_validator("name", "version")(_nonempty_text)

    @field_validator("entry")
    @classmethod
    def _entry(cls, value: str) -> str:
        return safe_relative_path(value)

    @field_validator("homepage")
    @classmethod
    def _homepage(cls, value: str | None) -> str | None:
        if value is not None:
            parts = urlsplit(value)
            if (parts.scheme != "https" or not parts.hostname
                    or parts.username is not None or parts.password is not None
                    or any(char.isspace() or ord(char) < 32 for char in value)):
                raise ValueError("插件主页仅允许 HTTPS 地址")
            try:
                _ = parts.port
            except ValueError:
                raise ValueError("插件主页端口无效") from None
        return value

    @field_validator("permissions")
    @classmethod
    def _permissions(cls, value: list[PluginPermission]) -> list[PluginPermission]:
        if len(value) != len(set(value)):
            raise ValueError("插件权限不能重复")
        return value

    @field_validator("csp_connect_src")
    @classmethod
    def _origins(cls, value: list[str]) -> list[str]:
        origins = [_public_origin(origin) for origin in value]
        if len(origins) != len(set(origins)):
            raise ValueError("插件外连域名不能重复")
        return origins

    @field_validator("settings_schema")
    @classmethod
    def _settings(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if value is None:
            return None
        schema = asdict(parse_settings_schema(value))
        schema.pop("validator")
        # dataclass 中的 tuple 还原为 JSON 数组，持久格式始终与外部声明一致。
        return json.loads(json.dumps(schema, ensure_ascii=False))

    @model_validator(mode="after")
    def _pages(self) -> Self:
        paths: set[str] = set()
        for page in [*self.pages.global_, *self.pages.project]:
            if page.path.split("/")[0] != self.id:
                raise ValueError("插件页面路径首段必须等于插件标识")
            if page.path in paths:
                raise ValueError("插件页面路径不能重复")
            paths.add(page.path)
        return self


class RegistryEntry(_StrictModel):
    id: PluginId
    name: str = Field(min_length=1, max_length=50)
    description: str = Field(default="", max_length=300)
    version: str = Field(min_length=1, max_length=32)
    author: str = Field(default="", max_length=100)
    repo: str = Field(min_length=1, max_length=200)
    ref: str | None = None
    asset_name: str | None = Field(default=None, min_length=1, max_length=200)
    sha256: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")
    permissions: list[PluginPermission] = Field(default_factory=list, max_length=len(PLUGIN_PERMISSIONS))
    tags: list[Annotated[str, Field(min_length=1, max_length=32)]] = Field(default_factory=list, max_length=20)

    _repo = field_validator("repo")(normalize_repo)
    _nonempty = field_validator("name", "version")(_nonempty_text)

    @field_validator("ref")
    @classmethod
    def _ref(cls, value: str | None) -> str | None:
        return validate_ref(value) if value is not None else None

    @field_validator("asset_name")
    @classmethod
    def _asset(cls, value: str | None) -> str | None:
        if value is not None and (safe_relative_path(value) != value or "/" in value
                                  or not value.lower().endswith(".zip")):
            raise ValueError("市场插件资产必须为 ZIP 文件名")
        return value

    @field_validator("sha256")
    @classmethod
    def _hash(cls, value: str | None) -> str | None:
        return value.lower() if value is not None else None

    @field_validator("permissions", "tags")
    @classmethod
    def _unique(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)) or any(not item.strip() for item in value):
            raise ValueError("市场插件权限和标签无效或重复")
        return value


class RegistryIndex(_StrictModel):
    schema_version: int = Field(ge=1, le=1)
    name: str = Field(min_length=1, max_length=80)
    plugins: list[RegistryEntry] = Field(max_length=200)

    _nonempty = field_validator("name")(_nonempty_text)

    @model_validator(mode="after")
    def _unique_ids(self) -> Self:
        if len(self.plugins) != len({entry.id for entry in self.plugins}):
            raise ValueError("市场目录中的插件标识不能重复")
        return self


def _object(data: bytes | str | dict[str, Any]) -> dict[str, Any]:
    if isinstance(data, (bytes, str)):
        # 拒绝重复 JSON 键，避免校验与其他消费方对同一清单作不同解释。
        def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
            result: dict[str, Any] = {}
            for key, value in pairs:
                if key in result:
                    raise ValueError("JSON 字段重复")
                result[key] = value
            return result

        data = json.loads(data, object_pairs_hook=unique_object)
    if type(data) is not dict:
        raise ValueError("JSON 顶层必须为对象")
    return data


def parse_plugin_manifest(data: bytes | str | dict[str, Any]) -> CommunityPluginManifest:
    try:
        raw = _object(data)
        if raw.get("remote") is not None:
            raise BadRequestError("当前宿主版本暂不支持 L3 远程后端插件")
        return CommunityPluginManifest.model_validate(raw)
    except (ValidationError, ValueError, TypeError, UnicodeError, RecursionError):
        raise BadRequestError("plugin.json 清单格式或字段校验失败") from None


def parse_registry(data: bytes | str | dict[str, Any]) -> RegistryIndex:
    try:
        return RegistryIndex.model_validate(_object(data))
    except (ValidationError, ValueError, TypeError, UnicodeError, RecursionError):
        raise BadRequestError("registry.json 市场目录格式或字段校验失败") from None

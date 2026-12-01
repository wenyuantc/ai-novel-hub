from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr

from app.plugins.settings_schema import SettingValueType

PluginSettingValue = StrictInt | StrictBool | StrictStr


class PluginStateOut(BaseModel):
    id: str
    name: str
    description: str
    version: str
    enabled: bool
    revision: int
    updated_at: datetime | None
    has_settings: bool


class PluginListOut(BaseModel):
    items: list[PluginStateOut]


class PluginUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool
    revision: int = Field(strict=True, ge=0)


class PluginSettingOptionOut(BaseModel):
    value: str
    label: str


class PluginSettingGroupOut(BaseModel):
    key: str
    label: str
    description: str


class PluginSettingItemOut(BaseModel):
    key: str
    group: str
    label: str
    description: str
    value_type: SettingValueType
    unit: str
    min_value: int | None
    max_value: int | None
    max_length: int | None
    options: list[PluginSettingOptionOut]
    public: bool
    default_value: PluginSettingValue
    value: PluginSettingValue
    overridden: bool


class PluginSettingsOut(BaseModel):
    plugin_id: str
    plugin_name: str
    plugin_version: str
    revision: int
    updated_at: datetime | None
    groups: list[PluginSettingGroupOut]
    items: list[PluginSettingItemOut]


class PluginSettingsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(strict=True, ge=0)
    changes: dict[str, PluginSettingValue | None]


class PluginPublicSettingsOut(BaseModel):
    plugin_id: str
    revision: int
    values: dict[str, PluginSettingValue]


class PluginSettingAuditChange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    key: str = Field(pattern=r"^[a-z][a-z0-9_]{0,63}$")
    before: StrictInt | StrictBool | Annotated[str, Field(strict=True, max_length=2000)]
    after: StrictInt | StrictBool | Annotated[str, Field(strict=True, max_length=2000)]
    reset_to_default: StrictBool

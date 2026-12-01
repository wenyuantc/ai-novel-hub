"""插件声明式设置及装配期校验；运行时与默认值共用严格校验。"""

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

SettingValueType = Literal["integer", "boolean", "string", "select"]
SettingValue = int | bool | str
CrossValidator = Callable[[dict[str, Any]], str | None]


@dataclass(frozen=True)
class PluginSettingOption:
    value: str
    label: str


@dataclass(frozen=True)
class PluginSettingGroup:
    key: str
    label: str
    description: str = ""


@dataclass(frozen=True)
class PluginSettingField:
    key: str
    group: str
    label: str
    description: str
    value_type: SettingValueType
    default: SettingValue
    unit: str = ""
    min_value: int | None = None
    max_value: int | None = None
    max_length: int | None = None
    options: tuple[PluginSettingOption, ...] = ()
    public: bool = True


@dataclass(frozen=True)
class PluginSettingsSchema:
    groups: tuple[PluginSettingGroup, ...]
    fields: tuple[PluginSettingField, ...]
    validator: CrossValidator | None = None


def validate_value(field: PluginSettingField, value: Any) -> None:
    """拒绝字符串、浮点及 bool 冒充整数，不对用户输入做隐式转换。"""
    valid = False
    if field.value_type == "integer":
        minimum, maximum = field.min_value, field.max_value
        valid = (type(value) is int and type(minimum) is int and type(maximum) is int
                 and minimum <= value <= maximum)
    elif field.value_type == "boolean":
        valid = type(value) is bool
    elif field.value_type == "string":
        valid = type(value) is str and (field.max_length is None or len(value) <= field.max_length)
    elif field.value_type == "select":
        valid = type(value) is str and value in {option.value for option in field.options}
    if not valid:
        raise ValueError(f"{field.label}的类型或取值范围无效")


def validate_settings_schema(schema: PluginSettingsSchema) -> None:
    if not isinstance(schema, PluginSettingsSchema) or not schema.groups or not schema.fields:
        raise ValueError("插件设置必须声明分组和字段")
    groups = set()
    for group in schema.groups:
        if (not isinstance(group, PluginSettingGroup) or type(group.key) is not str
                or not re.fullmatch(r"[a-z][a-z0-9_]{0,31}", group.key)
                or group.key in groups or type(group.label) is not str or not group.label.strip()
                or type(group.description) is not str):
            raise ValueError("插件设置分组无效或重复")
        groups.add(group.key)
    keys = set()
    for field in schema.fields:
        if (not isinstance(field, PluginSettingField) or type(field.key) is not str
                or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", field.key)
                or field.key in keys or type(field.group) is not str or field.group not in groups
                or type(field.label) is not str or not field.label.strip()
                or type(field.description) is not str or type(field.unit) is not str
                or type(field.public) is not bool):
            raise ValueError("插件设置字段无效或重复")
        keys.add(field.key)
        if field.value_type == "integer":
            if (type(field.min_value) is not int or type(field.max_value) is not int
                    or not 0 <= field.min_value <= field.max_value):
                raise ValueError(f"插件设置整数范围无效：{field.key}")
        elif field.value_type == "string":
            if field.max_length is not None and (type(field.max_length) is not int or field.max_length < 0):
                raise ValueError(f"插件设置字符串长度无效：{field.key}")
        elif field.value_type == "select":
            if (not field.options or any(not isinstance(option, PluginSettingOption)
                                       or type(option.value) is not str or type(option.label) is not str
                                       or not option.label.strip()
                                       for option in field.options)
                    or len({option.value for option in field.options}) != len(field.options)):
                raise ValueError(f"插件设置选项无效：{field.key}")
        elif field.value_type != "boolean":
            raise ValueError(f"插件设置类型无效：{field.key}")
        validate_value(field, field.default)
    if schema.validator is not None:
        if not callable(schema.validator):
            raise ValueError("插件设置跨字段校验器无效")
        try:
            error = schema.validator({field.key: field.default for field in schema.fields})
        except Exception as exc:
            raise ValueError("插件设置默认值跨字段校验失败") from exc
        if error is not None:
            raise ValueError("插件设置默认值跨字段校验失败")

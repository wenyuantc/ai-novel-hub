"""插件参数读写：数据库是唯一运行时真源，不保留进程内设置缓存。"""

from dataclasses import asdict
from datetime import UTC, datetime
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.community_plugins.manifest import parse_settings_schema
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.models import CommunityPlugin, FeaturePluginSetting
from app.plugins import state
from app.plugins.manifest import PluginManifest
from app.plugins.registry import current
from app.plugins.settings_schema import PluginSettingsSchema, validate_value
from app.schemas.feature_plugins import (
    PluginPublicSettingsOut,
    PluginSettingAuditChange,
    PluginSettingGroupOut,
    PluginSettingItemOut,
    PluginSettingsOut,
    PluginSettingsUpdate,
)
from app.services import authorization_service as authz
from app.services.audit_writer import AuditOperation


def defaults_of(schema: PluginSettingsSchema) -> dict[str, Any]:
    return {field.key: field.default for field in schema.fields}


def merge_effective(
    schema: PluginSettingsSchema, raw_overrides: dict[str, Any] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    effective = defaults_of(schema)
    clean = {}
    raw = raw_overrides if isinstance(raw_overrides, dict) else {}
    for field in schema.fields:
        if field.key not in raw:
            continue
        value = raw[field.key]
        try:
            validate_value(field, value)
        except ValueError:
            continue
        if value != field.default:
            clean[field.key] = value
            effective[field.key] = value
    if schema.validator is not None and schema.validator(effective) is not None:
        # 单字段合法的历史覆盖也可能与升级后的默认值冲突，整组回到已通过装配校验的默认值。
        return defaults_of(schema), {}
    return effective, clean


async def _manifest(
    db: AsyncSession, plugin_id: str, *, write: bool = False, require_enabled: bool = False,
) -> PluginManifest:
    registry = current.get(None)
    if registry is None:
        registry = db.info.get("feature_plugins")
    # 独立裸会话须显式 use_registry；不把空安装静默替换为本机的内置插件。
    manifest = registry.get(plugin_id) if registry is not None else None
    if manifest is not None:
        if require_enabled:
            await state.require_enabled(db, plugin_id)
        return manifest
    # 社区插件清单按请求直读；写设置与更新、卸载共用安装记录上的行锁。
    installed = await db.get(CommunityPlugin, plugin_id, with_for_update=write, populate_existing=True)
    if installed is None:
        raise NotFoundError("功能插件不存在")
    if require_enabled and not installed.enabled:
        raise state.PluginDisabled(plugin_id)
    if not isinstance(installed.manifest_json, dict):
        raise BadRequestError("社区插件设置声明无效，请重新安装插件")
    raw_schema = installed.manifest_json.get("settings_schema")
    schema = None
    if raw_schema is not None:
        try:
            schema = parse_settings_schema(raw_schema)
        except (ValueError, TypeError, KeyError, BadRequestError):
            # 历史或损坏清单不能把原始字段、校验输入带到响应和运维日志。
            raise BadRequestError("社区插件设置声明无效，请重新安装插件") from None
    return PluginManifest(
        id=installed.plugin_id, name=installed.name, description=installed.description,
        version=installed.version, settings_schema=schema,
    )


def _schema(manifest: PluginManifest) -> PluginSettingsSchema:
    if manifest.settings_schema is None:
        raise NotFoundError("功能插件不支持设置", extra={"code": "plugin_settings_not_supported"})
    return manifest.settings_schema


async def _read(db: AsyncSession, plugin_id: str) -> FeaturePluginSetting | None:
    # populate_existing 确保同一长会话也会重新读取另一进程已提交的值。
    return await db.get(FeaturePluginSetting, plugin_id, populate_existing=True)


async def get_values(db: AsyncSession, plugin_id: str) -> dict[str, Any]:
    schema = _schema(await _manifest(db, plugin_id))
    row = await _read(db, plugin_id)
    return merge_effective(schema, row.values if row else None)[0]


def _project(manifest: PluginManifest, row: FeaturePluginSetting | None) -> PluginSettingsOut:
    schema = _schema(manifest)
    values, overrides = merge_effective(schema, row.values if row else None)
    stamp = row.updated_at if row else None
    return PluginSettingsOut(
        plugin_id=manifest.id, plugin_name=manifest.name, plugin_version=manifest.version,
        revision=row.revision if row else 0,
        updated_at=stamp.replace(tzinfo=UTC) if stamp and stamp.tzinfo is None else stamp,
        groups=[PluginSettingGroupOut(**asdict(group)) for group in schema.groups],
        items=[PluginSettingItemOut(
            **{key: value for key, value in asdict(field).items() if key != "default"},
            default_value=field.default, value=values[field.key], overridden=field.key in overrides,
        ) for field in schema.fields],
    )


async def get_admin_settings(db: AsyncSession, plugin_id: str) -> PluginSettingsOut:
    manifest = await _manifest(db, plugin_id)
    _schema(manifest)
    return _project(manifest, await _read(db, plugin_id))


def _audit_value(value: int | bool | str) -> int | bool | str:
    # 自定义插件的长字符串设置也不能突破管理日志的有界摘要。
    return value[:2000] if isinstance(value, str) else value


async def update_admin_settings(
    db: AsyncSession, actor: authz.AuthenticatedActor, plugin_id: str, patch: PluginSettingsUpdate,
) -> PluginSettingsOut:
    await authz.require(db, actor, "plugins.update", write=True)
    manifest = await _manifest(db, plugin_id, write=True)
    schema = _schema(manifest)
    row = await db.get(FeaturePluginSetting, plugin_id, with_for_update=True, populate_existing=True)
    if patch.revision != (row.revision if row else 0):
        raise ConflictError("插件设置已被其他管理员修改", extra={"code": "stale_revision"})
    before, clean = merge_effective(schema, row.values if row else None)
    candidate = clean.copy()
    fields = {field.key: field for field in schema.fields}
    for key, value in patch.changes.items():
        if key not in fields:
            raise BadRequestError("插件设置包含未知字段")
        field = fields[key]
        if value is None:
            candidate.pop(key, None)
            continue
        try:
            validate_value(field, value)
        except ValueError as exc:
            raise BadRequestError(str(exc)) from None
        if value == field.default:
            candidate.pop(key, None)
        else:
            candidate[key] = value
    after = {**defaults_of(schema), **candidate}
    if schema.validator is not None and (error := schema.validator(after)) is not None:
        raise BadRequestError(error)
    if candidate == clean:
        return _project(manifest, row)
    changed = [key for key in fields if before[key] != after[key] or (key in clean) != (key in candidate)]
    async with AuditOperation(db, actor.id, "feature_plugin.settings_update", "feature_plugin") as audit:
        if row is None:
            row = FeaturePluginSetting(plugin_id=plugin_id)
            db.add(row)
        row.values = candidate
        row.revision = patch.revision + 1
        row.updated_at = datetime.now(UTC)
        row.last_operation_id = audit.operation_id
        audit.values["target_label"] = manifest.name
        audit.summary.plugin_settings_changes = [PluginSettingAuditChange(
            key=key, before=_audit_value(before[key]), after=_audit_value(after[key]),
            reset_to_default=key not in candidate,
        ) for key in changed[:100]]
        audit.summary.affected_count = len(changed)
        audit.summary.ids_truncated = len(changed) > 100
        result = _project(manifest, row)
        await audit.commit()
    return result


async def get_public_settings(db: AsyncSession, plugin_id: str) -> PluginPublicSettingsOut:
    manifest = await _manifest(db, plugin_id, require_enabled=True)
    if manifest.settings_schema is None:
        return PluginPublicSettingsOut(plugin_id=plugin_id, revision=0, values={})
    row = await _read(db, plugin_id)
    values, _ = merge_effective(manifest.settings_schema, row.values if row else None)
    public = {field.key for field in manifest.settings_schema.fields if field.public}
    return PluginPublicSettingsOut(
        plugin_id=plugin_id, revision=row.revision if row else 0,
        values={key: value for key, value in values.items() if key in public},
    )

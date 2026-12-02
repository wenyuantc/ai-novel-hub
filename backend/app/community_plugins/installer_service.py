"""社区插件安装生命周期：离线校验、短事务发布与有屏障的文件清理。"""

import asyncio
import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path

import anyio
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.community_plugins import sources_service as sources
from app.community_plugins.archive import (
    PublishedArchive,
    StagedArchive,
    discard_staged,
    publish_staged,
    remove_plugin_directory,
    stage_archive,
)
from app.community_plugins.github_client import GitHubArchive, GitHubFetcher
from app.community_plugins.manifest import parse_registry, validate_ref
from app.core.errors import BadRequestError, ConflictError, ForbiddenError, NotFoundError
from app.core.security import SecretCipher
from app.models import CommunityPlugin, CommunityPluginKv, FeaturePluginSetting
from app.plugins.registry import current
from app.schemas.community_plugins import (
    CommunityPluginEnabled,
    CommunityPluginInstall,
    CommunityPluginOut,
    CommunityPluginPublicOut,
    CommunityPluginUpdate,
)
from app.services import authorization_service as authz
from app.services.audit_writer import AuditOperation

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class _Origin:
    repo: str
    ref: str | None
    asset_name: str | None
    expected_sha256: str | None
    source_id: int | None
    source_revision: int | None
    token: str | None
    encrypted_token: str | None
    entry_id: str | None = None


def _check_builtin(db: AsyncSession, plugin_id: str) -> None:
    registry = current.get(None)
    if registry is None:
        registry = db.info.get("feature_plugins")
    if registry is not None and registry.get(plugin_id) is not None:
        raise ConflictError("社区插件标识与内置功能插件冲突")


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


def to_out(row: CommunityPlugin) -> CommunityPluginOut:
    manifest = row.manifest_json
    return CommunityPluginOut(
        id=row.plugin_id, name=row.name, description=row.description, version=row.version,
        author=row.author, homepage=row.homepage, source_id=row.source_id,
        github_repo=row.github_repo, github_ref=row.github_ref, resolved_sha=row.resolved_sha,
        package_sha256=row.package_sha256, enabled=row.enabled, revision=row.revision,
        has_token=bool(row.token_encrypted), has_settings=manifest.get("settings_schema") is not None,
        permissions=manifest.get("permissions", []), csp_connect_src=manifest.get("csp_connect_src", []),
        manifest_json=manifest, installed_at=_utc(row.installed_at), updated_at=_utc(row.updated_at),
    )


async def list_installed(db: AsyncSession) -> list[CommunityPluginOut]:
    rows = await db.scalars(
        select(CommunityPlugin).order_by(CommunityPlugin.plugin_id).execution_options(populate_existing=True),
    )
    return [to_out(row) for row in rows]


async def list_public_enabled(db: AsyncSession) -> list[CommunityPluginPublicOut]:
    rows = await db.scalars(
        select(CommunityPlugin).where(CommunityPlugin.enabled.is_(True))
        .order_by(CommunityPlugin.plugin_id).execution_options(populate_existing=True),
    )
    return [CommunityPluginPublicOut(
        id=row.plugin_id, name=row.name, description=row.description, version=row.version,
        pages=row.manifest_json.get("pages", {}), permissions=row.manifest_json.get("permissions", []),
        has_settings=row.manifest_json.get("settings_schema") is not None,
    ) for row in rows]


async def require_runtime_plugin(
    db: AsyncSession, plugin_id: str, permission: str | None = None,
) -> CommunityPlugin:
    """运行时只相信当前安装行，不缓存启停、版本或清单授权。"""
    row = await db.scalar(
        select(CommunityPlugin).where(CommunityPlugin.plugin_id == plugin_id)
        .execution_options(populate_existing=True),
    )
    if row is None:
        raise NotFoundError("社区插件未安装")
    if row.enabled is not True:
        raise ForbiddenError("社区插件已停用", extra={"code": "plugin_disabled"})
    if permission is not None and permission not in row.manifest_json.get("permissions", []):
        raise ForbiddenError("插件未声明此操作权限", extra={"code": "plugin_permission_denied"})
    return row


async def _get_plugin(db: AsyncSession, plugin_id: str) -> CommunityPlugin:
    row = await db.get(CommunityPlugin, plugin_id, with_for_update=True, populate_existing=True)
    if row is None:
        raise NotFoundError("社区插件未安装")
    return row


def _entry(source, entry_id: str):
    if not source.enabled:
        raise BadRequestError("社区插件源已停用")
    if source.cached_index is None:
        raise BadRequestError("请先同步社区插件源")
    index = parse_registry({"schema_version": 1, "name": source.name, "plugins": source.cached_index})
    for entry in index.plugins:
        if entry.id == entry_id:
            return entry
    raise NotFoundError("社区插件源中不存在该条目")


async def _install_origin(
    db: AsyncSession, cipher: SecretCipher, body: CommunityPluginInstall,
) -> _Origin:
    if body.source_id is not None:
        source = await sources.get_source(db, body.source_id, lock=True)
        entry = _entry(source, body.entry_id)
        _check_builtin(db, entry.id)
        if await db.get(CommunityPlugin, entry.id) is not None:
            raise ConflictError("该社区插件已安装")
        return _Origin(
            entry.repo, entry.ref, entry.asset_name, entry.sha256, source.id, source.revision,
            sources.decrypt_token(cipher, source.token_encrypted), source.token_encrypted, entry.id,
        )
    return _Origin(
        body.github_repo, body.github_ref, None, None, None, None,
        body.token or None, cipher.encrypt(body.token) if body.token else None,
    )


async def _update_origin(
    db: AsyncSession, cipher: SecretCipher, row: CommunityPlugin, patch: CommunityPluginUpdate,
) -> _Origin:
    repo, ref, asset_name, digest = row.github_repo, patch.github_ref, None, None
    encrypted = row.token_encrypted
    source_id, source_revision = None, None
    if row.source_id is not None:
        source = await sources.get_source(db, row.source_id, lock=True)
        source_id, source_revision = source.id, source.revision
        if patch.github_ref is None:
            entry = _entry(source, row.plugin_id)
            repo, ref, asset_name, digest = entry.repo, entry.ref, entry.asset_name, entry.sha256
        if source.token_encrypted:
            encrypted = source.token_encrypted
    if "token" in patch.model_fields_set:
        encrypted = cipher.encrypt(patch.token) if patch.token else None
    return _Origin(
        repo, ref, asset_name, digest, source_id, source_revision,
        sources.decrypt_token(cipher, encrypted), encrypted, row.plugin_id,
    )


async def _fetch(github: GitHubFetcher, origin: _Origin) -> GitHubArchive:
    try:
        result = await github.fetch_plugin_archive(
            origin.repo, origin.ref, asset_name=origin.asset_name, token=origin.token,
        )
        validate_ref(result.resolved_ref)
        if result.resolved_sha is not None and (
            not isinstance(result.resolved_sha, str) or len(result.resolved_sha) > 64
            or any(ord(char) < 32 for char in result.resolved_sha)
        ):
            raise ValueError("无效的 GitHub 解析版本")
        return result
    except Exception:
        raise BadRequestError("GitHub 插件下载失败，请检查仓库、版本和访问凭据") from None


async def _recheck_source(db: AsyncSession, origin: _Origin) -> None:
    if origin.source_id is not None:
        source = await sources.get_source(db, origin.source_id, lock=True)
        sources.check_revision(source.revision, origin.source_revision)


async def _stage(result: GitHubArchive, origin: _Origin, media_dir: Path | str) -> StagedArchive:
    staged = await anyio.to_thread.run_sync(partial(
        stage_archive, result.data, media_dir, expected_sha256=origin.expected_sha256,
    ))
    allowed = False
    try:
        async with asyncio.timeout(30):
            for endpoint in staged.manifest.csp_connect_src:
                await ensure_endpoint_allowed(endpoint)
        allowed = True
        return staged
    except Exception:
        raise BadRequestError("插件外连域名未通过公网地址安全校验") from None
    finally:
        if not allowed:
            await _discard(staged, media_dir)


async def _discard(staged: StagedArchive, media_dir: Path | str) -> None:
    try:
        await anyio.to_thread.run_sync(discard_staged, staged, media_dir)
    except Exception:
        logger.error("社区插件暂存目录清理失败")


async def _cleanup_unused(db: AsyncSession, media_dir: Path | str, relpath: str) -> None:
    try:
        # 与发布共用全局写门；复核到删除之间，其他实例不能把该目录重新设为当前版本。
        await authz.gate(db)
        active = await db.scalar(select(CommunityPlugin.plugin_id).where(CommunityPlugin.storage_relpath == relpath))
        if active is None:
            await anyio.to_thread.run_sync(remove_plugin_directory, media_dir, relpath)
    except Exception:
        logger.error("社区插件旧版本目录清理失败")
    finally:
        await db.rollback()


def _apply_package(row: CommunityPlugin, origin: _Origin, fetched: GitHubArchive, package: PublishedArchive) -> None:
    manifest = package.manifest
    row.name, row.description, row.version = manifest.name, manifest.description, manifest.version
    row.author, row.homepage = manifest.author, manifest.homepage
    row.github_repo, row.github_ref, row.resolved_sha = origin.repo, fetched.resolved_ref, fetched.resolved_sha
    row.package_sha256, row.storage_relpath = package.package_sha256, package.storage_relpath
    row.token_encrypted = origin.encrypted_token
    row.manifest_json = manifest.model_dump(mode="json", by_alias=True)
    row.updated_at = datetime.now(UTC)


async def _flush_install(db: AsyncSession) -> None:
    try:
        await db.flush()
    except IntegrityError:
        raise ConflictError("该社区插件已安装") from None


async def install_plugin(
    db: AsyncSession, actor: authz.AuthenticatedActor, cipher: SecretCipher,
    github: GitHubFetcher, media_dir: Path | str, body: CommunityPluginInstall,
) -> CommunityPluginOut:
    await authz.require(db, actor, "plugins.update", write=True)
    staged = None
    package = None
    try:
        async with AuditOperation(db, actor.id, "community_plugin.install", "community_plugin") as audit:
            origin = await _install_origin(db, cipher, body)
            await db.rollback()
            fetched = await _fetch(github, origin)
            staged = await _stage(fetched, origin, media_dir)
            await authz.require(db, actor, "plugins.update", write=True)
            await _recheck_source(db, origin)
            manifest = staged.manifest
            _check_builtin(db, manifest.id)
            if origin.entry_id is not None and manifest.id != origin.entry_id:
                raise BadRequestError("插件包标识与源条目不一致")
            if await db.get(CommunityPlugin, manifest.id, populate_existing=True) is not None:
                raise ConflictError("该社区插件已安装")
            package = publish_staged(staged, media_dir)
            row = CommunityPlugin(
                plugin_id=manifest.id, source_id=origin.source_id, enabled=body.enable_after_install,
                revision=1, installed_by_id=actor.id, installed_at=datetime.now(UTC),
                last_operation_id=audit.operation_id,
            )
            _apply_package(row, origin, fetched, package)
            db.add(row)
            audit.values["target_label"] = manifest.name
            audit.summary.affected_count = 1
            await audit.commit(flush_fn=_flush_install)
            result = to_out(row)
        return result
    except BaseException:
        if package is not None and package.created:
            await _cleanup_unused(db, media_dir, package.storage_relpath)
        raise
    finally:
        if staged is not None:
            await _discard(staged, media_dir)


async def update_plugin(
    db: AsyncSession, actor: authz.AuthenticatedActor, cipher: SecretCipher,
    github: GitHubFetcher, media_dir: Path | str, plugin_id: str, patch: CommunityPluginUpdate,
) -> CommunityPluginOut:
    await authz.require(db, actor, "plugins.update", write=True)
    staged = None
    package = None
    try:
        async with AuditOperation(db, actor.id, "community_plugin.update", "community_plugin") as audit:
            row = await _get_plugin(db, plugin_id)
            sources.check_revision(row.revision, patch.revision)
            origin = await _update_origin(db, cipher, row, patch)
            old_path, installed_at = row.storage_relpath, row.installed_at
            await db.rollback()
            fetched = await _fetch(github, origin)
            staged = await _stage(fetched, origin, media_dir)
            await authz.require(db, actor, "plugins.update", write=True)
            row = await _get_plugin(db, plugin_id)
            sources.check_revision(row.revision, patch.revision)
            if row.installed_at != installed_at:
                raise ConflictError("社区插件已被重新安装，请刷新后重试", extra={"code": "stale_revision"})
            await _recheck_source(db, origin)
            if staged.manifest.id != plugin_id:
                raise BadRequestError("更新包的插件标识与已安装插件不一致")
            _check_builtin(db, plugin_id)
            package = publish_staged(staged, media_dir)
            _apply_package(row, origin, fetched, package)
            row.revision += 1
            row.last_operation_id = audit.operation_id
            audit.values["target_label"] = row.name
            audit.summary.affected_count = 1
            await audit.commit()
            result = to_out(row)
        if old_path != package.storage_relpath:
            await _cleanup_unused(db, media_dir, old_path)
        return result
    except BaseException:
        if package is not None and package.created:
            await _cleanup_unused(db, media_dir, package.storage_relpath)
        raise
    finally:
        if staged is not None:
            await _discard(staged, media_dir)


async def set_enabled(
    db: AsyncSession, actor: authz.AuthenticatedActor, plugin_id: str, patch: CommunityPluginEnabled,
) -> CommunityPluginOut:
    await authz.require(db, actor, "plugins.update", write=True)
    action = "community_plugin.enable" if patch.enabled else "community_plugin.disable"
    async with AuditOperation(db, actor.id, action, "community_plugin") as audit:
        row = await _get_plugin(db, plugin_id)
        sources.check_revision(row.revision, patch.revision)
        if row.enabled == patch.enabled:
            return to_out(row)
        row.enabled = patch.enabled
        row.revision += 1
        row.updated_at = datetime.now(UTC)
        row.last_operation_id = audit.operation_id
        audit.values["target_label"] = row.name
        audit.summary.affected_count = 1
        await audit.commit()
        return to_out(row)


async def uninstall_plugin(
    db: AsyncSession, actor: authz.AuthenticatedActor, media_dir: Path | str,
    plugin_id: str, revision: int, *, purge_data: bool = False,
) -> None:
    await authz.require(db, actor, "plugins.update", write=True)
    async with AuditOperation(db, actor.id, "community_plugin.uninstall", "community_plugin") as audit:
        row = await _get_plugin(db, plugin_id)
        sources.check_revision(row.revision, revision)
        path = row.storage_relpath
        audit.values["target_label"] = row.name
        audit.summary.affected_count = 1
        if purge_data:
            await db.execute(delete(CommunityPluginKv).where(CommunityPluginKv.plugin_id == plugin_id))
            await db.execute(delete(FeaturePluginSetting).where(FeaturePluginSetting.plugin_id == plugin_id))
        await db.delete(row)
        await audit.commit()
    await _cleanup_unused(db, media_dir, path)

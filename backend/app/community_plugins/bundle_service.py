"""短期签名的匿名静态包入口；签名不替代数据库的实时启停校验。"""

import base64
import binascii
import hmac
import json
import mimetypes
import os
import re
import stat
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

import anyio
from sqlalchemy.ext.asyncio import AsyncSession

from app.community_plugins.installer_service import require_runtime_plugin
from app.community_plugins.manifest import parse_plugin_manifest, safe_relative_path
from app.core.config import Settings
from app.core.errors import ForbiddenError, NotFoundError
from app.models import CommunityPlugin, User
from app.schemas.community_plugins import CommunityLaunchOut, CommunityProjectCapabilities
from app.services import project_access

BUNDLE_TTL_SECONDS = 30 * 60
_KEY_DOMAIN = b"ainovel/community-plugin-bundle/v1"
_MAX_ASSET_BYTES = 50 * 1024 * 1024


@dataclass(frozen=True)
class BundleAsset:
    content: bytes
    media_type: str
    headers: dict[str, str]


def _encoded(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _key(settings: Settings) -> bytes:
    return hmac.digest(settings.jwt_secret.encode(), _KEY_DOMAIN, "sha256")


def issue_bundle_token(plugin: CommunityPlugin, settings: Settings) -> str:
    payload = _encoded(json.dumps({
        "plugin_id": plugin.plugin_id, "version": plugin.version,
        "package_sha256": plugin.package_sha256, "exp": int(time.time()) + BUNDLE_TTL_SECONDS,
    }, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    return f"{payload}.{_encoded(hmac.digest(_key(settings), payload.encode('ascii'), 'sha256'))}"


def _claims(token: str, settings: Settings) -> dict:
    try:
        if len(token) > 2048:
            raise ValueError
        payload, signature = token.split(".")
        expected = _encoded(hmac.digest(_key(settings), payload.encode("ascii"), "sha256"))
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        raw = base64.b64decode(payload + "=" * (-len(payload) % 4), altchars=b"-_", validate=True)
        claims = json.loads(raw)
        if (not isinstance(claims, dict) or set(claims) != {"plugin_id", "version", "package_sha256", "exp"}
                or not isinstance(claims["plugin_id"], str)
                or not re.fullmatch(r"[a-z][a-z0-9_]{1,31}", claims["plugin_id"])
                or not isinstance(claims["version"], str) or not 1 <= len(claims["version"]) <= 32
                or not isinstance(claims["package_sha256"], str)
                or not re.fullmatch(r"[a-fA-F0-9]{64}", claims["package_sha256"])
                or type(claims["exp"]) is not int or claims["exp"] <= time.time()):
            raise ValueError
        return claims
    except (ValueError, TypeError, UnicodeError, binascii.Error, RecursionError):
        raise ForbiddenError("插件资源令牌无效或已过期", extra={"code": "plugin_bundle_token_invalid"}) from None


def _require_version(plugin: CommunityPlugin, claims: dict) -> None:
    if plugin.version != claims["version"] or plugin.package_sha256 != claims["package_sha256"]:
        raise ForbiddenError("插件版本已变化，请重新打开插件", extra={"code": "plugin_bundle_token_invalid"})


async def launch_plugin(
    db: AsyncSession, user: User, plugin_id: str, *, project_id: int | None = None,
    page_path: str | None = None, settings: Settings,
) -> CommunityLaunchOut:
    plugin = await require_runtime_plugin(db, plugin_id)
    manifest = parse_plugin_manifest(plugin.manifest_json)
    capabilities = None
    if project_id is not None:
        await project_access.require_project(db, user.id, project_id, "content.read")
        _, access, _ = await project_access.resolve_access(db, user.id, project_id)
        capabilities = CommunityProjectCapabilities(
            can_read=access.can_read, can_edit_content=access.can_edit_content, can_use_ai=access.can_use_ai,
        )
    entry = manifest.entry
    if page_path is not None:
        pages = manifest.pages.project if project_id is not None else manifest.pages.global_
        page = next((item for item in pages if item.path == page_path), None)
        if page is None:
            raise NotFoundError("插件页面不存在")
        entry = page.entry
    token = issue_bundle_token(plugin, settings)
    return CommunityLaunchOut(
        plugin_id=plugin.plugin_id, version=plugin.version,
        launch_url=f"/api/v1/community-plugins/bundle/{token}/{quote(entry, safe='/')}",
        permissions=manifest.permissions, csp_connect_src=manifest.csp_connect_src,
        has_settings=manifest.settings_schema is not None, project_capabilities=capabilities,
    )


def _read_asset(media_dir: str, storage_relpath: str, asset_path: str) -> bytes:
    """包含校验后逐段 no-follow 打开，避免检查后目录被换成符号链接。"""
    try:
        safe_relative_path(storage_relpath)
        safe_relative_path(asset_path)
        media = Path(media_dir).resolve(strict=True)
        root = media / "community_plugins"
        bundle = root / storage_relpath
        asset = bundle / asset_path
        if (len(storage_relpath.split("/")) != 2 or not bundle.resolve().is_relative_to(root.resolve())
                or not asset.resolve().is_relative_to(bundle.resolve())):
            raise ValueError
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        current_fd = os.open(media, directory_flags)
        try:
            parts = ["community_plugins", *storage_relpath.split("/"), *asset_path.split("/")]
            for part in parts[:-1]:
                next_fd = os.open(part, directory_flags, dir_fd=current_fd)
                os.close(current_fd)
                current_fd = next_fd
            asset_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=current_fd)
            with os.fdopen(asset_fd, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_ASSET_BYTES:
                    raise ValueError
                content = source.read(_MAX_ASSET_BYTES + 1)
                if len(content) > _MAX_ASSET_BYTES:
                    raise ValueError
                return content
        finally:
            os.close(current_fd)
    except (OSError, ValueError, RuntimeError):
        raise NotFoundError("插件资源不存在或路径不安全") from None


def _asset_headers(origins: list[str]) -> dict[str, str]:
    connect = " ".join(origins) if origins else "'none'"
    return {
        "Content-Security-Policy": (
            "default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline' blob:; "
            "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
            f"connect-src {connect}; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
        ),
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
    }


async def read_bundle_asset(db: AsyncSession, settings: Settings, token: str, asset_path: str) -> BundleAsset:
    claims = _claims(token, settings)
    plugin = await require_runtime_plugin(db, claims["plugin_id"])
    _require_version(plugin, claims)
    storage_relpath = plugin.storage_relpath
    await db.rollback()
    content = await anyio.to_thread.run_sync(_read_asset, settings.media_dir, storage_relpath, asset_path)
    # 文件 I/O 结束后重新读取；停用、卸载或升级不能借旧的 identity map 快照继续出包。
    plugin = await require_runtime_plugin(db, claims["plugin_id"])
    _require_version(plugin, claims)
    manifest = parse_plugin_manifest(plugin.manifest_json)
    suffix = Path(asset_path).suffix.lower()
    media_type = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
                  ".css": "text/css"}.get(suffix)
    if media_type is None:
        media_type = mimetypes.guess_type(asset_path)[0] or "application/octet-stream"
    return BundleAsset(content=content, media_type=media_type, headers=_asset_headers(manifest.csp_connect_src))

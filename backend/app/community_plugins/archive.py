"""有界 ZIP 解包、不可变版本发布及严格限定边界的目录清理。"""

import errno
import hashlib
import io
import lzma
import os
import re
import shutil
import stat
import uuid
import zipfile
import zlib
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

from app.community_plugins.manifest import CommunityPluginManifest, parse_plugin_manifest, safe_relative_path
from app.core.errors import BadRequestError

MAX_ARCHIVE_BYTES = 20 * 1024 * 1024
MAX_EXTRACTED_BYTES = 50 * 1024 * 1024
MAX_ARCHIVE_FILES = 500


@dataclass(frozen=True)
class PublishedArchive:
    manifest: CommunityPluginManifest
    package_sha256: str
    storage_relpath: str
    created: bool


@dataclass(frozen=True)
class StagedArchive:
    manifest: CommunityPluginManifest
    package_sha256: str
    staging_relpath: str
    bundle_relpath: str


def _root(media_dir: Path | str) -> Path:
    media = Path(media_dir).resolve()
    root = media / "community_plugins"
    if root.is_symlink():
        raise BadRequestError("社区插件存储目录边界无效")
    root.mkdir(parents=True, exist_ok=True)
    if root.resolve().parent != media:
        raise BadRequestError("社区插件存储目录边界无效")
    return root


def _plain_directory(path: Path, root: Path) -> None:
    if path.is_symlink() or path.resolve().parent != root.resolve():
        raise BadRequestError("社区插件目录边界无效")
    path.mkdir(exist_ok=True)


def _extract(package: bytes, staging: Path) -> None:
    with zipfile.ZipFile(io.BytesIO(package)) as archive:
        entries = archive.infolist()
        if len(entries) > MAX_ARCHIVE_FILES:
            raise BadRequestError("插件压缩包文件数量超过 500 项")
        if sum(info.file_size for info in entries) > MAX_EXTRACTED_BYTES:
            raise BadRequestError("插件解压后总大小超过 50MB")
        names: set[str] = set()
        extracted = 0
        for info in entries:
            name = info.filename.removesuffix("/") if info.is_dir() else info.filename
            try:
                safe_relative_path(name)
            except ValueError:
                raise BadRequestError("插件压缩包包含不安全路径") from None
            mode = info.external_attr >> 16
            if stat.S_ISLNK(mode):
                raise BadRequestError("插件压缩包不允许符号链接")
            if info.flag_bits & 0x1:
                raise BadRequestError("插件压缩包不允许加密文件")
            if stat.S_IFMT(mode) not in {0, stat.S_IFREG, stat.S_IFDIR}:
                raise BadRequestError("插件压缩包包含不支持的文件类型")
            if name in names:
                raise BadRequestError("插件压缩包包含重复路径")
            names.add(name)
            target = staging / name
            if not target.resolve().is_relative_to(staging.resolve()):
                raise BadRequestError("插件压缩包路径越界")
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, target.open("xb") as output:
                while chunk := source.read(min(64 * 1024, MAX_EXTRACTED_BYTES - extracted + 1)):
                    extracted += len(chunk)
                    if extracted > MAX_EXTRACTED_BYTES:
                        raise BadRequestError("插件解压后总大小超过 50MB")
                    output.write(chunk)


def _bundle_root(staging: Path) -> Path:
    candidates = []
    if (staging / "plugin.json").is_file():
        candidates.append(staging)
    for top in staging.iterdir():
        if not top.is_dir():
            continue
        if (top / "plugin.json").is_file():
            candidates.append(top)
        # GitHub 源码归档的一层仓库包装目录内可使用预构建 dist/。
        if top.name != "dist" and (top / "dist" / "plugin.json").is_file():
            candidates.append(top / "dist")
    if len(candidates) != 1:
        raise BadRequestError("插件压缩包必须在根目录或单层目录中包含唯一 plugin.json")
    return candidates[0]


def stage_archive(
    package: bytes, media_dir: Path | str, *, expected_sha256: str | None = None,
) -> StagedArchive:
    if not isinstance(package, bytes) or len(package) > MAX_ARCHIVE_BYTES:
        raise BadRequestError("插件压缩包大小不能超过 20MB")
    digest = hashlib.sha256(package).hexdigest()
    if expected_sha256 is not None and digest != expected_sha256.lower():
        raise BadRequestError("插件压缩包 SHA-256 校验不匹配")
    root = _root(media_dir)
    staging_root = root / ".staging"
    _plain_directory(staging_root, root)
    staging = staging_root / uuid.uuid4().hex
    staging.mkdir()
    try:
        _extract(package, staging)
        bundle = _bundle_root(staging)
        manifest = parse_plugin_manifest((bundle / "plugin.json").read_bytes())
        entries = [manifest.entry, *[page.entry for page in [*manifest.pages.global_, *manifest.pages.project]]]
        for entry in entries:
            target = bundle / entry
            if target.is_symlink() or not target.is_file() or not target.resolve().is_relative_to(bundle.resolve()):
                raise BadRequestError("插件声明的入口文件不存在或路径不安全")
        return StagedArchive(
            manifest, digest, staging.relative_to(root).as_posix(), bundle.relative_to(staging).as_posix(),
        )
    except (zipfile.BadZipFile, RuntimeError, OSError, EOFError, NotImplementedError, zlib.error, lzma.LZMAError):
        shutil.rmtree(staging, ignore_errors=True)
        raise BadRequestError("插件压缩包损坏或无法安全解压") from None
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def _staging_path(staged: StagedArchive, root: Path) -> Path:
    if not re.fullmatch(r"\.staging/[a-f0-9]{32}", staged.staging_relpath):
        raise BadRequestError("插件暂存目录边界无效")
    staging_root, staging = root / ".staging", root / staged.staging_relpath
    if (staging_root.is_symlink() or staging.is_symlink() or staging_root.resolve().parent != root
            or staging.resolve().parent != staging_root.resolve()):
        raise BadRequestError("插件暂存目录边界无效")
    return staging


def publish_staged(staged: StagedArchive, media_dir: Path | str) -> PublishedArchive:
    """已校验包的发布仅执行目录原子 rename，可在短写事务内调用。"""
    root = _root(media_dir)
    staging = _staging_path(staged, root)
    if staged.bundle_relpath != ".":
        try:
            safe_relative_path(staged.bundle_relpath)
        except ValueError:
            raise BadRequestError("插件暂存包路径无效") from None
    bundle = staging / staged.bundle_relpath
    if bundle.is_symlink() or not bundle.is_dir() or not bundle.resolve().is_relative_to(staging.resolve()):
        raise BadRequestError("插件暂存包路径越界或不存在")
    plugin_root = root / staged.manifest.id
    _plain_directory(plugin_root, root)
    # 保留 Unicode 以免 32 字版本号编码后超过文件系统的单段长度上限。
    version = "".join(
        quote(char, safe="") if char in '/\\:%?#<>|*"' or char.isspace() or ord(char) < 32 else char
        for char in staged.manifest.version
    )
    directory = plugin_root / f"{version}-{staged.package_sha256[:12]}"
    if directory.is_symlink() or directory.resolve().parent != plugin_root.resolve():
        raise BadRequestError("插件版本目录边界无效")
    created = False
    try:
        # 同一文件系统内 rename 原子发布，已有非空目录不可覆盖。
        os.rename(bundle, directory)
        created = True
    except OSError as exc:
        if (exc.errno not in {errno.EEXIST, errno.ENOTEMPTY} or not directory.is_dir()
                or not (directory / "plugin.json").is_file()):
            raise BadRequestError("插件版本目录无法安全发布") from None
    return PublishedArchive(staged.manifest, staged.package_sha256, directory.relative_to(root).as_posix(), created)


def discard_staged(staged: StagedArchive, media_dir: Path | str) -> None:
    root = _root(media_dir)
    staging = _staging_path(staged, root)
    if staging.exists():
        shutil.rmtree(staging)


def publish_archive(
    package: bytes, media_dir: Path | str, *, expected_sha256: str | None = None,
) -> PublishedArchive:
    staged = stage_archive(package, media_dir, expected_sha256=expected_sha256)
    try:
        return publish_staged(staged, media_dir)
    finally:
        discard_staged(staged, media_dir)


def remove_plugin_directory(media_dir: Path | str, storage_relpath: str) -> None:
    """只删除精确的一层插件版本目录；拒绝根目录和任何符号链接。"""
    root = _root(media_dir)
    try:
        safe_relative_path(storage_relpath)
    except ValueError:
        raise BadRequestError("插件目录删除路径不安全") from None
    parts = storage_relpath.split("/")
    if (len(parts) != 2 or not re.fullmatch(r"[a-z][a-z0-9_]{1,31}", parts[0])
            or not re.fullmatch(r".+-[a-f0-9]{12}", parts[1])):
        raise BadRequestError("只能删除指定插件的单个版本目录")
    plugin_root, directory = root / parts[0], root / storage_relpath
    if (plugin_root.is_symlink() or directory.is_symlink() or plugin_root.resolve().parent != root
            or directory.resolve().parent != plugin_root.resolve()):
        raise BadRequestError("插件目录删除路径越界")
    if directory.exists():
        if not directory.is_dir():
            raise BadRequestError("插件版本路径不是目录")
        # rmtree 不跟随目录内部的符号链接；仍拒绝异常链接使边界更明确。
        if any(path.is_symlink() for path in directory.rglob("*")):
            raise BadRequestError("插件目录包含符号链接，拒绝删除")
        shutil.rmtree(directory)

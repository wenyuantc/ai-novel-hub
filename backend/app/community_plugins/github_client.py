"""GitHub 官方资源拉取；逐跳检查目标，凭据只用于初始主机。"""

import asyncio
import json
import re
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import quote, unquote, urljoin, urlsplit

import httpx

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.community_plugins.manifest import normalize_repo, safe_relative_path, validate_ref
from app.core.errors import BadRequestError

GITHUB_HOSTS = frozenset({
    "github.com", "api.github.com", "raw.githubusercontent.com", "codeload.github.com",
    "objects.githubusercontent.com", "release-assets.githubusercontent.com",
})
_GITHUB_AUTH_HOSTS = frozenset({"api.github.com", "github.com", "raw.githubusercontent.com"})
MAX_ARCHIVE_BYTES = 20 * 1024 * 1024
MAX_JSON_BYTES = 2 * 1024 * 1024
MAX_REDIRECTS = 3
_REDIRECTS = frozenset({301, 302, 303, 307, 308})
_SHA = re.compile(r"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})\Z")


@dataclass(frozen=True)
class GitHubArchive:
    data: bytes
    resolved_ref: str
    resolved_sha: str | None


class GitHubFetcher(Protocol):
    async def fetch_registry(
        self, repo: str, branch: str, index_path: str, *, token: str | None = None,
    ) -> dict[str, Any]: ...

    async def fetch_plugin_archive(
        self, repo: str, ref: str | None = None, *, asset_name: str | None = None,
        token: str | None = None,
    ) -> GitHubArchive: ...


class GitHubFetchError(BadRequestError):
    def __init__(self, detail: str = "GitHub 拉取失败，请检查仓库、版本与访问凭据"):
        super().__init__(detail, extra={"code": "github_fetch_failed"})


def _json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("JSON 含重复字段")
        result[key] = value
    return result


def _headers(token: str | None, accept: str) -> dict[str, str]:
    headers = {"Accept": accept, "User-Agent": "aiNovel-community-plugins"}
    if token:
        # HTTP 库的编码/请求头异常可能含原始值，在进入库前统一拒绝。
        if len(token) > 8192 or not token.isascii() or any(ord(char) < 33 or ord(char) == 127 for char in token):
            raise GitHubFetchError("GitHub 访问凭据格式不正确")
        headers["Authorization"] = f"Bearer {token}"
    return headers


async def _checked_url(url: str, token: str | None) -> str:
    try:
        parts = urlsplit(url)
        invalid = (
            parts.scheme != "https" or parts.hostname not in GITHUB_HOSTS
            or parts.username is not None or parts.password is not None
            or parts.port not in (None, 443) or bool(parts.fragment)
            or "\\" in url or any(ord(char) < 33 or ord(char) == 127 for char in url)
        )
        # 第三方响应不能把请求凭据反射进下一跳 URL（httpx 会记录 URL）。
        if invalid or (token and token in unquote(url)):
            raise GitHubFetchError("GitHub 下载地址不在允许的官方域名范围内")
        await ensure_endpoint_allowed(url)
    except GitHubFetchError:
        raise
    except Exception:
        raise GitHubFetchError("GitHub 下载地址未通过公网安全校验") from None
    return url


class HttpGitHubClient:
    def __init__(self, *, transport: httpx.AsyncBaseTransport | None = None):
        # 不持有长寿命网络连接；同一实现可被不同应用和事件循环安全复用。
        self.transport = transport

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            follow_redirects=False, timeout=httpx.Timeout(30), transport=self.transport,
            trust_env=False,
        )

    async def _get(
        self, client: httpx.AsyncClient, url: str, *, token: str | None,
        limit: int, accept: str = "application/vnd.github+json", allow_not_found: bool = False,
    ) -> bytes | None:
        headers = _headers(token, accept)
        current = url
        for hop in range(MAX_REDIRECTS + 1):
            current = await _checked_url(current, token)
            if urlsplit(current).hostname not in _GITHUB_AUTH_HOSTS:
                headers.pop("Authorization", None)
            async with client.stream("GET", current, headers=headers) as response:
                if response.status_code in _REDIRECTS:
                    location = response.headers.get("Location")
                    if not location or hop == MAX_REDIRECTS:
                        raise GitHubFetchError("GitHub 下载重定向次数过多或地址缺失")
                    target = urljoin(current, location)
                    # 一旦离开初始主机，就不再恢复凭据，即使之后跳回。
                    if urlsplit(target).hostname != urlsplit(current).hostname:
                        headers.pop("Authorization", None)
                    current = target
                    continue
                if response.status_code == 404 and allow_not_found:
                    return None
                if response.status_code != 200:
                    raise GitHubFetchError()
                length = response.headers.get("Content-Length")
                if length is not None:
                    try:
                        size = int(length)
                    except ValueError:
                        raise GitHubFetchError("GitHub 响应大小格式不正确") from None
                    if size < 0 or size > limit:
                        raise GitHubFetchError("GitHub 下载内容超过大小限制")
                chunks = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(chunks) + len(chunk) > limit:
                        raise GitHubFetchError("GitHub 下载内容超过大小限制")
                    chunks.extend(chunk)
                return bytes(chunks)
        raise GitHubFetchError("GitHub 下载重定向次数过多")

    async def _json(
        self, client: httpx.AsyncClient, url: str, *, token: str | None,
        allow_not_found: bool = False,
    ) -> dict[str, Any] | None:
        raw = await self._get(client, url, token=token, limit=MAX_JSON_BYTES, allow_not_found=allow_not_found)
        if raw is None:
            return None
        try:
            value = json.loads(raw, object_pairs_hook=_json_object)
        except (ValueError, UnicodeError):
            raise GitHubFetchError("GitHub 返回的 JSON 内容无效") from None
        if not isinstance(value, dict):
            raise GitHubFetchError("GitHub 返回的 JSON 内容无效")
        return value

    async def fetch_registry(
        self, repo: str, branch: str, index_path: str, *, token: str | None = None,
    ) -> dict[str, Any]:
        try:
            repo = normalize_repo(repo)
            branch = validate_ref(branch)
            index_path = safe_relative_path(index_path)
            url = (
                f"https://raw.githubusercontent.com/{repo}/{quote(branch, safe='')}/"
                f"{quote(index_path, safe='/')}"
            )
            async with asyncio.timeout(60), self._client() as client:
                result = await self._json(client, url, token=token)
                if result is None:
                    raise GitHubFetchError()
                return result
        except GitHubFetchError:
            raise
        except TimeoutError:
            raise GitHubFetchError("GitHub 拉取超时，请稍后重试") from None
        except Exception:
            # 网络异常、解析错误及上游文案均不能带凭据离开这一边界。
            raise GitHubFetchError() from None

    async def fetch_plugin_archive(
        self, repo: str, ref: str | None = None, *, asset_name: str | None = None,
        token: str | None = None,
    ) -> GitHubArchive:
        try:
            repo = normalize_repo(repo)
            if ref is not None:
                ref = validate_ref(ref)
            if asset_name is not None and (
                not asset_name or len(asset_name) > 200 or not asset_name.lower().endswith(".zip")
                or "/" in asset_name or "\\" in asset_name
            ):
                raise GitHubFetchError("GitHub Release 资产名称必须为 zip 文件名")
            async with asyncio.timeout(60), self._client() as client:
                return await self._archive(client, repo, ref, asset_name=asset_name, token=token)
        except GitHubFetchError:
            raise
        except TimeoutError:
            raise GitHubFetchError("GitHub 拉取超时，请稍后重试") from None
        except Exception:
            raise GitHubFetchError() from None

    async def _archive(
        self, client: httpx.AsyncClient, repo: str, ref: str | None, *,
        asset_name: str | None, token: str | None,
    ) -> GitHubArchive:
        api = f"https://api.github.com/repos/{repo}"
        release_path = f"tags/{quote(ref, safe='')}" if ref else "latest"
        release = await self._json(client, f"{api}/releases/{release_path}", token=token, allow_not_found=True)
        if release is not None:
            assets = release.get("assets", [])
            if not isinstance(assets, list):
                raise GitHubFetchError("GitHub Release 资产列表无效")
            for asset in assets:
                if not isinstance(asset, dict):
                    continue
                name = asset.get("name")
                if not isinstance(name, str) or not name.lower().endswith(".zip"):
                    continue
                if asset_name is not None and name != asset_name:
                    continue
                # 私有 Release 使用带 octet-stream 的 API 资产地址认证下载。
                url = asset.get("url") if token and isinstance(asset.get("url"), str) else None
                url = url or asset.get("browser_download_url")
                if not isinstance(url, str):
                    raise GitHubFetchError("GitHub Release 下载地址无效")
                tag = release.get("tag_name")
                if not isinstance(tag, str) or len(tag) > 120:
                    raise GitHubFetchError("GitHub Release 版本无效")
                tag = validate_ref(tag)
                data = await self._get(client, url, token=token, limit=MAX_ARCHIVE_BYTES,
                                       accept="application/octet-stream")
                target = release.get("target_commitish")
                release_id = release.get("id")
                resolved_sha = (
                    target.lower() if isinstance(target, str) and _SHA.fullmatch(target)
                    else str(release_id) if type(release_id) is int and 0 < release_id < 10**32 else None
                )
                return GitHubArchive(data=data or b"", resolved_ref=tag, resolved_sha=resolved_sha)

        # 先将可变分支解析为提交，再下载该提交，确保记录与归档来自同一版本。
        requested_ref = ref or "HEAD"
        commit = await self._json(client, f"{api}/commits/{quote(requested_ref, safe='')}", token=token)
        sha = commit.get("sha") if commit else None
        if not isinstance(sha, str) or not _SHA.fullmatch(sha):
            raise GitHubFetchError("GitHub 未返回有效的提交标识")
        data = await self._get(client, f"{api}/zipball/{sha}", token=token,
                               limit=MAX_ARCHIVE_BYTES, accept="application/octet-stream")
        return GitHubArchive(data=data or b"", resolved_ref=requested_ref, resolved_sha=sha.lower())

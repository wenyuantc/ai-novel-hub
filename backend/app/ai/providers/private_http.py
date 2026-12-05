"""独立 HTTP 媒体协议（视频擦除、图像后处理）共用的任务状态集合、私网日志脱敏与地址工具。"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from urllib.parse import urlsplit

import httpx

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.ai.providers.base import AIProviderError
from app.ai.providers.video.base import http_url

RUNNING_STATES = frozenset({"queued", "pending", "running", "in_progress", "processing"})
SUCCESS_STATES = frozenset({"succeeded", "completed", "success", "done"})
FAILURE_STATES = frozenset({"failed", "error", "expired", "cancelled", "canceled"})

PRIVATE_HTTP_LOGGING: ContextVar[bool] = ContextVar("private_media_http_logging", default=False)


class _PrivateHttpLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # HTTPX INFO 含完整签名 URL；httpcore DEBUG 可含鉴权头及远端响应头。
        # 仅屏蔽当前受保护操作的库日志，保留其他并行任务的 HTTP 诊断。
        return not PRIVATE_HTTP_LOGGING.get()


_private_http_log_filter = _PrivateHttpLogFilter()
# 父 logger 的 filter 不会作用于子 logger，逐一覆盖锁定依赖实际使用的名字。
for _logger_name in (
    "httpx", "httpcore.connection", "httpcore.http11", "httpcore.http2", "httpcore.proxy", "httpcore.socks",
):
    logging.getLogger(_logger_name).addFilter(_private_http_log_filter)


@contextmanager
def private_http_logging() -> Iterator[None]:
    """在当前协程上下文内屏蔽 HTTPX/httpcore 日志，避免泄露签名链接、密钥或响应头。"""
    token = PRIVATE_HTTP_LOGGING.set(True)
    try:
        yield
    finally:
        PRIVATE_HTTP_LOGGING.reset(token)


def versioned_base_url(base_url: str, *, version: str = "/v1", label: str = "服务") -> str:
    """规范为「…/v1」形式的接口根：路径为空或非版本结尾补版本段，以版本段结尾保持原样；拒绝查询参数。"""
    try:
        endpoint = http_url(base_url)
    except AIProviderError:
        raise AIProviderError(f"{label}地址须为有效的 HTTP 或 HTTPS 地址") from None
    if urlsplit(endpoint).query:
        raise AIProviderError(f"{label}接口地址不能包含查询参数")
    endpoint = endpoint.rstrip("/")
    path = urlsplit(endpoint).path.rstrip("/")
    if not path.endswith(version):
        endpoint += version
    return endpoint


def same_origin(base_url: str, url: str) -> bool:
    original, target = httpx.URL(base_url), httpx.URL(url)
    return (original.scheme, original.host, original.port) == (target.scheme, target.host, target.port)


async def guard_target(base_url: str, url: str, *, api_request: bool, allow_private: bool, label: str) -> None:
    """外部下载地址始终校验；私网开关只放行已配置服务及其同源轮询。"""
    if not (api_request and allow_private and same_origin(base_url, url)):
        try:
            await ensure_endpoint_allowed(url)
        except AIProviderError:
            raise AIProviderError(f"{label}地址未通过安全校验，禁止访问本地或内网地址") from None

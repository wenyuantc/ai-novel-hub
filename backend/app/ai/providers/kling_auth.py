"""可灵（Kling）公共鉴权：支持 AK:SK 短期 HS256 JWT 与直接 Bearer Token。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def build_kling_jwt(access_key: str, secret_key: str, *, ttl_seconds: int = 1800) -> str:
    """使用 AccessKey / SecretKey 签发可灵短期 HS256 JWT。"""
    now = int(time.time())
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = _b64url(
        json.dumps(
            {"iss": access_key, "exp": now + ttl_seconds, "nbf": now - 5},
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = _b64url(hmac.new(secret_key.encode("utf-8"), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def kling_auth_headers(api_key: str) -> dict[str, str]:
    """将 `AccessKey:SecretKey` 转为短期 JWT Authorization 头，或直接透传 Bearer Token。"""
    raw = api_key.strip()
    if ":" in raw and not raw.startswith("eyJ"):
        ak, sk = raw.split(":", 1)
        if ak.strip() and sk.strip():
            return {"Authorization": f"Bearer {build_kling_jwt(ak.strip(), sk.strip())}"}
    return {"Authorization": f"Bearer {raw}"}

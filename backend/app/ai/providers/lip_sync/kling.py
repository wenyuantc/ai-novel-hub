"""可灵（Kling）对口型协议适配：支持 Bearer Token 与 AK:SK 短期 JWT 鉴权。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

from app.ai.providers.base import AIProviderError

from .base import (
    LipSyncCapabilities,
    LipSyncPoll,
    LipSyncProvider,
    LipSyncRequest,
    poll_lip_sync_result,
    task_id,
)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _kling_jwt(access_key: str, secret_key: str) -> str:
    now = int(time.time())
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = _b64url(
        json.dumps({"iss": access_key, "exp": now + 1800, "nbf": now - 5}, separators=(",", ":")).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = _b64url(hmac.new(secret_key.encode("utf-8"), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


class KlingLipSyncProvider(LipSyncProvider):
    default_base = "https://api.klingai.com"
    version_path = "/v1"

    @staticmethod
    def capabilities(model: str) -> LipSyncCapabilities:
        return LipSyncCapabilities(
            input_transport="signed_url",
            supports_face_box=True,
            supports_time_range=True,
            supports_sync_mode=False,
            supported_sync_modes=("cut_off",),
            can_cancel=False,
            max_video_seconds=60,
        )

    def _headers(self) -> dict[str, str]:
        raw = self.api_key.strip()
        if ":" in raw and not raw.startswith("eyJ"):
            ak, sk = raw.split(":", 1)
            if ak.strip() and sk.strip():
                return {"Authorization": f"Bearer {_kling_jwt(ak.strip(), sk.strip())}"}
        return {"Authorization": f"Bearer {raw}"}

    async def submit(self, request: LipSyncRequest) -> str:
        self.validate(request)
        opts = request.options
        input_payload: dict[str, object] = {
            "mode": "audio2video",
            "video_url": request.video_url,
            "audio_type": "url",
            "audio_url": request.audio_url,
        }
        if opts.face_box is not None:
            box = opts.face_box.to_dict()
            input_payload["face_box"] = box
            input_payload["face_center"] = {
                "x": round(box["x"] + box["w"] / 2.0, 6),
                "y": round(box["y"] + box["h"] / 2.0, 6),
            }
        if opts.start_ms is not None:
            input_payload["start_ms"] = opts.start_ms
        if opts.end_ms is not None:
            input_payload["end_ms"] = opts.end_ms
        body = {"model_name": request.model, "input": input_payload}
        response = await self._api("POST", "videos/lip-sync", json=body)
        if response.get("code") not in (None, 0):
            raise AIProviderError("可灵对口型服务拒绝了请求，请检查账号权限与参数")
        data = response.get("data") if isinstance(response.get("data"), dict) else response
        return task_id(data.get("task_id") or data.get("id"))

    async def poll(self, external_id: str) -> LipSyncPoll:
        external_id = task_id(external_id)
        response = await self._api("GET", f"videos/lip-sync/{external_id}")
        if response.get("code") not in (None, 0):
            raise AIProviderError("可灵对口型服务返回了错误状态")
        data = response.get("data") if isinstance(response.get("data"), dict) else response
        result = data.get("task_result") if isinstance(data.get("task_result"), dict) else {}
        videos = result.get("videos") if isinstance(result.get("videos"), list) else []
        first = videos[0] if videos and isinstance(videos[0], dict) else {}
        return poll_lip_sync_result(
            data.get("task_status") or data.get("status"),
            url=first.get("url") or data.get("video_url"),
            duration=first.get("duration") or data.get("duration"),
            progress=data.get("progress"),
            error=data.get("task_status_msg") or data.get("error"),
        )

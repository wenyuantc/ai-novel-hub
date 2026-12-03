"""OpenAI / 自定义兼容对口型网关适配：优先签名外链，缺公网地址时自动回退流式上传。"""

from __future__ import annotations

import json

from .base import (
    LIP_SYNC_SYNC_MODES,
    LipSyncCapabilities,
    LipSyncPoll,
    LipSyncProvider,
    LipSyncRequest,
    http_url,
    poll_lip_sync_result,
    task_id,
)


class OpenAICompatLipSyncProvider(LipSyncProvider):
    version_path = "/v1"

    @staticmethod
    def capabilities(model: str) -> LipSyncCapabilities:
        return LipSyncCapabilities(
            input_transport="auto",
            supports_face_box=True,
            supports_time_range=True,
            supports_sync_mode=True,
            supported_sync_modes=LIP_SYNC_SYNC_MODES,
            can_cancel=True,
            max_video_seconds=300,
        )

    def _headers(self) -> dict[str, str]:
        raw = self.api_key.strip()
        if not raw or raw.lower() == "none":
            return {}
        return {"Authorization": f"Bearer {raw}"}

    def _options_dict(self, request: LipSyncRequest) -> dict[str, object]:
        opts = request.options
        data: dict[str, object] = {"sync_mode": opts.sync_mode}
        if opts.face_box is not None:
            data["face_box"] = opts.face_box.to_dict()
        if opts.start_ms is not None:
            data["start_ms"] = opts.start_ms
        if opts.end_ms is not None:
            data["end_ms"] = opts.end_ms
        return data

    async def submit(self, request: LipSyncRequest) -> str:
        self.validate(request)
        options = self._options_dict(request)
        if not self.uses_multipart_upload(request):
            body = {
                "model": request.model,
                "video_url": request.video_url,
                "audio_url": request.audio_url,
                **options,
            }
            response = await self._api("POST", "videos/lip-sync", json=body)
        else:
            assert request.video_path is not None and request.audio_path is not None
            response = await self._api_multipart(
                "videos/lip-sync",
                video_path=request.video_path,
                audio_path=request.audio_path,
                video_mime=request.video_mime,
                audio_mime=request.audio_mime,
                fields={
                    "model": request.model,
                    "options": json.dumps(options, ensure_ascii=False, separators=(",", ":")),
                },
                use_dispatch_hooks=False,
            )
        return task_id(response.get("id") or response.get("task_id"))

    async def poll(self, external_id: str) -> LipSyncPoll:
        external_id = task_id(external_id)
        response = await self._api("GET", f"videos/lip-sync/{external_id}")
        result_url = response.get("video_url") or response.get("url")
        return poll_lip_sync_result(
            response.get("status"),
            url=result_url if isinstance(result_url, str) and result_url.strip() else None,
            content_id=None if (isinstance(result_url, str) and result_url.strip()) else external_id,
            duration=response.get("seconds") or response.get("duration"),
            progress=response.get("progress"),
            error=response.get("error"),
        )

    def _download_target(self, poll: LipSyncPoll) -> tuple[str, bool]:
        if poll.result_url:
            return http_url(poll.result_url), False
        return f"{self.base_url}/videos/lip-sync/{task_id(poll.external_id)}/content", True

    async def cancel(self, external_id: str) -> None:
        await self._api("DELETE", f"videos/lip-sync/{task_id(external_id)}", discard=True)

"""自托管 MuseTalk / LatentSync HTTP 服务适配：流式直传音视频，支持无认证空密钥或 none。"""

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


class SelfHostedLipSyncProvider(LipSyncProvider):
    version_path = "/v1"

    @staticmethod
    def capabilities(model: str) -> LipSyncCapabilities:
        return LipSyncCapabilities(
            input_transport="multipart_upload",
            supports_face_box=True,
            supports_time_range=True,
            supports_sync_mode=True,
            supported_sync_modes=LIP_SYNC_SYNC_MODES,
            can_cancel=True,
            max_video_seconds=600,
        )

    def _headers(self) -> dict[str, str]:
        raw = self.api_key.strip()
        if not raw or raw.lower() == "none":
            return {}
        return {"Authorization": f"Bearer {raw}"}

    async def submit(self, request: LipSyncRequest) -> str:
        self.validate(request)
        assert request.video_path is not None and request.audio_path is not None
        opts = request.options
        options: dict[str, object] = {"sync_mode": opts.sync_mode}
        if opts.face_box is not None:
            options["face_box"] = opts.face_box.to_dict()
        if opts.start_ms is not None:
            options["start_ms"] = opts.start_ms
        if opts.end_ms is not None:
            options["end_ms"] = opts.end_ms
        response = await self._api_multipart(
            "lip-sync",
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
        return task_id(response.get("task_id") or response.get("id"))

    async def poll(self, external_id: str) -> LipSyncPoll:
        external_id = task_id(external_id)
        response = await self._api("GET", f"lip-sync/{external_id}")
        result_url = response.get("result_url") or response.get("video_url") or response.get("url")
        return poll_lip_sync_result(
            response.get("status"),
            url=result_url if isinstance(result_url, str) and result_url.strip() else None,
            content_id=None if (isinstance(result_url, str) and result_url.strip()) else external_id,
            duration=response.get("duration") or response.get("seconds"),
            progress=response.get("progress"),
            error=response.get("error"),
        )

    def _download_target(self, poll: LipSyncPoll) -> tuple[str, bool]:
        if poll.result_url:
            return http_url(poll.result_url), False
        return f"{self.base_url}/lip-sync/{task_id(poll.external_id)}/content", True

    async def cancel(self, external_id: str) -> None:
        await self._api("DELETE", f"lip-sync/{task_id(external_id)}", discard=True)

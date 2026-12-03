"""Sync（sync.so / Sync Labs）v2 对口型协议适配，遵循官方根级 segments 分段规范。"""

from __future__ import annotations

from app.ai.providers.base import AIProviderError

from .base import (
    LIP_SYNC_SYNC_MODES,
    LipSyncCapabilities,
    LipSyncPoll,
    LipSyncProvider,
    LipSyncRequest,
    poll_lip_sync_result,
    task_id,
)


class SyncLipSyncProvider(LipSyncProvider):
    default_base = "https://api.sync.so"
    version_path = "/v2"

    @staticmethod
    def capabilities(model: str) -> LipSyncCapabilities:
        return LipSyncCapabilities(
            input_transport="signed_url",
            supports_face_box=False,
            supports_time_range=True,
            supports_sync_mode=True,
            supported_sync_modes=LIP_SYNC_SYNC_MODES,
            can_cancel=True,
            max_video_seconds=300,
        )

    def _headers(self) -> dict[str, str]:
        return {"x-api-key": self.api_key.strip()}

    async def submit(self, request: LipSyncRequest) -> str:
        self.validate(request)
        opts = request.options
        has_time_range = opts.start_ms is not None or opts.end_ms is not None
        audio_input: dict[str, object] = {"type": "audio", "url": request.audio_url}
        if has_time_range:
            audio_input["refId"] = "audio_0"
        body: dict[str, object] = {
            "model": request.model,
            "input": [
                {"type": "video", "url": request.video_url},
                audio_input,
            ],
            "options": {"sync_mode": opts.sync_mode},
        }
        if has_time_range:
            start_s = round((opts.start_ms or 0) / 1000.0, 3)
            if opts.end_ms is not None:
                end_s = round(opts.end_ms / 1000.0, 3)
            elif request.video_duration_ms is not None and request.video_duration_ms > 0:
                end_s = round(request.video_duration_ms / 1000.0, 3)
            else:
                end_s = float(request.duration_seconds)
            if end_s <= start_s:
                raise AIProviderError("对口型时间区间无效，结束时间必须大于开始时间")
            # 按 Sync v2 官方 segments 文档：根级 segments + audioInput.refId
            body["segments"] = [
                {
                    "startTime": start_s,
                    "endTime": end_s,
                    "audioInput": {"refId": "audio_0"},
                }
            ]
        response = await self._api("POST", "generate", json=body)
        return task_id(response.get("id") or response.get("task_id"))

    async def poll(self, external_id: str) -> LipSyncPoll:
        external_id = task_id(external_id)
        response = await self._api("GET", f"generate/{external_id}")
        return poll_lip_sync_result(
            response.get("status"),
            url=response.get("outputUrl") or response.get("output_url") or response.get("url"),
            duration=response.get("outputDuration") or response.get("output_duration") or response.get("duration"),
            progress=response.get("progress"),
            error=response.get("error") or response.get("errorMessage"),
        )

    async def cancel(self, external_id: str) -> None:
        await self._api("DELETE", f"generate/{task_id(external_id)}", discard=True)

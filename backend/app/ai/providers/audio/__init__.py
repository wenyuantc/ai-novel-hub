"""音频 Provider 子包：统一导出 TTS / BGM / SFX 适配器与计量上下文工具。"""

from app.ai.providers.audio.duration import (
    normalize_duration_ms,
    parse_mp3_duration_ms,
    parse_wav_duration_ms,
    probe_audio_bytes_duration_ms,
)
from app.ai.providers.audio.elevenlabs import ElevenLabsAudioProvider
from app.ai.providers.audio.minimax import MiniMaxAudioProvider
from app.ai.providers.audio.payload import (
    AudioCallContext,
    AudioMode,
    build_audio_call_context,
    build_audio_payload_text,
)
from app.ai.providers.audio.stream_io import (
    MAX_AUDIO_BYTES,
    MAX_B64_JSON_BYTES,
    MAX_HEX_JSON_BYTES,
    decode_base64_audio,
    decode_hex_audio,
    read_stream_limited,
    validate_audio_bytes,
    wrap_pcm_as_wav,
)

__all__ = [
    "AudioCallContext",
    "AudioMode",
    "ElevenLabsAudioProvider",
    "MAX_AUDIO_BYTES",
    "MAX_B64_JSON_BYTES",
    "MAX_HEX_JSON_BYTES",
    "MiniMaxAudioProvider",
    "build_audio_call_context",
    "build_audio_payload_text",
    "decode_base64_audio",
    "decode_hex_audio",
    "normalize_duration_ms",
    "parse_mp3_duration_ms",
    "parse_wav_duration_ms",
    "probe_audio_bytes_duration_ms",
    "read_stream_limited",
    "validate_audio_bytes",
    "wrap_pcm_as_wav",
]

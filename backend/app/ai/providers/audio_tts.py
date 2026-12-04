"""向后兼容导出层：原 MiniMax 音频适配器已迁至 app.ai.providers.audio。"""

from app.ai.providers.audio import ElevenLabsAudioProvider, MiniMaxAudioProvider

__all__ = ["ElevenLabsAudioProvider", "MiniMaxAudioProvider"]

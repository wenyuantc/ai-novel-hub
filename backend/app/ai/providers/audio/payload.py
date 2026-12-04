"""音频调用统一规范化文本构造与纯元数据计量上下文。"""

from dataclasses import dataclass
from typing import Literal

from app.ai.providers.base import AIProviderError, AudioOptions, MusicOptions, SfxOptions
from app.models.ai_usage import MAX_AUDIO_CHARS

AudioMode = Literal["tts", "bgm", "sfx"]


@dataclass(frozen=True, slots=True)
class AudioCallContext:
    """仅含计量元数据，不含正文内容或凭据，供预检、真实适配器与替身共享。"""

    mode: AudioMode
    chars: int
    duration_seconds: float | None = None


def build_audio_payload_text(
    mode: AudioMode,
    prompt: str,
    *,
    style_tags: tuple[str, ...] = (),
    lyrics: str | None = None,
    duration_seconds: float | None = None,
    instrumental: bool = True,
) -> tuple[str, str | None, int]:
    """统一构造音频实际出站文本并返回 (effective_prompt, effective_lyrics, billing_chars)。"""
    cleaned_prompt = (prompt or "").strip()
    cleaned_tags = tuple(tag.strip() for tag in style_tags if isinstance(tag, str) and tag.strip())

    if mode == "tts":
        if not cleaned_prompt:
            raise AIProviderError("配音文本不能为空")
        chars = len(cleaned_prompt)
        if chars > MAX_AUDIO_CHARS:
            raise AIProviderError(f"音频输入文本超过上限（最多 {MAX_AUDIO_CHARS} 字符）")
        return cleaned_prompt, None, chars

    if mode == "bgm":
        parts: list[str] = []
        if cleaned_prompt:
            parts.append(cleaned_prompt)
        if cleaned_tags:
            parts.append("风格标签：" + "、".join(cleaned_tags))
        if duration_seconds is not None:
            parts.append(f"目标时长约 {duration_seconds:g} 秒")
        effective_prompt = "；".join(parts).strip()
        cleaned_lyrics = (lyrics or "").strip() if not instrumental else ""
        if not effective_prompt and not cleaned_lyrics:
            raise AIProviderError("背景配乐描述、风格标签或歌词至少需要填写一项")
        effective_lyrics = cleaned_lyrics or None
        chars = len(effective_prompt) + len(cleaned_lyrics)
        if chars > MAX_AUDIO_CHARS:
            raise AIProviderError(f"音频输入文本超过上限（最多 {MAX_AUDIO_CHARS} 字符）")
        return effective_prompt, effective_lyrics, chars

    if mode == "sfx":
        parts = []
        if cleaned_prompt:
            parts.append(cleaned_prompt)
        if cleaned_tags:
            parts.append("风格标签：" + "、".join(cleaned_tags))
        effective_prompt = "；".join(parts).strip()
        if not effective_prompt:
            raise AIProviderError("音效描述或风格标签不能为空")
        chars = len(effective_prompt)
        if chars > MAX_AUDIO_CHARS:
            raise AIProviderError(f"音频输入文本超过上限（最多 {MAX_AUDIO_CHARS} 字符）")
        return effective_prompt, None, chars

    raise AIProviderError(f"不支持的音频模式：{mode}")


def build_audio_call_context(
    mode: AudioMode,
    prompt: str,
    *,
    options: AudioOptions | MusicOptions | SfxOptions | None = None,
) -> AudioCallContext:
    """按统一规范化文本构造供预检、观测与替身共用的 AudioCallContext。"""
    if mode == "tts":
        _, _, chars = build_audio_payload_text("tts", prompt)
        return AudioCallContext(mode="tts", chars=chars, duration_seconds=None)
    if mode == "bgm":
        opts = options if isinstance(options, MusicOptions) else MusicOptions()
        _, _, chars = build_audio_payload_text(
            "bgm",
            prompt,
            style_tags=opts.style_tags,
            lyrics=opts.lyrics,
            duration_seconds=opts.duration_seconds,
            instrumental=opts.instrumental,
        )
        return AudioCallContext(mode="bgm", chars=chars, duration_seconds=opts.duration_seconds)
    if mode == "sfx":
        opts = options if isinstance(options, SfxOptions) else SfxOptions()
        _, _, chars = build_audio_payload_text(
            "sfx",
            prompt,
            style_tags=opts.style_tags,
            duration_seconds=opts.duration_seconds,
        )
        return AudioCallContext(mode="sfx", chars=chars, duration_seconds=opts.duration_seconds)
    raise AIProviderError(f"不支持的音频模式：{mode}")

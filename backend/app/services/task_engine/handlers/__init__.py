"""导入即注册内置任务类型。"""

# 独立加载注册表时先初始化音频 Provider，避免其他处理器从端点检查反向导入未完成的 Provider 包。
import app.services.task_engine.handlers.reader_tts as reader_tts
from app.services.task_engine.handlers import (
    agent,
    analysis,
    batch,
    book_import,
    chapter,
    consistency,
    entities,
    kb,
    outline,
    scene_restructure,
    video_probe,
    wizard,
)

__all__ = [
    "agent", "analysis", "batch", "book_import", "chapter", "consistency", "entities", "kb", "outline",
    "reader_tts", "scene_restructure", "video_probe", "wizard",
]

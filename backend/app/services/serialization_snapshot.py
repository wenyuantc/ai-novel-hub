"""连载定稿在同一快照内读取章号、标题、读者可见正文和独立作话。"""

import hashlib
import json
from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import NotFoundError
from app.services.rich_document_render import load_chapter_projections
from app.services.scene_move_history import chapter_identity


@dataclass(frozen=True)
class FrozenDraft:
    chapter_no: int
    title: str
    content: str
    blocks: list[dict] | None
    fingerprint: str
    content_revision: int
    status: str
    author_note_before: str
    author_note_after: str
    author_note_revision: int


def edition_fingerprint(
    chapter_no: int, title: str, content: str, blocks: list[dict] | None,
    author_note_before: str = "", author_note_after: str = "",
) -> str:
    # 双空沿用 v15–v28 的原始四项序列，历史定稿无需重算指纹。
    fields = [chapter_no, title, content, blocks]
    if author_note_before or author_note_after:
        fields.extend((author_note_before, author_note_after))
    payload = json.dumps(fields, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(payload.encode()).hexdigest()


async def capture_draft(db: AsyncSession, project_id: int, chapter_id: int) -> FrozenDraft:
    projections = await load_chapter_projections(db, project_id, chapter_ids=[chapter_id])
    if not projections:
        raise NotFoundError("章节不存在")
    projection = projections[0]
    chapter = projection.chapter
    blocks = [block.model_dump(mode="json") for block in projection.blocks] if projection.blocks is not None else None
    return FrozenDraft(
        chapter_no=chapter.chapter_no, title=chapter.title, content=chapter.content, blocks=blocks,
        author_note_before=chapter.author_note_before, author_note_after=chapter.author_note_after,
        author_note_revision=chapter.author_note_revision,
        fingerprint=edition_fingerprint(
            chapter.chapter_no, chapter.title, chapter.content, blocks,
            chapter.author_note_before, chapter.author_note_after,
        ),
        content_revision=chapter.content_revision, status=chapter.status,
    )


async def chapter_scene_id(db: AsyncSession, chapter_id: int) -> int:
    return await chapter_identity(db, chapter_id)

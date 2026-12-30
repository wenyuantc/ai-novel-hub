"""按阅读器的 Unicode 码点坐标分段、分角，批量匹配作品内已就绪的音频。"""

import hashlib
import json
import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from itertools import batched
from typing import Literal

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import NotFoundError
from app.models import ReaderTtsChapterCue, ReaderTtsSegment, ReaderTtsVoice
from app.models.media import MediaObject
from app.schemas.reader import ReaderBlock, ReaderEmotion
from app.schemas.reader_tts import ChapterCloudTtsPlanOut, ChapterCloudTtsSummaryItem, ChapterCueOut, TtsSegmentPlan
from app.services.rich_document_render import load_chapter_projections

DEFAULT_VOICES = {"minimax": "male-qn-qingse", "elevenlabs": "21m00Tcm4TlvDq8ikWAM", "openai_compat": "alloy"}
_CLOSERS = {"“": "”", "「": "」", "『": "』", "‘": "’", '"': '"'}
_EMOTIONS = [
    ("whisper", r"压低了?(?:嗓音|声音)|轻声|悄声|低声|耳语|小声"),
    ("angry", r"生气|愤怒|怒(?:气冲冲|吼|喝|斥|道|喊|骂)|恼火|气愤|气死我"),
    ("afraid", r"害怕|惊恐|恐惧|惶恐|发抖|颤(?:声|抖)|胆战心惊"),
    ("sad", r"悲伤|难过|伤心|哽咽|抽泣|啜泣|哭(?:着|喊|诉|道)"),
    ("happy", r"高兴|开心|兴奋|欣喜|雀跃|欢呼|喜悦|笑(?:着|道)|太好[啦了]"),
]
_VERB = re.compile(r"(?:(?:回答|答|问|说|喊|吼|叫|嘀咕|提醒|反驳|回应)道?|道)$")
_MODIFIER = re.compile(
    r"(?:压低了?(?:嗓音|声音)|气冲冲|怒气冲冲|兴高采烈|胆战心惊|(?:生气|愤怒|恼火|气愤|高兴|开心|兴奋|欣喜|害怕|"
    r"惊恐|惶恐|悲伤|难过|伤心|哽咽|颤抖|笑|哭|急切|平静|冷冷|缓缓|轻轻)(?:地|着)?|轻声|低声|小声|悄声|颤声|大声|厉声|怒)$"
)
_UNKNOWN = re.compile(
    r"^(?:[他她它你我您]|有人|众人|大家|人群|突然|忽然|只听|只见|听见|听到|看着|望着|那个|这个|对方|一个|只好|"
    r"连忙|随即|随后|然后|又|也|终于|忍不住|不禁|一边|两人|两个人)"
)
# 与浏览器的 \p{Script=Han} 一致，含部首、兼容表意文字和扩展区，排除未分配的间隙。
_HAN = (
    r"[\u2e80-\u2e99\u2e9b-\u2ef3\u2f00-\u2fd5々〇〡-〩〸-〻㐀-䶿一-鿿\uf900-\ufa6d\ufa70-\ufad9"
    r"\U00016fe2-\U00016fe3\U00016ff0-\U00016ff6\U00020000-\U0002a6df\U0002a700-\U0002b81d"
    r"\U0002b820-\U0002cead\U0002ceb0-\U0002ebe0\U0002ebf0-\U0002ee5d\U0002f800-\U0002fa1d"
    r"\U00030000-\U0003134a\U00031350-\U00033479]"
)
_NAME = re.compile(_HAN + r"{1,4}|[A-Z][a-zA-Z'-]{1,24}")
_TARGET = re.compile(r"[对向冲朝跟]" + _HAN + r"{1,8}$")


@dataclass
class Paragraph:
    start: int
    end: int
    text: str


@dataclass
class Passage(Paragraph):
    paragraph_start: int
    kind: Literal["narration", "dialogue"]
    speaker: str | None = None
    emotion: ReaderEmotion = "neutral"


def reader_paragraphs(content: str, blocks: Sequence[ReaderBlock] | None = None) -> list[Paragraph]:
    if blocks is not None:
        return [Paragraph(b.start, b.end, content[b.start:b.end]) for b in blocks if content[b.start:b.end].strip()]
    return [Paragraph(m.start(), m.end(), m[0]) for m in re.finditer(r"[^\r\n]+", content) if m[0].strip()]


def _emotion(text: str) -> ReaderEmotion:
    for emotion, pattern in _EMOTIONS:
        match = re.search(pattern, text)
        if match and not re.search(r"(?:不|没|别|并非|不是|不用|并不|一点也不)$", text[:match.start()]):
            return emotion
    return "neutral"


def _remove_modifiers(text: str) -> str:
    while (shorter := _MODIFIER.sub("", text)) != text:
        text = shorter
    return text


def _attribution(clause: str, names: list[str]) -> tuple[str | None, ReaderEmotion] | None:
    verb = _VERB.search(clause)
    if not verb or len(clause.encode("utf-16-le")) > 200 or re.fullmatch("[据听传话谁]说", clause):
        return None
    subject = clause[:verb.start()].strip()
    for name in names:
        if subject.startswith(name):
            suffix = subject[len(name):]
            if re.match("[对向冲朝跟]", suffix) or not _remove_modifiers(suffix):
                return name, _emotion(clause[len(name):])
    subject = _TARGET.sub("", _remove_modifiers(subject)).strip()
    return (subject if _NAME.fullmatch(subject) and not _UNKNOWN.match(subject) else None), _emotion(clause)


def build_reader_script(paragraphs: Sequence[Paragraph], character_names: Sequence[str] = ()) -> list[Passage]:
    names = sorted(dict.fromkeys(n.strip() for n in character_names if n.strip()), key=len, reverse=True)
    passages: list[Passage] = []
    closers: list[str] = []
    groups: list[list[int]] = []
    for paragraph in paragraphs:
        start = 0

        def append(end: int, kind: Literal["narration", "dialogue"], paragraph=paragraph) -> None:
            nonlocal start
            if start == end:
                return
            if kind == "dialogue":
                groups[-1].append(len(passages))
            passages.append(Passage(paragraph.start + start, paragraph.start + end, paragraph.text[start:end],
                                    paragraph.start, kind))
            start = end

        for index, point in enumerate(paragraph.text):
            if closers and closers[-1] == point:
                closers.pop()
                if not closers:
                    append(index + 1, "dialogue")
            elif point in _CLOSERS:
                if not closers:
                    append(index, "narration")
                    groups.append([])
                closers.append(_CLOSERS[point])
        append(len(paragraph.text), "dialogue" if closers else "narration")

    for group in groups:
        first, last = group[0], group[-1]
        before = passages[first - 1] if first else None
        after = passages[last + 1] if last + 1 < len(passages) else None
        tag = None
        if before and before.kind == "narration" and (
            before.paragraph_start == passages[first].paragraph_start or re.search(r"[：:]\s*$", before.text)
        ):
            text = re.sub(r"[：:,，]\s*$", "", before.text.rstrip())
            tag = _attribution(re.split(r"[，,。！？!?；;：:\n]", text)[-1].strip(), names)
        if not tag and after and after.kind == "narration" and after.paragraph_start == passages[last].paragraph_start:
            match = re.match(r"\s*[，,]?\s*([^，,。！？!?；;：:\n]+)([，,。！？!?；;：:\n]|$)", after.text)
            if match and match[2] not in (":", "："):
                tag = _attribution(match[1].strip(), names)
        for index in group:
            passage = passages[index]
            passage.speaker = tag[0] if tag else None
            passage.emotion = tag[1] if tag and tag[1] != "neutral" else _emotion(passage.text)
    return passages


def _sentence_spans(text: str) -> Iterator[tuple[int, str]]:
    start = 0
    ended = False
    for index, point in enumerate(text):
        punctuation = point in "。！？!?；;.…\n"
        if index - start >= 120 or (ended and not punctuation and point not in "”’」』）》】\"'"):
            if text[start:index].strip():
                yield start, text[start:index]
            start, ended = index, False
        ended |= punctuation
    if text[start:].strip():
        yield start, text[start:]


def short_sentences(text: str) -> Iterator[str]:
    for _, sentence in _sentence_spans(text):
        yield sentence


def segment_hash(provider: str, model: str, voice_id: str, emotion: str, speed: float, text: str) -> str:
    data = [provider, model, voice_id, emotion, round(float(speed), 2), text.strip()]
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


@dataclass
class ChapterScript:
    chapter_no: int
    title: str
    plan: ChapterCloudTtsPlanOut


def _make_plan(projection, voices, stored, model: tuple[str, str]) -> ChapterCloudTtsPlanOut:
    from app.services.scene_service import content_fingerprint

    chapter = projection.chapter
    content_hash = content_fingerprint(chapter.content)
    stale = stored is not None and stored.content_hash != content_hash
    overrides = {c["start"]: c for c in stored.cues} if stored and not stale else {}
    cues, segments = [], []
    for passage in build_reader_script(reader_paragraphs(chapter.content, projection.blocks)):
        if passage.kind == "dialogue":
            cue = overrides.get(passage.start)
            if cue:
                passage.speaker, passage.emotion = cue["speaker"], cue["emotion"]
            cues.append(ChapterCueOut(
                start=passage.start, end=passage.end, paragraph_start=passage.paragraph_start, text=passage.text,
                speaker=passage.speaker, emotion=passage.emotion, source=cue["source"] if cue else "rule",
            ))
        role = "@narrator" if passage.kind == "narration" else passage.speaker or "@dialogue"
        voice = voices.get("@narrator")
        if passage.kind == "dialogue":
            voice = voices.get(role) or voices.get("@dialogue") or voice
        voice_id = voice.voice_id if voice else DEFAULT_VOICES.get(model[0], "alloy")
        speed = round(voice.speed, 2) if voice else 1.0
        emotion = (voice.emotion if voice else "") or passage.emotion
        for offset, text in _sentence_spans(passage.text):
            start = passage.start + offset
            segments.append(TtsSegmentPlan(
                index=len(segments), start=start, end=start + len(text), paragraph_start=passage.paragraph_start,
                text=text, kind=passage.kind, speaker=passage.speaker, role=role, voice_id=voice_id, speed=speed,
                emotion=emotion, segment_hash=segment_hash(*model, voice_id, emotion, speed, text),
            ))
    return ChapterCloudTtsPlanOut(
        chapter_id=chapter.id, content_hash=content_hash, cues_revision=stored.revision if stored else 0,
        cues_stale=stale, cues=cues, roles=list(dict.fromkeys(s.role for s in segments)), segments=segments,
        total_segments=len(segments), cached_segments=0, missing_segments=len(segments),
        estimated_missing_chars=0, total_cached_duration_ms=0,
    )


def ready_segments(pid: int):
    return select(ReaderTtsSegment).join(MediaObject).where(
        ReaderTtsSegment.project_id == pid, MediaObject.project_id == pid, MediaObject.status == "ready",
        MediaObject.scope == "project", MediaObject.kind == "audio", MediaObject.owner_user_id.is_not(None),
    )


async def load_scripts(
    db: AsyncSession, pid: int, chapter_ids: list[int] | None, model: tuple[str, str] | None, *, shared: bool = False,
) -> list[ChapterScript]:
    projections = await load_chapter_projections(db, pid, chapter_ids=chapter_ids)
    if chapter_ids is not None and len(projections) != len(chapter_ids):
        raise NotFoundError("章节不存在")
    voices = {v.speaker: v for v in await db.scalars(select(ReaderTtsVoice).where(ReaderTtsVoice.project_id == pid))}
    cues = select(ReaderTtsChapterCue).where(ReaderTtsChapterCue.project_id == pid)
    if chapter_ids is not None:
        cues = cues.where(ReaderTtsChapterCue.chapter_id.in_(chapter_ids))
    stored = {c.chapter_id: c for c in await db.scalars(cues)}
    recent = {}
    if shared:
        # 只取用来计算哈希的非敏感标识。跨章复用时新章可能没有自己的缓存行。
        seg = ReaderTtsSegment
        latest = ready_segments(pid).with_only_columns(
            seg.chapter_id, seg.provider, seg.model, seg.id,
            func.row_number().over(partition_by=seg.chapter_id, order_by=seg.id.desc()).label("pos"),
        ).subquery()
        for row in await db.execute(select(latest).where(latest.c.pos == 1).order_by(latest.c.id.desc())):
            recent[row.chapter_id] = row.provider, row.model
    default = model or next(iter(recent.values()), ("", ""))
    scripts, alternatives = [], {}
    hashes = set()
    for p in projections:
        cid = p.chapter.id
        if chapter_ids is None and p.chapter.word_count <= 0:
            continue
        key = model or recent.get(cid, default)
        plan = _make_plan(p, voices, stored.get(cid), key)
        scripts.append(ChapterScript(p.chapter.chapter_no, p.chapter.title, plan))
        hashes.update(s.segment_hash for s in plan.segments)
        if cid in recent and recent[cid] != key:
            alternate = _make_plan(p, voices, stored.get(cid), recent[cid])
            alternatives[cid] = alternate.segments
            hashes.update(s.segment_hash for s in alternate.segments)
    cached = {}
    for batch in batched(hashes, 800):
        rows = await db.execute(ready_segments(pid).where(ReaderTtsSegment.segment_hash.in_(batch)).with_only_columns(
            ReaderTtsSegment.segment_hash, ReaderTtsSegment.media_object_id, ReaderTtsSegment.duration_ms,
        ))
        cached.update({digest: (oid, duration) for digest, oid, duration in rows})
    for script in scripts:
        plan = script.plan
        for index, segment in enumerate(plan.segments):
            if segment.segment_hash not in cached and plan.chapter_id in alternatives:
                alternate = alternatives[plan.chapter_id][index]
                if alternate.segment_hash in cached:
                    segment = plan.segments[index] = alternate
            if segment.segment_hash in cached:
                segment.cached = True
                segment.media_object_id, segment.duration_ms = cached[segment.segment_hash]
                plan.total_cached_duration_ms += segment.duration_ms
                plan.cached_segments += 1
                plan.missing_segments -= 1
            else:
                plan.estimated_missing_chars += len(segment.text.strip())
    return scripts


async def chapters_summary(db, actor: int, pid: int, model, *, shared: bool) -> list[ChapterCloudTtsSummaryItem]:
    from app.services import reader_service

    toc = {item.id: item for item in await reader_service.toc(db, actor, pid)}
    scripts = await load_scripts(db, pid, None, model, shared=shared)
    return [
        ChapterCloudTtsSummaryItem(
            **toc[p.chapter_id].model_dump(exclude={"id"}), chapter_id=p.chapter_id, total_segments=p.total_segments,
            cached_segments=p.cached_segments, missing_segments=p.missing_segments,
            estimated_missing_chars=p.estimated_missing_chars,
        )
        for script in scripts if (p := script.plan).chapter_id in toc
    ]

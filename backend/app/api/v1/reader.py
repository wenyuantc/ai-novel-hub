from typing import Literal

from fastapi import APIRouter, Query, Response, status

from app.core.deps import CipherDep, CurrentUser, DbDep, FactoryDep, SettingsDep, TaskEngineDep
from app.schemas import reader_tts as tts
from app.schemas.reader import ReaderCastingRequest, ReaderCastingResult, ReaderChapter, ReadingProgressIn, TocItem
from app.services import reader_audiobook_service as books
from app.services import reader_casting_service
from app.services import reader_cloud_tts_service as cloud
from app.services import reader_service as svc

router = APIRouter(prefix="/projects/{project_id}", tags=["reader"])


@router.put("/reading-progress", status_code=status.HTTP_204_NO_CONTENT)
async def save_reading_progress(project_id: int, body: ReadingProgressIn, user: CurrentUser, db: DbDep) -> Response:
    await svc.save_progress(db, user.id, project_id, body)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/reader/toc", response_model=list[TocItem])
async def reader_toc(project_id: int, user: CurrentUser, db: DbDep) -> list[TocItem]:
    return await svc.toc(db, user.id, project_id)


@router.get("/reader/chapters/{chapter_id}", response_model=ReaderChapter)
async def reader_chapter(project_id: int, chapter_id: int, user: CurrentUser, db: DbDep) -> ReaderChapter:
    return await svc.chapter(db, user.id, project_id, chapter_id)


@router.post("/reader/chapters/{chapter_id}/ai-casting", response_model=ReaderCastingResult)
async def reader_ai_casting(
    project_id: int, chapter_id: int, body: ReaderCastingRequest, user: CurrentUser, db: DbDep,
    settings: SettingsDep, cipher: CipherDep, factory: FactoryDep,
) -> ReaderCastingResult:
    return await reader_casting_service.generate(
        db, user.id, project_id, chapter_id, body, cipher, factory, ai_timeout=settings.ai_request_timeout,
        allow_private=settings.allow_private_ai_endpoints, context_budget=settings.context_char_budget,
    )


@router.get("/reader/cloud-tts/config")
async def cloud_config(project_id: int, user: CurrentUser, db: DbDep) -> tts.ReaderCloudTtsConfigOut:
    return await cloud.get_config(db, user.id, project_id)


@router.put("/reader/cloud-tts/config")
async def update_cloud_config(
    project_id: int, body: tts.ReaderCloudTtsConfigUpdate, user: CurrentUser, db: DbDep, engine: TaskEngineDep,
) -> tts.ReaderCloudTtsConfigOut:
    return await cloud.update_config(db, user.id, project_id, body, engine.ctx)


@router.get("/reader/chapters/{chapter_id}/cloud-tts")
async def cloud_plan(
    project_id: int, chapter_id: int, user: CurrentUser, db: DbDep,
    ai_config_id: int | None = Query(None, gt=0, le=2147483647),
) -> tts.ChapterCloudTtsPlanOut:
    return await cloud.get_chapter_plan(db, user.id, project_id, chapter_id, ai_config_id)


@router.put("/reader/chapters/{chapter_id}/cloud-tts/cues")
async def cloud_cues(
    project_id: int, chapter_id: int, body: tts.ChapterCloudTtsCuesUpdate, user: CurrentUser, db: DbDep,
) -> tts.ChapterCloudTtsPlanOut:
    return await cloud.update_chapter_cues(db, user.id, project_id, chapter_id, body)


@router.post("/reader/chapters/{chapter_id}/cloud-tts/preview")
async def cloud_preview(
    project_id: int, chapter_id: int, body: tts.CloudTtsPreviewRequest, user: CurrentUser, db: DbDep,
    engine: TaskEngineDep,
) -> tts.CloudTtsPreviewOut:
    return await cloud.preview_segment(db, user.id, project_id, chapter_id, body, engine.ctx)


@router.post("/reader/chapters/{chapter_id}/cloud-tts/synthesize", status_code=202)
async def cloud_synthesize(
    project_id: int, chapter_id: int, body: tts.ChapterCloudTtsSynthesizeRequest, user: CurrentUser, db: DbDep,
    engine: TaskEngineDep,
) -> tts.CloudTtsSynthesizeOut:
    return await cloud.start_synthesize(db, engine, user.id, project_id, chapter_id, body)


@router.get("/reader/cloud-tts/chapters-summary")
async def cloud_summary(project_id: int, user: CurrentUser, db: DbDep) -> list[tts.ChapterCloudTtsSummaryItem]:
    return await cloud.chapters_summary(db, user.id, project_id)


@router.get("/reader/audiobooks")
async def list_audiobooks(project_id: int, user: CurrentUser, db: DbDep) -> list[tts.AudiobookExportOut]:
    return await books.list_exports(db, user.id, project_id)


@router.post("/reader/audiobooks", status_code=202)
async def create_audiobook(
    project_id: int, body: tts.AudiobookExportCreateRequest, user: CurrentUser, db: DbDep, engine: TaskEngineDep,
) -> tts.AudiobookExportCreateOut:
    return await books.create_export(db, engine, user.id, project_id, body)


@router.delete("/reader/audiobooks/{export_id}", status_code=204)
async def delete_audiobook(project_id: int, export_id: int, user: CurrentUser, db: DbDep) -> Response:
    await books.delete_export(db, user.id, project_id, export_id)
    return Response(status_code=204)


@router.get("/reader/audiobooks/{export_id}/subtitles")
async def audiobook_subtitles(
    project_id: int, export_id: int, format: Literal["srt", "lrc"], user: CurrentUser, db: DbDep,
) -> Response:
    return await books.download_subtitles(db, user.id, project_id, export_id, format)

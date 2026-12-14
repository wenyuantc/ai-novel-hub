"""短剧无限创作画布的 HTTP 接口。"""

from typing import Annotated

from fastapi import APIRouter, Form, Path, Query, Request, Response, UploadFile

from app.core.deps import (
    CipherDep,
    CurrentUser,
    DbDep,
    EditorUser,
    FactoryDep,
    SessionmakerDep,
    SettingsDep,
    TaskEngineDep,
)
from app.plugins.drama.api.episodes import ResourceId
from app.plugins.drama.canvas_schemas import (
    CanvasCharacterSheetOut,
    CanvasCharacterSheetRequest,
    CanvasCommentCreate,
    CanvasCommentListOut,
    CanvasCommentPatch,
    CanvasCommentReplyCreate,
    CanvasCommentReplyOut,
    CanvasCommentThreadOut,
    CanvasCreate,
    CanvasDetailOut,
    CanvasDuplicateRequest,
    CanvasExpandShotsOut,
    CanvasExpandShotsRequest,
    CanvasExportCreate,
    CanvasExportOut,
    CanvasExtractFrameOut,
    CanvasExtractFrameRequest,
    CanvasGenerateGridOut,
    CanvasGenerateGridRequest,
    CanvasImageEditOut,
    CanvasImageEditRequest,
    CanvasImageSegmentCapabilitiesOut,
    CanvasImageSegmentOut,
    CanvasImageSegmentRequest,
    CanvasModelsOut,
    CanvasModelsPatch,
    CanvasOpsRequest,
    CanvasPatch,
    CanvasPromoteOut,
    CanvasPromoteRequest,
    CanvasResultOut,
    CanvasRunRequest,
    CanvasScriptShotsUpdate,
    CanvasSourcesOut,
    CanvasSplitGridOut,
    CanvasSplitGridRequest,
    CanvasStage3DRenderOut,
    CanvasStage3DVideoCapabilitiesOut,
    CanvasSummaryOut,
    CanvasVideoCapabilitiesOut,
    CanvasVideoEnhanceCapabilitiesOut,
    CanvasVideoEnhanceOut,
    CanvasVideoEnhanceRequest,
    CanvasVideoEraseCapabilitiesOut,
    CanvasVideoEraseRequest,
    CanvasVideoLipSyncCapabilitiesOut,
    CanvasVideoLipSyncOut,
    CanvasVideoLipSyncRequest,
    CanvasWorkflowCreate,
    CanvasWorkflowOut,
    CanvasWorkflowPatch,
    CanvasWritebackEpisodeShotsOut,
    CanvasWritebackEpisodeShotsRequest,
    CommentTargetType,
    UUIDStr,
)
from app.plugins.drama.services import canvas as svc
from app.plugins.drama.services import (
    canvas_character_sheet,
    canvas_comments,
    canvas_export,
    canvas_image_edit,
    canvas_image_segment,
    canvas_lip_sync,
    canvas_media,
    canvas_models,
    canvas_refs,
    canvas_run,
    canvas_storyboard,
    canvas_video_enhance,
    canvas_video_erase,
    canvas_workflows,
    canvas_writeback,
)
from app.plugins.drama.services.episodes import get_series
from app.schemas.task import TaskOut

router = APIRouter(prefix="/plugins/drama", tags=["短剧画布"])
NodeId = Annotated[UUIDStr, Path()]


@router.get("/series/{sid}/canvases", response_model=list[CanvasSummaryOut])
async def list_canvases(sid: ResourceId, user: CurrentUser, db: DbDep):
    return await svc.list_canvases(db, user.id, sid)


@router.post("/series/{sid}/canvases", status_code=201, response_model=CanvasSummaryOut)
async def create_canvas(sid: ResourceId, body: CanvasCreate, user: EditorUser, db: DbDep):
    return await svc.create_canvas(db, user.id, sid, body)


@router.get("/series/{sid}/canvas-sources", response_model=CanvasSourcesOut)
async def list_canvas_sources(sid: ResourceId, user: CurrentUser, db: DbDep):
    series = await get_series(db, user.id, sid)
    return await canvas_refs.list_series_sources(db, series)


@router.get("/canvases/{cid}", response_model=CanvasDetailOut)
async def get_canvas(cid: ResourceId, user: CurrentUser, db: DbDep):
    return await svc.read_canvas(db, user.id, cid)


@router.patch("/canvases/{cid}", response_model=CanvasSummaryOut)
async def update_canvas(cid: ResourceId, body: CanvasPatch, user: EditorUser, db: DbDep):
    return await svc.update_canvas(db, user.id, cid, body)


@router.delete("/canvases/{cid}", status_code=204)
async def delete_canvas(cid: ResourceId, user: EditorUser, db: DbDep):
    await svc.delete_canvas(db, user.id, cid)
    return Response(status_code=204)


@router.get("/canvases/{cid}/models", response_model=CanvasModelsOut)
async def read_canvas_models(cid: ResourceId, user: EditorUser, db: DbDep, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    return await canvas_models.read_models(db, user.id, cid)


@router.patch("/canvases/{cid}/models", response_model=CanvasModelsOut)
async def update_canvas_models(
    cid: ResourceId, body: CanvasModelsPatch, user: EditorUser, db: DbDep, response: Response,
):
    response.headers["Cache-Control"] = "private, no-store"
    return await canvas_models.update_models(db, user.id, cid, body)


@router.post("/canvases/{cid}/ops", response_model=CanvasDetailOut)
async def apply_canvas_ops(cid: ResourceId, body: CanvasOpsRequest, user: EditorUser, db: DbDep):
    return await svc.apply_ops(db, user.id, cid, body)


@router.get("/canvases/{cid}/comments", response_model=CanvasCommentListOut)
async def list_canvas_comments(
    cid: ResourceId,
    user: CurrentUser,
    db: DbDep,
    status: canvas_comments.CommentStatus = Query(default="all"),
    target_type: CommentTargetType | None = Query(default=None),
    node_id: UUIDStr | None = Query(default=None),
):
    return await canvas_comments.list_comments(db, user, cid, status=status, target_type=target_type, node_id=node_id)


@router.post("/canvases/{cid}/comments", status_code=201, response_model=CanvasCommentThreadOut)
async def create_canvas_comment(cid: ResourceId, body: CanvasCommentCreate, user: EditorUser, db: DbDep):
    return await canvas_comments.create_comment(db, user, cid, body)


@router.post(
    "/canvases/{cid}/comments/{comment_id}/replies", status_code=201, response_model=CanvasCommentReplyOut,
)
async def reply_to_canvas_comment(
    cid: ResourceId, comment_id: ResourceId, body: CanvasCommentReplyCreate, user: EditorUser, db: DbDep,
):
    return await canvas_comments.create_reply(db, user, cid, comment_id, body)


@router.patch("/canvases/{cid}/comments/{comment_id}", response_model=CanvasCommentThreadOut)
async def patch_canvas_comment(
    cid: ResourceId, comment_id: ResourceId, body: CanvasCommentPatch, user: EditorUser, db: DbDep,
):
    return await canvas_comments.patch_comment(db, user, cid, comment_id, body)


@router.delete("/canvases/{cid}/comments/{comment_id}", status_code=204)
async def delete_canvas_comment(cid: ResourceId, comment_id: ResourceId, user: EditorUser, db: DbDep):
    await canvas_comments.delete_comment(db, user, cid, comment_id)
    return Response(status_code=204)


@router.get("/canvases/{cid}/nodes/{nid}/inputs")
async def preview_node_inputs(
    cid: ResourceId,
    nid: NodeId,
    user: CurrentUser,
    db: DbDep,
    engine: TaskEngineDep,
    ai_config_id: int | None = Query(default=None, gt=0, le=2_147_483_647),
):
    return await canvas_run.preview_node_inputs(db, user.id, cid, nid, ai_config_id=ai_config_id, ctx=engine.ctx)


@router.post("/canvases/{cid}/nodes/{nid}/run", status_code=202, response_model=TaskOut)
async def run_canvas_node(
    cid: ResourceId,
    nid: NodeId,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
    body: CanvasRunRequest | None = None,
):
    return await canvas_run.start_run(db, engine, user.id, cid, nid, body or CanvasRunRequest())


@router.get("/canvases/{cid}/nodes/{nid}/results", response_model=list[CanvasResultOut])
async def list_node_results(cid: ResourceId, nid: NodeId, user: CurrentUser, db: DbDep):
    return await svc.list_node_results(db, user.id, cid, nid)


@router.delete("/canvas-results/{result_id}", status_code=204)
async def delete_canvas_result(result_id: ResourceId, user: EditorUser, db: DbDep):
    await svc.delete_result(db, user.id, result_id)
    return Response(status_code=204)


@router.post("/canvases/{cid}/nodes/{nid}/upload", status_code=201, response_model=CanvasResultOut)
async def upload_node_media(
    cid: ResourceId,
    nid: NodeId,
    file: UploadFile,
    user: EditorUser,
    db: DbDep,
    settings: SettingsDep,
):
    return await canvas_media.upload_node_media(db, user.id, cid, nid, file, settings=settings)


@router.post("/canvases/{cid}/nodes/{nid}/stage3d-render", status_code=201, response_model=CanvasStage3DRenderOut)
async def upload_stage3d_render(
    cid: ResourceId,
    nid: NodeId,
    file: UploadFile,
    user: EditorUser,
    db: DbDep,
    sessionmaker: SessionmakerDep,
    meta: str = Form(..., max_length=32768),
):
    return await canvas_media.save_stage3d_render(db, sessionmaker, user.id, cid, nid, file, meta)


@router.post(
    "/canvases/{cid}/nodes/{nid}/stage3d-render-video", status_code=201, response_model=CanvasStage3DRenderOut
)
async def upload_stage3d_render_video(
    cid: ResourceId,
    nid: NodeId,
    file: UploadFile,
    request: Request,
    user: EditorUser,
    db: DbDep,
    sessionmaker: SessionmakerDep,
    settings: SettingsDep,
    meta: str = Form(..., max_length=32768),
):
    return await canvas_media.save_stage3d_video_render(
        db, sessionmaker, user.id, cid, nid, file, meta, settings=settings, request=request
    )


@router.get("/canvases/{cid}/stage3d/video-capabilities", response_model=CanvasStage3DVideoCapabilitiesOut)
async def get_canvas_stage3d_video_capabilities(
    cid: ResourceId,
    user: CurrentUser,
    db: DbDep,
):
    return await canvas_run.get_stage3d_video_capabilities(db, user.id, cid)


@router.get("/canvases/{cid}/video/capabilities", response_model=CanvasVideoCapabilitiesOut)
async def get_canvas_video_capabilities(
    cid: ResourceId,
    user: CurrentUser,
    db: DbDep,
    settings: SettingsDep,
    ai_config_id: int | None = Query(default=None, gt=0),
):
    return await canvas_run.get_video_capabilities(
        db, user.id, cid, ai_config_id=ai_config_id, settings=settings
    )


@router.post("/canvases/{cid}/nodes/{nid}/promote", status_code=201, response_model=CanvasPromoteOut)
async def promote_node_result(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasPromoteRequest,
    user: EditorUser,
    db: DbDep,
):
    return await canvas_media.promote_result(db, user.id, cid, nid, body)


@router.post("/canvases/{cid}/nodes/{nid}/duplicate", status_code=201, response_model=CanvasDetailOut)
async def duplicate_canvas_node(
    cid: ResourceId,
    nid: NodeId,
    user: EditorUser,
    db: DbDep,
    body: CanvasDuplicateRequest | None = None,
):
    return await canvas_media.duplicate_node(db, user.id, cid, nid, body or CanvasDuplicateRequest())


@router.post("/canvases/{cid}/nodes/{nid}/extract-frame", status_code=201, response_model=CanvasExtractFrameOut)
async def extract_canvas_video_frame(
    cid: ResourceId,
    nid: NodeId,
    user: EditorUser,
    db: DbDep,
    settings: SettingsDep,
    body: CanvasExtractFrameRequest | None = None,
):
    return await canvas_media.extract_video_frame(
        db, user.id, cid, nid, body or CanvasExtractFrameRequest(), settings=settings
    )


@router.patch("/canvases/{cid}/nodes/{nid}/script-shots", response_model=CanvasDetailOut)
async def update_canvas_script_shots(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasScriptShotsUpdate,
    user: EditorUser,
    db: DbDep,
):
    return await canvas_storyboard.update_script_shots(db, user.id, cid, nid, body)


@router.post("/canvases/{cid}/nodes/{nid}/generate-grid", status_code=201, response_model=CanvasGenerateGridOut)
async def generate_canvas_storyboard_grid(
    cid: ResourceId,
    nid: NodeId,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
    body: CanvasGenerateGridRequest | None = None,
):
    return await canvas_storyboard.generate_grid_node(
        db, engine, user.id, cid, nid, body or CanvasGenerateGridRequest()
    )


@router.post("/canvases/{cid}/nodes/{nid}/split-grid", status_code=201, response_model=CanvasSplitGridOut)
async def split_canvas_storyboard_grid(
    cid: ResourceId,
    nid: NodeId,
    user: EditorUser,
    db: DbDep,
    body: CanvasSplitGridRequest | None = None,
):
    return await canvas_storyboard.split_grid_to_canvas(
        db, user.id, cid, nid, body or CanvasSplitGridRequest()
    )


@router.post("/canvases/{cid}/nodes/{nid}/expand-shots", status_code=201, response_model=CanvasExpandShotsOut)
async def expand_canvas_script_shots(
    cid: ResourceId,
    nid: NodeId,
    user: EditorUser,
    db: DbDep,
    body: CanvasExpandShotsRequest | None = None,
):
    return await canvas_storyboard.expand_script_shots(
        db, user.id, cid, nid, body or CanvasExpandShotsRequest()
    )


@router.post("/canvases/{cid}/nodes/{nid}/writeback-asset", status_code=201, response_model=CanvasPromoteOut)
async def writeback_canvas_asset(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasPromoteRequest,
    user: EditorUser,
    db: DbDep,
):
    return await canvas_writeback.writeback_asset(db, user.id, cid, nid, body)


@router.post("/canvases/{cid}/nodes/{nid}/writeback-shot", status_code=201, response_model=CanvasPromoteOut)
async def writeback_canvas_shot(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasPromoteRequest,
    user: EditorUser,
    db: DbDep,
):
    return await canvas_writeback.writeback_shot(db, user.id, cid, nid, body)


@router.post(
    "/canvases/{cid}/nodes/{nid}/writeback-episode-shots",
    status_code=201,
    response_model=CanvasWritebackEpisodeShotsOut,
)
async def writeback_canvas_episode_shots(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasWritebackEpisodeShotsRequest,
    user: EditorUser,
    db: DbDep,
):
    return await canvas_writeback.writeback_episode_shots(db, user.id, cid, nid, body)


@router.post("/canvases/{cid}/nodes/{nid}/edit-image", status_code=202, response_model=CanvasImageEditOut)
async def edit_canvas_node_image(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasImageEditRequest,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
):
    return await canvas_image_edit.start_image_edit(db, engine, user.id, cid, nid, body)


@router.get("/canvases/{cid}/image-segment/capabilities", response_model=CanvasImageSegmentCapabilitiesOut)
async def canvas_image_segment_capabilities(
    cid: ResourceId,
    user: CurrentUser,
    db: DbDep,
    cipher: CipherDep,
    settings: SettingsDep,
    response: Response,
):
    response.headers["Cache-Control"] = "private, no-store"
    return await canvas_image_segment.get_segment_capabilities(
        db, user.id, cid, cipher=cipher, settings=settings
    )


@router.post("/canvases/{cid}/nodes/{nid}/segment-image", response_model=CanvasImageSegmentOut)
async def segment_canvas_node_image(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasImageSegmentRequest,
    user: EditorUser,
    db: DbDep,
    cipher: CipherDep,
    factory: FactoryDep,
    settings: SettingsDep,
):
    return await canvas_image_segment.segment_node_image(
        db, user.id, cid, nid, body, cipher=cipher, factory=factory, settings=settings
    )


@router.post(
    "/canvases/{cid}/nodes/{nid}/character-sheet",
    status_code=202,
    response_model=CanvasCharacterSheetOut,
)
async def generate_canvas_character_sheet(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasCharacterSheetRequest,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
):
    return await canvas_character_sheet.start_character_sheet(db, engine, user.id, cid, nid, body)


@router.get("/canvases/{cid}/video-erase/capabilities", response_model=CanvasVideoEraseCapabilitiesOut)
async def canvas_video_erase_capabilities(cid: ResourceId, user: CurrentUser, db: DbDep, settings: SettingsDep):
    return await canvas_video_erase.get_erase_capabilities(db, user.id, cid, settings=settings)


@router.post("/canvases/{cid}/nodes/{nid}/erase-video", status_code=202, response_model=TaskOut)
async def erase_canvas_node_video(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasVideoEraseRequest,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
):
    return await canvas_video_erase.start_video_erase(db, engine, user.id, cid, nid, body)


@router.get("/canvases/{cid}/video-enhance/capabilities", response_model=CanvasVideoEnhanceCapabilitiesOut)
async def canvas_video_enhance_capabilities(
    cid: ResourceId,
    user: CurrentUser,
    db: DbDep,
    settings: SettingsDep,
    ai_config_id: int | None = Query(default=None, gt=0, le=2_147_483_647),
):
    return await canvas_video_enhance.get_video_enhance_capabilities(
        db, user.id, cid, ai_config_id=ai_config_id, settings=settings
    )


@router.post("/canvases/{cid}/nodes/{nid}/enhance-video", status_code=202, response_model=CanvasVideoEnhanceOut)
async def enhance_canvas_node_video(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasVideoEnhanceRequest,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
):
    return await canvas_video_enhance.start_video_enhance(db, engine, user.id, cid, nid, body)


@router.get("/canvases/{cid}/lip-sync/capabilities", response_model=CanvasVideoLipSyncCapabilitiesOut)
async def canvas_lip_sync_capabilities(
    cid: ResourceId,
    user: CurrentUser,
    db: DbDep,
    settings: SettingsDep,
    ai_config_id: int | None = Query(default=None, gt=0, le=2_147_483_647),
):
    return await canvas_lip_sync.get_lip_sync_capabilities(
        db, user.id, cid, ai_config_id=ai_config_id, settings=settings
    )


@router.post("/canvases/{cid}/nodes/{nid}/lip-sync", status_code=202, response_model=CanvasVideoLipSyncOut)
async def lip_sync_canvas_node_video(
    cid: ResourceId,
    nid: NodeId,
    body: CanvasVideoLipSyncRequest,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
):
    return await canvas_lip_sync.start_lip_sync(db, engine, user.id, cid, nid, body)


@router.get("/canvases/{cid}/exports", response_model=list[CanvasExportOut])
async def list_canvas_exports(cid: ResourceId, user: CurrentUser, db: DbDep):
    return await canvas_export.list_exports(db, user.id, cid)


@router.post("/canvases/{cid}/exports", status_code=202, response_model=TaskOut)
async def create_canvas_export(
    cid: ResourceId,
    body: CanvasExportCreate,
    user: EditorUser,
    db: DbDep,
    engine: TaskEngineDep,
):
    return await canvas_export.start_export(db, engine, user.id, cid, body)


@router.delete("/canvases/{cid}/exports/{eid}", status_code=204)
async def delete_canvas_export(cid: ResourceId, eid: ResourceId, user: EditorUser, db: DbDep):
    await canvas_export.delete_export(db, user.id, cid, eid)
    return Response(status_code=204)


@router.get("/canvas-workflows", response_model=list[CanvasWorkflowOut])
async def list_canvas_workflows(user: CurrentUser, db: DbDep):
    return await canvas_workflows.list_workflows(db, user.id)


@router.post("/canvas-workflows", status_code=201, response_model=CanvasWorkflowOut)
async def create_canvas_workflow(body: CanvasWorkflowCreate, user: EditorUser, db: DbDep):
    return await canvas_workflows.create_workflow(db, user.id, body)


@router.patch("/canvas-workflows/{wid}", response_model=CanvasWorkflowOut)
async def update_canvas_workflow(wid: ResourceId, body: CanvasWorkflowPatch, user: EditorUser, db: DbDep):
    return await canvas_workflows.update_workflow(db, user.id, wid, body)


@router.delete("/canvas-workflows/{wid}", status_code=204)
async def delete_canvas_workflow(wid: ResourceId, user: EditorUser, db: DbDep):
    await canvas_workflows.delete_workflow(db, user.id, wid)
    return Response(status_code=204)

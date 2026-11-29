"""造型、场景与道具的图片历史。文件和缩略图使用作品媒体读取接口。"""

from typing import Literal

from fastapi import APIRouter, Response, UploadFile
from pydantic import BaseModel, ConfigDict

from app.core.deps import CurrentUser, DbDep, EditorUser
from app.plugins.drama.api.episodes import ResourceId
from app.plugins.drama.asset_schemas import ImageOut
from app.plugins.drama.services import images

router = APIRouter(prefix="/plugins/drama", tags=["短剧素材图"])


class SelectImage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    is_selected: Literal[True]


@router.get("/assets/{owner_type}/{owner_id}/images", response_model=list[ImageOut])
async def asset_images(
    owner_type: Literal["look", "scene", "prop"], owner_id: ResourceId, user: CurrentUser, db: DbDep
):
    return await images.history(db, user.id, owner_id, owner_type)


@router.post("/assets/{owner_type}/{owner_id}/images/upload", status_code=201, response_model=ImageOut)
async def upload_image(
    owner_type: Literal["look", "scene", "prop"],
    owner_id: ResourceId,
    file: UploadFile,
    user: EditorUser,
    db: DbDep,
):
    return await images.upload_image(db, user.id, owner_type, owner_id, file)


@router.post("/assets/{owner_type}/{owner_id}/images/from-novel", status_code=201, response_model=ImageOut)
async def from_novel(owner_type: Literal["look", "scene", "prop"], owner_id: ResourceId, user: EditorUser, db: DbDep):
    return await images.from_novel(db, user.id, owner_type, owner_id)


@router.patch("/asset-images/{image_id}", response_model=ImageOut)
async def select_image(image_id: ResourceId, body: SelectImage, user: EditorUser, db: DbDep):
    return await images.select_image(db, user.id, image_id)


@router.delete("/asset-images/{image_id}", status_code=204)
async def delete_image(image_id: ResourceId, user: EditorUser, db: DbDep):
    await images.delete_image(db, user.id, image_id)
    return Response(status_code=204)

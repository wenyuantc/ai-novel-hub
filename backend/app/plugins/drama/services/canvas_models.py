"""按账号与画布保存顶部模型选择，并提供任务受理/预览时的安全解析回退。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.models import AIConfig
from app.plugins.drama.canvas_models import DramaCanvasModelPreference
from app.plugins.drama.canvas_schemas import CanvasModels, CanvasModelsOut, CanvasModelsPatch
from app.plugins.drama.services import canvas as canvas_svc
from app.services.ai_config_service import lock_config_owner

CANVAS_MODEL_KINDS = tuple(CanvasModels.model_fields)
SLOT_MODEL_TYPE: dict[str, str] = {
    "text": "text",
    "image": "image",
    "video": "video",
    "audio": "audio",
    "audio_bgm": "audio",
    "audio_sfx": "audio",
    "lip_sync": "lip_sync",
    "image_remove_bg": "image_tool",
    "image_upscale": "image_tool",
    "video_upscale": "video_tool",
    "video_interpolate": "video_tool",
}
# 图像后处理（image_tool）按精修模式选择子槽位；类型不同，绝不回退图片主槽位。
IMAGE_TOOL_SLOTS: dict[str, str] = {"remove_bg": "image_remove_bg", "upscale": "image_upscale"}
# 视频后处理（video_tool）按增强操作选择子槽位；类型不同，绝不回退视频主槽位。
VIDEO_TOOL_SLOTS: dict[str, str] = {"upscale": "video_upscale", "interpolate": "video_interpolate"}


def _values(row: DramaCanvasModelPreference | None) -> dict[str, int | None]:
    return {kind: getattr(row, f"{kind}_config_id") if row is not None else None for kind in CANVAS_MODEL_KINDS}


async def _configs(db: AsyncSession, actor: int, values) -> dict[int, tuple[str, str]]:
    ids = {value for value in values if value is not None}
    if not ids:
        return {}
    query = select(AIConfig.id, AIConfig.model_type, AIConfig.instance_key).where(
        AIConfig.user_id == actor, AIConfig.id.in_(ids)
    )
    return {identifier: (kind, key) for identifier, kind, key in await db.execute(query)}


def _output(values: dict[str, int | None], configs: dict[int, tuple[str, str]]) -> CanvasModelsOut:
    valid = {
        kind: value if configs.get(value, (None, None))[0] == SLOT_MODEL_TYPE[kind] else None
        for kind, value in values.items()
    }
    return CanvasModelsOut(
        **valid,
        instances={kind: configs[value][1] if value is not None else None for kind, value in valid.items()},
    )


async def read_models(db: AsyncSession, actor: int, cid: int) -> CanvasModelsOut:
    await canvas_svc.get_canvas(db, actor, cid, write=False)
    row = await db.get(DramaCanvasModelPreference, (cid, actor))
    values = _values(row)
    configs = await _configs(db, actor, values.values())
    return _output(values, configs)


async def update_models(db: AsyncSession, actor: int, cid: int, patch: CanvasModelsPatch) -> CanvasModelsOut:
    await canvas_svc.get_canvas(db, actor, cid, write=True)
    # 与模型改类、删除共用账号级配置锁；作品写锁将同账号多设备的局部更新串行化。
    await lock_config_owner(db, actor, write=False)
    row = await db.get(DramaCanvasModelPreference, (cid, actor))
    changes = patch.model_dump(exclude_unset=True, exclude={"expected_instances"})
    values = _values(row) | changes
    configs = await _configs(db, actor, values.values())
    for kind, value in changes.items():
        if value is None:
            continue
        if value not in configs:
            raise NotFoundError("模型配置不存在")
        if configs[value][0] != SLOT_MODEL_TYPE[kind]:
            raise BadRequestError("请选择与用途匹配的模型类型")
        expected = patch.expected_instances.get(kind)
        if expected is not None and configs[value][1] != expected:
            raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
    # 若历史偏好对应的配置曾被改类，在下次更新时一并清理失效引用。
    for kind, value in values.items():
        if configs.get(value, (None, None))[0] != SLOT_MODEL_TYPE[kind]:
            values[kind] = None
    if any(value is not None for value in values.values()):
        if row is None:
            row = DramaCanvasModelPreference(canvas_id=cid, user_id=actor)
            db.add(row)
        for kind, value in values.items():
            setattr(row, f"{kind}_config_id", value)
    elif row is not None:
        await db.delete(row)
    await db.commit()
    return _output(values, configs)


async def resolve_canvas_model_id(
    db: AsyncSession,
    canvas_id: int,
    actor_id: int,
    model_type: str,
    *,
    audio_mode: str | None = None,
    edit_mode: str | None = None,
    enhance_operation: str | None = None,
) -> int | None:
    """读取操作账号在当前画布保存的有效配置 ID。

    音频按模式优先 audio_bgm/audio_sfx 并回退 audio；图像后处理（image_tool）只按精修模式读取
    image_remove_bg / image_upscale 子槽位；视频后处理（video_tool）只按增强操作读取
    video_upscale / video_interpolate 子槽位，绝不回退图片或视频主槽位。
    """
    if model_type == "image_tool":
        slot = IMAGE_TOOL_SLOTS.get(edit_mode or "")
        candidate_slots: list[str] = [slot] if slot is not None else []
    elif model_type == "video_tool":
        slot = VIDEO_TOOL_SLOTS.get(enhance_operation or "")
        candidate_slots = [slot] if slot is not None else []
    elif model_type not in SLOT_MODEL_TYPE:
        return None
    elif model_type == "audio":
        candidate_slots = []
        if audio_mode == "bgm":
            candidate_slots.append("audio_bgm")
        elif audio_mode == "sfx":
            candidate_slots.append("audio_sfx")
        candidate_slots.append("audio")
    else:
        candidate_slots = [model_type]
    if not candidate_slots:
        return None
    row = await db.get(DramaCanvasModelPreference, (canvas_id, actor_id))
    if row is None:
        return None
    for slot in candidate_slots:
        config_id = getattr(row, f"{slot}_config_id", None)
        if config_id is None:
            continue
        matched = await db.scalar(
            select(AIConfig.id).where(
                AIConfig.id == config_id,
                AIConfig.user_id == actor_id,
                AIConfig.model_type == SLOT_MODEL_TYPE[slot],
            )
        )
        if matched is not None:
            return int(matched)
    return None

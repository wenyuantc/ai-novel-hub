"""按账号与剧集保存工作台的模型选择。授权和实际模型调度仍由任务受理层负责。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.models import AIConfig
from app.plugins.drama.episode_schemas import EpisodeModels, EpisodeModelsOut, EpisodeModelsPatch
from app.plugins.drama.models import DramaEpisodeModelPreference
from app.plugins.drama.services.episodes import get_episode
from app.services.ai_config_service import lock_config_owner


def _values(row: DramaEpisodeModelPreference | None) -> dict[str, int | None]:
    return {kind: getattr(row, f"{kind}_config_id") if row is not None else None for kind in EpisodeModels.model_fields}


async def _configs(db: AsyncSession, actor: int, values) -> dict[int, tuple[str, str]]:
    ids = {value for value in values if value is not None}
    if not ids:
        return {}
    query = select(AIConfig.id, AIConfig.model_type, AIConfig.instance_key).where(
        AIConfig.user_id == actor, AIConfig.id.in_(ids)
    )
    return {identifier: (kind, key) for identifier, kind, key in await db.execute(query)}


def _output(values, configs):
    valid = {kind: value if configs.get(value, (None, None))[0] == kind else None
             for kind, value in values.items()}
    return EpisodeModelsOut(**valid, instances={kind: configs[value][1] if value is not None else None
                                               for kind, value in valid.items()})


async def read_models(db: AsyncSession, actor: int, eid: int) -> EpisodeModelsOut:
    await get_episode(db, actor, eid)
    row = await db.get(DramaEpisodeModelPreference, (eid, actor))
    values = _values(row)
    configs = await _configs(db, actor, values.values())
    return _output(values, configs)


async def update_models(db: AsyncSession, actor: int, eid: int, patch: EpisodeModelsPatch) -> EpisodeModelsOut:
    await get_episode(db, actor, eid, "content.edit")
    # 与模型改类、删除使用相同的账号级配置锁。作品写锁将两个设备的部分更新串行化。
    await lock_config_owner(db, actor, write=False)
    row = await db.get(DramaEpisodeModelPreference, (eid, actor))
    changes = patch.model_dump(exclude_unset=True, exclude={"expected_instances"})
    values = _values(row) | changes
    configs = await _configs(db, actor, values.values())
    for kind, value in changes.items():
        if value is None:
            continue
        if value not in configs:
            raise NotFoundError("模型配置不存在")
        if configs[value][0] != kind:
            raise BadRequestError("请选择与用途匹配的模型类型")
        expected = patch.expected_instances.get(kind)
        if expected is not None and configs[value][1] != expected:
            raise ConflictError("所选模型已删除或替换，请刷新后重新选择", extra={"code": "drama_model_changed"})
    # 配置可能在此前已被改类。下次修改时一并清理对应的失效引用。
    for kind, value in values.items():
        if configs.get(value, (None, None))[0] != kind:
            values[kind] = None
    if any(value is not None for value in values.values()):
        if row is None:
            row = DramaEpisodeModelPreference(episode_id=eid, user_id=actor)
            db.add(row)
        for kind, value in values.items():
            setattr(row, f"{kind}_config_id", value)
    elif row is not None:
        await db.delete(row)
    await db.commit()
    return _output(values, configs)

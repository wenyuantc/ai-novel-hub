"""短剧插件配额的唯一声明；运行时读库，静态校验仅使用安全封顶。"""

from dataclasses import dataclass
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.plugins.settings_schema import PluginSettingField, PluginSettingGroup, PluginSettingsSchema


@dataclass(frozen=True)
class DramaSettings:
    max_series_per_project: int = 20
    max_episodes_per_series: int = 200
    max_source_chapters_per_episode: int = 20
    max_episode_source_chars: int = 60_000
    max_shots_per_episode: int = 200
    shot_duration_min_seconds: int = 2
    shot_duration_max_seconds: int = 30
    max_images_per_asset: int = 10
    max_videos_per_shot: int = 10
    max_batch_image_targets: int = 30
    max_batch_video_shots: int = 30
    max_batch_prompt_targets: int = 200
    max_canvases_per_series: int = 10
    max_nodes_per_canvas: int = 300
    max_groups_per_canvas: int = 50
    max_results_per_node: int = 24
    max_comments_per_canvas: int = 1000
    max_workflows_per_user: int = 100


def _durations(values: dict[str, Any]) -> str | None:
    if values["shot_duration_min_seconds"] > values["shot_duration_max_seconds"]:
        return "分镜最小时长不能大于最大时长"
    return None


def _field(
    key: str, group: str, label: str, unit: str, minimum: int, maximum: int, description: str,
) -> PluginSettingField:
    return PluginSettingField(
        key=key,
        group=group,
        label=label,
        description=description,
        value_type="integer",
        default=getattr(DramaSettings(), key),
        unit=unit,
        min_value=minimum,
        max_value=maximum,
    )


DRAMA_SETTINGS_SCHEMA = PluginSettingsSchema(
    groups=(
        PluginSettingGroup("series_story", "短剧与分镜", "作品改编、原文与分镜容量"),
        PluginSettingGroup("assets_batch", "素材与批量任务", "素材历史与单次批量任务容量"),
        PluginSettingGroup("canvas", "无限创作画布", "画布结构、历史与协作容量"),
    ),
    fields=(
        _field("max_series_per_project", "series_story", "每部作品最多短剧数", "部", 1, 200,
               "单部小说作品可创建的短剧数量上限；调小后已有短剧保留，仅限制继续新增。"),
        _field("max_episodes_per_series", "series_story", "每部剧最多集数", "集", 1, 2000,
               "单部短剧可创建的分集数量上限；调小后已有分集保留，仅限制继续新增。"),
        _field("max_source_chapters_per_episode", "series_story", "每集最多关联来源章节数", "章", 1, 200,
               "单个分集可关联的小说来源章节数量上限，用于控制建集时选取的原文范围。"),
        _field("max_episode_source_chars", "series_story", "单集原始内容最大字数", "字", 1000, 500_000,
               "单个分集可保存的原始内容字数上限，适用于章节快照合并与手动录入原文。"),
        _field("max_shots_per_episode", "series_story", "每集最多分镜数", "个", 1, 2000,
               "单个分集可创建的分镜数量上限；调小后已有分镜保留，仅限制继续新增。"),
        _field("shot_duration_min_seconds", "series_story", "分镜最小时长", "秒", 1, 60,
               "新建或调整分镜时允许的最短时长，须小于或等于分镜最大时长。"),
        _field("shot_duration_max_seconds", "series_story", "分镜最大时长", "秒", 1, 300,
               "新建或调整分镜时允许的最长时长，须大于或等于分镜最小时长。"),
        _field("max_images_per_asset", "assets_batch", "每素材最多保留图片数", "张", 1, 200,
               "每个角色造型、场景或道具可保留的图片历史数量上限，新增前需清理已满的历史。"),
        _field("max_videos_per_shot", "assets_batch", "每分镜最多保留视频版本数", "个", 1, 200,
               "每条分镜可保留的视频版本数量上限，新增前需清理已满的版本历史。"),
        _field("max_batch_image_targets", "assets_batch", "单次批量生图上限", "项", 1, 200,
               "一次批量生图任务可选择的素材数量上限，超出时应分批提交。"),
        _field("max_batch_video_shots", "assets_batch", "单次批量生成分镜视频上限", "条", 1, 200,
               "一次批量生成视频任务可选择的分镜数量上限，超出时应分批提交。"),
        _field("max_batch_prompt_targets", "assets_batch", "单次批量生成提示词上限", "项", 1, 1000,
               "一次批量生成提示词任务可处理的素材数量上限，超出时应分批提交。"),
        _field("max_canvases_per_series", "canvas", "每部剧最多画布数", "张", 1, 500,
               "单部短剧下可创建的无限画布数量上限；调小后已有超限内容保留，仅限制继续新增。"),
        _field("max_nodes_per_canvas", "canvas", "单画布最多节点数", "个", 10, 2000,
               "单张无限画布可容纳的节点数量上限，包含生成节点、引用节点与便签。"),
        _field("max_groups_per_canvas", "canvas", "单画布最多分组框数", "个", 1, 500,
               "单张无限画布可创建的分组框数量上限，用于组织节点与成组运行。"),
        _field("max_results_per_node", "canvas", "单节点最多保留历史结果数", "条", 1, 200,
               "单个画布节点可保留的生成或上传结果数量上限，新增前需清理已满的历史。"),
        _field("max_comments_per_canvas", "canvas", "单画布最多批注及回复数", "条", 10, 10_000,
               "单张无限画布可保存的审片批注总数上限，顶层批注与回复合并计数。"),
        _field("max_workflows_per_user", "canvas", "单账号最多工作流模板数", "个", 1, 1000,
               "单个账号可保存的个人跨剧工作流模板数量上限，不包含系统内置模板。"),
    ),
    validator=_durations,
)

# 时长下界取声明的最低值，其余字段取最高值，组成可接受的最大安全容量。
DRAMA_HARD_LIMITS = DramaSettings(**{
    field.key: field.min_value if field.key == "shot_duration_min_seconds" else field.max_value
    for field in DRAMA_SETTINGS_SCHEMA.fields
})


async def get_drama_settings(db: AsyncSession) -> DramaSettings:
    # 延迟导入，避免内置插件清单装配时循环依赖注册表。
    from app.plugins.settings import get_values

    return DramaSettings(**await get_values(db, "drama"))

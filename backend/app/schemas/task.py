from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, AliasChoices, BaseModel, ConfigDict, Field

from app.schemas.skill import SkillRef

TaskStatus = Literal["queued", "running", "paused", "succeeded", "failed", "cancelled", "interrupted"]
CoreTaskKind = Literal[
    "agent.turn",
    "chapter.generate",
    "chapter.polish",
    "wizard.outline",
    "wizard.characters",
    "wizard.world",
    "character.generate",
    "organization.generate",
    "relations.parse",
    "relations.generate",
    "career.generate",
    "wizard.careers",
    "chapter.analyze",
    "chapter.revise",
    "outline.continue",
    "outline.expand",
    "chapter.batch",
    "kb.index",
    "ai.video_probe",
    "book.import",
    "consistency.check",
    "consistency.impact",
    "reader.tts_synthesize",
    "reader.audiobook_export",
    "scene.restructure",
]


def _plugin_kind(kind: str) -> str:
    from app.plugins.registry import current

    if current.get().plugin_of_kind(kind) is None:
        raise ValueError("未登记的插件任务类型")
    return kind


TaskKind = CoreTaskKind | Annotated[str, AfterValidator(_plugin_kind)]


class TaskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    # 稳定实例身份。无法证明身份的历史记录保留空值，客户端不能据整数 ID 猜测或补查。
    task_key: str | None = Field(default=None, validation_alias=AliasChoices("task_key", "statistics_key"))
    kind: TaskKind
    status: TaskStatus
    title: str
    project_id: int | None
    chapter_id: int | None
    # 插件作用域的安全定位，不公开任务输入、提示词或私人模型配置。
    plugin_scope: dict[str, int] | None = None
    scene_id: int | None = None
    progress: int
    stage: str
    video_object_id: str | None = None
    error: str
    retry_of_id: int | None
    # 任务针对的角色（取自 input.request.character_id，目前只有 relations.parse 有值），前端据此按角色接上活动任务
    character_id: int | None = None
    # 按建议重写引用的分析（取自 input.request.analysis_id，仅 chapter.revise 有值），前端据此对比重写前后评分
    analysis_id: int | None = None
    # 展开的大纲（取自 input.request.outline_id，仅 outline.expand 有值），前端据此按大纲接上活动任务
    outline_id: int | None = None
    # 生成类任务选用的 Skill（取自 input.skill 快照，只返回 id 与名称）
    skill: SkillRef | None = None
    # 多步任务的结构化断点（chapter.batch：阶段、当前章、每章结果，前端据此渲染章节清单；
    # book.import：断点摘要，见 book_import.reverse.summarize，不含体积较大的中间结果）
    checkpoint: dict[str, Any] | None = None
    # 仅富文档待核对时暴露随机身份，用于重新读取、取消和采纳同一执行轮次。
    rich_review: dict[str, Any] | None = None
    # 断点：下一步要处理的章节在 input.chapter_ids 中的下标（仅多步任务有意义），前端据此显示「从第 N 章续跑」
    step_cursor: int = 0
    # 仅排队中的任务有值：前面还在排队的任务数（全局先进先出，0 = 下一个执行）
    queue_position: int | None = None
    # 只读：任务输入本身决定「不能直接重试」时的原因（目前仅 kb.index：memory_bound = 记忆条目 / 分析派生
    # 绑定，legacy_index = 旧版无占用清理记录，binding_invalid / request_invalid = 原绑定 / 请求破损）。
    # 与重试受理同一判定函数；为空不代表一定可重试（状态与授权仍在受理时锁内判定）。
    retry_blocked_reason: Literal["memory_bound", "legacy_index", "binding_invalid", "request_invalid"] | None = None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class TaskOutput(BaseModel):
    text: str


class TaskClearResult(BaseModel):
    deleted: int

"""项目备份的表规则注册表（ainovel.project）。

每张与项目相关的表都必须在这里登记为 TableRule，或者写进 NOT_EXPORTED 并说明理由；
已登记表的每个外键列、每个 JSON 列都必须声明处理方式。`tests/test_project_transfer.py::test_registry_*`
用反射校验这三点——以后新增表或列忘了登记，测试会直接失败。

列的处理方式（互斥，覆盖表的全部列）：
- `id`：导出原值，导入时由数据库分配新 id 并记入「旧 id → 新 id」映射。
- fill：不导出，导入时填当前值（`project` = 新项目 id，`user` = 导入者 id）。
- fk：导出原值，导入时按被引用表的映射改写；被引用表未随备份导出（可选项未勾选）时导出为 null。
  deferred 中的列先插入 null，全部表插入后再回填（自引用 / 互相引用）。
- custom：由 importer / exporter 中该表的专门逻辑处理（风格 ref、全局关系类型等）。
- exclude：不导出，导入时取默认值 / 重新计算（理由写在注释里）。
- 其余列原样导出导入；其中 JSON 列必须出现在 json_refs（含 id，需要重映射）或 json_plain（不含 id）中，
  str_refs 为含 id 的字符串列。
"""

from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from typing import TYPE_CHECKING

from sqlalchemy import ColumnElement, or_, select

from app.models import (
    AnalysisChange,
    Career,
    CareerHistory,
    CareerStage,
    Chapter,
    ChapterAnalysis,
    ChapterCharacter,
    ChapterPlan,
    ChapterVersion,
    Character,
    CharacterCareer,
    CommunityPluginKv,
    ConsistencyImpact,
    ConsistencyIssue,
    ConsistencyLedger,
    Foreshadow,
    ForeshadowCharacter,
    ForeshadowHistory,
    GenerationLog,
    InspirationSession,
    KbDocument,
    KbSettings,
    Organization,
    OrganizationMember,
    Outline,
    OutlineSnapshot,
    Project,
    ProjectNote,
    ReaderTtsChapterCue,
    ReaderTtsVoice,
    Relationship,
    RelationshipHistory,
    RelationshipType,
    Scene,
    SceneDocumentMeta,
    SceneMarker,
    SceneMove,
    SceneSection,
    SettingAiLink,
    SettingCategory,
    SettingCategoryRule,
    SettingFieldDefinition,
    SettingFieldOption,
    SettingProgression,
    SettingReferenceHandle,
    SettingTextField,
    SettingTimeline,
    StoryMemory,
    WorldSetting,
)
from app.models.annotations import AnnotationMessage, AnnotationThread
from app.models.batch_revision import RevisionBatch, RevisionBatchScene
from app.models.planning import (
    PlanningTag,
    PlanningUnit,
    PlanningUnitCareer,
    PlanningUnitCharacter,
    PlanningUnitOrganization,
    PlanningUnitRelationship,
    PlanningUnitTag,
    PlanningUnitWorld,
    Subplot,
    SubplotCrossing,
    SubplotCrossingParticipant,
    SubplotNode,
)
from app.models.serialization import (
    SerializationEdition,
    SerializationEntry,
    SerializationGoal,
    SerializationPublication,
)
from app.models.story_timeline import ChapterStoryDate, SceneStoryDate, StoryCalendar
from app.services.project_transfer import remap
from app.services.project_transfer.rules import Option, TableRule, TransferNotice, TransferSnapshot, TransferValidator

if TYPE_CHECKING:
    from app.plugins.manifest import PluginManifest

OPTIONS: tuple[Option, ...] = ("versions", "snapshots", "generation_logs", "inspiration")

# 与项目相关、但不导出的表（理由见值）。
# book_imports（拆书解析记录）只引用 users、与任何项目都无关，不在这张注册表的范围内（反射测试也不会把它算进来）
NOT_EXPORTED: dict[str, str] = {
    "reader_tts_settings": "依赖本实例的音频模型选择",
    "reader_tts_segments": "云端朗读音频缓存在本实例媒体存储中",
    "reader_audiobook_exports": "有声书文件与导出任务仅在本实例有效",
    "ai_external_jobs": "厂商任务号与用量记录只归属原部署",
    "media_objects": "媒体文件及元数据不随单书备份迁移",
    "notifications": "个人收件箱记录本实例事件和协作授权轮次，不随单书迁移",
    "ai_budget_periods": "预算跨档记录属于原实例的费用配置和结算周期",
    "writing_daily_stats": "每日写作量属于本实例的操作者与作品，导入的新作品从零统计",
    "writing_goals": "个人码字目标由操作者在新作品中独立设置",
    "ai_usage_calls": "调用用量记录属于发出请求的实例，导入不产生本实例费用",
    "ai_usage_budgets": "预算是本实例的费用配置，单书导入后由作者独立配置",
    "consistency_runs": "一致性检查的运行记录是任务运行态；问题对它的引用导入后为空，台账与问题随作品迁移",
    "novel_template_creation_receipts": "用户建书意图去重收据，不随单书备份迁移",
    "setting_image_resources": "当前缩略图单独导出到顶层 thumbnails，历史资源不随单书迁移",
    "setting_thumbnail_bindings": "缩略图绑定通过顶层 thumbnails 和新实体身份恢复",
    "project_pen_names": "当前作品署名以顶层笔名文本导出并在导入者私库恢复，不导出库身份",
    "analysis_index_receipts": "分析派生索引的去重收据属于任务运行态，不随单书备份迁移",
    "inspiration_origins": "个人灵感会话的原邀请身份不随单书备份迁移",
    "inspiration_generation_claims": "灵感步骤的生成占用依赖当前执行者，不随单书备份迁移",
    "project_collaborators": "协作授权属于用户关系，不随单书备份迁移",
    "series_books": "系列成员关系是跨作品授权；单书始终恢复为独立作品",
    "series_entry_uses": "本书采用的条目以已存在的书内投影导出，不携带共享绑定",
    "api_key_projects": "访问密钥的小说授权属于用户凭据，不随小说备份迁移",
    "project_covers": "二进制图片单独导出导入为备份顶层 cover 字段，不走通用表序列化",
    "agent_conversations": "智能体会话属于运行时数据，不跨实例迁移",
    "agent_conversation_operations": "智能体会话的操作占用依赖当前执行者，不跨实例迁移",
    "agent_messages": "智能体消息属于运行时数据，不跨实例迁移",
    "agent_changes": "智能体提案和效果属于运行时数据，不跨实例迁移",
    "tasks": "后台任务是运行时状态，导入后没有意义；导入后按需重新排队建索引",
    "scene_review_proposals": "模型待确认提案是任务运行态，已保存作者资料由场景文档与历史保存",
    "scene_review_payload_chunks": "待确认提案分块是任务运行态，不属于作品备份",
    "scene_review_analysis_receipts": "提案分析的幂等收据属于任务运行态，实际分析随作品迁移",
    "kb_chunks": "由知识库文档的 text 重新分块得到，导入时在同一事务里重新生成",
    "retrieval_chunks": "检索单元（关键词 / 向量）是派生数据，导入时经业务写入点重建关键词部分，向量由重建任务生成",
}


def _in(column, model, pid: int):
    return column.in_(select(model.id).where(model.project_id == pid))


def _own(model) -> Callable[[int], ColumnElement[bool]]:
    return lambda pid: model.project_id == pid


def _in_scenes(column, pid: int):
    return column.in_(select(Scene.id).where(_in(Scene.chapter_id, Chapter, pid)))


_P = {"project_id": "project"}

PROJECT_RULE = TableRule(
    table="projects",
    model=Project,
    scope=lambda pid: Project.id == pid,
    fill={"user_id": "user"},
    # default_style_id 经 styles[] 的 ref 映射（default_style_ref）
    custom=("default_style_id",),
    # 旧的写作风格自由文本：迁移 0013 起不再读写
    exclude=(
        "style", "deleted_at", "last_deleted_at", "deleted_by_user_id", "writing_stats_started_at",
        "deleted_by_username", "deletion_started_at", "deletion_token", "deletion_worker_key",
        "planning_revision",  # 新作品独立的并发版本，不导出或随效果回退。
        "fields_revision",  # 字段目录版本属于新作品，不复制源作品的并发代次。
        "categories_revision",  # 整理标签／分类目录同样使用新作品的独立代次。
        "ai_visibility_revision", "ai_history_epoch",  # 新作品不继承运行时门禁。
    ),
    json_plain=("wizard_progress", "tags"),
    # 含章节 id；项目先于章节插入，importer 在全部表插入后再改写这一列
    json_refs={"reading_progress": remap.reading_progress},
)

# 导入顺序：被引用的表在前（自引用 / 互相引用的列放在 deferred 里回填）
RULES: tuple[TableRule, ...] = (
    TableRule(
        "setting_field_definitions", SettingFieldDefinition, _own(SettingFieldDefinition), fill=_P,
        json_plain=("applicable_types", "reference_types"),
    ),
    TableRule(
        "setting_field_options", SettingFieldOption,
        lambda pid: _in(SettingFieldOption.definition_id, SettingFieldDefinition, pid),
        fk={"definition_id": "setting_field_definitions"},
    ),
    TableRule(
        "setting_categories", SettingCategory, _own(SettingCategory), fill=_P,
        json_plain=("applicable_types",),
    ),
    TableRule(
        "setting_category_rules", SettingCategoryRule,
        lambda pid: _in(SettingCategoryRule.category_id, SettingCategory, pid),
        fk={"category_id": "setting_categories", "definition_id": "setting_field_definitions",
            "option_id": "setting_field_options"},
        # DB 延迟校验不代表延迟插入；必须一次插入满足 rule_shape 的完整载荷。
    ),
    TableRule("project_notes", ProjectNote, _own(ProjectNote), fill=_P),
    TableRule(
        "community_plugin_kv", CommunityPluginKv,
        lambda pid: (CommunityPluginKv.project_id == pid) & (CommunityPluginKv.scope == "project"),
        fill=_P, json_plain=("value_json",),
        # 作品行的 user_id 强制为空，不导出用户身份，也不能重映射成导入者。
        custom=("user_id",),
    ),
    TableRule(
        "world_settings", WorldSetting, _own(WorldSetting), fill=_P,
        json_plain=("aliases", "setting_tags", "mention_exclusions", "ai_hidden_builtin_fields"),
    ),
    TableRule(
        "characters", Character, _own(Character), fill=_P,
        json_plain=("aliases", "setting_tags", "mention_exclusions", "ai_hidden_builtin_fields"),
    ),
    TableRule(
        "organizations",
        Organization,
        _own(Organization),
        fill=_P,
        fk={"parent_id": "organizations"},
        deferred=frozenset({"parent_id"}),
        json_plain=("setting_tags", "mention_exclusions", "ai_hidden_builtin_fields"),
    ),
    TableRule(
        "organization_members",
        OrganizationMember,
        lambda pid: _in(OrganizationMember.organization_id, Organization, pid),
        fk={"organization_id": "organizations", "character_id": "characters"},
    ),
    TableRule(
        "relationship_types",
        RelationshipType,
        # 完整引用闭包：当前关系及所有历史基线／事件（含停用和孤儿）引用的全局类型。
        lambda pid: or_(
            RelationshipType.project_id == pid,
            RelationshipType.id.in_(select(Relationship.type_id).where(Relationship.project_id == pid)),
            RelationshipType.id.in_(
                select(SettingTimeline.baseline["identity"]["type_id"].as_integer()).where(
                    SettingTimeline.project_id == pid, SettingTimeline.subject_kind == "relationship"
                )
            ),
            RelationshipType.id.in_(
                select(SettingProgression.value["type_id"].as_integer())
                .join(SettingTimeline, SettingProgression.timeline_id == SettingTimeline.id)
                .where(SettingTimeline.project_id == pid, SettingTimeline.subject_kind == "relationship",
                       SettingProgression.field_key == "identity")
            ),
            RelationshipType.id.in_(
                select(SettingProgression.value["state"]["identity"]["type_id"].as_integer())
                .join(SettingTimeline, SettingProgression.timeline_id == SettingTimeline.id)
                .where(SettingTimeline.project_id == pid, SettingTimeline.subject_kind == "relationship",
                       SettingProgression.field_key == "presence")
            ),
        ),
        custom=("project_id",),
    ),
    TableRule(
        "relationships",
        Relationship,
        _own(Relationship),
        fill=_P,
        fk={"a_id": "characters", "b_id": "characters", "type_id": "relationship_types"},
        # 由 a_id / b_id 重新计算
        exclude=("pair_low", "pair_high"),
    ),
    TableRule(
        "relationship_history",
        RelationshipHistory,
        lambda pid: _in(RelationshipHistory.relationship_id, Relationship, pid),
        fk={"relationship_id": "relationships"},
        # 类型 / 方向以名称记录（relationship_service.apply_change），不含 id
        json_plain=("changes",),
    ),
    TableRule(
        "careers", Career, _own(Career), fill=_P,
        json_plain=("setting_tags", "mention_exclusions", "ai_hidden_builtin_fields"),
    ),
    TableRule(
        "career_stages",
        CareerStage,
        lambda pid: _in(CareerStage.career_id, Career, pid),
        fk={"career_id": "careers"},
    ),
    TableRule(
        "character_careers",
        CharacterCareer,
        lambda pid: _in(CharacterCareer.character_id, Character, pid),
        fk={"character_id": "characters", "career_id": "careers", "stage_id": "career_stages"},
    ),
    TableRule(
        "career_history",
        CareerHistory,
        lambda pid: _in(CareerHistory.character_id, Character, pid),
        fk={"character_id": "characters", "career_id": "careers"},
        # 阶段以「第N阶·名称」记录（career_service.apply_assignment），不含 id
        json_plain=("changes",),
    ),
    TableRule("outlines", Outline, _own(Outline), fill=_P),
    TableRule(
        "chapters",
        Chapter,
        _own(Chapter),
        fill=_P,
        fk={"outline_id": "outlines", "plan_id": "chapter_plans"},
        deferred=frozenset({"plan_id"}),
        # 经 styles[] 的 ref 映射（style_ref）
        custom=("style_id",),
        # 单书导入不能继承旧书的生成占用或并发版本。
        exclude=("content_revision", "author_note_revision", "generation_claim_key", "generation_claim_task_key",
                 "generation_claim_prev_status"),
    ),
    TableRule("reader_tts_voices", ReaderTtsVoice, _own(ReaderTtsVoice), fill=_P),
    TableRule(
        "reader_tts_chapter_cues", ReaderTtsChapterCue, _own(ReaderTtsChapterCue), fill=_P,
        fk={"chapter_id": "chapters"}, exclude=("revision",), json_plain=("cues",),
    ),
    TableRule("serialization_goals", SerializationGoal, _own(SerializationGoal), fill=_P, exclude=("revision",)),
    TableRule(
        "serialization_entries", SerializationEntry, _own(SerializationEntry), fill=_P,
        fk={"chapter_id": "chapters"}, exclude=("revision",),
    ),
    TableRule(
        "serialization_editions", SerializationEdition,
        lambda pid: _in(SerializationEdition.entry_id, SerializationEntry, pid),
        fk={"entry_id": "serialization_entries"}, json_plain=("blocks",),
    ),
    TableRule(
        "serialization_publications", SerializationPublication, _own(SerializationPublication), fill=_P,
        fk={"edition_id": "serialization_editions"}, exclude=("actor_id", "request_id", "payload_hash"),
    ),
    TableRule(
        "scenes", Scene, lambda pid: _in(Scene.chapter_id, Chapter, pid),
        fk={"chapter_id": "chapters"},
    ),
    TableRule(
        "story_calendars", StoryCalendar, _own(StoryCalendar), fill=_P, exclude=("revision",),
        json_plain=("months",),
    ),
    TableRule(
        "chapter_story_dates", ChapterStoryDate, lambda pid: _in(ChapterStoryDate.chapter_id, Chapter, pid),
        fk={"chapter_id": "chapters"},
    ),
    TableRule(
        "scene_story_dates", SceneStoryDate, lambda pid: _in_scenes(SceneStoryDate.scene_id, pid),
        fk={"scene_id": "scenes"},
    ),
    TableRule(
        "scene_documents", SceneDocumentMeta, lambda pid: _in_scenes(SceneDocumentMeta.scene_id, pid),
        fk={"scene_id": "scenes"}, json_plain=("formatting",),
    ),
    TableRule(
        "scene_sections", SceneSection, lambda pid: _in_scenes(SceneSection.scene_id, pid),
        fk={"scene_id": "scenes", "origin_section_id": "scene_sections"},
        deferred=frozenset({"origin_section_id"}), json_plain=("formatting",),
    ),
    TableRule(
        "scene_markers", SceneMarker, lambda pid: _in_scenes(SceneMarker.scene_id, pid),
        fk={"scene_id": "scenes", "section_id": "scene_sections", "origin_marker_id": "scene_markers"},
        deferred=frozenset({"origin_marker_id"}),
    ),
    TableRule(
        "chapter_plans",
        ChapterPlan,
        _own(ChapterPlan),
        fill=_P,
        fk={"outline_id": "outlines", "chapter_id": "chapters"},
        json_refs={"character_ids": remap.id_list("characters")},
        json_plain=("key_events",),
    ),
    TableRule(
        "chapter_characters",
        ChapterCharacter,
        lambda pid: _in(ChapterCharacter.chapter_id, Chapter, pid),
        fk={"chapter_id": "chapters", "character_id": "characters"},
    ),
    TableRule("foreshadows", Foreshadow, _own(Foreshadow), fill=_P),
    TableRule(
        "foreshadow_characters",
        ForeshadowCharacter,
        lambda pid: _in(ForeshadowCharacter.foreshadow_id, Foreshadow, pid),
        fk={"foreshadow_id": "foreshadows", "character_id": "characters"},
    ),
    TableRule(
        "foreshadow_history",
        ForeshadowHistory,
        lambda pid: _in(ForeshadowHistory.foreshadow_id, Foreshadow, pid),
        fk={"foreshadow_id": "foreshadows"},
        # 关联角色以名字列表记录（foreshadow_service.apply_foreshadow），不含 id
        json_plain=("changes",),
    ),
    TableRule(
        "generation_logs",
        GenerationLog,
        _own(GenerationLog),
        option="generation_logs",
        fill={"project_id": "project", "actor_user_id": "user"},
        fk={"chapter_id": "chapters"},
        # 配置 / 任务及可信来源快照属于原实例，不导出，导入时来源统一为未知。
        # 日志 / 模型配置实例键是本实例的服务端身份：不导出，导入时由服务端重新生成日志实例键。
        exclude=("ai_config_id", "task_id", "model_source", "model_config_owner_id",
                 "log_instance_key", "model_config_instance_key"),
        # params 过滤内部身份后保留普通信息；messages 原样保留。
        json_plain=("params", "messages"),
    ),
    TableRule(
        "chapter_versions",
        ChapterVersion,
        lambda pid: _in(ChapterVersion.chapter_id, Chapter, pid),
        option="versions",
        fk={"chapter_id": "chapters", "generation_log_id": "generation_logs"},
        json_refs={"scene_snapshot": remap.scene_snapshot},
    ),
    TableRule(
        "revision_batches", RevisionBatch, _own(RevisionBatch), option="versions", fill=_P,
        # 导入的是作品历史，原操作者和去重凭据只属于原实例。
        exclude=("actor_id", "request_id", "payload_hash"),
    ),
    TableRule(
        "revision_batch_scenes", RevisionBatchScene,
        lambda pid: _in(RevisionBatchScene.batch_id, RevisionBatch, pid), option="versions",
        fk={"batch_id": "revision_batches", "chapter_id": "chapters", "scene_id": "scenes"},
        # 新作品独立维护章修订号，文件只传当前版本是否仍匹配。
        custom=("applied_revision",), json_plain=("before_document", "start_offsets"),
    ),
    TableRule(
        "chapter_analyses",
        ChapterAnalysis,
        _own(ChapterAnalysis),
        fill=_P,
        fk={"chapter_id": "chapters"},
        # 任务不导出
        exclude=("task_id",),
        json_refs={"foreshadow_candidates": remap.foreshadow_candidates},
        # changes_raw 按名字记录模型输出的变化，其余为分析结果本身，均不含 id
        json_plain=(
            "plot_points",
            "hooks",
            "conflict",
            "emotion",
            "changes_raw",
            "scores",
            "metrics",
            "suggestions",
            "warnings",
        ),
    ),
    TableRule(
        "analysis_changes",
        AnalysisChange,
        _own(AnalysisChange),
        fill=_P,
        fk={"analysis_id": "chapter_analyses"},
        json_refs={
            "target": remap.analysis_payload,
            "before": remap.analysis_payload,
            "after": remap.analysis_payload,
        },
        str_refs={"field_key": remap.field_key},
    ),
    # 全部句柄都属于核心图，包括仅被 inactive／孤儿事件使用的目标。
    TableRule(
        "setting_reference_handles", SettingReferenceHandle, _own(SettingReferenceHandle), fill=_P,
        fk={"character_id": "characters", "world_setting_id": "world_settings",
            "organization_id": "organizations", "career_id": "careers"},
    ),
    TableRule(
        "setting_ai_links", SettingAiLink, _own(SettingAiLink), fill=_P,
        fk={"source_handle_id": "setting_reference_handles", "target_handle_id": "setting_reference_handles"},
    ),
    TableRule(
        "setting_timelines",
        SettingTimeline,
        _own(SettingTimeline),
        fill=_P,
        fk={"character_id": "characters", "related_character_id": "characters", "world_setting_id": "world_settings",
            "career_id": "careers", "organization_id": "organizations"},
        json_refs={"baseline": remap.setting_payload},
    ),
    TableRule(
        "setting_text_fields",
        SettingTextField,
        lambda pid: _in(SettingTextField.timeline_id, SettingTimeline, pid),
        fk={"timeline_id": "setting_timelines", "definition_id": "setting_field_definitions"},
        json_refs={"base_value": remap.setting_payload},
    ),
    TableRule(
        "setting_progressions",
        SettingProgression,
        lambda pid: _in(SettingProgression.timeline_id, SettingTimeline, pid),
        fk={"timeline_id": "setting_timelines", "custom_field_id": "setting_text_fields", "chapter_id": "chapters",
            "scene_id": "scenes", "source_change_id": "analysis_changes", "superseded_by_id": "setting_progressions"},
        deferred=frozenset({"superseded_by_id"}),
        # value 的裸 stage_id 在 importer 中按 field_key 选择被引用表，再复用此 remapper。
        json_refs={"value": remap.setting_payload},
    ),
    TableRule(
        "story_memories",
        StoryMemory,
        _own(StoryMemory),
        fill=_P,
        fk={"chapter_id": "chapters", "analysis_id": "chapter_analyses"},
        # 相关角色名
        json_plain=("characters",),
    ),
    TableRule(
        "consistency_ledgers", ConsistencyLedger, _own(ConsistencyLedger), fill=_P,
        fk={"chapter_id": "chapters"},
        # 任务不导出
        exclude=("task_id",),
        # 事实只有章内序号、文本与本章码点偏移，不含 id；上一版（prev_facts）同理
        json_plain=("facts", "prev_facts"),
    ),
    TableRule(
        "consistency_impacts", ConsistencyImpact, _own(ConsistencyImpact), fill=_P,
        fk={"chapter_id": "chapters"},
        # 评估人是原实例的用户身份；任务不导出
        exclude=("actor_id", "task_id"),
        # 影响项与未覆盖章节引用后续章节 id，acknowledged 引用设定变化 id；对应不上的丢弃
        json_refs={
            "items": remap.consistency_impact_items,
            "uncovered": remap.consistency_impact_refs("chapters"),
            "acknowledged": remap.consistency_impact_refs("setting_progressions"),
        },
        # 事实变化只有类别、主体与陈述文本
        json_plain=("changes",),
    ),
    TableRule(
        "consistency_issues", ConsistencyIssue, _own(ConsistencyIssue), fill=_P,
        # 运行记录不导出：三个引用导入后为空（「本次未复现」自然为假）；状态修改人是原实例的用户身份。
        exclude=("status_changed_by", "first_run_id", "last_seen_run_id", "last_checked_run_id"),
        json_refs={"evidence": remap.consistency_evidence},
    ),
    TableRule(
        "planning_units", PlanningUnit, _own(PlanningUnit), fill=_P,
        fk={"chapter_id": "chapters", "plan_id": "chapter_plans", "scene_id": "scenes",
            "pov_character_id": "characters"},
        json_refs={"detached_character_ids": remap.id_list("characters")},
    ),
    TableRule(
        "scene_moves", SceneMove, lambda pid: _in_scenes(SceneMove.scene_id, pid),
        fk={"scene_id": "scenes", "from_chapter_id": "chapters", "to_chapter_id": "chapters",
            "planning_unit_id": "planning_units"},
    ),
    TableRule(
        "annotation_threads", AnnotationThread, _own(AnnotationThread), fill=_P,
        fk={"chapter_id": "chapters", "scene_id": "scenes"},
    ),
    TableRule(
        "annotation_messages", AnnotationMessage, lambda pid: _in(AnnotationMessage.thread_id, AnnotationThread, pid),
        fk={"thread_id": "annotation_threads"},
        # 署名按发表时的显示值保留。账号和重试凭据只在源实例有效。
        exclude=("author_id", "operation_id"),
    ),
    TableRule("planning_tags", PlanningTag, _own(PlanningTag), fill=_P),
    TableRule(
        "planning_unit_tags", PlanningUnitTag, lambda pid: _in(PlanningUnitTag.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "tag_id": "planning_tags"},
    ),
    TableRule(
        "planning_unit_characters", PlanningUnitCharacter,
        lambda pid: _in(PlanningUnitCharacter.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "character_id": "characters"},
    ),
    TableRule(
        "planning_unit_world", PlanningUnitWorld, lambda pid: _in(PlanningUnitWorld.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "world_id": "world_settings"},
    ),
    TableRule(
        "planning_unit_organizations", PlanningUnitOrganization,
        lambda pid: _in(PlanningUnitOrganization.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "organization_id": "organizations"},
    ),
    TableRule(
        "planning_unit_careers", PlanningUnitCareer, lambda pid: _in(PlanningUnitCareer.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "career_id": "careers"},
    ),
    TableRule(
        "planning_unit_relationships", PlanningUnitRelationship,
        lambda pid: _in(PlanningUnitRelationship.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "timeline_id": "setting_timelines"},
    ),
    TableRule("subplots", Subplot, _own(Subplot), fill=_P),
    TableRule(
        "subplot_nodes", SubplotNode, lambda pid: _in(SubplotNode.unit_id, PlanningUnit, pid),
        fk={"unit_id": "planning_units", "subplot_id": "subplots"},
    ),
    TableRule("subplot_crossings", SubplotCrossing, _own(SubplotCrossing), fill=_P,
              fk={"unit_id": "planning_units"}),
    TableRule(
        "subplot_crossing_participants", SubplotCrossingParticipant,
        lambda pid: _in(SubplotCrossingParticipant.crossing_id, SubplotCrossing, pid),
        fk={"crossing_id": "subplot_crossings", "subplot_id": "subplots"},
    ),
    TableRule("kb_settings", KbSettings, _own(KbSettings), fill=_P),
    TableRule(
        "kb_documents",
        KbDocument,
        _own(KbDocument),
        fill=_P,
        # 导入时重新分块，任务占用不能跨作品迁移。
        exclude=("status", "chunk_count", "index_task_key", "index_task_queued_at", "index_claim_key"),
        json_plain=("warnings",),
    ),
    TableRule(
        "outline_snapshots",
        OutlineSnapshot,
        _own(OutlineSnapshot),
        option="snapshots",
        fill=_P,
        json_refs={"data": remap.snapshot_data},
    ),
    TableRule(
        "inspiration_sessions",
        InspirationSession,
        # 从本项目发起，或已转为本项目的会话
        lambda pid: or_(InspirationSession.project_id == pid, InspirationSession.converted_project_id == pid),
        option="inspiration",
        fill={"user_id": "user"},
        exclude=("state_revision",),
        # 都指向新项目（指向其他项目的置空）
        fk={"project_id": "projects", "converted_project_id": "projects"},
        # 结构见 schemas.inspiration.SessionState，只有文本，不含 id
        json_plain=("state",),
    ),
)

RULES_BY_TABLE: dict[str, TableRule] = {r.table: r for r in RULES}
TABLE_NAMES: tuple[str, ...] = tuple(r.table for r in RULES)
PLANNING_TABLES: tuple[str, ...] = tuple(
    name for name in TABLE_NAMES if name.startswith(("planning_", "subplot"))
)


@dataclass(frozen=True)
class TransferCatalog:
    rules: tuple[TableRule, ...]
    by_table: dict[str, TableRule]
    not_exported: dict[str, str]
    validators: tuple[TransferValidator, ...]
    snapshots: dict[str, TransferSnapshot]
    notices: tuple[TransferNotice, ...]


def build_transfer_catalog(manifests: tuple["PluginManifest", ...]) -> TransferCatalog:
    rules = list(RULES)
    excluded = NOT_EXPORTED.copy()
    names = {"projects", *RULES_BY_TABLE, *excluded}
    validators = []
    snapshots = {}
    for manifest in manifests:
        for table in (*[rule.table for rule in manifest.transfer_rules], *manifest.not_exported):
            if table in names or not table.startswith(manifest.id + "_"):
                raise ValueError(f"插件备份表名无效或重复：{table}")
            names.add(table)
        for rule in manifest.transfer_rules:
            if rule.table != rule.model.__table__.name:
                raise ValueError(f"插件备份表名与模型不符：{rule.table}")
            rules.append(rule)
        for table, reason in manifest.not_exported.items():
            if not reason.strip():
                raise ValueError(f"插件备份排除表缺少原因：{table}")
            excluded[table] = reason
        if manifest.transfer_snapshot is not None:
            snapshots[manifest.id] = manifest.transfer_snapshot
        if manifest.transfer_validator is not None:
            validators.append(manifest.transfer_validator)
    notices = tuple(m.transfer_notice for m in manifests if m.transfer_notice is not None)
    return TransferCatalog(tuple(rules), {r.table: r for r in rules}, excluded, tuple(validators), snapshots, notices)


@cache
def _builtin_catalog() -> TransferCatalog:
    from app.plugins import load

    return load().transfer_catalog


def transfer_catalog() -> TransferCatalog:
    """请求和任务使用本应用的登记表；离线备份使用当前安装的内置插件。"""
    from app.plugins.registry import current

    registry = current.get(None)
    return registry.transfer_catalog if registry is not None else _builtin_catalog()

"""项目备份导入：解析校验 → 预览（加密暂存）→ 单事务导入为新项目。

解析（parse_backup，纯函数，CPU 密集，路由放进线程）：大小 ≤ 100MB → UTF-8 → json.loads（嵌套深度 ≤ MAX_DEPTH）→
format / version（更新的版本 400，migrate 逐级升级）→ 结构与列类型 / 长度 / 必填 → 文件内引用完整性
（每个外键都能在文件内找到，风格 ref 都能在 styles[] 中找到）。任何一项不通过 → 400（响应体 errors 列出前 20 条）。

预览（preview）：原文经校验后限量加密暂存，返回令牌、统计、风格对应方式与警告。
确认时凭原账号与令牌取回。失效 → 400，提示重新选择文件。成功导入与令牌消费同事务。

导入（import_backup，单事务）：
1. 风格：预设按 preset_key 对应（缺失 → 复制为导入者的自定义风格 + 警告）；
   自定义风格在导入者库里有同名且字段全同的 → 复用，否则新建（同名不同内容加「（导入）」）。
2. 新建项目（重名时书名加「（导入）」「（导入2）」…），按注册表顺序逐表插入：由数据库分配新 id，
   外键按「旧 id → 新 id」映射改写，
   JSON / 字符串列内的 id 经 remap 改写；deferred 列（chapters.plan_id、organizations.parent_id）全部插入后回填，
   项目的 reading_progress（含章节 id）也在全部表插入后改写。
   全局关系类型按 (role_a, role_b) 对应，找不到 → 建为项目自定义类型 + 警告。
3. 知识库文档从 text 重新分块并写关键词检索单元（kb_index_service.chunk_document），记忆写检索单元
   （memory_service.index_memories，保留钉住 / 屏蔽）；向量留空。
4. 提交；导入者有默认向量模型时排队一个重建模式的 kb.index 任务。
任何一步出错整体回滚，400 并带上出错的表与行序号。PostgreSQL 序列：一律由数据库分配新 id，无需校正。
"""

import base64
import binascii
import json
import math
import re
import types
import typing
from collections import Counter
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from functools import cache
from typing import Any

from pydantic import ValidationError
from sqlalchemy import JSON, BigInteger, Boolean, Date, DateTime, Float, Integer, String, Text, func, select, update
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.images import IMAGE_MIMES, decode_image, validate_image
from app.core.errors import AppError, BadRequestError
from app.models import KbDocument, Project, ProjectCover, RelationshipType, StoryMemory, WritingStyle
from app.models import entities as E
from app.models.consistency import (
    CONSISTENCY_CATEGORIES,
    CONSISTENCY_ISSUE_STATUSES,
    CONSISTENCY_SEVERITIES,
)
from app.models.entities import PROJECT_STATUSES
from app.schemas import consistency as consistency_schema
from app.schemas.planning import PLANNING_TONES
from app.schemas.project import WizardProgress
from app.schemas.reader_tts import ChapterCloudTtsCuesUpdate, ReaderTtsVoiceIn
from app.schemas.setting_ai_visibility import MAX_AI_LINKS, StoredAiSettings, legacy_ai_settings
from app.schemas.setting_categories import normalize_setting_tags
from app.schemas.setting_fields import DefinitionCreate
from app.schemas.story import clean_aliases
from app.schemas.transfer import BackupOptions, ImportPreview, ImportResult, ImportStyleBrief
from app.services import (
    kb_index_service,
    memory_service,
    project_lifecycle,
    project_service,
    retrieval_service,
    setting_ai_visibility,
    setting_category_service,
    setting_progression_service,
)
from app.services.project_transfer import preview_store, remap
from app.services.project_transfer.annotations import ANNOTATION_TABLES, validate_annotation_tables
from app.services.project_transfer.batch_revisions import REVISION_TABLES, validate_revision_tables
from app.services.project_transfer.exporter import FORMAT, STYLE_FIELDS, VERSION
from app.services.project_transfer.planning import validate_planning_tables
from app.services.project_transfer.preview_store import MAX_BYTES, TOO_LARGE
from app.services.project_transfer.registry import PLANNING_TABLES, PROJECT_RULE, TableRule, transfer_catalog
from app.services.project_transfer.remap import RemapContext
from app.services.project_transfer.rich_documents import validate_rich_tables
from app.services.project_transfer.scenes import validate_scene_tables
from app.services.project_transfer.serialization import (
    SERIALIZATION_TABLES,
    checked_author_notes,
    validate_serialization_tables,
)
from app.services.project_transfer.story_timeline import TIMELINE_TABLES, validate_timeline_tables
from app.services.project_transfer.thumbnails import TABLES as THUMBNAIL_TABLES
from app.services.setting_category_validation import validate_category_graph_snapshot
from app.services.setting_field_values import FieldSpec, has_field_content, validate_field_value
from app.services.setting_progression_resolver import validate_baseline, validate_progression_value
from app.services.style_service import FIELD_LIMITS, IMPORT_SUFFIX, NAME_LIMIT, unique_name

MAX_DEPTH = 40
MAX_ERRORS = 20
TITLE_SUFFIX = "（导入）"
TITLE_LIMIT = 200
INSERT_BATCH = 500

TABLE_LABELS: dict[str, str] = {
    "projects": "项目",
    "project_notes": "作品笔记",
    "world_settings": "世界观",
    "characters": "角色",
    "organizations": "组织",
    "organization_members": "组织成员",
    "relationship_types": "关系类型",
    "relationships": "关系",
    "relationship_history": "关系历史",
    "careers": "职业",
    "career_stages": "职业阶段",
    "character_careers": "角色职业",
    "career_history": "职业历史",
    "outlines": "大纲",
    "chapters": "章节",
    "scenes": "场景",
    "annotation_threads": "批注讨论",
    "annotation_messages": "批注留言",
    "drama_canvas_comments": "画布审片批注",
    "community_plugin_kv": "社区插件作品数据",
    "scene_moves": "场景移动记录",
    "scene_documents": "场景格式",
    "scene_sections": "正文区块",
    "scene_markers": "正文标记",
    "chapter_plans": "细纲",
    "chapter_characters": "出场角色",
    "foreshadows": "伏笔",
    "foreshadow_characters": "伏笔角色",
    "foreshadow_history": "伏笔历史",
    "generation_logs": "生成记录",
    "chapter_versions": "章节版本",
    "serialization_goals": "日更目标",
    "serialization_entries": "连载排期",
    "serialization_editions": "章节定稿",
    "serialization_publications": "发布记录",
    "revision_batches": "批量修订记录",
    "revision_batch_scenes": "修订场景明细",
    "chapter_analyses": "章节分析",
    "analysis_changes": "分析回写条目",
    "setting_timelines": "设定时间线",
    "setting_text_fields": "设定文本字段",
    "setting_progressions": "设定剧情变化",
    "setting_field_definitions": "字段定义",
    "setting_field_options": "字段选项",
    "setting_reference_handles": "设定引用身份",
    "setting_ai_links": "设定 AI 关联",
    "setting_categories": "设定分类",
    "setting_category_rules": "设定分类规则",
    "story_calendars": "作品历法",
    "chapter_story_dates": "章节默认日期",
    "scene_story_dates": "场景日期覆盖",
    "story_memories": "剧情记忆",
    "consistency_ledgers": "事实台账",
    "consistency_issues": "一致性问题",
    "consistency_impacts": "修改影响记录",
    "reader_tts_voices": "云端朗读音色",
    "reader_tts_chapter_cues": "章节台词分角",
    "kb_settings": "知识库设置",
    "kb_documents": "知识库文档",
    "outline_snapshots": "大纲快照",
    "inspiration_sessions": "灵感会话",
    "planning_units": "规划单元",
    "planning_tags": "规划标签",
    "planning_unit_tags": "规划标签关联",
    "planning_unit_characters": "场景角色关联",
    "planning_unit_world": "规划世界观关联",
    "planning_unit_organizations": "规划组织关联",
    "planning_unit_careers": "规划职业关联",
    "planning_unit_relationships": "规划人物关系关联",
    "subplots": "支线",
    "subplot_nodes": "支线推进节点",
    "subplot_crossings": "支线交汇",
    "subplot_crossing_participants": "交汇参与支线",
}


# 取值受限的字符串列（读取时 Out schema 为 Literal，非法值会让列表接口 500）
ENUM_COLUMNS: dict[tuple[str, str], tuple[str, ...]] = {
    ("community_plugin_kv", "scope"): ("project",),
    ("scene_markers", "status"): ("active", "stale", "deleted"),
    ("scene_markers", "color"): ("yellow", "green", "blue", "purple", "red"),
    ("setting_categories", "match_mode"): ("all", "any"),
    ("setting_category_rules", "kind"): ("tag", "dropdown"),
    ("planning_tags", "tone"): PLANNING_TONES,
    ("subplots", "tone"): PLANNING_TONES,
    ("world_settings", "category"): E.WORLD_CATEGORIES,
    ("characters", "life_status"): E.LIFE_STATUSES,
    ("organization_members", "status"): E.MEMBER_STATUSES,
    ("relationship_types", "category"): E.RELATION_CATEGORIES,
    ("relationships", "status"): E.RELATION_STATUSES,
    ("careers", "kind"): E.CAREER_KINDS,
    ("character_careers", "role"): E.CAREER_KINDS,
    ("chapters", "status"): E.CHAPTER_STATUSES,
    ("generation_logs", "kind"): E.GENERATION_KINDS,
    ("generation_logs", "status"): E.GENERATION_STATUSES,
    ("chapter_versions", "source"): E.VERSION_SOURCES,
    ("analysis_changes", "kind"): E.ANALYSIS_CHANGE_KINDS,
    ("analysis_changes", "status"): E.ANALYSIS_CHANGE_STATUSES,
    ("setting_timelines", "subject_kind"): (
        "character", "world", "relationship", "career", "membership", "organization", "career_entry",
    ),
    ("setting_field_definitions", "field_type"): ("text", "line", "dropdown", "reference"),
    ("setting_reference_handles", "kind"): ("character", "world", "organization", "career"),
    ("setting_timelines", "baseline_status"): ("confirmed", "legacy_unverified"),
    ("setting_progressions", "operation"): ("append", "replace"),
    ("setting_progressions", "anchor_kind"): ("chapter", "planned", "scene"),
    ("setting_progressions", "boundary"): ("start", "end"),
    ("setting_progressions", "source"): ("manual", "analysis", "legacy_import"),
    ("setting_progressions", "protection"): ("automatic", "confirmed", "manual"),
    ("foreshadows", "status"): E.FORESHADOW_STATUSES,
    ("foreshadows", "source"): E.FORESHADOW_SOURCES,
    ("consistency_issues", "category"): CONSISTENCY_CATEGORIES,
    ("consistency_issues", "severity"): CONSISTENCY_SEVERITIES,
    ("consistency_issues", "status"): CONSISTENCY_ISSUE_STATUSES,
    ("story_memories", "kind"): E.MEMORY_KINDS,
    ("story_memories", "origin"): E.MEMORY_ORIGINS,
    ("outline_snapshots", "reason"): E.OUTLINE_SNAPSHOT_REASONS,
    ("inspiration_sessions", "status"): E.INSPIRATION_STATUSES,
}
_INT32 = 2**31
_INT64 = 2**63


def label(table: str) -> str:
    return TABLE_LABELS.get(table, table)


@dataclass
class Backup:
    data: dict[str, Any]
    version: int
    tables: dict[str, list[dict[str, Any]]]
    styles: list[dict[str, Any]]
    project: dict[str, Any]
    warnings: list[str] = field(default_factory=list)
    cover: tuple[bytes, str] | None = None
    pen_name: str | None = None
    thumbnails: list[tuple[str, int, Any]] = field(default_factory=list)

    @property
    def counts(self) -> dict[str, int]:
        return {table: len(self.tables[table]) for table in transfer_catalog().by_table if self.tables.get(table)}

    @property
    def options(self) -> BackupOptions:
        raw = self.data.get("options") if isinstance(self.data.get("options"), dict) else {}
        values = {k: bool(raw.get(k)) for k in BackupOptions.model_fields}
        # 以实际包含的数据为准
        for rule in transfer_catalog().rules:
            if rule.option is not None and self.tables.get(rule.table):
                values[rule.option] = True
        return BackupOptions(**values)


# ---------------- 解析与校验 ----------------


class _Errors:
    def __init__(self) -> None:
        self.items: list[str] = []

    def add(self, msg: str) -> None:
        if len(self.items) < MAX_ERRORS:
            self.items.append(msg)

    def raise_if_any(self) -> None:
        if self.items:
            raise BadRequestError("备份文件校验失败：" + "；".join(self.items[:3]), extra={"errors": self.items})


def _too_deep(obj: Any, limit: int) -> bool:
    stack: list[tuple[Any, int]] = [(obj, 1)]
    while stack:
        node, depth = stack.pop()
        if depth > limit:
            return True
        if isinstance(node, dict):
            stack.extend((v, depth + 1) for v in node.values())
        elif isinstance(node, list):
            stack.extend((v, depth + 1) for v in node)
    return False


def _migrate_v1_to_v2(data: dict[str, Any]) -> dict[str, Any]:
    """保留旧档案为待校准基线，不回放旧日志；解析校验仍由后续统一执行。"""
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return data
    timelines: list[dict[str, Any]] = []

    def rows(table: str) -> list[dict[str, Any]]:
        value = tables.get(table)
        return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []

    def add(subject_kind: str, baseline: dict[str, Any], **identity: Any) -> None:
        timelines.append({"id": len(timelines) + 1, "subject_kind": subject_kind, **identity, "baseline": baseline,
                          "baseline_status": "legacy_unverified", "legacy_compat_allowed": True, "revision": 1})

    fields = ("profile", "appearance", "personality", "background", "current_state", "life_status", "age", "gender")
    for row in rows("characters"):
        if _is_int(row.get("id")):
            baseline = {f: row.get(f, "alive" if f == "life_status" else "") for f in fields}
            add("character", baseline, character_id=row["id"])
    for row in rows("world_settings"):
        if _is_int(row.get("id")):
            add("world", {"content": row.get("content", "")}, world_setting_id=row["id"])
    for row in rows("relationships"):
        row.pop("is_present", None)  # v1 无此字段，不能从旧备份引入 v2 语义。
        a, b = row.get("a_id"), row.get("b_id")
        if _is_int(a) and _is_int(b) and a != b:
            add("relationship", {
                "exists": True, "identity": {"a_id": a, "b_id": b, "type_id": row.get("type_id")},
                "intimacy": row.get("intimacy", 0), "status": row.get("status", "normal"),
                "description": row.get("description", ""),
            }, character_id=min(a, b), related_character_id=max(a, b))
    for row in rows("character_careers"):
        if _is_int(row.get("character_id")) and _is_int(row.get("career_id")):
            add("career", {"exists": True, "role": row.get("role"), "stage_id": row.get("stage_id"),
                           "note": row.get("note", "")},
                character_id=row["character_id"], career_id=row["career_id"])
    for row in rows("organization_members"):
        if _is_int(row.get("character_id")) and _is_int(row.get("organization_id")):
            add("membership", {"exists": True, "position": row.get("position", ""),
                               "status": row.get("status", "active"), "note": row.get("note", "")},
                character_id=row["character_id"], organization_id=row["organization_id"])
    # v1 中若冒充 v2 表，绝不信任其内容。
    tables.update({"setting_timelines": timelines, "setting_text_fields": [], "setting_progressions": []})
    return data


def _migrate_v2_to_v3(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        # v2 不携带规划；不能以旧版本绕过 v3 的完整性校验。
        tables.update({name: [] for name in PLANNING_TABLES})
        snapshots = tables.get("outline_snapshots")
        for row in snapshots if isinstance(snapshots, list) else []:
            if isinstance(row, dict) and isinstance(row.get("data"), dict):
                row["data"].pop("planning_bindings", None)
    return data


FIELD_TABLES = ("setting_field_definitions", "setting_field_options", "setting_reference_handles")
CATEGORY_TABLES = ("setting_categories", "setting_category_rules")
ENTRY_TABLE_KINDS = {"characters": "character", "world_settings": "world", "organizations": "organization",
                     "careers": "career"}
TAG_TABLES = tuple(ENTRY_TABLE_KINDS)
AI_HIDDEN_TABLES = ("setting_field_definitions", "setting_text_fields")


def _migrate_v3_to_v4(data: dict[str, Any]) -> dict[str, Any]:
    """旧文本原样成为 JSON string；不合并字段、不补造或重放事件。"""
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return data
    if any(tables.get(name) for name in FIELD_TABLES):
        raise BadRequestError("旧版备份不支持类型化字段配置，请使用原始版本文件")
    tables.update({name: [] for name in FIELD_TABLES})
    old_fields = tables.get("setting_text_fields")
    for row in old_fields if isinstance(old_fields, list) else []:
        if not isinstance(row, dict):
            continue
        if row.get("definition_id") is not None or not isinstance(row.get("base_value", ""), str):
            raise BadRequestError("旧版备份不支持类型化字段，请使用原始版本文件")
        row["definition_id"] = None
    timelines = tables.get("setting_timelines")
    if not isinstance(timelines, list):
        return data
    # 旧格式不认识独立条目主体，不能夹带后版本的字段或时间线。
    if any(isinstance(row, dict) and row.get("subject_kind") in ("organization", "career_entry") for row in timelines):
        raise BadRequestError("旧版备份不支持独立条目时间线，请使用原始版本文件")
    used_ids = {row["id"] for row in timelines if isinstance(row, dict) and _is_int(row.get("id"))}
    next_id = 1
    for table, kind, column in (("organizations", "organization", "organization_id"),
                                ("careers", "career_entry", "career_id")):
        rows = tables.get(table)
        for row in rows if isinstance(rows, list) else []:
            if isinstance(row, dict) and _is_int(row.get("id")):
                while next_id in used_ids:
                    next_id += 1
                timelines.append({"id": next_id, "subject_kind": kind, column: row["id"], "baseline": {},
                                  "baseline_status": "confirmed", "legacy_compat_allowed": False, "revision": 1})
                used_ids.add(next_id)
    return data


def _migrate_v4_to_v5(data: dict[str, Any]) -> dict[str, Any]:
    """旧版只有缺失或规范空数组可补空，绝不清掉非空未来语义。"""
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return data
    for name in CATEGORY_TABLES:
        if name in tables and (not isinstance(tables[name], list) or tables[name]):
            raise BadRequestError("旧版备份不支持分类或规则资料，请使用原始版本文件")
        tables[name] = []
    for name in TAG_TABLES:
        rows = tables.get(name)
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            if "setting_tags" in row and (not isinstance(row["setting_tags"], list) or row["setting_tags"]):
                raise BadRequestError("旧版备份不支持整理标签资料，请使用原始版本文件")
            row["setting_tags"] = []
    return data


def _rows_in(tables: dict[str, Any], name: str):
    rows = tables.get(name)
    return (row for row in rows if isinstance(row, dict)) if isinstance(rows, list) else ()


def _reject_future_ai_data(data: dict[str, Any]) -> None:
    """先于旧迁移的重建／清理，拒绝把新隐私配置伪装成不支持它的版本。"""
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return
    message = "旧版备份不支持设定 AI 可见性资料，请使用原始版本文件"
    if "setting_ai_links" in tables and tables["setting_ai_links"] != []:
        raise BadRequestError(message)
    defaults = legacy_ai_settings().model_dump()
    for name in ENTRY_TABLE_KINDS:
        for row in _rows_in(tables, name):
            if any(key in row and (type(row[key]) is not type(value) or row[key] != value)
                   for key, value in defaults.items()):
                raise BadRequestError(message)
    for name in AI_HIDDEN_TABLES:
        if any("ai_hidden" in row and row["ai_hidden"] is not False for row in _rows_in(tables, name)):
            raise BadRequestError(message)


def _migrate_v5_to_v6(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return data
    for name in ENTRY_TABLE_KINDS:
        for row in _rows_in(tables, name):
            row.update(legacy_ai_settings().model_dump())
    for name in AI_HIDDEN_TABLES:
        for row in _rows_in(tables, name):
            row["ai_hidden"] = False
    tables["setting_ai_links"] = []
    return data



def _reject_future_scene_data(data: dict[str, Any]) -> None:
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return
    message = "旧版备份不支持独立场景资料，请使用原始版本文件"
    for table in ("scenes", "planning_unit_characters"):
        if table in tables and tables[table] != []:
            raise BadRequestError(message)
    if any(row.get("scene_snapshot") is not None for row in _rows_in(tables, "chapter_versions")):
        raise BadRequestError(message)
    for row in _rows_in(tables, "planning_units"):
        if row.get("scene_id") is not None or row.get("source_level", "chapter") != "chapter":
            raise BadRequestError(message)
        if any(row.get(f"{field}_mode", "inherit") != "inherit" for field in (
            "pov", "tags", "character", "world", "organization", "career", "relationship",
        )):
            raise BadRequestError(message)
    if any(row.get("scene_id") is not None or row.get("anchor_kind") == "scene"
           for row in _rows_in(tables, "setting_progressions")):
        raise BadRequestError(message)


def _migrate_v6_to_v7(data: dict[str, Any]) -> dict[str, Any]:
    from app.services.chapter_service import count_words

    tables = data.get("tables")
    if not isinstance(tables, dict):
        return data
    scenes = []
    for chapter in _rows_in(tables, "chapters"):
        content = chapter.get("content", "")
        # 非法旧列仍交给统一 schema 校验，不尝试清洗或猜测内容。
        if not isinstance(content, str):
            continue
        scene = {"id": len(scenes) + 1, "chapter_id": chapter.get("id"), "title": "", "content": content,
                 "word_count": count_words(content), "summary": "", "sort": 0, "separator_before": "", "active": True}
        scene.update({key: chapter[key] for key in ("created_at", "updated_at") if key in chapter})
        scenes.append(scene)
    tables["scenes"] = scenes
    tables["planning_unit_characters"] = []
    return data


def _reject_future_rich_data(data: dict[str, Any]) -> None:
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return
    message = "旧版备份不支持富文档资料，请使用原始版本文件"
    for name in ("scene_documents", "scene_sections", "scene_markers"):
        if name in tables and tables[name] != []:
            raise BadRequestError(message)
    for row in _rows_in(tables, "chapter_versions"):
        snapshot = row.get("scene_snapshot")
        if isinstance(snapshot, dict) and snapshot.get("schema_version") != 1:
            raise BadRequestError(message)


def _migrate_v7_to_v8(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        for name in ("scene_documents", "scene_sections", "scene_markers"):
            tables[name] = []
    return data


_NOTE_FLAGS = ("is_favorite", "is_pinned")


def _reject_future_note_flags(data: dict[str, Any]) -> None:
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return
    for row in _rows_in(tables, "project_notes"):
        if any(key in row for key in _NOTE_FLAGS):
            raise BadRequestError("旧版备份不支持笔记收藏与固定，请使用原始版本文件")


def _migrate_v8_to_v9(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        for row in _rows_in(tables, "project_notes"):
            row.update(dict.fromkeys(_NOTE_FLAGS, False))
    return data


def _migrate_v9_to_v10(data: dict[str, Any]) -> dict[str, Any]:
    data["pen_name"] = None
    return data


def _migrate_v10_to_v11(data: dict[str, Any]) -> dict[str, Any]:
    data["thumbnails"] = []
    return data


CONSISTENCY_TABLES = ("consistency_ledgers", "consistency_issues")


def _reject_future_consistency_data(data: dict[str, Any]) -> None:
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return
    for name in CONSISTENCY_TABLES:
        if name in tables and tables[name] != []:
            raise BadRequestError("旧版备份不支持一致性检查资料，请使用原始版本文件")


def _migrate_v11_to_v12(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        tables.update({name: [] for name in CONSISTENCY_TABLES})
    return data


IMPACT_TABLE = "consistency_impacts"
LEDGER_PREV_COLUMNS = ("prev_facts", "prev_source_hash", "prev_text_hash")


def _reject_future_impact_data(data: dict[str, Any]) -> None:
    tables = data.get("tables")
    if not isinstance(tables, dict):
        return
    ledgers = tables.get("consistency_ledgers")
    if (IMPACT_TABLE in tables and tables[IMPACT_TABLE] != []) or any(
        isinstance(row, dict) and row.get(column) is not None
        for row in (ledgers if isinstance(ledgers, list) else []) for column in LEDGER_PREV_COLUMNS
    ):
        raise BadRequestError("旧版备份不支持修改影响资料，请使用原始版本文件")


def _migrate_v12_to_v13(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        tables[IMPACT_TABLE] = []
    return data


def _migrate_v14_to_v15(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        for name in SERIALIZATION_TABLES:
            if name in tables and tables[name] != []:
                raise BadRequestError("旧版备份不支持连载数据，请使用原始版本文件")
            tables[name] = []
    return data


def _migrate_v15_to_v16(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        if "scene_moves" in tables and tables["scene_moves"] != []:
            raise BadRequestError("旧版备份不支持场景移动记录，请使用原始版本文件")
        tables["scene_moves"] = []
    return data


def _migrate_v16_to_v17(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        for name in ANNOTATION_TABLES:
            if name in tables and tables[name] != []:
                raise BadRequestError("旧版备份不支持协作批注，请使用原始版本文件")
            tables[name] = []
    return data


def _migrate_v17_to_v18(data: dict[str, Any]) -> dict[str, Any]:
    tables = data.get("tables")
    if isinstance(tables, dict):
        for name in TIMELINE_TABLES:
            if name in tables and tables[name] != []:
                raise BadRequestError("旧版备份不支持故事时间线，请使用原始版本文件")
            tables[name] = []
        issues = tables.get("consistency_issues")
        for row in issues if isinstance(issues, list) else []:
            evidence = row.get("evidence") if isinstance(row, dict) else None
            if isinstance(evidence, list) and any(
                isinstance(item, dict) and item.get("story_time") is not None for item in evidence
            ):
                raise BadRequestError("旧版备份不支持故事日期证据，请使用原始版本文件")
    return data


# v19 首次引入短剧文字资料，此处固定当时格式，后续插件新增表独立升版。
_V19_DRAMA_TABLES = (
    "drama_series", "drama_episodes", "drama_episode_sources", "drama_characters", "drama_looks",
    "drama_scenes", "drama_props", "drama_shots", "drama_episode_looks", "drama_episode_scenes",
    "drama_episode_props", "drama_shot_looks", "drama_shot_props",
)


# v20 引入短剧画布结构表与文本结果表。
_V20_DRAMA_CANVAS_TABLES = (
    "drama_canvases", "drama_canvas_nodes", "drama_canvas_edges", "drama_canvas_results",
)


# v21 引入短剧画布分组框表及节点分组归属。
_V21_DRAMA_CANVAS_GROUP_TABLES = ("drama_canvas_groups",)

# v23 引入画布便签与审片批注；用户/媒体身份字段不跨作品导入。
_V23_DRAMA_CANVAS_COMMENT_TABLES = ("drama_canvas_comments",)


def _migrate_v18_to_v19(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        for name in _V19_DRAMA_TABLES:
            if tables.get(name, []) != []:
                raise BadRequestError("旧版备份不支持短剧资料，请使用原始版本文件")
            tables[name] = []
    return data


def _migrate_v19_to_v20(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        for name in _V20_DRAMA_CANVAS_TABLES:
            if tables.get(name, []) != []:
                raise BadRequestError("旧版备份不支持短剧画布资料，请使用原始版本文件")
            tables[name] = []
    return data


def _migrate_v20_to_v21(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        for name in _V21_DRAMA_CANVAS_GROUP_TABLES:
            if tables.get(name, []) != []:
                raise BadRequestError("旧版备份不支持短剧画布分组资料，请使用原始版本文件")
            tables[name] = []
        nodes = tables.get("drama_canvas_nodes")
        if isinstance(nodes, list):
            for row in nodes:
                if isinstance(row, dict) and row.get("group_id") is not None:
                    raise BadRequestError("旧版备份不支持短剧画布节点分组归属，请使用原始版本文件")
    return data


def _migrate_v21_to_v22(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        canvases = tables.get("drama_canvases")
        if isinstance(canvases, list):
            for row in canvases:
                if isinstance(row, dict):
                    if row.get("timeline") not in (None, {}):
                        raise BadRequestError("旧版备份不支持画布时间线资料，请使用原始版本文件")
                    row["timeline"] = {}
        edges = tables.get("drama_canvas_edges")
        if isinstance(edges, list):
            for row in edges:
                if isinstance(row, dict):
                    if row.get("role") not in (None, "default"):
                        raise BadRequestError("旧版备份不支持短剧画布连线角色资料，请使用原始版本文件")
                    row["role"] = "default"
        nodes = tables.get("drama_canvas_nodes")
        if isinstance(nodes, list):
            for row in nodes:
                if isinstance(row, dict) and row.get("type") in ("audio", "script"):
                    raise BadRequestError("旧版备份不支持音频或脚本画布节点，请使用原始版本文件")
        results = tables.get("drama_canvas_results")
        if isinstance(results, list):
            for row in results:
                if isinstance(row, dict) and (
                    row.get("kind") in ("audio", "script") or row.get("source") in ("extracted", "edited")
                ):
                    raise BadRequestError("旧版备份不支持扩展画布结果类型，请使用原始版本文件")
    return data


def _migrate_v22_to_v23(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        for name in _V23_DRAMA_CANVAS_COMMENT_TABLES:
            if tables.get(name, []) != []:
                raise BadRequestError("旧版备份不支持短剧画布审片批注资料，请使用原始版本文件")
            tables[name] = []
        nodes = tables.get("drama_canvas_nodes")
        if isinstance(nodes, list) and any(isinstance(row, dict) and row.get("type") == "note" for row in nodes):
            raise BadRequestError("旧版备份不支持短剧画布便签节点，请使用原始版本文件")
    return data


def _migrate_v23_to_v24(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        if tables.get("community_plugin_kv", []) != []:
            raise BadRequestError("旧版备份不支持社区插件作品数据，请使用原始版本文件")
        tables["community_plugin_kv"] = []
    return data


def _migrate_v24_to_v25(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        nodes = tables.get("drama_canvas_nodes")
        if isinstance(nodes, list) and any(isinstance(row, dict) and row.get("type") == "stage3d" for row in nodes):
            raise BadRequestError("旧版备份不支持短剧画布 3D 导演台节点，请使用原始版本文件")
        results = tables.get("drama_canvas_results")
        if isinstance(results, list) and any(
            isinstance(row, dict) and row.get("source") == "rendered" for row in results
        ):
            raise BadRequestError("旧版备份不支持短剧画布 3D 离屏渲染结果，请使用原始版本文件")
    return data


def _migrate_v25_to_v26(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        nodes = tables.get("drama_canvas_nodes")
        video_node_ids: set[Any] = set()
        if isinstance(nodes, list):
            for row in nodes:
                if not isinstance(row, dict):
                    continue
                if row.get("type") == "video" and row.get("ref_type") is None and "id" in row:
                    video_node_ids.add(row["id"])
                settings = row.get("settings")
                if isinstance(settings, dict) and ("video_mode" in settings or "lip_sync" in settings):
                    raise BadRequestError("旧版备份不支持短剧画布视频对口型配置，请使用原始版本文件")
        edges = tables.get("drama_canvas_edges")
        if isinstance(edges, list) and video_node_ids:
            for row in edges:
                if (
                    isinstance(row, dict)
                    and row.get("source_id") in video_node_ids
                    and row.get("target_id") in video_node_ids
                ):
                    raise BadRequestError("旧版备份不支持短剧画布视频对口型连线，请使用原始版本文件")
    return data


_AUDIO_V27_KEYS = (
    "audio_mode",
    "duration_seconds",
    "instrumental",
    "style_tags",
    "prompt_influence",
    "loop",
)


def _migrate_v26_to_v27(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        nodes = tables.get("drama_canvas_nodes")
        if isinstance(nodes, list):
            for row in nodes:
                if not isinstance(row, dict) or row.get("type") != "audio":
                    continue
                settings = row.get("settings")
                if isinstance(settings, dict) and any(key in settings for key in _AUDIO_V27_KEYS):
                    raise BadRequestError("旧版备份不支持短剧画布 AI 配乐/音效配置，请使用原始版本文件")
    return data


_VIDEO_V28_KEYS = (
    "camera_control",
    "motion_strength",
    "video_quality_mode",
    "negative_prompt",
    "character_orientation",
    "subject_binding",
    "motion_brush",
)
_V2V_EDGE_ROLES = ("motion_ref", "style_ref")


def _migrate_v27_to_v28(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        edges = tables.get("drama_canvas_edges")
        if isinstance(edges, list):
            for row in edges:
                if isinstance(row, dict) and row.get("role") in _V2V_EDGE_ROLES:
                    raise BadRequestError("旧版备份不支持短剧画布 V2V 连线角色，请使用原始版本文件")
        nodes = tables.get("drama_canvas_nodes")
        if isinstance(nodes, list):
            for row in nodes:
                if not isinstance(row, dict) or row.get("type") != "video":
                    continue
                settings = row.get("settings")
                if isinstance(settings, dict) and any(key in settings for key in _VIDEO_V28_KEYS):
                    raise BadRequestError("旧版备份不支持短剧画布 V2V / 原生视频控制配置，请使用原始版本文件")
    return data


def _migrate_v28_to_v29(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        for table in ("chapters", "serialization_editions"):
            for row in _rows_in(tables, table):
                row.update(author_note_before="", author_note_after="")
    return data


def _migrate_v29_to_v30(data: dict[str, Any]) -> dict[str, Any]:
    if isinstance(tables := data.get("tables"), dict):
        if "reader_tts_voices" in tables or "reader_tts_chapter_cues" in tables:
            raise BadRequestError("旧版备份不支持云端朗读音色与分角配置，请使用原始版本文件")
        tables.update(reader_tts_voices=[], reader_tts_chapter_cues=[])
    return data


def migrate(data: dict[str, Any], version: int) -> dict[str, Any]:
    """按版本逐级升级到当前版本。"""
    # 必须先检查原始文件，不能让较早的迁移把未来资料静默丢弃。
    if version < 29 and isinstance(tables := data.get("tables"), dict):
        notes = {"author_note_before", "author_note_after"}
        for table, fields in (("chapters", notes | {"author_note_revision"}), ("serialization_editions", notes)):
            if any(fields.intersection(row) for row in _rows_in(tables, table)):
                raise BadRequestError("旧版备份不支持章节作者的话，请使用原始版本文件")
    if version < 28:
        _migrate_v27_to_v28(data)
    if version < 27:
        _migrate_v26_to_v27(data)
    if version < 26:
        _migrate_v25_to_v26(data)
    if version < 25:
        _migrate_v24_to_v25(data)
    if version < 24:
        _migrate_v23_to_v24(data)
    if version < 23:
        _migrate_v22_to_v23(data)
    if version < 14 and isinstance(tables := data.get("tables"), dict):
        if any(table in tables and tables[table] != [] for table in REVISION_TABLES):
            raise BadRequestError("旧版备份不支持批量修订历史，请使用原始版本文件")
    if version < 13:
        _reject_future_impact_data(data)
    if version < 12:
        _reject_future_consistency_data(data)
    if version < 7:
        _reject_future_scene_data(data)
    if version < 6:
        _reject_future_ai_data(data)
    if version < 8:
        _reject_future_rich_data(data)
    if version < 9:
        _reject_future_note_flags(data)
    if version < 10 and data.get("pen_name") is not None:
        raise BadRequestError("旧版备份不支持笔名，请使用原始版本文件")
    if version < 11 and data.get("thumbnails") not in (None, []):
        raise BadRequestError("旧版备份不支持设定缩略图，请使用原始版本文件")
    steps = {
        1: _migrate_v1_to_v2, 2: _migrate_v2_to_v3, 3: _migrate_v3_to_v4,
        4: _migrate_v4_to_v5, 5: _migrate_v5_to_v6, 6: _migrate_v6_to_v7, 7: _migrate_v7_to_v8,
        8: _migrate_v8_to_v9,
        9: _migrate_v9_to_v10,
        10: _migrate_v10_to_v11,
        11: _migrate_v11_to_v12,
        12: _migrate_v12_to_v13,
        13: lambda value: value,  # v14 只增加可选版本历史表，旧备份缺省为空。
        14: _migrate_v14_to_v15,
        15: _migrate_v15_to_v16,
        16: _migrate_v16_to_v17,
        17: _migrate_v17_to_v18,
        18: _migrate_v18_to_v19,
        19: _migrate_v19_to_v20,
        20: _migrate_v20_to_v21,
        21: _migrate_v21_to_v22,
        22: _migrate_v22_to_v23,
        23: _migrate_v23_to_v24,
        24: _migrate_v24_to_v25,
        25: _migrate_v25_to_v26,
        26: _migrate_v26_to_v27,
        27: _migrate_v27_to_v28,
        28: _migrate_v28_to_v29,
        29: _migrate_v29_to_v30,
    }
    while version < VERSION:
        data = steps[version](data)
        version += 1
    return data


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


@cache
def _json_shape(model: type, col_name: str) -> tuple[type | None, type | None]:
    """JSON 列按模型注解期望的容器类型与元素类型：Mapped[list[str]] → (list, str)；Mapped[Any] → (None, None)。"""
    hint = typing.get_args(typing.get_type_hints(model).get(col_name)) or (Any,)
    inner = hint[0]
    is_union = typing.get_origin(inner) in (typing.Union, types.UnionType)
    args = [a for a in typing.get_args(inner) if a is not type(None)] if is_union else []
    if args:
        inner = args[0]
    origin = typing.get_origin(inner) or inner
    if origin not in (list, dict):
        return None, None
    elem = typing.get_args(inner)[0] if origin is list and typing.get_args(inner) else None
    return origin, elem if elem in (str, int) else None


def _check_json(model: type, col_name: str, v: Any) -> str | None:
    container, elem = _json_shape(model, col_name)
    if container is None:
        return None
    if not isinstance(v, container):
        return "应为数组" if container is list else "应为对象"
    if elem is str and not all(isinstance(x, str) for x in v):
        return "应为字符串数组"
    if elem is int and not all(_is_int(x) for x in v):
        return "应为整数数组"
    return None


def _check_value(col, v: Any) -> str | None:
    """返回错误描述；None = 合法。"""
    if v is None:
        return None if col.nullable else "不能为空"
    t = col.type
    if isinstance(t, Boolean):
        return None if isinstance(v, bool) else "应为布尔值"
    if isinstance(t, Integer):
        if not _is_int(v):
            return "应为整数"
        bound = _INT64 if isinstance(t, BigInteger) else _INT32
        return None if -bound <= v < bound else "超出整数范围"
    if isinstance(t, Float):
        if not (_is_int(v) or isinstance(v, float)):
            return "应为数字"
        return None if math.isfinite(v) else "应为有限数字"
    if isinstance(t, DateTime):
        if not isinstance(v, str):
            return "应为时间字符串"
        try:
            parsed = datetime.fromisoformat(v)
            if col.table.name in SERIALIZATION_TABLES + ANNOTATION_TABLES:
                if "T" not in v:
                    return "应为完整日期与时间"
                if parsed.tzinfo is not None:
                    parsed.astimezone(UTC)
        except (ValueError, OverflowError):
            return "时间格式不正确"
        return None
    if isinstance(t, Date):
        if not isinstance(v, str):
            return "应为日期字符串"
        try:
            if date.fromisoformat(v).isoformat() != v:
                return "应为 YYYY-MM-DD 日期"
        except ValueError:
            return "日期格式不正确"
        return None
    if isinstance(t, String | Text):
        if not isinstance(v, str):
            return "应为字符串"
        length = getattr(t, "length", None)
        if length is not None and len(v) > length:
            return f"超过长度上限 {length}"
        return None
    return None


def _has_default(col) -> bool:
    return col.nullable or col.default is not None or col.server_default is not None


def _check_rows(rule: TableRule, rows: Any, errors: _Errors) -> None:
    name = label(rule.table)
    if not isinstance(rows, list):
        errors.add(f"{name}（{rule.table}）应为数组")
        return
    table = rule.model.__table__
    seen: set[Any] = set()
    for i, row in enumerate(rows, start=1):
        if not isinstance(row, dict):
            errors.add(f"{name}第 {i} 行应为对象")
            continue
        if rule.table == "chapters":
            try:
                checked_author_notes(row)
            except ValueError as exc:
                errors.add(f"{name}第 {i} 行{exc}")
        for col_name in rule.columns:
            col = table.columns[col_name]
            if col_name not in row:
                if col_name == "id" or not _has_default(col):
                    errors.add(f"{name}第 {i} 行缺少字段 {col_name}")
                continue
            v = row[col_name]
            problem = _check_value(col, v)
            if col_name == "id":
                if isinstance(col.type, Integer) and _is_int(v) and v < 1:
                    problem = "必须为正整数"
                elif isinstance(col.type, String) and isinstance(v, str) and not v.strip():
                    problem = "不能为空白"
            if v is None and (rule.table, col_name) in (
                ("setting_text_fields", "base_value"), ("setting_progressions", "value"),
            ):
                problem = None  # JSON null 是下拉／引用的合法清空；随后依 FieldSpec 校验。
            if v is None and (rule.table, col_name) == ("community_plugin_kv", "value_json"):
                problem = None  # 显式 JSON null 是合法 KV 值，不是 SQL NULL；缺字段仍按必填拒绝。
            if problem is None and v is not None:
                if isinstance(col.type, JSON):
                    problem = _check_json(rule.model, col_name, v)
                elif (allowed := ENUM_COLUMNS.get((rule.table, col_name))) is not None and v not in allowed:
                    problem = f"取值 {str(v)[:20]} 不合法"
                if problem is None and rule.table == "world_settings" and col_name == "aliases":
                    try:
                        clean_aliases(v)
                    except ValueError as exc:
                        problem = str(exc)
                if problem is None and col_name == "setting_tags":
                    try:
                        if normalize_setting_tags(v) != v:
                            problem = "必须已去空白、去空并去重"
                    except ValueError as exc:
                        problem = str(exc)
                if problem is None and rule.table == "project_notes":
                    if col_name == "revision" and v < 1:
                        problem = "必须为正整数"
                    elif col_name == "title" and not v.strip():
                        problem = "不能为空白"
                    elif col_name == "content" and len(v) > 200_000:
                        problem = "超过长度上限 200000"
            if problem:
                errors.add(f"{name}第 {i} 行字段 {col_name} {problem}")
        if rule.has_id:
            rid = row.get("id")
            if _is_int(rid) or (isinstance(rid, str) and rid):
                if rid in seen:
                    errors.add(f"{name}第 {i} 行的 id {rid} 重复")
                seen.add(rid)


def _id_sets(project: dict[str, Any], tables: dict[str, list[dict[str, Any]]]) -> dict[str, set[Any]]:
    sets: dict[str, set[Any]] = {"projects": {project["id"]} if _is_int(project.get("id")) else set()}
    for rule in transfer_catalog().rules:
        if rule.has_id:
            sets[rule.table] = {r["id"] for r in tables.get(rule.table) or [] if isinstance(r, dict) and "id" in r}
    return sets


def _check_refs(backup: Backup, errors: _Errors) -> None:
    ids = _id_sets(backup.project, backup.tables)
    refs = {s.get("ref") for s in backup.styles}
    ref = backup.project.get("default_style_ref")
    if ref is not None and ref not in refs:
        errors.add(f"项目引用的风格 {ref} 不在 styles 中")
    for rule in transfer_catalog().rules:
        name = label(rule.table)
        for i, row in enumerate(backup.tables.get(rule.table) or [], start=1):
            for col, target in rule.fk.items():
                v = row.get(col)
                # 指向其他项目的灵感会话引用导入时置空，不算断裂
                if v is None or target == "projects":
                    continue
                if v not in ids.get(target, set()):
                    errors.add(f"{name}第 {i} 行的 {col} 引用了不存在的{label(target)} #{v}")
            if rule.table == "chapters" and row.get("style_ref") is not None and row["style_ref"] not in refs:
                errors.add(f"{name}第 {i} 行引用的风格 {row['style_ref']} 不在 styles 中")


def _check_reader_tts(tables, errors: _Errors) -> None:
    speakers, chapters = set(), set()
    for row in tables["reader_tts_voices"]:
        try:
            voice = ReaderTtsVoiceIn.model_validate({k: row[k] for k in ReaderTtsVoiceIn.model_fields if k in row})
            if voice.speaker in speakers or voice.speaker != row["speaker"] or voice.voice_id != row["voice_id"]:
                raise ValueError
            speakers.add(voice.speaker)
        except ValueError:
            errors.add("云端朗读音色无效或角色重复")
    for row in tables["reader_tts_chapter_cues"]:
        try:
            ChapterCloudTtsCuesUpdate(content_hash=row["content_hash"], cues=row.get("cues", []))
            if row["chapter_id"] in chapters:
                raise ValueError
            chapters.add(row["chapter_id"])
        except ValueError:
            errors.add("章节台词分角无效或重复")


def _check_community_plugin_kv(rows: list[dict[str, Any]], errors: _Errors) -> None:
    keys: set[tuple[str, str]] = set()
    for i, row in enumerate(rows, start=1):
        if row.get("user_id") is not None:
            errors.add(f"社区插件作品数据第 {i} 行的 user_id 必须为空")
        key = (row["plugin_id"], row["key"])
        if key in keys:
            errors.add(f"社区插件作品数据第 {i} 行的插件与 key 重复")
        keys.add(key)


def _field_specs(tables: dict[str, list[dict[str, Any]]], errors: _Errors) -> dict[int, FieldSpec]:
    """以完整历史图校验配置及 canonical 值；停用状态不改变历史合法性。"""
    definitions = {row["id"]: row for row in tables.get("setting_field_definitions", [])}
    options: dict[int, set[int]] = {}
    names: set[str] = set()
    for row in definitions.values():
        try:
            validated = DefinitionCreate.model_validate({
                **{key: row[key] for key in DefinitionCreate.model_fields if key in row},
                "expected_fields_revision": 0,
            })
            if validated.label != row["label"] or row["label"] in names:
                raise ValueError("名称重复或包含首尾空白")
            names.add(row["label"])
        except (ValidationError, ValueError) as exc:
            errors.add(f"字段定义 #{row['id']} 不合法：{exc}")
    option_names: set[tuple[int, str]] = set()
    for row in tables.get("setting_field_options", []):
        definition = definitions.get(row["definition_id"])
        key = (row["definition_id"], row["label"])
        if (definition is None or definition.get("field_type") != "dropdown" or key in option_names
                or not row["label"].strip() or row["label"] != row["label"].strip()):
            errors.add(f"字段选项 #{row['id']} 的定义或名称不合法")
        option_names.add(key)
        options.setdefault(row["definition_id"], set()).add(row["id"])
    columns = {"character": ("characters", "character_id"), "world": ("world_settings", "world_setting_id"),
               "organization": ("organizations", "organization_id"), "career": ("careers", "career_id")}
    entities = {table: {row["id"]: row for row in tables.get(table, [])} for table, _ in columns.values()}
    handle_types: dict[int, str] = {}
    targets: set[tuple[str, int]] = set()
    for row in tables.get("setting_reference_handles", []):
        kind = row.get("kind")
        table, column = columns.get(kind, ("", ""))
        target_id = row.get(column)
        target = entities.get(table, {}).get(target_id)
        if (target is None or any(row.get(other) is not None for _, other in columns.values() if other != column)
                or (kind, target_id) in targets):
            errors.add(f"设定引用身份 #{row['id']} 的目标不合法或重复")
            continue
        targets.add((kind, target_id))
        handle_types[row["id"]] = f"world.{target['category']}" if kind == "world" else kind
    timelines = {row["id"]: row for row in tables.get("setting_timelines", [])}
    specs = {}
    bindings: set[tuple[int, int]] = set()
    historical_fields = {row.get("custom_field_id") for row in tables.get("setting_progressions", [])}
    for row in tables.get("setting_text_fields", []):
        definition_id = row.get("definition_id")
        if definition_id is None:
            specs[row["id"]] = FieldSpec("text")
        else:
            definition = definitions.get(definition_id)
            timeline = timelines.get(row["timeline_id"])
            if definition is None or timeline is None:
                continue
            kind = timeline["subject_kind"]
            entry_type = "career" if kind == "career_entry" else kind
            if kind == "world":
                world = entities["world_settings"].get(timeline.get("world_setting_id"))
                entry_type = f"world.{world['category']}" if world else ""
            key = (row["timeline_id"], definition_id)
            content = has_field_content(row.get("base_value"), has_events=row["id"] in historical_fields)
            if (row.get("label") is not None or key in bindings
                    or (content and entry_type not in definition.get("applicable_types", []))):
                errors.add(f"设定字段 #{row['id']} 的绑定形状、适用类型或唯一性不合法")
            bindings.add(key)
            specs[row["id"]] = FieldSpec(
                definition["field_type"], definition_id,
                option_ids=frozenset(options.get(definition_id, set())),
                reference_handle_ids=frozenset(handle_id for handle_id, entry_type in handle_types.items()
                                               if entry_type in definition.get("reference_types", [])),
            )
        try:
            validate_field_value(specs[row["id"]], row.get("base_value"))
        except (ValueError, ValidationError) as exc:
            errors.add(f"设定字段 #{row['id']} 的基础值不合法：{exc}")
    return specs


def _check_setting_data(backup: Backup, errors: _Errors) -> None:
    """v2 的设定事件是核心事实：类型、主体、引用缺失均不能降级为警告。"""
    tables = backup.tables
    field_specs = _field_specs(tables, errors)
    timelines = {row["id"]: row for row in tables.get("setting_timelines", [])}
    fields = {row["id"]: row for row in tables.get("setting_text_fields", [])}
    events = {row["id"]: row for row in tables.get("setting_progressions", [])}
    stages = {row["id"]: row for row in tables.get("career_stages", [])}
    careers = {row["id"]: row for row in tables.get("careers", [])}
    sources = {row["id"]: row for row in tables.get("analysis_changes", [])}
    relationships = {row["id"]: row for row in tables.get("relationships", [])}
    ids = _id_sets(backup.project, tables)
    ctx = RemapContext({table: {value: value for value in values} for table, values in ids.items()}, identity=True)
    subject_fields = {
        "character": ("character_id",), "world": ("world_setting_id",),
        "relationship": ("character_id", "related_character_id"),
        "career": ("character_id", "career_id"), "membership": ("character_id", "organization_id"),
        "organization": ("organization_id",), "career_entry": ("career_id",),
    }
    all_subject_fields = {item for names in subject_fields.values() for item in names}
    subjects: set[tuple[Any, ...]] = set()

    def payload_refs(value: Any, *, event_field: str | None = None) -> bool:
        before = sum(ctx.missing.values())
        remap.setting_event_value(value, event_field, ctx)
        return sum(ctx.missing.values()) == before

    def stage_matches(timeline: dict[str, Any], stage_id: Any) -> bool:
        stage = stages.get(stage_id) if _is_int(stage_id) else None
        return stage is not None and stage.get("career_id") == timeline.get("career_id")

    def source_matches(timeline: dict[str, Any], source: dict[str, Any]) -> bool:
        """只校验稳定主体：手动调整后事件字段或章节位置可以不同于原分析。"""
        kind = source.get("kind")
        target = source.get("target")
        if not isinstance(target, dict):
            return False

        def same_id(name: str) -> bool:
            value = target.get(name)
            return _is_int(value) and value == timeline.get(name)

        if kind in ("character_state", "life_status"):
            return timeline.get("subject_kind") == "character" and same_id("character_id")
        if kind == "career_stage":
            return timeline.get("subject_kind") == "career" and same_id("character_id") and same_id("career_id")
        if kind == "org_membership":
            return (timeline.get("subject_kind") == "membership" and same_id("character_id")
                    and same_id("organization_id"))
        if kind not in ("relationship_update", "relationship_create") or timeline.get("subject_kind") != "relationship":
            return False
        a_id, b_id = target.get("a_id"), target.get("b_id")
        if (not _is_int(a_id) or not _is_int(b_id)
                or (min(a_id, b_id), max(a_id, b_id)) !=
                (timeline.get("character_id"), timeline.get("related_character_id"))):
            return False
        if "relationship_id" in target:
            relationship_id = target["relationship_id"]
            carrier = relationships.get(relationship_id) if _is_int(relationship_id) else None
            if carrier is None or {carrier.get("a_id"), carrier.get("b_id")} != {a_id, b_id}:
                return False
        return True

    for i, row in enumerate(tables.get("setting_timelines", []), start=1):
        kind = row.get("subject_kind")
        required = subject_fields.get(kind, ())
        subject = tuple(row.get(name) for name in required)
        if (not required or any(not _is_int(value) for value in subject)
                or any(row.get(name) is not None for name in all_subject_fields - set(required))
                or (kind == "relationship" and subject[0] >= subject[1])):
            errors.add(f"设定时间线第 {i} 行主体身份不合法")
            continue
        key = (kind, *subject)
        if key in subjects:
            errors.add(f"设定时间线第 {i} 行主体重复")
        subjects.add(key)
        if (not all(name in row for name in ("baseline", "baseline_status", "legacy_compat_allowed", "revision"))
                or row.get("revision", 0) < 1
                or (row.get("baseline_status") == "confirmed" and row.get("legacy_compat_allowed"))):
            errors.add(f"设定时间线第 {i} 行基础状态不完整")
            continue
        baseline = row["baseline"]
        identity = subject if kind == "relationship" else None
        try:
            validate_baseline(kind, baseline, subject_identity=identity)
        except ValueError as exc:
            errors.add(f"设定时间线第 {i} 行基础设定不合法：{exc}")
            continue
        if not payload_refs(baseline):
            errors.add(f"设定时间线第 {i} 行基础设定引用了不存在的数据")
        if kind == "career" and baseline.get("exists"):
            career = careers.get(row["career_id"])
            if (
                not stage_matches(row, baseline.get("stage_id"))
                or career is None
                or baseline.get("role") != career.get("kind")
            ):
                errors.add(f"设定时间线第 {i} 行职业阶段或类别不属于该职业")

    # v2 中每个现存主体都有明确基线；只验证数据存在性，不从当前值猜测缺失历史。
    required_subjects = (
        [("world", r["id"]) for r in tables.get("world_settings", [])]
        + [("character", r["id"]) for r in tables.get("characters", [])]
        + [("organization", r["id"]) for r in tables.get("organizations", [])]
        + [("career_entry", r["id"]) for r in tables.get("careers", [])]
        + [("relationship", min(r["a_id"], r["b_id"]), max(r["a_id"], r["b_id"]))
           for r in tables.get("relationships", []) if _is_int(r.get("a_id")) and _is_int(r.get("b_id"))]
        + [("career", r.get("character_id"), r.get("career_id")) for r in tables.get("character_careers", [])]
        + [
            ("membership", r.get("character_id"), r.get("organization_id"))
            for r in tables.get("organization_members", [])
        ]
    )
    if any(key not in subjects for key in required_subjects):
        errors.add("备份中有设定主体缺少时间线基础数据")

    names: set[tuple[int, str]] = set()
    for i, row in enumerate(tables.get("setting_text_fields", []), start=1):
        timeline = timelines.get(row.get("timeline_id"))
        label_value = row.get("label")
        if "base_value" not in row or "sort" not in row:
            errors.add(f"设定文本字段第 {i} 行基础数据不完整")
        if row.get("definition_id") is not None:
            continue  # 共享绑定由 _field_specs 校验。
        if (timeline is None or timeline.get("subject_kind") not in ("character", "world")
                or not isinstance(label_value, str) or not label_value.strip() or label_value != label_value.strip()):
            errors.add(f"设定文本字段第 {i} 行主体或名称不合法")
            continue
        key = (row["timeline_id"], label_value)
        if key in names:
            errors.add(f"设定文本字段第 {i} 行名称重复")
        names.add(key)

    for i, row in enumerate(tables.get("setting_progressions", []), start=1):
        timeline = timelines.get(row.get("timeline_id"))
        if timeline is None:
            continue  # 直接外键错误由 _check_refs 报告。
        source_id = row.get("source_change_id")
        if source_id is not None and (source_id not in sources or not source_matches(timeline, sources[source_id])):
            errors.add(f"设定剧情变化第 {i} 行的分析来源与主体不一致")
        required = ("field_key", "custom_field_id", "operation", "value", "anchor_kind", "boundary",
                    "sort_order", "source", "protection", "revision", "active")
        if not all(name in row for name in required) or row.get("revision", 0) < 1 or row.get("sort_order", -1) < 0:
            errors.add(f"设定剧情变化第 {i} 行数据不完整")
            continue
        field_id = row.get("custom_field_id")
        if field_id is not None and (field_id not in fields or fields[field_id].get("timeline_id") != timeline["id"]):
            errors.add(f"设定剧情变化第 {i} 行文本字段不属于该主体")
            continue
        anchor_kind, chapter_id, chapter_no = row.get("anchor_kind"), row.get("chapter_id"), row.get("chapter_no")
        scene_id = row.get("scene_id")
        if not ((anchor_kind == "chapter" and chapter_no is None and scene_id is None)
                or (anchor_kind == "scene" and chapter_id is None and chapter_no is None)
                or (anchor_kind == "planned" and chapter_id is None and scene_id is None
                    and _is_int(chapter_no) and chapter_no >= 1)):
            errors.add(f"设定剧情变化第 {i} 行章节锚点不合法")
        other = events.get(row.get("superseded_by_id"))
        if other is not None and (other["id"] == row["id"] or other.get("timeline_id") != timeline["id"]):
            errors.add(f"设定剧情变化第 {i} 行的替代记录不属于该主体")
        kind, field_key = timeline.get("subject_kind"), row.get("field_key")
        identity = ((timeline.get("character_id"), timeline.get("related_character_id"))
                    if kind == "relationship" else None)
        try:
            validate_progression_value(kind, field_key, row.get("operation"), row["value"],
                                       custom_field_id=field_id, subject_identity=identity,
                                       field_spec=field_specs.get(field_id))
        except ValueError as exc:
            errors.add(f"设定剧情变化第 {i} 行数据不合法：{exc}")
            continue
        if not payload_refs(row["value"], event_field=field_key):
            errors.add(f"设定剧情变化第 {i} 行引用了不存在的数据")
        if kind == "career":
            value = row["value"]
            state = value.get("state") if field_key == "presence" and isinstance(value, dict) else None
            stage_id = value if field_key == "stage_id" else state.get("stage_id") if isinstance(state, dict) else None
            if stage_id is not None and not stage_matches(timeline, stage_id):
                errors.add(f"设定剧情变化第 {i} 行职业阶段不属于该职业")
            if isinstance(state, dict):
                career = careers.get(timeline.get("career_id"))
                if career is None or state.get("role") != career.get("kind"):
                    errors.add(f"设定剧情变化第 {i} 行职业类别不属于该职业")


def _check_category_data(backup: Backup, errors: _Errors) -> None:
    """文件局部归属按 registry.fill 补齐，预览／持久图复用同一 C3 校验内核。"""
    project_id = backup.project["id"]
    try:
        validate_category_graph_snapshot(
            project_id,
            categories=[{**row, "project_id": project_id} for row in backup.tables["setting_categories"]],
            rules=backup.tables["setting_category_rules"],
            definitions=[{**row, "project_id": project_id}
                         for row in backup.tables["setting_field_definitions"]],
            options=backup.tables["setting_field_options"],
        )
    except AppError as exc:
        errors.add(f"设定分类资料不合法：{exc.detail}")
    names: set[str] = set()
    for row in backup.tables["setting_categories"]:
        name = row.get("name", "")
        if name != name.strip() or name in names:
            errors.add(f"设定分类 #{row['id']} 名称重复或不是规范值")
        names.add(name)


def _check_ai_data(backup: Backup, errors: _Errors) -> None:
    """v6 配置必须完整；不能靠数据库新建默认将缺列的隐藏资料变可见。"""
    tables = backup.tables
    for name, kind in ENTRY_TABLE_KINDS.items():
        for i, row in enumerate(tables.get(name, []), start=1):
            values = {key: row[key] for key in StoredAiSettings.model_fields if key in row}
            try:
                normalized = setting_ai_visibility.normalize_settings(kind, StoredAiSettings.model_validate(values))
                if normalized.model_dump() != values:
                    raise ValueError("AI 设置不是规范值")
            except (AppError, ValueError):
                errors.add(f"{label(name)}第 {i} 行 AI 设置缺失或不合法")
    for name in AI_HIDDEN_TABLES:
        for i, row in enumerate(tables.get(name, []), start=1):
            if type(row.get("ai_hidden")) is not bool or (
                name == "setting_text_fields" and row["ai_hidden"] and row.get("definition_id") is not None
            ):
                errors.add(f"{label(name)}第 {i} 行字段可见性缺失或不合法")
    links = tables["setting_ai_links"]
    project_id = backup.project["id"]
    scopes = {row["id"]: row.get("project_id", project_id) for row in tables.get("setting_reference_handles", [])}
    seen = set()
    counts = Counter()
    for i, row in enumerate(links, start=1):
        source, target = row["source_handle_id"], row["target_handle_id"]
        scope_ids = (row.get("project_id", project_id), scopes.get(source), scopes.get(target))
        if any(type(scope) is not int or scope != project_id for scope in scope_ids):
            errors.add(f"设定 AI 关联第 {i} 行不属于同一作品")
        if source == target or (source, target) in seen:
            errors.add(f"设定 AI 关联第 {i} 行不能自关联或重复")
        seen.add((source, target))
        counts[source] += 1
        if counts[source] == MAX_AI_LINKS + 1:
            errors.add(f"设定 AI 关联第 {i} 行的源条目超过关联上限")


def _check_consistency_data(backup: Backup, errors: _Errors) -> None:
    """台账事实与问题证据是读取接口直接解析的 JSON：结构不符会让清单接口 500，预览阶段就拦下。"""

    def _items(name: str, i: int, column: str, value: list[Any], schema, limit: int) -> list[Any]:
        if len(value) > limit:
            errors.add(f"{name}第 {i} 行字段 {column} 超过数量上限 {limit}")
            return []
        parsed = []
        for item in value:
            try:
                parsed.append(schema.model_validate(item))
            except ValidationError:
                errors.add(f"{name}第 {i} 行字段 {column} 结构不正确")
                return []
        return parsed

    name = label("consistency_ledgers")
    chapters: set[int] = set()
    for i, row in enumerate(backup.tables.get("consistency_ledgers") or [], start=1):
        if row["chapter_id"] in chapters:
            errors.add(f"{name}第 {i} 行的章节已有台账")
        chapters.add(row["chapter_id"])
        if row.get("schema_version", 1) < 1:
            errors.add(f"{name}第 {i} 行字段 schema_version 必须为正整数")
        facts = _items(name, i, "facts", row["facts"], consistency_schema.LedgerFact,
                       consistency_schema.MAX_FACTS_PER_CHAPTER)
        if len({fact.id for fact in facts}) != len(facts):
            errors.add(f"{name}第 {i} 行字段 facts 的事实 id 重复")
        previous = [row.get(column) for column in LEDGER_PREV_COLUMNS]
        if any(value is not None for value in previous) and any(value is None for value in previous):
            errors.add(f"{name}第 {i} 行的上一版台账（prev_*）必须同时给出或同时为空")
        elif previous[0] is not None:
            prev_facts = _items(name, i, "prev_facts", previous[0], consistency_schema.LedgerFact,
                                consistency_schema.MAX_FACTS_PER_CHAPTER)
            if len({fact.id for fact in prev_facts}) != len(prev_facts):
                errors.add(f"{name}第 {i} 行字段 prev_facts 的事实 id 重复")
    name = label("consistency_issues")
    keys: set[str] = set()
    for i, row in enumerate(backup.tables.get("consistency_issues") or [], start=1):
        if row["identity_key"] in keys:
            errors.add(f"{name}第 {i} 行的 identity_key 重复")
        keys.add(row["identity_key"])
        if row.get("revision", 1) < 1:
            errors.add(f"{name}第 {i} 行字段 revision 必须为正整数")
        if not row["title"].strip():
            errors.add(f"{name}第 {i} 行字段 title 不能为空白")
        _items(name, i, "evidence", row["evidence"], consistency_schema.IssueEvidence,
               consistency_schema.MAX_EVIDENCE_PER_ISSUE)
    name = label(IMPACT_TABLE)
    chapters = set()
    for i, row in enumerate(backup.tables.get(IMPACT_TABLE) or [], start=1):
        if row["chapter_id"] in chapters:
            errors.add(f"{name}第 {i} 行的章节已有影响记录")
        chapters.add(row["chapter_id"])
        if row.get("revision", 1) < 1:
            errors.add(f"{name}第 {i} 行字段 revision 必须为正整数")
        _items(name, i, "changes", row.get("changes") or [], consistency_schema.ImpactChange,
               consistency_schema.MAX_IMPACT_CHANGES)
        items = _items(name, i, "items", row.get("items") or [], consistency_schema.ImpactItem,
                       consistency_schema.MAX_IMPACT_ITEMS)
        if len({item.chapter_id for item in items}) != len(items):
            errors.add(f"{name}第 {i} 行字段 items 的章节重复")
        for column in ("uncovered", "acknowledged"):
            value = row.get(column) or []
            if (len(value) > consistency_schema.MAX_IMPACT_REFS or len(set(value)) != len(value)
                    or any(item < 1 for item in value)):
                errors.add(f"{name}第 {i} 行字段 {column} 结构不正确")


def _check_styles(styles: Any, errors: _Errors) -> list[dict[str, Any]]:
    if styles is None:
        return []
    if not isinstance(styles, list):
        errors.add("styles 应为数组")
        return []
    out = []
    refs: set[str] = set()
    for i, s in enumerate(styles, start=1):
        if not isinstance(s, dict) or not isinstance(s.get("ref"), str) or not s["ref"]:
            errors.add(f"风格第 {i} 项缺少 ref")
            continue
        if s["ref"] in refs:
            errors.add(f"风格 ref {s['ref']} 重复")
        refs.add(s["ref"])
        if not isinstance(s.get("name"), str) or not s["name"].strip():
            errors.add(f"风格第 {i} 项缺少名称")
        if s.get("preset_key") is not None and not isinstance(s.get("preset_key"), str):
            errors.add(f"风格第 {i} 项的 preset_key 应为字符串")
        for f in FIELD_LIMITS:
            if s.get(f) is not None and not isinstance(s.get(f), str):
                errors.add(f"风格第 {i} 项字段 {f} 应为字符串")
        out.append(s)
    return out


def _reject_constant(name: str) -> Any:
    # json.loads 默认接受 NaN / Infinity（不是合法 JSON），写进库后响应编码会失败
    raise ValueError(f"不支持的数值 {name}")


def _check_cover(raw: Any, errors: _Errors) -> tuple[bytes, str] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        errors.add("封面 cover 应为对象或 null")
        return None
    mime_type = raw.get("mime_type")
    if not isinstance(mime_type, str) or mime_type not in IMAGE_MIMES:
        errors.add("封面 mime_type 仅支持 JPG、PNG 或 WebP")
        return None
    value = raw.get("data")
    if not isinstance(value, str):
        errors.add("封面 data 应为 base64 字符串")
        return None
    try:
        data = decode_image(value)
        validate_image(data, mime_type)
    except ValueError as exc:
        errors.add(str(exc))
        return None
    return data, mime_type


def _check_thumbnails(raw: Any, tables: dict[str, list[dict[str, Any]]], errors: _Errors) -> list[tuple[str, int, Any]]:
    from app.services.setting_image_codec import MAX_STANDARD_BYTES, validate_standard_image

    if not isinstance(raw, list):
        errors.add("缩略图应为数组")
        return []
    known = {kind: {row.get("id") for row in tables.get(table, [])
                    if isinstance(row, dict) and _is_int(row.get("id"))}
             for kind, table in THUMBNAIL_TABLES.items()}
    result = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict) or set(item) != {"ref", "mime_type", "data"}:
            errors.add("缩略图结构不正确")
            continue
        ref = item["ref"]
        if not isinstance(ref, dict) or set(ref) != {"kind", "id"}:
            errors.add("缩略图引用结构不正确")
            continue
        kind, ident = ref["kind"], ref["id"]
        if not isinstance(kind, str) or kind not in known or not _is_int(ident) or ident not in known[kind]:
            errors.add("缩略图引用的设定条目不存在")
            continue
        if (kind, ident) in seen:
            errors.add("同一设定条目的缩略图不能重复")
            continue
        seen.add((kind, ident))
        encoded = item["data"]
        if (item["mime_type"] != "image/webp" or not isinstance(encoded, str)
                or len(encoded) > 4 * ((MAX_STANDARD_BYTES + 2) // 3)):
            errors.add("缩略图格式或大小不正确")
            continue
        try:
            image = validate_standard_image(base64.b64decode(encoded, validate=True), "image/webp")
        except (binascii.Error, ValueError, AppError):
            errors.add("缩略图文件损坏或格式不受支持")
            continue
        result.append((kind, ident, image))
    return result


def parse_backup(raw: bytes | bytearray) -> Backup:
    """解析并校验备份文件（不访问数据库）。不合法 → BadRequestError。"""
    if len(raw) > MAX_BYTES:
        raise BadRequestError(TOO_LARGE)
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise BadRequestError("备份文件不是 UTF-8 编码的 JSON") from exc
    try:
        data = json.loads(text, parse_constant=_reject_constant)
    except RecursionError as exc:
        raise BadRequestError(f"备份文件嵌套层级过深（上限 {MAX_DEPTH} 层）") from exc
    except ValueError as exc:
        raise BadRequestError(f"备份文件不是合法的 JSON：{exc}") from exc
    if not isinstance(data, dict):
        raise BadRequestError("备份文件格式不正确：应为 JSON 对象")
    if data.get("format") != FORMAT:
        raise BadRequestError(f"不是有效的项目备份文件（format 应为 {FORMAT}）")
    version = data.get("version")
    if not _is_int(version) or version < 1:
        raise BadRequestError(f"不支持的备份版本：{version}")
    if version > VERSION:
        raise BadRequestError(f"备份来自更新的版本（v{version}，当前支持 v{VERSION}），请升级后再导入")
    if _too_deep(data, MAX_DEPTH):
        raise BadRequestError(f"备份文件嵌套层级过深（上限 {MAX_DEPTH} 层）")
    data = migrate(data, version)

    errors = _Errors()
    project = data.get("project")
    if not isinstance(project, dict):
        raise BadRequestError("备份文件格式不正确：缺少 project")
    tables = data.get("tables")
    if not isinstance(tables, dict):
        raise BadRequestError("备份文件格式不正确：缺少 tables")
    options = data.get("options")
    has_version_history = isinstance(options, dict) and options.get("versions") is True
    if version >= 14 and (has_version_history or any(table in tables for table in REVISION_TABLES)):
        for table in REVISION_TABLES:
            if not isinstance(tables.get(table), list):
                errors.add(f"备份缺少批量修订历史表 {table}")
    for table in ("setting_timelines", "setting_text_fields", "setting_progressions",
                  *FIELD_TABLES, *CATEGORY_TABLES, *PLANNING_TABLES, "setting_ai_links", "scenes",
                  "scene_documents", "scene_sections", "scene_markers", "scene_moves", *SERIALIZATION_TABLES,
                  *ANNOTATION_TABLES, *TIMELINE_TABLES, "community_plugin_kv",
                  "reader_tts_voices", "reader_tts_chapter_cues"):
        if table not in tables or tables[table] is None:
            errors.add(f"备份缺少核心表 {table}")
    _check_rows(PROJECT_RULE, [project], errors)
    if isinstance(project.get("wizard_progress"), dict):
        try:
            WizardProgress.model_validate(project["wizard_progress"])
        except ValidationError:
            errors.add("项目字段 wizard_progress 结构不正确")
    styles = _check_styles(data.get("styles"), errors)
    cover = _check_cover(data.get("cover"), errors)
    pen_name = data.get("pen_name")
    if pen_name is not None and (
        not isinstance(pen_name, str) or not pen_name.strip() or len(pen_name.strip()) > 100
    ):
        errors.add("笔名应为 1–100 个字符的文本")
        pen_name = None
    elif isinstance(pen_name, str):
        pen_name = pen_name.strip()
    warnings: list[str] = []
    unknown = sorted(k for k in tables if k not in transfer_catalog().by_table)
    if unknown:
        warnings.append(f"备份中有当前版本不认识的数据，已忽略：{'、'.join(unknown)}")
    clean: dict[str, list[dict[str, Any]]] = {}
    for rule in transfer_catalog().rules:
        rows = tables.get(rule.table)
        if rows is None:
            continue
        _check_rows(rule, rows, errors)
        if isinstance(rows, list):
            clean[rule.table] = rows
    thumbnail_data = _check_thumbnails(data.get("thumbnails"), clean, errors)
    if rule_rows := clean.get("relationship_types"):
        for i, row in enumerate(rule_rows, start=1):
            if isinstance(row, dict) and not isinstance(row.get("global", False), bool):
                errors.add(f"关系类型第 {i} 行的 global 应为布尔值")
    errors.raise_if_any()
    backup = Backup(
        data=data, version=version, tables=clean, styles=styles, project=project, warnings=warnings, cover=cover,
        pen_name=pen_name,
        thumbnails=thumbnail_data,
    )
    _check_refs(backup, errors)
    _check_reader_tts(backup.tables, errors)
    _check_community_plugin_kv(backup.tables.get("community_plugin_kv", []), errors)
    errors.raise_if_any()
    for validate in transfer_catalog().validators:
        validate(backup.tables)
    _check_ai_data(backup, errors)
    errors.raise_if_any()
    _check_setting_data(backup, errors)
    errors.raise_if_any()
    _check_category_data(backup, errors)
    errors.raise_if_any()
    validate_planning_tables(backup.tables, errors.add)
    errors.raise_if_any()
    history = validate_scene_tables(backup.tables, errors.add)
    errors.raise_if_any()
    documents = validate_rich_tables(backup.tables, errors.add)
    errors.raise_if_any()
    validate_timeline_tables(backup.tables, backup.project["id"], errors.add)
    errors.raise_if_any()
    validate_annotation_tables(backup.tables, documents, backup.project["id"], errors.add)
    errors.raise_if_any()
    validate_serialization_tables(backup.tables, backup.project["id"], errors.add)
    errors.raise_if_any()
    validate_revision_tables(backup.tables, documents, history, errors.add)
    errors.raise_if_any()
    _check_consistency_data(backup, errors)
    errors.raise_if_any()
    return backup


# ---------------- 风格与书名 ----------------


@dataclass
class _StylePlan:
    ref: str
    action: str  # preset / reuse / create / copy
    name: str
    preset_key: str | None
    style_id: int | None
    values: dict[str, Any]


def _style_values(item: dict[str, Any]) -> dict[str, Any]:
    values = {"name": str(item.get("name") or "").strip()[:NAME_LIMIT] or "未命名风格"}
    for f, limit in FIELD_LIMITS.items():
        values[f] = str(item.get(f) or "")[:limit]
    return values


async def _plan_styles(db: AsyncSession, user_id: int, styles: list[dict[str, Any]]) -> list[_StylePlan]:
    presets = {
        s.preset_key: s for s in await db.scalars(select(WritingStyle).where(WritingStyle.preset_key.is_not(None)))
    }
    mine = list(await db.scalars(select(WritingStyle).where(WritingStyle.user_id == user_id)))
    taken = {s.name for s in mine}
    plans: list[_StylePlan] = []
    for item in styles:
        values = _style_values(item)
        key = item.get("preset_key")
        if key:
            preset = presets.get(key)
            if preset is not None:
                plans.append(_StylePlan(item["ref"], "preset", preset.name, key, preset.id, values))
                continue
            values["name"] = unique_name(values["name"], taken, IMPORT_SUFFIX)
            taken.add(values["name"])
            plans.append(_StylePlan(item["ref"], "copy", values["name"], key, None, values))
            continue
        same = next((s for s in mine if all(getattr(s, f) == values[f] for f in STYLE_FIELDS)), None)
        if same is not None:
            plans.append(_StylePlan(item["ref"], "reuse", same.name, None, same.id, values))
            continue
        values["name"] = unique_name(values["name"], taken, IMPORT_SUFFIX)
        taken.add(values["name"])
        plans.append(_StylePlan(item["ref"], "create", values["name"], None, None, values))
    return plans


def _style_warnings(plans: list[_StylePlan]) -> list[str]:
    return [
        f"预设风格「{p.preset_key}」在当前版本中不存在，已复制为自定义风格「{p.name}」"
        for p in plans
        if p.action == "copy"
    ]


async def _final_title(db: AsyncSession, user_id: int, title: str) -> str:
    title = (title or "").strip()[:TITLE_LIMIT] or "未命名作品"
    taken = set(await db.scalars(select(Project.title).where(Project.user_id == user_id)))
    if title not in taken:
        return title
    n = 1
    while True:
        tail = TITLE_SUFFIX if n == 1 else f"{TITLE_SUFFIX[:-1]}{n}{TITLE_SUFFIX[-1]}"
        candidate = title[: TITLE_LIMIT - len(tail)] + tail
        if candidate not in taken:
            return candidate
        n += 1


# ---------------- 预览 ----------------


def _missing_warnings(missing: Counter[str]) -> list[str]:
    return [f"{where}中有 {n} 处引用在备份中找不到，已置空或去掉" for where, n in sorted(missing.items())]


def _dry_run_missing(backup: Backup) -> Counter[str]:
    ids = _id_sets(backup.project, backup.tables)
    ctx = RemapContext({t: {i: i for i in s} for t, s in ids.items()}, identity=True)
    for col, fn in PROJECT_RULE.json_refs.items():
        if col in backup.project:
            fn(backup.project[col], ctx)
    for rule in transfer_catalog().rules:
        if not (rule.json_refs or rule.str_refs):
            continue
        for row in backup.tables.get(rule.table) or []:
            for col, fn in (*rule.json_refs.items(), *rule.str_refs.items()):
                if col in row:
                    if rule.table == "setting_progressions" and col == "value":
                        remap.setting_event_value(row[col], row.get("field_key"), ctx)
                    else:
                        fn(row[col], ctx)
    return ctx.missing


async def _missing_global_types(db: AsyncSession, backup: Backup) -> list[tuple[str, str]]:
    rows = [r for r in backup.tables.get("relationship_types") or [] if r.get("global")]
    if not rows:
        return []
    existing = set(
        (
            await db.execute(
                select(RelationshipType.role_a, RelationshipType.role_b).where(RelationshipType.project_id.is_(None))
            )
        ).all()
    )
    return [(r["role_a"], r["role_b"]) for r in rows if (r["role_a"], r["role_b"]) not in existing]


def _global_type_warning(a: str, b: str) -> str:
    return f"预置关系类型「{a}/{b}」在当前版本中不存在，已改为项目自定义类型"


async def preview(db: AsyncSession, user_id: int, backup: Backup, raw: bytes, encryption_key: str) -> ImportPreview:
    plans = await _plan_styles(db, user_id, backup.styles)
    warnings = list(backup.warnings)
    warnings += _style_warnings(plans)
    warnings += [_global_type_warning(a, b) for a, b in await _missing_global_types(db, backup)]
    warnings += _missing_warnings(_dry_run_missing(backup))
    title = str(backup.project.get("title") or "")
    final_title = await _final_title(db, user_id, title)
    await db.rollback()
    token = await preview_store.store(db, user_id, raw, encryption_key)
    return ImportPreview(
        token=token,
        title=title,
        final_title=final_title,
        version=backup.version,
        exported_at=backup.data.get("exported_at") if isinstance(backup.data.get("exported_at"), str) else None,
        app_schema=backup.data.get("app_schema") if isinstance(backup.data.get("app_schema"), str) else None,
        options=backup.options,
        counts=backup.counts,
        styles=[ImportStyleBrief(name=p.name, preset_key=p.preset_key, action=p.action) for p in plans],
        warnings=warnings,
        expires_in=preview_store.TOKEN_TTL,
    )


# ---------------- 导入 ----------------


class _RowError(Exception):
    def __init__(self, table: str, start: int, end: int, cause: Exception) -> None:
        super().__init__(str(cause))
        self.table, self.start, self.end, self.cause = table, start, end, cause


def _convert(col, v: Any) -> Any:
    if v is not None and isinstance(col.type, DateTime):
        timestamp = datetime.fromisoformat(v)
        if col.table.name in SERIALIZATION_TABLES + ANNOTATION_TABLES:
            # SQLite 历史时间为无偏移的 UTC，外部备份也接受带偏移的实际发布时间。
            return timestamp.replace(tzinfo=UTC) if timestamp.tzinfo is None else timestamp.astimezone(UTC)
        return timestamp
    if v is not None and isinstance(col.type, Date):
        return date.fromisoformat(v)
    return v


_ERR_LINE_RE = re.compile(r"\s+")


def _short(exc: Exception) -> str:
    orig = getattr(exc, "orig", None) or exc
    return _ERR_LINE_RE.sub(" ", str(orig)).strip()[:200]


class _Importer:
    def __init__(self, db: AsyncSession, user_id: int, backup: Backup) -> None:
        self.db = db
        self.user_id = user_id
        self.backup = backup
        self.project_id = 0
        self.maps: dict[str, dict[int, int]] = {}
        self.ctx = RemapContext(self.maps)
        self.warnings: list[str] = []
        self.style_ids: dict[str, int] = {}
        # (rule, 新 id, 列, 旧值, updated_at)
        self.deferred: list[tuple[TableRule, int, str, int, datetime | None]] = []
        self.objects: dict[str, list[Any]] = {}

    def _values(self, rule: TableRule, row: dict[str, Any]) -> tuple[dict[str, Any], dict[str, int]]:
        table = rule.model.__table__
        values: dict[str, Any] = {}
        later: dict[str, int] = {}
        for col_name in rule.columns:
            if col_name == "id" or col_name not in row:
                continue
            v = row[col_name]
            if col_name in rule.fk:
                target = rule.fk[col_name]
                if col_name in rule.deferred:
                    if v is not None:
                        later[col_name] = v
                    v = None
                elif target == "projects":
                    v = self.maps["projects"].get(v) if v is not None else None
                elif v is not None:
                    v = self.maps[target][v]
            elif rule.table == "chapter_versions" and col_name == "scene_snapshot":
                # 规划与所有真实身份插入完成后统一映射；不能提前丢失 unit/tag 引用。
                v = None
            elif rule.table == "drama_canvases" and col_name == "timeline":
                # 节点 UUID 直到后续插表才生成，时间线由 _canvas_timelines 后置回填。
                v = {}
            elif col_name in rule.json_refs:
                if rule.table == "setting_progressions" and col_name == "value":
                    v = remap.setting_event_value(v, row.get("field_key"), self.ctx)
                else:
                    v = rule.json_refs[col_name](v, self.ctx)
            elif col_name in rule.str_refs:
                v = rule.str_refs[col_name](v, self.ctx)
            else:
                v = _convert(table.columns[col_name], v)
            values[col_name] = v
        for col_name, kind in rule.fill.items():
            values[col_name] = self.project_id if kind == "project" else self.user_id
        if rule.table == "generation_logs":
            # 外部备份/旧 params 都不是服务端选型证明；忽略伪造字段，恢复后明确未知。
            values["model_source"] = None
            values["model_config_owner_id"] = None
        elif rule.table == "community_plugin_kv":
            values["user_id"] = None
        return values, later

    async def _styles(self) -> None:
        plans = await _plan_styles(self.db, self.user_id, self.backup.styles)
        for plan in plans:
            if plan.style_id is None:
                style = WritingStyle(user_id=self.user_id, **plan.values)
                self.db.add(style)
                await self.db.flush()
                plan.style_id = style.id
            self.style_ids[plan.ref] = plan.style_id
        self.warnings += _style_warnings(plans)

    async def _project(self, title: str | None) -> Project:
        # 项目先于其他表插入：含 id 的 JSON 列（reading_progress）留到全部表插入后由 _project_refs 改写
        row = {k: v for k, v in self.backup.project.items() if k not in PROJECT_RULE.json_refs}
        values, _ = self._values(PROJECT_RULE, row)
        values.pop("user_id", None)
        if values.get("status") not in PROJECT_STATUSES:
            values["status"] = "planning"
        values["title"] = await _final_title(
            self.db, self.user_id, title if title and title.strip() else str(self.backup.project.get("title") or "")
        )
        # created_at 保留原作资料，个人计量从本实例导入时刻开始。
        values["writing_stats_started_at"] = datetime.now(UTC)
        ref = self.backup.project.get("default_style_ref")
        project = Project(user_id=self.user_id, default_style_id=self.style_ids.get(ref) if ref else None, **values)
        self.db.add(project)
        await self.db.flush()
        self.project_id = project.id
        self.maps["projects"] = {}
        if _is_int(self.backup.project.get("id")):
            self.maps["projects"][self.backup.project["id"]] = project.id
        return project

    async def _relationship_types(self, rows: list[dict[str, Any]]) -> None:
        presets = {
            (t.role_a, t.role_b): t.id
            for t in await self.db.scalars(select(RelationshipType).where(RelationshipType.project_id.is_(None)))
        }
        custom: dict[tuple[str, str], int] = {}
        mapping: dict[int, int] = {}
        objs = []
        for row in rows:
            key = (row["role_a"], row["role_b"])
            if row.get("global"):
                if key in presets:
                    mapping[row["id"]] = presets[key]
                    continue
                self.warnings.append(_global_type_warning(*key))
            if key in custom:
                mapping[row["id"]] = custom[key]
                continue
            values, _ = self._values(transfer_catalog().by_table["relationship_types"], row)
            t = RelationshipType(project_id=self.project_id, **values)
            self.db.add(t)
            await self.db.flush()
            custom[key] = t.id
            mapping[row["id"]] = t.id
            objs.append(t)
        self.maps["relationship_types"] = mapping
        self.objects["relationship_types"] = objs

    def _hook(self, rule: TableRule, row: dict[str, Any], values: dict[str, Any]) -> None:
        if rule.table == "relationships":
            values["pair_low"], values["pair_high"] = (
                min(values["a_id"], values["b_id"]),
                max(values["a_id"], values["b_id"]),
            )
        elif rule.table == "setting_timelines" and values.get("subject_kind") == "relationship":
            # 导入文件的角色行顺序可与 ID 顺序不同，重映射后重新规范化稳定人物对。
            values["character_id"], values["related_character_id"] = sorted(
                (values["character_id"], values["related_character_id"])
            )
        elif rule.table == "chapters":
            ref = row.get("style_ref")
            values["style_id"] = self.style_ids.get(ref) if ref else None
            # 生成中的状态不能带到新项目（没有对应的任务）
            if values.get("status") == "generating":
                values["status"] = "draft"
        elif rule.table == "kb_documents":
            values["status"] = "ready_keyword_only"
            values["chunk_count"] = 0
        elif rule.table == "story_calendars":
            values["revision"] = 1
        elif rule.table == "revision_batch_scenes":
            # 章节在新作品的初始版本为 0；历史冲突用永不与版本号相等的 NULL 保存。
            values["applied_revision"] = 0 if row["matches_revision"] else None

    async def _table(self, rule: TableRule, rows: list[dict[str, Any]]) -> None:
        if rule.table == "outline_snapshots":
            for t in ("outlines", "chapter_plans"):
                model = transfer_catalog().by_table[t].model
                self.ctx.synthetic_base[t] = int(await self.db.scalar(select(func.max(model.id))) or 0)
        if rule.table in {"scene_moves", "annotation_messages"}:
            # 移动证据和讨论中的发言均以原 ID 定序。
            rows = sorted(rows, key=lambda row: row["id"])
        objs = []
        laters = []
        for row in rows:
            values, later = self._values(rule, row)
            self._hook(rule, row, values)
            if rule.row_remap is not None:
                values = rule.row_remap(values, self.ctx)
            objs.append(rule.model(**values))
            laters.append((later, values.get("updated_at")))
        for start in range(0, len(objs), INSERT_BATCH):
            batch = objs[start : start + INSERT_BATCH]
            self.db.add_all(batch)
            try:
                await self.db.flush()
            except SQLAlchemyError as exc:
                raise _RowError(rule.table, start + 1, start + len(batch), exc) from exc
        if rule.has_id:
            self.maps[rule.table] = {row["id"]: obj.id for row, obj in zip(rows, objs, strict=True)}
            for obj, (later, updated_at) in zip(objs, laters, strict=True):
                for col, old in later.items():
                    self.deferred.append((rule, obj.id, col, old, updated_at))
        self.objects[rule.table] = objs

    async def _project_refs(self) -> None:
        values = {
            col: fn(self.backup.project[col], self.ctx)
            for col, fn in PROJECT_RULE.json_refs.items()
            if col in self.backup.project
        }
        if values:
            # 显式写回原更新时间，避免 onupdate 改成导入时间
            await self.db.execute(
                update(Project)
                .where(Project.id == self.project_id)
                .values(**values, updated_at=Project.updated_at)
                .execution_options(synchronize_session=False)
            )

    async def _canvas_comments(self, rule: TableRule, rows: list[dict[str, Any]]) -> None:
        """先恢复根批注，再写回复，避免临时无锚点根行违反数据库 CHECK。"""
        roots = sorted((row for row in rows if row.get("parent_id") is None), key=lambda row: row["id"])
        replies = sorted((row for row in rows if row.get("parent_id") is not None), key=lambda row: row["id"])
        await self._table(rule, roots)
        root_ids = self.maps[rule.table]
        root_objects = self.objects[rule.table]
        # 注册表仍声明自引用 deferred；批注已校验为严格两层，回复可直接引用
        # 已分配的父 ID，因此无需先写 NULL 再 UPDATE，原 updated_at 直接保留。
        await self._table(replace(rule, deferred=frozenset()), replies)
        self.maps[rule.table] = {**root_ids, **self.maps[rule.table]}
        self.objects[rule.table] = root_objects + self.objects[rule.table]

    async def _backfill(self) -> None:
        for rule, new_id, col, old, updated_at in self.deferred:
            target = self.maps[rule.fk[col]].get(old)
            values: dict[str, Any] = {col: target}
            if updated_at is not None:
                # 显式写回原值，避免 onupdate 把更新时间改成导入时间
                values["updated_at"] = updated_at
            model = rule.model
            await self.db.execute(
                update(model).where(model.id == new_id).values(**values).execution_options(synchronize_session=False)
            )

    async def _scene_history(self) -> None:
        rule = transfer_catalog().by_table["chapter_versions"]
        for row in self.backup.tables.get("chapter_versions", []):
            if row.get("scene_snapshot") is None:
                continue
            values = {"scene_snapshot": remap.scene_snapshot(row["scene_snapshot"], self.ctx)}
            if row.get("updated_at") is not None:
                values["updated_at"] = _convert(rule.model.__table__.c.updated_at, row["updated_at"])
            await self.db.execute(update(rule.model).where(
                rule.model.id == self.maps[rule.table][row["id"]]
            ).values(**values).execution_options(synchronize_session=False))

    async def _canvas_timelines(self) -> None:
        rule = transfer_catalog().by_table.get("drama_canvases")
        if rule is None:
            return
        for row in self.backup.tables.get(rule.table, []):
            if not row.get("timeline"):
                continue
            values = {"timeline": rule.json_refs["timeline"](row["timeline"], self.ctx)}
            # 阻止 onupdate 改写备份时间戳，保证导出→导入→导出逐值一致。
            values["updated_at"] = (
                _convert(rule.model.__table__.c.updated_at, row["updated_at"])
                if row.get("updated_at") is not None else rule.model.updated_at
            )
            await self.db.execute(
                update(rule.model)
                .where(rule.model.id == self.maps[rule.table][row["id"]])
                .values(**values)
                .execution_options(synchronize_session=False)
            )

    async def _retrieval(self) -> None:
        docs = [d for d in self.objects.get("kb_documents") or [] if isinstance(d, KbDocument)]
        memories = [m for m in self.objects.get("story_memories") or [] if isinstance(m, StoryMemory)]
        # 导入时记忆均为新行；同名旧索引无法证明来源，不能被导入覆盖或继承旧向量。
        await retrieval_service.require_unindexed_sources(self.db, "memory", [m.id for m in memories])
        # 只读已在会话里的值（没有原值时属性已过期，访问会触发隐式查询）
        originals = {d.id: sa_inspect(d).dict.get("updated_at") for d in docs}
        for doc in docs:
            await kb_index_service.chunk_document(self.db, doc)
        await memory_service.index_memories(self.db, self.project_id, memories)
        await self.db.flush()
        # 写分块数会触发 onupdate：把文档的更新时间改回备份中的原值
        for doc_id, updated_at in originals.items():
            if updated_at is not None:
                await self.db.execute(
                    update(KbDocument)
                    .where(KbDocument.id == doc_id)
                    .values(updated_at=updated_at)
                    .execution_options(synchronize_session=False)
                )

    async def run(self, title: str | None) -> Project:
        await self._styles()
        project = await self._project(title)
        if self.backup.cover is not None:
            data, mime_type = self.backup.cover
            self.db.add(ProjectCover(project_id=project.id, data=data, mime_type=mime_type))
        for rule in transfer_catalog().rules:
            rows = self.backup.tables.get(rule.table) or []
            if rule.table == "relationship_types":
                await self._relationship_types(rows)
                continue
            if rule.table == "drama_canvas_comments":
                await self._canvas_comments(rule, rows)
                continue
            await self._table(rule, rows)
        await self._backfill()
        await self._scene_history()
        await self._canvas_timelines()
        await self._project_refs()
        # 时间线才是最新值来源；在导入事务内取得项目屏障并重建全部主体，失败时一起回滚。
        await project_lifecycle.lock_active(self.db, self.project_id)
        from app.services.setting_field_service import validate_project_field_graph

        await validate_project_field_graph(self.db, self.project_id)
        await setting_ai_visibility.validate_project_links(self.db, self.project_id)
        await setting_category_service.validate_project_category_graph(self.db, self.project_id)
        await setting_progression_service.materialize_project(self.db, self.project_id)
        from app.services.planning_lifecycle import validate_project

        await validate_project(self.db, self.project_id)
        await self._retrieval()
        await self.db.flush()
        self.warnings += _missing_warnings(self.ctx.missing)
        return project


async def import_backup(
    db: AsyncSession, engine, user_id: int, backup: Backup, title: str | None,
    *, preview: preview_store.PreviewIdentity | None = None,
) -> ImportResult:
    from app.services.quota_service import check_project_creation

    importer = _Importer(db, user_id, backup)
    try:
        from app.services import authorization_service as authz

        if preview is not None:
            await authz.lock_users(db, user_id, missing_ok=True)
            await authz.require_authenticated(db, user_id)
            # 同一账号的竞争者退出 User 屏障后，先看到令牌失效，再检查作品额度。
            await preview_store.require_available(db, preview)
        await check_project_creation(db, user_id)
        if preview is None:
            # 与普通建书相同，先持 User 屏障再重验，不能反向获取全局 gate。
            await authz.require_authenticated(db, user_id)
        project = await importer.run(title)
        if backup.thumbnails:
            from app.services.setting_image_service import set_book_image_without_commit

            for kind, original_id, image in backup.thumbnails:
                await set_book_image_without_commit(db, project.id, kind,
                                                    importer.maps[THUMBNAIL_TABLES[kind]][original_id], image)
        if backup.pen_name is not None:
            from app.services.pen_name_service import bind_without_commit, find_or_create_without_commit

            pen = await find_or_create_without_commit(db, user_id, backup.pen_name)
            await bind_without_commit(db, user_id, project.id, pen.id)
        if preview is not None:
            await preview_store.consume(db, preview)
        await db.commit()
    except _RowError as exc:
        await db.rollback()
        rows = f"第 {exc.start} 行" if exc.start == exc.end else f"第 {exc.start}–{exc.end} 行"
        raise BadRequestError(
            f"导入失败：{label(exc.table)}（{exc.table}）{rows}附近出错：{_short(exc.cause)}",
            extra={"table": exc.table, "row_start": exc.start, "row_end": exc.end},
        ) from exc
    except AppError:
        await db.rollback()
        raise
    except (SQLAlchemyError, KeyError, ValueError, TypeError) as exc:
        await db.rollback()
        raise BadRequestError(f"导入失败：{_short(exc)}") from exc
    await db.refresh(project)
    retrieval_service.invalidate(project.id)
    task_id = None
    if await retrieval_service.default_embedding_config(db, user_id) is not None:
        from app.services import kb_service

        try:
            task = await kb_service.start_rebuild(db, engine, user_id, project.id)
            task_id = task.id
        except AppError as exc:
            importer.warnings.append(f"重建索引任务排队失败（{exc.detail}），可稍后在知识库页面手动重建")
    return ImportResult(
        project=await project_service.project_out(db, project, actor_user_id=user_id),
        counts=backup.counts,
        warnings=importer.warnings,
        task_id=task_id,
    )

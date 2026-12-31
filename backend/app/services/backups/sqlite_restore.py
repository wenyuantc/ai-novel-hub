"""在停机状态将单文件 SQLite 原生备份恢复到最终路径。"""

import argparse
import os
import re
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

from app.services.task_engine.sqlite_lease_pair import SQLiteLeasePairError, initialize_cold_copy


def _extract_named_check(ddl: str | None, constraint_name: str) -> str | None:
    """从 SQLite 建表 DDL 提取命名 CHECK 约束的完整括号表达式，避免注释或默认值误匹配。"""
    if not ddl:
        return None
    cleaned = re.sub(r"--[^\n]*", " ", ddl)
    cleaned = re.sub(r"/\*.*?\*/", " ", cleaned, flags=re.S)
    pattern = re.compile(
        rf'CONSTRAINT\s+["\'`]?{re.escape(constraint_name)}["\'`]?\s+CHECK\s*\(',
        flags=re.IGNORECASE,
    )
    match = pattern.search(cleaned)
    if match is None:
        return None
    depth = 1
    pos = match.end()
    while pos < len(cleaned) and depth > 0:
        ch = cleaned[pos]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        pos += 1
    if depth != 0:
        return None
    return cleaned[match.end() : pos - 1]


def _check_allows_literal(ddl: str | None, constraint_name: str, column: str, literal: str) -> bool:
    body = _extract_named_check(ddl, constraint_name)
    if body is None:
        return False
    in_match = re.search(rf'\b{re.escape(column)}\s+IN\s*\(([^)]*)\)', body, flags=re.IGNORECASE)
    if in_match is None:
        return False
    return re.search(rf"'{re.escape(literal)}'", in_match.group(1)) is not None


def _check_has_audio_rate_shape(ddl: str | None) -> bool:
    body = _extract_named_check(ddl, "ck_ai_model_prices_rate_shape")
    if body is None:
        return False
    return (
        re.search(r"\bmodel_type\s*=\s*'audio'", body, flags=re.IGNORECASE) is not None
        and all(
            re.search(rf"\b{col}\b", body, flags=re.IGNORECASE) is not None
            for col in ("audio_char_price_nano", "audio_second_price_nano", "audio_call_price_nano")
        )
    )


def _check_has_audio_call_constraint(ddl: str | None, column: str) -> bool:
    body = _extract_named_check(ddl, f"ck_ai_usage_calls_{column}")
    if body is None:
        return False
    return (
        re.search(r"\bmodel_type\s*=\s*'audio'", body, flags=re.IGNORECASE) is not None
        and re.search(rf"\b{re.escape(column)}\b", body, flags=re.IGNORECASE) is not None
    )


def _check_has_image_tool_rate_shape(ddl: str | None) -> bool:
    body = _extract_named_check(ddl, "ck_ai_model_prices_rate_shape")
    if body is None:
        return False
    return re.search(r"\bmodel_type\s*=\s*'image_tool'", body, flags=re.IGNORECASE) is not None


def _preference_columns_linked(db: sqlite3.Connection, columns: tuple[str, ...]) -> tuple[bool, bool]:
    """返回（每列都有指向 ai_configs 的 SET NULL 外键，每列都有单列索引）。"""
    pref_fks = db.execute("PRAGMA foreign_key_list(drama_canvas_model_preferences)").fetchall()
    pref_indexes = db.execute("PRAGMA index_list(drama_canvas_model_preferences)").fetchall()
    indexed_single_cols = {
        tuple(col_row[2] for col_row in db.execute(f'PRAGMA index_info("{idx_row[1]}")').fetchall())
        for idx_row in pref_indexes
    }
    has_fks = all(
        any(
            row[2] == "ai_configs" and row[3] == col and row[4] == "id" and (row[6] or "").upper() == "SET NULL"
            for row in pref_fks
        )
        for col in columns
    )
    return has_fks, all((col,) in indexed_single_cols for col in columns)


def _check_author_notes(db: sqlite3.Connection, revision: int) -> None:
    expected = revision >= 100
    notes = {"author_note_before", "author_note_after"}
    for table, fields in (("chapters", notes | {"author_note_revision"}), ("serialization_editions", notes)):
        present = fields & {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
        if present != (fields if expected else set()):
            raise ValueError(f"快照的 {table} 作者的话字段与迁移版本不一致")
    ddl = dict(db.execute(
        "SELECT name, sql FROM sqlite_schema WHERE type='table' AND name IN ('chapters','serialization_editions')"
    ))
    check = _extract_named_check(ddl.get("chapters"), "ck_chapters_author_note_revision_nonnegative")
    if (check is not None) != expected or (
        check is not None and not re.fullmatch(r"\s*author_note_revision\s*>=\s*0\s*", check, re.I)
    ):
        raise ValueError("快照的章节作者的话修订号约束与迁移版本不一致")
    if "serialization_editions" in ddl:
        clean = re.sub(r"/\*.*?\*/|--[^\n]*", " ", ddl["serialization_editions"], flags=re.S)
        if not re.search(r"\bPRIMARY\s+KEY\s+AUTOINCREMENT\b", clean, re.I):
            raise ValueError("快照的连载定稿表缺少 AUTOINCREMENT 属性")


_READER_REVISION = "0101"
_READER_COLUMNS = {
    "reader_tts_voices": "id project_id speaker voice_id voice_label speed emotion created_at updated_at",
    "reader_tts_chapter_cues": "id project_id chapter_id content_hash cues revision created_at updated_at",
    "reader_tts_settings": "project_id audio_config_id sentence_pause_ms paragraph_pause_ms revision updated_at",
    "reader_tts_segments": (
        "id project_id chapter_id segment_hash media_object_id mime_type duration_ms char_count "
        "provider model voice_id created_at"
    ),
    "reader_audiobook_exports": (
        "id project_id created_by_user_id task_id title format status chapter_ids chapter_marks audio_object_id "
        "duration_ms include_speaker_in_subtitles srt_text lrc_text error_detail created_at updated_at"
    ),
}
_READER_CHECKS = {
    "reader_tts_voices": {"speed": "speed >= 0.5 AND speed <= 2.0"},
    "reader_tts_chapter_cues": {"revision": "revision >= 0"},
    "reader_tts_settings": {
        "sentence_pause_ms": "sentence_pause_ms >= 0 AND sentence_pause_ms <= 2000",
        "paragraph_pause_ms": "paragraph_pause_ms >= 0 AND paragraph_pause_ms <= 3000",
        "revision": "revision >= 0",
    },
    "reader_tts_segments": {"duration_ms": "duration_ms > 0", "char_count": "char_count > 0"},
    "reader_audiobook_exports": {
        "format": "format IN ('mp3','m4b')",
        "status": "status IN ('queued','running','succeeded','failed','cancelled')",
    },
}


def _check_reader_tts(db: sqlite3.Connection, revision: int) -> None:
    expected = revision >= int(_READER_REVISION)
    for table, checks in _READER_CHECKS.items():
        row = db.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()
        if bool(row) != expected:
            raise ValueError(f"快照的阅读器云端配音表 {table} 与迁移版本不一致")
        if not expected:
            continue
        ddl = re.sub(r"/\*.*?\*/|--[^\n]*", " ", row[0], flags=re.S)
        actual = {column[1] for column in db.execute(f"PRAGMA table_info({table})")}
        if not set(_READER_COLUMNS[table].split()) <= actual:
            raise ValueError(f"快照的 {table} 字段不完整")
        for suffix, expression in checks.items():
            body = _extract_named_check(ddl, f"ck_{table}_{suffix}")
            if not body or re.sub(r"\s+", "", body) != expression.replace(" ", ""):
                raise ValueError(f"快照的 {table} 约束 {suffix} 与迁移版本不一致")
        if table in {"reader_tts_segments", "reader_audiobook_exports"} and not re.search(
            r"\bPRIMARY\s+KEY\s+AUTOINCREMENT\b", ddl, re.I
        ):
            raise ValueError(f"快照的 {table} 缺少 AUTOINCREMENT 属性")


def _check_workshop_expansion(db: sqlite3.Connection, revision: int) -> None:
    if revision < 20:
        return
    expected = revision >= 102
    kinds = {"'style'", "'prompt'", "'skill'", "'prompt_component'", "'novel_template'", "'drama_workflow'"}
    for table in ("workshop_items", "workshop_submissions"):
        row = db.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()
        if row is None:
            raise ValueError(f"快照缺少工坊表 {table}")
        columns = {col[1]: col[2].upper() for col in db.execute(f"PRAGMA table_info({table})")}
        if columns.get("kind") != ("VARCHAR(32)" if expected else "VARCHAR(8)"):
            raise ValueError(f"快照的工坊表 {table} 类型列与迁移版本不一致")
        body = _extract_named_check(row[0], f"ck_{table}_kind")
        match = re.fullmatch(r"\s*kind\s+IN\s*\(([^()]*)\)\s*", body or "", re.I)
        if (body is not None) != expected or (
            expected and (not match or {v.strip() for v in match[1].split(",")} != kinds)
        ):
            raise ValueError(f"快照的工坊表 {table} 类型约束与迁移版本不一致")

    indexes = {r[1]: (r[2], r[4]) for r in db.execute("PRAGMA index_list(workshop_items)")}  # unique, partial
    index = indexes.get("ix_workshop_items_kind")
    indexed = [r[2] for r in db.execute("PRAGMA index_info(ix_workshop_items_kind)")]
    if index != ((0, 0) if expected else None) or indexed != (["kind"] if expected else []):
        raise ValueError("快照的工坊类型索引与迁移版本不一致")


def _snapshot_revision(path: Path) -> str:
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise ValueError("快照完整性检查失败")
        if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise ValueError("快照外键检查失败")
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        if not {"alembic_version", "projects", "users"} <= tables:
            raise ValueError("文件缺少 aiNovel 数据库表或迁移版本")
        versions = db.execute("SELECT version_num FROM alembic_version").fetchall()
        if len(versions) != 1 or not isinstance(revision := versions[0][0], str) or not revision.isdecimal():
            raise ValueError("无法识别快照的迁移版本")
        _check_author_notes(db, int(revision))
        _check_reader_tts(db, int(revision))
        _check_workshop_expansion(db, int(revision))
        if int(revision) >= 87 and {"drama_canvas_nodes", "drama_canvas_results"} <= tables:
            nodes_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_nodes'"
            ).fetchone()
            results_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_results'"
            ).fetchone()
            has_stage3d_type = _check_allows_literal(
                nodes_ddl[0] if nodes_ddl else None, "ck_drama_canvas_nodes_type", "type", "stage3d"
            )
            has_rendered_source = _check_allows_literal(
                results_ddl[0] if results_ddl else None, "ck_drama_canvas_results_source", "source", "rendered"
            )
            if has_stage3d_type != (int(revision) >= 94) or has_rendered_source != (int(revision) >= 94):
                raise ValueError("快照的短剧画布 3D 导演台约束和迁移版本不一致")
            results_raw = results_ddl[0] or "" if results_ddl else ""
            results_clean = re.sub(r"/\*.*?\*/", " ", re.sub(r"--[^\n]*", " ", results_raw), flags=re.S)
            if int(revision) >= 94 and "AUTOINCREMENT" not in results_clean.upper():
                raise ValueError("快照的短剧画布结果表缺少 AUTOINCREMENT 属性")
        canvas_preferences = "drama_canvas_model_preferences"
        if (canvas_preferences in tables) != (int(revision) >= 93):
            raise ValueError("快照的短剧画布模型偏好表与迁移版本不一致")
        canvas_pref_columns = {
            "canvas_id", "user_id", "text_config_id", "image_config_id", "video_config_id", "audio_config_id",
        }
        pref_actual_columns = (
            {row[1] for row in db.execute("PRAGMA table_info(drama_canvas_model_preferences)")}
            if canvas_preferences in tables
            else set()
        )
        if canvas_preferences in tables and not canvas_pref_columns <= pref_actual_columns:
            raise ValueError("快照的短剧画布模型偏好表不完整")
        if canvas_preferences in tables and ("lip_sync_config_id" in pref_actual_columns) != (int(revision) >= 95):
            raise ValueError("快照的短剧画布对口型模型偏好列与迁移版本不一致")
        if canvas_preferences in tables and int(revision) >= 95:
            pref_fks = db.execute("PRAGMA foreign_key_list(drama_canvas_model_preferences)").fetchall()
            has_lip_sync_fk = any(
                row[2] == "ai_configs" and row[3] == "lip_sync_config_id" and row[4] == "id"
                and (row[6] or "").upper() == "SET NULL"
                for row in pref_fks
            )
            if not has_lip_sync_fk:
                raise ValueError("快照的短剧画布对口型模型偏好外键约束不完整")
            pref_indexes = db.execute("PRAGMA index_list(drama_canvas_model_preferences)").fetchall()
            has_lip_sync_idx = False
            for idx_row in pref_indexes:
                idx_name = idx_row[1]
                idx_cols = [
                    col_row[2] for col_row in db.execute(f'PRAGMA index_info("{idx_name}")').fetchall()
                ]
                if idx_cols == ["lip_sync_config_id"]:
                    has_lip_sync_idx = True
                    break
            if not has_lip_sync_idx:
                raise ValueError("快照的短剧画布对口型模型偏好索引缺失")
        audio_pref_cols = {"audio_bgm_config_id", "audio_sfx_config_id"}
        if canvas_preferences in tables:
            present_audio_pref = audio_pref_cols & pref_actual_columns
            if present_audio_pref != (audio_pref_cols if int(revision) >= 96 else set()):
                raise ValueError("快照的短剧画布配乐/音效模型偏好列与迁移版本不一致")
        if canvas_preferences in tables and int(revision) >= 96:
            pref_fks = db.execute("PRAGMA foreign_key_list(drama_canvas_model_preferences)").fetchall()
            pref_indexes = db.execute("PRAGMA index_list(drama_canvas_model_preferences)").fetchall()
            indexed_single_cols = {
                tuple(col_row[2] for col_row in db.execute(f'PRAGMA index_info("{idx_row[1]}")').fetchall())
                for idx_row in pref_indexes
            }
            for col in ("audio_bgm_config_id", "audio_sfx_config_id"):
                has_fk = any(
                    row[2] == "ai_configs" and row[3] == col and row[4] == "id"
                    and (row[6] or "").upper() == "SET NULL"
                    for row in pref_fks
                )
                if not has_fk:
                    raise ValueError("快照的短剧画布配乐/音效模型偏好外键约束不完整")
                if (col,) not in indexed_single_cols:
                    raise ValueError("快照的短剧画布配乐/音效模型偏好索引缺失")
        image_tool_pref_cols = ("image_remove_bg_config_id", "image_upscale_config_id")
        if canvas_preferences in tables:
            present_image_tool_pref = set(image_tool_pref_cols) & pref_actual_columns
            if present_image_tool_pref != (set(image_tool_pref_cols) if int(revision) >= 97 else set()):
                raise ValueError("快照的短剧画布抠图/超分模型偏好列与迁移版本不一致")
        if canvas_preferences in tables and int(revision) >= 97:
            has_fks, has_indexes = _preference_columns_linked(db, image_tool_pref_cols)
            if not has_fks:
                raise ValueError("快照的短剧画布抠图/超分模型偏好外键约束不完整")
            if not has_indexes:
                raise ValueError("快照的短剧画布抠图/超分模型偏好索引缺失")
        video_tool_pref_cols = ("video_upscale_config_id", "video_interpolate_config_id")
        if canvas_preferences in tables:
            present_video_tool_pref = set(video_tool_pref_cols) & pref_actual_columns
            if present_video_tool_pref != (set(video_tool_pref_cols) if int(revision) >= 99 else set()):
                raise ValueError("快照的短剧画布视频超分/插帧模型偏好列与迁移版本不一致")
        if canvas_preferences in tables and int(revision) >= 99:
            has_fks, has_indexes = _preference_columns_linked(db, video_tool_pref_cols)
            if not has_fks:
                raise ValueError("快照的短剧画布视频超分/插帧模型偏好外键约束不完整")
            if not has_indexes:
                raise ValueError("快照的短剧画布视频超分/插帧模型偏好索引缺失")
        if int(revision) >= 82 and {"ai_external_jobs", "ai_model_prices", "ai_usage_calls"} <= tables:
            ext_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='ai_external_jobs'"
            ).fetchone()
            price_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='ai_model_prices'"
            ).fetchone()
            call_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='ai_usage_calls'"
            ).fetchone()
            lip_sync_checks = (
                _check_allows_literal(ext_ddl[0] if ext_ddl else None, "ck_ai_external_jobs_kind", "kind", "lip_sync"),
                _check_allows_literal(
                    price_ddl[0] if price_ddl else None, "ck_ai_model_prices_rate_shape", "model_type", "lip_sync"
                ),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_model_type", "model_type", "lip_sync"
                ),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_video_seconds", "model_type", "lip_sync"
                ),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_price_video_nano", "model_type", "lip_sync"
                ),
            )
            expect_lip_sync = int(revision) >= 95
            if any(actual != expect_lip_sync for actual in lip_sync_checks):
                raise ValueError("快照的对口型模型与计费约束和迁移版本不一致")
            video_tool_checks = (
                _check_allows_literal(
                    ext_ddl[0] if ext_ddl else None, "ck_ai_external_jobs_kind", "kind", "video_tool"
                ),
                _check_allows_literal(
                    price_ddl[0] if price_ddl else None, "ck_ai_model_prices_rate_shape", "model_type", "video_tool"
                ),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_model_type", "model_type", "video_tool"
                ),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_video_seconds", "model_type", "video_tool"
                ),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_price_video_nano", "model_type", "video_tool"
                ),
            )
            expect_video_tool = int(revision) >= 99
            if any(actual != expect_video_tool for actual in video_tool_checks):
                raise ValueError("快照的视频后处理模型与计费约束和迁移版本不一致")
        if int(revision) >= 61 and {"ai_model_prices", "ai_usage_calls"} <= tables:
            price_cols = {row[1] for row in db.execute("PRAGMA table_info(ai_model_prices)")}
            call_cols = {row[1] for row in db.execute("PRAGMA table_info(ai_usage_calls)")}
            audio_price_cols = {"audio_char_price_nano", "audio_second_price_nano", "audio_call_price_nano"}
            audio_call_cols = {
                "audio_chars", "audio_duration_ms", "audio_calls",
                "price_audio_char_nano", "price_audio_second_nano", "price_audio_call_nano",
            }
            expect_audio_pricing = int(revision) >= 96
            if (price_cols & audio_price_cols) != (audio_price_cols if expect_audio_pricing else set()):
                raise ValueError("快照的音频模型单价字段与迁移版本不一致")
            if (call_cols & audio_call_cols) != (audio_call_cols if expect_audio_pricing else set()):
                raise ValueError("快照的音频用量与单价字段与迁移版本不一致")
            price_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='ai_model_prices'"
            ).fetchone()
            call_ddl = db.execute(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name='ai_usage_calls'"
            ).fetchone()
            audio_checks = (
                _check_has_audio_rate_shape(price_ddl[0] if price_ddl else None),
                *(_check_has_audio_call_constraint(call_ddl[0] if call_ddl else None, col) for col in audio_call_cols),
            )
            if any(actual != expect_audio_pricing for actual in audio_checks):
                raise ValueError("快照的音频计价与用量约束和迁移版本不一致")
            image_tool_checks = (
                _check_has_image_tool_rate_shape(price_ddl[0] if price_ddl else None),
                _check_allows_literal(
                    call_ddl[0] if call_ddl else None, "ck_ai_usage_calls_model_type", "model_type", "image_tool"
                ),
            )
            if any(actual != (int(revision) >= 97) for actual in image_tool_checks):
                raise ValueError("快照的图像后处理模型计费约束和迁移版本不一致")
        community_plugins = {
            "community_plugin_sources": {
                "id", "name", "repo", "branch", "index_path", "token_encrypted", "enabled", "cached_index",
                "last_synced_at", "last_error", "revision", "created_at", "updated_at",
            },
            "community_plugins": {
                "plugin_id", "name", "description", "version", "author", "homepage", "source_id", "github_repo",
                "github_ref", "resolved_sha", "package_sha256", "token_encrypted", "manifest_json", "storage_relpath",
                "enabled", "revision", "installed_by_id", "installed_at", "updated_at", "last_operation_id",
            },
            "community_plugin_kv": {
                "id", "plugin_id", "scope", "project_id", "user_id", "key", "value_json", "size_bytes", "updated_at",
            },
        }
        for table, required in community_plugins.items():
            if (table in tables) != (int(revision) >= 92):
                raise ValueError("快照的社区插件表与迁移版本不一致")
            if table in tables and not required <= {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
                raise ValueError("快照的社区插件表不完整")
        plugin_settings = "feature_plugin_settings"
        if (plugin_settings in tables) != (int(revision) >= 91):
            raise ValueError("快照的插件设置表与迁移版本不一致")
        if plugin_settings in tables and not {"plugin_id", "values", "revision", "updated_at", "last_operation_id"} <= {
            row[1] for row in db.execute("PRAGMA table_info(feature_plugin_settings)")
        }:
            raise ValueError("快照的插件设置表不完整")
        comments = "drama_canvas_comments"
        if (comments in tables) != (int(revision) >= 90):
            raise ValueError("快照的短剧画布审片批注表和迁移版本不一致")
        comment_columns = {
            "id", "canvas_id", "node_id", "result_id", "result_id_snapshot", "parent_id", "target_type",
            "anchor_x", "anchor_y",
            "timecode_ms", "body", "author_id", "author_name", "operation_id", "resolved", "resolved_by_id",
            "resolved_by_name", "resolved_at", "created_at", "updated_at",
        }
        if comments in tables and not comment_columns <= {
            row[1] for row in db.execute("PRAGMA table_info(drama_canvas_comments)")
        }:
            raise ValueError("快照的短剧画布审片批注表不完整")
        drama_canvas_v3 = {
            "drama_canvas_exports": {
                "id", "canvas_id", "task_id", "status", "params", "media_object_id", "duration_ms",
                "error_message", "created_at", "updated_at",
            },
        }
        for table, required in drama_canvas_v3.items():
            if (table in tables) != (int(revision) >= 89):
                raise ValueError("快照的短剧画布成片导出表和迁移版本不一致")
            if table in tables and not required <= {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
                raise ValueError("快照的短剧画布成片导出表不完整")
        if int(revision) >= 87:
            canvas_cols = {row[1] for row in db.execute("PRAGMA table_info(drama_canvases)")}
            if ("timeline" in canvas_cols) != (int(revision) >= 89):
                raise ValueError("快照的短剧画布时间线字段和迁移版本不一致")
            edge_cols = {row[1] for row in db.execute("PRAGMA table_info(drama_canvas_edges)")}
            if ("role" in edge_cols) != (int(revision) >= 89):
                raise ValueError("快照的短剧画布连线角色字段和迁移版本不一致")
            if int(revision) >= 89:
                edge_ddl = db.execute(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name='drama_canvas_edges'"
                ).fetchone()
                v2v_role_checks = (
                    _check_allows_literal(
                        edge_ddl[0] if edge_ddl else None, "ck_drama_canvas_edges_role", "role", "motion_ref"
                    ),
                    _check_allows_literal(
                        edge_ddl[0] if edge_ddl else None, "ck_drama_canvas_edges_role", "role", "style_ref"
                    ),
                )
                if any(actual != (int(revision) >= 98) for actual in v2v_role_checks):
                    raise ValueError("快照的短剧画布 V2V 连线角色约束和迁移版本不一致")
        drama_canvas_v2 = {
            "drama_canvas_groups": {
                "id", "canvas_id", "title", "color", "x", "y", "width", "height", "created_at", "updated_at",
            },
            "drama_canvas_workflows": {
                "id", "owner_id", "name", "description", "graph", "created_at", "updated_at",
            },
        }
        for table, required in drama_canvas_v2.items():
            if (table in tables) != (int(revision) >= 88):
                raise ValueError("快照的短剧画布分组或工作流表和迁移版本不一致")
            if table in tables and not required <= {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
                raise ValueError("快照的短剧画布分组或工作流表不完整")
        if int(revision) >= 87:
            node_cols = {row[1] for row in db.execute("PRAGMA table_info(drama_canvas_nodes)")}
            if ("group_id" in node_cols) != (int(revision) >= 88):
                raise ValueError("快照的短剧画布节点分组字段和迁移版本不一致")
        drama_canvas = {
            "drama_canvases": {"id", "series_id", "name", "viewport", "revision", "created_at", "updated_at"},
            "drama_canvas_nodes": {
                "id", "canvas_id", "type", "x", "y", "width", "height", "ref_type", "ref_id", "text",
                "settings", "current_result_id", "created_at", "updated_at",
            },
            "drama_canvas_edges": {"canvas_id", "source_id", "target_id"},
            "drama_canvas_results": {
                "id", "node_id", "kind", "text", "media_object_id", "poster_object_id", "duration_ms",
                "job_id", "task_id", "status", "params", "error_message", "source", "created_at", "updated_at",
            },
        }
        for table, required in drama_canvas.items():
            if (table in tables) != (int(revision) >= 87):
                raise ValueError("快照的短剧画布表和迁移版本不一致")
            if table in tables and not required <= {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
                raise ValueError("快照的短剧画布表不完整")
        drama_media = {
            "drama_shot_videos": {"id", "shot_id", "job_id", "task_id", "status", "media_object_id",
                                  "poster_object_id", "duration_ms", "params", "error_message", "is_selected",
                                  "created_at", "updated_at"},
            "drama_exports": {"id", "episode_id", "task_id", "status", "shot_video_ids", "params",
                              "media_object_id", "duration_ms", "error_message", "created_at", "updated_at"},
        }
        for table, required in drama_media.items():
            if (table in tables) != (int(revision) >= 86):
                raise ValueError("快照的短剧视频与成片表和迁移版本不一致")
            if table in tables and not required <= {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
                raise ValueError("快照的短剧视频与成片表不完整")
        preferences = "drama_episode_model_preferences"
        if (preferences in tables) != (int(revision) >= 85):
            raise ValueError("快照的短剧模型偏好表与迁移版本不一致")
        preference_columns = {"episode_id", "user_id", "text_config_id", "image_config_id", "video_config_id"}
        if preferences in tables and not preference_columns <= {
            row[1] for row in db.execute("PRAGMA table_info(drama_episode_model_preferences)")
        }:
            raise ValueError("快照的短剧模型偏好表不完整")
        image_columns = {
            "id", "series_id", "owner_type", "owner_id", "media_object_id", "task_id", "source",
            "status", "prompt", "reference_image_ids", "error_message", "is_selected", "created_at", "updated_at",
        }
        if ("drama_asset_images" in tables) != (int(revision) >= 84):
            raise ValueError("快照的短剧资产图表与迁移版本不一致")
        if "drama_asset_images" in tables and not image_columns <= {
            row[1] for row in db.execute("PRAGMA table_info(drama_asset_images)")
        }:
            raise ValueError("快照的短剧资产图表不完整")
        drama_tables = {
            "drama_series", "drama_episodes", "drama_episode_sources", "drama_characters", "drama_looks",
            "drama_scenes", "drama_props", "drama_shots", "drama_episode_looks", "drama_episode_scenes",
            "drama_episode_props", "drama_shot_looks", "drama_shot_props",
        }
        if tables & drama_tables != (drama_tables if int(revision) >= 83 else set()):
            raise ValueError("快照的短剧数据表与迁移版本不一致")
        video_schema = {
            "ai_external_jobs": {"id", "task_id", "actor_id", "payer_id", "project_id", "config_id",
                                 "config_instance_key", "provider", "model", "kind", "request", "external_id",
                                 "state", "progress", "result_object_id", "error_code", "error_message",
                                 "usage_call_id", "created_at", "submitted_at", "finished_at", "deadline_at",
                                 "owner_ref"},
            "ai_model_prices": {"video_price_nano"},
            "ai_usage_calls": {"video_seconds", "price_video_nano"},
        }
        expects_video = int(revision) >= 82
        if ("ai_external_jobs" in tables) != expects_video:
            raise ValueError("快照的外部视频任务表与迁移版本不一致")
        for table, required in video_schema.items():
            present = required & {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
            if present != (required if expects_video else set()):
                raise ValueError("快照的视频任务或计费字段与迁移版本不一致")
        media_tables = {"media_objects", "media_storage_locations", "media_storage_settings", "media_volume_reports"}
        if tables & media_tables != (media_tables if int(revision) >= 81 else set()):
            raise ValueError("快照的媒体存储表与迁移版本不一致")
        if ("feature_plugin_states" in tables) != (int(revision) >= 80):
            raise ValueError("快照的插件状态表与迁移版本不一致")
        if "feature_plugin_states" in tables:
            columns = {row[1] for row in db.execute("PRAGMA table_info(feature_plugin_states)")}
            if not {"plugin_id", "enabled", "revision", "updated_at", "last_operation_id"} <= columns:
                raise ValueError("快照的插件状态表不完整")
        has_lease = {"task_workers", "task_lease_store"} & tables
        if (int(revision) >= 66 and len(has_lease) != 2) or (int(revision) < 66 and has_lease):
            raise ValueError("快照的租约表与迁移版本不一致")
        if (int(revision) >= 67) != ("task_execution_slots" in tables):
            raise ValueError("快照的任务占用表与迁移版本不一致")
        work_schema = (
            "task_work_records" in tables,
            any(row[1] == "cancel_requested_at" for row in db.execute("PRAGMA table_info(tasks)")),
            any(row[1] == "deletion_worker_key" for row in db.execute("PRAGMA table_info(projects)")),
            any(row[1] == "external_worker_key" for row in db.execute("PRAGMA table_info(agent_changes)")),
        )
        if any(present != (int(revision) >= 68) for present in work_schema):
            raise ValueError("快照的跨进程取消结构与迁移版本不一致")
        if int(revision) >= 68:
            columns = {row[1] for row in db.execute("PRAGMA table_info(task_work_records)")}
            if not {"work_key", "kind", "project_id", "worker_key", "task_id", "task_key", "queued_at",
                    "execution_key", "operation_id", "state", "evidence"} <= columns:
                raise ValueError("快照的跨进程工作证据不完整")
        outside_engine_tables = {
            "inspiration_generation_claims": {"session_id", "step", "operation_key", "worker_key"},
            "agent_conversation_operations": {"conversation_id", "operation_key", "worker_key"},
            "project_import_preview_quota": {"id", "revision"},
            "project_import_previews": {"token_hash", "user_id", "expires_at", "revision", "size_bytes"},
            "project_import_preview_chunks": {"token_hash", "chunk_index", "ciphertext"},
        }
        outside_engine_columns = {
            "agent_conversations": {"instance_key"},
            "inspiration_sessions": {"state_revision"},
            "backup_runs": {"worker_key", "recovery_worker_key", "execution_host"},
            "backup_artifacts": {"writer_host"},
        }
        expected = int(revision) >= 69
        for table, required in outside_engine_tables.items():
            if (table in tables) != expected:
                raise ValueError("快照的引擎外状态结构与迁移版本不一致")
            if expected and not required <= {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
                raise ValueError("快照的引擎外状态结构不完整")
        for table, required in outside_engine_columns.items():
            present = required & {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
            if present != (required if expected else set()):
                raise ValueError("快照的引擎外状态结构与迁移版本不一致")
        return revision


def restore_sqlite_snapshot(source: Path, destination: Path, *, previous_lock: Path | None = None) -> str:
    """仅创建新副本。旧主库、旧伴随文件和传入的快照由管理员保管。"""
    source = source.resolve(strict=True)
    destination = destination.parent.resolve(strict=True) / destination.name
    journals = ("-journal", "-wal", "-shm")
    if any(os.path.lexists(f"{source}{suffix}") for suffix in journals):
        raise ValueError("来源有 SQLite 日志，请使用完整下载或解密后的单文件快照")
    sidecar = f"{destination}.leases.sqlite3"
    lock = f"{destination}.leases.lock"
    occupied = (sidecar, lock, *(f"{db}{suffix}" for db in (destination, sidecar, lock) for suffix in journals))
    if any(os.path.lexists(name) for name in occupied):
        raise FileExistsError("目标已有租约或 SQLite 伴随文件，请先停机并完整保留原文件")
    with source.open("rb") as original:
        fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        created = os.fstat(fd)
        try:
            with os.fdopen(fd, "wb") as copy:
                shutil.copyfileobj(original, copy, length=1024 * 1024)
                copy.flush()
                os.fsync(copy.fileno())
            revision = _snapshot_revision(destination)
            initialize_cold_copy(destination, previous_lock=previous_lock)
            return revision
        except BaseException:
            # 配对若已创建伴随文件，保留整组以便检查及移走重试，避免只删主库而留下旧锁。
            if (not any(os.path.lexists(name) for name in occupied) and destination.exists()
                    and os.path.samestat(created, destination.lstat())):
                destination.unlink()
            raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="完整下载或解密后的 SQLite 快照")
    parser.add_argument("destination", type=Path, help="已停机、尚未占用的最终主库路径")
    parser.add_argument("--previous-lock", type=Path, help="已移至回滚目录的旧租约锁文件")
    args = parser.parse_args()
    try:
        revision = restore_sqlite_snapshot(args.source, args.destination, previous_lock=args.previous_lock)
    except (OSError, ValueError, sqlite3.Error, SQLiteLeasePairError) as exc:
        parser.exit(1, f"SQLite 恢复失败：{exc}\n")
    print(
        f"已恢复 SQLite 数据库（快照版本：{revision}）。\n"
        "请先核对 DATABASE_URL 指向的数据库路径、目标代码版本和快照版本。\n"
        "如需迁移，请使用目标代码将数据库迁移到目标版本；回退旧版时，"
        "不要运行当前版本的 alembic upgrade head，并保留与旧版匹配的快照结构。"
    )


if __name__ == "__main__":
    main()

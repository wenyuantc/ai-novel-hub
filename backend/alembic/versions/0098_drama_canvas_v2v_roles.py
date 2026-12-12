"""短剧画布 V2V 连线角色（motion_ref / style_ref）与可灵原生视频接入。"""

import json
from contextlib import contextmanager

import sqlalchemy as sa
from alembic import op

revision = "0098"
down_revision = "0097"
branch_labels = None
depends_on = None

OLD_ROLES = "role IN ('default','first_frame','last_frame','reference','audio')"
NEW_ROLES = "role IN ('default','first_frame','last_frame','reference','audio','motion_ref','style_ref')"
_VIDEO_V2V_SETTING_KEYS = (
    "camera_control",
    "motion_strength",
    "video_quality_mode",
    "negative_prompt",
    "character_orientation",
    "subject_binding",
    "motion_brush",
)


@contextmanager
def _sqlite_fk_guard():
    """SQLite 重建父/子表前安全关闭外键检查，结束后恢复 sqlite_sequence 高水位并校验外键。"""
    bind = op.get_bind()
    if bind.dialect.name != "sqlite":
        yield
        return
    enabled = bind.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
    sequences: dict[str, int] = {}
    has_seq = bind.exec_driver_sql(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
    ).first()
    if has_seq:
        for name, seq in bind.exec_driver_sql("SELECT name, seq FROM sqlite_sequence").fetchall():
            sequences[name] = seq
    try:
        if enabled:
            with op.get_context().autocommit_block():
                bind.exec_driver_sql("PRAGMA foreign_keys=OFF")
        yield
        if has_seq:
            existing = set(sa.inspect(bind).get_table_names())
            for name, seq in sequences.items():
                if name not in existing:
                    continue
                result = bind.execute(
                    sa.text(
                        "UPDATE sqlite_sequence SET seq=CASE WHEN seq < :seq THEN :seq ELSE seq END WHERE name=:name"
                    ),
                    {"name": name, "seq": seq},
                )
                if result.rowcount == 0:
                    bind.execute(
                        sa.text("INSERT INTO sqlite_sequence(name, seq) VALUES (:name, :seq)"),
                        {"name": name, "seq": seq},
                    )
        if bind.exec_driver_sql("PRAGMA foreign_key_check").first() is not None:
            raise RuntimeError("短剧画布 0098 迁移后外键校验失败")
    finally:
        if enabled:
            with op.get_context().autocommit_block():
                bind.exec_driver_sql("PRAGMA foreign_keys=ON")


def _decode_json(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


def upgrade():
    dialect = op.get_bind().dialect.name
    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_edges", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_edges_role"), type_="check")
            batch.create_check_constraint("role", NEW_ROLES)


def downgrade():
    db = op.get_bind()
    dialect = db.dialect.name
    if dialect == "postgresql":
        db.exec_driver_sql(
            "LOCK TABLE ai_configs, drama_canvas_edges, drama_canvas_nodes, drama_canvas_workflows "
            "IN ACCESS EXCLUSIVE MODE"
        )
    elif dialect == "sqlite":
        db.execute(sa.text("UPDATE alembic_version SET version_num=version_num"))
    else:
        raise RuntimeError("短剧画布 0098 降级不支持当前数据库")

    if db.exec_driver_sql(
        "SELECT 1 FROM drama_canvas_edges WHERE role IN ('motion_ref', 'style_ref') LIMIT 1"
    ).first():
        raise RuntimeError("仍有短剧画布 V2V 连线角色（motion_ref / style_ref），请先备份或修改后再降级")
    if db.exec_driver_sql(
        "SELECT 1 FROM ai_configs WHERE provider = 'kling' AND model_type = 'video' LIMIT 1"
    ).first():
        raise RuntimeError("仍有可灵原生视频模型配置，请先清理或备份后再降级")

    for (raw_settings,) in db.exec_driver_sql("SELECT settings FROM drama_canvas_nodes WHERE type = 'video'").fetchall():
        settings = _decode_json(raw_settings)
        if settings and any(key in settings for key in _VIDEO_V2V_SETTING_KEYS):
            raise RuntimeError("仍有短剧画布 V2V / 原生视频控制节点设置，请先清理或备份后再降级")

    for (raw_graph,) in db.exec_driver_sql("SELECT graph FROM drama_canvas_workflows").fetchall():
        graph = _decode_json(raw_graph)
        if not graph:
            continue
        for edge in graph.get("edges") if isinstance(graph.get("edges"), list) else []:
            if isinstance(edge, dict) and edge.get("role") in ("motion_ref", "style_ref"):
                raise RuntimeError("仍有包含 V2V 连线角色的画布工作流模板，请先清理或备份后再降级")
        for item in graph.get("nodes") if isinstance(graph.get("nodes"), list) else []:
            if not isinstance(item, dict) or item.get("type") != "video":
                continue
            node_settings = item.get("settings")
            if isinstance(node_settings, dict) and any(key in node_settings for key in _VIDEO_V2V_SETTING_KEYS):
                raise RuntimeError("仍有包含 V2V / 原生视频设置的画布工作流模板，请先清理或备份后再降级")

    sqlite_rebuild = {"recreate": "always"} if dialect == "sqlite" else {}
    with _sqlite_fk_guard():
        with op.batch_alter_table("drama_canvas_edges", **sqlite_rebuild) as batch:
            batch.drop_constraint(op.f("ck_drama_canvas_edges_role"), type_="check")
            batch.create_check_constraint("role", OLD_ROLES)

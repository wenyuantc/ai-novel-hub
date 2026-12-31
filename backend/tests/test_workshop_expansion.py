"""创作工坊扩容：迁移、快照隐私、个人库冲突和首次导入原子性。"""

import asyncio
import json
import shutil
import sqlite3
from contextlib import closing
from copy import deepcopy
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import CheckConstraint, func, inspect, select, text
from sqlalchemy.exc import IntegrityError

from app.models import (
    AdminAuditLog,
    NovelTemplate,
    NovelTemplateImage,
    PromptComponent,
    Skill,
    SkillReference,
    User,
    WorkshopImport,
    WorkshopItem,
    WorkshopLike,
    WorkshopSubmission,
)
from app.plugins.drama.canvas_models import DramaCanvasWorkflow
from app.plugins.drama.services.canvas_stage3d import default_stage3d_settings
from app.schemas.novel_template_snapshot import NovelTemplateSnapshot
from app.schemas.setting_ai_visibility import HIDEABLE_BUILTIN_FIELDS, legacy_ai_settings
from app.schemas.skill import check_slug
from app.services import prompt_component_service, skill_service
from app.services.backups.sqlite_restore import _snapshot_revision
from app.services.workshop_assets import sanitize_novel_template_snapshot
from app.skills import load_builtin
from tests.schema_helpers import isolated_worker_database
from tests.test_drama_canvas_workflows import _enable_drama
from tests.test_setting_fields_migration import _config
from tests.test_task_worker_migration import migration_db as migration_db
from tests.test_workshop import ROOT, approve, prompt, style, submit
from tests.test_workshop import people as people

KINDS = ("skill", "prompt_component", "novel_template", "drama_workflow")


@pytest.fixture(params=["sqlite", "postgresql"])
async def settings_overrides(request, monkeypatch):
    if request.param == "sqlite":
        yield {}
        return
    async with isolated_worker_database(monkeypatch, required=True) as overrides:
        yield overrides


def _verify_workshop_schema(connection, expanded):
    inspector = inspect(connection)
    for model in (WorkshopItem, WorkshopSubmission, WorkshopLike, WorkshopImport):
        table = model.__table__
        columns = {c["name"]: c for c in inspector.get_columns(table.name)}
        assert columns.keys() == set(table.columns.keys())
        assert {
            (fk["constrained_columns"][0], fk["referred_table"], fk["referred_columns"][0], fk["options"]["ondelete"])
            for fk in inspector.get_foreign_keys(table.name)
        } == {(fk.parent.name, fk.column.table.name, fk.column.name, fk.ondelete) for fk in table.foreign_keys}
        if model in (WorkshopLike, WorkshopImport):
            continue
        assert columns["kind"]["type"].length == (table.c.kind.type.length if expanded else 8)
        assert not columns["kind"]["nullable"]
        checks = {c["name"]: c["sqltext"] for c in inspector.get_check_constraints(table.name)}
        if expanded:
            assert (
                checks.keys()
                == {f"ck_{table.name}_kind"}
                == {c.name for c in table.constraints if isinstance(c, CheckConstraint)}
            )
            for kind in ("style", "prompt", *KINDS):
                assert f"'{kind}'" in checks[f"ck_{table.name}_kind"]
        else:
            assert not checks
        indexes = {idx["name"]: idx for idx in inspector.get_indexes(table.name)}
        assert {key: idx["column_names"] for key, idx in indexes.items()} == {
            i.name: [c.name for c in i.columns] for i in table.indexes if expanded or i.name != "ix_workshop_items_kind"
        }
        if model == WorkshopSubmission:
            pending = indexes["uq_workshop_pending_item"]
            assert pending["unique"]
            condition = str(pending["dialect_options"][f"{connection.dialect.name}_where"])
            assert "status" in condition and "'pending'" in condition


async def test_0102_round_trip_guards_and_existing_rows(migration_db):
    cfg, engine = migration_db
    await asyncio.to_thread(command.upgrade, cfg, "0101")
    async with engine.begin() as db:
        await db.execute(text("INSERT INTO users(id,username,password_hash) VALUES(1,'author','x')"))
        await db.execute(
            WorkshopItem.__table__.insert().values(
                id=1,
                kind="style",
                author_id=1,
                name="旧条目",
                category="general",
                content={"tone": "明快"},
                like_count=1,
                download_count=1,
            )
        )
        for i, status in enumerate(("approved", "pending"), 1):
            await db.execute(
                WorkshopSubmission.__table__.insert().values(
                    id=i,
                    item_id=1,
                    submitter_id=1,
                    reviewer_id=1,
                    status=status,
                    kind="style",
                    name="快照",
                    category="general",
                    content={"tone": "明快"},
                )
            )
        for model in (WorkshopLike, WorkshopImport):
            await db.execute(model.__table__.insert().values(item_id=1, user_id=1))
    await asyncio.to_thread(command.upgrade, cfg, "0102")
    async with engine.connect() as db:
        await db.run_sync(_verify_workshop_schema, True)
    for table in ("workshop_items", "workshop_submissions"):
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(text(f"UPDATE {table} SET kind='invalid' WHERE id=1"))
        for kind in KINDS:
            async with engine.begin() as db:
                await db.execute(text(f"UPDATE {table} SET kind=:kind WHERE id=1"), {"kind": kind})
            with pytest.raises(RuntimeError, match="存在扩容工坊资产或投稿记录，拒绝执行有损降级 0102 -> 0101"):
                await asyncio.to_thread(command.downgrade, cfg, "0101")
            async with engine.begin() as db:
                assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "0102"
                assert await db.scalar(text(f"SELECT kind FROM {table} WHERE id=1")) == kind
                await db.execute(text(f"UPDATE {table} SET kind='style' WHERE id=1"))
    for expanded in (True, False):
        if not expanded:
            await asyncio.to_thread(command.downgrade, cfg, "0101")
        async with engine.connect() as db:
            await db.run_sync(_verify_workshop_schema, expanded)
            assert await db.scalar(select(WorkshopItem.content)) == {"tone": "明快"}
            assert await db.scalar(select(WorkshopItem.download_count)) == 1
            for model in (WorkshopLike, WorkshopImport):
                assert (await db.execute(select(model.item_id, model.user_id))).one() == (1, 1)
            assert await db.scalar(select(func.count(WorkshopSubmission.id))) == 2
        with pytest.raises(IntegrityError):
            async with engine.begin() as db:
                await db.execute(text("UPDATE workshop_submissions SET status='pending' WHERE id=1"))


def test_0102_snapshot_version_kind_and_index(tmp_path):
    path = tmp_path / "workshop.db"
    cfg = _config(path)

    def reject(sql):
        broken = tmp_path / "broken.db"
        shutil.copyfile(path, broken)
        with closing(sqlite3.connect(broken)) as db, db:
            db.execute("PRAGMA writable_schema=ON")
            db.execute(sql)
        with pytest.raises(ValueError, match="工坊"):
            _snapshot_revision(broken)

    command.upgrade(cfg, "0101")
    assert _snapshot_revision(path) == "0101"
    reject("UPDATE alembic_version SET version_num='0102'")
    reject("CREATE INDEX ix_workshop_items_kind ON workshop_items(kind)")
    command.upgrade(cfg, "0102")
    assert _snapshot_revision(path) == "0102"
    reject("UPDATE alembic_version SET version_num='0101'")
    reject("DROP INDEX ix_workshop_items_kind")
    reject("UPDATE sqlite_schema SET sql=replace(sql,'(kind)','(name)') WHERE name='ix_workshop_items_kind'")
    reject("DROP TABLE workshop_submissions")
    for table in ("workshop_items", "workshop_submissions"):
        for before, after in (
            ("drama_workflow", "incorrect"),
            ("VARCHAR(32)", "VARCHAR(8)"),
            (f"ck_{table}_kind", "other_check"),
        ):
            reject(f"UPDATE sqlite_schema SET sql=replace(sql,'{before}','{after}') WHERE name='{table}'")
    command.downgrade(cfg, "0101")
    assert _snapshot_revision(path) == "0101"


def _entry(kind, /, **values):
    return {
        "ref": f"{kind}.1",
        "sort": 1,
        "image_ref": f"{kind}.1",
        "ai_settings": {
            **legacy_ai_settings().model_dump(),
            "ai_hidden_builtin_fields": list(HIDEABLE_BUILTIN_FIELDS[kind]),
        },
        **dict.fromkeys(HIDEABLE_BUILTIN_FIELDS[kind], "私密内容"),
        **values,
    }


def _template():
    character = _entry(
        "character",
        name="少侠",
        life_status="dead",
        aliases=[],
        always_in_context=False,
        fields=[
            {"definition_ref": "field.secret", "value": {"option_ref": "option.secret"}},
            {"definition_ref": "field.1", "value": {"entry_ref": "world.secret"}},
        ],
        custom_text_fields=[
            {"name": "密文", "value": "私密内容", "ai_hidden": True},
            {"name": "武器", "value": "剑", "ai_hidden": False},
        ],
        ai_link_refs=["organization.secret", "world.1"],
    )
    world = _entry("world", title="山城", aliases=[], category="place")
    organization = _entry("organization", name="门派", power_level=98, parent_ref="organization.secret")
    career = _entry(
        "career",
        name="侠客",
        kind="main",
        stages=[
            {"ref": "stage.1", "name": "入门", "position": 1, "description": "私密内容"},
        ],
    )

    def private(entry):
        data = {
            **entry,
            "ref": entry["ref"].replace(".1", ".secret"),
            "image_ref": None,
            "ai_settings": {**legacy_ai_settings().model_dump(), "ai_mode": "never"},
        }
        data["name" if "name" in data else "title"] = "私密内容"
        return data

    rule = {"kind": "dropdown", "sort": 1, "tag": None, "definition_ref": "field.secret", "option_ref": "option.secret"}
    tag = {"kind": "tag", "sort": 2, "tag": "主线", "definition_ref": None, "option_ref": None}
    category = {"ref": "category.1", "name": "分类", "applicable_types": ["character"], "match_mode": "all", "sort": 1}
    membership = {
        "organization_ref": "organization.1",
        "character_ref": "character.1",
        "position": "掌门",
        "status": "active",
        "note": "",
    }
    assignment = {
        "character_ref": "character.1",
        "career_ref": "career.1",
        "stage_ref": "stage.1",
        "role": "main",
        "note": "",
    }
    return {
        "format": "ainovel.novel-template",
        "version": 1,
        "config": None,
        "characters": [character, private(character)],
        "world_settings": [world, private(world)],
        "organizations": [organization, {**private(organization), "parent_ref": None}],
        "careers": [
            career,
            {**private(career), "kind": "sub", "stages": [{**career["stages"][0], "ref": "stage.secret"}]},
        ],
        "field_definitions": [
            {
                "ref": "field.secret",
                "label": "私密内容",
                "field_type": "dropdown",
                "applicable_types": ["character"],
                "ai_hidden": True,
                "options": [{"ref": "option.secret", "label": "私密选项"}],
            },
            {
                "ref": "field.1",
                "label": "故乡",
                "field_type": "reference",
                "applicable_types": ["character"],
                "reference_types": ["world.place"],
            },
        ],
        "categories": [
            {**category, "rules": [rule, tag]},
            {**category, "ref": "category.secret", "name": "私密分类", "rules": [rule]},
        ],
        "relationship_types": [
            {"ref": "rel.1", "origin": "project", "category": "other", "role_a": "甲", "role_b": "乙", "sort": 1}
        ],
        "relationships": [
            {
                "a_ref": "character.secret",
                "b_ref": "character.1",
                "type_ref": "rel.1",
                "intimacy": 5,
                "status": "normal",
                "description": "私密关系",
            }
        ],
        "memberships": [
            membership,
            {**membership, "organization_ref": "organization.secret", "note": "私密成员"},
            {**membership, "character_ref": "character.secret", "note": "私密成员"},
        ],
        "assignments": [
            assignment,
            {**assignment, "character_ref": "character.secret", "note": "私密挂接"},
            {
                **assignment,
                "career_ref": "career.secret",
                "stage_ref": "stage.secret",
                "role": "sub",
                "note": "私密挂接",
            },
        ],
        "outlines": [
            {
                "ref": "outline.1",
                "title": "遇见",
                "summary": "",
                "sort": 1,
                "volume_no": 1,
                "volume_title": "",
                "plans": [
                    {
                        "title": "故人",
                        "summary": "",
                        "key_events": [],
                        "character_refs": ["character.1", "character.secret"],
                        "emotion": "",
                        "goal": "",
                        "est_words": 1000,
                        "seq": 1,
                    }
                ],
            }
        ],
    }


def _skill(**changes):
    return {
        "slug": "novel-skill",
        "skill_category": "叙事",
        "triggers": ["/叙事", "叙事"],
        "body": "流程 {{主角}}",
        "inputs": [{"name": "主角", "label": "主角", "required": True}],
        "references": [{"title": "乙", "content": "第一项"}, {"title": "甲", "content": "第二项"}],
        **changes,
    }


def _graph():
    stage = default_stage3d_settings()
    stage["actors"][0]["character_id"] = 7654321
    return {
        "nodes": [
            {"key": "a", "type": "stage3d", "settings": {"stage3d": stage}},
            {"key": "b", "type": "image", "settings": {"ai_config_id": 321}},
            {"key": "c", "type": "video", "settings": {"duration_seconds": 5}},
        ],
        "edges": [
            {"source_key": "a", "target_key": "b", "role": "reference"},
            {"source_key": "b", "target_key": "c", "role": "first_frame"},
        ],
    }


def _asset(kind, **changes):
    if kind == "skill":
        content = _skill()
    elif kind == "prompt_component":
        content = {"slug": "fiction", "content": "写得简洁"}
    elif kind == "novel_template":
        content = {"snapshot": _template(), "counts": {"images": 99}, "include_config": True}
    else:
        content = {"graph": _graph(), "node_count": 900}
    return {"kind": kind, "name": "故事资源", "description": "说明", "content": content, **changes}


def _assert_template_clean(content):
    assert content["counts"] == {
        "characters": 1,
        "world_settings": 1,
        "organizations": 1,
        "careers": 1,
        "outlines": 1,
        "images": 0,
    }
    assert content["include_config"] is False
    snapshot = NovelTemplateSnapshot.model_validate(content["snapshot"])
    encoded = snapshot.model_dump_json()
    assert all(s not in encoded for s in ("私密", ".secret", "密文", '"never"', '"ai_hidden":true'))
    assert not snapshot.relationships and len(snapshot.memberships) == len(snapshot.assignments) == 1
    assert snapshot.outlines[0].plans[0].character_refs == ["character.1"]
    assert len(snapshot.categories) == len(snapshot.categories[0].rules) == 1
    assert snapshot.categories[0].rules[0].tag == "主线"
    assert len(snapshot.field_definitions) == 1
    char = snapshot.characters[0]
    assert char.ai_link_refs == ["world.1"] and char.life_status == "alive"
    assert len(char.fields) == 1 and char.fields[0].value is None
    assert [f.value for f in char.custom_text_fields] == ["剑"]
    org = snapshot.organizations[0]
    assert org.parent_ref is None and org.power_level is None
    stage = snapshot.careers[0].stages[0]
    assert stage.description == "" and stage.name == "入门" and stage.ref == snapshot.assignments[0].stage_ref
    for entry in (char, snapshot.world_settings[0], org, snapshot.careers[0]):
        assert entry.image_ref is None and entry.ai_settings.ai_hidden_builtin_fields == []
    again, counts, report = sanitize_novel_template_snapshot(content["snapshot"])
    assert again == snapshot and counts == content["counts"]
    assert not any(vars(report).values())


def _assert_graph_clean(content):
    assert (content["node_count"], content["edge_count"], content["group_count"]) == (3, 2, 0)
    nodes = content["graph"]["nodes"]
    assert nodes[0]["settings"]["stage3d"]["actors"][0]["character_id"] is None
    assert "ai_config_id" not in json.dumps(content)


async def _sources(app):
    async with app.state.sessionmaker() as db:
        owner = await db.scalar(select(User.id).where(User.username == "author"))
        other = await db.scalar(select(User.id).where(User.username == "reader"))
        skill = Skill(
            owner_user_id=owner,
            name="技能",
            description="说明",
            slug="story",
            category="叙事",
            triggers=["叙事"],
            inputs=_skill()["inputs"],
            body="先 {{> fiction }}\n再 {{>fiction}} {{主角}}",
        )
        component = PromptComponent(user_id=owner, name="提示", slug="fiction", content="写得简洁")
        template = NovelTemplate(
            owner_id=owner,
            name="模板",
            description="长" * 800,
            source_title="私密书名",
            snapshot=_template(),
            counts={},
        )
        workflow = DramaCanvasWorkflow(owner_id=owner, name="分镜", graph=_graph())
        db.add_all(
            [
                skill,
                component,
                template,
                workflow,
                PromptComponent(user_id=other, name="提示", slug="fiction", content="他人组件"),
            ]
        )
        await db.flush()
        for index, ref in reversed(list(enumerate(_skill()["references"]))):
            db.add(SkillReference(skill_id=skill.id, sort=index, **ref))
        ids = dict(zip(KINDS, [skill.id, component.id, template.id, workflow.id], strict=True))
        await db.commit()
        return ids


async def _prepare(client, kind, source_id, **extra):
    return await client.post(ROOT + "/prepare", json={"kind": kind, "source_id": source_id, **extra})


async def test_prepare_owned_sources_and_strict_submission(app, people):
    author, reader, admin = people
    ids = await _sources(app)
    disabled = await _prepare(author, "drama_workflow", ids["drama_workflow"])
    assert disabled.status_code == 409 and disabled.json()["code"] == "feature_plugin_disabled"
    for client, route in ((author, "/submissions"), (admin, "/admin/items")):
        direct_disabled = await client.post(ROOT + route, json=_asset("drama_workflow"))
        assert direct_disabled.status_code == 409 and direct_disabled.json()["code"] == "feature_plugin_disabled"
    await _enable_drama(admin)
    for kind, source_id in ids.items():
        assert (await _prepare(reader, kind, source_id)).status_code == 404
        response = await _prepare(author, kind, source_id)
        assert response.status_code == 200, response.text
        data = response.json()
        content = data["content"]
        assert data["kind"] == kind and data["name"] and len(data["description"]) <= 500
        assert data["byte_size"] == len(json.dumps(content, separators=(",", ":"), ensure_ascii=False).encode())
        notices = "".join(data["notices"])
        if kind == "skill":
            assert "2 处" in notices and "1 个" in notices
            assert content["body"] == "先 写得简洁\n再 写得简洁 {{主角}}"
            assert content["references"] == _skill()["references"] and content["inputs"][0]["required"]
        elif kind == "prompt_component":
            assert data["notices"] == [] and content == {"slug": "fiction", "content": "写得简洁"}
        elif kind == "novel_template":
            assert "4 个私密" in notices and "23 项隐藏" in notices and "4 张" in notices
            assert "私密书名" not in response.text
            _assert_template_clean(content)
        else:
            assert "1 处" in notices and "角色绑定" in notices
            _assert_graph_clean(content)
        submitted = await submit(author, {key: data[key] for key in ("kind", "name", "description", "content")})
        assert submitted["content"] == content
    async with app.state.sessionmaker() as db:
        global_id = await db.scalar(select(Skill.id).where(Skill.owner_user_id.is_(None)))
        source = await db.get(NovelTemplate, ids["novel_template"])
        assert source.snapshot == _template() and len(source.description) == 800
        assert "{{>" in (await db.get(Skill, ids["skill"])).body
    assert (await _prepare(admin, "skill", global_id)).status_code == 404
    assert (await _prepare(author, "skill", ids["skill"], owner_id=123)).status_code == 422
    assert (await _prepare(author, "style", 1)).status_code == 422
    assert (await _prepare(author, "skill", 0)).status_code == 422

    direct = _skill(body="正文\n{{> fiction }}")
    saved = await submit(author, _asset("skill", content=direct))
    assert saved["content"]["body"] == "正文\n写得简洁"
    assert saved["content"]["triggers"] == ["叙事"] and saved["content"]["references"] == direct["references"]
    assert saved["content"]["inputs"][0]["name"] == "主角"


async def test_prepare_missing_component_empty_and_large_template(app, people):
    author, _, _ = people
    ids = await _sources(app)
    empty = {
        "format": "ainovel.novel-template",
        "version": 1,
        "config": None,
        "world_settings": _template()["world_settings"][1:],
    }
    async with app.state.sessionmaker() as db:
        (await db.get(Skill, ids["skill"])).body = "标题\n正文\n{{> missing }}"
        (await db.get(NovelTemplate, ids["novel_template"])).snapshot = empty
        await db.commit()
    missing = await _prepare(author, "skill", ids["skill"])
    assert missing.status_code == 400 and missing.json()["errors"][0]["line"] == 3
    response = await _prepare(author, "novel_template", ids["novel_template"])
    assert response.status_code == 400 and "脱敏后" in response.json()["detail"]
    assert (
        await author.post(ROOT + "/submissions", json=_asset("novel_template", content={"snapshot": empty}))
    ).status_code == 400

    for length in (1024 * 1024, 1024 * 1024 - 3000):
        async with app.state.sessionmaker() as db:
            large = {
                **empty,
                "world_settings": [
                    _entry(
                        "world",
                        category="rule",
                        title="法则",
                        aliases=[],
                        ai_settings=legacy_ai_settings().model_dump(),
                        content="x" * length,
                    )
                ],
            }
            (await db.get(NovelTemplate, ids["novel_template"])).snapshot = large
            await db.commit()
        response = await _prepare(author, "novel_template", ids["novel_template"])
        assert response.status_code == 400 and "精简模板范围" in response.json()["detail"]


async def test_asset_validation_and_official_presets(app, people):
    author, _, admin = people
    await _enable_drama(admin)
    builtin = load_builtin()[0]
    skill = _asset(
        "skill",
        content={
            "slug": "renamed",
            "skill_category": builtin["category"],
            "triggers": builtin["triggers"],
            "body": builtin["body"],
            "inputs": [],
            "references": [],
        },
    )
    # 改变了顺序、标识与布局的文生图标准流，内容与连线不变。
    graph = {
        "nodes": [
            {"key": "pic", "type": "image", "settings": {"aspect_ratio": "16:9"}},
            {"key": "input", "type": "text", "text": "电影级中景镜头，人物神情克制，柔和侧逆光，胶片颗粒质感。"},
        ],
        "edges": [{"source_key": "input", "target_key": "pic", "role": "default"}],
    }
    workflow = _asset("drama_workflow", content={"graph": graph})
    agent_preset = {
        "nodes": [
            {"key": "a", "type": "image", "text": "3x3 宫格分镜草图"},
            {
                "key": "b",
                "type": "script",
                "text": "输入本场剧情大纲，自动拆解 6 镜结构化分镜",
                "settings": {"shot_count": 6},
            },
        ],
        "edges": [{"source_key": "b", "target_key": "a"}],
    }
    for data in (skill, workflow, _asset("drama_workflow", content={"graph": agent_preset})):
        response = await author.post(ROOT + "/submissions", json=data)
        assert response.status_code == 400 and "内置" in response.json()["detail"]
        published = await admin.post(ROOT + "/admin/items", json=data)
        assert published.status_code == 201 and published.json()["is_official"]
    assert (await submit(admin, skill))["status"] == "approved"
    graph["nodes"][0]["settings"]["aspect_ratio"] = "9:16"
    assert (await submit(author, workflow))["status"] == "pending"
    for body in ("第一行\n{{> wrong_slug }}", "第一行\n{{>missing}}"):
        response = await author.post(ROOT + "/submissions", json=_asset("skill", content=_skill(body=body)))
        assert response.status_code == 400 and response.json()["errors"][0]["line"] == 2
    bad_skills = [
        _skill(slug="BAD"),
        _skill(body=" "),
        _skill(skill_category="x" * 31),
        _skill(triggers=[str(i) for i in range(11)]),
        _skill(inputs=_skill()["inputs"] * 2),
        _skill(references=[{"title": "../bad", "content": ""}]),
        _skill(references=_skill()["references"] * 11),
        _skill(references=[{"title": "错误", "content": "a" * 100001}]),
        _skill(unknown="外部字段"),
    ]
    bad_graphs = [
        {
            "nodes": [{"key": "a", "type": "text"}, {"key": "b", "type": "text"}],
            "edges": [{"source_key": "a", "target_key": "b"}, {"source_key": "b", "target_key": "a"}],
        },
        {"nodes": [{"key": "a", "type": "video", "settings": {"duration_seconds": 301}}]},
        {"nodes": [{"key": "a", "type": "text"}, {"key": "a", "type": "text"}]},
        {"nodes": [{"key": "a", "type": "text", "group_key": "missing"}]},
    ]
    invalid = [
        *[_asset("skill", content=c) for c in bad_skills],
        *[_asset("drama_workflow", content={"graph": g}) for g in bad_graphs],
        *[_asset("prompt_component", content={"slug": "a", "content": s}) for s in ("{{>a}}", " ", "x" * 20001)],
        _asset("novel_template", content={"snapshot": {**_template(), "owner_id": 9}}),
        _asset("novel_template", content={"snapshot": _template(), "private": {}}),
        *[_asset(k, prompt_key="chapter.generate") for k in KINDS],
    ]
    for data in invalid:
        response = await author.post(ROOT + "/submissions", json=data)
        assert response.status_code == 400, response.text[:200]
    async with app.state.sessionmaker() as db:
        audit = (await db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == "workshop.publish"))).all()
        assert len(audit) == 4 and all(log.summary["body_chars_after"] > 0 for log in audit)


def _summary(item):
    return {key: v for key, v in item["summary"].items() if v is not None}


async def test_summaries_include_legacy_kinds(people):
    _, _, admin = people
    old_style = style(content={"tone": "朴素", "sample": "春风又绿江南岸。"})
    saved = (await admin.post(ROOT + "/admin/items", json=old_style)).json()
    assert _summary(saved) == {"filled_fields": 2, "has_sample": True}
    data = prompt()
    saved = (await admin.post(ROOT + "/admin/items", json=data)).json()
    assert _summary(saved) == {"prompt_key": data["prompt_key"], "char_count": sum(map(len, data["content"].values()))}
    for bad in (style(content={"tone": 5}), prompt(content={"user": ["错误"]})):
        assert (await admin.post(ROOT + "/admin/items", json=bad)).status_code == 422


_SUMMARIES = {
    "skill": {
        "slug": "novel-skill",
        "skill_category": "叙事",
        "triggers": ["叙事"],
        "input_count": 1,
        "reference_count": 2,
        "char_count": len(_skill()["body"]),
    },
    "prompt_component": {"slug": "fiction", "char_count": 4},
    "novel_template": {
        "include_config": False,
        "counts": {"characters": 1, "world_settings": 1, "organizations": 1, "careers": 1, "outlines": 1, "images": 0},
    },
    "drama_workflow": {
        "node_count": 3,
        "edge_count": 2,
        "group_count": 0,
        "node_type_counts": {"stage3d": 1, "image": 1, "video": 1},
    },
}
_ASSETS = {
    "skill": (Skill, "skill_id"),
    "prompt_component": (PromptComponent, "component_id"),
    "novel_template": (NovelTemplate, "novel_template_id"),
    "drama_workflow": (DramaCanvasWorkflow, "workflow_id"),
}


@pytest.mark.parametrize("kind", KINDS)
async def test_review_and_import_lifecycle(app, people, kind):
    author, reader, admin = people
    if kind == "drama_workflow":
        await _enable_drama(admin)
    submission = await submit(author, _asset(kind, is_anonymous=True))
    assert submission["status"] == "pending"
    assert (await reader.get(ROOT + f"/submissions/{submission['id']}")).status_code == 404
    review = (await admin.get(ROOT + "/admin/submissions")).json()["items"][0]
    assert review["author_username"] == "author"
    if kind == "novel_template":
        _assert_template_clean(submission["content"])
    if kind == "drama_workflow":
        _assert_graph_clean(submission["content"])
    item_id = await approve(admin, submission)
    url = ROOT + f"/items/{item_id}"
    detail = (await reader.get(url)).json()
    assert detail["content"] == submission["content"]
    assert detail["author_name"] is None and detail["author_username"] is None and "author_id" not in detail
    assert not detail["is_official"] and not detail["imported"]
    assert (await admin.get(url)).json()["author_username"] == "author"
    assert _summary(detail) == _SUMMARIES[kind]
    for client, route in ((reader, "/items"), (author, "/mine/items")):
        page = (await client.get(ROOT + route, params={"kind": kind})).json()
        assert page["total"] == 1 and _summary(page["items"][0]) == _SUMMARIES[kind]
        assert page["items"][0]["content"] == detail["content"]

    response = await reader.post(url + "/import")
    assert response.status_code == 200, response.text
    imported = response.json()
    assert imported["download_count"] == 1 and imported["imported"]
    model, id_field = _ASSETS[kind]
    async with app.state.sessionmaker() as db:
        reader_id = await db.scalar(select(User.id).where(User.username == "reader"))
        row = await db.get(model, imported[id_field])
        assert row.name == imported["imported_name"] == detail["name"]
        assert row.description == detail["description"]
        assert imported["imported_slug"] == detail["content"].get("slug")
        if kind == "skill":
            assert row.owner_user_id == reader_id and row.slug == "novel-skill"
            assert row.body == _skill()["body"] and row.inputs == detail["content"]["inputs"]
            assert row.triggers == ["叙事"] and row.category == "叙事"
            refs = await skill_service.references_of(db, row.id)
            assert [{"title": r.title, "content": r.content} for r in refs] == _skill()["references"]
        elif kind == "prompt_component":
            assert (
                row.user_id == reader_id and row.revision == 1 and row.slug == "fiction" and row.content == "写得简洁"
            )
        elif kind == "novel_template":
            assert row.owner_id == reader_id and row.snapshot == detail["content"]["snapshot"]
            assert row.source_title == "创作工坊：故事资源" and row.revision == 1
            assert row.counts == detail["content"]["counts"] and not await db.scalar(select(NovelTemplateImage.id))
        else:
            assert row.owner_id == reader_id and row.graph == detail["content"]["graph"]
    if kind == "novel_template":
        result = await reader.post(
            f"/api/v1/novel-templates/{imported[id_field]}/projects",
            json={
                "title": "工坊新书",
                "intent_key": str(uuid4()),
                "expected_revision": 1,
            },
        )
        assert result.status_code == 201, result.text
        assert result.json()["title"] == "工坊新书"

    assert (await reader.post(url + "/like")).status_code == 200
    update = _asset(kind, item_id=item_id, name="第二版")
    change = update["content"]
    if kind == "skill":
        change["body"] += "修改"
    elif kind == "prompt_component":
        change["content"] += "修改"
    elif kind == "novel_template":
        change["snapshot"]["outlines"][0]["title"] = "重逢"
    else:
        change["graph"]["nodes"][1]["text"] = "新提示"
    pending = await submit(author, update)
    before = (await reader.get(url)).json()
    assert before["content"] == detail["content"] and before["name"] == "故事资源"
    assert before["like_count"] == before["download_count"] == 1
    assert await approve(admin, pending) == item_id
    after = (await reader.get(url)).json()
    assert after["name"] == "第二版" and after["content"] == pending["content"]
    assert after["like_count"] == after["download_count"] == 1
    async with app.state.sessionmaker() as db:
        audit = await db.scalar(
            select(AdminAuditLog).where(
                AdminAuditLog.action == "workshop.approve",
                AdminAuditLog.target_id == pending["id"],
            )
        )
        assert audit.summary["body_chars_before"] > 0 and audit.summary["body_chars_after"] > 0
    rejected = await submit(author, update)
    result = await admin.post(ROOT + f"/admin/submissions/{rejected['id']}/reject", json={"note": "调整说明"})
    assert result.json()["status"] == "rejected"
    withdrawn = await submit(author, update)
    assert (await author.post(ROOT + f"/submissions/{withdrawn['id']}/withdraw")).json()["status"] == "cancelled"
    assert (await admin.post(url + "/hide")).json()["status"] == "hidden"
    assert (await reader.get(url)).status_code == 404
    assert (await admin.post(url + "/unhide")).json()["status"] == "active"
    assert (await admin.delete(ROOT + f"/admin/items/{item_id}")).status_code == 204
    async with app.state.sessionmaker() as db:
        assert await db.get(model, imported[id_field]) is not None
        actions = set(await db.scalars(select(AdminAuditLog.action)))
        assert {"workshop.hide", "workshop.unhide", "workshop.delete"} <= actions


async def _publish(admin, data):
    response = await admin.post(ROOT + "/admin/items", json=data)
    assert response.status_code == 201, response.text
    assert response.json()["is_official"]
    return response.json()


async def _counts(app, kind, item_id):
    model, _ = _ASSETS[kind]
    async with app.state.sessionmaker() as db:
        return (
            await db.scalar(select(func.count(model.id))),
            await db.scalar(select(func.count(SkillReference.id))),
            await db.scalar(select(func.count()).select_from(WorkshopImport).where(WorkshopImport.item_id == item_id)),
            (await db.get(WorkshopItem, item_id)).download_count,
        )


@pytest.mark.parametrize("kind", KINDS)
async def test_conflicts_and_rename_have_no_unintended_side_effects(app, people, kind):
    _, reader, admin = people
    if kind == "drama_workflow":
        await _enable_drama(admin)
    data = _asset(kind, name="名" * 100)
    has_slug = kind in ("skill", "prompt_component")
    if has_slug:
        data["content"]["slug"] = "a" * 48
    existing = await _publish(admin, data)
    assert (await reader.post(ROOT + f"/items/{existing['id']}/import")).status_code == 200
    item = await _publish(admin, data)
    url = ROOT + f"/items/{item['id']}/import"
    initial = await _counts(app, kind, item["id"])
    assert initial[-2:] == (0, 0)
    conflict = await reader.post(url)
    assert conflict.status_code == 409
    info = conflict.json()
    assert info["code"] == "workshop_import_conflict" and info["kind"] == kind
    assert info["conflict_name"] and info["conflict_slug"] is has_slug
    assert 0 < len(info["suggested_name"]) <= 100 and info["suggested_name"] != data["name"]
    if has_slug:
        assert check_slug(info["suggested_slug"]) != data["content"]["slug"]
    else:
        assert info["suggested_slug"] is None
    rename = {"on_conflict": "rename"}
    attempts = [{"target_name": data["name"]}]
    if has_slug:
        attempts.extend(
            [
                {"target_name": "可用名称", "target_slug": data["content"]["slug"]},
                {"target_name": data["name"], "target_slug": "available"},
            ]
        )
    for values in attempts:
        result = await reader.post(url, json=rename | values)
        assert result.status_code == 409 and result.json()["code"] == "workshop_import_conflict"
        assert result.json()["conflict_name"] is (values["target_name"] == data["name"])
        assert result.json()["conflict_slug"] is (has_slug and values.get("target_slug") != "available")
    assert await _counts(app, kind, item["id"]) == initial

    result = await reader.post(url, json=rename)
    assert result.status_code == 200, result.text
    copied = result.json()
    assert copied["imported_name"] == info["suggested_name"] and copied["imported_slug"] == info["suggested_slug"]
    assert copied["download_count"] == 1
    next_choice = (await reader.post(url, json={})).json()
    assert next_choice["suggested_name"] != copied["imported_name"]
    if has_slug:
        assert next_choice["suggested_slug"] != copied["imported_slug"]
    for key, value in (("target_name", "  手动名称  "), ("target_slug", "chosen-slug")):
        if key == "target_slug" and not has_slug:
            continue
        again = await reader.post(url, json=rename | {key: value})
        assert again.status_code == 200 and again.json()["download_count"] == 1
        assert again.json()[key.replace("target", "imported")] == value.strip()
    assert (await _counts(app, kind, item["id"]))[-2:] == (1, 1)
    for invalid in ({"target_name": " "}, {"target_slug": "_Bad"}, {"on_conflict": "replace"}, {"unknown": 1}):
        assert (await reader.post(url, json=invalid)).status_code == 422


async def test_quotas_and_disabled_workflow_precede_conflicts(app, people):
    _, reader, admin = people
    revision = await _enable_drama(admin)
    saved = await admin.patch(
        "/api/v1/admin/plugins/drama/settings", json={"revision": 0, "changes": {"max_workflows_per_user": 1}}
    )
    assert saved.status_code == 200, saved.text
    async with app.state.sessionmaker() as db:
        owner = await db.scalar(select(User.id).where(User.username == "reader"))
        db.add_all(
            Skill(owner_user_id=owner, slug=f"copy-{i}", name="故事资源")
            for i in range(skill_service.MAX_SKILLS_PER_OWNER)
        )
        db.add_all(
            PromptComponent(user_id=owner, slug=f"part-{i}", name="故事资源")
            for i in range(prompt_component_service.MAX_COMPONENTS)
        )
        db.add(DramaCanvasWorkflow(owner_id=owner, name="故事资源", graph=_graph()))
        await db.commit()
    for kind, error in (
        ("skill", "skill_limit_reached"),
        ("prompt_component", "component_limit_reached"),
        ("drama_workflow", "canvas_workflow_limit_reached"),
    ):
        item = await _publish(admin, _asset(kind))
        before = await _counts(app, kind, item["id"])
        route = ROOT + f"/items/{item['id']}/import"
        result = await reader.post(route)
        assert result.status_code == 400 and result.json()["code"] == error, result.text
        if kind == "drama_workflow":
            await _enable_drama(admin, enabled=False, revision=revision)
            disabled = await reader.post(route, json={"on_conflict": "rename"})
            assert disabled.status_code == 409 and disabled.json()["code"] == "feature_plugin_disabled"
        assert await _counts(app, kind, item["id"]) == before


async def test_revalidate_graph_and_template_at_import(app, people):
    _, reader, admin = people
    await _enable_drama(admin)
    for kind in ("novel_template", "drama_workflow"):
        item = await _publish(admin, _asset(kind))
        bad_content = deepcopy(item["content"])
        if kind == "novel_template":
            bad_content["snapshot"]["assignments"][0]["stage_ref"] = "missing"
        else:
            # 仍满足平台安全硬上限，但超过当前实例的动态时长上限。
            bad_content["graph"]["nodes"][-1]["settings"]["duration_seconds"] = 31
        async with app.state.sessionmaker() as db:
            (await db.get(WorkshopItem, item["id"])).content = bad_content
            await db.commit()
        before = await _counts(app, kind, item["id"])
        result = await reader.post(ROOT + f"/items/{item['id']}/import")
        assert result.status_code == 400
        assert await _counts(app, kind, item["id"]) == before


async def test_concurrent_import_is_serialized_and_counts_once(app, people):
    _, reader, admin = people
    item = await _publish(admin, _asset("prompt_component"))
    url = ROOT + f"/items/{item['id']}/import"
    results = await asyncio.gather(reader.post(url), reader.post(url))
    assert sorted(r.status_code for r in results) == [200, 409]
    assert next(r.json()["code"] for r in results if r.status_code == 409) == "workshop_import_conflict"
    copies = await asyncio.gather(*(reader.post(url, json={"on_conflict": "rename"}) for _ in range(2)))
    assert all(r.status_code == 200 and r.json()["download_count"] == 1 for r in copies)
    assert len({r.json()["imported_slug"] for r in copies}) == 2
    assert await _counts(app, "prompt_component", item["id"]) == (3, 0, 1, 1)


async def test_config_only_and_read_permission_without_publish(people):
    from tests.helpers import create_project
    from tests.rbac_helpers import assign_roles, create_role
    from tests.test_novel_templates import _save

    author, reader, admin = people
    project = await create_project(author, genre="武侠")
    source = await _save(author, project["id"])
    draft = (await _prepare(author, "novel_template", source["id"])).json()
    assert draft["content"]["include_config"] and not any(draft["content"]["counts"].values())
    assert draft["content"]["snapshot"]["config"]["genre"] == "武侠"
    pending = await submit(author, _asset("novel_template", content=draft["content"], is_anonymous=True))
    item_id = await approve(admin, pending)
    user_id = (await reader.get("/api/v1/auth/me")).json()["id"]
    role = await create_role(admin, "工坊只读", ["workshop.read"])
    await assign_roles(admin, user_id, [role["id"]])
    assert (await reader.get(ROOT + f"/items/{item_id}")).json()["author_username"] == "author"
    assert (await _prepare(reader, "novel_template", source["id"])).status_code == 404
    assert (await submit(reader, _asset("skill")))["status"] == "pending"
    assert (await reader.post(ROOT + "/admin/items", json=_asset("skill"))).status_code == 403


async def test_import_rolls_back_after_inserting_receipt(app, people, monkeypatch):
    from app.core.errors import BadRequestError
    from app.services import workshop_service

    _, reader, admin = people
    item = await _publish(admin, _asset("skill"))
    initial = await _counts(app, "skill", item["id"])
    insert = workshop_service._insert_once

    async def fail_after_receipt(db, model, item_id, user_id):
        assert await insert(db, model, item_id, user_id)
        assert await db.scalar(select(func.count(SkillReference.id))) == initial[1] + 2
        raise BadRequestError("模拟导入中断")

    monkeypatch.setattr(workshop_service, "_insert_once", fail_after_receipt)
    response = await reader.post(ROOT + f"/items/{item['id']}/import")
    assert response.status_code == 400 and response.json()["detail"] == "模拟导入中断"
    assert await _counts(app, "skill", item["id"]) == initial


async def test_name_or_slug_alone_conflicts_and_suggestions_can_be_accepted(app, people):
    _, reader, admin = people
    first = await _publish(admin, _asset("skill"))
    assert (await reader.post(ROOT + f"/items/{first['id']}/import")).status_code == 200
    for name, slug, name_conflict in (("不同名", "novel-skill", False), ("故事资源", "new-slug", True)):
        item = await _publish(admin, _asset("skill", name=name, content=_skill(slug=slug)))
        route = ROOT + f"/items/{item['id']}/import"
        before = await _counts(app, "skill", item["id"])
        conflict = await reader.post(route)
        assert conflict.status_code == 409
        info = conflict.json()
        assert info["conflict_name"] is name_conflict and info["conflict_slug"] is not name_conflict
        assert (info["suggested_name"] != name) is name_conflict
        assert (info["suggested_slug"] == slug) is name_conflict
        assert await _counts(app, "skill", item["id"]) == before
        result = await reader.post(route, json={
            "on_conflict": "rename", "target_name": info["suggested_name"], "target_slug": info["suggested_slug"],
        })
        assert result.status_code == 200 and result.json()["download_count"] == 1

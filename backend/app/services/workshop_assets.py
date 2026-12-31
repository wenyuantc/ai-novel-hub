"""创作工坊的个人资产快照、脱敏、摘要与导入。事务由工坊服务统一提交。"""

import hashlib
import json
from collections import Counter
from dataclasses import dataclass
from functools import cache
from typing import Any

import anyio
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai import components
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.models import NovelTemplate, PromptComponent, Skill, SkillReference, User, WorkshopItem
from app.plugins import state as plugin_state
from app.plugins.drama.canvas_models import DramaCanvasWorkflow
from app.plugins.drama.canvas_schemas import CanvasWorkflowGraph
from app.plugins.drama.services import canvas_workflows
from app.plugins.drama.settings import DRAMA_HARD_LIMITS, DramaSettings, get_drama_settings
from app.schemas.novel_template_snapshot import NovelTemplateSnapshot
from app.schemas.setting_ai_visibility import HIDEABLE_BUILTIN_FIELDS
from app.schemas.skill import BODY_LIMIT
from app.schemas.workshop import (
    MAX_BODY_BYTES,
    WorkshopAssetKind,
    WorkshopComponentContent,
    WorkshopContentSummary,
    WorkshopImportRequest,
    WorkshopPrepareOut,
    WorkshopSkillContent,
    WorkshopSubmit,
)
from app.services import authorization_service as authz
from app.services import (
    component_lookup,
    novel_template_service,
    prompt_component_service,
    skill_service,
    style_service,
)
from app.skills import load_builtin

_ENTRY_GROUPS = {
    "characters": "character",
    "world_settings": "world",
    "organizations": "organization",
    "careers": "career",
}


@dataclass
class SanitizationReport:
    stripped_private_entries: int = 0
    stripped_hidden_fields: int = 0
    stripped_images: int = 0


def sanitize_novel_template_snapshot(
    raw_snapshot: dict[str, Any],
) -> tuple[NovelTemplateSnapshot, dict[str, int], SanitizationReport]:
    # 先按白名单验证输入图，再在独立副本上操作，避免污染本人的模板或已审核快照。
    data = novel_template_service._validate_json(raw_snapshot).model_dump(mode="json")
    report = SanitizationReport()
    removed = set()
    for group in _ENTRY_GROUPS:
        for entry in data[group]:
            report.stripped_images += int(entry["image_ref"] is not None)
            if entry["ai_settings"]["ai_mode"] == "never":
                removed.add(entry["ref"])
        data[group] = [e for e in data[group] if e["ref"] not in removed]
    report.stripped_private_entries = len(removed)

    hidden = {d["ref"] for d in data["field_definitions"] if d["ai_hidden"]}
    report.stripped_hidden_fields = len(hidden)
    data["field_definitions"] = [d for d in data["field_definitions"] if d["ref"] not in hidden]
    for category in data["categories"]:
        category["rules"] = [rule for rule in category["rules"] if rule["definition_ref"] not in hidden]
    data["categories"] = [category for category in data["categories"] if category["rules"]]

    for group, kind in _ENTRY_GROUPS.items():
        for entry in data[group]:
            entry["fields"] = [f for f in entry["fields"] if f["definition_ref"] not in hidden]
            for field in entry["fields"]:
                # check_graph 已保证仅 reference 字段可携带 entry_ref。
                value = field["value"]
                if isinstance(value, dict) and value.get("entry_ref") in removed:
                    field["value"] = None
            custom = entry["custom_text_fields"]
            entry["custom_text_fields"] = [f for f in custom if not f["ai_hidden"]]
            report.stripped_hidden_fields += len(custom) - len(entry["custom_text_fields"])
            builtin = entry["ai_settings"]["ai_hidden_builtin_fields"]
            report.stripped_hidden_fields += len(builtin)
            for key in HIDEABLE_BUILTIN_FIELDS[kind]:
                if key not in builtin:
                    continue
                if key == "stages":
                    # 挂接仍依赖阶段的身份和顺序，只擦除说明。
                    for stage in entry["stages"]:
                        stage["description"] = ""
                elif key == "life_status":
                    entry[key] = "alive"
                elif key == "power_level":
                    entry[key] = None
                else:
                    entry[key] = ""
            builtin.clear()
            entry["ai_link_refs"] = [ref for ref in entry["ai_link_refs"] if ref not in removed]
            if kind == "organization" and entry["parent_ref"] in removed:
                entry["parent_ref"] = None
            entry["image_ref"] = None

    for group, left, right in (
        ("relationships", "a_ref", "b_ref"),
        ("memberships", "organization_ref", "character_ref"),
        ("assignments", "character_ref", "career_ref"),
    ):
        data[group] = [edge for edge in data[group] if edge[left] not in removed and edge[right] not in removed]
    for outline in data["outlines"]:
        for plan in outline["plans"]:
            plan["character_refs"] = [ref for ref in plan["character_refs"] if ref not in removed]

    snapshot = NovelTemplateSnapshot.model_validate(data)
    counts = {key: len(data[key]) for key in (*_ENTRY_GROUPS, "outlines")}
    counts["images"] = 0
    if snapshot.config is None and not any(counts.values()):
        raise BadRequestError("脱敏后模板无可分享的公开内容")
    return snapshot, counts, report


@cache
def _builtin_skill_bodies() -> set[str]:
    return {skill["body"].strip() for skill in load_builtin()}


async def _skill_content(
    db: AsyncSession,
    viewer: User,
    content: dict[str, Any],
    notices: list[str],
    official: bool,
) -> dict[str, Any]:
    skill = WorkshopSkillContent.model_validate(content, strict=True)
    body = skill.body
    if components.has_refs(body):
        library = await component_lookup.contents(db, viewer.id)
        # 同一个长组件可能被反复引用，拼接前先检查展开长度。
        refs = list(components.REF_RE.finditer(body))
        size = len(body) + sum(len(library.get(m[1], "")) - len(m[0]) for m in refs)
        if size > BODY_LIMIT:
            raise BadRequestError(f"展开组件后的 Skill 正文不能超过 {BODY_LIMIT} 字")
        try:
            body = components.expand_strict(body, library)
        except components.ComponentRefError as exc:
            raise BadRequestError(
                f"Skill 正文第 {exc.line} 行：{exc.message}",
                extra={"errors": [{"part": "body", "line": exc.line, "slug": exc.slug, "message": exc.message}]},
            ) from exc
        if components.has_refs(body):
            raise BadRequestError("展开后的 Skill 正文仍含组件引用，请检查引用边界")
        notices.append(f"已自动展开 {len(refs)} 处引用，共涉及 {len({m[1] for m in refs})} 个提示词组件")
    if not body.strip():
        raise BadRequestError("Skill 正文不能为空")
    if not official and not skill.inputs and not skill.references and body.strip() in _builtin_skill_bodies():
        raise BadRequestError("内置预设 Skill 不能原样分享到工坊，请修改后再提交")
    return {**skill.model_dump(mode="json"), "body": body}


def _workflow_fingerprint(graph: CanvasWorkflowGraph) -> str:
    """以节点类型、文本、参数标识端点，忽略插入画布时重建的键、排版、分组外观与数组顺序。"""

    def digest(value: Any) -> str:
        encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        return hashlib.sha256(encoded).hexdigest()

    nodes = {n.key: digest((n.type, n.text.strip(), n.settings)) for n in graph.nodes}
    edges = sorted((nodes[e.source_key], nodes[e.target_key], e.role) for e in graph.edges)
    return digest((sorted(nodes.values()), edges))


# workflowPresets.ts 中的 graph 经 CanvasWorkflowGraph 规范化后取 _workflow_fingerprint。
_UI_PRESETS = {
    "preset-t2i": "5f666f0d4f5838bbd740baba628036144bc36d18b03e8edc9960f73ad71e51ed",
    "preset-i2v": "89b1ee196493d0e6013e06c5be7eb394df60289ffe69f87dd5406995450298ca",
    "preset-full-shot": "d1000e3dc1b7dc001d8aa2c3d2d119e50ccd5ee26c92ab8a807d830f8f1ea45a",
    "preset-character-lighting": "89a3be175132e4abc277fff4d890a0f93ab272cdd85d6d1de03effbeb9327210",
    "preset-stage3d-director": "6764213268ab5c129ab976cd55d8ce3c1e87c98b0b4fc816cfa67b4a0039b486",
    "preset-stage3d-fight-anim": "c670de85b71f280a7585945be3981dba749ea8063291a16695fb9b37315ccec4",
    "preset-v2v-motion-transfer": "089d3032fd7deafb7ef0baf702991ab4896350db4a1894dc3c35bf48c5fd45cd",
}


@cache
def _builtin_workflows() -> set[str]:
    from app.plugins.drama.agent_tools import _BUILTIN_WORKFLOWS

    fingerprints = set(_UI_PRESETS.values())
    for preset in _BUILTIN_WORKFLOWS.values():
        edges = [{"source_key": e["from_key"], "target_key": e["to_key"], "role": e["role"]} for e in preset["edges"]]
        graph = CanvasWorkflowGraph.model_validate({"nodes": preset["nodes"], "edges": edges})
        fingerprints.add(_workflow_fingerprint(graph))
    return fingerprints


def _workflow_graph(raw: Any, limits: DramaSettings) -> CanvasWorkflowGraph:
    try:
        graph = CanvasWorkflowGraph.model_validate(raw)
    except ValidationError as exc:
        raise BadRequestError("画布工作流节点、参数或时长无效") from exc
    canvas_workflows._validate_workflow_graph(graph)
    for node in graph.nodes:
        canvas_workflows.validate_duration_settings(node.type, node.settings, limits)
    return graph


async def _require_drama(db: AsyncSession) -> None:
    if not await plugin_state.is_enabled(db, "drama"):
        raise ConflictError(
            "短剧功能插件当前未启用，无法分享或导入画布工作流", extra={"code": "feature_plugin_disabled"}
        )


async def _normalize_asset(
    db: AsyncSession,
    viewer: User,
    kind: str,
    content: dict[str, Any],
    notices: list[str],
    *,
    official: bool,
) -> dict[str, Any]:
    try:
        if kind == "skill":
            return await _skill_content(db, viewer, content, notices, official)
        if kind == "prompt_component":
            component = WorkshopComponentContent.model_validate(content)
            if not component.content.strip():
                raise BadRequestError("提示词组件内容不能为空")
            prompt_component_service._check_content(component.content)
            return component.model_dump()
        if kind == "novel_template":
            if "snapshot" not in content or content.keys() - {"snapshot", "counts", "include_config"}:
                raise BadRequestError("小说模板内容字段无效")
            snapshot, counts, report = await anyio.to_thread.run_sync(
                sanitize_novel_template_snapshot,
                content["snapshot"],
                limiter=novel_template_service._validation_limiter,
            )
            if report.stripped_private_entries or report.stripped_hidden_fields or report.stripped_images:
                notices.append(
                    f"已自动剥离 {report.stripped_private_entries} 个私密设定、"
                    f"{report.stripped_hidden_fields} 项隐藏字段与 {report.stripped_images} 张设定配图"
                )
            return {
                "snapshot": snapshot.model_dump(mode="json"),
                "counts": counts,
                "include_config": snapshot.config is not None,
            }
        if kind == "drama_workflow":
            if "graph" not in content or content.keys() - {"graph", "node_count", "edge_count", "group_count"}:
                raise BadRequestError("画布工作流内容字段无效")
            raw = content["graph"]
            graph = _workflow_graph(raw, DRAMA_HARD_LIMITS)
            if not official and _workflow_fingerprint(graph) in _builtin_workflows():
                raise BadRequestError("内置画布工作流不能原样分享到工坊，请修改后再提交")
            # CanvasWorkflowNodeItem 校验时已剥离绑定，从原始数据统计实际移除数。
            bindings = sum(
                actor.get("character_id") is not None
                for node in raw["nodes"]
                if node["type"] == "stage3d"
                for actor in (node.get("settings", {}).get("stage3d") or {}).get("actors", [])
            )
            if bindings:
                notices.append(f"已自动剥离 {bindings} 处 3D 导演台单剧角色绑定")
            return {
                "graph": graph.model_dump(mode="json"),
                "node_count": len(graph.nodes),
                "edge_count": len(graph.edges),
                "group_count": len(graph.groups),
            }
    except ValidationError as exc:
        raise BadRequestError("工坊资产内容无效，请检查必填字段、格式和长度") from exc
    raise BadRequestError("不支持的工坊资产类型")


async def clean_asset_content(
    db: AsyncSession,
    viewer: User,
    data: WorkshopSubmit,
    *,
    official: bool,
) -> dict[str, Any]:
    if data.prompt_key is not None:
        raise BadRequestError("只有提示词模板可以指定模板 key")
    if data.kind == "drama_workflow":
        await _require_drama(db)
    content = await _normalize_asset(db, viewer, data.kind, data.content, [], official=official)
    # 展开组件、补齐默认字段后，落库快照也必须能作为完整投稿再次提交。
    if len(data.model_copy(update={"content": content}).model_dump_json().encode()) > MAX_BODY_BYTES:
        raise BadRequestError("提交内容过大，上限为 1MB，请精简模板范围或正文")
    return content


async def prepare_share(
    db: AsyncSession,
    viewer: User,
    kind: WorkshopAssetKind,
    source_id: int,
) -> WorkshopPrepareOut:
    notices = []
    if kind == "skill":
        source = await db.scalar(select(Skill).where(Skill.id == source_id, Skill.owner_user_id == viewer.id))
        if source is None:
            raise NotFoundError("Skill 不存在")
        references = await skill_service.references_of(db, source.id)
        raw = {
            "slug": source.slug,
            "skill_category": source.category,
            "triggers": list(source.triggers or []),
            "body": source.body,
            "inputs": skill_service.input_defs(source),
            "references": [{"title": ref.title, "content": ref.content} for ref in references],
        }
    elif kind == "prompt_component":
        source = await prompt_component_service.get_component(db, viewer.id, source_id)
        raw = {"slug": source.slug, "content": source.content}
    elif kind == "novel_template":
        source = await novel_template_service._owned(db, viewer.id, source_id)
        raw = {"snapshot": await novel_template_service._bounded_snapshot(db, source)}
    elif kind == "drama_workflow":
        await _require_drama(db)
        source = await canvas_workflows._get_owned_workflow(db, viewer.id, source_id)
        raw = {"graph": source.graph}

    official = kind in ("skill", "drama_workflow") and await authz.allows(db, viewer, "workshop.publish")
    content = await _normalize_asset(db, viewer, kind, raw, notices, official=official)
    byte_size = len(json.dumps(content, ensure_ascii=False, separators=(",", ":")).encode())
    # 预留名称、说明、标签及投稿封装（含 JSON 转义）的空间。
    if byte_size + 4096 > MAX_BODY_BYTES:
        raise BadRequestError("工坊投稿上限为 1 MiB，请精简模板范围或正文后再分享")
    if len(source.description) > 500:
        notices.append("分享说明已截取前 500 字，原模板说明不变")
    return WorkshopPrepareOut(
        kind=kind,
        name=source.name,
        description=source.description[:500],
        content=content,
        notices=notices,
        byte_size=byte_size,
    )


def build_summary(kind: str, prompt_key: str | None, content: dict[str, Any]) -> WorkshopContentSummary:
    if kind == "style":
        return WorkshopContentSummary(
            filled_fields=sum(bool(v.strip()) for v in content.values()),
            has_sample=bool(content.get("sample", "").strip()),
        )
    if kind == "prompt":
        return WorkshopContentSummary(prompt_key=prompt_key, char_count=len(content["system"]) + len(content["user"]))
    if kind == "skill":
        return WorkshopContentSummary(
            slug=content["slug"],
            skill_category=content["skill_category"],
            triggers=content["triggers"],
            input_count=len(content["inputs"]),
            reference_count=len(content["references"]),
            char_count=len(content["body"]),
        )
    if kind == "prompt_component":
        return WorkshopContentSummary(slug=content["slug"], char_count=len(content["content"]))
    if kind == "novel_template":
        return WorkshopContentSummary(include_config=content["include_config"], counts=content["counts"])
    if kind == "drama_workflow":
        return WorkshopContentSummary(
            node_count=content["node_count"],
            edge_count=content["edge_count"],
            group_count=content["group_count"],
            node_type_counts=Counter(node["type"] for node in content["graph"]["nodes"]),
        )
    raise ValueError("不支持的工坊资产类型")


def _suggest_slug(slug: str, taken: set[str]) -> str:
    candidate = slug
    n = 2
    while candidate in taken:
        suffix = f"-{n}"
        candidate = slug[: 48 - len(suffix)].rstrip("-") + suffix
        n += 1
    return candidate


def _import_target(
    item: WorkshopItem,
    req: WorkshopImportRequest,
    names: set[str],
    slugs: set[str] | None = None,
) -> tuple[str, str | None]:
    name = req.target_name or item.name
    slug = (req.target_slug or item.content["slug"]) if slugs is not None else None
    conflict_name = name in names
    conflict_slug = slugs is not None and slug in slugs
    if not (conflict_name or conflict_slug):
        return name, slug

    suggested_name = style_service.unique_name(name, names, "（工坊）")
    suggested_slug = _suggest_slug(slug, slugs) if conflict_slug else slug
    if (
        req.on_conflict == "fail"
        or (conflict_name and req.target_name is not None)
        or (conflict_slug and req.target_slug is not None)
    ):
        raise ConflictError(
            "个人库中已存在同名或同标识的资源，请确认另存名称或标识",
            extra={
                "code": "workshop_import_conflict",
                "kind": item.kind,
                "conflict_name": conflict_name,
                "conflict_slug": conflict_slug,
                "suggested_name": suggested_name,
                "suggested_slug": suggested_slug,
            },
        )
    return suggested_name, suggested_slug


async def import_asset(
    db: AsyncSession,
    viewer: User,
    item: WorkshopItem,
    req: WorkshopImportRequest,
) -> dict[str, Any]:
    """调用者已锁定当前用户及工坊条目。冲突和配额检查通过后才写个人库。"""
    user_id = viewer.id
    content = item.content
    if item.kind in ("skill", "prompt_component"):
        if item.kind == "skill":
            statement = select(Skill.name, Skill.slug).where(Skill.owner_user_id == user_id)
            limit, code, label = skill_service.MAX_SKILLS_PER_OWNER, "skill_limit_reached", "Skill"
        else:
            statement = select(PromptComponent.name, PromptComponent.slug).where(PromptComponent.user_id == user_id)
            limit, code, label = prompt_component_service.MAX_COMPONENTS, "component_limit_reached", "组件"
        rows = (await db.execute(statement)).all()
        if len(rows) >= limit:
            raise BadRequestError(f"最多保存 {limit} 个{label}", extra={"code": code})
        name, slug = _import_target(item, req, {r.name for r in rows}, {r.slug for r in rows})
        if item.kind == "skill":
            asset = Skill(
                owner_user_id=user_id,
                name=name,
                description=item.description,
                slug=slug,
                category=content["skill_category"],
                triggers=content["triggers"],
                body=content["body"],
                inputs=content["inputs"],
            )
            id_key = "skill_id"
        else:
            asset = PromptComponent(
                user_id=user_id,
                name=name,
                description=item.description,
                slug=slug,
                content=content["content"],
                revision=1,
            )
            id_key = "component_id"
    elif item.kind == "novel_template":
        snapshot = novel_template_service._validate_json(content["snapshot"])
        names = await db.scalars(select(NovelTemplate.name).where(NovelTemplate.owner_id == user_id))
        name, slug = _import_target(item, req, set(names))
        asset = NovelTemplate(
            owner_id=user_id,
            name=name,
            description=item.description,
            snapshot=snapshot.model_dump(mode="json"),
            counts=content["counts"],
            source_title=f"创作工坊：{item.name}",
            revision=1,
        )
        id_key = "novel_template_id"
    elif item.kind == "drama_workflow":
        await _require_drama(db)
        limits = await get_drama_settings(db)
        names = (
            await db.scalars(select(DramaCanvasWorkflow.name).where(DramaCanvasWorkflow.owner_id == user_id))
        ).all()
        if len(names) >= limits.max_workflows_per_user:
            raise BadRequestError(
                f"每个账号最多保存 {limits.max_workflows_per_user} 个工作流模板",
                extra={"code": "canvas_workflow_limit_reached"},
            )
        graph = _workflow_graph(content["graph"], limits)
        name, slug = _import_target(item, req, set(names))
        asset = DramaCanvasWorkflow(
            owner_id=user_id,
            name=name,
            description=item.description,
            graph=graph.model_dump(mode="json"),
        )
        id_key = "workflow_id"
    else:
        raise BadRequestError("不支持的工坊资产类型")

    db.add(asset)
    await db.flush()
    if item.kind == "skill" and content["references"]:
        db.add_all(
            SkillReference(skill_id=asset.id, sort=index, **ref) for index, ref in enumerate(content["references"])
        )
        await db.flush()
    return {id_key: asset.id, "imported_name": name, "imported_slug": slug}

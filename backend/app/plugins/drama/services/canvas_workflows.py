"""个人跨剧复用的画布工作流模板 CRUD 与图结构校验。"""

from dataclasses import dataclass

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import BadRequestError, NotFoundError
from app.plugins.drama.canvas_models import DramaCanvasWorkflow
from app.plugins.drama.canvas_schemas import (
    CanvasWorkflowCreate,
    CanvasWorkflowGraph,
    CanvasWorkflowOut,
    CanvasWorkflowPatch,
)
from app.plugins.drama.services.canvas import validate_connection, validate_duration_settings
from app.plugins.drama.settings import get_drama_settings


@dataclass(frozen=True)
class _TemplateNodeLike:
    type: str
    ref_type: str | None = None


def _validate_workflow_graph(graph: CanvasWorkflowGraph) -> None:
    """校验模板内部节点、分组标识唯一，分组归属有效，且全部连线满足画布无环与类型规则。"""
    group_keys: set[str] = set()
    for group in graph.groups:
        if group.key in group_keys:
            raise BadRequestError("工作流模板中的分组标识不能重复")
        group_keys.add(group.key)

    nodes_by_key: dict[str, _TemplateNodeLike] = {}
    for node in graph.nodes:
        if node.key in nodes_by_key:
            raise BadRequestError("工作流模板中的节点标识不能重复")
        if node.group_key is not None and node.group_key not in group_keys:
            raise BadRequestError("工作流模板中的节点引用了不存在的分组")
        nodes_by_key[node.key] = _TemplateNodeLike(type=node.type, ref_type=None)

    edges_set: set[tuple[str, str]] = set()
    edge_roles: dict[tuple[str, str], str] = {}
    for edge in graph.edges:
        err = validate_connection(
            nodes_by_key, edges_set, edge.source_key, edge.target_key, role=edge.role, edge_roles=edge_roles
        )
        if err is not None:
            raise BadRequestError(f"工作流模板连线非法：{err}")
        edges_set.add((edge.source_key, edge.target_key))
        edge_roles[(edge.source_key, edge.target_key)] = edge.role


def _to_out(row: DramaCanvasWorkflow) -> CanvasWorkflowOut:
    parsed = CanvasWorkflowGraph.model_validate(row.graph)
    return CanvasWorkflowOut(
        id=row.id,
        name=row.name,
        description=row.description,
        graph=parsed,
        node_count=len(parsed.nodes),
        edge_count=len(parsed.edges),
        group_count=len(parsed.groups),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


async def _get_owned_workflow(db: AsyncSession, owner_id: int, workflow_id: int) -> DramaCanvasWorkflow:
    row = await db.scalar(
        select(DramaCanvasWorkflow).where(
            DramaCanvasWorkflow.id == workflow_id,
            DramaCanvasWorkflow.owner_id == owner_id,
        )
    )
    if row is None:
        raise NotFoundError("工作流模板不存在")
    return row


async def list_workflows(db: AsyncSession, owner_id: int) -> list[CanvasWorkflowOut]:
    rows = await db.scalars(
        select(DramaCanvasWorkflow)
        .where(DramaCanvasWorkflow.owner_id == owner_id)
        .order_by(DramaCanvasWorkflow.updated_at.desc(), DramaCanvasWorkflow.id.desc())
    )
    return [_to_out(row) for row in rows]


async def create_workflow(
    db: AsyncSession, owner_id: int, body: CanvasWorkflowCreate
) -> CanvasWorkflowOut:
    _validate_workflow_graph(body.graph)
    limits = await get_drama_settings(db)
    for node in body.graph.nodes:
        validate_duration_settings(node.type, node.settings, limits)
    count = await db.scalar(
        select(func.count()).select_from(DramaCanvasWorkflow).where(DramaCanvasWorkflow.owner_id == owner_id)
    )
    if (count or 0) >= limits.max_workflows_per_user:
        raise BadRequestError(
            f"每个账号最多保存 {limits.max_workflows_per_user} 个工作流模板",
            extra={"code": "canvas_workflow_limit_reached"},
        )
    row = DramaCanvasWorkflow(
        owner_id=owner_id,
        name=body.name,
        description=body.description,
        graph=body.graph.model_dump(mode="json"),
    )
    db.add(row)
    await db.flush()
    await db.refresh(row)
    out = _to_out(row)
    await db.commit()
    return out


async def update_workflow(
    db: AsyncSession, owner_id: int, workflow_id: int, body: CanvasWorkflowPatch
) -> CanvasWorkflowOut:
    row = await _get_owned_workflow(db, owner_id, workflow_id)
    fields = body.model_fields_set
    if "name" in fields and body.name is not None:
        row.name = body.name
    if "description" in fields and body.description is not None:
        row.description = body.description
    await db.flush()
    await db.refresh(row)
    out = _to_out(row)
    await db.commit()
    return out


async def delete_workflow(db: AsyncSession, owner_id: int, workflow_id: int) -> None:
    row = await _get_owned_workflow(db, owner_id, workflow_id)
    await db.delete(row)
    await db.commit()

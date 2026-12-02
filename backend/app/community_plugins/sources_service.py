"""GitHub 市场源：凭据加密，网络与授权写事务分离。"""

from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.community_plugins.github_client import GitHubFetcher
from app.community_plugins.manifest import parse_registry
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.core.security import SecretCipher
from app.models import CommunityPluginSource
from app.schemas.community_plugins import CommunitySourceCreate, CommunitySourceOut, CommunitySourceUpdate
from app.services import authorization_service as authz
from app.services.audit_writer import AuditOperation

SYNC_ERROR = "GitHub 源同步失败，请检查仓库、分支、索引文件和访问凭据"


def check_revision(actual: int, expected: int) -> None:
    if actual != expected:
        raise ConflictError("配置已被其他管理员修改，请刷新后重试", extra={"code": "stale_revision"})


def decrypt_token(cipher: SecretCipher, encrypted: str | None) -> str | None:
    if not encrypted:
        return None
    try:
        return cipher.decrypt(encrypted)
    except ValueError:
        raise BadRequestError("GitHub 访问凭据无法解密，请重新配置") from None


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


def to_out(row: CommunityPluginSource) -> CommunitySourceOut:
    return CommunitySourceOut(
        id=row.id, name=row.name, repo=row.repo, branch=row.branch, index_path=row.index_path,
        enabled=row.enabled, has_token=bool(row.token_encrypted), cached_index=row.cached_index,
        last_synced_at=_utc(row.last_synced_at) if row.last_synced_at else None,
        last_error=row.last_error, revision=row.revision,
        created_at=_utc(row.created_at), updated_at=_utc(row.updated_at),
    )


async def get_source(db: AsyncSession, source_id: int, *, lock: bool = False) -> CommunityPluginSource:
    row = await db.get(CommunityPluginSource, source_id, with_for_update=lock, populate_existing=True)
    if row is None:
        raise NotFoundError("社区插件源不存在")
    return row


async def list_sources(db: AsyncSession) -> list[CommunitySourceOut]:
    rows = await db.scalars(select(CommunityPluginSource).order_by(CommunityPluginSource.id))
    return [to_out(row) for row in rows]


async def _flush_unique(db: AsyncSession) -> None:
    try:
        await db.flush()
    except IntegrityError:
        raise ConflictError("相同仓库、分支与索引路径的插件源已存在") from None


async def create_source(
    db: AsyncSession, actor: authz.AuthenticatedActor, cipher: SecretCipher, body: CommunitySourceCreate,
) -> CommunitySourceOut:
    await authz.require(db, actor, "plugins.update", write=True)
    async with AuditOperation(db, actor.id, "community_plugin.source_create", "community_plugin_source") as audit:
        now = datetime.now(UTC)
        row = CommunityPluginSource(
            name=body.name, repo=body.repo, branch=body.branch, index_path=body.index_path,
            enabled=body.enabled, token_encrypted=cipher.encrypt(body.token) if body.token else None,
            cached_index=None, last_error=None, last_synced_at=None, revision=1,
            created_at=now, updated_at=now,
        )
        db.add(row)
        await _flush_unique(db)
        audit.target(row)
        audit.summary.affected_count = 1
        await audit.commit()
        return to_out(row)


async def update_source(
    db: AsyncSession, actor: authz.AuthenticatedActor, cipher: SecretCipher,
    source_id: int, body: CommunitySourceUpdate,
) -> CommunitySourceOut:
    await authz.require(db, actor, "plugins.update", write=True)
    async with AuditOperation(
        db, actor.id, "community_plugin.source_update", "community_plugin_source", source_id,
    ) as audit:
        row = await get_source(db, source_id, lock=True)
        check_revision(row.revision, body.revision)
        changes = body.model_dump(exclude_unset=True, exclude={"revision", "token"})
        changed = {key for key, value in changes.items() if getattr(row, key) != value}
        if "token" in body.model_fields_set:
            changed.add("token_encrypted")
        if not changed:
            return to_out(row)
        for key, value in changes.items():
            setattr(row, key, value)
        if "token" in body.model_fields_set:
            row.token_encrypted = cipher.encrypt(body.token) if body.token else None
        if changed & {"repo", "branch", "index_path"}:
            row.cached_index = None
            row.last_synced_at = None
            row.last_error = None
        row.revision += 1
        row.updated_at = datetime.now(UTC)
        audit.target(row)
        audit.summary.affected_count = 1
        await audit.commit(flush_fn=_flush_unique)
        return to_out(row)


async def delete_source(
    db: AsyncSession, actor: authz.AuthenticatedActor, source_id: int, revision: int,
) -> None:
    await authz.require(db, actor, "plugins.update", write=True)
    async with AuditOperation(
        db, actor.id, "community_plugin.source_delete", "community_plugin_source", source_id,
    ) as audit:
        row = await get_source(db, source_id, lock=True)
        check_revision(row.revision, revision)
        audit.target(row)
        audit.summary.affected_count = 1
        await db.delete(row)
        await audit.commit()


async def sync_source(
    db: AsyncSession, actor: authz.AuthenticatedActor, cipher: SecretCipher,
    github: GitHubFetcher, source_id: int, revision: int,
) -> CommunitySourceOut:
    await authz.require(db, actor, "plugins.update", write=True)
    row = await get_source(db, source_id, lock=True)
    check_revision(row.revision, revision)
    repo, branch, index_path = row.repo, row.branch, row.index_path
    token = decrypt_token(cipher, row.token_encrypted)
    async with AuditOperation(
        db, actor.id, "community_plugin.source_update", "community_plugin_source", source_id,
    ) as audit:
        # 审计上下文只保存原始身份快照；网络期间不保留它初始化时的读事务或授权写锁。
        await db.rollback()
        index = None
        failed = False
        try:
            index = parse_registry(await github.fetch_registry(repo, branch, index_path, token=token))
        except Exception:
            # 网络/索引异常可能携带 Token 或远端正文，既不回显，也不记录异常原文。
            failed = True
        await authz.require(db, actor, "plugins.update", write=True)
        row = await get_source(db, source_id, lock=True)
        check_revision(row.revision, revision)
        row.last_synced_at = datetime.now(UTC)
        row.last_error = SYNC_ERROR if failed else None
        if index is not None:
            row.cached_index = [entry.model_dump(mode="json", by_alias=True) for entry in index.plugins]
        row.revision += 1
        row.updated_at = datetime.now(UTC)
        audit.target(row)
        audit.summary.affected_count = 1
        if failed:
            async def commit_failure(session: AsyncSession) -> None:
                # 复用公开提交扩展点，把同步失败状态与有界失败审计一次提交。
                if audit.row is not None:
                    audit.row.result = "failure"
                    audit.row.error_code = "bad_request"
                    audit.row.error_message = "业务条件不满足"
                await session.commit()

            await audit.commit(commit_fn=commit_failure)
        else:
            await audit.commit()
        result = to_out(row)
    if failed:
        raise BadRequestError(SYNC_ERROR)
    return result

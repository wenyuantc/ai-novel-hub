import asyncio
import time
from contextlib import aclosing

from sqlalchemy import func, select, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.endpoint_guard import ensure_endpoint_allowed
from app.ai.providers import AIProviderError, LLMProvider, ModelListUnsupportedError, ProviderFactory
from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.core.security import SecretCipher, mask_secret
from app.models import AIConfig, User
from app.schemas.ai_config import (
    EMPTY_KEY_ALLOWED_PROVIDERS,
    MANUAL_MODEL_PROVIDERS,
    AIConfigCreate,
    AIConfigOut,
    AIConfigTestResult,
    AIConfigUpdate,
    ModelInfo,
    ModelListRequest,
    ModelListResult,
    ModelType,
    check_model_provider,
    check_output_within_context,
    check_video_endpoint,
)
from app.services import authorization_service as authz
from app.services.ai_dispatch import is_sqlite_busy, visibility_sessionmaker
from app.services.ai_usage_recording import meter_provider

TEST_TIMEOUT_SECONDS = 30
LIST_MODELS_TIMEOUT_SECONDS = 30
TOKENS_PER_K = 1000
# 推算上下文预算时，未设最大输出按 8K 预留
DEFAULT_OUTPUT_K = 8
# 系统提示、章节要求等固定模板占用
PROMPT_RESERVE_TOKENS = 4000
# 中文约 1 字 ≈ 1 token 的保守估算
CHARS_PER_TOKEN = 1.0
MIN_CONTEXT_CHARS = 1000
# 单用户配置选择屏障，独立于作品 AI 发送门禁的 advisory 命名空间。
_CONFIG_LOCK_NAMESPACE = 0x41494346


async def lock_config_owner(db: AsyncSession, user_id: int, *, write: bool) -> None:
    """先于配置读写取得事务锁；调用方负责在 commit/rollback 时释放。"""
    if type(user_id) is not int or not 0 < user_id <= 2**31 - 1:
        raise ValueError("用户身份无效")
    try:
        with db.no_autoflush:
            dialect = db.get_bind().dialect.name
            if dialect == "postgresql":
                fn = func.pg_advisory_xact_lock if write else func.pg_advisory_xact_lock_shared
                await db.execute(select(fn(_CONFIG_LOCK_NAMESPACE, user_id)))
            elif dialect == "sqlite":
                if not write:
                    from app.services.task_engine.stream_lease import is_sqlite_shared_frame_lease

                    if await is_sqlite_shared_frame_lease(db):
                        if await db.scalar(select(User.id).where(User.id == user_id)) is None:
                            raise NotFoundError("用户不存在")
                        return
                # SQLite 没有行级共享锁；两端用同一 User no-op UPDATE 取得物理写屏障。
                result = await db.execute(update(User).where(User.id == user_id).values(
                    id=User.id, updated_at=User.updated_at,
                ).execution_options(synchronize_session=False))
                if result.rowcount != 1:
                    raise NotFoundError("用户不存在")
            else:
                raise RuntimeError("模型配置屏障不支持当前数据库")
    except OperationalError as exc:
        if db.get_bind().dialect.name == "sqlite" and is_sqlite_busy(exc):
            await db.rollback()
            raise ConflictError("模型配置正在变化，请重试", extra={"code": "collaboration_busy"}) from None
        raise


async def _lock_authenticated_config_writer(db: AsyncSession, user_id: int) -> None:
    """先锁并核验原始登录，再锁配置；等待期间不能让撤销令牌穿过写入。"""
    try:
        with db.no_autoflush:
            # 与受控模型发送保持同序：用户认证行 → 配置选择锁。
            # 读锁持至提交，停用或撤令牌必须先于本次写入、或等待本次写入结束。
            await authz.require_authenticated_for_send(db, user_id)
            await lock_config_owner(db, user_id, write=True)
            await authz.require_authenticated_for_send(db, user_id)
    except OperationalError as exc:
        if db.get_bind().dialect.name == "sqlite" and is_sqlite_busy(exc):
            await db.rollback()
            raise ConflictError("模型配置正在变化，请重试", extra={"code": "collaboration_busy"}) from None
        raise


def to_out(cfg: AIConfig, cipher: SecretCipher) -> AIConfigOut:
    try:
        masked = mask_secret(cipher.decrypt(cfg.api_key_enc))
    except ValueError:
        masked = "（解密失败）"
    return AIConfigOut(
        id=cfg.id,
        instance_key=cfg.instance_key,
        name=cfg.name,
        provider=cfg.provider,  # type: ignore[arg-type]
        base_url=cfg.base_url,
        model=cfg.model,
        model_type=cfg.model_type,  # type: ignore[arg-type]
        api_key_masked=masked,
        is_default=cfg.is_default,
        thinking_level=cfg.thinking_level,  # type: ignore[arg-type]
        context_window_k=cfg.context_window_k,
        max_output_k=cfg.max_output_k,
        created_at=cfg.created_at,
        updated_at=cfg.updated_at,
    )


def _clean_base_url(url: str | None) -> str | None:
    url = (url or "").strip()
    return url.rstrip("/") or None


async def list_configs(db: AsyncSession, user_id: int) -> list[AIConfig]:
    rows = await db.scalars(
        select(AIConfig)
        .where(AIConfig.user_id == user_id)
        .order_by(AIConfig.model_type.desc(), AIConfig.is_default.desc(), AIConfig.id)
    )
    return list(rows)


async def get_config(db: AsyncSession, user_id: int, config_id: int) -> AIConfig:
    cfg = await db.scalar(select(AIConfig).where(AIConfig.id == config_id, AIConfig.user_id == user_id))
    if cfg is None:
        raise NotFoundError("模型配置不存在")
    return cfg


async def _clear_default(db: AsyncSession, user_id: int, model_type: str, except_id: int | None = None) -> None:
    """默认配置按模型类型各自唯一。"""
    stmt = update(AIConfig).where(
        AIConfig.user_id == user_id, AIConfig.model_type == model_type, AIConfig.is_default.is_(True)
    )
    if except_id is not None:
        stmt = stmt.where(AIConfig.id != except_id)
    await db.execute(stmt.values(is_default=False))


async def _resolve_create_api_key(
    db: AsyncSession, cipher: SecretCipher, user_id: int, data: AIConfigCreate
) -> str:
    """解析新建配置密钥：填写新值优先采用，否则按需复用本人源配置已保存密钥。"""
    provided_key = data.api_key.strip()
    if data.source_config_id is None:
        if not provided_key and data.provider in {"kling", "sync", "elevenlabs", "stability"}:
            raise BadRequestError("请输入 API Key")
        return provided_key
    source = await get_config(db, user_id, data.source_config_id)
    if provided_key:
        return provided_key
    try:
        inherited_key = cipher.decrypt(source.api_key_enc).strip()
    except ValueError as exc:
        raise BadRequestError("源配置 API Key 解密失败，请重新填写 API Key") from exc
    if not inherited_key and data.provider not in EMPTY_KEY_ALLOWED_PROVIDERS:
        raise BadRequestError("请输入 API Key")
    return inherited_key


async def create_config(db: AsyncSession, cipher: SecretCipher, user_id: int, data: AIConfigCreate) -> AIConfig:
    await _lock_authenticated_config_writer(db, user_id)
    api_key = await _resolve_create_api_key(db, cipher, user_id, data)
    has_any = await db.scalar(
        select(AIConfig.id).where(AIConfig.user_id == user_id, AIConfig.model_type == data.model_type).limit(1)
    )
    is_default = data.is_default or has_any is None  # 该类型的第一条配置自动成为默认
    if is_default:
        await _clear_default(db, user_id, data.model_type)
    cfg = AIConfig(
        user_id=user_id,
        name=data.name.strip(),
        provider=data.provider,
        base_url=_clean_base_url(data.base_url),
        api_key_enc=cipher.encrypt(api_key),
        model=data.model.strip(),
        model_type=data.model_type,
        is_default=is_default,
        thinking_level=data.thinking_level,
        context_window_k=data.context_window_k,
        max_output_k=data.max_output_k,
    )
    db.add(cfg)
    await db.commit()
    await db.refresh(cfg)
    return cfg


async def update_config(
    db: AsyncSession, cipher: SecretCipher, user_id: int, config_id: int, data: AIConfigUpdate
) -> AIConfig:
    await _lock_authenticated_config_writer(db, user_id)
    cfg = await get_config(db, user_id, config_id)
    fields = data.model_fields_set
    old_type = cfg.model_type
    if data.name is not None:
        cfg.name = data.name.strip()
    if data.provider is not None:
        cfg.provider = data.provider
    if "base_url" in fields:
        cfg.base_url = _clean_base_url(data.base_url)
    if data.clear_api_key:
        if cfg.provider not in EMPTY_KEY_ALLOWED_PROVIDERS:
            raise BadRequestError("仅 OpenAI 兼容接口或自托管服务支持清空密钥")
        cfg.api_key_enc = cipher.encrypt("")
    elif data.api_key:
        cfg.api_key_enc = cipher.encrypt(data.api_key.strip())
    if data.model is not None:
        cfg.model = data.model.strip()
    if data.model_type is not None:
        cfg.model_type = data.model_type
    if data.thinking_level is not None:
        cfg.thinking_level = data.thinking_level
    if "context_window_k" in fields:
        cfg.context_window_k = data.context_window_k
    if "max_output_k" in fields:
        cfg.max_output_k = data.max_output_k
    try:
        check_output_within_context(cfg.context_window_k, cfg.max_output_k)
        check_model_provider(cfg.provider, cfg.model_type)
        check_video_endpoint(cfg.provider, cfg.model_type, cfg.base_url)
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc
    type_changed = cfg.model_type != old_type
    was_default = cfg.is_default
    if data.is_default is True:
        await _clear_default(db, user_id, cfg.model_type, except_id=cfg.id)
        cfg.is_default = True
    elif data.is_default is False:
        cfg.is_default = False
    elif type_changed:
        # 换类型后不得抢占新类型已有的默认；新类型尚无配置时自动成为默认
        has_other = await db.scalar(
            select(AIConfig.id)
            .where(AIConfig.user_id == user_id, AIConfig.model_type == cfg.model_type, AIConfig.id != cfg.id)
            .limit(1)
        )
        cfg.is_default = has_other is None
    if type_changed and was_default:
        await db.flush()
        await _promote_default(db, user_id, old_type)
    await db.commit()
    await db.refresh(cfg)
    return cfg


async def set_default(db: AsyncSession, user_id: int, config_id: int) -> AIConfig:
    await _lock_authenticated_config_writer(db, user_id)
    cfg = await get_config(db, user_id, config_id)
    await _clear_default(db, user_id, cfg.model_type, except_id=cfg.id)
    cfg.is_default = True
    await db.commit()
    await db.refresh(cfg)
    return cfg


async def delete_config(db: AsyncSession, user_id: int, config_id: int) -> None:
    await _lock_authenticated_config_writer(db, user_id)
    cfg = await get_config(db, user_id, config_id)
    was_default = cfg.is_default
    model_type = cfg.model_type
    await db.delete(cfg)
    await db.flush()
    if was_default:
        await _promote_default(db, user_id, model_type)
    await db.commit()


async def _promote_default(db: AsyncSession, user_id: int, model_type: str) -> None:
    """该类型失去默认配置时，把最新一条提升为默认。"""
    nxt = await db.scalar(
        select(AIConfig)
        .where(AIConfig.user_id == user_id, AIConfig.model_type == model_type)
        .order_by(AIConfig.id.desc())
        .limit(1)
    )
    if nxt is not None:
        nxt.is_default = True


MODEL_TYPE_LABELS = {
    "text": "文本",
    "image": "图片",
    "embedding": "向量",
    "video": "视频",
    "audio": "音频 / 配音",
    "lip_sync": "对口型",
    "image_tool": "图像后处理",
    "video_tool": "视频后处理",
}


async def resolve_config(
    db: AsyncSession, user_id: int, config_id: int | None, model_type: ModelType = "text"
) -> AIConfig:
    """取指定配置；未指定则取该类型的默认配置（无默认时取最新一条）。"""
    label = MODEL_TYPE_LABELS[model_type]
    if config_id is not None:
        cfg = await get_config(db, user_id, config_id)
        if cfg.model_type != model_type:
            raise BadRequestError(f"所选配置不是{label}模型")
        return cfg
    cfg = await db.scalar(
        select(AIConfig)
        .where(AIConfig.user_id == user_id, AIConfig.model_type == model_type)
        .order_by(AIConfig.is_default.desc(), AIConfig.id.desc())
        .limit(1)
    )
    if cfg is None:
        raise BadRequestError(f"尚未配置{label}模型，请先在「模型配置」中添加并设为默认")
    return cfg


def max_output_tokens(cfg: AIConfig) -> int | None:
    return cfg.max_output_k * TOKENS_PER_K if cfg.max_output_k else None


def context_char_budget(cfg: AIConfig, default: int) -> int:
    """按配置的上下文大小推算章节前文的字符预算；未设置时使用系统默认。"""
    if not cfg.context_window_k:
        return default
    output_k = cfg.max_output_k or DEFAULT_OUTPUT_K
    tokens = (cfg.context_window_k - output_k) * TOKENS_PER_K - PROMPT_RESERVE_TOKENS
    return max(MIN_CONTEXT_CHARS, int(tokens * CHARS_PER_TOKEN))


async def build_provider(
    cfg: AIConfig, cipher: SecretCipher, factory: ProviderFactory, request_timeout: float, *, allow_private: bool
) -> LLMProvider:
    try:
        api_key = cipher.decrypt(cfg.api_key_enc)
    except ValueError as exc:
        raise BadRequestError(str(exc)) from exc
    try:
        if not allow_private:
            await ensure_endpoint_allowed(cfg.base_url)
        provider = factory(cfg.provider, api_key, cfg.base_url, request_timeout)
    except AIProviderError as exc:
        raise BadRequestError(str(exc)) from exc
    provider.follow_redirects = allow_private
    return provider


async def test_config(
    db: AsyncSession,
    cipher: SecretCipher,
    factory: ProviderFactory,
    user_id: int,
    config_id: int,
    *,
    allow_private: bool,
) -> AIConfigTestResult:
    cfg = await get_config(db, user_id, config_id)
    if cfg.model_type == "video":
        raise BadRequestError("请使用视频模型的「测试生成」")
    if cfg.model_type == "lip_sync":
        return await _test_lip_sync_config(cfg, cipher, allow_private=allow_private)
    if cfg.model_type == "image_tool":
        return await _test_image_tool_config(cfg, cipher, allow_private=allow_private)
    if cfg.model_type == "video_tool":
        return await _test_video_tool_config(cfg, cipher, allow_private=allow_private)
    started = time.perf_counter()
    try:
        provider = await build_provider(cfg, cipher, factory, TEST_TIMEOUT_SECONDS, allow_private=allow_private)
    except BadRequestError as exc:
        return AIConfigTestResult(ok=False, message=exc.detail, latency_ms=_elapsed(started))
    if cfg.model_type == "image":
        return await _test_image_config(provider, cfg.model, started)
    provider = meter_provider(provider, cfg, visibility_sessionmaker(db), actor_id=user_id, kind="model.test")
    if cfg.model_type == "embedding":
        return await _test_embedding_config(provider, cfg.model, started)
    if cfg.model_type == "audio":
        return await _test_audio_config(provider, cfg, started)
    messages = [{"role": "user", "content": "这是一次连通性测试，请只回复：ok"}]
    received = ""
    try:
        async with (
            asyncio.timeout(TEST_TIMEOUT_SECONDS),
            aclosing(
                provider.generate_stream(messages, cfg.model, max_tokens=16, thinking="off")  # type: ignore[arg-type]
            ) as stream,
        ):
            async for piece in stream:
                received += piece
                if len(received) >= 16:
                    break
    except TimeoutError:
        return AIConfigTestResult(
            ok=False, message=f"连接超时（{TEST_TIMEOUT_SECONDS} 秒）", latency_ms=_elapsed(started)
        )
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    if not received.strip():
        return AIConfigTestResult(ok=False, message="模型未返回任何内容", latency_ms=_elapsed(started))
    return AIConfigTestResult(
        ok=True, message=f"连接成功，模型回复：{received.strip()[:50]}", latency_ms=_elapsed(started)
    )


async def _test_image_config(provider: LLMProvider, model: str, started: float) -> AIConfigTestResult:
    """图片模型不发起生成（耗时且计费），改为拉取模型列表校验连通与鉴权。"""
    try:
        async with asyncio.timeout(TEST_TIMEOUT_SECONDS):
            items = await provider.list_models()
    except TimeoutError:
        return AIConfigTestResult(
            ok=False, message=f"连接超时（{TEST_TIMEOUT_SECONDS} 秒）", latency_ms=_elapsed(started)
        )
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    if any(m["id"] == model for m in items):
        message = f"连接成功，接口提供模型 {model}"
    else:
        message = f"连接成功，但模型列表中未找到 {model}，请确认模型名"
    return AIConfigTestResult(ok=True, message=message, latency_ms=_elapsed(started))


async def _test_embedding_config(provider: LLMProvider, model: str, started: float) -> AIConfigTestResult:
    """向量模型：对一条短文本求向量，报告维度。"""
    try:
        async with asyncio.timeout(TEST_TIMEOUT_SECONDS):
            vectors = await provider.embed(["连通性测试"], model)
    except TimeoutError:
        return AIConfigTestResult(
            ok=False, message=f"连接超时（{TEST_TIMEOUT_SECONDS} 秒）", latency_ms=_elapsed(started)
        )
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    if not vectors or not vectors[0]:
        return AIConfigTestResult(ok=False, message="模型未返回向量", latency_ms=_elapsed(started))
    return AIConfigTestResult(ok=True, message=f"连接成功，向量维度 {len(vectors[0])}", latency_ms=_elapsed(started))


async def _test_audio_config(provider: LLMProvider, cfg: AIConfig, started: float) -> AIConfigTestResult:
    """音频模型安全连通性探测：优先零扣费列表/配置校验，绝不自动触发高费音乐/音效生成。"""
    model = cfg.model
    if cfg.provider == "minimax":
        if "music" in model.lower():
            if not (provider.api_key or "").strip():
                return AIConfigTestResult(ok=False, message="API Key 不能为空", latency_ms=_elapsed(started))
            return AIConfigTestResult(
                ok=True,
                message=f"音频配置校验通过（minimax / {model}；音乐模型不触发高费试听生成）",
                latency_ms=_elapsed(started),
            )
        return await _test_audio_tts_fallback(provider, model, started)

    if cfg.provider == "elevenlabs":
        try:
            async with asyncio.timeout(TEST_TIMEOUT_SECONDS):
                items = await provider.list_models()
        except TimeoutError:
            return AIConfigTestResult(
                ok=False, message=f"连接超时（{TEST_TIMEOUT_SECONDS} 秒）", latency_ms=_elapsed(started)
            )
        except AIProviderError as exc:
            return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
        if any(m["id"] == model for m in items):
            message = f"连接成功，接口提供模型 {model}"
        else:
            message = f"连接成功，但模型列表中未找到 {model}，请确认模型名"
        return AIConfigTestResult(ok=True, message=message, latency_ms=_elapsed(started))

    if cfg.provider == "openai_compat":
        try:
            async with asyncio.timeout(TEST_TIMEOUT_SECONDS):
                try:
                    items = await provider.list_models()
                except ModelListUnsupportedError:
                    lowered = model.lower()
                    if any(token in lowered for token in ("music", "sfx", "sound")):
                        return AIConfigTestResult(
                            ok=False,
                            message=(
                                "该兼容网关未开放 /models 接口，音乐/音效模型不自动发起计费生成测试，"
                                "请在画布中直接验证"
                            ),
                            latency_ms=_elapsed(started),
                        )
                    audio = await provider.synthesize_speech("连通性测试", model)
                    if not audio.data:
                        return AIConfigTestResult(
                            ok=False, message="音频模型未返回有效音频数据", latency_ms=_elapsed(started)
                        )
                    size_kb = max(1, round(len(audio.data) / 1024))
                    return AIConfigTestResult(
                        ok=True,
                        message=f"连接成功，已合成测试音频（约 {size_kb} KB）",
                        latency_ms=_elapsed(started),
                    )
        except TimeoutError:
            return AIConfigTestResult(
                ok=False, message=f"连接超时（{TEST_TIMEOUT_SECONDS} 秒）", latency_ms=_elapsed(started)
            )
        except AIProviderError as exc:
            return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
        if any(m["id"] == model for m in items):
            message = f"连接成功，接口提供模型 {model}"
        else:
            message = f"连接成功，但模型列表中未找到 {model}，请确认模型名"
        return AIConfigTestResult(ok=True, message=message, latency_ms=_elapsed(started))

    return await _test_audio_tts_fallback(provider, model, started)


async def _test_audio_tts_fallback(provider: LLMProvider, model: str, started: float) -> AIConfigTestResult:
    try:
        async with asyncio.timeout(TEST_TIMEOUT_SECONDS):
            audio = await provider.synthesize_speech("连通性测试", model)
    except TimeoutError:
        return AIConfigTestResult(
            ok=False, message=f"连接超时（{TEST_TIMEOUT_SECONDS} 秒）", latency_ms=_elapsed(started)
        )
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    if not audio.data:
        return AIConfigTestResult(ok=False, message="音频模型未返回有效音频数据", latency_ms=_elapsed(started))
    size_kb = max(1, round(len(audio.data) / 1024))
    return AIConfigTestResult(
        ok=True, message=f"连接成功，已合成测试音频（约 {size_kb} KB）", latency_ms=_elapsed(started)
    )


async def _test_lip_sync_config(cfg: AIConfig, cipher: SecretCipher, *, allow_private: bool) -> AIConfigTestResult:
    """对口型模型不发起计费视频生成；校验密钥解密、端点安全与适配器配置。"""
    from app.ai.providers.lip_sync import build_lip_sync_provider

    started = time.perf_counter()
    try:
        api_key = cipher.decrypt(cfg.api_key_enc)
    except ValueError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    try:
        provider = build_lip_sync_provider(
            cfg.provider, api_key, cfg.base_url, TEST_TIMEOUT_SECONDS, allow_private=allow_private,
        )
        if not allow_private:
            await ensure_endpoint_allowed(provider.base_url)
        cap = provider.capabilities(cfg.model)
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    transport_label = {
        "signed_url": "公网签名外链",
        "multipart_upload": "流式文件上传",
        "auto": "签名外链 / 流式上传自动回退",
    }[cap.input_transport]
    return AIConfigTestResult(
        ok=True,
        message=f"对口型配置校验通过（{cfg.provider} / {cfg.model}，传输模式：{transport_label}；不触发计费任务）",
        latency_ms=_elapsed(started),
    )


def _describe_image_tool_capabilities(provider: str, model: str, declared: dict | None) -> str:
    from app.ai.providers.image_tool import image_tool_capabilities, parse_segment_capability

    if declared is not None:
        parts = []
        if isinstance(declared.get("remove_background"), dict):
            parts.append("抠图")
        upscale = declared.get("upscale")
        if isinstance(upscale, dict):
            # 能力声明来自外部服务：结构不符时按未声明处理，不能让连通测试 500。
            raw_scales = upscale.get("scales")
            scales = [str(item) for item in raw_scales if type(item) is int] if isinstance(raw_scales, list) else []
            fidelity = "，可调保真度" if upscale.get("fidelity") is True else ""
            parts.append(f"超分 {'/'.join(scales) or '?'}x{fidelity}")
        segment = parse_segment_capability(declared)
        if segment.available:
            prompt_names = {"point": "点击", "box": "框选"}
            prompt_label = "/".join(prompt_names[item] for item in segment.prompts)
            parts.append(f"智能选区（{prompt_label}）")
        return f"服务声明能力：{'、'.join(parts) or '未声明可用操作'}"
    capabilities = image_tool_capabilities(provider, model)
    parts = []
    if "remove_bg" in capabilities.operations:
        parts.append("抠图")
    if "upscale" in capabilities.operations:
        fidelity = "，可调保真度" if capabilities.supports_fidelity else "，不支持保真度"
        parts.append(f"超分 {'/'.join(str(item) for item in capabilities.scales)}x{fidelity}")
    source = "未提供能力声明，按默认能力处理" if provider != "stability" else "按模型静态能力处理"
    return f"{source}：{'、'.join(parts)}"


async def _test_image_tool_config(cfg: AIConfig, cipher: SecretCipher, *, allow_private: bool) -> AIConfigTestResult:
    """图像后处理不发起计费处理：校验密钥解密、端点安全、适配器构造与能力声明；
    通用协议仅读取零成本的 ``GET /v1/images/capabilities``（未实现时按默认能力）。"""
    from app.ai.providers.image_tool import GenericImageToolClient, StabilityImageToolProvider, image_tool_capabilities

    started = time.perf_counter()
    try:
        api_key = cipher.decrypt(cfg.api_key_enc)
    except ValueError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    declared = None
    try:
        if not allow_private:
            await ensure_endpoint_allowed(cfg.base_url)
        image_tool_capabilities(cfg.provider, cfg.model)
        if cfg.provider == "stability":
            provider = StabilityImageToolProvider(api_key, cfg.base_url, TEST_TIMEOUT_SECONDS)
            provider.follow_redirects = allow_private
            provider.ensure_configured()
        else:
            client = GenericImageToolClient(
                api_key, cfg.base_url, TEST_TIMEOUT_SECONDS, allow_private=allow_private, provider=cfg.provider,
            )
            declared = await client.probe_capabilities()
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    summary = _describe_image_tool_capabilities(cfg.provider, cfg.model, declared)
    return AIConfigTestResult(
        ok=True,
        message=f"图像后处理配置校验通过（{cfg.provider} / {cfg.model}；{summary}；不触发计费处理）",
        latency_ms=_elapsed(started),
    )


def _describe_video_tool_capabilities(provider: str, model: str, declared: dict | None) -> str:
    from app.ai.providers.video_tool import video_tool_capabilities

    if declared is not None:
        parts = []
        upscale = declared.get("upscale")
        if isinstance(upscale, dict):
            raw_res = upscale.get("resolutions")
            resolutions = [
                str(item) for item in raw_res if isinstance(item, str) and item.strip()
            ] if isinstance(raw_res, list) else []
            fidelity = "，可调保真度" if upscale.get("fidelity") is True else ""
            parts.append(f"超分 {'/'.join(resolutions) or '1080p/4k'}{fidelity}")
        interp = declared.get("interpolate")
        if isinstance(interp, dict):
            raw_fps = interp.get("fps")
            fps_items = [str(item) for item in raw_fps if type(item) is int] if isinstance(raw_fps, list) else []
            parts.append(f"插帧 {'/'.join(fps_items) or '60'}fps")
        return f"服务声明能力：{'、'.join(parts) or '未声明可用操作'}"
    capabilities = video_tool_capabilities(provider, model)
    parts = []
    if "upscale" in capabilities.operations:
        fidelity = "，可调保真度" if capabilities.supports_fidelity else "，不支持保真度"
        parts.append(f"超分 {'/'.join(capabilities.upscale_resolutions)}{fidelity}")
    if "interpolate" in capabilities.operations:
        parts.append(f"插帧 {'/'.join(str(item) for item in capabilities.interpolate_fps)}fps")
    return f"未提供能力声明，按默认能力处理：{'、'.join(parts)}"


async def _test_video_tool_config(cfg: AIConfig, cipher: SecretCipher, *, allow_private: bool) -> AIConfigTestResult:
    """视频后处理零成本连通测试：仅探测 GET {base}/v1/videos/capabilities（404/405/501 按默认能力处理），不计费。"""
    from app.ai.providers.video_tool import build_video_tool_provider

    started = time.perf_counter()
    try:
        api_key = cipher.decrypt(cfg.api_key_enc)
    except ValueError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    try:
        provider = build_video_tool_provider(
            cfg.provider, api_key, cfg.base_url, TEST_TIMEOUT_SECONDS, allow_private=allow_private,
        )
        if not allow_private:
            await ensure_endpoint_allowed(provider.base_url)
        declared = await provider.probe_capabilities()
    except AIProviderError as exc:
        return AIConfigTestResult(ok=False, message=str(exc), latency_ms=_elapsed(started))
    summary = _describe_video_tool_capabilities(cfg.provider, cfg.model, declared)
    return AIConfigTestResult(
        ok=True,
        message=f"视频后处理配置校验通过（{cfg.provider} / {cfg.model}；{summary}；不触发计费任务）",
        latency_ms=_elapsed(started),
    )


def _elapsed(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)


async def list_models(
    db: AsyncSession,
    cipher: SecretCipher,
    factory: ProviderFactory,
    user_id: int,
    req: ModelListRequest,
    *,
    allow_private: bool,
) -> ModelListResult:
    """用表单中尚未保存的参数拉取模型列表；Key 为空时可回退到已保存配置的 Key。"""
    if req.provider in MANUAL_MODEL_PROVIDERS:
        raise BadRequestError("请从厂商控制台获取模型名称并手动填写")
    api_key = (req.api_key or "").strip()
    if not api_key and req.config_id is not None:
        saved = await get_config(db, user_id, req.config_id)
        try:
            api_key = cipher.decrypt(saved.api_key_enc)
        except ValueError as exc:
            raise BadRequestError(str(exc)) from exc
    base_url = _clean_base_url(req.base_url)
    try:
        if not allow_private:
            await ensure_endpoint_allowed(base_url)
        provider = factory(req.provider, api_key, base_url, LIST_MODELS_TIMEOUT_SECONDS)
        provider.follow_redirects = allow_private
        async with asyncio.timeout(LIST_MODELS_TIMEOUT_SECONDS):
            items = await provider.list_models()
    except TimeoutError as exc:
        raise BadRequestError(f"获取模型列表超时（{LIST_MODELS_TIMEOUT_SECONDS} 秒）") from exc
    except AIProviderError as exc:
        raise BadRequestError(str(exc).replace("模型调用失败", "获取模型列表失败", 1)) from exc
    unique = {m["id"]: m for m in items}
    return ModelListResult(models=[ModelInfo(id=k, name=unique[k]["name"]) for k in sorted(unique)])

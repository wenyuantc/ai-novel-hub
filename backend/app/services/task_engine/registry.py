"""任务类型注册表：kind → TaskHandler。后续子任务注册新类型只需实现 TaskHandler 协议（on_success 可选）。"""

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.ai.providers import ProviderFactory
from app.core.config import Settings
from app.core.errors import BadRequestError
from app.core.security import SecretCipher
from app.models import Task

if TYPE_CHECKING:
    from app.plugins.registry import PluginRegistry

Event = tuple[str, dict[str, Any]]


def _default_mcp_connector() -> Any:
    from app.services.mcp.client import connect

    return connect


@dataclass
class TaskContext:
    """引擎与创建请求共享的依赖。settings 每次使用时读取（测试会在运行中修改）。"""

    sessionmaker: async_sessionmaker[AsyncSession]
    settings: Settings
    cipher: SecretCipher
    factory: ProviderFactory
    # MCP 连接工厂 connector(McpTarget, *, allow_private) -> async context manager；测试替换为假实现
    mcp_connector: Any = field(default_factory=_default_mcp_connector)
    task_engine: Any = field(default=None, repr=False)
    feature_plugins: "PluginRegistry | None" = field(default=None, repr=False)


@dataclass
class TaskSpec:
    """validate_and_claim 的产出：待插入任务的字段。input 必须可 JSON 序列化，且含原始请求 request。"""

    project_id: int | None
    chapter_id: int | None
    resource_key: str | None
    title: str
    input: dict[str, Any] = field(default_factory=dict)
    # 同键任务排队串行（resource_key 冲突即拒绝；serial_key 冲突则等待前一个结束）
    serial_key: str | None = None
    # 非重试接口创建、但承接自某个旧任务（如向导从中断处继续）时记入 tasks.retry_of_id
    retry_of_id: int | None = None


class TaskHandler(Protocol):
    kinds: tuple[str, ...]
    # 显式 opt-in：build_job/on_abort/on_success 须接收领取时的 execution 关键字。
    # 未迁移的作者 handler 保持旧签名；协作者任务不得走旧签名。
    execution_identity_aware: bool

    async def validate_and_claim(
        self, db: AsyncSession, ctx: TaskContext, *, user_id: int, kind: str, params: dict[str, Any]
    ) -> TaskSpec:
        """创建任务的请求内同步执行：鉴权、配置解析、SSRF / 参数校验、资源抢占。不 commit；业务错误抛 AppError。"""
        ...

    async def build_job(self, ctx: TaskContext, task: Task, **options: Any) -> Any:
        """opt-in 的 execution 来自领取事务，重读 Task 只用于验证，不能作为新身份。"""
        ...

    def run(self, job: Any, ctx: TaskContext) -> AsyncIterator[Event]:
        """产出 delta / continue / done / error 事件；被取消时自行在 finally 中回退。"""
        ...

    def progress(self, task: Task, text: str) -> int:
        """按已输出文本估算进度（0–95）。"""
        ...

    async def on_abort(self, ctx: TaskContext, task: Task) -> None:
        """任务失败/取消/中断时幂等清理资源，失败须抛出供引擎/删除协调器登记。"""
        ...

    # 可选：abort_status_aware = True。执行体收尾时 on_abort 接收 terminal_status（失败/取消/中断），
    # 独立清理入口从持久取消意图取证，此参数可省略。
    # 可选：resume_after_interrupt = True。仅限可从持久断点幂等续跑的处理器。
    # 关停/失联后以新执行键重新领取同一任务，用户/管理员取消仍调用 on_abort。
    # 可选：async def on_success(self, ctx: TaskContext, task: Task) -> None
    #   任务写入 succeeded 后、广播 done 之前调用（引擎用 getattr 探测）；异常只记日志，不影响任务状态。
    # 可选（插件）：def scope_out(task) -> dict[str, int] | None，返回公开定位 ID，不暴露原始输入。
    # 可选（多步任务，task_service 用 getattr 探测）：
    #   async def validate_retry(self, db, ctx, *, user_id: int, task: Task) -> TaskSpec   重试时代替 validate_and_claim
    #   async def revalidate_resume(self, db, ctx, task: Task) -> None                     待审核任务继续前重新校验
    #   def finish_result(self, task: Task) -> dict                                         待审核任务被结束时的 result
    # run 还可产出：paused（到达审核点，任务转为待审核）、reset（清空实时输出），
    # stage（阶段文案及可选的 0 至 99 整数 progress）
    #   以及任意自定义事件（原样广播）。


_HANDLERS: dict[str, TaskHandler] = {}


def register(handler: TaskHandler) -> TaskHandler:
    for kind in handler.kinds:
        _HANDLERS[kind] = handler
    return handler


def get_handler(kind: str) -> TaskHandler:
    handler = _HANDLERS.get(kind)
    if handler is None:
        from app.plugins.registry import current

        handler = current.get().handler(kind)
    if handler is None:
        raise BadRequestError(f"不支持的任务类型：{kind}")
    return handler


def should_resume_after_interrupt(handler: Any, task_or_execution: Any) -> bool:
    """判定中断任务是否支持原收据幂等续跑；支持按任务载荷细粒度判定。"""
    if handler is None:
        return False
    check = getattr(handler, "should_resume_after_interrupt", None)
    if callable(check):
        return bool(check(task_or_execution))
    return getattr(handler, "resume_after_interrupt", False) is True

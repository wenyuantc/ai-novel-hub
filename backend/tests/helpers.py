import asyncio
import hashlib
import json
import time
from copy import deepcopy
from dataclasses import dataclass, field

import httpx
from cryptography.fernet import Fernet

from app.ai.providers import LLMProvider
from app.ai.providers.base import AIProviderError, GeneratedAudio, GeneratedImage
from app.ai.providers.dispatch_hooks import current_dispatch_hooks
from app.ai.tools import AgentEvent
from app.core.config import Settings

TEST_FERNET_KEY = Fernet.generate_key().decode()
TEST_JWT_SECRET = "test-jwt-secret-0123456789abcdef"


@dataclass(eq=False)
class Gate:
    """FakeLLM 分片中的阻塞点：流到达这里时置 reached，等 release() 后才继续产出后续分片。"""

    reached: asyncio.Event = field(default_factory=asyncio.Event)
    released: asyncio.Event = field(default_factory=asyncio.Event)

    def release(self) -> None:
        self.released.set()

    async def wait_reached(self, within: float = 5.0) -> None:
        await asyncio.wait_for(self.reached.wait(), within)


@dataclass
class FakeLLM:
    """可编程的假模型：按队列依次返回预设分片（或抛出异常），并记录每次调用。"""

    responses: list[list[str] | Exception] = field(default_factory=list)
    calls: list[dict] = field(default_factory=list)
    # list_models 的预设结果（或异常），以及每次调用的参数
    models: list[dict] | Exception = field(default_factory=list)
    list_calls: list[dict] = field(default_factory=list)
    # 未产出完就被关闭（取消 / 断开）的流数量
    aborted: int = 0
    # embed：每次调用的 {model, texts}；embed_error 非空时抛出（一次性：抛出后清空，除非 embed_error_sticky）
    embed_calls: list[dict] = field(default_factory=list)
    embed_error: Exception | None = None
    embed_error_sticky: bool = False
    embed_dim: int = 64
    # 每次 embed 依次消费一项（None 表示不阻塞）：before 在受控发送门禁（模拟响应头）之前阻塞，
    # after 在门禁放行、记录调用之后、返回向量之前阻塞，用于构造「发送前」与「发送后写入前」时序。
    embed_before_gates: list[Gate | None] = field(default_factory=list)
    embed_after_gates: list[Gate | None] = field(default_factory=list)
    # 每次 chat_tools_stream 消费一项；可在事件之间插入异常/Gate 验证中断与取消。
    tool_script: list[list[AgentEvent | Exception | Gate] | Exception] = field(default_factory=list)
    tool_calls: list[dict] = field(default_factory=list)
    images: list[GeneratedImage | Exception] = field(default_factory=list)
    image_calls: list[dict] = field(default_factory=list)
    image_after_gates: list[Gate | None] = field(default_factory=list)
    audios: list[GeneratedAudio | Exception] = field(default_factory=list)
    audio_calls: list[dict] = field(default_factory=list)
    music_calls: list[dict] = field(default_factory=list)
    sfx_calls: list[dict] = field(default_factory=list)
    audio_after_gates: list[Gate | None] = field(default_factory=list)
    image_tool_results: list[GeneratedImage | Exception] = field(default_factory=list)
    image_tool_calls: list[dict] = field(default_factory=list)
    image_tool_after_gates: list[Gate | None] = field(default_factory=list)
    _providers: set[LLMProvider] = field(default_factory=set, repr=False)
    _provider_names: dict[LLMProvider, str] = field(default_factory=dict, repr=False)

    def push(self, item: "str | list[str | Exception | Gate] | Exception") -> None:
        if isinstance(item, str):
            item = [item[i : i + 7] for i in range(0, len(item), 7)]
        self.responses.append(item)

    def push_tools(self, events: list[AgentEvent | Exception | Gate] | Exception) -> None:
        self.tool_script.append(events)

    def factory(self, provider: str, api_key: str, base_url: str | None, timeout: float) -> LLMProvider:
        fake = self

        class _Provider(LLMProvider):
            # 纯内存替身模拟一次本地响应头，令受控调用实际执行数据库门禁预检。
            # 该模拟不发网络，也不能作为真实 HTTP 发送顺序的验证证据。
            uses_dispatch_hooks = True

            async def _preflight(self):
                hooks = current_dispatch_hooks()
                if hooks is None:
                    return
                request = httpx.Request("POST", "https://fake-provider.invalid/request")
                for hook in hooks.event_hooks["request"]:
                    await hook(request)
                response = httpx.Response(200, request=request)
                for hook in hooks.event_hooks["response"]:
                    await hook(response)

            async def generate_image(self, prompt, model, *, options=None):
                await self._preflight()
                call = {"provider": provider, "model": model, "prompt": prompt}
                if options is not None:
                    call["options"] = options
                fake.image_calls.append(call)
                gate = fake.image_after_gates.pop(0) if fake.image_after_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                if provider == "anthropic":
                    return await super().generate_image(prompt, model)
                item = fake.images.pop(0) if fake.images else AIProviderError("未设置测试图片")
                if isinstance(item, Exception):
                    raise item
                return item

            async def remove_background(self, image, model, *, options=None):
                return await self._image_tool("remove_bg", image, model, options)

            async def upscale_image(self, image, model, *, options):
                return await self._image_tool("upscale", image, model, options)

            async def segment_image(self, image, model, *, options):
                return await self._image_tool("segment", image, model, options)

            async def _image_tool(self, operation, image, model, options):
                await self._preflight()
                call = {"operation": operation, "provider": provider, "model": model, "image": image}
                if options is not None:
                    call["options"] = options
                fake.image_tool_calls.append(call)
                gate = fake.image_tool_after_gates.pop(0) if fake.image_tool_after_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                if operation == "segment" and provider not in ("openai_compat", "self_hosted_image"):
                    return await super().segment_image(image, model, options=options)
                if provider not in ("openai_compat", "self_hosted_image", "stability"):
                    if operation == "remove_bg":
                        return await super().remove_background(image, model, options=options)
                    return await super().upscale_image(image, model, options=options)
                results = fake.image_tool_results
                item = results.pop(0) if results else AIProviderError("未设置测试后处理图片")
                if isinstance(item, Exception):
                    raise item
                return item

            async def synthesize_speech(self, text, model, *, options=None):
                await self._preflight()
                call = {"mode": "tts", "provider": provider, "model": model, "text": text}
                if options is not None:
                    call["options"] = options
                fake.audio_calls.append(call)
                gate = fake.audio_after_gates.pop(0) if fake.audio_after_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                if provider not in ("openai_compat", "minimax", "elevenlabs"):
                    return await super().synthesize_speech(text, model, options=options)
                item = fake.audios.pop(0) if fake.audios else AIProviderError("未设置测试音频")
                if isinstance(item, Exception):
                    raise item
                return item

            async def generate_music(self, prompt, model, *, options=None):
                await self._preflight()
                call = {"mode": "bgm", "provider": provider, "model": model, "prompt": prompt}
                if options is not None:
                    call["options"] = options
                fake.audio_calls.append(call)
                fake.music_calls.append(call)
                gate = fake.audio_after_gates.pop(0) if fake.audio_after_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                if provider not in ("openai_compat", "minimax", "elevenlabs"):
                    return await super().generate_music(prompt, model, options=options)
                item = fake.audios.pop(0) if fake.audios else AIProviderError("未设置测试音频")
                if isinstance(item, Exception):
                    raise item
                return item

            async def generate_sfx(self, prompt, model, *, options=None):
                await self._preflight()
                call = {"mode": "sfx", "provider": provider, "model": model, "prompt": prompt}
                if options is not None:
                    call["options"] = options
                fake.audio_calls.append(call)
                fake.sfx_calls.append(call)
                gate = fake.audio_after_gates.pop(0) if fake.audio_after_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                if provider not in ("openai_compat", "elevenlabs"):
                    return await super().generate_sfx(prompt, model, options=options)
                item = fake.audios.pop(0) if fake.audios else AIProviderError("未设置测试音频")
                if isinstance(item, Exception):
                    raise item
                return item

            async def chat_tools_stream(
                self, messages, model, tools, *, tool_choice="auto", max_tokens=None, thinking="off", temperature=None
            ):
                await self._preflight()
                call = {
                    "provider": provider,
                    "api_key": api_key,
                    "base_url": base_url,
                    "model": model,
                    "messages": deepcopy(messages),
                    "tools": deepcopy(tools),
                    "tool_choice": tool_choice,
                    "max_tokens": max_tokens,
                    "thinking": thinking,
                    "temperature": temperature,
                }
                fake.calls.append(call)
                fake.tool_calls.append(call)
                item = fake.tool_script.pop(0) if fake.tool_script else [("text", {"text": "ok"})]
                if isinstance(item, Exception):
                    raise item
                completed = False
                has_finish = False
                try:
                    for event in item:
                        if isinstance(event, Gate):
                            event.reached.set()
                            await event.released.wait()
                            continue
                        if isinstance(event, Exception):
                            raise event
                        has_finish |= event[0] == "finish"
                        yield deepcopy(event)
                    if not has_finish:
                        yield "finish", {"reason": "stop"}
                    completed = True
                finally:
                    if not completed:
                        fake.aborted += 1

            async def list_models(self):
                await self._preflight()
                fake.list_calls.append(
                    {"provider": provider, "api_key": api_key, "base_url": base_url, "timeout": timeout}
                )
                if isinstance(fake.models, Exception):
                    raise fake.models
                return [{"id": m["id"], "name": m.get("name")} for m in fake.models]

            async def embed(self, texts, model):
                gate = fake.embed_before_gates.pop(0) if fake.embed_before_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                await self._preflight()
                fake.embed_calls.append({"provider": provider, "model": model, "texts": list(texts)})
                gate = fake.embed_after_gates.pop(0) if fake.embed_after_gates else None
                if gate is not None:
                    gate.reached.set()
                    await gate.released.wait()
                if fake.embed_error is not None:
                    err = fake.embed_error
                    if not fake.embed_error_sticky:
                        fake.embed_error = None
                    raise err
                return [fake_vector(t, fake.embed_dim) for t in texts]

            async def generate_stream(self, messages, model, *, temperature=None, max_tokens=None, thinking="off"):
                await self._preflight()
                fake.calls.append(
                    {
                        "provider": provider,
                        "api_key": api_key,
                        "base_url": base_url,
                        "model": model,
                        "messages": messages,
                        "max_tokens": max_tokens,
                        "thinking": thinking,
                    }
                )
                item = fake.responses.pop(0) if fake.responses else ["ok"]
                if isinstance(item, Exception):
                    raise item
                completed = False
                try:
                    for chunk in item:
                        if isinstance(chunk, Gate):
                            chunk.reached.set()
                            await chunk.released.wait()
                            continue
                        if isinstance(chunk, Exception):
                            raise chunk
                        yield chunk
                    completed = True
                finally:
                    if not completed:
                        fake.aborted += 1

        instance = _Provider(api_key=api_key, base_url=base_url, timeout=timeout)
        self._providers.add(instance)
        self._provider_names[instance] = provider
        return instance


def fake_vector(text: str, dim: int = 64) -> list[float]:
    """确定性的假向量：按字符二元组哈希到 dim 维计数（共享二元组越多，余弦越高），未归一化。"""
    vec = [0.0] * dim
    chars = [c for c in text if not c.isspace()]
    grams = ["".join(chars[i : i + 2]) for i in range(max(1, len(chars) - 1))] if chars else []
    for g in grams:
        h = int(hashlib.md5(g.encode()).hexdigest(), 16)
        vec[h % dim] += 1.0
    if not any(vec):
        vec[0] = 1.0
    return vec


def make_settings(tmp_path, **overrides) -> Settings:
    values = {
        # 每个测试独立的临时库文件（tmp_path 由 pytest 按测试单独创建）
        "database_url": f"sqlite+aiosqlite:///{tmp_path / 'test.db'}",
        "jwt_secret": TEST_JWT_SECRET,
        "encryption_key": TEST_FERNET_KEY,
        "registration_enabled": True,
        "cookie_secure": False,
        "frontend_dist_dir": str(tmp_path / "no-dist"),
        "media_dir": str(tmp_path / "media"),
        "backup_dir": str(tmp_path / "backups"),
        # 自动分析会额外排队任务并消耗 FakeLLM 的预设输出：默认关闭，自动分析相关测试显式开启
        "auto_analyze_enabled": False,
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[call-arg]


async def register(client: httpx.AsyncClient, username: str = "alice", password: str = "secret123") -> dict:
    resp = await client.post("/api/v1/auth/register", json={"username": username, "password": password})
    assert resp.status_code == 201, resp.text
    return resp.json()


async def create_project(client: httpx.AsyncClient, **kw) -> dict:
    body = {"title": "星海纪元", "genre": "科幻", "premise": "人类首次接触外星文明", "style": "冷峻克制"}
    body.update(kw)
    resp = await client.post("/api/v1/projects", json=body)
    assert resp.status_code == 201, resp.text
    return resp.json()


async def chapter_title_save_body(client: httpx.AsyncClient, chapter_url: str, title: str) -> dict:
    response = await client.get(f"{chapter_url}/scenes")
    assert response.status_code == 200, response.text
    page = response.json()
    scene = page["items"][0]
    return {
        "title": title,
        "expected_title": scene["chapter_title"],
        "expected_scene_id": scene["id"],
        "expected_content_revision": page["content_revision"],
    }


async def mark_existing_settings(app, project_id: int) -> None:
    """将历史行为回归的测试档案标记为 0037 升级前已存在；新建默认另行验证。"""
    from sqlalchemy import update

    from app.models import Career, Character, Organization, WorldSetting

    async with app.state.sessionmaker() as db:
        for model in (Character, WorldSetting, Organization, Career):
            await db.execute(update(model).where(model.project_id == project_id).values(ai_mode=None))
        await db.commit()


async def purge_trashed_project(admin: httpx.AsyncClient, project_id: int) -> None:
    """仅清理测试中已明确软删除的作品，走真实管理员精确确认接口。"""
    listing = await admin.get("/api/v1/admin/recycle-bin/projects", params={"page_size": 100})
    assert listing.status_code == 200, listing.text
    row = next(item for item in listing.json()["items"] if item["id"] == project_id)
    response = await admin.post(
        f"/api/v1/admin/recycle-bin/projects/{project_id}/purge",
        json={"deleted_at": row["deleted_at"], "title": row["title"], "confirm": True},
    )
    assert response.status_code == 204, response.text


async def create_ai_config(client: httpx.AsyncClient, **kw) -> dict:
    body = {
        "name": "测试模型",
        "provider": "openai_compat",
        "base_url": "https://api.example.com/v1/",
        "api_key": "sk-test-abcdefgh1234",
        "model": "gpt-test",
    }
    body.update(kw)
    resp = await client.post("/api/v1/ai-configs", json=body)
    assert resp.status_code == 201, resp.text
    return resp.json()


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events = []
    for frame in text.split("\n\n"):
        event, data = None, None
        for line in frame.splitlines():
            if line.startswith("event: "):
                event = line[len("event: ") :]
            elif line.startswith("data: "):
                data = json.loads(line[len("data: ") :])
        if event:
            events.append((event, data))
    return events


TERMINAL_TASK_STATUSES = ("succeeded", "failed", "cancelled", "interrupted")


def task_identity(task: dict | tuple[int, str] | int) -> tuple[int, dict[str, str]]:
    """保留创建/列表响应中的身份；过渡期的整数调用不通过当前 ID 反查凭据。"""
    if isinstance(task, dict):
        task_id, task_key = task["id"], task["task_key"]
    elif isinstance(task, tuple):
        task_id, task_key = task
    else:
        return task, {}
    if not isinstance(task_id, int) or not isinstance(task_key, str) or not task_key:
        raise ValueError("任务引用必须包含原响应的 task_key")
    return task_id, {"task_key": task_key}


def task_params(task: dict | tuple[int, str]) -> dict[str, str]:
    """从先前响应构造单任务请求参数。"""
    return task_identity(task)[1]


async def wait_task(
    client: httpx.AsyncClient, task: dict | tuple[int, str] | int,
    within: float = 5.0, statuses=TERMINAL_TASK_STATUSES,
):
    """轮询任务直到进入指定状态（默认任一终态），返回 TaskOut。"""
    task_id, params = task_identity(task)
    deadline = time.monotonic() + within
    while True:
        resp = await client.get(f"/api/v1/tasks/{task_id}", params=params)
        assert resp.status_code == 200, resp.text
        task = resp.json()
        if task["status"] in statuses:
            return task
        if time.monotonic() > deadline:
            raise AssertionError(f"任务 {task_id} 未在 {within}s 内进入 {statuses}：{task}")
        await asyncio.sleep(0.01)


async def wait_until(predicate, within: float = 5.0) -> None:
    deadline = time.monotonic() + within
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("等待条件超时")
        await asyncio.sleep(0.005)


async def drain_collaboration_checks(engine) -> None:
    """等协作复查完成，并让负责移出集合的 done callback 执行。"""
    while engine._collaboration_checks:
        await asyncio.gather(*list(engine._collaboration_checks), return_exceptions=True)
        # Python 3.12 的 gather 在任务全部完成时可同步返回；必须让出事件循环，
        # 否则集合中的已完成任务会被反复 gather，清理回调永远没有运行机会。
        await asyncio.sleep(0)


async def stream_task(
    client: httpx.AsyncClient, task: dict | tuple[int, str] | int, within: float = 10.0,
) -> list[tuple[str, dict]]:
    """订阅任务流直到 done / error（ASGITransport 会缓冲整个响应），返回解析后的事件。"""
    task_id, params = task_identity(task)
    resp = await asyncio.wait_for(client.get(f"/api/v1/tasks/{task_id}/stream", params=params), within)
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"].startswith("text/event-stream")
    return parse_sse(resp.text)


async def run_task(client: httpx.AsyncClient, resp: httpx.Response) -> tuple[dict, list[tuple[str, dict]]]:
    """创建任务的响应（202）→ 订阅至结束，返回 (最终 TaskOut, 事件)。"""
    assert resp.status_code == 202, resp.text
    events = await stream_task(client, resp.json())
    return events[-1][1]["task"], events


def streamed_text(events: list[tuple[str, dict]]) -> str:
    """快照文本 + 后续 delta：应等于完整输出。"""
    snapshot = next(d["text"] for e, d in events if e == "snapshot")
    return snapshot + "".join(d["text"] for e, d in events if e == "delta")


def final_event(events: list[tuple[str, dict]]) -> tuple[str, dict]:
    """终止事件（done / error）去掉 task 字段，便于与旧 SSE 断言对照。"""
    event, data = events[-1]
    return event, {k: v for k, v in data.items() if k != "task"}


async def stream_with_gate(
    app, client: httpx.AsyncClient, task: dict | tuple[int, str] | int, gate: Gate,
) -> httpx.Response:
    """任务阻塞在 gate 时先挂上订阅，再放行：保证全部 delta 都经由流到达。"""
    task_id, params = task_identity(task)
    await gate.wait_reached()
    pending = asyncio.ensure_future(client.get(f"/api/v1/tasks/{task_id}/stream", params=params))
    engine = app.state.task_engine
    await wait_until(lambda: (h := engine.hubs.get(task_id)) is not None and h.subscriber_count > 0)
    gate.release()
    return await asyncio.wait_for(pending, 10)


def analysis_json(**overrides) -> str:
    """章节分析的模型输出（JSON 文本），字段可覆盖。"""
    data = {
        "summary": "林远在山门试炼中击败对手，却身受重伤。",
        "plot_points": [{"text": "山门试炼开始", "importance": 3}, {"text": "林远击败对手", "importance": 5}],
        "hooks": [{"type": "悬念", "strength": 8, "text": "神秘人现身"}],
        "conflict": {"level": 7, "types": ["人与人"]},
        "emotion": {"tone": "紧张", "start": "平静", "middle": "激烈", "end": "悬疑"},
        "character_changes": [],
        "relationship_changes": [],
        "career_changes": [],
        "organization_changes": [],
        "foreshadows": [{"action": "plant", "text": "神秘玉佩", "keyword": "玉佩", "expected_resolve_chapter": 10}],
        "scores": {"pacing": 7, "engagement": 8, "coherence": 6},
        "suggestions": [
            {"category": "节奏", "priority": "high", "text": "开头铺垫过长，压缩到三段以内"},
            {"category": "对话", "priority": "medium", "text": "对手的台词更有个性"},
            {"category": "描写", "priority": "low", "text": "补充试炼场的环境描写"},
        ],
    }
    data.update(overrides)
    return json.dumps(data, ensure_ascii=False)

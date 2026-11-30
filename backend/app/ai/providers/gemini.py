import asyncio
import json
import math
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
from google import genai
from google.genai import types
from pydantic import TypeAdapter, ValidationError

from app.ai import references
from app.ai.images import validate_image
from app.ai.providers.base import (
    AIProviderError,
    ChatMessage,
    GeneratedImage,
    ImageCapabilityError,
    ImageOptions,
    LLMProvider,
    ModelInfo,
    ThinkingLevel,
    describe_error,
    describe_tools_error,
    split_system,
)
from app.ai.providers.dispatch_hooks import current_dispatch_hooks, model_client_event_hooks
from app.ai.providers.usage import ModelAttempt, model_attempt, valid_usage_count
from app.ai.tools import AgentEvent, AgentMessage, ToolCall, ToolChoice, ToolSpec, history_arguments, native_metadata

# Gemini 1.x / 2.x 用 thinking_budget（-1 = 动态，由模型在自身上限内决定）；3 及以后用 thinking_level
_BUDGET_MODEL = re.compile(r"gemini-[12](\.|-|$)")
_THINKING_BUDGET = {"low": 2048, "medium": 8192, "high": 16384, "xhigh": 24576, "max": -1}
# Gemini 最高只有 HIGH，xhigh / max 统一取 HIGH
_THINKING_LEVEL = {
    "low": types.ThinkingLevel.LOW,
    "medium": types.ThinkingLevel.MEDIUM,
    "high": types.ThinkingLevel.HIGH,
    "xhigh": types.ThinkingLevel.HIGH,
    "max": types.ThinkingLevel.HIGH,
}
_STYLE_INT_ADAPTER = TypeAdapter(int)


def thinking_config(model: str, thinking: ThinkingLevel) -> types.ThinkingConfig | None:
    """off 不发送思考配置。"""
    if thinking == "off":
        return None
    if _BUDGET_MODEL.search(model):
        return types.ThinkingConfig(thinking_budget=_THINKING_BUDGET[thinking])
    return types.ThinkingConfig(thinking_level=_THINKING_LEVEL[thinking])


def _gemini_schema(schema: dict, *, tool_name: str | None = None) -> dict:
    """展开 Pydantic 本地引用并移除 Gemini 不支持的关键字，保留同名业务属性。"""
    unsupported = {"additionalProperties", "$schema", "$id", "$defs", "definitions", "title", "default", "examples"}

    def clean(value: dict, refs: tuple[str, ...] = ()) -> dict:
        if ref := value.get("$ref"):
            if not ref.startswith("#/") or ref in refs:
                raise AIProviderError("工具参数结构包含不支持的循环或外部引用")
            target = schema
            for segment in ref[2:].split("/"):
                target = target[segment.replace("~1", "/").replace("~0", "~")]
            value = {**target, **{k: v for k, v in value.items() if k != "$ref"}}
            refs = (*refs, ref)
        result = {k: v for k, v in value.items() if k not in unsupported}
        # Pydantic 将单值 Literal[str] 输出为 const；Gemini Schema 用单项 enum 表示。
        # 不静默丢弃非文本常量约束，避免模型收到比本地校验更宽松的参数定义。
        if "const" in result:
            constant = result.pop("const")
            if not isinstance(constant, str):
                raise AIProviderError("Gemini 工具参数暂不支持非文本常量")
            result["enum"] = [constant]
        # Gemini Schema 没有 exclusiveMinimum/Maximum；整数边界可无损转换，
        # 非整数边界使用包含边界的提示，执行前仍由原 Pydantic schema 严格校验。
        if "exclusiveMinimum" in result:
            bound = result.pop("exclusiveMinimum")
            minimum = math.floor(bound) + 1 if result.get("type") == "integer" else bound
            result["minimum"] = max(minimum, result.get("minimum", minimum))
        if "exclusiveMaximum" in result:
            bound = result.pop("exclusiveMaximum")
            maximum = math.ceil(bound) - 1 if result.get("type") == "integer" else bound
            result["maximum"] = min(maximum, result.get("maximum", maximum))
        if "properties" in result:
            result["properties"] = {key: clean(prop, refs) for key, prop in result["properties"].items()}
        if isinstance(result.get("items"), dict):
            result["items"] = clean(result["items"], refs)
        if "anyOf" in result:
            variants = result["anyOf"]
            non_null = [item for item in variants if item.get("type") != "null"]
            if len(non_null) != len(variants):
                result["nullable"] = True
                if len(non_null) == 1:
                    result.pop("anyOf")
                    result.update(clean(non_null[0], refs))
                else:
                    result["anyOf"] = [clean(item, refs) for item in non_null]
            else:
                result["anyOf"] = [clean(item, refs) for item in variants]
        return result

    result = clean(schema)
    if tool_name == "start_task":
        # Gemini 的函数参数不能可靠表达 string | integer 联合类型；此路径仅用于本项目工具。
        # 以数字文本表达风格 ID，在输出边界转换成整数，再交由既有归属检查。
        properties = result.get("properties", {}).get("params", {}).get("properties", {})
        style = properties.get("style", {})
        variants = style.get("anyOf", [])
        has_names = any(v.get("type") == "string" and v.get("enum") == ["inherit", "none"] for v in variants)
        has_id = any(v.get("type") == "integer" for v in variants)
        if len(variants) == 2 and has_names and has_id:
            properties["style"] = {
                "type": "string",
                "nullable": bool(style.get("nullable")),
                "description": "写作风格：inherit、none，或用数字文本表示已有风格 ID。",
            }
    return result


def _gemini_tool_arguments(name: str, args: dict) -> dict:
    """仅规范本项目任务工具的风格 ID，保留签名原始 parts 和其他工具参数。"""
    if name != "start_task" or not isinstance(args.get("params"), dict):
        return args
    params = args["params"]
    style = params.get("style")
    if isinstance(style, str | float):
        try:
            style_id = _STYLE_INT_ADAPTER.validate_python(style)
        except ValidationError:
            return args
        if style_id > 2_147_483_647:
            raise AIProviderError("写作风格 ID 超出有效范围")
        return {**args, "params": {**params, "style": style_id}}
    return args


def _tool_contents(messages: list[AgentMessage]) -> tuple[str, list[types.Content]]:
    system = "\n\n".join(m.get("content", "") for m in messages if m["role"] == "system")
    contents: list[types.Content] = []
    native_ids: dict[str, str | None] = {}
    for message in messages:
        if message["role"] == "system":
            continue
        role = "model" if message["role"] == "assistant" else "user"
        parts: list[types.Part] = []
        if message["role"] == "tool":
            try:
                response = json.loads(message.get("content", ""))
            except ValueError:
                response = message.get("content", "")
            if not isinstance(response, dict):
                response = {"result": response}
            parts.append(
                types.Part(
                    function_response=types.FunctionResponse(
                        id=native_ids.get(message["tool_call_id"]), name=message["name"], response=response
                    )
                )
            )
        elif metadata := native_metadata(message, "gemini"):
            parts = [types.Part.model_validate(part) for part in metadata["parts"]]
            native_calls = [part.function_call for part in parts if part.function_call]
            for call, native_call in zip(message.get("tool_calls", []), native_calls, strict=True):
                native_ids[call["id"]] = native_call.id
        else:
            if message.get("content"):
                parts.append(types.Part(text=message["content"]))
            for call in message.get("tool_calls", []):
                parts.append(
                    types.Part(
                        function_call=types.FunctionCall(name=call["name"], args=history_arguments(call["arguments"]))
                    )
                )
                native_ids[call["id"]] = None
        if contents and contents[-1].role == role:
            contents[-1].parts.extend(parts)
        else:
            contents.append(types.Content(role=role, parts=parts))
    return system, contents


def _record_usage(
    attempt: ModelAttempt,
    usage: types.GenerateContentResponseUsageMetadata | None,
    *,
    include_cache: bool = True,
) -> None:
    if usage is None:
        return
    candidates = valid_usage_count(usage.candidates_token_count)
    thinking = valid_usage_count(usage.thoughts_token_count)
    attempt.set_usage(
        input_tokens=usage.prompt_token_count,
        output_tokens=candidates + (thinking or 0) if candidates is not None else None,
        cached_input_tokens=usage.cached_content_token_count if include_cache else None,
    )


def _embedding_tokens(embeddings: list[types.ContentEmbedding]) -> int | None:
    if not embeddings:
        return None
    total = 0
    for embedding in embeddings:
        count = embedding.statistics.token_count if embedding.statistics is not None else None
        # Gemini SDK 把此整数计量字段声明为 float。
        if isinstance(count, float) and count.is_integer():
            count = int(count)
        if (valid := valid_usage_count(count)) is None:
            return None
        total += valid
    return valid_usage_count(total)


class GeminiProvider(LLMProvider):
    uses_dispatch_hooks = True
    reports_model_usage = True

    def _client(self) -> genai.Client:
        hooks = current_dispatch_hooks()
        event_hooks = model_client_event_hooks()
        guarded_client = (
            hooks.own_client(httpx.AsyncClient(follow_redirects=self.follow_redirects, event_hooks=hooks.event_hooks))
            if hooks
            else None
        )
        http_options = types.HttpOptions(
            base_url=self.base_url,
            timeout=int(self.timeout * 1000),
            async_client_args={
                "follow_redirects": self.follow_redirects,
                **({"event_hooks": event_hooks} if event_hooks and not hooks else {}),
            },
            # 显式注入可确保装有 aiohttp 时也不绕开受控的 HTTPX 传输。
            httpx_async_client=guarded_client,
            retry_options=types.HttpRetryOptions(attempts=1) if hooks else None,
        )
        return genai.Client(api_key=self.api_key, http_options=http_options)

    @asynccontextmanager
    async def _content_attempt(self, client, **request):
        async with model_attempt() as attempt:
            stream = await attempt.invoke(client.aio.models.generate_content_stream(**request))
            try:
                yield attempt, stream
            finally:
                await stream.aclose()

    async def generate_image(self, prompt: str, model: str, *, options: ImageOptions | None = None) -> GeneratedImage:
        imagen = "imagen" in model.lower()
        inputs = ()
        mask_input = options.mask if options else None
        if options and (options.references or mask_input is not None):
            if imagen:
                raise ImageCapabilityError("该模型不支持参考图或蒙版精修，请换用 Gemini 原生生图模型")
            if mask_input is not None and options.references:
                # 保留源图与蒙版 PNG 原件，避免 JPEG 压缩破坏透明区域边界
                inputs = options.references
            elif options.references:
                inputs = await asyncio.to_thread(references.normalize_images, options.references)
        ratio = options.aspect_ratio if options else None
        client = None
        try:
            client = self._client()
            async with model_attempt() as attempt:
                if imagen:
                    try:
                        result = await attempt.invoke(client.aio.models.generate_images(
                            model=model,
                            prompt=prompt,
                            config=types.GenerateImagesConfig(number_of_images=1, aspect_ratio=ratio or "3:4"),
                        ))
                    except ValueError as exc:
                        if "not in gemini developer api mode" not in str(exc).lower():
                            raise
                        attempt.mark_not_sent()
                        raise AIProviderError(
                            "当前接口或 SDK 不支持 Imagen 图片生成，请在「模型配置」中换用 Gemini 原生生图模型"
                        ) from exc
                    attempt.mark_response()
                    images = result.generated_images or []
                    attempt.set_usage(image_count=sum(bool(item.image and item.image.image_bytes) for item in images))
                    if images and images[0].image is not None and images[0].image.image_bytes:
                        data = images[0].image.image_bytes
                        return GeneratedImage(data=data, mime_type=validate_image(data))
                else:
                    contents = prompt
                    if inputs or mask_input is not None:
                        edit_prompt = prompt
                        if mask_input is not None:
                            edit_prompt = (
                                "请基于第一张原始图片进行精准图像编辑。第二张图片是编辑蒙版（透明区域为允许重绘或延展区域，"
                                "非透明区域必须严格保留原图构图、主体与光影一致）。\n"
                                f"编辑指令：{prompt}"
                            )
                        parts = [types.Part.from_text(text=edit_prompt)]
                        parts.extend(types.Part.from_bytes(data=item.data, mime_type=item.mime_type) for item in inputs)
                        if mask_input is not None:
                            parts.append(types.Part.from_bytes(data=mask_input.data, mime_type=mask_input.mime_type))
                        contents = types.Content(role="user", parts=parts)
                    config = types.GenerateContentConfig(response_modalities=["IMAGE"])
                    if ratio:
                        config.image_config = types.ImageConfig(aspect_ratio=ratio)
                    result = await attempt.invoke(client.aio.models.generate_content(
                        model=model, contents=contents, config=config,
                    ))
                    attempt.mark_response()
                    images = [
                        part.inline_data.data
                        for candidate in result.candidates or []
                        for part in (candidate.content.parts or [] if candidate.content else [])
                        if part.inline_data is not None and part.inline_data.data
                    ]
                    attempt.set_usage(image_count=len(images))
                    _record_usage(attempt, result.usage_metadata, include_cache=False)
                    if images:
                        data = images[0]
                        return GeneratedImage(data=data, mime_type=validate_image(data))
                raise AIProviderError("图片模型未返回图片，可能被内容策略拦截，请调整提示词或更换模型")
        except AIProviderError:
            raise
        except Exception as exc:
            raise AIProviderError(describe_error(exc)) from exc
        finally:
            if client is not None:
                await client.aio.aclose()

    async def generate_stream(
        self,
        messages: list[ChatMessage],
        model: str,
        *,
        temperature: float | None = None,
        max_tokens: int | None = None,
        thinking: ThinkingLevel = "off",
    ) -> AsyncIterator[str]:
        system, rest = split_system(messages)
        contents = [
            types.Content(
                role="model" if m["role"] == "assistant" else "user",
                parts=[types.Part(text=m["content"])],
            )
            for m in rest
        ]
        config = types.GenerateContentConfig(
            system_instruction=system or None,
            temperature=temperature,
            max_output_tokens=max_tokens,
            thinking_config=thinking_config(model, thinking),
        )
        client = None
        try:
            client = self._client()
            async with self._content_attempt(
                client, model=model, contents=contents, config=config,
            ) as (attempt, stream):
                async for chunk in attempt.iterate(stream):
                    _record_usage(attempt, chunk.usage_metadata)
                    # chunk.text 已排除 thought 分片
                    text = chunk.text
                    if text:
                        yield text
        except AIProviderError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc
        finally:
            if client is not None:
                await client.aio.aclose()
                client.close()

    async def list_models(self) -> list[ModelInfo]:
        try:
            client = self._client()
            result: list[ModelInfo] = []
            async for m in await client.aio.models.list():
                name = (m.name or "").removeprefix("models/")
                actions = m.supported_actions
                if not name or (actions is not None and "generateContent" not in actions):
                    continue
                result.append(ModelInfo(id=name, name=m.display_name or None))
            return result
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc

    async def chat_tools_stream(
        self,
        messages: list[AgentMessage],
        model: str,
        tools: list[ToolSpec],
        *,
        tool_choice: ToolChoice = "auto",
        max_tokens: int | None = None,
        thinking: ThinkingLevel = "off",
        temperature: float | None = None,
    ) -> AsyncIterator[AgentEvent]:
        client = None
        try:
            system, contents = _tool_contents(messages)
            config = types.GenerateContentConfig(
                system_instruction=system or None,
                temperature=temperature,
                max_output_tokens=max_tokens,
                thinking_config=thinking_config(model, thinking),
                tools=[
                    types.Tool(
                        function_declarations=[
                            types.FunctionDeclaration(
                                name=tool["name"],
                                description=tool["description"],
                                parameters=_gemini_schema(tool["parameters"], tool_name=tool["name"])
                                if tool["parameters"].get("properties")
                                else None,
                            )
                            for tool in tools
                        ]
                    )
                ],
                tool_config=types.ToolConfig(
                    function_calling_config=types.FunctionCallingConfig(mode=tool_choice.upper())
                ),
                automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
                automatic_continuation=False,
            )
            # 历史可能已被摘要压缩，不能仅靠历史最大序号保证跨轮次唯一。
            request_id = uuid4().hex
            client = self._client()
            parts: list[dict] = []
            calls: list[ToolCall] = []
            reason = None
            usage = None
            async with self._content_attempt(
                client, model=model, contents=contents, config=config,
            ) as (attempt, stream):
                async for chunk in attempt.iterate(stream):
                    if chunk.usage_metadata is not None:
                        usage = chunk.usage_metadata
                        _record_usage(attempt, usage)
                    if not chunk.candidates:
                        continue
                    candidate = chunk.candidates[0]
                    for part in candidate.content.parts or [] if candidate.content else []:
                        # JSON 模式保留供应商签名，重放可无损恢复 thought 块。
                        parts.append(part.model_dump(mode="json", exclude_none=True))
                        if part.text and not part.thought:
                            yield "text", {"text": part.text}
                        if function := part.function_call:
                            if function.will_continue or function.partial_args:
                                raise AIProviderError("当前 Gemini 接口返回了不完整的工具参数，请重试")
                            call_id = function.id or f"call_{request_id}_{len(calls)}"
                            if not function.name:
                                raise AIProviderError("模型返回的工具调用缺少名称，请重试")
                            calls.append(
                                ToolCall(
                                    id=call_id,
                                    name=function.name,
                                    arguments=json.dumps(
                                        _gemini_tool_arguments(function.name, function.args or {}), ensure_ascii=False
                                    ),
                                )
                            )
                    if candidate.finish_reason:
                        reason = candidate.finish_reason.value
                if reason is None:
                    raise AIProviderError("模型工具调用流意外中断，请重试")
                if calls and reason != "STOP":
                    raise AIProviderError("模型工具调用未完整生成，请提高最大输出长度后重试")
            if usage:
                yield (
                    "usage",
                    {
                        "input_tokens": usage.prompt_token_count or 0,
                        "output_tokens": (usage.candidates_token_count or 0) + (usage.thoughts_token_count or 0),
                    },
                )
            if calls:
                calls[0]["provider_metadata"] = {"provider": "gemini", "parts": parts}
            for call in calls:
                yield "tool_call", call
            yield "finish", {"reason": reason}
        except AIProviderError:
            raise
        except Exception as exc:
            raise AIProviderError(describe_tools_error(exc)) from exc
        finally:
            if client is not None:
                await client.aio.aclose()
                client.close()

    async def embed(self, texts: list[str], model: str) -> list[list[float]]:
        """多条文本一次请求（Gemini API 走 batchEmbedContents）。"""
        client = None
        try:
            client = self._client()
            async with model_attempt() as attempt:
                resp = await attempt.invoke(client.aio.models.embed_content(model=model, contents=list(texts)))
                attempt.mark_response()
                embeddings = resp.embeddings or []
                vectors = [list(e.values or []) for e in embeddings]
                if len(vectors) != len(texts):
                    raise AIProviderError(f"模型调用失败：向量数量不符（请求 {len(texts)} 条，返回 {len(vectors)} 条）")
                attempt.set_usage(input_tokens=_embedding_tokens(embeddings))
        except AIProviderError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AIProviderError(describe_error(exc)) from exc
        finally:
            if client is not None:
                await client.aio.aclose()
                client.close()
        return vectors

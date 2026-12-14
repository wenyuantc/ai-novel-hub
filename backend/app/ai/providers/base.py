import math
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Literal, TypedDict

from app.ai.tools import AgentEvent, AgentMessage, ToolChoice, ToolSpec

TOOLS_UNSUPPORTED = "当前模型或接口不支持工具调用，请在「模型配置」中换用支持工具调用（function calling）的模型"


class ChatMessage(TypedDict):
    role: Literal["system", "user", "assistant"]
    content: str


# off = 不发送任何思考参数（默认会思考的模型按其默认行为）
ThinkingLevel = Literal["off", "low", "medium", "high", "xhigh", "max"]


class ModelInfo(TypedDict):
    id: str
    name: str | None


class AIProviderError(Exception):
    """模型调用失败（网络、鉴权、配额等），message 为可直接展示给用户的中文说明。"""


class ImageCapabilityError(AIProviderError):
    """不含厂商私有信息，可直接告诉调用人的图片能力限制。"""


class RequestPolicyError(AIProviderError):
    """受控请求被本地策略拒绝，不应归类为网络故障或模型不支持。"""


class ModelListUnsupportedError(AIProviderError):
    """兼容网关明确未实现 /models 目录接口（仅 404/405/501）。"""


@dataclass(frozen=True)
class ImageInput:
    data: bytes
    mime_type: str


ImageEditMode = Literal[
    "generate", "inpaint", "outpaint", "upscale", "remove_bg", "camera_angle", "lighting", "character_sheet"
]


@dataclass(frozen=True)
class ImageOptions:
    aspect_ratio: str | None = None
    references: tuple[ImageInput, ...] = ()
    mask: ImageInput | None = None
    edit_mode: ImageEditMode = "generate"

    def __post_init__(self) -> None:
        if self.aspect_ratio not in (None, "1:1", "16:9", "9:16", "4:3", "3:4"):
            raise ImageCapabilityError("不支持的图片画幅，请使用 1:1、16:9、9:16、4:3 或 3:4")


@dataclass(frozen=True)
class GeneratedImage:
    data: bytes
    mime_type: str


ImageToolOperation = Literal["remove_bg", "upscale", "segment"]
UpscaleScale = Literal[2, 4]
MAX_SEGMENT_PROMPTS = 32


def _require_unit_float(value: float, *, message: str) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ImageCapabilityError(message)
    result = float(value)
    if not 0.0 <= result <= 1.0:
        raise ImageCapabilityError(message)
    return result


@dataclass(frozen=True)
class RemoveBgOptions:
    """专有抠图选项：输出始终为与输入同尺寸、带 Alpha 通道的 PNG。"""

    output_format: Literal["png"] = "png"


@dataclass(frozen=True)
class UpscaleOptions:
    """专有超分选项：fidelity 为 None 表示使用服务默认（协议默认 1.0 最保真）。"""

    scale: UpscaleScale = 2
    fidelity: float | None = None
    prompt: str = ""


@dataclass(frozen=True)
class SegmentPointPrompt:
    """SAM 智能选区点击提示：坐标归一化到 [0, 1]，label=1 为正向前景、0 为负向排除。"""

    x: float
    y: float
    label: Literal[0, 1] = 1

    def __post_init__(self) -> None:
        _require_unit_float(self.x, message="智能选区点击坐标或正负标记无效")
        _require_unit_float(self.y, message="智能选区点击坐标或正负标记无效")
        if type(self.label) is not int or self.label not in (0, 1):
            raise ImageCapabilityError("智能选区点击坐标或正负标记无效")


@dataclass(frozen=True)
class SegmentBoxPrompt:
    """SAM 智能选区框选提示：左上角坐标与宽高均归一化到 [0, 1]，宽高须大于 0 且不超出图像边界。"""

    x: float
    y: float
    w: float
    h: float

    def __post_init__(self) -> None:
        x = _require_unit_float(self.x, message="智能选区框选区域无效")
        y = _require_unit_float(self.y, message="智能选区框选区域无效")
        w = _require_unit_float(self.w, message="智能选区框选区域无效")
        h = _require_unit_float(self.h, message="智能选区框选区域无效")
        if w <= 0.0 or h <= 0.0 or x + w > 1.0 + 1e-6 or y + h > 1.0 + 1e-6:
            raise ImageCapabilityError("智能选区框选区域无效")


SegmentPrompt = SegmentPointPrompt | SegmentBoxPrompt


@dataclass(frozen=True)
class SegmentOptions:
    """专有智能选区选项：至少 1 条、至多 32 条归一化点击或框选提示，输出单通道硬边蒙版。"""

    prompts: tuple[SegmentPrompt, ...]
    output: Literal["mask"] = "mask"

    def __post_init__(self) -> None:
        if (
            not isinstance(self.prompts, tuple)
            or not 1 <= len(self.prompts) <= MAX_SEGMENT_PROMPTS
            or any(not isinstance(item, SegmentPointPrompt | SegmentBoxPrompt) for item in self.prompts)
        ):
            raise ImageCapabilityError(f"智能选区提示须为 1 至 {MAX_SEGMENT_PROMPTS} 条有效点击或框选")
        if self.output != "mask":
            raise ImageCapabilityError("智能选区仅支持单通道 mask 输出")


@dataclass(frozen=True)
class ImageToolCapabilities:
    """图像后处理适配器能力声明；不支持的选项须在受理阶段显式拒收，禁止静默丢弃。

    - ``max_input_pixels`` / ``max_input_side``：超限时 ``oversize_input`` 决定先等比缩小（downscale）或拒收（reject）；
    - ``native_scale``：服务固定原生倍率（如 Stability fast 固定 4 倍），None 表示精确按请求倍率输出；
    - ``max_native_output_pixels``：按目标像素输出的服务（约 4MP），用于估算能否达到平台目标尺寸；
    - ``exact_output``：True 表示原生输出必须严格等于 输入×倍率（±1px），否则判失败。
    """

    operations: tuple[ImageToolOperation, ...] = ("remove_bg", "upscale")
    scales: tuple[int, ...] = (2, 4)
    supports_fidelity: bool = True
    max_input_pixels: int | None = None
    max_input_side: int | None = None
    min_input_side: int = 1
    min_input_pixels: int = 1
    oversize_input: Literal["downscale", "reject"] = "downscale"
    max_aspect_ratio: float | None = None
    remove_bg_max_input_pixels: int | None = None
    remove_bg_min_input_side: int = 1
    remove_bg_min_input_pixels: int = 1
    native_scale: int | None = None
    max_native_output_pixels: int | None = None
    exact_output: bool = True
    max_output_long_edge: int = 4096


@dataclass(frozen=True)
class ProcessedImage(GeneratedImage):
    """图像后处理结果：已规整到平台目标尺寸并编码；附带原生输出与输入缩放元数据供结果 params 记录。"""

    width: int = 0
    height: int = 0
    native_width: int | None = None
    native_height: int | None = None
    input_downscaled: bool = False


@dataclass(frozen=True)
class AudioOptions:
    voice: str | None = None
    speed: float | None = None
    emotion: str | None = None
    response_format: Literal["mp3", "wav"] = "mp3"


@dataclass(frozen=True)
class MusicOptions:
    duration_seconds: float | None = None
    instrumental: bool = True
    style_tags: tuple[str, ...] = ()
    lyrics: str | None = None
    response_format: Literal["mp3", "wav"] = "mp3"


@dataclass(frozen=True)
class SfxOptions:
    duration_seconds: float | None = None
    prompt_influence: float | None = None
    loop: bool = False
    style_tags: tuple[str, ...] = ()
    response_format: Literal["mp3", "wav"] = "mp3"


@dataclass(frozen=True)
class GeneratedAudio:
    data: bytes
    mime_type: str
    duration_ms: int | None = None


class LLMProvider(ABC):
    # 禁止访问私网时由 build_provider 置为 False，防止重定向跳回内网
    follow_redirects: bool = True
    # 三种实际 SDK 均在 HTTPX 每次发送前执行策略钩子；测试替身由服务层校验。
    uses_dispatch_hooks: bool = False
    # SDK 适配器在实际请求边界记录每次尝试；替身或其他实现可由调用方补充逻辑调用记录。
    reports_model_usage: bool = False

    def __init__(self, api_key: str, base_url: str | None = None, timeout: float = 300.0):
        self.api_key = api_key
        self.base_url = base_url or None
        self.timeout = timeout

    @abstractmethod
    def generate_stream(
        self,
        messages: list[ChatMessage],
        model: str,
        *,
        temperature: float | None = None,
        max_tokens: int | None = None,
        thinking: ThinkingLevel = "off",
    ) -> AsyncIterator[str]:
        """流式返回增量正文文本（不含思考内容）。实现为 async generator。失败时抛 AIProviderError。"""

    async def list_models(self) -> list[ModelInfo]:
        """列出接口可用模型。失败时抛 AIProviderError。"""
        raise AIProviderError("该接口类型不支持获取模型列表")

    async def generate_image(self, prompt: str, model: str, *, options: ImageOptions | None = None) -> GeneratedImage:
        raise AIProviderError(
            "该接口类型不支持图片生成，请在「模型配置」中换用 OpenAI 兼容或 Gemini 的图片模型"
        )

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
        """完整调用参数才产出 tool_call；默认不支持，绝不退化成文本模拟工具。"""
        raise AIProviderError(TOOLS_UNSUPPORTED)
        yield  # 维持 async generator 协议；异常在开始消费时抛出

    async def embed(self, texts: list[str], model: str) -> list[list[float]]:
        """对每条文本求向量（顺序与输入一致）。调用方负责分批与截断。失败时抛 AIProviderError。"""
        raise AIProviderError("该提供方不支持向量模型")

    async def synthesize_speech(
        self, text: str, model: str, *, options: AudioOptions | None = None
    ) -> GeneratedAudio:
        """将文本合成为配音音频。失败时抛 AIProviderError。"""
        raise AIProviderError(
            "该提供方不支持语音合成，请在「模型配置」中换用 OpenAI 兼容、MiniMax 或 ElevenLabs 音频模型"
        )

    async def generate_music(
        self, prompt: str, model: str, *, options: MusicOptions | None = None
    ) -> GeneratedAudio:
        """根据文本与风格标签生成背景音乐。失败时抛 AIProviderError。"""
        raise AIProviderError(
            "该提供方不支持背景配乐生成，请在「模型配置」中换用 MiniMax、ElevenLabs 或 OpenAI 兼容音频模型"
        )

    async def generate_sfx(
        self, prompt: str, model: str, *, options: SfxOptions | None = None
    ) -> GeneratedAudio:
        """根据文本描述生成环境或动作音效。失败时抛 AIProviderError。"""
        raise AIProviderError("该提供方不支持环境音效生成，请在「模型配置」中换用 ElevenLabs 或 OpenAI 兼容音频模型")

    async def remove_background(
        self, image: ImageInput, model: str, *, options: RemoveBgOptions | None = None
    ) -> GeneratedImage:
        """专有抠图：返回与输入同尺寸、带透明通道的图片。失败时抛 AIProviderError。"""
        raise AIProviderError(
            "该提供方不支持专有抠图，请在「模型配置」中添加图像后处理模型（OpenAI 兼容、自托管或 Stability AI）"
        )

    async def upscale_image(self, image: ImageInput, model: str, *, options: UpscaleOptions) -> GeneratedImage:
        """专有 AI 超分：返回规整到目标倍率（长边上限 4096）的图片。失败时抛 AIProviderError。"""
        raise AIProviderError(
            "该提供方不支持专有超分，请在「模型配置」中添加图像后处理模型（OpenAI 兼容、自托管或 Stability AI）"
        )

    async def segment_image(
        self, image: ImageInput, model: str, *, options: SegmentOptions
    ) -> GeneratedImage:
        """专有智能选区分割：按归一化点/框提示返回与源图同尺寸的单通道硬边蒙版。失败时抛 AIProviderError。"""
        raise AIProviderError(
            "该提供方不支持智能选区分割，请在「模型配置」中添加支持 segment 能力的图像后处理模型（OpenAI 兼容或自托管）"
        )


def split_system(messages: list[ChatMessage]) -> tuple[str, list[ChatMessage]]:
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    rest = [m for m in messages if m["role"] != "system"]
    return system, rest


def describe_error(exc: Exception) -> str:
    # OpenAI / Anthropic SDK 会把请求钩子抛出的异常包装为 APIConnectionError。
    # 恢复本地的受控错误，不把它翻译成可自动重试的网络失败。
    cause: BaseException | None = exc
    for _ in range(8):
        if isinstance(cause, RequestPolicyError):
            raise cause from None
        if cause is None:
            break
        cause = cause.__cause__
    text = str(exc).strip() or exc.__class__.__name__
    if len(text) > 500:
        text = text[:500] + "…"
    return f"模型调用失败：{text}"


def describe_tools_error(exc: Exception) -> str:
    """工具能力拒绝给出换模型提示；参数、历史协议及其他失败保留具体原因。"""
    status = getattr(exc, "status_code", None) or getattr(exc, "code", None)
    text = str(exc).lower()
    mentions_tools = "tool" in text or "function" in text
    capability_rejected = any(
        word in text
        for word in (
            "unsupported",
            "not support",
            "not available",
            "not implemented",
            "unrecognized request argument",
            "unknown parameter",
        )
    )
    invalid_payload = any(word in text for word in ("schema", "tool_call_id", "tool_use_id", "tool_result"))
    if mentions_tools and capability_rejected and not invalid_payload and status in (None, 400, 404, 422):
        return TOOLS_UNSUPPORTED
    return describe_error(exc)

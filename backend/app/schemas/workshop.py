"""实例内工坊的提交、浏览与审核契约。"""

from datetime import datetime
from typing import Annotated, Any, Literal, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.prompt_component import CONTENT_LIMIT
from app.schemas.skill import (
    BODY_LIMIT,
    MAX_REFERENCES,
    SkillInputDef,
    SkillReferenceIn,
    check_input_defs,
    check_slug,
    normalize_triggers,
)

WorkshopAssetKind = Literal["skill", "prompt_component", "novel_template", "drama_workflow"]
WorkshopKind = Literal["style", "prompt", WorkshopAssetKind]
WorkshopCategory = Literal["general", "xuanhuan", "wuxia", "romance", "scifi", "suspense", "history", "urban", "other"]
SubmissionStatus = Literal["pending", "approved", "rejected", "cancelled"]
MAX_BODY_BYTES = 1024 * 1024


class WorkshopPrepareRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: WorkshopAssetKind
    source_id: int = Field(gt=0)


class WorkshopPrepareOut(BaseModel):
    kind: WorkshopAssetKind
    name: str
    description: str
    content: dict[str, Any]
    notices: list[str]
    byte_size: int


class WorkshopSkillReference(SkillReferenceIn):
    model_config = ConfigDict(extra="forbid")


class WorkshopSkillContent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    slug: Annotated[str, AfterValidator(check_slug)]
    skill_category: str = Field(max_length=30)
    triggers: Annotated[list[str], Field(max_length=50), AfterValidator(normalize_triggers)]
    body: str = Field(min_length=1, max_length=BODY_LIMIT)
    inputs: Annotated[list[SkillInputDef], AfterValidator(check_input_defs)]
    references: list[WorkshopSkillReference] = Field(max_length=MAX_REFERENCES)


class WorkshopComponentContent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    slug: Annotated[str, AfterValidator(check_slug)]
    content: str = Field(min_length=1, max_length=CONTENT_LIMIT)


def clean_tags(tags: list[str]) -> list[str]:
    result = []
    for tag in tags:
        tag = tag.strip()
        if not tag or len(tag) > 12 or any(c in tag for c in ('"', "\\", "\n", "\r")):
            raise ValueError("标签须为 1–12 字，不能包含引号、反斜线或换行")
        if tag not in result:
            result.append(tag)
    return result


class WorkshopMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid")

    category: WorkshopCategory = "general"
    tags: list[str] = Field(default_factory=list, max_length=5)

    @field_validator("tags")
    @classmethod
    def normalize_tags(cls, tags: list[str]) -> list[str]:
        return clean_tags(tags)


class WorkshopSubmit(WorkshopMetadata):
    kind: WorkshopKind
    item_id: int | None = Field(default=None, gt=0)
    prompt_key: str | None = Field(default=None, max_length=100)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=500)
    content: dict[str, Any] = Field(max_length=12)
    is_anonymous: bool = False

    @field_validator("name")
    @classmethod
    def nonblank_name(cls, name: str) -> str:
        name = name.strip()
        if not name:
            raise ValueError("名称不能为空")
        return name

    @model_validator(mode="after")
    def validate_text_content(self) -> Self:
        if self.kind in ("style", "prompt") and any(not isinstance(v, str) for v in self.content.values()):
            raise ValueError("风格与提示词模板的内容字段必须为字符串")
        return self


class WorkshopApprove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    category: WorkshopCategory | None = None
    tags: list[str] | None = Field(default=None, max_length=5)

    @field_validator("tags")
    @classmethod
    def normalize_tags(cls, tags: list[str] | None) -> list[str] | None:
        return clean_tags(tags) if tags is not None else None


class WorkshopReject(BaseModel):
    model_config = ConfigDict(extra="forbid")
    note: str = Field(min_length=1, max_length=500)

    @field_validator("note")
    @classmethod
    def nonblank_note(cls, note: str) -> str:
        note = note.strip()
        if not note:
            raise ValueError("请填写驳回原因")
        return note


class WorkshopContentSummary(BaseModel):
    filled_fields: int | None = None
    has_sample: bool | None = None
    prompt_key: str | None = None
    slug: str | None = None
    skill_category: str | None = None
    triggers: list[str] | None = None
    input_count: int | None = None
    reference_count: int | None = None
    char_count: int | None = None
    include_config: bool | None = None
    counts: dict[str, int] | None = None
    node_count: int | None = None
    edge_count: int | None = None
    group_count: int | None = None
    node_type_counts: dict[str, int] | None = None


class WorkshopItemOut(BaseModel):
    id: int
    kind: WorkshopKind
    prompt_key: str | None
    name: str
    description: str
    category: WorkshopCategory
    tags: list[str]
    content: dict[str, Any]
    summary: WorkshopContentSummary
    author_name: str | None
    author_username: str | None = None
    is_mine: bool
    is_anonymous: bool
    is_official: bool
    status: Literal["active", "hidden"]
    hidden_by: Literal["author", "admin"] | None
    like_count: int
    download_count: int
    liked: bool
    imported: bool
    published_at: datetime
    created_at: datetime
    updated_at: datetime


class WorkshopItemList(BaseModel):
    items: list[WorkshopItemOut]
    total: int


class WorkshopSubmissionOut(BaseModel):
    id: int
    item_id: int | None
    kind: WorkshopKind
    prompt_key: str | None
    name: str
    description: str
    category: WorkshopCategory
    tags: list[str]
    content: dict[str, Any]
    is_anonymous: bool
    author_name: str | None
    author_username: str | None = None
    status: SubmissionStatus
    review_note: str
    reviewed_at: datetime | None
    created_at: datetime
    updated_at: datetime


class WorkshopSubmissionList(BaseModel):
    items: list[WorkshopSubmissionOut]
    total: int


class WorkshopImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    on_conflict: Literal["fail", "rename"] = "fail"
    target_name: str | None = Field(default=None, min_length=1, max_length=100)
    target_slug: str | None = Field(default=None, min_length=1, max_length=48)

    @field_validator("target_name")
    @classmethod
    def nonblank_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not value.strip():
            raise ValueError("名称不能为空")
        return value.strip()

    @field_validator("target_slug")
    @classmethod
    def valid_slug(cls, value: str | None) -> str | None:
        return check_slug(value) if value is not None else None


class WorkshopImportOut(BaseModel):
    style_id: int | None = None
    prompt_key: str | None = None
    skill_id: int | None = None
    component_id: int | None = None
    novel_template_id: int | None = None
    workflow_id: int | None = None
    imported_name: str | None = None
    imported_slug: str | None = None
    download_count: int
    imported: bool = True
